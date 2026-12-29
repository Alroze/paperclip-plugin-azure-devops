// ALR-688 covers case-insensitive link and PR snapshot lookups. The ado_pr_get build-reader regression below is expected to fail on a47b970.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { FakeAdo } from './fake-ado.ts';
import { addIssue, AUTHOR_AGENT, baseConfig, COMPANY, guarded, makeHarness, type Harness } from './test-host.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner } from '../src/tools/index.ts';
import { prsForBuild, Store } from '../src/store.ts';
import { parseConfig } from '../src/config.ts';
import { NS } from '../src/namespace.ts';
import { independentVerdicts } from '../src/gate/staging-observation.ts';

let fake: FakeAdo; let h: Harness | null; let svc: Service; let run: ReturnType<typeof makeToolRunner>;
test.before(async () => {
  fake = await new FakeAdo().start();
  // A project id with letters, so that its upper-case spelling differs from ADO's lower-case one (the default id is digits only).
  fake.project.id = 'ab12cdef-1111-4aaa-8bbb-cccc00001111';
  h = await makeHarness(fake);
  if (!h) return;
  svc = new Service(h.host);
  run = makeToolRunner(svc, async () => 'Alice');
});
test.after(async () => { await h?.stop(); await fake.stop(); });
const ok = (name: string, fn: () => Promise<void>) => test(name, async (t) => { if (!h) return t.skip('embedded Postgres not available'); await fn(); });
const data = (r: { data?: unknown }) => r.data as Record<string, any>;
let n = 0; const ctx = (agentId: string) => ({ agentId, runId: `d1000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, companyId: COMPANY });

// The configured id differs from the id ADO reports only in case.
// Automatic links are off, so the only link is the one the writer stored with the configured id (the title tag and branch key would write a second row).
const upperConfig = () => parseConfig(baseConfig(fake, { links: { autoLinkFromBranch: false, autoLinkFromTitle: false }, projects: [{ projectId: fake.project.id.toUpperCase(), name: fake.project.name, protectedBranches: ['refs/heads/main'] }] }));

ok('ALR-688: a pull request link written with the configured project id is found by the reader that uses the id ADO reports', async () => {
  const cfg = upperConfig();
  h!.configs.set(COMPANY, cfg);
  try {
    const issue = addIssue(h!, 'ENG-880', { assigneeAgentId: AUTHOR_AGENT });
    const created = await run('ado_pr_create', { repository: 'widgets', sourceBranch: 'alice/topic-x', title: 'T', issueId: issue.id }, ctx(AUTHOR_AGENT));
    assert.equal(created.error, undefined, JSON.stringify(created));
    const { links } = await svc.syncPr(COMPANY, cfg, cfg.projects[0]!, 'widgets', data(created).prId as number, 'test:alr688');
    assert.ok(links.some((l) => l.issueId === issue.id), `reader found no link for the issue; links: ${JSON.stringify(links)}`);
  } finally {
    h!.configs.set(COMPANY, parseConfig(baseConfig(fake)));
  }
});

ok('ALR-688: the author claim finds a link whose project id differs only in case', async () => {
  const issue = addIssue(h!, 'ENG-881');
  await svc.store.addLink({ id: randomUUID(), companyId: COMPANY, issueId: issue.id, kind: 'pull_request', org: fake.org, projectId: fake.project.id.toUpperCase(), repoId: 'r1', externalId: '9881', source: 'tool', confidence: 'exact' }, new Date().toISOString());
  assert.equal(await svc.store.claimAuthor(COMPANY, issue.id, fake.org, fake.project.id, 'r1', '9881', AUTHOR_AGENT), 'claimed');
});

ok('ALR-688: the author of a pull request opened with the configured project id may still change its title', async () => {
  const cfg = upperConfig();
  h!.configs.set(COMPANY, cfg);
  try {
    const issue = addIssue(h!, 'ENG-882', { assigneeAgentId: AUTHOR_AGENT });
    const created = await run('ado_pr_create', { repository: 'widgets', sourceBranch: 'alice/topic-882', title: 'T', issueId: issue.id }, ctx(AUTHOR_AGENT));
    assert.equal(created.error, undefined, JSON.stringify(created));
    const updated = await run('ado_pr_update', { prId: data(created).prId, repository: 'widgets', title: 'Renamed' }, ctx(AUTHOR_AGENT));
    assert.equal(updated.error, undefined, `ownership check missed the link written with the configured id: ${JSON.stringify(updated)}`);
  } finally {
    h!.configs.set(COMPANY, parseConfig(baseConfig(fake)));
  }
});

ok('ALR-688: a link stored before the fix in the configured spelling is listed once beside its lower-case twin', async () => {
  const issue = addIssue(h!, 'ENG-883');
  const common = [randomUUID(), COMPANY, issue.id, 'pull_request', fake.org, 'r1', '9883', 'tool', 'exact', new Date().toISOString(), new Date().toISOString()];
  // Written by the older code with the configured (upper-case) id, then by the fixed code with the reported (lower-case) id.
  await svc.store.db.execute(`INSERT INTO ${NS}.link (id,company_id,issue_id,kind,org,project_id,repo_id,external_id,source,confidence,created_at,last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [common[0], ...common.slice(1, 5), fake.project.id.toUpperCase(), ...common.slice(5)]);
  await svc.store.addLink({ id: randomUUID(), companyId: COMPANY, issueId: issue.id, kind: 'pull_request', org: fake.org, projectId: fake.project.id, repoId: 'r1', externalId: '9883', source: 'tool', confidence: 'exact' }, new Date().toISOString());
  const forObject = await svc.store.linksForObject(COMPANY, 'pull_request', fake.org, fake.project.id, 'r1', '9883');
  assert.equal(forObject.length, 1, JSON.stringify(forObject));
  assert.equal(forObject[0]!.projectId, fake.project.id);
  const forIssue = (await svc.store.linksForIssue(COMPANY, issue.id)).filter((l) => l.externalId === '9883');
  assert.equal(forIssue.length, 1, JSON.stringify(forIssue));
});

