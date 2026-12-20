import test from 'node:test';
import assert from 'node:assert/strict';
import { checkConfig, issuesOf, plain, tabFor, webhookReach } from '../src/ui/check.ts';
import { errorDetail, errText, UiHttpError } from '../src/ui/api.ts';

const G = '11111111-2222-3333-4444-555555555555';
const secret = (id: string) => ({ type: 'secret_ref', secretId: id });
const good = () => ({
  organization: { name: 'acme', hostForm: 'dev.azure.com' },
  identities: {
    author: { kind: 'entra', tenantId: G, clientId: '22222222-2222-3333-4444-555555555555', clientSecretRef: secret('s1') },
    reviewer: { kind: 'pat', patRef: secret('s2') },
  },
});

test('an empty config is fine, as on the worker', () => {
  assert.deepEqual(checkConfig({}), { errors: [], warnings: [] });
  assert.deepEqual(checkConfig(undefined), { errors: [], warnings: [] });
});

test('a complete config has no errors; a missing project is only a warning', () => {
  const r = checkConfig(good());
  assert.deepEqual(r.errors, []);
  assert.ok(r.warnings.some((w) => /No project/.test(w)));
});

test('identity problems are explained in plain words and routed to the Connection tab', () => {
  const c: any = good(); c.identities.author.tenantId = 'nope'; delete c.identities.reviewer.patRef;
  const i = issuesOf(c);
  assert.ok(i.some((x) => x.blocking && x.tab === 'connection' && /Author bot: enter the Microsoft Entra tenant id/.test(x.message)));
  assert.ok(i.some((x) => x.blocking && /Reviewer bot: choose the secret that holds the personal access token/.test(x.message)));
});

test('the same secret for both bots is refused', () => {
  const c: any = good(); c.identities.reviewer = { kind: 'entra', tenantId: G, clientId: c.identities.author.clientId, clientSecretRef: secret('s3') };
  assert.ok(issuesOf(c).some((x) => /two different accounts/.test(x.message)));
});

test('release bundle range errors are blocking and routed to Advanced', () => {
  const c: any = good(); c.platformAdmin = { deployApproval: { releaseBundle: { ttlMinutes: 500 } } };
  const i = issuesOf(c);
  assert.ok(i.some((x) => x.blocking && x.tab === 'advanced' && /ttlMinutes must be between 1 and 120/.test(x.message)));
});

test('an unparseable block surfaces the parser error instead of throwing', () => {
  const c: any = good(); c.platformAdmin = { deployApproval: { releaseBundle: { surprise: 1 } } };
  const r = checkConfig(c);
  assert.equal(r.errors.length, 1);
  assert.equal(tabFor(r.errors[0]!), 'advanced');
});

test('tab routing and plain wording', () => {
  assert.equal(tabFor('approval: choose at least one approver agent, or set the mode back to board'), 'merge');
  assert.equal(tabFor('webhook.hookTokenRef reuses the secret of x; use a dedicated secret'), 'integrations');
  assert.equal(plain('some other message'), 'some other message');
});

test('webhook reachability', () => {
  assert.equal(webhookReach('').level, 'unset');
  assert.equal(webhookReach('not a url').level, 'invalid');
  assert.equal(webhookReach('http://localhost:3100').level, 'warn');
  assert.equal(webhookReach('https://192.168.1.5').level, 'warn');
  assert.equal(webhookReach('https://172.20.0.1').level, 'warn');
  assert.equal(webhookReach('http://example.com').level, 'warn');
  assert.equal(webhookReach('https://example.com/some/path').level, 'warn');
  assert.equal(webhookReach('https://paperclip.example.com/').level, 'ok');
});

test('server error bodies become readable text', () => {
  assert.deepEqual(errorDetail({ error: 'Configuration does not match the plugin\'s instanceConfigSchema', details: [{ message: 'organization.name is required' }] }), ['organization.name is required', 'Configuration does not match the plugin\'s instanceConfigSchema']);
  assert.deepEqual(errorDetail(null), []);
  assert.match(errText(new UiHttpError(400, ['bad'])), /The server refused this: bad/);
  assert.match(errText(new UiHttpError(500)), /HTTP 500/);
});
