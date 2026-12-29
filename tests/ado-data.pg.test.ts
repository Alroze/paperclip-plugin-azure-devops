// The task tab and company page data over real SQL: availability (readable, unreadable, other company), linked pull requests and builds, live failure, company overview.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { FakeAdo } from './fake-ado.ts';
import { addIssue, COMPANY, makeHarness, OTHER_COMPANY, type Harness } from './test-host.ts';
import { issueAvailable, loadIssueAdo, loadOverview, type LiveBuildRow, type ViewDeps } from '../src/ado-data.ts';
import { NS } from '../src/namespace.ts';

let fake: FakeAdo; let h: Harness | null;
test.before(async () => { fake = await new FakeAdo().start(); h = await makeHarness(fake); });
test.after(async () => { await h?.stop(); await fake.stop(); });
const ok = (name: string, fn: () => Promise<void>) => test(name, async (t) => { if (!h) return t.skip('embedded Postgres not available'); await fn(); });

let live: (project: string, q: { branchName?: string; minTime?: string }) => LiveBuildRow[] = () => [];
let liveCalls = 0;
const deps = (): ViewDeps => ({
  db: h!.host.db, now: () => h!.now.t, config: (c) => h!.host.config(c), issueReadable: (c, i) => h!.host.issues.readable(c, i),
  issueIdentifier: async (c, i) => (await h!.host.issues.get(c, i))?.identifier ?? null,
  liveBuilds: async (_c, _cfg, project, q) => { liveCalls++; return live(project.projectId, q); },
});
const P = () => fake.project.id;
const addPr = async (prId: number, over: Record<string, unknown> = {}) => {
  const now = new Date(h!.now.t).toISOString();
  await h!.host.db.execute(`INSERT INTO ${NS}.pull_request (company_id,org,project_id,repo_id,pr_id,repo_name,project_name,url,title,status,merge_status,is_draft,source_ref,target_ref,reviewers,policy_summary,fetched_at,changed_at,terminal) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'succeeded',false,$11,'refs/heads/main',$12::jsonb,$13::jsonb,$14,$14,$15)`,
    [COMPANY, fake.org, P(), 'repo-1', prId, 'Repo', 'Proj', `https://dev.azure.com/${fake.org}/Proj/_git/Repo/pullrequest/${prId}`, over.title ?? `PR ${prId}`, over.status ?? 'active', over.sourceRef ?? `refs/heads/b${prId}`, JSON.stringify(over.reviewers ?? []), JSON.stringify(over.policies ?? []), now, !!over.status && over.status !== 'active']);
};
const link = (issueId: string, kind: string, externalId: string, repoId = 'repo-1') => h!.host.db.execute(`INSERT INTO ${NS}.link (id,company_id,issue_id,kind,org,project_id,repo_id,external_id,source,confidence,created_at,last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'branch','exact',$9,$9)`, [randomUUID(), COMPANY, issueId, kind, fake.org, P(), kind === 'pull_request' ? repoId : '', externalId, new Date(h!.now.t).toISOString()]);
const addBuild = (id: number, branch: string, over: Record<string, unknown> = {}) => h!.host.db.execute(`INSERT INTO ${NS}.build (company_id,org,project_id,build_id,pipeline_id,web_url,status,result,source_branch,finished_at,fetched_at,build_number,definition_name,queue_time,start_time) VALUES ($1,$2,$3,$4,140,'https://dev.azure.com/o/p/_build/results?buildId=1',$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
  [COMPANY, fake.org, P(), id, over.status ?? 'completed', over.result ?? 'succeeded', branch, over.finished ?? null, new Date(h!.now.t).toISOString(), `n${id}`, over.def ?? 'CI', over.queue ?? null, over.start ?? null]);

ok('availability: a readable task is offered even with nothing linked; unreadable, private, missing and other-company tasks are not', async () => {
  const i = addIssue(h!, 'AV-1'); const priv = addIssue(h!, 'AV-2', { isPrivate: true } as never);
  assert.deepEqual(await issueAvailable(deps(), COMPANY, i.id), { available: true });
  assert.deepEqual(await issueAvailable(deps(), COMPANY, priv.id), { available: false });
  assert.deepEqual(await issueAvailable(deps(), COMPANY, randomUUID()), { available: false });
  assert.deepEqual(await issueAvailable(deps(), OTHER_COMPANY, i.id), { available: false });
  assert.deepEqual(await issueAvailable(deps(), COMPANY, ''), { available: false });
  h!.failReads.task = 1;
  assert.deepEqual(await issueAvailable(deps(), COMPANY, i.id), { available: false }, 'a failed read is not available, and is not an error');
});

ok('task tab: no links is the empty view; an unreadable or other-company task shows nothing', async () => {
  const i = addIssue(h!, 'EM-1');
  const v = await loadIssueAdo(deps(), COMPANY, i.id);
  assert.deepEqual([v.visible, v.configured, v.prs.length, v.builds.length], [true, true, 0, 0]);
  const other = await loadIssueAdo(deps(), OTHER_COMPANY, i.id);
  assert.deepEqual([other.visible, other.prs.length], [false, 0]);
  assert.equal((await loadIssueAdo(deps(), COMPANY, randomUUID())).visible, false);
});

ok('task tab: linked pull requests with checks and reviewers, stored and live builds merged newest first, secrets removed', async () => {
  const i = addIssue(h!, 'TK-1'); const other = addIssue(h!, 'TK-2');
  await addPr(9001, { title: 'Use token=abcd1234efgh', reviewers: [{ id: 'a', name: 'Ann', vote: 10, required: true }], policies: [{ name: 'Build', status: 'running', blocking: true }] });
  await addPr(9002); await addPr(9003);
  await link(i.id, 'pull_request', '9001'); await link(i.id, 'pull_request', '9002'); await link(other.id, 'pull_request', '9003');
  const t0 = h!.now.t;
  await addBuild(501, 'refs/heads/b9001', { queue: new Date(t0 - 3600_000).toISOString(), start: new Date(t0 - 3590_000).toISOString(), finished: new Date(t0 - 3000_000).toISOString() });
  await addBuild(777, 'refs/heads/b9003');
  live = (_p, q) => (q.branchName === 'refs/pull/9001/merge' ? [{ id: 502, status: 'inProgress', sourceBranch: q.branchName, queueTime: new Date(t0 - 60_000).toISOString(), startTime: new Date(t0 - 30_000).toISOString(), buildNumber: '20261029.2', definition: { id: 140, name: 'KippiOwl CI' }, _links: { web: { href: 'https://dev.azure.com/o/p/_build/results?buildId=502' } } }] : []);
  const v = await loadIssueAdo(deps(), COMPANY, i.id);
  assert.deepEqual(v.prs.map((p) => p.prId).sort(), [9001, 9002]);
  const p1 = v.prs.find((p) => p.prId === 9001)!;
  assert.equal(p1.title, 'Use token=[removed]'); assert.equal(p1.reviewers[0]!.voteLabel, 'Approved'); assert.equal(p1.policies[0]!.label, 'Running');
  assert.deepEqual(v.builds.map((b) => b.buildId), [502, 501], 'live and stored, newest first; the other task\'s build is absent');
  assert.equal(v.builds[0]!.definition, 'KippiOwl CI'); assert.equal(v.builds[0]!.running, true); assert.equal(v.builds[0]!.pr?.prId, 9001);
  assert.equal(v.builds[1]!.durationMs, 590_000);
  assert.equal(v.liveError, null);
  // a second read inside the cache window makes no new Azure DevOps call
  const before = liveCalls; await loadIssueAdo(deps(), COMPANY, i.id); assert.equal(liveCalls, before);
  // another company with the same ids sees nothing of this task
  assert.equal((await loadIssueAdo(deps(), OTHER_COMPANY, i.id)).prs.length, 0);
});

ok('task tab: a failed live read keeps stored data and says so in plain words', async () => {
  const i = addIssue(h!, 'LF-1');
  await addPr(9101); await link(i.id, 'pull_request', '9101'); await addBuild(601, 'refs/heads/b9101');
  live = () => { throw new Error('ADO 503 Bearer abcdefghijklmnop'); };
  const v = await loadIssueAdo(deps(), COMPANY, i.id);
  assert.deepEqual(v.builds.map((b) => b.buildId), [601]);
  assert.match(v.liveError ?? '', /Live build details could not be read/); assert.ok(!/Bearer|503/.test(v.liveError ?? ''));
});

ok('company page: open pull requests with their task key, counts, last-day builds; completed ones and other companies are left out', async () => {
  const i = addIssue(h!, 'OV-1');
  await addPr(9201, { policies: [{ name: 'Build', status: 'rejected', blocking: true }] }); await addPr(9202, { status: 'completed' });
  await link(i.id, 'pull_request', '9201');
  live = (_p, q) => (q.minTime ? [{ id: 801, status: 'completed', result: 'failed', sourceBranch: 'refs/heads/b9201', queueTime: new Date(h!.now.t - 7200_000).toISOString(), startTime: new Date(h!.now.t - 7100_000).toISOString(), finishTime: new Date(h!.now.t - 7000_000).toISOString(), definition: { id: 1, name: 'CI' } }, { id: 802, status: 'notStarted', sourceBranch: 'refs/heads/other' }] : []);
  const o = await loadOverview({ ...deps(), now: () => h!.now.t + 60_000 }, COMPANY);
  const p = o.prs.find((x) => x.prId === 9201)!;
  assert.equal(p.issue?.identifier, 'OV-1'); assert.equal(p.failingChecks, true);
  assert.ok(!o.prs.some((x) => x.prId === 9202));
  assert.ok(o.counts.failingChecks >= 1 && o.counts.buildsFailed24h >= 1 && o.counts.buildsQueued >= 1);
  assert.equal(o.builds.find((b) => b.buildId === 801)!.issue?.identifier, 'OV-1');
  assert.equal((await loadOverview(deps(), OTHER_COMPANY)).configured, false);
});

ok('company page: a task the host hides is not named', async () => {
  const priv = addIssue(h!, 'PV-1', { isPrivate: true } as never);
  await addPr(9301); await link(priv.id, 'pull_request', '9301');
  live = () => [];
  const o = await loadOverview(deps(), COMPANY);
  assert.equal(o.prs.find((x) => x.prId === 9301)!.issue, null);
});
