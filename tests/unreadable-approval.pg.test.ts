// The host hides a private task and its cards from the plugin, but still lets the plugin post a card there. An approval the
// plugin cannot read must say so, must never be asked for, and must never be spent or ended by a failed read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeAdo } from './fake-ado.ts';
import { addIssue, AUTHOR_AGENT, baseConfig, COMPANY, makeHarness, OPERATOR_AGENT, OTHER_COMPANY, REVIEWER_AGENT, type Harness, unknownOutcome } from './test-host.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner, settleApprovedActions } from '../src/tools/index.ts';
import { housekeeping } from '../src/reconcile.ts';
import { finish } from '../src/tools/common.ts';
import { makeGatedTools } from '../src/tools/gate.ts';
import { parseConfig } from '../src/config.ts';
import { NS } from '../src/namespace.ts';

const CEO = 'a0000000-0000-4000-8000-000000000005';
const HUMAN = 'gX9MVIvukHQLc5Lz3dvW8go3YSHnrkOE';
const TOOL = 'ado_pr_complete_apply';
let fake: FakeAdo; let h: Harness | null; let svc: Service; let run: ReturnType<typeof makeToolRunner>;
test.before(async () => { fake = await new FakeAdo().start(); h = await makeHarness(fake); if (!h) return; svc = new Service(h.host); run = makeToolRunner(svc, async () => 'Agent'); });
test.after(async () => { await h?.stop(); await fake.stop(); });
const ok = (name: string, fn: () => Promise<void>) => test(name, async (t) => {
  if (!h) return t.skip('embedded Postgres not available');
  // Each test settles only its own actions.
  await h.pg.execute(`UPDATE ${NS}.action SET status='expired' WHERE status NOT IN ('applied','rejected','failed')`);
  h.failReads.task = 0; h.failReads.cards = 0; await fn();
});
let n = 0;
const ctx = (agentId: string, issueId?: string, companyId = COMPANY) => { const c = { agentId, runId: `e1000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, companyId }; if (issueId) h!.checkouts.set(c.runId, issueId); return c; };
const data = (r: { data?: unknown }) => r.data as Record<string, any>;
const setMode = (mode: string, over: Record<string, unknown> = {}) => h!.configs.set(COMPANY, parseConfig(baseConfig(fake, { approval: { mode, approverAgentIds: [CEO], verdictFunctions: { qa: [REVIEWER_AGENT] }, requiredVerdictFunctions: ['qa'], approvalTimeoutMinutes: 15, ...over } })));
const action = async (id: string) => (await h!.pg.query<{ status: string; issue_id: string; interaction_id: string | null }>(`SELECT status,issue_id,interaction_id FROM ${NS}.action WHERE id=$1`, [id]))[0]!;
const liveActions = async (issueId: string) => (await h!.pg.query(`SELECT id FROM ${NS}.action WHERE issue_id=$1 AND status IN ('proposed','awaiting_approval','awaiting_confirmation','escalated','approved')`, [issueId])).length;
const effect = async (key: string) => (await h!.pg.query(`SELECT 1 FROM ${NS}.effect WHERE effect_key=$1`, [key])).length;
const audits = async (id: string) => (await h!.pg.query<{ outcome: string }>(`SELECT outcome FROM ${NS}.audit WHERE target->>'actionId'=$1 ORDER BY at, outcome`, [id])).map((x) => x.outcome);
const cardsOn = (issueId: string) => [...h!.interactions.values()].filter((i) => i.issueId === issueId);
const merges = (prId: number) => fake.calls.filter((c) => c.method === 'PATCH' && new RegExp(`/pullrequests/${prId}$`, 'i').test(c.path)).length;
const decide = (id: string, outcome: string, status = 'resolved') => Object.assign(h!.interactions.get(id)!, { status, outcome, resolvedByUserId: HUMAN });

async function readyPr(key: string) {
  const issue = addIssue(h!, key);
  const created = await run('ado_pr_create', { repository: 'widgets', sourceBranch: `alice/${key.toLowerCase()}-x`, title: key, issueId: issue.id }, ctx(AUTHOR_AGENT));
  assert.equal(created.error, undefined, JSON.stringify(created));
  const prId = data(created).prId as number;
  fake.evaluations.set(prId, [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  const rv = await run('ado_pr_review_post', { prId, repository: 'widgets', iteration: 1, vote: 10, summary: 'checked' }, ctx(REVIEWER_AGENT));
  assert.equal(rv.error, undefined, JSON.stringify(rv));
  return { issue, prId, pr: fake.prs.get(prId)!, args: { prId, repository: 'widgets', mergeStrategy: 'squash', reason: 'ready' } };
}
/** A pull request with a human card already on an open task. */
async function carded(key: string) {
  setMode('board');
  const p = await readyPr(key);
  const r = await run(TOOL, p.args, ctx(OPERATOR_AGENT));
  assert.equal(data(r)?.status, 'awaiting_confirmation', JSON.stringify(r));
  return { ...p, id: data(r).actionId as string, card: data(r).interactionId as string };
}
const apply = (id: string, agent = OPERATOR_AGENT, companyId = COMPANY) => run(TOOL, { actionId: id }, ctx(agent, undefined, companyId));

ok('rejected, withdrawn, pending, foreign-company and missing cards never complete the pull request', async () => {
  const cases: Array<[string, (c: Awaited<ReturnType<typeof carded>>) => void, string | undefined]> = [
    ['ENG-900', (c) => decide(c.card, 'rejected'), 'action_rejected'],
    ['ENG-901', (c) => decide(c.card, 'withdrawn', 'cancelled'), 'action_expired'],
    ['ENG-902', () => {}, undefined],
    ['ENG-903', (c) => { decide(c.card, 'accepted'); c.issue.companyId = OTHER_COMPANY; }, 'task_unreadable'],
    ['ENG-904', (c) => { h!.interactions.delete(c.card); }, 'card_list_empty'],
  ];
  for (const [key, change, code] of cases) {
    const c = await carded(key); change(c);
    const r = await apply(c.id);
    assert.equal(r.error, code, `${key}: ${JSON.stringify(r)}`);
    if (!code) assert.match(String(r.content), /waiting for a person/);
    await settleApprovedActions(svc, run);
    assert.equal(c.pr.status, 'active', key); assert.equal(merges(c.prId), 0, key);
  }
  // The caller's own company is checked too: another company cannot name the action at all.
  const c = await carded('ENG-905'); decide(c.card, 'accepted');
  h!.configs.set(OTHER_COMPANY, h!.configs.get(COMPANY)!);
  assert.equal((await apply(c.id, OPERATOR_AGENT, OTHER_COMPANY)).error, 'action_not_found');
  h!.configs.delete(OTHER_COMPANY);
  assert.equal(merges(c.prId), 0);
});

ok('the error names why the approval cannot be used: unreadable task, failed read, empty list, wrong card, expired', async () => {
  const c = await carded('ENG-910'); decide(c.card, 'accepted');
  const secret = 'Private title'; c.issue.title = secret;
  const seen: string[] = [];
  const expect = async (code: string, text: RegExp) => { const r = await apply(c.id); assert.equal(r.error, code, JSON.stringify(r)); assert.match(String(r.content), text); assert.doesNotMatch(String(r.content), /gone|private-host-detail|Private title/); assert.equal((await action(c.id)).status, 'awaiting_confirmation', 'nothing is spent'); seen.push(r.error!); };
  c.issue.isPrivate = true; await expect('task_unreadable', /cannot read the task.*[Pp]ropose .*again from an open task/s); c.issue.isPrivate = false;
  h!.failReads.cards = 1; await expect('card_list_failed', /could not read the confirmation cards/);
  const card = h!.interactions.get(c.card)!; h!.interactions.delete(c.card);
  h!.failReads.task = 1; await expect('task_read_failed', /could not check/);
  await expect('card_list_empty', /no confirmation cards.*propose the action again/s);
  h!.interactions.set('other', { ...card, id: 'other' }); await expect('card_not_found', /not the one.*propose the action again/s);
  h!.interactions.delete('other'); h!.interactions.set(c.card, card);
  h!.now.t += 25 * 3600_000;
  const r = await apply(c.id); assert.equal(r.error, 'action_expired');
  assert.equal(new Set([...seen, 'action_expired']).size, 6, 'every reason has its own code');
  assert.equal(merges(c.prId), 0);
});

for (const mode of ['board', 'both']) ok(`${mode} mode: a person is never asked on a task the plugin cannot read; no card and no live action`, async () => {
  const { args, issue } = await readyPr(`ENG-92${mode === 'board' ? 0 : 1}`);
  setMode(mode); issue.isPrivate = true;
  const own = addIssue(h!, `ENG-92${mode === 'board' ? 2 : 3}`, { assigneeAgentId: OPERATOR_AGENT, isPrivate: true });
  const r = await run(TOOL, args, ctx(OPERATOR_AGENT, own.id));
  assert.equal(r.error, 'task_unreadable', JSON.stringify(r)); assert.match(String(r.content), /again from an open task/);
  assert.equal(cardsOn(own.id).length + cardsOn(issue.id).length, 0); assert.equal(await liveActions(own.id), 0);
  // The same check failing in transit asks nobody either, and does not call the task private.
  own.isPrivate = false; h!.failReads.task = 99;
  const t = await run(TOOL, args, ctx(OPERATOR_AGENT, own.id)); h!.failReads.task = 0;
  assert.equal(t.error, 'task_read_failed', JSON.stringify(t)); assert.equal(cardsOn(own.id).length, 0); assert.equal(await liveActions(own.id), 0);
});

ok('no eligible approver: the board card is not posted on an unreadable task either', async () => {
  const { args } = await readyPr('ENG-925'); setMode('approvers', { approverAgentIds: [OPERATOR_AGENT] });
  const own = addIssue(h!, 'ENG-926', { assigneeAgentId: OPERATOR_AGENT, isPrivate: true });
  [...h!.issues.values()].find((i) => i.identifier === 'ENG-925')!.isPrivate = true;
  assert.equal((await run(TOOL, args, ctx(OPERATOR_AGENT, own.id))).error, 'task_unreadable');
  assert.equal(cardsOn(own.id).length, 0); assert.equal(await liveActions(own.id), 0);
});

async function agentProposal(key: string, mode = 'approvers') {
  const p = await readyPr(key); setMode(mode);
  const own = addIssue(h!, `${key}0`, { assigneeAgentId: OPERATOR_AGENT });
  p.issue.isPrivate = true; own.isPrivate = mode === 'approvers';
  const r = await run(TOOL, p.args, ctx(OPERATOR_AGENT, own.id));
  assert.equal(data(r)?.status, 'awaiting_approval', JSON.stringify(r));
  return { ...p, own, id: data(r).actionId as string };
}

ok('agent-approved actions keep working on a private task', async () => {
  const p = await agentProposal('ENG-930');
  const head = p.pr.lastMergeSourceCommit!.commitId;
  assert.equal((await run('ado_pr_approval_post', { actionId: p.id, decision: 'approve', headCommit: head }, ctx(CEO))).error, undefined);
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal(p.pr.status, 'completed'); assert.equal((await action(p.id)).status, 'applied'); assert.equal(cardsOn(p.own.id).length, 0);
  // The checkout is private, so the plugin holds its id only, and the action is bound to that.
  assert.equal((await action(p.id)).issue_id, p.own.id);
});

ok('a protected pipeline run is bound to a private checked-out task by its id', async () => {
  setMode('approvers');
  const own = addIssue(h!, 'ENG-933', { assigneeAgentId: OPERATOR_AGENT, isPrivate: true });
  const r = await run('ado_pipeline_run_create', { pipelineId: 7, branch: 'main', reason: 'release' }, ctx(OPERATOR_AGENT, own.id));
  assert.equal(data(r)?.status, 'awaiting_approval', JSON.stringify(r));
  assert.equal((await action(data(r).actionId)).issue_id, own.id);
});

ok('a late approval on a private task is ended with a safe notice, not escalated to an unreadable card', async () => {
  const p = await agentProposal('ENG-931'); p.own.title = 'Private title';
  h!.now.t += 16 * 60_000; h!.failReads.task = 1;
  await settleApprovedActions(svc, run);
  assert.equal((await action(p.id)).status, 'awaiting_approval', 'a failed check decides nothing');
  for (let i = 0; i < 3; i++) await settleApprovedActions(svc, run);
  assert.equal(cardsOn(p.own.id).length, 0); assert.equal((await action(p.id)).status, 'expired');
  const notes = p.own.comments.filter((c) => /open task/.test(c)); assert.equal(notes.length, 1); assert.doesNotMatch(notes[0]!, /Private title|escalated/);
  assert.equal((await apply(p.id)).error, 'action_expired');
  assert.equal(merges(p.prId), 0);
});

ok('dual control: an approver cannot hand an action to a person on a task that became private', async () => {
  const p = await agentProposal('ENG-932', 'both'); p.own.isPrivate = true;
  const r = await run('ado_pr_approval_post', { actionId: p.id, decision: 'approve', headCommit: p.pr.lastMergeSourceCommit!.commitId }, ctx(CEO));
  assert.equal(r.error, 'task_unreadable', JSON.stringify(r));
  assert.equal(cardsOn(p.own.id).length, 0); assert.equal((await action(p.id)).status, 'expired');
  assert.equal(p.own.comments.filter((c) => /open task/.test(c)).length, 1);
});

ok('an accepted card on an open task is applied in the background exactly once', async () => {
  const c = await carded('ENG-940'); decide(c.card, 'accepted');
  const counts = [await settleApprovedActions(svc, run), await settleApprovedActions(svc, run)];
  assert.deepEqual(counts, [1, 0]); assert.equal(c.pr.status, 'completed'); assert.equal(merges(c.prId), 1);
  assert.equal(c.issue.comments.filter((x) => /was applied/.test(x)).length, 1);
});

for (const kind of ['private', 'cards', 'cards-in-apply', 'task'] as const) ok(`a failed background read (${kind}) spends nothing, is recorded once per reason, and a later read applies once`, async () => {
  const c = await carded(`ENG-95${['private', 'cards', 'cards-in-apply', 'task'].indexOf(kind)}`); const card = decide(c.card, 'accepted');
  const reason = { private: 'task_unreadable', cards: 'card_list_failed', 'cards-in-apply': 'card_list_failed', task: 'task_read_failed' }[kind];
  const original = h!.host.issues.interactions; const legacy = h!.host.issues.interaction;
  const breakIt = () => {
    if (kind === 'private') c.issue.isPrivate = true;
    if (kind === 'cards') h!.failReads.cards = 1;
    if (kind === 'task') { h!.interactions.delete(c.card); h!.failReads.task = 1; }
    if (kind === 'cards-in-apply') {
      // The first read of the tick works and the read inside the apply fails.
      let k = 0; const second = <T>(f: () => Promise<T>) => { if (++k === 2) throw new Error('private-host-detail'); return f(); };
      h!.host.issues.interactions = async (a, b) => second(() => original(a, b)); h!.host.issues.interaction = async (a, b, d) => second(() => legacy(a, b, d));
    }
  };
  const mend = () => { c.issue.isPrivate = false; h!.interactions.set(c.card, card); h!.host.issues.interactions = original; h!.host.issues.interaction = legacy; };
  for (let i = 0; i < 3; i++) {
    breakIt(); assert.equal(await settleApprovedActions(svc, run), 0); mend();
    assert.equal(await effect(`action:${c.id}:settled`), 0, 'no settled key'); assert.equal(await effect(`apply:${c.id}`), 0, 'the approval is not consumed');
    assert.equal((await action(c.id)).status, 'awaiting_confirmation');
  }
  assert.deepEqual(await audits(c.id), [`waiting:${reason}`], 'one record per action and reason');
  assert.equal(h!.logs.filter((l) => l.includes(c.id) && l.includes(reason)).length, 1);
  assert.ok(!h!.logs.some((l) => l.includes('private-host-detail') && l.includes(c.id)));
  if (kind === 'private') { h!.failReads.cards = 1; await settleApprovedActions(svc, run); assert.equal((await audits(c.id)).length, 2, 'a new reason is recorded'); }
  assert.equal(await settleApprovedActions(svc, run), 1); assert.equal(await settleApprovedActions(svc, run), 0);
  assert.equal(c.pr.status, 'completed'); assert.equal(merges(c.prId), 1); assert.equal(await effect(`action:${c.id}:settled`), 1);
});

ok('proposing again from an open task replaces an approval whose card cannot be read; the old card can never apply', async () => {
  const c = await carded('ENG-960'); c.issue.isPrivate = true;
  const open = addIssue(h!, 'ENG-961', { assigneeAgentId: OPERATOR_AGENT });
  const privateTask = addIssue(h!, 'ENG-962', { assigneeAgentId: OPERATOR_AGENT, isPrivate: true });
  assert.equal((await run(TOOL, c.args, ctx(OPERATOR_AGENT, privateTask.id))).error, 'task_unreadable');
  assert.equal((await action(c.id)).status, 'awaiting_confirmation', 'a refused proposal leaves the old action alone');
  c.issue.isPrivate = false; h!.failReads.cards = 1;
  assert.equal(data(await run(TOOL, c.args, ctx(OPERATOR_AGENT, open.id))).actionId, c.id, 'a failed read is not a reason to replace it');
  assert.equal((await action(c.id)).status, 'awaiting_confirmation'); c.issue.isPrivate = true;
  const r = await run(TOOL, c.args, ctx(OPERATOR_AGENT, open.id));
  assert.equal(data(r)?.status, 'awaiting_confirmation', JSON.stringify(r)); assert.notEqual(data(r).actionId, c.id);
  assert.equal((await action(c.id)).status, 'expired'); assert.equal(cardsOn(open.id).length, 1);
  c.issue.isPrivate = false; decide(c.card, 'accepted');
  assert.equal(await settleApprovedActions(svc, run), 0); assert.equal(merges(c.prId), 0);
  decide(data(r).interactionId, 'accepted');
  assert.equal(await settleApprovedActions(svc, run), 1); assert.equal(merges(c.prId), 1);
});

const RUN = 'ado_pipeline_run_create';
const queuedRuns = (branch: string) => fake.calls.filter((c) => c.method === 'POST' && /\/pipelines\/77\/runs$/.test(c.path) && JSON.stringify(c.body ?? '').includes(branch)).length;
/** A protected pipeline run (a spent action may be proposed again, so a second run is a real second effect) with an accepted card. */
async function acceptedRun(key: string) {
  h!.configs.set(COMPANY, parseConfig(baseConfig(fake, { projects: [{ projectId: fake.project.id, name: fake.project.name, protectedBranches: ['refs/heads/main'], protectedPipelines: [77] }] })));
  const issue = addIssue(h!, key, { assigneeAgentId: OPERATOR_AGENT });
  const branch = `race-${key.toLowerCase()}`; const args = { pipelineId: 77, branch, reason: 'race' };
  const r = await run(RUN, args, ctx(OPERATOR_AGENT, issue.id));
  assert.equal(data(r)?.status, 'awaiting_confirmation', JSON.stringify(r)); decide(data(r).interactionId, 'accepted');
  return { issue, branch, args, id: data(r).actionId as string };
}
/** Holds the first call of one host or database function after it has its answer, until released. */
function holdFirst(match: (...a: any[]) => boolean, target: Record<string, any>, name: string) {
  const original = target[name]; let hold = true; let release!: () => void; let reached!: () => void;
  const blocked = new Promise<void>((r) => { release = r; }); const seen = new Promise<void>((r) => { reached = r; });
  target[name] = async (...a: any[]) => { const out = await original.apply(target, a); if (hold && match(...a)) { hold = false; reached(); await blocked; } return out; };
  return { seen, release, restore: () => { release(); target[name] = original; } };
}

for (const via of ['apply', 'settle'] as const) ok(`replacement against ${via === 'apply' ? 'an apply' : 'a settle'} that already read the accepted card: the ended action is never revived and one run is queued`, async () => {
  const a = await acceptedRun(`ENG-97${via === 'apply' ? 0 : 1}`);
  const open = addIssue(h!, `${a.issue.identifier}9`, { assigneeAgentId: OPERATOR_AGENT });
  // The background step reads the card once itself; the read inside its apply is the one that matters.
  let reads = 0;
  const gate = holdFirst((_c, i) => i === a.issue.id && ++reads === (via === 'apply' ? 1 : 2), h!.host.issues as never, 'interactions');
  try {
    const applying = via === 'apply' ? run(RUN, { actionId: a.id }, ctx(OPERATOR_AGENT)) : settleApprovedActions(svc, run);
    await gate.seen; a.issue.isPrivate = true;
    const next = await run(RUN, a.args, ctx(OPERATOR_AGENT, open.id));
    assert.equal(next.error, undefined, JSON.stringify(next)); assert.notEqual(data(next).actionId, a.id);
    gate.release(); const old = await applying;
    if (via === 'apply') assert.equal((old as { error?: string }).error, 'action_expired', JSON.stringify(old));
    assert.equal((await action(a.id)).status, 'expired', 'a terminal state is final'); assert.equal(queuedRuns(a.branch), 0);
    decide(data(next).interactionId, 'accepted');
    assert.equal((await run(RUN, { actionId: data(next).actionId }, ctx(OPERATOR_AGENT))).error, undefined);
    assert.equal(queuedRuns(a.branch), 1);
  } finally { gate.restore(); }
});

ok('replacement against an apply that won: the replacement is refused and one run is queued', async () => {
  const a = await acceptedRun('ENG-972'); a.issue.isPrivate = true;
  const open = addIssue(h!, 'ENG-973', { assigneeAgentId: OPERATOR_AGENT });
  // The proposal has found the old card unreadable; then the task opens and the old action is applied.
  const gate = holdFirst((_c, i) => i === a.issue.id, h!.host.issues as never, 'readable');
  try {
    const proposing = run(RUN, a.args, ctx(OPERATOR_AGENT, open.id));
    await gate.seen; a.issue.isPrivate = false;
    assert.equal((await run(RUN, { actionId: a.id }, ctx(OPERATOR_AGENT))).error, undefined);
    gate.release();
    assert.equal((await proposing).error, 'wrong_state'); assert.equal((await action(a.id)).status, 'applied');
    assert.equal(cardsOn(open.id).length, 0); assert.equal(await liveActions(open.id), 0); assert.equal(queuedRuns(a.branch), 1);
  } finally { gate.restore(); }
});

ok('an action that is being executed cannot be expired, replaced or run again by a second caller', async () => {
  const a = await acceptedRun('ENG-974'); const t0 = h!.now.t;
  const open = addIssue(h!, 'ENG-975', { assigneeAgentId: OPERATOR_AGENT });
  const queue = holdFirst((sql: string, p?: unknown[]) => /UPDATE .*action SET status/.test(sql) && p?.[1] === a.id && p?.[2] === 'approved', h!.host.db as never, 'execute');
  try {
    const first = run(RUN, { actionId: a.id }, ctx(OPERATOR_AGENT));
    await queue.seen;
    // Approved but not claimed yet: an expiry that lands here wins, and nothing runs.
    h!.now.t = t0 + 25 * 3600_000;
    assert.equal((await run(RUN, { actionId: a.id }, ctx(OPERATOR_AGENT))).error, 'action_expired');
    h!.now.t = t0; queue.release();
    assert.equal((await first).error, 'action_expired'); assert.equal(queuedRuns(a.branch), 0); assert.equal((await action(a.id)).status, 'expired');
  } finally { queue.restore(); h!.now.t = t0; }
  // Once claimed, the row belongs to the executing call until it records the outcome.
  const b = await acceptedRun('ENG-976');
  const sent = holdFirst((sql: string, p?: unknown[]) => /UPDATE .*action SET status/.test(sql) && p?.[1] === b.id && p?.[2] === 'applying', h!.host.db as never, 'execute');
  try {
    const first = run(RUN, { actionId: b.id }, ctx(OPERATOR_AGENT)); await sent.seen;
    assert.equal(data(await run(RUN, { actionId: b.id }, ctx(OPERATOR_AGENT))).status, 'applying');
    h!.now.t = t0 + 25 * 3600_000; await run(RUN, { actionId: b.id }, ctx(OPERATOR_AGENT));
    assert.equal(await settleApprovedActions(svc, run), 0); h!.now.t = t0;
    b.issue.isPrivate = true;
    assert.equal(data(await run(RUN, b.args, ctx(OPERATOR_AGENT, open.id))).actionId, b.id, 'a running action is reused, not replaced');
    sent.release(); assert.equal((await first).error, undefined);
    assert.equal((await action(b.id)).status, 'applied'); assert.equal(queuedRuns(b.branch), 1);
    assert.equal(b.issue.comments.filter((x) => /was applied/.test(x)).length, 0, 'no outcome is announced before it is known');
  } finally { sent.restore(); h!.now.t = t0; }
});

/** Fails the write that claims the action for execution, before or after it reaches the database; `alsoRelease` fails the hand-back too. */
function breakClaim(id: string, when: 'before' | 'after', alsoRelease = false) {
  const db = h!.host.db as any; const original = db.execute; let claim = true; let release = alsoRelease;
  db.execute = async (sql: string, p?: unknown[]) => {
    if (claim && /UPDATE .*action SET status/.test(sql) && p?.[1] === id && p?.[2] === 'applying') { claim = false; if (when === 'after') await original.call(db, sql, p); throw new Error('injected'); }
    if (!claim && release && /UPDATE .*action SET status='approved'/.test(sql)) { release = false; throw new Error('injected'); }
    return original.call(db, sql, p);
  };
  return () => { db.execute = original; };
}
/** Leaves the row as a worker that stopped in the middle of an apply leaves it. */
const abandon = (id: string) => h!.pg.execute(`UPDATE ${NS}.action SET status='applying', approved_at=$2::timestamptz, result=$3::jsonb WHERE id=$1`, [id, new Date(h!.now.t).toISOString(), JSON.stringify({ claim: 'a-stopped-worker', claimedAt: new Date(h!.now.t).toISOString() })]);

for (const [when, alsoRelease] of [['before', false], ['after', false], ['after', true]] as const) for (const via of ['apply', 'settle'] as const)
  ok(`a claim that fails ${when} the write lands${alsoRelease ? ', and whose hand-back fails too,' : ''} (${via}) sends nothing and keeps the approval for one later run`, async () => {
    const a = await acceptedRun(`ENG-98${n}`); const mend = breakClaim(a.id, when, alsoRelease);
    try {
      if (via === 'apply') { const r = await run(RUN, { actionId: a.id }, ctx(OPERATOR_AGENT)); assert.equal(r.error, 'apply_not_started', JSON.stringify(r)); }
      else assert.equal(await settleApprovedActions(svc, run), 0);
    } finally { mend(); }
    assert.equal(queuedRuns(a.branch), 0); assert.equal(await effect(`action:${a.id}:settled`), 0);
    if (!alsoRelease) assert.equal((await action(a.id)).status, 'approved');
    assert.equal(await settleApprovedActions(svc, run), 1); assert.equal(await settleApprovedActions(svc, run), 0);
    assert.equal((await action(a.id)).status, 'applied'); assert.equal(queuedRuns(a.branch), 1);
    assert.equal(a.issue.comments.filter((x) => /was applied/.test(x)).length, 1);
  });

ok('a claim write that lands only after the approval was handed back is still known to have sent nothing', async () => {
  const a = await acceptedRun('ENG-1989'); const db = h!.host.db as any; const original = db.execute; let late: (() => Promise<unknown>) | null = null;
  db.execute = async (sql: string, p?: unknown[]) => {
    if (!late && /UPDATE .*action SET status/.test(sql) && p?.[1] === a.id && p?.[2] === 'applying') { late = () => original.call(db, sql, p); throw new Error('injected'); }
    return original.call(db, sql, p);
  };
  try { assert.equal((await run(RUN, { actionId: a.id }, ctx(OPERATOR_AGENT))).error, 'apply_not_started'); } finally { db.execute = original; }
  await late!(); assert.equal((await action(a.id)).status, 'applying');
  assert.equal(await settleApprovedActions(svc, run), 1);
  assert.equal((await action(a.id)).status, 'applied'); assert.equal(queuedRuns(a.branch), 1);
});

ok('recovery that read an older claim never ends the newer claim that is running now, so one run is queued', async () => {
  const a = await acceptedRun('ENG-1990'); const t0 = h!.now.t; const gate = makeGatedTools(svc);
  const claimed = async () => (await h!.pg.query<any>(`SELECT id,issue_id,tool,status,result FROM ${NS}.action WHERE id=$1`, [a.id]))[0]!;
  // The claim landed but its reply was lost, and so was the hand-back: the row keeps a claim that sent nothing.
  const mend = breakClaim(a.id, 'after', true);
  try { assert.equal((await run(RUN, { actionId: a.id }, ctx(OPERATOR_AGENT))).error, 'apply_not_started'); } finally { mend(); }
  h!.now.t = t0 + 16 * 60_000;
  const stale = await claimed(); assert.equal(stale.status, 'applying');
  await gate.recoverClaim(ctx(OPERATOR_AGENT), stale); assert.equal((await action(a.id)).status, 'approved');
  const held = holdFirst((sql: string, p?: unknown[]) => /UPDATE .*action SET status/.test(sql) && p?.[1] === a.id && p?.[2] === 'applying', h!.host.db as never, 'execute');
  try {
    const first = run(RUN, { actionId: a.id }, ctx(OPERATOR_AGENT)); await held.seen;
    const current = await claimed(); assert.notEqual(current.result.claim, stale.result.claim);
    // A second recovery acts on the row it read before the hand-back.
    await gate.recoverClaim(ctx(OPERATOR_AGENT), stale);
    // Whatever a new proposal returns is approved and applied, as a person and the plugin would do it.
    const next = await run(RUN, a.args, ctx(OPERATOR_AGENT, a.issue.id));
    if (data(next).actionId !== a.id) { decide(data(next).interactionId, 'accepted'); await run(RUN, { actionId: data(next).actionId }, ctx(OPERATOR_AGENT)); }
    held.release(); const done = await first;
    assert.equal(queuedRuns(a.branch), 1, 'the operation runs once');
    assert.equal(data(next).actionId, a.id, 'the running action is reused'); assert.equal(done.error, undefined, JSON.stringify(done));
    assert.equal((await action(a.id)).status, 'applied');
    assert.equal(a.issue.comments.filter((x) => /outcome is unknown/.test(x)).length, 0);
  } finally { held.restore(); h!.now.t = t0; }
});

ok('an approval that expires during its own apply is reused by a new proposal, however long the apply takes', async () => {
  const a = await acceptedRun('ENG-990'); const t0 = h!.now.t;
  const held = holdFirst((sql: string, p?: unknown[]) => /UPDATE .*action SET status/.test(sql) && p?.[1] === a.id && p?.[2] === 'applying', h!.host.db as never, 'execute');
  try {
    const first = run(RUN, { actionId: a.id }, ctx(OPERATOR_AGENT)); await held.seen;
    h!.now.t = t0 + 48 * 3600_000; await settleApprovedActions(svc, run);
    const again = await run(RUN, a.args, ctx(OPERATOR_AGENT, a.issue.id));
    assert.deepEqual([data(again)?.actionId, data(again)?.status], [a.id, 'applying'], JSON.stringify(again));
    held.release(); assert.equal((await first).error, undefined);
    assert.equal((await action(a.id)).status, 'applied'); assert.equal(queuedRuns(a.branch), 1);
  } finally { held.restore(); h!.now.t = t0; }
});

ok('an approval that expires just before the claim: a new proposal ends it, and the late claim runs nothing', async () => {
  const a = await acceptedRun('ENG-991'); const t0 = h!.now.t;
  const held = holdFirst((sql: string, p?: unknown[]) => /UPDATE .*action SET status/.test(sql) && p?.[1] === a.id && p?.[2] === 'approved', h!.host.db as never, 'execute');
  try {
    const first = run(RUN, { actionId: a.id }, ctx(OPERATOR_AGENT)); await held.seen;
    h!.now.t = t0 + 25 * 3600_000;
    const next = await run(RUN, a.args, ctx(OPERATOR_AGENT, a.issue.id)); assert.notEqual(data(next)?.actionId, a.id, JSON.stringify(next));
    held.release(); assert.equal((await first).error, 'action_expired'); assert.equal(queuedRuns(a.branch), 0);
    decide(data(next).interactionId, 'accepted');
    assert.equal((await run(RUN, { actionId: data(next).actionId }, ctx(OPERATOR_AGENT))).error, undefined); assert.equal(queuedRuns(a.branch), 1);
  } finally { held.restore(); h!.now.t = t0; }
});

for (const via of ['settle', 'apply', 'propose'] as const) ok(`an apply whose worker stopped is ended by ${via} as outcome unknown, only after a safe wait, and is never run again`, async () => {
  const a = await acceptedRun(`ENG-99${{ settle: 2, apply: 3, propose: 4 }[via]}`); const t0 = h!.now.t; await abandon(a.id);
  const settle = () => settleApprovedActions(svc, run);
  const touchApply = () => run(RUN, via === 'apply' ? { actionId: a.id } : a.args, ctx(OPERATOR_AGENT, a.issue.id));
  const touch = () => via === 'settle' ? settle() : touchApply();
  try {
    h!.now.t = t0 + 14 * 60_000; await touch(); assert.equal((await action(a.id)).status, 'applying', 'its owner may still be running');
    // Also past the approval's own expiry: the unknown outcome does not lapse silently.
    h!.now.t = t0 + (via === 'propose' ? 25 * 3600_000 : 16 * 60_000);
    if (via !== 'settle') { const r = await unknownOutcome(touchApply()); assert.equal(r.error, 'outcome_unknown', JSON.stringify(r)); assert.match(String(r.content), /[Cc]heck Azure DevOps before/); }
    else { await touch(); assert.equal((await action(a.id)).status, 'failed'); assert.match(a.issue.comments.join('\n'), /outcome is unknown.*[Cc]heck Azure DevOps before/); }
    assert.equal((await action(a.id)).status, 'failed'); await settleApprovedActions(svc, run);
    assert.equal(a.issue.comments.filter((x) => /outcome is unknown.*[Cc]heck Azure DevOps before/s.test(x)).length, 1);
    assert.equal((await unknownOutcome(run(RUN, { actionId: a.id }, ctx(OPERATOR_AGENT)))).error, 'outcome_unknown');
    assert.equal(queuedRuns(a.branch), 0);
    // A person may still approve a new attempt, and the card says why to look first.
    const before = cardsOn(a.issue.id).length; const next = await run(RUN, a.args, ctx(OPERATOR_AGENT, a.issue.id));
    assert.equal(next.error, undefined, JSON.stringify(next)); assert.equal(cardsOn(a.issue.id).length, before + 1); assert.equal(queuedRuns(a.branch), 0);
    assert.match(h!.interactions.get(data(next).interactionId)!.prompt, /earlier attempt.*unknown/i);
  } finally { h!.now.t = t0; }
});

ok('an apply left behind by an earlier plugin version (apply key, still approved) is not run again', async () => {
  const a = await acceptedRun('ENG-995'); const t0 = h!.now.t;
  await svc.store.once(COMPANY, `apply:${a.id}`, new Date(t0).toISOString());
  try {
    assert.equal(data(await run(RUN, { actionId: a.id }, ctx(OPERATOR_AGENT))).status, 'applying');
    h!.now.t = t0 + 16 * 60_000; assert.equal((await unknownOutcome(run(RUN, { actionId: a.id }, ctx(OPERATOR_AGENT)))).error, 'outcome_unknown');
    assert.equal(queuedRuns(a.branch), 0); assert.equal((await action(a.id)).status, 'failed');
  } finally { h!.now.t = t0; }
});

ok('a run that was sent but could not be recorded is reported as sent, never as failed or retried', async () => {
  const a = await acceptedRun('ENG-996'); const t0 = h!.now.t; const db = h!.host.db as any; const original = db.execute;
  db.execute = async (sql: string, p?: unknown[]) => { if (/UPDATE .*action SET status/.test(sql) && p?.[1] === a.id && p?.[2] === 'applied') throw new Error('injected'); return original.call(db, sql, p); };
  try {
    const r = await unknownOutcome(run(RUN, { actionId: a.id }, ctx(OPERATOR_AGENT)));
    assert.equal(r.error, 'outcome_unrecorded', JSON.stringify(r)); assert.match(String(r.content), /queued.*[Cc]heck Azure DevOps before/s);
  } finally { db.execute = original; }
  try {
    assert.equal((await action(a.id)).status, 'applying');
    h!.now.t = t0 + 16 * 60_000; await settleApprovedActions(svc, run);
    assert.equal((await action(a.id)).status, 'failed'); assert.equal(queuedRuns(a.branch), 1);
  } finally { h!.now.t = t0; }
});

test('a tool step that returns nothing leaves the boundary as a clear error, never null or an empty object', () => {
  for (const out of [undefined, null, {}, { data: null }]) {
    const r = finish(out as never);
    assert.equal(r?.error, 'empty_result'); assert.match(String(r.content), /outcome is unknown/);
  }
  assert.deepEqual(finish({ content: 'done' }), { content: 'done' });
  assert.deepEqual(finish({ data: { a: 1 } }), { data: { a: 1 } });
});

// A person's approval that could not be applied at once is retried from the same approval.
const applied = (issue: { comments: string[] }) => issue.comments.filter((x) => /was applied/.test(x)).length;
const personCard = async (id: string) => (await action(id)).interaction_id!;
/** An agent approval that timed out, went to a person and was accepted. */
async function escalated(key: string, mode = 'approvers') {
  setMode(mode);
  const p = await readyPr(key);
  const r = await run(TOOL, p.args, ctx(OPERATOR_AGENT));
  assert.equal(data(r)?.status, 'awaiting_approval', JSON.stringify(r));
  const id = data(r).actionId as string;
  h!.now.t += 16 * 60_000; await settleApprovedActions(svc, run);
  assert.equal((await action(id)).status, 'escalated');
  const card = await personCard(id); decide(card, 'accepted');
  return { ...p, id, card };
}
/** Accepted by a person, then left `approved` because the claim could not be written. */
async function stalled(key: string, mode = 'approvers') {
  const e = await escalated(key, mode); const mend = breakClaim(e.id, 'before');
  try { assert.equal((await apply(e.id)).error, 'apply_not_started'); } finally { mend(); }
  assert.equal((await action(e.id)).status, 'approved');
  return e;
}
const appliedOnce = async (e: { id: string; prId: number; issue: { comments: string[] } }, comments = 1) => {
  await settleApprovedActions(svc, run);
  assert.equal((await action(e.id)).status, 'applied'); assert.equal(merges(e.prId), 1); assert.equal(applied(e.issue), comments);
};

for (const mode of ['approvers', 'both']) ok(`${mode} mode: after a person accepted, a claim that could not be written is retried and applied once`, async () => {
  const e = await escalated(`ENG-70${mode === 'both' ? 1 : 0}`, mode);
  const mend = breakClaim(e.id, 'before');
  try { assert.equal(await settleApprovedActions(svc, run), 0); } finally { mend(); }
  assert.equal(applied(e.issue), 0);
  assert.equal(await settleApprovedActions(svc, run), 1);
  await appliedOnce(e);
});

ok('after a person accepted, a recheck that answers not_ready is retried without an agent approval and applied once', async () => {
  const e = await escalated('ENG-702'); const green = fake.evaluations.get(e.prId)!;
  fake.evaluations.set(e.prId, [{ status: 'running', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  for (let i = 0; i < 2; i++) { const r = await apply(e.id); assert.equal(r.error, 'not_ready', JSON.stringify(r)); }
  await settleApprovedActions(svc, run); await settleApprovedActions(svc, run);
  assert.equal(applied(e.issue), 0, 'nothing ran'); assert.equal(merges(e.prId), 0);
  fake.evaluations.set(e.prId, green);
  assert.equal((await apply(e.id)).error, undefined);
  await appliedOnce(e, 0);
});

ok('after a person accepted, a temporary Azure DevOps error in the recheck is retried by the background job and applied once', async () => {
  const e = await escalated('ENG-703');
  fake.fail(new RegExp(`GET .*/pullrequests/${e.prId}$`, 'i'), 503, 100);
  try { assert.equal(await settleApprovedActions(svc, run), 0); } finally { fake.failures.length = 0; }
  assert.equal(applied(e.issue), 0); assert.equal((await action(e.id)).status, 'escalated', 'a failed fresh-evidence check does not record human approval');
  assert.equal(await settleApprovedActions(svc, run), 1);
  await appliedOnce(e);
});

ok('a retry after a person accepted refuses a card that is pending, rejected, withdrawn, missing, unreadable or accepted by an agent', async () => {
  const cases: Array<[string, (e: Awaited<ReturnType<typeof stalled>>) => void, string | undefined]> = [
    ['ENG-710', (e) => Object.assign(h!.interactions.get(e.card)!, { status: 'pending', outcome: null }), undefined],
    ['ENG-711', (e) => decide(e.card, 'rejected'), 'action_rejected'],
    ['ENG-712', (e) => decide(e.card, 'withdrawn', 'cancelled'), 'action_expired'],
    ['ENG-713', (e) => { h!.interactions.delete(e.card); }, 'card_list_empty'],
    ['ENG-714', (e) => { e.issue.isPrivate = true; }, 'task_unreadable'],
    ['ENG-715', (e) => { Object.assign(h!.interactions.get(e.card)!, { resolvedByAgentId: CEO }); }, 'action_resolved_by_agent'],
  ];
  for (const [key, change, code] of cases) {
    const e = await stalled(key); change(e);
    const post = await run('ado_pr_approval_post', { actionId: e.id, decision: 'approve', headCommit: e.pr.lastMergeSourceCommit!.commitId }, ctx(CEO));
    assert.equal(post.error, 'wrong_state', `${key}: an agent cannot decide a person's card ${JSON.stringify(post)}`);
    const r = await apply(e.id);
    assert.equal(r.error, code, `${key}: ${JSON.stringify(r)}`);
    if (!code) assert.match(String(r.content), /waiting for a person/);
    await settleApprovedActions(svc, run);
    assert.equal(merges(e.prId), 0, key); assert.equal(applied(e.issue), 0, key);
  }
});

