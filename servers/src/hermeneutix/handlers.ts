/**
 * Hermeneutix MCP Server Tool Handlers
 *
 * Uses the Hermeneutix REST API (Token authentication).
 * Focuses on read operations: projects, meetings, instances, speakers, transcripts.
 */

import type { ServerContext, ToolResult } from '../common/types.js';

const API_BASE = 'https://hermeneutix.btv.pw/api';

export type PinnedProject = { id: string; name?: string };

/**
 * The projects this agent's Hermeneutix instance is limited to, if any.
 * Set by the backend as `instanceConfig: { projects: [{ id, name }] }`, or the
 * legacy single pin `{ projectId, projectName }`. Null means the agent may
 * reach every project the token can. Malformed entries are dropped; a config
 * whose entries are all malformed is treated as unpinned only when it carried
 * no `projects` key at all — a `projects` list with nothing usable pins to
 * nothing, so it fails closed.
 */
export function pinnedProjects(context: ServerContext): PinnedProject[] | null {
  const config = context.instanceConfig;
  if (!config) return null;
  if (Array.isArray(config.projects)) {
    const seen = new Set<string>();
    const out: PinnedProject[] = [];
    for (const p of config.projects as unknown[]) {
      const rec = p as Record<string, unknown> | null;
      const id = rec?.id;
      if (typeof id !== 'string' || id === '' || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, name: typeof rec?.name === 'string' ? (rec.name as string) : undefined });
    }
    return out;
  }
  const projectId = config.projectId;
  if (typeof projectId !== 'string' || projectId === '') return null;
  const projectName = config.projectName;
  return [{ id: projectId, name: typeof projectName === 'string' ? projectName : undefined }];
}

/** Human label for the pinned set, e.g. `project "A" (id)` or `projects "A" (id1), "B" (id2)`. */
function describePinned(pinned: PinnedProject[]): string {
  if (pinned.length === 0) return 'no Hermeneutix project';
  const noun = pinned.length === 1 ? 'project' : 'projects';
  return `Hermeneutix ${noun} ${pinned.map((p) => `"${p.name ?? p.id}" (${p.id})`).join(', ')}`;
}

/**
 * The refusal returned when a pinned agent reaches for something outside its projects.
 */
export function outOfScope(pinned: PinnedProject[], what: string): ToolResult {
  return {
    success: false,
    error: `This agent is limited to ${describePinned(pinned)}; ${what}`,
  };
}

