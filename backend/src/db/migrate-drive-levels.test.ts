import { describe, it, expect, vi } from 'vitest';
import { migrateDriveLevels, DRIVE_LEVELS_MIGRATION } from './migrate-drive-levels.js';

type Instance = { id: string; agent_id: string; enabled: boolean };
type Perm = { agent_id: string; instance_id: string | null; tool_name: string; permission: string };
type Access = { id: string; agent_id: string; enabled: boolean; path_rules: string | null };

/**
 * An in-memory stand-in for the four tables the conversion touches. It applies
 * the writes, so a second run sees what the first one left behind.
 */
function fakeDb(seed: { instances?: Instance[]; perms?: Perm[]; access?: Access[]; ran?: boolean }) {
  const state = {
    instances: [...(seed.instances ?? [])],
    perms: [...(seed.perms ?? [])],
    access: [...(seed.access ?? [])],
    ran: seed.ran ?? false,
  };
  const writes: string[] = [];
  const execute = vi.fn(async (q: { sql: string; args: unknown[] } | string): Promise<{ rows: Record<string, unknown>[] }> => {
    const sql = (typeof q === 'string' ? q : q.sql).replace(/\s+/g, ' ').trim();
    const args = typeof q === 'string' ? [] : q.args;
    if (sql.startsWith('CREATE TABLE IF NOT EXISTS data_migrations')) return { rows: [] };
    if (sql.startsWith('SELECT name FROM data_migrations')) {
      return { rows: state.ran ? [{ name: DRIVE_LEVELS_MIGRATION }] : [] };
    }
    if (sql.startsWith('SELECT id, agent_id, enabled FROM agent_service_instances')) return { rows: state.instances };
    if (sql.startsWith('SELECT agent_id, instance_id, tool_name, permission FROM agent_tool_permissions')) {
      return { rows: state.perms };
    }
    if (sql.startsWith('SELECT id, agent_id, enabled, path_rules FROM agent_service_access')) return { rows: state.access };

    writes.push(sql);
    if (sql.startsWith('UPDATE agent_service_access SET path_rules')) {
      const [pathRules, , agentId] = args as [string, string, string];
      for (const row of state.access) if (row.agent_id === agentId) row.path_rules = pathRules;
      return { rows: [] };
    }
    if (sql.startsWith('INSERT INTO agent_service_access')) {
      const [id, agentId, pathRules] = args as [string, string, string];
      // The statement itself must spell out enabled = false; assert on it below.
      state.access.push({ id, agent_id: agentId, enabled: false, path_rules: pathRules });
      return { rows: [] };
    }
    if (sql.startsWith("UPDATE agent_tool_permissions SET permission = 'require_approval'")) {
      const [, agentId, ...tools] = args as string[];
      for (const p of state.perms) {
        if (p.agent_id === agentId && p.permission === 'block' && tools.includes(p.tool_name)) p.permission = 'require_approval';
      }
      return { rows: [] };
    }
    if (sql.startsWith('INSERT INTO data_migrations')) {
      state.ran = true;
      return { rows: [] };
    }
    throw new Error(`unexpected SQL in test: ${sql}`);
  });
  return { execute, state, writes };
}

const WRITE_TOOLS = ['drive_create_file', 'drive_update_file'];

/** The rows setInstancePermissionLevel stores for one instance at a level. */
function levelRows(agentId: string, instanceId: string | null, level: 'read' | 'full'): Perm[] {
  return [
    { agent_id: agentId, instance_id: instanceId, tool_name: 'drive_list_files', permission: 'allow' },
    ...WRITE_TOOLS.map((tool) => ({
      agent_id: agentId,
      instance_id: instanceId,
      tool_name: tool,
      permission: level === 'read' ? 'block' : 'require_approval',
    })),
    { agent_id: agentId, instance_id: instanceId, tool_name: 'drive_delete_file', permission: 'block' },
  ];
}

const configOf = (db: ReturnType<typeof fakeDb>, agentId: string) => {
  const row = db.state.access.find((a) => a.agent_id === agentId);
  return row?.path_rules ? JSON.parse(row.path_rules) : undefined;
};
const writeBlocks = (db: ReturnType<typeof fakeDb>, agentId: string) =>
  db.state.perms.filter((p) => p.agent_id === agentId && WRITE_TOOLS.includes(p.tool_name) && p.permission === 'block');

