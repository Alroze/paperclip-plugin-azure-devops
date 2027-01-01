// Store-level send holds: durable, head-scoped markers for pull request writes that may have reached the provider.
// Every value here is synthetic (made-up org, GUIDs and commit ids). Runs on the migrated schema through a real Store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store, sendHoldKey, type PrHeadScope } from '../src/store.ts';
import { NS } from '../src/namespace.ts';
import { FakeAdo } from './fake-ado.ts';
import { COMPANY, OTHER_COMPANY, guarded, hasRealHostGuard, makeHarness, type Harness } from './test-host.ts';

const T0 = '2026-12-31T10:00:00.000Z';
const GRACE_MS = 10 * 60_000;
const plusMin = (m: number) => new Date(Date.parse(T0) + m * 60_000).toISOString();
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const ORG = 'synthetic-org';
const scope = (over: Partial<PrHeadScope> = {}): PrHeadScope => ({ org: ORG, projectId: randomUUID(), repoId: randomUUID(), prId: 1, head: HEAD_A, ...over });

let fake: FakeAdo;
let h: Harness | null;
let store: Store;

test('required host guard rejects disallowed SQL before adapter execution', { skip: process.env.PC_REQUIRE_HOST_SQL_GUARD !== '1' }, async () => {
  assert.equal(hasRealHostGuard(), true, 'required mode must load the genuine installed host guard');
  let executions = 0;
  const adapter = guarded({
    query: async () => { executions++; return []; },
    execute: async () => { executions++; return { rowCount: 1 }; },
  });
  await assert.rejects(adapter.execute('DROP TABLE public.issues', []));
  assert.equal(executions, 0, 'guard rejects before calling the throwaway adapter');
});

test.before(async () => {
  fake = await new FakeAdo().start();
  h = await makeHarness(fake);
  if (h) store = new Store(h.host.db);
});
test.after(async () => {
  await h?.stop();
  await fake?.stop();
});

const skipIfNoDb = (t: { skip(message?: string): void }) => { if (!h) { t.skip('embedded Postgres not available'); return true; } return false; };

test('send hold: an abandoned claim past grace is recovered once, and its owner can no longer fence a send', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 101 });
  const claim = await store.claimSendHold(COMPANY, s, 'run-A', T0);
  assert.equal(claim.ok, true);
  const genA = claim.generation;
  assert.ok(genA && typeof genA === 'string');
  assert.equal((await store.claimSendHold(COMPANY, s, 'run-B', plusMin(1))).ok, false, 'a pending claim refuses a second claim');
  assert.equal(await store.recoverAbandonedClaim(COMPANY, s, { owner: 'run-A', at: T0, generation: genA }, plusMin(11), GRACE_MS), true);
  assert.equal(await store.markSendMayOccur(COMPANY, s, 'run-A', T0, genA), false, 'the abandoned owner cannot fence, so it cannot dispatch');
  assert.equal(await store.sendHold(COMPANY, s), null);
  assert.equal((await store.claimSendHold(COMPANY, s, 'run-B', plusMin(12))).ok, true, 'the head is free again for a new claim');
});

test('send hold: recovery preserves real PostgreSQL sub-millisecond timestamp precision', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 105 });
  const precise = '2026-12-31T10:00:00.000123Z';
  const claim = await store.claimSendHold(COMPANY, s, 'run-A', precise);
  assert.equal(claim.ok, true);
  assert.ok(claim.generation);
  const rows = await h!.pg.query<{ at: string }>(`SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM ${NS}.effect WHERE company_id=$1 AND effect_key=$2`, [COMPANY, sendHoldKey(s)]);
  assert.equal(rows[0]?.at, '2026-12-31T10:00:00.000123Z', 'PostgreSQL stored independently verified microsecond precision');
  const readback = await store.sendHold(COMPANY, s);
  assert.equal(readback?.at, '2026-12-31T10:00:00.000123Z');
  assert.equal(await store.recoverAbandonedClaim(COMPANY, s, { owner: 'run-A', at: readback!.at, generation: claim.generation }, '2026-12-31T10:11:00.000456Z', GRACE_MS), true, 'recovery accepts the exact text readback');
  assert.equal(await store.sendHold(COMPANY, s), null);
});

test('send hold: a claim inside the grace window is never recovered', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 102 });
  const claim = await store.claimSendHold(COMPANY, s, 'run-A', T0);
  assert.equal(claim.ok, true);
  const genA = claim.generation;
  assert.ok(genA);
  assert.equal(await store.recoverAbandonedClaim(COMPANY, s, { owner: 'run-A', at: T0, generation: genA }, plusMin(5), GRACE_MS), false);
  assert.equal((await store.sendHold(COMPANY, s))?.state, 'claimed');
  assert.equal(await store.markSendMayOccur(COMPANY, s, 'run-A', T0, genA), true, 'the live owner can still fence its own claim');
});

