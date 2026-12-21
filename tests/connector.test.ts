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
  assert.deepEqual(def.methods.map((m) => m.key), ['service-principal', 'microsoft', 'pat']);
  assert.deepEqual(appDefinition(false).methods.map((m) => m.key), ['service-principal', 'pat']);
  for (const m of def.methods) { assert.equal(m.transport, 'plugin'); assert.deepEqual(m.tools, { kind: 'dynamic' }); assert.ok(((m as { credentialFields?: Array<{ secret: boolean; type: string }> }).credentialFields ?? []).every((f) => f.secret === true && f.type === 'password')); }
  const manifest = (await import('../manifest.json', { with: { type: 'json' } })).default as { tools: Array<{ name: string }>; capabilities: string[]; apps: unknown[] };
  for (const c of ['connectors.provide', 'agent.tools.register', 'connections.credentials.read', 'git.credentials.provide', 'git.pull-requests.resolve']) assert.ok(manifest.capabilities.includes(c), c);
  assert.equal(manifest.apps.length, 1);
  assert.deepEqual(manifest.tools.map((t) => t.name), TOOLS.map((t) => t.name));
});

const AUTHOR_TOOL = () => TOOLS.find((t) => botRolesFor(t).join() === 'author')!;
const REVIEWER_TOOL = () => TOOLS.find((t) => botRolesFor(t).join() === 'reviewer')!;
const SHARED_TOOL = () => TOOLS.find((t) => botRolesFor(t).length === 2)!;
const bothPat = (values: Record<string, string>) => ({ id: 'cb', methodKey: 'pat', settings: { botRole: 'both' }, credential: { kind: 'api_key' as const, value: Object.values(values)[0]!, values } });
const basic = (v: string) => 'Basic ' + Buffer.from(`:${v}`).toString('base64');

test('both-roles PAT connection: each role signs in with its own token', async () => {
  const conn = bothPat({ author_pat: 'author-token', reviewer_pat: 'reviewer-token' });
  assert.equal(await connectionAuthHeader(conn, { fetch: fakeFetch([]) as never }, 'author'), basic('author-token'));
  assert.equal(await connectionAuthHeader(conn, { fetch: fakeFetch([]) as never }, 'reviewer'), basic('reviewer-token'));
});

test('both-roles connection lists the tools of both roles, a single role lists only its own', async () => {
  assert.equal(toolsForBot(['author', 'reviewer']).length, TOOLS.length);
  assert.ok(toolsForBot(['author']).length < TOOLS.length);
  const { svc } = service([]);
  let lister: ((c: { settings: Record<string, unknown> }) => Promise<unknown[]>) | undefined;
  registerConnector({ connectors: { register: () => undefined, listTools: (_s, fn) => { lister = fn as never; } } }, svc, async () => ({}));
  assert.equal((await lister!({ settings: { botRole: 'both' } })).length, TOOLS.length);
});

test('both-roles connection runs each tool as the role that may run it, with that role credential', async () => {
  const calls: Array<{ url: string; auth?: string }> = [];
  const { svc } = service(calls);
  const conn = { id: 'cb', appSlug: 'azure-devops', methodKey: 'pat', settings: { botRole: 'both' }, credential: { kind: 'api_key' as const, value: 'author-token', values: { author_pat: 'author-token', reviewer_pat: 'reviewer-token' } } };
  for (const [spec, role, token] of [[AUTHOR_TOOL(), 'author', 'author-token'], [REVIEWER_TOOL(), 'reviewer', 'reviewer-token']] as const) {
    calls.length = 0;
    const out = await handleConnectorCall(svc, async (_n, _p, ctx) => ({ content: JSON.stringify(await svc.api(ctx.companyId, parseConfig(cfgRaw), role).connectionData()) }), spec, {}, { agentId: 'a', runId: 'r', companyId: COMPANY, connection: conn });
    assert.equal(out.error, undefined, spec.name);
    assert.equal(calls.find((c) => c.url.includes('dev.azure.com'))!.auth, basic(token), spec.name);
  }
});

