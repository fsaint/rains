/**
 * Tests for MCP Agent Endpoint
 */

import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { approvalQueue } from '../approvals/queue.js';
import {
  handleMCPRequest,
  getServiceTypeFromTool,
  buildSkillCatalog,
  MCP_ERROR_CODES,
  type MCPRequest,
  looksLikeAuthFailure,
  _resetReauthThrottleForTests,
  runAgentReadTool,
} from './agent-endpoint.js';
import { client } from '../db/index.js';

// Mock dependencies
vi.mock('../config/index.js', () => ({
  config: {
    sessionSecret: 'test-secret-32-chars-long-padded!!',
    nodeEnv: 'test',
    dashboardUrl: 'http://localhost:5173',
    adminPassword: 'test-password',
    logLevel: 'silent',
    port: 0,
    host: '127.0.0.1',
    databaseUrl: 'postgres://localhost/test',
    encryptionKey: '0'.repeat(64),
  },
}));

vi.mock('../services/thread-watchers.js', () => ({
  checkWatcherAccess: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock('../services/thread-approved.js', () => ({
  IN_PROCESS_THREAD_TOOLS: new Set(['thread_propose', 'thread_close', 'thread_add_watcher']),
  runApprovedThreadTool: vi.fn().mockResolvedValue({ success: true, data: { id: 't-new' } }),
}));

vi.mock('../services/email.js', () => ({
  sendReauthEmail: vi.fn().mockResolvedValue(undefined),
}));

// Shared `where` mock so individual tests can override with mockReturnValueOnce
const { dbWhereMock, dbUpdateMock } = vi.hoisted(() => ({
  dbWhereMock: vi.fn().mockResolvedValue([{ id: 'agent-1', name: 'Test Agent', status: 'active' }]),
  dbUpdateMock: vi.fn(),
}));

vi.mock('../db/index.js', () => ({
  db: {
    select: vi.fn(() => ({
      from: () => ({
        where: dbWhereMock,
      }),
    })),
    update: vi.fn((table: unknown) => ({
      set: (values: unknown) => ({
        where: async () => {
          dbUpdateMock(table, values);
        },
      }),
    })),
  },
  client: {
    execute: vi.fn().mockResolvedValue({ rows: [] }),
  },
}));

vi.mock('../services/permissions.js', () => ({
  // Mirrors the real decoder: a JSON object or nothing.
  parseInstanceConfig: (raw: string | null | undefined) => {
    if (!raw) return null;
    try {
      const v = JSON.parse(raw);
      return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    } catch {
      return null;
    }
  },
  getDrivePathConfig: vi.fn().mockResolvedValue({ defaultLevel: 'write', rules: [] }),
  getEffectivePermissions: vi.fn().mockResolvedValue({
    enabled: true,
    tools: {
      gmail_list_messages: 'allow',
      gmail_get_message: 'allow',
      gmail_send_message: 'block',
      gmail_create_draft: 'require_approval',
    },
  }),
  getEffectiveInstancePermissions: vi.fn().mockResolvedValue({
    enabled: true,
    tools: {
      gmail_list_messages: 'allow',
      gmail_get_message: 'allow',
      gmail_send_message: 'block',
      gmail_create_draft: 'require_approval',
    },
  }),
  canAccessTool: vi.fn().mockImplementation(async (_agentId: string, _serviceType: string, toolName: string) => {
    if (toolName === 'gmail_send_message') {
      return { allowed: false, requiresApproval: false };
    }
    if (toolName === 'gmail_create_draft') {
      return { allowed: true, requiresApproval: true };
    }
    return { allowed: true, requiresApproval: false };
  }),
}));

// Only the builder is stubbed; the renderer and the description suffixes are
// the real ones, so these tests pin the text an agent actually sees.
vi.mock('../services/agent-limits.js', async () => {
  const actual = await vi.importActual<typeof import('../services/agent-limits.js')>('../services/agent-limits.js');
  return { ...actual, getAgentLimits: vi.fn().mockResolvedValue(null) };
});

vi.mock('@reins/servers', () => ({
  serviceDefinitions: [
    { type: 'gmail', name: 'Gmail' },
    { type: 'drive', name: 'Google Drive' },
    { type: 'calendar', name: 'Google Calendar', auth: { required: true, credentialServiceIds: ['calendar'] } },
    { type: 'web-search', name: 'Web Search' },
    { type: 'browser', name: 'Browser' },
    {
      type: 'threads',
      name: 'Threads',
      permissions: { alwaysApprove: ['thread_propose', 'thread_close', 'thread_add_watcher'] },
    },
  ],
  serviceRegistry: new Map([
    ['gmail', { type: 'gmail', auth: { required: false } }],
    ['drive', { type: 'drive', auth: { required: false } }],
    ['calendar', { type: 'calendar', auth: { required: false } }],
    ['web-search', { type: 'web-search', auth: { required: false } }],
    ['browser', { type: 'browser', auth: { required: false } }],
  ]),
  getServiceTypeFromToolName: (name: string) => {
    // Before the gmail_ arm, mirroring the real resolver's first-match order —
    // these prefixes do not overlap, but the ordering is the property.
    if (name.startsWith('helm_admin_')) return 'helm-admin';
    if (name.startsWith('gmail_')) return 'gmail';
    if (name.startsWith('outlook_mail_')) return 'outlook_mail';
    if (name.startsWith('thread_')) return 'threads';
    if (name.startsWith('drive_')) return 'drive';
    if (name.startsWith('calendar_')) return 'calendar';
    if (name === 'web_search' || name.startsWith('web_search_')) return 'web-search';
    if (name.startsWith('browser_')) return 'browser';
    return null;
  },
}));

vi.mock('./server-manager.js', () => ({
  serverManager: {
    getServer: vi.fn().mockReturnValue({
      serverType: 'gmail',
      name: 'Gmail',
      getToolDefinitions: () => [
        {
          name: 'gmail_list_messages',
          description: 'List email messages',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string' },
              maxResults: { type: 'number' },
            },
          },
        },
        {
          name: 'gmail_get_message',
          description: 'Get email message by ID',
          inputSchema: {
            type: 'object',
            properties: {
              messageId: { type: 'string' },
            },
            required: ['messageId'],
          },
        },
        {
          name: 'gmail_send_message',
          description: 'Send an email',
          inputSchema: {
            type: 'object',
            properties: {
              to: { type: 'string' },
              subject: { type: 'string' },
              body: { type: 'string' },
            },
          },
        },
        {
          name: 'gmail_create_draft',
          description: 'Create a draft email',
          inputSchema: {
            type: 'object',
            properties: {
              to: { type: 'string' },
              subject: { type: 'string' },
              body: { type: 'string' },
            },
          },
        },
      ],
      callTool: vi.fn().mockResolvedValue({
        success: true,
        data: [{ id: 'msg1', subject: 'Hello' }],
      }),
    }),
  },
}));

vi.mock('../approvals/queue.js', () => ({
  MAX_REVISIONS: 3,
  approvalQueue: {
    submit: vi.fn().mockResolvedValue('approval-123'),
    waitForDecision: vi.fn().mockResolvedValue({ approved: true, approver: 'user' }),
    registerExecutor: vi.fn(),
    get: vi.fn().mockResolvedValue(null),
    getLatestDeferred: vi.fn().mockResolvedValue(null),
    submitReauth: vi.fn().mockResolvedValue({ id: 'reauth-1', isNew: true, emailThrottled: false }),
    cancel: vi.fn().mockResolvedValue({ outcome: 'not_found' }),
    listPendingSiblings: vi.fn().mockResolvedValue({ total: 0, siblings: [] }),
  },
}));

vi.mock('../audit/logger.js', () => ({
  auditLogger: {
    logToolCall: vi.fn().mockResolvedValue(undefined),
    logApproval: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../credentials/vault.js', () => ({
  credentialVault: {
    retrieve: vi.fn().mockResolvedValue({
      serviceId: 'gmail',
      type: 'oauth2',
      data: { accessToken: 'test-token', tokenType: 'Bearer' },
    }),
    getValidAccessToken: vi.fn().mockResolvedValue('test-access-token'),
  },
}));
vi.mock('../services/billing.js', () => ({
  getSubscription: vi.fn().mockResolvedValue(null),
  upsertSubscription: vi.fn().mockResolvedValue(undefined),
  applyGracePeriod: vi.fn().mockResolvedValue(undefined),
  clearGrace: vi.fn().mockResolvedValue(undefined),
  cancelSubscription: vi.fn().mockResolvedValue(undefined),
  checkAccess: vi.fn().mockResolvedValue({ allowed: true }),
}));

// Trigger ensureRegistry() so _getServiceType is populated before synchronous tests run
beforeAll(async () => {
  await handleMCPRequest('any', { jsonrpc: '1.0' as '2.0', id: 0, method: 'tools/list' });
});

describe('getServiceTypeFromTool', () => {
  it('should return gmail for gmail_ prefix', () => {
    expect(getServiceTypeFromTool('gmail_list_messages')).toBe('gmail');
    expect(getServiceTypeFromTool('gmail_get_message')).toBe('gmail');
  });

  it('should return drive for drive_ prefix', () => {
    expect(getServiceTypeFromTool('drive_list_files')).toBe('drive');
    expect(getServiceTypeFromTool('drive_read_file')).toBe('drive');
  });

  it('should return calendar for calendar_ prefix', () => {
    expect(getServiceTypeFromTool('calendar_list_events')).toBe('calendar');
  });

  it('should return web-search for web_search prefix', () => {
    expect(getServiceTypeFromTool('web_search')).toBe('web-search');
    expect(getServiceTypeFromTool('web_search_news')).toBe('web-search');
  });

  it('should return browser for browser_ prefix', () => {
    expect(getServiceTypeFromTool('browser_navigate')).toBe('browser');
    expect(getServiceTypeFromTool('browser_screenshot')).toBe('browser');
  });

  it('should return null for unknown prefix', () => {
    expect(getServiceTypeFromTool('unknown_tool')).toBeNull();
    expect(getServiceTypeFromTool('random')).toBeNull();
  });
});

describe('handleMCPRequest', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Invalid requests', () => {
    it('should reject invalid JSON-RPC version', async () => {
      const request = {
        jsonrpc: '1.0' as '2.0',
        id: 1,
        method: 'tools/list' as const,
      };

      const response = await handleMCPRequest('agent-1', request);

      expect(response.error).toBeDefined();
      expect(response.error?.code).toBe(MCP_ERROR_CODES.INVALID_REQUEST);
    });

    it('should reject unknown method', async () => {
      const request: MCPRequest = {
        jsonrpc: '2.0',
        id: 1,
        method: 'unknown/method' as 'tools/list',
      };

      const response = await handleMCPRequest('agent-1', request);

      expect(response.error).toBeDefined();
      expect(response.error?.code).toBe(MCP_ERROR_CODES.METHOD_NOT_FOUND);
    });
  });

  describe('tools/list', () => {
    it('should return filtered tools for agent', async () => {
      const request: MCPRequest = {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      };

      const response = await handleMCPRequest('agent-1', request);

      expect(response.result).toBeDefined();
      const result = response.result as { tools: Array<{ name: string }> };
      expect(result.tools).toBeInstanceOf(Array);

      // Should include allowed tools
      const toolNames = result.tools.map((t) => t.name);
      expect(toolNames).toContain('gmail_list_messages');
      expect(toolNames).toContain('gmail_get_message');
      expect(toolNames).toContain('gmail_create_draft'); // require_approval is visible

      // Should NOT include blocked tools
      expect(toolNames).not.toContain('gmail_send_message');
    });
  });

  describe('tools/call', () => {
    it('should reject call without tool name', async () => {
      const request: MCPRequest = {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {},
      };

      const response = await handleMCPRequest('agent-1', request);

      expect(response.error).toBeDefined();
      expect(response.error?.code).toBe(MCP_ERROR_CODES.INVALID_PARAMS);
    });

    it('should reject call for unknown tool', async () => {
      const request: MCPRequest = {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'unknown_tool',
          arguments: {},
        },
      };

      const response = await handleMCPRequest('agent-1', request);

      expect(response.error).toBeDefined();
      expect(response.error?.code).toBe(MCP_ERROR_CODES.INVALID_PARAMS);
    });

    it('returns deferred response immediately when tool requires approval', async () => {
      const { approvalQueue } = await import('../approvals/queue.js');
      vi.mocked(client.execute).mockResolvedValue({
        rows: [{ id: 'dep-1', mcp_server_name: 'helm', has_onboarded: true }],
      } as any);

      const request: MCPRequest = {
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: {
          name: 'gmail_create_draft',
          arguments: { to: 'test@example.com', subject: 'Hello', body: 'World' },
        },
      };

      const response = await handleMCPRequest('agent-1', request);

      // Should return a result (not an error)
      expect(response.error).toBeUndefined();
      expect(response.result).toBeDefined();

      const result = response.result as { content: Array<{ type: string; text: string }> };
      expect(result.content).toHaveLength(1);
      expect(result.content[0].type).toBe('text');

      const text = result.content[0].text;
      expect(text).toContain('APPROVAL_PENDING');
      expect(text).toContain('get_result');
      expect(text).toContain('USER_MESSAGE:');
      expect(text).toContain('http://localhost:5173/approvals');

      // Extract jobId from "jobId: <id>" in the text
      const jobIdMatch = text.match(/jobId[":]+\s*"?([a-zA-Z0-9_-]+)"?/);
      expect(jobIdMatch).not.toBeNull();
      const jobId = jobIdMatch![1];
      expect(jobId.length).toBeGreaterThan(0);

      // registerExecutor must have been called with the jobId
      expect(approvalQueue.registerExecutor).toHaveBeenCalledWith(
        jobId,
        expect.any(Function),
      );
    });

    it('blocks a tool call when the owner\'s subscription has lapsed', async () => {
      const { client } = await import('../db/index.js');
      const { checkAccess } = await import('../services/billing.js');
      vi.mocked(client.execute).mockImplementation(async (q: unknown) => {
        const sql = typeof q === 'string' ? q : (q as { sql: string }).sql;
        if (sql.includes('SELECT user_id FROM agents WHERE id = ?')) {
          return { rows: [{ user_id: 'owner-1' }] } as never;
        }
        return { rows: [] } as never;
      });
      vi.mocked(checkAccess).mockResolvedValueOnce({ allowed: false, reason: 'subscription_lapsed' });

      const res = await handleMCPRequest('agent-1', {
        jsonrpc: '2.0', id: 9, method: 'tools/call',
        params: { name: 'gmail_search', arguments: { query: 'x' } },
      });

      expect(checkAccess).toHaveBeenCalledWith('owner-1');
      const result = res.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('subscription');
    });

    /** A trial that ran out must say so, not talk about a subscription. */
    it('blocks a tool call, and names the trial, once the trial has ended', async () => {
      const { client } = await import('../db/index.js');
      const { checkAccess } = await import('../services/billing.js');
      vi.mocked(client.execute).mockImplementation(async (q: unknown) => {
        const sql = typeof q === 'string' ? q : (q as { sql: string }).sql;
        if (sql.includes('SELECT user_id FROM agents WHERE id = ?')) {
          return { rows: [{ user_id: 'owner-1' }] } as never;
        }
        return { rows: [] } as never;
      });
      vi.mocked(checkAccess).mockResolvedValueOnce({ allowed: false, reason: 'trial_ended' });

      const res = await handleMCPRequest('agent-1', {
        jsonrpc: '2.0', id: 10, method: 'tools/call',
        params: { name: 'gmail_search', arguments: { query: 'x' } },
      });

      const result = res.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/free trial/i);
      // Reassures the user their data survives, which is the first thing they ask.
      expect(result.content[0].text).toMatch(/memory|data/i);
    });
  });
});