test('send hold: recovery needs the exact owner, timestamp and generation it read', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 103 });
  const claim = await store.claimSendHold(COMPANY, s, 'run-A', T0);
  assert.equal(claim.ok, true);
  const genA = claim.generation;
  assert.ok(genA);
  assert.equal(await store.recoverAbandonedClaim(COMPANY, s, { owner: 'run-Z', at: T0, generation: genA }, plusMin(30), GRACE_MS), false, 'wrong owner');
  assert.equal(await store.recoverAbandonedClaim(COMPANY, s, { owner: 'run-A', at: plusMin(1), generation: genA }, plusMin(30), GRACE_MS), false, 'wrong timestamp');
  const wrongGen = await store.claimSendHold(COMPANY, s, 'run-C', plusMin(1));
  const genC = wrongGen.ok ? wrongGen.generation : null;
  assert.equal(await store.recoverAbandonedClaim(COMPANY, s, { owner: 'run-A', at: T0, generation: genC ?? 'not-a-generation' }, plusMin(30), GRACE_MS), false, 'wrong generation');
  assert.equal((await store.sendHold(COMPANY, s))?.owner, 'run-A');
});

test('send hold: a claim that reached may_send is never recovered, however old', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 104 });
  const claim = await store.claimSendHold(COMPANY, s, 'run-A', T0);
  assert.equal(claim.ok, true);
  const genA = claim.generation;
  assert.ok(genA);
  assert.equal(await store.markSendMayOccur(COMPANY, s, 'run-A', T0, genA), true);
  assert.equal(await store.recoverAbandonedClaim(COMPANY, s, { owner: 'run-A', at: T0, generation: genA }, plusMin(60 * 24), GRACE_MS), false);
  assert.equal((await store.sendHold(COMPANY, s))?.state, 'may_send');
});

test('send hold: a new store on the same database sees a may_send hold and cannot take it over', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 201 });
  const claim = await store.claimSendHold(COMPANY, s, 'run-A', T0);
  assert.equal(claim.ok, true);
  const genA = claim.generation;
  assert.ok(genA);
  assert.equal(await store.markSendMayOccur(COMPANY, s, 'run-A', T0, genA), true);
  const restarted = new Store(h!.host.db);
  const held = await restarted.sendHold(COMPANY, s);
  assert.deepEqual(held, { state: 'may_send', owner: 'run-A', at: '2026-12-31T10:00:00.000000Z', generation: genA });
  assert.equal((await restarted.claimSendHold(COMPANY, s, 'run-B', plusMin(60))).ok, false);
  assert.equal(await restarted.recoverAbandonedClaim(COMPANY, s, { owner: 'run-A', at: T0, generation: genA }, plusMin(60), GRACE_MS), false);
});

test('send hold: after a restart only the owner that dispatched can record its outcome', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 202 });
  const claim = await store.claimSendHold(COMPANY, s, 'run-A', T0);
  assert.equal(claim.ok, true);
  const genA = claim.generation;
  assert.ok(genA);
  assert.equal(await store.markSendMayOccur(COMPANY, s, 'run-A', T0, genA), true);
  const restarted = new Store(h!.host.db);
  assert.equal(await restarted.recordSendOutcome(COMPANY, s, 'run-B', T0, genA, 'applied'), false, 'a different owner cannot clear it');
  assert.equal((await restarted.sendHold(COMPANY, s))?.state, 'may_send');
  assert.equal(await restarted.recordSendOutcome(COMPANY, s, 'run-A', T0, genA, 'refused'), true);
  assert.equal((await restarted.sendHold(COMPANY, s))?.state, 'refused');
  assert.equal((await store.claimSendHold(COMPANY, s, 'run-B', plusMin(70))).ok, true, 'a known refusal clears the hold');
});

test('send hold: a known applied outcome clears the hold', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 301 });
  const claim = await store.claimSendHold(COMPANY, s, 'run-A', T0);
  assert.equal(claim.ok, true);
  const genA = claim.generation;
  assert.ok(genA);
  assert.equal(await store.markSendMayOccur(COMPANY, s, 'run-A', T0, genA), true);
  assert.equal(await store.recordSendOutcome(COMPANY, s, 'run-A', T0, genA, 'applied'), true);
  assert.equal((await store.sendHold(COMPANY, s))?.state, 'applied');
  assert.equal(await store.recordSendOutcome(COMPANY, s, 'run-A', T0, genA, 'refused'), false, 'a cleared hold cannot be re-recorded');
});

