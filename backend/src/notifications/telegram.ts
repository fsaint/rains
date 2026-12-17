/**
 * Telegram notification transport for approval requests.
 *
 * A single Reins-wide bot (REINS_TELEGRAM_BOT_TOKEN) DMs the agent owner
 * when an approval is needed, with inline Approve / Deny buttons.
 */

import { client } from '../db/index.js';
import { createMagicLinkToken } from '../auth/index.js';
import { config } from '../config/index.js';
import type { ApprovalRequest } from '@reins/shared';
import {
  ADMIN_TOOLS,
  CALENDAR_TOOLS,
  EMAIL_TOOLS,
  SKILL_TOOLS,
  approveDenyKeyboard,
  escapeMarkdown,
  formatAdminApprovalMessage,
  formatSkillApprovalMessage,
  formatThreadApprovalMessage,
  THREAD_TOOLS,
  type ThreadApprovalSummary,
  formatBatchScope,
  escapeHtml,
  formatCalendarApprovalMessage,
  formatDraftSendApprovalMessage,
  formatEmailApprovalMessage,
  withCorrectionAffordance,
  withReplacementNotice,
  DRAFT_SEND_TOOLS,
  DRAFT_DELETE_TOOLS,
  DRAFT_DELETE_PREVIEW_LIMIT,
  formatDraftDeleteApprovalMessage,
  type DraftDeleteEntry,
  type AdminTargetSummary,
  type DraftSendSummary,
  type ReplySummary,
  type CalendarEventSnapshot,
  HERMENEUTIX_PEOPLE_TOOLS,
  formatHermeneutixApprovalMessage,
} from './approval-format.js';
import { MAX_REVISIONS } from '../approvals/queue.js';
import { getThreadApprovalSummary } from '../services/threads.js';
import { resolveDraftSendSummary, resolveGmailDraftSummary, resolveOutlookReplySummary } from './email-summary.js';
import { calendarApprovalNeedsEvent, resolveCalendarEvent } from './calendar-summary.js';
import { resolveApprovalPreview, formatPreviewApprovalMessage, type ApprovalPreview } from './previews/index.js';

// Re-exported so existing callers and tests can keep importing from the
// transport module; the formatters themselves live in ./approval-format.ts.
export { formatCalendarApprovalMessage, formatEmailApprovalMessage };

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: 'Anthropic Claude',
  'openai-codex': 'OpenAI',
  minimax: 'MiniMax',
  fly: 'Fly.io',
  docker: 'Docker',
  gmail: 'Gmail',
  drive: 'Google Drive',
  calendar: 'Google Calendar',
  github: 'GitHub',
  linear: 'Linear',
  notion: 'Notion',
  'outlook-mail': 'Outlook Mail',
  'outlook-calendar': 'Outlook Calendar',
  microsoft: 'Microsoft',
  hermeneutix: 'Hermeneutix',
};

// Providers that use a direct external link for key renewal (not OAuth)
const PROVIDER_KEY_RENEWAL_URL: Record<string, string> = {
  minimax: 'https://platform.minimax.io',
};

const BOT_TOKEN = config.reisTelegramBotToken;
const WEBHOOK_SECRET = config.reisTelegramWebhookSecret;
const WEBHOOK_URL =
  process.env.REINS_TELEGRAM_WEBHOOK_URL ||
  (config.publicUrl ? `${config.publicUrl}/api/webhooks/telegram` : null);

const LINK_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const LINK_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // unambiguous chars

interface TelegramMessage {
  message_id: number;
  chat: { id: number };
}

interface TelegramUpdate {
  update_id?: number;
  message?: {
    message_id: number;
    from?: { id: number; username?: string };
    chat: { id: number; type: string };
    text?: string;
    /** Set when the user replies — used to correlate correction feedback to an approval */
    reply_to_message?: { message_id: number };
  };
  callback_query?: {
    id: string;
    from: { id: number; username?: string };
    message?: { message_id: number; chat: { id: number } };
    data?: string;
  };
}

export class TelegramNotifier {
  private botUsername: string | null = null;

  isConfigured(): boolean {
    return !!BOT_TOKEN;
  }

  async init(): Promise<void> {
    if (!this.isConfigured()) return;
    try {
      const me = await this.callApi<{ username: string }>('getMe', {});
      this.botUsername = me.username;
      console.log(`Telegram bot initialized: @${this.botUsername}`);
    } catch (err) {
      console.error('Telegram init failed (bot will be unavailable):', err);
    }
  }

  async setupWebhook(): Promise<void> {
    if (!this.isConfigured()) return;
    if (!WEBHOOK_URL) {
      console.warn('Telegram: no webhook URL configured (set REINS_TELEGRAM_WEBHOOK_URL or REINS_PUBLIC_URL)');
      return;
    }
    try {
      await this.callApi('setWebhook', {
        url: WEBHOOK_URL,
        secret_token: WEBHOOK_SECRET,
        allowed_updates: ['message', 'callback_query'],
      });
      console.log(`Telegram webhook set: ${WEBHOOK_URL}`);
    } catch (err) {
      console.error('Telegram: setWebhook failed:', err);
    }
  }

