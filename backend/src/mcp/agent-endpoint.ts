/**
 * MCP Agent Endpoint Handler
 *
 * Implements JSON-RPC 2.0 protocol for MCP tool discovery and execution.
 * Aggregates tools from all enabled services, filters based on agent permissions,
 * and routes tool calls with permission checking and approval workflows.
 */

import { db, client } from '../db/index.js';
import { agents, agentServiceAccess, agentServiceCredentials, agentServiceInstances, credentials } from '../db/schema.js';
import { eq, and, inArray } from 'drizzle-orm';
import { serverManager, type ToolContext } from './server-manager.js';
import {
  getEffectivePermissions,
  getEffectiveInstancePermissions,
  canAccessTool,
  getDrivePathConfig,
  parseInstanceConfig,
  type ToolPermission,
} from '../services/permissions.js';
import { approvalQueue, MAX_REVISIONS, type CancelReason } from '../approvals/queue.js';
import { auditLogger } from '../audit/logger.js';
import { credentialVault } from '../credentials/vault.js';
import { sendReauthEmail } from '../services/email.js';
import { config } from '../config/index.js';
import { getPostHog } from '../analytics/posthog.js';
import type { DeferredJobResult } from '@reins/shared';
import {
  MCP_SERVER_NAME,
  BUILTIN_TOOLS,
  canonicalToolName,
  modelVisibleToolName,
  resolveToolTokens,
  resolveSkillTokens,
} from '@reins/shared';

import { checkAccess } from '../services/billing.js';
import { checkWatcherAccess, type WatcherInput } from '../services/thread-watchers.js';
import { IN_PROCESS_THREAD_TOOLS, runApprovedThreadTool } from '../services/thread-approved.js';
import { buildAttachmentLink } from '../services/attachment-links.js';
import { getAgentLimits, renderAgentLimits, describeToolLimit, type AgentLimits } from '../services/agent-limits.js';
import {
  parseRequiredServices,
  buildSetupNotice,
  loadSkillVersionManifest,
} from '../services/skills.js';

// ============================================================================
// Types
// ============================================================================

export interface MCPRequest {
  jsonrpc: '2.0';
  id: string | number;
  method: string;
  params?: {
    name?: string;
    arguments?: Record<string, unknown>;
    protocolVersion?: string;
    capabilities?: Record<string, unknown>;
    clientInfo?: { name: string; version: string };
    [key: string]: unknown;
  };
}

