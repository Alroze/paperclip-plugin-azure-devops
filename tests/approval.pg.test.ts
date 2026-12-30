// Merge approval inside the organisation: verdict ledger, mechanical preconditions, approver tools, escalation, dual control.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeAdo } from './fake-ado.ts';
import { Store } from '../src/store.ts';
import { addIssue, AUTHOR_AGENT, baseConfig, COMPANY, makeHarness, OPERATOR_AGENT, REVIEWER_AGENT, type Harness, unknownOutcome } from './test-host.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner, settleApprovedActions } from '../src/tools/index.ts';
import { hashArgs } from '../src/tools/gate.ts';
import { requeueBoardPolicyEvaluation } from '../src/board-policy-requeue.ts';
import { parseConfig, validateConfig } from '../src/config.ts';
import { NS } from '../src/namespace.ts';

const SECURITY = 'a0000000-0000-4000-8000-000000000004';
const CEO = 'a0000000-0000-4000-8000-000000000005';
const TECH_LEAD = 'a0000000-0000-4000-8000-000000000006';
const approval = (over: Record<string, unknown> = {}) => ({ mode: 'approvers', approverAgentIds: [CEO, TECH_LEAD], verdictFunctions: { qa: [REVIEWER_AGENT], security: [SECURITY] }, requiredVerdictFunctions: ['qa', 'security'], ...over });
const cfgWith = (fake: FakeAdo, ap: Record<string, unknown>, extra: Record<string, unknown> = {}) => parseConfig(baseConfig(fake, {
  roles: { authorAgentIds: [AUTHOR_AGENT], reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT] }, approval: ap, ...extra }));

let fake: FakeAdo; let h: Harness | null; let svc: Service; let store: Store; let run: ReturnType<typeof makeToolRunner>;
test.before(async () => {
  fake = await new FakeAdo().start(); h = await makeHarness(fake); if (!h) return;
  svc = new Service(h.host); store = new Store(h.host.db); run = makeToolRunner(svc, async (_c, id) => ({ [AUTHOR_AGENT]: 'Alice', [REVIEWER_AGENT]: 'QA', [SECURITY]: 'Sec', [CEO]: 'Chief', [TECH_LEAD]: 'Lead', [OPERATOR_AGENT]: 'Operator' } as Record<string, string>)[id] ?? 'Agent');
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

// ALR-688 (synthetic fixtures, fake provider): legacy proposal authority is a recorded author LINK. The pr_author ledger alone never authorizes it.
const LEDGER_ONLY = 'a0000000-0000-4000-8000-00000000000a';
const CASE_AUTHOR = 'a0000000-0000-4000-8000-00000000000b';
const authoredRoles = (ids: string[]) => ({ roles: { authorAgentIds: ids, reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT] } });

ok('legacy proposal: an agent recorded only in the pr_author ledger, with no author link, is denied; the link author is still allowed', async () => {
  setMode(approval(), authoredRoles([AUTHOR_AGENT, LEDGER_ONLY]));
  const { prId } = await readyPr('ENG-9401', 'alice/eng-9401-ledger');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  // Fixture: no link carries an author; the only recorded author of the pull request is the ledger row, naming LEDGER_ONLY.
  await h!.pg.execute(`UPDATE ${NS}.link SET author_agent_id = NULL WHERE company_id = $1 AND kind = 'pull_request' AND external_id = $2`, [COMPANY, String(prId)]);
  await h!.pg.execute(`UPDATE ${NS}.pr_author SET author_agent_id = $3 WHERE company_id = $1 AND pr_id = $2`, [COMPANY, prId, LEDGER_ONLY]);
  assert.deepEqual(await store.linkAuthorsForObject(COMPANY, fake.org, fake.project.id, 'r1', String(prId)), [], 'fixture: no link author');
  assert.equal((await store.prAuthor(COMPANY, fake.org, fake.project.id, 'r1', String(prId)))?.agentId, LEDGER_ONLY, 'fixture: the ledger names the agent');
  assert.equal((await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(LEDGER_ONLY))).error, 'role_denied');
  // Control: once the link carries the author, the same agent path is the legacy author path and it is not denied for authorship.
  await h!.pg.execute(`UPDATE ${NS}.link SET author_agent_id = $3 WHERE company_id = $1 AND kind = 'pull_request' AND external_id = $2`, [COMPANY, String(prId), AUTHOR_AGENT]);
  assert.equal((await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(AUTHOR_AGENT))).error, undefined);
});

ok('legacy proposal: a link author is found across project-id case variants and is scoped to the company, repository and pull request', async () => {
  setMode(approval(), authoredRoles([AUTHOR_AGENT, CASE_AUTHOR]));
  const { prId } = await readyPr('ENG-9402', 'alice/eng-9402-case');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  // Fixture: a second link row for the same pull request, stored with the upper-case project id and carrying CASE_AUTHOR.
  const other = addIssue(h!, 'ENG-9403');
  await h!.pg.execute(`INSERT INTO ${NS}.link (id,company_id,issue_id,kind,org,project_id,repo_id,external_id,source,confidence,author_agent_id,created_by_run_id,created_at,last_seen_at) VALUES (gen_random_uuid(),$1,$2,'pull_request',$3,$4,'r1',$5,'tool','exact',$6,NULL,now(),now())`,
    [COMPANY, other.id, fake.org, fake.project.id.toUpperCase(), String(prId), CASE_AUTHOR]);
  assert.deepEqual(await store.linkAuthorsForObject(COMPANY, fake.org, fake.project.id, 'r1', String(prId)), [AUTHOR_AGENT, CASE_AUTHOR].sort());
  assert.deepEqual(await store.linkAuthorsForObject(COMPANY, fake.org, fake.project.id.toUpperCase(), 'r1', String(prId)), [AUTHOR_AGENT, CASE_AUTHOR].sort());
  assert.deepEqual(await store.linkAuthorsForObject('00000000-0000-4000-8000-000000000099', fake.org, fake.project.id, 'r1', String(prId)), []);
  assert.deepEqual(await store.linkAuthorsForObject(COMPANY, fake.org, fake.project.id, 'other-repo', String(prId)), []);
  assert.deepEqual(await store.linkAuthorsForObject(COMPANY, fake.org, fake.project.id, 'r1', String(prId + 1)), []);
  assert.notEqual((await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(CASE_AUTHOR))).error, 'role_denied');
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

const buildPolicy = (id: number, buildDefinitionId: number, status = 'queued', isEnabled = true, evaluationId = `build-${id}`) => ({
  evaluationId, status, configuration: { id, revision: 1, isBlocking: true, isEnabled, type: { displayName: 'Build' }, settings: { buildDefinitionId, other: 'not exposed' } }, context: { other: 'not exposed' },
});

ok('queueing a single Build policy without a selection still needs approval and runs only once', async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD] }));
  const { prId } = await readyPr('ENG-450', 'alice/eng-450-policy');
  const issue = addIssue(h!, 'ENG-451', { assigneeAgentId: OPERATOR_AGENT });
  const ctx3 = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const patches = () => fake.calls.filter((c) => c.method === 'PATCH' && /policy\/evaluations\//.test(c.path)).length;
  const args = { prId, repository: 'widgets', reason: 'manual-queue-only policy never started' };
  // No Build policy: refused.
  fake.evaluations.set(prId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Minimum number of reviewers' } } }]);
  assert.equal((await run('ado_pr_policy_queue_apply', args, ctx3())).error, 'not_ready');
  fake.evaluations.set(prId, [buildPolicy(41, 101)]);
  const before = patches();
  const first = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.equal(first.status, 'awaiting_confirmation', JSON.stringify(first));
  assert.equal(patches(), before, 'nothing queued by proposing');
  assert.equal(data(await run('ado_pr_policy_queue_apply', args, ctx3())).actionId, first.actionId, 'pending attempt reused');
  // No agent may decide a Build policy queue: board/approver mode both route it to a human card.
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(OPERATOR_AGENT))).error, 'role_denied');
  assert.equal((await run('ado_pr_approval_post', { actionId: first.actionId, decision: 'approve' }, ctx(CEO))).error, 'not_an_approver_action');
  // A person accepts the human card: settles the action, applies it once.
  const row = (await h!.pg.query<{ interaction_id: string }>(`SELECT interaction_id FROM ${NS}.action WHERE id=$1`, [first.actionId]))[0]!;
  const card = h!.interactions.get(row.interaction_id)!; card.status = 'resolved'; card.outcome = 'accepted'; card.resolvedByUserId = 'board-user';
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(patches(), before + 1);
  assert.equal(await settleApprovedActions(svc, run), 0);
  assert.equal(patches(), before + 1, 'applied once');
  // Replay queues nothing; a fresh proposal is a new attempt with its own approval.
  assert.equal(data(await run('ado_pr_policy_queue_apply', { ...args, actionId: first.actionId }, ctx3())).status, 'applied');
  assert.equal(patches(), before + 1);
  const second = data(await run('ado_pr_policy_queue_apply', args, ctx3()));
  assert.notEqual(second.actionId, first.actionId);
  assert.equal(second.status, 'awaiting_confirmation');
  assert.equal(patches(), before + 1);
});

ok('approved Build PATCH with unreadable HTML success settles unknown once and requires a fresh check-first human card', async () => {
  setMode({ mode: 'board' });
  const { prId, args, queue, patches } = await buildQueuePR('ENG-451-html');
  fake.evaluations.set(prId, [buildPolicy(41, 101)]);
  const proposed = data(await queue({ configurationId: 41 }));
  const card = h!.interactions.get(proposed.interactionId)!;
  decide(card, { resolvedByUserId: 'board-user' });
  fake.fail(/^PATCH .*policy\/evaluations\/build-41/, 200, 1, { 'content-type': 'text/html' }, '<html>proxy page</html>');

  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.deepEqual(patches(), ['build-41']);
  const saved = (await h!.pg.query<{ status: string; result: { error?: string } }>(`SELECT status,result FROM ${NS}.action WHERE id=$1`, [proposed.actionId]))[0]!;
  assert.equal(saved.status, 'failed');
  assert.equal(saved.result.error, 'outcome_unknown');
  const notice = h!.issues.get(card.issueId)?.comments.at(-1) ?? '';
  assert.match(notice, /unknown outcome.*cannot be confirmed or excluded/i);
  assert.doesNotMatch(notice, /was applied|nothing was applied|was not applied/i);
  assert.equal((await unknownOutcome(queue({ actionId: proposed.actionId }))).error, 'outcome_unknown');
  assert.deepEqual(patches(), ['build-41'], 'replay does not send another PATCH');

  const fresh = data(await queue({ configurationId: 41 }));
  assert.notEqual(fresh.actionId, proposed.actionId);
  assert.equal(fresh.status, 'awaiting_confirmation');
  const freshCard = h!.interactions.get(fresh.interactionId)!;
  assert.match(freshCard.prompt, /check Azure DevOps first/i);
  assert.deepEqual(patches(), ['build-41'], 'fresh human card causes no write before approval');
});

ok('Build proposal requires a nonblank reason in board, approvers, both, and flag-off configurations', async () => {
  for (const [mode, enabled] of [['board', true], ['approvers', true], ['both', true], ['approvers', false]] as const) {
    setMode(approval({ mode, pipelineRunsByApprovers: enabled }));
    const { prId, queue, patches } = await buildQueuePR(`ENG-450-${mode}-${enabled}`);
    fake.evaluations.set(prId, [buildPolicy(41, 101)]);
    const before = fake.calls.length;
    const result = await queue({ reason: undefined });
    assert.equal(result.error, 'bad_request', `${mode}, pipelineRunsByApprovers=${enabled}`);
    assert.match(String(result.content), /a person confirms it on the issue before it is queued/);
    assert.deepEqual(patches(), []);
    assert.equal(fake.calls.length, before, 'omitted reason is refused before provider reads or writes');
  }
});