  async getBotUsername(): Promise<string | null> {
    return this.botUsername;
  }

  // -------------------------------------------------------------------------
  // Approval notifications
  // -------------------------------------------------------------------------

  /**
   * The approval message for a tool call, with everything it names looked up.
   * Used for the Telegram send, and by the dashboard for the tools whose only
   * preview is this text (see GET /api/approvals/:id/preview).
   */
  async renderApprovalMessage(
    approval: ApprovalRequest,
    magicLinkUrl: string | null = null
  ): Promise<{
    text: string;
    keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>>;
    parseMode?: 'Markdown' | 'HTML';
  }> {
    // Resolved here rather than inside the formatter, which stays pure and
    // synchronous. Only the tools that need a lookup pay for it.
    const adminTarget = ADMIN_TOOLS.has(approval.tool)
      ? await this.resolveAdminTargetSummary(approval)
      : null;
    const draftSummary = DRAFT_SEND_TOOLS.has(approval.tool)
      ? await this.resolveDraftSendSummary(approval)
      : null;
    const threadSummary = THREAD_TOOLS.has(approval.tool)
      ? await this.resolveThreadSummary(approval)
      : null;
    const draftDeletes = DRAFT_DELETE_TOOLS.has(approval.tool)
      ? await this.resolveDraftDeleteEntries(approval)
      : null;
    // A reply is addressed by the message it answers; its arguments name no one.
    const replySummary = approval.tool === 'outlook_mail_reply'
      ? await resolveOutlookReplySummary(approval)
      : null;
    // An update, delete or invite response names its event by id alone.
    // undefined: nothing to look up. null: the lookup failed, and the message says so.
    const calendarEvent = calendarApprovalNeedsEvent(approval)
      ? await resolveCalendarEvent(approval)
      : undefined;
    // Tools with no formatter of their own: look up what their ids name.
    // null for a tool with no builder, which then gets the generic message.
    const preview = await resolveApprovalPreview(approval);
    const formatted = this.formatApprovalMessage(approval, magicLinkUrl, adminTarget, draftSummary, threadSummary, draftDeletes, replySummary, calendarEvent, preview);

    // reauth and telegram_group are not agent tool calls; nothing replaces them.
    if (approval.tool === 'reauth' || approval.tool === 'telegram_group') return formatted;
    const otherPending = await this.countOtherPending(approval);
    return withReplacementNotice(approval, formatted, otherPending);
  }

  /** How many other requests for the same tool this agent has pending. */
  private async countOtherPending(approval: ApprovalRequest): Promise<number> {
    try {
      const { approvalQueue } = await import('../approvals/queue.js');
      const { total } = await approvalQueue.listPendingSiblings(approval.agentId, approval.tool, approval.id, 1);
      return total;
    } catch {
      return 0;
    }
  }

  async notifyApprovalRequest(approval: ApprovalRequest): Promise<void> {
    if (!this.isConfigured()) {
      console.warn(`[telegram] notifyApprovalRequest: bot not configured (REINS_TELEGRAM_BOT_TOKEN missing)`);
      return;
    }

    const owner = await this.getOwner(approval.agentId);
    if (!owner) {
      console.warn(`[telegram] notifyApprovalRequest: no owner found for agent ${approval.agentId} — user may not have linked their Telegram account`);
      return;
    }

    try {
      const magicLinkUrl = approval.tool === 'reauth'
        ? this.buildMagicLinkUrl(owner.userId, approval.id)
        : null;
      const { text, keyboard, parseMode } = await this.renderApprovalMessage(approval, magicLinkUrl);
      const sent = await this.sendMessage(owner.chatId, text, {
        parse_mode: parseMode ?? 'Markdown',
        reply_markup: { inline_keyboard: keyboard },
      });

      // Persist telegram_chat_id + telegram_message_id on the approval row
      await client.execute({
        sql: `UPDATE approvals SET telegram_chat_id = ?, telegram_message_id = ? WHERE id = ?`,
        args: [String(sent.chat.id), String(sent.message_id), approval.id],
      });
    } catch (err) {
      console.error(`Telegram: failed to notify approval ${approval.id}:`, err);
    }
  }

  async notifyApprovalResolved(approval: ApprovalRequest): Promise<void> {
    if (!this.isConfigured()) return;
    if (!approval.telegramChatId || !approval.telegramMessageId) return;

    try {
      const text = this.formatResolvedMessage(approval);
      await this.editMessageText(approval.telegramChatId, approval.telegramMessageId, text, {
        parse_mode: 'Markdown',
      });
    } catch (err) {
      // Non-critical — message may have been deleted
      console.error(`Telegram: failed to edit resolved message for approval ${approval.id}:`, err);
    }
  }

  // -------------------------------------------------------------------------
  // Link flow
  // -------------------------------------------------------------------------