ok('both mode still needs the agent and then the person, also on a retry', async () => {
  setMode('both'); const p = await readyPr('ENG-716');
  const id = data(await run(TOOL, p.args, ctx(OPERATOR_AGENT))).actionId as string;
  assert.match(String((await apply(id)).content), /waiting for an approver/);
  assert.equal((await run('ado_pr_approval_post', { actionId: id, decision: 'approve', headCommit: p.pr.lastMergeSourceCommit!.commitId }, ctx(CEO))).error, undefined);
  assert.match(String((await apply(id)).content), /waiting for a person/); assert.equal(merges(p.prId), 0);
  decide(await personCard(id), 'accepted');
  const mend = breakClaim(id, 'before');
  try { assert.equal((await apply(id)).error, 'apply_not_started'); } finally { mend(); }
  Object.assign(h!.interactions.get(await personCard(id))!, { status: 'pending', outcome: null });
  assert.match(String((await apply(id)).content), /waiting for a person/); assert.equal(merges(p.prId), 0);
});

ok('the background job says an action was applied only when its status is applied', async () => {
  const c = await carded('ENG-717'); decide(c.card, 'accepted');
  const original = h!.host.issues.interactions; let k = 0;
  // The first read of the tick finds the card accepted; the read inside the apply finds it pending.
  h!.host.issues.interactions = async (a, b) => { const list = await original(a, b); return ++k === 2 ? list.map((x) => ({ ...x, status: 'pending', outcome: null })) : list; };
  try { assert.equal(await settleApprovedActions(svc, run), 0); } finally { h!.host.issues.interactions = original; }
  assert.equal(applied(c.issue), 0); assert.equal(await effect(`action:${c.id}:settled`), 0);
  assert.equal(await settleApprovedActions(svc, run), 1); assert.equal(applied(c.issue), 1);
});