describe('helm rename', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('identifies the server as helm on initialize', async () => {
    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'initialize',
    });
    const result = response.result as { serverInfo: { name: string } };
    expect(result.serverInfo.name).toBe('helm');
  });

  it('advertises only the new built-in names in tools/list', async () => {
    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/list',
    });
    const toolNames = (response.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(toolNames).toContain('get_result');
    expect(toolNames).not.toContain('reins_get_result');
  });

  it('still dispatches the legacy reins_get_result name', async () => {
    vi.mocked(approvalQueue.get).mockResolvedValueOnce({
      id: 'job-1', agentId: 'agent-1', tool: 'gmail_send_email',
      arguments: {}, status: 'approved',
      requestedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000),
      resultJson: JSON.stringify({ messageId: 'msg-legacy' }),
    } as any);

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'reins_get_result', arguments: { jobId: 'job-1' } },
    });

    expect(response.error).toBeUndefined();
    const content = JSON.parse((response.result as { content: Array<{ text: string }> }).content[0].text);
    expect(content.status).toBe('completed');
    expect(content.result).toEqual({ messageId: 'msg-legacy' });
  });

  it('addresses get_result bare', async () => {
    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 43, method: 'tools/call',
      params: {
        name: 'gmail_create_draft',
        arguments: { to: 'test@example.com', subject: 'Hello', body: 'World' },
      },
    });

    const text = (response.result as { content: Array<{ text: string }> }).content[0].text;
    expect(text).toContain('APPROVAL_PENDING');
    expect(text).toContain('get_result');
    expect(text).not.toContain('reins__get_result');
    expect(text).not.toContain('helm__get_result');
  });
});

describe('get_result tool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('appears in tools/list for any agent', async () => {
    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/list',
    });
    const toolNames = (response.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(toolNames).toContain('get_result');
  });

  it('returns pending status for an unresolved job', async () => {
    // get_result long-polls for 30s when status is pending — use fake timers
    vi.useFakeTimers();

    const pendingApproval = {
      id: 'job-1', agentId: 'agent-1', tool: 'gmail_send_email',
      arguments: {}, status: 'pending',
      requestedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000),
    } as any;
    vi.mocked(approvalQueue.get).mockResolvedValue(pendingApproval);

    const responsePromise = handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get_result', arguments: { jobId: 'job-1' } },
    });

    // Advance past the 30s long-poll deadline
    await vi.advanceTimersByTimeAsync(31_000);
    const response = await responsePromise;

    vi.useRealTimers();

    expect(response.error).toBeUndefined();
    const content = JSON.parse((response.result as { content: Array<{ text: string }> }).content[0].text);
    expect(content.status).toBe('pending');
    expect(content.jobId).toBe('job-1');
    expect(content.message).toContain('http://localhost:5173/approvals');
  });

  it('returns completed status with result when job is approved and executed', async () => {
    vi.mocked(approvalQueue.get).mockResolvedValueOnce({
      id: 'job-1', agentId: 'agent-1', tool: 'gmail_send_email',
      arguments: {}, status: 'approved',
      requestedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000),
      resultJson: JSON.stringify({ messageId: 'msg-123' }),
    } as any);

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get_result', arguments: { jobId: 'job-1' } },
    });

    expect(response.error).toBeUndefined();
    const content = JSON.parse((response.result as { content: Array<{ text: string }> }).content[0].text);
    expect(content.status).toBe('completed');
    expect(content.result).toEqual({ messageId: 'msg-123' });
  });

  it('returns rejected status with reason', async () => {
    vi.mocked(approvalQueue.get).mockResolvedValueOnce({
      id: 'job-1', agentId: 'agent-1', tool: 'gmail_send_email',
      arguments: {}, status: 'rejected',
      requestedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000),
      resolutionComment: 'Not allowed at this time',
    } as any);

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get_result', arguments: { jobId: 'job-1' } },
    });

    expect(response.error).toBeUndefined();
    const content = JSON.parse((response.result as { content: Array<{ text: string }> }).content[0].text);
    expect(content.status).toBe('rejected');
    expect(content.reason).toBe('Not allowed at this time');
  });

  it('returns changes_requested with the human feedback and a revise instruction', async () => {
    vi.mocked(approvalQueue.get).mockResolvedValueOnce({
      id: 'job-1', agentId: 'agent-1', tool: 'gmail_send_message',
      arguments: {}, status: 'changes_requested', revision: 0,
      requestedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000),
      resolutionComment: 'drop Bob, make it shorter',
    } as any);

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get_result', arguments: { jobId: 'job-1' } },
    });

    expect(response.error).toBeUndefined();
    const content = JSON.parse((response.result as { content: Array<{ text: string }> }).content[0].text);
    expect(content.status).toBe('changes_requested');
    expect(content.feedback).toBe('drop Bob, make it shorter');
    // The instruction must name the tool to re-call — weaker models otherwise
    // treat the status as a stopping point (see docs/ops/COMMON_ERRORS.md).
    expect(content.instruction).toContain('gmail_send_message');
    expect(content.revisionsRemaining).toBe(3);
  });

  it('does not long-poll on changes_requested — it is a terminal state', async () => {
    vi.mocked(approvalQueue.get).mockResolvedValueOnce({
      id: 'job-1', agentId: 'agent-1', tool: 'gmail_send_message',
      arguments: {}, status: 'changes_requested', revision: 1,
      requestedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000),
      resolutionComment: 'shorter',
    } as any);

    // No timer advancement: if this awaited the 30s poll loop the test would hang.
    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get_result', arguments: { jobId: 'job-1' } },
    });

    const content = JSON.parse((response.result as { content: Array<{ text: string }> }).content[0].text);
    expect(content.status).toBe('changes_requested');
    expect(content.revisionsRemaining).toBe(2);
  });

  it('warns the agent when it is on its final revision', async () => {
    vi.mocked(approvalQueue.get).mockResolvedValueOnce({
      id: 'job-1', agentId: 'agent-1', tool: 'gmail_send_message',
      arguments: {}, status: 'changes_requested', revision: 2,
      requestedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000),
      resolutionComment: 'shorter still',
    } as any);

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get_result', arguments: { jobId: 'job-1' } },
    });

    const content = JSON.parse((response.result as { content: Array<{ text: string }> }).content[0].text);
    expect(content.revisionsRemaining).toBe(1);
    expect(content.instruction).toContain('last revision');
  });

  it('returns error for unknown jobId', async () => {
    vi.mocked(approvalQueue.get).mockResolvedValueOnce(null);

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get_result', arguments: { jobId: 'nonexistent' } },
    });

    expect(response.error).toBeDefined();
    expect(response.error!.message).toMatch(/not found/i);
  });

  it('only returns results for jobs belonging to the calling agent', async () => {
    vi.mocked(approvalQueue.get).mockResolvedValueOnce({
      id: 'job-1', agentId: 'other-agent', tool: 'gmail_send_email',
      arguments: {}, status: 'approved',
      requestedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000),
      resultJson: JSON.stringify({ secret: 'data' }),
    } as any);

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get_result', arguments: { jobId: 'job-1' } },
    });

    expect(response.error).toBeDefined();
    expect(response.error!.message).toMatch(/not found/i);
  });

  it('returns expired status for an expired job', async () => {
    vi.mocked(approvalQueue.get).mockResolvedValueOnce({
      id: 'job-1', agentId: 'agent-1', tool: 'gmail_send_email',
      arguments: {}, status: 'expired',
      requestedAt: new Date(), expiresAt: new Date(Date.now() - 1000),
    } as any);

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get_result', arguments: { jobId: 'job-1' } },
    });

    expect(response.error).toBeUndefined();
    const content = JSON.parse((response.result as { content: Array<{ text: string }> }).content[0].text);
    expect(content.status).toBe('expired');
    expect(content.jobId).toBe('job-1');
  });

  it('returns pending when approved but execution not yet complete', async () => {
    vi.mocked(approvalQueue.get).mockResolvedValueOnce({
      id: 'job-1', agentId: 'agent-1', tool: 'gmail_send_email',
      arguments: {}, status: 'approved',
      requestedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000),
      resultJson: undefined,
    } as any);

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get_result', arguments: { jobId: 'job-1' } },
    });

    expect(response.error).toBeUndefined();
    const content = JSON.parse((response.result as { content: Array<{ text: string }> }).content[0].text);
    expect(content.status).toBe('pending');
    expect(content.jobId).toBe('job-1');
    // Already approved, so this must NOT be the awaiting-approval message —
    // sending the user to /approvals would ask them to redo what they just did.
    expect(content.message).toMatch(/still running/i);
    expect(content.message).not.toContain('/approvals');
  });
});

