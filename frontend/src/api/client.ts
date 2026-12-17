const API_BASE = '/api';

export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const headers: Record<string, string> = { ...options.headers as Record<string, string> };
  if (options.body) {
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ error: { code: 'UNKNOWN', message: 'Unknown error' } }));
    // Two error shapes exist: most routes send { error: { code, message } },
    // the memory routes a flat { error: string, code, ...fields }. Without the
    // fallback every memory error reached the UI as UNKNOWN / Request failed.
    throw new ApiError(
      error.error?.code || error.code || 'UNKNOWN',
      error.error?.message ||
        (typeof error.error === 'string' ? error.error : undefined) ||
        error.message ||
        'Request failed',
      error.error?.details ?? error
    );
  }

  if (response.status === 204) {
    return undefined as T;
  }

  const data = await response.json();
  return data.data ?? data;
}

export interface AgentDetail {
  id: string;
  name: string;
  description: string | null;
  status: string;
  createdAt: string;
  mcpUrl: string;
  allowUnauthenticated: boolean;
}

// Agent types
export interface PendingRegistration {
  id: string;
  name: string;
  description: string | null;
  claimCode: string;
  expiresAt: string;
  createdAt: string;
}

export interface ClaimedAgent {
  id: string;
  name: string;
  description: string | null;
  status: string;
  createdAt: string;
}

export interface RegistrationResponse {
  agentId: string;
  claimCode: string;
  claimUrl: string;
  expiresAt: string;
  expiresInSeconds: number;
  instructions: string;
}

