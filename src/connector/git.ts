// Git hosting provider hooks for the host: credentials for git over HTTPS to Azure DevOps (managed checkouts, workspace preparation) and pull request
// lookup. The host-side hooks only; the agent's in-shell git keeps using the plugin's git helper (host/install-git-access.sh).
import type { AdoPullRequest } from '../ado/model.ts';
import { prWebUrl } from '../ado/model.ts';
import { AdoError } from '../ado/client.ts';
import { parseAdoUrl, parseGitRemote, type AdoRepoRef } from '../ado/urls.ts';
import type { Config, ProjectConfig } from '../config.ts';
import type { Service } from '../service.ts';

export interface GitCredentialRequest { companyId: string; providerKey: string; host: string; remoteUrl: string; operation: 'read' | 'write' }
export interface GitCredentialResult { authorizationHeader: string; expiresAt?: string | null }
export interface PullRequestRecord { url: string; number: number; state: 'open' | 'draft' | 'closed' | 'merged'; headRef: string | null; headSha: string | null; baseRef: string | null; mergeCommitSha: string | null }

/** The configured project and repository a ref points at, or null when it is another organization or outside the selected scope. */
export function inScope(cfg: Config, ref: Pick<AdoRepoRef, 'org' | 'project' | 'repo'>): ProjectConfig | null {
  if (ref.org.toLowerCase() !== cfg.organization.name.toLowerCase()) return null;
  const p = cfg.projects.find((x) => x.name.toLowerCase() === ref.project.toLowerCase() || x.projectId.toLowerCase() === ref.project.toLowerCase());
  if (!p) return null;
  return p.repositories.length === 0 || p.repositories.some((r) => r.toLowerCase() === ref.repo.toLowerCase()) ? p : null;
}

/** Credential for git to a repository inside the configured scope, as the author bot. Anything else gets nothing. */
export async function resolveGitCredential(svc: Service, req: GitCredentialRequest): Promise<GitCredentialResult | null> {
  const cfg = await svc.host.config(req.companyId);
  if (!cfg) return null;
  const ref = parseGitRemote(req.remoteUrl);
  if (!ref || !inScope(cfg, ref)) return null;
  try {
    const client = svc.clientFor(req.companyId, cfg, 'author');
    const authorizationHeader = await client.authorizationHeader();
    const { expiresAt } = await client.accessToken();
    return { authorizationHeader, ...(expiresAt ? { expiresAt: new Date(expiresAt).toISOString() } : {}) };
  } catch (e) {
    svc.host.log.warn('git credential not available', { code: e instanceof AdoError ? e.code : 'error' });
    return null;
  }
}

/** Azure DevOps pull request to the host's record: completed is merged, abandoned is closed, active is open (draft when it is a draft). */
export function pullRequestRecord(org: string, hostForm: string, projectName: string, pr: AdoPullRequest): PullRequestRecord {
  const state = pr.status === 'completed' ? 'merged' : pr.status === 'abandoned' ? 'closed' : pr.isDraft ? 'draft' : 'open';
  return {
    url: prWebUrl(org, hostForm, pr.repository?.project?.name ?? projectName, pr.repository?.name ?? '', pr.pullRequestId), number: pr.pullRequestId, state,
    headRef: pr.sourceRefName ?? null, headSha: pr.lastMergeSourceCommit?.commitId ?? null, baseRef: pr.targetRefName ?? null,
    mergeCommitSha: state === 'merged' ? pr.lastMergeCommit?.commitId ?? null : null,
  };
}

export async function resolvePullRequest(svc: Service, p: { companyId: string; url: string }): Promise<PullRequestRecord | null> {
  const cfg = await svc.host.config(p.companyId);
  const ref = parseAdoUrl(p.url);
  if (!cfg || !ref || ref.kind !== 'pull_request' || !ref.repo || !inScope(cfg, { org: ref.org, project: ref.project, repo: ref.repo })) return null;
  try {
    const pr = (await svc.api(p.companyId, cfg, 'reviewer').getPr(ref.project, ref.repo, ref.id)).data;
    return pullRequestRecord(cfg.organization.name, cfg.organization.hostForm, ref.project, pr);
  } catch (e) {
    if (e instanceof AdoError && e.code === 'not_found_or_forbidden') return null;
    throw e;
  }
}

const FIND_LIMIT = 100;
export async function findPullRequests(svc: Service, p: { companyId: string; repoUrl: string; headSha: string; baseRef: string | null }): Promise<{ pullRequests: PullRequestRecord[]; complete: boolean }> {
  const cfg = await svc.host.config(p.companyId);
  const ref = parseGitRemote(p.repoUrl);
  if (!cfg || !ref || !inScope(cfg, ref)) return { pullRequests: [], complete: true };
  const api = svc.api(p.companyId, cfg, 'reviewer');
  const all = await api.listPrs(ref.project, ref.repo, { status: 'all', top: FIND_LIMIT });
  const sha = p.headSha.toLowerCase();
  const base = p.baseRef?.replace(/^refs\/heads\//, '').toLowerCase() ?? null;
  const hits = all.filter((pr) => (pr.lastMergeSourceCommit?.commitId?.toLowerCase() === sha || (pr.status === 'completed' && pr.lastMergeCommit?.commitId?.toLowerCase() === sha))
    && (!base || (pr.targetRefName ?? '').replace(/^refs\/heads\//, '').toLowerCase() === base));
  return { pullRequests: hits.map((pr) => pullRequestRecord(cfg.organization.name, cfg.organization.hostForm, ref.project, pr)), complete: all.length < FIND_LIMIT };
}