describe('cancel_request tool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(approvalQueue.listPendingSiblings).mockResolvedValue({ total: 0, siblings: [] });
  });

  const call = (args: Record<string, unknown>) =>
    handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'cancel_request', arguments: args },
    });
  const body = (res: Awaited<ReturnType<typeof call>>) =>
    JSON.parse((res.result as { content: Array<{ text: string }> }).content[0].text);
  const approval = (overrides: Record<string, unknown>) => ({
    id: 'job-1', agentId: 'agent-1', tool: 'gmail_send_message', arguments: {},
    status: 'pending', revision: 0, requestedAt: new Date(), expiresAt: new Date(Date.now() + 3600_000),
    ...overrides,
  }) as any;

  it('appears in tools/list for any agent', async () => {
    const response = await handleMCPRequest('agent-1', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = (response.result as { tools: Array<{ name: string; description: string }> }).tools;
    const cancel = tools.find((t) => t.name === 'cancel_request');
    expect(cancel).toBeDefined();
    expect(cancel!.description).toMatch(/cancel first, then make the corrected call/i);
  });

  it('cancels as the calling agent, defaulting the reason to replaced', async () => {
    vi.mocked(approvalQueue.cancel).mockResolvedValueOnce({
      outcome: 'cancelled', request: approval({ status: 'cancelled', cancelReason: 'replaced' }),
    });

    const res = await call({ jobId: 'job-1', note: 'user changed the recipient' });

    expect(approvalQueue.cancel).toHaveBeenCalledWith('job-1', 'agent-1', 'replaced', 'user changed the recipient', undefined);
    expect(body(res)).toMatchObject({ status: 'cancelled', jobId: 'job-1', reason: 'replaced' });
    expect(body(res).message).toMatch(/now make the corrected call/i);
  });

  it('passes replacedBy through and reports the link', async () => {
    vi.mocked(approvalQueue.cancel).mockResolvedValueOnce({
      outcome: 'cancelled',
      request: approval({ status: 'cancelled', cancelReason: 'replaced', replacedByApprovalId: 'job-2' }),
    });

    const res = await call({ jobId: 'job-1', reason: 'replaced', replacedBy: 'job-2' });

    expect(approvalQueue.cancel).toHaveBeenCalledWith('job-1', 'agent-1', 'replaced', undefined, 'job-2');
    expect(body(res).replacedBy).toBe('job-2');
  });

  it('tells the agent not to resend when the original already ran', async () => {
    vi.mocked(approvalQueue.cancel).mockResolvedValueOnce({
      outcome: 'not_pending', request: approval({ status: 'approved', resultJson: '{"id":"msg-1"}' }),
    });

    const content = body(await call({ jobId: 'job-1' }));

    expect(content.status).toBe('already_executed');
    expect(content.result).toEqual({ id: 'msg-1' });
    expect(content.instruction).toMatch(/do not make the call again/i);
  });

  it('reports a call that is approved and still running as executing', async () => {
    vi.mocked(approvalQueue.cancel).mockResolvedValueOnce({
      outcome: 'not_pending', request: approval({ status: 'approved' }),
    });

    expect(body(await call({ jobId: 'job-1' })).status).toBe('executing');
  });

  it('reports other terminal states as nothing to cancel', async () => {
    vi.mocked(approvalQueue.cancel).mockResolvedValueOnce({
      outcome: 'not_pending', request: approval({ status: 'rejected' }),
    });

    expect(body(await call({ jobId: 'job-1' })).status).toBe('rejected');
  });

  it("answers another agent's job exactly like a missing one", async () => {
    vi.mocked(approvalQueue.cancel).mockResolvedValueOnce({ outcome: 'not_found' });

    const res = await call({ jobId: 'job-9' });

    expect(res.error?.code).toBe(MCP_ERROR_CODES.INVALID_PARAMS);
    expect(res.error?.message).toBe('Job not found: job-9');
  });

  it('rejects a missing jobId or an unknown reason without touching the queue', async () => {
    expect((await call({})).error?.message).toMatch(/jobId is required/);
    expect((await call({ jobId: 'job-1', reason: 'oops' })).error?.message).toMatch(/reason must be/);
    expect(approvalQueue.cancel).not.toHaveBeenCalled();
  });

  it('get_result reports a cancelled job as terminal', async () => {
    vi.mocked(approvalQueue.get).mockResolvedValueOnce(
      approval({ status: 'cancelled', cancelReason: 'replaced', replacedByApprovalId: 'job-2' })
    );

    const res = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'get_result', arguments: { jobId: 'job-1' } },
    });

    const content = JSON.parse((res.result as { content: Array<{ text: string }> }).content[0].text);
    expect(content).toMatchObject({ status: 'cancelled', reason: 'replaced', replacedBy: 'job-2' });
    expect(content.message).toMatch(/stop polling/i);
  });
});

describe('OTHER_PENDING on a new approval', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(client.execute).mockResolvedValue({
      rows: [{ id: 'dep-1', mcp_server_name: 'helm', has_onboarded: true }],
    } as any);
  });

  const draft = () => handleMCPRequest('agent-1', {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'gmail_create_draft', arguments: { to: 'test@example.com', subject: 'Hello', body: 'World' } },
  });
  const textOf = (res: Awaited<ReturnType<typeof draft>>) =>
    (res.result as { content: Array<{ text: string }> }).content[0].text;

  it('is absent when the agent has no other pending request for the tool', async () => {
    vi.mocked(approvalQueue.listPendingSiblings).mockResolvedValueOnce({ total: 0, siblings: [] });

    expect(textOf(await draft())).not.toContain('OTHER_PENDING');
  });

  it('names the earlier requests and the exact cancel call', async () => {
    vi.mocked(approvalQueue.listPendingSiblings).mockResolvedValueOnce({
      total: 4,
      siblings: [
        { id: 'old-1', requestedAt: new Date(Date.now() - 4 * 60_000), arguments: { to: 'dana@example.com', subject: 'Q3' } },
        { id: 'old-2', requestedAt: new Date(), arguments: { body: 'x'.repeat(500) } },
      ],
    });

    const text = textOf(await draft());

    expect(approvalQueue.listPendingSiblings).toHaveBeenCalledWith('agent-1', 'gmail_create_draft', 'approval-123');
    expect(text).toContain('OTHER_PENDING: 4 earlier requests for gmail_create_draft');
    expect(text).toContain('jobId old-1 (4 min ago)');
    expect(text).toContain('…and 2 more');
    expect(text).toContain('cancel_request({"jobId":"old-1","reason":"replaced","replacedBy":"approval-123"})');
    expect(text).toMatch(/already_executed/);
    // Long arguments are cut short.
    const line = text.split('\n').find((l) => l.includes('jobId old-2'))!;
    expect(line.length).toBeLessThan(200);
    // The user-facing line stays last.
    expect(text.trim().split('\n').pop()).toMatch(/^USER_MESSAGE:/);
  });

  it('still returns APPROVAL_PENDING if the sibling lookup fails', async () => {
    vi.mocked(approvalQueue.listPendingSiblings).mockRejectedValueOnce(new Error('db down'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    const text = textOf(await draft());

    expect(text).toContain('APPROVAL_PENDING');
    expect(text).not.toContain('OTHER_PENDING');
    err.mockRestore();
  });
});

describe('scope guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns MISSING_CREDENTIALS when credential granted_services excludes the service', async () => {
    // Override vault mock: return a valid credential + access token
    const { credentialVault } = await import('../credentials/vault.js');
    vi.mocked(credentialVault.retrieve).mockResolvedValueOnce({
      serviceId: 'google',
      type: 'oauth2' as const,
      data: { accessToken: 'test-token', tokenType: 'Bearer' },
    });
    vi.mocked(credentialVault.getValidAccessToken).mockResolvedValueOnce('test-access-token');

    // Override db mock for each sequential where() call:
    // 1. agents lookup → agent found
    dbWhereMock.mockResolvedValueOnce([{ id: 'agent-1', name: 'Test Agent', status: 'active' }]);
    // 2. agentServiceInstances → empty (forces legacy path)
    dbWhereMock.mockResolvedValueOnce([]);
    // 3. agentServiceCredentials → empty (forces agentServiceAccess path)
    dbWhereMock.mockResolvedValueOnce([]);
    // 4. agentServiceAccess → has a credential
    dbWhereMock.mockResolvedValueOnce([{ credentialId: 'cred-1' }]);
    // 5. credentials grantedServices → only gmail, not calendar
    dbWhereMock.mockResolvedValueOnce([{ grantedServices: '["gmail"]' }]);

    const request: MCPRequest = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'calendar_create_event',
        arguments: { summary: 'Test' },
      },
    };

    const response = await handleMCPRequest('agent-1', request);
    expect(response.error?.code).toBe(MCP_ERROR_CODES.MISSING_CREDENTIALS);
    expect(response.error?.message).toContain('insufficient scope');
  });

  it('allows through when granted_services is null (backward compat)', async () => {
    // Override vault mock
    const { credentialVault } = await import('../credentials/vault.js');
    vi.mocked(credentialVault.retrieve).mockResolvedValueOnce({
      serviceId: 'google',
      type: 'oauth2' as const,
      data: { accessToken: 'test-token', tokenType: 'Bearer' },
    });
    vi.mocked(credentialVault.getValidAccessToken).mockResolvedValueOnce('test-access-token');

    // 1. agents → found
    dbWhereMock.mockResolvedValueOnce([{ id: 'agent-1', name: 'Test Agent', status: 'active' }]);
    // 2. agentServiceInstances → empty
    dbWhereMock.mockResolvedValueOnce([]);
    // 3. agentServiceCredentials → empty
    dbWhereMock.mockResolvedValueOnce([]);
    // 4. agentServiceAccess → has credential
    dbWhereMock.mockResolvedValueOnce([{ credentialId: 'cred-1' }]);
    // 5. credentials grantedServices → null (no scope info)
    dbWhereMock.mockResolvedValueOnce([{ grantedServices: null }]);

    const request: MCPRequest = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'calendar_create_event',
        arguments: { summary: 'Test' },
      },
    };

    const response = await handleMCPRequest('agent-1', request);
    // Should NOT be a MISSING_CREDENTIALS error for insufficient scope
    const isInsufficientScope = response.error?.message?.includes('insufficient scope');
    expect(isInsufficientScope).toBeFalsy();
  });
});