  async createLinkCode(userId: string): Promise<{ code: string; url: string }> {
    if (!this.isConfigured()) throw new Error('Telegram bot not configured');

    // Clean up expired codes opportunistically
    await client.execute({
      sql: `DELETE FROM telegram_link_codes WHERE expires_at < ?`,
      args: [new Date().toISOString()],
    });

    // Generate a unique 6-char code
    let code: string;
    let attempts = 0;
    do {
      code = Array.from({ length: 6 }, () =>
        LINK_CODE_CHARS[Math.floor(Math.random() * LINK_CODE_CHARS.length)]
      ).join('');
      attempts++;
      if (attempts > 20) throw new Error('Failed to generate unique link code');
    } while (await this.codeExists(code));

    const now = new Date();
    const expiresAt = new Date(now.getTime() + LINK_CODE_TTL_MS);

    await client.execute({
      sql: `INSERT INTO telegram_link_codes (code, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)`,
      args: [code, userId, expiresAt.toISOString(), now.toISOString()],
    });

    const username = this.botUsername ?? 'reins_notifications_bot';
    return { code, url: `https://t.me/${username}?start=${code}` };
  }

  async redeemLinkCode(code: string, chatId: string): Promise<{ userId: string } | null> {
    const result = await client.execute({
      sql: `SELECT user_id, expires_at FROM telegram_link_codes WHERE code = ?`,
      args: [code],
    });

    if (result.rows.length === 0) return null;
    const row = result.rows[0];

    if (new Date(row.expires_at as string) < new Date()) {
      await client.execute({ sql: `DELETE FROM telegram_link_codes WHERE code = ?`, args: [code] });
      return null;
    }

    const userId = row.user_id as string;

    // Link the chat to the user
    await client.execute({
      sql: `UPDATE users SET telegram_chat_id = ? WHERE id = ?`,
      args: [chatId, userId],
    });

    // Delete used code
    await client.execute({ sql: `DELETE FROM telegram_link_codes WHERE code = ?`, args: [code] });

    return { userId };
  }

  async unlinkUser(userId: string): Promise<void> {
    await client.execute({
      sql: `UPDATE users SET telegram_chat_id = NULL WHERE id = ?`,
      args: [userId],
    });
  }

  // -------------------------------------------------------------------------
  // Webhook dispatch
  // -------------------------------------------------------------------------

  async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (update.message?.text?.startsWith('/start ')) {
      await this.handleStartCommand(update);
    } else if (update.callback_query) {
      await this.handleCallbackQuery(update.callback_query);
    } else if (update.message) {
      // A reply may carry correction feedback for a pending approval.
      await this.handleCorrectionReply(update.message);
    }
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private async handleStartCommand(update: TelegramUpdate): Promise<void> {
    const msg = update.message!;
    const chatId = String(msg.chat.id);
    const code = msg.text!.replace('/start ', '').trim();

    if (!code) {
      await this.sendMessage(chatId, 'Send this link from the Reins dashboard to connect your account.', {});
      return;
    }

    const result = await this.redeemLinkCode(code, chatId);
    if (!result) {
      await this.sendMessage(chatId, 'That link has expired or is invalid. Generate a new one from the Reins dashboard.', {});
      return;
    }

    const userResult = await client.execute({
      sql: `SELECT email FROM users WHERE id = ?`,
      args: [result.userId],
    });
    const email = (userResult.rows[0]?.email as string) ?? result.userId;

    await this.sendMessage(chatId, `Connected to Reins as *${email}*.\n\nYou'll now receive approval requests here with inline Approve / Deny buttons.`, {
      parse_mode: 'Markdown',
    });
  }

