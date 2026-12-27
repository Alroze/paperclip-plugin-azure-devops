// A write tool whose outcome is unknown or partial throws, so the host does not run the identical call again; a definite refusal is still `{ error }`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeAdo } from './fake-ado.ts';
import { randomUUID } from 'node:crypto';
import { addIssue, AUTHOR_AGENT, baseConfig, COMPANY, makeHarness, OPERATOR_AGENT, REVIEWER_AGENT, type Harness, unknownOutcome } from './test-host.ts';
import { parseConfig } from '../src/config.ts';
import { NS } from '../src/namespace.ts';
import { hashArgs } from '../src/tools/gate.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner, settleApprovedActions } from '../src/tools/index.ts';
const TTL_MS = 24 * 3600_000;

let fake: FakeAdo; let h: Harness | null; let svc: Service; let run: ReturnType<typeof makeToolRunner>;
/** Replaces the transport for the requests it matches. `send` performs the real request, so a lost answer is a write that landed. */
let wire: ((method: string, url: string, send: () => Promise<Response>) => Promise<Response> | null) | null = null;
test.before(async () => {
  fake = await new FakeAdo().start();
  h = await makeHarness(fake);
  if (!h) return;
  h.configs.set(COMPANY, parseConfig(baseConfig(fake, { approval: { verdictFunctions: { qa: [REVIEWER_AGENT] } } })));
  const real = h.host.fetch;
  h.host.fetch = (u, i) => wire?.(i?.method ?? 'GET', u, () => real(u, i)) ?? real(u, i);
  svc = new Service(h.host);
  run = makeToolRunner(svc, async () => 'Agent');
});
test.after(async () => { await h?.stop(); await fake.stop(); });

