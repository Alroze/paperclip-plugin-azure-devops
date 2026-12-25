import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTestHarness } from '@paperclipai/plugin-sdk/testing';
import plugin from '../src/worker.ts';
import manifest from '../manifest.json' with { type: 'json' };
import { Store } from '../src/store.ts';
import { FakeAdo } from './fake-ado.ts';
import { AUTHOR_AGENT, CEO, REVIEWER_AGENT, OPERATOR_AGENT, OTHER_COMPANY, SECURITY, baseConfig, makeHarness, type Harness } from './test-host.ts';

const COMPANY = '11111111-2222-4333-8444-555555555555';
const PROJECT = randomUUID();
const ISSUE = randomUUID();
const FOREIGN = randomUUID();
const NAMED = randomUUID();
const BRANCH_AGENT = randomUUID(); // an author with no issue of its own, so only the branch can name one
let fake: FakeAdo;
let database: Harness | null;
let worker: ReturnType<typeof createTestHarness>;
let store: Store;
const reads: Array<[string, string | undefined]> = [];
const queries: string[] = [];
let readFailure: 'hidden' | 'forbidden' | null = null;
const args = { kind: 'pull_request', externalId: 918, repository: 'KippiOwl', issueId: ISSUE };
const run = (agentId = AUTHOR_AGENT, companyId = COMPANY) => ({ agentId, companyId, projectId: PROJECT, runId: randomUUID() });

test.before(async () => {
  fake = await new FakeAdo().start();
  database = await makeHarness(fake);
  if (!database) return;
  store = new Store(database.host.db);
  worker = createTestHarness({ manifest: manifest as never });
  const config = baseConfig(fake, { roles: { authorAgentIds: [AUTHOR_AGENT, BRANCH_AGENT], reviewerAgentIds: [REVIEWER_AGENT], operatorAgentIds: [OPERATOR_AGENT] } });
  worker.ctx.config.get = async (companyId) => {
    assert.ok(companyId === COMPANY || companyId === OTHER_COMPANY);
    return config;
  };
  worker.ctx.db.query = async (sql, params) => {
    queries.push(sql);
    return database!.host.db.query(sql, params);
  };
  worker.ctx.db.execute = (sql, params) => database!.host.db.execute(sql, params);
  worker.ctx.secrets.resolve = async (ref) => {
    assert.notEqual(typeof ref, 'string');
    return database!.secrets[(ref as { secretId: string }).secretId]!;
  };
  worker.ctx.http.fetch = async (url, init) => {
    const target = new URL(url);
    assert.equal(target.origin, 'https://dev.azure.com');
    assert.ok(target.pathname.startsWith(`/${fake.org}/`));
    return fetch(`${new URL(fake.base).origin}${target.pathname}${target.search}`, init);
  };
  worker.seed({ issues: [
    { id: ISSUE, companyId: COMPANY, projectId: PROJECT, identifier: 'TEST-15', status: 'in_progress', assigneeAgentId: AUTHOR_AGENT },
    { id: FOREIGN, companyId: OTHER_COMPANY, identifier: 'OTHER-15', status: 'in_progress', assigneeAgentId: AUTHOR_AGENT },
    { id: NAMED, companyId: COMPANY, identifier: 'TEST-16', status: 'todo', assigneeAgentId: null },
  ] as never });
  // The database holds the row whether or not the host lets the plugin read the issue.
  await database.pg.query('ALTER TABLE public.issues ADD COLUMN IF NOT EXISTS title text');
  await database.pg.query(`INSERT INTO public.issues (id, company_id, identifier, status, title) VALUES ($1,$2,'TEST-16','todo','Hidden title')`, [NAMED, COMPANY]);
  const get = worker.ctx.issues.get.bind(worker.ctx.issues);
  worker.ctx.issues.get = async (issueId, companyId) => {
    reads.push([issueId, companyId]);
    if (readFailure === 'hidden') return null;
    if (readFailure === 'forbidden') throw new Error('issues.read denied');
    return get(issueId, companyId);
  };
  fake.repos = [{ id: 'r1', name: 'KippiOwl', defaultBranch: 'refs/heads/main' }];
  for (const pullRequestId of [918, 923]) fake.addPr({ pullRequestId,
    sourceRefName: 'refs/heads/feature/link-create',
    repository: { id: 'r1', name: 'KippiOwl', project: fake.project },
  });
  await plugin.definition.setup(worker.ctx);
});