async function apiRequest(
  context: ServerContext,
  path: string,
  params?: Record<string, string | number | undefined>,
  init?: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: Record<string, unknown> }
): Promise<Response> {
  const token = context.accessToken;
  if (!token) throw new Error('No Hermeneutix API token available');

  let url = `${API_BASE}${path}`;
  if (params) {
    const query = Object.entries(params)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join('&');
    if (query) url += `?${query}`;
  }

  return fetch(url, {
    method: init?.method ?? 'GET',
    headers: {
      Authorization: `Token ${token}`,
      'Content-Type': 'application/json',
    },
    ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

/**
 * Collect only the fields the caller actually named.
 *
 * The roles API reads an absent field as "leave unchanged" and an empty
 * string as "clear it", so sending a key the caller never mentioned would
 * silently wipe someone's role description. Undefined is dropped; an empty
 * string is deliberate and passes through.
 */
function namedFields(
  args: Record<string, unknown>,
  keys: string[]
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const key of keys) {
    if (typeof args[key] === 'string') body[key] = args[key];
  }
  return body;
}

/** Turn a non-OK response into a ToolResult, preferring the API's own message. */
async function apiFailure(response: Response, fallback: string): Promise<ToolResult> {
  let detail = '';
  try {
    const body = await response.json() as Record<string, unknown>;
    const candidate = body.error ?? body.detail ?? body.message;
    if (typeof candidate === 'string') detail = candidate;
  } catch {
    // Body was not JSON; the status alone has to carry the meaning.
  }
  return {
    success: false,
    error: detail
      ? `${fallback}: ${response.status} ${detail}`
      : `${fallback}: ${response.status} ${response.statusText}`,
  };
}

/**
 * Resolve the project a project-scoped tool should act on. A pinned agent may
 * name any of its pinned projects and is refused any other; with exactly one
 * pin the id is filled in. Unpinned agents, and agents with several pins,
 * must say which.
 */
function resolveProjectId(
  args: Record<string, unknown>,
  context: ServerContext
): { projectId: string } | { error: ToolResult } {
  const requested = args.project_id as string | undefined;
  const pinned = pinnedProjects(context);
  if (pinned) {
    if (requested) {
      if (!pinned.some((p) => p.id === requested)) {
        return { error: outOfScope(pinned, `project ${requested} is outside it`) };
      }
      return { projectId: requested };
    }
    if (pinned.length === 1) return { projectId: pinned[0].id };
    return { error: outOfScope(pinned, 'project_id is required: pass one of these') };
  }
  if (!requested) return { error: { success: false, error: 'project_id is required' } };
  return { projectId: requested };
}

/**
 * Fail-closed check of a response's `meeting.project.id` against the pinned
 * projects. `null` means the payload may be returned.
 */
function checkMeetingProject(
  context: ServerContext,
  data: Record<string, unknown>,
  what: string
): ToolResult | null {
  const pinned = pinnedProjects(context);
  if (!pinned) return null;
  const meeting = data.meeting as Record<string, unknown> | undefined;
  const project = meeting?.project as Record<string, unknown> | undefined;
  const projectId = project?.id;
  if (typeof projectId !== 'string' || projectId === '') {
    return outOfScope(pinned, `the API did not report which project ${what} belongs to`);
  }
  if (!pinned.some((p) => p.id === projectId)) return outOfScope(pinned, `${what} belongs to another project`);
  return null;
}

/**
 * Fail-closed check of a conversation response's `projects: [{id}]` list.
 */
function checkConversationProjects(
  context: ServerContext,
  data: Record<string, unknown>,
  conversationId: string
): ToolResult | null {
  const pinned = pinnedProjects(context);
  if (!pinned) return null;
  const allowed = new Set(pinned.map((p) => p.id));
  const projects = data.projects;
  const what = `conversation ${conversationId}`;
  if (!Array.isArray(projects) || projects.length === 0) {
    return outOfScope(pinned, `the API did not report which project ${what} belongs to`);
  }
  const member = projects.some((p) => allowed.has((p as Record<string, unknown> | null)?.id as string));
  if (!member) return outOfScope(pinned, `${what} belongs to another project`);
  return null;
}

/**
 * List active projects available to the authenticated user
 */
export async function handleListProjects(
  _args: Record<string, unknown>,
  context: ServerContext
): Promise<ToolResult> {
  const response = await apiRequest(context, '/mobile/projects/');
  if (!response.ok) {
    return { success: false, error: `API error: ${response.status} ${response.statusText}` };
  }
  const data = await response.json() as unknown[];

  const pinned = pinnedProjects(context);
  if (pinned) {
    const allowed = new Set(pinned.map((p) => p.id));
    const own = data.filter((p) => allowed.has((p as Record<string, unknown> | null)?.id as string));
    if (own.length === 0) {
      const noun = pinned.length === 1 ? 'project' : 'projects';
      return {
        success: false,
        error: `Pinned ${noun} ${pinned.map((p) => `"${p.name ?? p.id}" (${p.id})`).join(', ')} ${pinned.length === 1 ? 'is' : 'are'} no longer accessible to this Hermeneutix token`,
      };
    }
    return { success: true, data: { projects: own } };
  }

  return { success: true, data: { projects: data } };
}

/**
 * List all meetings in a project, with recent_instances per meeting
 */
export async function handleListMeetings(
  args: Record<string, unknown>,
  context: ServerContext
): Promise<ToolResult> {
  const resolved = resolveProjectId(args, context);
  if ('error' in resolved) return resolved.error;
  const { projectId } = resolved;

  const limit = Math.min(Math.max(Math.trunc(Number(args.limit ?? 25)) || 25, 1), 100);
  const offset = Math.max(Math.trunc(Number(args.offset ?? 0)) || 0, 0);
  const includeRecent = args.include_recent_instances === true;

  const response = await apiRequest(context, `/projects/${projectId}/meetings/`, { limit, offset });
  if (!response.ok) {
    return { success: false, error: `API error: ${response.status} ${response.statusText}` };
  }
  const raw = await response.json() as Record<string, unknown>[] | { results?: Record<string, unknown>[]; meetings?: Record<string, unknown>[]; count?: unknown; next?: unknown } & Record<string, unknown>;
  const extracted = Array.isArray(raw) ? raw : (raw.results ?? raw.meetings ?? []);
  const all: Record<string, unknown>[] = Array.isArray(extracted) ? extracted : [];

  // A DRF envelope means upstream paginated; a bare array means it ignored the
  // params, so the page is cut here — either way the tool's contract holds.
  let meetings: Record<string, unknown>[];
  let total: number;
  if (Array.isArray(raw)) {
    total = all.length;
    meetings = all.slice(offset, offset + limit);
  } else {
    meetings = all;
    total = typeof raw.count === 'number' ? raw.count : offset + all.length + (raw.next ? 1 : 0);
  }

  // The instance fan-out is one request per meeting and ~6x the output, so it
  // is opt-in: discovery ("what series exist") must not pay for lookback.
  if (includeRecent) {
    meetings = await Promise.all(
      meetings.map(async (meeting) => {
        const meetingId = meeting.id as string;
        if (!meetingId) return meeting;
        try {
          const instResp = await apiRequest(context, `/v1/meetings/${meetingId}/instances/`, {
            limit: 5,
            sort_order: 'desc',
          });
          if (instResp.ok) {
            const instData = await instResp.json() as Record<string, unknown>;
            return { ...meeting, recent_instances: instData.instances ?? instData };
          }
        } catch {
          // Non-fatal: return meeting without recent_instances
        }
        return meeting;
      })
    );
  }

  return { success: true, data: { meetings, total, offset, limit, has_more: offset + meetings.length < total } };
}

/**
 * List all instances for a meeting with pagination and sort order
 */
export async function handleListMeetingInstances(
  args: Record<string, unknown>,
  context: ServerContext
): Promise<ToolResult> {
  const meetingId = args.meeting_id as string;
  if (!meetingId) return { success: false, error: 'meeting_id is required' };

  const params: Record<string, string | number | undefined> = {};
  if (args.limit !== undefined) params['limit'] = args.limit as number;
  if (args.offset !== undefined) params['offset'] = args.offset as number;
  if (args.before !== undefined) params['before'] = args.before as string;
  if (args.after !== undefined) params['after'] = args.after as string;
  params['sort_order'] = (args.sort_order as string | undefined) ?? 'desc';

  const response = await apiRequest(context, `/v1/meetings/${meetingId}/instances/`, params);
  if (!response.ok) {
    return { success: false, error: `API error: ${response.status} ${response.statusText}` };
  }
  const data = await response.json() as Record<string, unknown>;
  const refused = checkMeetingProject(context, data, `meeting ${meetingId}`);
  if (refused) return refused;
  return { success: true, data };
}

/**
 * Get full meeting instance detail including sessions, transcripts, and prev/next navigation
 */
export async function handleGetMeetingInstance(
  args: Record<string, unknown>,
  context: ServerContext
): Promise<ToolResult> {
  const instanceId = args.instance_id as string;
  if (!instanceId) return { success: false, error: 'instance_id is required' };

  const response = await apiRequest(context, `/v1/instances/${instanceId}/`);
  if (!response.ok) {
    return { success: false, error: `API error: ${response.status} ${response.statusText}` };
  }
  const data = await response.json() as Record<string, unknown>;
  const refused = checkMeetingProject(context, data, `instance ${instanceId}`);
  if (refused) return refused;

  // Fetch sibling instance IDs for prev/next navigation if meeting_id is available
  const meetingId = data.meeting_id as string | undefined;
  if (meetingId) {
    try {
      // Fetch one before and one after by sequence number
      const [prevResp, nextResp] = await Promise.all([
        apiRequest(context, `/v1/meetings/${meetingId}/instances/`, {
          limit: 1,
          sort_order: 'desc',
          before: instanceId,
        }),
        apiRequest(context, `/v1/meetings/${meetingId}/instances/`, {
          limit: 1,
          sort_order: 'asc',
          after: instanceId,
        }),
      ]);

      let previousInstanceId: string | null = null;
      let nextInstanceId: string | null = null;

      if (prevResp.ok) {
        const prevData = await prevResp.json() as Record<string, unknown>;
        const prevInstances = (prevData.instances ?? prevData) as Record<string, unknown>[];
        if (Array.isArray(prevInstances) && prevInstances.length > 0) {
          previousInstanceId = prevInstances[0].id as string;
        }
      }
      if (nextResp.ok) {
        const nextData = await nextResp.json() as Record<string, unknown>;
        const nextInstances = (nextData.instances ?? nextData) as Record<string, unknown>[];
        if (Array.isArray(nextInstances) && nextInstances.length > 0) {
          nextInstanceId = nextInstances[0].id as string;
        }
      }

      return {
        success: true,
        data: { instance: { ...data, previous_instance_id: previousInstanceId, next_instance_id: nextInstanceId } },
      };
    } catch {
      // Non-fatal: return instance without navigation
    }
  }

  return { success: true, data: { instance: data } };
}

/**
 * List project members available for speaker selection
 */
export async function handleListSpeakers(
  args: Record<string, unknown>,
  context: ServerContext
): Promise<ToolResult> {
  const resolved = resolveProjectId(args, context);
  if ('error' in resolved) return resolved.error;
  const { projectId } = resolved;

  const response = await apiRequest(context, `/projects/${projectId}/speakers/`);
  if (!response.ok) {
    return { success: false, error: `API error: ${response.status} ${response.statusText}` };
  }
  const data = await response.json() as unknown[];
  return { success: true, data: { speakers: data } };
}

/**
 * Retrieve a conversation transcript, optionally capped at max_messages (default: unlimited)
 */
export async function handleGetConversationPreview(
  args: Record<string, unknown>,
  context: ServerContext
): Promise<ToolResult> {
  const conversationId = args.conversation_id as string;
  if (!conversationId) return { success: false, error: 'conversation_id is required' };

  const maxMessages = args.max_messages as number | undefined;

  // Use the full conversation endpoint when no cap is needed (or a high cap is requested),
  // fall back to the preview endpoint for the default 10-message case.
  const useFull = maxMessages === undefined || maxMessages > 10;
  const path = useFull
    ? `/conversation/${conversationId}/`
    : `/conversation/${conversationId}/preview/`;

  const params: Record<string, string | number | undefined> = {};
  if (maxMessages !== undefined) params['max_messages'] = maxMessages;

  const response = await apiRequest(context, path, params);
  if (!response.ok) {
    // Fall back to preview endpoint if full endpoint not available
    if (useFull) {
      const fallback = await apiRequest(context, `/conversation/${conversationId}/preview/`, params);
      if (!fallback.ok) {
        return { success: false, error: `API error: ${fallback.status} ${fallback.statusText}` };
      }
      const fallbackData = await fallback.json() as Record<string, unknown>;
      const refused = checkConversationProjects(context, fallbackData, conversationId);
      if (refused) return refused;
      return { success: true, data: fallbackData };
    }
    return { success: false, error: `API error: ${response.status} ${response.statusText}` };
  }
  const data = await response.json() as Record<string, unknown>;
  const refused = checkConversationProjects(context, data, conversationId);
  if (refused) return refused;
  return { success: true, data };
}

/**
 * Search speaker profiles by name or email
 */
export async function handleSearchProfiles(
  args: Record<string, unknown>,
  context: ServerContext
): Promise<ToolResult> {
  const query = args.query as string | undefined;
  const params: Record<string, string | number | undefined> = {};
  if (query) params['q'] = query;

  const response = await apiRequest(context, '/profiles/search/', params);
  if (!response.ok) {
    return { success: false, error: `API error: ${response.status} ${response.statusText}` };
  }
  const data = await response.json() as unknown[];
  return { success: true, data: { profiles: data } };
}

/**
 * List all sessions (conversations) in a project
 */
export async function handleListProjectSessions(
  args: Record<string, unknown>,
  context: ServerContext
): Promise<ToolResult> {
  const resolved = resolveProjectId(args, context);
  if ('error' in resolved) return resolved.error;
  const { projectId } = resolved;

  const params: Record<string, string | number | undefined> = {};
  if (args.page !== undefined) params['page'] = args.page as number;
  if (args.page_size !== undefined) params['page_size'] = args.page_size as number;
  if (args.include !== undefined) params['include'] = args.include as string;

  const response = await apiRequest(context, `/v1/projects/${projectId}/sessions/`, params);
  if (!response.ok) {
    return { success: false, error: `API error: ${response.status} ${response.statusText}` };
  }
  const data = await response.json() as Record<string, unknown>;
  return { success: true, data };
}

/**
 * List all sessions (conversations) assigned to a meeting instance
 */
export async function handleListInstanceSessions(
  args: Record<string, unknown>,
  context: ServerContext
): Promise<ToolResult> {
  const instanceId = args.instance_id as string;
  if (!instanceId) return { success: false, error: 'instance_id is required' };

  const params: Record<string, string | number | undefined> = {};
  if (args.include !== undefined) params['include'] = args.include as string;

  const response = await apiRequest(context, `/v1/instances/${instanceId}/sessions/`, params);
  if (!response.ok) {
    return { success: false, error: `API error: ${response.status} ${response.statusText}` };
  }
  const data = await response.json() as Record<string, unknown>;
  const refused = checkMeetingProject(context, data, `instance ${instanceId}`);
  if (refused) return refused;
  return { success: true, data };
}

/**
 * Search across all instances in a project by keyword, date range, or topic
 */
export async function handleSearchInstances(
  args: Record<string, unknown>,
  context: ServerContext
): Promise<ToolResult> {
  const resolved = resolveProjectId(args, context);
  if ('error' in resolved) return resolved.error;
  const { projectId } = resolved;

  const params: Record<string, string | number | undefined> = {};
  if (args.q) params['q'] = args.q as string;
  if (args.date_from) params['date_from'] = args.date_from as string;
  if (args.date_to) params['date_to'] = args.date_to as string;
  if (args.limit !== undefined) params['limit'] = args.limit as number;
  if (args.offset !== undefined) params['offset'] = args.offset as number;

  const response = await apiRequest(context, `/v1/projects/${projectId}/instances/search/`, params);
  if (!response.ok) {
    return { success: false, error: `API error: ${response.status} ${response.statusText}` };
  }
  const data = await response.json() as Record<string, unknown>;
  return { success: true, data };
}

// ---------------------------------------------------------------------------
// Roles and profiles (writes)
//
// A person's role is addressed by their profile id within a project — there
// is no separate role id to discover. Every project-scoped call runs through
// resolveProjectId, so a pinned agent cannot touch another project's people.
// ---------------------------------------------------------------------------

/** Every person's role in a project. */
export async function handleListRoles(
  args: Record<string, unknown>,
  context: ServerContext
): Promise<ToolResult> {
  const resolved = resolveProjectId(args, context);
  if ('error' in resolved) return resolved.error;

  const params: Record<string, string | number | undefined> = {};
  if (typeof args.page === 'number') params.page = args.page;
  if (typeof args.page_size === 'number') params.page_size = args.page_size;

  const response = await apiRequest(context, `/v1/projects/${resolved.projectId}/roles/`, params);
  if (!response.ok) return apiFailure(response, 'Could not list roles');
  return { success: true, data: await response.json() as Record<string, unknown> };
}

/** One person's role in a project. */
export async function handleGetRole(
  args: Record<string, unknown>,
  context: ServerContext
): Promise<ToolResult> {
  const resolved = resolveProjectId(args, context);
  if ('error' in resolved) return resolved.error;

  const profileId = args.profile_id as string | undefined;
  if (!profileId) return { success: false, error: 'profile_id is required' };

  const response = await apiRequest(context, `/v1/projects/${resolved.projectId}/roles/${profileId}/`);
  if (response.status === 404) {
    return {
      success: false,
      error:
        `Profile ${profileId} has no role on this project — they are not a member. ` +
        'Use hermeneutix_set_role to add them with one.',
    };
  }
  if (!response.ok) return apiFailure(response, 'Could not read the role');
  return { success: true, data: await response.json() as Record<string, unknown> };
}

/**
 * Create or update a person's role. The API upserts: absent fields are left
 * alone, an empty string clears one.
 */
export async function handleSetRole(
  args: Record<string, unknown>,
  context: ServerContext
): Promise<ToolResult> {
  const resolved = resolveProjectId(args, context);
  if ('error' in resolved) return resolved.error;

  const profileId = args.profile_id as string | undefined;
  if (!profileId) return { success: false, error: 'profile_id is required' };

  const body = namedFields(args, ['name', 'role_description', 'negative_prompt']);
  if (Object.keys(body).length === 0) {
    return {
      success: false,
      error:
        'Give at least one of name, role_description or negative_prompt. ' +
        'Pass an empty string to clear a field.',
    };
  }

  const response = await apiRequest(
    context,
    `/v1/projects/${resolved.projectId}/roles/${profileId}/`,
    undefined,
    { method: 'PUT', body }
  );
  if (!response.ok) return apiFailure(response, 'Could not set the role');

  const data = await response.json() as Record<string, unknown>;
  return { success: true, data: { ...data, created: response.status === 201 } };
}

/** Remove a person from a project entirely. */
export async function handleRemoveFromProject(
  args: Record<string, unknown>,
  context: ServerContext
): Promise<ToolResult> {
  const resolved = resolveProjectId(args, context);
  if ('error' in resolved) return resolved.error;

  const profileId = args.profile_id as string | undefined;
  if (!profileId) return { success: false, error: 'profile_id is required' };

  const response = await apiRequest(
    context,
    `/v1/projects/${resolved.projectId}/roles/${profileId}/`,
    undefined,
    { method: 'DELETE' }
  );
  if (!response.ok) return apiFailure(response, 'Could not remove the person from the project');

  // 204, no body.
  return { success: true, data: { removed: true, projectId: resolved.projectId, profileId } };
}

/**
 * Rename a person, or correct their email.
 *
 * Not project-scoped: a profile is shared across every project it appears in,
 * so this changes the person everywhere. The approval names them for that
 * reason.
 */
export async function handleUpdateProfile(
  args: Record<string, unknown>,
  context: ServerContext
): Promise<ToolResult> {
  const profileId = args.profile_id as string | undefined;
  if (!profileId) return { success: false, error: 'profile_id is required' };

  const name = args.name;
  if (typeof name !== 'string' || name.trim() === '') {
    return { success: false, error: 'name is required — the API replaces the profile name with it' };
  }

  const body: Record<string, unknown> = { name };
  if (typeof args.email === 'string') body.email = args.email;

  const response = await apiRequest(context, `/profiles/${profileId}/update/`, undefined, {
    method: 'POST',
    body,
  });
  if (!response.ok) return apiFailure(response, 'Could not update the profile');
  return { success: true, data: await response.json() as Record<string, unknown> };
}

/** Replace a person's coaching notes. */
export async function handleSetCoachingNotes(
  args: Record<string, unknown>,
  context: ServerContext
): Promise<ToolResult> {
  const profileId = args.profile_id as string | undefined;
  if (!profileId) return { success: false, error: 'profile_id is required' };

  const notes = args.coaching_notes;
  if (typeof notes !== 'string') {
    return { success: false, error: 'coaching_notes is required (pass an empty string to clear them)' };
  }

  const response = await apiRequest(context, `/profiles/${profileId}/coaching-notes/`, undefined, {
    method: 'POST',
    body: { coaching_notes: notes },
  });
  if (!response.ok) return apiFailure(response, 'Could not update coaching notes');
  return { success: true, data: await response.json() as Record<string, unknown> };
}
