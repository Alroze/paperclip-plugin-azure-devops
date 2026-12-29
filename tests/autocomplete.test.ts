// Scoped head-bound auto-complete (ALRAA-3157): the pure rules, the scope, the configuration. No database, no Azure DevOps.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AdoApi } from '../src/ado/api.ts';
import type { AdoPullRequest, PrSnapshot } from '../src/ado/model.ts';
import { settleAutoComplete } from '../src/autocomplete/engine.ts';
import { AutoCompleteStore, type RequestRow } from '../src/autocomplete/store.ts';
import { AUTOCOMPLETE_FIXED, autoCompleteOf, parseConfig, validateConfig, type Config } from '../src/config.ts';
import { argsScopeRefusal, readiness, RETIRING_CODES, RESOLVED_THREAD_STATUSES, scopeRefusal, utcDayBounds, type ReadyFacts, type ScopeFacts } from '../src/autocomplete/model.ts';
import { BOARD_ACCEPTED_INTERVAL, WITHDRAWN_TARGET_CONTROL } from '../src/autocomplete/target-control.ts';
import type { Host } from '../src/host.ts';
import type { Service } from '../src/service.ts';
import { baseConfig } from './test-host.ts';
import { FakeAdo } from './fake-ado.ts';

const AUTHOR = 'a0000000-0000-4000-8000-000000000001';
const OPERATOR = 'a0000000-0000-4000-8000-000000000003';
const REVIEWER = 'a0000000-0000-4000-8000-000000000002';
const SECURITY = 'a0000000-0000-4000-8000-000000000004';
const H0 = 'a'.repeat(40);
const H1 = 'b'.repeat(40);
const NOW = Date.parse('2026-11-27T10:00:00Z');

const scope = (over: Partial<ScopeFacts> = {}): ScopeFacts => ({ org: 'alroze', projectName: 'alroze-technologies', repoName: 'KippiOwl', repoId: 'rk', pinnedRepoId: 'rk', targetRef: 'refs/heads/main', sourceRef: 'refs/heads/alice/alraa-3157-x', forked: false, ...over });

test('scope: the one fixed repository, project, organization and target, from a branch of the same repository', () => {
  assert.equal(scopeRefusal(scope()), null, 'in scope');
  assert.equal(scopeRefusal(scope({ org: 'acme' })), 'out_of_scope', 'other organization');
  assert.equal(scopeRefusal(scope({ projectName: 'Platform' })), 'out_of_scope', 'other project');
  assert.equal(scopeRefusal(scope({ repoName: 'widgets' })), 'out_of_scope', 'other repository');
  assert.equal(scopeRefusal(scope({ repoId: 'other', pinnedRepoId: 'rk' })), 'out_of_scope', 'repository id differs from the pinned one');
  assert.equal(scopeRefusal(scope({ pinnedRepoId: null })), 'out_of_scope', 'no pinned id');
  assert.equal(scopeRefusal(scope({ targetRef: 'refs/heads/release/x' })), 'out_of_scope', 'target release/x');
  assert.equal(scopeRefusal(scope({ forked: true })), 'out_of_scope', 'source from a fork');
  assert.equal(scopeRefusal(scope({ sourceRef: 'refs/heads/main' })), 'out_of_scope', 'source is the target');
});

test('arguments: names are checked before any Azure DevOps call', () => {
  assert.equal(argsScopeRefusal({ org: 'alroze', project: 'alroze-technologies', repository: 'KippiOwl' }), null);
  assert.equal(argsScopeRefusal({ org: 'alroze', repository: 'kippiowl' }), null, 'case-insensitive');
  assert.equal(argsScopeRefusal({ org: 'alroze', repository: 'widgets' }), 'out_of_scope');
  assert.equal(argsScopeRefusal({ org: 'alroze', project: 'Platform', repository: 'KippiOwl' }), 'out_of_scope');
  assert.equal(argsScopeRefusal({ org: 'alroze', repository: undefined }), 'out_of_scope', 'a missing repository is out of scope');
  assert.equal(argsScopeRefusal({ org: 'other', repository: 'KippiOwl' }), 'out_of_scope');
  assert.equal(AUTOCOMPLETE_FIXED.targetRef, 'refs/heads/main');
});