test.after(async () => { await database?.stop(); await fake.stop(); });
test.beforeEach(() => { reads.length = 0; queries.length = 0; readFailure = null; });
const check = (name: string, fn: () => Promise<void>) => test(name, async (context) => {
  if (!database) return context.skip('embedded Postgres not available');
  await fn();
});

check('worker links PRs 918 and 923 by UUID in the runtime company', async () => {
  for (const externalId of [918, 923]) {
    const result = await worker.executeTool('ado_link_create', { ...args, externalId, project: fake.project.id }, run());
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.match(result.content!, new RegExp(`Linked !${externalId} to TEST-15`));
  }
  assert.deepEqual(reads, [[ISSUE, COMPANY], [ISSUE, COMPANY]]);
  assert.ok(!queries.some((sql) => /public\.issues/.test(sql)));
  const links = await store.linksForIssue(COMPANY, ISSUE);
  assert.deepEqual(links.map((link) => link.externalId).sort(), ['918', '923']);
  assert.deepEqual(await store.linksForIssue(OTHER_COMPANY, ISSUE), []);
});

check('PR creation tool resolves an existing PR through the same explicit UUID and runtime company', async () => {
  const result = await worker.executeTool('ado_pr_create', { repository: 'KippiOwl', issueId: ISSUE,
    sourceBranch: 'feature/link-create', title: 'Link resolver coverage' }, run());
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.match(result.content!, /Found the open pull request !918/);
  assert.deepEqual(reads, [[ISSUE, COMPANY]]);
  assert.ok(!queries.some((sql) => /public\.issues/.test(sql)));
  assert.ok((await store.linksForIssue(COMPANY, ISSUE)).some((link) => link.externalId === '918'));
});

check('an identifier is not accepted as an explicit issue UUID', async () => {
  const calls = fake.calls.length;
  for (const tool of ['ado_link_create', 'ado_pr_create']) {
    const result = await worker.executeTool(tool, { ...args, issueId: 'TEST-15', sourceBranch: 'feature/link-create', title: 'Link' }, run());
    assert.equal(result.error, 'bad_request');
    assert.equal(result.content, 'issueId must be a UUID');
  }
  assert.deepEqual(reads, []);
  assert.equal(fake.calls.length, calls);
});

check('missing and foreign UUIDs fail before provider calls or writes in both resolver callers', async () => {
  for (const tool of ['ado_link_create', 'ado_pr_create']) {
    for (const issueId of [randomUUID(), FOREIGN]) {
      const calls = fake.calls.length;
      const result = await worker.executeTool(tool, { ...args, issueId, sourceBranch: 'feature/link-create', title: 'Link' }, run());
      assert.equal(result.error, 'issue_not_found');
      assert.equal(result.content, 'The plugin cannot read this issue. It may be missing, in another company, or private. Private issues cannot be linked by issueId, so use an open issue.');
      assert.deepEqual(reads.at(-1), [issueId, COMPANY]);
      assert.equal(fake.calls.length, calls);
      assert.deepEqual(await store.linksForIssue(COMPANY, issueId), []);
    }
  }
});