test('send hold: unknown outcomes stay pending, and only the dispatching owner with a known outcome clears', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 302 });
  const claim = await store.claimSendHold(COMPANY, s, 'run-A', T0);
  assert.equal(claim.ok, true);
  const genA = claim.generation;
  assert.ok(genA);
  // A claim that never fenced has no send to record, so it cannot be cleared by an outcome.
  assert.equal(await store.recordSendOutcome(COMPANY, s, 'run-A', T0, genA, 'applied'), false, 'nothing was sent, so there is no outcome to record');
  assert.equal(await store.markSendMayOccur(COMPANY, s, 'run-A', T0, genA), true);
  // Ambiguous or non-terminal results have no store path: a verdict save failure, a matching readback or an ambiguous response.
  for (const unknown of ['ambiguous', 'readback_matched', 'verdict_save_failed', 'changed_head', '']) {
    await assert.rejects(store.recordSendOutcome(COMPANY, s, 'run-A', T0, genA, unknown as never), TypeError, `"${unknown}" must not clear a hold`);
  }
  assert.equal(await store.recordSendOutcome(COMPANY, s, 'run-A', plusMin(1), genA, 'applied'), false, 'a wrong timestamp does not match');
  assert.equal((await store.claimSendHold(COMPANY, s, 'run-B', plusMin(60))).ok, false, 'a pending hold refuses a new claim');
  assert.equal((await store.sendHold(COMPANY, s))?.state, 'may_send');
});

test('send hold: a changed head does not clear a pending hold on another head', async (t) => {
  if (skipIfNoDb(t)) return;
  const h1 = scope({ prId: 401, head: HEAD_A });
  const h2 = { ...h1, head: HEAD_B };
  const claim1 = await store.claimSendHold(COMPANY, h1, 'run-A', T0);
  assert.equal(claim1.ok, true);
  const gen1 = claim1.generation;
  assert.ok(gen1);
  assert.equal(await store.markSendMayOccur(COMPANY, h1, 'run-A', T0, gen1), true);
  // A second head on the same pull request is an independent hold.
  const claim2 = await store.claimSendHold(COMPANY, h2, 'run-B', plusMin(1));
  assert.equal(claim2.ok, true);
  const gen2 = claim2.generation;
  assert.ok(gen2);
  assert.equal(await store.markSendMayOccur(COMPANY, h2, 'run-B', plusMin(1), gen2), true);
  assert.equal(await store.recordSendOutcome(COMPANY, h2, 'run-B', plusMin(1), gen2, 'applied'), true);
  assert.equal((await store.sendHold(COMPANY, h1))?.state, 'may_send', 'the first head stays held');
  assert.equal((await store.claimSendHold(COMPANY, h1, 'run-C', plusMin(2))).ok, false);
  // The owner of head A cannot clear it through head B's key.
  assert.equal(await store.recordSendOutcome(COMPANY, h2, 'run-A', T0, gen1, 'applied'), false);
  assert.equal((await store.sendHold(COMPANY, h1))?.state, 'may_send');
});

test('send hold: unrelated pull requests are unaffected', async (t) => {
  if (skipIfNoDb(t)) return;
  const project = randomUUID();
  const repo = randomUUID();
  const held = scope({ projectId: project, repoId: repo, prId: 501 });
  const claim = await store.claimSendHold(COMPANY, held, 'run-A', T0);
  assert.equal(claim.ok, true);
  const genA = claim.generation;
  assert.ok(genA);
  assert.equal(await store.markSendMayOccur(COMPANY, held, 'run-A', T0, genA), true);
  const sameHeadOtherPr = { ...held, prId: 502 };
  const otherRepo = { ...held, repoId: randomUUID() };
  const otherProject = { ...held, projectId: randomUUID() };
  for (const other of [sameHeadOtherPr, otherRepo, otherProject]) {
    assert.equal((await store.claimSendHold(COMPANY, other, 'run-B', plusMin(1))).ok, true, 'another pull request is free');
    assert.equal(await store.recordSendOutcome(COMPANY, other, 'run-A', T0, genA, 'applied'), false, 'the owner of one pull request cannot clear another');
  }
  assert.equal((await store.claimSendHold(COMPANY, { ...held, org: 'other-synthetic-org' }, 'run-B', plusMin(1))).ok, true, 'another organization is free');
  assert.equal((await store.claimSendHold(COMPANY, held, 'run-C', plusMin(1))).ok, false, 'the held pull request stays held');
  assert.equal((await store.sendHold(COMPANY, held))?.state, 'may_send');
});