/** Every condition holds. Each test changes one field to show the rule it exercises. */
const good = (over: Partial<ReadyFacts> = {}): ReadyFacts => ({
  nowMs: NOW, expiresAtMs: NOW + 3600_000, armedHead: H0, headNow: H0, completionProblems: [],
  verdicts: [{ fn: 'security', agentId: SECURITY, vote: 10, at: '2026-11-27T09:00:00Z' }],
  approval: cfgWith({}).approval,
  requiredFunctions: ['security'], armedBy: AUTHOR, threads: 0, labels: [], issue: { status: 'in_progress', assigneeAgentId: AUTHOR },
  authorized: true, linked: true, policiesReadable: true,
  dailyUsed: 0, dailyMax: 10, capCheck: true, unresolved: false, ...over,
});
const codes = (f: ReadyFacts) => readiness(f).code;

test('readiness: every condition holds, so the request is ready', () => {
  const r = readiness(good());
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.code, null);
});

test('readiness: a changed head or an expired request is terminal and named first', () => {
  assert.equal(codes(good({ headNow: H1 })), 'head_changed');
  assert.equal(codes(good({ nowMs: NOW + 7200_000 })), 'expired');
});

test('readiness: the completion gate problems (policies, draft, merge, rejecting votes) are not ready', () => {
  assert.equal(codes(good({ completionProblems: ['blocking policies not approved: Build (queued)'] })), 'not_ready');
  assert.equal(codes(good({ completionProblems: ['it is a draft'] })), 'not_ready');
  assert.equal(codes(good({ completionProblems: ['merge status is conflicts'] })), 'not_ready');
});

test('readiness: the security verdict must be approved, on this head, from an agent other than the arming agent', () => {
  assert.equal(codes(good({ verdicts: [] })), 'verdict_missing', 'no verdict');
  assert.equal(codes(good({ verdicts: [{ fn: 'security', agentId: SECURITY, vote: -5, at: '2026-11-27T09:00:00Z' }] })), 'verdict_missing', 'a later -5 cancels it');
  assert.equal(codes(good({ verdicts: [{ fn: 'security', agentId: SECURITY, vote: 0, at: '2026-11-27T09:00:00Z' }] })), 'verdict_missing', 'no vote is not approval');
  assert.equal(codes(good({ verdicts: [{ fn: 'security', agentId: AUTHOR, vote: 10, at: '2026-11-27T09:00:00Z' }] })), 'verdict_missing', 'the arming agent cannot give the verdict');
  assert.equal(codes(good({ verdicts: [{ fn: 'qa', agentId: REVIEWER, vote: 10, at: '2026-11-27T09:00:00Z' }] })), 'verdict_missing', 'a verdict of another function does not count');
});

test('readiness: active threads and unreadable threads are not ready; no thread is ready', () => {
  assert.equal(codes(good({ threads: 2 })), 'threads_active');
  assert.equal(codes(good({ threads: null })), 'threads_unreadable');
});

test('readiness: the hold (label, cancelled, blocked or done issue, reassigned issue) and unreadable labels are not ready', () => {
  assert.equal(codes(good({ labels: ['hold'] })), 'hold');
  assert.equal(codes(good({ labels: ['HOLD'] })), 'hold', 'case-insensitive');
  assert.equal(codes(good({ labels: null })), 'hold_unreadable');
  assert.equal(codes(good({ issue: { status: 'blocked', assigneeAgentId: AUTHOR } })), 'hold');
  assert.equal(codes(good({ issue: { status: 'cancelled', assigneeAgentId: AUTHOR } })), 'hold');
  assert.equal(codes(good({ issue: { status: 'done', assigneeAgentId: AUTHOR } })), 'hold');
  assert.equal(codes(good({ issue: { status: 'in_progress', assigneeAgentId: OPERATOR } })), 'hold', 'reassigned');
  assert.equal(codes(good({ issue: null })), 'issue_unbound', 'unreadable issue');
});

