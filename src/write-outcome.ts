// What one write tool call may have changed in Azure DevOps. The host reads `{ error }` as proof that nothing changed and lets the identical call
// run again, so a write tool may only answer with it when that is true. Otherwise it throws, and the host keeps the call's key.
import { AsyncLocalStorage } from 'node:async_hooks';
// The Azure DevOps client imports this module, so it must not import anything of the plugin at run time.
import type { ToolOut } from './tools/common.ts';

interface Tracker {
  /** Write requests that were sent and not definitely refused: each one applied, or may have. */
  open: number;
  /** Something failed that does not show that nothing changed (an unexpected exception, an earlier attempt without a result). */
  unsure: boolean;
  prPostRef?: string;
}

const calls = new AsyncLocalStorage<Tracker>();
const beforeSend = new WeakSet<object>();
export const PR_POST_REPLAY = 'A matching prior pull request attempt has no confirmed result; the post was not repeated.';
const prPostGuidance = (ref?: string) => 'Do not retry, reword, or delegate the same intended post, even in a later run. Do not bypass or reset the hold. '
  + 'Read-only pull request readback is evidence only; absence does not prove non-delivery or clear the reservation. '
  + `If the outcome cannot be established, escalate to the operator or Tech Lead${ref ? ' with the correlation reference' : ''}. `
  + 'If a review may hide a blocking verdict, alert the Tech Lead immediately and stop merge proposal, approval, and merge for that exact head pending resolution.'
  + (ref ? ` Correlation: ${ref}.` : '');

/** The message carries only a fixed code of the plugin: never response text, arguments or secrets. The host adds its own advice after it. */
export class UnknownWriteOutcome extends Error {
  /** The handler's own result, for the background apply, which reports it on the issue and has no call key to protect. */
  readonly out: ToolOut;
  constructor(out: ToolOut, guardedPrPost = false, prPostRef?: string) {
    const advice = guardedPrPost
      ? `${out.error === 'earlier_attempt_unconfirmed' ? `${PR_POST_REPLAY} ` : ''}${prPostGuidance(prPostRef)}`
      : 'look at Azure DevOps and the task before you try again';
    super(`The write may have been applied, in whole or in part (${out.error}); ${advice}`);
    this.name = 'UnknownWriteOutcome';
    this.out = out;
  }
}

/** Call right before a write request leaves. Call the returned function only when Azure DevOps definitely refused that request. */
export function sendingWrite(): () => void {
  const t = calls.getStore();
  if (!t) return () => {};
  t.open++;
  return () => { t.open--; };
}

export const mayHaveWritten = (): boolean => (calls.getStore()?.open ?? 0) > 0;

export function markUnsure(): void { const t = calls.getStore(); if (t) t.unsure = true; }

export function setPrPostRef(ref: string): void { const t = calls.getStore(); if (t) t.prPostRef = ref; }

/** Marks a failure that happened before its request was sent (credential, caller's last check). */
export function notSent<E>(e: E): E {
  if (e && typeof e === 'object') beforeSend.add(e);
  return e;
}

/** A handler threw. `tool_failed` is not a known refusal: something may have been left behind (the plugin database, the host). */
export function noteFailure(e: unknown, out: ToolOut): void {
  if (out.error !== 'tool_failed' || (e && typeof e === 'object' && beforeSend.has(e))) return;
  markUnsure();
}

/**
 * Maintenance writes that happen on the side of a read or sync (self-healing, the pending status). They say nothing about the outcome of the
 * tool's own write.
 *
 * The pending-review status write (applyEvents) forgets its claim on an error. But syncPr saves the new PR iteration before applyEvents, so a
 * later normal sync does not re-emit that pending status for the same iteration: once the new iteration is persisted, the iteration event does
 * not fire again for it.
 *
 * Hourly policy-healing keys (stuck build policies, stuck reviewer votes): each repeats at most once per hour, scoped to policy healing only.
 */
export const untracked = <T>(fn: () => T): T => calls.exit(fn);

/** Runs one tool call. A write tool that failed after it may have changed something throws instead of returning `{ error }`. */
export function trackWrites(write: boolean, call: () => Promise<ToolOut>, guardedPrPost = false): Promise<ToolOut> {
  if (!write) return call();
  const t: Tracker = { open: 0, unsure: false };
  return calls.run(t, async () => {
    const out = await call();
    if (out.error && (t.open > 0 || t.unsure || out.error === 'empty_result')) throw new UnknownWriteOutcome(out, guardedPrPost, t.prPostRef);
    if (guardedPrPost && out.error === 'earlier_attempt_unconfirmed') return { ...out, content: `${PR_POST_REPLAY} ${prPostGuidance(t.prPostRef)}` };
    return out;
  });
}

/** For the plugin's own jobs: the handler's result instead of the throw, so action states and notices stay as they are. */
export const resultOf = (call: Promise<ToolOut>): Promise<ToolOut> =>
  call.catch((e: unknown) => { if (e instanceof UnknownWriteOutcome) return e.out; throw e; });