/** A protected run accepted by a person and left `approved` by a failed claim write. */
async function stalledRun(key: string) {
  const a = await acceptedRun(key); const mend = breakClaim(a.id, 'before');
  try { assert.equal((await run(RUN, { actionId: a.id }, ctx(OPERATOR_AGENT))).error, 'apply_not_started'); } finally { mend(); }
  return { ...a, card: await personCard(a.id) };
}

for (const lost of ['card', 'task'] as const) ok(`a new proposal replaces an approved action whose ${lost} can no longer be read; only the new one runs`, async () => {
  const a = await stalledRun(`ENG-72${lost === 'card' ? 0 : 1}`);
  const open = addIssue(h!, `${a.issue.identifier}9`, { assigneeAgentId: OPERATOR_AGENT });
  h!.failReads.cards = 1;
  assert.equal(data(await run(RUN, a.args, ctx(OPERATOR_AGENT, open.id))).actionId, a.id, 'a failed read is not a reason to replace it');
  assert.equal((await action(a.id)).status, 'approved');
  const card = h!.interactions.get(a.card)!;
  if (lost === 'card') h!.interactions.delete(a.card); else a.issue.isPrivate = true;
  const next = await run(RUN, a.args, ctx(OPERATOR_AGENT, open.id));
  assert.notEqual(data(next)?.actionId, a.id, JSON.stringify(next)); assert.equal((await action(a.id)).status, 'expired');
  h!.interactions.set(a.card, card); a.issue.isPrivate = false;
  assert.equal((await run(RUN, { actionId: a.id }, ctx(OPERATOR_AGENT))).error, 'action_expired'); assert.equal(queuedRuns(a.branch), 0);
  decide(data(next).interactionId, 'accepted');
  await settleApprovedActions(svc, run); assert.equal(queuedRuns(a.branch), 1);
});

