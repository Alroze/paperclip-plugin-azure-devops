// View-model builders of the task tab and the company page (0.19.0): grouping, ordering, empty state, redaction, counts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLabel, buildToView, hiddenIssueView, issueView, mergeBuilds, overviewView, prForBranch, prToView, redact, safeAdoUrl, type BuildInput, type PrInput } from '../src/ado-view.ts';

const NOW = Date.parse('2026-12-29T12:00:00Z');
const iso = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString();
const pr = (over: Partial<PrInput> = {}): PrInput => ({
  org: 'o', projectId: 'P1', projectName: 'Proj', repoId: 'r1', repoName: 'Repo', prId: 1, url: 'https://dev.azure.com/o/Proj/_git/Repo/pullrequest/1', title: 'Add thing',
  status: 'active', mergeStatus: 'succeeded', isDraft: false, sourceRef: 'refs/heads/agent/key-1-thing', targetRef: 'refs/heads/main', reviewers: [], policies: [], reviewStatus: 'none', changedAt: iso(10), fetchedAt: iso(10), ...over,
});
const build = (over: Partial<BuildInput> = {}): BuildInput => ({ buildId: 1, projectId: 'P1', buildNumber: '20261229.1', definitionName: 'CI', status: 'completed', result: 'succeeded', sourceBranch: 'refs/heads/agent/key-1-thing', queueTime: iso(30), startTime: iso(29), finishTime: iso(25), webUrl: 'https://dev.azure.com/o/Proj/_build/results?buildId=1', source: 'stored', ...over });

test('redact removes token-like text and keeps plain words', () => {
  const pat = 'a'.repeat(20) + 'b'.repeat(16) + 'c'.repeat(16);
  assert.equal(pat.length, 52);
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk';
  for (const bad of [pat, jwt, 'Bearer abcdefghijklmnop', 'password=hunter2hunter2', 'token: s3cr3tvalue', 'https://user:pw@dev.azure.com/x', 'ghp_' + 'A1'.repeat(15), 'k'.repeat(20) + '9'.repeat(20)]) {
    const out = redact(`fix ${bad} now`);
    assert.ok(!out.includes('hunter2') && !out.includes('s3cr3tvalue') && !out.includes('user:pw') && !out.includes(pat) && !out.includes(jwt) && !out.includes('ghp_A1'), `${bad} -> ${out}`);
  }
  assert.equal(redact('Add the login page (KEY-12)'), 'Add the login page (KEY-12)');
  assert.equal(redact('a\u0000b\nc'), 'a b c');
  assert.equal(redact('x'.repeat(300), 20).length, 20);
  assert.equal(redact(undefined), '');
});

test('safeAdoUrl links only https Azure DevOps addresses and drops query and user info', () => {
  assert.equal(safeAdoUrl('https://dev.azure.com/o/p/_build?buildId=3&access_token=abc'), 'https://dev.azure.com/o/p/_build');
  assert.equal(safeAdoUrl('https://org.visualstudio.com/p'), 'https://org.visualstudio.com/p');
  for (const u of ['http://dev.azure.com/o', 'https://evil.example/dev.azure.com', 'javascript:alert(1)', 'https://dev.azure.com.evil.io/x', '', null, 5]) assert.equal(safeAdoUrl(u), null, String(u));
});

test('pull request view: status, branches, reviewers with votes, checks, merge status; secrets in titles are removed', () => {
  const v = prToView(pr({
    title: 'Fix password=hunter2hunter2 leak', reviewers: [{ id: 'a', name: 'Ann', vote: 10, required: true }, { id: 'b', name: 'Bo', vote: -5, required: false }],
    policies: [{ name: 'Build', status: 'running', blocking: true }, { name: 'Comments', status: 'rejected', blocking: false }, { name: 'Build', status: 'queued', blocking: true, noBuild: true }], mergeStatus: 'conflicts',
  }));
  assert.equal(v.title, 'Fix password=[removed] leak');
  assert.equal(v.sourceBranch, 'agent/key-1-thing'); assert.equal(v.targetBranch, 'main');
  assert.deepEqual(v.reviewers.map((r) => [r.name, r.voteLabel, r.required]), [['Ann', 'Approved', true], ['Bo', 'Waiting for the author', false]]);
  assert.deepEqual(v.policies.map((p) => p.label), ['Running', 'Failed', 'Queued, no build yet']);
  assert.equal(v.mergeLabel, 'Merge conflicts'); assert.equal(v.statusLabel, 'Merge conflicts');
  assert.equal(v.failingChecks, true); assert.equal(v.waitingOnReview, false);
  assert.equal(prToView(pr({ status: 'completed' })).open, false);
  assert.equal(prToView(pr({ url: 'https://evil.example/x' })).url, null);
});

test('build view: results, running and queued states, duration', () => {
  assert.deepEqual(buildLabel('completed', 'failed'), ['Failed', 'danger']);
  assert.deepEqual(buildLabel('notStarted', null), ['Queued', 'neutral']);
  const done = buildToView(build(), NOW);
  assert.equal(done.durationMs, 4 * 60_000); assert.equal(done.label, 'Succeeded'); assert.equal(done.definition, 'CI'); assert.equal(done.url, 'https://dev.azure.com/o/Proj/_build/results');
  const run = buildToView(build({ buildId: 2, status: 'inProgress', result: null, finishTime: null }), NOW);
  assert.equal(run.running, true); assert.equal(run.durationMs, 29 * 60_000);
  const queued = buildToView(build({ buildId: 3, status: 'notStarted', result: null, startTime: null, finishTime: null }), NOW);
  assert.equal(queued.waiting, true); assert.equal(queued.durationMs, null);
  assert.equal(buildToView(build({ definitionName: null, pipelineId: 140 }), NOW).definition, 'Pipeline 140');
  assert.equal(buildToView(build({ definitionName: 'Deploy token=abcdef123456' }), NOW).definition, 'Deploy token=[removed]');
});

