/**
 * Rich approval-message formatters for the Telegram transport.
 *
 * Approval DMs default to a truncated `JSON.stringify` of the tool arguments,
 * which is unreadable for the tools where the arguments *are* the thing the
 * user is approving. Email and calendar write tools get dedicated renderers.
 *
 * All formatters here emit HTML parse mode: subjects, titles, and descriptions
 * routinely contain Markdown-special characters (`_`, `*`, `[`) that break
 * Telegram's legacy Markdown parser, whereas HTML only needs & < > escaped.
 */

import type { ApprovalRequest } from '@reins/shared';

export interface FormattedApproval {
  text: string;
  keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>>;
  parseMode: 'HTML';
}

// Email-sending tools get a rich To/Cc/Subject/Body preview instead of a
// truncated JSON dump. *_send_draft tools carry only a draftId, so they render
// through formatDraftSendApprovalMessage instead, with the draft's content
// resolved by the notifier (DRAFT_SEND_TOOLS below).
export const EMAIL_TOOLS = new Set([
  'gmail_send_message',
  'gmail_create_draft',
  'gmail_update_draft',
  'outlook_mail_send_message',
  'outlook_mail_create_draft',
  'outlook_mail_reply',
]);

// Calendar write tools. Google (`calendar_*`) and Outlook (`outlook_cal_*`)
// use different argument names for the same concepts; the formatter normalizes
// both into one shape before rendering.
export const CALENDAR_TOOLS = new Set([
  'calendar_create_event',
  'calendar_update_event',
  'calendar_delete_event',
  'outlook_cal_create_event',
  'outlook_cal_update_event',
  'outlook_cal_delete_event',
  'outlook_cal_respond_to_event',
]);

/**
 * Draft-send tools. Their arguments are only `{ account?, draftId }`, yet the
 * send is the consequential act — the one approval that most needs to show the
 * email. The notifier resolves the draft's content (from the creating
 * approval's stored arguments, or live from Gmail) and passes a
 * DraftSendSummary in; the formatter stays pure, like the admin tools below.
 */
export const DRAFT_SEND_TOOLS = new Set(['gmail_send_draft', 'outlook_mail_send_draft']);

/**
 * Draft-delete tools. Their arguments are a list of opaque draft ids, and
 * deletion is permanent, so the notifier resolves each id to its recipients
 * and subject — the same reasoning as the admin tools below: approving the
 * destruction of something you cannot identify is not consent.
 */
export const DRAFT_DELETE_TOOLS = new Set(['gmail_delete_draft']);

/** One draft a delete approval names, with whatever could be resolved about it. */
export interface DraftDeleteEntry {
  draftId: string;
  draft: DraftSendSummary | null;
}

/** At most this many drafts are resolved and listed individually. */
export const DRAFT_DELETE_PREVIEW_LIMIT = 10;

/**
 * Hermeneutix writes land on a real person's record, so the owner is shown
 * the full text of what is being written rather than the generic formatter's
 * 200-character JSON dump — a role description longer than that would
 * otherwise be approved half-unseen.
 *
 * The person is identified by profile id, not name: the name lives behind the
 * Hermeneutix API and this formatter has no token to resolve it with. The id
 * is at least stable and checkable.
 */
export const HERMENEUTIX_PEOPLE_TOOLS = new Set([
  'hermeneutix_set_role',
  'hermeneutix_remove_from_project',
  'hermeneutix_update_profile',
  'hermeneutix_set_coaching_notes',
]);

/** What the notifier resolved about the draft a send-draft approval delivers. */
export interface DraftSendSummary {
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  bodyPreview?: string;
  account?: string;
  /** 'creation-approval' = replayed from the create_draft approval; 'gmail' / 'outlook' = fetched live. */
  resolvedFrom: 'creation-approval' | 'gmail' | 'outlook';
}

/**
 * Helm Admin write tools. These act on *another agent*, identified in the
 * arguments only by id, so the generic formatter renders them as
 * `{"agentId":"V1StGXR8_Z5jdHi6B-myT"}` — and approving the destruction of an
 * agent you cannot identify is not consent.
 *
 * The id is resolved to a name by the caller, which can reach the database;
 * this module stays pure. A hallucinated id therefore shows up as the wrong
 * agent's *name* on the owner's phone, which is the failure this most needs to
 * catch.
 */
export const ADMIN_TOOLS = new Set([
  'helm_admin_create_agent',
  'helm_admin_destroy_agent',
  'helm_admin_rename_agent',
  'helm_admin_set_description',
  'helm_admin_set_status',
  'helm_admin_enable_service',
  'helm_admin_disable_service',
  'helm_admin_set_permission_level',
  'helm_admin_set_tool_permission',
  'helm_admin_reset_tool_permission',
]);

/**
 * Skill-authoring write tools.
 *
 * The generic formatter renders these as a 200-character JSON dump, which for a
 * create or an update is a truncated Markdown body — unreviewable. Worse, the
 * `scope` argument is the entire authorization difference between "a skill for
 * my account" and "a skill every account on the platform loads", and it is
 * precisely the field that falls off the end of that truncation.
 */
export const SKILL_TOOLS = new Set([
  'skill_authoring_create',
  'skill_authoring_update',
  'skill_authoring_delete',
  'skill_authoring_assign',
  'skill_authoring_unassign',
]);

/** What the caller resolved about the agent an admin tool is acting on. */
export interface AdminTargetSummary {
  id: string;
  name: string;
  status?: string | null;
  /** Service types with their permission level, e.g. `gmail (full)`. */
  services?: string[];
}

// Telegram body preview cap. The Telegram message hard limit is 4096 chars;
// leave generous headroom for the headers, blockquote markup, and buttons.
const BODY_PREVIEW_LIMIT = 3000;

// Long invite lists get elided rather than blowing the message budget.
const ATTENDEE_PREVIEW_LIMIT = 10;

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Describe how many messages a batch tool call would affect, e.g. "412 messages".
 *
 * The generic approval message truncates its JSON argument dump at 200
 * characters, which lands mid-array for a batch of message ids — so without
 * this the human is asked to approve "modify labels" with no idea whether that
 * means one message or a thousand. Returns null when the call is not a batch,
 * so the caller can omit the line entirely.
 */
export function formatBatchScope(args: Record<string, unknown> | undefined): string | null {
  const ids = args?.messageIds;
  if (!Array.isArray(ids) || ids.length === 0) return null;
  return `${ids.length} message${ids.length === 1 ? '' : 's'}`;
}

/**
 * Escape Telegram legacy-Markdown specials.
 *
 * Required wherever user-authored text lands in a Markdown-parsed message —
 * an unbalanced `_` or `*` makes Telegram reject the whole send/edit, so the
 * message silently fails to update. The resolved-message renderer still uses
 * Markdown, and correction feedback is free text typed by a human.
 */