ok('an apply that already read the card cannot run an action that a new proposal replaced', async () => {
  const a = await stalledRun('ENG-722');
  const open = addIssue(h!, 'ENG-723', { assigneeAgentId: OPERATOR_AGENT });
  const held = holdFirst((sql: string, p?: unknown[]) => /UPDATE .*action SET status/.test(sql) && p?.[1] === a.id && p?.[2] === 'approved', h!.host.db as never, 'execute');
  try {
    const old = run(RUN, { actionId: a.id }, ctx(OPERATOR_AGENT)); await held.seen; a.issue.isPrivate = true;
    const next = await run(RUN, a.args, ctx(OPERATOR_AGENT, open.id)); assert.notEqual(data(next)?.actionId, a.id, JSON.stringify(next));
    held.release(); assert.equal((await old).error, 'action_expired'); assert.equal(queuedRuns(a.branch), 0);
    decide(data(next).interactionId, 'accepted');
    await settleApprovedActions(svc, run); assert.equal(queuedRuns(a.branch), 1);
  } finally { held.restore(); }
});

ok('an agent approval is not replaced, and still applies on a private task', async () => {
  setMode('approvers'); const p = await agentProposal('ENG-724');
  assert.equal((await run('ado_pr_approval_post', { actionId: p.id, decision: 'approve', headCommit: p.pr.lastMergeSourceCommit!.commitId }, ctx(CEO))).error, undefined);
  const again = await run(TOOL, p.args, ctx(OPERATOR_AGENT, p.own.id));
  assert.equal(data(again)?.actionId, p.id, JSON.stringify(again));
  assert.equal(await settleApprovedActions(svc, run), 1); assert.equal(merges(p.prId), 1);
});

