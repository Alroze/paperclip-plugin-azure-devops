// Data for the task-page Azure DevOps tab and the company Azure DevOps page (0.19.0). Read only.
// Pull requests, links and checks come from the plugin's stored rows (the webhook and the 5-minute reconciler keep them current).
// Builds are stored only when a build webhook arrives, so the newest ones are also read live from Azure DevOps with the plugin's own
// reviewer/author credentials: bounded (a few calls per view), cached for 20-30 s, never written to Azure DevOps. Every query filters by company_id.
import type { Config, ProjectConfig } from './config.ts';
import type { Db } from './host.ts';
import { NS } from './namespace.ts';
import { Store, type PrRow } from './store.ts';
import {
  hiddenIssueView, issueView, mergeBuilds, overviewView, unconfiguredOverview, DAY_MS,
  type BuildInput, type IssueAdoView, type IssueTag, type OverviewView,
} from './ado-view.ts';

/** One build as `AdoApi.builds` returns it. */
export interface LiveBuildRow {
  id?: number; status?: string; result?: string; sourceBranch?: string; queueTime?: string; startTime?: string; finishTime?: string; buildNumber?: string;
  definition?: { id?: number; name?: string }; _links?: { web?: { href?: string } };
}
export interface LiveQuery { branchName?: string; minTime?: string; top: number }

export interface ViewDeps {
  db: Db;
  now(): number;
  config(companyId: string): Promise<Config | null>;
  /** True when the host lets this plugin read the task (false for a private, missing or other-company task). Throws when the read itself fails. */
  issueReadable(companyId: string, issueId: string): Promise<boolean>;
  /** The task's key (for example KEY-12) when the host shows the task to this plugin, else null. */
  issueIdentifier(companyId: string, issueId: string): Promise<string | null>;
  liveBuilds(companyId: string, cfg: Config, project: ProjectConfig, q: LiveQuery): Promise<LiveBuildRow[]>;
}

/** Task page availability: the tab is offered for every task the plugin can read, also one with nothing linked yet, so it can be opened. */
export async function issueAvailable(deps: Pick<ViewDeps, 'issueReadable'>, companyId: string, issueId: string): Promise<{ available: boolean }> {
  if (!companyId || !issueId) return { available: false };
  try { return { available: await deps.issueReadable(companyId, issueId) }; } catch { return { available: false }; }
}

// ---- a small time-bounded cache, capped so it cannot grow

class Ttl<T> {
  private m = new Map<string, { at: number; v: T }>();
  private ttlMs: number; private max: number;
  constructor(ttlMs: number, max: number) { this.ttlMs = ttlMs; this.max = max; }
  get(k: string, now: number): T | undefined { const e = this.m.get(k); return e && now - e.at < this.ttlMs ? e.v : undefined; }
  set(k: string, v: T, now: number): void {
    if (this.m.size >= this.max) for (const [key, e] of this.m) { if (now - e.at >= this.ttlMs || this.m.size >= this.max) this.m.delete(key); if (this.m.size < this.max / 2) break; }
    this.m.set(k, { at: now, v });
  }
}
const liveCache = new Ttl<LiveBuildRow[]>(25_000, 200);
const identCache = new Ttl<string | null>(60_000, 500);

const toBuild = (projectId: string, r: LiveBuildRow): BuildInput | null => typeof r.id === 'number' ? ({
  buildId: r.id, projectId, buildNumber: r.buildNumber ?? null, definitionName: r.definition?.name ?? null, pipelineId: r.definition?.id ?? null, status: r.status ?? null, result: r.result ?? null,
  sourceBranch: r.sourceBranch ?? null, queueTime: r.queueTime ?? null, startTime: r.startTime ?? null, finishTime: r.finishTime ?? null, webUrl: r._links?.web?.href ?? null, source: 'live',
}) : null;