let n = 0; const ctx = (agentId: string, issueId?: string) => { const c = { agentId, runId: `d0000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, companyId: COMPANY }; if (issueId) h!.checkouts.set(c.runId, issueId); return c; };
const ok = (name: string, fn: () => Promise<void>) => test(name, async (t) => {
  if (!h) return t.skip('embedded Postgres not available');
  try { await fn(); } finally { wire = null; fake.failures.length = 0; }
});
const data = (r: { data?: unknown }) => r.data as Record<string, any>;
const UNKNOWN = /may have been applied, in whole or in part \([a-z_]+\); look at Azure DevOps/;
const UNKNOWN_PR_POST = /may have been applied, in whole or in part \([a-z_]+\); .*Do not retry, reword, or delegate the same intended post, even in a later run/;
let nextPr = 500;
const pr = () => fake.addPr({ pullRequestId: ++nextPr, sourceRefName: `refs/heads/alice/topic-${nextPr}` });
const writes = (method: string, match: RegExp) => fake.calls.filter((c) => c.method === method && match.test(c.path)).length;
const comment = (prId: number) => ({ prId, repository: 'widgets', content: 'hello' });
const review = (prId: number) => ({ prId, repository: 'widgets', iteration: 1, vote: 10, summary: 'Fine' });
/** The request reaches the server; its answer is lost. */
const lose = (method: string, match: RegExp, error: Error) => { wire = (m, u, send) => (m === method && match.test(new URL(u).pathname) ? send().then(() => { throw error; }) : null); };

for (const [name, error] of [['network error', new TypeError('fetch failed: secret-host-detail')], ['timeout', new DOMException('secret-host-detail', 'TimeoutError')]] as const) {
  ok(`${name} after the send throws, and the identical call neither runs again nor claims success`, async () => {
    const p = pr(); const c = ctx(AUTHOR_AGENT);
    lose('POST', /\/threads$/, error);
    await assert.rejects(run('ado_pr_comment_post', comment(p.pullRequestId), c), (e: Error) => UNKNOWN_PR_POST.test(e.message) && !e.message.includes('secret-host-detail'));
    wire = null;
    await assert.rejects(run('ado_pr_comment_post', comment(p.pullRequestId), c), UNKNOWN_PR_POST);
    assert.equal(p.threads.length, 1, 'posted once');
  });
}

for (const status of [500, 503, 408]) {
  ok(`HTTP ${status} on a write throws, without the response text`, async () => {
    const p = pr();
    fake.fail(/^POST .*\/threads$/, status, 1, undefined, { message: 'secret-response-text' });
    await assert.rejects(run('ado_pr_comment_post', comment(p.pullRequestId), ctx(AUTHOR_AGENT)), (e: Error) => UNKNOWN_PR_POST.test(e.message) && !e.message.includes('secret-response-text'));
  });
}

ok('a definite 4xx or 429 on the write is still { error }, and the same call may run again', async () => {
  for (const [status, code] of [[400, 'ado_bad_request'], [403, 'not_found_or_forbidden'], [401, 'ado_auth'], [429, 'ado_rate_limited']] as const) {
    const p = pr(); const c = ctx(AUTHOR_AGENT);
    fake.fail(/^POST .*\/threads$/, status, 1, { 'retry-after': '6' });
    assert.equal((await run('ado_pr_comment_post', comment(p.pullRequestId), c)).error, code);
    h!.now.t += 10_000; // past the park of the 429
    const again = await run('ado_pr_comment_post', comment(p.pullRequestId), c);
    assert.equal(again.error, undefined, JSON.stringify(again));
    assert.equal(p.threads.length, 1);
  }
});

ok('a failure before anything was sent is still { error }: the read before the write, and a refusal by the plugin', async () => {
  const p = pr();
  wire = (m, u) => (m === 'GET' && new URL(u).pathname.includes('/pullrequests/') ? Promise.reject(new TypeError('fetch failed')) : null);
  assert.equal((await run('ado_pr_comment_post', comment(p.pullRequestId), ctx(AUTHOR_AGENT))).error, 'ado_unavailable');
  wire = null;
  assert.equal((await run('ado_pr_comment_post', { ...comment(p.pullRequestId), content: ' ' }, ctx(AUTHOR_AGENT))).error, 'bad_request');
  assert.equal(p.threads.length, 0);
});

ok('a partly done review throws: the vote is recorded and the summary then refused', async () => {
  const p = pr(); const c = ctx(REVIEWER_AGENT);
  fake.fail(/^POST .*\/threads$/, 400);
  await assert.rejects(run('ado_pr_review_post', review(p.pullRequestId), c), UNKNOWN_PR_POST);
  assert.equal(p.reviewers[0]!.vote, 10);
  const votes = writes('PUT', /\/reviewers\//);
  await assert.rejects(run('ado_pr_review_post', review(p.pullRequestId), c), UNKNOWN_PR_POST);
  assert.equal(writes('PUT', /\/reviewers\//), votes, 'the vote is not sent again');
});

ok('a retried write whose first attempt had no answer stays unknown when the retry is refused', async () => {
  const p = pr();
  fake.fail(/^PUT .*\/reviewers\//, 500);
  fake.fail(/^PUT .*\/reviewers\//, 400);
  await assert.rejects(run('ado_pr_review_post', review(p.pullRequestId), ctx(REVIEWER_AGENT)), UNKNOWN_PR_POST);
});

ok('a successful write is unchanged, and its duplicate is acknowledged', async () => {
  const p = pr(); const c = ctx(AUTHOR_AGENT);
  const first = await run('ado_pr_comment_post', comment(p.pullRequestId), c);
  assert.equal(first.error, undefined, JSON.stringify(first));
  assert.equal(data(await run('ado_pr_comment_post', comment(p.pullRequestId), c)).duplicate, true);
  assert.equal(p.threads.length, 1);
});

ok('an unexpected exception in a write tool throws, even when only the plugin database was in play', async () => {
  const issue = addIssue(h!, 'ENG-600');
  const p = pr();
  const addLink = svc.store.addLink.bind(svc.store);
  svc.store.addLink = async () => { throw new Error('secret-db-detail'); };
  try {
    await assert.rejects(run('ado_link_create', { issueId: issue.id, kind: 'pull_request', externalId: p.pullRequestId, repository: 'widgets' }, ctx(AUTHOR_AGENT)), (e: Error) => UNKNOWN.test(e.message) && !e.message.includes('secret-db-detail'));
  } finally { svc.store.addLink = addLink; }
});

ok('a read tool is unchanged', async () => {
  const p = pr();
  fake.fail(/^GET .*\/pullrequests\//, 500, 10);
  assert.equal((await run('ado_pr_get', { prId: p.pullRequestId, repository: 'widgets' }, ctx(AUTHOR_AGENT))).error, 'ado_unavailable');
});

ok('a gated apply with no answer throws once; the action is failed and is not applied again', async () => {
  addIssue(h!, 'ENG-601', { assigneeAgentId: OPERATOR_AGENT });
  const p = pr(); const c = ctx(OPERATOR_AGENT);
  const proposed = await run('ado_pr_abandon_apply', { prId: p.pullRequestId, repository: 'widgets' }, c);
  assert.equal(proposed.error, undefined, JSON.stringify(proposed));
  const card = h!.interactions.get(data(proposed).interactionId)!; card.status = 'resolved'; card.outcome = 'accepted'; card.resolvedByUserId = 'board-user';
  fake.fail(/^PATCH .*\/pullrequests\//, 502);
  await assert.rejects(run('ado_pr_abandon_apply', { actionId: data(proposed).actionId }, c), UNKNOWN);
  assert.equal((await run('ado_pr_abandon_apply', { actionId: data(proposed).actionId }, c)).error, 'action_failed');
  assert.equal(writes('PATCH', new RegExp(`/pullrequests/${p.pullRequestId}$`)), 1);
});

ok('the background apply does not throw: an unknown outcome ends the action as before', async () => {
  const issue = addIssue(h!, 'ENG-602', { assigneeAgentId: OPERATOR_AGENT });
  h!.issues.forEach((i) => { if (i !== issue) i.status = 'done'; });
  const p = pr();
  const proposed = await run('ado_pr_abandon_apply', { prId: p.pullRequestId, repository: 'widgets' }, ctx(OPERATOR_AGENT));
  assert.equal(proposed.error, undefined, JSON.stringify(proposed));
  const card = h!.interactions.get(data(proposed).interactionId)!; card.status = 'resolved'; card.outcome = 'accepted'; card.resolvedByUserId = 'board-user';
  fake.fail(/^PATCH .*\/pullrequests\//, 400);
  fake.fail(/^PATCH .*\/pullrequests\//, 500);
  await settleApprovedActions(svc, run);
  const rows = await h!.pg.query<{ status: string }>(`SELECT status FROM plugin_azure_devops_4c61b1230e.action WHERE id=$1`, [data(proposed).actionId]);
  assert.equal(rows[0]!.status, 'failed');
  assert.ok(issue.comments.some((x) => /could not be applied: ado_bad_request/.test(x)));
});

ok('a stale-apply unknown outcome marks unsure before throwing, so trackWrites throws UnknownWriteOutcome and the replay reservation is retained', async () => {
  const issue = addIssue(h!, 'ENG-701', { assigneeAgentId: OPERATOR_AGENT });
  const p = pr(); const c = ctx(OPERATOR_AGENT, issue.id);
  // Pre-create an action whose last known outcome is unknown: the exact state the stale-apply gate lands on.
  const argsRedacted = JSON.stringify({ prId: p.pullRequestId, repository: 'widgets' });
  const hash = hashArgs(argsRedacted);
  const id = (await h!.pg.query<{ id: string }>(`INSERT INTO ${NS}.action (id,company_id,issue_id,agent_id,run_id,tool,args_hash,args_redacted,risk_class,status,created_at,expires_at,idempotency_key,gate_mode,result) VALUES ($1,$2,$3,$4,$5,'ado_pr_abandon_apply',$6,$7::jsonb,'G','failed',$8,$9,$10,'board',$11::jsonb) RETURNING id`,
    [randomUUID(), COMPANY, issue.id, OPERATOR_AGENT, c.runId, hash, argsRedacted, new Date(h!.now.t).toISOString(), new Date(h!.now.t + TTL_MS).toISOString(), randomUUID(), JSON.stringify({ error: 'outcome_unknown' })]))[0]!.id;
  const r = await unknownOutcome(run('ado_pr_abandon_apply', { actionId: id }, c));
  // The fixed message: fixed code, no arguments, no remote data.
  assert.equal(r.error, 'outcome_unknown');
  assert.match(String(r.content), /Check Azure DevOps before proposing it again/);
  assert.ok(!String(r.content).includes('PATCH') && !String(r.content).includes('secret'), 'no arguments or remote data');
  // Nothing was written to Azure DevOps for this stale action.
  assert.equal(writes('PATCH', new RegExp(`/pullrequests/${p.pullRequestId}$`)), 0);
});

ok('same-run recovery does not repeat the write: repeated attempts on the same unknown-outcome action refuse without writing', async () => {
  const issue = addIssue(h!, 'ENG-702', { assigneeAgentId: OPERATOR_AGENT });
  const p = pr(); const c = ctx(OPERATOR_AGENT, issue.id);
  const argsRedacted = JSON.stringify({ prId: p.pullRequestId, repository: 'widgets' });
  const hash = hashArgs(argsRedacted);
  const id = (await h!.pg.query<{ id: string }>(`INSERT INTO ${NS}.action (id,company_id,issue_id,agent_id,run_id,tool,args_hash,args_redacted,risk_class,status,created_at,expires_at,idempotency_key,gate_mode,result) VALUES ($1,$2,$3,$4,$5,'ado_pr_abandon_apply',$6,$7::jsonb,'G','failed',$8,$9,$10,'board',$11::jsonb) RETURNING id`,
    [randomUUID(), COMPANY, issue.id, OPERATOR_AGENT, c.runId, hash, argsRedacted, new Date(h!.now.t).toISOString(), new Date(h!.now.t + TTL_MS).toISOString(), randomUUID(), JSON.stringify({ error: 'outcome_unknown' })]))[0]!.id;
  // First attempt: UnknownWriteOutcome throws, nothing written.
  await unknownOutcome(run('ado_pr_abandon_apply', { actionId: id }, c));
  // Second attempt in the same run: still refused, nothing written again.
  await unknownOutcome(run('ado_pr_abandon_apply', { actionId: id }, c));
  assert.equal(writes('PATCH', new RegExp(`/pullrequests/${p.pullRequestId}$`)), 0);
});
