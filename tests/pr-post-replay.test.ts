import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { NS } from '../src/namespace.ts';
import { housekeeping } from '../src/reconcile.ts';
import { Service } from '../src/service.ts';
import { makeToolRunner } from '../src/tools/index.ts';
import { UnknownWriteOutcome } from '../src/write-outcome.ts';
import { FakeAdo } from './fake-ado.ts';
import { AUTHOR_AGENT, COMPANY, makeHarness, REVIEWER_AGENT, unknownOutcome } from './test-host.ts';

const fake = new FakeAdo();
fake.base = 'https://ado.example.invalid';
const thread = 'POST threads';
const reply = 'POST threads/3/comments';
const status = 'PATCH threads/3';
const vote = 'PUT reviewers/test-reviewer';
const reviewWrites = [vote, thread, thread];
const repoId = 'c0ffee00-1000-4000-8000-000000000001';

type Wire = (operation: string) => Response | Promise<Response> | undefined;

async function setup(t: TestContext) {
  const harness = await makeHarness(fake, {
    approval: { verdictFunctions: { qa: [REVIEWER_AGENT] } },
    review: { publishStatus: false, maxThreadsPerReview: 1 },
  });
  if (!harness) {
    t.skip('embedded Postgres not available');
    return null;
  }
  t.after(() => harness.stop());

  const writes: Array<{ prId: number; operation: string }> = [];
  const threadBodies: unknown[] = [];
  const reviewerVotes = new Map<number, number>();
  const mock: { respond?: Wire; repository?: object } = {};
  harness.host.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    const method = init?.method ?? 'GET';
    if (method === 'GET' && path.endsWith('/connectionData')) return Response.json({ authenticatedUser: { id: 'test-reviewer' } });
    if (method === 'GET' && path.endsWith('/policy/evaluations')) return Response.json({ value: [] });
    const pr = new RegExp(`/git/repositories/(?:widgets|${repoId})/pullrequests/(\\d+)(?:/(.*))?$`, 'i').exec(path);
    assert.ok(pr, `Unexpected mock request: ${method} ${path}`);
    const prId = Number(pr[1]);
    assert.ok(prId === 41 || prId === 42, `Unexpected mock PR: ${prId}`);
    const resource = pr[2];
    if (method === 'GET' && !resource) return Response.json({
      pullRequestId: prId, status: 'active', title: 'Synthetic change',
      sourceRefName: 'refs/heads/topic', targetRefName: 'refs/heads/main',
      createdBy: { id: 'test-author' }, lastMergeSourceCommit: { commitId: 'a'.repeat(40) },
      repository: mock.repository ?? { id: repoId, name: 'widgets', project: fake.project },
      reviewers: reviewerVotes.has(prId) ? [{ id: 'test-reviewer', vote: reviewerVotes.get(prId) }] : [],
    });
    if (method === 'GET' && resource === 'iterations') return Response.json({ value: [{ id: 1 }] });

    const operation = `${method} ${resource}`;
    assert.ok([thread, reply, status, vote].includes(operation), `Unexpected mock operation: ${operation}`);
    writes.push({ prId, operation });
    if (operation === thread && typeof init?.body === 'string') threadBodies.push(JSON.parse(init.body));
    if (operation === status) return mock.respond?.(operation) ?? Response.json({ status: JSON.parse(String(init?.body)).status });
    const response = mock.respond?.(operation);
    if (response) return response;
    if (operation === vote) {
      reviewerVotes.set(prId, Number(JSON.parse(String(init?.body)).vote));
      return Response.json({ vote: reviewerVotes.get(prId) });
    }
    return Response.json({ id: 3, comments: [{ id: 1 }] });
  };

  const runner = () => makeToolRunner(new Service(harness.host), async () => 'Test agent');
  return { mock, runner, host: harness.host, now: harness.now, pg: harness.pg, threadBodies, operations: (prId = 41) => writes.filter((write) => write.prId === prId).map((write) => write.operation) };
}

