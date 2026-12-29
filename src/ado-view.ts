// View models for the task-page "Azure DevOps" tab and the company-wide Azure DevOps page (0.19.0). Pure: no database, no network.
// Everything shown is built here from rows the plugin already stores, plus build rows read live from Azure DevOps by ado-data.ts.
// Read only. Any text that came from Azure DevOps goes through `redact` so a token-like string is never displayed.
import { prChipStatus, type ChipStatus, type PolicyBrief } from './ado/model.ts';

export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'muted';

/** What the view needs of a stored pull request (PrRow satisfies it). */
export interface PrInput {
  org: string; projectId: string; projectName: string; repoId: string; repoName: string; prId: number; url: string; title: string;
  status: string; mergeStatus: string; isDraft: boolean; sourceRef: string; targetRef: string;
  reviewers: Array<{ id: string; name: string; vote: number; required: boolean }>;
  policies: PolicyBrief[]; reviewStatus: 'succeeded' | 'pending' | 'failed' | 'none';
  changedAt: string; fetchedAt: string;
}
/** A build from the stored table or read live. Times are ISO strings. */
export interface BuildInput {
  buildId: number; projectId: string; buildNumber?: string | null; definitionName?: string | null; pipelineId?: number | null;
  status?: string | null; result?: string | null; sourceBranch?: string | null; queueTime?: string | null; startTime?: string | null; finishTime?: string | null;
  webUrl?: string | null; fetchedAt?: string | null; source: 'stored' | 'live';
}
export interface IssueTag { id: string; identifier: string }

// ---- redaction and links