ok('ALR-688: dedupe keeps recorded authorship, verification provenance and stronger confidence over lowercase spelling', async () => {
  const issue = addIssue(h!, 'ENG-884');
  const now = new Date().toISOString();
  // Legacy mixed-case row carrying an agent-author ID and exact confidence; newer lowercase twin with no author.
  const legacyId = randomUUID();
  await svc.store.db.execute(`INSERT INTO ${NS}.link (id,company_id,issue_id,kind,org,project_id,repo_id,external_id,source,confidence,author_agent_id,created_by_run_id,created_at,last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13)`, [legacyId, COMPANY, issue.id, 'pull_request', fake.org, fake.project.id.toUpperCase(), 'r1', '9884', 'verified_created', 'exact', AUTHOR_AGENT, '00000000-0000-4000-8000-000000000009', now]);
  const twinId = randomUUID();
  await svc.store.addLink({ id: twinId, companyId: COMPANY, issueId: issue.id, kind: 'pull_request', org: fake.org, projectId: fake.project.id, repoId: 'r1', externalId: '9884', source: 'tool', confidence: 'likely' }, now);
  const listed = (await svc.store.linksForIssue(COMPANY, issue.id)).filter((l) => l.externalId === '9884');
  assert.equal(listed.length, 1, JSON.stringify(listed));
  assert.equal(listed[0]!.id, legacyId, `legacy row must win: ${JSON.stringify(listed)}`);
  assert.equal(listed[0]!.authorAgentId, AUTHOR_AGENT);
  assert.equal(listed[0]!.source, 'verified_created');
  assert.equal(listed[0]!.confidence, 'exact');
});

ok('ALR-688: the existing-author guard prevents claiming an already-recorded author across case spellings', async () => {
  const issue = addIssue(h!, 'ENG-885');
  await svc.store.db.execute(`INSERT INTO ${NS}.link (id,company_id,issue_id,kind,org,project_id,repo_id,external_id,source,confidence,author_agent_id,created_by_run_id,created_at,last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13)`, [randomUUID(), COMPANY, issue.id, 'pull_request', fake.org, fake.project.id.toUpperCase(), 'r1', '9885', 'verified_created', 'exact', AUTHOR_AGENT, '00000000-0000-4000-8000-000000000009', new Date().toISOString()]);
  assert.equal(await svc.store.claimAuthor(COMPANY, issue.id, fake.org, fake.project.id, 'r1', '9885', AUTHOR_AGENT), 'already_recorded');
});

ok('ALR-688: scoped author attribution includes every case-variant author while display remains deduplicated', async () => {
  const issue = addIssue(h!, 'ENG-889');
  const now = new Date().toISOString();
  const secondAuthor = '00000000-0000-4000-8000-000000000022';
  for (const [projectId, author] of [[fake.project.id, AUTHOR_AGENT], [fake.project.id.toUpperCase(), secondAuthor]]) {
    await svc.store.db.execute(`INSERT INTO ${NS}.link (id,company_id,issue_id,kind,org,project_id,repo_id,external_id,source,confidence,author_agent_id,created_at,last_seen_at) VALUES ($1,$2,$3,'pull_request',$4,$5,'r1','9889','verified_created','exact',$6,$7,$7)`, [randomUUID(), COMPANY, issue.id, fake.org, projectId, author, now]);
  }
  const display = await svc.store.linksForObject(COMPANY, 'pull_request', fake.org, fake.project.id, 'r1', '9889');
  const authors = await svc.store.authorsForObject(COMPANY, fake.org, fake.project.id.toUpperCase(), 'r1', '9889');
  assert.equal(display.length, 1);
  assert.deepEqual(new Set(authors.map((id) => id.toLowerCase())), new Set([AUTHOR_AGENT, secondAuthor].map((id) => id.toLowerCase())));
  const eligibleVerdicts = independentVerdicts([{ fn: 'review', agentId: secondAuthor, vote: 10, at: now }], display, undefined, null, authors);
  assert.deepEqual(eligibleVerdicts, [], 'a case-variant author cannot supply an independent approval verdict');
});