const ctx = (agentId: string) => ({ agentId, companyId: COMPANY, runId: randomUUID() });
const comment = { prId: 41, repository: 'widgets', content: 'Example feedback' };
const review = {
  prId: 41, repository: 'widgets', iteration: 1, vote: 10, summary: 'Example review',
  threads: [{ filePath: '/example.ts', line: 2, content: 'Inline feedback' }],
};
const refused = () => Response.json({ message: 'Synthetic refusal' }, { status: 400 });
const lost = () => { throw new TypeError('Synthetic lost response'); };
const inline = { ...comment, filePath: 'src/example.ts', line: 7, side: 'target', status: 'fixed' };

function assertPostGuidance(message: string, replay = false): string {
  assert.equal((message.match(/Do not retry/g) ?? []).length, 1, message);
  assert.match(message, /Do not retry, reword, or delegate the same intended post, even in a later run/);
  assert.match(message, /Do not bypass or reset the hold/);
  assert.match(message, /Read-only pull request readback is evidence only; absence does not prove non-delivery or clear the reservation/);
  assert.match(message, /If the outcome cannot be established, escalate to the operator or Tech Lead with the correlation reference/);
  assert.match(message, /If a review may hide a blocking verdict, alert the Tech Lead immediately and stop merge proposal, approval, and merge for that exact head pending resolution/);
  if (replay) assert.match(message, /A matching prior pull request attempt has no confirmed result; the post was not repeated/);
  assert.doesNotMatch(message, /another run|author-pat|reviewer-pat|Synthetic lost response|Synthetic refusal|Example feedback|Example review|Inline feedback/);
  const refs = [...message.matchAll(/Correlation: ([a-f0-9]{16})\./g)];
  assert.equal(refs.length, 1, message);
  return refs[0][1];
}

async function assertUnknownPost(call: Promise<unknown>, code: string, replay = false): Promise<string> {
  let ref = '';
  await assert.rejects(call, (error: unknown) => {
    assert.ok(error instanceof UnknownWriteOutcome);
    assert.equal(error.out.error, code);
    ref = assertPostGuidance(error.message, replay);
    return true;
  });
  return ref;
}

const cases = [
  {
    name: 'new comment thread', tool: 'ado_pr_comment_post', agent: AUTHOR_AGENT,
    args: comment, equivalent: { content: `  ${comment.content}  `, repository: 'widgets', prId: 41 },
    changed: { content: 'Different feedback' }, operations: [thread], failsAt: 1, failure: lost,
  },
  {
    name: 'reply with a thread status change', tool: 'ado_pr_comment_post', agent: AUTHOR_AGENT,
    args: { ...comment, threadId: 3, status: 'fixed' },
    equivalent: { status: 'fixed', threadId: 3, ...comment },
    changed: { status: 'active' }, operations: [reply, status], failsAt: 2, failure: refused,
  },
  {
    name: 'review with inline feedback and a summary', tool: 'ado_pr_review_post', agent: REVIEWER_AGENT,
    args: review, equivalent: { ...review, summary: `  ${review.summary}  ` },
    changed: { vote: 5 }, operations: reviewWrites, failsAt: 3, failure: lost,
  },
] as const;