async function live(deps: ViewDeps, companyId: string, cfg: Config, project: ProjectConfig, q: LiveQuery): Promise<BuildInput[]> {
  const key = `${companyId}|${project.projectId.toLowerCase()}|${q.branchName ?? ''}|${q.minTime ? 'since' : ''}|${q.top}`;
  const now = deps.now();
  let rows = liveCache.get(key, now);
  if (!rows) { rows = await deps.liveBuilds(companyId, cfg, project, q); liveCache.set(key, rows, now); }
  return rows.map((r) => toBuild(project.projectId, r)).filter((b): b is BuildInput => !!b);
}

const BUILD_COLS = 'build_id, project_id, build_number, definition_name, pipeline_id, status, result, source_branch, queue_time, start_time, finished_at, web_url, fetched_at';
const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : typeof v === 'string' ? v : null);
function storedBuild(r: Record<string, unknown>): BuildInput {
  return {
    buildId: Number(r.build_id), projectId: String(r.project_id), buildNumber: (r.build_number as string | null) ?? null, definitionName: (r.definition_name as string | null) ?? null,
    pipelineId: r.pipeline_id == null ? null : Number(r.pipeline_id), status: (r.status as string | null) ?? null, result: (r.result as string | null) ?? null, sourceBranch: (r.source_branch as string | null) ?? null,
    queueTime: iso(r.queue_time), startTime: iso(r.start_time), finishTime: iso(r.finished_at), webUrl: (r.web_url as string | null) ?? null, fetchedAt: iso(r.fetched_at), source: 'stored',
  };
}
const projectOf = (cfg: Config, projectId: string): ProjectConfig | undefined => cfg.projects.find((p) => p.projectId.toLowerCase() === projectId.toLowerCase());
const LIVE_ERROR = 'Live build details could not be read from Azure DevOps just now, so builds may be missing or out of date. Pull requests and checks are from the last sync.';

// ---- the task tab

export const ISSUE_PRS = 8;
export const LIVE_PRS = 4;

export async function loadIssueAdo(deps: ViewDeps, companyId: string, issueId: string): Promise<IssueAdoView> {
  const now = deps.now();
  let readable = false;
  try { readable = await deps.issueReadable(companyId, issueId); } catch { readable = false; }
  if (!readable) return hiddenIssueView(now);
  const cfg = await deps.config(companyId);
  const store = new Store(deps.db);
  const links = await store.linksForIssue(companyId, issueId);

  const prs: PrRow[] = [];
  for (const l of links.filter((x) => x.kind === 'pull_request').slice(0, ISSUE_PRS * 2)) {
    const pr = await store.findPrById(companyId, l.projectId, l.repoId, Number(l.externalId));
    if (pr && !prs.some((p) => p.projectId.toLowerCase() === pr.projectId.toLowerCase() && p.repoId === pr.repoId && p.prId === pr.prId)) prs.push(pr);
    if (prs.length >= ISSUE_PRS) break;
  }
  const workItems: Array<{ id: number; state: string | null }> = [];
  for (const l of links.filter((x) => x.kind === 'work_item').slice(0, 10)) workItems.push({ id: Number(l.externalId), state: (await store.getWi(companyId, l.org, l.projectId, Number(l.externalId)))?.state ?? null });

  // Stored builds: those on each pull request's branches, and builds linked to the task directly.
  let stored: BuildInput[] = [];
  for (const pr of prs) {
    const rows = await deps.db.query(`SELECT ${BUILD_COLS} FROM ${NS}.build WHERE company_id=$1 AND lower(project_id)=lower($2) AND source_branch IN ($3,$4) ORDER BY fetched_at DESC LIMIT 15`, [companyId, pr.projectId, pr.sourceRef, `refs/pull/${pr.prId}/merge`]);
    stored = stored.concat(rows.map(storedBuild));
  }
  for (const l of links.filter((x) => x.kind === 'build').slice(0, 10)) {
    const rows = await deps.db.query(`SELECT ${BUILD_COLS} FROM ${NS}.build WHERE company_id=$1 AND lower(project_id)=lower($2) AND build_id=$3 LIMIT 1`, [companyId, l.projectId, Number(l.externalId)]);
    stored = stored.concat(rows.map(storedBuild));
  }

  // Live builds for the newest open pull requests first. A failure here never hides the stored data.
  let liveErr: string | null = null; let liveRows: BuildInput[] = [];
  if (cfg) {
    const order = [...prs].sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active')).slice(0, LIVE_PRS);
    const calls = order.flatMap((pr) => { const project = projectOf(cfg, pr.projectId); return project ? [pr.sourceRef, `refs/pull/${pr.prId}/merge`].filter(Boolean).map((branchName) => ({ project, branchName })) : []; });
    const settled = await Promise.allSettled(calls.map((c) => live(deps, companyId, cfg, c.project, { branchName: c.branchName, top: 10 })));
    for (const s of settled) { if (s.status === 'fulfilled') liveRows = liveRows.concat(s.value); else liveErr = LIVE_ERROR; }
  }
  return issueView({ now, configured: !!cfg, prs, builds: mergeBuilds(stored, liveRows), workItems, liveError: liveErr, requireReviewStatus: !!cfg?.review.publishStatus });
}