  private async handleCallbackQuery(
    cb: NonNullable<TelegramUpdate['callback_query']>
  ): Promise<void> {
    const callbackId = cb.id;
    const data = cb.data ?? '';
    const fromChatId = String(cb.from.id);

    // Telegram group behavior: tg:<approvalId>:all|mention|ignore
    const tgMatch = data.match(/^tg:([^:]+):(all|mention|ignore)$/);
    if (tgMatch) {
      const [, approvalId, behavior] = tgMatch;

      // Verify ownership
      const approvalResult = await client.execute({
        sql: `SELECT a.id, ag.user_id, u.telegram_chat_id as owner_chat_id
              FROM approvals a
              JOIN agents ag ON ag.id = a.agent_id
              JOIN users u ON u.id = ag.user_id
              WHERE a.id = ?`,
        args: [approvalId],
      });

      if (approvalResult.rows.length === 0) {
        await this.answerCallbackQuery(callbackId, { text: 'Approval not found.' });
        return;
      }

      const ownerChatId = approvalResult.rows[0].owner_chat_id as string | null;
      if (!ownerChatId || ownerChatId !== fromChatId) {
        await this.answerCallbackQuery(callbackId, { text: 'You are not authorized to configure this agent.' });
        return;
      }

      const { approvalQueue } = await import('../approvals/queue.js');

      if (behavior === 'ignore') {
        await approvalQueue.reject(approvalId, `telegram:${fromChatId}`, 'User chose to ignore this group');
        await this.answerCallbackQuery(callbackId, { text: 'Group ignored.' });
      } else {
        // behavior is 'all' or 'mention' — stored as resolutionComment
        await approvalQueue.approve(approvalId, `telegram:${fromChatId}`, behavior);
        const toast = behavior === 'all' ? 'Bot will respond to all messages' : 'Bot will respond when @mentioned';
        await this.answerCallbackQuery(callbackId, { text: toast });
      }

      // Edit the original message to show the outcome
      if (cb.message) {
        const { approvalQueue: aq } = await import('../approvals/queue.js');
        const updated = await aq.get(approvalId);
        if (updated) {
          const text = this.formatResolvedMessage(updated);
          await this.editMessageText(
            String(cb.message.chat.id),
            String(cb.message.message_id),
            text,
            { parse_mode: 'Markdown' }
          ).catch(() => {});
        }
      }
      return;
    }

    // Expected format: ap:<approvalId>:approve | deny | changes
    const match = data.match(/^ap:([^:]+):(approve|deny|changes)$/);
    if (!match) {
      await this.answerCallbackQuery(callbackId, { text: 'Unknown action.' });
      return;
    }

    const [, approvalId, action] = match;

    // Load approval + verify ownership
    const approvalResult = await client.execute({
      sql: `SELECT a.*, ag.user_id, u.telegram_chat_id as owner_chat_id
            FROM approvals a
            JOIN agents ag ON ag.id = a.agent_id
            JOIN users u ON u.id = ag.user_id
            WHERE a.id = ?`,
      args: [approvalId],
    });

    if (approvalResult.rows.length === 0) {
      await this.answerCallbackQuery(callbackId, { text: 'Approval not found.' });
      return;
    }

    const row = approvalResult.rows[0];
    const ownerChatId = row.owner_chat_id as string | null;

    // Verify the callback came from the linked user
    if (!ownerChatId || ownerChatId !== fromChatId) {
      await this.answerCallbackQuery(callbackId, { text: 'You are not authorized to resolve this request.' });
      return;
    }

    // Dynamically import to avoid circular dependency
    const { approvalQueue } = await import('../approvals/queue.js');

    // "Request changes" collects free text before resolving anything, so it
    // returns early: the approval stays pending and its keyboard must survive
    // (editMessageText unconditionally clears the inline keyboard).
    if (action === 'changes') {
      await this.promptForCorrection(callbackId, approvalId, row, cb);
      return;
    }

    let resolved: boolean;
    if (action === 'approve') {
      resolved = await approvalQueue.approve(approvalId, `telegram:${fromChatId}`);
    } else {
      resolved = await approvalQueue.reject(approvalId, `telegram:${fromChatId}`, 'Denied via Telegram');
    }

    if (!resolved) {
      // Already handled by another surface
      const currentApproval = await approvalQueue.get(approvalId);
      if (currentApproval && cb.message) {
        const text = this.formatResolvedMessage(currentApproval);
        await this.editMessageText(
          String(cb.message.chat.id),
          String(cb.message.message_id),
          text,
          { parse_mode: 'Markdown' }
        );
      }
      await this.answerCallbackQuery(callbackId, {
        text: currentApproval?.status === 'cancelled'
          ? 'The agent withdrew this request. Nothing ran.'
          : 'Already handled.',
      });
      return;
    }

    // Edit message to show outcome
    if (cb.message) {
      const currentApproval = await approvalQueue.get(approvalId);
      if (currentApproval) {
        const text = this.formatResolvedMessage(currentApproval);
        await this.editMessageText(
          String(cb.message.chat.id),
          String(cb.message.message_id),
          text,
          { parse_mode: 'Markdown' }
        );
      }
    }

    const toast = action === 'approve' ? 'Approved' : 'Denied';
    await this.answerCallbackQuery(callbackId, { text: toast });
  }

  // -------------------------------------------------------------------------
  // Request-changes flow
  // -------------------------------------------------------------------------

  /**
   * Ask the user what the agent should change. Posts a ForceReply prompt and
   * records its message_id so the eventual reply can be correlated back to this
   * approval. The approval itself stays pending — if the user never replies it
   * expires on the normal schedule.
   */
  private async promptForCorrection(
    callbackId: string,
    approvalId: string,
    row: Record<string, unknown>,
    cb: NonNullable<TelegramUpdate['callback_query']>
  ): Promise<void> {
    if (row.status !== 'pending') {
      await this.answerCallbackQuery(callbackId, { text: 'Already handled.' });
      return;
    }

    if (Number(row.revision ?? 0) >= MAX_REVISIONS) {
      await this.answerCallbackQuery(callbackId, { text: 'Revision limit reached — approve or deny.' });
      return;
    }

    const chatId = cb.message ? String(cb.message.chat.id) : null;
    if (!chatId) {
      await this.answerCallbackQuery(callbackId, { text: 'Cannot reply in this chat.' });
      return;
    }

    try {
      const sent = await this.sendMessage(chatId, 'What should the agent change?', {
        reply_to_message_id: cb.message!.message_id,
        reply_markup: {
          force_reply: true,
          input_field_placeholder: 'e.g. drop Bob, make it shorter',
        },
      });

      await client.execute({
        sql: `UPDATE approvals SET telegram_prompt_message_id = ? WHERE id = ?`,
        args: [String(sent.message_id), approvalId],
      });

      await this.answerCallbackQuery(callbackId, { text: 'Reply with what to change.' });
    } catch (err) {
      console.error(`[telegram] failed to prompt for correction on ${approvalId}:`, err);
      await this.answerCallbackQuery(callbackId, { text: 'Could not start the reply. Try again.' });
    }
  }

