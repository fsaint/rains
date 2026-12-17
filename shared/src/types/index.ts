// Core domain types for Reins

// ============================================================================
// Agent Types
// ============================================================================

export type AgentStatus = 'active' | 'suspended' | 'pending';

export interface Agent {
  id: string;
  name: string;
  description?: string;
  policyId: string;
  credentials: string[];
  status: AgentStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface AgentConnection {
  agentId: string;
  connectedAt: Date;
  lastActivity: Date;
  status: 'connected' | 'disconnected';
  transport: 'stdio' | 'http' | 'websocket';
}

// ============================================================================
// Policy Types
// ============================================================================

export interface Policy {
  id: string;
  version: string;
  name: string;
  yaml: string;
  parsed: ParsedPolicy;
  createdAt: Date;
  updatedAt: Date;
}

export interface ParsedPolicy {
  version: string;
  agent?: string;
  services: Record<string, ServicePolicy>;
}

export interface ServicePolicy {
  tools?: {
    allow?: string[];
    block?: string[];
  };
  constraints?: Record<string, ToolConstraints>;
  approvalRequired?: string[];
}

export interface ToolConstraints {
  [key: string]: unknown;
}

export type ToolDecision =
  | { action: 'allow' }
  | { action: 'block'; reason: string }
  | { action: 'require_approval'; approvers?: string[] };

// ============================================================================
// Credential Types
// ============================================================================

export type CredentialType = 'oauth2' | 'api_key' | 'basic';

export interface Credential {
  id: string;
  serviceId: string;
  type: CredentialType;
  expiresAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface StoredCredential extends Credential {
  encryptedData: Buffer;
  iv: Buffer;
  authTag: Buffer;
}

export interface OAuth2Credential {
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  expiresAt?: Date;
  scope?: string;
}

export interface ApiKeyCredential {
  apiKey: string;
}

export interface BasicCredential {
  username: string;
  password: string;
}

export type CredentialData = OAuth2Credential | ApiKeyCredential | BasicCredential;

export interface CredentialHealth {
  credentialId: string;
  serviceId: string;
  valid: boolean;
  expiresAt?: Date;
  lastChecked: Date;
  error?: string;
}

// ============================================================================
// Approval Types
// ============================================================================

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'changes_requested' | 'cancelled';

export interface ApprovalRequest {
  id: string;
  agentId: string;
  tool: string;
  arguments: Record<string, unknown>;
  context?: string;
  status: ApprovalStatus;
  requestedAt: Date;
  expiresAt: Date;
  resolvedAt?: Date;
  resolvedBy?: string;
  /** Denial reason, or the human's free-text feedback when status is 'changes_requested' */
  resolutionComment?: string;
  emailLastSentAt?: Date;
  telegramChatId?: string;
  telegramMessageId?: string;
  /** Message ID of the ForceReply prompt asking the user what to change */
  telegramPromptMessageId?: string;
  resultJson?: string;   // populated after deferred execution completes
  /** The approval this one supersedes, when the agent resubmitted after 'changes_requested' */
  parentApprovalId?: string;
  /** 0 for an original request; n for the nth revision of it */
  revision: number;
  /** Set when status is 'cancelled': the agent took the request back */
  cancelReason?: 'replaced' | 'withdrawn';
  /** The pending request this one replaced (the agent cancelled it as 'replaced') */
  replacesApprovalId?: string;
  /** Set on a cancelled request: the request that took its place */
  replacedByApprovalId?: string;
}

export interface ApprovalDecision {
  approved: boolean;
  approver: string;
  comment?: string;
}

export type DeferredJobStatus = 'pending' | 'completed' | 'rejected' | 'expired' | 'changes_requested' | 'cancelled';

export interface DeferredJobResult {
  status: DeferredJobStatus;
  jobId: string;
  /** Present when status === 'completed' */
  result?: unknown;
  /** Present when status === 'rejected'; when 'cancelled', 'replaced' or 'withdrawn' */
  reason?: string;
  /** Present when status === 'cancelled' and a newer request took its place */
  replacedBy?: string;
  /** Present when status === 'pending' — user-facing guidance to relay to the end user */
  message?: string;
  /** Present when status === 'changes_requested' — the human's free-text correction */
  feedback?: string;
  /** Present when status === 'changes_requested' — what the agent must do next */
  instruction?: string;
  /** Present when status === 'changes_requested' — revisions left before the agent must stop and ask */
  revisionsRemaining?: number;
}

// ============================================================================
// Audit Types
// ============================================================================

export type AuditEventType = 'tool_call' | 'approval' | 'policy_change' | 'auth' | 'connection' | 'agent_event' | 'fly_lifecycle' | 'fly_action';
export type AuditResult = 'success' | 'blocked' | 'error' | 'pending';

export interface AuditEntry {
  id: number;
  timestamp: Date;
  eventType: AuditEventType;
  agentId?: string;
  tool?: string;
  arguments?: Record<string, unknown>;
  result?: AuditResult;
  durationMs?: number;
  metadata?: Record<string, unknown>;
}

export interface AuditFilter {
  startDate?: Date;
  endDate?: Date;
  agentId?: string;
  eventType?: AuditEventType;
  tool?: string;
  result?: AuditResult;
  limit?: number;
  offset?: number;
}

// ============================================================================
// Spend Types
// ============================================================================

export interface Budget {
  daily?: number;
  weekly?: number;
  monthly?: number;
  currency: string;
  alertThresholds: number[];
}

export interface SpendRecord {
  id: number;
  agentId: string;
  serviceId: string;
  amount: number;
  currency: string;
  recordedAt: Date;
}

export interface SpendSummary {
  agentId: string;
  period: 'daily' | 'weekly' | 'monthly';
  total: number;
  budget?: number;
  currency: string;
  percentUsed: number;
}

export type SpendDecision =
  | { allowed: true }
  | { allowed: false; reason: string; budgetRemaining: number };

// ============================================================================
// MCP Types
// ============================================================================

export interface MCPServerConfig {
  id: string;
  name: string;
  transport: 'stdio' | 'http' | 'websocket';
  config: StdioConfig | HttpConfig | WebSocketConfig;
}

export interface StdioConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface HttpConfig {
  url: string;
  headers?: Record<string, string>;
}

export interface WebSocketConfig {
  url: string;
  headers?: Record<string, string>;
}

export type MCPServerHealth = 'healthy' | 'degraded' | 'down' | 'unknown';

export interface MCPServer extends MCPServerConfig {
  healthStatus: MCPServerHealth;
  lastHealthCheck?: Date;
  toolCount?: number;
  resourceCount?: number;
}

// ============================================================================
// API Response Types
// ============================================================================

export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: ApiError;
}

export interface ApiError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface PaginatedResponse<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

// ============================================================================
// WebSocket Event Types
// ============================================================================

export type WebSocketEventType =
  | 'approval_request'
  | 'approval_resolved'
  | 'agent_status'
  | 'credential_health'
  | 'spend_alert'
  | 'connection_status';

export interface WebSocketEvent<T = unknown> {
  type: WebSocketEventType;
  data: T;
  timestamp: Date;
}
