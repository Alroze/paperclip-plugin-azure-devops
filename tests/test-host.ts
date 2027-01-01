import { userInfo } from 'node:os';
// A Host backed by a real throwaway Postgres (real SQL, real migration) and in-memory issues, for service-level scenario tests.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { startPg, type TestPg } from './pg-helper.ts';
import { NS } from '../src/namespace.ts';
import { ChildCreateNotSent, type Db, type Host, type IssueRef, type InteractionState } from '../src/host.ts';
import { parseConfig, type Config } from '../src/config.ts';
import type { FakeAdo } from './fake-ado.ts';
import { SendRefused } from '../src/ado/client.ts';
import type { ToolOut } from '../src/tools/common.ts';
import { UnknownWriteOutcome } from '../src/write-outcome.ts';

// Normal CI uses repo dependencies only. Set PC_REQUIRE_HOST_SQL_GUARD=1 to make a real
// installed host guard mandatory; a supplied PC_HOST_PLUGIN_DB path is used verbatim.
const requiredGuard = process.env.PC_REQUIRE_HOST_SQL_GUARD === '1';
const hostGuardPath = process.env.PC_HOST_PLUGIN_DB ?? (() => {
  if (process.env.PC_HOST_NODE_MODULES) return `${process.env.PC_HOST_NODE_MODULES}/@paperclipai/server/dist/services/plugin-database.js`;
  // Prefer the actual user home from passwd, not OpenCode's service-home HOME.
  return `${userInfo().homedir}/.paperclip/cli/current/node_modules/@paperclipai/server/dist/services/plugin-database.js`;
})();
type HostGuard = { validatePluginRuntimeQuery(sql: string, ns: string, core: string[]): void; validatePluginRuntimeExecute(sql: string, ns: string): void };
let guard: HostGuard | null = null;
try {
  const loaded = await import(hostGuardPath) as Partial<HostGuard>;
  if (typeof loaded.validatePluginRuntimeQuery === 'function' && typeof loaded.validatePluginRuntimeExecute === 'function') guard = loaded as HostGuard;
} catch (error) {
  if (requiredGuard) throw new Error(`REAL Paperclip SQL guard is unavailable: ${hostGuardPath}`, { cause: error });
}
if (!guard && requiredGuard) throw new Error(`REAL Paperclip SQL guard is unavailable or incompatible: ${hostGuardPath}`);
console.log(guard ? `SQL guard: REAL host guard loaded from ${hostGuardPath}` : 'SQL guard: optional host guard not found; normal CI portability mode');
export const hasRealHostGuard = (): boolean => guard !== null;
function checkParams(sql: string, params: unknown[] = []): void {
  const seen = new Set<number>();
  for (const m of sql.matchAll(/\$(\d+)/g)) { const i = Number(m[1]); if (i < 1 || i > params.length) throw new Error(`placeholder ${i} has no parameter`); seen.add(i); }
  if (params.length && seen.size !== params.length) throw new Error(`${params.length} params but ${seen.size} referenced`);
  params.forEach((p, i) => { if (p === undefined) throw new Error(`param ${i + 1} is undefined`); });
}
export const guarded = (pg: Db): Db => ({
  query: async (sql, params) => { guard?.validatePluginRuntimeQuery(sql, NS, ['issues', 'agents', 'projects', 'heartbeat_runs']); checkParams(sql, params); return pg.query(sql, params); },
  execute: async (sql, params) => { guard?.validatePluginRuntimeExecute(sql, NS); checkParams(sql, params); return pg.execute(sql, params); },
});