  /**
   * Handle a reply that carries correction feedback for a pending approval.
   *
   * Correlates on the replied-to message: either the ForceReply prompt, or the
   * approval message itself (so replying directly, without tapping the button,
   * also works).
   *
   * If the reply is not about an approval, this method returns silently without
   * taking any action.
   */
  private async handleCorrectionReply(
    msg: NonNullable<TelegramUpdate['message']>
  ): Promise<void> {
    const repliedTo = msg.reply_to_message?.message_id;
    const feedback = msg.text?.trim();
    if (!repliedTo || !feedback) return;

    const chatId = String(msg.chat.id);

    const result = await client.execute({
      sql: `SELECT a.id, a.status, a.revision, ag.user_id, u.telegram_chat_id as owner_chat_id
            FROM approvals a
            JOIN agents ag ON ag.id = a.agent_id
            JOIN users u ON u.id = ag.user_id
            WHERE a.telegram_chat_id = ?
              AND (a.telegram_prompt_message_id = ? OR a.telegram_message_id = ?)
            LIMIT 1`,
      args: [chatId, String(repliedTo), String(repliedTo)],
    });

    const row = result.rows[0];
    if (!row) return;

    // Only the linked owner may steer the agent.
    const ownerChatId = row.owner_chat_id as string | null;
    if (!ownerChatId || ownerChatId !== String(msg.from?.id ?? '')) {
      await this.sendMessage(chatId, 'You are not authorized to resolve this request.', {});
      return;
    }

    const { approvalQueue } = await import('../approvals/queue.js');
    const outcome = await approvalQueue.requestChanges(
      row.id as string,
      `telegram:${msg.from!.id}`,
      feedback
    );

    if (outcome === 'cap_reached') {
      await this.sendMessage(chatId, 'Revision limit reached — please approve or deny this one.', {});
    } else if (outcome === 'not_pending') {
      await this.sendMessage(chatId, 'That request was already handled.', {});
    } else {
      await this.sendMessage(chatId, '✏️ Sent back to your agent. It will revise and ask again.', {});
    }
  }

  /**
   * Look up the agent a Helm Admin tool is acting on, so the approval can name
   * it instead of showing a bare id.
   *
   * Returns null when the tool creates an agent (nothing exists yet) or when the
   * id matches nothing — and the second case is deliberately not hidden: an id
   * that resolves to no agent of yours is the single most useful thing the
   * message can tell you.
   */
  /** What a send-draft approval would deliver; see email-summary.ts. */
  private async resolveDraftSendSummary(approval: ApprovalRequest): Promise<DraftSendSummary | null> {
    return resolveDraftSendSummary(approval);
  }

  /** The drafts a delete approval names, each resolved as far as possible. */
  private async resolveDraftDeleteEntries(approval: ApprovalRequest): Promise<DraftDeleteEntry[]> {
    const args = approval.arguments as
      | { draftIds?: unknown; draftId?: unknown; account?: string }
      | undefined;
    const ids = Array.isArray(args?.draftIds)
      ? args.draftIds.filter((id): id is string => typeof id === 'string' && id !== '')
      : typeof args?.draftId === 'string' && args.draftId !== ''
      ? [args.draftId]
      : [];

    return Promise.all(
      ids.slice(0, DRAFT_DELETE_PREVIEW_LIMIT).map(async (draftId) => ({
        draftId,
        draft: await resolveGmailDraftSummary(approval.agentId, draftId, args?.account),
      }))
    );
  }

  private async resolveThreadSummary(approval: ApprovalRequest): Promise<ThreadApprovalSummary | null> {
    try {
      return await getThreadApprovalSummary(approval);
    } catch (err) {
      // Better a message with ids than no message; the agent is blocked waiting.
      console.warn('[telegram] could not resolve thread approval summary:', err);
      return null;
    }
  }

