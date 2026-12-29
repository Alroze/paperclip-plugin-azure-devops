import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeAdo } from './fake-ado.ts';
import { addIssue, AUTHOR_AGENT, baseConfig, COMPANY, makeHarness, OPERATOR_AGENT, REVIEWER_AGENT, type Harness } from './test-host.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner, settleApprovedActions } from '../src/tools/index.ts';
import { parseConfig } from '../src/config.ts';
import { housekeeping } from '../src/reconcile.ts';
import { NS } from '../src/namespace.ts';
import { UnknownWriteOutcome } from '../src/write-outcome.ts';

const APPROVER = 'a0000000-0000-4000-8000-000000000005';
let fake: FakeAdo; let h: Harness | null; let svc: Service; let run: ReturnType<typeof makeToolRunner>;
const runner = (service: Service) => makeToolRunner(service, async (_company, agent) => agent === REVIEWER_AGENT ? 'QA' : 'Agent');
test.before(async () => {
  fake = await new FakeAdo().start();
  h = await makeHarness(fake);
  if (!h) return;
  svc = new Service(h.host);
  run = runner(svc);
});
test.after(async () => { await h?.stop(); await fake.stop(); });

let serial = 0;
const ctx = (agentId: string) => ({ agentId, runId: `e0000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`, companyId: COMPANY });
const ok = (name: string, fn: () => Promise<void>) => test(name, async (t) => { if (!h) return t.skip('embedded Postgres not available'); await fn(); });
const data = (out: { data?: unknown }) => out.data as Record<string, any>;
const setMode = (mode = 'approvers') => h!.configs.set(COMPANY, parseConfig(baseConfig(fake, {
  approval: { mode, approverAgentIds: [APPROVER], verdictFunctions: { qa: [REVIEWER_AGENT] }, requiredVerdictFunctions: ['qa'] },
})));

