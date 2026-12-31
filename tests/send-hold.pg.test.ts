// Store-level send holds: durable, head-scoped markers for pull request writes that may have reached the provider.
// Every value here is synthetic (made-up org, GUIDs and commit ids). Runs on the migrated schema through a real Store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store, sendHoldKey, type PrHeadScope } from '../src/store.ts';
import { FakeAdo } from './fake-ado.ts';
import { COMPANY, OTHER_COMPANY, makeHarness, type Harness } from './test-host.ts';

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
  assert.equal(await store.claimSendHold(COMPANY, s, 'run-A', T0), true);
  assert.equal(await store.claimSendHold(COMPANY, s, 'run-B', plusMin(1)), false, 'a pending claim refuses a second claim');
  assert.equal(await store.recoverAbandonedClaim(COMPANY, s, { owner: 'run-A', at: T0 }, plusMin(11), GRACE_MS), true);
  assert.equal(await store.markSendMayOccur(COMPANY, s, 'run-A', T0), false, 'the abandoned owner cannot fence, so it cannot dispatch');
  assert.equal(await store.sendHold(COMPANY, s), null);
  assert.equal(await store.claimSendHold(COMPANY, s, 'run-B', plusMin(12)), true, 'the head is free again for a new claim');
});

test('send hold: a claim inside the grace window is never recovered', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 102 });
  assert.equal(await store.claimSendHold(COMPANY, s, 'run-A', T0), true);
  assert.equal(await store.recoverAbandonedClaim(COMPANY, s, { owner: 'run-A', at: T0 }, plusMin(5), GRACE_MS), false);
  assert.equal((await store.sendHold(COMPANY, s))?.state, 'claimed');
  assert.equal(await store.markSendMayOccur(COMPANY, s, 'run-A', T0), true, 'the live owner can still fence its own claim');
});

test('send hold: recovery needs the exact owner and timestamp it read', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 103 });
  assert.equal(await store.claimSendHold(COMPANY, s, 'run-A', T0), true);
  assert.equal(await store.recoverAbandonedClaim(COMPANY, s, { owner: 'run-Z', at: T0 }, plusMin(30), GRACE_MS), false, 'wrong owner');
  assert.equal(await store.recoverAbandonedClaim(COMPANY, s, { owner: 'run-A', at: plusMin(1) }, plusMin(30), GRACE_MS), false, 'wrong timestamp');
  assert.equal((await store.sendHold(COMPANY, s))?.owner, 'run-A');
});

test('send hold: a claim that reached may_send is never recovered, however old', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 104 });
  assert.equal(await store.claimSendHold(COMPANY, s, 'run-A', T0), true);
  assert.equal(await store.markSendMayOccur(COMPANY, s, 'run-A', T0), true);
  assert.equal(await store.recoverAbandonedClaim(COMPANY, s, { owner: 'run-A', at: T0 }, plusMin(60 * 24), GRACE_MS), false);
  assert.equal((await store.sendHold(COMPANY, s))?.state, 'may_send');
});

test('send hold: a new store on the same database sees a may_send hold and cannot take it over', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 201 });
  assert.equal(await store.claimSendHold(COMPANY, s, 'run-A', T0), true);
  assert.equal(await store.markSendMayOccur(COMPANY, s, 'run-A', T0), true);
  const restarted = new Store(h!.host.db);
  assert.deepEqual(await restarted.sendHold(COMPANY, s), { state: 'may_send', owner: 'run-A', at: T0 });
  assert.equal(await restarted.claimSendHold(COMPANY, s, 'run-B', plusMin(60)), false);
  assert.equal(await restarted.recoverAbandonedClaim(COMPANY, s, { owner: 'run-A', at: T0 }, plusMin(60), GRACE_MS), false);
});

test('send hold: after a restart only the owner that dispatched can record its outcome', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 202 });
  assert.equal(await store.claimSendHold(COMPANY, s, 'run-A', T0), true);
  assert.equal(await store.markSendMayOccur(COMPANY, s, 'run-A', T0), true);
  const restarted = new Store(h!.host.db);
  assert.equal(await restarted.recordSendOutcome(COMPANY, s, 'run-B', T0, 'applied'), false, 'a different owner cannot clear it');
  assert.equal((await restarted.sendHold(COMPANY, s))?.state, 'may_send');
  assert.equal(await restarted.recordSendOutcome(COMPANY, s, 'run-A', T0, 'refused'), true);
  assert.equal((await restarted.sendHold(COMPANY, s))?.state, 'refused');
  assert.equal(await store.claimSendHold(COMPANY, s, 'run-B', plusMin(70)), true, 'a known refusal clears the hold');
});

test('send hold: a known applied outcome clears the hold', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 301 });
  assert.equal(await store.claimSendHold(COMPANY, s, 'run-A', T0), true);
  assert.equal(await store.markSendMayOccur(COMPANY, s, 'run-A', T0), true);
  assert.equal(await store.recordSendOutcome(COMPANY, s, 'run-A', T0, 'applied'), true);
  assert.equal((await store.sendHold(COMPANY, s))?.state, 'applied');
  assert.equal(await store.recordSendOutcome(COMPANY, s, 'run-A', T0, 'refused'), false, 'a cleared hold cannot be re-recorded');
});