test('readiness: the daily cap holds the request; the claim, not this check, counts when capCheck is off', () => {
  assert.equal(codes(good({ dailyUsed: 10 })), 'daily_cap');
  assert.equal(codes(good({ dailyUsed: 10, capCheck: false })), null, 'the cap is not re-checked after the claim');
});

test('readiness: every failing condition is listed, not only the first', () => {
  const r = readiness(good({ threads: 1, labels: ['hold'] }));
  assert.equal(r.ok, false);
  assert.equal(r.reasons.length, 2);
});

test('UTC day: [start, end) of the instant, independent of the local time zone', () => {
  const b = utcDayBounds(Date.parse('2026-11-27T23:30:00Z'));
  assert.equal(b.day, '2026-11-27');
  assert.equal(b.startIso, '2026-11-27T00:00:00.000Z');
  assert.equal(b.endIso, '2026-11-28T00:00:00.000Z');
});

// Configuration: the block is strict, shipped off, and validated when on.
const cfgWith = (ac: Record<string, unknown>, roles: Record<string, string[]> = {}): Config => parseConfig(baseConfig(new FakeAdo(), {
  organization: { name: 'alroze' }, projects: [{ projectId: '11111111-1111-4111-8111-111111111111', name: 'alroze-technologies', protectedBranches: ['refs/heads/main'] }],
  roles: { authorAgentIds: [AUTHOR], reviewerAgentIds: [REVIEWER, SECURITY], operatorAgentIds: [OPERATOR], ...roles },
  approval: { mode: 'board', verdictFunctions: { security: [SECURITY] }, requiredVerdictFunctions: ['security'] },
  platformAdmin: { autoComplete: { ...ac } },
}));

