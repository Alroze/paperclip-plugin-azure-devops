import test from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS } from '../src/tools/catalog.ts';
import { botRolesFor, toolAllowedForBot, toolsForBot } from '../src/connector/roles.ts';
import { clearMintedTokens, connectionAuthHeader } from '../src/connector/auth.ts';
import { handleConnectorCall, registerConnector } from '../src/connector/register.ts';
import { connectionInfoFrom, loadConnectionInfo } from '../src/connector/background.ts';
import { appDefinition } from '../src/connector/app-def.ts';
import { parseConfig, validateConfig } from '../src/config.ts';
import { Service } from '../src/service.ts';
import type { Host } from '../src/host.ts';

const G1 = '11111111-2222-3333-4444-555555555555', G2 = '22222222-2222-3333-4444-555555555555', COMPANY = '33333333-2222-3333-4444-555555555555';
const SECRET = 'super-secret-client-value';

function fakeFetch(calls: Array<{ url: string; auth?: string; body?: string }>, tokenStatus = 200) {
  return async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
    const headers = new Headers();
    calls.push({ url, auth: init?.headers?.authorization, body: init?.body });
    if (url.includes('login.microsoftonline.com')) return tokenStatus === 200 ? new Response(JSON.stringify({ access_token: 'minted-token', expires_in: 3600 }), { status: 200, headers }) : new Response('{}', { status: tokenStatus });
    return new Response(JSON.stringify({ authenticatedUser: { id: 'u1', providerDisplayName: 'Bot' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}
const cfgRaw = { organization: { name: 'acme' } };

function service(calls: Array<{ url: string; auth?: string; body?: string }>, extra: Partial<Host> = {}) {
  const logs: string[] = [];
  let now = 1_000_000;
  const host = {
    db: { query: async () => [], execute: async () => ({ rowCount: 0 }) }, now: () => now, uuid: () => 'u',
    log: { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m) },
    fetch: fakeFetch(calls) as never, config: async () => parseConfig(cfgRaw), configuredCompanies: async () => [COMPANY],
    resolveSecret: async () => { throw new Error('settings secrets must not be read for a connection identity'); },
    ...extra,
  } as unknown as Host;
  return { svc: new Service(host), logs, advance: (ms: number) => { now += ms; } };
}

test('role filtering: each bot role lists only its tools, and the lists differ', () => {
  const author = toolsForBot('author').map((t) => t.name), reviewer = toolsForBot('reviewer').map((t) => t.name);
  assert.ok(author.length > 0 && reviewer.length > 0);
  assert.ok(!author.includes('ado_pr_review_post') || botRolesFor(TOOLS.find((t) => t.name === 'ado_pr_review_post')!).includes('author'));
  for (const t of TOOLS) {
    assert.equal(author.includes(t.name), botRolesFor(t).includes('author'), t.name);
    assert.equal(reviewer.includes(t.name), botRolesFor(t).includes('reviewer'), t.name);
    assert.ok(botRolesFor(t).length >= 1, `${t.name} is available to some role`);
  }
  assert.deepEqual(toolsForBot(null), []);
  assert.ok(!reviewer.some((n) => TOOLS.find((t) => t.name === n)!.role === 'author'));
  assert.ok(!author.some((n) => TOOLS.find((t) => t.name === n)!.role === 'reviewer'));
  for (const t of toolsForBot('author')) assert.ok(['read', 'write'].includes(t.risk));
});

test('PAT becomes Basic with an empty user name', async () => {
  const h = await connectionAuthHeader({ id: 'c', methodKey: 'pat', settings: {}, credential: { kind: 'api_key', value: 'abc' } }, { fetch: fakeFetch([]) as never });
  assert.equal(h, 'Basic ' + Buffer.from(':abc').toString('base64'));
});

test('service principal: mints once, caches in memory, re-mints when the secret changes or time passes, hides the secret on failure', async () => {
  clearMintedTokens();
  const calls: Array<{ url: string; auth?: string; body?: string }> = [];
  let t = 1000;
  const conn = (value: string) => ({ id: 'c1', methodKey: 'service-principal', settings: { tenantId: G1, clientId: G2, botRole: 'author' }, credential: { kind: 'api_key' as const, value } });
  const deps = { fetch: fakeFetch(calls) as never, now: () => t };
  assert.equal(await connectionAuthHeader(conn(SECRET), deps), 'Bearer minted-token');
  await connectionAuthHeader(conn(SECRET), deps);
  assert.equal(calls.length, 1, 'cached');
  assert.ok(calls[0]!.url.includes(`/${G1}/oauth2/v2.0/token`));
  assert.ok(calls[0]!.body!.includes('grant_type=client_credentials') && calls[0]!.body!.includes('499b84ac-1321-427f-aa17-267ca6975798'));
  await connectionAuthHeader(conn('another-secret'), deps);
  assert.equal(calls.length, 2, 'new secret re-mints');
  t += 3_600_000;
  await connectionAuthHeader(conn(SECRET), deps);
  assert.equal(calls.length, 3, 'expired re-mints');
  clearMintedTokens();
  await assert.rejects(connectionAuthHeader(conn(SECRET), { fetch: fakeFetch([], 401) as never }), (e: Error) => /Entra rejected/.test(e.message) && !e.message.includes(SECRET));
  await assert.rejects(connectionAuthHeader({ ...conn(SECRET), settings: { tenantId: 'x', clientId: G2 } }, deps), /GUID/);
});

test('OAuth credentials from the host become a Bearer header; missing credentials are refused', async () => {
  assert.equal(await connectionAuthHeader({ id: 'c', methodKey: 'microsoft', settings: {}, credential: { kind: 'oauth', accessToken: 'at' } }, { fetch: fakeFetch([]) as never }), 'Bearer at');
  await assert.rejects(connectionAuthHeader({ id: 'c', methodKey: 'pat', settings: {} }, { fetch: fakeFetch([]) as never }), /no credential/);
});

test('a connector call runs as the connection identity, never reads settings secrets, and logs no credential', async () => {
  const calls: Array<{ url: string; auth?: string; body?: string }> = [];
  const { svc, logs } = service(calls);
  const spec = TOOLS.find((t) => botRolesFor(t).includes('reviewer') && !botRolesFor(t).includes('author'))!;
  const out = await handleConnectorCall(svc, async (_n, _p, ctx) => {
    const r = await svc.api(ctx.companyId, parseConfig(cfgRaw), 'reviewer').connectionData();
    return { content: JSON.stringify(r) };
  }, spec, {}, { agentId: 'a', runId: 'r', companyId: COMPANY, connection: { id: 'c1', appSlug: 'azure-devops', methodKey: 'pat', settings: { botRole: 'reviewer' }, credential: { kind: 'api_key', value: 'pat-value' } } });
  assert.equal(out.error, undefined);
  const ado = calls.find((c) => c.url.includes('dev.azure.com'))!;
  assert.equal(ado.auth, 'Basic ' + Buffer.from(':pat-value').toString('base64'));
  assert.ok(!JSON.stringify(logs).includes('pat-value'));
  assert.ok(!JSON.stringify(out).includes('pat-value'));
});

test('call-time role enforcement: a reviewer connection refuses an author tool and vice versa; no role refuses everything', async () => {
  const { svc } = service([]);
  const run = async () => ({ content: 'ran' });
  const authorTool = TOOLS.find((t) => botRolesFor(t).join() === 'author')!, reviewerTool = TOOLS.find((t) => botRolesFor(t).join() === 'reviewer')!;
  const ctx = (botRole?: string) => ({ agentId: 'a', runId: 'r', companyId: COMPANY, connection: { id: 'c', appSlug: 'azure-devops', methodKey: 'pat', settings: botRole ? { botRole } : {}, credential: { kind: 'api_key' as const, value: 'x' } } });
  assert.equal((await handleConnectorCall(svc, run, authorTool, {}, ctx('reviewer'))).error, 'role_denied');
  assert.equal((await handleConnectorCall(svc, run, reviewerTool, {}, ctx('author'))).error, 'role_denied');
  assert.equal((await handleConnectorCall(svc, run, authorTool, {}, ctx('author'))).content, 'ran');
  assert.equal((await handleConnectorCall(svc, run, authorTool, {}, ctx())).error, 'connection_not_configured');
  assert.ok(toolAllowedForBot(authorTool, 'author') && !toolAllowedForBot(authorTool, null));
});

test('registerConnector registers every tool and a dynamic lister; hosts without connectors are left alone', async () => {
  const { svc } = service([]);
  const seen: string[] = []; let lister: ((c: { settings: Record<string, unknown> }) => Promise<unknown[]>) | undefined;
  assert.equal(registerConnector({}, svc, async () => ({})), false);
  assert.equal(registerConnector({ connectors: { register: (_s, n) => { seen.push(n); }, listTools: (_s, fn) => { lister = fn as never; } } }, svc, async () => ({})), true);
  assert.equal(seen.length, TOOLS.length);
  assert.equal((await lister!({ settings: { botRole: 'reviewer' } })).length, toolsForBot('reviewer').length);
  assert.deepEqual(await lister!({ settings: {} }), []);
});

test('background work: a chosen connection is used when the host can deliver it; otherwise the settings identity stays', async () => {
  const calls: Array<{ url: string; auth?: string }> = [];
  const cfg = parseConfig({ ...cfgRaw, background: { author: { connectionId: G1 }, reviewer: { connectionId: 'not-a-uuid' } } });
  assert.deepEqual(cfg.background, { author: { connectionId: G1 } });
  const { svc } = service(calls, { connectionCredential: async () => ({ id: G1, methodKey: 'pat', settings: {}, credential: { kind: 'api_key', value: 'bg-pat' } }) });
  assert.equal(svc.identitySource(cfg, 'author'), 'connection');
  assert.equal(svc.identitySource(cfg, 'reviewer'), 'settings');
  await svc.api(COMPANY, cfg, 'author').connectionData();
  assert.equal(calls.find((c) => c.url.includes('dev.azure.com'))!.auth, 'Basic ' + Buffer.from(':bg-pat').toString('base64'));
  const old = service([]);
  assert.equal(old.svc.identitySource(cfg, 'author'), 'connection_unavailable');
  assert.equal(old.svc.backgroundConnectionId(cfg, 'author'), null);
});

test('a role with a background connection needs no identity in the settings; others still do', () => {
  const only = (c: object) => validateConfig(parseConfig({ organization: { name: 'acme' }, ...c })).errors;
  assert.ok(only({}).some((e) => /author/.test(e)));
  const ok = only({ background: { author: { connectionId: G1 }, reviewer: { connectionId: G2 } } });
  assert.ok(!ok.some((e) => /^(author|reviewer):/.test(e)), ok.join('; '));
});

test('connectionInfoFrom joins metadata and credential, and only for company-owned enabled connections of this connector', () => {
  const sum = (over: object = {}) => ({ id: 'c', name: 'n', appSlug: 'azure-devops', methodKey: 'pat', ownership: 'company' as const, health: 'healthy', enabled: true, settings: { botRole: 'author' }, ...over });
  assert.equal(connectionInfoFrom(sum(), { kind: 'api_key', value: 'v' })?.credential?.kind, 'api_key');
  assert.equal(connectionInfoFrom(sum({ methodKey: 'microsoft' }), { kind: 'oauth', accessToken: 'a', expiresAt: '2030-01-01T00:00:00Z' })?.credential?.kind, 'oauth');
  assert.equal(connectionInfoFrom(sum({ ownership: 'personal' }), { kind: 'api_key', value: 'v' }), null);
  assert.equal(connectionInfoFrom(sum({ enabled: false }), { kind: 'api_key', value: 'v' }), null);
  assert.equal(connectionInfoFrom(sum({ appSlug: 'default' }), { kind: 'api_key', value: 'v' }), null);
  assert.equal(connectionInfoFrom(sum(), { kind: 'x' }), null);
  assert.equal(connectionInfoFrom(undefined, null), null);
});

test('manifest connector surface: all three methods are published, tool names untouched', async () => {
  const def = appDefinition();
  assert.deepEqual(def.methods.map((m) => m.key), ['microsoft', 'service-principal', 'pat']);
  assert.deepEqual(appDefinition(false).methods.map((m) => m.key), ['service-principal', 'pat']);
  for (const m of def.methods) { assert.equal(m.transport, 'plugin'); assert.deepEqual(m.tools, { kind: 'dynamic' }); assert.ok(((m as { credentialFields?: Array<{ secret: boolean; type: string }> }).credentialFields ?? []).every((f) => f.secret === true && f.type === 'password')); }
  const manifest = (await import('../manifest.json', { with: { type: 'json' } })).default as { tools: Array<{ name: string }>; capabilities: string[]; apps: unknown[] };
  for (const c of ['connectors.provide', 'agent.tools.register', 'connections.credentials.read', 'git.credentials.provide', 'git.pull-requests.resolve']) assert.ok(manifest.capabilities.includes(c), c);
  assert.equal(manifest.apps.length, 1);
  assert.deepEqual(manifest.tools.map((t) => t.name), TOOLS.map((t) => t.name));
});