for (const scenario of cases) {
  const failOnce = (mock: { respond?: Wire }) => {
    let attempts = 0;
    mock.respond = () => ++attempts === scenario.failsAt ? scenario.failure() : undefined;
  };

  test(`${scenario.name}: a fresh runner cannot repeat an unresolved post from another run`, async (t) => {
    const harness = await setup(t);
    if (!harness) return;
    const { mock, runner, operations } = harness;
    failOnce(mock);
    const firstRef = await assertUnknownPost(runner()(scenario.tool, scenario.args, ctx(scenario.agent)),
      scenario.failure === lost ? 'ado_unavailable' : 'ado_bad_request');
    assert.deepEqual(operations(), scenario.operations, 'the first call reached the expected provider operations');

    const replay = await runner()(scenario.tool, scenario.equivalent, ctx(scenario.agent));
    assert.deepEqual(operations(), scenario.operations, 'the cross-run replay must not send another mutation');
    assert.equal(replay.error, 'earlier_attempt_unconfirmed');
    assert.equal(assertPostGuidance(replay.content ?? '', true), firstRef);
  });

  test(`${scenario.name}: unresolved same-run retries are blocked; distinct posts can proceed`, async (t) => {
    const harness = await setup(t);
    if (!harness) return;
    const { mock, runner, operations } = harness;
    const run = runner();
    const firstRun = ctx(scenario.agent);
    failOnce(mock);
    const firstRef = await assertUnknownPost(run(scenario.tool, scenario.args, firstRun),
      scenario.failure === lost ? 'ado_unavailable' : 'ado_bad_request');
    const sameRunRef = await assertUnknownPost(run(scenario.tool, scenario.args, firstRun), 'earlier_attempt_unconfirmed', true);
    assert.equal(await assertUnknownPost(runner()(scenario.tool, scenario.args, firstRun), 'earlier_attempt_unconfirmed', true), sameRunRef);
    const alias = await run(scenario.tool, { ...scenario.args, repository: repoId }, firstRun);
    assert.equal(alias.error, 'earlier_attempt_unconfirmed');
    assert.equal(assertPostGuidance(alias.content ?? '', true), firstRef);
    assert.deepEqual(operations(), scenario.operations);

    const changed = await run(scenario.tool, { ...scenario.args, ...scenario.changed }, ctx(scenario.agent));
    if (scenario.failure === lost) {
      assert.equal(changed.error, 'review_busy', 'an unresolved review or blocking-thread write holds every later PR review write');
      assert.deepEqual(operations(), scenario.operations, 'the unresolved provider effect blocks all later review writes on this PR');
    } else {
      assert.equal(changed.error, undefined, changed.content);
      assert.deepEqual(operations(), [...scenario.operations, ...scenario.operations], 'a confirmed provider refusal releases the cross-operation hold');
    }
    const otherPr = await run(scenario.tool, { ...scenario.args, prId: 42 }, ctx(scenario.agent));
    assert.equal(otherPr.error, undefined, otherPr.content);
    assert.deepEqual(operations(42), scenario.operations);
  });
}

for (const scenario of [cases[0], cases[2]]) {
  test(`${scenario.name}: definite refusal allows retry; known success only deduplicates within the run`, async (t) => {
    const harness = await setup(t);
    if (!harness) return;
    const { mock, runner, operations } = harness;
    const run = runner();
    const firstRun = ctx(scenario.agent);
    mock.respond = refused;
    const first = await run(scenario.tool, scenario.args, firstRun);
    assert.equal(first.error, 'ado_bad_request');
    assert.deepEqual(operations(), scenario.operations.slice(0, 1));

    mock.respond = undefined;
    const success = await run(scenario.tool, scenario.args, firstRun);
    assert.equal(success.error, undefined, success.content);
    const duplicate = await run(scenario.tool, scenario.args, firstRun);
    assert.equal(duplicate.error, undefined, duplicate.content);
    assert.deepEqual(duplicate.data, { duplicate: true });
    assert.deepEqual(operations(), [...scenario.operations.slice(0, 1), ...scenario.operations]);

    const independent = await run(scenario.tool, scenario.args, ctx(scenario.agent));
    assert.equal(independent.error, undefined, independent.content);
    assert.deepEqual(operations(), [...scenario.operations.slice(0, 1), ...scenario.operations, ...scenario.operations]);
  });
}

