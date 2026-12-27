import assert from 'node:assert/strict';
import test from 'node:test';
import { AUTHOR_ID, COMMIT, PROJECT, PROPOSER, U, rawConfig } from '../../tests/bundle-helpers.ts';
import { FakeAdo } from '../../tests/fake-ado.ts';
import { COMPANY, addIssue, makeHarness } from '../../tests/test-host.ts';
import { parseConfig } from '../config.ts';
import { NS } from '../namespace.ts';
import { Service } from '../service.ts';
import { makeToolRunner } from '../tools/index.ts';
import { standingHooks } from './engine.ts';
import { StandingStore, type DispatchRow } from './store.ts';

const at = '2026-01-02T12:00:00.000Z';
const expiresAt = '2026-01-03T00:00:00.000Z';
const dispatch: DispatchRow = {
  companyId: '00000000-0000-4000-8000-000000000001', policyId: 'synthetic', revision: 2, configHash: 'a'.repeat(64), configGeneration: 3,
  day: '2026-01-02', initiatorAgentId: '00000000-0000-4000-8000-000000000002', issueId: null,
  actionId: '00000000-0000-4000-8000-000000000003', pipelineId: 10, buildId: null, expiresAt, nowIso: at,
  scope: {
    policyId: 'synthetic', grantRef: 'synthetic', grantIssueId: '00000000-0000-4000-8000-000000000004', org: 'synthetic',
    projectId: '00000000-0000-4000-8000-000000000005', projectName: 'synthetic', buildPipelineId: 10, deployPipelineId: 11,
    branch: 'refs/heads/main', environment: 'synthetic', environmentId: 12, imageRepository: 'example.invalid/synthetic',
    maxCommitsBehind: 0, maxRunsPerDay: 1, proposerAgentIds: [], approverUserIds: [], notBefore: '2026-01-01T00:00:00.000Z', expiresAt,
  },
};

test('only the dispatch write locks the generation; the fresh read checks the same authority', async () => {
  const normalize = (sql: string, params: unknown[] = []) => sql.replace(/\$(\d+)/g, (_, index) => JSON.stringify(params[Number(index) - 1]));
  let written = '';
  let read = '';
  const store = new StandingStore({
    execute: async (sql, params) => { written = normalize(sql, params); return { rowCount: 1 }; },
    query: async (sql, params) => { read = normalize(sql, params); return []; },
  });
  assert.equal(await store.recordDispatch(dispatch), true);
  assert.match(written, /'queue_started'/);
  assert.match(written, /FOR SHARE/);
  assert.match(written, /RETURNING 1$/);
  assert.equal(await store.authorityHolds(dispatch, at), false);
  const where = written.slice(written.indexOf('WHERE EXISTS '));
  assert.equal(read, `SELECT 1 AS ok ${where.replace(' FOR SHARE', '').replace(/ RETURNING 1$/, '')}`);
});

test('dispatch requires exactly one row', async () => {
  let rowCount = 0;
  const store = new StandingStore({ execute: async () => ({ rowCount }), query: async () => [] });
  assert.equal(await store.recordDispatch(dispatch), false);
  rowCount = 2;
  await assert.rejects(store.recordDispatch(dispatch), /unexpected dispatch row count/);
});

