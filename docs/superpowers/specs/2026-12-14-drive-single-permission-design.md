# Drive: one permission control

**Date:** 2026-12-14
**Status:** Implemented on `feat/drive-single-permission`

## Why

The Permissions page showed two read/write settings for Google Drive and did not say how they
combined:

- the **service level** (None / Read / Full), stored as per-tool rows — "Read" was a `block` on
  `drive_create_file` and `drive_update_file`;
- the **folder config** (a default plus per-folder overrides), stored per agent and enforced
  inside the Drive handlers.

They are different layers — which tools exist, and which folders those tools may touch — and the
effective permission was their intersection. Nothing on the page said so.

## Goals

- One place where Drive read/write is set: the folders.
- The backend derives tool availability from the folders, so the two can never disagree, whichever
  path changes them.

## Non-goals

- Per-account folder rules. The config stays per agent, shared by every Drive account on it.
- Any change to how folder rules are enforced in `servers/src/drive/`.
- Any change to the approval default on Drive writes, or to any other service.

## Anti-goal

No agent may gain write access from this change. An agent with no folder config defaults to
folder `write`, so an agent on the old "Read" level has to be converted, not just shown differently.

## Approaches considered

1. **Folder rules as the backend source of truth** — chosen. Tool availability is derived; the
   service level shrinks to on/off for Drive. Costs a data conversion and a change in permission
   resolution.
2. **Merge only on the page** — one control that writes both stored settings on save. Cheaper and
   no enforcement change, but the two settings remain and drift when a `helm-admin` agent or the
   API changes the level.

## Design

### The rule

```
driveWritesPossible(config) = config.defaultLevel === 'write'
                           || config.rules.some(r => r.permission === 'write')
```

`applyDriveFolderOverlay` in `backend/src/services/permissions.ts` runs at the end of both
effective-permission readers (`getEffectiveInstancePermissions` and the legacy
`getEffectivePermissions`). When writes are not possible it sets Drive's write tools to `block`:
they leave `tools/list`, a call is refused, and no approval is raised for a call that could only
fail once granted.

The overlay only narrows. A stored `block` stays a block; a stored `allow` or `require_approval`
applies when writing is possible. Per-tool overrides under "Advanced" remain a separate, generic
feature.

### One-time conversion

`backend/src/db/migrate-drive-levels.ts`, run from `initializeDatabase`, recorded in a new
`data_migrations(name, ran_at)` table.

For each agent whose Drive accounts were **all** on Read (both write tools stored as `block`, read
the way the service reads them — instance rows, else agent-level rows), it:

1. caps the folder config at read (`write → read` on the default and every rule), then
2. changes the stored `block` on the two write tools to `require_approval`, which is what Full
   stores for them. They are not deleted: an account whose only rows were those two would fall
   back to the agent-level rows, which may say `allow`.

Access is the same before and after. The order matters: a crash between the two steps leaves both
restrictions in place. An agent with one Read and one Full account is left alone, as is an agent
whose stored config cannot be decoded. A legacy access row the conversion has to create is created
disabled, because an enabled one turns Drive on for an agent with no enabled instance.

The marker is what lets an owner later block both write tools by hand without the next deploy
rewriting their folder rules.

### Dashboard

For Drive only, the None / Read / Full picker becomes **On / Off**, and the folder card sits
directly under it as **What the agent can reach**: "Everywhere else" (the default) and "Folder
overrides", with one line saying where the agent can create and update files. That line comes from
`writesPossible`, which the path-config routes now return.

If the folders allow writing but an account's write tools are stored as blocked — a mixed-account
agent the conversion left alone, or `helm_admin_set_permission_level` with `read` — the card says
so and offers to clear the block.

## Decisions that were Claude's call

- Stored per-tool blocks stay honoured rather than being overridden by the folders.
- Only all-Read agents are converted; mixed agents keep their blocks and see the notice.
- `helm_admin_set_permission_level` keeps its meaning for Drive (`read` stores the blocks).
- "On" and "Off" send the level with `preserveTools`, so the account's stored per-tool permissions
  are left as they were. Without it, turning an account off and on again would reset it to Full
  and lift a block set under Advanced.

## Review

An independent security read found no way for an agent to gain access at deploy or boot, and
three things that were then fixed: "On" resetting an account to Full, the conversion deleting rows
(now it lowers them to approval), and a malformed rule throwing on every permission read (the
decoder now fails closed). The conversion was also run against a real Postgres with one agent of
each shape — Read, Read with folder rules, Full, mixed, legacy, and disabled.
