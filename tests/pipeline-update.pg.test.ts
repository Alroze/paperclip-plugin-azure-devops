import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeAdo } from './fake-ado.ts';
import { addIssue, baseConfig, COMPANY, makeHarness, OPERATOR_AGENT, type Harness } from './test-host.ts';
import { parseConfig } from '../src/config.ts';
import { NS } from '../src/namespace.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner, settleApprovedActions } from '../src/tools/index.ts';
import { hashArgs } from '../src/tools/gate.ts';

const TOOL = 'ado_pipeline_update';
const CI = { triggerType: 'continuousIntegration', settingsSourceType: 2 };
let fake: FakeAdo; let h: Harness | null; let svc: Service; let run: ReturnType<typeof makeToolRunner>;
let sequence = 0;
const call = (args: Record<string, unknown>) => run(TOOL, args, { agentId: OPERATOR_AGENT, companyId: COMPANY, runId: `d0000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}` });
const data = (result: { data?: unknown }) => result.data as Record<string, any>;
const puts = () => fake.calls.filter((entry) => entry.method === 'PUT' && /build\/definitions\/135$/.test(entry.path));
const definition = (triggers: Record<string, unknown>[] = []) => ({ id: 135, revision: 3, name: 'CI', queueStatus: 'enabled', triggers, process: { type: 2, yamlFilename: 'azure-pipelines.yml' }, queue: { id: 1, name: 'Default' }, variables: { KEEP: { value: 'unchanged' } }, repository: { id: 'r1', defaultBranch: 'refs/heads/main' } });
const accept = (id: string) => { const card = h!.interactions.get(id)!; card.status = 'resolved'; card.outcome = 'accepted'; card.resolvedByUserId = 'test-human'; };
const ok = (name: string, fn: () => Promise<void>) => test(name, async (context) => { if (!h) return context.skip('embedded Postgres not available'); await fn(); });

test.before(async () => {
  fake = await new FakeAdo().start(); h = await makeHarness(fake);
  if (h) { svc = new Service(h.host); run = makeToolRunner(svc, async () => 'Agent'); }
});
test.after(async () => { await h?.stop(); await fake.stop(); });
test.beforeEach(async () => {
  if (!h) return;
  fake.calls.length = 0; fake.extra = null; fake.failures.length = 0; fake.definitions.clear(); fake.definitions.set(135, definition());
  h.issues.clear(); h.interactions.clear();
  addIssue(h, 'ENG-307', { assigneeAgentId: OPERATOR_AGENT });
  h.configs.set(COMPANY, parseConfig(baseConfig(fake, { pipelines: { allowCreate: true, allowedQueueIds: [1, 7] } })));
  await h.pg.execute(`DELETE FROM ${NS}.action WHERE company_id=$1`, [COMPANY]);
});

ok('empty triggers: approval binds the flag, actionId uses stored args, exact minimal entry is read back', async () => {
  const proposal = await call({ pipelineId: 135, enableYamlCi: true });
  assert.equal(proposal.error, undefined, JSON.stringify(proposal));
  assert.equal(data(proposal).status, 'awaiting_confirmation');
  assert.equal(puts().length, 0);
  const card = h!.interactions.get(data(proposal).interactionId)!;
  assert.match(card.prompt, /pushes will start this pipeline.*YAML allows/i);
  assert.match(card.prompt, /not only main/i);
  const row = (await h!.pg.query<{ args_redacted: Record<string, unknown>; args_hash: string }>(`SELECT args_redacted,args_hash FROM ${NS}.action WHERE id=$1`, [data(proposal).actionId]))[0]!;
  assert.equal(row.args_redacted.enableYamlCi, true);
  const { project, reason, ...approved } = row.args_redacted;
  assert.equal(row.args_hash, hashArgs(approved));
  assert.notEqual(row.args_hash, hashArgs({ ...approved, enableYamlCi: false }));
  assert.equal(data(await call({ actionId: data(proposal).actionId })).status, 'awaiting_confirmation');
  assert.equal(puts().length, 0);
  accept(data(proposal).interactionId);
  const result = await call({ actionId: data(proposal).actionId, enableYamlCi: false, queueStatus: 'disabled' });
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.equal(data(result).ciTrigger, 'added'); assert.equal(data(result).ciTriggerKept, true);
  assert.deepEqual(puts()[0]!.body, { ...definition(), triggers: [CI] });
});

ok('preserves all other fields and trigger entries while applying other approved changes', async () => {
  const other = { triggerType: 'schedule', schedules: [{ daysToBuild: 31 }] };
  fake.definitions.set(135, definition([other]));
  const proposal = await call({ pipelineId: 135, enableYamlCi: true, queueStatus: 'enabled', yamlPath: '/new.yml', queueId: 7 });
  accept(data(proposal).interactionId); assert.equal(await settleApprovedActions(svc, run), 1);
  assert.deepEqual(puts()[0]!.body, { ...definition([other, CI]), process: { type: 2, yamlFilename: 'new.yml' }, queue: { id: 7, name: 'Default' } });
});

for (const triggerType of ['continuousIntegration', 2, '2']) for (const settingsSourceType of [2, '2']) {
  ok(`existing YAML-owned CI is unchanged (${triggerType}, ${typeof settingsSourceType})`, async () => {
    const existing = { triggerType, settingsSourceType, branchFilters: ['+refs/heads/keep'], batchChanges: true };
    fake.definitions.set(135, definition([existing]));
    const proposal = await call({ pipelineId: 135, enableYamlCi: true });
    accept(data(proposal).interactionId);
    const result = await call({ actionId: data(proposal).actionId });
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(data(result).ciTrigger, 'already_yaml_owned'); assert.equal(data(result).ciTriggerKept, true);
    assert.equal(puts().length, 0); assert.deepEqual(fake.definitions.get(135), definition([existing]));
  });
}