// ---- the company page

export async function loadOverview(deps: ViewDeps, companyId: string): Promise<OverviewView> {
  const now = deps.now();
  const cfg = await deps.config(companyId);
  if (!cfg) return unconfiguredOverview(now);
  const store = new Store(deps.db);
  const prs = await store.activePrs(companyId);

  // Which task each open pull request is linked to: exact links first, newest first.
  const linkRows = await deps.db.query<{ issue_id: string; project_id: string; repo_id: string; external_id: string; confidence: string }>(
    `SELECT issue_id, project_id, repo_id, external_id, confidence FROM ${NS}.link WHERE company_id=$1 AND kind='pull_request' AND released_at IS NULL ORDER BY (confidence='exact') DESC, last_seen_at DESC LIMIT 1000`, [companyId]);
  const prKey = (projectId: string, repoId: string, prId: number | string) => `${projectId.toLowerCase()}/${repoId}/${prId}`;
  const issueOf = new Map<string, string>();
  for (const l of linkRows) { const k = prKey(l.project_id, l.repo_id, l.external_id); if (!issueOf.has(k)) issueOf.set(k, l.issue_id); }
  const tags = new Map<string, IssueTag | null>();
  const wanted = [...new Set(prs.map((p) => issueOf.get(prKey(p.projectId, p.repoId, p.prId))).filter((x): x is string => !!x))].slice(0, 150);
  for (let i = 0; i < wanted.length; i += 8) {
    await Promise.all(wanted.slice(i, i + 8).map(async (id) => {
      let ident = identCache.get(`${companyId}|${id}`, now);
      if (ident === undefined) { try { ident = await deps.issueIdentifier(companyId, id); } catch { ident = null; } identCache.set(`${companyId}|${id}`, ident, now); }
      tags.set(id, ident ? { id, identifier: ident } : null);
    }));
  }
  const issueByPr = (p: { projectId: string; repoId: string; prId: number }): IssueTag | null => { const id = issueOf.get(prKey(p.projectId, p.repoId, p.prId)); return id ? tags.get(id) ?? null : null; };

  const since = new Date(now - DAY_MS).toISOString();
  const stored = (await deps.db.query(`SELECT ${BUILD_COLS} FROM ${NS}.build WHERE company_id=$1 AND fetched_at >= $2::timestamptz ORDER BY fetched_at DESC LIMIT 300`, [companyId, since])).map(storedBuild);
  let liveErr: string | null = null; let liveRows: BuildInput[] = [];
  const settled = await Promise.allSettled(cfg.projects.slice(0, 10).map((project) => live(deps, companyId, cfg, project, { minTime: since, top: 100 })));
  for (const s of settled) { if (s.status === 'fulfilled') liveRows = liveRows.concat(s.value); else liveErr = LIVE_ERROR; }
  return overviewView({ now, prs, builds: mergeBuilds(stored, liveRows), issueByPr, liveError: liveErr, requireReviewStatus: cfg.review.publishStatus });
}