ok('ALR-688: scoped author attribution does not cross company, org, project, repository or PR boundaries', async () => {
  const issue = addIssue(h!, 'ENG-890');
  const now = new Date().toISOString();
  await svc.store.addLink({ id: randomUUID(), companyId: COMPANY, issueId: issue.id, kind: 'pull_request', org: fake.org, projectId: fake.project.id, repoId: 'r1', externalId: '9890', source: 'verified_created', confidence: 'exact', authorAgentId: AUTHOR_AGENT }, now);
  const authors = await svc.store.authorsForObject(COMPANY, fake.org, fake.project.id.toUpperCase(), 'r1', '9890');
  assert.deepEqual(authors, [AUTHOR_AGENT]);
  assert.deepEqual(await svc.store.authorsForObject('00000000-0000-4000-8000-000000000099', fake.org, fake.project.id, 'r1', '9890'), []);
  assert.deepEqual(await svc.store.authorsForObject(COMPANY, `${fake.org}-other`, fake.project.id, 'r1', '9890'), []);
  assert.deepEqual(await svc.store.authorsForObject(COMPANY, fake.org, 'other-project', 'r1', '9890'), []);
  assert.deepEqual(await svc.store.authorsForObject(COMPANY, fake.org, fake.project.id, 'other-repo', '9890'), []);
  assert.deepEqual(await svc.store.authorsForObject(COMPANY, fake.org, fake.project.id, 'r1', '9891'), []);
});

