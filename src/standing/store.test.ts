import assert from 'node:assert/strict';
import test from 'node:test';
import { AUTHOR_ID, COMMIT, PROJECT, PROPOSER, U, rawConfig } from '../../tests/bundle-helpers.ts';
import { FakeAdo } from '../../tests/fake-ado.ts';
import { COMPANY, addIssue, makeHarness } from '../../tests/test-host.ts';
import { parseConfig } from '../config.ts';
import { NS } from '../namespace.ts';
import { Service } from '../service.ts';
import { makeToolRunner, settleApprovedActions } from '../tools/index.ts';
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

for (const [label, rows] of Object.entries({ null: [null], missing: [{}], zero: [{ ok: 0 }], string: [{ ok: '1' }], multiple: [{ ok: 1 }, { ok: 1 }], valid: [{ ok: 1 }] })) {
  test(`fresh authority result: ${label}`, async () => {
    const store = new StandingStore({ execute: async () => ({ rowCount: 0 }), query: async <Row>() => rows as Row[] });
    assert.equal(await store.authorityHolds(dispatch, at), label === 'valid');
  });
}

for (const [scenario, error, status, posts, freshRows, evidence, retained] of [
  ['authorized', undefined, 'applied', 1, [1], 1, false],
  ['negative fresh read', 'authority_changed', 'failed', 0, [0], 1, false],
  ['superseded after INSERT', 'authority_changed', 'failed', 0, [0], 1, false],
  ['expiry before fresh reply', 'authority_changed', 'failed', 0, [1], 1, false],
  ['UTC rollover before fresh reply', 'authority_changed', 'failed', 0, [1], 1, false],
  ['exact expiry margin', 'authority_changed', 'failed', 0, [1], 1, false],
  ['exact UTC margin', 'authority_changed', 'failed', 0, [1], 1, false],
  ['stale since before INSERT', 'authority_stale', 'failed', 0, [1], 1, false],
  ['INSERT error', 'evidence_write_failed', 'failed', 0, [], 0, false],
  ['zero-row INSERT and failed policy reread', 'authority_unreadable', 'failed', 0, [], 0, false],
  ['read error', 'authority_unreadable', 'failed', 0, [], 1, false],
  ['lost committed INSERT reply', 'evidence_write_failed', 'failed', 0, [], 1, false],
  ['refusal action update throws', 'authority_changed', 'applying', 0, [0], 1, true],
  ['refusal notice effect write throws', 'authority_changed', 'applying', 0, [0], 1, true],
  ['refusal notice effect key exists', 'authority_changed', 'applying', 0, [0], 1, true],
  ['refusal notice host comment rejects', 'authority_changed', 'applying', 0, [0], 1, true],
  ['refusal evidence write throws', 'authority_changed', 'failed', 0, [0], 1, true],
  ['refusal evidence write affects zero rows', 'authority_changed', 'failed', 0, [0], 1, true],
  ['already applying', 'action_applying', 'applying', 0, [], 0, true],
  ['foreign-company tool call', 'action_not_found', 'approved', 0, [], 0, true],
] as const) test(`standing send guard: ${scenario}`, async context => {
  const fake = await new FakeAdo().start();
  context.after(() => fake.stop());
  const harness = await makeHarness(fake);
  assert.ok(harness, 'embedded PostgreSQL required for send guard checks');
  context.after(() => harness.stop());
  const { host, pg } = harness;
  const day = new Date().toISOString().slice(0, 10);
  const endOfDay = Date.parse(`${day}T00:00:00Z`) + 86400_000;
  const marginBoundary = scenario === 'exact expiry margin' ? endOfDay - 1 : scenario === 'exact UTC margin' ? endOfDay : undefined;
  harness.now.t = marginBoundary === undefined ? Date.parse(`${day}T12:00:00Z`) : marginBoundary - 6_000;
  const grantId = U(900);
  const raw = rawConfig() as Record<string, any>;
  raw.roles.operatorAgentIds = [PROPOSER, U(11)];
  raw.projects[0].name = 'alroze-technologies';
  raw.platformAdmin.deployApproval.standingApproval = {
    enabled: true, policyId: 'synthetic', grantRef: 'synthetic', grantIssueId: grantId, projectId: PROJECT,
    buildPipelineId: 140, deployPipelineId: 138, environment: 'kippiowl-staging', environmentId: 7,
    proposerAgentIds: [PROPOSER], approverUserIds: ['user-1'], maxCommitsBehind: 5, maxRunsPerDay: 5,
    notBefore: new Date(harness.now.t - 86400_000).toISOString(), expiresAt: new Date(scenario === 'exact expiry margin' ? endOfDay - 1 : harness.now.t + 86400_000).toISOString(),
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
  const svc = new Service(host);
  const tool = makeToolRunner(svc, async () => 'Agent');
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
  const cleanup = scenario.startsWith('refusal ');
  const noticeFailure = scenario === 'refusal notice host comment rejects';
  const useSettle = cleanup || scenario === 'negative fresh read' || scenario === 'already applying';
  let refusalWrites = 0;
  let actionUpdates = 0;
  let policyRereads = 0;
  let noticeEffectWrites = 0;
  const refusalAudits: unknown[] = [];
  const noticeKey = `action:${actionId}:settled`;
  const log = context.mock.method(host.log, 'warn');
  const { comment } = host.issues;
  const postNotice = context.mock.method(host.issues, 'comment', async (companyId: string, issueId: string, text: string) => {
    if (noticeFailure) throw new Error('synthetic private comment detail');
    await comment(companyId, issueId, text);
  });
  host.db.query = async <Row>(sql: string, params?: unknown[]) => {
    if (locking.test(sql)) {
      lockingQueries.push(sql);
      throw new Error('synthetic read rejects row locks');
    }
    const freshRead = sql.startsWith('SELECT 1 AS ok WHERE');
    if (scenario === 'zero-row INSERT and failed policy reread' && dispatches.length && sql.includes(`FROM ${NS}.standing_policy_revision WHERE`)) {
      policyRereads++;
      throw new Error('synthetic policy reread error');
    }
    if (freshRead && scenario === 'read error') throw new Error('synthetic read error');
    const rows = await query<Row>(sql, params);
    if (freshRead) {
      authorityRows.push(rows.length);
      if (scenario === 'expiry before fresh reply') harness.now.t = Date.parse(raw.platformAdmin.deployApproval.standingApproval.expiresAt);
      if (scenario === 'UTC rollover before fresh reply') harness.now.t = Date.parse(`${day}T00:00:00Z`) + 86400_000;
      if (marginBoundary !== undefined) harness.now.t = marginBoundary - 5_000;
    }
    return rows;
  };
  host.db.execute = async (sql, params) => {
    if (sql.startsWith(`INSERT INTO ${NS}.effect `) && params?.[1] === noticeKey) {
      noticeEffectWrites++;
      if (scenario === 'refusal notice effect write throws') throw new Error('synthetic private SQL detail');
    }
    if (sql.startsWith(`INSERT INTO ${NS}.audit `) && String(params?.[8]).startsWith('standing:refused:')) refusalAudits.push(params?.[8]);
    if (sql.startsWith(`UPDATE ${NS}.action SET status='failed'`) && sql.includes("status='applying'")) {
      actionUpdates++;
      if (scenario === 'refusal action update throws' || scenario.startsWith('refusal notice ')) throw new Error('synthetic private SQL detail');
    }
    if (sql.startsWith(`INSERT INTO ${NS}.standing_policy_match`) && params?.[12] === 'refused') {
      refusalWrites++;
      if (scenario === 'refusal evidence write throws') throw new Error('synthetic private SQL detail');
      if (scenario === 'refusal evidence write affects zero rows') return { rowCount: 0 };
    }
    if (scenario === 'INSERT error' && sql.includes("'queue_started'")) throw new Error('synthetic INSERT error');
    if (scenario === 'zero-row INSERT and failed policy reread' && sql.includes("'queue_started'")) await pg.execute(`UPDATE ${NS}.standing_policy_generation SET generation=generation+1 WHERE company_id=$1`, [COMPANY]);
    const result = await execute(sql, params);
    if (!sql.includes("'queue_started'")) return result;
    dispatches.push(sql);
    if (scenario === 'zero-row INSERT and failed policy reread') assert.equal(result.rowCount, 0);
    if (scenario === 'negative fresh read' || cleanup) await pg.execute(`UPDATE ${NS}.standing_policy_generation SET generation=generation+1 WHERE company_id=$1`, [COMPANY]);
    if (scenario === 'superseded after INSERT') {
      const store = new StandingStore(host.db);
      const current = await store.latest(COMPANY, 'synthetic');
      assert.ok(current && current.configGeneration !== null);
      await store.append(COMPANY, current, { ...current, configGeneration: current.configGeneration, state: 'revoked' }, new Date(harness.now.t).toISOString());
    }
    if (scenario === 'stale since before INSERT') monotonic += 2001;
    if (scenario === 'lost committed INSERT reply') throw new Error('synthetic reply lost after commit');
    return result;
  };

  const comments = issue.comments.length;
  let outcome: Awaited<ReturnType<typeof tool>> | undefined;
  let settled: number | undefined;
  if (useSettle) {
    settled = await settleApprovedActions(svc, async (...args) => {
      if (scenario === 'already applying') {
        await pg.execute(`UPDATE ${NS}.action SET status='applying' WHERE id=$1`, [actionId]);
        await pg.execute(`UPDATE ${NS}.standing_policy_lease SET state='applying' WHERE action_id=$1`, [actionId]);
      }
      outcome = await tool(...args);
      if (scenario === 'refusal notice effect key exists') assert.equal(await svc.store.once(COMPANY, noticeKey, new Date(harness.now.t).toISOString()), true);
      return outcome;
    });
    assert.equal(await settleApprovedActions(svc, tool), 0);
  } else {
    outcome = await tool('ado_pipeline_run_create', { actionId, companyId: COMPANY }, { ...run, companyId: scenario === 'foreign-company tool call' ? foreign : COMPANY });
  }
  assert.deepEqual(lockingQueries, [], 'apply must not request row locks via db.query');
  assert.equal(fake.calls.filter(call => call.method === 'POST' && /\/pipelines\/\d+\/runs$/.test(call.path)).length, posts);
  assert.ok(outcome);
  assert.equal(outcome.error, error, JSON.stringify(outcome));
  assert.equal(dispatches.length, scenario === 'zero-row INSERT and failed policy reread' ? 1 : evidence);
  assert.equal(policyRereads, Number(scenario === 'zero-row INSERT and failed policy reread'));
  for (const sql of dispatches) assert.match(sql, /WHERE EXISTS .*FOR SHARE/s);
  assert.deepEqual(authorityRows, freshRows);
  assert.deepEqual(await pg.query(`SELECT status FROM ${NS}.action WHERE id=$1`, [actionId]), [{ status }]);
  const matches = await pg.query<{ outcome: string; refusal_code: string }>(`SELECT outcome,refusal_code FROM ${NS}.standing_policy_match WHERE action_id=$1`, [actionId]);
  assert.equal(matches.filter(row => row.refusal_code === 'queue_started').length, evidence);
  const refused = status === 'failed' || cleanup;
  assert.equal(actionUpdates, Number(refused));
  assert.deepEqual(refusalAudits, refused ? [`standing:refused:${error}`] : []);
  assert.deepEqual(await pg.query(`SELECT state FROM ${NS}.standing_policy_lease WHERE action_id=$1`, [actionId]), retained ? [{ state: status === 'approved' ? 'approved' : 'applying' }] : []);
  if (useSettle) {
    const notices = issue.comments.slice(comments);
    const expectedNotices = scenario === 'already applying' || noticeFailure ? 0 : 1;
    assert.deepEqual({ refusalWrites, settled, notices: notices.length }, { refusalWrites: Number(refused), settled: expectedNotices, notices: expectedNotices });
    assert.equal(postNotice.mock.callCount(), expectedNotices + Number(noticeFailure));
    if (postNotice.mock.callCount()) {
      const [companyId, issueId, text] = postNotice.mock.calls[0]!.arguments;
      assert.deepEqual([companyId, issueId], [COMPANY, issue.id]);
      assert.match(text, /not sent to Azure DevOps \(authority_changed\)/);
      assert.match(text, cleanup ? /lease was not confirmed released/ : /lease is released/);
      assert.doesNotMatch(text, /synthetic private/);
    }
    if (cleanup) assert.equal(noticeEffectWrites, Number(scenario === 'refusal notice effect key exists'));
    if (noticeFailure) assert.deepEqual(log.mock.calls.map(call => call.arguments), [['the notice for an ended action could not be posted', { action: actionId }]]);
  } else assert.equal(refusalWrites, Number(refused));
  assert.deepEqual(matches.filter(row => row.outcome === 'refused').map(row => row.refusal_code), refused && !scenario.startsWith('refusal evidence write') ? [error] : []);
});