for (const phase of ['readiness', 'send guard'] as const) {
  for (const { label, recorded, votes, refusal, authorFault, aggregateUnavailable, lateAuthor, freshUnresolved } of [
    { label: 'author approval alone does not count', recorded: true, votes: [[AUTHOR, 10]], refusal: 'verdict_missing', lateAuthor: phase === 'send guard' },
    { label: 'author rejection does not block independent approval', recorded: false, votes: [[SECURITY, 10], [AUTHOR, -5]] },
    { label: 'independent rejection still blocks approval', recorded: true, votes: [[SECURITY, 10], [REVIEWER, -5]], refusal: 'verdict_missing' },
    { label: 'author verification: missing author refuses', recorded: true, votes: phase === 'readiness' ? [] : [[SECURITY, 10]], authorFault: 'missing', refusal: 'author_unverified' },
    { label: 'author verification: unavailable author lookup refuses', recorded: true, votes: [[SECURITY, 10]], authorFault: 'unavailable', refusal: 'author_unverified' },
    { label: 'author verification: unavailable author lookup refuses even with a linked author', recorded: false, votes: [[SECURITY, 10]], authorFault: 'unavailable', refusal: 'author_unverified' },
    { label: 'author verification: unavailable aggregate author lookup is recorded', recorded: true, votes: [[SECURITY, 10]], aggregateUnavailable: true, refusal: 'author_unverified' },
    { label: 'author verification: verified author with independent exact-head approval qualifies', recorded: true, votes: [[SECURITY, 10]] },
    { label: 'fresh unresolved marker blocks after the applying audit', recorded: true, votes: [[SECURITY, 10]], freshUnresolved: true },
  ] satisfies Array<{ label: string; recorded: boolean; votes: Array<[string, number]>; refusal?: string; authorFault?: 'missing' | 'unavailable'; aggregateUnavailable?: boolean; lateAuthor?: boolean; freshUnresolved?: boolean }>) {
    test(`legacy ${phase}: ${label}`, async (t) => {
      const cfg = cfgWith({ enabled: true });
      cfg.approval.verdictFunctions.security = [AUTHOR, SECURITY, REVIEWER];
      const snap: PrSnapshot = {
        org: cfg.organization.name, projectId: cfg.projects[0]!.projectId, projectName: cfg.projects[0]!.name,
        repoId: 'test-repo', repoName: AUTOCOMPLETE_FIXED.repository, prId: 1, url: 'https://example.invalid/pr/1',
        title: 'Test PR', status: 'active', mergeStatus: 'succeeded', isDraft: false,
        sourceRef: 'refs/heads/test', targetRef: AUTOCOMPLETE_FIXED.targetRef, createdById: 'test-identity',
        lastMergeSourceCommit: H0, lastMergeCommit: '', iterationCount: 1, reviewers: [], policies: [],
        reviewStatus: 'succeeded', terminal: false,
      };
      const row = {
        id: 'test-request', repo_id: snap.repoId, pr_id: snap.prId, head_commit: H0, armed_by_agent_id: OPERATOR,
        issue_id: 'test-issue', state: 'armed', reason_code: aggregateUnavailable ? 'verdict_missing' : null, expires_at: new Date(NOW + 3600_000), dispatched_at: null,
      } satisfies Partial<RequestRow>;
      const providerPr: AdoPullRequest = {
        pullRequestId: snap.prId, status: snap.status, sourceRefName: snap.sourceRef, targetRefName: snap.targetRef,
        repository: { id: snap.repoId, name: snap.repoName }, lastMergeSourceCommit: { commitId: H0 },
      };
      const initialVotes: Array<[string, number]> = [[SECURITY, 10]];
      let ledger = phase === 'readiness' ? votes : initialVotes;
      let fault = phase === 'readiness' ? authorFault : undefined;
      const asVerdicts = () => ledger.map(([agentId, vote], index) => ({
        agentId, fn: 'security', vote, at: new Date(NOW - 1000 + index).toISOString(),
      }));
      let recordedAuthor = recorded && !lateAuthor ? AUTHOR : null;
      let unresolved = false;
      const expectedRefusal = freshUnresolved && phase === 'send guard' ? 'unresolved_review' : refusal;
      const linkAuthor = lateAuthor ? REVIEWER : recorded ? null : AUTHOR;
      const exactPrLinkAuthors = async () => [linkAuthor];
      const authorId = () => {
        if (fault === 'unavailable') throw new Error('test author lookup unavailable');
        return fault === 'missing' ? null : recordedAuthor;
      };
      const currentAuthors = () => [linkAuthor, fault ? null : recordedAuthor].filter((id) => id !== null);
      const authorsForObject = async () => {
        if (aggregateUnavailable && (phase === 'readiness' || startGuard.mock.callCount() > 0)) throw new Error('test aggregate author lookup unavailable');
        return currentAuthors();
      };
      const reviewEvidence = t.mock.fn(async (_company: string, _org: string, _project: string, _repo: string, _pr: number, head: string) => ({ verdicts: head === H0 ? asVerdicts() : [], unresolved }));
      const host = {
        now: () => NOW, uuid: () => 'test-audit',
        issues: { get: async () => ({ status: 'in_progress', assigneeAgentId: OPERATOR }) },
        log: { warn: () => {} },
      } as unknown as Host;
      const completionWrite = t.mock.fn((head: string) => providerPr);
      const startGuard = t.mock.fn(async (...[, , , head, , beforeSend]: Parameters<AdoApi['completePr']>) => {
        ledger = votes;
        assert.ok(beforeSend);
        await beforeSend();
        return completionWrite(head);
      });
      const api = {
        threadsChecked: async () => [], prLabelsChecked: async () => [],
        policyEvaluationsChecked: async () => [{ status: 'approved', configuration: { isBlocking: true, isEnabled: true, type: { displayName: 'Build' } } }],
        getPr: async () => ({ data: providerPr }),
        completePr: startGuard,
      } as unknown as AdoApi;
      const audit = t.mock.fn(async ({ action }: { action: string; outcome: string }) => {
        if (action === 'autocomplete:applying') {
          fault = authorFault;
          if (lateAuthor) recordedAuthor = AUTHOR;
          if (freshUnresolved) unresolved = true;
        }
      });
      const svc = {
        targetControl: BOARD_ACCEPTED_INTERVAL, cfg: async () => cfg, snapshotReadOnly: async () => snap,
        read: async (...[, , operation]: Parameters<Service['read']>) => operation(api), api: () => api,
        readBookingLater: async (...[, , operation]: Parameters<Service['readBookingLater']>) => ({ value: await operation(api), book: async () => {} }),
        repoInScope: () => true,
        store: {
          exactPrLinkAuthors,
          authorsForObject,
          prAuthor: async () => {
            const agentId = authorId();
            return agentId ? { agentId } : null;
          },
          authorityAndVerdicts: async () => ({
            prAuthorId: authorId(), exactLinkAuthors: await exactPrLinkAuthors(), authors: currentAuthors(), verdicts: asVerdicts(), unresolved,
          }),
          reviewEvidence,
          claimReviewDispatch: async () => async () => {},
          audit,
        },
      } as unknown as Service;
      const store = AutoCompleteStore.prototype;
      t.mock.method(store, 'listOpen', async () => [row]);
      t.mock.method(store, 'claimedOn', async () => 1);
      const claim = t.mock.method(store, 'claim', async () => phase === 'send guard');
      t.mock.method(store, 'byId', async () => ({
        ...row, state: 'applying', claimed_at: new Date(NOW), claim_day: utcDayBounds(NOW).day,
      }));
      const setEvaluation = t.mock.method(store, 'setEvaluation', async (..._args: Parameters<AutoCompleteStore['setEvaluation']>) => {});
      const release = t.mock.method(store, 'releaseUndispatched', async () => true);
      const dispatch = t.mock.method(store, 'markDispatched', async () => true);

      await settleAutoComplete(svc, host, 'test-company');

      if (phase === 'readiness') {
        assert.deepEqual({ claims: claim.mock.callCount(), refusal: setEvaluation.mock.calls[0]?.arguments[3] },
          { claims: expectedRefusal ? 0 : 1, refusal: expectedRefusal });
        if (aggregateUnavailable) {
          const evaluation = setEvaluation.mock.calls[0]?.arguments;
          assert.equal(evaluation?.[4].ready, false);
          assert.equal(evaluation?.[4].code, 'author_unverified');
          assert.deepEqual(evaluation?.[5], ['armed']);
          assert.ok(audit.mock.calls.some(({ arguments: [entry] }) => entry.action === 'autocomplete:not_ready' && entry.outcome === 'author_unverified'));
          assert.equal(startGuard.mock.callCount(), 0);
          assert.equal(completionWrite.mock.callCount(), 0);
        }
      } else {
        assert.equal(startGuard.mock.callCount(), 1);
        if (authorFault || lateAuthor) assert.ok(audit.mock.calls.some(({ arguments: [entry] }) => entry.action === 'autocomplete:applying'));
        const notSent = audit.mock.calls.find(({ arguments: [entry] }) => entry.action === 'autocomplete:not_sent');
        assert.deepEqual({
          writes: completionWrite.mock.callCount(), dispatches: dispatch.mock.callCount(),
          state: release.mock.calls[0]?.arguments[3], refusal: release.mock.calls[0]?.arguments[4], audit: notSent?.arguments[0].outcome,
        }, {
          writes: expectedRefusal ? 0 : 1, dispatches: expectedRefusal ? 0 : 1,
          state: expectedRefusal ? 'armed' : undefined, refusal: expectedRefusal, audit: expectedRefusal ? `not_sent:${expectedRefusal}` : undefined,
        });
        if (!expectedRefusal) assert.deepEqual(completionWrite.mock.calls[0]?.arguments, [H0]);
      }
      if (!expectedRefusal) {
        assert.ok(reviewEvidence.mock.callCount() > 0);
        for (const call of reviewEvidence.mock.calls) assert.deepEqual(call.arguments, ['test-company', snap.org, snap.projectId, snap.repoId, snap.prId, H0]);
      }
    });
  }
}