test('send hold: unknown outcomes stay pending, and only the dispatching owner with a known outcome clears', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 302 });
  // A claim that never fenced has no send to record, so it cannot be cleared by an outcome.
  assert.equal(await store.claimSendHold(COMPANY, s, 'run-A', T0), true);
  assert.equal(await store.recordSendOutcome(COMPANY, s, 'run-A', T0, 'applied'), false, 'nothing was sent, so there is no outcome to record');
  assert.equal(await store.markSendMayOccur(COMPANY, s, 'run-A', T0), true);
  // Ambiguous or non-terminal results have no store path: a verdict save failure, a matching readback or an ambiguous response.
  for (const unknown of ['ambiguous', 'readback_matched', 'verdict_save_failed', 'changed_head', '']) {
    await assert.rejects(store.recordSendOutcome(COMPANY, s, 'run-A', T0, unknown as never), TypeError, `"${unknown}" must not clear a hold`);
  }
  assert.equal(await store.recordSendOutcome(COMPANY, s, 'run-A', plusMin(1), 'applied'), false, 'a wrong timestamp does not match');
  assert.equal(await store.claimSendHold(COMPANY, s, 'run-B', plusMin(60)), false, 'a pending hold refuses a new claim');
  assert.equal((await store.sendHold(COMPANY, s))?.state, 'may_send');
});

test('send hold: a changed head does not clear a pending hold on another head', async (t) => {
  if (skipIfNoDb(t)) return;
  const h1 = scope({ prId: 401, head: HEAD_A });
  const h2 = { ...h1, head: HEAD_B };
  assert.equal(await store.claimSendHold(COMPANY, h1, 'run-A', T0), true);
  assert.equal(await store.markSendMayOccur(COMPANY, h1, 'run-A', T0), true);
  // A second head on the same pull request is an independent hold.
  assert.equal(await store.claimSendHold(COMPANY, h2, 'run-B', plusMin(1)), true);
  assert.equal(await store.markSendMayOccur(COMPANY, h2, 'run-B', plusMin(1)), true);
  assert.equal(await store.recordSendOutcome(COMPANY, h2, 'run-B', plusMin(1), 'applied'), true);
  assert.equal((await store.sendHold(COMPANY, h1))?.state, 'may_send', 'the first head stays held');
  assert.equal(await store.claimSendHold(COMPANY, h1, 'run-C', plusMin(2)), false);
  // The owner of head A cannot clear it through head B's key.
  assert.equal(await store.recordSendOutcome(COMPANY, h2, 'run-A', T0, 'applied'), false);
  assert.equal((await store.sendHold(COMPANY, h1))?.state, 'may_send');
});

test('send hold: unrelated pull requests are unaffected', async (t) => {
  if (skipIfNoDb(t)) return;
  const project = randomUUID();
  const repo = randomUUID();
  const held = scope({ projectId: project, repoId: repo, prId: 501 });
  assert.equal(await store.claimSendHold(COMPANY, held, 'run-A', T0), true);
  assert.equal(await store.markSendMayOccur(COMPANY, held, 'run-A', T0), true);
  const sameHeadOtherPr = { ...held, prId: 502 };
  const otherRepo = { ...held, repoId: randomUUID() };
  const otherProject = { ...held, projectId: randomUUID() };
  for (const other of [sameHeadOtherPr, otherRepo, otherProject]) {
    assert.equal(await store.claimSendHold(COMPANY, other, 'run-B', plusMin(1)), true, 'another pull request is free');
    assert.equal(await store.recordSendOutcome(COMPANY, other, 'run-A', T0, 'applied'), false, 'the owner of one pull request cannot clear another');
  }
  assert.equal(await store.claimSendHold(COMPANY, { ...held, org: 'other-synthetic-org' }, 'run-B', plusMin(1)), true, 'another organization is free');
  assert.equal(await store.claimSendHold(COMPANY, held, 'run-C', plusMin(1)), false, 'the held pull request stays held');
  assert.equal((await store.sendHold(COMPANY, held))?.state, 'may_send');
});

test('send hold: a hold is company scoped', async (t) => {
  if (skipIfNoDb(t)) return;
  const s = scope({ prId: 601 });
  assert.equal(await store.claimSendHold(COMPANY, s, 'run-A', T0), true);
  assert.equal(await store.claimSendHold(OTHER_COMPANY, s, 'run-B', T0), true, 'another company has its own marker');
  assert.equal(await store.sendHold(OTHER_COMPANY, s).then((r) => r?.owner), 'run-B');
});

test('send hold: names are canonical, so case variants are the same pull request', async (t) => {
  if (skipIfNoDb(t)) return;
  const project = randomUUID();
  const s = scope({ projectId: project, prId: 701 });
  assert.equal(await store.claimSendHold(COMPANY, s, 'run-A', T0), true);
  assert.equal(await store.claimSendHold(COMPANY, { ...s, projectId: project.toUpperCase(), repoId: s.repoId.toUpperCase(), org: ORG.toUpperCase() }, 'run-B', T0), false);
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