test('a role without its own credential is refused with a clear error and never borrows the other role credential', async () => {
  const { svc } = service([]);
  const conn = { id: 'cb', appSlug: 'azure-devops', methodKey: 'pat', settings: { botRole: 'both' }, credential: { kind: 'api_key' as const, value: 'author-token', values: { author_pat: 'author-token' } } };
  const out = await handleConnectorCall(svc, async () => ({ content: 'ran' }), REVIEWER_TOOL(), {}, { agentId: 'a', runId: 'r', companyId: COMPANY, connection: conn });
  assert.equal(out.error, 'connection_not_configured');
  assert.ok(!JSON.stringify(out).includes('author-token'));
  assert.equal((await handleConnectorCall(svc, async () => ({ content: 'ran' }), AUTHOR_TOOL(), {}, { agentId: 'a', runId: 'r', companyId: COMPANY, connection: conn })).content, 'ran');
  await assert.rejects(connectionAuthHeader(bothPat({ author_pat: 'a' }), { fetch: fakeFetch([]) as never }, 'reviewer'), /no reviewer credential/);
});

test('a tool both roles may run prefers the author credential, and falls back to the reviewer when only that exists', async () => {
  const calls: Array<{ url: string; auth?: string }> = [];
  const { svc } = service(calls);
  const run = async (values: Record<string, string>, as: 'author' | 'reviewer') => {
    calls.length = 0;
    await handleConnectorCall(svc, async (_n, _p, ctx) => ({ content: JSON.stringify(await svc.api(ctx.companyId, parseConfig(cfgRaw), as).connectionData()) }), SHARED_TOOL(), {}, { agentId: 'a', runId: 'r', companyId: COMPANY, connection: { id: 'cb', appSlug: 'azure-devops', methodKey: 'pat', settings: { botRole: 'both' }, credential: { kind: 'api_key', value: Object.values(values)[0]!, values } } });
    return calls.find((c) => c.url.includes('dev.azure.com'))?.auth;
  };
  assert.equal(await run({ author_pat: 'A', reviewer_pat: 'R' }, 'author'), basic('A'));
  assert.equal(await run({ reviewer_pat: 'R' }, 'reviewer'), basic('R'));
});

test('both-roles service principal: per-role client id and secret, cached per role', async () => {
  clearMintedTokens();
  const calls: Array<{ url: string; auth?: string; body?: string }> = [];
  const deps = { fetch: fakeFetch(calls) as never, now: () => 1000 };
  const conn = { id: 'cs', methodKey: 'service-principal', settings: { botRole: 'both' }, credential: { kind: 'api_key' as const, value: G1, values: { tenant_id: ` ${G1}\n`, author_client_id: G2, reviewer_client_id: `${G1} `, author_client_secret: ' a-sec\n', reviewer_client_secret: 'r-sec' } } };
  await connectionAuthHeader(conn, deps, 'author');
  await connectionAuthHeader(conn, deps, 'reviewer');
  await connectionAuthHeader(conn, deps, 'author');
  const bodies = calls.filter((c) => c.url.includes('login.microsoftonline.com')).map((c) => new URLSearchParams(c.body));
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies.map((b) => [b.get('client_id'), b.get('client_secret')]), [[G2, 'a-sec'], [G1, 'r-sec']]);
  await assert.rejects(connectionAuthHeader({ ...conn, credential: { ...conn.credential, values: { ...conn.credential.values, reviewer_client_id: '' } } }, deps, 'reviewer'), /reviewer .*client id/);
});

test('connections whose tenant and client ids are still settings keep working, and ids in the vault win', async () => {
  clearMintedTokens();
  const calls: Array<{ url: string; auth?: string; body?: string }> = [];
  const deps = { fetch: fakeFetch(calls) as never, now: () => 1000 };
  const legacy = { id: 'l', methodKey: 'service-principal', settings: { botRole: 'both', tenantId: G1, authorClientId: G2, reviewerClientId: G1 }, credential: { kind: 'api_key' as const, value: 'a-sec', values: { author_client_secret: 'a-sec', reviewer_client_secret: 'r-sec' } } };
  await connectionAuthHeader(legacy, deps, 'author');
  await connectionAuthHeader(legacy, deps, 'reviewer');
  assert.deepEqual(calls.map((c) => new URLSearchParams(c.body).get('client_id')), [G2, G1]);
  assert.ok(calls[0]!.url.includes(`/${G1}/`));
  const mixed = { ...legacy, id: 'm', credential: { ...legacy.credential, values: { ...legacy.credential.values, author_client_id: G1 } } };
  await connectionAuthHeader(mixed, deps, 'author');
  assert.equal(new URLSearchParams(calls[2]!.body).get('client_id'), G1);
});