describe('auth-failure reauth hook', () => {
  const agentRow = [{ id: 'agent-1', name: 'Test Agent', status: 'active' }];

  /** Legacy-path sequence: agent → no instances → no junction creds → access row → granted null. */
  function wireLegacyCredential() {
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([]);
    dbWhereMock.mockResolvedValueOnce([]);
    dbWhereMock.mockResolvedValueOnce([{ credentialId: 'cred-1' }]);
    dbWhereMock.mockResolvedValueOnce([{ grantedServices: null }]);
  }

  async function wireVault() {
    const { credentialVault } = await import('../credentials/vault.js');
    vi.mocked(credentialVault.retrieve).mockResolvedValueOnce({
      serviceId: 'google',
      type: 'oauth2' as const,
      data: { accessToken: 'test-token', tokenType: 'Bearer' },
    } as never);
    vi.mocked(credentialVault.getValidAccessToken).mockResolvedValueOnce('test-access-token');
  }

  // A calendar tool, deliberately: gmail/drive tools also trigger Drive-path
  // and gateway-token injection in executeTool, which consumes extra queries
  // and would desync the sequential dbWhereMock wiring below.
  const listCall = (): MCPRequest => ({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'calendar_list_events', arguments: {} },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    _resetReauthThrottleForTests();
  });

  it('raises a reauth approval when the handler reports 401', async () => {
    await wireVault();
    wireLegacyCredential();
    const { serverManager } = await import('./server-manager.js');
    const server = serverManager.getServer('calendar')!;
    vi.mocked(server.callTool).mockResolvedValueOnce({ success: false, error: 'API error: 401 Unauthorized' });

    const response = await handleMCPRequest('agent-1', listCall());

    const { approvalQueue } = await import('../approvals/queue.js');
    expect(approvalQueue.submitReauth).toHaveBeenCalledWith(
      'agent-1',
      'calendar',
      expect.stringContaining('re-authenticate'),
      expect.objectContaining({ credentialId: 'cred-1', source: 'mcp_tool_call' }),
      expect.any(Number),
    );
    expect((response.result as { isError?: boolean }).isError).toBe(true);
  });

  it('raises reauth when the handler throws a scope-flavoured 403', async () => {
    // googleapis throws (init-servers.callTool does not catch), so the hook
    // must cover the throw path, not only {success:false} returns.
    await wireVault();
    wireLegacyCredential();
    const { serverManager } = await import('./server-manager.js');
    const server = serverManager.getServer('calendar')!;
    vi.mocked(server.callTool).mockRejectedValueOnce(
      Object.assign(new Error('Insufficient Permission'), { status: 403 })
    );

    await handleMCPRequest('agent-1', listCall());

    const { approvalQueue } = await import('../approvals/queue.js');
    expect(approvalQueue.submitReauth).toHaveBeenCalled();
  });

  it('does not raise reauth for an ordinary tool error or a generic 403', async () => {
    const { serverManager } = await import('./server-manager.js');
    const { approvalQueue } = await import('../approvals/queue.js');
    const server = serverManager.getServer('calendar')!;

    await wireVault();
    wireLegacyCredential();
    vi.mocked(server.callTool).mockResolvedValueOnce({ success: false, error: 'Message not found' });
    await handleMCPRequest('agent-1', listCall());

    await wireVault();
    wireLegacyCredential();
    vi.mocked(server.callTool).mockRejectedValueOnce(
      Object.assign(new Error('API error: 403 Forbidden'), { status: 403 })
    );
    await handleMCPRequest('agent-1', listCall());

    expect(approvalQueue.submitReauth).not.toHaveBeenCalled();
  });

  it('does not raise reauth when no credential was resolved', async () => {
    // Credential-less services (memory, skills) 401 when the gateway token is
    // missing — re-consenting a human fixes nothing there. No access row →
    // no credential resolved → the 401 stays a plain tool error.
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([]); // no instances
    dbWhereMock.mockResolvedValueOnce([]); // no junction credentials
    dbWhereMock.mockResolvedValueOnce([]); // no access row
    const { serverManager } = await import('./server-manager.js');
    const server = serverManager.getServer('calendar')!;
    vi.mocked(server.callTool).mockResolvedValueOnce({ success: false, error: 'API error: 401 Unauthorized' });

    await handleMCPRequest('agent-1', listCall());

    const { approvalQueue } = await import('../approvals/queue.js');
    expect(approvalQueue.submitReauth).not.toHaveBeenCalled();
  });

  it('names the account in the reauth it raises', async () => {
    // "The gmail credentials for your agent" is not actionable with two Google
    // accounts connected; the approval must say which one to reconnect.
    const { client } = await import('../db/index.js');
    vi.mocked(client.execute).mockImplementation(async (q: unknown) => {
      const sql = typeof q === 'string' ? q : (q as { sql: string }).sql;
      if (sql.includes('SELECT account_email FROM credentials')) {
        return { rows: [{ account_email: 'fsaint@helloseer.com' }] } as never;
      }
      return { rows: [] } as never;
    });
    await wireVault();
    wireLegacyCredential();
    const { serverManager } = await import('./server-manager.js');
    const server = serverManager.getServer('calendar')!;
    vi.mocked(server.callTool).mockResolvedValueOnce({ success: false, error: 'API error: 401 Unauthorized' });

    await handleMCPRequest('agent-1', listCall());

    const { approvalQueue } = await import('../approvals/queue.js');
    expect(approvalQueue.submitReauth).toHaveBeenCalledWith(
      'agent-1',
      'calendar',
      expect.stringContaining('fsaint@helloseer.com'),
      expect.objectContaining({ credentialId: 'cred-1', accountEmail: 'fsaint@helloseer.com' }),
      expect.any(Number),
    );
    // Restore the plain default for the tests that follow.
    vi.mocked(client.execute).mockReset();
    vi.mocked(client.execute).mockResolvedValue({ rows: [] } as never);
  });

  it('throttles repeat failures on the same credential', async () => {
    const { serverManager } = await import('./server-manager.js');
    const { approvalQueue } = await import('../approvals/queue.js');
    const server = serverManager.getServer('calendar')!;

    for (let i = 0; i < 2; i++) {
      await wireVault();
      wireLegacyCredential();
      vi.mocked(server.callTool).mockResolvedValueOnce({ success: false, error: 'API error: 401 Unauthorized' });
      await handleMCPRequest('agent-1', listCall());
    }

    expect(approvalQueue.submitReauth).toHaveBeenCalledTimes(1);
  });
});

describe('looksLikeAuthFailure', () => {
  it('matches credential failures', () => {
    expect(looksLikeAuthFailure('API error: 401 Unauthorized')).toBe(true);
    expect(looksLikeAuthFailure('Invalid Credentials', 401)).toBe(true);
    expect(looksLikeAuthFailure('anything at all', 401)).toBe(true);
    expect(looksLikeAuthFailure('Insufficient Permission')).toBe(true);
    expect(looksLikeAuthFailure('Request had insufficient authentication scopes.')).toBe(true);
    expect(looksLikeAuthFailure('ACCESS_TOKEN_SCOPE_INSUFFICIENT')).toBe(true);
    expect(looksLikeAuthFailure('invalid api key')).toBe(true);
  });

  it('rejects failures re-consent cannot fix', () => {
    expect(looksLikeAuthFailure('API error: 403 Forbidden')).toBe(false);
    expect(looksLikeAuthFailure('API error: 404 Not Found')).toBe(false);
    expect(looksLikeAuthFailure('User rate limit exceeded')).toBe(false);
    expect(looksLikeAuthFailure(undefined)).toBe(false);
  });
});

describe('buildSkillCatalog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function skillRows(n: number) {
    return Array.from({ length: n }, (_, i) => ({
      slug: `skill-${i}`,
      name: `Skill ${i}`,
      description: `Use for task ${i}.`,
      required_services: '[]',
    }));
  }

  it('offers the installer when the agent has no skills at all', async () => {
    // Previously this returned null and the description stayed empty — which
    // left a fresh agent with no way to learn setup exists, since the boot
    // skill that would say so is exactly what is missing.
    vi.mocked(client.execute).mockResolvedValueOnce({ rows: [] } as any);

    const catalog = await buildSkillCatalog('agent-1');
    expect(catalog).not.toBeNull();
    expect(catalog).toContain('install-skills');
  });

  it('offers the installer when skills exist but the boot skill does not', async () => {
    vi.mocked(client.execute).mockResolvedValueOnce({ rows: skillRows(2) } as any);

    const catalog = await buildSkillCatalog('agent-1');
    expect(catalog).toContain('skill-0');
    expect(catalog).toContain('install-skills');
  });

  it('stays quiet once the boot skill is installed', async () => {
    vi.mocked(client.execute).mockResolvedValueOnce({
      rows: [{ slug: 'helm-boot', name: 'Boot', description: 'Orient.', required_services: '[]', version: null }],
    } as any);

    const catalog = await buildSkillCatalog('agent-1');
    expect(catalog).not.toContain('install-skills');
  });

  it('lists each skill with its slug, description, and required services', async () => {
    vi.mocked(client.execute).mockResolvedValueOnce({
      rows: [
        { slug: 'inbox-triage', name: 'Inbox Triage', description: 'Clean the inbox.', required_services: '["gmail"]' },
        { slug: 'notes', name: 'Notes', description: 'Take notes.', required_services: '[]' },
      ],
    } as any);

    const catalog = await buildSkillCatalog('agent-1');

    expect(catalog).toContain('- inbox-triage — Clean the inbox. (needs: gmail)');
    // No requirements means no noisy empty parenthetical.
    expect(catalog).toContain('- notes — Take notes.');
    expect(catalog).not.toContain('notes — Take notes. (needs:');
  });

  it('renders tool tokens bare', async () => {
    vi.mocked(client.execute).mockResolvedValueOnce({
      rows: [{ slug: 'helm-boot', name: 'Boot', description: 'Use {{tool:gmail_search}}.', required_services: '[]', version: null }],
    } as any);

    const catalog = await buildSkillCatalog('agent-1');

    expect(catalog).toContain('Use gmail_search.');
    expect(catalog).not.toContain('reins__');
  });

  it('tells the agent the list may be stale, since tools/list is cached per session', async () => {
    vi.mocked(client.execute).mockResolvedValueOnce({ rows: skillRows(1) } as any);

    const catalog = await buildSkillCatalog('agent-1');

    expect(catalog).toContain('may be stale');
    expect(catalog).toContain('skills_list');
  });

  it('caps the number of skills and says how many were omitted', async () => {
    vi.mocked(client.execute).mockResolvedValueOnce({ rows: skillRows(35) } as any);

    const catalog = await buildSkillCatalog('agent-1');

    expect(catalog).toContain('skill-29');
    expect(catalog).not.toContain('skill-30');
    expect(catalog).toContain('…and 5 more.');
  });

  it('truncates rather than letting one huge catalog bloat every tools/list', async () => {
    vi.mocked(client.execute).mockResolvedValueOnce({
      rows: Array.from({ length: 30 }, (_, i) => ({
        slug: `skill-${i}`,
        name: `Skill ${i}`,
        description: 'x'.repeat(300),
        required_services: '[]',
      })),
    } as any);

    const catalog = await buildSkillCatalog('agent-1');

    expect(catalog!.length).toBeLessThan(2200);
    expect(catalog).toContain('(truncated)');
  });
});

// ============================================================================
// The skill-authoring privilege boundary
// ============================================================================

/**
 * The feature's whole claim is "one architect agent can author skills, the
 * others cannot". There is no agent role column — the boundary is simply
 * whether the service is enabled on that agent, so it is worth a test that
 * fails loudly if anything ever auto-enables it.
 */
describe('skill-authoring enablement boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses an authoring call from an agent without the service enabled', async () => {
    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'skill_authoring_create', arguments: { name: 'X', description: 'd', body: 'b' } },
    });

    expect(response.result).toBeUndefined();
    // Either "unknown tool" or "service not enabled" — what matters is that it
    // never reaches a handler.
    expect([
      MCP_ERROR_CODES.SERVICE_NOT_ENABLED,
      MCP_ERROR_CODES.INVALID_PARAMS,
      MCP_ERROR_CODES.TOOL_BLOCKED,
    ]).toContain(response.error?.code);
  });

  it('does not advertise any authoring tool to an ordinary agent', async () => {
    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/list',
    });

    const toolNames = (response.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(toolNames.some((n) => n.startsWith('skill_authoring_'))).toBe(false);
  });
});