export interface MCPResponse {
  jsonrpc: '2.0';
  id: string | number;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface MCPToolSchema {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

// ============================================================================
// Error Codes
// ============================================================================

export const MCP_ERROR_CODES = {
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  TOOL_BLOCKED: -32001,
  AGENT_NOT_FOUND: -32002,
  SERVICE_NOT_ENABLED: -32003,
  APPROVAL_DENIED: -32004,
  MISSING_CREDENTIALS: -32005,
} as const;

interface ToolExecutionResult {
  success: boolean;
  data?: unknown;
  /** True when the tool ran but returned an error result (MCP isError: true) */
  isToolError?: boolean;
  /** For JSON-RPC protocol errors (credential/auth problems) */
  errorCode?: number;
  errorMessage?: string;
  errorData?: Record<string, unknown>;
}

// ============================================================================
// Service Type Mapping (loaded from registry)
// ============================================================================

let _registryLoaded = false;
let _serviceTypes: string[] = [];

/**
 * Tools that require approval whatever a per-agent override says: every
 * definition's `permissions.alwaysApprove`, filled when the registry loads.
 * An override of `allow` is raised to approval; `block` stays `block`.
 */
const _alwaysApprove = new Set<string>();
const ALWAYS_APPROVE_TOOLS: ReadonlySet<string> = _alwaysApprove;

/**
 * The owner-set limits to announce, or null. Never throws: announcing limits
 * is a courtesy to the model, and a failure here must not take initialize or
 * tools/list down with it — the limits are still enforced on every call.
 */
async function loadLimits(agentId: string): Promise<AgentLimits | null> {
  try {
    return await getAgentLimits(agentId);
  } catch (err) {
    console.warn(`[agent-endpoint] could not load limits for ${agentId}:`, err instanceof Error ? err.message : err);
    return null;
  }
}

let _getServiceType: (toolName: string) => string | null = () => null;

async function ensureRegistry() {
  if (_registryLoaded) return;
  try {
    const { serviceDefinitions, getServiceTypeFromToolName } = await import('@reins/servers');
    _serviceTypes = serviceDefinitions.map((d) => d.type);
    for (const d of serviceDefinitions) {
      for (const tool of d.permissions?.alwaysApprove ?? []) _alwaysApprove.add(tool);
    }
    _getServiceType = getServiceTypeFromToolName;
  } catch {
    // Registry not available, use empty
  }
  _registryLoaded = true;
}

/**
 * Determine service type from tool name prefix
 */
export function getServiceTypeFromTool(toolName: string): string | null {
  return _getServiceType(toolName);
}

// ============================================================================
// Reauth Approval Helper
// ============================================================================

/**
 * Create (or reuse) a reauth approval when MCP credential access fails.
 * De-duplicates via submitReauth and respects the 24-hour email throttle.
 */
async function createMCPReauthApproval(
  agentId: string,
  serviceType: string,
  credentialId?: string | null,
): Promise<void> {
  // Name the account. "The gmail credentials for your agent" is not actionable
  // for an owner with two Google accounts — they cannot tell which to reconnect.
  let accountEmail: string | null = null;
  if (credentialId) {
    try {
      const cred = await client.execute({
        sql: `SELECT account_email FROM credentials WHERE id = ?`,
        args: [credentialId],
      });
      accountEmail = (cred.rows[0]?.account_email as string | undefined) ?? null;
    } catch {
      // Fall back to the generic wording — never block the reauth on a lookup.
    }
  }

  const hint = accountEmail
    ? `The ${serviceType} credentials for ${accountEmail} have expired, are invalid, or lack a newly required permission. Please re-authenticate to restore access.`
    : `The ${serviceType} credentials for your agent have expired, are invalid, or lack a newly required permission. Please re-authenticate to restore access.`;

  const { id: approvalId, isNew, emailThrottled } = await approvalQueue.submitReauth(
    agentId,
    serviceType,
    hint,
    { credentialId: credentialId ?? null, accountEmail: accountEmail ?? undefined, source: 'mcp_tool_call' },
    7 * 24 * 60 * 60 * 1000,
  );

  if (isNew) {
    console.log(`[reauth] Created reauth approval ${approvalId} for agent ${agentId} (service: ${serviceType})`);
  } else {
    console.log(`[reauth] Reusing reauth approval ${approvalId} for agent ${agentId} (service: ${serviceType})${emailThrottled ? ' — email throttled' : ''}`);
  }

  if (!emailThrottled) {
    try {
      const agentRow = await client.execute({
        sql: `SELECT a.name, u.email FROM agents a JOIN users u ON u.id = a.user_id WHERE a.id = ?`,
        args: [agentId],
      });
      if (agentRow.rows.length > 0) {
        const { name: agentName, email } = agentRow.rows[0] as { name: string; email: string };
        await sendReauthEmail({
          to: email,
          agentName,
          provider: serviceType,
          hint,
          approvalId,
          dashboardUrl: config.dashboardUrl,
        });
        await approvalQueue.markEmailSent(approvalId);
      }
    } catch {
      // Non-fatal — email failure should not block the MCP error response
    }
  }
}

/**
 * Does a failure string/status mean the *credential* is the problem?
 *
 * 401 anywhere = the token is bad. 403 only when the API says the scope is —
 * "Insufficient Permission" / "insufficient authentication scopes" are fixed by
 * re-consenting, while a per-file Drive refusal, a project ACL, or a rate-limit
 * 403 is not, so bare "403 Forbidden" deliberately does not match.
 */
const AUTH_FAILURE_RE =
  /\b401\b|unauthori[sz]ed|invalid credentials|invalid[ _-]?(api[ _-]?)?(key|token)|token (has )?expired|insufficient (permission|authentication scopes)|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i;

export function looksLikeAuthFailure(message: string | undefined, status?: number): boolean {
  if (status === 401) return true;
  return !!message && AUTH_FAILURE_RE.test(message);
}

// submitReauth dedups in the DB, but every hit still costs a SELECT and, when
// the last email send failed, another send attempt. Cap that per credential.
const reauthRecentlyFlagged = new Map<string, number>();
const REAUTH_FLAG_TTL_MS = 5 * 60 * 1000;

async function flagAuthFailure(agentId: string, serviceType: string, credentialId: string): Promise<void> {
  const key = `${agentId}:${credentialId}`;
  const last = reauthRecentlyFlagged.get(key) ?? 0;
  if (Date.now() - last < REAUTH_FLAG_TTL_MS) return;
  reauthRecentlyFlagged.set(key, Date.now());
  await createMCPReauthApproval(agentId, serviceType, credentialId).catch(() => {});
}

export function _resetReauthThrottleForTests(): void {
  reauthRecentlyFlagged.clear();
}

/** Email on an instance's credential, for messages that name accounts. */
async function accountEmailOf(inst: { credentialId: string | null }): Promise<string | null> {
  if (!inst.credentialId) return null;
  const [cred] = await db.select().from(credentials).where(eq(credentials.id, inst.credentialId));
  return cred?.accountEmail ?? null;
}

/** Emails of sibling instances on which `toolName` is not blocked. */
async function permittedSiblingAccounts(
  instances: Array<{ id: string; credentialId: string | null }>,
  excludeId: string,
  toolName: string
): Promise<string[]> {
  const out: string[] = [];
  for (const inst of instances) {
    if (inst.id === excludeId) continue;
    const { tools } = await getEffectiveInstancePermissions(inst.id);
    if ((tools[toolName] ?? 'block') === 'block') continue;
    const email = await accountEmailOf(inst);
    if (email) out.push(email);
  }
  return out;
}

// ============================================================================
// MCP Request Handler
// ============================================================================

function pendingApprovalUserMessage(): string {
  const base = config.dashboardUrl ?? 'the Reins dashboard';
  return `The user has been asked for permission for this operation. Please check the Telegram permission request, or go to ${base}/approvals to approve.`;
}

/** Longest argument summary shown per sibling in OTHER_PENDING. */
const SIBLING_SUMMARY_LIMIT = 120;

function summarizeSiblingArgs(args: Record<string, unknown>): string {
  const json = JSON.stringify(args ?? {});
  return json.length > SIBLING_SUMMARY_LIMIT ? `${json.slice(0, SIBLING_SUMMARY_LIMIT - 1)}…` : json;
}

function minutesAgo(date: Date): string {
  const mins = Math.max(0, Math.round((Date.now() - date.getTime()) / 60_000));
  return mins === 0 ? 'just now' : `${mins} min ago`;
}

/**
 * The OTHER_PENDING block appended to APPROVAL_PENDING, or '' when the agent
 * has no other pending request for this tool. Same tool only: an edited
 * message always repeats the same call, and other tools would only add noise.
 */
export async function renderOtherPending(agentId: string, toolName: string, approvalId: string): Promise<string> {
  let found: Awaited<ReturnType<typeof approvalQueue.listPendingSiblings>>;
  try {
    found = await approvalQueue.listPendingSiblings(agentId, toolName, approvalId);
  } catch (err) {
    console.error('[agent-endpoint] listing pending siblings failed:', err);
    return '';
  }
  if (!found || found.total === 0) return '';

  const cancelTool = modelVisibleToolName(BUILTIN_TOOLS.cancelRequest);
  const lines = found.siblings.map(
    (s) => `  - jobId ${s.id} (${minutesAgo(s.requestedAt)}): ${summarizeSiblingArgs(s.arguments)}`
  );
  const more = found.total > found.siblings.length ? `\n  - …and ${found.total - found.siblings.length} more` : '';
  const example = found.siblings[0]?.id ?? '<jobId>';
  const noun = found.total === 1 ? 'earlier request' : 'earlier requests';
  return (
    `\n\nOTHER_PENDING: ${found.total} ${noun} for ${toolName} ${found.total === 1 ? 'is' : 'are'} still awaiting approval:\n` +
    lines.join('\n') + more +
    `\nIf this call REPLACES one of them (for example the user edited their message), take the old one back now: ` +
    `${cancelTool}({"jobId":"${example}","reason":"replaced","replacedBy":"${approvalId}"}), then keep polling this jobId. ` +
    `If that answers already_executed, the old call already ran: take THIS one back with reason "withdrawn" and tell the user. ` +
    `If every request is intended, ignore this.`
  );
}

/** Built-in cancel_request: the agent takes back its own pending approval. */
async function handleCancelRequest(
  agentId: string,
  args: Record<string, unknown>,
  requestId: string | number,
  startTime: number
): Promise<MCPResponse> {
  const { jobId, reason: rawReason, replacedBy, note } = args as {
    jobId?: unknown; reason?: unknown; replacedBy?: unknown; note?: unknown;
  };

  const invalid = (message: string): MCPResponse => ({
    jsonrpc: '2.0', id: requestId,
    error: { code: MCP_ERROR_CODES.INVALID_PARAMS, message, data: {} },
  });

  if (typeof jobId !== 'string' || !jobId) return invalid('jobId is required');
  if (rawReason !== undefined && rawReason !== 'replaced' && rawReason !== 'withdrawn') {
    return invalid('reason must be "replaced" or "withdrawn"');
  }
  const reason = (rawReason ?? 'replaced') as CancelReason;
  const replacement = typeof replacedBy === 'string' && replacedBy ? replacedBy : undefined;
  const comment = typeof note === 'string' && note ? note.slice(0, 500) : undefined;

  const outcome = await approvalQueue.cancel(jobId, agentId, reason, comment, replacement);

  if (outcome.outcome === 'not_found') {
    await auditLogger.logToolCall(agentId, BUILTIN_TOOLS.cancelRequest, args, 'blocked', Date.now() - startTime, {
      reason: 'Job not found or agent mismatch',
      jobId,
    });
    // The same answer as get_result: never reveal that another agent's job exists.
    return invalid(`Job not found: ${jobId}`);
  }

  let body: Record<string, unknown>;
  if (outcome.outcome === 'cancelled') {
    await auditLogger.logToolCall(agentId, BUILTIN_TOOLS.cancelRequest, args, 'success', Date.now() - startTime, {
      jobId,
      cancelReason: reason,
      tool: outcome.request.tool,
    });
    body = {
      status: 'cancelled',
      jobId,
      reason,
      ...(outcome.request.replacedByApprovalId ? { replacedBy: outcome.request.replacedByApprovalId } : {}),
      message: reason === 'replaced' && !outcome.request.replacedByApprovalId
        ? 'Cancelled. Now make the corrected call; it will be shown to the user as replacing this one.'
        : 'Cancelled. The user will not be asked about it again.',
    };
  } else {
    const current = outcome.request;
    await auditLogger.logToolCall(agentId, BUILTIN_TOOLS.cancelRequest, args, 'success', Date.now() - startTime, {
      jobId,
      reason: `Not pending (${current.status})`,
    });
    if (current.status === 'approved' && current.resultJson) {
      let result: unknown;
      try { result = JSON.parse(current.resultJson); } catch { result = { raw: current.resultJson }; }
      body = {
        status: 'already_executed',
        jobId,
        result,
        instruction:
          'The user already approved this and it ran. Do NOT make the call again. If you already made a ' +
          `replacement call, take that one back with ${modelVisibleToolName(BUILTIN_TOOLS.cancelRequest)} ` +
          '(reason "withdrawn"). Tell the user the original went through.',
      };
    } else if (current.status === 'approved') {
      body = {
        status: 'executing',
        jobId,
        instruction:
          `The user already approved this and it is running; it cannot be stopped. Poll ` +
          `${modelVisibleToolName(BUILTIN_TOOLS.getResult)} for its result and do NOT make the call again.`,
      };
    } else {
      body = {
        status: current.status,
        jobId,
        message: 'Nothing to cancel: this request is no longer pending and will not run.',
      };
    }
  }

  return {
    jsonrpc: '2.0', id: requestId,
    result: { content: [{ type: 'text', text: JSON.stringify(body) }] },
  };
}

/** The other `pending`: the user approved and the executor is still running. */
function approvedAwaitingResultMessage(): string {
  return 'The user approved this operation and it is still running. Keep polling; there is nothing for the user to do.';
}

/**
 * Main MCP request handler
 */
export async function handleMCPRequest(
  agentId: string,
  request: MCPRequest
): Promise<MCPResponse> {
  await ensureRegistry();

  // Validate JSON-RPC version
  if (request.jsonrpc !== '2.0') {
    return {
      jsonrpc: '2.0',
      id: request.id ?? null as unknown as string,
      error: {
        code: MCP_ERROR_CODES.INVALID_REQUEST,
        message: 'Invalid JSON-RPC version',
      },
    };
  }

  // Verify agent exists and is active
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
  if (!agent) {
    return {
      jsonrpc: '2.0',
      id: request.id,
      error: {
        code: MCP_ERROR_CODES.AGENT_NOT_FOUND,
        message: 'Agent not found',
        data: { agentId },
      },
    };
  }

  if (agent.status !== 'active') {
    return {
      jsonrpc: '2.0',
      id: request.id,
      error: {
        code: MCP_ERROR_CODES.AGENT_NOT_FOUND,
        message: 'Agent is not active',
        data: { agentId, status: agent.status },
      },
    };
  }

  // Dispatch based on method
  switch (request.method) {
    case 'initialize': {
      // Echo back the client's protocol version if provided, otherwise default
      const clientVersion = request.params?.protocolVersion as string | undefined;
      // A restricted agent hears its limits here first, as the MCP
      // `instructions` field, so a refusal later is expected rather than
      // something to retry around. Unrestricted agents get no field at all.
      const limits = await loadLimits(agentId);
      return {
        jsonrpc: '2.0',
        id: request.id,
        result: {
          protocolVersion: clientVersion ?? '2024-11-05',
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: MCP_SERVER_NAME,
            version: '1.0.0',
          },
          ...(limits ? { instructions: renderAgentLimits(limits) } : {}),
        },
      };
    }

    case 'notifications/initialized':
      // Client acknowledgement — no response needed for notifications,
      // but since this is HTTP request-response we return an empty success
      return {
        jsonrpc: '2.0',
        id: request.id,
        result: {},
      };

    case 'ping':
      return {
        jsonrpc: '2.0',
        id: request.id,
        result: {},
      };

    case 'tools/list':
      return handleListTools(agentId, request.id);

    case 'tools/call':
      if (!request.params?.name) {
        return {
          jsonrpc: '2.0',
          id: request.id,
          error: {
            code: MCP_ERROR_CODES.INVALID_PARAMS,
            message: 'Missing required parameter: name',
          },
        };
      }
      return handleCallTool(
        agentId,
        request.params.name,
        request.params.arguments ?? {},
        request.id
      );

    default:
      return {
        jsonrpc: '2.0',
        id: request.id,
        error: {
          code: MCP_ERROR_CODES.METHOD_NOT_FOUND,
          message: `Method not found: ${request.method}`,
        },
      };
  }
}

// ============================================================================
// tools/list Handler
// ============================================================================

/**
 * Handle tools/list request
 * Returns all visible tools for the agent across enabled service instances.
 * Deduplicates tools across instances of the same service type (show tool if ANY instance allows it).
 */
async function handleListTools(
  agentId: string,
  requestId: string | number
): Promise<MCPResponse> {
  const tools: MCPToolSchema[] = [];
  const seenTools = new Set<string>();

  // Query instances for this agent
  const instances = await db
    .select()
    .from(agentServiceInstances)
    .where(and(eq(agentServiceInstances.agentId, agentId), eq(agentServiceInstances.enabled, true)));

  if (instances.length > 0) {
    // Instance-based path: aggregate tools across enabled instances
    for (const instance of instances) {
      const { enabled, tools: toolPermissions } = await getEffectiveInstancePermissions(instance.id);
      if (!enabled) continue;

      const server = serverManager.getServer(instance.serviceType);
      if (!server) continue;

      const serverTools = server.getToolDefinitions();
      for (const tool of serverTools) {
        if (seenTools.has(tool.name)) continue;
        const permission = toolPermissions[tool.name] as ToolPermission | undefined;
        if (permission === 'allow' || permission === 'require_approval') {
          seenTools.add(tool.name);
          tools.push({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          });
        }
      }
    }
  } else {
    // Fallback: legacy path using agent_service_access
    for (const serviceType of _serviceTypes) {
      const { enabled, tools: toolPermissions } = await getEffectivePermissions(agentId, serviceType);
      if (!enabled) continue;

      const server = serverManager.getServer(serviceType);
      if (!server) continue;

      const serverTools = server.getToolDefinitions();
      for (const tool of serverTools) {
        const permission = toolPermissions[tool.name] as ToolPermission | undefined;
        if (permission === 'allow' || permission === 'require_approval') {
          tools.push({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          });
        }
      }
    }
  }

  // Say on each limited service's tools what the owner allows, on both the
  // instance and legacy paths, so the description the model reads matches
  // what a call will actually do.
  const limits = await loadLimits(agentId);
  if (limits) {
    for (const tool of tools) {
      const suffix = describeToolLimit(tool.name, limits);
      if (suffix) tool.description = `${tool.description}${suffix}`;
    }
  }

  // Always inject the built-in get_result polling tool
  tools.push({
    name: BUILTIN_TOOLS.getResult,
    description:
      'Poll for the result of a pending approval. ' +
      'CALL THIS IMMEDIATELY AND AUTOMATICALLY whenever any tool returns status=APPROVAL_PENDING. ' +
      'Do NOT respond to the user while polling — keep calling this every 3–5 seconds until ' +
      'status is "completed", "rejected" or "changes_requested". Never wait for user input between polls. ' +
      'Returns status: pending | completed | rejected | expired | changes_requested. ' +
      'When completed, includes the result of the original tool call. ' +
      'When changes_requested, the human wants the call redone differently: read the "feedback" ' +
      'field, revise the original arguments accordingly, and call the ORIGINAL tool again with the ' +
      'corrected arguments — do not ask the user for permission first and do not repeat the identical call. ' +
      'Returns cancelled when you (or another chat branch of yours) took the request back with cancel_request.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        jobId: {
          type: 'string',
          description: 'The jobId returned by the original deferred tool call',
        },
      },
      required: ['jobId'],
    },
  });

  // Built-in: cancel_request — always present. An agent takes back its own
  // pending approval, typically because the user edited their message and the
  // corrected call is about to replace it.
  tools.push({
    name: BUILTIN_TOOLS.cancelRequest,
    description:
      'Take back one of YOUR OWN pending approval requests so the user is not asked to approve a stale call. ' +
      'Use it when the user edits, corrects or retracts what they asked for while a request is still pending, ' +
      'and when a tool response lists OTHER_PENDING requests that the new call replaces. ' +
      'CANCEL FIRST, THEN make the corrected call. If the answer is already_executed, the original call ' +
      'already ran: do NOT make the call again, tell the user what happened. ' +
      'reason: "replaced" when a corrected call follows (or already exists, then pass its jobId as replacedBy); ' +
      '"withdrawn" when nothing replaces it. Needs no approval and only affects your own requests.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        jobId: {
          type: 'string',
          description: 'The jobId of the pending request to take back',
        },
        reason: {
          type: 'string',
          enum: ['replaced', 'withdrawn'],
          description: 'replaced: a corrected call follows or already exists. withdrawn: nothing replaces it. Default replaced.',
        },
        replacedBy: {
          type: 'string',
          description: 'Only if you already made the corrected call: its jobId, so the user sees which request replaced which.',
        },
        note: {
          type: 'string',
          description: 'Optional short reason shown to the user, e.g. "user changed the recipient".',
        },
      },
      required: ['jobId'],
    },
  });

  // Built-in: whoami — always present. An agent has no other way to learn its
  // own id, and several tools (memory scopes, helm-admin, skill assignment)
  // take one as an argument.
  tools.push({
    name: BUILTIN_TOOLS.whoami,
    description:
      'Return the identity of the agent making this call: its Helm agent id and name, plus the limits its ' +
      'owner has set (memory scopes, Hermeneutix project, Drive folders) as `limits`, or null when unrestricted. ' +
      'Use the id wherever a tool or skill asks for an agent id (memory scopes, helm-admin, skill assignment).',
    inputSchema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  });

  // Append this agent's skill catalog to the skills_list description.
  //
  // MCP-served skills do not self-advertise, so we reproduce progressive
  // disclosure here: names and one-liners always visible, bodies fetched on
  // demand via skills_get.
  const skillsTool = tools.find((t) => t.name === 'skills_list');
  if (skillsTool) {
    try {
      const catalog = await buildSkillCatalog(agentId);
      if (catalog) skillsTool.description = `${skillsTool.description}\n\n${catalog}`;
    } catch (error) {
      // A catalog failure must never break tools/list — the tool still works,
      // it just isn't pre-advertised.
      console.warn('[agent-endpoint] skill catalog failed (non-fatal):', error instanceof Error ? error.message : error);
    }
  }

  return {
    jsonrpc: '2.0',
    id: requestId,
    result: {
      tools,
    },
  };
}