test('send hold: a hold is company scoped', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 601 });
  assert.equal((await store.claimSendHold(COMPANY, s, 'run-A', T0)).ok, true);
  assert.equal((await store.claimSendHold(OTHER_COMPANY, s, 'run-B', T0)).ok, true, 'another company has its own marker');
  assert.equal(await store.sendHold(OTHER_COMPANY, s).then((r) => r?.owner), 'run-B');
});

test('send hold: names are canonical, so case variants are the same pull request', async (t) => {
  if (skipIfNoDb(t)) return;
  const project = randomUUID();
  const s = scope({ projectId: project, prId: 701 });
  assert.equal((await store.claimSendHold(COMPANY, s, 'run-A', T0)).ok, true);
  assert.equal((await store.claimSendHold(COMPANY, { ...s, projectId: project.toUpperCase(), repoId: s.repoId.toUpperCase(), org: ORG.toUpperCase() }, 'run-B', T0)).ok, false);
  assert.equal(sendHoldKey({ ...s, head: HEAD_A.toUpperCase() }), sendHoldKey(s));
});

test('send hold: invalid scopes are refused before any row is written', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 801 });
  await assert.rejects(store.claimSendHold(COMPANY, { ...s, head: 'abc' }, 'run-A', T0), TypeError, 'a short head is not a commit id');
  await assert.rejects(store.claimSendHold(COMPANY, { ...s, prId: 0 }, 'run-A', T0), TypeError);
  await assert.rejects(store.claimSendHold(COMPANY, { ...s, org: '' }, 'run-A', T0), TypeError);
  assert.equal(await store.sendHold(COMPANY, s), null);
});

// ---------------- Finding 1: unresolved holds survive retention ----------------

test('send hold: housekeeping keeps unresolved holds and clears terminal ones', async (t) => {
  if (skipIfNoDb(t)) return;
  const { housekeeping } = await import('../src/reconcile.ts');
  const claimed = scope({ prId: 6001 });
  const maySend = scope({ prId: 6002 });
  const applied = scope({ prId: 6003 });
  const refused = scope({ prId: 6004 });

  const c = await store.claimSendHold(COMPANY, claimed, 'run-A', T0);
  assert.equal(c.ok, true);
  const m = await store.claimSendHold(COMPANY, maySend, 'run-A', T0);
  assert.equal(m.ok, true);
  const genM = m.generation!;
  assert.equal(await store.markSendMayOccur(COMPANY, maySend, 'run-A', T0, genM), true);
  const a = await store.claimSendHold(COMPANY, applied, 'run-A', T0);
  assert.equal(a.ok, true);
  const genA = a.generation!;
  assert.equal(await store.markSendMayOccur(COMPANY, applied, 'run-A', T0, genA), true);
  assert.equal(await store.recordSendOutcome(COMPANY, applied, 'run-A', T0, genA, 'applied'), true);
  const r = await store.claimSendHold(COMPANY, refused, 'run-A', T0);
  assert.equal(r.ok, true);
  const genR = r.generation!;
  assert.equal(await store.markSendMayOccur(COMPANY, refused, 'run-A', T0, genR), true);
  assert.equal(await store.recordSendOutcome(COMPANY, refused, 'run-A', T0, genR, 'refused'), true);

  // Ordinary (non-hold) aged effect should be pruned.
  const ordinary = 'test:ordinary-aged-effect';
  assert.equal(await store.once(COMPANY, ordinary, T0), true);

  // Age everything past the 180-day retention cutoff. The test harness now is 2026-10-25, so cutoff is 2026-04-28;
  // use a timestamp clearly before that.
  const oldTime = new Date(Date.parse('2026-10-25T10:00:00Z') - 181 * 86400_000).toISOString();
  await h!.pg.execute(`UPDATE ${(await import('../src/namespace.ts')).NS}.effect SET at=$1::timestamptz WHERE company_id=$2 AND effect_key IN ($3,$4,$5,$6,$7)`, [oldTime, COMPANY, sendHoldKey(claimed), sendHoldKey(maySend), sendHoldKey(applied), sendHoldKey(refused), ordinary]);

  await housekeeping(h!.host);

  // Unresolved holds survive; terminal ones are cleared.
  assert.equal((await store.sendHold(COMPANY, claimed))?.state, 'claimed', 'an unresolved claimed hold survives retention');
  assert.equal((await store.sendHold(COMPANY, maySend))?.state, 'may_send', 'an unresolved may_send hold survives retention');
  assert.equal(await store.sendHold(COMPANY, applied), null, 'a terminal applied hold may be cleaned');
  assert.equal(await store.sendHold(COMPANY, refused), null, 'a terminal refused hold may be cleaned');
  assert.equal(await store.seen(COMPANY, ordinary), false, 'an ordinary aged effect is pruned');
});