check('input cannot override the runtime company or agent', async () => {
  const calls = fake.calls.length;
  const foreign = await worker.executeTool('ado_link_create', { ...args, companyId: COMPANY }, run(AUTHOR_AGENT, OTHER_COMPANY));
  assert.equal(foreign.error, 'issue_not_found');
  assert.equal(foreign.content, 'The plugin cannot read this issue. It may be missing, in another company, or private. Private issues cannot be linked by issueId, so use an open issue.');
  assert.deepEqual(reads, [[ISSUE, OTHER_COMPANY]]);
  const otherAgent = await worker.executeTool('ado_link_create', { ...args, agentId: AUTHOR_AGENT }, run(REVIEWER_AGENT));
  assert.equal(otherAgent.error, 'not_your_issue');
  assert.equal(fake.calls.length, calls);
});

check('host-hidden issues and host authorization errors never fall back to SQL or run inference', async () => {
  const calls = fake.calls.length;
  const before = await store.linksForIssue(COMPANY, ISSUE);
  for (const failure of ['hidden', 'forbidden'] as const) {
    readFailure = failure;
    for (const [tool, agentId] of [['ado_link_create', AUTHOR_AGENT], ['ado_pr_create', AUTHOR_AGENT], ['ado_link_create', OPERATOR_AGENT]]) {
      const result = await worker.executeTool(tool, { ...args, sourceBranch: 'feature/test-15', title: 'Link' }, run(agentId));
      assert.equal(result.error, 'issue_not_found');
      assert.equal(result.content, 'The plugin cannot read this issue. It may be missing, in another company, or private. Private issues cannot be linked by issueId, so use an open issue.');
    }
  }
  assert.deepEqual(reads, Array.from({ length: 6 }, () => [ISSUE, COMPANY]));
  assert.ok(!queries.some((sql) => /public\.issues/.test(sql)));
  assert.equal(fake.calls.length, calls);
  assert.deepEqual(await store.linksForIssue(COMPANY, ISSUE), before);
});

check('operator may link but cannot claim another agent\'s authorship', async () => {
  const linked = await worker.executeTool('ado_link_create', args, run(OPERATOR_AGENT));
  assert.equal(linked.error, undefined, JSON.stringify(linked));
  const claimed = await worker.executeTool('ado_link_create', { ...args, author: true }, run(OPERATOR_AGENT));
  assert.equal(claimed.error, 'role_denied');
});

check('an issue named by the branch or title is used only when the host lets the plugin read it', async () => {
  for (const failure of ['hidden', 'forbidden', null] as const) {
    readFailure = failure; reads.length = 0;
    const sourceBranch = `alice/test-16-${failure ?? 'open'}`;
    const result = await worker.executeTool('ado_pr_create', { repository: 'KippiOwl', sourceBranch, title: 'Branch lookup' }, run(BRANCH_AGENT));
    assert.equal(result.error, undefined, JSON.stringify(result));
    const data = result.data as { prId: number; linkedIssue: string | null; warning?: string };
    const pr = fake.prs.get(data.prId)!;
    const written = `${pr.title}\n${pr.description}`;
    const linked = (await store.linksForIssue(COMPANY, NAMED)).map((link) => link.externalId);
    if (failure) {
      assert.equal(data.linkedIssue, null, failure);
      assert.equal(data.warning, 'no_issue_link');
      assert.ok(!JSON.stringify(result).includes(NAMED));
      assert.ok(!written.includes('TEST-16') && !written.includes(NAMED), 'nothing about the issue reaches Azure DevOps');
      // Pull request sync looks the branch and the title up again.
      pr.title = '[TEST-16] Branch lookup';
      const synced = await worker.executeTool('ado_pr_get', { prId: data.prId, repository: 'KippiOwl' }, run(BRANCH_AGENT));
      assert.equal(synced.error, undefined, JSON.stringify(synced));
      assert.deepEqual(await store.linksForIssue(COMPANY, NAMED), []);
      assert.ok(!(await store.linksForIssue(COMPANY, ISSUE)).some((link) => link.externalId === String(data.prId)), 'no other issue is linked instead');
    } else {
      assert.equal(data.linkedIssue, 'TEST-16');
      assert.ok(written.includes('TEST-16') && written.includes(NAMED));
      assert.deepEqual(linked, [String(data.prId)]);
    }
    assert.ok(reads.length > 0 && reads.every(([id, company]) => id === NAMED && company === COMPANY), 'the host was asked');
  }
});