/** Cap the injected catalog so a large library can't bloat every tools/list. */
const SKILL_CATALOG_MAX = 30;
const SKILL_CATALOG_MAX_CHARS = 2000;

/**
 * Render the agent's assigned skills as a compact catalog for the
 * skills_list description. Returns null when the agent has none.
 *
 * Exported for tests.
 */
export async function buildSkillCatalog(agentId: string): Promise<string | null> {
  const result = await client.execute({
    // Must mirror listAgentSkills in routes.ts — explicit assignment only.
    sql: `SELECT s.slug, s.name, s.description, s.required_services, s.version FROM skills s
          JOIN agent_skills ask ON ask.skill_id = s.id
          WHERE ask.agent_id = ? AND s.enabled = true
          ORDER BY s.name`,
    args: [agentId],
  });

  // Setup state is reported even with zero skills: a fresh agent has no skill
  // that could tell it setup exists, because the boot skill is what is missing.
  const setupNotice = buildSetupNotice(
    result.rows.map((row) => ({
      slug: String(row.slug),
      version: (row.version as string | null) ?? null,
    })),
    await loadSkillVersionManifest()
  );

  if (result.rows.length === 0) return setupNotice;

  const shown = result.rows.slice(0, SKILL_CATALOG_MAX);
  const lines: string[] = ['Skills currently assigned to you:'];

  for (const row of shown) {
    const requires = parseRequiredServices(row.required_services);
    const suffix = requires.length > 0 ? ` (needs: ${requires.join(', ')})` : '';
    const description = resolveSkillTokens(resolveToolTokens(String(row.description ?? '')));
    lines.push(`- ${row.slug} — ${description}${suffix}`);
  }

  const omitted = result.rows.length - shown.length;
  if (omitted > 0) lines.push(`…and ${omitted} more.`);

  // tools/list is typically cached per session, so the authoritative read is
  // always the live call — say so rather than let a stale list mislead.
  const footer = `Call skills_get with a slug to read the full instructions. This list may be stale; call skills_list for the authoritative version. skills_list_library shows every skill in your owner's library, including ones not assigned to you.`;

  // The footer and setup notice come out of the same budget rather than being
  // appended past it: the skill list is the expendable part, they are not.
  const catalogBudget =
    SKILL_CATALOG_MAX_CHARS - footer.length - 1 - (setupNotice ? setupNotice.length + 1 : 0);

  let catalog = lines.join('\n');
  if (catalog.length > catalogBudget) {
    catalog = `${catalog.slice(0, catalogBudget)}…\n(truncated)`;
  }

  return [catalog, footer, setupNotice].filter(Boolean).join('\n');
}

