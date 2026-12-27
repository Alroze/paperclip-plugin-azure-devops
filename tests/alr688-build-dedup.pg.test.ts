// ALR-688: build deduplication with case-insensitive project identity and org isolation.
// Real PostgreSQL integration coverage through both production readers:
//   - ado_pr_get tool in src/tools/read.ts (run via makeToolRunner)
//   - worker issue-links data handler in src/worker.ts (via the SDK test harness)
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTestHarness } from '@paperclipai/plugin-sdk/testing';
import manifest from '../manifest.json' with { type: 'json' };
import { FakeAdo } from './fake-ado.ts';
import { AUTHOR_AGENT, baseConfig, COMPANY, makeHarness, type Harness } from './test-host.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner } from '../src/tools/index.ts';
import { NS } from '../src/namespace.ts';
import { parseConfig } from '../src/config.ts';
import plugin from '../src/worker.ts';

let fake: FakeAdo; let h: Harness | null; let svc: Service; let run: ReturnType<typeof makeToolRunner>;
let worker: ReturnType<typeof createTestHarness>;
test.before(async () => {
  fake = await new FakeAdo().start();
  h = await makeHarness(fake);
  if (!h) return;
  svc = new Service(h.host);
  run = makeToolRunner(svc, async () => 'Alice');
  worker = createTestHarness({ manifest: manifest as never });
  worker.ctx.config.get = async () => baseConfig(fake);
  Object.assign(worker.ctx.db, { namespace: NS, query: h.host.db.query, execute: h.host.db.execute });
  await plugin.definition.setup(worker.ctx);
});
test.after(async () => { await h?.stop(); await fake.stop(); });
const ok = (name: string, fn: () => Promise<void>) => test(name, async (t) => { if (!h) return t.skip('embedded Postgres not available'); await fn(); });
const data = (r: { data?: unknown }) => r.data as Record<string, any>;
let n = 0; const ctx = (agentId: string) => ({ agentId, runId: `d1000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, companyId: COMPANY });
const mixed = () => fake.project.id.toUpperCase();
const lower = () => fake.project.id;

async function upsertBuilds(rows: Array<{ buildId: number; projectId: string; org: string; sourceBranch: string; status: string; result?: string; fetchedAt: string }>) {
  for (const r of rows) await svc.store.upsertBuild(COMPANY, { org: r.org, projectId: r.projectId, buildId: r.buildId, status: r.status, result: r.result, sourceBranch: r.sourceBranch }, r.fetchedAt);
}

async function withConfig(fn: () => Promise<void>) {
  const cfg = parseConfig(baseConfig(fake));
  h!.configs.set(COMPANY, cfg);
  try { await fn(); } finally { h!.configs.set(COMPANY, parseConfig(baseConfig(fake))); }
}

// ---- ado_pr_get (src/tools/read.ts) ----

ok('ALR-688: ado_pr_get keeps one newest build row per logical build across project-id case variants', async () => {
  await withConfig(async () => {
    const prId = 16881;
    const sourceBranch = 'refs/heads/alice/dedup-control';
    fake.addPr({ pullRequestId: prId, sourceRefName: sourceBranch });
    const oldIso = new Date(Date.now() - 2000).toISOString();
    const newIso = new Date().toISOString();
    await upsertBuilds([
      { buildId: 6881, projectId: mixed(), org: fake.org, sourceBranch, status: 'inProgress', fetchedAt: oldIso },
      { buildId: 6881, projectId: lower(), org: fake.org, sourceBranch, status: 'completed', result: 'failed', fetchedAt: newIso },
    ]);
    const result = await run('ado_pr_get', { prId, repository: 'widgets' }, ctx(AUTHOR_AGENT));
    assert.equal(result.error, undefined, JSON.stringify(result));
    const builds = data(result).builds;
    assert.equal(builds.length, 1, `expected 1 deduped build row, got ${JSON.stringify(builds)}`);
    assert.equal(builds[0]!.buildId, 6881);
    assert.equal(builds[0]!.status, 'completed', 'newest build status should win');
    assert.equal(builds[0]!.result, 'failed', 'newest fetched_at should win dedup');
  });
});

ok('ALR-688: ado_pr_get excludes foreign project rows even when more recent', async () => {
  await withConfig(async () => {
    const prId = 16882;
    const sourceBranch = 'refs/heads/bob/foreign-project';
    fake.addPr({ pullRequestId: prId, sourceRefName: sourceBranch });
    const oldIso = new Date(Date.now() - 2000).toISOString();
    const newIso = new Date().toISOString();
    await upsertBuilds([
      { buildId: 6882, projectId: lower(), org: fake.org, sourceBranch, status: 'completed', result: 'failed', fetchedAt: oldIso },
      { buildId: 6882, projectId: 'totally-different-project-id', org: fake.org, sourceBranch, status: 'completed', result: 'succeeded', fetchedAt: newIso },
      { buildId: 6884, projectId: 'totally-different-project-id', org: fake.org, sourceBranch, status: 'completed', result: 'succeeded', fetchedAt: newIso },
    ]);
    const result = await run('ado_pr_get', { prId, repository: 'widgets' }, ctx(AUTHOR_AGENT));
    assert.equal(result.error, undefined, JSON.stringify(result));
    const builds = data(result).builds;
    assert.equal(builds.length, 1, `expected 1 build (foreign project excluded), got ${JSON.stringify(builds)}`);
    assert.equal(builds[0]!.buildId, 6882);
    assert.equal(builds[0]!.result, 'failed', 'own project row must survive');
  });
});

ok('ALR-688: ado_pr_get excludes foreign org rows even when more recent', async () => {
  await withConfig(async () => {
    const prId = 16883;
    const sourceBranch = 'refs/heads/alice/foreign-org';
    fake.addPr({ pullRequestId: prId, sourceRefName: sourceBranch });
    const oldIso = new Date(Date.now() - 2000).toISOString();
    const newIso = new Date().toISOString();
    await upsertBuilds([
      { buildId: 6883, projectId: lower(), org: `${fake.org}-other`, sourceBranch, status: 'completed', result: 'succeeded', fetchedAt: newIso },
      { buildId: 6885, projectId: lower(), org: `${fake.org}-other`, sourceBranch, status: 'completed', result: 'succeeded', fetchedAt: newIso },
      { buildId: 6883, projectId: lower(), org: fake.org, sourceBranch, status: 'completed', result: 'failed', fetchedAt: oldIso },
    ]);
    const result = await run('ado_pr_get', { prId, repository: 'widgets' }, ctx(AUTHOR_AGENT));
    assert.equal(result.error, undefined, JSON.stringify(result));
    const builds = data(result).builds;
    assert.equal(builds.length, 1, `expected 1 build (foreign org excluded), got ${JSON.stringify(builds)}`);
    assert.equal(builds[0]!.buildId, 6883);
    assert.equal(builds[0]!.result, 'failed', 'own org row must survive');
  });
});

ok('ALR-688: ado_pr_get dedupes before the limit, exact ordered IDs and count', async () => {
  await withConfig(async () => {
    const prId = 16884;
    const sourceBranch = 'refs/heads/alice/limit-order';
    fake.addPr({ pullRequestId: prId, sourceRefName: sourceBranch });
    const iso = new Date().toISOString();
    // 3 logical builds each with 2 case variants = 6 raw rows, plus 3 singles = 9 raw rows.
    // After dedup: 6 rows. ado_pr_get LIMIT 5 -> exactly 5 rows, ordered DESC by build_id.
    await upsertBuilds([
      { buildId: 9000, projectId: mixed(), org: fake.org, sourceBranch, status: 'completed', result: 'failed', fetchedAt: iso },
      { buildId: 9000, projectId: lower(), org: fake.org, sourceBranch, status: 'completed', result: 'succeeded', fetchedAt: iso },
      { buildId: 8000, projectId: mixed(), org: fake.org, sourceBranch, status: 'completed', result: 'failed', fetchedAt: iso },
      { buildId: 8000, projectId: lower(), org: fake.org, sourceBranch, status: 'completed', result: 'succeeded', fetchedAt: iso },
      { buildId: 7000, projectId: mixed(), org: fake.org, sourceBranch, status: 'completed', result: 'failed', fetchedAt: iso },
      { buildId: 7000, projectId: lower(), org: fake.org, sourceBranch, status: 'completed', result: 'succeeded', fetchedAt: iso },
      { buildId: 6000, projectId: mixed(), org: fake.org, sourceBranch, status: 'completed', result: 'failed', fetchedAt: iso },
      { buildId: 5000, projectId: mixed(), org: fake.org, sourceBranch, status: 'completed', result: 'failed', fetchedAt: iso },
      { buildId: 4500, projectId: lower(), org: fake.org, sourceBranch, status: 'completed', result: 'failed', fetchedAt: iso },
    ]);
    const result = await run('ado_pr_get', { prId, repository: 'widgets' }, ctx(AUTHOR_AGENT));
    assert.equal(result.error, undefined, JSON.stringify(result));
    const builds = data(result).builds;
    assert.equal(builds.length, 5, `dedup must precede limit: expected 5 rows, got ${builds.length}: ${JSON.stringify(builds)}`);
    assert.deepEqual(builds.map((b: { buildId: number }) => b.buildId), [9000, 8000, 7000, 6000, 5000], 'exact ordered build IDs after dedup');
  });
});

ok('ALR-688: ado_pr_get same-branch valid control returns builds on the PR source branch', async () => {
  await withConfig(async () => {
    const prId = 16885;
    const sourceBranch = 'refs/heads/alice/valid-control';
    fake.addPr({ pullRequestId: prId, sourceRefName: sourceBranch });
    const iso = new Date().toISOString();
    await upsertBuilds([
      { buildId: 16885, projectId: lower(), org: fake.org, sourceBranch, status: 'completed', result: 'succeeded', fetchedAt: iso },
    ]);
    const result = await run('ado_pr_get', { prId, repository: 'widgets' }, ctx(AUTHOR_AGENT));
    assert.equal(result.error, undefined, JSON.stringify(result));
    const builds = data(result).builds;
    assert.equal(builds.length, 1, `expected 1 control build, got ${JSON.stringify(builds)}`);
    assert.equal(builds[0]!.buildId, 16885);
    assert.equal(builds[0]!.result, 'succeeded');
  });
});

// ---- worker issue-links data handler (src/worker.ts) ----

async function issueBuilds(prId: number, sourceBranch: string) {
  fake.addPr({ pullRequestId: prId, sourceRefName: sourceBranch });
  const cfg = parseConfig(baseConfig(fake));
  const { snap } = await svc.syncPr(COMPANY, cfg, cfg.projects[0]!, 'widgets', prId, 'test');
  const issueId = randomUUID();
  await svc.store.addLink({ id: randomUUID(), companyId: COMPANY, issueId, kind: 'pull_request', org: snap.org,
    projectId: snap.projectId, repoId: snap.repoId, externalId: String(prId), source: 'manual', confidence: 'exact' }, new Date().toISOString());
  const { links } = await worker.getData<{ links: Array<
    { kind: 'pull_request'; prId: number; sourceBranch?: string } |
    { kind: 'build'; build_id: number; status: string; result: string | null }
  > }>('issue-links', { companyId: COMPANY, issueId });
  const pr = links.find((link) => link.kind === 'pull_request');
  assert.equal(pr?.prId, prId, 'registered handler should return the linked PR');
  assert.equal(pr?.sourceBranch, sourceBranch.replace('refs/heads/', ''), 'linked PR snapshot should resolve');
  return links.filter((link) => link.kind === 'build');
}

ok('ALR-688: worker issue-links keeps one newest build row per logical build across case variants', async () => {
  await withConfig(async () => {
    const sourceBranch = 'refs/heads/alice/worker-dedup';
    const oldIso = new Date(Date.now() - 2000).toISOString();
    const newIso = new Date().toISOString();
    await upsertBuilds([
      { buildId: 26881, projectId: mixed(), org: fake.org, sourceBranch, status: 'inProgress', fetchedAt: oldIso },
      { buildId: 26881, projectId: lower(), org: fake.org, sourceBranch, status: 'completed', result: 'failed', fetchedAt: newIso },
    ]);
    const rows = await issueBuilds(26881, sourceBranch);
    assert.equal(rows.length, 1, `expected 1 deduped build row, got ${JSON.stringify(rows)}`);
    assert.equal(rows[0]!.build_id, 26881);
    assert.equal(rows[0]!.status, 'completed', 'worker: newest build status should win');
    assert.equal(rows[0]!.result, 'failed', 'worker: newest fetched_at should win');
  });
});

ok('ALR-688: worker issue-links excludes foreign project rows even when more recent', async () => {
  await withConfig(async () => {
    const sourceBranch = 'refs/heads/bob/worker-foreign-project';
    const oldIso = new Date(Date.now() - 2000).toISOString();
    const newIso = new Date().toISOString();
    await upsertBuilds([
      { buildId: 26882, projectId: lower(), org: fake.org, sourceBranch, status: 'completed', result: 'failed', fetchedAt: oldIso },
      { buildId: 26882, projectId: 'totally-different-project-id', org: fake.org, sourceBranch, status: 'completed', result: 'succeeded', fetchedAt: newIso },
      { buildId: 26884, projectId: 'totally-different-project-id', org: fake.org, sourceBranch, status: 'completed', result: 'succeeded', fetchedAt: newIso },
    ]);
    const rows = await issueBuilds(26882, sourceBranch);
    assert.equal(rows.length, 1, `expected 1 row (foreign project excluded), got ${JSON.stringify(rows)}`);
    assert.equal(rows[0]!.build_id, 26882);
    assert.equal(rows[0]!.result, 'failed', 'worker: own project row must survive');
  });
});

ok('ALR-688: worker issue-links excludes foreign org rows even when more recent', async () => {
  await withConfig(async () => {
    const sourceBranch = 'refs/heads/alice/worker-foreign-org';
    const oldIso = new Date(Date.now() - 2000).toISOString();
    const newIso = new Date().toISOString();
    await upsertBuilds([
      { buildId: 26883, projectId: lower(), org: `${fake.org}-other`, sourceBranch, status: 'completed', result: 'succeeded', fetchedAt: newIso },
      { buildId: 26885, projectId: lower(), org: `${fake.org}-other`, sourceBranch, status: 'completed', result: 'succeeded', fetchedAt: newIso },
      { buildId: 26883, projectId: lower(), org: fake.org, sourceBranch, status: 'completed', result: 'failed', fetchedAt: oldIso },
    ]);
    const rows = await issueBuilds(26883, sourceBranch);
    assert.equal(rows.length, 1, `expected 1 row (foreign org excluded), got ${JSON.stringify(rows)}`);
    assert.equal(rows[0]!.build_id, 26883);
    assert.equal(rows[0]!.result, 'failed', 'worker: own org row must survive');
  });
});

ok('ALR-688: worker issue-links dedupes before the limit, exact ordered IDs and count', async () => {
  await withConfig(async () => {
    const sourceBranch = 'refs/heads/alice/worker-limit';
    const iso = new Date().toISOString();
    // 3 logical builds each with 2 variants + 1 single = 7 raw rows, 4 deduped rows.
    // Worker LIMIT 3 -> exactly 3 rows [4000, 3000, 2000].
    await upsertBuilds([
      { buildId: 4000, projectId: mixed(), org: fake.org, sourceBranch, status: 'completed', result: 'failed', fetchedAt: iso },
      { buildId: 4000, projectId: lower(), org: fake.org, sourceBranch, status: 'completed', result: 'succeeded', fetchedAt: iso },
      { buildId: 3000, projectId: mixed(), org: fake.org, sourceBranch, status: 'completed', result: 'failed', fetchedAt: iso },
      { buildId: 3000, projectId: lower(), org: fake.org, sourceBranch, status: 'completed', result: 'succeeded', fetchedAt: iso },
      { buildId: 2000, projectId: mixed(), org: fake.org, sourceBranch, status: 'completed', result: 'failed', fetchedAt: iso },
      { buildId: 2000, projectId: lower(), org: fake.org, sourceBranch, status: 'completed', result: 'succeeded', fetchedAt: iso },
      { buildId: 1000, projectId: mixed(), org: fake.org, sourceBranch, status: 'completed', result: 'failed', fetchedAt: iso },
    ]);
    const rows = await issueBuilds(26884, sourceBranch);
    assert.equal(rows.length, 3, `worker: dedup must precede limit, expected 3 rows, got ${rows.length}: ${JSON.stringify(rows)}`);
    assert.deepEqual(rows.map((r) => r.build_id), [4000, 3000, 2000], 'worker: exact ordered build IDs after dedup');
  });
});
