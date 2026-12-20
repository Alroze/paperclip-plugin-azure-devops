import test from 'node:test';
import assert from 'node:assert/strict';
import { adoConnections, checklist, checklistProgress, connectorSlug } from '../src/ui/connections.ts';
import { GUIDE, PAT_SCOPES, guideText } from '../src/ui/guide-content.ts';

const mk = (over: object = {}) => ({ id: 'c1', name: 'ADO author', ownership: 'customer', credentialPolicy: 'shared', healthStatus: 'healthy', config: { sourceTemplateKey: connectorSlug(), connectionMethodKey: 'pat', settings: { botRole: 'author' } }, ...over });

test('connector slug matches the host namespacing of the plugin key', () => {
  assert.equal(connectorSlug(), 'plugin-' + Buffer.from('mzaferyahsi.azure-devops').toString('hex') + '-azure-devops');
});

test('only this plugin\'s connector connections are listed, legacy ones and personal ones are marked', () => {
  const list = adoConnections({ connections: [mk(), mk({ id: 'c2', credentialPolicy: 'per_user' }), mk({ id: 'c3', config: { sourceTemplateKey: 'github' } }), mk({ id: 'c4', config: { sourceTemplateKey: connectorSlug(), legacyPluginTools: true, connectionMethodKey: 'default' } })] });
  assert.deepEqual(list.map((c) => [c.id, c.companyOwned, c.botRole, c.methodKey]), [['c1', true, 'author', 'pat'], ['c2', false, 'author', 'pat']]);
  assert.deepEqual(adoConnections(null), []);
});

test('checklist ticks from real state', () => {
  const base = { cfg: { organization: { name: 'acme' }, projects: [{ projectId: 'p' }], roles: { authorAgentIds: ['a'], reviewerAgentIds: ['b'] }, webhook: {} }, overview: { identities: [{ role: 'author', lastOkAt: 'x', displayName: 'A', source: 'settings' }, { role: 'reviewer', lastErrorCode: 'ado_auth' }], inbox: {} }, connections: [] };
  const items = checklist(base);
  const by = Object.fromEntries(items.map((i) => [i.key, i.state]));
  assert.deepEqual(by, { org: 'done', author: 'done', reviewer: 'warn', projects: 'done', roles: 'done', webhook: 'optional' });
  assert.deepEqual(checklistProgress(items), { done: 4, total: 5 });
  const empty = checklist({ cfg: {}, overview: null, connections: [] });
  assert.ok(empty.filter((i) => i.state === 'todo').length >= 5);
  const withConn = checklist({ ...base, overview: { identities: [], inbox: { processed: 3 } }, connections: [{ id: 'c', name: 'n', methodKey: 'pat', botRole: 'reviewer', ownership: '', companyOwned: true, health: 'healthy', message: null }] });
  assert.equal(withConn.find((i) => i.key === 'reviewer')!.state, 'done');
  assert.equal(withConn.find((i) => i.key === 'webhook')!.state, 'done');
  const overlap = checklist({ ...base, cfg: { ...base.cfg, roles: { authorAgentIds: ['a'], reviewerAgentIds: ['a'] } } });
  assert.equal(overlap.find((i) => i.key === 'roles')!.state, 'warn');
});

test('Azure guidance is complete: every block has steps, https links only, and PAT scopes exist per role', () => {
  for (const key of ['servicePrincipal', 'oauth', 'pat', 'webhook', 'statusPolicy', 'admin', 'git']) {
    const b = GUIDE[key]!;
    assert.ok(b && b.steps.length >= 2, key);
    for (const l of b.links) assert.match(l.href, /^https:\/\//);
    assert.match(guideText(b), /1\./);
  }
  assert.ok(PAT_SCOPES.author.length && PAT_SCOPES.reviewer.length);
  assert.match(guideText(GUIDE.oauth!), /user_impersonation/);
  assert.match(guideText(GUIDE.oauth!), /redirect URI/i);
  assert.match(guideText(GUIDE.servicePrincipal!), /Basic/);
});