const REDACTED = '[removed]';
const PATTERNS: Array<[RegExp, string | ((m: string, ...g: string[]) => string)]> = [
  [/\b(https?:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, '$1[removed]@'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`],
  [/\bBasic\s+[A-Za-z0-9+/=]{16,}/gi, `Basic ${REDACTED}`],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, REDACTED],
  [/\b(?:ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abprs]|sk|pk|AKIA)[-_]?[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\b((?:[a-z0-9_-]*)(?:token|secret|passw(?:or)?d|pwd|api[-_]?key|apikey|authorization|credential)s?\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi, (_m, k) => `${k}${REDACTED}`],
  [/\b[a-z2-7]{52}\b/g, REDACTED],
  // A long unbroken run of letters and digits that has both: an opaque key, never a branch or pipeline name a person wrote.
  [/\b(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{40,}\b/g, REDACTED],
];
/** Free text from Azure DevOps made safe to display: token-like spans removed, control characters dropped, length capped. */
export function redact(text: unknown, max = 200): string {
  if (typeof text !== 'string') return '';
  let out = text.replace(/[\u0000-\u001f\u007f]/g, ' ');
  for (const [re, to] of PATTERNS) out = out.replace(re, to as never);
  out = out.replace(/\s+/g, ' ').trim();
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}
/** Only an https Azure DevOps address is linked; query strings, user info and fragments are dropped. Anything else is no link. */
export function safeAdoUrl(u: unknown): string | null {
  if (typeof u !== 'string') return null;
  try {
    const url = new URL(u);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || !(host === 'dev.azure.com' || host.endsWith('.visualstudio.com'))) return null;
    return `https://${host}${url.pathname}`;
  } catch { return null; }
}
export const branchName = (ref: string | null | undefined): string => redact((ref ?? '').replace(/^refs\/heads\//, ''), 120);

// ---- pull requests

export interface PrView {
  key: string; prId: number; repository: string; project: string; title: string; url: string | null;
  status: string; statusLabel: string; statusTone: Tone; isDraft: boolean; open: boolean;
  sourceBranch: string; targetBranch: string; mergeLabel: string; mergeTone: Tone;
  reviewers: Array<{ name: string; vote: number; voteLabel: string; tone: Tone; required: boolean }>;
  policies: Array<{ name: string; status: string; label: string; tone: Tone; blocking: boolean }>;
  waitingOnReview: boolean; failingChecks: boolean; updatedAt: string; issue: IssueTag | null;
}

const VOTES: Record<number, [string, Tone]> = { 10: ['Approved', 'success'], 5: ['Approved with suggestions', 'success'], 0: ['No vote yet', 'muted'], [-5]: ['Waiting for the author', 'warning'], [-10]: ['Rejected', 'danger'] };
export const voteLabel = (v: number): [string, Tone] => VOTES[v] ?? [`Vote ${v}`, 'neutral'];
const POLICY: Record<string, [string, Tone]> = { approved: ['Passed', 'success'], rejected: ['Failed', 'danger'], broken: ['Broken', 'danger'], running: ['Running', 'info'], queued: ['Queued', 'neutral'], notApplicable: ['Not applicable', 'muted'] };
export function policyLabel(p: PolicyBrief): [string, Tone] {
  if (p.noBuild) return ['Queued, no build yet', 'warning'];
  if (p.staleBuild) return ['Build is for an older commit', 'warning'];
  return POLICY[p.status] ?? [redact(p.status, 30) || 'Unknown', 'neutral'];
}
const MERGE: Record<string, [string, Tone]> = { succeeded: ['Can merge', 'success'], conflicts: ['Merge conflicts', 'danger'], queued: ['Checking merge', 'neutral'], rejectedByPolicy: ['Blocked by policy', 'warning'], failure: ['Merge check failed', 'danger'], notSet: ['Not checked yet', 'muted'] };

/** No reviewer has voted at all: the pull request is waiting on its first review. */
export const isWaitingOnReview = (p: Pick<PrInput, 'status' | 'isDraft' | 'reviewers'>): boolean => p.status === 'active' && !p.isDraft && !p.reviewers.some((r) => r.vote !== 0);
export const hasFailingChecks = (p: Pick<PrInput, 'policies' | 'reviewStatus'>): boolean => p.policies.some((x) => x.status === 'rejected' || x.status === 'broken') || p.reviewStatus === 'failed';

export function prToView(p: PrInput, issue: IssueTag | null = null, requireReviewStatus = false): PrView {
  const chip: ChipStatus = prChipStatus({ ...p, createdById: '', lastMergeSourceCommit: '', lastMergeCommit: '', iterationCount: 0, terminal: p.status !== 'active' }, requireReviewStatus);
  const [mergeLabel, mergeTone] = MERGE[p.mergeStatus] ?? [redact(p.mergeStatus, 30) || 'Unknown', 'neutral' as Tone];
  return {
    key: `${p.projectId.toLowerCase()}/${p.repoId}/${p.prId}`, prId: p.prId, repository: redact(p.repoName, 80), project: redact(p.projectName, 80), title: redact(p.title, 200), url: safeAdoUrl(p.url),
    status: p.status, statusLabel: chip.statusLabel, statusTone: chip.statusTone, isDraft: p.isDraft, open: p.status === 'active',
    sourceBranch: branchName(p.sourceRef), targetBranch: branchName(p.targetRef), mergeLabel, mergeTone,
    reviewers: p.reviewers.slice(0, 20).map((r) => { const [label, tone] = voteLabel(r.vote); return { name: redact(r.name, 80), vote: r.vote, voteLabel: label, tone, required: r.required }; }),
    policies: p.policies.slice(0, 20).map((x) => { const [label, tone] = policyLabel(x); return { name: redact(x.name, 80), status: x.status, label, tone, blocking: x.blocking }; }),
    waitingOnReview: isWaitingOnReview(p), failingChecks: hasFailingChecks(p), updatedAt: p.changedAt || p.fetchedAt, issue,
  };
}

// ---- builds

export interface BuildView {
  key: string; buildId: number; buildNumber: string; definition: string; status: string; label: string; tone: Tone; result: string | null;
  queuedAt: string | null; startedAt: string | null; finishedAt: string | null; durationMs: number | null; running: boolean; waiting: boolean; failed: boolean;
  branch: string; url: string | null; pr: { prId: number; repository: string } | null; issue: IssueTag | null; source: 'stored' | 'live';
}
export function buildLabel(status: string | null | undefined, result: string | null | undefined): [string, Tone] {
  if (status === 'inProgress') return ['Running', 'info'];
  if (status === 'notStarted') return ['Queued', 'neutral'];
  if (status === 'cancelling') return ['Cancelling', 'warning'];
  if (status === 'postponed') return ['Postponed', 'muted'];
  switch (result) {
    case 'succeeded': return ['Succeeded', 'success'];
    case 'failed': return ['Failed', 'danger'];
    case 'partiallySucceeded': return ['Partly succeeded', 'warning'];
    case 'canceled': return ['Canceled', 'muted'];
    default: return [status === 'completed' ? 'Finished' : redact(status ?? '', 30) || 'Unknown', 'neutral'];
  }
}
const ms = (iso: string | null | undefined): number | null => { if (!iso) return null; const t = Date.parse(iso); return Number.isFinite(t) ? t : null; };
/** The time a build is ordered by: when it was queued, else started, finished or last read. */
export const buildTime = (b: Pick<BuildInput, 'queueTime' | 'startTime' | 'finishTime' | 'fetchedAt'>): number => ms(b.queueTime) ?? ms(b.startTime) ?? ms(b.finishTime) ?? ms(b.fetchedAt) ?? 0;

/** Which pull request a build ran for: its source branch, or the pull request's merge ref that policy builds use. */
export function prForBranch<T extends { prId: number; sourceRef: string }>(branch: string | null | undefined, prs: T[]): T | null {
  if (!branch) return null;
  const m = /^refs\/pull\/(\d+)\/(?:merge|head)$/.exec(branch);
  if (m) return prs.find((p) => p.prId === Number(m[1])) ?? null;
  return prs.find((p) => p.sourceRef === branch) ?? null;
}

export function buildToView(b: BuildInput, now: number, pr: { prId: number; repoName: string } | null = null, issue: IssueTag | null = null): BuildView {
  const [label, tone] = buildLabel(b.status, b.result);
  const start = ms(b.startTime), fin = ms(b.finishTime);
  const running = b.status === 'inProgress' || b.status === 'cancelling';
  const durationMs = start !== null && fin !== null ? Math.max(0, fin - start) : start !== null && running ? Math.max(0, now - start) : null;
  return {
    key: `${b.projectId.toLowerCase()}:${b.buildId}`, buildId: b.buildId, buildNumber: redact(b.buildNumber ?? '', 60) || String(b.buildId),
    definition: redact(b.definitionName ?? '', 100) || (b.pipelineId ? `Pipeline ${b.pipelineId}` : 'Pipeline'),
    status: b.status ?? '', label, tone, result: b.result ?? null, queuedAt: b.queueTime ?? null, startedAt: b.startTime ?? null, finishedAt: b.finishTime ?? null, durationMs, running,
    waiting: b.status === 'notStarted', failed: b.result === 'failed', branch: branchName(b.sourceBranch), url: safeAdoUrl(b.webUrl),
    pr: pr ? { prId: pr.prId, repository: redact(pr.repoName, 80) } : null, issue, source: b.source,
  };
}

/** One list from the stored and the live reads of the same build: the live row wins, missing fields come from the stored row. Newest first. */
export function mergeBuilds(stored: BuildInput[], live: BuildInput[]): BuildInput[] {
  const by = new Map<string, BuildInput>();
  const key = (b: BuildInput) => `${b.projectId.toLowerCase()}:${b.buildId}`;
  for (const b of stored) by.set(key(b), b);
  for (const b of live) {
    const old = by.get(key(b));
    by.set(key(b), old ? { ...old, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== null && v !== undefined)), source: 'live' } as BuildInput : b);
  }
  return [...by.values()].sort((a, b) => buildTime(b) - buildTime(a) || b.buildId - a.buildId);
}

// ---- the task tab

export interface IssueAdoView {
  visible: boolean; configured: boolean; generatedAt: number; canLink: boolean;
  prs: PrView[]; builds: BuildView[]; buildsTruncated: boolean;
  workItems: Array<{ id: number; state: string | null }>;
  counts: { prs: number; openPrs: number; builds: number; running: number; failed: number };
  liveError: string | null;
}
export const BUILDS_ON_TAB = 30;

export function issueView(i: {
  now: number; configured: boolean; prs: PrInput[]; builds: BuildInput[]; workItems?: Array<{ id: number; state: string | null }>; liveError?: string | null; requireReviewStatus?: boolean;
}): IssueAdoView {
  const prs = [...i.prs].sort((a, b) => Date.parse(b.changedAt || b.fetchedAt) - Date.parse(a.changedAt || a.fetchedAt));
  const views = prs.map((p) => prToView(p, null, i.requireReviewStatus));
  const all = [...i.builds].sort((a, b) => buildTime(b) - buildTime(a) || b.buildId - a.buildId)
    .map((b) => { const pr = prForBranch(b.sourceBranch, prs); return buildToView(b, i.now, pr, null); });
  const builds = all.slice(0, BUILDS_ON_TAB);
  return {
    visible: true, configured: i.configured, generatedAt: i.now, canLink: i.configured, prs: views, builds, buildsTruncated: all.length > builds.length, workItems: i.workItems ?? [],
    counts: { prs: views.length, openPrs: views.filter((p) => p.open).length, builds: all.length, running: all.filter((b) => b.running || b.waiting).length, failed: all.filter((b) => b.failed).length },
    liveError: i.liveError ?? null,
  };
}
/** What the tab says when the plugin cannot read the task. Nothing else leaks. */
export const hiddenIssueView = (now: number): IssueAdoView => ({ visible: false, configured: false, generatedAt: now, canLink: false, prs: [], builds: [], buildsTruncated: false, workItems: [], counts: { prs: 0, openPrs: 0, builds: 0, running: 0, failed: 0 }, liveError: null });

// ---- the company page

export interface OverviewView {
  configured: boolean; generatedAt: number; liveError: string | null; truncated: boolean;
  counts: { openPrs: number; waitingOnReview: number; failingChecks: number; buildsRunning: number; buildsQueued: number; buildsFailed24h: number };
  prs: PrView[]; builds: BuildView[]; repositories: string[];
}
export const DAY_MS = 24 * 3600_000;
export const OVERVIEW_PRS = 100;
export const OVERVIEW_BUILDS = 100;

export function overviewView(i: {
  now: number; prs: PrInput[]; builds: BuildInput[]; issueByPr: (p: PrInput) => IssueTag | null; liveError?: string | null; requireReviewStatus?: boolean;
}): OverviewView {
  const open = i.prs.filter((p) => p.status === 'active').sort((a, b) => Date.parse(b.changedAt || b.fetchedAt) - Date.parse(a.changedAt || a.fetchedAt));
  const since = i.now - DAY_MS;
  const recent = i.builds.filter((b) => b.status === 'inProgress' || b.status === 'notStarted' || buildTime(b) >= since || (ms(b.finishTime) ?? 0) >= since)
    .sort((a, b) => buildTime(b) - buildTime(a) || b.buildId - a.buildId);
  const prViews = open.slice(0, OVERVIEW_PRS).map((p) => prToView(p, i.issueByPr(p), i.requireReviewStatus));
  const builds = recent.slice(0, OVERVIEW_BUILDS).map((b) => {
    const pr = prForBranch(b.sourceBranch, i.prs);
    return buildToView(b, i.now, pr, pr ? i.issueByPr(pr) : null);
  });
  return {
    configured: true, generatedAt: i.now, liveError: i.liveError ?? null, truncated: open.length > OVERVIEW_PRS || recent.length > OVERVIEW_BUILDS,
    counts: {
      openPrs: open.length, waitingOnReview: open.filter(isWaitingOnReview).length, failingChecks: open.filter(hasFailingChecks).length,
      buildsRunning: recent.filter((b) => b.status === 'inProgress').length, buildsQueued: recent.filter((b) => b.status === 'notStarted').length,
      buildsFailed24h: recent.filter((b) => b.result === 'failed' && (ms(b.finishTime) ?? buildTime(b)) >= since).length,
    },
    prs: prViews, builds, repositories: [...new Set(prViews.map((p) => p.repository).filter(Boolean))].sort(),
  };
}
export const unconfiguredOverview = (now: number): OverviewView => ({ configured: false, generatedAt: now, liveError: null, truncated: false, counts: { openPrs: 0, waitingOnReview: 0, failingChecks: 0, buildsRunning: 0, buildsQueued: 0, buildsFailed24h: 0 }, prs: [], builds: [], repositories: [] });
