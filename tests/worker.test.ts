// Wiring test with the SDK's in-memory host: setup() registers every declared tool/job/data/action under the declared capabilities.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestHarness } from '@paperclipai/plugin-sdk/testing';
import plugin, { createHost } from '../src/worker.ts';
import manifest from '../manifest.json' with { type: 'json' };
import { TOOLS } from '../src/tools/catalog.ts';

test('withdrawal through an older SDK fails closed with the stable unavailable code', async () => {
  const host = createHost({ issues: {} } as never, {} as never);
  await assert.rejects(host.issues.withdrawInteraction!('company', 'issue', 'card', 'replacement action'), { code: 'withdrawal_unavailable' });
});

test('a lost card or approval task is found again by its key and origin', async () => {
  const created: Array<Record<string, unknown>> = []; const listed: Array<Record<string, unknown>> = [];
  const host = createHost({ issues: {
    get: async () => ({ id: 'parent', status: 'todo' }),
    create: async (i: Record<string, unknown>) => { created.push(i); return { id: 'task', status: 'todo', ...i }; },
    list: async (q: Record<string, unknown>) => { listed.push(q); return [{ id: 'elsewhere', status: 'todo', parentId: 'other' }, { id: 'task', status: 'todo', parentId: 'parent' }]; },
    listInteractions: async () => [{ id: 'a', status: 'pending', idempotencyKey: 'other' }, { id: 'b', status: 'accepted', idempotencyKey: 'k'.repeat(250), result: { outcome: 'accepted' }, resolvedByUserId: 'u' }],
  } } as never, {} as never);
  await host.issues.createChild('company', 'parent', { title: 't', description: 'd', assigneeAgentId: 'agent', approvalOriginId: 'action' });
  assert.equal((await host.issues.findApprovalTask('company', 'parent', 'action'))!.id, 'task');
  assert.deepEqual([created[0]!.originKind, created[0]!.originId], [listed[0]!.originKind, listed[0]!.originId]); assert.equal(listed[0]!.originId, 'action');
  assert.deepEqual(await host.issues.interactionByKey('company', 'parent', 'k'.repeat(300)), { id: 'b', status: 'accepted', outcome: 'accepted', resolvedByUserId: 'u', resolvedByAgentId: null });
  assert.equal(await host.issues.interactionByKey('company', 'parent', 'missing'), null);
});

test('setup registers all tools and jobs without capability errors, and unconfigured companies get stable answers', async () => {
  const harness = createTestHarness({ manifest: manifest as never });
  await plugin.definition.setup(harness.ctx);
  const C = '11111111-1111-4111-8111-aaaaaaaaaaaa';
  const r = await harness.executeTool<{ error?: string }>('ado_health', {}, { agentId: 'a0000000-0000-4000-8000-000000000001', runId: 'c0000000-0000-4000-8000-000000000001', companyId: C, projectId: C });
  assert.equal(r.error, 'not_configured');
  for (const t of TOOLS) assert.ok(manifest.tools.some((m) => m.name === t.name));
  const o = await harness.getData<{ configured: boolean }>('overview', { companyId: C });
  assert.equal(o.configured, false);
  assert.deepEqual(await plugin.definition.onValidateConfig!({}), { ok: true, warnings: ['Azure DevOps is not configured for this company yet.'] });
  const bad = await plugin.definition.onValidateConfig!({ organization: { name: 'acme' }, projects: [], identities: {} });
  assert.equal(bad.ok, false);
  await plugin.definition.onWebhook!({ endpointKey: 'ado', headers: {}, rawBody: 'x', requestId: 'r' }); // must not throw
  await harness.runJob('housekeeping').catch(() => {});
  const health = await plugin.definition.onHealth!();
  assert.equal(health.status, 'ok');
  assert.equal((await plugin.definition.onDetectExternalObjects!({ companyId: C, urls: [], sourceContext: {} as never })).detections.length, 0);
});

test('board-only actions refuse non-board actors', async () => {
  const harness = createTestHarness({ manifest: manifest as never });
  await plugin.definition.setup(harness.ctx);
  const C = '11111111-1111-4111-8111-aaaaaaaaaaaa';
  await assert.rejects(() => harness.performAction('test-connection', { companyId: C }, { actor: { type: 'agent' } as never, companyId: C }), /Only board members/);
  await assert.rejects(() => harness.performAction('discover', { companyId: C }, { actor: null, companyId: C }), /Only board members/);
});