describe('migrateDriveLevels', () => {
  it('turns a Read-level agent with no folder config into a read-only folder default', async () => {
    const db = fakeDb({
      instances: [{ id: 'i1', agent_id: 'a1', enabled: true }],
      perms: levelRows('a1', 'i1', 'read'),
    });
    await migrateDriveLevels(db);

    expect(configOf(db, 'a1')).toEqual({ defaultLevel: 'read', rules: [] });
    expect(writeBlocks(db, 'a1')).toHaveLength(0);
    // The block on a tool that is blocked for everyone is not ours to remove.
    expect(db.state.perms.find((p) => p.tool_name === 'drive_delete_file')?.permission).toBe('block');
  });

  it('never enables Drive through the legacy row it has to create', async () => {
    const db = fakeDb({
      instances: [{ id: 'i1', agent_id: 'a1', enabled: false }],
      perms: levelRows('a1', 'i1', 'read'),
    });
    await migrateDriveLevels(db);

    const insert = db.writes.find((w) => w.startsWith('INSERT INTO agent_service_access'));
    expect(insert, 'expected an access row to be created').toBeDefined();
    expect(insert).toMatch(/VALUES \(\?, \?, 'drive', false,/);
    expect(db.state.access[0].enabled).toBe(false);
  });

  it('caps an existing folder config, keeping blocked folders blocked and labels intact', async () => {
    const db = fakeDb({
      instances: [{ id: 'i1', agent_id: 'a1', enabled: true }],
      perms: levelRows('a1', 'i1', 'read'),
      access: [
        {
          id: 'acc1',
          agent_id: 'a1',
          enabled: true,
          path_rules: JSON.stringify({
            defaultLevel: 'write',
            rules: [
              { folderId: 'f1', label: 'Acme', permission: 'write' },
              { folderId: 'f2', permission: 'blocked' },
            ],
          }),
        },
      ],
    });
    await migrateDriveLevels(db);

    expect(configOf(db, 'a1')).toEqual({
      defaultLevel: 'read',
      rules: [
        { folderId: 'f1', label: 'Acme', permission: 'read' },
        { folderId: 'f2', permission: 'blocked' },
      ],
    });
    expect(db.state.access[0].enabled).toBe(true);
    expect(writeBlocks(db, 'a1')).toHaveLength(0);
  });

  it('caps the folder config before it removes the blocks, so no step leaves writes open', async () => {
    const db = fakeDb({
      instances: [{ id: 'i1', agent_id: 'a1', enabled: true }],
      perms: levelRows('a1', 'i1', 'read'),
    });
    await migrateDriveLevels(db);

    const cap = db.writes.findIndex((w) => w.includes('agent_service_access'));
    const unblock = db.writes.findIndex((w) => w.startsWith('UPDATE agent_tool_permissions'));
    expect(cap).toBeGreaterThanOrEqual(0);
    expect(unblock).toBeGreaterThan(cap);
  });

  it('leaves a Full-level agent exactly as it was', async () => {
    const db = fakeDb({
      instances: [{ id: 'i1', agent_id: 'a1', enabled: true }],
      perms: levelRows('a1', 'i1', 'full'),
    });
    await migrateDriveLevels(db);

    expect(configOf(db, 'a1')).toBeUndefined();
    expect(db.writes.filter((w) => !w.startsWith('INSERT INTO data_migrations'))).toEqual([]);
  });

  it('leaves an agent with one Read and one Full account untouched', async () => {
    const perms = [...levelRows('a1', 'i1', 'read'), ...levelRows('a1', 'i2', 'full')];
    const db = fakeDb({
      instances: [
        { id: 'i1', agent_id: 'a1', enabled: true },
        { id: 'i2', agent_id: 'a1', enabled: true },
      ],
      perms,
    });
    await migrateDriveLevels(db);

    expect(configOf(db, 'a1')).toBeUndefined();
    expect(writeBlocks(db, 'a1')).toHaveLength(2);
  });

  it('does not narrow an agent whose only blocked tool is one of the two', async () => {
    const db = fakeDb({
      instances: [{ id: 'i1', agent_id: 'a1', enabled: true }],
      perms: [
        { agent_id: 'a1', instance_id: 'i1', tool_name: 'drive_create_file', permission: 'require_approval' },
        { agent_id: 'a1', instance_id: 'i1', tool_name: 'drive_update_file', permission: 'block' },
      ],
    });
    await migrateDriveLevels(db);

    expect(configOf(db, 'a1')).toBeUndefined();
    expect(writeBlocks(db, 'a1')).toHaveLength(1);
  });

  it('reads an instance with no rows of its own through the agent-level rows, as the service does', async () => {
    const db = fakeDb({
      instances: [{ id: 'i1', agent_id: 'a1', enabled: true }],
      perms: levelRows('a1', null, 'read'),
    });
    await migrateDriveLevels(db);

    expect(configOf(db, 'a1')).toEqual({ defaultLevel: 'read', rules: [] });
    expect(writeBlocks(db, 'a1')).toHaveLength(0);
  });

  it('converts a legacy agent that has no instances at all', async () => {
    const db = fakeDb({
      perms: levelRows('a1', null, 'read'),
      access: [{ id: 'acc1', agent_id: 'a1', enabled: true, path_rules: null }],
    });
    await migrateDriveLevels(db);

    expect(configOf(db, 'a1')).toEqual({ defaultLevel: 'read', rules: [] });
    expect(writeBlocks(db, 'a1')).toHaveLength(0);
  });

  it('skips an agent whose stored folder config cannot be decoded', async () => {
    const db = fakeDb({
      instances: [{ id: 'i1', agent_id: 'a1', enabled: true }],
      perms: levelRows('a1', 'i1', 'read'),
      access: [{ id: 'acc1', agent_id: 'a1', enabled: true, path_rules: '{not json' }],
    });
    await migrateDriveLevels(db);

    expect(db.state.access[0].path_rules).toBe('{not json');
    expect(writeBlocks(db, 'a1')).toHaveLength(2);
  });

  it('lifts the blocks to approval in place, so an account never falls back to agent-level rows', async () => {
    const db = fakeDb({
      instances: [{ id: 'i1', agent_id: 'a1', enabled: true }],
      perms: [
        // The account's only rows are the two blocks, set one by one under Advanced.
        { agent_id: 'a1', instance_id: 'i1', tool_name: 'drive_create_file', permission: 'block' },
        { agent_id: 'a1', instance_id: 'i1', tool_name: 'drive_update_file', permission: 'block' },
        // Agent-level rows it would inherit if its own rows vanished.
        { agent_id: 'a1', instance_id: null, tool_name: 'drive_create_file', permission: 'allow' },
      ],
    });
    await migrateDriveLevels(db);

    const own = db.state.perms.filter((p) => p.instance_id === 'i1');
    expect(own.map((p) => [p.tool_name, p.permission])).toEqual([
      ['drive_create_file', 'require_approval'],
      ['drive_update_file', 'require_approval'],
    ]);
    expect(db.state.perms.find((p) => p.instance_id === null)?.permission).toBe('allow');
  });

  it('converts each agent on its own', async () => {
    const db = fakeDb({
      instances: [
        { id: 'i1', agent_id: 'reader', enabled: true },
        { id: 'i2', agent_id: 'writer', enabled: true },
      ],
      perms: [...levelRows('reader', 'i1', 'read'), ...levelRows('writer', 'i2', 'full')],
    });
    await migrateDriveLevels(db);

    expect(configOf(db, 'reader')).toEqual({ defaultLevel: 'read', rules: [] });
    expect(configOf(db, 'writer')).toBeUndefined();
  });

  it('runs once: a later run does nothing, even for an owner who has since blocked both tools', async () => {
    const db = fakeDb({
      instances: [{ id: 'i1', agent_id: 'a1', enabled: true }],
      perms: levelRows('a1', 'i1', 'full'),
    });
    await migrateDriveLevels(db);
    expect(db.state.ran).toBe(true);

    // The owner now blocks both write tools by hand under Advanced.
    db.state.perms = levelRows('a1', 'i1', 'read');
    db.writes.length = 0;
    await migrateDriveLevels(db);

    expect(db.writes).toEqual([]);
    expect(configOf(db, 'a1')).toBeUndefined();
    expect(writeBlocks(db, 'a1')).toHaveLength(2);
  });
});