// ---------------- Finding 2: generation-specific ownership ----------------

test('send hold: old-claim operations are rejected even when owner and timestamp repeat', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 7001 });
  const first = await store.claimSendHold(COMPANY, s, 'run-A', T0);
  assert.equal(first.ok, true);
  const genFirst = first.generation!;
  assert.equal(await store.markSendMayOccur(COMPANY, s, 'run-A', T0, genFirst), true);
  // Clear the first hold by recording a terminal outcome.
  assert.equal(await store.recordSendOutcome(COMPANY, s, 'run-A', T0, genFirst, 'applied'), true);

  // Now a second claim on the same head gets a new generation while owner+timestamp can repeat exactly.
  const second = await store.claimSendHold(COMPANY, s, 'run-A', T0);
  assert.equal(second.ok, true, 'a cleared hold allows a new claim');
  const after = await store.sendHold(COMPANY, s);
  assert.ok(after && after.generation !== genFirst, 'the re-claim should carry a new generation');

  // Operations from the old claim must be rejected even though owner and timestamp repeat exactly.
  assert.equal(await store.markSendMayOccur(COMPANY, s, 'run-A', T0, genFirst), false, 'old claim cannot re-fence with same owner+timestamp');
  assert.equal(await store.recoverAbandonedClaim(COMPANY, s, { owner: 'run-A', at: T0, generation: genFirst }, plusMin(60), GRACE_MS), false, 'old claim cannot recover with same owner+timestamp');

  // Transition the replacement generation before testing stale outcome recording.
  const genNow = (await store.sendHold(COMPANY, s))?.generation ?? '';
  assert.ok(genNow && genNow !== genFirst);
  assert.equal(await store.markSendMayOccur(COMPANY, s, 'run-A', T0, genNow), true, 'current generation can fence');
  assert.equal(await store.recordSendOutcome(COMPANY, s, 'run-A', T0, genFirst, 'applied'), false, 'stale generation cannot record outcome');
  assert.equal((await store.sendHold(COMPANY, s))?.state, 'may_send', 'stale outcome leaves current hold unchanged');
  assert.equal(await store.recordSendOutcome(COMPANY, s, 'run-A', T0, genNow, 'applied'), true, 'current generation can record outcome');
  assert.equal((await store.sendHold(COMPANY, s))?.state, 'applied');
});

// ---------------- Finding 3: unambiguous scope encoding ----------------

test('send hold: scopes that collided under the old slash encoding are isolated', async (t) => {
  if (skipIfNoDb(t)) return;
  const sharedRepo = 'shared-repo';
  const sharedPrId = 7101;
  const sharedHead = 'd'.repeat(40);
  const first: PrHeadScope = { org: 'a/b', projectId: 'c', repoId: sharedRepo, prId: sharedPrId, head: sharedHead };
  const second: PrHeadScope = { org: 'a', projectId: 'b/c', repoId: sharedRepo, prId: sharedPrId, head: sharedHead };
  const oldEncode = (s: PrHeadScope) => `${s.org.toLowerCase()}/${s.projectId.toLowerCase()}/${s.repoId.toLowerCase()}/${s.prId}@${s.head.toLowerCase()}`;
  assert.equal(oldEncode(first), oldEncode(second), 'these accepted tuples collided under the old encoding');
  assert.notEqual(sendHoldKey(first), sendHoldKey(second), 'the current tuple encoding is unambiguous');

  assert.equal((await store.claimSendHold(COMPANY, first, 'run-A', T0)).ok, true, 'first colliding scope claims successfully');
  assert.equal((await store.claimSendHold(COMPANY, second, 'run-B', T0)).ok, true, 'second colliding scope claims independently');
  assert.equal((await store.claimSendHold(COMPANY, first, 'run-C', T0)).ok, false, 'first colliding scope stays held');
  assert.equal((await store.claimSendHold(COMPANY, second, 'run-D', T0)).ok, false, 'second colliding scope stays held');
  assert.equal((await store.sendHold(COMPANY, first))?.owner, 'run-A');
  assert.equal((await store.sendHold(COMPANY, second))?.owner, 'run-B');
});