  private async resolveAdminTargetSummary(
    approval: ApprovalRequest
  ): Promise<AdminTargetSummary | null> {
    const agentId = (approval.arguments as Record<string, unknown> | undefined)?.agentId;
    if (typeof agentId !== 'string' || agentId === '') return null;

    try {
      const result = await client.execute({
        sql: `SELECT a.id, a.name, a.status FROM agents a WHERE a.id = ? LIMIT 1`,
        args: [agentId],
      });
      if (result.rows.length === 0) return null;
      const row = result.rows[0];

      const services = await client.execute({
        sql: `SELECT DISTINCT service_type FROM agent_service_instances
              WHERE agent_id = ? AND enabled = true
              UNION
              SELECT DISTINCT service_type FROM agent_service_access
              WHERE agent_id = ? AND enabled = true
              ORDER BY service_type`,
        args: [agentId, agentId],
      });

      return {
        id: row.id as string,
        name: row.name as string,
        status: (row.status as string | null) ?? null,
        services: services.rows.map((s) => s.service_type as string),
      };
    } catch (err) {
      // A failed lookup must not swallow the approval — better an id-only
      // message than no message, since the agent is already blocked waiting.
      console.warn('[telegram] could not resolve admin approval target:', err);
      return null;
    }
  }

  private formatApprovalMessage(
    approval: ApprovalRequest,
    magicLinkUrl: string | null,
    adminTarget: AdminTargetSummary | null = null,
    draftSummary: DraftSendSummary | null = null,
    threadSummary: ThreadApprovalSummary | null = null,
    draftDeletes: DraftDeleteEntry[] | null = null,
    replySummary: ReplySummary | null = null,
    calendarEvent?: CalendarEventSnapshot | null,
    preview: ApprovalPreview | null = null
  ): {
    text: string;
    keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>>;
    parseMode?: 'Markdown' | 'HTML';
  } {
    if (approval.tool === 'reauth') {
      return this.formatReauthMessage(approval, magicLinkUrl);
    }

    if (approval.tool === 'telegram_group') {
      return this.formatGroupApprovalMessage(approval);
    }

    // Everything below is a tool call the agent can revise, so it gets the
    // correction affordance. reauth and telegram_group above deliberately do not.
    const formatted = DRAFT_SEND_TOOLS.has(approval.tool)
      ? formatDraftSendApprovalMessage(approval, draftSummary)
      : DRAFT_DELETE_TOOLS.has(approval.tool)
      ? formatDraftDeleteApprovalMessage(approval, draftDeletes ?? [])
      : EMAIL_TOOLS.has(approval.tool)
      ? formatEmailApprovalMessage(approval, replySummary)
      : CALENDAR_TOOLS.has(approval.tool)
      ? formatCalendarApprovalMessage(approval, calendarEvent)
      : ADMIN_TOOLS.has(approval.tool)
      ? formatAdminApprovalMessage(approval, adminTarget)
      : SKILL_TOOLS.has(approval.tool)
      ? formatSkillApprovalMessage(approval)
      : THREAD_TOOLS.has(approval.tool)
      ? formatThreadApprovalMessage(approval, threadSummary)
      : HERMENEUTIX_PEOPLE_TOOLS.has(approval.tool)
      ? formatHermeneutixApprovalMessage(approval)
      : preview
      ? formatPreviewApprovalMessage(approval, preview)
      : this.formatGenericApprovalMessage(approval);

    return withCorrectionAffordance(approval, formatted, MAX_REVISIONS);
  }

  private formatGenericApprovalMessage(approval: ApprovalRequest): {
    text: string;
    keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>>;
    parseMode?: 'Markdown' | 'HTML';
  } {
    const argsPreview = JSON.stringify(approval.arguments);
    const truncated = argsPreview.length > 200 ? argsPreview.slice(0, 197) + '...' : argsPreview;
    const expiresIn = Math.round((approval.expiresAt.getTime() - Date.now()) / 60000);
    // Batch calls truncate mid-id-list below, so state the blast radius up front.
    const batchScope = formatBatchScope(approval.arguments as Record<string, unknown> | undefined);

    // HTML, with every interpolated value escaped. This used legacy Markdown,
    // where `_` opens italics: a context line naming a tool with an odd number
    // of underscores (outlook_mail_move_message) left one unclosed, Telegram
    // refused to parse the message, and the approval never reached the owner.
    const text = [
      `<b>Approval Required</b>`,
      ``,
      `<b>Tool:</b> <code>${escapeHtml(approval.tool)}</code>`,
      `<b>Agent:</b> <code>${escapeHtml(approval.agentId)}</code>`,
      batchScope ? `<b>Affects:</b> ${escapeHtml(batchScope)}` : null,
      `<b>Args:</b> <code>${escapeHtml(truncated)}</code>`,
      approval.context ? `<b>Context:</b> ${escapeHtml(approval.context)}` : null,
      ``,
      `Expires in ~${expiresIn} min`,
    ]
      .filter(Boolean)
      .join('\n');

    return { text, keyboard: approveDenyKeyboard(approval.id), parseMode: 'HTML' };
  }