// ============================================================================
// credentialCoversService — scope guard helper
// ============================================================================

/**
 * Returns true if the credential's granted_services includes the requested
 * serviceType, or if granted_services is null/empty (backward compatibility).
 */
async function credentialCoversService(credentialId: string, serviceType: string): Promise<boolean> {
  const [row] = await db
    .select({ grantedServices: credentials.grantedServices })
    .from(credentials)
    .where(eq(credentials.id, credentialId));
  if (!row?.grantedServices) return true;
  let scopes: string[];
  try {
    scopes = JSON.parse(row.grantedServices);
    if (!Array.isArray(scopes)) return true;
  } catch {
    return true;
  }
  return scopes.includes(serviceType);
}

/**
 * Services whose tools take an `account` argument that is not an instance
 * selector. A threads watcher's `account` names the Gmail inbox to watch;
 * read as routing it would match no credential on the credential-less threads
 * instance and fail every account-scoped watcher. The watcher's account is
 * checked by checkWatcherAccess instead.
 */
const NON_ROUTING_ACCOUNT_SERVICES = new Set(['threads']);

/** The `account` that selects this call's instance, if any. */
function routingAccount(serviceType: string, args: Record<string, unknown>): string | undefined {
  return NON_ROUTING_ACCOUNT_SERVICES.has(serviceType) ? undefined : (args.account as string | undefined);
}

// ============================================================================
// executeTool — credential resolution + tool invocation
// ============================================================================

/** Gmail tools whose arguments name an existing draft. */
const DRAFT_ID_TOOLS = new Set(['gmail_send_draft', 'gmail_update_draft', 'gmail_delete_draft']);

/**
 * The real Gmail draft id for `id`, when `id` is the jobId of an executed
 * gmail_create_draft approval. Anything else is returned unchanged.
 */
async function resolveGmailDraftId(id: string): Promise<string> {
  const relatedApproval = await approvalQueue.get(id);
  if (relatedApproval?.tool !== 'gmail_create_draft' || !relatedApproval.resultJson) return id;
  try {
    const createResult = JSON.parse(relatedApproval.resultJson) as { data?: { draftId?: string } };
    const realDraftId = createResult.data?.draftId;
    if (realDraftId) {
      console.log(`[executeTool] Resolved draftId jobId=${id} → gmail_id=${realDraftId}`);
      return realDraftId;
    }
  } catch { /* ignore parse errors */ }
  return id;
}

/**
 * Resolve credentials and call the tool on the downstream MCP server.
 * Returns a ToolExecutionResult so the caller can map it to either a
 * JSON-RPC error or a tools/call result.
 */