test('prForBranch matches the source branch and the pull request merge ref only', () => {
  const prs = [pr({ prId: 7 }), pr({ prId: 8, sourceRef: 'refs/heads/other' })];
  assert.equal(prForBranch('refs/heads/agent/key-1-thing', prs)?.prId, 7);
  assert.equal(prForBranch('refs/pull/8/merge', prs)?.prId, 8);
  assert.equal(prForBranch('refs/pull/9/merge', prs), null);
  assert.equal(prForBranch(null, prs), null);
});

test('mergeBuilds: the live row wins, stored fields fill gaps, newest first', () => {
  const stored = [build({ buildId: 1, definitionName: 'CI', queueTime: iso(60), status: 'inProgress', result: null }), build({ buildId: 2, queueTime: iso(5) })];
  const live = [build({ buildId: 1, definitionName: null, status: 'completed', result: 'failed', queueTime: iso(60), source: 'live' }), build({ buildId: 3, queueTime: iso(1), source: 'live' })];
  const out = mergeBuilds(stored, live);
  assert.deepEqual(out.map((b) => b.buildId), [3, 2, 1]);
  const one = out.find((b) => b.buildId === 1)!;
  assert.equal(one.result, 'failed'); assert.equal(one.definitionName, 'CI'); assert.equal(one.source, 'live');
});

test('task view groups builds under their pull requests, newest first, and counts them', () => {
  const prs = [pr({ prId: 1, changedAt: iso(50) }), pr({ prId: 2, repoId: 'r2', sourceRef: 'refs/heads/b2', changedAt: iso(5), title: 'Second' })];
  const builds = [build({ buildId: 10, queueTime: iso(40) }), build({ buildId: 11, sourceBranch: 'refs/pull/2/merge', queueTime: iso(3), status: 'inProgress', result: null, finishTime: null }), build({ buildId: 12, sourceBranch: 'refs/heads/b2', queueTime: iso(20), result: 'failed' })];
  const v = issueView({ now: NOW, configured: true, prs, builds });
  assert.deepEqual(v.prs.map((p) => p.prId), [2, 1], 'newest pull request first');
  assert.deepEqual(v.builds.map((b) => b.buildId), [11, 12, 10], 'newest build first');
  assert.deepEqual(v.builds.map((b) => b.pr?.prId), [2, 2, 1]);
  assert.deepEqual(v.counts, { prs: 2, openPrs: 2, builds: 3, running: 1, failed: 1 });
  assert.equal(v.liveError, null); assert.equal(v.buildsTruncated, false);
  const many = issueView({ now: NOW, configured: true, prs, builds: Array.from({ length: 45 }, (_, i) => build({ buildId: 100 + i, queueTime: iso(i) })) });
  assert.equal(many.builds.length, 30); assert.equal(many.buildsTruncated, true); assert.equal(many.counts.builds, 45);
});

test('task view empty state and the view for a task the plugin cannot read', () => {
  const v = issueView({ now: NOW, configured: true, prs: [], builds: [] });
  assert.deepEqual([v.prs.length, v.builds.length, v.visible, v.canLink], [0, 0, true, true]);
  const h = hiddenIssueView(NOW);
  assert.deepEqual([h.visible, h.prs.length, h.builds.length, h.canLink], [false, 0, 0, false]);
  assert.equal(issueView({ now: NOW, configured: true, prs: [], builds: [], liveError: 'x' }).liveError, 'x');
});

test('overview counts: open, waiting on review, failing checks, running, queued and failed builds in the last day', () => {
  const prs = [
    pr({ prId: 1 }), // waiting on review
    pr({ prId: 2, reviewers: [{ id: 'a', name: 'Ann', vote: 10, required: false }], policies: [{ name: 'Build', status: 'rejected', blocking: true }] }), // failing
    pr({ prId: 3, isDraft: true }), // draft: not waiting
    pr({ prId: 4, status: 'completed' }), // not open
    pr({ prId: 5, reviewers: [{ id: 'a', name: 'Ann', vote: -5, required: false }] }), // voted, not waiting
  ];
  const builds = [
    build({ buildId: 1, status: 'inProgress', result: null, finishTime: null }), build({ buildId: 2, status: 'notStarted', result: null, startTime: null, finishTime: null }),
    build({ buildId: 3, result: 'failed', finishTime: iso(60) }), build({ buildId: 4, result: 'failed', queueTime: iso(2000), startTime: iso(1999), finishTime: iso(1990) }), build({ buildId: 5 }),
  ];
  const o = overviewView({ now: NOW, prs, builds, issueByPr: (p) => (p.prId === 1 ? { id: 'i1', identifier: 'KEY-1' } : null) });
  assert.deepEqual(o.counts, { openPrs: 4, waitingOnReview: 1, failingChecks: 1, buildsRunning: 1, buildsQueued: 1, buildsFailed24h: 1 });
  assert.deepEqual(o.prs.map((p) => p.prId).sort(), [1, 2, 3, 5]);
  assert.equal(o.prs.find((p) => p.prId === 1)!.issue?.identifier, 'KEY-1');
  assert.deepEqual(o.builds.map((b) => b.buildId).sort(), [1, 2, 3, 5], 'a build older than 24 h is not listed');
  assert.deepEqual(o.repositories, ['Repo']);
  assert.equal(o.builds.find((b) => b.buildId === 5)!.issue?.identifier, 'KEY-1');
});