export function escapeMarkdown(value: string): string {
  return value.replace(/([_*`[\]])/g, '\\$1');
}

/** Best-effort HTML → plain text for previewing content whose only body is HTML. */
export function htmlToText(html: string): string {
  return html
    .replace(/<\s*br\s*\/?\s*>/gi, '\n')
    .replace(/<\s*\/\s*p\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Normalize a recipient/attendee field that may be a string[] or a single string. */
export function joinRecipients(value: unknown): string {
  if (Array.isArray(value)) return value.map((v) => String(v)).join(', ');
  if (typeof value === 'string') return value;
  return '';
}

export function approveDenyKeyboard(approvalId: string) {
  return [
    [
      { text: '✅ Approve', callback_data: `ap:${approvalId}:approve` },
      { text: '❌ Deny', callback_data: `ap:${approvalId}:deny` },
    ],
  ];
}

/**
 * Add the correction affordance to any revisable tool-call approval: a third
 * button that sends the request back to the agent with free-text feedback,
 * plus a header line when the user is looking at a redo.
 *
 * Applied centrally so every revisable branch — email, calendar, generic —
 * behaves identically, and so reauth/telegram_group (which are not tool calls
 * the agent can revise) simply never route through it.
 *
 * The button is dropped once the revision cap is reached, leaving the human
 * with approve or deny. Text is deliberately markup-free so it renders the same
 * under HTML and Markdown parse modes.
 *
 * `ap:` + a 21-char nanoid + `:changes` is 32 bytes, well inside Telegram's
 * 64-byte callback_data limit.
 */
export function withCorrectionAffordance<T extends { text: string; keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>> }>(
  approval: ApprovalRequest,
  formatted: T,
  maxRevisions: number
): T {
  const canRevise = approval.revision < maxRevisions;

  return {
    ...formatted,
    text: approval.revision > 0
      ? `✏️ Revision ${approval.revision} of ${maxRevisions}\n${formatted.text}`
      : formatted.text,
    keyboard: canRevise
      ? [...formatted.keyboard, [{ text: '✏️ Request changes', callback_data: `ap:${approval.id}:changes` }]]
      : formatted.keyboard,
  };
}

/**
 * Lead the approval with what the owner needs before deciding: that this
 * request replaces one the agent took back, or that the agent has other
 * requests for the same tool still pending (so two near-identical requests are
 * never approved blind). Plain text with no Markdown or HTML specials, so it is
 * safe in front of either parse mode; the tool name is left out for that reason.
 */
export function withReplacementNotice<T extends { text: string }>(
  approval: ApprovalRequest,
  formatted: T,
  otherPending: number
): T {
  const lines: string[] = [];
  if (approval.replacesApprovalId) {
    lines.push('↪️ Replaces an earlier request the agent took back');
  }
  if (otherPending > 0) {
    lines.push(
      otherPending === 1
        ? '⚠️ 1 other pending request from this agent for the same tool'
        : `⚠️ ${otherPending} other pending requests from this agent for the same tool`
    );
  }
  if (lines.length === 0) return formatted;
  return { ...formatted, text: `${lines.join('\n')}\n${formatted.text}` };
}

function expiresLine(approval: ApprovalRequest): string {
  const expiresIn = Math.round((approval.expiresAt.getTime() - Date.now()) / 60000);
  return `Expires in ~${expiresIn} min`;
}

function truncateBody(raw: string): string {
  return raw.length > BODY_PREVIEW_LIMIT
    ? `${escapeHtml(raw.slice(0, BODY_PREVIEW_LIMIT))}\n…(truncated)`
    : escapeHtml(raw);
}

/** At most this many attachments are listed individually before eliding. */
const ATTACHMENT_PREVIEW_LIMIT = 10;

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const ATTACHMENT_SOURCE_LABELS: Record<string, string> = {
  gmail: 'forwarded from an email',
  outlook: 'forwarded from an email',
  drive: 'from Google Drive',
  url: 'downloaded from a link',
  upload: 'uploaded by the agent',
  text: 'written by the agent',
  base64: 'inline data',
};

/**
 * Render the attachments of an email approval as `📎 name · size · origin`.
 *
 * A user approving an email must be able to see what is being attached — this
 * is the control that makes it safe not to maintain a MIME-type allowlist in
 * the Gmail server.
 *
 * Tolerates three shapes, because it reads whatever was persisted to
 * approvals.arguments_json: the current union, the legacy
 * {filename, mimeType, data} shape, and args already passed through
 * redactToolArgs (which replaces bulk payloads with a `_bytes` count).
 */
export function summarizeAttachments(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;

  const lines = raw.slice(0, ATTACHMENT_PREVIEW_LIMIT).map((entry, index) => {
    const item = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<
      string,
      unknown
    >;

    const source =
      typeof item.source === 'string'
        ? item.source
        : typeof item.data === 'string'
        ? 'base64'
        : typeof item.content === 'string'
        ? 'text'
        : typeof item.attachmentId === 'string'
        ? 'gmail'
        : 'unknown';

    const name =
      typeof item.filename === 'string' && item.filename.trim() !== ''
        ? item.filename
        : source === 'gmail' || source === 'outlook'
        ? '(original filename)'
        : `attachment-${index + 1}`;

    // `_bytes` is what redactToolArgs leaves behind in place of the payload.
    const bytes =
      typeof item._bytes === 'number'
        ? item._bytes
        : typeof item.content === 'string'
        ? Buffer.byteLength(item.content, 'utf-8')
        : typeof item.data === 'string'
        ? Math.floor((item.data.length * 3) / 4)
        : undefined;

    const size = bytes !== undefined ? ` · ${formatByteSize(bytes)}` : '';
    const origin = ATTACHMENT_SOURCE_LABELS[source]
      ? ` · ${ATTACHMENT_SOURCE_LABELS[source]}`
      : '';

    return `📎 ${escapeHtml(name)}${size}${origin}`;
  });

  if (raw.length > ATTACHMENT_PREVIEW_LIMIT) {
    lines.push(`📎 …and ${raw.length - ATTACHMENT_PREVIEW_LIMIT} more`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

/**
 * Rich Telegram preview for email approval requests (gmail_* / outlook_mail_*).
 * Exported for unit testing without a live bot.
 */
/**
 * Rich preview for a send-draft approval.
 *
 * `draft` is what the notifier could resolve; null means it could not — the
 * message then says so explicitly rather than showing a JSON dump, because
 * "approve this opaque id" is precisely the message this formatter exists to
 * kill. HTML parse mode also stops the legacy-Markdown parser eating the
 * underscores in the tool name.
 */
export function formatDraftSendApprovalMessage(
  approval: ApprovalRequest,
  draft: DraftSendSummary | null
): FormattedApproval {
  // Gmail names the draft draftId; Outlook names it messageId.
  const args = approval.arguments as { draftId?: string; messageId?: string; account?: string } | undefined;
  const draftId =
    typeof args?.draftId === 'string' ? args.draftId : typeof args?.messageId === 'string' ? args.messageId : '';
  const account = draft?.account ?? args?.account;

  const lines = [
    '📧 <b>Send draft</b> — this delivers the email',
    account ? `<b>From account:</b> ${escapeHtml(account)}` : null,
    ...(draft
      ? [
          draft.to ? `<b>To:</b> ${escapeHtml(draft.to)}` : null,
          draft.cc ? `<b>Cc:</b> ${escapeHtml(draft.cc)}` : null,
          draft.bcc ? `<b>Bcc:</b> ${escapeHtml(draft.bcc)}` : null,
          draft.subject ? `<b>Subject:</b> ${escapeHtml(draft.subject)}` : null,
        ]
      : [
          "\u26a0\ufe0f <b>Could not load this draft's content.</b> Approve only if you recognise this draft.",
        ]),
    `<b>Agent:</b> <code>${escapeHtml(approval.agentId)}</code>`,
    draftId ? `<b>Draft:</b> <code>${escapeHtml(draftId)}</code>` : null,
    draft?.bodyPreview
      ? `<blockquote>${truncateBody(draft.bodyPreview)}</blockquote>` +
        (draft.resolvedFrom === 'gmail'
          ? '\n<i>(preview from Gmail)</i>'
          : draft.resolvedFrom === 'outlook'
          ? '\n<i>(preview from Outlook)</i>'
          : '')
      : null,
    ``,
    expiresLine(approval),
  ].filter(Boolean);

  return {
    text: lines.join('\n'),
    keyboard: approveDenyKeyboard(approval.id),
    parseMode: 'HTML',
  };
}

/**
 * Who an outlook_mail_reply would deliver to. The arguments name only the
 * message being answered, so the notifier resolves its recipients (see
 * resolveOutlookReplySummary in ./email-summary.ts) and passes them in.
 */
export interface ReplySummary {
  /** False when the reply goes to the sender only. */
  replyAll: boolean;
  /** False when the message could not be read: to/cc then hold only what the agent added. */
  resolved: boolean;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  /** The sender of the message being answered. */
  from?: string;
  inReplyToSubject?: string;
}

export function formatEmailApprovalMessage(
  approval: ApprovalRequest,
  reply: ReplySummary | null = null
): FormattedApproval {
  const args = approval.arguments as {
    account?: string;
    to?: unknown;
    cc?: unknown;
    bcc?: unknown;
    subject?: string;
    body?: string;
    htmlBody?: string;
    threadId?: string;
    replyTo?: string;
    messageId?: string;
    draftId?: string;
    keepAttachments?: unknown;
    attachments?: unknown;
  };

  const isDraftUpdate = approval.tool === 'gmail_update_draft';

  const isReply =
    approval.tool === 'outlook_mail_reply' ||
    Boolean(args.threadId) ||
    Boolean(args.replyTo);

  let heading: string;
  if (isDraftUpdate) {
    heading = '📧 <b>Update draft</b> — replaces the saved draft, does not send';
  } else if (approval.tool === 'gmail_create_draft' || approval.tool === 'outlook_mail_create_draft') {
    heading = '📧 <b>Save draft</b>';
  } else if (isReply) {
    heading = '📧 <b>Reply to email</b>';
  } else {
    heading = '📧 <b>Send email</b>';
  }

  // An Outlook reply is addressed by the message it answers, not by its
  // arguments, which carry only the additions.
  const isOutlookReply = approval.tool === 'outlook_mail_reply';
  const outlookReplyAll = reply?.replyAll ?? (args as { replyAll?: unknown }).replyAll !== false;
  const to = (isOutlookReply && reply ? reply.to : joinRecipients(args.to)) ?? '';
  const cc = (isOutlookReply && reply ? reply.cc : joinRecipients(args.cc)) ?? '';
  const bcc = (isOutlookReply && reply ? reply.bcc : joinRecipients(args.bcc)) ?? '';
  const subject = args.subject ?? (isOutlookReply ? reply?.subject : undefined);

  // Prefer plain-text body; fall back to stripping the HTML that would be sent.
  const bodyText = typeof args.body === 'string' && args.body.length > 0
    ? args.body
    : typeof args.htmlBody === 'string'
    ? htmlToText(args.htmlBody)
    : '';

  const lines = [
    heading,
    args.account ? `<b>From account:</b> ${escapeHtml(args.account)}` : null,
    to ? `<b>To:</b> ${escapeHtml(to)}` : null,
    cc ? `<b>Cc:</b> ${escapeHtml(cc)}` : null,
    bcc ? `<b>Bcc:</b> ${escapeHtml(bcc)}` : null,
    subject ? `<b>Subject:</b> ${escapeHtml(subject)}` : null,
    isOutlookReply
      ? `↩︎ <i>${outlookReplyAll ? 'Reply to all' : 'Reply to sender only'}</i>`
      : isReply
      ? `↩︎ <i>Reply</i>`
      : null,
    // The list above is then incomplete, and the owner must not read it as whole.
    isOutlookReply && !reply?.resolved
      ? '\u26a0\ufe0f <b>Could not load who is on this thread.</b> ' +
        (outlookReplyAll
          ? 'This reply also goes to everyone on the original message.'
          : 'This reply also goes to the sender of the original message.')
      : null,
    `<b>Agent:</b> <code>${escapeHtml(approval.agentId)}</code>`,
    isDraftUpdate && typeof args.draftId === 'string'
      ? `<b>Draft:</b> <code>${escapeHtml(args.draftId)}</code>`
      : null,
    // Files already on the draft are kept by default and are not in the
    // arguments, so the only case worth a line is the one that removes them.
    isDraftUpdate && args.keepAttachments === false
      ? '\u26a0\ufe0f Existing attachments will be removed'
      : null,
    // Before the body: the body preview is length-capped, and what is being
    // attached must never be the thing that gets truncated away.
    ...(summarizeAttachments(args.attachments) ?? []),
    bodyText ? `<blockquote>${truncateBody(bodyText)}</blockquote>` : null,
    ``,
    expiresLine(approval),
  ].filter(Boolean);

  return {
    text: lines.join('\n'),
    keyboard: approveDenyKeyboard(approval.id),
    parseMode: 'HTML',
  };
}

/**
 * Preview for a delete-drafts approval: one line per draft, naming it.
 *
 * `drafts` is what the notifier could resolve, in argument order. A draft it
 * could not resolve is still listed, flagged, with its id — silently dropping
 * it would understate what the approval deletes.
 */
export function formatDraftDeleteApprovalMessage(
  approval: ApprovalRequest,
  drafts: DraftDeleteEntry[]
): FormattedApproval {
  const args = approval.arguments as
    | { draftIds?: unknown; draftId?: unknown; account?: string }
    | undefined;
  const requested = Array.isArray(args?.draftIds)
    ? args.draftIds.filter((id): id is string => typeof id === 'string')
    : typeof args?.draftId === 'string'
    ? [args.draftId]
    : [];
  const total = Math.max(requested.length, drafts.length);

  const entries = drafts.map(({ draftId, draft }) => {
    const id = `<code>${escapeHtml(draftId)}</code>`;
    if (!draft) return `• \u26a0\ufe0f could not load this draft — ${id}`;
    const subject = draft.subject ? escapeHtml(draft.subject) : '(no subject)';
    const to = draft.to ? ` → ${escapeHtml(draft.to)}` : '';
    return `• <b>${subject}</b>${to} — ${id}`;
  });
  const unlisted = total - drafts.length;

  const lines = [
    `🗑 <b>Delete ${total} draft${total === 1 ? '' : 's'}</b> — permanent, cannot be undone`,
    args?.account ? `<b>From account:</b> ${escapeHtml(args.account)}` : null,
    `<b>Agent:</b> <code>${escapeHtml(approval.agentId)}</code>`,
    ...entries,
    unlisted > 0 ? `…and ${unlisted} more not shown` : null,
    'Only drafts are affected; received and sent mail is untouched.',
    ``,
    expiresLine(approval),
  ].filter((line) => line !== null);

  return {
    text: lines.join('\n'),
    keyboard: approveDenyKeyboard(approval.id),
    parseMode: 'HTML',
  };
}

// ---------------------------------------------------------------------------
// Date/time rendering
// ---------------------------------------------------------------------------

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

interface IsoParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour?: number;
  minute?: number;
  /** Trailing zone designator as written: "Z", "+05:30", "-0700", or undefined. */
  offset?: string;
}

const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * Parse an ISO 8601 string into its literal components.
 *
 * Deliberately avoids `new Date()`: that would resolve the instant and then
 * re-render it in the *server's* timezone, so an event the agent specified as
 * 10:00 in Los Angeles would be shown to the approver as 18:00. We want the
 * wall-clock time exactly as written, so that what you approve is what gets
 * created. Returns null for anything unrecognized, and callers fall back to
 * echoing the raw string.
 */
export function parseIsoParts(value: string): IsoParts | null {
  const m = ISO_RE.exec(value.trim());
  if (!m) return null;

  const [, y, mo, d, hh, mm, , zone] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const parts: IsoParts = { year, month, day };
  if (hh !== undefined && mm !== undefined) {
    const hour = Number(hh);
    const minute = Number(mm);
    if (hour > 23 || minute > 59) return null;
    parts.hour = hour;
    parts.minute = minute;
  }
  if (zone) parts.offset = zone.toUpperCase() === 'Z' ? 'Z' : zone;
  return parts;
}

function weekdayOf(p: IsoParts): string {
  // Date.UTC is safe here — no local-timezone shift is applied to the result.
  return WEEKDAYS[new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()];
}

function formatDate(p: IsoParts, opts: { weekday?: boolean; year?: boolean } = {}): string {
  const { weekday = true, year = true } = opts;
  const head = weekday ? `${weekdayOf(p)}, ` : '';
  const tail = year ? `, ${p.year}` : '';
  return `${head}${MONTHS[p.month - 1]} ${p.day}${tail}`;
}

function formatTime(p: IsoParts): string {
  if (p.hour === undefined || p.minute === undefined) return '';
  const suffix = p.hour < 12 ? 'AM' : 'PM';
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${h12}:${String(p.minute).padStart(2, '0')} ${suffix}`;
}

/** Human label for the zone an event was specified in, or '' when unknown. */
function zoneLabel(p: IsoParts | null, timeZone?: string): string {
  if (timeZone) return timeZone;
  if (!p?.offset) return '';
  if (p.offset === 'Z') return 'UTC';
  const normalized = p.offset.length === 5 // "+0530" → "+05:30"
    ? `${p.offset.slice(0, 3)}:${p.offset.slice(3)}`
    : p.offset;
  return `UTC${normalized}`;
}

function sameDay(a: IsoParts, b: IsoParts): boolean {
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

/** Minutes between two same-zone timestamps, or null when not computable. */
function durationMinutes(a: IsoParts, b: IsoParts): number | null {
  if (a.hour === undefined || b.hour === undefined) return null;
  // Offsets must match, otherwise the wall-clock difference is not the duration.
  if ((a.offset ?? '') !== (b.offset ?? '')) return null;
  const start = Date.UTC(a.year, a.month - 1, a.day, a.hour, a.minute ?? 0);
  const end = Date.UTC(b.year, b.month - 1, b.day, b.hour, b.minute ?? 0);
  const mins = (end - start) / 60000;
  return mins > 0 ? mins : null;
}

function formatDuration(mins: number): string {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}

/** Step a date back one day, for rendering exclusive all-day end dates. */
function previousDay(p: IsoParts): IsoParts {
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day));
  d.setUTCDate(d.getUTCDate() - 1);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/**
 * Render the "When" line for an event.
 *
 * `allDay` end dates are treated as exclusive — that is how both the Google
 * Calendar API and Microsoft Graph interpret them, and the Google handler
 * passes `endDate` through verbatim — so we step back one day to show the
 * inclusive last day the user actually sees on their calendar.
 */
export function formatEventWhen(input: {
  start?: string;
  end?: string;
  allDay?: boolean;
  timeZone?: string;
}): string | null {
  const { start, end, allDay, timeZone } = input;
  if (!start && !end) return null;

  const ps = start ? parseIsoParts(start) : null;
  const pe = end ? parseIsoParts(end) : null;

  // Unparseable input: echo verbatim rather than guessing or throwing.
  if ((start && !ps) || (end && !pe)) {
    return [start, end].filter(Boolean).join(' → ');
  }

  const isAllDay = allDay === true || (ps !== null && ps.hour === undefined);

  if (isAllDay) {
    if (!ps) return end ?? null;
    const lastDay = pe && !sameDay(ps, pe) ? previousDay(pe) : null;
    if (!lastDay || sameDay(ps, lastDay)) {
      return `${formatDate(ps)} (all day)`;
    }
    const sameYear = ps.year === lastDay.year;
    return `${formatDate(ps, { weekday: false, year: !sameYear })} – ${formatDate(lastDay, {
      weekday: false,
    })} (all day)`;
  }

  if (!ps) return end ?? null;

  const zone = zoneLabel(ps, timeZone);
  const zoneSuffix = zone ? ` (${zone})` : '';

  if (!pe) {
    return `${formatDate(ps)} · ${formatTime(ps)}${zoneSuffix}`;
  }

  if (sameDay(ps, pe)) {
    const mins = durationMinutes(ps, pe);
    const dur = mins ? ` · ${formatDuration(mins)}` : '';
    return `${formatDate(ps)} · ${formatTime(ps)} – ${formatTime(pe)}${zoneSuffix}${dur}`;
  }

  return `${formatDate(ps, { weekday: false })} ${formatTime(ps)} → ${formatDate(pe, {
    weekday: false,
  })} ${formatTime(pe)}${zoneSuffix}`;
}

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------

const RESPONSE_LABELS: Record<string, string> = {
  accept: '✅ Accept',
  tentativelyAccept: '❔ Tentative',
  decline: '❌ Decline',
};

const SEND_UPDATES_LABELS: Record<string, string> = {
  all: 'all guests',
  externalOnly: 'external guests only',
  none: 'nobody',
};

/** Normalize Google and Outlook argument shapes into one preview model. */
function normalizeCalendarArgs(approval: ApprovalRequest) {
  const a = approval.arguments as Record<string, unknown>;
  const str = (v: unknown): string | undefined =>
    typeof v === 'string' && v.length > 0 ? v : undefined;

  const description =
    str(a.description) ??
    str(a.body) ??
    (typeof a.htmlBody === 'string' ? htmlToText(a.htmlBody) : undefined);

  // Google uses startTime/endTime (offset-bearing) or startDate/endDate for
  // all-day; Outlook uses startDateTime/endDateTime plus a separate timeZone.
  const allDay = a.allDay === true || a.isAllDay === true;

  return {
    calendarId: str(a.calendarId),
    eventId: str(a.eventId),
    title: str(a.summary) ?? str(a.subject),
    start: str(a.startTime) ?? str(a.startDateTime) ?? str(a.startDate),
    end: str(a.endTime) ?? str(a.endDateTime) ?? str(a.endDate),
    allDay: allDay || (a.startDate !== undefined && a.startTime === undefined),
    timeZone: str(a.timeZone),
    location: str(a.location),
    attendees: Array.isArray(a.attendees) ? a.attendees.map(String) : [],
    description,
    online: a.conferenceData === true ? 'Google Meet' : a.isOnlineMeeting === true ? 'Teams meeting' : undefined,
    recurrence: Array.isArray(a.recurrence)
      ? a.recurrence.map(String).join('; ')
      : a.recurrence && typeof a.recurrence === 'object'
      ? 'Recurring'
      : undefined,
    sendUpdates: str(a.sendUpdates),
    response: str(a.response),
    comment: str(a.comment),
  };
}

function attendeesLine(attendees: string[]): string | null {
  if (attendees.length === 0) return null;
  const shown = attendees.slice(0, ATTENDEE_PREVIEW_LIMIT);
  const extra = attendees.length - shown.length;
  const list = escapeHtml(shown.join(', ')) + (extra > 0 ? ` +${extra} more` : '');
  return `<b>Guests:</b> ${list} (${attendees.length})`;
}

/**
 * The event an update, delete or invite response acts on, as the calendar has
 * it now. Those tools carry only an event id, so the notifier reads the event
 * (see resolveCalendarEvent in ./calendar-summary.ts) and passes it in.
 */
export interface CalendarEventSnapshot {
  title?: string;
  /** ISO start and end, in the same shapes the tool arguments use. */
  start?: string;
  end?: string;
  allDay?: boolean;
  /** Named zone of start/end when they carry no offset (Outlook). */
  timeZone?: string;
  location?: string;
  online?: string;
  attendees: string[];
  organizer?: string;
  /** A repeating event's whole series, or one occurrence of one. */
  repeats?: 'series' | 'occurrence';
}

/** A field as it will be, and as it was when the approval changes it. */
export interface CalendarFieldChange {
  value?: string;
  was?: string;
}

/**
 * What a calendar approval would do, resolved for display. Shared by the
 * Telegram message and the dashboard's approvals page.
 */
export interface CalendarApprovalView {
  action: 'create' | 'update' | 'delete' | 'respond';
  /** The approval names an event that could not be read; only the arguments are shown. */
  unresolved: boolean;
  response?: string;
  calendarId?: string;
  title: CalendarFieldChange;
  when: CalendarFieldChange;
  where: CalendarFieldChange;
  /** The guest list as it will be after the call. */
  attendees: string[];
  guestsAdded: string[];
  guestsRemoved: string[];
  organizer?: string;
  /** A recurrence rule the arguments set. */
  recurrence?: string;
  /** What acting on a repeating event reaches. */
  repeatsNote?: string;
  sendUpdates?: string;
  /** Shown only when the event itself could not be: an opaque id is no preview. */
  eventId?: string;
  /** The description being written, or the comment sent with a response. */
  description?: string;
  /** Update only: which of the fields above differ from the event as it is. */
  changes: string[];
}

/**
 * Work out what a calendar approval would do. `existing` is the event it acts
 * on: undefined when none was looked up (a new event, or a caller that does no
 * lookup), null when the lookup failed.
 */
export function describeCalendarApproval(
  approval: ApprovalRequest,
  existing?: CalendarEventSnapshot | null
): CalendarApprovalView {
  const e = normalizeCalendarArgs(approval);
  const args = (approval.arguments ?? {}) as Record<string, unknown>;
  const action: CalendarApprovalView['action'] = approval.tool.endsWith('_delete_event')
    ? 'delete'
    : approval.tool.endsWith('_update_event')
    ? 'update'
    : approval.tool === 'outlook_cal_respond_to_event'
    ? 'respond'
    : 'create';
  const event = action === 'create' ? undefined : existing ?? undefined;
  const isUpdate = action === 'update';

  const changes: string[] = [];
  /** The field as proposed, falling back to the event's own; records a difference. */
  const field = (name: string, proposed: string | undefined, current: string | undefined): CalendarFieldChange => {
    if (!event) return { value: proposed };
    if (!isUpdate || !proposed || proposed === current) return { value: current };
    changes.push(name);
    return { value: proposed, was: current };
  };

  const currentWhen =
    event && formatEventWhen({ start: event.start, end: event.end, allDay: event.allDay, timeZone: event.timeZone });
  // An update may move one end only; the other stays where the event has it.
  // outlook_cal_update_event sends a time without a zone as UTC.
  const proposedWhen =
    e.start || e.end
      ? formatEventWhen({
          start: e.start ?? event?.start,
          end: e.end ?? event?.end,
          allDay: e.start ? e.allDay : event?.allDay ?? e.allDay,
          timeZone: e.timeZone ?? (event && approval.tool === 'outlook_cal_update_event' ? 'UTC' : undefined),
        })
      : null;

  const joinWhere = (location?: string, online?: string) => [location, online].filter(Boolean).join(' · ') || undefined;
  const proposedWhere =
    e.location || e.online ? joinWhere(e.location ?? event?.location, e.online ?? event?.online) : undefined;

  const title = field('title', e.title, event?.title);
  const when = field('time', proposedWhen ?? undefined, currentWhen ?? undefined);
  const where = field('place', proposedWhere, event && joinWhere(event.location, event.online));

  // Both providers replace the guest list with the one given, so an empty
  // list is a change too: it removes everyone.
  const guestsGiven = Array.isArray(args.attendees) && (isUpdate || e.attendees.length > 0);
  let attendees = guestsGiven ? e.attendees : event?.attendees ?? [];
  let guestsAdded: string[] = [];
  let guestsRemoved: string[] = [];
  if (event && isUpdate && guestsGiven) {
    const lower = (list: string[]) => new Set(list.map((a) => a.toLowerCase()));
    const before = lower(event.attendees);
    const after = lower(e.attendees);
    guestsAdded = e.attendees.filter((a) => !before.has(a.toLowerCase()));
    guestsRemoved = event.attendees.filter((a) => !after.has(a.toLowerCase()));
    if (guestsAdded.length > 0 || guestsRemoved.length > 0) changes.push('guests');
  } else if (event && !isUpdate) {
    attendees = event.attendees;
  }

  if (event && isUpdate && e.description) changes.push('description');
  if (event && isUpdate && e.recurrence) changes.push('recurrence');

  const repeatsNote =
    event?.repeats === 'occurrence'
      ? 'One occurrence of a repeating event'
      : event?.repeats === 'series'
      ? action === 'delete'
        ? 'Repeating event: this deletes every occurrence'
        : action === 'respond'
        ? 'Repeating event: this answers for the whole series'
        : 'Repeating event: this changes every occurrence'
      : undefined;

  return {
    action,
    unresolved: action !== 'create' && existing === null,
    response: action === 'respond' ? e.response : undefined,
    calendarId: e.calendarId && e.calendarId !== 'primary' ? e.calendarId : undefined,
    title,
    when,
    where,
    attendees,
    guestsAdded,
    guestsRemoved,
    organizer: action === 'delete' || action === 'respond' ? event?.organizer : undefined,
    recurrence: e.recurrence,
    repeatsNote,
    sendUpdates: e.sendUpdates,
    eventId: event ? undefined : e.eventId,
    description: e.description ?? e.comment,
    changes,
  };
}

/**
 * Rich Telegram preview for calendar write approvals
 * (calendar_* / outlook_cal_*). Exported for unit testing without a live bot.
 *
 * `existing` is the event an update, delete or response acts on — see
 * describeCalendarApproval. With it the message names the event and shows what
 * changes; without it the message can show only the arguments and the event id.
 */
export function formatCalendarApprovalMessage(
  approval: ApprovalRequest,
  existing?: CalendarEventSnapshot | null
): FormattedApproval {
  const v = describeCalendarApproval(approval, existing);
  const isUpdate = v.action === 'update';
  const isDelete = v.action === 'delete';
  const resolved = v.action !== 'create' && Boolean(existing);

  let heading: string;
  if (isDelete) heading = '🗑 <b>Delete event</b>';
  else if (isUpdate) heading = '✏️ <b>Update event</b>';
  else if (v.action === 'respond') heading = '📩 <b>Respond to invite</b>';
  else heading = '📅 <b>New event</b>';

  const line = (label: string, change: CalendarFieldChange): string | null =>
    change.value
      ? `<b>${label}:</b> ` +
        (change.was ? `<s>${escapeHtml(change.was)}</s> → ` : '') +
        escapeHtml(change.value)
      : null;

  const lines = [
    heading,
    v.unresolved
      ? '⚠️ <b>Could not load this event.</b> Approve only if you recognise it.'
      : null,
    v.response ? `<b>Response:</b> ${RESPONSE_LABELS[v.response] ?? escapeHtml(v.response)}` : null,
    v.calendarId ? `<b>Calendar:</b> ${escapeHtml(v.calendarId)}` : null,
    line('Title', v.title),
    line('When', v.when),
    line('Where', v.where),
    attendeesLine(v.attendees),
    v.guestsAdded.length > 0 ? `➕ <b>Added:</b> ${escapeHtml(previewList(v.guestsAdded))}` : null,
    v.guestsRemoved.length > 0 ? `➖ <b>Removed:</b> ${escapeHtml(previewList(v.guestsRemoved))}` : null,
    v.organizer ? `<b>Organizer:</b> ${escapeHtml(v.organizer)}` : null,
    v.recurrence ? `🔁 <b>Repeats:</b> ${escapeHtml(v.recurrence)}` : null,
    v.repeatsNote ? `🔁 ${escapeHtml(v.repeatsNote)}` : null,
    v.sendUpdates
      ? `<b>Notify:</b> ${escapeHtml(SEND_UPDATES_LABELS[v.sendUpdates] ?? v.sendUpdates)}`
      : null,
    v.eventId ? `<b>Event:</b> <code>${escapeHtml(v.eventId)}</code>` : null,
    `<b>Agent:</b> <code>${escapeHtml(approval.agentId)}</code>`,
    v.description && isUpdate && resolved ? '<b>New description:</b>' : null,
    v.description ? `<blockquote>${truncateBody(v.description)}</blockquote>` : null,
    isUpdate && resolved
      ? v.changes.length > 0
        ? `\n<i>Changes: ${v.changes.join(', ')}.</i>`
        : `\n<i>Nothing shown above changes.</i>`
      : null,
    isUpdate && !resolved ? `\n<i>Fields not listed are unchanged.</i>` : null,
    isDelete ? `\n<i>This cannot be undone.</i>` : null,
    ``,
    expiresLine(approval),
  ].filter(Boolean);

  return {
    text: lines.join('\n'),
    keyboard: approveDenyKeyboard(approval.id),
    parseMode: 'HTML',
  };
}

/** A list of addresses, cut to the same length as the guest line. */
function previewList(list: string[]): string {
  const shown = list.slice(0, ATTENDEE_PREVIEW_LIMIT);
  const extra = list.length - shown.length;
  return shown.join(', ') + (extra > 0 ? ` +${extra} more` : '');
}

/**
 * Render a Helm Admin write for approval, naming the agent it acts on.
 *
 * `target` is null when the tool creates an agent (there is nothing to look up
 * yet) or when the id did not resolve — the latter is worth showing plainly
 * rather than hiding, because an id that matches no agent of yours is itself
 * the most useful thing the message can tell you.
 */
export function formatAdminApprovalMessage(
  approval: ApprovalRequest,
  target: AdminTargetSummary | null
): FormattedApproval {
  const args = (approval.arguments ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

  const targetName = target
    ? `“${escapeHtml(target.name)}”`
    : str(args.agentId)
      ? `<i>unknown agent</i> <code>${escapeHtml(str(args.agentId) as string)}</code>`
      : '';

  const isDestroy = approval.tool === 'helm_admin_destroy_agent';
  const isCreate = approval.tool === 'helm_admin_create_agent';

  const headings: Record<string, string> = {
    helm_admin_create_agent: '✨ <b>Create agent</b>',
    helm_admin_destroy_agent: '⚠️ <b>Destroy agent</b>',
    helm_admin_rename_agent: '✏️ <b>Rename agent</b>',
    helm_admin_set_description: '✏️ <b>Change description</b>',
    helm_admin_set_status: '⏸ <b>Change status</b>',
    helm_admin_enable_service: '➕ <b>Give an agent access</b>',
    helm_admin_disable_service: '➖ <b>Remove an agent’s access</b>',
    helm_admin_set_permission_level: '🔑 <b>Change access level</b>',
    helm_admin_set_tool_permission: '🔧 <b>Change one tool</b>',
    helm_admin_reset_tool_permission: '↩️ <b>Reset a tool override</b>',
  };

  // The one line that says what is actually being decided.
  let action: string | null = null;
  switch (approval.tool) {
    case 'helm_admin_create_agent':
      action = `<b>Name:</b> ${escapeHtml(str(args.name) ?? '(unnamed)')}`;
      break;
    case 'helm_admin_rename_agent':
      action = `<b>New name:</b> ${escapeHtml(str(args.name) ?? '')}`;
      break;
    case 'helm_admin_set_description':
      action = str(args.description)
        ? `<b>New description:</b> ${escapeHtml(str(args.description) as string)}`
        : '<b>Description:</b> <i>cleared</i>';
      break;
    case 'helm_admin_set_status':
      action = `<b>New status:</b> ${escapeHtml(str(args.status) ?? '')}`;
      break;
    case 'helm_admin_enable_service':
    case 'helm_admin_disable_service':
      action = `<b>Service:</b> ${escapeHtml(str(args.serviceType) ?? '')}`;
      break;
    case 'helm_admin_set_permission_level':
      action = `<b>Service:</b> ${escapeHtml(str(args.serviceType) ?? '')} → ${escapeHtml(str(args.level) ?? '')}`;
      break;
    case 'helm_admin_set_tool_permission':
      action = `<b>Tool:</b> ${escapeHtml(str(args.toolName) ?? '')} → ${escapeHtml(str(args.permission) ?? '')}`;
      break;
    case 'helm_admin_reset_tool_permission':
      action = `<b>Tool:</b> ${escapeHtml(str(args.toolName) ?? '')} → service default`;
      break;
  }

  const lines = [
    headings[approval.tool] ?? '<b>Agent administration</b>',
    isCreate ? null : targetName ? `<b>Agent:</b> ${targetName}` : null,
    action,
    // On a destroy, what the agent currently holds is the clearest signal of
    // whether this is the right agent — and of what stops working afterwards.
    isDestroy && target?.services?.length
      ? `<b>Has access to:</b> ${escapeHtml(target.services.join(', '))}`
      : null,
    isCreate
      ? `\n<i>Its endpoint will require a token, so knowing its id is not enough to use it.</i>`
      : null,
    isDestroy
      ? `\n<i>This cannot be undone. All access is removed. Notes it saved to your memory are kept.</i>`
      : null,
    `\n<b>Requested by:</b> <code>${escapeHtml(approval.agentId)}</code>`,
    ``,
    expiresLine(approval),
  ].filter(Boolean);

  return {
    text: lines.join('\n'),
    keyboard: approveDenyKeyboard(approval.id),
    parseMode: 'HTML',
  };
}


/**
 * Skill-authoring approvals.
 *
 * A skill body is an instruction another agent follows literally, so the two
 * things worth surfacing are what the instruction says and how far it reaches.
 * A `scope: "system"` write reaches every account on the platform, and that has
 * to be the first thing on the screen — not a JSON key two hundred characters
 * into a truncated dump.
 */
export function formatSkillApprovalMessage(approval: ApprovalRequest): FormattedApproval {
  const args = (approval.arguments ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

  const isSystem = args.scope === 'system';
  const isDelete = approval.tool === 'skill_authoring_delete';

  const headings: Record<string, string> = {
    skill_authoring_create: '📝 <b>New skill</b>',
    // "Replace", not "edit": the tool overwrites the whole row, so what is being
    // approved includes the loss of the current text.
    skill_authoring_update: '✏️ <b>Replace a skill</b>',
    skill_authoring_delete: '🗑 <b>Delete a skill</b>',
    skill_authoring_assign: '➕ <b>Give an agent a skill</b>',
    skill_authoring_unassign: '➖ <b>Take a skill off an agent</b>',
  };

  const requires = Array.isArray(args.requires)
    ? (args.requires as unknown[]).filter((r): r is string => typeof r === 'string')
    : [];

  const body = str(args.body);
  const bodyPreview = body
    ? body.length > BODY_PREVIEW_LIMIT
      ? `${escapeHtml(body.slice(0, BODY_PREVIEW_LIMIT))}\n…`
      : escapeHtml(body)
    : null;

  const lines = [
    isSystem
      ? '🌐 <b>PLATFORM-WIDE</b>\nThis writes a Helm skill that <b>every account on the platform</b> can load.\n'
      : null,
    headings[approval.tool] ?? '<b>Skill authoring</b>',
    str(args.name) ? `<b>Name:</b> ${escapeHtml(str(args.name) as string)}` : null,
    str(args.slug) ? `<b>Slug:</b> <code>${escapeHtml(str(args.slug) as string)}</code>` : null,
    str(args.skill_id) ? `<b>Skill:</b> <code>${escapeHtml(str(args.skill_id) as string)}</code>` : null,
    str(args.agent_id) ? `<b>Agent:</b> <code>${escapeHtml(str(args.agent_id) as string)}</code>` : null,
    requires.length > 0 ? `<b>Requires:</b> ${escapeHtml(requires.join(', '))}` : null,
    bodyPreview ? `\n<blockquote>${bodyPreview}</blockquote>` : null,
    isDelete
      ? `\n<i>Removes it from every agent it is attached to. The body is not recoverable.</i>`
      : null,
    `\n<b>Requested by:</b> <code>${escapeHtml(approval.agentId)}</code>`,
    ``,
    expiresLine(approval),
  ].filter(Boolean);

  return {
    text: lines.join('\n'),
    keyboard: approveDenyKeyboard(approval.id),
    parseMode: 'HTML',
  };
}

/**
 * Thread approvals.
 *
 * Starting, closing and adding a watcher to a thread are all locked to owner
 * approval. A watcher is a standing instruction to scan the owner's mail or
 * meetings every 15 minutes, and its value is text the agent chose — so each
 * agent-supplied string is quoted, flattened and cut here, where it cannot read
 * as part of the sentence around it.
 */
export const THREAD_TOOLS = new Set(['thread_propose', 'thread_close', 'thread_add_watcher']);

export interface ThreadApprovalSummary {
  scopeName: string | null;
  /** The owner's active threads now; the soft cap is 5. */
  activeCount: number;
  threadTitle: string | null;
  watcherDescriptions: string[];
  /** thread_close only: each decision with its item and successor titles resolved. */
  decisions: Array<{ itemTitle: string | null; action: 'cancel' | 'carry'; successorTitle: string | null }>;
  /**
   * thread_close only: titles of the open items the agent gave no decision for,
   * which the close cancels. Null when they could not be loaded.
   */
  undecidedItems: string[] | null;
}

export const THREAD_SOFT_CAP = 5;
const AGENT_TEXT_LIMIT = 200;

/** Agent-supplied text on one line, cut at 200 characters, in curly quotes. Not HTML-escaped. */
export function quoteAgentText(value: unknown): string {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim();
  const cut = flat.length > AGENT_TEXT_LIMIT ? `${flat.slice(0, AGENT_TEXT_LIMIT)}…` : flat;
  return `“${cut}”`;
}

/** A watcher in plain words with every agent-supplied part quoted. Not HTML-escaped. */
export function describeWatcherForApproval(w: { kind?: unknown; value?: unknown; account?: unknown }): string {
  const inbox = w.account ? `account ${quoteAgentText(w.account)}` : 'the default Gmail account';
  const value = quoteAgentText(w.value);
  switch (w.kind) {
    case 'gmail_sender':
      return `scan ${inbox} for mail from ${value} every 15 minutes`;
    case 'gmail_query':
      return `scan ${inbox} for mail matching ${value} every 15 minutes`;
    case 'gmail_thread':
      return `scan ${inbox} for new messages in Gmail thread ${value} every 15 minutes`;
    case 'hx_project':
      return `scan Hermeneutix project ${value} for new sessions every 15 minutes`;
    case 'hx_meeting':
      return `scan Hermeneutix meeting ${value} for new sessions every 15 minutes`;
    default:
      return `watch ${quoteAgentText(w.kind)} ${value}`;
  }
}

/**
 * One line per close decision. Built from the agent's own decisions so a failed
 * summary lookup cannot hide what is being approved; resolved titles replace
 * the quoted ids when the summary has them. Not HTML-escaped.
 */
function closeDecisionLines(raw: unknown, resolved: ThreadApprovalSummary['decisions']): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return resolved.map((d) =>
      d.action === 'carry'
        ? `carry → ${d.successorTitle ?? '(unknown thread)'}: ${d.itemTitle ?? '(unknown item)'}`
        : `cancel: ${d.itemTitle ?? '(unknown item)'}`
    );
  }
  return raw.map((r, i) => {
    const d = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
    const item = resolved[i]?.itemTitle ?? `item ${quoteAgentText(d.item_id)}`;
    if (d.action !== 'carry') return `cancel: ${item}`;
    const to =
      resolved[i]?.successorTitle ??
      (typeof d.successor_thread_id === 'string' && d.successor_thread_id !== ''
        ? `thread ${quoteAgentText(d.successor_thread_id)}`
        : 'retrospective note');
    return `carry → ${to}: ${item}`;
  });
}

// Telegram rejects a message over 4096 characters and the owner then sees
// nothing; 4000 leaves room for the revision prefix. Raw HTML length is
// measured, which over-counts entities and so errs short.
const THREAD_MESSAGE_LIMIT = 4000;
const THREAD_TITLE_LIMIT = 200;
const THREAD_GOAL_LIMIT = 1000;
const THREAD_LINE_LIMIT = 500;
const THREAD_LIST_LIMIT = 10;
// The close's retrospective gets what the decision list leaves, but never less.
const RETRO_MIN = 300;

/** HTML-escaped, then cut at n characters without splitting an entity. */
function clipHtml(raw: string, n: number): string {
  const escaped = escapeHtml(raw);
  if (escaped.length <= n) return escaped;
  return `${escaped.slice(0, n).replace(/&[a-z]*$/, '')}…`;
}

/**
 * before + list + after, with the list cut to THREAD_LIST_LIMIT lines and then
 * to whatever fits in limit, and a "…and N more" line for the rest. before and
 * after are kept whole.
 */
function fitList(before: string[], list: string[], after: string[], limit: number): string[] {
  let shown = Math.min(list.length, THREAD_LIST_LIMIT);
  const build = () => [
    ...before,
    ...list.slice(0, shown),
    ...(shown < list.length ? [`…and ${list.length - shown} more`] : []),
    ...after,
  ];
  while (shown > 0 && build().join('\n').length > limit) shown--;
  return build();
}

export function formatThreadApprovalMessage(
  approval: ApprovalRequest,
  summary: ThreadApprovalSummary | null
): FormattedApproval {
  const args = (approval.arguments ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
  const kept = (lines: Array<string | null>): string[] => lines.filter((l): l is string => l !== null);
  const threadLine = () =>
    `<b>Thread:</b> ${summary?.threadTitle
      ? clipHtml(summary.threadTitle, THREAD_TITLE_LIMIT)
      : `<code>${clipHtml(str(args.thread_id) ?? '?', THREAD_TITLE_LIMIT)}</code>`}`;
  const footer = [
    `\n<b>Requested by:</b> <code>${escapeHtml(approval.agentId)}</code>`,
    ``,
    expiresLine(approval),
  ];

  let lines: string[];
  if (approval.tool === 'thread_propose') {
    const watchers = Array.isArray(args.watchers) ? (args.watchers as unknown[]) : [];
    const when = str(args.target_date) ? formatEventWhen({ start: str(args.target_date) as string, allDay: true }) : null;
    const active = summary?.activeCount;
    lines = fitList(
      kept([
        '🧵 <b>Start a thread</b>',
        `<b>Title:</b> ${clipHtml(str(args.title) ?? '(untitled)', THREAD_TITLE_LIMIT)}`,
        str(args.goal) ? `<b>Goal:</b> ${clipHtml(str(args.goal) as string, THREAD_GOAL_LIMIT)}` : null,
        `<b>Scope:</b> ${summary?.scopeName ? clipHtml(summary.scopeName, THREAD_TITLE_LIMIT) : '<i>unknown</i>'}`,
        str(args.target_date) ? `<b>Target date:</b> ${clipHtml(when ?? (str(args.target_date) as string), THREAD_TITLE_LIMIT)}` : null,
      ]),
      watchers.map((w) =>
        `👁 ${clipHtml(describeWatcherForApproval((w && typeof w === 'object' ? w : {}) as Record<string, unknown>), THREAD_LINE_LIMIT)}`
      ),
      kept([
        active !== undefined ? `\nActive threads: ${active} of ${THREAD_SOFT_CAP}` : null,
        active !== undefined && active >= THREAD_SOFT_CAP ? `⚠️ Over your limit of ${THREAD_SOFT_CAP}` : null,
        ...footer,
      ]),
      THREAD_MESSAGE_LIMIT,
    );
  } else if (approval.tool === 'thread_close') {
    const heading = ['🏁 <b>Close a thread</b>', threadLine()];
    const items = [
      ...closeDecisionLines(args.decisions, summary?.decisions ?? []),
      ...(summary?.undecidedItems ?? []).map((t) => `cancel: ${t}`),
    ].map((l) => clipHtml(l, THREAD_LINE_LIMIT));
    const after = kept([
      summary?.undecidedItems ? null : '⚠️ Any open item without a decision will be cancelled.',
      ...footer,
    ]);
    const retroOpen = '\n<b>Retrospective:</b>\n<blockquote>';
    const retroClose = '</blockquote>';
    // The list is fitted first, keeping RETRO_MIN back; the retrospective then
    // takes the room that is left, up to its own 3000-character cap.
    lines = fitList(heading, items, after, THREAD_MESSAGE_LIMIT - RETRO_MIN);
    const retro = str(args.retrospective);
    if (retro) {
      const room = THREAD_MESSAGE_LIMIT - lines.join('\n').length - retroOpen.length - retroClose.length - 2;
      const preview = clipHtml(retro, Math.min(BODY_PREVIEW_LIMIT, room));
      const cut = preview !== escapeHtml(retro);
      lines.splice(heading.length, 0, `${retroOpen}${cut ? `${preview.slice(0, -1)}\n…` : preview}${retroClose}`);
    }
  } else {
    lines = fitList(
      ['👁 <b>Watch for thread material</b>', threadLine()],
      [clipHtml(describeWatcherForApproval(args), THREAD_LINE_LIMIT)],
      footer,
      THREAD_MESSAGE_LIMIT,
    );
  }

  return {
    text: lines.join('\n'),
    keyboard: approveDenyKeyboard(approval.id),
    parseMode: 'HTML',
  };
}

/** A field being written, or null when the caller left it alone. */
function writtenField(args: Record<string, unknown>, key: string, label: string): string | null {
  const value = args[key];
  if (typeof value !== 'string') return null;
  if (value === '') return `<b>${label}:</b> <i>cleared</i>`;
  return `<b>${label}:</b> ${escapeHtml(value)}`;
}

/**
 * Approvals for changes to a person's Hermeneutix record.
 *
 * Shows every field in full, and says explicitly when a field is being
 * cleared or replaced, because "unchanged", "cleared" and "overwritten" look
 * identical in a JSON dump.
 */
export function formatHermeneutixApprovalMessage(approval: ApprovalRequest): FormattedApproval {
  const args = (approval.arguments ?? {}) as Record<string, unknown>;
  const profileId = typeof args.profile_id === 'string' ? args.profile_id : 'unknown';
  const projectId = typeof args.project_id === 'string' ? args.project_id : null;

  let heading: string;
  let body: Array<string | null>;

  switch (approval.tool) {
    case 'hermeneutix_set_role':
      heading = '👤 <b>Set someone\'s role</b>';
      body = [
        writtenField(args, 'name', 'Role'),
        writtenField(args, 'role_description', 'Responsible for'),
        writtenField(args, 'negative_prompt', 'Not responsible for'),
        '<i>Fields not listed here are left as they are.</i>',
      ];
      break;
    case 'hermeneutix_remove_from_project':
      heading = '🚪 <b>Remove someone from a project</b>';
      body = ['<i>Their profile and past meetings are untouched; they stop being a member.</i>'];
      break;
    case 'hermeneutix_update_profile':
      heading = '✏️ <b>Change a person\'s details</b>';
      body = [
        writtenField(args, 'name', 'Name'),
        writtenField(args, 'email', 'Email'),
        '<i>A profile is shared across every project, so this changes them everywhere.</i>',
      ];
      break;
    case 'hermeneutix_set_coaching_notes':
      heading = '📝 <b>Replace coaching notes</b>';
      body = [
        writtenField(args, 'coaching_notes', 'Notes'),
        '<i>This replaces the existing notes rather than adding to them.</i>',
      ];
      break;
    default:
      heading = '👤 <b>Change a person\'s record</b>';
      body = [];
  }

  const lines = [
    heading,
    '',
    `<b>Profile:</b> <code>${escapeHtml(profileId)}</code>`,
    projectId ? `<b>Project:</b> <code>${escapeHtml(projectId)}</code>` : null,
    '',
    ...body,
  ].filter((line): line is string => line !== null);

  return {
    text: lines.join('\n'),
    keyboard: [[
      { text: '✅ Approve', callback_data: `approve:${approval.id}` },
      { text: '❌ Deny', callback_data: `deny:${approval.id}` },
    ]],
    parseMode: 'HTML',
  };
}
