# Design: agents cancel or replace their own pending approvals

Status: built 2026-12-17 (backend, Telegram, the threads platform skill, and the helm-skills plugin skills).

Decisions confirmed by Felipe:
- The agent cancels first, then makes the corrected call (section 2).
- v1 leaves out `list_pending_requests` and the "Deny the older one" Telegram button.
- The link window is 15 minutes, the same as `REVISION_LINK_WINDOW_MS`.
- When the cancel comes after the new call, the link is explicit (`replacedBy`), not inferred.
  Guessing "the newest pending sibling" would mislink the legitimate many-emails case.
- No `OTHER_PENDING` block for `reauth`: `submitReauth` already removes duplicates and never
  goes through the tool-call path.

## Problem

In Claude chat, editing a message or regenerating a reply starts a new branch. The new
branch makes the tool call again and gets a new approval. The approval from the old branch
stays `pending` for up to an hour (`DEFAULT_EXPIRY_MS`). The owner then sees two or more
nearly identical requests in Telegram, the app and the dashboard. If they approve the wrong
one, or both, the stale action runs: an email with the old wording goes out, or the same
email goes out twice.

Two facts shape the design:

1. **The new branch does not know the old jobId.** The old tool call happened after the
   edit point, so it is not in the new branch's context. An agent cannot cancel what it
   cannot see, so a cancel tool is not enough without a way to find the old request.
2. **Two pending calls to the same tool are not always duplicates.** "Send these three
   emails" really is three requests. The server cannot guess which ones are duplicates. The
   agent has to say so, and the owner needs a fallback if the agent doesn't.

## Shape

| Piece | What it does |
|---|---|
| New status `cancelled` | A terminal state like `rejected`, set by the agent instead of the owner |
| Built-in tool `cancel_request` | The agent withdraws one of its own pending requests and can mark it as replaced |
| Sibling hint in `APPROVAL_PENDING` | When a new request is made, the server lists the agent's other pending requests for the same tool, so a new branch can find the old one |
| Replacement link | The new request records what it replaces. The owner sees "replaces an earlier request" and the old message updates to "replaced" |
| Owner fallback | The approval message says when other requests for the same tool are pending, so the owner is warned even if the agent never cancels |

## 1. Data model

`approvals` gets three nullable columns (added with `ADD COLUMN IF NOT EXISTS`, no defaults):

- `cancel_reason TEXT`: `'replaced'` or `'withdrawn'`
- `replaced_by_approval_id TEXT`: set on the old row
- `replaces_approval_id TEXT`: set on the new row

`ApprovalStatus` (`shared/src/types`, `shared/src/schemas`) gains `'cancelled'`. Every
`switch`/`if` chain on status needs a branch for it: `get_result`, `waitForDecision`,
`formatResolvedMessage`, the APNs payload, and the dashboard badges.

We use one status plus a reason, not separate `superseded` and `withdrawn` statuses. Both
mean the agent took the request back, and anything that counts pending or resolved rows
should only have to know one new value.

## 2. `cancel_request` (built-in, always injected like `get_result` and `whoami`)

```
cancel_request({ jobId: string, reason?: 'replaced' | 'withdrawn', replacedBy?: string, note?: string })
```

`reason` defaults to `replaced`.

`ApprovalQueue.cancel(id, agentId, reason, note)`:

```sql
UPDATE approvals
   SET status = 'cancelled', resolved_at = now, resolved_by = 'agent:<agentId>',
       cancel_reason = ?, resolution_comment = ?
 WHERE id = ? AND agent_id = ? AND status = 'pending'
```

- It is **conditional and atomic**. If the owner taps Approve at the same moment, only one
  `UPDATE … WHERE status='pending'` succeeds. No locks are needed.
- On success it deletes the entry in `pendingExecutors`, calls `notifyWaiter(id, null)` and
  emits `'resolved'`, so Telegram, APNs and the dashboard update through the existing
  handlers. It also writes an audit row and a PostHog `approval_resolved` event with
  `decision: 'cancelled'`.
- **When nothing was updated, it says why.** The answer to the agent is what matters most:

| Current status | Returned to the agent |
|---|---|
| `approved`, result stored | `{ status: 'already_executed', result }`: "This already ran. Do not make the call again. If you already submitted a replacement, cancel that instead." |
| `approved`, executor running | `{ status: 'executing' }`: poll `get_result`; it cannot be stopped |
| `rejected` / `changes_requested` / `expired` / `cancelled` | `{ status: <that> }`: nothing to cancel |
| other agent's job or unknown | the same "Job not found" error as `get_result` (it does not reveal that the job exists) |

**No approval is needed.** A cancel only removes something the agent could have done, and
only on the agent's own rows. Like `get_result`, it is outside the permission and policy
check. That includes the locked thread tools (`ALWAYS_APPROVE_TOOLS`) and the privileged
services: withdrawing a `helm-admin` request takes no power away from the owner.