describe('gateway token injection', () => {
  /**
   * Services whose handlers call back into the platform API get the agent's
   * gateway token in their tool context. The list of them is hardcoded in
   * handleCallTool, and leaving a service out of it fails silently in the worst
   * way: the handlers send no x-reins-agent-secret, every request comes back
   * 401, and it reads like a broken credential rather than a missing line.
   * helm-admin was added to that list after exactly this happened.
   */
  beforeEach(() => {
    vi.clearAllMocks();
    // The same mock answers the agent lookup and the instance query, in that
    // order: the agent must exist, and no instance rows sends the call down the
    // legacy permission path, which is the simpler one to assert on.
    dbWhereMock
      .mockResolvedValueOnce([{ id: 'agent-1', name: 'Test Agent', status: 'active' }])
      .mockResolvedValue([]);
  });

  async function callAdminTool() {
    const callTool = vi.fn().mockResolvedValue({ success: true, data: { agents: [] } });
    const { serverManager } = await import('./server-manager.js');
    vi.mocked(serverManager.getServer).mockReturnValue({
      serverType: 'helm-admin',
      name: 'Helm Admin',
      getToolDefinitions: () => [
        { name: 'helm_admin_list_agents', description: 'List agents', inputSchema: { type: 'object', properties: {} } },
      ],
      callTool,
    } as never);

    const { getEffectivePermissions } = await import('../services/permissions.js');
    vi.mocked(getEffectivePermissions).mockResolvedValue({
      enabled: true,
      tools: { helm_admin_list_agents: 'allow' },
    } as never);

    vi.mocked(client.execute).mockResolvedValue({
      rows: [{ gateway_token: 'gw-secret', id: 'dep-1', mcp_server_name: 'helm' }],
    } as never);

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'helm_admin_list_agents', arguments: {} },
    });

    return { callTool, response };
  }

  /** Run one allowed tool call against a stub server and capture what it received. */
  async function callServiceTool(
    serverType: string,
    toolName: string,
    args: Record<string, unknown>
  ) {
    const callTool = vi.fn().mockResolvedValue({ success: true, data: {} });
    const { serverManager } = await import('./server-manager.js');
    vi.mocked(serverManager.getServer).mockReturnValue({
      serverType,
      name: serverType,
      getToolDefinitions: () => [
        { name: toolName, description: 'x', inputSchema: { type: 'object', properties: {} } },
      ],
      callTool,
    } as never);

    const { getEffectivePermissions } = await import('../services/permissions.js');
    vi.mocked(getEffectivePermissions).mockResolvedValue({
      enabled: true,
      tools: { [toolName]: 'allow' },
    } as never);

    vi.mocked(client.execute).mockResolvedValue({
      rows: [{ gateway_token: 'gw-secret', id: 'dep-1', mcp_server_name: 'helm' }],
    } as never);

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: toolName, arguments: args },
    });

    return { callTool, response };
  }

  it('gives outlook mail tools the gateway token, so source:"upload" files resolve', async () => {
    // Without it an Outlook draft with a local file 401s at /api/agent-uploads.
    const { callTool, response } = await callServiceTool(
      'outlook_mail',
      'outlook_mail_create_draft',
      { to: ['a@example.com'], subject: 's' }
    );

    expect(response.error).toBeUndefined();
    expect(callTool).toHaveBeenCalledWith(
      'outlook_mail_create_draft',
      expect.anything(),
      expect.objectContaining({ gatewayToken: 'gw-secret' })
    );
  });

  describe('a draft named by the jobId of the approval that created it', () => {
    /**
     * gmail_create_draft under approval answers with a jobId before the Gmail
     * draft exists, and models go on to use that jobId as the draftId. Sending
     * already resolves it; editing and deleting must too, or the agent is told
     * the draft it just made does not exist.
     */
    function createdBy(jobId: string, gmailDraftId: string) {
      vi.mocked(approvalQueue.get).mockImplementation(async (id: string) =>
        id === jobId
          ? ({
              id: jobId,
              tool: 'gmail_create_draft',
              resultJson: JSON.stringify({ success: true, data: { draftId: gmailDraftId } }),
            } as never)
          : (null as never)
      );
    }

    it('edits the real Gmail draft', async () => {
      createdBy('job-1', 'r-1');

      const { callTool } = await callServiceTool('gmail', 'gmail_update_draft', {
        draftId: 'job-1', to: ['a@example.com'], subject: 's',
      });

      expect(callTool).toHaveBeenCalledWith(
        'gmail_update_draft',
        expect.objectContaining({ draftId: 'r-1' }),
        expect.anything()
      );
    });

    it('deletes the real Gmail drafts, leaving ordinary ids as they are', async () => {
      createdBy('job-1', 'r-1');

      const { callTool } = await callServiceTool('gmail', 'gmail_delete_draft', {
        draftIds: ['job-1', 'r-9'],
      });

      expect(callTool).toHaveBeenCalledWith(
        'gmail_delete_draft',
        expect.objectContaining({ draftIds: ['r-1', 'r-9'] }),
        expect.anything()
      );
    });
  });

  it('gives helm-admin tools the gateway token they authenticate with', async () => {
    const { callTool, response } = await callAdminTool();

    expect(response.error).toBeUndefined();
    expect(callTool).toHaveBeenCalledWith(
      'helm_admin_list_agents',
      {},
      expect.objectContaining({ gatewayToken: 'gw-secret' })
    );
  });
});

describe('whoami tool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Earlier suites leave the agent lookup returning nothing; restore the default row.
    dbWhereMock.mockResolvedValue([{ id: 'agent-1', name: 'Test Agent', status: 'active' }]);
    vi.mocked(client.execute).mockResolvedValue({ rows: [] } as any);
  });

  it('appears in tools/list for any agent, whatever services it has', async () => {
    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/list',
    });
    const toolNames = (response.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(toolNames).toContain('whoami');
  });

  it('returns the calling agent\'s id and name', async () => {
    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 7, method: 'tools/call',
      params: { name: 'whoami', arguments: {} },
    });

    expect(response.error).toBeUndefined();
    const text = (response.result as { content: Array<{ text: string }> }).content[0].text;
    expect(JSON.parse(text)).toEqual({ agentId: 'agent-1', name: 'Test Agent', limits: null });
  });
});

describe('owner-set limits surfaced by the MCP', () => {
  const PROJECT = '11111111-1111-4111-8111-111111111111';
  const limits = {
    memory: { scopes: [{ slug: 'lva', name: 'LVA', isDefault: true }] },
    hermeneutix: [{ projectId: PROJECT, projectName: 'LVA' }],
    drive: { defaultLevel: 'blocked' as const, rules: [{ folderId: 'folder-1', label: '/proj', permission: 'read' as const }] },
  };
  const agentRow = [{ id: 'agent-1', name: 'Test Agent', status: 'active' }];
  const inst = (id: string, serviceType: string) =>
    ({ id, agentId: 'agent-1', serviceType, enabled: true, isDefault: true, credentialId: null, config: null });

  beforeEach(async () => {
    vi.clearAllMocks();
    dbWhereMock.mockReset();
    dbWhereMock.mockResolvedValue(agentRow);
    vi.mocked(client.execute).mockReset();
    vi.mocked(client.execute).mockResolvedValue({ rows: [] } as never);
    const { getAgentLimits } = await import('../services/agent-limits.js');
    vi.mocked(getAgentLimits).mockReset();
    vi.mocked(getAgentLimits).mockResolvedValue(null);
    const { serverManager } = await import('./server-manager.js');
    vi.mocked(serverManager.getServer).mockReset();
    vi.mocked(serverManager.getServer).mockReturnValue({
      serverType: 'mixed',
      name: 'Mixed',
      getToolDefinitions: () => [
        { name: 'memory_create', description: 'Create a memory entry.', inputSchema: { type: 'object', properties: {} } },
        { name: 'hermeneutix_list_meetings', description: 'List meetings.', inputSchema: { type: 'object', properties: {} } },
        { name: 'drive_read_file', description: 'Read a Drive file.', inputSchema: { type: 'object', properties: {} } },
        { name: 'calendar_list_events', description: 'List events.', inputSchema: { type: 'object', properties: {} } },
      ],
      callTool: vi.fn().mockResolvedValue({ success: true, data: [] }),
    } as never);
    const { getEffectiveInstancePermissions } = await import('../services/permissions.js');
    vi.mocked(getEffectiveInstancePermissions).mockResolvedValue({
      enabled: true,
      tools: { memory_create: 'allow', hermeneutix_list_meetings: 'allow', drive_read_file: 'allow', calendar_list_events: 'allow' },
    } as never);
  });

  const listTools = async () => {
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([inst('i-mem', 'memory')]);
    const response = await handleMCPRequest('agent-1', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = (response.result as { tools: Array<{ name: string; description: string }> }).tools;
    return Object.fromEntries(tools.map((t) => [t.name, t.description]));
  };

  it('initialize carries the rendered limits as instructions', async () => {
    const { getAgentLimits } = await import('../services/agent-limits.js');
    vi.mocked(getAgentLimits).mockResolvedValue(limits);

    const response = await handleMCPRequest('agent-1', { jsonrpc: '2.0', id: 1, method: 'initialize' });

    const result = response.result as { instructions?: string; serverInfo: { name: string } };
    expect(result.serverInfo.name).toBe('helm');
    expect(result.instructions).toContain("Limits set by this agent's owner");
    expect(result.instructions).toContain('lva (default)');
    expect(result.instructions).toContain(`"LVA" (${PROJECT})`);
    expect(result.instructions).toContain('/proj (folder-1): read');
  });

  it('initialize has no instructions key when nothing is restricted', async () => {
    const response = await handleMCPRequest('agent-1', { jsonrpc: '2.0', id: 1, method: 'initialize' });

    expect(response.error).toBeUndefined();
    expect(response.result).not.toHaveProperty('instructions');
  });

  it('initialize still succeeds, without instructions, when the limits lookup throws', async () => {
    const { getAgentLimits } = await import('../services/agent-limits.js');
    vi.mocked(getAgentLimits).mockRejectedValue(new Error('db down'));

    const response = await handleMCPRequest('agent-1', { jsonrpc: '2.0', id: 1, method: 'initialize' });

    expect(response.error).toBeUndefined();
    expect(response.result).not.toHaveProperty('instructions');
  });

  it('tools/list suffixes the descriptions of limited services and leaves the rest alone', async () => {
    const { getAgentLimits } = await import('../services/agent-limits.js');
    vi.mocked(getAgentLimits).mockResolvedValue(limits);

    const descriptions = await listTools();

    expect(descriptions.memory_create).toBe('Create a memory entry. Scopes you can reach: lva (default).');
    expect(descriptions.hermeneutix_list_meetings).toBe('List meetings. Limited to project "LVA"; project_id is filled in.');
    expect(descriptions.drive_read_file).toBe('Read a Drive file. Limited to Drive folder(s) /proj (read); files elsewhere are refused.');
    expect(descriptions.calendar_list_events).toBe('List events.');
  });

  it('tools/list leaves every description untouched when nothing is restricted', async () => {
    const descriptions = await listTools();

    expect(descriptions.memory_create).toBe('Create a memory entry.');
    expect(descriptions.hermeneutix_list_meetings).toBe('List meetings.');
    expect(descriptions.drive_read_file).toBe('Read a Drive file.');
  });

  it('whoami returns the limits object and its description says so', async () => {
    const { getAgentLimits } = await import('../services/agent-limits.js');
    vi.mocked(getAgentLimits).mockResolvedValue(limits);

    const descriptions = await listTools();
    expect(descriptions.whoami).toMatch(/limits/i);
    expect(descriptions.whoami).toMatch(/memory scopes/i);

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'whoami', arguments: {} },
    });
    const text = (response.result as { content: Array<{ text: string }> }).content[0].text;
    expect(JSON.parse(text)).toEqual({ agentId: 'agent-1', name: 'Test Agent', limits });
  });

  it('whoami reports limits: null when nothing is restricted', async () => {
    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'whoami', arguments: {} },
    });
    const text = (response.result as { content: Array<{ text: string }> }).content[0].text;
    expect(JSON.parse(text)).toEqual({ agentId: 'agent-1', name: 'Test Agent', limits: null });
  });
});

