// Background host calls (jobs, webhooks) retry the host's transient "Missing or unknown invocation scope" refusal; nothing else is retried.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestHarness } from '@paperclipai/plugin-sdk/testing';
import { inBackground, isBackground, retryScopeRefusal, withScopeRetry } from '../src/scope-retry.ts';
import plugin from '../src/worker.ts';
import manifest from '../manifest.json' with { type: 'json' };

const REFUSED = () => Object.assign(new Error('Missing or unknown invocation scope'), { code: -32005 });
const noSleep = { sleep: async () => {} };

/** A call refused `n` times, then answering `value`. */
function refusedTimes<T>(n: number, value: T) {
  let calls = 0;
  const fn = async () => { calls++; if (calls <= n) throw REFUSED(); return value; };
  return { fn, calls: () => calls };
}

test('outside background work a refusal is thrown at once', async () => {
  const c = refusedTimes(1, 'ok');
  assert.equal(isBackground(), false);
  await assert.rejects(() => retryScopeRefusal(c.fn, noSleep), /invocation scope/);
  assert.equal(c.calls(), 1);
});

test('inside background work a refusal is retried until the call goes through', async () => {
  const c = refusedTimes(3, 'ok');
  const waits: number[] = [];
  const r = await inBackground(() => retryScopeRefusal(c.fn, { delays: [1, 2, 3, 4], sleep: async (ms) => { waits.push(ms); } }));
  assert.equal(r, 'ok');
  assert.equal(c.calls(), 4);
  assert.deepEqual(waits, [1, 2, 3]);
});

test('other errors are not retried, and the retries are bounded', async () => {
  let calls = 0;
  await assert.rejects(() => inBackground(() => retryScopeRefusal(async () => { calls++; throw new Error('company context is required'); }, noSleep)), /company context/);
  assert.equal(calls, 1);
  const c = refusedTimes(10, 'ok');
  await assert.rejects(() => inBackground(() => retryScopeRefusal(c.fn, { delays: [1, 1], sleep: async () => {} })), /invocation scope/);
  assert.equal(c.calls(), 3);
});

test('the wrapped context retries nested host methods in background work, keeps `this` and passes values through', async () => {
  const relations = refusedTimes(2, { blockedBy: [] });
  const raw = {
    db: { namespace: 'ns', calls: 0, async query(this: { calls: number }) { this.calls++; if (this.calls === 1) throw REFUSED(); return [{ n: 1 }]; } },
    issues: { relations: { get: relations.fn } },
    logger: { info: (m: string) => m.length },
    frozen: Object.freeze({ a: 1 }),
  };
  Object.defineProperty(raw, 'fixed', { value: { b: 2 }, writable: false, configurable: false, enumerable: true });
  const ctx = withScopeRetry(raw, noSleep);
  assert.equal(ctx.db.namespace, 'ns');
  assert.equal(ctx.logger.info('abc'), 3);
  assert.equal((ctx as unknown as { fixed: object }).fixed, (raw as unknown as { fixed: object }).fixed);
  assert.deepEqual(await inBackground(() => ctx.db.query()), [{ n: 1 }]);
  assert.equal(raw.db.calls, 2);
  assert.deepEqual(await inBackground(() => ctx.issues.relations.get()), { blockedBy: [] });
  assert.equal(relations.calls(), 3);
  // A tool call or other host invocation is not retried: its refusal is a real one.
  const fresh = refusedTimes(1, 'ok');
  await assert.rejects(() => withScopeRetry({ f: fresh.fn }, noSleep).f(), /invocation scope/);
  assert.equal(fresh.calls(), 1);
});

test('inbox-drain survives a scope refusal of its first db.query', async () => {
  const harness = createTestHarness({ manifest: manifest as never });
  const db = harness.ctx.db;
  const original = db.query.bind(db);
  let calls = 0;
  db.query = (async (sql: string, params?: unknown[]) => { calls++; if (calls === 1) throw REFUSED(); return original(sql, params); }) as typeof db.query;
  await plugin.definition.setup(harness.ctx);
  await harness.runJob('inbox-drain');
  assert.ok(calls >= 2, `db.query called ${calls} times`);
});