export const COMPANY = '11111111-1111-4111-8111-aaaaaaaaaaaa';
export const OTHER_COMPANY = '22222222-2222-4222-8222-bbbbbbbbbbbb';
export const AUTHOR_AGENT = 'a0000000-0000-4000-8000-000000000001';
export const REVIEWER_AGENT = 'a0000000-0000-4000-8000-000000000002';
export const OPERATOR_AGENT = 'a0000000-0000-4000-8000-000000000003';
export const SECURITY = 'a0000000-0000-4000-8000-000000000004';
export const CEO = 'a0000000-0000-4000-8000-000000000005';
export const TECH_LEAD = 'a0000000-0000-4000-8000-000000000006';
export const SECRET_IDS = { author: 's0000000-0000-4000-8000-000000000001', reviewer: 's0000000-0000-4000-8000-000000000002', hook: 's0000000-0000-4000-8000-000000000003', basic: 's0000000-0000-4000-8000-000000000004' };

export interface TestIssue extends IssueRef { comments: string[]; wakes: Array<{ reason: string; key: string }>; companyId: string; parentId?: string; description?: string; blockedBy?: string[]; blockersUnreadable?: boolean; /** Hidden from the plugin, as the host hides a private task: reads find nothing, writes still land. */ isPrivate?: boolean; pipelineEventOriginId?: string; reviewRequestOriginId?: string }
export interface Harness {
  host: Host; pg: TestPg; fake: FakeAdo; now: { t: number }; issues: Map<string, TestIssue>; checkouts: Map<string, string>; configs: Map<string, Config | null>; secrets: Record<string, string>;
  interactions: Map<string, InteractionState & { issueId: string; prompt: string }>; childIssues: { allowed: boolean; lostReplies: number }; /** The next n task or card-list reads fail in transit. */ failReads: { task: number; cards: number }; metrics: Array<[string, number]>; logs: string[]; stop(): Promise<void>;
}

export const baseConfig = (fake: FakeAdo, over: Record<string, unknown> = {}) => ({
  organization: { name: fake.org }, projects: [{ projectId: fake.project.id, name: fake.project.name, protectedBranches: ['refs/heads/main'] }],
  identities: { author: { kind: 'pat', patRef: { type: 'secret_ref', secretId: SECRET_IDS.author } }, reviewer: { kind: 'pat', patRef: { type: 'secret_ref', secretId: SECRET_IDS.reviewer } } },
  webhook: { hookTokenRef: { type: 'secret_ref', secretId: SECRET_IDS.hook }, basicAuthPasswordRef: { type: 'secret_ref', secretId: SECRET_IDS.basic } },
  roles: { authorAgentIds: [AUTHOR_AGENT], reviewerAgentIds: [REVIEWER_AGENT], operatorAgentIds: [OPERATOR_AGENT] },
  ...over,
});