// The run checked out a task the host does not show. The same agent also has an open task in progress, and the branch names another one.
async function hiddenCheckout(fn: (hidden: string, context: ReturnType<typeof run>) => Promise<void>): Promise<void> {
  const hidden = randomUUID(); const context = run();
  await database!.pg.query('ALTER TABLE public.issues ADD COLUMN IF NOT EXISTS checkout_run_id uuid, ADD COLUMN IF NOT EXISTS execution_run_id uuid');
  await database!.pg.query(`INSERT INTO public.issues (id, company_id, identifier, status, assignee_agent_id, title, checkout_run_id) VALUES ($1,$2,'PRIV-7','in_progress',$3,'Hidden title',$4)`, [hidden, COMPANY, AUTHOR_AGENT, context.runId]);
  try { await fn(hidden, context); } finally { await database!.pg.query('DELETE FROM public.issues WHERE id=$1', [hidden]); }
}

check('a hidden checked-out task: the pull request is opened without it, and no other task takes its place', () => hiddenCheckout(async (hidden, context) => {
  const before = await store.linksForIssue(COMPANY, ISSUE);
  const result = await worker.executeTool('ado_pr_create', { repository: 'KippiOwl', sourceBranch: 'alice/test-16-hidden-checkout', title: 'Checkout privacy' }, context);
  assert.equal(result.error, undefined, JSON.stringify(result));
  const data = result.data as { prId: number; created: boolean; linkedIssue: string | null; warning?: string };
  assert.equal(data.created, true);
  assert.equal(data.linkedIssue, null);
  assert.equal(data.warning, 'no_issue_link');
  const written = `${fake.prs.get(data.prId)!.title}\n${fake.prs.get(data.prId)!.description}`;
  assert.doesNotMatch(written, /PRIV-7|Hidden title|TEST-15|TEST-16/);
  assert.ok(!written.includes(hidden) && !written.includes(ISSUE) && !written.includes(NAMED));
  assert.doesNotMatch(JSON.stringify(result), /PRIV-7|Hidden title/);
  assert.deepEqual(await store.linksForIssue(COMPANY, hidden), []);
  assert.deepEqual(await store.linksForIssue(COMPANY, ISSUE), before);
  // Pull request sync still links an open task that the branch itself names, for every pull request; PR creation adds nothing to it.
  assert.ok((await store.linksForIssue(COMPANY, NAMED)).filter((link) => link.externalId === String(data.prId)).every((link) => link.source === 'branch'));
}));

check('a hidden checked-out task: linking is refused, and its links are still listed by id', () => hiddenCheckout(async (hidden, context) => {
  const before = await store.linksForIssue(COMPANY, ISSUE);
  const refused = await worker.executeTool('ado_link_create', { kind: 'pull_request', externalId: 923, repository: 'KippiOwl' }, context);
  assert.equal(refused.error, 'no_issue', JSON.stringify(refused));
  assert.deepEqual(await store.linksForIssue(COMPANY, hidden), []);
  assert.deepEqual(await store.linksForIssue(COMPANY, ISSUE), before);
  await store.addLink({ id: randomUUID(), companyId: COMPANY, issueId: hidden, kind: 'build', org: fake.org, projectId: fake.project.id, repoId: '', externalId: '77', source: 'tool', confidence: 'exact' }, new Date().toISOString());
  const listed = await worker.executeTool('ado_link_list', {}, context);
  assert.equal(listed.error, undefined, JSON.stringify(listed));
  assert.deepEqual((listed.data as { issue: string; links: unknown[] }).links, [{ kind: 'build', id: 77 }]);
  assert.equal((listed.data as { issue: string }).issue, hidden);
  assert.doesNotMatch(JSON.stringify(listed), /PRIV-7|Hidden title|TEST-15/);
}));