describe('runAgentReadTool', () => {
  const agentRow = [{ id: 'agent-1', name: 'Test Agent', status: 'active' }];

  beforeEach(async () => {
    vi.clearAllMocks();
    dbWhereMock.mockReset();
    dbWhereMock.mockResolvedValue([{ id: 'agent-1', name: 'Test Agent', status: 'active' }]);
    const { serverManager } = await import('./server-manager.js');
    vi.mocked(serverManager.getServer).mockReturnValue({
      serverType: 'gmail',
      name: 'Gmail',
      getToolDefinitions: () => [],
      callTool: vi.fn().mockResolvedValue({ success: true, data: [{ id: 'msg1' }] }),
    } as never);
  });

  it('runAgentReadTool returns needs_approval and submits nothing when the tool is require_approval', async () => {
    const { auditLogger } = await import('../audit/logger.js');
    dbWhereMock.mockResolvedValueOnce(agentRow); // agent status check
    dbWhereMock.mockResolvedValueOnce([]); // no instances → legacy canAccessTool

    const res = await runAgentReadTool('agent-1', 'gmail_create_draft', { to: 'x@y.com' });

    expect(res).toEqual({ ok: false, reason: 'needs_approval' });
    expect(approvalQueue.submit).not.toHaveBeenCalled();
    expect(approvalQueue.registerExecutor).not.toHaveBeenCalled();
    expect(auditLogger.logToolCall).not.toHaveBeenCalled();
  });

  it('returns blocked for a blocked tool', async () => {
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([]);

    const res = await runAgentReadTool('agent-1', 'gmail_send_message', {});

    expect(res).toEqual({ ok: false, reason: 'blocked' });
  });

  it('returns not_enabled when the agent does not hold the service', async () => {
    const { getEffectivePermissions } = await import('../services/permissions.js');
    vi.mocked(getEffectivePermissions).mockResolvedValueOnce({ enabled: false, tools: {} } as never);
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([]);

    const res = await runAgentReadTool('agent-1', 'gmail_list_messages', {});

    expect(res.ok).toBe(false);
    expect(!res.ok && res.reason).toBe('not_enabled');
  });

  it('returns not_enabled for an account the agent does not hold', async () => {
    const inst = { id: 'inst-a', agentId: 'agent-1', serviceType: 'gmail', enabled: true, isDefault: true, credentialId: 'cred-a' };
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([inst]);
    dbWhereMock.mockResolvedValueOnce([{ accountEmail: 'a@example.com' }]);

    const res = await runAgentReadTool('agent-1', 'gmail_list_messages', { account: 'nobody@example.com' });

    expect(res.ok).toBe(false);
    expect(!res.ok && res.reason).toBe('not_enabled');
  });

  it('runs an allow tool and returns its data', async () => {
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([]);

    const res = await runAgentReadTool('agent-1', 'gmail_list_messages', {});

    expect(res).toEqual({ ok: true, data: [{ id: 'msg1' }] });
    expect(approvalQueue.submit).not.toHaveBeenCalled();
  });

  it('audits each read it runs as a background watcher read', async () => {
    const { auditLogger } = await import('../audit/logger.js');
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([]);

    await runAgentReadTool('agent-1', 'gmail_list_messages', { q: 'x' }, { watcherId: 'w1', threadId: 't1' });

    expect(auditLogger.logToolCall).toHaveBeenCalledTimes(1);
    expect(auditLogger.logToolCall).toHaveBeenCalledWith('agent-1', 'gmail_list_messages', { q: 'x' }, 'success', expect.any(Number), {
      serviceType: 'gmail', source: 'thread_watcher', watcherId: 'w1', threadId: 't1',
    });
  });

  it('audits a failed read as an error', async () => {
    const { auditLogger } = await import('../audit/logger.js');
    const { serverManager } = await import('./server-manager.js');
    vi.mocked(serverManager.getServer).mockReturnValue({
      serverType: 'gmail',
      name: 'Gmail',
      getToolDefinitions: () => [],
      callTool: vi.fn().mockResolvedValue({ success: false, error: 'quota' }),
    } as never);
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([]);

    const res = await runAgentReadTool('agent-1', 'gmail_list_messages', {}, { watcherId: 'w1' });

    expect(res.ok).toBe(false);
    expect(auditLogger.logToolCall).toHaveBeenCalledWith('agent-1', 'gmail_list_messages', {}, 'error', expect.any(Number),
      expect.objectContaining({ serviceType: 'gmail', source: 'thread_watcher', watcherId: 'w1' }));
  });

  it('runs nothing for an agent that is not active', async () => {
    const { serverManager } = await import('./server-manager.js');
    dbWhereMock.mockResolvedValueOnce([{ id: 'agent-1', name: 'Test Agent', status: 'suspended' }]);

    const res = await runAgentReadTool('agent-1', 'gmail_list_messages', {});

    expect(res.ok).toBe(false);
    expect(!res.ok && res.reason).toBe('error');
    expect(serverManager.getServer).not.toHaveBeenCalled();
  });

  it('runs nothing for an agent whose owner\'s billing has lapsed', async () => {
    const { serverManager } = await import('./server-manager.js');
    const { checkAccess } = await import('../services/billing.js');
    vi.mocked(checkAccess).mockResolvedValueOnce({ allowed: false, reason: 'trial_ended' });
    dbWhereMock.mockResolvedValueOnce([{ id: 'agent-1', name: 'Test Agent', status: 'active', userId: 'owner-1' }]);

    const res = await runAgentReadTool('agent-1', 'gmail_list_messages', {});

    expect(checkAccess).toHaveBeenCalledWith('owner-1');
    expect(res).toEqual({ ok: false, reason: 'error', message: 'trial_ended' });
    expect(serverManager.getServer).not.toHaveBeenCalled();
  });

  it('returns error for an unknown tool', async () => {
    const res = await runAgentReadTool('agent-1', 'unknown_tool', {});

    expect(res.ok).toBe(false);
    expect(!res.ok && res.reason).toBe('error');
  });
});

describe('watcher pre-approval check', () => {
  const refusal = 'WATCHER_SOURCE_NOT_GRANTED: this agent cannot read Gmail.';

  beforeEach(async () => {
    vi.clearAllMocks();
    dbWhereMock.mockReset();
    dbWhereMock.mockResolvedValue([{ id: 'agent-1', name: 'Test Agent', status: 'active' }]);
    const { client } = await import('../db/index.js');
    vi.mocked(client.execute).mockReset();
    vi.mocked(client.execute).mockResolvedValue({ rows: [] } as never);
    // Policy alone puts these behind approval here; 'locked thread tools'
    // covers an agent whose override says allow.
    const { canAccessTool } = await import('../services/permissions.js');
    vi.mocked(canAccessTool).mockResolvedValue({ allowed: true, requiresApproval: true });
  });

  const call = (name: string, args: Record<string, unknown>) => {
    dbWhereMock.mockResolvedValueOnce([{ id: 'agent-1', name: 'Test Agent', status: 'active' }]); // agent status check
    dbWhereMock.mockResolvedValueOnce([]); // no threads instances → legacy canAccessTool
    return handleMCPRequest('agent-1', { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } });
  };

  it('thread_add_watcher with an ungranted source returns a tool error before any approval is submitted', async () => {
    const { checkWatcherAccess } = await import('../services/thread-watchers.js');
    vi.mocked(checkWatcherAccess).mockResolvedValueOnce({ ok: false, message: refusal });

    const res = await call('thread_add_watcher', { thread_id: 't1', kind: 'gmail_sender', value: 'bob@x.com', account: 'ana@y.com' });

    expect(checkWatcherAccess).toHaveBeenCalledWith('agent-1', { kind: 'gmail_sender', value: 'bob@x.com', account: 'ana@y.com' });
    const result = res.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(refusal);
    expect(approvalQueue.submit).not.toHaveBeenCalled();
    expect(approvalQueue.registerExecutor).not.toHaveBeenCalled();
  });

  it('thread_propose with an ungranted watcher returns a tool error before any approval is submitted', async () => {
    const { checkWatcherAccess } = await import('../services/thread-watchers.js');
    vi.mocked(checkWatcherAccess)
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, message: refusal });

    const res = await call('thread_propose', {
      title: 'Seed round',
      watchers: [
        { kind: 'hx_project', value: 'p-1' },
        { kind: 'gmail_query', value: 'from:vc' },
      ],
    });

    expect(checkWatcherAccess).toHaveBeenCalledTimes(2);
    expect(checkWatcherAccess).toHaveBeenLastCalledWith('agent-1', { kind: 'gmail_query', value: 'from:vc', account: undefined });
    const result = res.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(refusal);
    expect(approvalQueue.submit).not.toHaveBeenCalled();
  });

  it('thread_propose refuses a malformed watchers argument before any approval is submitted', async () => {
    for (const watchers of ['gmail_sender:bob', [null], ['x']]) {
      const res = await call('thread_propose', { title: 'Seed round', watchers });
      const result = res.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/^WATCHER_SOURCE_NOT_GRANTED/);
    }
    expect(approvalQueue.submit).not.toHaveBeenCalled();
  });

  it('raises the approval when every watcher is granted', async () => {
    const { checkWatcherAccess } = await import('../services/thread-watchers.js');

    const res = await call('thread_add_watcher', { thread_id: 't1', kind: 'hx_project', value: 'p-1' });

    expect(checkWatcherAccess).toHaveBeenCalledTimes(1);
    expect(approvalQueue.submit).toHaveBeenCalledTimes(1);
    expect((res.result as { content: Array<{ text: string }> }).content[0].text).toContain('APPROVAL_PENDING');
  });

  describe('with a threads instance and a Gmail account', () => {
    // Every agent has a credential-less threads instance (enableDefaultServices),
    // so a watcher's `account` must not be read as the threads routing account.
    const threadsInst = { id: 'inst-t', agentId: 'agent-1', serviceType: 'threads', enabled: true, isDefault: true, credentialId: null };

    beforeEach(async () => {
      const { getEffectiveInstancePermissions } = await import('../services/permissions.js');
      vi.mocked(getEffectiveInstancePermissions).mockResolvedValue({
        enabled: true,
        tools: { thread_add_watcher: 'require_approval', thread_propose: 'require_approval' },
      } as never);
    });

    const callWithInstance = (args: Record<string, unknown>) => {
      dbWhereMock.mockResolvedValueOnce([{ id: 'agent-1', name: 'Test Agent', status: 'active' }]);
      dbWhereMock.mockResolvedValueOnce([threadsInst]);
      return handleMCPRequest('agent-1', {
        jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'thread_add_watcher', arguments: args },
      });
    };

    it('thread_add_watcher with a held account reaches the watcher check and the approval', async () => {
      const { checkWatcherAccess } = await import('../services/thread-watchers.js');

      const res = await callWithInstance({ thread_id: 't1', kind: 'gmail_sender', value: 'bob@x.com', account: 'ana@y.com' });

      expect(res.error).toBeUndefined();
      expect(checkWatcherAccess).toHaveBeenCalledWith('agent-1', { kind: 'gmail_sender', value: 'bob@x.com', account: 'ana@y.com' });
      expect(approvalQueue.submit).toHaveBeenCalledTimes(1);
      expect((res.result as { content: Array<{ text: string }> }).content[0].text).toContain('APPROVAL_PENDING');
    });

    it('thread_add_watcher with an account the agent does not hold gets the watcher refusal, no approval', async () => {
      const { checkWatcherAccess } = await import('../services/thread-watchers.js');
      vi.mocked(checkWatcherAccess).mockResolvedValueOnce({
        ok: false, message: 'WATCHER_SOURCE_NOT_GRANTED: this agent does not hold the Gmail account other@z.com.',
      });

      const res = await callWithInstance({ thread_id: 't1', kind: 'gmail_sender', value: 'bob@x.com', account: 'other@z.com' });

      expect(res.error).toBeUndefined();
      const result = res.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/^WATCHER_SOURCE_NOT_GRANTED/);
      expect(approvalQueue.submit).not.toHaveBeenCalled();
    });
  });

  it('thread_propose without watchers checks nothing and raises the approval', async () => {
    const { checkWatcherAccess } = await import('../services/thread-watchers.js');

    await call('thread_propose', { title: 'Seed round' });

    expect(checkWatcherAccess).not.toHaveBeenCalled();
    expect(approvalQueue.submit).toHaveBeenCalledTimes(1);
  });
});