export async function makeHarness(fake: FakeAdo, configOver: Record<string, unknown> = {}): Promise<Harness | null> {
  const pg = await startPg('UTC');
  if (!pg) return null;
  await pg.query(`CREATE TABLE public.issues (id uuid PRIMARY KEY, company_id uuid NOT NULL, identifier text, status text, assignee_agent_id uuid)`);
  await pg.query(`CREATE TABLE public.heartbeat_runs (id uuid PRIMARY KEY, company_id uuid NOT NULL, agent_id uuid NOT NULL, status text NOT NULL)`);
  await pg.query(`CREATE SCHEMA ${NS}`);
  await pg.query(readFileSync(new URL('../migrations/001_init.sql', import.meta.url), 'utf8'));
  await pg.query(readFileSync(new URL('../migrations/001_init.sql', import.meta.url), 'utf8')); // idempotent
  for (let i = 0; i < 2; i++) await pg.query(readFileSync(new URL('../migrations/002_approval.sql', import.meta.url), 'utf8'));
  for (let i = 0; i < 2; i++) await pg.query(readFileSync(new URL('../migrations/003_approver_user_text.sql', import.meta.url), 'utf8'));
  for (let i = 0; i < 2; i++) await pg.query(readFileSync(new URL('../migrations/004_release_verdict.sql', import.meta.url), 'utf8'));
  for (let i = 0; i < 2; i++) await pg.query(readFileSync(new URL('../migrations/005_env_approval_status.sql', import.meta.url), 'utf8'));
  for (let i = 0; i < 2; i++) await pg.query(readFileSync(new URL('../migrations/006_release_bundle.sql', import.meta.url), 'utf8'));
  for (let i = 0; i < 2; i++) await pg.query(readFileSync(new URL('../migrations/007_standing_policy.sql', import.meta.url), 'utf8'));
  for (let i = 0; i < 2; i++)   await pg.query(readFileSync(new URL('../migrations/008_autocomplete.sql', import.meta.url), 'utf8'));
  await pg.query(readFileSync(new URL('../migrations/009_effect_owner_outcome.sql', import.meta.url), 'utf8'));
  await pg.query(readFileSync(new URL('../migrations/010_pr_author.sql', import.meta.url), 'utf8'));
  for (let i = 0; i < 2; i++) await pg.query(readFileSync(new URL('../migrations/011_build_view.sql', import.meta.url), 'utf8'));
  await pg.query(readFileSync(new URL('../migrations/012_send_hold_generation.sql', import.meta.url), 'utf8'));
  const now = { t: Date.parse('2026-10-25T10:00:00Z') };
  const issues = new Map<string, TestIssue>();
  const interactions = new Map<string, InteractionState & { issueId: string; prompt: string }>();
  const configs = new Map<string, Config | null>([[COMPANY, parseConfig(baseConfig(fake, configOver))]]);
  const secrets: Record<string, string> = { [SECRET_IDS.author]: 'author-pat', [SECRET_IDS.reviewer]: 'reviewer-pat', [SECRET_IDS.hook]: 'hook-secret-value', [SECRET_IDS.basic]: 'basic-secret-value' };
  const childIssues = { allowed: true, lostReplies: 0 };
  const checkouts = new Map<string, string>();
  const failReads = { task: 0, cards: 0 };
  // The same contract as worker.ts: a hidden task reads as absent, its card list as empty, and a failed RPC throws.
  const readable = async (c: string, id: string): Promise<boolean> => { if (failReads.task > 0) { failReads.task--; throw new Error('private-host-detail: task read failed'); } const i = issues.get(id); return !!i && i.companyId === c && !i.isPrivate; };
  const cards = async (c: string, issueId: string) => { if (failReads.cards > 0) { failReads.cards--; throw new Error('private-host-detail: card list failed'); } const i = issues.get(issueId); return i && i.companyId === c && !i.isPrivate ? [...interactions.values()].filter((x) => x.issueId === issueId) : []; };
  const metrics: Array<[string, number]> = []; const logs: string[] = [];
  const host: Host = {
    db: guarded(pg), now: () => now.t, uuid: () => randomUUID(),
    log: { info: (m) => logs.push(`i:${m}`), warn: (m, x) => logs.push(`w:${m} ${JSON.stringify(x ?? {})}`), error: (m, x) => logs.push(`e:${m} ${JSON.stringify(x ?? {})}`) },
    fetch: (u, i) => fetch(u, i),
    config: async (c) => configs.get(c) ?? null,
    configuredCompanies: async () => [...configs.entries()].filter(([, v]) => v).map(([k]) => k),
    resolveSecret: async (_c, ref) => { const v = secrets[ref.secretId]; if (v === undefined) throw new Error('no secret'); return v; },
    issues: {
      findByIdentifier: async (c, key) => { const i = [...issues.values()].find((x) => x.companyId === c && x.identifier.toUpperCase() === key.toUpperCase()); return i ?? null; },
      get: async (c, id) => (await readable(c, id).catch(() => false)) ? issues.get(id)! : null,
      readable,
      interactions: cards,
      blockers: async (c, id) => { const i = issues.get(id); if (!i || i.companyId !== c || i.blockersUnreadable) throw new Error('blockers unreadable'); return (i.blockedBy ?? []).map((b) => { const x = issues.get(b); if (!x) throw new Error('unknown blocker'); return { id: x.id, identifier: x.identifier, status: x.status }; }); },
      checkedOutBy: async (c, _agent, runId) => { const id = checkouts.get(runId); const i = id ? issues.get(id) : undefined; return !i || i.companyId !== c ? null : (await readable(c, i.id).catch(() => false)) ? i : { id: i.id, hidden: true as const }; },
      inProgressFor: async (c, agent) => [...issues.values()].filter((x) => x.companyId === c && x.assigneeAgentId === agent && x.status === 'in_progress'),
      comment: async (_c, id, body) => { issues.get(id)!.comments.push(body); },
      setStatus: async (_c, id, status) => { issues.get(id)!.status = status; },
      wake: async (_c, id, reason, key) => { issues.get(id)!.wakes.push({ reason, key }); },
      requestConfirmation: async (_c, issueId, c) => { const id = randomUUID(); interactions.set(id, { id, issueId, status: 'pending', outcome: null, resolvedByUserId: null, resolvedByAgentId: null, prompt: c.prompt }); return { id }; },
      interaction: async (c, issueId, id) => (await cards(c, issueId)).find((x) => x.id === id) ?? null,
      createChild: async (c, parentId, d) => {
        // A definite refusal (capability denial): the create is never attempted, so the claims may be released.
        if (!childIssues.allowed) throw new ChildCreateNotSent('capability issues.create not granted');
        const i: TestIssue = { id: randomUUID(), identifier: `CH-${issues.size + 1}`, status: 'todo', assigneeAgentId: d.assigneeAgentId, comments: [], wakes: [], companyId: c, title: d.title, parentId, description: d.description, pipelineEventOriginId: d.pipelineEventOriginId, reviewRequestOriginId: d.reviewRequestOriginId } as TestIssue;
        issues.set(i.id, i);
        // A lost reply: the create commits, then throws (the caller sees an unknown outcome and must reconcile on the origin id).
        if (childIssues.lostReplies > 0) { childIssues.lostReplies--; throw new Error('reply lost after commit'); }
        return i;
      },
      findReviewRequest: async (c, parentId, originId) => [...issues.values()].find((x) => x.companyId === c && x.parentId === parentId && x.reviewRequestOriginId === originId) ?? null,
      findPipelineEventChild: async (c, parentId, originId) => { const i = [...issues.values()].find((x) => x.companyId === c && x.parentId === parentId && x.pipelineEventOriginId === originId); return i ? { id: i.id } : null; },
    },
    metric: (n, v) => { metrics.push([n, v]); },
    // Tests download signed artifact URLs from the local fake server; anything else keeps the production guard's HTTPS rule.
    clientDeps: {
      apiBase: () => fake.base, loginBase: fake.login, sleep: async () => {},
      signedUrlGuard: (u) => { if (u.protocol !== 'https:' && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') throw new SendRefused('signed_url_unexpected_destination'); },
      // The local fake server is loopback; production validation would refuse it. This seam allows exactly the loopback fixture.
      resolveHost: async (host) => [{ address: host, family: host.includes(':') ? 6 : 4 }],
      validateAddresses: (_host, addrs) => addrs,
      downloadDeadlineMs: 10_000,
    },
  };
  return { host, pg, fake, now, issues, checkouts, configs, secrets, interactions, childIssues, failReads, metrics, logs, stop: () => pg.stop() };
}

export function addIssue(h: Harness, identifier: string, over: Partial<TestIssue> = {}): TestIssue {
  const i: TestIssue = { id: randomUUID(), identifier, status: 'in_progress', assigneeAgentId: AUTHOR_AGENT, comments: [], wakes: [], companyId: COMPANY, ...over };
  h.issues.set(i.id, i);
  return i;
}

/** A write tool whose outcome is unknown or partial throws to the host; this asserts the throw and returns the handler's own result. */
export async function unknownOutcome(call: Promise<ToolOut>): Promise<ToolOut> {
  let out: ToolOut | undefined;
  await assert.rejects(call, (e) => { assert.ok(e instanceof UnknownWriteOutcome, String(e)); out = e.out; return true; });
  return out!;
}