test('a rejected service principal names the role and Entra code, hints at a pasted secret id, and never echoes the secret', async () => {
  clearMintedTokens();
  const failing = (body: unknown, status = 401) => ({ fetch: (async () => new Response(JSON.stringify(body), { status })) as never });
  const SECRET_ID = '11111111-2222-3333-4444-555555555555';
  const conn = (secret: string) => ({ id: 'e', methodKey: 'service-principal', settings: { botRole: 'both' }, credential: { kind: 'api_key' as const, value: G1, values: { tenant_id: G1, author_client_id: G2, author_client_secret: secret } } });
  const description = 'AADSTS7000215: Invalid client secret provided. Ensure the secret being sent in the request is the client secret value, not the client secret ID, for a secret added to app. Trace ID: abc\r\nCorrelation ID: def';
  await assert.rejects(connectionAuthHeader(conn(SECRET_ID), failing({ error: 'invalid_client', error_description: description }), 'author'), (e: Error) => /author service principal/.test(e.message) && /AADSTS7000215/.test(e.message) && /Invalid client secret provided/.test(e.message) && /Secret ID/.test(e.message) && !e.message.includes(SECRET_ID) && !/Trace ID/.test(e.message));
  await assert.rejects(connectionAuthHeader(conn('real-secret-value~x'), failing({ error: 'invalid_client', error_description: description }), 'author'), (e: Error) => /AADSTS7000215/.test(e.message) && !/Secret ID/.test(e.message));
  await assert.rejects(connectionAuthHeader(conn('s'), failing({}), 'author'), /HTTP 401/);
});

test('connections made before roles had their own fields keep working', async () => {
  const legacy = { id: 'c', methodKey: 'pat', settings: { botRole: 'reviewer' }, credential: { kind: 'api_key' as const, value: 'old-pat' } };
  assert.equal(await connectionAuthHeader(legacy, { fetch: fakeFetch([]) as never }, 'reviewer'), basic('old-pat'));
  await assert.rejects(connectionAuthHeader(legacy, { fetch: fakeFetch([]) as never }, 'author'), /does not serve/);
  clearMintedTokens();
  const calls: Array<{ url: string; auth?: string; body?: string }> = [];
  await connectionAuthHeader({ id: 'c2', methodKey: 'service-principal', settings: { botRole: 'author', tenantId: G1, clientId: G2 }, credential: { kind: 'api_key', value: 'old-secret' } }, { fetch: fakeFetch(calls) as never, now: () => 1 }, 'author');
  assert.equal(new URLSearchParams(calls[0]!.body).get('client_id'), G2);
});

test('the manifest declares per-role optional credential fields and a roles choice for PAT and service principal', () => {
  const methods = appDefinition().methods as unknown as Array<{ key: string; credentialFields?: Array<{ key: string; required: boolean }>; settingsSchema: { properties: Record<string, { enum?: string[] }> } }>;
  const pat = methods.find((m) => m.key === 'pat')!, sp = methods.find((m) => m.key === 'service-principal')!, oauth = methods.find((m) => m.key === 'microsoft')!;
  assert.deepEqual(pat.credentialFields!.map((f) => [f.key, f.required]), [['author_pat', false], ['reviewer_pat', false]]);
  assert.deepEqual(sp.credentialFields!.map((f) => [f.key, f.required]), [['tenant_id', true], ['author_client_id', false], ['author_client_secret', false], ['reviewer_client_id', false], ['reviewer_client_secret', false]]);
  assert.deepEqual(Object.keys(sp.settingsSchema.properties), ['botRole']);
  assert.deepEqual(pat.settingsSchema.properties.botRole!.enum, ['both', 'author', 'reviewer']);
  assert.deepEqual(oauth.settingsSchema.properties.botRole!.enum, ['author', 'reviewer']);
});