  private formatGroupApprovalMessage(approval: ApprovalRequest): {
    text: string;
    keyboard: Array<Array<{ text: string; callback_data: string }>>;
  } {
    const { chatTitle, chatType, addedBy } = approval.arguments as {
      chatTitle?: string;
      chatType?: string;
      addedBy?: string;
    };

    const groupLabel = chatType === 'supergroup' ? 'supergroup' : 'group';
    const title = chatTitle ?? 'Unknown group';

    const text = [
      `📋 *Group Configuration*`,
      ``,
      `Your bot was added to the ${groupLabel} *"${title}"*`,
      addedBy ? `*Added by:* ${addedBy}` : null,
      `*Agent:* \`${approval.agentId}\``,
      ``,
      `How should the bot behave in this group?`,
    ]
      .filter(Boolean)
      .join('\n');

    const keyboard = [
      [
        { text: '💬 All messages', callback_data: `tg:${approval.id}:all` },
        { text: '@Mention only', callback_data: `tg:${approval.id}:mention` },
      ],
      [
        { text: '🚫 Ignore group', callback_data: `tg:${approval.id}:ignore` },
      ],
    ];

    return { text, keyboard };
  }

  private formatReauthMessage(approval: ApprovalRequest, magicLinkUrl: string | null): {
    text: string;
    keyboard: Array<Array<{ text: string; url: string }>>;
  } {
    const provider = (approval.arguments.provider as string) ?? 'unknown';
    const providerLabel = PROVIDER_LABELS[provider] ?? provider;
    const source = approval.arguments.source as string | undefined;
    // Which account this is about — with several Google accounts on one
    // agent, "re-authenticate Gmail" alone is not actionable.
    const accountEmail = (approval.arguments.accountEmail ?? approval.arguments.email) as string | undefined;
    const renewalUrl = PROVIDER_KEY_RENEWAL_URL[provider];

    const sourceNote = source === 'mcp_tool_call'
      ? 'Credentials expired during a tool call'
      : source === 'token_monitor' || source === 'health_monitor'
      ? 'Token expired — agent unable to start'
      : source === 'minimax_monitor'
      ? 'API key is invalid or expired'
      : 'Credentials required';

    const text = [
      `🔑 *Re-authentication Required*`,
      ``,
      `*Service:* ${providerLabel}`,
      accountEmail ? `*Account:* ${escapeMarkdown(accountEmail)}` : null,
      `*Agent:* \`${approval.agentId}\``,
      `*Reason:* ${sourceNote}`,
      approval.context ? `\n${approval.context}` : null,
      renewalUrl ? null : `\nLink expires in 24h`,
    ]
      .filter(Boolean)
      .join('\n');

    const dashboardUrl = config.dashboardUrl;
    const keyboard: Array<Array<{ text: string; url: string }>> = renewalUrl
      ? [
          [{ text: '🔑 Get new API key', url: renewalUrl }],
          [{ text: '⚙️ Update in dashboard', url: magicLinkUrl ?? `${dashboardUrl}/approvals?id=${approval.id}` }],
        ]
      : [
          [{ text: '🔑 Re-authenticate', url: magicLinkUrl ?? `${dashboardUrl}/approvals?id=${approval.id}` }],
        ];

    return { text, keyboard };
  }

  private formatResolvedMessage(approval: ApprovalRequest): string {
    const time = approval.resolvedAt
      ? approval.resolvedAt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
      : '';

    if (approval.tool === 'reauth') {
      if (approval.status === 'approved') {
        return `🔑 *Re-authenticated* — ${escapeMarkdown(approval.resolvedBy ?? 'user')} connected the service at ${time}`;
      } else if (approval.status === 'rejected') {
        return `❌ *Re-authentication skipped* at ${time}`;
      } else {
        return `⏱ *Re-authentication expired* — link timed out`;
      }
    }

    if (approval.tool === 'telegram_group') {
      const { chatTitle } = approval.arguments as { chatTitle?: string };
      const title = chatTitle ? `"${chatTitle}"` : 'the group';
      if (approval.status === 'approved') {
        const behavior = approval.resolutionComment;
        if (behavior === 'all') {
          return `✅ *Bot will respond to all messages* in ${title}`;
        } else {
          return `✅ *Bot will respond only when @mentioned* in ${title}`;
        }
      } else if (approval.status === 'rejected') {
        return `🚫 *Group ignored* — bot will not respond in ${title}`;
      } else {
        return `⏱ *Group configuration expired* for ${title}`;
      }
    }

    if (approval.status === 'approved') {
      return `✅ *Approved* by ${escapeMarkdown(approval.resolvedBy ?? 'unknown')} at ${time}`;
    } else if (approval.status === 'rejected') {
      const reason = approval.resolutionComment
        ? `: ${escapeMarkdown(approval.resolutionComment)}`
        : '';
      return `❌ *Denied* by ${escapeMarkdown(approval.resolvedBy ?? 'unknown')} at ${time}${reason}`;
    } else if (approval.status === 'cancelled') {
      // resolutionComment here is the agent's optional note: model-written text.
      const note = approval.resolutionComment
        ? `: ${escapeMarkdown(approval.resolutionComment)}`
        : '';
      return approval.cancelReason === 'replaced'
        ? `↪️ *Replaced by the agent* with a newer request at ${time}${note}\n\nNothing ran. Look for the newer request below.`
        : `✖️ *Withdrawn by the agent* at ${time}${note}\n\nNothing ran.`;
    } else if (approval.status === 'changes_requested') {
      // resolutionComment here is free text the user typed into Telegram.
      const feedback = approval.resolutionComment
        ? `: ${escapeMarkdown(approval.resolutionComment)}`
        : '';
      return `✏️ *Changes requested* at ${time}${feedback}\n\nYour agent is revising and will ask again.`;
    } else {
      return `⏱ *Expired* — approval request timed out`;
    }
  }

