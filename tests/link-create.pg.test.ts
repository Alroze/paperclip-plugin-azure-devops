import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTestHarness } from '@paperclipai/plugin-sdk/testing';
import plugin from '../src/worker.ts';
import manifest from '../manifest.json' with { type: 'json' };
import { Store } from '../src/store.ts';
import { FakeAdo } from './fake-ado.ts';
import { AUTHOR_AGENT, REVIEWER_AGENT, OPERATOR_AGENT, OTHER_COMPANY, baseConfig, makeHarness, type Harness } from './test-host.ts';

const COMPANY = 'fcd4e7b2-1590-4bef-9fc8-26b143044ec4';
const PROJECT = randomUUID();
const ISSUE = randomUUID();
const FOREIGN = randomUUID();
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
  const config = baseConfig(fake);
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
    { id: ISSUE, companyId: COMPANY, projectId: PROJECT, identifier: 'ALR-15', status: 'in_progress', assigneeAgentId: AUTHOR_AGENT },
    { id: FOREIGN, companyId: OTHER_COMPANY, identifier: 'OTHER-15', status: 'in_progress', assigneeAgentId: AUTHOR_AGENT },
  ] as never });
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

check('ALR-168: worker links PRs 918 and 923 by UUID in the runtime company', async () => {
  for (const externalId of [918, 923]) {
    const result = await worker.executeTool('ado_link_create', { ...args, externalId, project: fake.project.id }, run());
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.match(result.content!, new RegExp(`Linked !${externalId} to ALR-15`));
  }
  assert.deepEqual(reads, [[ISSUE, COMPANY], [ISSUE, COMPANY]]);
  assert.ok(!queries.some((sql) => /public\.issues/.test(sql)));
  const links = await store.linksForIssue(COMPANY, ISSUE);
  assert.deepEqual(links.map((link) => link.externalId).sort(), ['918', '923']);
  assert.deepEqual(await store.linksForIssue(OTHER_COMPANY, ISSUE), []);
});

check('ALR-168: PR creation tool resolves an existing PR through the same explicit UUID and runtime company', async () => {
  const result = await worker.executeTool('ado_pr_create', { repository: 'KippiOwl', issueId: ISSUE,
    sourceBranch: 'feature/link-create', title: 'Link resolver coverage' }, run());
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.match(result.content!, /Found the open pull request !918/);
  assert.deepEqual(reads, [[ISSUE, COMPANY]]);
  assert.ok(!queries.some((sql) => /public\.issues/.test(sql)));
  assert.ok((await store.linksForIssue(COMPANY, ISSUE)).some((link) => link.externalId === '918'));
});

check('ALR-168: an identifier is not accepted as an explicit issue UUID', async () => {
  const calls = fake.calls.length;
  for (const tool of ['ado_link_create', 'ado_pr_create']) {
    const result = await worker.executeTool(tool, { ...args, issueId: 'ALR-15', sourceBranch: 'feature/link-create', title: 'Link' }, run());
    assert.equal(result.error, 'bad_request');
    assert.equal(result.content, 'issueId must be a UUID');
  }
  assert.deepEqual(reads, []);
  assert.equal(fake.calls.length, calls);
});

check('ALR-168: missing and foreign UUIDs fail before provider calls or writes in both resolver callers', async () => {
  for (const tool of ['ado_link_create', 'ado_pr_create']) {
    for (const issueId of [randomUUID(), FOREIGN]) {
      const calls = fake.calls.length;
      const result = await worker.executeTool(tool, { ...args, issueId, sourceBranch: 'feature/link-create', title: 'Link' }, run());
      assert.equal(result.error, 'issue_not_found');
      assert.equal(result.content, 'The plugin cannot read this issue. It may be missing, in another company, or private. Private issues cannot be linked, so use an open issue.');
      assert.deepEqual(reads.at(-1), [issueId, COMPANY]);
      assert.equal(fake.calls.length, calls);
      assert.deepEqual(await store.linksForIssue(COMPANY, issueId), []);
    }
  }
});

check('ALR-168: input cannot override the runtime company or agent', async () => {
  const calls = fake.calls.length;
  const foreign = await worker.executeTool('ado_link_create', { ...args, companyId: COMPANY }, run(AUTHOR_AGENT, OTHER_COMPANY));
  assert.equal(foreign.error, 'issue_not_found');
  assert.equal(foreign.content, 'The plugin cannot read this issue. It may be missing, in another company, or private. Private issues cannot be linked, so use an open issue.');
  assert.deepEqual(reads, [[ISSUE, OTHER_COMPANY]]);
  const otherAgent = await worker.executeTool('ado_link_create', { ...args, agentId: AUTHOR_AGENT }, run(REVIEWER_AGENT));
  assert.equal(otherAgent.error, 'not_your_issue');
  assert.equal(fake.calls.length, calls);
});

check('ALR-168: host-hidden issues and host authorization errors never fall back to SQL or run inference', async () => {
  const calls = fake.calls.length;
  const before = await store.linksForIssue(COMPANY, ISSUE);
  for (const failure of ['hidden', 'forbidden'] as const) {
    readFailure = failure;
    for (const [tool, agentId] of [['ado_link_create', AUTHOR_AGENT], ['ado_pr_create', AUTHOR_AGENT], ['ado_link_create', OPERATOR_AGENT]]) {
      const result = await worker.executeTool(tool, { ...args, sourceBranch: 'feature/alr-15', title: 'Link' }, run(agentId));
      assert.equal(result.error, 'issue_not_found');
      assert.equal(result.content, 'The plugin cannot read this issue. It may be missing, in another company, or private. Private issues cannot be linked, so use an open issue.');
    }
  }
  assert.deepEqual(reads, Array.from({ length: 6 }, () => [ISSUE, COMPANY]));
  assert.ok(!queries.some((sql) => /public\.issues/.test(sql)));
  assert.equal(fake.calls.length, calls);
  assert.deepEqual(await store.linksForIssue(COMPANY, ISSUE), before);
});

check('ALR-168: operator may link but cannot claim another agent\'s authorship', async () => {
  const linked = await worker.executeTool('ado_link_create', args, run(OPERATOR_AGENT));
  assert.equal(linked.error, undefined, JSON.stringify(linked));
  const claimed = await worker.executeTool('ado_link_create', { ...args, author: true }, run(OPERATOR_AGENT));
  assert.equal(claimed.error, 'role_denied');
});