describe('locked thread tools', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    dbWhereMock.mockReset();
    dbWhereMock.mockResolvedValue([{ id: 'agent-1', name: 'Test Agent', status: 'active' }]);
    const { client } = await import('../db/index.js');
    vi.mocked(client.execute).mockReset();
    vi.mocked(client.execute).mockResolvedValue({ rows: [] } as never);
    // The agent's override says allow for every threads tool.
    const { canAccessTool } = await import('../services/permissions.js');
    vi.mocked(canAccessTool).mockResolvedValue({ allowed: true, requiresApproval: false });
  });

  const call = (name: string, args: Record<string, unknown>) => {
    dbWhereMock.mockResolvedValueOnce([{ id: 'agent-1', name: 'Test Agent', status: 'active' }]); // agent status check
    dbWhereMock.mockResolvedValueOnce([]); // no threads instances → legacy canAccessTool
    return handleMCPRequest('agent-1', { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } });
  };
  const text = (res: Awaited<ReturnType<typeof handleMCPRequest>>) =>
    (res.result as { content: Array<{ text: string }> }).content[0].text;

  it('thread_propose requires approval even when the agent override is allow', async () => {
    const { serverManager } = await import('./server-manager.js');

    const res = await call('thread_propose', { title: 'Seed round', goal: 'Close it' });

    expect(approvalQueue.submit).toHaveBeenCalledWith('agent-1', 'thread_propose', { title: 'Seed round', goal: 'Close it' }, expect.any(String));
    expect(text(res).startsWith('APPROVAL_PENDING')).toBe(true);
    expect(serverManager.getServer).not.toHaveBeenCalled();
  });

  it.each(['thread_close', 'thread_add_watcher'])('%s requires approval even when the override is allow', async (tool) => {
    const res = await call(tool, { thread_id: 't1', retrospective: 'r', decisions: [], kind: 'hx_project', value: 'p-1' });
    expect(approvalQueue.submit).toHaveBeenCalledTimes(1);
    expect(text(res).startsWith('APPROVAL_PENDING')).toBe(true);
  });

  it('the lock holds on the instance path too', async () => {
    const { getEffectiveInstancePermissions } = await import('../services/permissions.js');
    vi.mocked(getEffectiveInstancePermissions).mockResolvedValueOnce({
      enabled: true, tools: { thread_close: 'allow' },
    } as never);
    const threadsInst = { id: 'inst-t', agentId: 'agent-1', serviceType: 'threads', enabled: true, isDefault: true, credentialId: null };
    dbWhereMock.mockResolvedValueOnce([{ id: 'agent-1', name: 'Test Agent', status: 'active' }]);
    dbWhereMock.mockResolvedValueOnce([threadsInst]);

    const res = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 10, method: 'tools/call',
      params: { name: 'thread_close', arguments: { thread_id: 't1', retrospective: 'r', decisions: [] } },
    });

    expect(approvalQueue.submit).toHaveBeenCalledTimes(1);
    expect(text(res).startsWith('APPROVAL_PENDING')).toBe(true);
  });

  it('a blocked thread_close stays blocked', async () => {
    const { canAccessTool } = await import('../services/permissions.js');
    vi.mocked(canAccessTool).mockResolvedValue({ allowed: false, requiresApproval: false });

    const res = await call('thread_close', { thread_id: 't1', retrospective: 'r', decisions: [] });

    expect(res.error?.code).toBe(MCP_ERROR_CODES.TOOL_BLOCKED);
    expect(approvalQueue.submit).not.toHaveBeenCalled();
    expect(approvalQueue.registerExecutor).not.toHaveBeenCalled();
  });

  it('a tool outside the lock still runs at allow', async () => {
    const res = await call('thread_log_event', { thread_id: 't1', title: 'Met Bob' });
    expect(approvalQueue.submit).not.toHaveBeenCalled();
    expect(res.error).toBeUndefined();
    expect((res.result as { isError?: boolean }).isError).toBeUndefined();
  });

  it('the registered executor for thread_propose calls runApprovedThreadTool, not executeTool', async () => {
    const { runApprovedThreadTool } = await import('../services/thread-approved.js');
    const { serverManager } = await import('./server-manager.js');
    const args = { title: 'Seed round', goal: 'Close it', scope: 'work' };

    await call('thread_propose', args);

    expect(approvalQueue.registerExecutor).toHaveBeenCalledWith('approval-123', expect.any(Function));
    const executor = vi.mocked(approvalQueue.registerExecutor).mock.calls[0][1];
    await expect(executor()).resolves.toEqual({ success: true, data: { id: 't-new' } });
    expect(runApprovedThreadTool).toHaveBeenCalledWith('agent-1', 'thread_propose', args, 'approval-123');
    expect(serverManager.getServer).not.toHaveBeenCalled();
  });

  it('the executor for an ordinary approval still goes through executeTool', async () => {
    const { runApprovedThreadTool } = await import('../services/thread-approved.js');
    const { canAccessTool } = await import('../services/permissions.js');
    vi.mocked(canAccessTool).mockResolvedValue({ allowed: true, requiresApproval: true });

    await call('gmail_create_draft', { to: 'x@y.com' });

    const executor = vi.mocked(approvalQueue.registerExecutor).mock.calls[0][1];
    await executor();
    expect(runApprovedThreadTool).not.toHaveBeenCalled();
  });

  it('an allow-override agent naming an ungranted watcher is refused before any approval', async () => {
    const { checkWatcherAccess } = await import('../services/thread-watchers.js');
    vi.mocked(checkWatcherAccess).mockResolvedValueOnce({ ok: false, message: 'WATCHER_SOURCE_NOT_GRANTED: no.' });

    const res = await call('thread_add_watcher', { thread_id: 't1', kind: 'gmail_sender', value: 'bob@x.com' });

    expect(text(res)).toBe('WATCHER_SOURCE_NOT_GRANTED: no.');
    expect(approvalQueue.submit).not.toHaveBeenCalled();
  });

  it('runAgentReadTool reports needs_approval for a locked tool at allow', async () => {
    dbWhereMock.mockResolvedValueOnce([{ id: 'agent-1', name: 'Test Agent', status: 'active' }]);
    dbWhereMock.mockResolvedValueOnce([]);

    const res = await runAgentReadTool('agent-1', 'thread_propose', { title: 'x', goal: 'g' });

    expect(res).toEqual({ ok: false, reason: 'needs_approval' });
  });
});