  // -------------------------------------------------------------------------
  // Broadcast
  // -------------------------------------------------------------------------

  /**
   * Send one plain message to a chat we already hold the id for.
   *
   * The public door onto sendMessage, for callers like the trial reminder
   * sweep that have already resolved the user's chat id.
   */
  async sendToChatId(chatId: string, text: string): Promise<void> {
    await this.sendMessage(chatId, text, {});
  }

  async broadcast(message: string, parseMode?: 'Markdown' | 'HTML'): Promise<{
    sent: number;
    failed: number;
    skipped: number;
    errors: Array<{ chatId: string; email: string; error: string }>;
  }> {
    const result = await client.execute(
      `SELECT id, email, telegram_chat_id FROM users WHERE status = 'active' AND telegram_chat_id IS NOT NULL`
    );

    let sent = 0;
    let failed = 0;
    let skipped = 0;
    const errors: Array<{ chatId: string; email: string; error: string }> = [];

    for (const row of result.rows) {
      const chatId = row.telegram_chat_id as string | null;
      const email = row.email as string;

      if (!chatId) { skipped++; continue; }

      try {
        await this.sendMessage(chatId, message, parseMode ? { parse_mode: parseMode } : {});
        sent++;
      } catch (err) {
        failed++;
        errors.push({ chatId, email, error: err instanceof Error ? err.message : String(err) });
        console.error(`[broadcast] failed to send to ${email} (${chatId}):`, err);
      }
    }

    console.log(`[broadcast] done: ${sent} sent, ${failed} failed, ${skipped} skipped`);
    return { sent, failed, skipped, errors };
  }

  private async getOwner(agentId: string): Promise<{ chatId: string; userId: string } | null> {
    const result = await client.execute({
      sql: `SELECT u.telegram_chat_id, u.id as user_id FROM users u JOIN agents a ON a.user_id = u.id WHERE a.id = ?`,
      args: [agentId],
    });
    if (result.rows.length === 0) {
      console.warn(`[telegram] getOwner: no user found for agent ${agentId}`);
      return null;
    }
    const row = result.rows[0];
    const chatId = row.telegram_chat_id as string | null;
    if (!chatId) {
      console.warn(`[telegram] getOwner: user ${row.user_id} has no telegram_chat_id — they need to link their account via Settings → Connect Telegram`);
      return null;
    }
    return { chatId, userId: row.user_id as string };
  }

  private buildMagicLinkUrl(userId: string, approvalId: string): string {
    const token = createMagicLinkToken(userId, approvalId);
    const dashboardUrl = config.dashboardUrl;
    return `${dashboardUrl}/api/auth/magic?t=${token}`;
  }

  private async codeExists(code: string): Promise<boolean> {
    const result = await client.execute({
      sql: `SELECT 1 FROM telegram_link_codes WHERE code = ? AND expires_at > ?`,
      args: [code, new Date().toISOString()],
    });
    return result.rows.length > 0;
  }

  private async sendMessage(
    chatId: string,
    text: string,
    opts: Record<string, unknown>
  ): Promise<TelegramMessage> {
    return this.callApi<TelegramMessage>('sendMessage', { chat_id: chatId, text, ...opts });
  }

  private async editMessageText(
    chatId: string,
    messageId: string,
    text: string,
    opts: Record<string, unknown>
  ): Promise<void> {
    await this.callApi('editMessageText', {
      chat_id: chatId,
      message_id: Number(messageId),
      text,
      reply_markup: { inline_keyboard: [] },
      ...opts,
    });
  }

  private async answerCallbackQuery(
    callbackQueryId: string,
    opts: { text?: string; show_alert?: boolean }
  ): Promise<void> {
    await this.callApi('answerCallbackQuery', { callback_query_id: callbackQueryId, ...opts });
  }

  private async callApi<T = unknown>(method: string, body: Record<string, unknown>): Promise<T> {
    if (!BOT_TOKEN) throw new Error('Telegram bot not configured');

    const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const data = (await res.json()) as { ok: boolean; result?: T; description?: string };
    if (!data.ok) {
      throw new Error(`Telegram API error (${method}): ${data.description}`);
    }
    return data.result as T;
  }
}

export const telegramNotifier = new TelegramNotifier();