ok('an approved action marked as being applied by an earlier version is not replaced', async () => {
  const a = await stalledRun('ENG-725');
  await svc.store.once(COMPANY, `apply:${a.id}`, new Date(h!.now.t).toISOString());
  h!.interactions.delete(a.card);
  assert.equal(data(await run(RUN, a.args, ctx(OPERATOR_AGENT, a.issue.id))).actionId, a.id);
  assert.equal((await action(a.id)).status, 'approved');
});

ok('a failed recovery logs a fixed code and none of the database error', async () => {
  const a = await acceptedRun('ENG-730'); const t0 = h!.now.t; await abandon(a.id);
  const db = h!.host.db as any; const original = db.execute;
  db.execute = async (sql: string, p?: unknown[]) => { if (/UPDATE .*action SET status/.test(sql) && p?.[1] === a.id) throw new Error('private-host-detail: database'); return original.call(db, sql, p); };
  try { h!.now.t = t0 + 16 * 60_000; await settleApprovedActions(svc, run); } finally { db.execute = original; h!.now.t = t0; }
  const lines = h!.logs.filter((l) => l.includes(a.id) && /could not be settled/.test(l));
  assert.equal(lines.length, 1); assert.match(lines[0]!, /recovery_failed/); assert.doesNotMatch(lines[0]!, /private-host-detail/);
});

