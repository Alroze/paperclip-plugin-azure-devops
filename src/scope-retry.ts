// Background work (scheduled jobs, webhook deliveries) runs outside any host-issued invocation, so its host calls carry no invocation id.
// The host refuses such a call with "Missing or unknown invocation scope" while any agent tool call of this plugin is in flight
// (plugin-worker-manager contextForWorkerMessage), and also while any other invocation is active unless the call names one configured company.
// The refusal happens before the host runs the method, so the same call can be sent again safely. Inside background work only,
// a refused call is retried with a short backoff until the concurrent invocation has finished.
import { AsyncLocalStorage } from 'node:async_hooks';

export const SCOPE_REFUSAL = 'Missing or unknown invocation scope';

/** Waits between attempts, in ms (about 12 s in all). Agent tool calls finish in well under a second, so one or two retries are the norm. */
export const SCOPE_RETRY_DELAYS_MS: readonly number[] = [50, 100, 200, 400, 800, 1600, 3000, 6000];

const background = new AsyncLocalStorage<true>();

/** Runs fn as background work: host calls made from it (through a ctx from withScopeRetry) retry a scope refusal. */
export function inBackground<T>(fn: () => T | Promise<T>): Promise<T> {
  return background.run(true, async () => fn());
}

export function isBackground(): boolean {
  return background.getStore() === true;
}

export function isScopeRefusal(e: unknown): boolean {
  const text = e instanceof Error ? e.message : String(e);
  return text.includes(SCOPE_REFUSAL);
}

export interface RetryDeps { delays?: readonly number[]; sleep?: (ms: number) => Promise<void> }
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Calls `call`; inside background work a scope refusal is retried per `delays`. Any other error, or a refusal outside background work, is thrown at once. */
export async function retryScopeRefusal<T>(call: () => Promise<T>, deps: RetryDeps = {}): Promise<T> {
  if (!isBackground()) return call();
  const delays = deps.delays ?? SCOPE_RETRY_DELAYS_MS;
  const sleep = deps.sleep ?? realSleep;
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (e) {
      if (!isScopeRefusal(e) || attempt >= delays.length) throw e;
      await sleep(delays[attempt]!);
    }
  }
}

/**
 * A view of the plugin context whose promise-returning methods (each one host RPC in the SDK) retry a scope refusal when called from background work.
 * Nested namespaces (ctx.issues.relations, ctx.db, ...) are wrapped too; plain values and synchronous results pass through unchanged.
 */
export function withScopeRetry<T extends object>(target: T, deps: RetryDeps = {}): T {
  const cache = new WeakMap<object, unknown>();
  const wrap = <O extends object>(obj: O): O => {
    const hit = cache.get(obj);
    if (hit) return hit as O;
    const proxy = new Proxy(obj, {
      get(o, key) {
        const value = Reflect.get(o, key, o) as unknown;
        // A frozen (non-configurable, read-only) property must be returned as it is (Proxy invariant).
        const own = Reflect.getOwnPropertyDescriptor(o, key);
        if (own && own.configurable === false && own.writable === false) return value;
        if (typeof value === 'function') {
          return (...args: unknown[]) => {
            const first = (value as (...a: unknown[]) => unknown).apply(o, args);
            if (!isBackground() || !isThenable(first)) return first;
            let pending: Promise<unknown> | null = Promise.resolve(first);
            return retryScopeRefusal(() => {
              if (pending) { const p = pending; pending = null; return p; }
              return Promise.resolve((value as (...a: unknown[]) => unknown).apply(o, args));
            }, deps);
          };
        }
        if (value && typeof value === 'object') return wrap(value as object);
        return value;
      },
    });
    cache.set(obj, proxy);
    return proxy;
  };
  return wrap(target);
}

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return !!v && (typeof v === 'object' || typeof v === 'function') && typeof (v as { then?: unknown }).then === 'function';
}