ok('ALR-688: linksForIssue keeps project-scoped links distinct (same object id, blank repo id)', async () => {
  const issue = addIssue(h!, 'ENG-886');
  const now = new Date().toISOString();
  await svc.store.db.execute(`INSERT INTO ${NS}.link (id,company_id,issue_id,kind,org,project_id,repo_id,external_id,source,confidence,created_at,last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [randomUUID(), COMPANY, issue.id, 'build', fake.org, 'proj-A', '', 'b1', 'tool', 'exact', now, now]);
  await svc.store.db.execute(`INSERT INTO ${NS}.link (id,company_id,issue_id,kind,org,project_id,repo_id,external_id,source,confidence,created_at,last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [randomUUID(), COMPANY, issue.id, 'build', fake.org, 'proj-B', '', 'b1', 'tool', 'exact', now, now]);
  const listed = await svc.store.linksForIssue(COMPANY, issue.id);
  assert.equal(listed.filter((l) => l.externalId === 'b1' && l.kind === 'build').length, 2, JSON.stringify(listed));
});

ok('ALR-688: issue ordering uses earliest creation time of the logical link', async () => {
  const issue = addIssue(h!, 'ENG-887');
  const now = new Date('2026-01-01T00:00:00Z').toISOString();
  const hour = (n: number) => new Date(Date.parse(now) + n * 3_600_000).toISOString();
  // legacy link to PR 992, then PR 993, then a later lowercase twin of PR 992 -> PR 992 stays first.
  await svc.store.db.execute(`INSERT INTO ${NS}.link (id,company_id,issue_id,kind,org,project_id,repo_id,external_id,source,confidence,created_at,last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [randomUUID(), COMPANY, issue.id, 'pull_request', fake.org, 'proj-X', 'r1', '992', 'tool', 'exact', hour(0), hour(0)]);
  await svc.store.db.execute(`INSERT INTO ${NS}.link (id,company_id,issue_id,kind,org,project_id,repo_id,external_id,source,confidence,created_at,last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [randomUUID(), COMPANY, issue.id, 'pull_request', fake.org, 'proj-X', 'r1', '993', 'tool', 'exact', hour(1), hour(1)]);
  await svc.store.db.execute(`INSERT INTO ${NS}.link (id,company_id,issue_id,kind,org,project_id,repo_id,external_id,source,confidence,created_at,last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [randomUUID(), COMPANY, issue.id, 'pull_request', fake.org, 'proj-x', 'r1', '992', 'tool', 'likely', hour(2), hour(2)]);
  const listed = await svc.store.linksForIssue(COMPANY, issue.id);
  assert.equal(listed.length, 2, JSON.stringify(listed));
  assert.equal(listed[0]!.externalId, '992');
  assert.equal(listed[0]!.confidence, 'exact');
  assert.equal(listed[1]!.externalId, '993');
});

test('ALR-791: competing active snapshot writes leave one discoverable PR', async (t) => {
  if (!h) return t.skip('embedded Postgres not available');
  const prId = 9791;
  const projectId = fake.project.id;
  const mixed = projectId.toUpperCase();
  const reviewRequestedAt = '2026-01-01T08:00:00.000Z';
  const nextReconcileAt = '2026-01-01T13:00:00.000Z';
  const db = svc.store.db;
  for (const [spelling, fetchedAt, requested] of [[mixed, '2026-01-01T11:00:00Z', reviewRequestedAt], [projectId, '2026-01-01T10:00:00Z', null]]) {
    await db.execute(`INSERT INTO ${NS}.pull_request (company_id,org,project_id,repo_id,pr_id,status,fetched_at,changed_at,review_requested_at) VALUES ($1,$2,$3,$4,$5,'active',$6,$6,$7)`, [COMPANY, fake.org, spelling, 'r1', prId, fetchedAt, requested]);
  }
  assert.equal((await svc.store.getPr(COMPANY, projectId, 'r1', prId))?.projectId, mixed);
  const connection = await h.pg.connect();
  t.after(() => connection.close());
  const competing = new Store(guarded(connection));
  let persisted!: () => void;
  let resume!: () => void;
  const firstWrite = new Promise<void>((resolve) => { persisted = resolve; });
  const secondSyncDone = new Promise<void>((resolve) => { resume = resolve; });
  const first = new Store({ ...db, execute: async (sql, params) => {
    const result = await db.execute(sql, params);
    if (sql.includes('SET project_name=')) {
      persisted();
      await secondSyncDone;
    }
    return result;
  } });
  const firstSync = first.upsertPr(COMPANY, prSnap({ projectId: mixed, prId, title: 'first sync' }), { nowIso: '2026-01-01T09:00:00Z', changed: true, nextReconcileAt });
  try {
    await Promise.race([firstWrite, firstSync.then(() => assert.fail('first sync bypassed the write gate'))]);
    await competing.upsertPr(COMPANY, prSnap({ projectId, prId, title: 'second sync' }), { nowIso: '2026-01-01T12:00:00Z', changed: true, nextReconcileAt });
    assert.equal((await competing.getPr(COMPANY, projectId, 'r1', prId))?.title, 'second sync');
  } finally {
    resume();
    await firstSync;
  }
  const active = (await svc.store.activePrs(COMPANY)).filter((row) => row.prId === prId);
  assert.deepEqual(active.map((row) => row.projectId), [mixed], 'one active legacy snapshot must remain discoverable');
  assert.equal(active[0]?.title, 'second sync');
  assert.equal(active[0]?.reviewRequestedAt, reviewRequestedAt);
  assert.equal(active[0]?.nextReconcileAt, nextReconcileAt);
  assert.deepEqual((await svc.store.duePrs(COMPANY, nextReconcileAt, 200)).filter((row) => row.prId === prId), active);
});

ok('ALR-688: upsertPr and getPr share one case-normalized key so a mixed-case update is read back, not duplicated', async () => {
  const issue = addIssue(h!, 'ENG-888');
  const snap: any = { org: fake.org, projectId: fake.project.id.toUpperCase(), repoId: 'r1', prId: 9988, repoName: 'widgets', projectName: fake.project.name, url: 'u', title: 'T', status: 'active', mergeStatus: 'notSet', isDraft: false, sourceRef: 'refs/heads/main', targetRef: 'refs/heads/main', createdById: '', lastMergeSourceCommit: 'a'.repeat(40), lastMergeCommit: 'b'.repeat(40), iterationCount: 1, reviewers: [], policies: [], reviewStatus: 'none', terminal: false };
  await svc.store.upsertPr(COMPANY, snap, { nowIso: new Date().toISOString(), changed: true, nextReconcileAt: null });
  const got = await svc.store.getPr(COMPANY, fake.project.id, 'r1', 9988);
  assert.ok(got, 'getPr found no row after upsert with mixed-case project id');
  assert.equal(got.projectId, fake.project.id.toLowerCase());
  assert.equal(got.prId, 9988);
});

const prSnap = (over: Partial<{ projectId: string; title: string; status: string; reviewRequestedAt: string | null; terminal: boolean; prId: number }> = {}): any => ({
  org: fake.org, projectId: fake.project.id.toUpperCase(), repoId: 'r1', prId: 9989, repoName: 'widgets', projectName: fake.project.name, url: 'u', title: 'T', status: 'active', mergeStatus: 'notSet', isDraft: false, sourceRef: 'refs/heads/main', targetRef: 'refs/heads/main', createdById: '', lastMergeSourceCommit: 'a'.repeat(40), lastMergeCommit: 'b'.repeat(40), iterationCount: 1, reviewers: [], policies: [], reviewStatus: 'none', terminal: false, ...over,
});

ok('ALR-688: upsertPr against an existing mixed-case snapshot does not insert a case-only twin or drop review_requested_at', async () => {
  const issue = addIssue(h!, 'ENG-890');
  const mixed = fake.project.id.toUpperCase();
  const lower = fake.project.id;
  const requested = new Date(Date.UTC(2026, 0, 1, 10, 0, 0)).toISOString();
  // Existing mixed-case snapshot carrying review_requested_at.
  await svc.store.db.execute(`INSERT INTO ${NS}.pull_request (company_id,org,project_id,repo_id,pr_id,repo_name,project_name,url,title,status,merge_status,is_draft,source_ref,target_ref,created_by_id,last_merge_source_commit,last_merge_commit,iteration_count,reviewers,policy_summary,review_status,review_requested_at,etag,fetched_at,changed_at,terminal,next_reconcile_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20::jsonb,$21::jsonb,$22,$23,$24,$25,$26,$27)`, [COMPANY, fake.org, mixed, 'r1', 9989, 'widgets', fake.project.name, 'u', 'old title', 'active', 'notSet', false, 'refs/heads/main', 'refs/heads/main', '', 'a'.repeat(40), 'b'.repeat(40), 1, '[]', '[]', '{}', requested, 'old-etag', new Date().toISOString(), new Date().toISOString(), false, null]);
  // New sync in mixed-case spelling (mixed-to-mixed).
  await svc.store.upsertPr(COMPANY, prSnap({ projectId: mixed, title: 'new title', reviewRequestedAt: requested }), { nowIso: new Date().toISOString(), changed: true, nextReconcileAt: null });
  const rows = await svc.store.db.query(`SELECT project_id,title,review_requested_at,next_reconcile_at,terminal FROM ${NS}.pull_request WHERE company_id=$1 AND lower(project_id)=lower($2) AND repo_id=$3 AND pr_id=$4`, [COMPANY, lower, 'r1', 9989]);
  assert.equal(rows.length, 1, `expected one row, got ${rows.length}: ${JSON.stringify(rows)}`);
  assert.equal(rows[0]!.project_id, mixed, 'stored project id keeps the existing physical key (mixed case)');
  assert.equal(rows[0]!.title, 'new title');
  assert.equal((rows[0]!.review_requested_at as Date).toISOString(), requested);
  assert.equal(rows[0]!.next_reconcile_at, null);
  assert.equal(rows[0]!.terminal, false);
  const got = await svc.store.getPr(COMPANY, lower, 'r1', 9989);
  assert.ok(got);
  assert.equal(got.projectId, mixed, 'getPr returns the stored physical key (mixed case)');
  assert.equal(got.title, 'new title');
  assert.equal(got.reviewRequestedAt, requested);
  // Second sync with lowercase spelling: still one row, nothing stale.
  await svc.store.upsertPr(COMPANY, prSnap({ projectId: lower, title: 'newer title' }), { nowIso: new Date().toISOString(), changed: true, nextReconcileAt: null });
  const rows2 = await svc.store.db.query(`SELECT project_id,title,terminal FROM ${NS}.pull_request WHERE company_id=$1 AND lower(project_id)=lower($2) AND repo_id=$3 AND pr_id=$4`, [COMPANY, lower, 'r1', 9989]);
  assert.equal(rows2.length, 1, `expected one row after lowercase sync, got ${rows2.length}: ${JSON.stringify(rows2)}`);
  assert.equal(rows2[0]!.terminal, false);
});

ok('ALR-688: upsertPr retires stale case-only twins so they do not consume reconcile slots', async () => {
  const issue = addIssue(h!, 'ENG-891');
  const mixed = fake.project.id.toUpperCase();
  const lower = fake.project.id;
  // Pre-existing twin: one mixed-case, one lower-case, both active/due.
  await svc.store.db.execute(`INSERT INTO ${NS}.pull_request (company_id,org,project_id,repo_id,pr_id,repo_name,project_name,url,title,status,merge_status,is_draft,source_ref,target_ref,created_by_id,last_merge_source_commit,last_merge_commit,iteration_count,reviewers,policy_summary,review_status,review_requested_at,etag,fetched_at,changed_at,terminal,next_reconcile_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20::jsonb,$21::jsonb,$22,$23,$24,$25,$26,$27)`, [COMPANY, fake.org, mixed, 'r1', 9990, 'widgets', fake.project.name, 'u', 'mixed', 'active', 'notSet', false, 'refs/heads/main', 'refs/heads/main', '', 'a'.repeat(40), 'b'.repeat(40), 1, '[]', '[]', '{}', null, 'mixed-etag', '2026-01-01T10:00:00Z', '2026-01-01T10:00:00Z', false, new Date(Date.now() - 60_000).toISOString()]);
  await svc.store.db.execute(`INSERT INTO ${NS}.pull_request (company_id,org,project_id,repo_id,pr_id,repo_name,project_name,url,title,status,merge_status,is_draft,source_ref,target_ref,created_by_id,last_merge_source_commit,last_merge_commit,iteration_count,reviewers,policy_summary,review_status,review_requested_at,etag,fetched_at,changed_at,terminal,next_reconcile_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20::jsonb,$21::jsonb,$22,$23,$24,$25,$26,$27)`, [COMPANY, fake.org, lower, 'r1', 9990, 'widgets', fake.project.name, 'u', 'lower', 'active', 'notSet', false, 'refs/heads/main', 'refs/heads/main', '', 'a'.repeat(40), 'b'.repeat(40), 1, '[]', '[]', '{}', null, 'lower-etag', '2026-01-01T11:00:00Z', '2026-01-01T11:00:00Z', false, null]);
  // Sync against the mixed-case twin: keep one logical snapshot, retire the other.
  await svc.store.upsertPr(COMPANY, prSnap({ projectId: mixed, prId: 9990, title: 'synced' }), { nowIso: new Date().toISOString(), changed: true, nextReconcileAt: null });
  const rows = await svc.store.db.query(`SELECT project_id,title,terminal,next_reconcile_at FROM ${NS}.pull_request WHERE company_id=$1 AND lower(project_id)=lower($2) AND repo_id=$3 AND pr_id=$4 ORDER BY terminal ASC, fetched_at DESC NULLS LAST`, [COMPANY, lower, 'r1', 9990]);
  assert.equal(rows.length, 2, `expected two rows (one active, one retired), got ${rows.length}: ${JSON.stringify(rows)}`);
  const active = rows.find((r) => r.terminal === false)!;
  assert.equal(active.title, 'synced');
  const retired = rows.find((r) => r.terminal === true)!;
  assert.ok(retired, 'stale twin must be terminal');
  assert.equal(retired.next_reconcile_at, null);
  // Future reads target the kept logical snapshot.
  const got = await svc.store.getPr(COMPANY, lower, 'r1', 9990);
  assert.ok(got);
  assert.equal(got.title, 'synced');
});

ok('ALR-688: prsForBuild matches project ids case-insensitively and keeps repo/project isolation', async () => {
  const issue = addIssue(h!, 'ENG-892');
  const mixed = fake.project.id.toUpperCase();
  // Lowercase-stored snapshot matching a configured mixed-case project id.
  await svc.store.db.execute(`INSERT INTO ${NS}.pull_request (company_id,org,project_id,repo_id,pr_id,repo_name,project_name,url,title,status,merge_status,is_draft,source_ref,target_ref,created_by_id,last_merge_source_commit,last_merge_commit,iteration_count,reviewers,policy_summary,review_status,review_requested_at,etag,fetched_at,changed_at,terminal,next_reconcile_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20::jsonb,$21::jsonb,$22,$23,$24,$25,$26,$27)`, [COMPANY, fake.org, fake.project.id, 'r1', 9991, 'widgets', fake.project.name, 'u', 'T', 'active', 'notSet', false, 'refs/heads/main', 'refs/heads/main', '', 'a'.repeat(40), 'b'.repeat(40), 1, '[]', '[]', '{}', null, 'etag', new Date().toISOString(), new Date().toISOString(), false, null]);
  // Same project id but a different repo / different PR number must not match.
  await svc.store.db.execute(`INSERT INTO ${NS}.pull_request (company_id,org,project_id,repo_id,pr_id,repo_name,project_name,url,title,status,merge_status,is_draft,source_ref,target_ref,created_by_id,last_merge_source_commit,last_merge_commit,iteration_count,reviewers,policy_summary,review_status,review_requested_at,etag,fetched_at,changed_at,terminal,next_reconcile_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20::jsonb,$21::jsonb,$22,$23,$24,$25,$26,$27)`, [COMPANY, fake.org, fake.project.id, 'r2', 9992, 'other', fake.project.name, 'u', 'T', 'active', 'notSet', false, 'refs/heads/main', 'refs/heads/main', '', 'a'.repeat(40), 'b'.repeat(40), 1, '[]', '[]', '{}', null, 'etag', new Date().toISOString(), new Date().toISOString(), false, null]);
  // A truly different project id must not match.
  await svc.store.db.execute(`INSERT INTO ${NS}.pull_request (company_id,org,project_id,repo_id,pr_id,repo_name,project_name,url,title,status,merge_status,is_draft,source_ref,target_ref,created_by_id,last_merge_source_commit,last_merge_commit,iteration_count,reviewers,policy_summary,review_status,review_requested_at,etag,fetched_at,changed_at,terminal,next_reconcile_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20::jsonb,$21::jsonb,$22,$23,$24,$25,$26,$27)`, [COMPANY, fake.org, 'totally-different-project-id', 'r1', 9991, 'widgets', fake.project.name, 'u', 'T', 'active', 'notSet', false, 'refs/heads/main', 'refs/heads/main', '', 'a'.repeat(40), 'b'.repeat(40), 1, '[]', '[]', '{}', null, 'etag', new Date().toISOString(), new Date().toISOString(), false, null]);
  const byPr = await prsForBuild(svc.store.db, COMPANY, mixed, 'refs/pull/9991/merge');
  assert.equal(byPr.length, 1, `expected 1 PR for configured mixed-case project id, got ${byPr.length}: ${JSON.stringify(byPr)}`);
  assert.equal(byPr[0]!.repoId, 'r1');
  assert.equal(byPr[0]!.prId, 9991);
  const byRepo = await prsForBuild(svc.store.db, COMPANY, mixed, 'refs/heads/other');
  assert.equal(byRepo.length, 0, `repo isolation: expected 0 for unmatched source ref, got ${byRepo.length}`);
});

ok('ALR-688: link readers preserve exact confidence when any row in a logical link is exact, even if the authored representative is likely', async () => {
  const issue = addIssue(h!, 'ENG-893');
  const now = new Date().toISOString();
  // Authored representative row is `likely`; an unauthored twin in the same logical link is `exact`.
  const authoredId = randomUUID();
  await svc.store.db.execute(`INSERT INTO ${NS}.link (id,company_id,issue_id,kind,org,project_id,repo_id,external_id,source,confidence,author_agent_id,created_by_run_id,created_at,last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13)`, [authoredId, COMPANY, issue.id, 'pull_request', fake.org, fake.project.id, 'r1', '9893', 'tool', 'likely', AUTHOR_AGENT, '00000000-0000-4000-8000-00000000000a', now]);
  const exactId = randomUUID();
  await svc.store.db.execute(`INSERT INTO ${NS}.link (id,company_id,issue_id,kind,org,project_id,repo_id,external_id,source,confidence,author_agent_id,created_by_run_id,created_at,last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13)`, [exactId, COMPANY, issue.id, 'pull_request', fake.org, fake.project.id.toUpperCase(), 'r1', '9893', 'verified_created', 'exact', null, null, now]);
  const forIssue = (await svc.store.linksForIssue(COMPANY, issue.id)).filter((l) => l.externalId === '9893');
  assert.equal(forIssue.length, 1, JSON.stringify(forIssue));
  assert.equal(forIssue[0]!.confidence, 'exact', `exact confidence must be preserved, got ${JSON.stringify(forIssue)}`);
  const forObject = await svc.store.linksForObject(COMPANY, 'pull_request', fake.org, fake.project.id.toUpperCase(), 'r1', '9893');
  assert.equal(forObject.length, 1, JSON.stringify(forObject));
  assert.equal(forObject[0]!.confidence, 'exact');
});

ok('ALR-688: ado_pr_get includes failed builds stored with configured project casing without leaking another project', async () => {
  const cfg = upperConfig();
  const prId = 9688;
  const buildId = 6888;
  const sourceBranch = 'refs/heads/alice/alr-688-case';
  h!.configs.set(COMPANY, cfg);
  try {
    fake.addPr({ pullRequestId: prId, sourceRefName: sourceBranch });
    const nowIso = new Date().toISOString();
    await svc.store.upsertBuild(COMPANY, { org: fake.org, projectId: fake.project.id.toUpperCase(), buildId, status: 'completed', result: 'failed', sourceBranch }, nowIso);
    await svc.store.upsertBuild(COMPANY, { org: fake.org, projectId: 'totally-different-project-id', buildId, status: 'completed', result: 'succeeded', sourceBranch }, nowIso);

    const result = await run('ado_pr_get', { prId, repository: 'widgets' }, ctx(AUTHOR_AGENT));
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.deepEqual(data(result).builds, [{ buildId, status: 'completed', result: 'failed', url: null }]);
  } finally {
    h!.configs.set(COMPANY, parseConfig(baseConfig(fake)));
  }
});

ok('ALR-688: one scoped read returns the link and ledger authors, the first ledger author and only the verdicts on that commit, scoped like the separate reads', async () => {
  const issue = addIssue(h!, 'ENG-894');
  const now = new Date().toISOString();
  const prId = 9894;
  const ledgerAuthor = '00000000-0000-4000-8000-000000000033';
  const reviewer = '00000000-0000-4000-8000-000000000044';
  const head = 'c'.repeat(40);
  const otherHead = 'd'.repeat(40);
  await svc.store.addLink({ id: randomUUID(), companyId: COMPANY, issueId: issue.id, kind: 'pull_request', org: fake.org, projectId: fake.project.id.toUpperCase(), repoId: 'r1', externalId: String(prId), source: 'verified_created', confidence: 'exact', authorAgentId: AUTHOR_AGENT }, now);
  await svc.store.recordPrAuthor(COMPANY, fake.org, fake.project.id, 'r1', String(prId), ledgerAuthor, now);
  const verdict = (commit: string, agentId: string, at: string) => svc.store.addVerdict({ id: randomUUID(), companyId: COMPANY, org: fake.org, projectId: fake.project.id, repoId: 'r1', prId, commit, iteration: 1, agentId, fn: 'techlead', vote: 10, runId: null, at });
  await verdict(head, reviewer, now);
  await verdict(otherHead, reviewer, now);

  const facts = await svc.store.authorityAndVerdicts(COMPANY, fake.org, fake.project.id, 'r1', prId, head, issue.id);
  assert.deepEqual([...facts.authors].sort(), [AUTHOR_AGENT, ledgerAuthor].sort(), 'the link author and the ledger author are both authors');
  assert.equal(facts.prAuthorId, ledgerAuthor, 'the first ledger author');
  assert.deepEqual(facts.exactLinkAuthors, [AUTHOR_AGENT]);
  assert.deepEqual(facts.verdicts, await svc.store.verdictsFor(COMPANY, fake.project.id, 'r1', prId, head), 'the verdicts are those the separate read returns, for this commit only');
  assert.equal(facts.verdicts.length, 1);
  assert.deepEqual([...facts.authors].sort(), [...(await svc.store.authorsForObject(COMPANY, fake.org, fake.project.id, 'r1', String(prId)))].sort(), 'the authors are those the separate read returns');
  assert.equal(facts.prAuthorId, (await svc.store.prAuthor(COMPANY, fake.org, fake.project.id, 'r1', String(prId)))?.agentId ?? null);

  const empty = { authors: [], prAuthorId: null, exactLinkAuthors: [], verdicts: [], unresolved: false };
  assert.deepEqual(await svc.store.authorityAndVerdicts('00000000-0000-4000-8000-000000000099', fake.org, fake.project.id, 'r1', prId, head, issue.id), empty, 'another company sees nothing');
  const otherOrg = await svc.store.authorityAndVerdicts(COMPANY, `${fake.org}-other`, fake.project.id, 'r1', prId, head, issue.id);
  assert.deepEqual([otherOrg.authors, otherOrg.prAuthorId, otherOrg.exactLinkAuthors], [[], null, []], 'another org sees no author');
  assert.deepEqual(otherOrg.verdicts, await svc.store.verdictsFor(COMPANY, fake.project.id, 'r1', prId, head), 'verdicts keep the scope of verdictsFor (company, project, repository, pull request, commit)');
  assert.deepEqual(await svc.store.authorityAndVerdicts(COMPANY, fake.org, 'other-project', 'r1', prId, head, issue.id), empty, 'another project sees nothing');
  assert.deepEqual(await svc.store.authorityAndVerdicts(COMPANY, fake.org, fake.project.id, 'other-repo', prId, head, issue.id), empty, 'another repository sees nothing');
  assert.deepEqual(await svc.store.authorityAndVerdicts(COMPANY, fake.org, fake.project.id, 'r1', prId + 1, head, issue.id), empty, 'another pull request sees nothing');
  assert.deepEqual(await svc.store.authorityAndVerdicts(COMPANY, fake.org, fake.project.id, 'r1', prId, head, randomUUID()), { ...facts, exactLinkAuthors: [] }, 'another issue has no binding evidence');
  assert.deepEqual(await svc.store.authorityAndVerdicts(COMPANY, fake.org, fake.project.id, 'r1', prId, 'e'.repeat(40), issue.id), { ...facts, verdicts: [] }, 'an unknown commit has no verdicts; the authors are the pull request\'s');
});
