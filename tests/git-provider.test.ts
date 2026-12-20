import test from 'node:test';
import assert from 'node:assert/strict';
import { findPullRequests, inScope, pullRequestRecord, resolveGitCredential, resolvePullRequest } from '../src/connector/git.ts';
import { parseGitRemote } from '../src/ado/urls.ts';
import { parseConfig } from '../src/config.ts';
import { Service, BACKGROUND_CREDENTIAL_MEMO_MS } from '../src/service.ts';
import { loadConnectionInfo } from '../src/connector/background.ts';
import { connectionAuthHeader } from '../src/connector/auth.ts';
import { AdoApi } from '../src/ado/api.ts';
import type { Host } from '../src/host.ts';

const G = '11111111-2222-3333-4444-555555555555', COMPANY = '33333333-2222-3333-4444-555555555555', CONN = '44444444-2222-3333-4444-555555555555';
const cfgRaw = { organization: { name: 'acme' }, projects: [{ projectId: G, name: 'Proj', repositories: ['app'] }], identities: { author: { kind: 'pat', patRef: { type: 'secret_ref', secretId: 's1' } }, reviewer: { kind: 'pat', patRef: { type: 'secret_ref', secretId: 's2' } } } };

function service(extra: Partial<Host> = {}, raw: object = cfgRaw) {
  const calls: Array<{ url: string; auth?: string }> = [], logs: string[] = [];
  let now = 1_000_000;
  const prs: object[] = [];
  const host = {
    db: { query: async () => [], execute: async () => ({ rowCount: 0 }) }, now: () => now, uuid: () => 'u',
    log: { info: (m: string) => logs.push(m), warn: (m: string, x?: object) => logs.push(m + JSON.stringify(x ?? {})), error: (m: string) => logs.push(m) },
    fetch: (async (url: string, init?: { headers?: Record<string, string> }) => {
      calls.push({ url, auth: init?.headers?.authorization });
      const body = url.includes('pullrequests/') ? prs[0] : url.includes('pullrequests') ? { value: prs } : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as never,
    config: async () => parseConfig(raw), configuredCompanies: async () => [COMPANY],
    resolveSecret: async (_c: string, ref: { secretId: string }) => `pat-of-${ref.secretId}`,
    ...extra,
  } as unknown as Host;
  return { svc: new Service(host), calls, logs, prs, advance: (ms: number) => { now += ms; } };
}

test('git remotes: both host forms, with or without user info and .git; anything else is rejected', () => {
  assert.deepEqual(parseGitRemote('https://acme@dev.azure.com/acme/Proj/_git/app'), { org: 'acme', project: 'Proj', repo: 'app', hostForm: 'dev.azure.com' });
  assert.deepEqual(parseGitRemote('https://acme.visualstudio.com/DefaultCollection/Proj/_git/app.git'), { org: 'acme', project: 'Proj', repo: 'app', hostForm: 'visualstudio.com' });
  assert.deepEqual(parseGitRemote('https://dev.azure.com/acme/_git/app'), { org: 'acme', project: 'app', repo: 'app', hostForm: 'dev.azure.com' });
  for (const bad of ['http://dev.azure.com/acme/Proj/_git/app', 'https://evil.example/acme/Proj/_git/app', 'https://dev.azure.com/acme/Proj', 'ssh://git@ssh.dev.azure.com/v3/acme/Proj/app', 'nope']) assert.equal(parseGitRemote(bad), null, bad);
});

test('credentials are handed out only inside the configured organization, project and repositories', async () => {
  const { svc } = service();
  const ask = (remoteUrl: string) => resolveGitCredential(svc, { companyId: COMPANY, providerKey: 'azure-devops', host: 'dev.azure.com', remoteUrl, operation: 'write' });
  const ok = await ask('https://dev.azure.com/acme/Proj/_git/app');
  assert.equal(ok?.authorizationHeader, 'Basic ' + Buffer.from(':pat-of-s1').toString('base64'));
  assert.equal(await ask('https://dev.azure.com/other/Proj/_git/app'), null, 'other organization');
  assert.equal(await ask('https://dev.azure.com/acme/Other/_git/app'), null, 'project not selected');
  assert.equal(await ask('https://dev.azure.com/acme/Proj/_git/secret-repo'), null, 'repository not selected');
  assert.equal(await ask('https://github.com/acme/x'), null);
  const unconfigured = service({ config: async () => null });
  assert.equal(await resolveGitCredential(unconfigured.svc, { companyId: COMPANY, providerKey: 'azure-devops', host: 'dev.azure.com', remoteUrl: 'https://dev.azure.com/acme/Proj/_git/app', operation: 'read' }), null);
});

test('git credential uses the author background connection and never logs it', async () => {
  const raw = { ...cfgRaw, background: { author: { connectionId: CONN } } };
  const { svc, logs } = service({ connectionCredential: async () => ({ id: CONN, methodKey: 'microsoft', settings: {}, credential: { kind: 'oauth', accessToken: 'bg-oauth-token' } }) }, raw);
  const r = await resolveGitCredential(svc, { companyId: COMPANY, providerKey: 'azure-devops', host: 'dev.azure.com', remoteUrl: 'https://dev.azure.com/acme/Proj/_git/app', operation: 'read' });
  assert.equal(r?.authorizationHeader, 'Bearer bg-oauth-token');
  assert.ok(!JSON.stringify(logs).includes('bg-oauth-token'));
  const failing = service({ connectionCredential: async () => { throw new Error('boom bg-secret'); } }, raw);
  assert.equal(await resolveGitCredential(failing.svc, { companyId: COMPANY, providerKey: 'azure-devops', host: 'dev.azure.com', remoteUrl: 'https://dev.azure.com/acme/Proj/_git/app', operation: 'read' }), null);
  assert.ok(!JSON.stringify(failing.logs).includes('bg-secret'));
});

const pr = (over: object = {}) => ({ pullRequestId: 7, status: 'active', title: 't', sourceRefName: 'refs/heads/feat', targetRefName: 'refs/heads/main', lastMergeSourceCommit: { commitId: 'AAA' }, lastMergeCommit: { commitId: 'MMM' }, repository: { id: 'r', name: 'app', project: { id: G, name: 'Proj' } }, ...over });

test('pull request mapping: active open, draft, completed merged with merge commit, abandoned closed', () => {
  const rec = (o: object) => pullRequestRecord('acme', 'dev.azure.com', 'Proj', pr(o) as never);
  assert.deepEqual(rec({}), { url: 'https://dev.azure.com/acme/Proj/_git/app/pullrequest/7', number: 7, state: 'open', headRef: 'refs/heads/feat', headSha: 'AAA', baseRef: 'refs/heads/main', mergeCommitSha: null });
  assert.equal(rec({ isDraft: true }).state, 'draft');
  assert.deepEqual([rec({ status: 'completed' }).state, rec({ status: 'completed' }).mergeCommitSha], ['merged', 'MMM']);
  assert.equal(rec({ status: 'abandoned' }).state, 'closed');
  assert.equal(rec({ status: 'abandoned' }).mergeCommitSha, null);
});

test('resolve and find pull requests stay inside the configured scope', async () => {
  const { svc, prs } = service();
  prs.push(pr());
  const r = await resolvePullRequest(svc, { companyId: COMPANY, url: 'https://dev.azure.com/acme/Proj/_git/app/pullrequest/7' });
  assert.equal(r?.state, 'open');
  assert.equal(await resolvePullRequest(svc, { companyId: COMPANY, url: 'https://dev.azure.com/other/Proj/_git/app/pullrequest/7' }), null);
  assert.equal(await resolvePullRequest(svc, { companyId: COMPANY, url: 'https://dev.azure.com/acme/Proj/_git/other/pullrequest/7' }), null);
  prs.length = 0; prs.push(pr(), pr({ pullRequestId: 8, lastMergeSourceCommit: { commitId: 'BBB' } }), pr({ pullRequestId: 9, status: 'completed', lastMergeSourceCommit: { commitId: 'CCC' }, lastMergeCommit: { commitId: 'aaa' } }), pr({ pullRequestId: 10, targetRefName: 'refs/heads/dev' }));
  const found = await findPullRequests(svc, { companyId: COMPANY, repoUrl: 'https://dev.azure.com/acme/Proj/_git/app', headSha: 'aaa', baseRef: 'main' });
  assert.deepEqual(found.pullRequests.map((p) => p.number), [7, 9]);
  assert.equal(found.complete, true);
  assert.deepEqual((await findPullRequests(svc, { companyId: COMPANY, repoUrl: 'https://dev.azure.com/zzz/Proj/_git/app', headSha: 'aaa', baseRef: null })), { pullRequests: [], complete: true });
  assert.ok(inScope(parseConfig(cfgRaw), { org: 'ACME', project: 'proj', repo: 'APP' }));
});

test('OAuth credential: bearer token used per call; an expired token is refused', async () => {
  const f = (async () => new Response('{}')) as never;
  assert.equal(await connectionAuthHeader({ id: 'c', methodKey: 'microsoft', settings: {}, credential: { kind: 'oauth', accessToken: 'tok', expiresAt: new Date(Date.now() + 60_000).toISOString() } }, { fetch: f }), 'Bearer tok');
  await assert.rejects(connectionAuthHeader({ id: 'c', methodKey: 'microsoft', settings: {}, credential: { kind: 'oauth', accessToken: 'tok', expiresAt: new Date(Date.now() - 1000).toISOString() } }, { fetch: f }), (e: Error) => /expired/.test(e.message) && !e.message.includes('tok'));
});

test('background credential: read from the host again after the short window, never held across jobs, a new token is used', async () => {
  let reads = 0;
  const raw = { ...cfgRaw, background: { reviewer: { connectionId: CONN } } };
  const { svc, calls, advance } = service({ connectionCredential: async () => ({ id: CONN, methodKey: 'microsoft', settings: {}, credential: { kind: 'oauth', accessToken: `token-${++reads}` } }) }, raw);
  const cfg = parseConfig(raw);
  const api = svc.api(COMPANY, cfg, 'reviewer');
  await api.listRepos('Proj'); await api.listRepos('Proj');
  assert.equal(reads, 1, 'one read serves one burst');
  advance(BACKGROUND_CREDENTIAL_MEMO_MS + 1);
  await api.listRepos('Proj');
  assert.equal(reads, 2, 'read again after the window');
  assert.deepEqual(calls.map((c) => c.auth), ['Bearer token-1', 'Bearer token-1', 'Bearer token-2']);
  assert.ok(BACKGROUND_CREDENTIAL_MEMO_MS <= 10_000);
  assert.ok(api instanceof AdoApi);
});

test('loadConnectionInfo never asks for a personal connection credential', async () => {
  let asked = 0;
  const api = { list: async () => [{ id: CONN, name: 'n', appSlug: 'azure-devops', methodKey: 'pat', ownership: 'personal' as const, health: 'healthy', enabled: true, settings: {} }], getCredential: async () => { asked++; return { kind: 'api_key', value: 'x' }; } };
  assert.equal(await loadConnectionInfo(api, COMPANY, CONN), null);
  assert.equal(asked, 0);
  const company = { ...api, list: async () => [{ id: CONN, name: 'n', appSlug: 'azure-devops', methodKey: 'pat', ownership: 'company' as const, health: 'healthy', enabled: true, settings: { botRole: 'author' } }] };
  assert.equal((await loadConnectionInfo(company, COMPANY, CONN))?.credential?.kind, 'api_key');
  assert.equal(asked, 1);
  assert.equal(await loadConnectionInfo(company, COMPANY, 'missing'), null);
});