describe('multi-account policy', () => {
  const instA = { id: 'inst-a', agentId: 'agent-1', serviceType: 'gmail', enabled: true, isDefault: true, credentialId: 'cred-a' };
  const instB = { id: 'inst-b', agentId: 'agent-1', serviceType: 'gmail', enabled: true, isDefault: false, credentialId: 'cred-b' };
  const agentRow = [{ id: 'agent-1', name: 'Test Agent', status: 'active' }];

  beforeEach(async () => {
    vi.clearAllMocks();
    // Earlier tests can leave unconsumed mockResolvedValueOnce entries queued
    // (clearAllMocks does not drop once-queues), and this describe depends on
    // exact call order — start from a clean queue. Safe only because this
    // describe is last in the file.
    dbWhereMock.mockReset();
    dbWhereMock.mockResolvedValue([{ id: 'agent-1', name: 'Test Agent', status: 'active' }]);
    const { client } = await import('../db/index.js');
    vi.mocked(client.execute).mockReset();
    vi.mocked(client.execute).mockResolvedValue({ rows: [] } as never);
    // Earlier tests also override getServer's return persistently; restore a
    // stub carrying the gmail/calendar tools these tests list and call.
    const { serverManager } = await import('./server-manager.js');
    vi.mocked(serverManager.getServer).mockReset();
    vi.mocked(serverManager.getServer).mockReturnValue({
      serverType: 'gmail',
      name: 'Gmail',
      getToolDefinitions: () => [
        { name: 'gmail_list_messages', description: 'List email messages', inputSchema: { type: 'object', properties: {} } },
        { name: 'gmail_send_message', description: 'Send an email', inputSchema: { type: 'object', properties: {} } },
        { name: 'calendar_list_events', description: 'List events', inputSchema: { type: 'object', properties: {} } },
      ],
      callTool: vi.fn().mockResolvedValue({ success: true, data: [] }),
    } as never);
    const { getEffectiveInstancePermissions } = await import('../services/permissions.js');
    // The owner's intent: send is allowed only on account B.
    vi.mocked(getEffectiveInstancePermissions).mockImplementation(async (id: string) => ({
      enabled: true,
      tools: {
        gmail_list_messages: 'allow',
        calendar_list_events: 'allow',
        gmail_send_message: id === 'inst-b' ? 'allow' : 'block',
      },
    }) as never);
  });

  it('lists a tool permitted on any account — account: selects the instance', async () => {
    // tools/list is a union across instances by design: the tool IS callable,
    // with account:. Narrowing the list to the default instance would hide a
    // working capability.
    dbWhereMock.mockResolvedValueOnce(agentRow); // status check
    dbWhereMock.mockResolvedValueOnce([instA, instB]);

    const response = await handleMCPRequest('agent-1', { jsonrpc: '2.0', id: 1, method: 'tools/list' });

    const names = (response.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(names).toContain('gmail_send_message');
    expect(names).toContain('gmail_list_messages');
  });

  it('names the account that permits a tool blocked on the default one', async () => {
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([instA, instB]);
    dbWhereMock.mockResolvedValueOnce([{ accountEmail: 'b@example.com' }]); // sibling inst-b credential
    dbWhereMock.mockResolvedValueOnce([{ accountEmail: 'a@example.com' }]); // blocked default's credential

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'gmail_send_message', arguments: {} },
    });

    expect(response.error?.code).toBe(MCP_ERROR_CODES.TOOL_BLOCKED);
    expect(response.error?.message).toContain('blocked for a@example.com');
    expect(response.error?.message).toContain('b@example.com');
    expect(response.error?.message).toContain('account:');
    expect((response.error?.data as { permittedAccounts: string[] }).permittedAccounts).toEqual(['b@example.com']);
  });

  it('keeps the plain message when every account blocks the tool', async () => {
    const { getEffectiveInstancePermissions } = await import('../services/permissions.js');
    vi.mocked(getEffectiveInstancePermissions).mockResolvedValue({
      enabled: true,
      tools: { gmail_send_message: 'block' },
    } as never);
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([instA, instB]);

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'gmail_send_message', arguments: {} },
    });

    expect(response.error?.code).toBe(MCP_ERROR_CODES.TOOL_BLOCKED);
    expect(response.error?.message).toBe('Tool blocked by policy');
    expect((response.error?.data as Record<string, unknown>).permittedAccounts).toBeUndefined();
  });

  it('refuses an account that matches no instance instead of policy-checking [0]', async () => {
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([instA, instB]);
    dbWhereMock.mockResolvedValueOnce([{ accountEmail: 'a@example.com' }]);
    dbWhereMock.mockResolvedValueOnce([{ accountEmail: 'b@example.com' }]);

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'gmail_list_messages', arguments: { account: 'nobody@example.com' } },
    });

    expect(response.error?.code).toBe(MCP_ERROR_CODES.MISSING_CREDENTIALS);
    expect(response.error?.message).toContain('gmail_list_accounts');
  });

  it('hands drive tools the gateway token, so source:"upload" files resolve', async () => {
    // 'drive' was absent from the injection list; a Drive upload then 401s at
    // /api/agent-uploads, which reads like a broken credential.
    const { getEffectiveInstancePermissions } = await import('../services/permissions.js');
    vi.mocked(getEffectiveInstancePermissions).mockResolvedValue({
      enabled: true,
      tools: { drive_list_files: 'allow' },
    } as never);
    const { client } = await import('../db/index.js');
    vi.mocked(client.execute).mockImplementation(async (q: unknown) => {
      const sql = typeof q === 'string' ? q : (q as { sql: string }).sql;
      if (sql.includes('SELECT gateway_token FROM agents')) {
        return { rows: [{ gateway_token: 'gw-secret' }] } as never;
      }
      return { rows: [] } as never;
    });
    const driveInst = { id: 'inst-d', agentId: 'agent-1', serviceType: 'drive', enabled: true, isDefault: true, credentialId: 'cred-a' };
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([driveInst]);
    dbWhereMock.mockResolvedValueOnce([{ grantedServices: null }]); // scope guard passes open
    const { serverManager } = await import('./server-manager.js');
    const server = serverManager.getServer('drive')!;

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'drive_list_files', arguments: {} },
    });

    expect(response.error).toBeUndefined();
    expect(vi.mocked(server.callTool)).toHaveBeenCalledWith(
      'drive_list_files',
      {},
      expect.objectContaining({ gatewayToken: 'gw-secret' })
    );
  });

  /**
   * The Drive path config must reach the handler for drive tools (obviously)
   * and for gmail tools: the gmail attachment resolver uses it to stop a Drive
   * read being laundered through gmail_get_attachment. A non-default config is
   * used so a fallback to { write, [] } cannot pass by accident.
   */
  const DRIVE_CONFIG = {
    defaultLevel: 'blocked' as const,
    rules: [{ folderId: 'folder-reports', label: 'Reports', permission: 'read' as const }],
  };

  it('hands drive tools the Drive path config', async () => {
    const { getDrivePathConfig, getEffectiveInstancePermissions } = await import('../services/permissions.js');
    vi.mocked(getDrivePathConfig).mockResolvedValueOnce(DRIVE_CONFIG);
    vi.mocked(getEffectiveInstancePermissions).mockResolvedValue({
      enabled: true,
      tools: { drive_list_files: 'allow' },
    } as never);
    const driveInst = { ...instA, serviceType: 'drive' };
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([driveInst]);
    dbWhereMock.mockResolvedValueOnce([{ id: 'cred-a' }]); // credential row exists
    dbWhereMock.mockResolvedValueOnce([{ grantedServices: null }]); // scope guard passes open
    const { serverManager } = await import('./server-manager.js');
    const server = serverManager.getServer('drive')!;

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'drive_list_files', arguments: {} },
    });

    expect(response.error).toBeUndefined();
    expect(getDrivePathConfig).toHaveBeenCalledWith('agent-1');
    expect(server.callTool).toHaveBeenCalledWith(
      'drive_list_files',
      {},
      expect.objectContaining({ driveDefaultLevel: 'blocked', drivePathRules: DRIVE_CONFIG.rules })
    );
  });

  it('hands gmail tools the Drive path config too', async () => {
    const { getDrivePathConfig } = await import('../services/permissions.js');
    vi.mocked(getDrivePathConfig).mockResolvedValueOnce(DRIVE_CONFIG);
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([instA]);
    dbWhereMock.mockResolvedValueOnce([{ id: 'cred-a' }]); // credential row exists
    dbWhereMock.mockResolvedValueOnce([{ grantedServices: null }]); // scope guard passes open
    const { serverManager } = await import('./server-manager.js');
    const server = serverManager.getServer('gmail')!;

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'gmail_list_messages', arguments: {} },
    });

    expect(response.error).toBeUndefined();
    expect(getDrivePathConfig).toHaveBeenCalledWith('agent-1');
    expect(server.callTool).toHaveBeenCalledWith(
      'gmail_list_messages',
      {},
      expect.objectContaining({ driveDefaultLevel: 'blocked', drivePathRules: DRIVE_CONFIG.rules })
    );
  });

  /**
   * Per-instance settings reach the handler as context.instanceConfig. For
   * hermeneutix that is the project the instance is scoped to; a handler that
   * does not receive it would silently search every project the token can see.
   */
  it('hands the resolved instance config to the handler as instanceConfig', async () => {
    const projectConfig = { projectId: '11111111-1111-4111-8111-111111111111', projectName: 'Roadmap' };
    const cA = { ...instA, serviceType: 'calendar', config: JSON.stringify(projectConfig) };
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([cA]);
    dbWhereMock.mockResolvedValueOnce([{ id: 'cred-a' }]); // credential row exists
    // credentialCoversService: no granted_services restriction
    dbWhereMock.mockResolvedValueOnce([{ grantedServices: null }]);
    const { serverManager } = await import('./server-manager.js');
    const server = serverManager.getServer('calendar')!;

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'calendar_list_events', arguments: {} },
    });

    expect(response.error).toBeUndefined();
    expect(server.callTool).toHaveBeenCalledWith(
      'calendar_list_events',
      {},
      expect.objectContaining({ instanceConfig: projectConfig })
    );
  });

  it('leaves instanceConfig unset when the instance has no config', async () => {
    const cA = { ...instA, serviceType: 'calendar', config: null };
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([cA]);
    dbWhereMock.mockResolvedValueOnce([{ id: 'cred-a' }]); // credential row exists
    dbWhereMock.mockResolvedValueOnce([{ grantedServices: null }]);
    const { serverManager } = await import('./server-manager.js');
    const server = serverManager.getServer('calendar')!;

    await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'calendar_list_events', arguments: {} },
    });

    const [, , context] = vi.mocked(server.callTool).mock.calls[0];
    expect(context.instanceConfig).toBeUndefined();
  });

  /**
   * A credential can be deleted out from under an instance (the Credentials
   * page "Update" flow deletes and recreates). The instance then points at an
   * id with no row — as unusable as no credential at all, and healed the
   * same way: to the owner's matching credential.
   */
  it('heals an instance whose credential row is gone to the owner\'s matching credential', async () => {
    const dangling = { ...instA, serviceType: 'calendar', credentialId: 'cred-gone' };
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([dangling]);
    dbWhereMock.mockResolvedValueOnce([]); // cred-gone has no credentials row
    // heal: agent row, then the owner's credentials for the service
    dbWhereMock.mockResolvedValueOnce([{ id: 'agent-1', userId: 'user-1' }]);
    dbWhereMock.mockResolvedValueOnce([{ id: 'cred-fresh', serviceId: 'calendar', userId: 'user-1' }]);
    // credentialCoversService: no granted_services restriction
    dbWhereMock.mockResolvedValueOnce([{ grantedServices: null }]);
    const { credentialVault } = await import('../credentials/vault.js');
    const { serverManager } = await import('./server-manager.js');
    const server = serverManager.getServer('calendar')!;

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'calendar_list_events', arguments: {} },
    });

    expect(response.error).toBeUndefined();
    expect(dbUpdateMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ credentialId: 'cred-fresh' }));
    expect(credentialVault.getValidAccessToken).toHaveBeenCalledWith('cred-fresh');
    expect(server.callTool).toHaveBeenCalledWith(
      'calendar_list_events',
      {},
      expect.objectContaining({ accessToken: 'test-access-token' })
    );
  });

  /**
   * The heal is a repair, not a guess. With two Google accounts on the owner,
   * binding the first row returned would silently point a business inbox's
   * instance at the personal account. Leave it unbound and fail the call so
   * the owner picks the account in the dashboard.
   */
  it('does not heal when the owner has several matching credentials', async () => {
    const dangling = { ...instA, serviceType: 'calendar', credentialId: 'cred-gone' };
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([dangling]);
    dbWhereMock.mockResolvedValueOnce([]); // cred-gone has no credentials row
    dbWhereMock.mockResolvedValueOnce([{ id: 'agent-1', userId: 'user-1' }]);
    dbWhereMock.mockResolvedValueOnce([
      { id: 'cred-personal', serviceId: 'calendar', userId: 'user-1', accountEmail: 'me@gmail.com' },
      { id: 'cred-work', serviceId: 'calendar', userId: 'user-1', accountEmail: 'ops@acme.com' },
    ]);
    const { credentialVault } = await import('../credentials/vault.js');
    vi.mocked(credentialVault.retrieve).mockResolvedValueOnce(null);
    const { serverManager } = await import('./server-manager.js');
    const server = serverManager.getServer('calendar')!;

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'calendar_list_events', arguments: {} },
    });

    expect(dbUpdateMock).not.toHaveBeenCalled();
    expect(server.callTool).not.toHaveBeenCalled();
    const text = JSON.stringify(response);
    expect(text).toMatch(/No account is linked for calendar/);
    expect(text).toContain('me@gmail.com');
    expect(text).toContain('ops@acme.com');
  });

  it('does not touch an instance whose credential is live', async () => {
    const cA = { ...instA, serviceType: 'calendar' };
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([cA]);
    dbWhereMock.mockResolvedValueOnce([{ id: 'cred-a' }]); // credential row exists
    dbWhereMock.mockResolvedValueOnce([{ grantedServices: null }]);

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'calendar_list_events', arguments: {} },
    });

    expect(response.error).toBeUndefined();
    expect(dbUpdateMock).not.toHaveBeenCalled();
  });

  it('runs the tool on the instance the account names', async () => {
    // Calendar, deliberately: gmail triggers Drive-path and gateway-token
    // injection in executeTool, which would desync the sequential wiring.
    const cA = { ...instA, serviceType: 'calendar' };
    const cB = { ...instB, serviceType: 'calendar' };
    dbWhereMock.mockResolvedValueOnce(agentRow);
    dbWhereMock.mockResolvedValueOnce([cA, cB]);
    // permission-check account resolution
    dbWhereMock.mockResolvedValueOnce([{ accountEmail: 'a@example.com' }]);
    dbWhereMock.mockResolvedValueOnce([{ accountEmail: 'b@example.com' }]);
    // executeTool re-resolves the account
    dbWhereMock.mockResolvedValueOnce([{ accountEmail: 'a@example.com' }]);
    dbWhereMock.mockResolvedValueOnce([{ accountEmail: 'b@example.com' }]);
    dbWhereMock.mockResolvedValueOnce([{ id: 'cred-b' }]); // credential row exists
    // credentialCoversService: no granted_services restriction
    dbWhereMock.mockResolvedValueOnce([{ grantedServices: null }]);

    const response = await handleMCPRequest('agent-1', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'calendar_list_events', arguments: { account: 'b@example.com' } },
    });

    expect(response.error).toBeUndefined();
  });
});
