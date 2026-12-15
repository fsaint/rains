import { nanoid } from 'nanoid';
import { capDriveConfigAtRead, parseDrivePathConfig } from '../services/drive-path-rules.js';

interface Exec {
  execute(q: { sql: string; args: unknown[] } | string): Promise<{ rows: Record<string, unknown>[] }>;
}

/** The marker this conversion leaves in data_migrations once it has run. */
export const DRIVE_LEVELS_MIGRATION = 'drive-levels-to-folder-rules';

/**
 * Drive's write tools as they stood when the service level was retired. A
 * snapshot on purpose: this converts what the old "Read" level stored, and a
 * write tool added later was never blocked by it.
 */
const DRIVE_WRITE_TOOLS = ['drive_create_file', 'drive_update_file'] as const;

/**
 * One-time fold of Drive's old service level into the folder config.
 *
 * Drive used to carry two read/write settings: a service level (Read stored a
 * `block` on each write tool) and the folder config. Folder rules are now the
 * only one, and the write tools follow them (applyDriveFolderOverlay in
 * services/permissions.ts). An agent with no folder config defaults to
 * `write`, so an agent that was on Read would look writable in the dashboard
 * while its stored blocks quietly said otherwise.
 *
 * For every agent whose Drive accounts were ALL on Read, the folder config is
 * capped at read and the stored blocks become `require_approval`. Access is the same before
 * and after — no writes — it is just recorded in one place.
 *
 * Nothing here can widen access:
 *  - the config is capped BEFORE the blocks are lifted, so a crash between
 *    the two leaves the agent with both restrictions, not neither;
 *  - an agent with any account that could write is left alone entirely, and
 *    its Read account keeps its blocks;
 *  - a folder config that cannot be decoded is left alone (it already fails
 *    closed to blocked);
 *  - a legacy access row this has to create is created disabled, because an
 *    enabled one turns Drive on for an agent with no enabled instance.
 *
 * Runs once, recorded in data_migrations. The marker is what lets an owner
 * later block both write tools by hand under Advanced without the next deploy
 * rewriting their folder rules. A failed run leaves no marker and is safe to
 * repeat: converted agents no longer match.
 */
export async function migrateDriveLevels(db: Exec): Promise<void> {
  await db.execute(
    `CREATE TABLE IF NOT EXISTS data_migrations (
       name TEXT PRIMARY KEY,
       ran_at TEXT NOT NULL
     )`
  );
  const done = await db.execute({
    sql: `SELECT name FROM data_migrations WHERE name = ?`,
    args: [DRIVE_LEVELS_MIGRATION],
  });
  if (done.rows.length > 0) return;

  const instances = (
    await db.execute({
      sql: `SELECT id, agent_id, enabled FROM agent_service_instances WHERE service_type = ?`,
      args: ['drive'],
    })
  ).rows as Array<{ id: string; agent_id: string; enabled: boolean }>;
  const perms = (
    await db.execute({
      sql: `SELECT agent_id, instance_id, tool_name, permission FROM agent_tool_permissions WHERE service_type = ?`,
      args: ['drive'],
    })
  ).rows as Array<{ agent_id: string; instance_id: string | null; tool_name: string; permission: string }>;
  const access = (
    await db.execute({
      sql: `SELECT id, agent_id, enabled, path_rules FROM agent_service_access WHERE service_type = ?`,
      args: ['drive'],
    })
  ).rows as Array<{ id: string; agent_id: string; enabled: boolean; path_rules: string | null }>;

  /** Both write tools stored as `block` in this set of rows. */
  const writeBlocked = (rows: typeof perms) =>
    DRIVE_WRITE_TOOLS.every((tool) => rows.some((r) => r.tool_name === tool && r.permission === 'block'));

  const agentIds = new Set<string>([...instances.map((i) => i.agent_id), ...access.map((a) => a.agent_id)]);
  let converted = 0;

  for (const agentId of agentIds) {
    const agentInstances = instances.filter((i) => i.agent_id === agentId);
    const agentLevelRows = perms.filter((p) => p.agent_id === agentId && !p.instance_id);
    const accessRows = access.filter((a) => a.agent_id === agentId);

    // Every way this agent reaches Drive, read the way the service reads it:
    // an instance uses its own rows, or the agent-level rows when it has none
    // (getEffectiveInstancePermissions). The agent-level rows also stand on
    // their own when no instance is enabled and the legacy row is
    // (isServiceEnabledForAgent's fallback).
    const subjects: Array<typeof perms> = agentInstances.map((instance) => {
      const own = perms.filter((p) => p.instance_id === instance.id);
      return own.length > 0 ? own : agentLevelRows;
    });
    const legacyActive = !agentInstances.some((i) => i.enabled) && accessRows.some((a) => a.enabled);
    if (legacyActive) subjects.push(agentLevelRows);

    if (subjects.length === 0 || !subjects.every(writeBlocked)) continue;

    // Same row getDrivePathConfig reads.
    const raw = accessRows[0]?.path_rules ?? null;
    const current = raw ? parseDrivePathConfig(raw) : { defaultLevel: 'write' as const, rules: [] };
    if (!current) {
      console.warn(`[db] Drive level conversion skipped agent ${agentId}: folder config cannot be decoded`);
      continue;
    }
    const capped = JSON.stringify(capDriveConfigAtRead(current));
    const now = new Date().toISOString();

    // 1. Cap the folder config first.
    if (accessRows.length > 0) {
      await db.execute({
        sql: `UPDATE agent_service_access SET path_rules = ?, updated_at = ? WHERE agent_id = ? AND service_type = 'drive'`,
        args: [capped, now, agentId],
      });
    } else {
      await db.execute({
        sql: `INSERT INTO agent_service_access (id, agent_id, service_type, enabled, path_rules, created_at, updated_at)
              VALUES (?, ?, 'drive', false, ?, ?, ?)`,
        args: [nanoid(), agentId, capped, now, now],
      });
    }

    // 2. Only then lift the blocks the old Read level stored. They become
    //    `require_approval` — what Full stores for these tools — rather than
    //    being deleted: an instance whose only rows were these two would
    //    otherwise fall back to the agent-level rows, which may say `allow`.
    await db.execute({
      sql: `UPDATE agent_tool_permissions SET permission = 'require_approval', updated_at = ?
            WHERE agent_id = ? AND service_type = 'drive' AND permission = 'block'
              AND tool_name IN (${DRIVE_WRITE_TOOLS.map(() => '?').join(', ')})`,
      args: [now, agentId, ...DRIVE_WRITE_TOOLS],
    });
    converted++;
  }

  await db.execute({
    sql: `INSERT INTO data_migrations (name, ran_at) VALUES (?, ?)`,
    args: [DRIVE_LEVELS_MIGRATION, new Date().toISOString()],
  });
  if (converted > 0) console.log(`[db] Folded Drive's Read level into folder rules for ${converted} agent(s)`);
}
