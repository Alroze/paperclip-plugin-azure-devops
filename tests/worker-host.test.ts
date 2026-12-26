// The worker's Host adapter over a stub plugin context: what the host says about a task it hides, against a read that failed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHost } from '../src/worker.ts';
import { readCard } from '../src/tools/common.ts';

const C = 'c'; const T = 't';
const hostWith = (issues: Record<string, unknown>) => createHost({ issues } as never, {} as never);
const fails = async () => { throw new Error('rpc failed'); };
const row = { id: 'card', status: 'accepted', result: { outcome: 'accepted' }, resolvedByUserId: 'u' };

test('readable: a hidden task is false, a failed read throws, while get reports both as missing', async () => {
  assert.equal(await hostWith({ get: async () => null }).issues.readable(C, T), false);
  assert.equal(await hostWith({ get: async () => ({ id: T, status: 'todo' }) }).issues.readable(C, T), true);
  await assert.rejects(hostWith({ get: fails }).issues.readable(C, T), /rpc failed/);
  assert.equal(await hostWith({ get: fails }).issues.get(C, T), null);
});

test('findPipelineEventChild: asks the database for the id only and returns nothing else; a failed lookup throws', async () => {
  const sql: string[] = [];
  const query = async (q: string) => { sql.push(q); return [{ id: T, identifier: 'KEY-1', status: 'todo', assignee_agent_id: 'a', title: 'Private title' }]; };
  assert.deepEqual(await createHost({} as never, { query } as never).issues.findPipelineEventChild(C, 'p', 'o'), { id: T });
  assert.match(sql[0]!, /^SELECT id FROM public\.issues /);
  assert.equal(await createHost({} as never, { query: async () => [] } as never).issues.findPipelineEventChild(C, 'p', 'o'), null);
  await assert.rejects(createHost({} as never, { query: fails } as never).issues.findPipelineEventChild(C, 'p', 'o'), /rpc failed/);
});

test('readCard: every way the host can answer has its own reason, and a readable card needs no task read', async () => {
  const read = (get: unknown, listInteractions: unknown, id: string | null = 'card') => readCard(hostWith({ get, listInteractions }), C, T, id);
  const open = async () => ({ id: T, status: 'todo' }); const hidden = async () => null; const none = async () => [];
  assert.deepEqual(await read(fails, async () => [row]), { card: { id: 'card', status: 'accepted', outcome: 'accepted', resolvedByUserId: 'u', resolvedByAgentId: null } });
  assert.deepEqual(await read(hidden, none), { problem: 'task_unreadable' });
  assert.deepEqual(await read(hidden, fails), { problem: 'task_unreadable' });
  assert.deepEqual(await read(fails, none), { problem: 'task_read_failed' });
  assert.deepEqual(await read(open, fails), { problem: 'card_list_failed' });
  assert.deepEqual(await read(open, none), { problem: 'card_list_empty' });
  assert.deepEqual(await read(open, async () => [{ ...row, id: 'other' }]), { problem: 'card_not_found' });
  assert.deepEqual(await read(open, async () => [row], null), { problem: 'card_not_found' });
});

test('checkedOutBy: the database only finds the id; a task the host hides or cannot read comes back as its id alone', async () => {
  const query = async () => [{ id: T, identifier: 'KEY-1', status: 'in_progress', assignee_agent_id: 'a', title: 'Private title' }];
  const checkedOut = (get: unknown, rows: typeof query = query) => createHost({ issues: { get } } as never, { query: rows } as never).issues.checkedOutBy(C, 'a', 'r');
  assert.deepEqual(await checkedOut(async () => null), { id: T, hidden: true });
  assert.deepEqual(await checkedOut(fails), { id: T, hidden: true });
  const shown = await checkedOut(async () => ({ id: T, identifier: 'KEY-1', status: 'in_progress', title: 'From the host' }));
  assert.ok(shown && !('hidden' in shown));
  assert.equal(shown.title, 'From the host');
  assert.equal(await checkedOut(fails, async () => []), null);
});