async function executeTool(
  agentId: string,
  serviceType: string,
  toolName: string,
  argsIn: Record<string, unknown>,
  hasInstances: boolean,
  serviceInstances: (typeof agentServiceInstances.$inferSelect)[],
): Promise<ToolExecutionResult> {
  let args = { ...argsIn };

  // A draft may be named by the jobId of the approval that created it: the
  // model used the jobId from gmail_create_draft's APPROVAL_PENDING response
  // instead of waiting for the real Gmail draft id. Swap in the real id for
  // every tool that takes one — sending, editing and deleting alike.
  if (DRAFT_ID_TOOLS.has(toolName)) {
    if (typeof args.draftId === 'string') {
      args = { ...args, draftId: await resolveGmailDraftId(args.draftId) };
    }
    if (Array.isArray(args.draftIds)) {
      args = {
        ...args,
        draftIds: await Promise.all(
          args.draftIds.map((id) => (typeof id === 'string' ? resolveGmailDraftId(id) : id))
        ),
      };
    }
  }
  const context: ToolContext = {
    requestId: crypto.randomUUID(),
    agentId,
  };

  // Which vault credential this call ended up using, for the post-call auth
  // hook. Tracked separately because ToolContext.credential is the decrypted
  // payload shape, which does not carry the row id.
  let resolvedCredentialId: string | null = null;

  // Inject Drive path rules.
  //
  // These were previously set only in server-manager.ts, which is a DIFFERENT
  // code path from this one — so on the live agent path drivePermission() fell
  // through to its 'write' default and per-folder rules were never enforced.
  // The gmail attachment resolver relies on these being present to stop a Drive
  // read being laundered through a Gmail tool.
  if (serviceType === 'drive' || serviceType === 'gmail') {
    const driveConfig = await getDrivePathConfig(agentId);
    context.driveDefaultLevel = driveConfig.defaultLevel;
    context.drivePathRules = driveConfig.rules;
  }

  // Inject gateway token for services that call back into the Reins API.
  // memory reads/writes memory entries; gmail, outlook_mail and drive resolve
  // source="upload" files via /api/agent-uploads; skills reads
  // /api/agent-skills; helm-admin reads and writes /api/agent-admin; threads
  // calls /api/threads.
  //
  // Omitting a service here does not fail loudly: its handlers send no
  // x-reins-agent-secret and every call comes back 401, which reads like a
  // broken credential rather than a missing line in this list.
  if (
    serviceType === 'memory' ||
    serviceType === 'gmail' ||
    serviceType === 'outlook_mail' ||
    serviceType === 'drive' ||
    serviceType === 'skills' ||
    serviceType === 'skill-authoring' ||
    serviceType === 'helm-admin' ||
    serviceType === 'threads'
  ) {
    const tokenRow = await client.execute({
      sql: `SELECT gateway_token FROM agents WHERE id = ? LIMIT 1`,
      args: [agentId],
    });
    if (tokenRow.rows.length > 0 && tokenRow.rows[0].gateway_token) {
      context.gatewayToken = tokenRow.rows[0].gateway_token as string;
    }
  }

  const isListAccountsTool = toolName.endsWith('_list_accounts');

  if (hasInstances) {
    // Instance-based credential resolution
    if (isListAccountsTool) {
      const accounts: Array<{ email: string; name?: string; isDefault: boolean }> = [];
      for (const inst of serviceInstances) {
        if (inst.credentialId) {
          const [cred] = await db.select().from(credentials).where(eq(credentials.id, inst.credentialId));
          if (cred?.accountEmail) {
            accounts.push({
              email: cred.accountEmail,
              name: cred.accountName ?? undefined,
              isDefault: inst.isDefault,
            });
          }
        }
      }
      context.linkedAccounts = accounts;
    } else {
      // Resolve instance credential based on args.account or default
      const requestedAccount = routingAccount(serviceType, args);
      let targetInstance = serviceInstances.find((i) => i.isDefault) ?? serviceInstances[0];

      if (requestedAccount) {
        let found = false;
        for (const inst of serviceInstances) {
          if (inst.credentialId) {
            const [cred] = await db.select().from(credentials).where(eq(credentials.id, inst.credentialId));
            if (cred?.accountEmail === requestedAccount) {
              targetInstance = inst;
              found = true;
              break;
            }
          }
        }
        if (!found) {
          return {
            success: false,
            errorCode: MCP_ERROR_CODES.MISSING_CREDENTIALS,
            errorMessage: `No credential found for account: ${requestedAccount}. Use ${serviceType}_list_accounts to see available accounts.`,
            errorData: { service: serviceType, requestedAccount },
          };
        }
      }

      // Strip a routing `account` from args before passing to handler
      if (!NON_ROUTING_ACCOUNT_SERVICES.has(serviceType)) {
        const { account: _account, ...cleanArgs } = args;
        args = cleanArgs;
      }

      // The instance's own settings travel with the call. This is the only
      // place a handler learns them, so a hermeneutix instance scoped to one
      // project would otherwise search every project the token can see.
      context.instanceConfig = parseInstanceConfig(targetInstance.config) ?? undefined;

      // Auto-heal: if the instance has no usable credential, find a matching
      // one now. Unusable covers two cases: no credential id, and an id whose
      // credentials row is gone — the Credentials page "Update" flow deletes
      // and recreates, and an instance left holding the old id must heal to
      // the new one the same way an unlinked instance does.
      let credentialIsUsable = false;
      if (targetInstance.credentialId) {
        const [row] = await db.select().from(credentials).where(eq(credentials.id, targetInstance.credentialId));
        credentialIsUsable = !!row;
      }
      if (!credentialIsUsable) {
        try {
          const { serviceDefinitions } = await import('@reins/servers');
          const def = serviceDefinitions.find((d) => d.type === serviceType);
          const [agentRow] = await db.select().from(agents).where(eq(agents.id, agentId));
          if (def && agentRow?.userId) {
            const serviceIds = def.auth.credentialServiceIds ?? [serviceType];
            const matching = await db
              .select()
              .from(credentials)
              .where(and(inArray(credentials.serviceId, serviceIds), eq(credentials.userId, agentRow.userId)));
            // A repair, not a guess: with several accounts connected, the
            // first row returned is as likely the wrong inbox as the right
            // one. Leave the instance unbound so the owner picks the account.
            if (matching.length === 1) {
              const [matchingCred] = matching;
              await db
                .update(agentServiceInstances)
                .set({ credentialId: matchingCred.id, updatedAt: new Date().toISOString() })
                .where(eq(agentServiceInstances.id, targetInstance.id));
              targetInstance = { ...targetInstance, credentialId: matchingCred.id };
            } else if (matching.length > 1) {
              const accounts = matching.map((c) => c.accountEmail).filter((e): e is string => !!e);
              return {
                success: false,
                errorCode: MCP_ERROR_CODES.MISSING_CREDENTIALS,
                errorMessage:
                  `No account is linked for ${serviceType} on this agent, and its owner has ${matching.length} ${serviceType} accounts` +
                  (accounts.length > 0 ? ` (${accounts.join(', ')})` : '') +
                  `. Ask them to pick the account for this agent in the dashboard.`,
                errorData: { service: serviceType, reason: 'ambiguous_account', accounts },
              };
            }
          }
        } catch (healErr) {
          console.warn(`[agent-endpoint] auto-heal failed for ${serviceType}:`, healErr);
        }
      }

      if (targetInstance.credentialId) {
        const credential = await credentialVault.retrieve(targetInstance.credentialId);
        if (credential) {
          context.credential = credential;
          resolvedCredentialId = targetInstance.credentialId;
          const accessToken = await credentialVault.getValidAccessToken(targetInstance.credentialId);
          if (accessToken) {
            context.accessToken = accessToken;
            const hasScope = await credentialCoversService(targetInstance.credentialId, serviceType);
            if (!hasScope) {
              await createMCPReauthApproval(agentId, serviceType, targetInstance.credentialId).catch(() => {});
              return {
                success: false,
                errorCode: MCP_ERROR_CODES.MISSING_CREDENTIALS,
                errorMessage: `Credential for ${serviceType} has insufficient scope — please re-authenticate`,
                errorData: { service: serviceType, reason: 'insufficient_scope' },
              };
            }
          } else {
            await createMCPReauthApproval(agentId, serviceType, targetInstance.credentialId).catch(() => {});
            return {
              success: false,
              errorCode: MCP_ERROR_CODES.MISSING_CREDENTIALS,
              errorMessage: `Credentials expired and could not be refreshed for service: ${serviceType}`,
              errorData: { service: serviceType },
            };
          }
        }
      }
    }
  } else {
    // Legacy credential resolution path
    const linkedCreds = await db
      .select()
      .from(agentServiceCredentials)
      .where(and(eq(agentServiceCredentials.agentId, agentId), eq(agentServiceCredentials.serviceType, serviceType)));

    if (isListAccountsTool && linkedCreds.length > 0) {
      // Populate linkedAccounts from junction table + credentials metadata
      const accounts: Array<{ email: string; name?: string; isDefault: boolean }> = [];
      for (const lc of linkedCreds) {
        const [cred] = await db.select().from(credentials).where(eq(credentials.id, lc.credentialId));
        if (cred?.accountEmail) {
          accounts.push({
            email: cred.accountEmail,
            name: cred.accountName ?? undefined,
            isDefault: lc.isDefault,
          });
        }
      }
      context.linkedAccounts = accounts;
    } else if (linkedCreds.length > 0) {
      // Resolve credential based on args.account or default
      const requestedAccount = args.account as string | undefined;
      let targetCredentialId: string | undefined;

      if (requestedAccount) {
        // Find credential matching the requested account email
        for (const lc of linkedCreds) {
          const [cred] = await db.select().from(credentials).where(eq(credentials.id, lc.credentialId));
          if (cred?.accountEmail === requestedAccount) {
            targetCredentialId = lc.credentialId;
            break;
          }
        }
        if (!targetCredentialId) {
          return {
            success: false,
            errorCode: MCP_ERROR_CODES.MISSING_CREDENTIALS,
            errorMessage: `No credential found for account: ${requestedAccount}. Use gmail_list_accounts to see available accounts.`,
            errorData: { service: serviceType, requestedAccount },
          };
        }
      } else {
        // Use default credential, fall back to first
        const defaultCred = linkedCreds.find((lc) => lc.isDefault);
        targetCredentialId = defaultCred?.credentialId ?? linkedCreds[0].credentialId;
      }

      // Strip `account` from args before passing to handler
      const { account: _account, ...cleanArgs } = args;
      args = cleanArgs;

      const credential = await credentialVault.retrieve(targetCredentialId);
      if (credential) {
        context.credential = credential;
        resolvedCredentialId = targetCredentialId;
        const accessToken = await credentialVault.getValidAccessToken(targetCredentialId);
        if (accessToken) {
          context.accessToken = accessToken;
          const hasScope = await credentialCoversService(targetCredentialId, serviceType);
          if (!hasScope) {
            await createMCPReauthApproval(agentId, serviceType, targetCredentialId).catch(() => {});
            return {
              success: false,
              errorCode: MCP_ERROR_CODES.MISSING_CREDENTIALS,
              errorMessage: `Credential for ${serviceType} has insufficient scope — please re-authenticate`,
              errorData: { service: serviceType, reason: 'insufficient_scope' },
            };
          }
        } else {
          await createMCPReauthApproval(agentId, serviceType, targetCredentialId).catch(() => {});
          return {
            success: false,
            errorCode: MCP_ERROR_CODES.MISSING_CREDENTIALS,
            errorMessage: `Credentials expired and could not be refreshed for service: ${serviceType}`,
            errorData: { service: serviceType },
          };
        }
      }
    } else {
      // Fallback to legacy single credential from agent_service_access
      const [accessRecord] = await db
        .select()
        .from(agentServiceAccess)
        .where(and(eq(agentServiceAccess.agentId, agentId), eq(agentServiceAccess.serviceType, serviceType)));

      if (accessRecord?.credentialId) {
        const credential = await credentialVault.retrieve(accessRecord.credentialId);
        if (credential) {
          context.credential = credential;
          resolvedCredentialId = accessRecord.credentialId;
          const accessToken = await credentialVault.getValidAccessToken(accessRecord.credentialId);
          if (accessToken) {
            context.accessToken = accessToken;
            const hasScope = await credentialCoversService(accessRecord.credentialId, serviceType);
            if (!hasScope) {
              await createMCPReauthApproval(agentId, serviceType, accessRecord.credentialId).catch(() => {});
              return {
                success: false,
                errorCode: MCP_ERROR_CODES.MISSING_CREDENTIALS,
                errorMessage: `Credential for ${serviceType} has insufficient scope — please re-authenticate`,
                errorData: { service: serviceType, reason: 'insufficient_scope' },
              };
            }
          } else {
            await createMCPReauthApproval(agentId, serviceType, accessRecord.credentialId).catch(() => {});
            return {
              success: false,
              errorCode: MCP_ERROR_CODES.MISSING_CREDENTIALS,
              errorMessage: `Credentials expired and could not be refreshed for service: ${serviceType}`,
              errorData: { service: serviceType },
            };
          }
        }
      } else {
        // Check if this service requires credentials (from registry)
        const serviceDef = _registryLoaded ? (await import('@reins/servers')).serviceRegistry.get(serviceType) : null;
        const requiresAuth = serviceDef?.auth.required ?? false;
        if (requiresAuth) {
          return {
            success: false,
            errorCode: MCP_ERROR_CODES.MISSING_CREDENTIALS,
            errorMessage: `No credentials linked for service: ${serviceType}`,
            errorData: { service: serviceType },
          };
        }
      }
    }
  }

  // Get the server and call the tool
  const server = serverManager.getServer(serviceType);
  if (!server) {
    return {
      success: false,
      errorCode: MCP_ERROR_CODES.SERVICE_NOT_ENABLED,
      errorMessage: `Server not available: ${serviceType}`,
      errorData: { service: serviceType },
    };
  }

  // Auth failures surfacing from the handler itself — a revoked API key, a
  // scope the token never had — otherwise die here as prose the model cannot
  // act on: token-monitor watches only OAuth expiry, so nothing else would
  // ever tell the owner. Both shapes are covered: native servers return
  // {success:false, error}, while googleapis THROWS (init-servers.callTool
  // does not catch), so the GaxiosError passes through this frame.
  const credentialId = resolvedCredentialId;

  // Gmail and Outlook attachments are delivered as a signed download link rather than
  // base64 in the tool result. Injected here, after credential resolution,
  // because the link is bound to the account this call actually resolved to
  // — an agent with two mailboxes must not get a link that reads the other.
  if (serviceType === 'gmail' && credentialId) {
    context.signAttachmentUrl = (params) =>
      buildAttachmentLink({ agentId, credentialId, ...params });
  }
  if (serviceType === 'outlook_mail' && credentialId) {
    context.signAttachmentUrl = (params) =>
      buildAttachmentLink({ agentId, credentialId, ...params }, 'outlook');
  }

  let toolResult: Awaited<ReturnType<typeof server.callTool>>;
  try {
    toolResult = await server.callTool(toolName, args, context);
  } catch (err) {
    const rawCode = (err as { code?: unknown }).code;
    const status = (err as { status?: number }).status ?? (typeof rawCode === 'number' ? rawCode : undefined);
    const message = err instanceof Error ? err.message : String(err);
    if (credentialId && looksLikeAuthFailure(message, status)) {
      await flagAuthFailure(agentId, serviceType, credentialId);
    }
    throw err;
  }
  if (toolResult.success) {
    return { success: true, data: toolResult.data };
  }
  const errorMessage = typeof toolResult.error === 'string' ? toolResult.error : 'Unknown error';
  if (credentialId && looksLikeAuthFailure(errorMessage)) {
    await flagAuthFailure(agentId, serviceType, credentialId);
  }
  // Tool ran but returned error (use isToolError flag, not errorCode)
  return {
    success: false,
    isToolError: true,
    errorMessage,
  };
}