for (const [scenario, error, status, posts, freshRows, evidence, retained] of [
  ['authorized', undefined, 'applied', 1, [1], 1, false],
  ['negative fresh read', 'authority_changed', 'failed', 0, [0], 1, false],
  ['stale since before INSERT', 'authority_stale', 'failed', 0, [1], 1, false],
  ['lost committed INSERT reply', 'evidence_write_failed', 'failed', 0, [], 1, false],
  ['refusal cleanup failure', 'authority_changed', 'failed', 0, [0], 1, true],
  ['foreign-company tool call', 'action_not_found', 'approved', 0, [], 0, true],
] as const) test(`standing send guard: ${scenario}`, async context => {
  const fake = await new FakeAdo().start();
  context.after(() => fake.stop());
  const harness = await makeHarness(fake);
  assert.ok(harness, 'embedded PostgreSQL required for send guard checks');
  context.after(() => harness.stop());
  const { host, pg } = harness;
  const day = new Date().toISOString().slice(0, 10);
  harness.now.t = Date.parse(`${day}T12:00:00Z`);
  const grantId = U(900);
  const raw = rawConfig() as Record<string, any>;
  raw.roles.operatorAgentIds = [PROPOSER, U(11)];
  raw.projects[0].name = 'alroze-technologies';
  raw.platformAdmin.deployApproval.standingApproval = {
    enabled: true, policyId: 'synthetic', grantRef: 'synthetic', grantIssueId: grantId, projectId: PROJECT,
    buildPipelineId: 140, deployPipelineId: 138, environment: 'kippiowl-staging', environmentId: 7,
    proposerAgentIds: [PROPOSER], approverUserIds: ['user-1'], maxCommitsBehind: 5, maxRunsPerDay: 5,
    notBefore: new Date(harness.now.t - 86400_000).toISOString(), expiresAt: new Date(harness.now.t + 86400_000).toISOString(),
  };
  const cfg = parseConfig(raw);
  const foreign = U(901);
  harness.configs.set(COMPANY, cfg);
  harness.configs.set(foreign, cfg);
  context.mock.method(standingHooks, 'port', () => ({
    authorId: async () => AUTHOR_ID, mainState: async () => ({ contains: true, behind: 0 }), pipelineRevision: async () => 3,
    run: async () => null, provenance: async () => null, preview: async () => null, environmentId: async () => null,
  }));
  const issue = addIssue(harness, 'SYNTHETIC-1', { status: 'in_progress', assigneeAgentId: PROPOSER });
  addIssue(harness, 'SYNTHETIC-2', { id: grantId, status: 'todo', assigneeAgentId: null });
  const tool = makeToolRunner(new Service(host), async () => 'Agent');
  const run = { companyId: COMPANY, agentId: PROPOSER, runId: U(902) };
  const propose = () => tool('ado_pipeline_run_create', { issueId: issue.id, reason: 'synthetic', pipelineId: 140, branch: 'main', commit: COMMIT }, run);
  await propose();
  const card = [...harness.interactions.values()].find(item => /Activate standing approval/.test(item.prompt));
  assert.ok(card);
  Object.assign(card, { status: 'answered', outcome: 'accepted', resolvedByUserId: 'user-1', resolvedByAgentId: null });
  const approved = await propose();
  assert.ok(approved.data && typeof approved.data === 'object' && 'status' in approved.data && 'actionId' in approved.data, JSON.stringify(approved));
  assert.equal(approved.data.status, 'approved');
  const { actionId } = approved.data;
  assert.equal(typeof actionId, 'string');

  let monotonic = 0;
  context.mock.method(performance, 'now', () => monotonic);
  const { execute, query } = host.db;
  const locking = /\bFOR\s+(?:UPDATE|SHARE|NO\s+KEY\s+UPDATE|KEY\s+SHARE)\b/i;
  const lockingQueries: string[] = [];
  const dispatches: string[] = [];
  const authorityRows: number[] = [];
  let cleanupFailures = 0;
  host.db.query = async <Row>(sql: string, params?: unknown[]) => {
    if (locking.test(sql)) {
      lockingQueries.push(sql);
      throw new Error('synthetic read rejects row locks');
    }
    const rows = await query<Row>(sql, params);
    if (sql.startsWith('SELECT 1 AS ok WHERE')) authorityRows.push(rows.length);
    return rows;
  };
  host.db.execute = async (sql, params) => {
    if (scenario === 'refusal cleanup failure' && sql.startsWith(`INSERT INTO ${NS}.standing_policy_match`) && params?.[12] === 'refused') {
      cleanupFailures++;
      throw new Error('synthetic refusal row write failure');
    }
    const result = await execute(sql, params);
    if (!sql.includes("'queue_started'")) return result;
    dispatches.push(sql);
    if (scenario === 'negative fresh read' || scenario === 'refusal cleanup failure') await pg.execute(`UPDATE ${NS}.standing_policy_generation SET generation=generation+1 WHERE company_id=$1`, [COMPANY]);
    if (scenario === 'stale since before INSERT') monotonic += 2001;
    if (scenario === 'lost committed INSERT reply') throw new Error('synthetic reply lost after commit');
    return result;
  };

  const outcome = await tool('ado_pipeline_run_create', { actionId, companyId: COMPANY }, { ...run, companyId: scenario === 'foreign-company tool call' ? foreign : COMPANY });
  assert.deepEqual(lockingQueries, [], 'apply must not request row locks via db.query');
  assert.equal(fake.calls.filter(call => call.method === 'POST' && /\/pipelines\/\d+\/runs$/.test(call.path)).length, posts);
  assert.equal(outcome.error, error, JSON.stringify(outcome));
  assert.equal(dispatches.length, evidence);
  for (const sql of dispatches) assert.match(sql, /WHERE EXISTS .*FOR SHARE/s);
  assert.deepEqual(authorityRows, freshRows);
  assert.equal(cleanupFailures, Number(scenario === 'refusal cleanup failure'));
  assert.deepEqual(await pg.query(`SELECT status FROM ${NS}.action WHERE id=$1`, [actionId]), [{ status }]);
  const matches = await pg.query<{ outcome: string; refusal_code: string }>(`SELECT outcome,refusal_code FROM ${NS}.standing_policy_match WHERE action_id=$1`, [actionId]);
  assert.equal(matches.filter(row => row.refusal_code === 'queue_started').length, evidence);
  assert.deepEqual(matches.filter(row => row.outcome === 'refused').map(row => row.refusal_code), status === 'failed' && !retained ? [error] : []);
  assert.deepEqual(await pg.query(`SELECT state FROM ${NS}.standing_policy_lease WHERE action_id=$1`, [actionId]), retained ? [{ state: status === 'approved' ? 'approved' : 'applying' }] : []);
});