ok('reviewer reason control remains scoped to non-board mode with the existing flag enabled', async () => {
  setMode(approval({ mode: 'approvers', pipelineRunsByApprovers: true }));
  const { prId } = await readyPr('ENG-450-reviewer-reason', 'alice/eng-450-reviewer-reason');
  await review(prId, REVIEWER_AGENT, 10);
  const issue = addIssue(h!, 'ENG-451-reviewer-reason', { assigneeAgentId: OPERATOR_AGENT });
  const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id);
  const result = await run('ado_pr_policy_queue_apply', { prId, repository: 'widgets', policy: 'reviewers' }, c);
  assert.equal(result.error, 'bad_request');
  assert.equal(result.content, 'Queueing a build policy needs a reason: the approver decides on it');

  for (const [mode, enabled] of [['board', true], ['approvers', false]] as const) {
    setMode(approval({ mode, pipelineRunsByApprovers: enabled }));
    const controlCase = mode === 'board' ? 'board' : 'flag-off';
    const { prId } = await readyPr(`ENG-451-${controlCase}-reviewer-control`, `alice/eng-451-${controlCase}-reviewer-control`);
    const controlIssue = addIssue(h!, `ENG-452-${controlCase}-reviewer-control`, { assigneeAgentId: OPERATOR_AGENT });
    const control = ctx(OPERATOR_AGENT); h!.checkouts.set(control.runId, controlIssue.id);
    const allowed = await run('ado_pr_policy_queue_apply', { prId, repository: 'widgets', policy: 'reviewers' }, control);
    assert.notEqual(allowed.error, 'bad_request', `reviewer control for ${mode}, flag=${enabled}`);
  }
});

async function buildQueuePR(key: string) {
  const { pr, prId } = await readyPr(key, `alice/${key.toLowerCase()}-build`);
  const issue = addIssue(h!, `${key}0`, { assigneeAgentId: OPERATOR_AGENT });
  const operator = () => { const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, issue.id); return c; };
  const args = { prId, repository: 'widgets', reason: 'run one Build policy' };
  const queue = (over: Record<string, unknown> = {}) => run('ado_pr_policy_queue_apply', { ...args, ...over }, operator());
  const before = fake.calls.length;
  const patches = () => fake.calls.slice(before).filter((call) => call.method === 'PATCH' && /policy\/evaluations\//.test(call.path)).map((call) => call.path.split('/').at(-1));
  return { pr, prId, args, queue, patches };
}

ok('exact Build mapping lists non-applicable rows across pages; a human-approved selection queues only that evaluation', async () => {
  setMode({ mode: 'board' });
  const { pr, prId, args, queue, patches } = await buildQueuePR('ENG-452');
  const firstPage = [buildPolicy(41, 101), buildPolicy(42, 102, 'notApplicable'), buildPolicy(45, 105, 'NOTAPPLICABLE')];
  const lastPage = [buildPolicy(43, 101, 'rejected'), buildPolicy(44, 104, 'queued', false)];
  const reviewer = { evaluationId: 'reviewers', status: 'queued', configuration: { id: 45, type: { displayName: 'Minimum number of reviewers' } } };
  fake.extra = (method, path, query) => {
    if (method !== 'GET' || !path.endsWith('/policy/evaluations') || !query.get('artifactId')?.endsWith(`/${prId}`)) return;
    assert.equal(query.get('includeNotApplicable'), 'true');
    assert.equal(query.get('$top'), '100');
    return query.get('$skip') === '100' ? { status: 200, body: { value: [...lastPage, reviewer] } }
      : { status: 200, body: { value: [...firstPage, ...Array.from({ length: 98 }, (_, i) => ({ ...reviewer, evaluationId: `reviewer-${i}` }))] } };
  };
  try {
    const calls = fake.calls.length;
    const mapped = await run('ado_pr_build_evaluations_list', { prId, repository: args.repository }, ctx(AUTHOR_AGENT));
    assert.equal(mapped.error, undefined, JSON.stringify(mapped));
    assert.deepEqual(data(mapped).evaluations, [...firstPage, ...lastPage].map((row) => ({ evaluationId: row.evaluationId, configurationId: row.configuration.id,
      buildDefinitionId: row.configuration.settings.buildDefinitionId, revision: 1, enabled: row.configuration.isEnabled, state: row.status.toLowerCase() === 'notapplicable' ? 'notApplicable' : row.status })));
    assert.equal(data(mapped).headCommit, pr.lastMergeSourceCommit.commitId);
    assert.ok(fake.calls.slice(calls).every((call) => call.method === 'GET'));
    assert.equal((await queue()).error, 'not_ready');
    const proposal = await queue({ configurationId: 43 });
    assert.equal(data(proposal).status, 'awaiting_confirmation', JSON.stringify(proposal));
    const { actionId, interactionId } = data(proposal);
    const card = h!.interactions.get(interactionId)!;
    assert.match(card.prompt, /configuration 43 \(build definition 101\)/);
    assert.ok(card.prompt.includes(`widgets !${prId} at ${pr.lastMergeSourceCommit.commitId}`));
    const facts = data(await run('ado_pr_approval_get', { actionId }, ctx(CEO))).queue;
    assert.equal(facts.configurationId, 43); assert.equal(facts.buildDefinitionId, 101); assert.equal(facts.evaluationId, 'build-43');
    assert.equal(data(await queue({ actionId })).status, 'awaiting_confirmation');
    assert.deepEqual(patches(), []);
    card.status = 'resolved'; card.outcome = 'accepted'; card.resolvedByUserId = 'board-user';
    const applied = await queue({ actionId, configurationId: 41, prId: prId + 1 });
    assert.equal(data(applied).status, 'applied', JSON.stringify(applied));
    assert.deepEqual(patches(), ['build-43']);
  } finally { fake.extra = null; }
});

ok('malformed later policy row refuses an approved Build apply before any write', async () => {
  setMode({ mode: 'board' });
  const { prId, queue, patches } = await buildQueuePR('ENG-455');
  fake.evaluations.set(prId, [buildPolicy(41, 101)]);
  const proposal = data(await queue({ configurationId: 41 }));
  assert.equal(proposal.status, 'awaiting_confirmation');
  const card = h!.interactions.get(proposal.interactionId)!;
  card.status = 'resolved'; card.outcome = 'accepted'; card.resolvedByUserId = 'board-user';
  const firstPage = [buildPolicy(41, 101), ...Array.from({ length: 99 }, (_, i) => buildPolicy(100 + i, 101))];
  fake.policyEvaluationPages = new Map([[prId, [...firstPage, { evaluationId: 'malformed', status: 'queued', configuration: { type: {} } }]]]);
  try {
    assert.equal((await queue({ actionId: proposal.actionId })).error, 'ado_bad_request');
    assert.deepEqual(patches(), []);
    await h!.pg.execute(`UPDATE ${NS}.action SET status='failed' WHERE id=$1`, [proposal.actionId]);
  } finally { fake.policyEvaluationPages = null; }
});