// Agents
export const agents = {
  list: () => request<unknown[]>('/agents'),
  get: (id: string) => request<unknown>(`/agents/${id}`),
  create: (data: { name: string; description?: string }) =>
    request<{ id: string; name: string; status: string }>('/agents', { method: 'POST', body: JSON.stringify(data) }),
  update: (id: string, data: { name?: string; description?: string; status?: string }) =>
    request<unknown>(`/agents/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  delete: (id: string) => request<void>(`/agents/${id}`, { method: 'DELETE' }),

  // Connection prompt
  getConnectPrompt: (id: string) =>
    request<{
      prompt: string;
      mcpUrl: string;
      agentName: string;
      enabledServices: string[];
      claudeCodeConfig: Record<string, unknown>;
      openaiClawConfig: Record<string, unknown>;
    }>(`/agents/${id}/connect-prompt`),

  // Self-registration
  claim: (code: string) =>
    request<ClaimedAgent>('/agents/claim', { method: 'POST', body: JSON.stringify({ code }) }),
  listPending: () => request<PendingRegistration[]>('/agents/pending'),
  cancelPending: (id: string) => request<void>(`/agents/pending/${id}`, { method: 'DELETE' }),

  getDetail: (id: string) =>
    request<AgentDetail>(`/agents/${id}/detail`),
};

// Credential types
export interface Credential {
  id: string;
  serviceId: string;
  type: string;
  accountEmail?: string;
  accountName?: string;
  grantedServices?: string[];
  expiresAt?: string;
  createdAt: string;
}

// Credentials
export const credentials = {
  list: () => request<Credential[]>('/credentials'),
  create: (data: { serviceId: string; type: string; data: unknown }) =>
    request<unknown>('/credentials', { method: 'POST', body: JSON.stringify(data) }),
  addGitHub: (token: string) =>
    request<{ id: string; serviceId: string; login: string; scopes: string[]; grantedServices: string[] }>(
      '/credentials/github',
      { method: 'POST', body: JSON.stringify({ token }) }
    ),
  addLinear: (token: string, workspaceName: string) =>
    request<{ id: string; serviceId: string; workspaceName: string; workspaceId: string }>(
      '/credentials/linear',
      { method: 'POST', body: JSON.stringify({ token, workspaceName }) }
    ),
  addNotion: (token: string) =>
    request<{ id: string; serviceId: string; botName: string; workspaceName: string }>(
      '/credentials/notion',
      { method: 'POST', body: JSON.stringify({ token }) }
    ),
  addHermeneutix: (token: string) =>
    request<{ id: string; serviceId: string }>(
      '/credentials/hermeneutix',
      { method: 'POST', body: JSON.stringify({ token }) }
    ),
  addZendesk: (token: string, email: string, subdomain: string) =>
    request<{ id: string; serviceId: string }>(
      '/credentials/zendesk',
      { method: 'POST', body: JSON.stringify({ token, email, subdomain }) }
    ),
  addPipedrive: (token: string, companydomain: string) =>
    request<{ id: string; serviceId: string; userName: string; companyName: string }>(
      '/credentials/pipedrive',
      { method: 'POST', body: JSON.stringify({ token, companydomain }) }
    ),
  addApiKey: (serviceId: string, apiKey: string) =>
    request<{ id: string; serviceId: string }>(
      '/credentials',
      { method: 'POST', body: JSON.stringify({ serviceId, type: 'api_key', data: { apiKey } }) }
    ),
  checkHealth: (id: string) => request<unknown>(`/credentials/${id}/health`),
  delete: (id: string) => request<void>(`/credentials/${id}`, { method: 'DELETE' }),
};

// OAuth
export const oauth = {
  initiateGoogle: (services?: string[], reconnectCredentialId?: string, approvalId?: string) => {
    const params = new URLSearchParams();
    if (services?.length) params.set('services', services.join(','));
    if (reconnectCredentialId) params.set('reconnect', reconnectCredentialId);
    if (approvalId) params.set('approvalId', approvalId);
    const qs = params.toString();
    return request<{ authUrl: string; state: string }>(
      `/oauth/google${qs ? `?${qs}` : ''}`
    );
  },
  initiateMicrosoft: (services?: string[], reconnectCredentialId?: string, approvalId?: string) => {
    const params = new URLSearchParams();
    if (services?.length) params.set('services', services.join(','));
    if (reconnectCredentialId) params.set('reconnect', reconnectCredentialId);
    if (approvalId) params.set('approvalId', approvalId);
    const qs = params.toString();
    return request<{ authUrl: string; state: string }>(
      `/oauth/microsoft${qs ? `?${qs}` : ''}`
    );
  },
};

// Approvals
export const approvals = {
  list: (agentId?: string) =>
    request<unknown[]>(`/approvals${agentId ? `?agentId=${agentId}` : ''}`),
  get: (id: string) => request<unknown>(`/approvals/${id}`),
  approve: (id: string, comment?: string) =>
    request<unknown>(`/approvals/${id}/approve`, { method: 'POST', body: JSON.stringify({ comment }) }),
  reject: (id: string, reason: string) =>
    request<unknown>(`/approvals/${id}/reject`, { method: 'POST', body: JSON.stringify({ reason }) }),
  requestChanges: (id: string, feedback: string) =>
    request<unknown>(`/approvals/${id}/request-changes`, {
      method: 'POST',
      body: JSON.stringify({ feedback }),
    }),
  /** The email an approval would send; null for a tool that is not an email. */
  emailSummary: async (id: string): Promise<EmailApprovalSummary | null> => {
    // request() unwraps `data`, but `data: null` falls through to the envelope.
    const res = await request<EmailApprovalSummary | { data: null }>(`/approvals/${id}/email-summary`);
    return res && 'action' in res ? res : null;
  },
  /** What a calendar approval would do; null for a tool that is not a calendar write. */
  calendarSummary: async (id: string): Promise<CalendarApprovalSummary | null> => {
    const res = await request<CalendarApprovalSummary | { data: null }>(`/approvals/${id}/calendar-summary`);
    return res && 'action' in res ? res : null;
  },
  /** A resolved preview of any other approval; null for a tool that has none. */
  preview: async (id: string): Promise<ApprovalPreview | null> => {
    const res = await request<ApprovalPreview | { data: null }>(`/approvals/${id}/preview`);
    return res && 'heading' in res ? res : null;
  },
};

/** Mirrors ApprovalPreview in backend/src/notifications/approval-preview.ts. */
export interface ApprovalPreview {
  icon: string;
  heading: string;
  note?: string;
  destructive?: boolean;
  warning?: string;
  rows: Array<{ label: string; value: string; was?: string }>;
  items?: { label: string; list: Array<{ title: string; detail?: string }>; more: number };
  body?: { label?: string; text: string };
}

/** Mirrors CalendarApprovalView in backend/src/notifications/approval-format.ts. */
export interface CalendarApprovalSummary {
  action: 'create' | 'update' | 'delete' | 'respond';
  unresolved: boolean;
  response?: string;
  calendarId?: string;
  title: { value?: string; was?: string };
  when: { value?: string; was?: string };
  where: { value?: string; was?: string };
  attendees: string[];
  guestsAdded: string[];
  guestsRemoved: string[];
  organizer?: string;
  recurrence?: string;
  repeatsNote?: string;
  sendUpdates?: string;
  eventId?: string;
  description?: string;
  changes: string[];
}

/** Mirrors EmailApprovalSummary in backend/src/notifications/email-summary.ts. */
export interface EmailApprovalSummary {
  action: 'send' | 'send_draft' | 'save_draft' | 'update_draft' | 'reply';
  account?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  body?: string;
  inReplyTo?: { subject?: string; from?: string };
  draftId?: string;
  resolved: boolean;
  source?: 'creation-approval' | 'gmail' | 'outlook';
  removesAttachments?: boolean;
  /** outlook_mail_reply only. */
  replyAll?: boolean;
  /** outlook_mail_reply only: to/cc list just the added addresses. */
  recipientsUnresolved?: boolean;
}

// Audit
export const audit = {
  query: async (filter: Record<string, unknown> = {}) => {
    const params = new URLSearchParams();
    Object.entries(filter).forEach(([key, value]) => {
      if (value !== undefined) params.append(key, String(value));
    });
    const headers: Record<string, string> = {};
    const response = await fetch(`${API_BASE}/audit?${params}`, { headers });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new ApiError(error.error?.code || 'UNKNOWN', error.error?.message || 'Request failed');
    }
    return response.json() as Promise<{ data: unknown[]; pagination: { total: number; limit: number; offset: number; hasMore: boolean } }>;
  },
};

// Connections
export const connections = {
  list: () => request<unknown[]>('/connections'),
};

// User types
export interface User {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'user';
  telegramLinked?: boolean;
  telegramUserId?: string;
}

export interface AuthResponse {
  authenticated: boolean;
  user?: User;
}

// Auth
export const auth = {
  login: (email: string, password: string) =>
    request<AuthResponse>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  logout: () =>
    request<{ authenticated: boolean }>('/auth/logout', { method: 'POST' }),
  session: () =>
    request<AuthResponse>('/auth/session'),
  updateProfile: (data: { name: string }) =>
    request<{ name: string }>('/auth/profile', { method: 'PATCH', body: JSON.stringify(data) }),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ success: boolean }>('/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
};

// Telegram notification linking
export const telegram = {
  createLink: () =>
    request<{ code: string; url: string; expiresAt: string }>('/telegram/link', { method: 'POST' }),
  unlink: () =>
    request<{ ok: boolean }>('/telegram/link', { method: 'DELETE' }),
};

// Admin types
export interface AdminUser {
  id: string;
  email: string;
  name: string;
  role: string;
  status: string;
  /** Null for users who predate trials; they are never blocked. */
  trial_ends_at?: string | null;
  created_at: string;
  updated_at: string;
}

/** Trial lengths an admin may pick when inviting. Mirrors the backend. */
export const TRIAL_DAY_OPTIONS = [30, 60, 90] as const;
export type TrialDays = (typeof TRIAL_DAY_OPTIONS)[number];

// Admin
export const admin = {
  listUsers: () => request<AdminUser[]>('/admin/users'),
  /** Invite: creates the account with a trial and emails them. No password. */
  createUser: (data: { email: string; name: string; trialDays: TrialDays; role?: string }) =>
    request<AdminUser>('/admin/users', { method: 'POST', body: JSON.stringify(data) }),
  updateUser: (id: string, data: { name?: string; role?: string; status?: string; trialEndsAt?: string | null }) =>
    request<AdminUser>(`/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  deleteUser: (id: string) =>
    request<void>(`/admin/users/${id}`, { method: 'DELETE' }),
  resetPassword: (id: string, password: string) =>
    request<{ success: boolean }>(`/admin/users/${id}/reset-password`, {
      method: 'POST',
      body: JSON.stringify({ password }),
    }),
};

// Health
export const health = {
  check: () => request<{ status: string; timestamp: string }>('/health'),
};

// Public config (no auth required)
export interface PublicConfig {
  /** A Google sign-in from an unknown email creates the account. */
  selfEnroll?: boolean;
  /** Trial length for a self-enrolled account. */
  selfTrialDays?: number;
  /** The discovery endpoint, identical for every user. */
  rootMcpUrl?: string;
}
export const config = {
  getPublic: () => request<PublicConfig>('/config/public'),
};

// Initial prompt templates
export interface InitialPromptTemplate {
  id: string;
  name: string;
  content: string;
}

export const initialPromptTemplates = {
  list: () => request<{ templates: InitialPromptTemplate[] }>('/initial-prompt-templates'),
};

// Permission Matrix Types
export type ServiceType = string;
export type ToolPermission = 'allow' | 'block' | 'require_approval';
export type PermissionLevel = 'none' | 'read' | 'full' | 'custom';

export interface PermissionMatrixCell {
  agentId: string;
  serviceType: ServiceType;
  enabled: boolean;
  credentialStatus: 'connected' | 'missing' | 'expired' | 'not_linked';
  toolCount: number;
  blockedCount: number;
  approvalRequiredCount: number;
  permissionLevel: PermissionLevel;
  linkedCredentialCount: number;
}

export interface PermissionMatrix {
  agents: Array<{ id: string; name: string; status: string }>;
  services: Array<{ type: ServiceType; name: string }>;
  cells: PermissionMatrixCell[];
}

export interface ToolPermissionEntry {
  toolName: string;
  description: string;
  permission: ToolPermission;
  isDefault: boolean;
}

export interface LinkedCredential {
  credentialId: string;
  accountEmail: string | null;
  accountName: string | null;
  isDefault: boolean;
  status: 'connected' | 'missing' | 'expired';
}

export interface AgentServiceConfig {
  agentId: string;
  agentName: string;
  serviceType: ServiceType;
  serviceName: string;
  enabled: boolean;
  credentialId: string | null;
  credentialStatus: 'connected' | 'missing' | 'expired' | 'not_linked';
  linkedCredentials: LinkedCredential[];
  tools: ToolPermissionEntry[];
  permissionLevel?: PermissionLevel;
}

export interface ServiceCredential {
  id: string;
  type: string;
  status: string;
  expiresAt: string | null;
  accountEmail: string | null;
  accountName: string | null;
}


// Service Instance Types
export interface ServiceInstance {
  id: string;
  agentId: string;
  serviceType: string;
  serviceName: string;
  label: string | null;
  credentialId: string | null;
  credentialEmail: string | null;
  credentialName: string | null;
  credentialStatus: 'connected' | 'missing' | 'expired' | 'not_linked';
  enabled: boolean;
  isDefault: boolean;
  permissionLevel: PermissionLevel;
  toolCount: number;
  blockedCount: number;
  approvalRequiredCount: number;
  /** Per-service settings; shape depends on serviceType (see HermeneutixInstanceConfig). */
  config: Record<string, unknown> | null;
}

/**
 * A Hermeneutix instance pinned to one or more projects. Absent config means
 * all projects. Older instances may still carry the legacy single-pin shape
 * `{ projectId, projectName }`; the server accepts both, the dashboard writes this one.
 * A type alias, not an interface, so it satisfies the Record<string, unknown> config slot.
 */
export type HermeneutixInstanceConfig = {
  projects: Array<{ id: string; name?: string }>;
};

export interface HermeneutixProject {
  id: string;
  name: string;
}

export interface InstanceConfig extends ServiceInstance {
  tools: ToolPermissionEntry[];
}

export interface AgentPermissionsResponse {
  agents: Array<{
    id: string;
    name: string;
    status: string;
    instances: ServiceInstance[];
  }>;
  availableServices: Array<{ type: string; name: string; icon: string; authRequired: boolean }>;
}

export interface DrivePathRule {
  folderId: string;
  label?: string;
  permission: 'read' | 'write' | 'blocked';
}

export interface DriveFolderEntry {
  id: string;
  name: string;
}

export interface DriveFolderListing {
  folders: DriveFolderEntry[];
  /** Only at the top level (no parentId). */
  sharedDrives?: DriveFolderEntry[];
}

export interface DrivePathConfig {
  defaultLevel: 'read' | 'write' | 'blocked';
  rules: DrivePathRule[];
  /**
   * Whether any folder (or the default) is writable. Derived by the server on
   * every read and ignored on save; when false the agent is not offered
   * Drive's write tools at all.
   */
  writesPossible?: boolean;
}

// Permissions
export const permissions = {
  getMatrix: () => request<PermissionMatrix>('/permissions/matrix'),

  getServiceConfig: (agentId: string, serviceType: ServiceType) =>
    request<AgentServiceConfig>(`/permissions/${agentId}/${serviceType}`),

  setServiceAccess: (agentId: string, serviceType: ServiceType, enabled: boolean) =>
    request<AgentServiceConfig>(`/permissions/${agentId}/${serviceType}/access`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),

  getPermissionLevel: (agentId: string, serviceType: ServiceType) =>
    request<{ level: PermissionLevel }>(`/permissions/${agentId}/${serviceType}/level`),

  setPermissionLevel: (agentId: string, serviceType: ServiceType, level: PermissionLevel) =>
    request<AgentServiceConfig & { permissionLevel: PermissionLevel }>(
      `/permissions/${agentId}/${serviceType}/level`,
      {
        method: 'PUT',
        body: JSON.stringify({ level }),
      }
    ),

  linkCredential: (agentId: string, serviceType: ServiceType, credentialId: string) =>
    request<AgentServiceConfig>(`/permissions/${agentId}/${serviceType}/credential`, {
      method: 'PUT',
      body: JSON.stringify({ credentialId }),
    }),

  unlinkCredential: (agentId: string, serviceType: ServiceType) =>
    request<void>(`/permissions/${agentId}/${serviceType}/credential`, { method: 'DELETE' }),

  setToolPermission: (
    agentId: string,
    serviceType: ServiceType,
    toolName: string,
    permission: ToolPermission
  ) =>
    request<AgentServiceConfig>(`/permissions/${agentId}/${serviceType}/tools/${toolName}`, {
      method: 'PUT',
      body: JSON.stringify({ permission }),
    }),

  resetToolPermission: (agentId: string, serviceType: ServiceType, toolName: string) =>
    request<AgentServiceConfig>(`/permissions/${agentId}/${serviceType}/tools/${toolName}`, {
      method: 'DELETE',
    }),

  setServiceToolPermissions: (
    agentId: string,
    serviceType: ServiceType,
    toolPermissions: Record<string, ToolPermission>
  ) =>
    request<AgentServiceConfig>(`/permissions/${agentId}/${serviceType}/tools`, {
      method: 'PUT',
      body: JSON.stringify({ permissions: toolPermissions }),
    }),

  getServiceCredentials: (serviceType: ServiceType) =>
    request<ServiceCredential[]>(`/permissions/credentials/${serviceType}`),

  // Multi-account credential management
  addServiceCredential: (agentId: string, serviceType: ServiceType, credentialId: string, isDefault?: boolean) =>
    request<LinkedCredential[]>(`/permissions/${agentId}/${serviceType}/credentials`, {
      method: 'POST',
      body: JSON.stringify({ credentialId, isDefault }),
    }),

  removeServiceCredential: (agentId: string, serviceType: ServiceType, credentialId: string) =>
    request<void>(`/permissions/${agentId}/${serviceType}/credentials/${credentialId}`, { method: 'DELETE' }),

  setDefaultCredential: (agentId: string, serviceType: ServiceType, credentialId: string) =>
    request<LinkedCredential[]>(`/permissions/${agentId}/${serviceType}/credentials/${credentialId}/default`, {
      method: 'PUT',
    }),

  getLinkedCredentials: (agentId: string, serviceType: ServiceType) =>
    request<LinkedCredential[]>(`/permissions/${agentId}/${serviceType}/credentials`),

  // Instance-based API
  getAgentPermissions: () =>
    request<AgentPermissionsResponse>('/permissions/agents'),

  getAvailableServices: () =>
    request<Array<{ type: string; name: string; icon: string }>>('/permissions/available-services'),

  createInstance: (
    agentId: string,
    serviceType: string,
    label?: string,
    credentialId?: string,
    config?: Record<string, unknown>
  ) =>
    request<ServiceInstance>(`/permissions/${agentId}/instances`, {
      method: 'POST',
      body: JSON.stringify({ serviceType, label, credentialId, config }),
    }),

  getInstanceConfig: (instanceId: string) =>
    request<InstanceConfig>(`/permissions/instances/${instanceId}`),

  // `config: null` clears the per-service settings; omitting it leaves them alone.
  updateInstance: (
    instanceId: string,
    data: { label?: string; credentialId?: string; enabled?: boolean; config?: Record<string, unknown> | null }
  ) =>
    request<ServiceInstance>(`/permissions/instances/${instanceId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),

  deleteInstance: (instanceId: string) =>
    request<void>(`/permissions/instances/${instanceId}`, { method: 'DELETE' }),

  /**
   * `preserveTools` turns the instance on or off and leaves its stored
   * per-tool permissions as they are, instead of resetting them to the
   * level's defaults.
   */
  setInstanceLevel: (instanceId: string, level: PermissionLevel, options?: { preserveTools?: boolean }) =>
    request<InstanceConfig>(`/permissions/instances/${instanceId}/level`, {
      method: 'PUT',
      body: JSON.stringify(options?.preserveTools ? { level, preserveTools: true } : { level }),
    }),

  setInstanceToolPermission: (instanceId: string, toolName: string, permission: ToolPermission) =>
    request<InstanceConfig>(`/permissions/instances/${instanceId}/tools/${toolName}`, {
      method: 'PUT',
      body: JSON.stringify({ permission }),
    }),

  resetInstanceToolPermission: (instanceId: string, toolName: string) =>
    request<InstanceConfig>(`/permissions/instances/${instanceId}/tools/${toolName}`, {
      method: 'DELETE',
    }),

  // Drive path-based permissions
  getDrivePathConfig: (agentId: string) =>
    request<DrivePathConfig>(`/permissions/${agentId}/drive/path-config`),

  setDrivePathConfig: (agentId: string, config: DrivePathConfig) =>
    request<DrivePathConfig>(`/permissions/${agentId}/drive/path-config`, {
      method: 'PUT',
      body: JSON.stringify(config),
    }),

  // Folders of the agent's Drive account, for the path-rule picker. With no
  // parentId: My Drive (id 'root') plus the shared drives; with one: its
  // subfolders. Fails with code INVALID_TOKEN when the stored token no longer works.
  listDriveFolders: (agentId: string, opts: { credentialId?: string; parentId?: string } = {}) => {
    const params = new URLSearchParams();
    if (opts.credentialId) params.set('credentialId', opts.credentialId);
    if (opts.parentId) params.set('parentId', opts.parentId);
    const qs = params.toString() ? `?${params.toString()}` : '';
    return request<DriveFolderListing>(`/permissions/${agentId}/drive/folders${qs}`);
  },

  // Which memory scopes this agent may reach. Narrowing only: 'all' means every
  // scope its owner has, which is what an agent with no grants gets.
  getAgentMemoryScopes: (agentId: string) =>
    request<AgentMemoryScopeGrants>(`/permissions/${agentId}/memory/scopes`),

  setAgentMemoryScopes: (
    agentId: string,
    grants: { mode: 'all' } | { mode: 'restricted'; scopeIds: string[]; defaultScopeId: string }
  ) =>
    request<AgentMemoryScopeGrants>(`/permissions/${agentId}/memory/scopes`, {
      method: 'PUT',
      body: JSON.stringify(grants),
    }),

  // The projects a Hermeneutix account can see, for pinning an instance to one.
  // Fails with code INVALID_TOKEN when the stored token no longer works.
  listHermeneutixProjects: (agentId: string, credentialId?: string) => {
    const qs = credentialId ? `?credentialId=${encodeURIComponent(credentialId)}` : '';
    return request<HermeneutixProject[]>(`/permissions/${agentId}/hermeneutix/projects${qs}`);
  },
};

export interface McpClientToken {
  id: string;
  name: string;
  tokenPrefix: string;
  lastUsedAt: string | null;
  createdAt: string;
  expiresAt: string | null;
}

export const mcpTokens = {
  list: (agentId: string) =>
    request<{ tokens: McpClientToken[]; allowUnauthenticated: boolean }>(
      `/agents/${agentId}/mcp-tokens`
    ),

  revoke: (agentId: string, tokenId: string) =>
    request<{ revoked: boolean }>(`/agents/${agentId}/mcp-tokens/${tokenId}`, {
      method: 'DELETE',
    }),

  /** Reversible on purpose — an owner who closes it must be able to reopen it. */
  setUnauthenticated: (agentId: string, allowed: boolean) =>
    request<{ allowUnauthenticated: boolean }>(`/agents/${agentId}/mcp-unauthenticated`, {
      method: 'PUT',
      body: JSON.stringify({ allowed }),
    }),
};

export interface AgentMemoryScopeGrants {
  mode: 'all' | 'restricted';
  defaultScopeId: string;
  grantedScopeIds: string[];
  // A granted scope can be archived and stays reachable to the agent; archived_at says so (snake_case, like its sibling is_default).
  availableScopes: Array<{ id: string; slug: string; name: string; is_default: boolean; archived_at?: string | null }>;
}

// ============================================================================
// Memory System
// ============================================================================

export type MemoryEntryType = 'note' | 'person' | 'company' | 'project' | 'index' | 'thread';

/**
 * A compartment of the vault. Entries belong to exactly one and nothing crosses
 * between them — see MemoryScopeEditor and the Memory page's scope switcher.
 */
export interface MemoryScope {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  is_default: boolean;
  archived_at: string | null;
  entry_count: number;
}

export interface MemoryEntry {
  id: string;
  user_id?: string;
  /** Slug of the scope this entry lives in. */
  scope?: string;
  scope_name?: string;
  type: MemoryEntryType;
  title: string;
  content: string | null;
  created_at: string;
  updated_at: string;
  /** Optimistic-concurrency token; pass back as if_version on update. */
  version?: number;
}

export interface MemoryAttribute {
  id: string;
  type: 'label' | 'relation';
  name: string;
  value: string;
  position: number;
}

export interface MemoryEntryDetail extends MemoryEntry {
  attributes: MemoryAttribute[];
  backlinks: Array<{ id: string; title: string; type: MemoryEntryType; context: string | null }>;
  parentId: string | null;
  resolvedLinks: Record<string, string>;
  resolvedHeadings: Record<string, string | null>;
  tags: string[];
  transclusions: Record<string, { id: string; title: string; content: string }>;
}

export interface MemoryTreeNode {
  id: string;
  type: MemoryEntryType;
  title: string;
  parent_entry_id: string | null;
  position: number;
  is_expanded: boolean;
  scope?: string;
  scope_name?: string;
}

export interface MemoryGraphData {
  nodes: Array<{ id: string; type: MemoryEntryType; title: string; scope?: string }>;
  edges: Array<{ source: string; target: string; kind: string }>;
}

/**
 * The root index. A superset of a plain entry: the top-level fields are the
 * default scope's root, with one entry per reachable scope in `scopes`.
 */
export interface MemoryRootResponse extends MemoryEntry {
  default_scope?: string | null;
  scopes?: Array<MemoryEntry & { scope: string; scope_name: string }>;
}

export const memory = {
  getRoot: (scope?: string) =>
    request<MemoryRootResponse>(`/memory/root${scope ? `?scope=${encodeURIComponent(scope)}` : ''}`),

  listEntries: (params?: { q?: string; type?: MemoryEntryType; parent_id?: string; limit?: number; tag?: string; scope?: string }) => {
    const qs = new URLSearchParams();
    if (params?.q) qs.set('q', params.q);
    if (params?.type) qs.set('type', params.type);
    if (params?.parent_id) qs.set('parent_id', params.parent_id);
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.tag) qs.set('tag', params.tag);
    if (params?.scope) qs.set('scope', params.scope);
    const query = qs.toString();
    return request<MemoryEntry[]>(`/memory/entries${query ? `?${query}` : ''}`);
  },

  listTags: (scope?: string) =>
    request<Array<{ tag: string; count: number }>>(
      `/memory/tags${scope ? `?scope=${encodeURIComponent(scope)}` : ''}`
    ),

  createEntry: (data: {
    title: string;
    type?: MemoryEntryType;
    content?: string;
    parent_id?: string;
    scope?: string;
    attributes?: Array<{ type: 'label' | 'relation'; name: string; value: string }>;
  }) =>
    request<MemoryEntry>('/memory/entries', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  getEntry: (id: string) =>
    request<MemoryEntryDetail>(`/memory/entries/${id}`),

  updateEntry: (id: string, data: { title?: string; content?: string; type?: MemoryEntryType; if_version?: number }) =>
    request<MemoryEntry>(`/memory/entries/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),

  deleteEntry: (id: string) =>
    request<{ ok: boolean }>(`/memory/entries/${id}`, { method: 'DELETE' }),

  getTree: (scope?: string) =>
    request<MemoryTreeNode[]>(`/memory/tree${scope ? `?scope=${encodeURIComponent(scope)}` : ''}`),

  getGraph: (scope?: string) =>
    request<MemoryGraphData>(`/memory/graph${scope ? `?scope=${encodeURIComponent(scope)}` : ''}`),

  addAttribute: (entryId: string, attr: { type: 'label' | 'relation'; name: string; value: string }) =>
    request<MemoryAttribute>(`/memory/entries/${entryId}/attributes`, {
      method: 'POST',
      body: JSON.stringify(attr),
    }),

  removeAttribute: (attrId: string) =>
    request<{ ok: boolean }>(`/memory/attributes/${attrId}`, { method: 'DELETE' }),

  /** Move one entry to another scope. Owner-only; agents cannot do this. */
  moveEntryToScope: (id: string, scope: string) =>
    request<{ moved: boolean }>(`/memory/entries/${id}/scope`, {
      method: 'PUT',
      body: JSON.stringify({ scope }),
    }),
};

export const memoryScopes = {
  list: (includeArchived = false) =>
    request<MemoryScope[]>(`/memory/scopes${includeArchived ? '?include_archived=true' : ''}`),

  create: (data: { name: string; slug?: string; description?: string }) =>
    request<{ id: string; slug: string; name: string }>('/memory/scopes', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  update: (id: string, data: { name?: string; slug?: string; description?: string; is_default?: boolean; archived?: boolean }) =>
    request<MemoryScope>(`/memory/scopes/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),

  /**
   * Archiving is the safe default the UI offers; a hard delete needs the scope
   * to be empty, or `reassignTo` to move its entries somewhere first.
   */
  remove: (id: string, opts?: { archive?: boolean; reassignTo?: string }) => {
    const qs = new URLSearchParams();
    if (opts?.archive) qs.set('archive', 'true');
    if (opts?.reassignTo) qs.set('reassign_to', opts.reassignTo);
    const query = qs.toString();
    return request<{ deleted?: boolean; archived?: boolean }>(
      `/memory/scopes/${id}${query ? `?${query}` : ''}`,
      { method: 'DELETE' }
    );
  },
};

// Skills types
export interface Skill {
  id: string;
  slug: string;
  name: string;
  /** The "when should the agent use this" line */
  description: string;
  /** Markdown instructions */
  body: string;
  /** Service types this skill needs, e.g. ['gmail', 'calendar'] */
  requiredServices: string[];
  /** Platform skill seeded from the repo — read-only unless you are an admin */
  isSystem: boolean;
  /**
   * Provenance of a platform skill's current content. 'template' means the repo
   * still owns it and a deploy will overwrite it; 'admin' means someone edited
   * it here and future template updates now skip it. Meaningless for your own
   * skills, which always read 'admin'.
   */
  source?: 'template' | 'admin';
  autoAssign: boolean;
  enabled: boolean;
  assignedAgentIds?: string[];
  createdAt: string;
  updatedAt: string;
}

/** A skill resolved against a specific agent's connected services */
export interface AgentSkill extends Skill {
  available: boolean;
  missingServices: string[];
}

export interface SkillInput {
  name: string;
  description: string;
  body: string;
  requiredServices?: string[];
  enabled?: boolean;
  autoAssign?: boolean;
  /** Only read on create. A platform skill's id *is* its slug, so it is permanent. */
  slug?: string;
}

// Skills API
export const skills = {
  list: () => request<Skill[]>('/skills'),

  get: (id: string) => request<Skill>(`/skills/${id}`),

  create: (data: SkillInput & { isSystem?: boolean }) =>
    request<Skill>('/skills', { method: 'POST', body: JSON.stringify(data) }),

  update: (id: string, data: SkillInput) =>
    request<Skill>(`/skills/${id}`, { method: 'PUT', body: JSON.stringify(data) }),

  remove: (id: string) =>
    request<{ deleted: boolean }>(`/skills/${id}`, { method: 'DELETE' }),

  listForAgent: (agentId: string) =>
    request<AgentSkill[]>(`/agents/${agentId}/skills`),

  /** Replaces the agent's whole set. Rejects with 409 if any dependency is unmet. */
  setForAgent: (agentId: string, skillIds: string[]) =>
    request<Array<{ id: string; slug: string }>>(`/agents/${agentId}/skills`, {
      method: 'PUT',
      body: JSON.stringify({ skillIds }),
    }),

  unassign: (agentId: string, skillId: string) =>
    request<{ removed: boolean }>(`/agents/${agentId}/skills/${skillId}`, { method: 'DELETE' }),
};

export interface BillingStatus {
  subscribed: boolean;
  plan?: 'byok' | 'managed';
  status?: string;
  currentPeriodEnd?: string;
  graceUntil?: string;
  /** What the dashboard should say: paying, on a trial, or cut off. */
  access?: 'active' | 'trial' | 'blocked';
  reason?: 'trial_ended' | 'subscription_lapsed' | 'subscription_canceled' | 'unknown_user';
  trialEndsAt?: string;
  daysLeft?: number;
}

export const billing = {
  async status(): Promise<BillingStatus> {
    const res = await fetch('/api/billing/status');
    if (!res.ok) throw new Error('Failed to fetch billing status');
    const body = await res.json() as { data: BillingStatus };
    return body.data;
  },

  async startCheckout(plan: 'byok' | 'managed'): Promise<string> {
    const res = await fetch('/api/billing/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plan,
        successUrl: `${window.location.origin}/billing?success=1`,
        cancelUrl: `${window.location.origin}/pricing`,
      }),
    });
    if (!res.ok) throw new Error('Failed to create checkout session');
    const body = await res.json() as { data: { url: string } };
    return body.data.url;
  },

  async openPortal(): Promise<string> {
    const res = await fetch('/api/billing/portal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ returnUrl: `${window.location.origin}/billing` }),
    });
    if (!res.ok) throw new Error('Failed to create portal session');
    const body = await res.json() as { data: { url: string } };
    return body.data.url;
  },
};

// ============================================================================
// Threads
// ============================================================================

export type ThreadStatus = 'active' | 'paused' | 'closed';
export type ThreadItemKind = 'event' | 'todo' | 'deadline' | 'reminder' | 'milestone';
export type ThreadItemStatus = 'open' | 'done' | 'cancelled';
export type ThreadSourceType = 'gmail' | 'hermeneutix' | 'memory' | 'manual';
export type ThreadSectionName = 'Goal' | 'Past' | 'Now' | 'Next' | 'Retrospective';

export interface Thread {
  id: string;
  userId: string;
  scopeId: string;
  rootEntryId: string;
  title: string;
  goal: string | null;
  targetDate: string | null;
  status: ThreadStatus;
  approvalId: string | null;
  createdByAgentId: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  /** Earliest due_at among open items; only the list endpoint fills it. */
  nextDueAt?: string | null;
}

export interface ThreadItem {
  id: string;
  threadId: string;
  kind: ThreadItemKind;
  title: string;
  body: string | null;
  occurredAt: string | null;
  dueAt: string | null;
  remindAt: string | null;
  status: ThreadItemStatus;
  nudgeFiredAt: string | null;
  firedAt: string | null;
  acknowledgedAt: string | null;
  memoryEntryId: string | null;
  sourceType: ThreadSourceType | null;
  sourceRef: string | null;
  createdAt: string;
}

export interface ThreadCandidate {
  id: string;
  threadId: string;
  watcherId: string | null;
  sourceType: ThreadSourceType;
  sourceRef: string;
  summary: string;
  foundAt: string;
  status: 'pending' | 'accepted' | 'dismissed';
}

export interface ThreadWatcher {
  id: string;
  threadId: string;
  agentId: string;
  kind: string;
  value: string;
  account: string | null;
  createdAt: string;
  /** 'suspended' once a sweep finds the source is no longer granted. */
  status: 'active' | 'suspended';
  lastCheckedAt: string | null;
  /** Human-readable summary of what the watcher looks for. */
  description: string;
}

export interface ThreadBrief {
  thread: Thread;
  sections: Record<ThreadSectionName, string>;
  events: ThreadItem[];
  openTodos: ThreadItem[];
  upcoming: ThreadItem[];
  firedUnacknowledged: ThreadItem[];
  pendingCandidates: ThreadCandidate[];
  activeCount: number;
}

export interface ThreadItemInput {
  kind: ThreadItemKind;
  title: string;
  body?: string | null;
  sourceType?: ThreadSourceType | null;
  sourceRef?: string | null;
  memoryEntryId?: string | null;
  occurredAt?: string | null;
  dueAt?: string | null;
  remindAt?: string | null;
}

export interface ThreadCloseInput {
  retrospective: string;
  decisions: Array<{ itemId: string; action: 'cancel' | 'carry'; successorThreadId?: string }>;
}

export const threads = {
  list: (status?: ThreadStatus) =>
    request<Thread[]>(`/threads${status ? `?status=${status}` : ''}`),

  get: (id: string) => request<Thread>(`/threads/${id}`),

  brief: (id: string) => request<ThreadBrief>(`/threads/${id}/brief`),

  /** Dashboard session only. `scope` is a scope id or slug. */
  create: (input: { title: string; goal?: string; scope?: string; targetDate?: string }) =>
    request<Thread>('/threads', { method: 'POST', body: JSON.stringify(input) }),

  addItem: (id: string, input: ThreadItemInput) =>
    request<ThreadItem>(`/threads/${id}/items`, { method: 'POST', body: JSON.stringify(input) }),

  updateItem: (id: string, itemId: string, patch: Partial<ThreadItem>) =>
    request<ThreadItem>(`/threads/${id}/items/${itemId}`, { method: 'PATCH', body: JSON.stringify(patch) }),

  /** Every open non-event item, uncapped; the close dialog decides on each. */
  openItems: (id: string) => request<ThreadItem[]>(`/threads/${id}/items?status=open`),

  acknowledge: (id: string, itemId: string) =>
    request<void>(`/threads/${id}/items/${itemId}/acknowledge`, { method: 'POST' }),

  /** Retrospective is written only by close. */
  updateSections: (id: string, edits: Record<string, { text: string; mode: 'replace' | 'append' }>) =>
    request<void>(`/threads/${id}/sections`, { method: 'PUT', body: JSON.stringify(edits) }),

  setStatus: (id: string, status: 'active' | 'paused') =>
    request<Thread>(`/threads/${id}/status`, { method: 'POST', body: JSON.stringify({ status }) }),

  /** Dashboard session only. */
  close: (id: string, input: ThreadCloseInput) =>
    request<Thread>(`/threads/${id}/close`, { method: 'POST', body: JSON.stringify(input) }),

  candidates: (id: string) => request<ThreadCandidate[]>(`/threads/${id}/candidates`),

  acceptCandidate: (id: string, cid: string) =>
    request<ThreadItem>(`/threads/${id}/candidates/${cid}/accept`, { method: 'POST' }),

  dismissCandidate: (id: string, cid: string) =>
    request<void>(`/threads/${id}/candidates/${cid}/dismiss`, { method: 'POST' }),

  watchers: (id: string) => request<ThreadWatcher[]>(`/threads/${id}/watchers`),

  /** Dashboard session only. */
  removeWatcher: (id: string, wid: string) =>
    request<void>(`/threads/${id}/watchers/${wid}`, { method: 'DELETE' }),

  badge: () => request<{ count: number }>('/threads/badge'),
};