test('configuration: the block is off by default and refuses unknown keys', () => {
  assert.equal(autoCompleteOf(cfgWith({})).enabled, false);
  assert.throws(() => cfgWith({ enabled: true, repository: 'widgets' }), /Invalid platformAdmin\.autoComplete/);
  assert.throws(() => cfgWith({ enabled: 'yes' }), /Invalid platformAdmin\.autoComplete/);
  assert.throws(() => cfgWith({ mergeStrategy: 'rebase' }), /Invalid platformAdmin\.autoComplete/);
});

test('configuration: enabled is accepted for the fixed scope and valid agents; the other rules still name what is wrong', () => {
  const ok = cfgWith({ enabled: true, proposerAgentIds: [AUTHOR], requiredVerdictFunctions: ['security'] });
  assert.deepEqual(validateConfig(ok).errors, [], JSON.stringify(validateConfig(ok).errors));
  assert.equal(autoCompleteOf(ok).enabled, true);
  const reviewerProposer = cfgWith({ enabled: true, proposerAgentIds: [REVIEWER], requiredVerdictFunctions: ['security'] });
  assert.ok(validateConfig(reviewerProposer).errors.some((x) => /cannot be a reviewer/.test(x)));
  const noSecurity = cfgWith({ enabled: true, proposerAgentIds: [AUTHOR], requiredVerdictFunctions: ['qa'] });
  assert.ok(validateConfig(noSecurity).errors.some((x) => /must include security/.test(x)));
  const otherProject = parseConfig({ ...(baseConfig(new FakeAdo(), {}) as object), organization: { name: 'alroze' }, projects: [{ projectId: '11111111-1111-4111-8111-111111111111', name: 'Platform' }], platformAdmin: { autoComplete: { enabled: true, proposerAgentIds: [AUTHOR] } } });
  assert.ok(validateConfig(otherProject).errors.some((x) => /alroze-technologies project must be in projects/.test(x)));
  assert.ok(validateConfig(cfgWith({ maxCompletionsPerDay: 25 })).errors.some((x) => /maxCompletionsPerDay/.test(x)), 'bounds hold even when disabled');
});

