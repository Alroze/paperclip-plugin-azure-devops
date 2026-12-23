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

// ALR-255: the CI trigger approval goes through the shared two-phase step, so its card, claim and recovery rules must hold here too.
const issue = () => [...h!.issues.values()].find((i) => i.identifier === 'ENG-307')!;
const status = async (id: string) => (await h!.pg.query<{ status: string }>(`SELECT status FROM ${NS}.action WHERE id=$1`, [id]))[0]!.status;
const actionCount = async () => (await h!.pg.query(`SELECT 1 FROM ${NS}.action`)).length;
/** Replaces the first write that moves the action to `to`. */
function onStatusWrite(id: string, to: string, replace: (write: () => Promise<unknown>) => Promise<unknown>): () => void {
  const db = h!.host.db as any; const original = db.execute; let armed = true;
  db.execute = async (sql: string, params?: unknown[]) => {
    const write = () => original.call(db, sql, params);
    if (armed && /UPDATE .*action SET status/.test(sql) && params?.[1] === id && params?.[2] === to) { armed = false; return replace(write); }
    return write();
  };
  return () => { db.execute = original; };
}
async function acceptedCi() {
  const proposal = await call({ pipelineId: 135, enableYamlCi: true });
  assert.equal(data(proposal)?.status, 'awaiting_confirmation', JSON.stringify(proposal)); accept(data(proposal).interactionId);
  return data(proposal).actionId as string;
}

ok('ALR-255: YAML CI is never proposed on an unreadable task, also with disable; a plain disable needs no card and still works there', async () => {
  issue().isPrivate = true;
  for (const args of [{ enableYamlCi: true }, { enableYamlCi: true, queueStatus: 'disabled' }]) assert.equal((await call({ pipelineId: 135, ...args })).error, 'task_unreadable');
  assert.equal(h!.interactions.size, 0); assert.equal(await actionCount(), 0); assert.equal(puts().length, 0);
  assert.equal((await call({ pipelineId: 135, queueStatus: 'disabled' })).error, undefined); assert.equal(puts().length, 1);
});

ok('ALR-255: an accepted YAML CI card that cannot be read keeps the approval, and a claim that fails sends nothing; then it is written once', async () => {
  const id = await acceptedCi();
  issue().isPrivate = true; assert.equal(await settleApprovedActions(svc, run), 0); assert.equal((await call({ actionId: id })).error, 'task_unreadable'); issue().isPrivate = false;
  const mend = onStatusWrite(id, 'applying', async (write) => { await write(); throw new Error('injected'); });
  try { assert.equal((await call({ actionId: id })).error, 'apply_not_started'); } finally { mend(); }
  assert.equal(await status(id), 'approved'); assert.equal(puts().length, 0);
  assert.equal(await settleApprovedActions(svc, run), 1); assert.equal(await settleApprovedActions(svc, run), 0);
  assert.equal(await status(id), 'applied'); assert.equal(puts().length, 1); assert.deepEqual(fake.definitions.get(135)!.triggers, [CI]);
});

ok('ALR-255: a YAML CI apply that outlives its approval is reused by a new proposal and writes once', async () => {
  const id = await acceptedCi(); const t0 = h!.now.t;
  let release!: () => void; let reached!: () => void; const blocked = new Promise<void>((r) => { release = r; }); const claimed = new Promise<void>((r) => { reached = r; });
  const mend = onStatusWrite(id, 'applying', async (write) => { const out = await write(); reached(); await blocked; return out; });
  try {
    const first = call({ actionId: id }); await claimed;
    h!.now.t = t0 + 25 * 3600_000; await settleApprovedActions(svc, run);
    const again = await call({ pipelineId: 135, enableYamlCi: true }); assert.deepEqual([data(again)?.actionId, data(again)?.status], [id, 'applying'], JSON.stringify(again));
    release(); assert.equal((await first).error, undefined);
    assert.equal(await status(id), 'applied'); assert.equal(await actionCount(), 1); assert.equal(puts().length, 1);
  } finally { release(); mend(); h!.now.t = t0; }
});

ok('ALR-255: a YAML CI apply whose worker stopped ends as outcome unknown and is not written again', async () => {
  const id = await acceptedCi(); const t0 = h!.now.t;
  await h!.pg.execute(`UPDATE ${NS}.action SET status='applying', result=$2::jsonb WHERE id=$1`, [id, JSON.stringify({ claim: 'a-stopped-worker', claimedAt: new Date(t0).toISOString() })]);
  try {
    h!.now.t = t0 + 14 * 60_000; await settleApprovedActions(svc, run); assert.equal(await status(id), 'applying');
    h!.now.t = t0 + 16 * 60_000; await settleApprovedActions(svc, run); assert.equal(await status(id), 'failed');
    assert.equal((await call({ actionId: id })).error, 'outcome_unknown'); assert.equal(puts().length, 0);
    assert.equal(issue().comments.filter((c) => /outcome is unknown/.test(c)).length, 1);
    const next = await call({ pipelineId: 135, enableYamlCi: true });
    assert.match(h!.interactions.get(data(next).interactionId)!.prompt, /Enable YAML CI:.*earlier attempt was interrupted/s);
  } finally { h!.now.t = t0; }
});

ok('ALR-255: a YAML CI write that could not be recorded is not repeated by a new approval', async () => {
  const id = await acceptedCi(); const mend = onStatusWrite(id, 'applied', async () => { throw new Error('injected'); });
  let r; try { r = await call({ actionId: id }); } finally { mend(); }
  assert.equal(r.error, 'outcome_unrecorded'); assert.match(String(r.content), /was updated.*Check Azure DevOps before/s); assert.equal(puts().length, 1);
  // The write moved the revision, so this is a new request with its own card; it finds the trigger present and writes nothing.
  const next = await acceptedCi(); assert.notEqual(next, id);
  assert.equal(data(await call({ actionId: next })).ciTrigger, 'already_yaml_owned');
  assert.equal(puts().length, 1); assert.deepEqual(fake.definitions.get(135)!.triggers, [CI]);
});