**Order: cancel first, then make the call again.** If the cancel comes back
`already_executed`, the agent knows the action happened and does not send it twice. Doing
it the other way round also works, because the sibling hint (below) arrives after the new
call, and the `already_executed` answer tells the agent to cancel its new request.

## 3. Sibling hint: how a new branch finds the old request

In `submit()`, after the insert, the server looks up the agent's other `pending` rows for
the **same tool** (they can only be at most `DEFAULT_EXPIRY_MS` old). If there are any, the
`APPROVAL_PENDING` text gains a block:

```
OTHER_PENDING: 1 earlier request for gmail_send_message is still awaiting approval:
  - jobId abc123 (4 min ago): to=dana@…, subject="Q3 numbers"
If this call REPLACES it (e.g. the user edited their message), call
cancel_request({"jobId":"abc123","reason":"replaced"}) now, then continue polling.
If both are intended, ignore this.
```

- The summary comes from the redacted args the approval formatters already build. It is
  capped at 3 siblings and about 120 characters each.
- Same tool only. Showing other tools adds noise without catching the edit case, which
  always makes the same call again.
- `get_result` keeps working the same way. The hint is in the response the agent reads
  right after making the call.

We considered and dropped a `supersedes` argument on every tool. The model would have to
pass it through every tool schema, which is the same reason `findRevisionParent` infers
the link on the server.

We also considered a `list_pending_requests` built-in. It is not needed for the edit case.
It might be worth adding later for "never mind, cancel everything" at any point in a
conversation. Leave it out of v1.

## 4. Linking the replacement

The link is inferred on the server, the same way revision links are:

- When `cancel(reason='replaced')` runs **before** the new call, the next `submit()` of the
  same agent and tool within 15 minutes claims the most recent unclaimed `cancelled/replaced`
  row: it sets `replaces_approval_id` on the new row and `replaced_by_approval_id` on the old.
- When `cancel(reason='replaced')` runs **after** the new call, the agent passes the new
  call's jobId as `replacedBy`. The `OTHER_PENDING` text already shows that exact call. The
  link only takes when `replacedBy` is the same agent's pending call to the same tool.
- **Revision lineage carries over.** If the replaced row was revision *n* of a
  changes-requested chain, the replacement inherits `parent_approval_id` and `revision = n`.
  Otherwise cancelling and resubmitting would reset `MAX_REVISIONS`.

## 5. What the owner sees

- **Old message** (Telegram, edited by `notifyApprovalResolved`; buttons removed):
  "↪︎ Replaced by the agent with a newer request" or "✖︎ Withdrawn by the agent". The app
  and dashboard drop it from the pending queue.
- **New message**: a header line "Replaces an earlier request (4 min ago)". If the
  arguments are short enough, it also shows the fields that changed. A full diff can wait.
- **Fallback when the agent does not cancel**: if the new request has pending siblings and
  no `replaces_approval_id`, the message says "⚠︎ 1 other pending request from this agent
  for gmail_send_message". That is enough to make the owner look before approving both. We
  could add a "Deny the older one" button later. v1 does not need it.
- When the owner taps a button on a message that was cancelled in the meantime, the
  existing `WHERE status='pending'` guard makes it a no-op. The callback answer should say
  "This request was withdrawn by the agent" rather than the generic "already handled".

## 6. Agent guidance

- Add to the `get_result` description and the platform skill that explains approvals:
  "If the user edits or retracts what they asked for while a request is pending, cancel it
  with `cancel_request` before making the corrected call."
- The `OTHER_PENDING` block covers the edit case without the agent remembering anything.

## 7. Security notes

- A cancel only goes from `pending` to a terminal state, on the caller's own rows. It
  cannot approve, change arguments, or touch another agent's rows. Ownership is checked in
  SQL (`agent_id = ?`), not after a read.
- The sibling hint lists only the caller's own requests and uses the redacted args already
  stored for display.
- An agent that cancels and resubmits over and over can spam the owner. That is no worse
  than calling the tool again today. If it becomes a problem, rate-limit pending
  approvals per agent and tool.
- Executors are in memory (`max_machines_running = 1`), so deleting from
  `pendingExecutors` on cancel is enough. A restart already drops them.

## 8. Tests

- `queue.test.ts`: cancel when pending → `cancelled`, executor not run, waiter notified;
  cancel loses to approve (and approve loses to cancel); another agent's job → not found;
  each non-pending status returns the right answer; replacement linking both ways; revision
  lineage inherited.
- `agent-endpoint`: `OTHER_PENDING` appears only for pending siblings of the same tool and
  is capped at 3; `cancel_request` skips the policy check; `get_result` on a cancelled job
  returns `{status:'cancelled', reason}`.
- Telegram: the resolved text for both reasons; a callback on a cancelled row.

## Open questions

None. Both open questions were settled as listed under the decisions at the top.