test('readiness: a released link, a removed authority or an unreadable policy list are named; the first retiring code is recorded', () => {
  assert.equal(codes(good({ linked: false })), 'unlinked');
  assert.equal(codes(good({ authorized: false })), 'authority_revoked');
  assert.equal(codes(good({ policiesReadable: false })), 'policies_unreadable');
  assert.equal(codes(good({ headNow: H1, linked: false })), 'head_changed', 'the head is named before the link');
  assert.ok(RETIRING_CODES.has('unlinked') && RETIRING_CODES.has('authority_revoked'), 'a released link or a removed authority ends the request');
  assert.ok(!RETIRING_CODES.has('policies_unreadable'), 'an unreadable answer keeps the request armed until the next observation');
});

test('threads: only the resolving statuses stop blocking; an unknown or missing status blocks', () => {
  for (const s of ['fixed', 'wontfix', 'closed', 'bydesign']) assert.ok(RESOLVED_THREAD_STATUSES.has(s), `${s} resolves`);
  assert.ok(!RESOLVED_THREAD_STATUSES.has('active') && !RESOLVED_THREAD_STATUSES.has('pending') && !RESOLVED_THREAD_STATUSES.has('unknown'));
});

test('target: the enable switch is the only route setting; a saved attestation key is refused by the strict parser', () => {
  assert.throws(() => cfgWith({ targetRetargetingOffVerified: true }), /Invalid platformAdmin.autoComplete/, 'a saved attestation is not a setting');
  assert.equal(BOARD_ACCEPTED_INTERVAL.active, true, 'the shipped basis is active');
  assert.equal(WITHDRAWN_TARGET_CONTROL.active, false, 'the withdrawn basis is not active');
});

