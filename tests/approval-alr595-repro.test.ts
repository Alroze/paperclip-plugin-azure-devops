// Regression tests for ALR-595: PR approval gate sees no verdicts even though reviews were posted.
//
// Established root cause:
//   ado_pr_review_post writes a ledger row ONLY when run.agentId is registered in cfg.approval.verdictFunctions[fn].
//   evaluateApproval counts ONLY registered agents. putReviewer (the ADO vote) always runs, so ADO shows "review
//   succeeded" while the plugin ledger stays empty — the gate then reports ready:false, verdicts:[].
//   On !962/!964/!967 the QA verdict was posted by the Product Manager agent and security by the Architect agent,
//   but those agents are NOT registered in the live verdictFunctions config (history: CEO decision ALR-230/231/232
//   registered QA Engineer/Security Engineer instead).
//
// Fix scope: make the silent skip visible in prReview — when the posting agent gives a vote >= 5 but is registered
// in NO verdictFunctions list, the tool response carries verdictRegistered:false. Gate semantics unchanged, no rows
// recorded for unregistered agents, functionSatisfied untouched. Live config alignment is NOT our scope.

import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeAdo } from './fake-ado.ts';
import { addIssue, AUTHOR_AGENT, baseConfig, COMPANY, makeHarness, OPERATOR_AGENT, REVIEWER_AGENT, SECURITY, CEO, TECH_LEAD, type Harness } from './test-host.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner } from '../src/tools/index.ts';
import { parseConfig } from '../src/config.ts';

let fake: FakeAdo; let h: Harness | null; let svc: Service; let run: ReturnType<typeof makeToolRunner>;

test.before(async () => {
  fake = await new FakeAdo().start();
  h = await makeHarness(fake);
  if (!h) return;
  svc = new Service(h.host);
  run = makeToolRunner(svc, async (_c, id) => ({ [AUTHOR_AGENT]: 'Alice', [REVIEWER_AGENT]: 'QA', [SECURITY]: 'Sec', [CEO]: 'Chief', [TECH_LEAD]: 'Lead', [OPERATOR_AGENT]: 'Operator' } as Record<string, string>)[id] ?? 'Agent');
});
test.after(async () => { await h?.stop(); await fake.stop(); });