ok('the background job says that an unrecorded action ran and Azure DevOps must be checked', async () => {
  const a = await acceptedRun('ENG-731'); const db = h!.host.db as any; const original = db.execute;
  db.execute = async (sql: string, p?: unknown[]) => { if (/UPDATE .*action SET status/.test(sql) && p?.[1] === a.id && p?.[2] === 'applied') throw new Error('injected'); return original.call(db, sql, p); };
  try { await settleApprovedActions(svc, run); } finally { db.execute = original; }
  assert.equal(queuedRuns(a.branch), 1);
  const note = a.issue.comments.join('\n');
  assert.doesNotMatch(note, /could not be applied/);
  assert.match(note.slice(0, 300), /action ran, but its result was not saved\. Check Azure DevOps before trying again\./);
});

for (const via of ['both', 'escalation'] as const) ok(`the ${via} card warns that an earlier attempt was interrupted`, async () => {
  setMode(via === 'both' ? 'both' : 'approvers'); const p = await readyPr(`ENG-74${via === 'both' ? 0 : 1}`);
  const first = data(await run(TOOL, p.args, ctx(OPERATOR_AGENT))).actionId as string;
  await abandon(first); h!.now.t += 16 * 60_000; await settleApprovedActions(svc, run);
  assert.equal((await action(first)).status, 'failed');
  const id = data(await run(TOOL, p.args, ctx(OPERATOR_AGENT))).actionId as string;
  assert.notEqual(id, first);
  if (via === 'both') assert.equal((await run('ado_pr_approval_post', { actionId: id, decision: 'approve', headCommit: p.pr.lastMergeSourceCommit!.commitId }, ctx(CEO))).error, undefined);
  else { h!.now.t += 16 * 60_000; await settleApprovedActions(svc, run); }
  assert.match(h!.interactions.get(await personCard(id))!.prompt, /earlier attempt.*unknown/i);
});

