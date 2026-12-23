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
