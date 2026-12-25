// ALR-688: a link row is written with the configured project id and read with the id Azure DevOps reports. The two can differ in case
// only, and link lookups compared project ids case-sensitively, so the row was invisible to the reader. Each test fails on the code before the fix.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { FakeAdo } from './fake-ado.ts';
import { addIssue, AUTHOR_AGENT, baseConfig, COMPANY, makeHarness, type Harness } from './test-host.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner } from '../src/tools/index.ts';
import { parseConfig } from '../src/config.ts';
import { NS } from '../src/namespace.ts';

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