ok('later policy pages require valid evaluation IDs before Board or human Build PATCH', async () => {
  setMode({ mode: 'board' });
  const { prId, queue, patches } = await buildQueuePR('ENG-455-ids');
  const cfg = await svc.cfg(COMPANY);
  const project = cfg.projects[0]!;
  const statusType = { id: 'cbdc66da-9728-4af8-aada-9a5a32e4a226', displayName: 'Status' };
  const boardPage = [
    { evaluationId: 'E0', status: 'queued', configuration: { isEnabled: true, type: statusType } },
    ...Array.from({ length: 99 }, (_, i) => ({ evaluationId: `other-${i}`, status: 'queued', configuration: { isEnabled: true, type: statusType } })),
  ];
  const validLaterRow = { evaluationId: 'E1', status: 'queued', configuration: { isEnabled: true, type: statusType } };
  const badRows = [
    { evaluationId: undefined, status: 'queued', configuration: { isEnabled: true, type: statusType } },
    { evaluationId: 'bad/id', status: 'queued', configuration: { isEnabled: true, type: statusType } },
    { evaluationId: 'valid-id', status: 'queued', configuration: { isEnabled: true, type: {} } },
  ];
  const evaluationPatches = () => fake.calls.filter((c) => c.method === 'PATCH' && /policy\/evaluations\//.test(c.path));
  const mockPages = (laterRow: object) => {
    fake.extra = (method, path, query) => {
      if (method !== 'GET' || !path.endsWith('/policy/evaluations') || !query.get('artifactId')?.endsWith(`/${prId}`)) return;
      assert.equal(query.get('includeNotApplicable'), 'true');
      assert.equal(query.get('$top'), '100');
      if (query.get('$skip') === '100') return { status: 200, body: { value: [laterRow] } };
      if (query.get('$skip') === '0') return { status: 200, body: { value: boardPage } };
      return;
    };
  };
  mockPages(validLaterRow);
  try {
    const readsBefore = fake.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/policy/evaluations')).length;
    const writesBefore = evaluationPatches().length;
    assert.deepEqual(await requeueBoardPolicyEvaluation(svc, COMPANY, cfg, project.name, project.projectId, prId, 'E0'), [
      { evaluationId: 'E0', before: 'queued', after: 'queued' },
    ]);
    assert.equal(fake.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/policy/evaluations')).length - readsBefore, 2, 'both pages were read');
    assert.equal(evaluationPatches().length - writesBefore, 1);
    assert.equal(evaluationPatches().at(-1)?.path.split('/').at(-1), 'E0');
  } finally { fake.extra = null; }

  for (const bad of badRows) {
    mockPages(bad);
    try {
      const readsBefore = fake.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/policy/evaluations')).length;
      const writesBefore = evaluationPatches().length;
      assert.deepEqual(await requeueBoardPolicyEvaluation(svc, COMPANY, cfg, project.name, project.projectId, prId, 'E0'), []);
      assert.equal(fake.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/policy/evaluations')).length - readsBefore, 2, 'malformed later page was read');
      assert.equal(evaluationPatches().length, writesBefore, 'no evaluation was PATCHed');
    } finally { fake.extra = null; }
  }

  mockPages({ evaluationId: 'OTHER-0', status: 'queued', configuration: { isEnabled: true, type: statusType } });
  try {
    const writesBefore = evaluationPatches().length;
    assert.deepEqual(await requeueBoardPolicyEvaluation(svc, COMPANY, cfg, project.name, project.projectId, prId, 'E0'), [], 'unrelated case-insensitive duplicate on later evaluation page');
    assert.equal(evaluationPatches().length, writesBefore, 'unrelated duplicate refuses before PATCH');
  } finally { fake.extra = null; }

  const page = [buildPolicy(41, 101), ...Array.from({ length: 99 }, (_, i) => buildPolicy(100 + i, 101))];
  for (const bad of badRows) {
    fake.evaluations.set(prId, [buildPolicy(41, 101)]);
    const proposal = data(await queue({ configurationId: 41 }));
    const card = h!.interactions.get(proposal.interactionId)!;
    decide(card, { resolvedByUserId: 'board-user' });
    fake.extra = (method, path, query) => method === 'GET' && path.endsWith('/policy/evaluations') && query.get('artifactId')?.endsWith(`/${prId}`) && query.get('$skip') === '100'
      ? { status: 200, body: { value: [bad] } }
      : method === 'GET' && path.endsWith('/policy/evaluations') && query.get('artifactId')?.endsWith(`/${prId}`) && query.get('$skip') === '0'
        ? { status: 200, body: { value: page } } : undefined;
    try {
      const before = patches().length;
      assert.equal((await queue({ actionId: proposal.actionId })).error, 'ado_bad_request');
      assert.equal(patches().length, before);
      await h!.pg.execute(`UPDATE ${NS}.action SET status='failed' WHERE id=$1`, [proposal.actionId]);
    } finally { fake.extra = null; }
  }
});

ok('advertised continuation refuses Board and the final human-approved Build pre-send before PATCH', async () => {
  setMode({ mode: 'board' });
  const { prId } = await readyPr(nextKey(), 'alice/continuation-board');
  const cfg = await svc.cfg(COMPANY);
  const project = cfg.projects[0]!;
  const statusType = { id: 'cbdc66da-9728-4af8-aada-9a5a32e4a226', displayName: 'Status' };
  const writes = () => fake.calls.filter((c) => c.method === 'PATCH' && /policy\/evaluations\//.test(c.path)).length;
  let boardReads = 0;
  fake.extra = (method, path, query) => {
    if (method !== 'GET' || !path.endsWith('/policy/evaluations') || !query.get('artifactId')?.endsWith(`/${prId}`)) return;
    boardReads++;
    return query.get('$skip') === '0'
      ? { status: 200, body: { value: [{ evaluationId: 'E0', status: 'queued', configuration: { isEnabled: true, type: statusType } }] }, headers: { 'X-MS-ContinuationToken': 'unread-board-page' } }
      : { status: 200, body: { value: [{ evaluationId: 'e0', status: 'queued', configuration: { isEnabled: true, type: statusType } }] } };
  };
  try {
    await assert.rejects(svc.api(COMPANY, cfg, 'author').allPolicyEvaluations(project.projectId, prId), /advertised continuation-token pagination/);
    assert.equal(boardReads, 1, 'the reader explicitly refuses continuation without reading the later page');
    boardReads = 0;
    const before = writes();
    assert.deepEqual(await requeueBoardPolicyEvaluation(svc, COMPANY, cfg, project.name, project.projectId, prId, 'E0'), []);
    assert.equal(boardReads, 1, 'Board explicitly refuses the advertised continuation without reading the dangerous later duplicate');
    assert.equal(writes(), before, 'Board performs no PATCH');
  } finally { fake.extra = null; }

  const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
  decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user' });
  let buildReads = 0;
  let finalPreSendReceivedIncompletePage = false;
  fake.extra = (method, path, query) => {
    if (method !== 'GET' || !path.endsWith('/policy/evaluations') || !query.get('artifactId')?.endsWith(`/${p.prId}`)) return;
    buildReads++;
    if (buildReads === 1) return { status: 200, body: { value: [buildPolicy(41, 101)] } };
    if (buildReads === 2) {
      finalPreSendReceivedIncompletePage = true;
      return { status: 200, body: { value: [buildPolicy(41, 101)] }, headers: { 'X-MS-ContinuationToken': 'unread-build-page' } };
    }
    return { status: 200, body: { value: [{ ...buildPolicy(42, 102), evaluationId: 'build-41' }] } };
  };
  try {
    const before = p.patches().length;
    assert.equal((await p.queue({ actionId: p.actionId })).error, 'ado_bad_request');
    assert.equal(buildReads, 2, 'proposal replay check is clean; final pre-send stops on its advertised continuation');
    assert.equal(finalPreSendReceivedIncompletePage, true, 'the final pre-send received the short page with explicit continuation');
    assert.equal(p.patches().length, before, 'the exact human-approved Build target is not PATCHed');
  } finally { fake.extra = null; }
});

ok('Build final pre-send refuses malformed and case-insensitive duplicate later pages before PATCH', async () => {
  for (const laterRow of [
    { evaluationId: 'bad/id', status: 'queued', configuration: { isEnabled: true, type: { displayName: 'Build' } } },
    { ...buildPolicy(42, 102), evaluationId: 'BUILD-41' },
  ]) {
    const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
    decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user' });
    const firstPage = [buildPolicy(41, 101), ...Array.from({ length: 99 }, (_, i) => buildPolicy(100 + i, 101))];
    let listReads = 0;
    fake.extra = (method, path, query) => {
      if (method !== 'GET' || !path.endsWith('/policy/evaluations') || !query.get('artifactId')?.endsWith(`/${p.prId}`)) return;
      listReads++;
      if (listReads === 1 || listReads === 3) return { status: 200, body: { value: firstPage } };
      if (listReads === 2) return { status: 200, body: { value: [{ evaluationId: 'later-valid', status: 'queued', configuration: { id: 900, isEnabled: true, settings: { buildDefinitionId: 900 }, type: { displayName: 'Build' } } }] } };
      return { status: 200, body: { value: [laterRow] } };
    };
    try {
      const before = p.patches().length;
      assert.equal((await p.queue({ actionId: p.actionId })).error, 'ado_bad_request');
      assert.equal(listReads, 4, 'one complete recheck followed by a complete final pre-send enumeration');
      assert.equal(p.patches().length, before, 'malformed or case-insensitive duplicate later row prevents the approved write');
    } finally { fake.extra = null; }
  }
});

ok('exact Build repeats reuse the pending proposal and respect rejection across repository aliases and evaluation states', async () => {
  setMode({ mode: 'board' });
  const { pr, prId, queue, patches } = await buildQueuePR('ENG-456');
  const repositories = ['widgets', 'WIDGETS', pr.repository.id];
  fake.evaluations.set(prId, [buildPolicy(41, 101)]);
  const first = data(await queue({ configurationId: 41 }));
  assert.equal(first.status, 'awaiting_confirmation');

  fake.evaluations.set(prId, [buildPolicy(41, 101, 'running')]);
  for (const repository of repositories) assert.equal(data(await queue({ repository }))?.actionId, first.actionId, repository);
  const card = h!.interactions.get(first.interactionId)!;
  card.status = 'resolved'; card.outcome = 'rejected'; card.resolvedByUserId = 'board-user';
  assert.equal((await queue({ actionId: first.actionId })).error, 'action_rejected');
  for (const repository of repositories) assert.equal((await queue({ repository, configurationId: 41 })).error, 'recently_rejected', repository);
  fake.evaluations.set(prId, [buildPolicy(41, 101, 'running'), buildPolicy(42, 101)]);
  const distinct = data(await queue({ repository: pr.repository.id, configurationId: 42 }));
  assert.equal(distinct.status, 'awaiting_confirmation');
  assert.notEqual(distinct.actionId, first.actionId);
  assert.deepEqual(patches(), []);
});

ok('exact Build queue refuses malformed, missing, disabled, non-applicable, and ambiguous targets', async () => {
  setMode(approval());
  const { prId, queue, patches } = await buildQueuePR('ENG-453');
  const target = buildPolicy(41, 101);
  for (const configurationId of [0, 1.5, '41', null]) assert.equal((await queue({ configurationId })).error, 'bad_request');
  for (const [rows, expected] of [
    [[buildPolicy(42, 101)], 'not_ready'], [[buildPolicy(41, 101, 'queued', false)], 'not_ready'], [[buildPolicy(41, 101, 'notApplicable')], 'not_ready'], [[buildPolicy(41, 101, 'NOTAPPLICABLE')], 'not_ready'],
    [[buildPolicy(41, 0)], 'not_ready'], [[buildPolicy(41, 101, 'unrecognized')], 'not_ready'],
    [[target, buildPolicy(41, 102, 'notApplicable', true, 'duplicate-config')], 'not_ready'],
    [[target, buildPolicy(42, 102, 'queued', true, target.evaluationId)], 'ado_bad_request'],
  ] as const) {
    fake.evaluations.set(prId, [...rows]);
    const cards = h!.interactions.size;
    assert.equal((await queue({ configurationId: 41 })).error, expected, JSON.stringify(rows));
    assert.equal(h!.interactions.size, cards, 'invalid selected retry creates no card');
  }
  assert.deepEqual(patches(), []);
});

ok('exact Build replay treats a status-only case change as the same selected target', async () => {
  const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
  decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user' });
  fake.evaluations.get(p.prId)![0]!.status = 'QUEUED';
  const applied = await p.queue({ actionId: p.actionId });
  assert.equal(data(applied).status, 'applied', JSON.stringify(applied));
  assert.deepEqual(p.patches(), ['build-41']);
});

ok('exact Build replay refuses head, repository and selected-target drift, including drift after recheck', async () => {
  setMode(approval());
  const { pr, prId, queue, patches } = await buildQueuePR('ENG-454');
  const target = buildPolicy(41, 101);
  const originalHead = pr.lastMergeSourceCommit;
  const originalRepoId = pr.repository.id;
  const propose = async () => {
    pr.lastMergeSourceCommit = originalHead; pr.repository.id = originalRepoId;
    fake.evaluations.set(prId, [target, buildPolicy(42, 102)]);
    const proposed = await queue({ configurationId: 41 });
    assert.equal(data(proposed).status, 'awaiting_confirmation', JSON.stringify(proposed));
    const { actionId } = data(proposed);
    const row = (await h!.pg.query<{ interaction_id: string }>(`SELECT interaction_id FROM ${NS}.action WHERE id=$1`, [actionId]))[0]!;
    const card = h!.interactions.get(row.interaction_id)!; card.status = 'resolved'; card.outcome = 'accepted'; card.resolvedByUserId = 'board-user';
    return actionId;
  };
  for (const drift of [() => { pr.lastMergeSourceCommit = { commitId: 'b'.repeat(40) }; }, () => { pr.repository.id = 'other-id'; },
    () => fake.evaluations.set(prId, []), () => fake.evaluations.set(prId, [buildPolicy(41, 101, 'queued', false)]),
    () => fake.evaluations.set(prId, [buildPolicy(41, 101, 'notApplicable')]), () => fake.evaluations.set(prId, [buildPolicy(41, 101, 'running')]),
    () => fake.evaluations.set(prId, [buildPolicy(41, 102)]),
    () => fake.evaluations.set(prId, [buildPolicy(41, 101, 'queued', true, 'replacement')])]) {
    const actionId = await propose();
    drift();
    assert.equal((await queue({ actionId })).error, 'state_changed');
  }
  const actionId = await propose();
  let reads = 0;
  fake.extra = (method, path) => {
    if (method === 'GET' && path.endsWith('/policy/evaluations') && ++reads === 2) fake.evaluations.set(prId, [buildPolicy(41, 102)]);
    return undefined;
  };
  try { assert.equal((await queue({ actionId })).error, 'state_changed'); }
  finally { fake.extra = null; }
  assert.deepEqual(patches(), []);
});

ok('Board requeue refuses a selected Build evaluation before any provider write and keeps non-Build requeue behavior', async () => {
  const { prId } = await readyPr(nextKey(), 'alice/board-requeue-control');
  const cfg = await svc.cfg(COMPANY);
  const project = cfg.projects[0]!;
  const writes = () => fake.calls.filter((c) => c.method === 'PATCH' && /policy\/evaluations\//.test(c.path)).length;
  const before = writes();
  await assert.rejects(requeueBoardPolicyEvaluation(svc, COMPANY, cfg, project.name, project.projectId, prId, 'e0'), /exact-target approval tool/);
  assert.equal(writes(), before, 'a Build evaluation is refused before PATCH');

  const refused = async (rows: any[], label: string) => {
    fake.evaluations.set(prId, rows);
    assert.deepEqual(await requeueBoardPolicyEvaluation(svc, COMPANY, cfg, project.name, project.projectId, prId, 'e0'), [], label);
    assert.equal(writes(), before, `${label}: no provider write`);
  };
  const status = { id: 'cbdc66da-9728-4af8-aada-9a5a32e4a226', displayName: 'Status' };
  await refused([{ evaluationId: 'e0', status: 'queued', configuration: { type: { displayName: 'Mystery policy' } } }], 'unknown nonblank policy type');
  await refused([{ evaluationId: 'e0', status: 'queued', configuration: { type: { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', displayName: 'Status' } } }], 'unknown type ID');
  await refused([{ evaluationId: 'e0', status: 'queued', configuration: { type: {} } }], 'unknown policy type');
  await refused([{ evaluationId: 'e0', status: 'queued', configuration: { type: { id: status.id, displayName: 'Status', name: 'Build' } } }], 'contradictory optional provider type name');
  await refused([{ evaluationId: 'e0', status: 'queued', configuration: {} }], 'missing policy type');
  await refused([{ evaluationId: 'e0', status: 'queued', configuration: { isEnabled: false, type: status } }, { evaluationId: 'e0', status: 'queued', configuration: { isEnabled: true, type: status } }], 'disabled conflicting evaluation ID');
  fake.evaluations.set(prId, [{ evaluationId: 'e0', status: 'queued', configuration: { type: { id: status.id, displayName: 'Build' } } }] as never);
  await assert.rejects(requeueBoardPolicyEvaluation(svc, COMPANY, cfg, project.name, project.projectId, prId, 'e0'), /exact-target approval tool/);
  assert.equal(writes(), before, 'a Build display name with a different ID is refused before PATCH');
  await refused([
    { evaluationId: 'e0', status: 'queued', configuration: { type: status } },
    { evaluationId: 'e0', status: 'queued', configuration: { type: { id: '0609b952-1397-4640-95ec-e00a01b2c241', displayName: 'Build' } } },
  ], 'conflicting policy identity');
  await refused([
    { evaluationId: 'e0', status: 'queued', configuration: { type: status } },
    { evaluationId: 'e0', status: 'queued', configuration: { type: status } },
  ], 'ambiguous matching evaluation');

  fake.evaluations.set(prId, [{ evaluationId: 'E0', status: 'queued', configuration: { isBlocking: true, isEnabled: true, type: status } }] as never);
  const out = await requeueBoardPolicyEvaluation(svc, COMPANY, cfg, project.name, project.projectId, prId, 'e0');
  assert.deepEqual(out, [{ evaluationId: 'E0', before: 'queued', after: 'queued' }]);
  assert.equal(writes(), before + 1, 'a uniquely identified non-Build evaluation retains the Board action behavior');

  fake.extra = (method, path) => method === 'PATCH' && /policy\/evaluations\//.test(path)
    ? { status: 200, body: {} } : undefined;
  try {
    const unknown = await requeueBoardPolicyEvaluation(svc, COMPANY, cfg, project.name, project.projectId, prId, 'E0');
    assert.deepEqual(unknown, [{ evaluationId: 'E0', before: 'queued', after: null, outcome: 'unknown' }]);
    assert.equal(writes(), before + 2, 'one attempted PATCH and no fallback or retry');
  } finally { fake.extra = null; }

  fake.extra = (method, path, query) => {
    if (method !== 'GET' || !path.endsWith('/policy/evaluations') || !query.get('artifactId')?.endsWith(`/${prId}`)) return;
    assert.equal(query.get('includeNotApplicable'), 'true');
    assert.equal(query.get('$top'), '100');
    return query.get('$skip') === '100'
      ? { status: 200, body: { value: [{ evaluationId: 'E0', status: 'queued', configuration: { type: status } }] } }
      : { status: 200, body: { value: [{ evaluationId: 'e0', status: 'queued', configuration: { type: status } }, ...Array.from({ length: 99 }, (_, i) => ({ evaluationId: `other-${i}`, status: 'queued', configuration: { type: status } }))] } };
  };
  try {
    assert.deepEqual(await requeueBoardPolicyEvaluation(svc, COMPANY, cfg, project.name, project.projectId, prId, 'e0'), [], 'same-ID duplicate on later evaluation page');
    assert.equal(writes(), before + 2, 'only the prior verified and unreadable attempts wrote; duplicate page does not PATCH');
  } finally { fake.extra = null; }
});

// ALR-1192: a Build policy queue is accepted by a verified person on its exact target, in every approval mode (ALR-1213).
const rowOf = async (actionId: string) => (await h!.pg.query<{ status: string; gate_mode: string; result: Record<string, any> | null; interaction_id: string | null }>(`SELECT status,gate_mode,result,interaction_id FROM ${NS}.action WHERE id=$1`, [actionId]))[0]!;
const cardOf = async (actionId: string) => h!.interactions.get((await rowOf(actionId)).interaction_id!)!;
const decide = (card: object, over: object) => Object.assign(card, { status: 'resolved', outcome: 'accepted', ...over });
/** A Build proposal with its exact target (configuration 41, build definition 101) and its human card, not yet answered. */
async function buildProposal(key: string, mode: Record<string, unknown>) {
  setMode(mode);
  const built = await buildQueuePR(key);
  fake.evaluations.set(built.prId, [buildPolicy(41, 101)]);
  const proposed = data(await built.queue({ configurationId: 41 }));
  assert.equal(proposed.status, 'awaiting_confirmation', JSON.stringify(proposed));
  // Even with approver mode and pipelineRunsByApprovers on, a Build proposal is stored as a board row: a person decides it.
  assert.equal((await rowOf(proposed.actionId)).gate_mode, 'board');
  return { ...built, actionId: proposed.actionId as string };
}
const PERSON_MODES = [{ mode: 'board' }, { mode: 'approvers', pipelineRunsByApprovers: true }] as const;
let keyNo = 600;
const nextKey = () => `ENG-${keyNo++}`;

ok('legacy Build action saved without its selection never infers or queues a target, even with one live evaluation and an accepted card', async () => {
  setMode(approval());
  // The saved row as an earlier version stored it: the arguments carry no configuration, definition or evaluation. One pull request per case.
  const legacy = async () => {
    const built = await buildQueuePR(nextKey());
    fake.evaluations.set(built.prId, [buildPolicy(41, 101)]);
    const { actionId } = data(await built.queue({ configurationId: 41 }));
    await h!.pg.execute(`UPDATE ${NS}.action SET args_redacted = args_redacted - 'configurationId' - 'buildDefinitionId' - 'evaluationId' WHERE id=$1`, [actionId]);
    return { ...built, actionId: actionId as string };
  };
  // Replay with no answer on the card: refused as legacy, never inferred from the single live evaluation.
  const replayed = await legacy();
  assert.equal((await replayed.queue({ actionId: replayed.actionId })).error, 'legacy_build_action');
  assert.equal((await rowOf(replayed.actionId)).status, 'failed');
  // Background settle, after a person accepted the card: refused the same way.
  const accepted = await legacy();
  decide(await cardOf(accepted.actionId), { resolvedByUserId: 'board-user' });
  await settleApprovedActions(svc, run);
  assert.equal((await rowOf(accepted.actionId)).status, 'failed', 'background settle refuses it too');
  assert.equal((await rowOf(accepted.actionId)).result?.error, 'legacy_build_action');
  assert.equal((await accepted.queue({ actionId: accepted.actionId })).error, 'action_failed');
  assert.deepEqual([...replayed.patches(), ...accepted.patches()], [], 'no evaluation was queued');
});

for (const mode of PERSON_MODES) {
  const label = `${mode.mode}${'pipelineRunsByApprovers' in mode ? '+pipelineRunsByApprovers' : ''}`;
  ok(`Build acceptance (${label}): a person's accepted card with an exact target queues it once, on replay and on background settle`, async () => {
    const p = await buildProposal(nextKey(), approval(mode as Record<string, unknown>));
    assert.equal((await run('ado_pr_approval_post', { actionId: p.actionId, decision: 'approve' }, ctx(CEO))).error, 'not_an_approver_action', 'no approver agent decides it');
    decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user' });
    assert.equal(await settleApprovedActions(svc, run), 1);
    assert.equal((await rowOf(p.actionId)).status, 'applied');
    assert.deepEqual(p.patches(), ['build-41'], 'the exact target, once');
    assert.equal(data(await p.queue({ actionId: p.actionId })).status, 'applied', 'an applied action reads back idempotently');
    assert.deepEqual(p.patches(), ['build-41']);
  });

  ok(`Build acceptance (${label}): missing or unverifiable human provenance refuses with zero provider writes, on replay and on background settle`, async () => {
    const replayCase = await buildProposal(nextKey(), approval(mode as Record<string, unknown>));
    decide(await cardOf(replayCase.actionId), { resolvedByUserId: null });
    assert.equal((await replayCase.queue({ actionId: replayCase.actionId })).error, 'unverified_human_approval');
    const settleCase = await buildProposal(nextKey(), approval(mode as Record<string, unknown>));
    decide(await cardOf(settleCase.actionId), { resolvedByUserId: undefined });
    assert.equal(await settleApprovedActions(svc, run), 1);
    assert.equal((await rowOf(settleCase.actionId)).status, 'failed');
    assert.equal((await rowOf(settleCase.actionId)).result?.error, 'unverified_human_approval');
    assert.deepEqual([...replayCase.patches(), ...settleCase.patches()], [], 'no provider write');
  });

  ok(`Build acceptance (${label}): an acceptance recorded for the proposing agent, even beside a person, refuses with zero provider writes`, async () => {
    const p = await buildProposal(nextKey(), approval(mode as Record<string, unknown>));
    decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user', resolvedByAgentId: OPERATOR_AGENT });
    assert.equal((await p.queue({ actionId: p.actionId })).error, 'action_resolved_by_agent');
    const q = await buildProposal(nextKey(), approval(mode as Record<string, unknown>));
    decide(await cardOf(q.actionId), { resolvedByUserId: null, resolvedByAgentId: OPERATOR_AGENT });
    assert.equal(await settleApprovedActions(svc, run), 1);
    assert.equal((await rowOf(q.actionId)).status, 'failed');
    assert.deepEqual([...p.patches(), ...q.patches()], []);
  });
}

ok('Build acceptance: an unreadable 2xx PATCH reply is unknown and is never retried', async () => {
  const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
  decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user' });
  fake.extra = (method, path) => method === 'PATCH' && /policy\/evaluations\//.test(path) ? { status: 200, body: {} } : undefined;
  try {
    const result = await unknownOutcome(p.queue({ actionId: p.actionId }));
    assert.equal(result.error, 'outcome_unknown', JSON.stringify(result));
    assert.equal(data(result).outcome, 'unknown');
    assert.equal(data(result).status, 'failed');
    assert.deepEqual(p.patches(), ['build-41'], 'one attempt, with no retry');
  } finally { fake.extra = null; }
});

ok('Build background settle: a verified human acceptance with unreadable 2xx reply records uncertainty and posts the outcome-unknown notice', async () => {
  const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
  const card = await cardOf(p.actionId);
  decide(card, { resolvedByUserId: 'board-user' });
  fake.bodyReadFailures = 1;
  try {
    assert.equal(await settleApprovedActions(svc, run), 1);
    const terminal = await rowOf(p.actionId);
    assert.equal(terminal.status, 'failed');
    assert.equal(terminal.result?.error, 'outcome_unknown');
    assert.deepEqual(p.patches(), ['build-41'], 'the approved exact target was written once');
    const issueId = (await h!.pg.query<{ issue_id: string }>(`SELECT issue_id FROM ${NS}.action WHERE id=$1`, [p.actionId]))[0]!.issue_id;
    const issue = h!.issues.get(issueId)!;
    const notice = issue.comments.at(-1) ?? '';
    assert.match(notice, /approved Azure DevOps action has an unknown outcome/i);
    assert.doesNotMatch(notice, /could not be applied/i);
  } finally { fake.bodyReadFailures = 0; }
});

ok('Build acceptance: a mixed-case recognized PATCH status is returned canonically', async () => {
  const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
  decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user' });
  fake.extra = (method, path) => method === 'PATCH' && /policy\/evaluations\//.test(path) ? { status: 200, body: { status: 'APPROVED' } } : undefined;
  try {
    const result = await p.queue({ actionId: p.actionId });
    assert.equal(data(result).evaluations[0].after, 'approved');
    assert.deepEqual(p.patches(), ['build-41']);
  } finally { fake.extra = null; }
});

ok('Build acceptance: empty, invalid JSON and nonstring PATCH statuses are unknown and never retried', async () => {
  for (const response of [{ status: 204 }, { status: 200, body: 'not-json' }, { status: 200, body: { status: 42 } }]) {
    const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
    decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user' });
    fake.extra = (method, path) => method === 'PATCH' && /policy\/evaluations\//.test(path) ? response : undefined;
    try {
      assert.equal((await unknownOutcome(p.queue({ actionId: p.actionId }))).error, 'outcome_unknown');
      assert.deepEqual(p.patches(), ['build-41'], 'one attempt and no retry');
      assert.equal((await rowOf(p.actionId)).result?.error, 'outcome_unknown');
      assert.equal((await unknownOutcome(p.queue({ actionId: p.actionId }))).error, 'outcome_unknown');
      assert.deepEqual(p.patches(), ['build-41'], 'replay writes nothing');
    } finally { fake.extra = null; }
  }
});

ok('Build background settle: a nonblank unrecognized PATCH status is uncertain, terminal, and never retried', async () => {
  const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
  decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user' });
  fake.extra = (method, path) => method === 'PATCH' && /policy\/evaluations\//.test(path) ? { status: 200, body: { status: 'mystery' } } : undefined;
  try {
    assert.equal(await settleApprovedActions(svc, run), 1);
    const terminal = await rowOf(p.actionId);
    assert.equal(terminal.status, 'failed');
    assert.equal(terminal.result?.error, 'outcome_unknown');
    assert.deepEqual(p.patches(), ['build-41'], 'one PATCH and no fallback or retry');
    const issueId = (await h!.pg.query<{ issue_id: string }>(`SELECT issue_id FROM ${NS}.action WHERE id=$1`, [p.actionId]))[0]!.issue_id;
    const notice = h!.issues.get(issueId)!.comments.at(-1) ?? '';
    assert.match(notice, /approved Azure DevOps action has an unknown outcome/i);
    assert.doesNotMatch(notice, /applied|not applied|could not be applied/i);
    assert.equal((await unknownOutcome(p.queue({ actionId: p.actionId }))).error, 'outcome_unknown');
    assert.deepEqual(p.patches(), ['build-41'], 'terminal replay writes nothing');
    const fresh = data(await p.queue({ configurationId: 41 }));
    assert.equal(fresh.status, 'awaiting_confirmation');
    assert.equal(p.patches().length, 1, 'fresh proposal writes nothing before approval');
    assert.match((await cardOf(fresh.actionId)).prompt, /earlier attempt was interrupted and its outcome is unknown/i);
  } finally { fake.extra = null; }
});

ok('Build acceptance: a 2xx PATCH whose body read drops the connection is unknown, one attempt, no fallback', async () => {
  const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
  decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user' });
  fake.bodyReadFailures = 1;
  try {
    const result = await unknownOutcome(p.queue({ actionId: p.actionId }));
    assert.equal(result.error, 'outcome_unknown', JSON.stringify(result));
    assert.equal(data(result).outcome, 'unknown');
    assert.deepEqual(p.patches(), ['build-41'], 'one attempt, no fallback on body read failure');
    const terminal = await rowOf(p.actionId);
    assert.equal(terminal.status, 'failed');
    assert.equal(terminal.result?.error, 'outcome_unknown');
    assert.equal((await unknownOutcome(p.queue({ actionId: p.actionId }))).error, 'outcome_unknown', 'terminal replay preserves uncertainty');
    assert.deepEqual(p.patches(), ['build-41'], 'terminal replay sends no additional write');

    const fresh = data(await p.queue({ configurationId: 41 }));
    assert.notEqual(fresh.actionId, p.actionId, 'a new proposal is a fresh action');
    assert.equal(fresh.status, 'awaiting_confirmation');
    assert.equal(p.patches().length, 1, 'a fresh proposal writes nothing before approval');
    const freshCard = await cardOf(fresh.actionId);
    assert.match(freshCard.prompt, /earlier attempt was interrupted and its outcome is unknown/i, 'the new human card preserves the earlier-attempt warning');
  } finally { fake.bodyReadFailures = 0; }
});

ok('Build acceptance: a previously pending Build action that an agent already approved (exact target) is refused on auto-settle with zero provider writes', async () => {
  const p = await buildProposal(nextKey(), approval({ pipelineRunsByApprovers: true }));
  // The row as the earlier version left it: approver mode, approved by an agent, and the card then answered by a person.
  await h!.pg.execute(`UPDATE ${NS}.action SET gate_mode='approvers', status='approved', approved_by_agent_id=$2, approved_at=now() WHERE id=$1`, [p.actionId, CEO]);
  decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user' });
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal((await rowOf(p.actionId)).status, 'failed');
  assert.equal((await rowOf(p.actionId)).result?.error, 'build_needs_person');
  assert.deepEqual(p.patches(), []);
});

ok('Build acceptance: a previously pending Build action still awaiting an approver is refused, and no approver can decide it', async () => {
  const p = await buildProposal(nextKey(), approval({ pipelineRunsByApprovers: true }));
  await h!.pg.execute(`UPDATE ${NS}.action SET gate_mode='approvers', status='awaiting_approval', approval_deadline_at=now() + interval '1 hour' WHERE id=$1`, [p.actionId]);
  assert.equal((await run('ado_pr_approval_post', { actionId: p.actionId, decision: 'approve' }, ctx(CEO))).error, 'not_an_approver_action');
  assert.equal((await p.queue({ actionId: p.actionId })).error, 'build_needs_person');
  assert.equal((await rowOf(p.actionId)).status, 'failed');
  assert.deepEqual(p.patches(), []);
});

ok('Build acceptance: a legacy row an earlier version already marked as applying is an unknown outcome, never a refusal that invites a second queue', async () => {
  const p = await buildProposal(nextKey(), approval({ pipelineRunsByApprovers: true }));
  await h!.pg.execute(`UPDATE ${NS}.action SET gate_mode='approvers', status='approved', approved_by_agent_id=$2, approved_at=now() WHERE id=$1`, [p.actionId, CEO]);
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id, effect_key, at) VALUES ($1, $2, $3)`, [COMPANY, `apply:${p.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  assert.equal((await unknownOutcome(p.queue({ actionId: p.actionId }))).error, 'outcome_unknown');
  assert.equal((await rowOf(p.actionId)).status, 'failed');
  assert.deepEqual(p.patches(), []);
});

// ALR-1192: exact legacy approved Board action, accepted card without host-recorded human provenance.
// Marker ages are relative to the test host clock so both sides of the 15-minute window are deterministic.
ok('Build legacy Board apply marker older than 15 minutes: direct replay and background settlement end as unknown without writing', async () => {
  setMode(approval({ mode: 'board' }));
  const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
  await h!.pg.execute(`UPDATE ${NS}.action SET status='approved', approved_at=$2 WHERE id=$1`, [p.actionId, new Date(h!.host.now())]);
  decide(await cardOf(p.actionId), { resolvedByUserId: null });
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id, effect_key, at) VALUES ($1, $2, $3)`, [COMPANY, `apply:${p.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  const qResult = await unknownOutcome(p.queue({ actionId: p.actionId }));
  assert.equal(qResult.error, 'outcome_unknown');
  assert.equal((await rowOf(p.actionId)).status, 'failed');
  assert.equal((await rowOf(p.actionId)).result?.error, 'outcome_unknown');
  assert.deepEqual(p.patches(), [], 'abandoned prior attempt is never replayed');

  const q2 = await buildProposal(nextKey(), approval({ mode: 'board' }));
  await h!.pg.execute(`UPDATE ${NS}.action SET status='approved', approved_at=$2 WHERE id=$1`, [q2.actionId, new Date(h!.host.now())]);
  decide(await cardOf(q2.actionId), { resolvedByUserId: null });
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id, effect_key, at) VALUES ($1, $2, $3)`, [COMPANY, `apply:${q2.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  assert.equal(await settleApprovedActions(svc, run), 1, 'background settlement observes and terminally settles the legacy row');
  assert.equal((await rowOf(q2.actionId)).status, 'failed');
  assert.equal((await rowOf(q2.actionId)).result?.error, 'outcome_unknown');
  assert.deepEqual(q2.patches(), [], 'background settlement never replays the prior attempt');
});

ok('Build old marker on a pending accepted card is terminal uncertainty, not wrong_state', async () => {
  setMode(approval({ mode: 'board' }));
  const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
  decide(await cardOf(p.actionId), { resolvedByUserId: null });
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id, effect_key, at) VALUES ($1, $2, $3)`, [COMPANY, `apply:${p.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  const out = await unknownOutcome(p.queue({ actionId: p.actionId }));
  assert.equal(out.error, 'outcome_unknown');
  assert.notEqual(out.error, 'wrong_state');
  assert.equal((await rowOf(p.actionId)).status, 'failed');
  assert.equal((await rowOf(p.actionId)).result?.error, 'outcome_unknown');
  assert.deepEqual(p.patches(), [], 'pending legacy row with marker is never retried');
});

ok('an active in-flight Build owner is neither retired nor replayed when an old marker appears', async () => {
  const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
  decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user' });
  let enteredResolve!: () => void; let releaseResolve!: () => void;
  const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
  const release = new Promise<void>((resolve) => { releaseResolve = resolve; });
  const before = p.patches().length;
  fake.extra = async (method, path) => {
    if (method === 'PATCH' && /policy\/evaluations\//.test(path)) {
      await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [COMPANY, `apply:${p.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
      enteredResolve();
      await release;
    }
    return undefined;
  };
  const owner = p.queue({ actionId: p.actionId });
  try {
    await entered;
    const replay = await p.queue({ actionId: p.actionId });
    assert.equal(replay.error, undefined);
    assert.equal(data(replay).status, 'applying');
    assert.equal((await rowOf(p.actionId)).status, 'applying');
    assert.equal(p.patches().length, before + 1, 'only the active owner has issued a provider write');
  } finally { releaseResolve(); fake.extra = null; }
  assert.equal((await owner).error, undefined);
  assert.equal(p.patches().length, before + 1, 'only the active owner sent the write');
});

ok('Build marker at 14 minutes is held as in-flight and at 16 minutes becomes durable unknown', async () => {
  setMode(approval({ mode: 'board' }));
  const recent = await buildProposal(nextKey(), approval({ mode: 'board' }));
  decide(await cardOf(recent.actionId), { resolvedByUserId: null });
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id, effect_key, at) VALUES ($1, $2, $3)`, [COMPANY, `apply:${recent.actionId}`, new Date(h!.host.now() - 14 * 60_000)]);
  const held = await recent.queue({ actionId: recent.actionId });
  assert.equal(held.error, undefined);
  assert.equal(data(held).status, 'applying');
  assert.equal((await rowOf(recent.actionId)).status, 'awaiting_confirmation', 'a recent marker does not retire the possible owner');
  assert.deepEqual(recent.patches(), [], 'recent marker forbids replay');
  await h!.pg.execute(`UPDATE ${NS}.action SET status='failed', result='{"error":"test_cleanup"}'::jsonb WHERE id=$1`, [recent.actionId]);

  const abandoned = await buildProposal(nextKey(), approval({ mode: 'board' }));
  decide(await cardOf(abandoned.actionId), { resolvedByUserId: null });
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id, effect_key, at) VALUES ($1, $2, $3)`, [COMPANY, `apply:${abandoned.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  const unknown = await unknownOutcome(abandoned.queue({ actionId: abandoned.actionId }));
  assert.equal(unknown.error, 'outcome_unknown');
  assert.equal((await rowOf(abandoned.actionId)).status, 'failed');
  assert.equal((await rowOf(abandoned.actionId)).result?.error, 'outcome_unknown');
  assert.deepEqual(abandoned.patches(), [], 'abandoned prior write is never replayed');
});

ok('Build expiry with no marker remains expired; abandoned prior-write marker takes precedence without replay', async () => {
  const p = await buildProposal(nextKey(), approval({ pipelineRunsByApprovers: true }));
  decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user' });
  await h!.pg.execute(`UPDATE ${NS}.action SET expires_at=$2 WHERE id=$1`, [p.actionId, new Date(h!.host.now() - 60_000)]);
  assert.equal((await p.queue({ actionId: p.actionId })).error, 'action_expired');
  assert.deepEqual(p.patches(), []);

  const abandoned = await buildProposal(nextKey(), approval({ pipelineRunsByApprovers: true }));
  decide(await cardOf(abandoned.actionId), { resolvedByUserId: 'board-user' });
  await h!.pg.execute(`UPDATE ${NS}.action SET expires_at=$2 WHERE id=$1`, [abandoned.actionId, new Date(h!.host.now() - 60_000)]);
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at) VALUES ($1,$2,$3)`, [COMPANY, `apply:${abandoned.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  assert.equal((await unknownOutcome(abandoned.queue({ actionId: abandoned.actionId }))).error, 'outcome_unknown');
  assert.equal((await rowOf(abandoned.actionId)).result?.error, 'outcome_unknown');
  assert.deepEqual(abandoned.patches(), [], 'expired Build action with a possible prior write is not replayed');
});

ok('non-Build expiry keeps its existing refusal with an abandoned marker', async () => {
  setMode(approval());
  const { prId } = await readyPr(nextKey(), 'alice/non-build-expiry-marker');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY);
  const proposal = data(await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, ctx(OPERATOR_AGENT)));
  await h!.pg.execute(`UPDATE ${NS}.action SET expires_at=$2 WHERE id=$1`, [proposal.actionId, new Date(h!.host.now() - 60_000)]);
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at) VALUES ($1,$2,$3)`, [COMPANY, `apply:${proposal.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  const before = fake.calls.length;
  assert.equal((await run('ado_pr_complete_apply', { actionId: proposal.actionId }, ctx(OPERATOR_AGENT))).error, 'action_expired');
  assert.equal(fake.calls.length, before, 'non-Build expiry makes no provider write');
});

// Finding A: head-drift recheck with abandoned 15-minute marker → outcome_unknown (direct replay)
ok('Build head drift + abandoned marker on direct replay: outcome_unknown not state_changed', async () => {
  setMode(approval({ mode: 'board' }));
  const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
  decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user' });
  // Move the head to trigger drift
  await h!.pg.execute(`UPDATE ${NS}.action SET status='approved', approved_by_agent_id=$2, approved_at=now() WHERE id=$1`, [p.actionId, CEO]);
  // Simulate head drift
  p.pr.lastMergeSourceCommit = { commitId: 'b'.repeat(40) };
  // Add abandoned apply marker older than 15 minutes
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id, effect_key, at) VALUES ($1, $2, $3)`, [COMPANY, `apply:${p.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  // Set row status to approved with head drift to trigger recheck path
  await h!.pg.execute(`UPDATE ${NS}.action SET status='approved', approved_by_agent_id=$2, approved_at=now() WHERE id=$1`, [p.actionId, CEO]);
  const out = await unknownOutcome(p.queue({ actionId: p.actionId }));
  assert.equal(out.error, 'outcome_unknown', 'head drift + abandoned marker gives outcome_unknown, not state_changed');
  assert.equal((await rowOf(p.actionId)).status, 'failed');
  assert.equal((await rowOf(p.actionId)).result?.error, 'outcome_unknown');
  assert.deepEqual(p.patches(), [], 'no provider writes');
});

// Finding A: head-drift recheck with abandoned 15-minute marker → outcome_unknown (background settle)
ok('Build head drift + abandoned marker on background settlement: outcome_unknown not state_changed', async () => {
  setMode(approval({ mode: 'board' }));
  const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
  decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user' });
  await h!.pg.execute(`UPDATE ${NS}.action SET status='approved', approved_by_agent_id=$2, approved_at=now() WHERE id=$1`, [p.actionId, CEO]);
  // Simulate head drift
  p.pr.lastMergeSourceCommit = { commitId: 'b'.repeat(40) };
  // Add abandoned apply marker older than 15 minutes
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id, effect_key, at) VALUES ($1, $2, $3)`, [COMPANY, `apply:${p.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  // First accept the card, then settle
  decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user' });
  const settled = await settleApprovedActions(svc, run);
  assert.equal(settled, 1, 'background settlement observes and terminally settles the legacy row');
  const rowAfter = await rowOf(p.actionId);
  assert.equal(rowAfter.status, 'failed');
  assert.equal(rowAfter.result?.error, 'outcome_unknown', 'background settlement ends as outcome_unknown, not state_changed');
  assert.deepEqual(p.patches(), [], 'background settlement never replays the prior attempt');
});

// Finding B: pending awaiting_confirmation row with invalid exact target + marker → outcome_unknown (direct replay)
ok('Build pending awaiting_confirmation + invalid exact target + abandoned marker → outcome_unknown (direct replay)', async () => {
  setMode(approval({ mode: 'board' }));
  const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
  decide(await cardOf(p.actionId), { resolvedByUserId: null });
  // Set row to awaiting_confirmation and remove exact target (legacy mode, no config/buildDef/evalId)
  await h!.pg.execute(`UPDATE ${NS}.action SET status='awaiting_confirmation', gate_mode='board' WHERE id=$1`, [p.actionId]);
  await h!.pg.execute(`UPDATE ${NS}.action SET args_redacted = args_redacted - 'configurationId' - 'buildDefinitionId' - 'evaluationId' WHERE id=$1`, [p.actionId]);
  // Add abandoned apply marker older than 15 minutes
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id, effect_key, at) VALUES ($1, $2, $3)`, [COMPANY, `apply:${p.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  const out = await unknownOutcome(p.queue({ actionId: p.actionId }));
  assert.equal(out.error, 'outcome_unknown', 'pending row with invalid exact target + marker gives outcome_unknown, not wrong_state');
  assert.equal((await rowOf(p.actionId)).status, 'failed');
  assert.equal((await rowOf(p.actionId)).result?.error, 'outcome_unknown');
  assert.deepEqual(p.patches(), [], 'no provider writes');
});

// Finding B: pending awaiting_confirmation row with invalid exact target + marker → outcome_unknown (background settle)
ok('Build pending awaiting_confirmation + invalid exact target + abandoned marker → outcome_unknown (background settle)', async () => {
  setMode(approval({ mode: 'board' }));
  const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
  decide(await cardOf(p.actionId), { resolvedByUserId: null });
  // Set row to awaiting_confirmation and remove exact target (legacy mode, no config/buildDef/evalId)
  await h!.pg.execute(`UPDATE ${NS}.action SET status='awaiting_confirmation', gate_mode='board' WHERE id=$1`, [p.actionId]);
  await h!.pg.execute(`UPDATE ${NS}.action SET args_redacted = args_redacted - 'configurationId' - 'buildDefinitionId' - 'evaluationId' WHERE id=$1`, [p.actionId]);
  // Add abandoned apply marker older than 15 minutes
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id, effect_key, at) VALUES ($1, $2, $3)`, [COMPANY, `apply:${p.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  // First accept the card, then settle
  decide(await cardOf(p.actionId), { resolvedByUserId: null });
  const settled = await settleApprovedActions(svc, run);
  assert.equal(settled, 1, 'background settlement observes and terminally settles the pending row');
  const rowAfter = await rowOf(p.actionId);
  assert.equal(rowAfter.status, 'failed');
  assert.equal(rowAfter.result?.error, 'outcome_unknown', 'background settlement ends as outcome_unknown, not wrong_state');
  assert.deepEqual(p.patches(), [], 'no provider writes');
});

// Finding B: legacy approvers-only (personMode false) + abandoned marker → outcome_unknown (direct replay)
ok('Build legacy approvers-only mode + abandoned marker → outcome_unknown (direct replay)', async () => {
  setMode(approval({ mode: 'approvers', pipelineRunsByApprovers: true }));
  const p = await buildProposal(nextKey(), approval({ mode: 'approvers', pipelineRunsByApprovers: true }));
  decide(await cardOf(p.actionId), { resolvedByUserId: null });
  // Keep the exact Build target valid: this isolates legacy approvers-only mode.
  await h!.pg.execute(`UPDATE ${NS}.action SET gate_mode='approvers' WHERE id=$1`, [p.actionId]);
  // Add abandoned apply marker older than 15 minutes
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id, effect_key, at) VALUES ($1, $2, $3)`, [COMPANY, `apply:${p.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  const out = await unknownOutcome(p.queue({ actionId: p.actionId }));
  assert.equal(out.error, 'outcome_unknown', 'legacy approvers-only + marker gives outcome_unknown, not wrong_state');
  assert.equal((await rowOf(p.actionId)).status, 'failed');
  assert.equal((await rowOf(p.actionId)).result?.error, 'outcome_unknown');
  assert.deepEqual(p.patches(), [], 'no provider writes');
});

// Finding B: legacy approvers-only (personMode false) + abandoned marker → outcome_unknown (background settle)
ok('Build legacy approvers-only mode + abandoned marker → outcome_unknown (background settle)', async () => {
  setMode(approval({ mode: 'approvers', pipelineRunsByApprovers: true }));
  const p = await buildProposal(nextKey(), approval({ mode: 'approvers', pipelineRunsByApprovers: true }));
  decide(await cardOf(p.actionId), { resolvedByUserId: null });
  // Keep the exact Build target valid: this isolates legacy approvers-only mode.
  await h!.pg.execute(`UPDATE ${NS}.action SET gate_mode='approvers' WHERE id=$1`, [p.actionId]);
  // Add abandoned apply marker older than 15 minutes
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id, effect_key, at) VALUES ($1, $2, $3)`, [COMPANY, `apply:${p.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  // First accept the card, then settle
  decide(await cardOf(p.actionId), { resolvedByUserId: null });
  const settled = await settleApprovedActions(svc, run);
  assert.equal(settled, 1, 'background settlement observes and terminally settles the legacy row');
  const rowAfter = await rowOf(p.actionId);
  assert.equal(rowAfter.status, 'failed');
  assert.equal(rowAfter.result?.error, 'outcome_unknown', 'background settlement ends as outcome_unknown, not wrong_state');
  assert.deepEqual(p.patches(), [], 'no provider writes');
});

ok('pending, unreadable and expired marked Build rows settle to durable uncertainty without provider writes', async () => {
  setMode(approval({ mode: 'board' }));
  const pending = await buildProposal(nextKey(), approval({ mode: 'board' }));
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at) VALUES ($1,$2,$3)`, [COMPANY, `apply:${pending.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  assert.equal((await unknownOutcome(pending.queue({ actionId: pending.actionId }))).error, 'outcome_unknown');
  assert.equal((await rowOf(pending.actionId)).result?.error, 'outcome_unknown'); assert.deepEqual(pending.patches(), []);

  const unsettled = await buildProposal(nextKey(), approval({ mode: 'board' }));
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at) VALUES ($1,$2,$3)`, [COMPANY, `apply:${unsettled.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  assert.equal(await settleApprovedActions(svc, run), 1, 'a genuinely unresolved card does not hide an abandoned marker');
  assert.equal((await rowOf(unsettled.actionId)).result?.error, 'outcome_unknown');
  assert.deepEqual(unsettled.patches(), []);

  const unreadable = await buildProposal(nextKey(), approval({ mode: 'board' }));
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at) VALUES ($1,$2,$3)`, [COMPANY, `apply:${unreadable.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  const unreadableIssueId = (await h!.pg.query<{ issue_id: string }>(`SELECT issue_id FROM ${NS}.action WHERE id=$1`, [unreadable.actionId]))[0]!.issue_id;
  const interactions = h!.host.issues.interactions;
  h!.host.issues.interactions = (company, issueId) => issueId === unreadableIssueId ? Promise.reject(new Error('synthetic card-list outage')) : interactions(company, issueId);
  try { await settleApprovedActions(svc, run); } finally { h!.host.issues.interactions = interactions; }
  assert.equal((await rowOf(unreadable.actionId)).result?.error, 'outcome_unknown'); assert.deepEqual(unreadable.patches(), []);

  const expired = await buildProposal(nextKey(), approval({ mode: 'board' }));
  await h!.pg.execute(`UPDATE ${NS}.action SET expires_at=$2 WHERE id=$1`, [expired.actionId, new Date(h!.host.now() - 60_000)]);
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at) VALUES ($1,$2,$3)`, [COMPANY, `apply:${expired.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  await settleApprovedActions(svc, run);
  assert.equal((await rowOf(expired.actionId)).result?.error, 'outcome_unknown'); assert.deepEqual(expired.patches(), []);
});

ok('marked terminal rejection and expiry are replaced by outcome_unknown before replay or reported-card retirement', async () => {
  for (const status of ['rejected', 'expired']) {
    const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
    await h!.pg.execute(`UPDATE ${NS}.action SET status=$2 WHERE id=$1`, [p.actionId, status]);
    await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at) VALUES ($1,$2,$3)`, [COMPANY, `apply:${p.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
    await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at) VALUES ($1,$2,$3)`, [COMPANY, `action:${p.actionId}:settled`, new Date(h!.host.now())]);
    const out = await unknownOutcome(p.queue({ actionId: p.actionId }));
    assert.equal(out.error, 'outcome_unknown', `${status} cannot hide a prior write`);
    assert.equal((await rowOf(p.actionId)).result?.error, 'outcome_unknown');
    assert.deepEqual(p.patches(), []);
  }
  for (const status of ['rejected', 'expired']) {
    const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
    await h!.pg.execute(`UPDATE ${NS}.action SET status=$2 WHERE id=$1`, [p.actionId, status]);
    await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at) VALUES ($1,$2,$3)`, [COMPANY, `apply:${p.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
    assert.equal(await settleApprovedActions(svc, run), 1, `${status} terminal marker is selected by background settlement`);
    assert.equal((await rowOf(p.actionId)).status, 'failed');
    assert.equal((await rowOf(p.actionId)).result?.error, 'outcome_unknown');
    assert.deepEqual(p.patches(), [], 'terminal-marker settlement never writes to the provider');
  }
});

ok('a repeated Build proposal with an expired marked row preserves uncertainty and creates no new card', async () => {
  const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
  await h!.pg.execute(`UPDATE ${NS}.action SET expires_at=$2 WHERE id=$1`, [p.actionId, new Date(h!.host.now() - 60_000)]);
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at) VALUES ($1,$2,$3)`, [COMPANY, `apply:${p.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  const cards = h!.interactions.size;
  const repeat = await unknownOutcome(p.queue({ configurationId: 41 }));
  assert.equal(repeat.error, 'outcome_unknown');
  assert.equal((await rowOf(p.actionId)).result?.error, 'outcome_unknown');
  assert.equal(h!.interactions.size, cards, 'the refusal call does not request another card');
  assert.deepEqual(p.patches(), []);

  const unreadable = await buildProposal(nextKey(), approval({ mode: 'board' }));
  const unreadableCard = await cardOf(unreadable.actionId);
  h!.interactions.delete(unreadableCard.id);
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at) VALUES ($1,$2,$3)`, [COMPANY, `apply:${unreadable.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  const before = h!.interactions.size;
  const replacement = await unknownOutcome(unreadable.queue({ configurationId: 41 }));
  assert.equal(replacement.error, 'outcome_unknown');
  assert.equal((await rowOf(unreadable.actionId)).result?.error, 'outcome_unknown');
  assert.equal(h!.interactions.size, before, 'a persistently unreadable marked row is not replaced with a new card');
  assert.deepEqual(unreadable.patches(), []);
});

ok('marked Build rows outside the approval-age window are selected for background settlement and preserve unknown outcome', async () => {
  setMode(approval({ mode: 'board' }));
  const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
  decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user' });
  await h!.pg.execute(`UPDATE ${NS}.action SET status='approved', approved_at=$2 WHERE id=$1`, [p.actionId, new Date(h!.host.now() - 25 * 3600_000)]);
  await h!.pg.execute(`INSERT INTO ${NS}.effect (company_id,effect_key,at) VALUES ($1,$2,$3)`, [COMPANY, `apply:${p.actionId}`, new Date(h!.host.now() - 16 * 60_000)]);
  assert.ok(await settleApprovedActions(svc, run) >= 1, 'the marked Build row is included despite its old approval timestamp');
  const row = await rowOf(p.actionId);
  assert.equal(row.status, 'failed'); assert.equal(row.result?.error, 'outcome_unknown');
  assert.deepEqual(p.patches(), [], 'selection does not authorize or replay a provider write');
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

// A run whose checked-out task is private gets no task link from ado_pr_create, so the pr_author record is the only
// proof of who opened the pull request. Independence, author claims and the staging gate must all hold through it.
// The privacy of the task itself (no key, title or id reaches Azure DevOps) is covered by link-create.pg.test.ts:
// 'a hidden checked-out task: the pull request is opened without it, and no other task takes its place'.
const OTHER_AUTHOR = 'a0000000-0000-4000-8000-000000000009';

/** A pull request opened from a private checked-out task: the host hides the task, ado_pr_create makes no task link, and only the pr_author record knows the author. */
async function privateCheckoutPr(key: string, branch: string) {
  const secret = addIssue(h!, key, { assigneeAgentId: AUTHOR_AGENT, isPrivate: true, title: `Private work ${key}` });
  const c = ctx(AUTHOR_AGENT); h!.checkouts.set(c.runId, secret.id);
  const created = await run('ado_pr_create', { repository: 'widgets', sourceBranch: branch, title: 'checkout privacy' }, c);
  assert.equal(created.error, undefined, JSON.stringify(created));
  assert.equal(data(created).linkedIssue, null); assert.equal(data(created).warning, 'no_issue_link');
  const prId = data(created).prId; const pr = fake.prs.get(prId)!;
  assert.deepEqual(await store.linksForIssue(COMPANY, secret.id), [], 'the private checkout makes no task link');
  assert.deepEqual(await store.linksForObject(COMPANY, 'pull_request', fake.org, fake.project.id, 'r1', String(prId)), [], 'nothing is linked to the pull request');
  const written = `${pr.title}\n${pr.description}`;
  assert.ok(!written.includes(key) && !written.includes(secret.id) && !written.includes(secret.title!), 'nothing about the private task reaches Azure DevOps');
  fake.evaluations.set(prId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  return { secret, prId, pr };
}

/** An operator proposes the merge from their own checked-out open task: the pull request has no link, so the action binds to that task. */
async function proposeMerge(key: string, prId: number) {
  const own = addIssue(h!, `${key}-OP`, { assigneeAgentId: OPERATOR_AGENT });
  const c = ctx(OPERATOR_AGENT); h!.checkouts.set(c.runId, own.id);
  const p = await run('ado_pr_complete_apply', { prId, repository: 'widgets', mergeStrategy: 'squash' }, c);
  assert.equal(p.error, undefined, JSON.stringify(p));
  assert.equal(data(p).status, 'awaiting_approval', JSON.stringify(p));
  return data(p).actionId as string;
}

const headOf = async (actionId: string) => data(await run('ado_pr_approval_get', { actionId }, ctx(CEO))).headCommit as string;

ok('private checkout: the author among the approvers cannot approve their own pull request, with allowUnknownAuthor on', async () => {
  setMode(approval({ approverAgentIds: [CEO, AUTHOR_AGENT, TECH_LEAD], allowUnknownAuthor: true }));
  const { prId } = await privateCheckoutPr('ENG-521', 'alice/private-checkout-work');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY, 5);
  const actionId = await proposeMerge('ENG-521', prId);
  const head = await headOf(actionId);
  const byAuthor = await run('ado_pr_approval_post', { actionId, decision: 'approve', headCommit: head }, ctx(AUTHOR_AGENT));
  assert.equal(byAuthor.error, 'not_ready', JSON.stringify(byAuthor));
  assert.match(String(byAuthor.content), /you authored this pull request and cannot approve it/);
  assert.doesNotMatch(String(byAuthor.content), /not recorded/, 'the pr_author record makes the author known');
});

ok('private checkout: another agent cannot claim the authorship, and the true author still cannot approve', async () => {
  setMode(approval({ approverAgentIds: [CEO, AUTHOR_AGENT, TECH_LEAD], allowUnknownAuthor: false }), { roles: { authorAgentIds: [AUTHOR_AGENT, OTHER_AUTHOR], reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT] } });
  const { prId } = await privateCheckoutPr('ENG-522', 'alice/private-claim-work');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY, 5);
  const own = addIssue(h!, 'ENG-522-CLAIM', { assigneeAgentId: OTHER_AUTHOR });
  const claim = await run('ado_link_create', { kind: 'pull_request', externalId: prId, repository: 'widgets', issueId: own.id, author: true }, ctx(OTHER_AUTHOR));
  assert.equal(claim.error, 'author_already_recorded', JSON.stringify(claim));
  const actionId = await proposeMerge('ENG-522', prId);
  const head = await headOf(actionId);
  const byAuthor = await run('ado_pr_approval_post', { actionId, decision: 'approve', headCommit: head }, ctx(AUTHOR_AGENT));
  assert.equal(byAuthor.error, 'not_ready', JSON.stringify(byAuthor));
  assert.match(String(byAuthor.content), /you authored this pull request and cannot approve it/);
});

ok('private checkout: the author who is also a staging gate agent cannot post its gate result', async () => {
  setMode(approval({ stagingGateAgentIds: [AUTHOR_AGENT] }), { projects: [{ projectId: fake.project.id, name: fake.project.name, protectedBranches: ['refs/heads/main'], stagingGateRepositories: ['widgets'] }] });
  const { prId, pr } = await privateCheckoutPr('ENG-523', 'alice/private-gate-work');
  const g = await run('ado_pr_gate_post', { prId, repository: 'widgets', state: 'succeeded', evidenceUrl: 'https://ci.example/run/523' }, ctx(AUTHOR_AGENT));
  assert.equal(g.error, 'self_review', JSON.stringify(g));
  assert.match(String(g.content), /You authored this pull request and cannot post its gate result/);
  assert.equal(await store.gateFor(COMPANY, fake.project.id, 'r1', prId, pr.lastMergeSourceCommit.commitId), null, 'no gate result was recorded');
});

ok('private checkout: a different eligible approver can still approve when the author is known only through the pr_author record', async () => {
  // allowUnknownAuthor stays at its false default: before the pr_author record the author would be unknown and nothing could be approved.
  setMode(approval({ approverAgentIds: [CEO, AUTHOR_AGENT, TECH_LEAD] }));
  const { prId, pr } = await privateCheckoutPr('ENG-524', 'alice/private-approve-work');
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY, 5);
  const actionId = await proposeMerge('ENG-524', prId);
  const head = await headOf(actionId);
  const a = await run('ado_pr_approval_post', { actionId, decision: 'approve', headCommit: head }, ctx(CEO));
  assert.equal(a.error, undefined, JSON.stringify(a));
  assert.equal(data(a).status, 'approved');
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(pr.status, 'completed');
});

ok('private checkout: when the first sync fails after the create, the retry still knows the author and refuses self-approval', async () => {
  setMode(approval({ approverAgentIds: [CEO, AUTHOR_AGENT, TECH_LEAD], allowUnknownAuthor: true }));
  fake.failures.length = 0;
  try {
    const first = ctx(AUTHOR_AGENT);
    fake.fail(/GET .*\/iterations$/, 500, 3); // all three GET attempts fail (client retries twice)
    const out = await unknownOutcome(run('ado_pr_create', { repository: 'widgets', sourceBranch: 'alice/private-sync-fail', title: 'sync fails' }, first));
    assert.equal(out.error, 'ado_unavailable', JSON.stringify(out));
    // The retry: a new run, no checkout, the same source branch finds the existing pull request (created=false).
    const retry = await run('ado_pr_create', { repository: 'widgets', sourceBranch: 'alice/private-sync-fail', title: 'sync fails' }, ctx(AUTHOR_AGENT));
    assert.equal(retry.error, undefined, JSON.stringify(retry));
    assert.equal(data(retry).created, false);
    // The row exists even though the sync failed: the record is written before the sync, so the retry's created=false is no loss.
    assert.equal((await store.prAuthor(COMPANY, fake.org, fake.project.id, 'r1', String(data(retry).prId)))?.agentId, AUTHOR_AGENT);
    const prId = data(retry).prId;
    fake.evaluations.set(prId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
    await review(prId, REVIEWER_AGENT); await review(prId, SECURITY, 5);
    const actionId = await proposeMerge('ENG-525', prId);
    const head = await headOf(actionId);
    const byAuthor = await run('ado_pr_approval_post', { actionId, decision: 'approve', headCommit: head }, ctx(AUTHOR_AGENT));
    assert.equal(byAuthor.error, 'not_ready', JSON.stringify(byAuthor));
    assert.match(String(byAuthor.content), /you authored this pull request and cannot approve it/);
    assert.doesNotMatch(String(byAuthor.content), /not recorded/, 'the author is known, not unknown');
  } finally { fake.failures.length = 0; }
});

ok('a configured project id in upper case still records the author under the id readers use', async () => {
  // The fake's project id holds letters, so the configured upper-case spelling is a genuinely different string.
  const UPPER = fake.project.id.toUpperCase();
  setMode(approval(), { projects: [{ projectId: UPPER, name: fake.project.name, protectedBranches: ['refs/heads/main'] }] });
  const issue = addIssue(h!, 'ENG-526');
  const created = await run('ado_pr_create', { repository: 'widgets', sourceBranch: 'alice/eng-526-case', title: 'ENG-526', issueId: issue.id }, ctx(AUTHOR_AGENT));
  assert.equal(created.error, undefined, JSON.stringify(created));
  const prId = data(created).prId;
  fake.evaluations.set(prId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  // The reader resolves the project id from the snapshot, which the fake reports in its own case: the row must match it.
  const row = await store.prAuthor(COMPANY, fake.org, fake.project.id, 'r1', String(prId));
  assert.ok(row, 'the row is found with the id ADO reports');
  assert.equal(row!.agentId, AUTHOR_AGENT);
  await review(prId, REVIEWER_AGENT); await review(prId, SECURITY, 5);
  // The reviewer-role author cannot review its own pull request through the recorded author, whatever the config's case.
  setMode(approval(), { roles: { authorAgentIds: [AUTHOR_AGENT], reviewerAgentIds: [REVIEWER_AGENT, SECURITY, AUTHOR_AGENT], operatorAgentIds: [OPERATOR_AGENT] }, projects: [{ projectId: UPPER, name: fake.project.name, protectedBranches: ['refs/heads/main'] }] });
  assert.equal((await review(prId, AUTHOR_AGENT)).error, 'self_review');
  // Config case does not disturb the approval read path on the same repository.
  assert.equal(data(await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO))).ready, true, JSON.stringify(await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO))));
});

ok('private checkout: the true author can claim authorship with ado_link_create author:true', async () => {
  // A pull request whose createPr reply was lost has neither a pr_author row nor a link: the true author claims it through its own issue.
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD], allowUnknownAuthor: true }));
  const { prId } = await privateCheckoutPr('ENG-527', 'alice/private-claim-author');
  await h!.pg.query(`DELETE FROM ${NS}.pr_author WHERE pr_id=$1`, [String(prId)]); // simulate the lost createPr reply
  const own = addIssue(h!, 'ENG-527-CLAIM', { assigneeAgentId: AUTHOR_AGENT });
  const claim = await run('ado_link_create', { kind: 'pull_request', externalId: prId, repository: 'widgets', issueId: own.id, author: true }, ctx(AUTHOR_AGENT));
  assert.equal(claim.error, undefined, JSON.stringify(claim));
  assert.equal(data(claim).authorRecorded, true);
  const linked = await store.linksForObject(COMPANY, 'pull_request', fake.org, fake.project.id, 'r1', String(prId));
  assert.ok(linked.some((l) => l.authorAgentId === AUTHOR_AGENT), 'the claim marked the link author');
});

ok('a found-existing pull request writes no author row and the first recorded author stays', async () => {
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD], allowUnknownAuthor: true }), { roles: { authorAgentIds: [AUTHOR_AGENT, OTHER_AUTHOR], reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT] } });
  const issue = addIssue(h!, 'ENG-528');
  const created = await run('ado_pr_create', { repository: 'widgets', sourceBranch: 'alice/eng-528-existing', title: 'ENG-528', issueId: issue.id }, ctx(AUTHOR_AGENT));
  assert.equal(created.error, undefined, JSON.stringify(created));
  const prId = data(created).prId;
  const again = await run('ado_pr_create', { repository: 'widgets', sourceBranch: 'alice/eng-528-existing', title: 'ENG-528 again', issueId: issue.id }, ctx(OTHER_AUTHOR));
  assert.equal(again.error, undefined, JSON.stringify(again));
  assert.equal(data(again).created, false, 'the second create found the existing pull request');
  const row = await store.prAuthor(COMPANY, fake.org, fake.project.id, 'r1', String(prId));
  assert.equal(row?.agentId, AUTHOR_AGENT, 'the first author stays');
});

ok('outside the staging light scope: the proposer\'s verdict counts again', async () => {
  // The default config has no staging light gate, so the repository is not in scope and the proposer's own
  // verdict must not be discarded from the function checks (the pre-change behavior).
  setMode(approval({ approverAgentIds: [CEO, TECH_LEAD], verdictFunctions: { qa: [OPERATOR_AGENT, REVIEWER_AGENT], security: [SECURITY] }, requiredVerdictFunctions: ['qa', 'security'] }),
    { roles: { authorAgentIds: [AUTHOR_AGENT], reviewerAgentIds: [REVIEWER_AGENT, SECURITY, OPERATOR_AGENT], operatorAgentIds: [OPERATOR_AGENT] } });
  const { prId } = await privateCheckoutPr('ENG-529', 'alice/proposer-verdict');
  // The operator (reviewer, sole qa verdict giver here) reviews, then proposes the merge.
  assert.equal((await review(prId, OPERATOR_AGENT)).error, undefined, JSON.stringify(await review(prId, OPERATOR_AGENT)));
  await review(prId, SECURITY, 5);
  const actionId = await proposeMerge('ENG-529', prId);
  const facts = await run('ado_pr_approval_get', { actionId }, ctx(CEO));
  assert.equal(data(facts).ready, true, JSON.stringify(facts));
  assert.doesNotMatch(String(facts.content), /no qa verdict/);
});

ok('Board requeue: exactly one PATCH on reviewer 401 during PATCH, no identity fallback', async () => {
  const { prId } = await readyPr(nextKey(), 'alice/board-requeue-401');
  const cfg = await svc.cfg(COMPANY);
  const project = cfg.projects[0]!;
  const statusBoard = { id: 'cbdc66da-9728-4af8-aada-9a5a32e4a226', displayName: 'Status' };
  const writes = () => fake.calls.filter((c) => c.method === 'PATCH' && /policy\/evaluations\//.test(c.path)).length;
  const before = writes();
  fake.evaluations.set(prId, [{ evaluationId: 'E0', status: 'queued', configuration: { isBlocking: true, isEnabled: true, type: statusBoard } }] as never);
  fake.fail(new RegExp(`^PATCH .*policy/evaluations/E0$`), 401, 1);
  try {
    const out = await requeueBoardPolicyEvaluation(svc, COMPANY, cfg, project.name, project.projectId, prId, 'E0');
    assert.match(String(out[0]?.after), /error:/, 'the PATCH auth error surfaces');
    assert.equal(writes(), before + 1, 'exactly one PATCH request, no second identity attempt');
  } finally { fake.failures.length = 0; }
});

ok('Board requeue: exactly one PATCH on rate-limit 429 during PATCH, no retry', async () => {
  const { prId } = await readyPr(nextKey(), 'alice/board-requeue-429');
  const cfg = await svc.cfg(COMPANY);
  const project = cfg.projects[0]!;
  const statusBoard = { id: 'cbdc66da-9728-4af8-aada-9a5a32e4a226', displayName: 'Status' };
  const writes = () => fake.calls.filter((c) => c.method === 'PATCH' && /policy\/evaluations\//.test(c.path)).length;
  const before = writes();
  fake.evaluations.set(prId, [{ evaluationId: 'E0', status: 'queued', configuration: { isBlocking: true, isEnabled: true, type: statusBoard } }] as never);
  fake.fail(new RegExp(`^PATCH .*policy/evaluations/E0$`), 429, 1);
  try {
    const out = await requeueBoardPolicyEvaluation(svc, COMPANY, cfg, project.name, project.projectId, prId, 'E0');
    assert.match(String(out[0]?.after), /error:/, 'the PATCH rate-limit error surfaces');
    assert.equal(writes(), before + 1, 'exactly one PATCH request, no retry');
  } finally { fake.failures.length = 0; }
});

ok('Build paged list refuses an unrelated case-insensitive duplicate before human-approved PATCH', async () => {
  setMode({ mode: 'board' });
  const p = await buildProposal(nextKey(), approval({ mode: 'board' }));
  decide(await cardOf(p.actionId), { resolvedByUserId: 'board-user' });
  fake.extra = (method, path, query) => method === 'GET' && path.endsWith('/policy/evaluations') && query.get('artifactId')?.endsWith(`/${p.prId}`)
    ? query.get('$skip') === '100'
      ? { status: 200, body: { value: [buildPolicy(900, 101, 'queued', true, 'OTHER-0')] } }
      : query.get('$skip') === '0'
        ? { status: 200, body: { value: [buildPolicy(41, 101), buildPolicy(100, 101, 'queued', true, 'other-0'), ...Array.from({ length: 98 }, (_, i) => buildPolicy(101 + i, 101))] } }
        : undefined
    : undefined;
  try {
    const before = p.patches().length;
    assert.equal((await p.queue({ actionId: p.actionId })).error, 'ado_bad_request', 'all evaluation IDs must be unique case-insensitively');
    assert.equal(p.patches().length, before, 'duplicate refuses before Build PATCH');
  } finally { fake.extra = null; }
});