ok('a background apply that is not ready yet is reported once as pending, and the later success is announced once', async () => {
  const e = await escalated('ENG-750'); const green = fake.evaluations.get(e.prId)!;
  const pending = () => e.issue.comments.filter((x) => /could not be applied yet: not_ready.*stays pending/s.test(x)).length;
  fake.evaluations.set(e.prId, [{ status: 'running', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  for (let i = 0; i < 3; i++) assert.equal(await settleApprovedActions(svc, run), 0);
  assert.equal(pending(), 1, e.issue.comments.join('\n')); assert.equal(applied(e.issue), 0);
  assert.equal(await effect(`action:${e.id}:settled`), 0); assert.equal((await action(e.id)).status, 'escalated', 'pending evidence does not make the human decision durable approval');
  assert.equal((await audits(e.id)).filter((x) => x === 'waiting:not_ready').length, 1);
  fake.evaluations.set(e.prId, green);
  assert.equal(await settleApprovedActions(svc, run), 1); assert.equal(await settleApprovedActions(svc, run), 0);
  await appliedOnce(e); assert.equal(pending(), 1); assert.equal(await effect(`action:${e.id}:settled`), 1);
});

const notices = (e: { issue: { comments: string[] } }, pattern: RegExp) => e.issue.comments.filter((x) => pattern.test(x)).length;
for (const status of ['awaiting_confirmation', 'escalated']) ok(`a refusal that leaves the action ${status} is reported once as pending, and the later success is announced once`, async () => {
  let e: Awaited<ReturnType<typeof escalated>>;
  if (status === 'escalated') e = await escalated('ENG-760');
  else { const c = await carded('ENG-761'); decide(c.card, 'accepted'); e = c; }
  const config = h!.configs.get(COMPANY)!;
  h!.configs.set(COMPANY, { ...config, roles: { ...config.roles, operatorAgentIds: [] } });
  try { for (let i = 0; i < 3; i++) assert.equal(await settleApprovedActions(svc, run), 0); } finally { h!.configs.set(COMPANY, config); }
  assert.equal((await action(e.id)).status, status);
  assert.equal(notices(e, /could not be applied yet: role_denied.*stays pending/s), 1, e.issue.comments.join('\n'));
  assert.equal(await effect(`action:${e.id}:settled`), 0);
  assert.equal(await settleApprovedActions(svc, run), 1); assert.equal(await settleApprovedActions(svc, run), 0);
  await appliedOnce(e); assert.equal(notices(e, /could not be applied/), 1); assert.equal(await effect(`action:${e.id}:settled`), 1);
});

ok('a refusal that ends the action is still reported once and settled', async () => {
  const c = await carded('ENG-762'); decide(c.card, 'rejected');
  for (let i = 0; i < 3; i++) await settleApprovedActions(svc, run);
  assert.equal((await action(c.id)).status, 'rejected');
  assert.equal(notices(c, /could not be applied: action_rejected/), 1); assert.equal(notices(c, /stays pending/), 0);
  assert.equal(await effect(`action:${c.id}:settled`), 1);
});

// An action the background job already reported on its task must never run afterwards: an earlier version could report it and leave it pending.
/** What an earlier version left behind: the action still pending, and its one report already made. */
const reported = (id: string) => svc.store.once(COMPANY, `action:${id}:settled`, new Date(h!.now.t).toISOString());
const retired = (e: { issue: { comments: string[] } }) => notices(e, /earlier notice.*will not be used.*Check Azure DevOps/s);

for (const via of ['settle', 'apply'] as const) for (const status of ['approved', 'awaiting_confirmation', 'escalated']) ok(`a reported action still ${status} is ended by ${via === 'apply' ? 'a direct apply' : 'the background job'} and never runs`, async () => {
  let e: Awaited<ReturnType<typeof escalated>>;
  const key = `ENG-8${via === 'apply' ? 1 : 0}${['approved', 'awaiting_confirmation', 'escalated'].indexOf(status)}`;
  if (status === 'approved') e = await stalled(key);
  else if (status === 'escalated') e = await escalated(key);
  else { const c = await carded(key); decide(c.card, 'accepted'); e = c; }
  assert.equal((await action(e.id)).status, status); await reported(e.id);
  for (let i = 0; i < 3; i++) {
    if (via === 'settle') await settleApprovedActions(svc, run);
    else assert.equal((await apply(e.id)).error, 'action_expired');
  }
  assert.equal(merges(e.prId), 0); assert.equal((await action(e.id)).status, 'expired');
  assert.equal(retired(e), 1, e.issue.comments.join('\n')); assert.equal(notices(e, /action was applied:/), 0);
});

ok('a reported action does not block a new proposal, and only the new one runs', async () => {
  const a = await stalledRun('ENG-820'); await reported(a.id);
  const next = await run(RUN, a.args, ctx(OPERATOR_AGENT, a.issue.id));
  assert.notEqual(data(next)?.actionId, a.id, JSON.stringify(next)); assert.equal((await action(a.id)).status, 'expired'); assert.equal(retired(a), 1);
  decide(data(next).interactionId, 'accepted'); await settleApprovedActions(svc, run);
  assert.equal(queuedRuns(a.branch), 1);
});

ok('ending a reported standing action releases its pipeline lease', async () => {
  const a = await stalledRun('ENG-821'); await reported(a.id);
  await h!.pg.execute(`UPDATE ${NS}.action SET gate_mode='standing_policy' WHERE id=$1`, [a.id]);
  await h!.pg.execute(`INSERT INTO ${NS}.standing_policy_lease (company_id,pipeline_id,action_id,state,claimed_at) VALUES ($1,77,$2,'approved',$3::timestamptz)`, [COMPANY, a.id, new Date(h!.now.t).toISOString()]);
  await settleApprovedActions(svc, run);
  assert.equal((await action(a.id)).status, 'expired'); assert.equal(queuedRuns(a.branch), 0);
  assert.equal((await h!.pg.query(`SELECT 1 FROM ${NS}.standing_policy_lease WHERE action_id=$1`, [a.id])).length, 0);
});

for (const other of ['still applying', 'already applied', 'handed back'] as const) ok(`a background refusal while another call has the action ${other} does not settle it`, async () => {
  const c = await carded(`ENG-83${['still applying', 'already applied', 'handed back'].indexOf(other)}`); decide(c.card, 'accepted');
  const green = fake.evaluations.get(c.prId)!;
  let held: ReturnType<typeof holdFirst> | undefined; let second: ReturnType<typeof apply> | undefined; let mend = () => {};
  // The job's own apply is refused; before the job looks at the action again, another call claims it.
  const racing: typeof run = async (name, args, at) => {
    fake.evaluations.set(c.prId, [{ status: 'running', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
    const out = await run(name, args, at);
    assert.equal(out.error, 'not_ready', JSON.stringify(out)); fake.evaluations.set(c.prId, green);
    held = holdFirst((sql: string, p?: unknown[]) => /UPDATE .*action SET status/.test(sql) && p?.[1] === c.id && p?.[2] === 'applying', h!.host.db as never, 'execute');
    if (other === 'handed back') {
      // The other call's claim lands but its reply and its own hand-back are lost: it is given back at the next look.
      held.restore(); held = undefined; mend = breakClaim(c.id, 'after', true);
      assert.equal((await apply(c.id)).error, 'apply_not_started');
    } else {
      second = apply(c.id); await held.seen;
      if (other === 'already applied') { held.release(); assert.equal((await second).error, undefined); }
    }
    return out;
  };
  try {
    assert.equal(await settleApprovedActions(svc, racing), 0);
    mend();
    assert.equal(await effect(`action:${c.id}:settled`), 0); assert.equal(notices(c, /could not be applied/), 0, c.issue.comments.join('\n'));
    held?.release(); if (second) assert.equal((await second).error, undefined);
    if (other === 'handed back') assert.equal(await settleApprovedActions(svc, run), 1);
    assert.equal((await action(c.id)).status, 'applied'); assert.equal(merges(c.prId), 1); assert.equal(retired(c), 0);
  } finally { mend(); held?.restore(); }
});

/** A protected run whose first attempt was interrupted, and the second attempt proposed after it. */
async function secondAttempt(key: string) {
  const a = await acceptedRun(key); await abandon(a.id); h!.now.t += 16 * 60_000; await settleApprovedActions(svc, run);
  assert.equal((await action(a.id)).status, 'failed');
  const next = data(await run(RUN, a.args, ctx(OPERATOR_AGENT, a.issue.id)));
  return { ...a, second: next.actionId as string, card: next.interactionId as string };
}
for (const [i, end] of (['lapsed', 'rejected', 'replaced'] as const).entries()) ok(`the interrupted warning is kept when the next attempt is ${end}`, async () => {
  const a = await secondAttempt(`ENG-84${i}`);
  if (end === 'lapsed') h!.now.t += 25 * 3600_000;
  if (end === 'rejected') { decide(a.card, 'rejected'); await settleApprovedActions(svc, run); h!.now.t += 31 * 60_000; }
  if (end === 'replaced') { h!.interactions.delete(a.card); h!.now.t += 60_000; }
  const third = data(await run(RUN, a.args, ctx(OPERATOR_AGENT, a.issue.id)));
  assert.notEqual(third.actionId, a.second);
  assert.match(h!.interactions.get(third.interactionId)!.prompt, /earlier attempt.*unknown/i);
});

ok('the interrupted warning ends with an attempt that was applied', async () => {
  const a = await secondAttempt('ENG-843'); h!.now.t += 60_000;
  decide(a.card, 'accepted'); await settleApprovedActions(svc, run); assert.equal((await action(a.second)).status, 'applied');
  const third = data(await run(RUN, a.args, ctx(OPERATOR_AGENT, a.issue.id)));
  assert.doesNotMatch(h!.interactions.get(third.interactionId)!.prompt, /earlier attempt/i);
});

const failPattern = /may have been made: check Azure DevOps before trying again/i;
ok('a transient error that ends the action is reported, with advice to check Azure DevOps', async () => {
  const e = await escalated('ENG-850'); const green = fake.evaluations.get(e.prId)!;
  fake.evaluations.set(e.prId, [{ status: 'running', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }]);
  await settleApprovedActions(svc, run); assert.equal(notices(e, /stays pending/), 1);
  fake.evaluations.set(e.prId, green); fake.fail(new RegExp(`PATCH .*/pullrequests/${e.prId}$`, 'i'), 503, 100);
  try { for (let i = 0; i < 3; i++) await settleApprovedActions(svc, run); } finally { fake.failures.length = 0; }
  assert.equal((await action(e.id)).status, 'failed');
  assert.equal(notices(e, failPattern), 1, e.issue.comments.join('\n')); assert.equal(applied(e.issue), 0);
  assert.equal(await effect(`action:${e.id}:settled`), 1);
});

/** Fails the next n comments the plugin posts. */
function breakComments(times: number) {
  const issuesApi = h!.host.issues; const original = issuesApi.comment;
  issuesApi.comment = async (c, id, body) => { if (times > 0) { times--; throw new Error('injected'); } return original(c, id, body); };
  return () => { issuesApi.comment = original; };
}
for (const via of ['settle', 'apply'] as const) ok(`a correction that could not be posted by ${via} is posted by a later tick, once`, async () => {
  const e = await stalled(`ENG-86${via === 'settle' ? 0 : 1}`); await reported(e.id);
  const mend = breakComments(2);
  try {
    if (via === 'settle') await settleApprovedActions(svc, run); else assert.equal((await apply(e.id)).error, 'action_expired');
    assert.equal(retired(e), 0); assert.equal((await action(e.id)).status, 'expired');
    await settleApprovedActions(svc, run); assert.equal(retired(e), 0);
  } finally { mend(); }
  for (let i = 0; i < 3; i++) await settleApprovedActions(svc, run);
  assert.equal(retired(e), 1, e.issue.comments.join('\n')); assert.equal(merges(e.prId), 0); assert.equal((await action(e.id)).status, 'expired');
});

ok('a lease that cannot be released neither loses the correction nor stops the tick', async () => {
  const a = await stalledRun('ENG-862'); await reported(a.id);
  await h!.pg.execute(`UPDATE ${NS}.action SET gate_mode='standing_policy' WHERE id=$1`, [a.id]);
  const later = await carded('ENG-863'); decide(later.card, 'accepted');
  const db = h!.host.db as any; const original = db.execute;
  db.execute = async (sql: string, p?: unknown[]) => { if (/DELETE FROM .*standing_policy_lease/.test(sql)) throw new Error('injected'); return original.call(db, sql, p); };
  try { await settleApprovedActions(svc, run); } finally { db.execute = original; }
  assert.equal(retired(a), 1); assert.equal(merges(later.prId), 1);
});

for (const [i, [code, status]] of ([['effect_unrecorded', 'applying'], ['effect_audit_unrecorded', 'applied']] as const).entries()) ok(`${code} is reported as a run that happened`, async () => {
  const c = await carded(`ENG-87${i}`); decide(c.card, 'accepted');
  const unrecorded: typeof run = async () => {
    await h!.pg.execute(`UPDATE ${NS}.action SET status=$2 WHERE id=$1`, [c.id, status]);
    return { error: code, content: 'Pipeline run 7 was queued.' };
  };
  await settleApprovedActions(svc, unrecorded);
  assert.equal(notices(c, /could not be applied/), 0, c.issue.comments.join('\n'));
  assert.equal(notices(c, /action ran, but its result was not saved\. Check Azure DevOps before trying again\./), 1);
});

ok('a posted correction is not posted again after housekeeping removed the old keys', async () => {
  const e = await stalled('ENG-880'); await reported(e.id); const t0 = h!.now.t;
  await settleApprovedActions(svc, run); assert.equal(retired(e), 1);
  h!.now.t += 181 * 86400_000;
  try { await housekeeping(h!.host); await settleApprovedActions(svc, run); } finally { h!.now.t = t0; }
  assert.equal(retired(e), 1, e.issue.comments.join('\n'));
});

ok('corrections that can never be posted do not block newer ones', async () => {
  const e = await stalled('ENG-881'); await reported(e.id);
  const broken = addIssue(h!, 'ENG-882');
  // Twenty older retired actions whose comment always fails.
  await h!.pg.execute(`INSERT INTO ${NS}.action (id,company_id,issue_id,agent_id,run_id,tool,args_hash,args_redacted,risk_class,status,created_at,expires_at,idempotency_key,gate_mode,result)
    SELECT gen_random_uuid(),company_id,$2,agent_id,run_id,tool,args_hash,args_redacted,risk_class,'expired',created_at - interval '1 day',expires_at,idempotency_key || ':broken' || g,gate_mode,'{"error":"already_reported"}'::jsonb
    FROM ${NS}.action, generate_series(1,20) g WHERE id=$1`, [e.id, broken.id]);
  const issuesApi = h!.host.issues; const original = issuesApi.comment;
  // The newer correction fails once too, so it has to come through the retry.
  let first = true;
  issuesApi.comment = async (c, id, body) => { if (id === broken.id || (id === e.issue.id && first && !(first = false))) throw new Error('injected'); return original(c, id, body); };
  try { for (let i = 0; i < 3; i++) { h!.now.t += 60_000; await settleApprovedActions(svc, run); } } finally { issuesApi.comment = original; await h!.pg.execute(`DELETE FROM ${NS}.action WHERE issue_id=$1`, [broken.id]); }
  assert.equal(retired(e), 1, e.issue.comments.join('\n'));
});