async function readyPr() {
  const branch = `alice/marker-${++serial}`;
  const issue = addIssue(h!, `ENG-${1000 + serial}`, { assigneeAgentId: AUTHOR_AGENT });
  const created = await run('ado_pr_create', { repository: 'widgets', sourceBranch: branch, title: branch, issueId: issue.id }, ctx(AUTHOR_AGENT));
  assert.equal(created.error, undefined, JSON.stringify(created));
  const prId = data(created).prId as number;
  const pr = fake.prs.get(prId)!;
  fake.evaluations.set(prId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  pr.statuses = [{ id: 1, state: 'succeeded', description: 'ok', context: { name: 'review', genre: 'paperclip' }, iterationId: 1 }];
  return { issue, prId, pr };
}

const review = (prId: number, vote = 10, context = ctx(REVIEWER_AGENT)) => run('ado_pr_review_post', { prId, repository: 'widgets', iteration: 1, vote, summary: 'checked' }, context);
const propose = (prId: number, invoke = run) => invoke('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash', reason: 'ready' }, ctx(OPERATOR_AGENT));
const apply = (actionId: string) => run('ado_pr_complete_apply', { actionId }, ctx(OPERATOR_AGENT));
const facts = (prId: number, invoke = run) => invoke('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(APPROVER));
const approve = (actionId: string, headCommit: string) => run('ado_pr_approval_post', { actionId, headCommit, decision: 'approve' }, ctx(APPROVER));
const markerArgs = (prId: number, commit = fake.prs.get(prId)!.lastMergeSourceCommit.commitId) =>
  [COMPANY, fake.org, fake.project.id, fake.prs.get(prId)!.repository.id, prId, commit] as const;
const mark = (prId: number, operationId: string) => svc.store.markUnresolvedReview(...markerArgs(prId), operationId);
const has = (prId: number, commit?: string) => svc.store.hasUnresolvedReviewMarker(...markerArgs(prId, commit));
const completions = () => fake.calls.filter(call => call.method === 'PATCH' && (call.body as { status?: string } | undefined)?.status === 'completed');
const refused = (out: Awaited<ReturnType<typeof run>>) => {
  assert.equal(out.error, 'not_ready', JSON.stringify(out));
  assert.match(String(out.content), /unresolved review write/i);
  assert.equal(completions().length, 0);
};

ok('concurrent review runs: unknown outcome blocks new review, restart, and every later PR head', async () => {
  setMode();
  const { prId, pr } = await readyPr();
  const first = ctx(REVIEWER_AGENT); const second = ctx(REVIEWER_AGENT);
  let started!: () => void; let release!: () => void;
  const firstSend = new Promise<void>(resolve => { started = resolve; });
  const finishFirst = new Promise<void>(resolve => { release = resolve; });
  const markers = () => h!.pg.query<{ effect_key: string }>(`SELECT effect_key FROM ${NS}.effect WHERE owner='reviewer-write' AND outcome='pending' ORDER BY effect_key`);
  fake.extra = async (method, path, _query, body) => {
    if (method !== 'PUT' || !path.includes(`/pullrequests/${prId}/reviewers/`)) return;
    if ((body as { vote: number }).vote === 5) {
      started();
      await finishFirst;
      return { status: 500 };
    }
    const pending = await markers();
    assert.equal(pending.length, 2);
    for (const context of [first, second]) assert.ok(pending.some(row => row.effect_key.includes(`:${context.runId}:`)));
  };
  const uncertain = review(prId, 5, first).catch((error: unknown) => error);
  try {
    await Promise.race([firstSend, uncertain.then(out => assert.fail(JSON.stringify(out)))]);
    h!.now.t += 1000;
    assert.equal((await review(prId, 10, second)).error, 'review_busy');
    assert.equal((await markers()).length, 1);
    assert.match((await markers())[0]!.effect_key, new RegExp(first.runId));
    refused(await propose(prId));
  } finally {
    release();
    await uncertain;
    fake.extra = null;
  }
  const failure = await uncertain;
  assert.ok(failure instanceof UnknownWriteOutcome);
  assert.equal(failure.out.error, 'ado_unavailable');
  assert.ok(pr.reviewers.every(reviewer => reviewer.vote !== 5), 'the unknown response did not confirm an applied vote');
  const restarted = runner(new Service(h!.host));
  const readback = await facts(prId, restarted);
  assert.equal(data(readback).ready, false);
  assert.match(data(readback).missing.join('; '), /unresolved review write/);
  assert.ok(data(readback).verdicts.some((verdict: { vote: number }) => verdict.vote === 5));
  refused(await propose(prId, restarted));

  await h!.pg.execute(`UPDATE ${NS}.effect SET at='2020-01-01' WHERE owner='reviewer-write'`);
  await housekeeping(h!.host);
  assert.equal(await has(prId), true);

  const other = await readyPr();
  assert.equal(other.pr.lastMergeSourceCommit.commitId, pr.lastMergeSourceCommit.commitId);
  assert.equal((await review(other.prId)).error, undefined);
  assert.equal(await has(other.prId), false);
  assert.equal(data(await facts(other.prId)).ready, true);

  const oldHead = pr.lastMergeSourceCommit.commitId;
  pr.lastMergeSourceCommit = { commitId: 'b'.repeat(40) };
  assert.equal((await review(prId)).error, 'review_busy');
  assert.equal(await has(prId, oldHead), true);
  assert.equal(await has(prId), true);
  assert.equal(data(await facts(prId)).ready, false);
  const proposal = await propose(prId);
  assert.equal(proposal.error, 'not_ready');
  assert.equal(completions().length, 0);
});

ok('known veto and definitive refusal are durable outcomes, not unresolved markers; same-head review can safely retry', async () => {
  setMode();
  const { prId } = await readyPr();
  assert.equal((await review(prId, -10)).error, undefined);
  assert.equal(await has(prId), false);
  assert.equal((await review(prId, 10)).error, undefined);
  assert.equal(await has(prId), false);

  const context = ctx(REVIEWER_AGENT);
  fake.fail(/^PUT .*\/reviewers\//, 400);
  assert.equal((await review(prId, 5, context)).error, 'ado_bad_request');
  assert.equal(await has(prId), false);
  assert.equal((await review(prId, 5, context)).error, undefined);
  assert.equal(await has(prId), false);
});

ok('unusable success stays blocked for approval and final manual completion', async () => {
  setMode();
  const { prId, pr } = await readyPr();
  assert.equal((await review(prId, 10)).error, undefined);
  const proposal = await propose(prId);
  assert.equal(proposal.error, undefined, JSON.stringify(proposal));
  const actionId = data(proposal).actionId as string;
  assert.equal((await approve(actionId, pr.lastMergeSourceCommit.commitId)).error, undefined);
  fake.extra = async (method, path, _query, body) => method === 'PUT' && path.includes(`/pullrequests/${prId}/reviewers/`) && (body as { vote: number }).vote === 5
    ? { status: 200, body: {} } : undefined;
  try {
    await assert.rejects(review(prId, 5), (error: unknown) => error instanceof UnknownWriteOutcome);
  } finally { fake.extra = null; }
  assert.equal(await has(prId), true);
  assert.equal(data(await facts(prId)).ready, false);
  assert.equal((await apply(actionId)).error, 'not_ready');
  assert.equal(completions().length, 0);
});

for (const mode of ['approvers', 'board', 'both']) {
  ok(`${mode}: pending review refuses approval/application and a marker after recheck prevents the final send`, async () => {
    fake.calls.length = 0;
    setMode(mode);
    const { issue, prId, pr } = await readyPr();
    assert.equal((await review(prId)).error, undefined);
    const proposal = await propose(prId);
    assert.equal(proposal.error, undefined, JSON.stringify(proposal));
    const { actionId } = data(proposal);
    await mark(prId, 'after-proposal');
    let interactionId = data(proposal).interactionId;
    if (mode !== 'board') {
      refused(await approve(actionId, pr.lastMergeSourceCommit.commitId));
      await svc.store.clearUnresolvedReviewMarker(...markerArgs(prId), 'after-proposal');
      if (mode === 'both') {
        const originalRequest = h!.host.issues.requestConfirmation;
        h!.host.issues.requestConfirmation = async (...args: Parameters<typeof originalRequest>) => {
          const durable = (await h!.pg.query<{ status: string; approved_by_agent_id: string | null }>(`SELECT status,approved_by_agent_id FROM ${NS}.action WHERE id=$1`, [actionId]))[0];
          assert.equal(durable?.status, 'awaiting_confirmation');
          assert.equal(durable?.approved_by_agent_id, APPROVER);
          return originalRequest(...args);
        };
        try { assert.equal((await approve(actionId, pr.lastMergeSourceCommit.commitId)).error, undefined); }
        finally { h!.host.issues.requestConfirmation = originalRequest; }
      } else assert.equal((await approve(actionId, pr.lastMergeSourceCommit.commitId)).error, undefined);
      interactionId = (await h!.pg.query<{ interaction_id: string }>(`SELECT interaction_id FROM ${NS}.action WHERE id=$1`, [actionId]))[0]!.interaction_id;
      await mark(prId, 'after-approval');
    }
    if (mode !== 'approvers') {
      const card = h!.interactions.get(interactionId)!;
      Object.assign(card, { status: 'resolved', outcome: 'accepted', resolvedByUserId: 'board-member' });
    }
    refused(await apply(actionId));
    await svc.store.clearUnresolvedReviewMarker(...markerArgs(prId), 'after-proposal');
    await svc.store.clearUnresolvedReviewMarker(...markerArgs(prId), 'after-approval');

    const original = svc.store.claimReviewDispatch;
    let injected = false;
    svc.store.claimReviewDispatch = async (...args) => {
      injected = await mark(prId, 'after-recheck');
      return original.call(svc.store, ...args);
    };
    try {
      if (mode === 'approvers') {
        await settleApprovedActions(svc, run);
        assert.ok(issue.comments.some(comment => /not_ready.*unresolved review write/i.test(comment)));
      } else refused(await apply(actionId));
    } finally { svc.store.claimReviewDispatch = original; }
    assert.equal(injected, true);
    assert.equal(completions().length, 0);
  });
}

ok('lost verdict persistence acknowledgment leaves the marker and sends no review write', async () => {
  setMode();
  const { prId } = await readyPr();
  const original = svc.store.addVerdict;
  svc.store.addVerdict = async (verdict) => {
    await original.call(svc.store, verdict);
    throw new Error('injected lost database acknowledgment');
  };
  const start = fake.calls.length;
  try {
    await assert.rejects(review(prId), (error: unknown) => error instanceof UnknownWriteOutcome && error.out.error === 'tool_failed');
  } finally { svc.store.addVerdict = original; }
  assert.equal(await has(prId), true);
  assert.equal(fake.calls.slice(start).filter(call => call.method === 'PUT' || call.method === 'POST').length, 0);
  refused(await propose(prId));
});

for (const ordering of ['review-first', 'gate-error', 'merge-first'] as const) ok(`manual completion final dispatch: ${ordering}`, async () => {
  fake.calls.length = 0;
  setMode();
  const { prId } = await readyPr();
  assert.equal((await review(prId)).error, undefined);
  const proposal = await propose(prId);
  assert.equal(proposal.error, undefined, JSON.stringify(proposal));
  const { actionId } = data(proposal);
  const head = fake.prs.get(prId)!.lastMergeSourceCommit.commitId;
  assert.equal((await approve(actionId, head)).error, undefined);

  let injected = false;
  const original = svc.store.claimReviewDispatch;
  svc.store.claimReviewDispatch = async (...args) => {
    if (ordering === 'review-first') injected = await mark(prId, 'veto-before-dispatch');
    if (ordering === 'gate-error') {
      injected = true;
      throw new Error('review dispatch gate unavailable');
    }
    return original.call(svc.store, ...args);
  };
  if (ordering === 'merge-first') fake.extra = async (method, path) => {
    if (method !== 'PATCH' || !path.endsWith(`/pullrequests/${prId}`)) return;
    const start = fake.calls.length;
    assert.equal((await review(prId, -10)).error, 'review_busy');
    assert.equal(fake.calls.slice(start).filter(call => call.method === 'PUT' || call.method === 'POST').length, 0);
    const [company, , project, repo] = markerArgs(prId);
    assert.deepEqual((await svc.store.verdictsFor(company, project, repo, prId, head)).map(verdict => verdict.vote), [10]);
    injected = true;
    return undefined;
  };
  try {
    const out = await apply(actionId);
    if (ordering === 'review-first') refused(out);
    else if (ordering === 'gate-error') assert.ok(out.error);
    else assert.equal(out.error, undefined, JSON.stringify(out));
  } finally {
    svc.store.claimReviewDispatch = original;
    fake.extra = null;
  }
  assert.ok(injected, 'the final dispatch boundary was reached');
  assert.equal(completions().length, ordering === 'merge-first' ? 1 : 0);
});

ok('a held dispatch fence refuses a late veto without a verdict or provider write, on exactly that head', async () => {
  setMode();
  const { prId } = await readyPr();
  const [company, org, project, repo, , head] = markerArgs(prId);
  const otherStore = new Service(h!.host).store;
  const release = await otherStore.claimReviewDispatch(company, org.toUpperCase(), project.toUpperCase(), repo.toUpperCase(), prId, head.toUpperCase());
  assert.ok(release);
  try {
    assert.equal(await has(prId), false);
    const start = fake.calls.length;
    assert.equal((await review(prId, -10)).error, 'review_busy');
    assert.equal(fake.calls.slice(start).filter(call => call.method === 'PUT' || call.method === 'POST').length, 0);
    assert.deepEqual(await svc.store.verdictsFor(company, project, repo, prId, head), []);
    assert.equal(await svc.store.claimReviewDispatch(...markerArgs(prId)), null);
    assert.equal(await svc.store.markUnresolvedReview(...markerArgs(prId, 'f'.repeat(40)), 'other-head'), false);
  } finally { await release(); }
  assert.equal(await mark(prId, 'after-release'), true);
  assert.equal(await otherStore.claimReviewDispatch(...markerArgs(prId)), null);
});

ok('review writes are held unresolved when dispatch-time head or canonical tuple cannot be verified', async () => {
  setMode();
  const first = await readyPr();
  fake.extra = (method, path) => {
    if (method === 'PUT' && path.includes(`/pullrequests/${first.prId}/reviewers/`)) first.pr.lastMergeSourceCommit = { commitId: 'c'.repeat(40) };
    return undefined;
  };
  try { await assert.rejects(review(first.prId), (error: unknown) => error instanceof UnknownWriteOutcome); } finally { fake.extra = null; }
  assert.equal(await has(first.prId, 'a'.repeat(40)), true, 'the previous head marker is not cleared by the changed-head readback');

  const second = await readyPr();
  const canonicalProjectId = fake.project.id;
  fake.extra = (method, path) => {
    if (method === 'PUT' && path.includes(`/pullrequests/${second.prId}/reviewers/`)) {
      second.pr.repository.project.id = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      return { status: 200, body: { vote: 10 } };
    }
    return undefined;
  };
  try { await assert.rejects(review(second.prId), (error: unknown) => error instanceof UnknownWriteOutcome); }
  finally { fake.extra = null; fake.project.id = canonicalProjectId; }
  assert.equal(await has(second.prId), true, 'a canonical tuple mismatch cannot settle the provider write marker');
});

ok('an elapsed but still-live provider dispatch fence is never recovered by age', async () => {
  const { prId } = await readyPr();
  const [company, org, project, repo] = markerArgs(prId);
  const fence = `unresolved-review:${company}:${org}:${project}:${repo}:${prId}:`.toLowerCase();
  const staleAt = new Date(Date.now() - 10 * 60_000).toISOString();
  assert.equal(await svc.store.once(company, fence, staleAt, 'review-dispatch', 'live-provider-owner'), true);
  assert.equal(await svc.store.claimReviewDispatch(...markerArgs(prId)), null, 'elapsed time alone cannot take a live dispatch fence');
  await h!.pg.execute(`DELETE FROM ${NS}.effect WHERE company_id=$1 AND effect_key=$2 AND owner='review-dispatch' AND outcome='live-provider-owner'`, [company, fence]);
});

ok('an abandoned local coordination fence is recovered without clearing an unresolved provider write', async () => {
  const { prId } = await readyPr();
  assert.equal(await mark(prId, 'provider-effect-unknown'), true);
  const [company, org, project, repo] = markerArgs(prId);
  const fence = `unresolved-review:${company}:${org}:${project}:${repo}:${prId}:`.toLowerCase();
  const staleAt = new Date(Date.now() - 10 * 60_000).toISOString();
  assert.equal(await svc.store.once(company, fence, staleAt, 'review-local', 'orphaned-local-claim'), true);
  assert.equal(await svc.store.claimReviewDispatch(...markerArgs(prId)), null, 'the provider marker still blocks a new dispatch');
  assert.equal(await svc.store.seen(company, fence), false, 'the abandoned local mutex was recovered and released');
  assert.equal(await has(prId), true, 'unknown provider effect remains durable');
});
