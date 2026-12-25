// Merge approval inside the organisation: verdict ledger, mechanical preconditions, approver tools, escalation, dual control.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeAdo } from './fake-ado.ts';
import { addIssue, AUTHOR_AGENT, baseConfig, COMPANY, makeHarness, OPERATOR_AGENT, REVIEWER_AGENT, type Harness, unknownOutcome } from './test-host.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner, settleApprovedActions } from '../src/tools/index.ts';
import { parseConfig, validateConfig } from '../src/config.ts';
import { NS } from '../src/namespace.ts';
import { hashArgs, listApprovalLocks, recoverApprovalLock, withApprovalLock } from '../src/tools/gate.ts';
import { createTestHarness } from '@paperclipai/plugin-sdk/testing';
import plugin from '../src/worker.ts';
import manifest from '../manifest.json' with { type: 'json' };

const SECURITY = 'a0000000-0000-4000-8000-000000000004';
const CEO = 'a0000000-0000-4000-8000-000000000005';
const TECH_LEAD = 'a0000000-0000-4000-8000-000000000006';
const approval = (over: Record<string, unknown> = {}) => ({ mode: 'approvers', approverAgentIds: [CEO, TECH_LEAD], verdictFunctions: { qa: [REVIEWER_AGENT], security: [SECURITY] }, requiredVerdictFunctions: ['qa', 'security'], ...over });
const cfgWith = (fake: FakeAdo, ap: Record<string, unknown>, extra: Record<string, unknown> = {}) => parseConfig(baseConfig(fake, {
  roles: { authorAgentIds: [AUTHOR_AGENT], reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT] }, approval: ap, ...extra }));

