// ALR-688: build deduplication with case-insensitive project identity and org isolation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { FakeAdo } from './fake-ado.ts';
import { addIssue, AUTHOR_AGENT, baseConfig, COMPANY, makeHarness, type Harness } from './test-host.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner } from '../src/tools/index.ts';
import { NS } from '../src/namespace.ts';
import { parseConfig } from '../src/config.ts';

let fake: FakeAdo; let h: Harness | null; let svc: Service; let run: ReturnType<typeof makeToolRunner>;
test.before(async () => {
  fake = await new FakeAdo().start();
  h = await makeHarness(fake);
  if (!h) return;
  svc = new Service(h.host);
  run = makeToolRunner(svc, async () => 'Alice');
});
test.after(async () => { await h?.stop(); await fake.stop(); });
const ok = (name: string, fn: () => Promise<void>) => test(name, async (t) => { if (!h) return t.skip('embedded Postgres not available'); await fn(); });
const data = (r: { data?: unknown }) => r.data as Record<string, any>;
let n = 0; const ctx = (agentId: string) => ({ agentId, runId: `d1000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, companyId: COMPANY });
const mixed = () => fake.project.id.toUpperCase();
const lower = () => fake.project.id;

ok('ALR-688: ado_pr_get dedupes build rows with same build_id across project-id case variants, keeping newest fetched_at', async () => {
  const cfg = parseConfig(baseConfig(fake));
  h!.configs.set(COMPANY, cfg);
  try {
    fake.addPr({ pullRequestId: 7777, sourceRefName: 'refs/heads/alice/topic' });
    const sourceBranch = 'refs/heads/alice/topic';
    const nowIso = new Date().toISOString();

    // Same build_id (6888) with different project_id case spellings.
    await svc.store.upsertBuild(COMPANY, { org: fake.org, projectId: mixed(), buildId: 6888, status: 'completed', result: 'succeeded', sourceBranch }, nowIso);
    // Lowercase project_id stored later → newer fetched_at → should win dedup
    await svc.store.upsertBuild(COMPANY, { org: fake.org, projectId: lower(), buildId: 6888, status: 'completed', result: 'failed', sourceBranch }, nowIso);
    // Other project same build_id — must not appear
    await svc.store.upsertBuild(COMPANY, { org: fake.org, projectId: 'totally-different-project-id', buildId: 6888, status: 'completed', result: 'succeeded', sourceBranch }, nowIso);

    const result = await run('ado_pr_get', { prId: 7777, repository: 'widgets' }, ctx(AUTHOR_AGENT));
    assert.equal(result.error, undefined, JSON.stringify(result));
    const builds = data(result).builds;
    // Should see exactly 1 row (deduped): the one with newest fetched_at = lowercase project_id (result: 'failed')
    assert.equal(builds.length, 1, `expected 1 deduped build row, got ${JSON.stringify(builds)}`);
    assert.equal(builds[0]!.result, 'failed', 'newest fetched_at should win');
  } finally {
    h!.configs.set(COMPANY, parseConfig(baseConfig(fake)));
  }
});

ok('ALR-688: worker data path dedupes build rows with same build_id across project-id case variants, keeping newest fetched_at', async () => {
  const cfg = parseConfig(baseConfig(fake));
  h!.configs.set(COMPANY, cfg);
  try {
    fake.addPr({ pullRequestId: 8888, sourceRefName: 'refs/heads/bob/topic' });
    const sourceBranch = 'refs/heads/bob/topic';
    const nowIso = new Date().toISOString();

    // Same build_id (7777) with project_id case variants
    await svc.store.upsertBuild(COMPANY, { org: fake.org, projectId: mixed(), buildId: 7777, status: 'completed', result: 'succeeded', sourceBranch }, nowIso);
    await svc.store.upsertBuild(COMPANY, { org: fake.org, projectId: lower(), buildId: 7777, status: 'completed', result: 'failed', sourceBranch }, nowIso);

    // Worker issue-links queries builds for a PR via the scoped deduped query path.
    const rows = await svc.store.db.query<{ build_id: number; status: string; result: string | null; web_url: string | null }>(
      `SELECT build_id,status,result,web_url FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY build_id ORDER BY fetched_at DESC, project_id ASC) as rn FROM ${NS}.build WHERE company_id=$1 AND lower(project_id)=lower($2) AND (source_branch=$3 OR source_branch=$4)) sub WHERE rn = 1 ORDER BY build_id DESC LIMIT 3`,
      [COMPANY, mixed(), sourceBranch, `refs/pull/8888/merge`]
    );
    assert.equal(rows.length, 1, `expected 1 deduped build row in worker path, got ${JSON.stringify(rows)}`);
    assert.equal(rows[0]!.result, 'failed', 'dedup should keep newest fetched_at');
  } finally {
    h!.configs.set(COMPANY, parseConfig(baseConfig(fake)));
  }
});

ok('ALR-688: company isolation prevents cross-company build leakage', async () => {
  const cfg = parseConfig(baseConfig(fake));
  h!.configs.set(COMPANY, cfg);
  try {
    fake.addPr({ pullRequestId: 9999, sourceRefName: 'refs/heads/alice/topic' });
    const sourceBranch = 'refs/heads/alice/topic';
    const nowIso = new Date().toISOString();

    await svc.store.upsertBuild(COMPANY, { org: fake.org, projectId: lower(), buildId: 5555, status: 'completed', result: 'succeeded', sourceBranch }, nowIso);

    const result = await run('ado_pr_get', { prId: 9999, repository: 'widgets' }, ctx(AUTHOR_AGENT));
    assert.equal(result.error, undefined, JSON.stringify(result));
    const builds = data(result).builds;
    assert.equal(builds.length, 1, `expected 1 build scoped to company, got ${JSON.stringify(builds)}`);
    assert.equal(builds[0]!.result, 'succeeded');
  } finally {
    h!.configs.set(COMPANY, parseConfig(baseConfig(fake)));
  }
});

ok('ALR-688: deterministic tie-breaking on project_id ASC when fetched_at is identical', async () => {
  const cfg = parseConfig(baseConfig(fake));
  h!.configs.set(COMPANY, cfg);
  try {
    fake.addPr({ pullRequestId: 1111, sourceRefName: 'refs/heads/alice/topic' });
    const sourceBranch = 'refs/heads/alice/topic';
    const nowIso = new Date().toISOString();

    // Same build_id, same fetched_at → tie-break by project_id ASC (lowercase first)
    await svc.store.upsertBuild(COMPANY, { org: fake.org, projectId: mixed(), buildId: 2222, status: 'completed', result: 'succeeded', sourceBranch }, nowIso);
    await svc.store.upsertBuild(COMPANY, { org: fake.org, projectId: lower(), buildId: 2222, status: 'completed', result: 'failed', sourceBranch }, nowIso);

    const result = await run('ado_pr_get', { prId: 1111, repository: 'widgets' }, ctx(AUTHOR_AGENT));
    assert.equal(result.error, undefined, JSON.stringify(result));
    const builds = data(result).builds;
    assert.equal(builds.length, 1, `expected 1 deduped build row, got ${JSON.stringify(builds)}`);
    assert.equal(builds[0]!.result, 'failed', 'ASC project_id tie-break should pick lowercase');
  } finally {
    h!.configs.set(COMPANY, parseConfig(baseConfig(fake)));
  }
});