// ============================================================================
// Tool policy resolution
// ============================================================================

type ServiceInstanceRow = typeof agentServiceInstances.$inferSelect;

interface ToolPolicy {
  allowed: boolean;
  requiresApproval: boolean;
  hasInstances: boolean;
  serviceInstances: ServiceInstanceRow[];
  /** The instance the call is policy-checked against; undefined on the legacy path. */
  policyInstance: ServiceInstanceRow | undefined;
}

interface ToolPolicyError {
  error: { code: number; message: string; data: Record<string, unknown> };
}

/**
 * Load the agent's instances of `serviceType` and resolve the effective
 * permission of `toolName` for this call. The one definition of "what may this
 * agent do with this tool": tools/call and runAgentReadTool both answer it here,
 * so a watcher sweep can never read more than the agent could itself.
 */
export async function resolveToolPolicy(
  agentId: string,
  serviceType: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<ToolPolicy | ToolPolicyError> {
  // ALWAYS_APPROVE_TOOLS is filled from the registry; load it here so the lock
  // does not depend on the caller having done so.
  await ensureRegistry();

  // Find instances for this agent+service
  const serviceInstances = await db
    .select()
    .from(agentServiceInstances)
    .where(and(
      eq(agentServiceInstances.agentId, agentId),
      eq(agentServiceInstances.serviceType, serviceType),
      eq(agentServiceInstances.enabled, true)
    ));

  // Check if service is enabled (either via instances or legacy).
  //
  // Same rule as isServiceEnabledForAgent() in services/permissions.ts, which is
  // what the gateway-token HTTP routes use. Kept inline here because the rows are
  // needed below for credential resolution and the helper would re-query them —
  // change one, change the other, or a tool blocked over MCP becomes reachable
  // over HTTP.
  const hasInstances = serviceInstances.length > 0;
  if (!hasInstances) {
    const { enabled } = await getEffectivePermissions(agentId, serviceType);
    if (!enabled) {
      return {
        error: {
          code: MCP_ERROR_CODES.SERVICE_NOT_ENABLED,
          message: `Service not enabled for this agent: ${serviceType}`,
          data: { service: serviceType },
        },
      };
    }
  }

  // Check tool permission (instance-based or legacy)
  let allowed: boolean;
  let requiresApproval: boolean;
  let policyInstance: (typeof serviceInstances)[number] | undefined;

  if (hasInstances) {
    // Resolve which instance to use based on `account` arg — same rule as
    // executeTool: the named account, else the default, else the first.
    const requestedAccount = routingAccount(serviceType, args);
    let targetInstance = serviceInstances.find((i) => i.isDefault) ?? serviceInstances[0];

    if (requestedAccount) {
      let found = false;
      for (const inst of serviceInstances) {
        if (inst.credentialId) {
          const [cred] = await db.select().from(credentials).where(eq(credentials.id, inst.credentialId));
          if (cred?.accountEmail === requestedAccount) {
            targetInstance = inst;
            found = true;
            break;
          }
        }
      }
      // An unmatched account used to silently fall through to [0] and be
      // policy-checked against an instance the caller never named. Refuse it
      // here with the same error executeTool would produce.
      if (!found) {
        return {
          error: {
            code: MCP_ERROR_CODES.MISSING_CREDENTIALS,
            message: `No credential found for account: ${requestedAccount}. Use ${serviceType}_list_accounts to see available accounts.`,
            data: { service: serviceType, requestedAccount },
          },
        };
      }
    }

    policyInstance = targetInstance;
    const { tools: instanceToolPerms } = await getEffectiveInstancePermissions(targetInstance.id);
    const toolPerm = instanceToolPerms[toolName] ?? 'block';
    allowed = toolPerm !== 'block';
    requiresApproval = toolPerm === 'require_approval';
  } else {
    const result = await canAccessTool(agentId, serviceType, toolName);
    allowed = result.allowed;
    requiresApproval = result.requiresApproval;
  }

  // The hard lock: no stored override can take these out of approval.
  if (allowed && ALWAYS_APPROVE_TOOLS.has(toolName)) requiresApproval = true;

  return { allowed, requiresApproval, hasInstances, serviceInstances, policyInstance };
}

export type AgentReadResult =
  | { ok: true; data: unknown }
  | { ok: false; reason: 'not_enabled' | 'blocked' | 'needs_approval' | 'error'; message?: string };

/**
 * Run a tool as the agent only if its effective permission is 'allow'. Never
 * submits an approval; never audits as pending. For background reads (watcher
 * sweeps) that must stay inside what the agent can already do unprompted.
 * Every read it runs is audited like a tools/call, marked
 * source: 'thread_watcher' with the caller's context so the activity feed
 * can tell it from a call the agent made.
 */
export async function runAgentReadTool(
  agentId: string,
  rawToolName: string,
  args: Record<string, unknown>,
  auditContext: Record<string, unknown> = {},
): Promise<AgentReadResult> {
  await ensureRegistry();
  const toolName = canonicalToolName(rawToolName);

  // Same gate handleMCPRequest applies before any tools/call.
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
  if (!agent || agent.status !== 'active') {
    return { ok: false, reason: 'error', message: 'Agent not found or not active' };
  }

  // Same billing gate as tools/call: a lapsed account makes no tool calls,
  // background ones included.
  if (agent.userId) {
    const gate = await checkAccess(agent.userId);
    if (!gate.allowed) return { ok: false, reason: 'error', message: gate.reason ?? 'access_denied' };
  }

  const serviceType = getServiceTypeFromTool(toolName);
  if (!serviceType) return { ok: false, reason: 'error', message: `Unknown tool: ${toolName}` };

  const policy = await resolveToolPolicy(agentId, serviceType, toolName, args);
  if ('error' in policy) {
    // An unknown account is a source the agent does not hold, same as a
    // service it does not have.
    return { ok: false, reason: 'not_enabled', message: policy.error.message };
  }
  if (!policy.allowed) return { ok: false, reason: 'blocked' };
  if (policy.requiresApproval) return { ok: false, reason: 'needs_approval' };

  const metadata = { serviceType, source: 'thread_watcher', ...auditContext };
  const startTime = Date.now();
  let read: AgentReadResult;
  try {
    const result = await executeTool(agentId, serviceType, toolName, args, policy.hasInstances, policy.serviceInstances);
    read = result.success ? { ok: true, data: result.data } : { ok: false, reason: 'error', message: result.errorMessage };
  } catch (error) {
    read = { ok: false, reason: 'error', message: error instanceof Error ? error.message : 'Unknown error' };
  }
  await auditLogger.logToolCall(agentId, toolName, args, read.ok ? 'success' : 'error', Date.now() - startTime,
    read.ok ? metadata : { ...metadata, error: read.message });
  return read;
}

/**
 * The refusal message for a thread_add_watcher / thread_propose call naming a
 * watcher the agent could not itself read, or null when every watcher is granted.
 */
async function refuseUngrantedWatchers(
  agentId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<string | null> {
  let watchers: unknown[];
  if (toolName === 'thread_add_watcher') {
    watchers = [args];
  } else if (toolName === 'thread_propose' && args.watchers !== undefined) {
    if (!Array.isArray(args.watchers)) return 'WATCHER_SOURCE_NOT_GRANTED: watchers must be an array.';
    watchers = args.watchers;
  } else {
    return null;
  }

  for (const w of watchers) {
    if (!w || typeof w !== 'object') return 'WATCHER_SOURCE_NOT_GRANTED: each watcher must be an object.';
    const { kind, value, account } = w as Record<string, unknown>;
    const check = await checkWatcherAccess(agentId, { kind, value, account } as WatcherInput);
    if (!check.ok) return check.message;
  }
  return null;
}

// ============================================================================
// tools/call Handler
// ============================================================================

/**
 * Handle tools/call request
 * Executes a tool with permission checking and approval workflows
 */
async function handleCallTool(
  agentId: string,
  rawToolName: string,
  args: Record<string, unknown>,
  requestId: string | number
): Promise<MCPResponse> {
  const startTime = Date.now();

  // Accept pre-rename tool names. tools/list advertises only the canonical
  // names, but agents deployed before the rename — and skills that name the old
  // tools in prose — keep working.
  const toolName = canonicalToolName(rawToolName);

  // Built-in tool: whoami — the calling agent's own id and name. Read-only and
  // already authenticated by the time we are here, so no policy check applies.
  if (toolName === BUILTIN_TOOLS.whoami) {
    const [self] = await db.select().from(agents).where(eq(agents.id, agentId));
    const limits = await loadLimits(agentId);
    return {
      jsonrpc: '2.0', id: requestId,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ agentId, name: self?.name ?? null, limits }) }],
      },
    };
  }

  // Built-in tool: get_result — poll for deferred approval job status
  if (toolName === BUILTIN_TOOLS.getResult) {
    let { jobId } = args as { jobId?: string };

    // Fallback: if no jobId supplied (some LLMs call the tool without arguments),
    // look up the most recent deferred approval for this agent.
    if (!jobId || typeof jobId !== 'string') {
      const latest = await approvalQueue.getLatestDeferred(agentId);
      if (latest) {
        jobId = latest.id;
      } else {
        return {
          jsonrpc: '2.0', id: requestId,
          result: {
            content: [{ type: 'text', text: 'No pending deferred job found for this agent.' }],
            isError: true,
          },
        };
      }
    }

    const approval = await approvalQueue.get(jobId);

    // Security: only return results for jobs belonging to this agent
    if (!approval || approval.agentId !== agentId) {
      await auditLogger.logToolCall(agentId, BUILTIN_TOOLS.getResult, args, 'blocked', Date.now() - startTime, {
        reason: 'Job not found or agent mismatch',
        jobId,
      });
      return {
        jsonrpc: '2.0', id: requestId,
        error: { code: MCP_ERROR_CODES.INVALID_PARAMS, message: `Job not found: ${jobId}`, data: {} },
      };
    }

    // Long-poll: block up to 30s waiting for resolution so the agent gets a definitive answer
    // in a single call instead of having to loop (which causes intermediate messages to users).
    let currentApproval = approval;
    if (currentApproval.status === 'pending') {
      const deadline = Date.now() + 30_000;
      while (currentApproval.status === 'pending' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 1_000));
        const refreshed = await approvalQueue.get(jobId as string);
        if (refreshed && refreshed.agentId === agentId) {
          currentApproval = refreshed;
        }
      }
    }

    let jobResult: DeferredJobResult;

    if (currentApproval.status === 'pending') {
      jobResult = { status: 'pending', jobId, message: pendingApprovalUserMessage() };
    } else if (currentApproval.status === 'rejected') {
      jobResult = { status: 'rejected', jobId, reason: currentApproval.resolutionComment };
    } else if (currentApproval.status === 'changes_requested') {
      const revisionsRemaining = Math.max(0, MAX_REVISIONS - currentApproval.revision);
      jobResult = {
        status: 'changes_requested',
        jobId,
        feedback: currentApproval.resolutionComment,
        instruction:
          `The human did NOT approve this as written and wants it redone. Revise the arguments ` +
          `according to "feedback" and call ${currentApproval.tool} again with the corrected ` +
          `arguments. Do not ask the user for permission first, and do not repeat the identical call.` +
          (revisionsRemaining <= 1
            ? ` This is your last revision — if it is sent back again you must stop and ask the user directly.`
            : ''),
        revisionsRemaining,
      };
    } else if (currentApproval.status === 'expired') {
      jobResult = { status: 'expired', jobId };
    } else if (currentApproval.status === 'cancelled') {
      jobResult = {
        status: 'cancelled',
        jobId,
        reason: currentApproval.cancelReason,
        ...(currentApproval.replacedByApprovalId ? { replacedBy: currentApproval.replacedByApprovalId } : {}),
        message: 'This request was taken back with cancel_request and will never run. Stop polling it.',
      };
    } else {
      // approved — return result if execution completed, pending if executor hasn't run yet
      if (currentApproval.resultJson) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(currentApproval.resultJson);
        } catch {
          parsed = { raw: currentApproval.resultJson };
        }
        jobResult = { status: 'completed', jobId, result: parsed };
      } else {
        // Approved, but the executor has not finished. This reports the same
        // `pending` status as the awaiting-approval branch above and must not
        // reuse its message: the user has already approved, so sending them
        // back to /approvals would ask them to do a thing they just did.
        jobResult = { status: 'pending', jobId, message: approvedAwaitingResultMessage() };
      }
    }

    return {
      jsonrpc: '2.0', id: requestId,
      result: {
        content: [{ type: 'text', text: JSON.stringify(jobResult) }],
      },
    };
  }

  // Built-in tool: cancel_request — the agent takes back its own pending
  // approval. Outside the policy check like get_result: it can only remove
  // something the agent asked for, never grant or change anything.
  if (toolName === BUILTIN_TOOLS.cancelRequest) {
    return handleCancelRequest(agentId, args, requestId, startTime);
  }

  // Access gate: an active subscription, or a trial that has not run out.
  // A user with no trial date and no subscription predates trials and is
  // allowed through — see checkAccess.
  {
    const agentOwner = await client.execute({
      sql: `SELECT user_id FROM agents WHERE id = ? LIMIT 1`,
      args: [agentId],
    });
    const ownerId = agentOwner.rows[0]?.user_id as string | undefined;
    if (ownerId) {
      const gate = await checkAccess(ownerId);
      if (!gate.allowed) {
        await auditLogger.logToolCall(agentId, toolName, args, 'blocked', Date.now() - startTime, {
          reason: gate.reason ?? 'access_denied',
        });
        const text =
          gate.reason === 'trial_ended'
            ? 'The free trial on this account has ended, so this agent cannot make tool calls. ' +
              'Tell the user to choose a plan in the Helm dashboard; their data and memory are untouched.'
            : 'This account\'s subscription is not active, so this agent cannot make tool calls. ' +
              'Tell the user to review billing in the Helm dashboard.';
        return {
          jsonrpc: '2.0',
          id: requestId,
          result: { content: [{ type: 'text', text }], isError: true },
        };
      }
    }
  }

  // Determine service type from tool name
  const serviceType = getServiceTypeFromTool(toolName);
  if (!serviceType) {
    return {
      jsonrpc: '2.0',
      id: requestId,
      error: {
        code: MCP_ERROR_CODES.INVALID_PARAMS,
        message: `Unknown tool: ${toolName}`,
        data: { tool: toolName },
      },
    };
  }

  const policy = await resolveToolPolicy(agentId, serviceType, toolName, args);
  if ('error' in policy) {
    return { jsonrpc: '2.0', id: requestId, error: policy.error };
  }
  const { allowed, requiresApproval, hasInstances, serviceInstances, policyInstance } = policy;

  if (!allowed) {
    // tools/list is a union across instances, so a tool can be advertised yet
    // blocked on the instance this call resolved to. Say which account does
    // permit it, so the model retries with `account:` instead of concluding
    // the tool is off-limits.
    let blockedMessage = 'Tool blocked by policy';
    let blockedData: Record<string, unknown> = { tool: toolName };
    if (policyInstance && serviceInstances.length > 1) {
      const permitted = await permittedSiblingAccounts(serviceInstances, policyInstance.id, toolName);
      if (permitted.length > 0) {
        const blockedFor = (await accountEmailOf(policyInstance)) ?? 'the default account';
        blockedMessage =
          `${toolName} is blocked for ${blockedFor} but permitted for ${permitted.join(', ')}. ` +
          `Call it again with account: "${permitted[0]}".`;
        blockedData = { tool: toolName, blockedAccount: blockedFor, permittedAccounts: permitted };
      }
    }

    await auditLogger.logToolCall(agentId, toolName, args, 'blocked', Date.now() - startTime, {
      reason: 'Tool blocked by policy',
      serviceType,
      ...(blockedData.permittedAccounts ? { permittedAccounts: blockedData.permittedAccounts } : {}),
    });

    return {
      jsonrpc: '2.0',
      id: requestId,
      error: {
        code: MCP_ERROR_CODES.TOOL_BLOCKED,
        message: blockedMessage,
        data: blockedData,
      },
    };
  }

  // Handle approval workflow if required
  if (requiresApproval) {
    // A watcher may only cover what the agent can already read. Refuse here,
    // before the owner is asked, rather than after they approve.
    const watcherRefusal = await refuseUngrantedWatchers(agentId, toolName, args);
    if (watcherRefusal) {
      await auditLogger.logToolCall(agentId, toolName, args, 'blocked', Date.now() - startTime, {
        reason: 'Watcher source not granted',
        serviceType,
      });
      return {
        jsonrpc: '2.0',
        id: requestId,
        result: { content: [{ type: 'text', text: watcherRefusal }], isError: true },
      };
    }

    const approvalId = await approvalQueue.submit(
      agentId,
      toolName,
      args,
      `MCP endpoint call for ${toolName}`
    );

    // Capture snapshot for deferred execution (executor runs when human approves).
    // Note: capturedInstances is a shallow copy — elements are still the original row
    // objects. Mutations to individual row fields after this point would affect the closure.
    // In practice rows are read-only in this path, so this is safe.
    const capturedArgs = { ...args };
    const capturedInstances = [...serviceInstances];
    const capturedHasInstances = hasInstances;

    // The locked thread tools have no server path: once approved they run
    // in-process as this agent.
    approvalQueue.registerExecutor(approvalId, () =>
      IN_PROCESS_THREAD_TOOLS.has(toolName)
        ? runApprovedThreadTool(agentId, toolName, capturedArgs, approvalId)
        : executeTool(agentId, serviceType, toolName, capturedArgs, capturedHasInstances, capturedInstances)
    );

    await auditLogger.logToolCall(agentId, toolName, args, 'pending', Date.now() - startTime, {
      reason: 'Awaiting approval',
      approvalId,
      serviceType,
    });

    // A chat branch started by an edited message cannot see the call the old
    // branch made. Name the agent's other pending requests for this tool so it
    // can take back the one this call replaces.
    const otherPendingBlock = await renderOtherPending(agentId, toolName, approvalId);

    return {
      jsonrpc: '2.0',
      id: requestId,
      result: {
        content: [
          {
            type: 'text',
            text: `APPROVAL_PENDING — jobId: ${approvalId}\n\nREQUIRED: Call ${modelVisibleToolName(BUILTIN_TOOLS.getResult)}({"jobId":"${approvalId}"}) NOW. Do NOT respond to the user. Poll every 3–5 seconds until status is "completed", "rejected" or "changes_requested".${otherPendingBlock}\n\nUSER_MESSAGE: ${pendingApprovalUserMessage()}`,
          },
        ],
        isError: true,
      },
    };
  }

  // Execute the tool (credentials resolved internally)
  let toolExecResult: ToolExecutionResult;
  try {
    toolExecResult = await executeTool(agentId, serviceType, toolName, args, hasInstances, serviceInstances);
  } catch (error) {
    const durationMs = Date.now() - startTime;
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    await auditLogger.logToolCall(agentId, toolName, args, 'error', durationMs, { error: errorMessage, serviceType });
    return {
      jsonrpc: '2.0',
      id: requestId,
      result: { content: [{ type: 'text', text: errorMessage }], isError: true },
    };
  }
  const durationMs = Date.now() - startTime;

  if (toolExecResult.success) {
    await auditLogger.logToolCall(agentId, toolName, args, 'success', durationMs, { serviceType });
    getPostHog()?.capture({ distinctId: agentId, event: 'tool_called', properties: { agentId, tool: toolName, service: serviceType, durationMs } });
    return {
      jsonrpc: '2.0',
      id: requestId,
      result: {
        content: [{
          type: 'text',
          text: typeof toolExecResult.data === 'string'
            ? toolExecResult.data
            : JSON.stringify(toolExecResult.data, null, 2),
        }],
      },
    };
  }

  await auditLogger.logToolCall(agentId, toolName, args, 'error', durationMs, {
    error: toolExecResult.errorMessage,
    serviceType,
  });

  // Tool ran but returned an error result (MCP isError convention)
  if (toolExecResult.isToolError) {
    return {
      jsonrpc: '2.0',
      id: requestId,
      result: {
        content: [{ type: 'text', text: toolExecResult.errorMessage ?? 'Unknown error' }],
        isError: true,
      },
    };
  }

  // Credential/auth/policy error — JSON-RPC error response
  return {
    jsonrpc: '2.0',
    id: requestId,
    error: {
      code: toolExecResult.errorCode ?? -32000,
      message: toolExecResult.errorMessage ?? 'Tool execution failed',
      data: toolExecResult.errorData,
    },
  };
}