let n = 0;
const ctx = (agentId: string) => ({ agentId, runId: `e0000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, companyId: COMPANY });

const ok = (name: string, fn: () => Promise<void>) => test(name, async (t) => { if (!h) return t.skip('embedded Postgres not available'); await fn(); });
const data = (r: { data?: unknown }) => r.data as Record<string, any>;
const setMode = (ap: Record<string, unknown>, extra: Record<string, unknown> = {}) => h!.configs.set(COMPANY, cfgWith(fake, ap, extra));
const cfgWith = (fake: FakeAdo, ap: Record<string, unknown>, extra: Record<string, unknown> = {}) => parseConfig(baseConfig(fake, {
  roles: { authorAgentIds: [AUTHOR_AGENT], reviewerAgentIds: [REVIEWER_AGENT, SECURITY], operatorAgentIds: [OPERATOR_AGENT] }, approval: ap, ...extra,
}));

// T1: registered qa+security verdicts on the exact head -> gate ready:true with verdicts (ledger path works end-to-end)
ok('ALR-595 T1: registered agents verdict on exact head -> gate ready:true with verdicts', async () => {
  // REVIEWER_AGENT is registered for qa, SECURITY for security — the normal working config
  setMode({
    mode: 'approvers',
    approverAgentIds: [CEO, TECH_LEAD],
    verdictFunctions: { qa: [REVIEWER_AGENT], security: [SECURITY] },
    requiredVerdictFunctions: ['qa', 'security'],
  });

  const { prId } = await readyPr('ENG-595-t1', 'alice/eng-595-t1');

  const r1 = await review(prId, REVIEWER_AGENT);
  assert.equal(r1.error, undefined, JSON.stringify(r1));
  assert.ok(data(r1).verdictRegistered === true, `registered agent should set verdictRegistered:true, got ${JSON.stringify(data(r1))}`);

  const r2 = await review(prId, SECURITY, 5);
  assert.equal(r2.error, undefined, JSON.stringify(r2));
  assert.ok(data(r2).verdictRegistered === true, `registered agent should set verdictRegistered:true, got ${JSON.stringify(data(r2))}`);

  const facts = await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO));
  const factsData = data(facts);
  assert.equal(factsData.ready, true, `Expected ready:true, got ready:${factsData.ready}, missing:${JSON.stringify(factsData.missing)}`);
  assert.ok(factsData.verdicts.length >= 2, `Expected >= 2 verdicts, got ${factsData.verdicts.length}: ${JSON.stringify(factsData.verdicts)}`);
});

// T2: unregistered agent posts vote 10 -> response carries verdictRegistered:false AND gate still ready:false
ok('ALR-595 T2: unregistered agent verdict -> verdictRegistered:false, gate still ready:false', async () => {
  // Config where NO agent is registered for any verdict function — the ALR-595 production scenario
  setMode({
    mode: 'approvers',
    approverAgentIds: [CEO, TECH_LEAD],
    verdictFunctions: { qa: [], security: [] },
    requiredVerdictFunctions: ['qa', 'security'],
  });

  const { prId } = await readyPr('ENG-595-t2', 'alice/eng-595-t2');

  // Unregistered agents post (putReviewer succeeds in ADO) but addVerdict is skipped
  const r1 = await review(prId, REVIEWER_AGENT);
  assert.equal(r1.error, undefined, JSON.stringify(r1));
  assert.ok(data(r1).verdictRegistered === false, `unregistered agent should set verdictRegistered:false, got ${JSON.stringify(data(r1))}`);

  const r2 = await review(prId, SECURITY, 5);
  assert.equal(r2.error, undefined, JSON.stringify(r2));
  assert.ok(data(r2).verdictRegistered === false, `unregistered agent should set verdictRegistered:false, got ${JSON.stringify(data(r2))}`);

  // Gate still reports ready:false, verdicts:[] — no weakening of gate semantics
  const facts = await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO));
  const factsData = data(facts);
  assert.equal(factsData.ready, false, `Expected ready:false (unregistered agents produced no ledger rows), got ready:${factsData.ready}`);
  assert.equal(factsData.verdicts.length, 0, `Expected 0 verdicts, got ${factsData.verdicts.length}: ${JSON.stringify(factsData.verdicts)}`);
});

// T3: stale-head verdict still not counted (existing guard preserved)
ok('ALR-595 T3: stale-head verdict not counted', async () => {
  setMode({
    mode: 'approvers',
    approverAgentIds: [CEO, TECH_LEAD],
    verdictFunctions: { qa: [REVIEWER_AGENT], security: [SECURITY] },
    requiredVerdictFunctions: ['qa', 'security'],
  });

  const { prId, pr } = await readyPr('ENG-595-t3', 'alice/eng-595-t3');
  await review(prId, REVIEWER_AGENT);
  await review(prId, SECURITY);

  // Facts ready on current head
  const before = data(await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO)));
  assert.equal(before.ready, true, JSON.stringify(before));

  // Move the head forward — the old verdicts are keyed to the old commit and must not count
  pr.lastMergeSourceCommit = { commitId: 'e'.repeat(40) };
  const after = data(await run('ado_pr_approval_get', { prId, repository: 'widgets' }, ctx(CEO)));
  assert.equal(after.ready, false, `Expected ready:false on stale head, got ready:${after.ready}, missing:${JSON.stringify(after.missing)}`);
});

async function readyPr(key: string, branch: string) {
  const issue = addIssue(h!, key);
  const created = await run('ado_pr_create', { repository: 'widgets', sourceBranch: branch, title: key, issueId: issue.id }, ctx(AUTHOR_AGENT));
  assert.equal(created.error, undefined, JSON.stringify(created));
  const prId = data(created).prId;
  fake.evaluations.set(prId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  return { issue, prId, pr: fake.prs.get(prId)! };
}

async function review(prId: number, agent: string, vote = 10, iteration = 1) {
  return run('ado_pr_review_post', { prId, repository: 'widgets', iteration, vote, summary: 'checked' }, ctx(agent));
}
