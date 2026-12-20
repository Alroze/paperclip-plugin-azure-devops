import test from 'node:test';
import assert from 'node:assert/strict';
import { isLegacyEntry, planMigration, runMigration, type ProfileLike } from '../src/ui/migrate.ts';
import { legacyConnectionIds, connectorSlug, type AdoConnection } from '../src/ui/connections.ts';
import { ALL_PROFILE_KEY, PROFILE_KEYS } from '../src/ui/setup.ts';

const conn = (id: string, role: 'author' | 'reviewer', companyOwned = true): AdoConnection => ({ id, name: id, methodKey: 'pat', botRole: role, ownership: 'customer', companyOwned, health: 'healthy', message: null });
const legacy = (n: string) => ({ selectorType: 'tool_name', effect: 'include', toolName: `mzaferyahsi.azure-devops:${n}` });
const profile = (id: string, key: string, entries: object[]): ProfileLike => ({ id, profileKey: key, name: key, entries: entries as never, bindings: [] });
const NONE = new Set<string>();

/** A tiny in-memory host: list and PATCH profiles. */
function host(profiles: ProfileLike[], opts: { failFirstPatch?: boolean; dropAdds?: boolean } = {}) {
  const log: string[] = []; let patches = 0;
  const call = async (method: string, path: string, body?: unknown) => {
    if (method === 'GET') return { profiles: JSON.parse(JSON.stringify(profiles)) };
    patches++;
    if (opts.failFirstPatch && patches === 1) throw new Error('HTTP 500');
    const id = decodeURIComponent(path.split('/').pop()!);
    const p = profiles.find((x) => x.id === id)!;
    const entries = (body as { entries: object[] }).entries;
    log.push(`${p.profileKey}:${entries.map((e: any) => e.toolName ?? e.connectionId).join(',')}`);
    if (!opts.dropAdds || !entries.some((e: any) => e.connectionId)) p.entries = entries as never;
    return {};
  };
  return { call, log, profiles };
}

test('legacy entries are the plugin\'s tool names or a legacy connection', () => {
  assert.ok(isLegacyEntry(legacy('ado_pr_get') as never, NONE));
  assert.ok(!isLegacyEntry({ selectorType: 'tool_name', effect: 'include', toolName: 'github:x' }, NONE));
  assert.ok(isLegacyEntry({ selectorType: 'connection', effect: 'include', connectionId: 'L' }, new Set(['L'])));
});

test('plan maps profiles to connections by role and ignores profiles without legacy entries', () => {
  const plan = planMigration([
    profile('1', ALL_PROFILE_KEY, [legacy('a')]), profile('2', PROFILE_KEYS.author, [legacy('a')]), profile('3', PROFILE_KEYS.reviewer, [legacy('a')]),
    profile('4', PROFILE_KEYS.operator, [legacy('a')]), profile('5', 'mine', [legacy('a')]), profile('6', 'clean', [{ selectorType: 'tool_name', toolName: 'github:x', effect: 'include' }]),
  ], [conn('A', 'author'), conn('R', 'reviewer'), conn('P', 'author', false)], NONE);
  assert.deepEqual(plan.map((p) => [p.profileKey, p.state, p.add.join('+')]), [[ALL_PROFILE_KEY, 'ready', 'A+R'], [PROFILE_KEYS.author, 'ready', 'A'], [PROFILE_KEYS.reviewer, 'ready', 'R'], [PROFILE_KEYS.operator, 'ready', 'A'], ['mine', 'manual', '']]);
});

test('a missing role connection blocks that profile only', () => {
  const plan = planMigration([profile('1', ALL_PROFILE_KEY, [legacy('a')]), profile('2', PROFILE_KEYS.author, [legacy('a')])], [conn('A', 'author')], NONE);
  assert.deepEqual(plan.map((p) => p.state), ['blocked', 'ready']);
  assert.match(plan[0]!.reason, /reviewer connection/);
});

test('migration adds first, verifies, then removes legacy entries; non-legacy entries survive', async () => {
  const h = host([profile('1', PROFILE_KEYS.author, [legacy('a'), legacy('b'), { selectorType: 'tool_name', effect: 'include', toolName: 'github:x' }])]);
  const res = await runMigration(h.call, 'c', [conn('A', 'author')], NONE);
  assert.equal(res[0]!.outcome, 'moved');
  assert.deepEqual(h.log, [`${PROFILE_KEYS.author}:mzaferyahsi.azure-devops:a,mzaferyahsi.azure-devops:b,github:x,A`, `${PROFILE_KEYS.author}:github:x,A`]);
});

test('running it again changes nothing (idempotent)', async () => {
  const h = host([profile('1', PROFILE_KEYS.author, [legacy('a')])]);
  await runMigration(h.call, 'c', [conn('A', 'author')], NONE);
  const before = h.log.length;
  const again = await runMigration(h.call, 'c', [conn('A', 'author')], NONE);
  assert.deepEqual(again, []);
  assert.equal(h.log.length, before);
});

test('if the new connection cannot be confirmed the legacy access is kept', async () => {
  const h = host([profile('1', PROFILE_KEYS.author, [legacy('a')])], { dropAdds: true });
  const res = await runMigration(h.call, 'c', [conn('A', 'author')], NONE);
  assert.equal(res[0]!.outcome, 'failed');
  assert.equal(h.profiles[0]!.entries!.length, 1);
  assert.equal((h.profiles[0]!.entries![0] as { toolName: string }).toolName, 'mzaferyahsi.azure-devops:a');
});

test('a failed write is reported per item and leaves the profile untouched; the others still run', async () => {
  const h = host([profile('1', PROFILE_KEYS.author, [legacy('a')]), profile('2', PROFILE_KEYS.reviewer, [legacy('a')])], { failFirstPatch: true });
  const res = await runMigration(h.call, 'c', [conn('A', 'author'), conn('R', 'reviewer')], NONE);
  assert.deepEqual(res.map((r) => r.outcome), ['failed', 'moved']);
  assert.match(res[0]!.detail, /legacy access was kept/);
});

test('manual and blocked profiles are skipped with a reason, never modified', async () => {
  const h = host([profile('1', 'mine', [legacy('a')]), profile('2', ALL_PROFILE_KEY, [legacy('a')])]);
  const res = await runMigration(h.call, 'c', [conn('A', 'author')], NONE);
  assert.deepEqual(res.map((r) => r.outcome), ['skipped', 'skipped']);
  assert.equal(h.log.length, 0);
});

test('legacy connections are recognised from their source slug', () => {
  const slug = connectorSlug().replace(/azure-devops$/, 'default');
  assert.deepEqual(legacyConnectionIds({ connections: [{ id: 'L', config: { sourceTemplateKey: slug, legacyPluginTools: true } }, { id: 'N', config: { sourceTemplateKey: connectorSlug() } }] }), ['L']);
});
