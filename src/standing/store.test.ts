import assert from 'node:assert/strict';
import test from 'node:test';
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