let fake: FakeAdo; let h: Harness | null; let svc: Service; let run: ReturnType<typeof makeToolRunner>;
test.before(async () => {
  fake = await new FakeAdo().start(); h = await makeHarness(fake); if (!h) return;
  svc = new Service(h.host); run = makeToolRunner(svc, async (_c, id) => ({ [AUTHOR_AGENT]: 'Alice', [REVIEWER_AGENT]: 'QA', [SECURITY]: 'Sec', [CEO]: 'Chief', [TECH_LEAD]: 'Lead', [OPERATOR_AGENT]: 'Operator' } as Record<string, string>)[id] ?? 'Agent');
});
test.after(async () => { await h?.stop(); await fake.stop(); });
let n = 0; const ctx = (agentId: string) => ({ agentId, runId: `e0000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, companyId: COMPANY });
const ok = (name: string, fn: () => Promise<void>) => test(name, async (t) => { if (!h) return t.skip('embedded Postgres not available'); await fn(); });
const data = (r: { data?: unknown }) => r.data as Record<string, any>;
const setMode = (ap: Record<string, unknown>, extra: Record<string, unknown> = {}) => h!.configs.set(COMPANY, cfgWith(fake, ap, extra));

async function readyPr(key: string, branch: string) {
  const issue = addIssue(h!, key);
  const created = await run('ado_pr_create', { repository: 'widgets', sourceBranch: branch, title: key, issueId: issue.id }, ctx(AUTHOR_AGENT));
  assert.equal(created.error, undefined, JSON.stringify(created));
  const prId = data(created).prId; const pr = fake.prs.get(prId)!;
  fake.evaluations.set(prId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  return { issue, prId, pr };
}
const review = (prId: number, agent: string, vote = 10, iteration = 1) => run('ado_pr_review_post', { prId, repository: 'widgets', iteration, vote, summary: 'checked' }, ctx(agent));

ok('approvers mode: not ready without verdicts, then proposal, facts, approval and apply by the plugin; nobody from the board is asked', async () => {
  setMode(approval());
  const { issue, prId, pr } = await readyPr('ENG-300', 'alice/eng-300-merge');
  pr.statuses = [{ id: 1, state: 'succeeded', description: 'ok', context: { name: 'review', genre: 'paperclip' }, iterationId: 1 }];
  const early = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash', reason: 'ready' }, ctx(OPERATOR_AGENT));
  assert.equal(early.error, 'not_ready'); assert.match(String(early.content), /no qa verdict/);
  assert.equal((await review(prId, REVIEWER_AGENT)).error, undefined);
  assert.equal((await review(prId, SECURITY, 5)).error, undefined);
  const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash', reason: 'ready' }, ctx(OPERATOR_AGENT));
  assert.equal(p.error, undefined, JSON.stringify(p)); assert.equal(data(p).status, 'awaiting_approval');
  assert.equal(h!.interactions.size, 0, 'no human card in approvers mode');
  const task = [...h!.issues.values()].find((i) => i.parentId === issue.id); assert.ok(task, 'an approval task exists'); assert.equal(task!.assigneeAgentId, CEO);
  const facts = await run('ado_pr_approval_get', { actionId: data(p).actionId }, ctx(CEO));
  assert.equal(data(facts).ready, true, JSON.stringify(facts)); assert.equal(data(facts).verdicts.length, 2);
  const head = data(facts).headCommit as string;
  assert.equal((await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'approve', headCommit: '1234567' }, ctx(CEO))).error, 'commit_mismatch');
  assert.equal((await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'approve', headCommit: head }, ctx(AUTHOR_AGENT))).error, 'role_denied');
  assert.equal((await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'approve', headCommit: head }, ctx(OPERATOR_AGENT))).error, 'role_denied', 'the proposer is not an approver');
  assert.equal(pr.status, 'active');
  const a = await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'approve', headCommit: head }, ctx(CEO));
  assert.equal(a.error, undefined, JSON.stringify(a)); assert.equal(data(a).status, 'approved');
  assert.equal((await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'approve', headCommit: head }, ctx(CEO))).error, undefined, 'idempotent');
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(pr.status, 'completed'); assert.notEqual(pr.completionOptions?.bypassPolicy, true);
  assert.ok(issue.comments.some((c) => /Approved by Chief/.test(c)));
  const act = (await h!.pg.query<{ status: string; approved_by_agent_id: string }>(`SELECT status,approved_by_agent_id FROM ${NS}.action WHERE id=$1`, [data(p).actionId]))[0]!;
  assert.deepEqual([act.status, act.approved_by_agent_id], ['applied', CEO]);
});

ok('a push after the verdicts empties them; an approval for an older commit is refused; a later negative vote cancels a verdict', async () => {
  setMode(approval());
  const { prId, pr } = await readyPr('ENG-301', 'alice/eng-301-push');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT));
  assert.equal(data(p).status, 'awaiting_approval');
  const head = data(await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO))).headCommit as string;
  pr.lastMergeSourceCommit = { commitId: 'e'.repeat(40) };
  const r = await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'approve', headCommit: head }, ctx(CEO));
  assert.equal(r.error, 'commit_changed');
  const facts = await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO));
  assert.equal(data(facts).ready, false); assert.match(String(facts.content), /no qa verdict/);
});

ok('separation of duties: the author, a verdict giver and an unknown author cannot be approved around', async () => {
  const { prId } = await readyPr('ENG-302', 'alice/eng-302-sep');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  // the approver authored the pull request
  setMode(approval({ approverAgentIds: [AUTHOR_AGENT, CEO] }));
  const asAuthor = await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(AUTHOR_AGENT));
  assert.match(String(asAuthor.content), /you authored this pull request/);
  // a verdict giver as approver is a config error
  const bad = validateConfig(cfgWith(fake, approval({ approverAgentIds: [REVIEWER_AGENT] })));
  assert.equal(bad.ok, false); assert.ok(bad.errors.some((e) => /cannot also give a verdict/.test(e)));
  const noFn = validateConfig(cfgWith(fake, approval({ verdictFunctions: { qa: [REVIEWER_AGENT] } })));
  assert.ok(noFn.errors.some((e) => /"security" verdict function/.test(e)));
  assert.ok(validateConfig(cfgWith(fake, approval({ approverAgentIds: [] }))).errors.some((e) => /at least one approver/.test(e)));
  assert.equal(validateConfig(cfgWith(fake, approval())).ok, true);
  // PR with no recorded author agent
  const other = fake.addPr({ pullRequestId: 777, title: 'x', sourceRefName: 'refs/heads/other/x' });
  fake.evaluations.set(other.pullRequestId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  setMode(approval());
  const unknown = await run('ado_pr_approval_get', { prId: 777, repository: 'widgets' }, ctx(CEO));
  assert.match(String(unknown.content), /author agent of this pull request is not recorded/);
  setMode(approval({ allowUnknownAuthor: true }));
  assert.doesNotMatch(String((await run('ado_pr_approval_get', { prId: 777, repository: 'widgets' }, ctx(CEO))).content), /not recorded/);
});

ok('reject needs a reason and ends the request; the board mode default is untouched', async () => {
  setMode(approval());
  const { prId } = await readyPr('ENG-303', 'alice/eng-303-rej');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT));
  assert.equal((await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'reject' }, ctx(CEO))).error, 'bad_request');
  assert.equal((await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'reject', reason: 'not now' }, ctx(CEO))).error, undefined);
  const row = (await h!.pg.query<{ status: string; reject_reason: string }>(`SELECT status,reject_reason FROM ${NS}.action WHERE id=$1`, [data(p).actionId]))[0]!;
  assert.deepEqual([row.status, row.reject_reason], ['rejected', 'not now']);
  setMode({ mode: 'board' });
  assert.equal(parseConfig({}).approval.mode, 'board');
});

ok('no approver in time: escalated to the board as a human-only card, and the board decision applies it', async () => {
  setMode(approval({ approvalTimeoutMinutes: 15 }));
  const { issue, prId, pr } = await readyPr('ENG-304', 'alice/eng-304-late');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT));
  assert.equal(await settleApprovedActions(svc, run), 0, 'nothing to do before the deadline');
  h!.now.t += 16 * 60_000;
  await settleApprovedActions(svc, run);
  const row = (await h!.pg.query<{ status: string; interaction_id: string }>(`SELECT status,interaction_id FROM ${NS}.action WHERE id=$1`, [data(p).actionId]))[0]!;
  assert.equal(row.status, 'escalated'); assert.ok(h!.interactions.get(row.interaction_id));
  assert.ok(issue.comments.some((c) => /escalated to the board/.test(c)));
  const card = h!.interactions.get(row.interaction_id)!; card.status = 'resolved'; card.outcome = 'accepted'; card.resolvedByUserId = 'gX9MVIvukHQLc5Lz3dvW8go3YSHnrkOE';
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(pr.status, 'completed');
});

ok('both mode: an approver and then a person; an agent cannot stand in for the person', async () => {
  setMode(approval({ mode: 'both' }));
  const { prId, pr } = await readyPr('ENG-305', 'alice/eng-305-both');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT));
  const head = data(await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(TECH_LEAD))).headCommit as string;
  const a = await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'approve', headCommit: head }, ctx(TECH_LEAD));
  assert.equal(data(a).status, 'awaiting_confirmation');
  assert.equal(await settleApprovedActions(svc, run), 0, 'waits for the person');
  const row = (await h!.pg.query<{ interaction_id: string }>(`SELECT interaction_id FROM ${NS}.action WHERE id=$1`, [data(p).actionId]))[0]!;
  const card = h!.interactions.get(row.interaction_id)!; card.status = 'resolved'; card.outcome = 'accepted'; card.resolvedByAgentId = CEO;
  await settleApprovedActions(svc, run); assert.equal(pr.status, 'active', 'an agent-accepted card does not count');
});

ok('staging gate: required for listed repositories, posted by gate agents only, per commit', async () => {
  setMode(approval({ stagingGateAgentIds: [OPERATOR_AGENT] }), { projects: [{ projectId: fake.project.id, name: fake.project.name, protectedBranches: ['refs/heads/main'], stagingGateRepositories: ['widgets'] }] });
  const { prId } = await readyPr('ENG-306', 'alice/eng-306-gate');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  assert.match(String((await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT))).content), /staging gate has no result/);
  const g = { prId, repository: 'widgets', state: 'succeeded', evidenceUrl: 'https://ci.example/run/1' };
  assert.equal((await run('ado_pr_gate_post', g, ctx(CEO))).error, 'role_denied');
  assert.equal((await run('ado_pr_gate_post', g, ctx(OPERATOR_AGENT))).error, undefined);
  const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT));
  assert.equal(data(p).status, 'awaiting_approval', JSON.stringify(p));
});

ok('without the issues.create capability the approvers are asked by a comment and a wake-up', async () => {
  setMode(approval()); h!.childIssues.allowed = false;
  try {
    const { issue, prId } = await readyPr('ENG-307', 'alice/eng-307-nocap');
    await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
    const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT));
    assert.equal(p.error, undefined, JSON.stringify(p));
    assert.ok(issue.comments.some((c) => /Merge approval needed/.test(c)) && issue.wakes.some((w) => w.reason === 'approval_requested'));
  } finally { h!.childIssues.allowed = true; }
});

ok('config holes are closed: empty or shared verdict functions, approvers who are authors, reviewers or gate agents', async () => {
  const errs = (ap: Record<string, unknown>, roles?: Record<string, unknown>) => validateConfig(cfgWith(fake, approval(ap), roles ? { roles } : {})).errors.join(' | ');
  assert.match(errs({ requiredVerdictFunctions: [] }), /at least one verdict function/);
  assert.match(errs({ verdictFunctions: { qa: [REVIEWER_AGENT], security: [REVIEWER_AGENT] } }), /both the qa and the security verdict/);
  assert.doesNotMatch(errs({ approverAgentIds: [CEO, AUTHOR_AGENT] }), /author/, 'an approver may be an author: the per-pull-request refusal does the work');
  assert.match(errs({ approverAgentIds: [CEO, SECURITY] }), /cannot also give a verdict/);
  assert.doesNotMatch(errs({ stagingGateAgentIds: [CEO] }), /staging/, 'an approver may be a gate agent; the per-commit refusal does the work');
  assert.equal(parseConfig({ approval: { requiredVerdictFunctions: ['QA'], verdictFunctions: { QA: [REVIEWER_AGENT] } } }).approval.requiredVerdictFunctions[0], 'qa', 'names are lower-cased');
});

ok('a status policy alone is not a passing pipeline; a push between approval and apply is not merged; the approver is woken; proposers see facts', async () => {
  setMode(approval());
  const { issue, prId, pr } = await readyPr('ENG-308', 'alice/eng-308-late-push');
  fake.evaluations.set(prId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Status' } } }]);
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  assert.match(String((await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT))).content), /no blocking Build policy/);
  fake.evaluations.set(prId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT));
  assert.equal(data(p).status, 'awaiting_approval');
  const task = [...h!.issues.values()].find((i) => i.parentId === issue.id)!;
  assert.ok(task.wakes.some((w) => w.reason === 'approval_requested'), 'the approver is woken');
  const view = await run('ado_pr_approval_get', { actionId: data(p).actionId }, ctx(OPERATOR_AGENT));
  assert.doesNotMatch(String(view.content), /not a configured approver/);
  const head = data(await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO))).headCommit as string;
  assert.equal((await run('ado_pr_approval_post', { actionId: data(p).actionId, decision: 'approve', headCommit: head }, ctx(CEO))).error, undefined);
  pr.lastMergeSourceCommit = { commitId: 'd'.repeat(40) };
  await settleApprovedActions(svc, run);
  assert.equal(pr.status, 'active', 'the new commit was not merged');
  assert.equal(task.status, 'done', 'the plugin closes the approval task once the approver has decided');
});

ok('an author-role agent may ask for approval of its own pull request only', async () => {
  setMode(approval());
  const { prId } = await readyPr('ENG-309', 'alice/eng-309-own');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const other = 'a0000000-0000-4000-8000-000000000007';
  h!.configs.set(COMPANY, cfgWith(fake, approval(), { roles: { authorAgentIds: [AUTHOR_AGENT, other], reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT] } }));
  assert.equal((await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(other))).error, 'role_denied');
  assert.equal((await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(AUTHOR_AGENT))).error, undefined);
});

ok('an approver who tries to propose is told who to ask instead of the board', async () => {
  setMode(approval());
  const { prId } = await readyPr('ENG-310', 'alice/eng-310-ask');
  const r = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(CEO));
  assert.equal(r.error, 'role_denied'); assert.match(String(r.content), /Ask an operator or the pull request's author/);
});

ok('a hand-opened pull request can be adopted once by the author agent of the issue; then it can be updated, reviewed and approved like any other', async () => {
  setMode(approval({ allowUnknownAuthor: false }));
  const issue = addIssue(h!, 'ENG-311', { assigneeAgentId: AUTHOR_AGENT });
  const pr = fake.addPr({ pullRequestId: 911, title: 'hand opened', sourceRefName: 'refs/heads/alice/eng-311-manual', isDraft: true });
  fake.evaluations.set(911, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  const link = { kind: 'pull_request', externalId: 911, repository: 'widgets', issueId: issue.id };
  assert.ok(['role_denied', 'not_your_issue'].includes(String((await run('ado_link_create', { ...link, author: true }, ctx(CEO))).error)), 'an approver cannot claim');
  assert.equal((await run('ado_pr_update', { prId: 911, repository: 'widgets', draft: false }, ctx(AUTHOR_AGENT))).error, 'not_plugin_pr');
  const c = await run('ado_link_create', { ...link, author: true }, ctx(AUTHOR_AGENT));
  assert.equal(c.error, undefined, JSON.stringify(c)); assert.equal(data(c).authorRecorded, true);
  const other = addIssue(h!, 'ENG-312', { assigneeAgentId: AUTHOR_AGENT });
  assert.equal((await run('ado_link_create', { ...link, issueId: other.id, author: true }, ctx(AUTHOR_AGENT))).error, 'author_already_recorded', 'one author per pull request');
  assert.equal((await run('ado_pr_update', { prId: 911, repository: 'widgets', draft: false }, ctx(AUTHOR_AGENT))).error, undefined);
  assert.equal(pr.isDraft, false);
  const facts = await run('ado_pr_approval_get', { prId: 911, repository: 'widgets' }, ctx(CEO));
  assert.doesNotMatch(String(facts.content), /author agent of this pull request is not recorded/);
  assert.match(String(facts.content), /no qa verdict/);
});

ok('a hand-opened draft can be published (and only that) by the author agent or operator who has it linked to their issue', async () => {
  setMode(approval({ allowUnknownAuthor: true }));
  const issue = addIssue(h!, 'ENG-313', { assigneeAgentId: AUTHOR_AGENT });
  const pr = fake.addPr({ pullRequestId: 913, title: 'by hand', sourceRefName: 'refs/heads/alice/eng-313-hand', isDraft: true });
  fake.evaluations.set(913, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  await run('ado_link_create', { kind: 'pull_request', externalId: 913, repository: 'widgets', issueId: issue.id }, ctx(OPERATOR_AGENT));
  assert.equal((await run('ado_pr_update', { prId: 913, repository: 'widgets', draft: false }, ctx(REVIEWER_AGENT))).error, 'role_denied', 'reviewers do not publish');
  assert.equal((await run('ado_pr_update', { prId: 913, repository: 'widgets', title: 'new title', draft: false }, ctx(AUTHOR_AGENT))).error, 'not_plugin_pr', 'text stays the opener\'s');
  const stranger = 'a0000000-0000-4000-8000-000000000008';
  h!.configs.set(COMPANY, cfgWith(fake, approval({ allowUnknownAuthor: true }), { roles: { authorAgentIds: [AUTHOR_AGENT, stranger], reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT] } }));
  assert.equal((await run('ado_pr_update', { prId: 913, repository: 'widgets', draft: false }, ctx(stranger))).error, 'not_plugin_pr', 'not linked to their issue');
  assert.equal((await run('ado_pr_update', { prId: 913, repository: 'widgets', draft: false }, ctx(AUTHOR_AGENT))).error, undefined);
  assert.equal(pr.isDraft, false);
  assert.equal((await review(913, REVIEWER_AGENT, 10)).error, undefined, 'now reviewers can vote');
  const facts = await run('ado_pr_approval_get', { prId: 913, repository: 'widgets' }, ctx(CEO));
  assert.doesNotMatch(String(facts.content), /not recorded/); assert.match(String(facts.content), /no security verdict/);
});

ok('repositories that need no pipeline do not need a Build policy; others still do', async () => {
  const { prId } = await readyPr('ENG-314', 'alice/eng-314-docs');
  fake.evaluations.set(prId, []);
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  setMode(approval());
  assert.match(String((await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO))).content), /no blocking Build policy/);
  setMode(approval({ pipelineOptionalRepositories: ['Widgets'] }));
  assert.doesNotMatch(String((await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO))).content), /Build policy/);
});

ok('an operator can publish or un-draft a pull request but cannot edit its text', async () => {
  setMode(approval());
  const issue = addIssue(h!, 'ENG-315');
  const created = await run('ado_pr_create', { repository: 'widgets', sourceBranch: 'alice/eng-315-draft', title: 'Drafty', issueId: issue.id, draft: true }, ctx(AUTHOR_AGENT));
  const prId = data(created).prId; const pr = fake.prs.get(prId)!;
  assert.equal(pr.isDraft, true);
  assert.equal((await run('ado_pr_update', { prId, repository: 'widgets', title: 'Renamed', draft: false }, ctx(OPERATOR_AGENT))).error, 'role_denied');
  assert.equal((await run('ado_pr_update', { prId, repository: 'widgets', draft: false }, ctx(REVIEWER_AGENT))).error, 'role_denied');
  assert.equal((await run('ado_pr_update', { prId, repository: 'widgets', draft: false }, ctx(OPERATOR_AGENT))).error, undefined);
  assert.equal(pr.isDraft, false);
});

ok('the only approver authored the pull request: the board gets the card at once and its approval merges', async () => {
  // The CEO is the sole approver and also opens the pull request (every agent that is not a reviewer counts as an author).
  setMode(approval({ approverAgentIds: [CEO] }), { roles: { everyoneIsAuthor: true, reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT] } });
  const issue = addIssue(h!, 'ENG-399');
  const created = await run('ado_pr_create', { repository: 'widgets', sourceBranch: 'chief/eng-399-own', title: 'ENG-399', issueId: issue.id }, ctx(CEO));
  assert.equal(created.error, undefined, JSON.stringify(created));
  const prId = data(created).prId; const pr = fake.prs.get(prId)!;
  fake.evaluations.set(prId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(CEO));
  assert.equal(p.error, undefined, JSON.stringify(p));
  assert.equal(data(p).status, 'escalated');
  const row = (await h!.pg.query<{ status: string; interaction_id: string }>(`SELECT status,interaction_id FROM ${NS}.action WHERE id=$1`, [data(p).actionId]))[0]!;
  const card = h!.interactions.get(row.interaction_id)!; assert.ok(card, 'a human card exists on the issue');
  assert.equal(pr.status, 'active');
  card.status = 'resolved'; card.outcome = 'accepted'; card.resolvedByUserId = 'gX9MVIvukHQLc5Lz3dvW8go3YSHnrkOE';
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(pr.status, 'completed');
  // The switch can be turned off: then the approvers are asked as before.
  setMode(approval({ approverAgentIds: [CEO], boardWhenNoApprover: false }), { roles: { everyoneIsAuthor: true, reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT] } });
  const issue2 = addIssue(h!, 'ENG-400');
  const c2 = await run('ado_pr_create', { repository: 'widgets', sourceBranch: 'chief/eng-400-own', title: 'ENG-400', issueId: issue2.id }, ctx(CEO));
  const id2 = data(c2).prId; fake.evaluations.set(id2, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  await review(id2, REVIEWER_AGENT); await review(id2, SECURITY);
  assert.equal(data(await run('ado_pr_complete_apply', { prId: id2, repository: 'widgets', mergeStrategy: 'squash' }, ctx(CEO))).status, 'awaiting_approval');
});

ok('an approver may also be a reviewer and a gate agent, but never decides on a commit whose gate result they posted', async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD], stagingGateAgentIds: [CEO] }), { roles: { authorAgentIds: [AUTHOR_AGENT], reviewerAgentIds: [REVIEWER_AGENT, SECURITY, CEO], operatorAgentIds: [OPERATOR_AGENT] }, projects: [{ projectId: fake.project.id, name: fake.project.name, protectedBranches: ['refs/heads/main'], stagingGateRepositories: ['widgets'] }] });
  assert.deepEqual(validateConfig(cfgWith(fake, approval({ approverAgentIds: [CEO], stagingGateAgentIds: [CEO] }), { roles: { authorAgentIds: [AUTHOR_AGENT], reviewerAgentIds: [REVIEWER_AGENT, SECURITY, CEO], operatorAgentIds: [OPERATOR_AGENT] } })).errors.filter((e) => /CEO|reviewer|staging gate results/.test(e)), []);
  const { prId } = await readyPr('ENG-410', 'alice/eng-410-gate');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  assert.equal((await run('ado_pr_gate_post', { prId, repository: 'widgets', state: 'succeeded', evidenceUrl: 'https://ci.example/run/2' }, ctx(CEO))).error, undefined);
  assert.match(String((await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO))).content), /you posted the staging gate result/);
  assert.doesNotMatch(String((await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(TECH_LEAD))).content), /staging gate result/);
});

ok('a protected pipeline run is decided by another approver agent, not the board; the proposer cannot approve it', async () => {
  const projects = [{ projectId: fake.project.id, name: fake.project.name, protectedBranches: ['refs/heads/main'], protectedPipelines: [77] }];
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }), { projects });
  const issue = addIssue(h!, 'ENG-420', { assigneeAgentId: OPERATOR_AGENT });
  const runs = () => fake.calls.filter((c) => /pipelines\/77\/runs/.test(c.path)).length;
  const before = runs(); const cards = h!.interactions.size;
  assert.equal((await run('ado_pipeline_run_create', { pipelineId: 77, branch: 'feature/x' }, ctx(OPERATOR_AGENT))).error, 'bad_request', 'a reason is required when an agent decides');
  const p = await run('ado_pipeline_run_create', { pipelineId: 77, branch: 'feature/x', reason: 'validate the manifest' }, ctx(OPERATOR_AGENT));
  assert.equal(data(p).status, 'awaiting_approval', JSON.stringify(p));
  assert.equal(h!.interactions.size, cards, 'no card for the board');
  const id = data(p).actionId;
  const facts = await run('ado_pr_approval_get', { actionId: id }, ctx(CEO));
  assert.equal(data(facts).ready, true); assert.equal(data(facts).run.pipelineId, 77);
  assert.equal((await run('ado_pr_approval_post', { actionId: id, decision: 'approve' }, ctx(OPERATOR_AGENT))).error, 'role_denied');
  assert.equal(runs(), before, 'nothing queued before the approval');
  const ok1 = await run('ado_pr_approval_post', { actionId: id, decision: 'approve' }, ctx(CEO));
  assert.equal(ok1.error, undefined, JSON.stringify(ok1));
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(runs(), before + 1, 'the plugin queued the approved run');
  assert.ok(issue.comments.some((c) => /Approved by/.test(c)));
  // A proposer who is the only approver cannot decide; with nobody else the board gets the card.
  setMode(approval({ approverAgentIds: [CEO] }), { projects, roles: { authorAgentIds: [AUTHOR_AGENT], reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT, CEO] } });
  addIssue(h!, 'ENG-421', { assigneeAgentId: CEO });
  const q = await run('ado_pipeline_run_create', { pipelineId: 77, branch: 'feature/y', reason: 'again' }, ctx(CEO));
  assert.equal(data(q).status, 'escalated', 'the only approver proposed it himself');
  // The switch off: a person again.
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD], pipelineRunsByApprovers: false }), { projects });
  assert.equal(data(await run('ado_pipeline_run_create', { pipelineId: 77, branch: 'feature/z' }, ctx(OPERATOR_AGENT))).status, 'awaiting_confirmation');
});

ok('a protected pipeline run asks on the issue the run checked out, even with two issues in progress', async () => {
  const projects = [{ projectId: fake.project.id, name: fake.project.name, protectedBranches: ['refs/heads/main'], protectedPipelines: [77] }];
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }), { projects });
  const a = addIssue(h!, 'ENG-430', { assigneeAgentId: OPERATOR_AGENT }); const b = addIssue(h!, 'ENG-431', { assigneeAgentId: OPERATOR_AGENT });
  const c1 = ctx(OPERATOR_AGENT);
  assert.equal((await run('ado_pipeline_run_create', { pipelineId: 77, branch: 'feature/m', reason: 'validate' }, c1)).error, 'no_issue_for_confirmation', 'ambiguous without a checkout');
  h!.checkouts.set(c1.runId, b.id);
  const p = await run('ado_pipeline_run_create', { pipelineId: 77, branch: 'feature/m', reason: 'validate' }, c1);
  assert.equal(data(p).status, 'awaiting_approval', JSON.stringify(p));
  assert.ok(b.comments.length > 0 || h!.interactions.size >= 0);
  const other = ctx(OPERATOR_AGENT);
  const q = await run('ado_pipeline_run_create', { pipelineId: 77, branch: 'feature/n', reason: 'validate', issueId: a.id }, other);
  assert.equal(data(q).status, 'awaiting_approval', JSON.stringify(q));
});

ok('a new proposal after a consumed protected run is a fresh attempt with its own approval; pending ones are reused; replaying the old one queues nothing', async () => {
  const projects = [{ projectId: fake.project.id, name: fake.project.name, protectedBranches: ['refs/heads/main'], protectedPipelines: [77] }];
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }), { projects });
  const i440 = addIssue(h!, 'ENG-440', { assigneeAgentId: OPERATOR_AGENT });
  const ctx2 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, i440.id); return c; };
  const runs = () => fake.calls.filter((c) => /pipelines\/77\/runs/.test(c.path)).length;
  const before = runs();
  const args = { pipelineId: 77, branch: 'feature/redo', reason: 'validate' };
  const first = data(await run('ado_pipeline_run_create', args, ctx2()));
  assert.equal(first.status, 'awaiting_approval');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(runs(), before + 1);
  // Same commit and inputs, same instant: a new attempt, not the old "Already applied".
  const second = data(await run('ado_pipeline_run_create', args, ctx2()));
  assert.notEqual(second.actionId, first.actionId, 'a fresh action');
  assert.equal(second.status, 'awaiting_approval', 'it needs its own approval');
  assert.equal(runs(), before + 1, 'nothing queued by merely proposing');
  // While it is pending, proposing again reuses it.
  const again = data(await run('ado_pipeline_run_create', args, ctx2()));
  assert.equal(again.actionId, second.actionId);
  assert.match(String((await run('ado_pipeline_run_create', args, ctx2())).content), /Already awaiting approval/);
  // Replaying the consumed action returns its result and queues nothing.
  const replay = await run('ado_pipeline_run_create', { ...args, actionId: first.actionId }, ctx2());
  assert.equal(data(replay).status, 'applied'); assert.equal(data(replay).actionId, first.actionId);
  assert.equal(runs(), before + 1, 'the replay queued nothing');
  // The new attempt runs only after its own approval, once.
  assert.equal(await settleApprovedActions(svc, run), 0, 'not approved yet');
  assert.equal((await run('ado_pr_approval_post', { actionId: second.actionId, decision: 'approve' }, ctx(TECH_LEAD))).error, undefined);
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(runs(), before + 2);
  assert.equal(await settleApprovedActions(svc, run), 0);
  assert.equal(runs(), before + 2, 'applied once');
});

ok('other gated tools keep "already applied" for a repeated completion proposal', async () => {
  setMode(approval());
  const { prId } = await readyPr('ENG-441', 'alice/eng-441-dup');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const p1 = data(await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT)));
  assert.equal(p1.status, 'awaiting_approval');
  const p2 = data(await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT)));
  assert.equal(p2.actionId, p1.actionId);
});

ok("policy 'reviewers' re-evaluates only a pending reviewers evaluation, after approval", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-460', 'alice/eng-460-reviewers');
  // The refresh moves the reviewer identity's own vote, so it must be 5 or 10 on this head before anything is queued (ALRAA-2987).
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-461', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const patches = () => fake.calls.filter((c) => c.method === 'PATCH' && /policy\/evaluations\//.test(c.path)).length;
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'queued after all votes' };
  const cfgOf = (type: string, status: string) => ({ status, configuration: { isBlocking: true, isEnabled: true, type: { displayName: type } } });
  // Nothing pending: refused. A pending Build evaluation is not touched by policy=reviewers.
  fake.evaluations.set(prId, [cfgOf('Minimum number of reviewers', 'approved'), cfgOf('Build', 'queued')]);
  assert.equal((await run('ado_pr_policy_queue_apply', args, ctx3())).error, 'not_ready');
  assert.equal((await run('ado_pr_policy_queue_apply', { ...args, policy: 'other' }, ctx3())).error, 'bad_request');
  fake.evaluations.set(prId, [cfgOf('Minimum number of reviewers', 'queued'), cfgOf('Build', 'queued')]);
  const before = patches();
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal(patches(), before, 'nothing requeued by proposing');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(patches(), before + 1, 'only the reviewers evaluation was requeued, not the Build one');
});

// ALRAA-2987: policy 'reviewers' refreshes the reviewer identity's own vote (zero, restore on the same head), then requeues the evaluation.
// Only the reviewer identity's vote is written; a refusal or a failure writes nothing more and never reads as applied.
const REVIEWER_BOT = 'reviewer-bot';
const revPolicy = (status: string) => ({ status, configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Minimum number of reviewers' } } });
const reviewerWrites = (prId: number) => fake.calls.filter((c) => c.method === 'PUT' && c.path.includes(`/pullrequests/${prId}/reviewers/${REVIEWER_BOT}`));
const requeues = () => fake.calls.filter((c) => c.method === 'PATCH' && /policy\/evaluations\//.test(c.path)).length;

ok("policy 'reviewers' refresh zeroes and restores the reviewer's own vote on the same head, then requeues the evaluation", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-470', 'alice/eng-470-refresh');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-471', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'refresh after the push' };
  fake.evaluations.set(prId, [revPolicy('queued')]);
  const putsBefore = reviewerWrites(prId).length; const patchesBefore = requeues();
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal(reviewerWrites(prId).length, putsBefore, 'nothing written by proposing');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.deepEqual(reviewerWrites(prId).slice(putsBefore).map((c) => (c.body as { vote: number }).vote), [0, 10], 'the own vote: zero, then restore to 10');
  assert.equal(fake.prs.get(prId)!.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote, 10);
  assert.equal(requeues(), patchesBefore + 1, 'the reviewers evaluation was requeued once');
  const order = fake.calls.map((c) => (c.method === 'PUT' && c.path.includes(`/reviewers/${REVIEWER_BOT}`)) ? 'vote' : (c.method === 'PATCH' && /policy\/evaluations\//.test(c.path)) ? 'requeue' : '').filter(Boolean);
  assert.deepEqual(order.slice(-3), ['vote', 'vote', 'requeue'], 'zero, restore, then requeue');
});

ok("policy 'reviewers' refresh is refused up front without a 5 or 10 vote of the reviewer identity, and writes nothing", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId, pr } = await readyPr('ENG-472', 'alice/eng-472-novote');
  const issue = addIssue(h!, 'ENG-473', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'no vote yet' };
  fake.evaluations.set(prId, [revPolicy('queued')]);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  const absent = await run('ado_pr_policy_queue_apply', args, ctx3());
  assert.equal(absent.error, 'not_ready', JSON.stringify(absent));
  assert.match(String(absent.content), /a reviewer must vote 5 or 10 first/);
  pr.reviewers.push({ id: REVIEWER_BOT, displayName: 'Paperclip Reviewer', vote: 0 });
  const zero = await run('ado_pr_policy_queue_apply', args, ctx3());
  assert.equal(zero.error, 'not_ready', JSON.stringify(zero));
  assert.match(String(zero.content), /its vote is 0/);
  assert.equal(reviewerWrites(prId).length, writes0, 'no reviewer vote written');
  assert.equal(requeues(), patches0, 'nothing requeued');
});

ok("policy 'reviewers' refresh: a vote change after approval refuses the approved action, and writes nothing", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId, pr } = await readyPr('ENG-474', 'alice/eng-474-changed');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-475', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'vote moved' };
  fake.evaluations.set(prId, [revPolicy('queued')]);
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote = 5;
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  const replay = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3());
  assert.equal(replay.error, 'state_changed', JSON.stringify(replay));
  assert.equal(reviewerWrites(prId).length, writes0, 'no vote written');
  assert.equal(requeues(), patches0, 'nothing requeued');
});

ok("policy 'reviewers' refresh: a zeroing that fails is reported as failed, nothing is requeued, and the action is not recorded as applied", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId, pr } = await readyPr('ENG-476', 'alice/eng-476-failed');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-477', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'zeroing fails' };
  fake.evaluations.set(prId, [revPolicy('queued')]);
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const patches0 = requeues();
  fake.reviewerPutFailures = 2; // both attempts of the zeroing answer 500 without applying the vote
  let res: Awaited<ReturnType<typeof run>>;
  try { res = await unknownOutcome(run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3())); }
  finally { fake.reviewerPutFailures = 0; }
  assert.equal(res.error, 'refresh_failed', JSON.stringify(res));
  assert.match(String(res.content), /NOT refreshed/);
  assert.match(String(res.content), /the reviewer vote may be 0 now|nothing was requeued|Nothing was requeued/i);
  // The caller gets the structured outcome at the top level, not only the code and prose (ALRAA-2987 review 4).
  assert.equal(data(res).refresh, 'failed'); assert.equal(data(res).status, 'failed'); assert.equal(data(res).actionId, first.actionId);
  assert.deepEqual(data(res).evaluations, [], 'no earlier evaluation was requeued');
  assert.equal(requeues(), patches0, 'nothing requeued');
  assert.equal(pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote, 10, 'the own vote is untouched');
  assert.equal((await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3())).error, 'action_failed', 'a failed refresh is not replayed as applied');
});

// ALRAA-2987 review round 3: a later read or refresh in the same action must not lose or misstate the earlier effects.
/** Two queued, empty-context evaluations; approved. Returns the proposal and the operator's replay runner. */
async function approvedTwoEvaluationRefresh(key: string, branch: string) {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId, pr } = await readyPr(key, branch);
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, `${key}-R`, { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'two evaluations' };
  fake.evaluations.set(prId, [revPolicy('queued'), revPolicy('queued')]);
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  return { prId, pr, ctx3, args, first };
}

ok("policy 'reviewers' refresh: a read that fails after an earlier evaluation was refreshed and requeued keeps that outcome in the failed result", async () => {
  const { prId, pr, ctx3, args, first } = await approvedTwoEvaluationRefresh('ENG-484', 'alice/eng-484-readfail');
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  let res: Awaited<ReturnType<typeof run>>;
  // Every pull request read after this run's first requeue fails with a client error (not retried), so the second evaluation's read fails.
  fake.extra = (method, path) => (method === 'GET' && /\/pullrequests\/\d+$/.test(path) && requeues() > patches0) ? { status: 400, body: { message: 'injected read failure' } } : undefined;
  try { res = await unknownOutcome(run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3())); }
  finally { fake.extra = null; }
  assert.equal(res.error, 'read_failed', JSON.stringify(res));
  assert.equal(data(res).status, 'failed'); assert.equal(data(res).actionId, first.actionId);
  assert.deepEqual(data(res).evaluations.map((x: { evaluationId: string; refresh?: string }) => [x.evaluationId, x.refresh]), [['e0', 'refreshed']], JSON.stringify(data(res).evaluations));
  assert.equal(reviewerWrites(prId).length - writes0, 2, 'the zeroing and the restore for the first evaluation, and nothing for the second');
  assert.equal(requeues() - patches0, 1, 'one requeue: the first evaluation');
  assert.equal(pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote, 10, 'the own vote is restored');
  assert.match(String(res.content), /Earlier evaluations in this action were refreshed and requeued/);
  assert.equal((await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3())).error, 'action_failed', 'a failed refresh is not replayed as applied');
});

ok("policy 'reviewers' refresh: an evaluation skipped before its turn is not reported as requeued when a later refresh fails", async () => {
  const { prId, pr, ctx3, args, first } = await approvedTwoEvaluationRefresh('ENG-485', 'alice/eng-485-skipped');
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  // The first evaluation clears after the check and before its turn. Its turn starts with a pull request read; the counter picks that read.
  let pulls = 0;
  fake.extra = (method, path) => {
    if (method === 'GET' && /\/pullrequests\/\d+$/.test(path) && ++pulls === 3) fake.evaluations.set(prId, [{ ...revPolicy('approved'), evaluationId: 'e0' }, revPolicy('queued')] as never);
    return undefined;
  };
  fake.reviewerPutFailures = 2; // the second evaluation's zeroing fails: no vote is written
  let res: Awaited<ReturnType<typeof run>>;
  try { res = await unknownOutcome(run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3())); }
  finally { fake.extra = null; fake.reviewerPutFailures = 0; }
  assert.equal(res.error, 'refresh_failed', JSON.stringify(res));
  assert.equal(requeues() - patches0, 0, 'nothing was requeued');
  assert.equal(reviewerWrites(prId).length - writes0, 2, 'two zeroing attempts for the second evaluation, no restore needed: the vote reads 10 after the failed zeroing');
  assert.equal(pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote, 10);
  assert.doesNotMatch(String(res.content), /Earlier evaluations in this action were refreshed and requeued/, 'a skipped entry is not a requeue');
  assert.match(String(res.content), /Nothing was requeued/);
  assert.ok(data(res).evaluations.every((x: { refresh?: string }) => x.refresh !== 'refreshed'), JSON.stringify(data(res).evaluations));
});

/** Approves a reviewers refresh for a 10 vote on a queued, empty-context evaluation; returns the proposal and a runner for the operator's replay. */
async function approvedReviewerRefresh(key: string, branch: string, mode: Record<string, unknown> = {}, evals: unknown[] = [revPolicy('queued')]) {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD], ...mode }));
  const { prId, pr } = await readyPr(key, branch);
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, `${key}-R`, { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'approved refresh' };
  fake.evaluations.set(prId, evals as any);
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  return { prId, pr, issue, ctx3, args, first };
}

/**
 * Runs `change` at the n-th reviewer-identity read (connectionData). The reviewers replay reads it once in the recheck, once in execute and once
 * in the service guard before any write, so n=1 lands after the recheck and n=2 between the approved read and the guard.
 */
function changeAtConnectionData(n: number, change: () => void) {
  let seen = 0;
  fake.extra = (method, path) => { if (method === 'GET' && path === '/_apis/connectionData' && ++seen === n) change(); return undefined; };
}

ok("policy 'reviewers' refresh: a head change after the approved read writes nothing and requeues nothing", async () => {
  const { prId, pr, ctx3, args, first } = await approvedReviewerRefresh('ENG-478', 'alice/eng-478-head');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  let res: Awaited<ReturnType<typeof run>>;
  try { changeAtConnectionData(1, () => { pr.lastMergeSourceCommit = { commitId: 'b'.repeat(40) }; }); res = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3()); }
  finally { fake.extra = null; }
  assert.equal(res.error, 'state_changed', JSON.stringify(res));
  assert.equal(reviewerWrites(prId).length, writes0, 'no reviewer vote written on the new head');
  assert.equal(requeues(), patches0, 'nothing requeued');
});

ok("policy 'reviewers' refresh: a positive-to-positive vote change before the service guard is skipped, with no reviewer write and no requeue", async () => {
  const { prId, pr, ctx3, args, first } = await approvedReviewerRefresh('ENG-479', 'alice/eng-479-votechange');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  let res: Awaited<ReturnType<typeof run>>;
  try { changeAtConnectionData(2, () => { pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote = 5; }); res = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3()); }
  finally { fake.extra = null; }
  assert.equal(res.error, 'refresh_skipped', JSON.stringify(res));
  assert.equal(data(res).refresh, 'skipped:vote_changed', JSON.stringify(res.data));
  assert.equal(data(res).status, 'failed'); assert.equal(data(res).reviewerVote, 10, 'the approved vote is reported');
  assert.equal(reviewerWrites(prId).length, writes0, 'no reviewer PUT: the approved 10 is not the vote the reviewer now has');
  assert.equal(requeues(), patches0, 'no policy PATCH');
  assert.equal(pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote, 5, 'the reviewer vote is left as it was');
});

ok("policy 'reviewers' refresh: a head change before the service guard is skipped, with no reviewer write and no requeue", async () => {
  const { prId, pr, ctx3, args, first } = await approvedReviewerRefresh('ENG-483', 'alice/eng-483-headguard');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  let res: Awaited<ReturnType<typeof run>>;
  // The third connectionData read is the service guard's own (after the per-evaluation re-read), so the head changes right before the guard.
  try { changeAtConnectionData(3, () => { pr.lastMergeSourceCommit = { commitId: 'c'.repeat(40) }; }); res = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3()); }
  finally { fake.extra = null; }
  assert.equal(res.error, 'refresh_skipped', JSON.stringify(res));
  assert.equal(data(res).refresh, 'skipped:head_changed', JSON.stringify(res.data));
  assert.equal(reviewerWrites(prId).length, writes0, 'no reviewer PUT on the new head');
  assert.equal(requeues(), patches0, 'no policy PATCH');
});

ok("policy 'reviewers' proposes only a queued Minimum number of reviewers evaluation without context; other states get no write", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-480', 'alice/eng-480-states');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-481', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'state check' };
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  const withContext = { ...revPolicy('queued'), context: { buildId: 42 } };
  for (const evals of [[revPolicy('rejected')], [revPolicy('running')], [withContext]]) {
    fake.evaluations.set(prId, evals as never);
    const r = await run('ado_pr_policy_queue_apply', args, ctx3());
    assert.equal(r.error, 'not_ready', JSON.stringify(evals));
  }
  assert.equal(reviewerWrites(prId).length, writes0, 'no reviewer PUT for a state that is not stuck');
  assert.equal(requeues(), patches0, 'no policy PATCH for a state that is not stuck');
});

ok("policy 'reviewers' refresh: the approver read and the dual-control card name the reviewer refresh, its head and vote, not a build queue or a merge", async () => {
  const { pr, issue, first } = await approvedReviewerRefresh('ENG-484', 'alice/eng-484-disclose', { mode: 'both' });
  const read = await run('ado_pr_approval_get', { actionId: first.actionId }, ctx(CEO));
  assert.equal(read.error, undefined);
  assert.match(String(read.content), /refresh the reviewers policy/);
  assert.doesNotMatch(String(read.content), /build policy queue/);
  assert.equal((data(read).queue as Record<string, unknown>).policy, 'reviewers');
  assert.equal((data(read).queue as Record<string, unknown>).reviewerVote, 10);
  assert.match(String((data(read).queue as Record<string, unknown>).operation), /zero and restore the reviewer identity's own 10 vote/);
  // Dual control: the approver's approval puts a card on the issue. The card names the same operation.
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const card = [...h!.interactions.values()].find((i) => i.issueId === issue.id && /Confirm:/.test(i.prompt));
  assert.ok(card, 'a confirmation card was put on the issue');
  assert.match(card!.prompt, /refresh the reviewers policy on widgets !\d+ at [0-9a-f]{7}/);
  assert.doesNotMatch(card!.prompt, /merge/i);
  assert.equal(pr.status, 'active');
});

ok('queueing a build policy is approved first, bound to the head commit, runs once, and a later attempt needs a new approval', async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-450', 'alice/eng-450-policy');
  const issue = addIssue(h!, 'ENG-451', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const patches = () => fake.calls.filter((c) => c.method === 'PATCH' && /policy\/evaluations\//.test(c.path)).length;
  const args = { prId, repository: 'widgets', reason: 'manual-queue-only policy never started' };
  // No Build policy: refused.
  fake.evaluations.set(prId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Minimum number of reviewers' } } }]);
  assert.equal((await run('ado_pr_policy_queue_apply', args, ctx3())).error, 'not_ready');
  fake.evaluations.set(prId, [{ status: 'queued', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  const before = patches();
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal(patches(), before, 'nothing queued by proposing');
  assert.equal(data(await run('ado_pr_policy_queue_apply', args, ctx3())).actionId, first.actionId, 'pending attempt reused');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(OPERATOR_AGENT))).error, 'role_denied');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(patches(), before + 1);
  assert.equal(await settleApprovedActions(svc, run), 0);
  assert.equal(patches(), before + 1, 'applied once');
  // Replay queues nothing; a fresh proposal is a new attempt with its own approval.
  assert.equal(data(await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3())).status, 'applied');
  assert.equal(patches(), before + 1);
  const second = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.notEqual(second.actionId, first.actionId);
  assert.equal(second.status, 'awaiting_approval');
  assert.equal(patches(), before + 1);
});

// ALRAA-2987 (review round 2): manual checks are read only, every pending evaluation is read again before its turn, and a requeue failure after a
// confirmed restore keeps the record of what was done.
const pair = (prId: number, secondStatus: string) => [{ evaluationId: `ev-${prId}-a`, ...revPolicy('queued') }, { evaluationId: `ev-${prId}-b`, ...revPolicy(secondStatus) }];
const votesOf = (writes: Array<{ body?: unknown }>) => writes.map((c) => (c.body as { vote: number }).vote);

ok("policy 'reviewers' proposal and re-check write nothing, even when the automatic heal of the same policy is due", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId, pr } = await readyPr('ENG-494', 'alice/eng-494-readonly');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-495', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'read only' };
  fake.evaluations.set(prId, [{ evaluationId: `ev-${prId}-m`, ...revPolicy('queued') }] as any);
  // The automatic path's clock starts with a look 9 minutes before the manual proposal.
  const cfgNow = await svc.cfg(COMPANY); const project = cfgNow.projects[0]!;
  await svc.syncPr(COMPANY, cfgNow, project, 'widgets', prId, 'test');
  h!.now.t += 9 * 60_000;
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal(reviewerWrites(prId).length, writes0, 'proposing wrote no reviewer vote');
  assert.equal(requeues(), patches0, 'proposing requeued nothing');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote = 5; // refused: the vote moved after approval
  const replay = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3());
  assert.equal(replay.error, 'state_changed', JSON.stringify(replay));
  assert.equal(reviewerWrites(prId).length, writes0, 'the refusal wrote no reviewer vote');
  assert.equal(requeues(), patches0, 'the refusal requeued nothing');
  // The automatic path is not switched off by this: on its own look it is still due and refreshes the vote it found.
  await svc.syncPr(COMPANY, cfgNow, project, 'widgets', prId, 'test');
  assert.deepEqual(votesOf(reviewerWrites(prId).slice(writes0)), [0, 5], 'only the automatic path writes, on its own look');
});

ok("policy 'reviewers' refresh: a second evaluation that clears during the first cycle is not refreshed or requeued", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId, pr } = await readyPr('ENG-496', 'alice/eng-496-clears');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-497', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'two stuck evaluations' };
  fake.evaluations.set(prId, pair(prId, 'queued') as any);
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  // While the first cycle waits its 2 seconds, Azure DevOps clears the second evaluation.
  const prevSleep = h!.host.clientDeps?.sleep;
  h!.host.clientDeps = { ...h!.host.clientDeps, sleep: async () => { fake.evaluations.set(prId, pair(prId, 'approved') as any); } };
  let res: Awaited<ReturnType<typeof run>>;
  try { res = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3()); }
  finally { h!.host.clientDeps = { ...h!.host.clientDeps, sleep: prevSleep }; }
  assert.equal(res.error, undefined, JSON.stringify(res));
  assert.equal(data(res).refresh, 'refreshed');
  assert.deepEqual(data(res).evaluations.map((e: any) => [e.evaluationId, e.refresh]), [[`ev-${prId}-a`, 'refreshed'], [`ev-${prId}-b`, 'skipped:no_longer_stuck']]);
  assert.deepEqual(votesOf(reviewerWrites(prId).slice(writes0)), [0, 10], 'one cycle only');
  assert.equal(requeues(), patches0 + 1, 'only the first evaluation was requeued');
  assert.equal(fake.calls.filter((c) => c.method === 'PATCH' && c.path.includes(`ev-${prId}-b`)).length, 0, 'the cleared evaluation was not requeued');
  assert.equal(pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote, 10);
});

ok("policy 'reviewers' refresh: a requeue that fails after the vote was restored keeps the earlier effects and is recorded as failed", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId, pr } = await readyPr('ENG-498', 'alice/eng-498-requeue');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-499', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'requeue fails' };
  fake.evaluations.set(prId, pair(prId, 'queued') as any);
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  fake.fail(new RegExp(`^PATCH .*policy/evaluations/ev-${prId}-b`), 400, 1);
  const res = await unknownOutcome(run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3()));
  assert.equal(res.error, 'requeue_failed', JSON.stringify(res));
  assert.equal(data(res).status, 'failed');
  assert.equal(data(res).refresh, 'refreshed', 'the confirmed refresh is kept');
  assert.deepEqual(data(res).evaluations.map((e: any) => [e.evaluationId, e.refresh, e.requeue ?? null]), [[`ev-${prId}-a`, 'refreshed', null], [`ev-${prId}-b`, 'refreshed', 'failed']]);
  assert.deepEqual(votesOf(reviewerWrites(prId).slice(writes0)), [0, 10, 0, 10], 'both cycles were confirmed and restored');
  assert.equal(pr.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote, 10, 'the vote is not left at 0');
  assert.equal(requeues() - patches0, 2, 'one requeue succeeded, one failed');
});

ok("policy 'reviewers' refresh: a head change between the approved read and the first evaluation's turn stops the action as state_changed, nothing written", async () => {
  const { prId, pr, ctx3, args, first } = await approvedReviewerRefresh('ENG-500', 'alice/eng-500-turn');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  let res: Awaited<ReturnType<typeof run>>;
  // The second connectionData read is the execute-time snapshot; the change lands after it, so the re-read before the first turn sees it.
  try { changeAtConnectionData(2, () => { pr.lastMergeSourceCommit = { commitId: 'd'.repeat(40) }; }); res = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3()); }
  finally { fake.extra = null; }
  assert.equal(res.error, 'state_changed', JSON.stringify(res));
  assert.equal(data(res).status, 'failed');
  assert.equal(reviewerWrites(prId).length, writes0, 'no reviewer vote written');
  assert.equal(requeues(), patches0, 'nothing requeued');
});

// ALRAA-3019: policy 'reviewers' also acts on a queued evaluation that shows the current head as evaluatedSourceCommit. The reviewer identity must not be the last pusher.
const headPolicy = (commit: string) => ({ ...revPolicy('queued'), context: { evaluatedSourceCommit: commit } });
ok("policy 'reviewers' on a queued evaluation that shows the current head: proposes, then zeroes, restores and requeues after approval, as the empty-context case does", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-480', 'alice/eng-480-head');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  fake.lastPusherId = 'author-bot';
  const issue = addIssue(h!, 'ENG-481', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'head shape refresh' };
  fake.evaluations.set(prId, [headPolicy('a'.repeat(40))]);
  const putsBefore = reviewerWrites(prId).length; const patchesBefore = requeues();
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal(reviewerWrites(prId).length, putsBefore, 'nothing written by proposing');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.deepEqual(reviewerWrites(prId).slice(putsBefore).map((c) => (c.body as { vote: number }).vote), [0, 10], 'the own vote: zero, then restore to 10');
  assert.equal(fake.prs.get(prId)!.reviewers.find((r) => r.id === REVIEWER_BOT)!.vote, 10);
  assert.equal(requeues(), patchesBefore + 1, 'the reviewers evaluation was requeued once');
  fake.lastPusherId = null;
});

ok("policy 'reviewers' on the head shape: the reviewer identity is the last pusher, so the action is not_ready and writes nothing", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-482', 'alice/eng-482-lastpusher');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-483', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'bot pushed last' };
  fake.evaluations.set(prId, [headPolicy('a'.repeat(40))]);
  fake.lastPusherId = REVIEWER_BOT;
  const putsBefore = reviewerWrites(prId).length; const patchesBefore = requeues();
  const res = await run('ado_pr_policy_queue_apply', args, ctx3());
  assert.equal(res.error, 'not_ready', JSON.stringify(res));
  assert.match(String(res.content), /last pusher/);
  assert.equal(reviewerWrites(prId).length, putsBefore, 'no vote written');
  assert.equal(requeues(), patchesBefore, 'nothing requeued');
  fake.lastPusherId = null;
});

ok("policy 'reviewers' on the head shape: when the last pusher cannot be read the action is not_ready and writes nothing", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-484', 'alice/eng-484-pushes-fail');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-485', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'pushes unreadable' };
  fake.evaluations.set(prId, [headPolicy('a'.repeat(40))]);
  fake.lastPusherId = 'author-bot';
  fake.fail(/GET .*\/pushes$/, 500, 20);
  const putsBefore = reviewerWrites(prId).length;
  try {
    const res = await run('ado_pr_policy_queue_apply', args, ctx3());
    assert.equal(res.error, 'not_ready', JSON.stringify(res));
  } finally { fake.failures.length = 0; fake.lastPusherId = null; }
  assert.equal(reviewerWrites(prId).length, putsBefore, 'no vote written');
});

ok("policy 'reviewers' on a queued evaluation whose context names a stale commit: nothing is stuck", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-486', 'alice/eng-486-stale');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-487', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  fake.evaluations.set(prId, [headPolicy('b'.repeat(40))]);
  fake.lastPusherId = 'author-bot';
  const res = await run('ado_pr_policy_queue_apply', { prId, repository: 'widgets', policy: 'reviewers', reason: 'stale' }, ctx3());
  assert.equal(res.error, 'not_ready', JSON.stringify(res));
  assert.match(String(res.content), /nothing is stuck/);
  fake.lastPusherId = null;
});

// ALRAA-3019 review: the pusher must be shown by a push that set the exact source ref to this head; the context shape is compared again at execution.
const headPair = (prId: number) => [{ evaluationId: `ev-${prId}-a`, ...headPolicy('a'.repeat(40)) }, { evaluationId: `ev-${prId}-b`, ...headPolicy('a'.repeat(40)) }];

ok("policy 'reviewers' on the head shape: a push evidence that is not the exact source ref at this head (newer commit, or no ref update) is not_ready and writes nothing", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-488', 'alice/eng-488-evidence');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-489', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'evidence' };
  fake.evaluations.set(prId, [headPolicy('a'.repeat(40))]);
  fake.lastPusherId = 'author-bot';
  const putsBefore = reviewerWrites(prId).length; const patchesBefore = requeues();
  const cases: Array<[string, () => void]> = [
    ['the newest push moved the ref to a newer commit', () => { fake.lastPushHead = 'c'.repeat(40); }],
    ['the newest push reports no ref update', () => { fake.lastPushRefUpdates = []; }],
  ];
  try {
    for (const [label, setup] of cases) {
      fake.lastPushHead = null; fake.lastPushRefUpdates = null; setup();
      const res = await run('ado_pr_policy_queue_apply', args, ctx3());
      assert.equal(res.error, 'not_ready', `${label}: ${JSON.stringify(res)}`);
    }
  } finally { fake.lastPusherId = null; fake.lastPushHead = null; fake.lastPushRefUpdates = null; }
  assert.equal(reviewerWrites(prId).length, putsBefore, 'no vote written');
  assert.equal(requeues(), patchesBefore, 'nothing requeued');
});

ok("policy 'reviewers' on the head shape of a fork pull request: not_ready, the target repository's pushes are not used, nothing written", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-490', 'alice/eng-490-fork');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  fake.prs.get(prId)!.forkSource = { repository: { id: 'fork-repo', name: 'fork' } };
  const issue = addIssue(h!, 'ENG-491', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  fake.evaluations.set(prId, [headPolicy('a'.repeat(40))]);
  fake.lastPusherId = 'author-bot';
  const putsBefore = reviewerWrites(prId).length;
  try {
    const res = await run('ado_pr_policy_queue_apply', { prId, repository: 'widgets', policy: 'reviewers', reason: 'fork' }, ctx3());
    assert.equal(res.error, 'not_ready', JSON.stringify(res));
  } finally { fake.lastPusherId = null; }
  assert.equal(reviewerWrites(prId).length, putsBefore, 'no vote written');
});

ok("policy 'reviewers' refresh: an approved empty context that becomes the head shape during execution stops as state_changed, nothing written", async () => {
  const { prId, ctx3, args, first } = await approvedReviewerRefresh('ENG-510', 'alice/eng-510-shape');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  let res: Awaited<ReturnType<typeof run>>;
  // The second connectionData read is the execute-time snapshot; the context changes after it, so the re-read before the first turn sees the head shape.
  try { changeAtConnectionData(2, () => { for (const e of fake.evaluations.get(prId)!) e.context = { evaluatedSourceCommit: 'a'.repeat(40) }; }); res = await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3()); }
  finally { fake.extra = null; }
  assert.equal(res.error, 'state_changed', JSON.stringify(res));
  assert.equal(data(res).refresh, 'skipped:state_changed');
  assert.equal(reviewerWrites(prId).length, writes0, 'no reviewer vote written');
  assert.equal(requeues(), patches0, 'nothing requeued');
});

ok("policy 'reviewers' refresh: an approved head shape that becomes an empty context during execution stops as state_changed, nothing written", async () => {
  fake.lastPusherId = 'author-bot';
  let prId = 0; let res: Awaited<ReturnType<typeof run>> | undefined;
  try {
    const got = await approvedReviewerRefresh('ENG-512', 'alice/eng-512-shape-back', {}, [headPolicy('a'.repeat(40))]);
    prId = got.prId;
    assert.equal((await run('ado_pr_approval_post', { actionId: got.first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
    const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
    try { changeAtConnectionData(2, () => { for (const e of fake.evaluations.get(prId)!) delete e.context; }); res = await run('ado_pr_policy_queue_apply', { ...got.args, actionId: got.first.actionId }, got.ctx3()); }
    finally { fake.extra = null; }
    assert.equal(res!.error, 'state_changed', JSON.stringify(res));
    assert.equal(reviewerWrites(prId).length, writes0, 'no reviewer vote written');
    assert.equal(requeues(), patches0, 'nothing requeued');
  } finally { fake.lastPusherId = null; }
});

ok("policy 'reviewers' refresh: the head evaluations' pusher is read again before each turn; a reviewer push during the first turn stops the second as not_ready", async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-514', 'alice/eng-514-final');
  assert.equal((await review(prId, REVIEWER_AGENT, 10)).error, undefined);
  const issue = addIssue(h!, 'ENG-515', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', policy: 'reviewers', reason: 'two head evaluations' };
  fake.evaluations.set(prId, headPair(prId) as any);
  fake.lastPusherId = 'author-bot';
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_approval', JSON.stringify(first));
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, undefined);
  const writes0 = reviewerWrites(prId).length; const patches0 = requeues();
  // While the first evaluation's cycle waits, the newest push becomes the reviewer identity's: the second evaluation's own final read must see it.
  const prevSleep = h!.host.clientDeps?.sleep;
  h!.host.clientDeps = { ...h!.host.clientDeps, sleep: async () => { fake.lastPusherId = REVIEWER_BOT; } };
  let res: Awaited<ReturnType<typeof run>>;
  try { res = await unknownOutcome(run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3())); }
  finally { h!.host.clientDeps = { ...h!.host.clientDeps, sleep: prevSleep }; fake.lastPusherId = null; }
  assert.equal(res.error, 'not_ready', JSON.stringify(res));
  assert.equal(data(res).refresh, 'skipped:not_ready');
  assert.match(String(res.content), /last pusher/);
  assert.deepEqual(data(res).evaluations.map((e: any) => [e.evaluationId, e.refresh]), [[`ev-${prId}-a`, 'refreshed']], 'the first evaluation was refreshed; the second was not');
  assert.deepEqual(votesOf(reviewerWrites(prId).slice(writes0)), [0, 10], 'one cycle only');
  assert.equal(requeues(), patches0 + 1, 'only the first evaluation was requeued');
  assert.equal(fake.calls.filter((c) => c.method === 'PATCH' && c.path.includes(`ev-${prId}-b`)).length, 0, 'the second evaluation was not requeued');
});

const actionRow = async (id: string) => (await h!.pg.query<{ status: string; interaction_id: string | null; approval_issue_id: string | null; args_redacted: Record<string, any>; result: any }>(`SELECT status,interaction_id,approval_issue_id,args_redacted,result FROM ${NS}.action WHERE id=$1`, [id]))[0]!;
const actionsOf = (prId: number) => h!.pg.query<{ id: string; status: string }>(`SELECT id,status FROM ${NS}.action WHERE args_redacted->>'prId'=$1 ORDER BY created_at`, [String(prId)]);
const cardsOf = (issueId: string) => [...h!.interactions.values()].filter((c) => c.issueId === issueId);
const withdrawable = () => { h!.host.issues.withdrawInteraction = async (_c, _i, id) => { const c = h!.interactions.get(id)!; c.status = 'cancelled'; c.outcome = 'withdrawn'; }; return () => { delete h!.host.issues.withdrawInteraction; }; };
/** Fail one host call `times` times; `after`: the call commits first and only its reply is lost. */
function failing(name: 'requestConfirmation' | 'createChild' | 'interactionByKey' | 'findApprovalTask' | 'comment', times: number, after = false): () => void {
  const issues = h!.host.issues as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>; const original = issues[name]!;
  issues[name] = async (...a) => { if (times-- <= 0) return original(...a); if (after) await original(...a); throw new Error(`${name} failed`); };
  return () => { issues[name] = original; };
}

for (const mode of ['board', 'approvers']) {
  ok(`ALR-173: ${mode} mode: identical pending requests reuse their action, card and task without changing approval-bound parameters`, async () => {
    setMode(approval({ mode }));
    const { issue, prId } = await readyPr(`ENG-173-${mode}`, `alice/eng-173-${mode}`);
    await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
    const args = { prId, repository: 'widgets', reason: 'ready', mergeStrategy: 'squash' };
    const first = await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT));
    assert.equal(first.error, undefined, JSON.stringify(first));
    const cards = h!.interactions.size; const issues = h!.issues.size;
    const again = await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT));
    assert.equal(data(again).actionId, data(first).actionId);
    assert.equal(h!.interactions.size, cards); assert.equal(h!.issues.size, issues);
    assert.equal(data(again).interactionId, data(first).interactionId ?? null);
    const stored = (await h!.pg.query<{ args_redacted: Record<string, unknown> }>(`SELECT args_redacted FROM ${NS}.action WHERE id=$1`, [data(first).actionId]))[0]!;
    assert.equal(stored.args_redacted.strategy, 'squash'); assert.equal(stored.args_redacted.reason, 'ready');
    // Same head, anything else different: refused by name, nothing dropped or merged, and still one visible request.
    for (const change of [{ mergeStrategy: 'rebase' }, { deleteSourceBranch: false }, { transitionWorkItems: true }, { reason: 'different' }]) {
      const changed = await run('ado_pr_complete_apply', { ...args, ...change }, ctx(OPERATOR_AGENT));
      assert.equal(changed.error, 'approval_conflict', JSON.stringify(changed));
      assert.ok(String(changed.content).includes(data(first).actionId)); assert.match(String(changed.content), /from you/);
    }
    const otherActor = await run('ado_pr_complete_apply', args, ctx(AUTHOR_AGENT));
    if (mode === 'board') assert.equal(otherActor.error, 'role_denied');
    else { assert.equal(otherActor.error, 'approval_conflict'); assert.match(String(otherActor.content), /from another agent/); }
    assert.equal(h!.interactions.size, cards); assert.equal(h!.issues.size, issues);
    assert.equal((await actionRow(data(first).actionId)).status, mode === 'board' ? 'awaiting_confirmation' : 'awaiting_approval', 'a refused variant leaves the open request alone');
    // Another configuration makes the open request undecidable, so it is retired before the new one is shown.
    setMode(approval({ mode, approverAgentIds: [TECH_LEAD] }));
    const undo = withdrawable();
    try {
      const policy = await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT));
      assert.equal(policy.error, undefined, JSON.stringify(policy));
      assert.notEqual(data(policy).actionId, data(first).actionId);
    } finally { undo(); }
    const visible = [...cardsOf(issue.id).filter((c) => c.status === 'pending'), ...[...h!.issues.values()].filter((x) => x.parentId === issue.id && x.status === 'todo')];
    assert.equal(visible.length, 1, 'exactly one open request is visible');
    assert.equal((await run('ado_pr_approval_post', { actionId: data(first).actionId, decision: 'approve' }, ctx(TECH_LEAD))).error, 'state_changed');
    assert.equal((await run('ado_pr_complete_apply', { actionId: data(first).actionId }, ctx(OPERATOR_AGENT))).error, 'state_changed');
    assert.equal((await actionRow(data(first).actionId)).status, 'expired');
  });
}

ok('ALR-173: another proposer with identical arguments conflicts with the open request, and so does anyone while it is being applied', async () => {
  setMode(approval());
  const { prId } = await readyPr('ENG-173-proposer', 'alice/eng-173-proposer');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const args = { prId, repository: 'widgets', reason: 'ready' };
  const first = await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT));
  assert.equal(first.error, undefined, JSON.stringify(first));
  const issues = h!.issues.size;
  const other = await run('ado_pr_complete_apply', args, ctx(AUTHOR_AGENT));
  assert.equal(other.error, 'approval_conflict', JSON.stringify(other)); assert.match(String(other.content), /from another agent/);
  await h!.pg.execute(`UPDATE ${NS}.action SET status='applying' WHERE id=$1`, [data(first).actionId]);
  const during = await run('ado_pr_complete_apply', { ...args, reason: 'again' }, ctx(OPERATOR_AGENT));
  assert.equal(during.error, 'approval_conflict', JSON.stringify(during)); assert.match(String(during.content), /Wait for it to finish/);
  assert.match(String((await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT))).content), /Already applying/);
  assert.equal((await actionsOf(prId)).length, 1); assert.equal(h!.issues.size, issues);
});

ok('ALR-173: a finished or running legacy action keeps its own answer; only a pending one is refused as legacy', async () => {
  setMode(approval());
  const { prId } = await readyPr('ENG-173-finished', 'alice/eng-173-finished');
  const id = data(await run('ado_pr_abandon_apply', { prId, repository: 'widgets' }, ctx(OPERATOR_AGENT))).actionId;
  await h!.pg.execute(`UPDATE ${NS}.action SET args_redacted=args_redacted-'approvalScope'-'approvalPolicy' WHERE id=$1`, [id]);
  const apply = () => run('ado_pr_abandon_apply', { actionId: id }, ctx(OPERATOR_AGENT));
  for (const status of ['awaiting_confirmation', 'approved']) {
    await h!.pg.execute(`UPDATE ${NS}.action SET status=$2 WHERE id=$1`, [id, status]);
    assert.equal((await apply()).error, 'approval_scope_unknown');
  }
  for (const [status, answer] of [['applying', /already being applied/], ['applied', /Already applied/]] as const) {
    await h!.pg.execute(`UPDATE ${NS}.action SET status=$2 WHERE id=$1`, [id, status]);
    assert.match(String((await apply()).content), answer);
  }
});

ok('ALR-173: a new head revokes only pending same-scope actions and cancels their tasks with a replacement reference', async () => {
  setMode(approval());
  const { prId, pr } = await readyPr('ENG-173-head', 'alice/eng-173-head');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const args = { prId, repository: 'widgets' };
  const first = await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT));
  const firstId = data(first).actionId;
  const old = (await h!.pg.query<{ approval_issue_id: string; args_redacted: Record<string, unknown> }>(`SELECT approval_issue_id,args_redacted FROM ${NS}.action WHERE id=$1`, [firstId]))[0]!;
  const task = h!.issues.get(old.approval_issue_id)!;
  const otherIds: string[] = [];
  const scope = { org: fake.org.toLowerCase(), project: fake.project.id.toLowerCase(), repository: 'r1', prId, tool: 'ado_pr_complete_apply' };
  for (const change of [{ org: 'other' }, { project: 'other' }, { repository: 'other' }, { prId: prId + 1 }, { tool: 'ado_pr_abandon_apply' }]) {
    const id = h!.host.uuid(); otherIds.push(id);
    await h!.pg.execute(`INSERT INTO ${NS}.action (id,company_id,agent_id,tool,args_hash,args_redacted,risk_class,status,created_at,expires_at,idempotency_key)
      SELECT $2::uuid,company_id,agent_id,$3,args_hash,$4::jsonb,risk_class,status,created_at,expires_at,$2::text FROM ${NS}.action WHERE id=$1`,
      [firstId, id, change.tool ?? scope.tool, JSON.stringify({ ...old.args_redacted, approvalScope: hashArgs({ ...scope, ...change }) })]);
  }
  const otherCompany = h!.host.uuid(); otherIds.push(otherCompany);
  await h!.pg.execute(`INSERT INTO ${NS}.action (id,company_id,agent_id,tool,args_hash,args_redacted,risk_class,status,created_at,expires_at,idempotency_key)
    SELECT $2::uuid,$2::uuid,agent_id,tool,args_hash,args_redacted,risk_class,status,created_at,expires_at,$2::text FROM ${NS}.action WHERE id=$1`, [firstId, otherCompany]);
  const approved = h!.host.uuid(); otherIds.push(approved);
  await h!.pg.execute(`INSERT INTO ${NS}.action (id,company_id,agent_id,tool,args_hash,args_redacted,risk_class,status,created_at,expires_at,idempotency_key)
    SELECT $2::uuid,company_id,agent_id,tool,args_hash,args_redacted,risk_class,'approved',created_at,expires_at,$2::text FROM ${NS}.action WHERE id=$1`, [firstId, approved]);
  pr.lastMergeSourceCommit = { commitId: '1'.repeat(40) };
  assert.equal((await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT))).error, 'not_ready');
  assert.equal(task.status, 'todo', 'an unready replacement does not revoke the existing request');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const replacement = await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT));
  assert.equal(replacement.error, undefined, JSON.stringify(replacement));
  assert.equal(task.status, 'cancelled');
  assert.ok(task.comments.some((body) => body.includes(data(replacement).actionId)));
  const stale = (await h!.pg.query<{ status: string; result: { replacementActionId: string; withdrawalPending: boolean } }>(`SELECT status,result FROM ${NS}.action WHERE id=$1`, [firstId]))[0]!;
  assert.equal(stale.status, 'expired'); assert.equal(stale.result.replacementActionId, data(replacement).actionId); assert.equal(stale.result.withdrawalPending, false);
  assert.equal((await run('ado_pr_approval_post', { actionId: firstId, decision: 'approve', headCommit: '1'.repeat(40) }, ctx(CEO))).error, 'wrong_state');
  assert.equal((await run('ado_pr_complete_apply', { actionId: firstId }, ctx(OPERATOR_AGENT))).error, 'action_expired');
  const view = await run('ado_pr_approval_get', { actionId: firstId }, ctx(CEO));
  assert.equal(data(view).ready, false);
  for (const id of otherIds) {
    const row = (await h!.pg.query<{ status: string }>(`SELECT status FROM ${NS}.action WHERE id=$1`, [id]))[0]!;
    assert.equal(row.status, id === approved ? 'approved' : 'awaiting_approval');
    await h!.pg.execute(`DELETE FROM ${NS}.action WHERE id=$1`, [id]);
  }
  assert.equal(pr.status, 'active');
});

ok('ALR-173: unsupported visible-card withdrawal fails closed, including stale both-mode approval and replay', async () => {
  setMode(approval({ mode: 'both' }));
  const { prId, pr } = await readyPr('ENG-173-card', 'alice/eng-173-card');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const args = { prId, repository: 'widgets' };
  const first = await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT));
  const firstId = data(first).actionId; const head = pr.lastMergeSourceCommit.commitId;
  assert.equal((await run('ado_pr_approval_post', { actionId: firstId, decision: 'approve', headCommit: head }, ctx(CEO))).error, undefined);
  const card = [...h!.interactions.values()].at(-1)!; const cards = h!.interactions.size;
  pr.lastMergeSourceCommit = { commitId: '2'.repeat(40) };
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const replacement = await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT));
  assert.equal(replacement.error, 'withdrawal_unavailable'); assert.match(String(replacement.content), /replacement action/);
  assert.equal(h!.interactions.size, cards); assert.equal(card.status, 'pending', 'no fabricated rejection or SQL withdrawal');
  assert.equal((await run('ado_pr_approval_post', { actionId: firstId, decision: 'approve', headCommit: head }, ctx(CEO))).error, 'wrong_state');
  card.status = 'resolved'; card.outcome = 'accepted'; card.resolvedByUserId = 'board-user';
  assert.equal((await run('ado_pr_complete_apply', { actionId: firstId }, ctx(OPERATOR_AGENT))).error, 'action_expired');
  assert.equal(pr.status, 'active');
  const retry = await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT));
  assert.equal(retry.error, undefined, JSON.stringify(retry));
});

ok('ALR-173: task withdrawal failure revokes the stale action and blocks a replacement until cleanup succeeds', async () => {
  setMode(approval());
  const { prId, pr } = await readyPr('ENG-173-failure', 'alice/eng-173-failure');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const args = { prId, repository: 'widgets' };
  const first = await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT));
  const firstId = data(first).actionId; const issues = h!.issues.size;
  pr.lastMergeSourceCommit = { commitId: '3'.repeat(40) };
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const original = h!.host.issues.setStatus;
  h!.host.issues.setStatus = async () => { throw new Error('withdrawal failed'); };
  try { assert.equal((await unknownOutcome(run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT)))).error, 'tool_failed'); }
  finally { h!.host.issues.setStatus = original; }
  assert.equal(h!.issues.size, issues, 'no replacement task before withdrawal completes');
  assert.equal((await run('ado_pr_complete_apply', { actionId: firstId }, ctx(OPERATOR_AGENT))).error, 'action_expired');
  const replacement = await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT));
  assert.equal(replacement.error, undefined, JSON.stringify(replacement));
  assert.equal(h!.issues.size, issues + 1); assert.equal(pr.status, 'active');
});

ok('ALR-173: a task whose creation reply is lost is found by its action id: one task, one decidable action', async () => {
  setMode(approval());
  const { prId, pr } = await readyPr('ENG-173-lost', 'alice/eng-173-lost');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const args = { prId, repository: 'widgets' }; const issues = h!.issues.size;
  h!.childIssues.lostReplies = 1;
  const first = await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT));
  assert.equal(first.error, undefined, JSON.stringify(first)); assert.equal(h!.issues.size, issues + 1);
  const row = await actionRow(data(first).actionId);
  assert.equal(row.status, 'awaiting_approval'); assert.equal(h!.issues.get(row.approval_issue_id!)!.approvalOriginId, data(first).actionId);
  assert.equal(data(await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT))).actionId, data(first).actionId);
  assert.equal(h!.issues.size, issues + 1); assert.equal(pr.status, 'active');
});

ok('ALR-173: when neither task nor comment can be created, a retry asks again under the same action, and the deadline still escalates', async () => {
  setMode(approval({ approvalTimeoutMinutes: 15 }));
  const { issue, prId } = await readyPr('ENG-173-ask', 'alice/eng-173-ask');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const args = { prId, repository: 'widgets' }; const issues = h!.issues.size;
  // The task was created, but its reply, the lookup and the comment all failed.
  const undo = [failing('createChild', 1, true), failing('findApprovalTask', 1), failing('comment', 1)];
  try { assert.equal((await unknownOutcome(run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT)))).error, 'tool_failed'); } finally { undo.forEach((f) => f()); }
  const [row] = await actionsOf(prId); assert.equal(row!.status, 'awaiting_approval');
  const retry = await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT));
  assert.equal(retry.error, undefined, JSON.stringify(retry)); assert.equal(data(retry).actionId, row!.id);
  assert.equal(h!.issues.size, issues + 1, 'the lost task is reused'); assert.ok((await actionRow(row!.id)).approval_issue_id);
  assert.match(String((await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT))).content), /Already awaiting/);
  h!.now.t += 16 * 60_000; await settleApprovedActions(svc, run);
  assert.equal((await actionRow(row!.id)).status, 'escalated'); assert.equal(cardsOf(issue.id).length, 1);
});

ok('ALR-173: a failed first card is retried under the same action and key; a card that did land is attached, never doubled', async () => {
  setMode(approval());
  for (const landed of [false, true]) {
    const { issue, prId, pr } = await readyPr(`ENG-173-card-${landed}`, `alice/eng-173-card-${landed}`);
    const args = { prId, repository: 'widgets', reason: 'dup' };
    const undo = [failing('requestConfirmation', 1, landed), failing('interactionByKey', 1)];
    try { assert.equal((await unknownOutcome(run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT)))).error, 'tool_failed'); } finally { undo.forEach((f) => f()); }
    const [row] = await actionsOf(prId); assert.equal(row!.status, 'proposed'); assert.equal(cardsOf(issue.id).length, landed ? 1 : 0);
    assert.equal((await run('ado_pr_abandon_apply', { actionId: row!.id }, ctx(OPERATOR_AGENT))).error, 'approval_incomplete', 'not executable while unconfirmed');
    assert.equal((await run('ado_pr_abandon_apply', { ...args, reason: 'other' }, ctx(OPERATOR_AGENT))).error, 'approval_conflict');
    if (landed) await settleApprovedActions(svc, run); // the job attaches it even if the proposer never returns
    const retry = await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT));
    assert.equal(retry.error, undefined, JSON.stringify(retry)); assert.equal(data(retry).actionId, row!.id);
    assert.equal(cardsOf(issue.id).length, 1); assert.equal((await actionsOf(prId)).length, 1);
    const card = cardsOf(issue.id)[0]!; assert.equal((await actionRow(row!.id)).interaction_id, card.id);
    card.status = 'accepted'; card.outcome = 'accepted'; card.resolvedByUserId = 'board-user';
    await settleApprovedActions(svc, run); assert.equal(pr.status, 'abandoned');
  }
});

ok('ALR-173: a card that landed without being recorded is withdrawn when the head moves', async () => {
  setMode(approval());
  const { issue, prId, pr } = await readyPr('ENG-173-orphan', 'alice/eng-173-orphan');
  const args = { prId, repository: 'widgets' };
  const undo = [failing('requestConfirmation', 1, true), failing('interactionByKey', 1)];
  try { assert.equal((await unknownOutcome(run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT)))).error, 'tool_failed'); } finally { undo.forEach((f) => f()); }
  pr.lastMergeSourceCommit = { commitId: 'e'.repeat(40) };
  assert.equal((await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT))).error, 'withdrawal_unavailable');
  const restore = withdrawable();
  try { assert.equal((await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT))).error, undefined); } finally { restore(); }
  assert.deepEqual(cardsOf(issue.id).map((c) => c.status), ['cancelled', 'pending']);
});

ok('ALR-173: escalation survives failed card calls, for pull requests and pipeline runs alike', async () => {
  setMode(approval({ approvalTimeoutMinutes: 15, pipelineRunsByApprovers: true }));
  const { issue, prId } = await readyPr('ENG-173-esc', 'alice/eng-173-esc');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const first = await run('ado_pr_complete_apply', { prId, repository: 'widgets' }, ctx(OPERATOR_AGENT));
  // The same ledger state for a run of a protected pipeline, which has no pull request scope and no lock.
  const pipeline = h!.host.uuid();
  await h!.pg.execute(`INSERT INTO ${NS}.action (id,company_id,issue_id,agent_id,tool,args_hash,args_redacted,risk_class,status,created_at,expires_at,idempotency_key,gate_mode,approval_deadline_at)
    SELECT $2::uuid,company_id,issue_id,agent_id,'ado_pipeline_run_create','x','{"pipelineId":77,"branch":"main"}'::jsonb,risk_class,status,created_at,expires_at,$2::text,gate_mode,approval_deadline_at FROM ${NS}.action WHERE id=$1`, [data(first).actionId, pipeline]);
  h!.now.t += 16 * 60_000;
  const undo = [failing('requestConfirmation', 2), failing('interactionByKey', 2)];
  try { await settleApprovedActions(svc, run); } finally { undo.forEach((f) => f()); }
  for (const id of [data(first).actionId, pipeline]) assert.equal((await actionRow(id)).status, 'awaiting_approval', 'nothing is stranded');
  await settleApprovedActions(svc, run);
  for (const id of [data(first).actionId, pipeline]) assert.equal((await actionRow(id)).status, 'escalated');
  assert.equal(cardsOf(issue.id).length, 2);
  await h!.pg.execute(`DELETE FROM ${NS}.action WHERE id=$1`, [pipeline]);
});

ok('ALR-173: rewording the reason does not get around the cooldown after a rejection', async () => {
  setMode(approval());
  const { issue, prId } = await readyPr('ENG-173-cooldown', 'alice/eng-173-cooldown');
  const args = { prId, repository: 'widgets', reason: 'one' };
  await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT));
  const card = cardsOf(issue.id)[0]!; card.status = 'rejected'; card.outcome = 'rejected'; card.resolvedByUserId = 'board-user';
  await settleApprovedActions(svc, run);
  assert.equal((await run('ado_pr_abandon_apply', { ...args, reason: 'two' }, ctx(OPERATOR_AGENT))).error, 'recently_rejected');
  assert.equal(cardsOf(issue.id).length, 1);
});

ok('ALR-173: concurrent callers across service instances share a durable lock, then reuse the winner', async () => {
  setMode(approval());
  const { prId } = await readyPr('ENG-173-race', 'alice/eng-173-race');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const args = { prId, repository: 'widgets' };
  const expired = await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT));
  assert.equal(expired.error, undefined, JSON.stringify(expired));
  await h!.pg.execute(`UPDATE ${NS}.action SET status='expired' WHERE id=$1`, [data(expired).actionId]);
  const issues = h!.issues.size;
  const other = makeToolRunner(new Service(h!.host), async () => 'Agent');
  const outcomes = await Promise.all([run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT)), other('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT))]);
  assert.ok(outcomes.every((out) => !out.error || out.error === 'approval_busy'), JSON.stringify(outcomes));
  const winner = outcomes.find((out) => !out.error)!; assert.ok(winner);
  const retry = await other('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT));
  assert.equal(data(retry).actionId, data(winner).actionId); assert.equal(h!.issues.size, issues + 1);
  const row = (await h!.pg.query<{ args_redacted: { approvalScope: string } }>(`SELECT args_redacted FROM ${NS}.action WHERE id=$1`, [data(winner).actionId]))[0]!;
  await withApprovalLock(svc, COMPANY, row.args_redacted.approvalScope, async () => {
    assert.equal((await other('ado_pr_approval_post', { actionId: data(winner).actionId, decision: 'reject', reason: 'race' }, ctx(CEO))).error, 'approval_busy');
    assert.equal((await other('ado_pr_complete_apply', { actionId: data(winner).actionId }, ctx(OPERATOR_AGENT))).error, 'approval_busy');
  });
});

ok('ALR-173: abandonment shares pending reuse and exact-head binding without abandoning any PR', async () => {
  setMode(approval());
  const { prId, pr } = await readyPr('ENG-173-abandon', 'alice/eng-173-abandon');
  const args = { prId, repository: 'widgets', reason: 'duplicate' };
  const first = await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT));
  assert.equal(first.error, undefined, JSON.stringify(first));
  const cards = h!.interactions.size;
  const again = await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT));
  assert.equal(data(again).actionId, data(first).actionId); assert.equal(h!.interactions.size, cards);
  pr.lastMergeSourceCommit = { commitId: '4'.repeat(40) };
  assert.equal((await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT))).error, 'withdrawal_unavailable');
  const card = h!.interactions.get(data(first).interactionId)!;
  card.status = 'resolved'; card.outcome = 'accepted'; card.resolvedByUserId = 'board-user';
  assert.equal((await run('ado_pr_abandon_apply', { actionId: data(first).actionId }, ctx(OPERATOR_AGENT))).error, 'action_expired');
  assert.equal(pr.status, 'active');
});

ok('ALR-173: abandonment checks the exact head again immediately before dispatch', async () => {
  setMode(approval());
  const { prId, pr } = await readyPr('ENG-173-abandon-race', 'alice/eng-173-abandon-race');
  const first = await run('ado_pr_abandon_apply', { prId, repository: 'widgets' }, ctx(OPERATOR_AGENT));
  assert.equal(first.error, undefined, JSON.stringify(first));
  const card = h!.interactions.get(data(first).interactionId)!;
  card.status = 'resolved'; card.outcome = 'accepted'; card.resolvedByUserId = 'board-user';
  const original = svc.loadPr.bind(svc); let reads = 0;
  svc.loadPr = async (...params) => {
    if (++reads === 3) pr.lastMergeSourceCommit = { commitId: '6'.repeat(40) };
    return original(...params);
  };
  const calls = fake.calls.length;
  try { assert.equal((await run('ado_pr_abandon_apply', { actionId: data(first).actionId }, ctx(OPERATOR_AGENT))).error, 'state_changed'); }
  finally { svc.loadPr = original; }
  assert.equal(pr.status, 'active');
  assert.equal(fake.calls.slice(calls).filter((call) => call.method === 'PATCH' && (call.body as { status?: string })?.status === 'abandoned').length, 0);
});

ok('ALR-173: corrupted new-format scope metadata is not mistaken for a valid base-format approval', async () => {
  setMode(approval());
  const { prId } = await readyPr('ENG-173-legacy', 'alice/eng-173-legacy');
  const args = { prId, repository: 'widgets' };
  const first = await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT));
  assert.equal(first.error, undefined, JSON.stringify(first));
  await h!.pg.execute(`UPDATE ${NS}.action SET args_redacted=args_redacted-'approvalScope'-'approvalPolicy' WHERE id=$1`, [data(first).actionId]);
  const cards = h!.interactions.size;
  assert.equal((await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT))).error, 'approval_scope_unknown');
  assert.equal(h!.interactions.size, cards);
  const row = (await h!.pg.query<{ status: string }>(`SELECT status FROM ${NS}.action WHERE id=$1`, [data(first).actionId]))[0]!;
  assert.equal(row.status, 'awaiting_confirmation');
  const card = h!.interactions.get(data(first).interactionId)!; card.status = 'cancelled'; card.outcome = 'withdrawn';
  await h!.pg.execute(`UPDATE ${NS}.action SET status='expired', result='{"withdrawalPending":false,"reconciliationReason":"card withdrawn; no execution occurred"}'::jsonb WHERE id=$1`, [data(first).actionId]);
  const retry = await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT));
  assert.equal(retry.error, undefined, JSON.stringify(retry)); assert.equal(h!.interactions.size, cards + 1);
});

ok('ALR-173: a lost dual-control card reply is recovered at once; a failed card leaves the request open for the next approver call', async () => {
  setMode(approval({ mode: 'both' }));
  for (const landed of [true, false]) {
    const { issue, prId, pr } = await readyPr(`ENG-173-both-${landed}`, `alice/eng-173-both-${landed}`);
    await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
    const first = await run('ado_pr_complete_apply', { prId, repository: 'widgets' }, ctx(OPERATOR_AGENT));
    const actionId = data(first).actionId; const decide = { actionId, decision: 'approve', headCommit: pr.lastMergeSourceCommit.commitId };
    const undo = failing('requestConfirmation', 1, landed);
    try {
      const call = run('ado_pr_approval_post', decide, ctx(CEO));
      assert.equal((await (landed ? call : unknownOutcome(call))).error, landed ? undefined : 'tool_failed');
    } finally { undo(); }
    if (!landed) {
      assert.equal((await actionRow(actionId)).status, 'awaiting_approval');
      assert.equal((await run('ado_pr_approval_post', decide, ctx(TECH_LEAD))).error, undefined);
    }
    const row = await actionRow(actionId);
    assert.equal(row.status, 'awaiting_confirmation'); assert.deepEqual(cardsOf(issue.id).map((c) => c.id), [row.interaction_id]);
    assert.equal(pr.status, 'active', 'a person still decides');
  }
});

ok('ALR-173: failed withdrawal survives head rollback, then supported withdrawal retires the card before replacement', async () => {
  setMode(approval());
  const { prId, pr } = await readyPr('ENG-173-rollback', 'alice/eng-173-rollback');
  const args = { prId, repository: 'widgets' };
  const first = await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT));
  const card = h!.interactions.get(data(first).interactionId)!;
  const head = pr.lastMergeSourceCommit.commitId; const cards = h!.interactions.size;
  pr.lastMergeSourceCommit = { commitId: '7'.repeat(40) };
  assert.equal((await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT))).error, 'withdrawal_unavailable');
  pr.lastMergeSourceCommit = { commitId: head };
  assert.equal((await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT))).error, 'withdrawal_unavailable');
  assert.equal(h!.interactions.size, cards); assert.equal(card.status, 'pending');
  let replacement = '';
  h!.host.issues.withdrawInteraction = async (_companyId, issueId, interactionId, reason) => {
    assert.equal(card.issueId, issueId); assert.equal(card.id, interactionId);
    replacement = /replacement action ([\w-]+)/.exec(reason)![1]!;
    card.status = 'cancelled'; card.outcome = 'withdrawn';
  };
  try {
    const retry = await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT));
    assert.equal(retry.error, undefined, JSON.stringify(retry));
    assert.equal(data(retry).actionId, replacement); assert.equal(h!.interactions.size, cards + 1);
    assert.equal(data(await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT))).actionId, replacement);
    card.status = 'accepted'; card.outcome = 'accepted'; card.resolvedByUserId = 'board-user';
    assert.equal((await run('ado_pr_abandon_apply', { actionId: data(first).actionId }, ctx(OPERATOR_AGENT))).error, 'action_expired');
    assert.equal((await run('ado_pr_approval_post', { actionId: data(first).actionId, decision: 'approve' }, ctx(CEO))).error, 'not_an_approver_action');
    assert.equal(pr.status, 'active');
  } finally { delete h!.host.issues.withdrawInteraction; }
});

ok('ALR-173: ordinary expiry cannot orphan a pending card, even at the same head', async () => {
  setMode(approval());
  const { prId } = await readyPr('ENG-173-expired-card', 'alice/eng-173-expired-card');
  const args = { prId, repository: 'widgets' };
  const first = await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT));
  const cards = h!.interactions.size;
  await h!.pg.execute(`UPDATE ${NS}.action SET expires_at=$2 WHERE id=$1`, [data(first).actionId, new Date(h!.host.now() - 1).toISOString()]);
  assert.equal((await run('ado_pr_abandon_apply', { actionId: data(first).actionId }, ctx(OPERATOR_AGENT))).error, 'action_expired');
  assert.equal((await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT))).error, 'withdrawal_unavailable');
  h!.host.issues.withdrawInteraction = async () => { throw new Error('withdrawal failed'); };
  try {
    assert.equal((await unknownOutcome(run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT)))).error, 'tool_failed');
    assert.equal(h!.interactions.size, cards);
    h!.host.issues.withdrawInteraction = async (_c, _i, interactionId) => {
      const card = h!.interactions.get(interactionId)!; card.status = 'cancelled'; card.outcome = 'withdrawn';
    };
    const retry = await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT));
    assert.equal(retry.error, undefined, JSON.stringify(retry)); assert.equal(h!.interactions.size, cards + 1);
  } finally { delete h!.host.issues.withdrawInteraction; }
});

ok('ALR-173: successful dual-control card withdrawal precedes replacement and refuses the stale approver decision and application', async () => {
  setMode(approval({ mode: 'both' }));
  const { prId, pr } = await readyPr('ENG-173-both-withdraw', 'alice/eng-173-both-withdraw');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const args = { prId, repository: 'widgets' };
  const first = await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT));
  const actionId = data(first).actionId;
  assert.equal((await run('ado_pr_approval_post', { actionId, decision: 'approve', headCommit: pr.lastMergeSourceCommit.commitId }, ctx(CEO))).error, undefined);
  const prior = [...h!.interactions.values()].at(-1)!;
  pr.lastMergeSourceCommit = { commitId: '8'.repeat(40) };
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  let replacementId = '';
  h!.host.issues.withdrawInteraction = async (_companyId, _issueId, interactionId, reason) => {
    assert.equal(interactionId, prior.id);
    replacementId = /replacement action ([\w-]+)/.exec(reason)![1]!;
    prior.status = 'cancelled'; prior.outcome = 'withdrawn';
  };
  try {
    const replacement = await run('ado_pr_complete_apply', args, ctx(OPERATOR_AGENT));
    assert.equal(replacement.error, undefined, JSON.stringify(replacement));
    assert.equal(data(replacement).actionId, replacementId); assert.equal(prior.status, 'cancelled');
    assert.equal((await run('ado_pr_approval_post', { actionId, decision: 'approve', headCommit: pr.lastMergeSourceCommit.commitId }, ctx(CEO))).error, 'wrong_state');
    assert.equal((await run('ado_pr_complete_apply', { actionId }, ctx(OPERATOR_AGENT))).error, 'action_expired');
    assert.equal(pr.status, 'active');
  } finally { delete h!.host.issues.withdrawInteraction; }
});

const OLD = 11 * 60_000;
/** The lock a worker left behind when it died: taken by an owner this process does not know. */
async function strand(actionId: string, age = OLD) {
  const scope = (await actionRow(actionId)).args_redacted.approvalScope as string; const owner = h!.host.uuid(); const at = new Date(h!.host.now() - age).toISOString();
  assert.equal(await svc.store.once(COMPANY, `approval:${scope}`, at, owner), true);
  return { scope, at, owner };
}

ok('ALR-173: lock recovery needs the exact company, time and owner, a dead owner and a 10 minute old lock', async () => {
  setMode(approval());
  const { prId } = await readyPr('ENG-173-recovery', 'alice/eng-173-recovery');
  const first = await run('ado_pr_abandon_apply', { prId, repository: 'widgets' }, ctx(OPERATOR_AGENT));
  const { scope, at, owner } = await strand(data(first).actionId);
  assert.equal(await recoverApprovalLock(svc, COMPANY, scope, at, h!.host.uuid()), false);
  assert.equal(await recoverApprovalLock(svc, h!.host.uuid(), scope, at, owner), false);
  assert.equal(await recoverApprovalLock(svc, COMPANY, scope, new Date(Date.parse(at) - 1).toISOString(), owner), false);
  assert.deepEqual((await listApprovalLocks(svc, COMPANY)).map((l) => [l.scope, l.at, l.owner, l.recoverable, l.actions[0]!.id]), [[scope, at, owner, true, data(first).actionId]]);
  assert.equal(await recoverApprovalLock(svc, COMPANY, scope, at, owner), true);
  const young = await strand(data(first).actionId, 1000);
  await assert.rejects(recoverApprovalLock(svc, COMPANY, young.scope, young.at, young.owner), { code: 'approval_busy' });
  assert.equal(await recoverApprovalLock(svc, COMPANY, scope, at, owner), false, 'the lock of a newer owner is not touched');
  await svc.store.forget(COMPANY, `approval:${scope}`);
  await withApprovalLock(svc, COMPANY, scope, async () => {
    h!.now.t += OLD;
    const [live] = await listApprovalLocks(svc, COMPANY); assert.equal(live!.recoverable, false);
    await assert.rejects(recoverApprovalLock(svc, COMPANY, scope, live!.at, live!.owner), /running operation/);
  });
  assert.deepEqual(await listApprovalLocks(svc, COMPANY), []);
});

ok('ALR-173: a decision made while the lock was stuck is honoured after a person releases it through the worker action', async () => {
  setMode(approval());
  const board = { type: 'user', userId: 'board-user' } as never;
  const harness = createTestHarness({ manifest: manifest as never });
  await plugin.definition.setup({ ...harness.ctx, db: { namespace: NS, query: h!.host.db.query, execute: h!.host.db.execute } } as never);
  for (const outcome of ['rejected', 'accepted']) {
    const { issue, prId, pr } = await readyPr(`ENG-173-dead-${outcome}`, `alice/eng-173-dead-${outcome}`);
    const args = { prId, repository: 'widgets' };
    const id = data(await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT))).actionId;
    const lock = await strand(id);
    const card = cardsOf(issue.id)[0]!; card.status = outcome; card.outcome = outcome; card.resolvedByUserId = 'board-user';
    await settleApprovedActions(svc, run);
    assert.equal((await actionRow(id)).status, 'awaiting_confirmation', 'nothing runs while the lock is held'); assert.equal(pr.status, 'active');
    const params = { companyId: COMPANY, ...lock, reason: 'worker crashed' };
    for (const actor of [null, { type: 'agent', agentId: OPERATOR_AGENT }]) {
      await assert.rejects(() => harness.performAction('recover-approval-lock', params, { actor: actor as never, companyId: COMPANY }), /Only board members/);
      await assert.rejects(() => harness.performAction('approval-locks', params, { actor: actor as never, companyId: COMPANY }), /Only board members/);
    }
    await assert.rejects(() => harness.performAction('recover-approval-lock', { ...params, reason: '' }, { actor: board, companyId: COMPANY }), /reason/);
    const listed = await harness.performAction<{ locks: Array<Record<string, unknown>> }>('approval-locks', { companyId: COMPANY }, { actor: board, companyId: COMPANY });
    assert.deepEqual([listed.locks[0]!.scope, listed.locks[0]!.at, listed.locks[0]!.owner], [lock.scope, lock.at, lock.owner]);
    assert.deepEqual(await harness.performAction('recover-approval-lock', params, { actor: board, companyId: COMPANY }), { released: true });
    await settleApprovedActions(svc, run);
    assert.equal((await actionRow(id)).status, outcome === 'accepted' ? 'applied' : 'rejected'); assert.equal(pr.status, outcome === 'accepted' ? 'abandoned' : 'active');
    const trail = await h!.pg.query<{ outcome: string; detail: { by: string } }>(`SELECT outcome,detail FROM ${NS}.audit WHERE action='recover-approval-lock' AND target->>'owner'=$1`, [lock.owner]);
    assert.deepEqual(trail.map((x) => x.outcome).sort(), ['released', 'requested']); assert.equal(trail[0]!.detail.by, 'user:board-user');
  }
});

ok('ALR-173: an interrupted apply is settled from the live pull request and never runs a second time', async () => {
  setMode(approval());
  for (const reached of [true, false]) {
    const { issue, prId, pr } = await readyPr(`ENG-173-apply-${reached}`, `alice/eng-173-apply-${reached}`);
    const args = { prId, repository: 'widgets' };
    const id = data(await run('ado_pr_abandon_apply', args, ctx(OPERATOR_AGENT))).actionId;
    const card = cardsOf(issue.id)[0]!; card.status = 'accepted'; card.outcome = 'accepted'; card.resolvedByUserId = 'board-user';
    await h!.pg.execute(`UPDATE ${NS}.action SET status='approved', approved_at=$2 WHERE id=$1`, [id, new Date(h!.host.now()).toISOString()]);
    await svc.store.once(COMPANY, `apply:${id}`, new Date(h!.host.now()).toISOString());
    const lock = await strand(id); if (reached) pr.status = 'abandoned';
    const read = svc.loadPr; svc.loadPr = async () => { throw new Error('ado down'); };
    try { await assert.rejects(recoverApprovalLock(svc, COMPANY, lock.scope, lock.at, lock.owner), /ado down/); } finally { svc.loadPr = read; }
    assert.equal((await listApprovalLocks(svc, COMPANY)).length, 1, 'an unknown outcome keeps the lock');
    assert.equal(await recoverApprovalLock(svc, COMPANY, lock.scope, lock.at, lock.owner), true);
    assert.equal((await actionRow(id)).status, reached ? 'applied' : 'failed');
    await settleApprovedActions(svc, run); assert.equal(pr.status, reached ? 'abandoned' : 'active');
    if (!reached) assert.equal((await run('ado_pr_abandon_apply', { actionId: id }, ctx(OPERATOR_AGENT))).error, 'action_failed');
  }
});

for (const tool of ['ado_pr_complete_apply', 'ado_pr_abandon_apply']) {
  ok(`ALR-173: faithful base-format ${tool} rows retire under stable links, not mutable names; legacy decisions and escalation cannot race`, async () => {
    setMode(approval());
    const { issue, prId, pr } = await readyPr(`ENG-173-base-${tool}`, `alice/eng-173-base-${tool}`);
    await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
    const old = tool === 'ado_pr_complete_apply'
      ? { prId, repository: 'old-repo-name', project: 'old-project-name', strategy: 'squash', deleteSourceBranch: true, transitionWorkItems: false, target: pr.targetRefName, commit: pr.lastMergeSourceCommit.commitId, protectedTarget: true }
      : { prId, repository: 'old-repo-name', project: 'old-project-name' };
    const argsHash = tool === 'ado_pr_complete_apply' ? hashArgs(old) : hashArgs({ prId, repo: pr.repository.id, project: pr.repository.project.id });
    const actionId = h!.host.uuid(); const otherActionId = h!.host.uuid();
    const card = await h!.host.issues.requestConfirmation(COMPANY, issue.id, { prompt: 'Old approval', detailsMarkdown: '', acceptLabel: 'Approve', rejectLabel: 'Reject', idempotencyKey: actionId });
    const at = new Date(h!.host.now()).toISOString();
    await h!.pg.execute(`INSERT INTO ${NS}.action (id,company_id,issue_id,agent_id,tool,args_hash,args_redacted,risk_class,status,created_at,expires_at,idempotency_key,gate_mode,interaction_id,approval_deadline_at)
      VALUES ($1::uuid,$2,$3,$4,$5,$6,$7::jsonb,'G',$8,$9,$10,$1::text,$11,$12,$13)`, [actionId, COMPANY, issue.id, OPERATOR_AGENT, tool, argsHash, JSON.stringify({ ...old, reason: 'pre-change proposal' }), tool === 'ado_pr_complete_apply' ? 'awaiting_approval' : 'awaiting_confirmation', at, new Date(h!.host.now() + 3600_000).toISOString(), tool === 'ado_pr_complete_apply' ? 'approvers' : 'board', card.id, new Date(h!.host.now() - 1).toISOString()]);
    const otherIssue = addIssue(h!, `ENG-173-other-org-${tool}`);
    await h!.pg.execute(`INSERT INTO ${NS}.link (id,company_id,issue_id,kind,org,project_id,repo_id,external_id,source,confidence,created_at,last_seen_at) VALUES ($1,$2,$3,'pull_request','another-org',$4,$5,$6,'tool','exact',$7,$7)`, [h!.host.uuid(), COMPANY, otherIssue.id, pr.repository.project.id, pr.repository.id, String(prId), at]);
    await h!.pg.execute(`INSERT INTO ${NS}.action (id,company_id,issue_id,agent_id,tool,args_hash,args_redacted,risk_class,status,created_at,expires_at,idempotency_key,gate_mode)
      SELECT $2::uuid,company_id,$3::uuid,agent_id,tool,args_hash,args_redacted,risk_class,status,created_at,expires_at,$2::text,gate_mode FROM ${NS}.action WHERE id=$1`, [actionId, otherActionId, otherIssue.id]);
    let withdrew = false;
    h!.host.issues.withdrawInteraction = async (_companyId, _issueId, interactionId) => {
      assert.equal(interactionId, card.id); withdrew = true;
      const state = h!.interactions.get(interactionId)!; state.status = 'cancelled'; state.outcome = 'withdrawn';
    };
    try {
      const [replacement, decision, replay] = await Promise.all([
        run(tool, { prId, repository: 'widgets' }, ctx(OPERATOR_AGENT)),
        run('ado_pr_approval_post', { actionId, decision: 'approve', headCommit: pr.lastMergeSourceCommit.commitId }, ctx(CEO)),
        run(tool, { actionId }, ctx(OPERATOR_AGENT)),
        settleApprovedActions(svc, run),
      ]);
      assert.equal(replacement.error, undefined, JSON.stringify(replacement)); assert.equal(withdrew, true);
      assert.equal(decision.error, 'approval_scope_unknown'); assert.equal(replay.error, 'approval_scope_unknown');
      const rows = await h!.pg.query<{ id: string; status: string; args_redacted: { approvalScope?: string } }>(`SELECT id,status,args_redacted FROM ${NS}.action WHERE id=ANY($1::uuid[])`, [[actionId, otherActionId]]);
      assert.equal(rows.find((row) => row.id === actionId)!.status, 'expired');
      assert.equal(rows.find((row) => row.id === otherActionId)!.status, tool === 'ado_pr_complete_apply' ? 'awaiting_approval' : 'awaiting_confirmation');
      assert.equal(rows.find((row) => row.id === otherActionId)!.args_redacted.approvalScope, undefined);
      assert.equal(pr.status, 'active');
    } finally { delete h!.host.issues.withdrawInteraction; }
  });
}