for (const trigger of [{ triggerType: 'continuousIntegration', settingsSourceType: 1 }, { triggerType: 2, settingsSourceType: '1' }, { triggerType: '2' }]) {
  for (const queueStatus of [undefined, 'disabled']) ok(`refuses overriding CI before proposing, including mixed requests (${JSON.stringify(trigger)}, ${queueStatus})`, async () => {
    fake.definitions.set(135, definition([trigger]));
    const result = await call({ pipelineId: 135, enableYamlCi: true, ...(queueStatus ? { queueStatus } : {}) });
    assert.equal(result.error, 'ci_override'); assert.match(result.content!, /overrides.*YAML/i);
    assert.equal(puts().length, 0); assert.equal(h!.interactions.size, 0);
  });
}

for (const queueStatus of ['disabled', 'paused']) ok(`${queueStatus} plus CI always requires approval`, async () => {
  const proposal = await call({ pipelineId: 135, enableYamlCi: true, queueStatus });
  assert.equal(data(proposal).status, 'awaiting_confirmation'); assert.equal(puts().length, 0);
  accept(data(proposal).interactionId); await settleApprovedActions(svc, run);
  assert.equal(puts().length, 1); assert.equal((puts()[0]!.body as any).queueStatus, queueStatus);
});

for (const applyRead of [1, 2]) ok(`revision change at read ${applyRead} blocks the approved write`, async () => {
  const proposal = await call({ pipelineId: 135, enableYamlCi: true });
  let reads = 0;
  fake.extra = (method, path) => method === 'GET' && /build\/definitions\/135$/.test(path) && ++reads >= applyRead
    ? { status: 200, body: { ...definition(), revision: 4 } } : undefined;
  accept(data(proposal).interactionId);
  assert.equal((await call({ actionId: data(proposal).actionId })).error, 'state_changed'); assert.equal(puts().length, 0);
});

ok('existing YAML CI permits other changes without changing its trigger', async () => {
  const existing = { triggerType: 2, settingsSourceType: '2', branchFilters: [], batchChanges: false };
  fake.definitions.set(135, definition([existing]));
  const proposal = await call({ pipelineId: 135, enableYamlCi: true, queueStatus: 'paused' });
  accept(data(proposal).interactionId);
  const result = await call({ actionId: data(proposal).actionId });
  assert.equal(result.error, undefined, JSON.stringify(result)); assert.equal(data(result).ciTrigger, 'already_yaml_owned');
  assert.deepEqual(puts()[0]!.body, { ...definition([existing]), queueStatus: 'paused' });
});

ok('an action proposed without CI cannot gain it through replacement follow-up arguments', async () => {
  const proposal = await call({ pipelineId: 135, queueStatus: 'enabled' });
  accept(data(proposal).interactionId);
  const result = await call({ actionId: data(proposal).actionId, enableYamlCi: true });
  assert.equal(result.error, undefined, JSON.stringify(result)); assert.equal(data(result).ciTrigger, undefined);
  assert.deepEqual((puts()[0]!.body as any).triggers, []);
});

for (const applyRead of [1, 2]) ok(`override appearing at recheck/apply read ${applyRead} refuses the entire mixed request`, async () => {
  const proposal = await call({ pipelineId: 135, enableYamlCi: true, queueStatus: 'disabled' });
  let reads = 0;
  fake.extra = (method, path) => method === 'GET' && /build\/definitions\/135$/.test(path) && ++reads >= applyRead
    ? { status: 200, body: definition([{ triggerType: 'continuousIntegration' }]) } : undefined;
  accept(data(proposal).interactionId);
  assert.equal((await call({ actionId: data(proposal).actionId })).error, 'ci_override'); assert.equal(puts().length, 0);
});

for (const mode of ['dropped', 'failed']) ok(`read-back honestly reports ${mode}`, async () => {
  const proposal = await call({ pipelineId: 135, enableYamlCi: true });
  fake.extra = (method, path) => method === 'GET' && /build\/definitions\/135$/.test(path) && puts().length > 0
    ? { status: mode === 'failed' ? 403 : 200, body: definition() } : undefined;
  accept(data(proposal).interactionId);
  const result = await call({ actionId: data(proposal).actionId });
  assert.equal(result.error, undefined, JSON.stringify(result)); assert.equal(puts().length, 1);
  assert.equal(data(result).ciTrigger, 'add_requested');
  assert.equal(data(result).ciTriggerKept, mode === 'failed' ? null : false);
  assert.match(result.content!, mode === 'failed' ? /could not verify/i : /not kept/i);
});

ok('false never removes a trigger and malformed boolean inputs are refused', async () => {
  for (const enableYamlCi of ['true', 1, {}, null]) assert.equal((await call({ pipelineId: 135, enableYamlCi, queueStatus: 'disabled' })).error, 'bad_request');
  assert.equal(puts().length, 0);
  fake.definitions.set(135, definition([CI]));
  const result = await call({ pipelineId: 135, enableYamlCi: false, queueStatus: 'disabled' });
  assert.equal(result.error, undefined, JSON.stringify(result)); assert.deepEqual((puts()[0]!.body as any).triggers, [CI]);
});