for (const scenario of [cases[0], cases[2]]) {
  test(`${scenario.name}: overlapping runs are blocked before the first answer returns`, async (t) => {
    const harness = await setup(t);
    if (!harness) return;
    const { mock, runner, operations } = harness;
    let markSent!: () => void;
    let release!: () => void;
    const sent = new Promise<void>((resolve) => { markSent = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    mock.respond = (operation) => {
      assert.equal(operation, scenario.operations[operations().length - 1]);
      if (operations().length !== scenario.operations.length) return undefined;
      markSent();
      return released.then(lost);
    };

    const first = unknownOutcome(runner()(scenario.tool, scenario.args, ctx(scenario.agent)));
    try {
      await Promise.race([sent, first.then(() => assert.fail('First call ended before the mock mutation'))]);
      const replay = await runner()(scenario.tool, { ...scenario.args, repository: repoId }, ctx(scenario.agent));
      assert.deepEqual(operations(), scenario.operations);
      assert.equal(replay.error, 'earlier_attempt_unconfirmed');
    } finally {
      release();
      assert.equal((await first).error, 'ado_unavailable');
    }
  });
}

test('housekeeping prunes aged ordinary effects but preserves unresolved PR post reservations', async (t) => {
  const harness = await setup(t);
  if (!harness) return;
  const { mock, runner, host, now, pg, operations } = harness;
  mock.respond = lost;
  const first = await unknownOutcome(runner()('ado_pr_comment_post', comment, ctx(AUTHOR_AGENT)));
  assert.equal(first.error, 'ado_unavailable');
  assert.deepEqual(operations(), [thread]);

  const ordinary = 'test:ordinary-effect';
  const at = new Date(now.t).toISOString();
  assert.equal(await new Service(host).store.once(COMPANY, ordinary, at), true);
  const agedEffects = () => pg.query<{ effect_key: string }>(
    `SELECT effect_key FROM ${NS}.effect WHERE company_id=$1 AND at=$2 AND (effect_key=$3 OR effect_key LIKE 'replay-identity:%') ORDER BY effect_key`,
    [COMPANY, at, ordinary]);
  const [reservation, ordinaryEffect] = await agedEffects();
  assert.match(reservation?.effect_key ?? '', /^replay-identity:/);
  assert.equal(ordinaryEffect?.effect_key, ordinary);

  now.t += 181 * 86400_000;
  await housekeeping(host);
  mock.respond = undefined;
  const replay = await runner()('ado_pr_comment_post', comment, ctx(AUTHOR_AGENT));
  assert.deepEqual(operations(), [thread], 'housekeeping must not allow a second provider mutation');
  assert.equal(replay.error, 'earlier_attempt_unconfirmed');
  assert.deepEqual(await agedEffects(), [reservation], 'housekeeping must prune the equally old ordinary effect');
});

const canonicalCases = [
  { name: 'comment target aliases', scenario: cases[0], args: comment, equivalent: { ...comment, repository: repoId.toUpperCase(), project: fake.project.id.toUpperCase() } },
  { name: 'review target aliases', scenario: cases[2], args: { ...review, repository: 'WIDGETS', project: fake.project.name.toUpperCase() }, equivalent: { ...review, repository: repoId } },
  { name: 'inline comment defaults', scenario: cases[0], args: { ...comment, filePath: '/example.ts' }, equivalent: { ...comment, filePath: '/example.ts', line: 1, side: 'source', status: 'active' } },
  { name: 'inline comment path with or without a leading slash', scenario: cases[0], args: inline, equivalent: { ...inline, filePath: '/src/example.ts' } },
  { name: 'non-inline comment ignores orphaned anchor fields', scenario: cases[0], args: comment, equivalent: { ...comment, line: 7, side: 'target' } },
  { name: 'reply ignores anchor fields but keeps status', scenario: cases[1], args: cases[1].args, equivalent: { ...cases[1].args, filePath: '/ignored.ts', line: 7, side: 'target' } },
  { name: 'review inline normalization', scenario: cases[2], args: review, equivalent: { ...review, threads: [{ content: '  Inline feedback  ', side: 'source', line: 2, filePath: 'example.ts' }] } },
  { name: 'review omitted and empty inline lists', scenario: cases[2], args: { ...review, threads: undefined }, equivalent: { ...review, threads: [] }, writes: [vote, thread] },
  { name: 'review ignores inline entries beyond its configured limit', scenario: cases[2], args: review, equivalent: { ...review, threads: [...review.threads, { filePath: '/beyond-limit.ts', line: 42, content: 'Not posted' }] } },
] as const;

for (const { name, scenario, args, equivalent, ...expected } of canonicalCases) {
  test(`canonical: ${name}`, async (t) => {
    const harness = await setup(t);
    if (!harness) return;
    const { mock, runner, operations, host } = harness;
    const warnings: unknown[] = [];
    host.log.warn = (message, meta) => { if (message === 'matching PR post is unconfirmed') warnings.push(meta); };
    const writes = 'writes' in expected ? expected.writes : scenario.operations;
    let remaining = writes.length;
    mock.respond = () => --remaining === 0 ? lost() : undefined;
    assert.equal((await unknownOutcome(runner()(scenario.tool, args, ctx(scenario.agent)))).error, 'ado_unavailable');
    assert.deepEqual(operations(), writes);
    const replay = await runner()(scenario.tool, equivalent, ctx(scenario.agent));
    assert.deepEqual(operations(), writes, `provider writes: expected ${writes.length}, observed ${operations().length}`);
    assert.equal(replay.error, 'earlier_attempt_unconfirmed');
    const ref = assertPostGuidance(replay.content ?? '', true);
    assert.deepEqual(warnings, [{ tool: scenario.tool, ref }]);
  });
}

test('canonical: distinct inline comment paths, lines and sides remain blocked by an unresolved thread write', async (t) => {
  const harness = await setup(t);
  if (!harness) return;
  const { mock, runner, operations, threadBodies } = harness;
  mock.respond = lost;
  assert.equal((await unknownOutcome(runner()('ado_pr_comment_post', { ...inline, filePath: '/src/example.ts' }, ctx(AUTHOR_AGENT)))).error, 'ado_unavailable');
  mock.respond = undefined;
  const distinct = [
    { ...inline, filePath: '/other/example.ts' },
    { ...inline, filePath: '/src/example.ts', line: 8 },
    { ...inline, filePath: '/src/example.ts', side: 'source' },
  ];
  for (const args of distinct) {
    assert.equal((await runner()('ado_pr_comment_post', args, ctx(AUTHOR_AGENT))).error, 'review_busy');
  }
  assert.deepEqual(operations(), [thread], 'different anchors do not bypass the PR-wide uncertainty marker');
  assert.deepEqual(threadBodies.map((body) => (body as { threadContext: unknown }).threadContext), [
    { filePath: '/src/example.ts', leftFileStart: { line: 7, offset: 1 }, leftFileEnd: { line: 7, offset: 1 } },
  ]);
});

for (const scenario of [cases[0], cases[2]]) {
  test(`canonical: ${scenario.tool} fails closed on unproven metadata`, async (t) => {
    const harness = await setup(t);
    if (!harness) return;
    const { mock, runner, operations } = harness;
    mock.repository = { id: repoId, name: 'widgets', project: { ...fake.project, id: repoId } };
    const out = await runner()(scenario.tool, scenario.args, ctx(scenario.agent));
    assert.deepEqual(operations(), [], `provider writes: expected 0, observed ${operations().length}`);
    assert.equal(out.error, 'repo_not_in_scope');
    mock.repository = { name: 'widgets', project: fake.project };
    assert.equal((await runner()(scenario.tool, scenario.args, ctx(scenario.agent))).error, 'repo_not_in_scope');
    assert.deepEqual(operations(), []);
  });
}
