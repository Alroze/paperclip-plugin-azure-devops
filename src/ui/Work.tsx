// The task-page "Azure DevOps" tab, the left-menu link and the company page (0.19.0). Read only: no button retries, approves, merges or queues anything.
// The one write the tab keeps is the existing "Link" box that attaches a pull request or work item URL to the task.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ErrorBoundary, useHostLocation, useHostNavigation, usePluginAction, usePluginData } from '@paperclipai/plugin-sdk/ui';
import type { PluginDetailTabProps, PluginPageProps, PluginSidebarProps } from '@paperclipai/plugin-sdk/ui';
import type { BuildView, IssueAdoView, OverviewView, PrView } from '../ado-view.ts';
import { Banner, Btn, Chip, Styles } from './kit.tsx';

/** The page's route under the company prefix (manifest slot `ado-work-page`). */
export const WORK_ROUTE = '/azure-devops-work';
const REFRESH_MS = 25_000;

/** Refresh every 25 s, and only while the browser tab is visible. */
export function useVisibleRefresh(refreshFn: () => void, enabled: boolean): void {
  const ref = useRef(refreshFn);
  ref.current = refreshFn;
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(() => { if (typeof document === 'undefined' || document.visibilityState !== 'hidden') ref.current(); }, REFRESH_MS);
    return () => clearInterval(t);
  }, [enabled]);
}

const css = `
.ado .adow{display:grid;gap:14px}.ado .adow .pr{border:1px solid var(--border);border-radius:8px;padding:10px 12px;display:grid;gap:6px}
.ado .adow .pr h4{margin:0;font-size:13px;font-weight:600;overflow-wrap:anywhere}.ado .adow ul.plain{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:4px 6px}
.ado .adow .num{text-align:right;white-space:nowrap}.ado .adow td,.ado .adow th{font-size:12px}.ado .adow .chip.muted{color:var(--muted-foreground)}
.ado .adow .filters{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:end}.ado .adow .filters label{display:grid;gap:2px;font-size:12px}
.ado .adow .tile .big{font-variant-numeric:tabular-nums}.ado .adow .tile.bad .big{color:var(--destructive)}
`;
const tone = (t: string): string => (t === 'muted' ? 'muted' : t === 'neutral' ? '' : t);
const ADO_CHIP = ({ label, t }: { label: string; t: string }) => <Chip label={label} t={tone(t)} />;
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–');
export function duration(ms: number | null): string {
  if (ms === null) return '–';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min ${String(s % 60).padStart(2, '0')} s` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}
export function age(iso: string, now: number): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min` : s < 129600 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} d`;
}
const ext = (href: string | null, text: ReactNode, label: string) => (href ? <a href={href} target="_blank" rel="noreferrer noopener" aria-label={label}>{text}</a> : <>{text}</>);

function PrCard({ p, now }: { p: PrView; now: number }) {
  return (
    <article className="pr" aria-label={`Pull request ${p.repository} ${p.prId}`}>
      <div className="row">
        <h4>{ext(p.url, `${p.repository}!${p.prId}`, `Open pull request ${p.prId} in Azure DevOps`)} <span style={{ fontWeight: 400 }}>{p.title}</span></h4>
        <ADO_CHIP label={p.statusLabel} t={p.statusTone} />
        <ADO_CHIP label={p.mergeLabel} t={p.mergeTone} />
      </div>
      <p className="muted"><span className="mono">{p.sourceBranch || '?'}</span> to <span className="mono">{p.targetBranch || '?'}</span>. Updated {age(p.updatedAt, now)} ago.</p>
      <div className="row"><strong>Reviewers</strong>
        {p.reviewers.length === 0 ? <span className="muted">none yet</span> : <ul className="plain">{p.reviewers.map((r, i) => <li key={i}><ADO_CHIP label={`${r.name}${r.required ? ' (required)' : ''}: ${r.voteLabel}`} t={r.tone} /></li>)}</ul>}
      </div>
      <div className="row"><strong>Checks</strong>
        {p.policies.length === 0 ? <span className="muted">no policies</span> : <ul className="plain">{p.policies.map((c, i) => <li key={i}><ADO_CHIP label={`${c.name}${c.blocking ? '' : ' (optional)'}: ${c.label}`} t={c.tone} /></li>)}</ul>}
      </div>
    </article>
  );
}

function BuildsTable({ builds, withTask }: { builds: BuildView[]; withTask?: boolean }) {
  return (
    <div className="scroll" tabIndex={0} style={{ maxHeight: 420 }}>
      <table>
        <thead><tr><th scope="col">Pipeline</th><th scope="col">Build</th><th scope="col">Result</th><th scope="col">Queued</th><th scope="col">Started</th><th scope="col">Finished</th><th scope="col" className="num">Duration</th><th scope="col">Pull request</th>{withTask ? <th scope="col">Task</th> : null}</tr></thead>
        <tbody>{builds.map((b) => (
          <tr key={b.key}>
            <th scope="row" style={{ fontWeight: 500 }}>{b.definition}</th>
            <td>{ext(b.url, `#${b.buildNumber}`, `Open build ${b.buildNumber} in Azure DevOps`)}<div className="muted mono">{b.branch}</div></td>
            <td><ADO_CHIP label={b.label} t={b.tone} /></td>
            <td>{when(b.queuedAt)}</td><td>{when(b.startedAt)}</td><td>{b.running ? 'running' : when(b.finishedAt)}</td>
            <td className="num">{duration(b.durationMs)}{b.running && b.durationMs !== null ? ' so far' : ''}</td>
            <td>{b.pr ? `${b.pr.repository}!${b.pr.prId}` : <span className="muted">–</span>}</td>
            {withTask ? <td>{b.issue ? <TaskLink t={b.issue} /> : <span className="muted">–</span>}</td> : null}
          </tr>))}
        </tbody>
      </table>
    </div>
  );
}

function TaskLink({ t }: { t: { id: string; identifier: string } }) {
  const nav = useHostNavigation();
  return <a {...nav.linkProps(`/issues/${encodeURIComponent(t.identifier)}`)}>{t.identifier}</a>;
}

// ---- the tab

export function IssueTab({ context }: PluginDetailTabProps) {
  const companyId = context.companyId ?? '';
  const issueId = context.entityId;
  const q = usePluginData<IssueAdoView>('issue-ado', { companyId, issueId });
  const link = usePluginAction('link-url');
  const [url, setUrl] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  useVisibleRefresh(() => q.refresh(), !!companyId && !!issueId);
  const d = q.data;

  const body = () => {
    if (!companyId || !issueId) return <p className="muted">Open a task to see its Azure DevOps work.</p>;
    if (!d) return q.error ? null : <p className="muted" role="status">Loading…</p>;
    if (!d.visible) return <p className="muted">The Azure DevOps plugin cannot read this task, so it shows nothing for it.</p>;
    if (!d.configured) return <p className="muted">Azure DevOps is not set up for this company yet. Open Azure DevOps settings to connect it.</p>;
    const none = !d.prs.length && !d.builds.length && !d.workItems.length;
    return (
      <>
        {none ? <p className="muted">No Azure DevOps pull request, pipeline run or work item is linked to this task yet. A branch named like <span className="mono">agent/key-123-topic</span> links automatically.</p> : (
          <p role="status" aria-live="polite"><strong>{d.counts.openPrs} open</strong> of {d.counts.prs} pull request{d.counts.prs === 1 ? '' : 's'}; {d.counts.builds} build{d.counts.builds === 1 ? '' : 's'}{d.counts.running ? `, ${d.counts.running} running or queued` : ''}{d.counts.failed ? `, ${d.counts.failed} failed` : ''}.</p>)}
        {d.liveError ? <Banner tone="info">{d.liveError}</Banner> : null}
        <section className="card" aria-labelledby="ado-prs-h"><h3 id="ado-prs-h">Pull requests</h3>
          {d.prs.length === 0 ? <p className="muted">No pull request is linked to this task.</p> : d.prs.map((p) => <PrCard key={p.key} p={p} now={d.generatedAt} />)}
        </section>
        <section className="card" aria-labelledby="ado-builds-h"><h3 id="ado-builds-h">Pipelines</h3>
          {d.builds.length === 0 ? <p className="muted">No pipeline run found for this task's pull requests yet.</p> : <><BuildsTable builds={d.builds} />{d.buildsTruncated ? <p className="hint">Showing the newest {d.builds.length} runs.</p> : null}</>}
        </section>
        {d.workItems.length ? <section className="card" aria-labelledby="ado-wi-h"><h3 id="ado-wi-h">Work items</h3><ul className="plain">{d.workItems.map((w) => <li key={w.id}><Chip label={`#${w.id}: ${w.state ?? 'not synced'}`} /></li>)}</ul></section> : null}
        {d.canLink ? (
          <div className="row"><label htmlFor="ado-lk" className="sr">Pull request or work item URL</label><input id="ado-lk" type="text" placeholder="Paste a pull request or work item URL" value={url} onChange={(e) => setUrl(e.target.value)} style={{ minWidth: 320 }} />
            <Btn disabled={!url} onClick={async () => { try { await link({ issueId, url }); setUrl(''); setMsg('Linked.'); q.refresh(); } catch { setMsg('Could not link: check the URL belongs to the configured organization and scope.'); } }}>Link</Btn></div>) : null}
        {msg ? <p className="muted" role="status">{msg}</p> : null}
      </>
    );
  };
  return (
    <ErrorBoundary>
      <div className="ado"><Styles /><style>{css}</style>
        <section className="adow" aria-label="Azure DevOps work for this task">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <p className="hint" role="status">{d ? `Updated ${clock(d.generatedAt)}. Refreshes every 25 seconds while this tab is visible.` : ''}</p>
            <button type="button" className="btn" onClick={() => q.refresh()} disabled={q.loading} aria-label="Refresh Azure DevOps work now">{q.loading ? 'Refreshing…' : 'Refresh'}</button>
          </div>
          {q.error ? <Banner tone="error">Could not load the Azure DevOps work for this task: {String(q.error.message ?? q.error).slice(0, 160)}{d ? ' Showing the last answer.' : ''}</Banner> : null}
          {body()}
        </section>
      </div>
    </ErrorBoundary>
  );
}

// ---- left menu and company page

function Icon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <circle cx="6" cy="6" r="2" /><circle cx="6" cy="18" r="2" /><circle cx="18" cy="18" r="2" /><path d="M6 8v8" /><path d="M18 16V9a3 3 0 0 0-3-3h-3" /><path d="m13 3-2 3 2 3" />
    </svg>
  );
}
export function AzureSidebarLink({ context }: PluginSidebarProps) {
  const nav = useHostNavigation();
  const loc = useHostLocation();
  if (!context.companyId) return null;
  const href = nav.resolveHref(WORK_ROUTE);
  const active = loc.pathname === href || loc.pathname.startsWith(`${href}/`);
  return (
    <a {...nav.linkProps(WORK_ROUTE)} aria-current={active ? 'page' : undefined}
      className={`flex items-center gap-2.5 mx-2 rounded-lg px-2 py-1.5 text-left font-medium transition-colors ${active ? 'bg-sidebar-accent text-sidebar-accent-foreground' : 'text-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground'}`}
      style={{ textDecoration: 'none' }}>
      <span className="relative flex size-4 shrink-0 items-center justify-center"><Icon /></span>
      <span className="min-w-0 flex-1 truncate">Azure DevOps</span>
    </a>
  );
}

const PR_FILTERS: Array<[string, string, (p: PrView) => boolean]> = [
  ['all', 'All open', () => true], ['waiting', 'Waiting on review', (p) => p.waitingOnReview], ['failing', 'Failing checks', (p) => p.failingChecks],
  ['draft', 'Draft', (p) => p.isDraft], ['ready', 'Ready to complete', (p) => p.statusLabel === 'Ready to complete'], ['conflicts', 'Merge conflicts', (p) => p.mergeLabel === 'Merge conflicts'],
];
const BUILD_FILTERS: Array<[string, string, (b: BuildView) => boolean]> = [
  ['all', 'All runs', () => true], ['running', 'Running', (b) => b.running], ['queued', 'Queued', (b) => b.waiting], ['failed', 'Failed', (b) => b.failed], ['ok', 'Succeeded', (b) => b.result === 'succeeded'],
];

export function AzureWorkPage({ context }: PluginPageProps) {
  const companyId = context.companyId ?? '';
  const q = usePluginData<OverviewView>('ado-overview', { companyId });
  useVisibleRefresh(() => q.refresh(), !!companyId);
  const [repo, setRepo] = useState('');
  const [prF, setPrF] = useState('all');
  const [bF, setBF] = useState('all');
  const [view, setView] = useState<'prs' | 'runs'>(() => (typeof window !== 'undefined' && window.location.hash === '#runs' ? 'runs' : 'prs'));
  const d = q.data;
  const prs = d ? d.prs.filter((p) => (!repo || p.repository === repo) && (PR_FILTERS.find((f) => f[0] === prF)?.[2](p) ?? true)) : [];
  const builds = d ? d.builds.filter((b) => (!repo || b.pr?.repository === repo) && (BUILD_FILTERS.find((f) => f[0] === bF)?.[2](b) ?? true)) : [];
  const tile = (label: string, n: number, bad = false) => <div className={`tile${bad && n > 0 ? ' bad' : ''}`}><span className="muted">{label}</span><span className="big">{n}</span></div>;
  return (
    <ErrorBoundary>
      <div className="ado" style={{ maxWidth: 1200, padding: 16 }}><Styles /><style>{css}</style>
        <main className="adow" aria-label="Azure DevOps pull requests and pipelines">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <h2>Azure DevOps</h2>
            <div className="row"><span className="hint" role="status">{d ? `Updated ${clock(d.generatedAt)}. Refreshes every 25 seconds while this page is visible.` : ''}</span>
              <button type="button" className="btn" onClick={() => q.refresh()} disabled={q.loading} aria-label="Refresh Azure DevOps now">{q.loading ? 'Refreshing…' : 'Refresh'}</button></div>
          </div>
          {q.error ? <Banner tone="error">Could not load Azure DevOps work: {String(q.error.message ?? q.error).slice(0, 160)}{d ? ' Showing the last answer.' : ''}</Banner> : null}
          {!d ? (q.error ? null : <p className="muted" role="status">Loading…</p>) : !d.configured ? <p className="muted">Azure DevOps is not set up for this company yet. Open Azure DevOps settings to connect it.</p> : (
            <>
              <div className="tiles">
                {tile('Open pull requests', d.counts.openPrs)}{tile('Waiting on review', d.counts.waitingOnReview)}{tile('Failing checks', d.counts.failingChecks, true)}
                {tile('Builds running', d.counts.buildsRunning)}{tile('Builds queued', d.counts.buildsQueued)}{tile('Builds failed (24 h)', d.counts.buildsFailed24h, true)}
              </div>
              {d.liveError ? <Banner tone="info">{d.liveError}</Banner> : null}
              {d.truncated ? <p className="hint">Showing the newest {d.prs.length} pull requests and {d.builds.length} runs.</p> : null}
              <div className="filters">
                <label>Repository<select value={repo} onChange={(e) => setRepo(e.target.value)}><option value="">All repositories</option>{d.repositories.map((r) => <option key={r} value={r}>{r}</option>)}</select></label>
                {view === 'prs'
                  ? <label>Pull requests<select value={prF} onChange={(e) => setPrF(e.target.value)}>{PR_FILTERS.map((f) => <option key={f[0]} value={f[0]}>{f[1]}</option>)}</select></label>
                  : <label>Pipeline runs<select value={bF} onChange={(e) => setBF(e.target.value)}>{BUILD_FILTERS.map((f) => <option key={f[0]} value={f[0]}>{f[1]}</option>)}</select></label>}
              </div>
              <div className="tabs" role="tablist" aria-label="Azure DevOps views"
                onKeyDown={(e) => { if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return; e.preventDefault(); const n = view === 'prs' ? 'runs' : 'prs'; setView(n); document.getElementById(`ado-view-${n}`)?.focus(); }}>
                <button type="button" role="tab" id="ado-view-prs" className="tab" aria-selected={view === 'prs'} aria-controls="ado-view-panel" tabIndex={view === 'prs' ? 0 : -1} onClick={() => setView('prs')}>Pull requests ({prs.length})</button>
                <button type="button" role="tab" id="ado-view-runs" className="tab" aria-selected={view === 'runs'} aria-controls="ado-view-panel" tabIndex={view === 'runs' ? 0 : -1} onClick={() => setView('runs')}>Pipeline runs, 24 h ({builds.length})</button>
              </div>
              <div role="tabpanel" id="ado-view-panel" aria-labelledby={`ado-view-${view}`}>
              {view === 'prs' && <section className="card" aria-labelledby="ado-open-h"><h3 id="ado-open-h">Open pull requests ({prs.length})</h3>
                {prs.length === 0 ? <p className="muted">No open pull request matches.</p> : (
                  <div className="scroll" tabIndex={0} style={{ maxHeight: 520 }}><table>
                    <thead><tr><th scope="col">Pull request</th><th scope="col">Task</th><th scope="col">Status</th><th scope="col">Checks</th><th scope="col">Reviewers</th><th scope="col" className="num">Age</th></tr></thead>
                    <tbody>{prs.map((p) => (
                      <tr key={p.key}>
                        <td>{ext(p.url, `${p.repository}!${p.prId}`, `Open pull request ${p.prId} in Azure DevOps`)}<div className="muted">{p.title}</div></td>
                        <td>{p.issue ? <TaskLink t={p.issue} /> : <span className="muted">–</span>}</td>
                        <td><ADO_CHIP label={p.statusLabel} t={p.statusTone} /> <ADO_CHIP label={p.mergeLabel} t={p.mergeTone} /></td>
                        <td>{p.policies.length ? <ul className="plain">{p.policies.map((c, i) => <li key={i}><ADO_CHIP label={`${c.name}: ${c.label}`} t={c.tone} /></li>)}</ul> : <span className="muted">none</span>}</td>
                        <td>{p.reviewers.length ? <ul className="plain">{p.reviewers.map((r, i) => <li key={i}><ADO_CHIP label={`${r.name}: ${r.voteLabel}`} t={r.tone} /></li>)}</ul> : <span className="muted">none yet</span>}</td>
                        <td className="num">{age(p.updatedAt, d.generatedAt)}</td>
                      </tr>))}
                    </tbody></table></div>)}
              </section>}
              {view === 'runs' && <section className="card" aria-labelledby="ado-runs-h"><h3 id="ado-runs-h">Pipeline runs, last 24 hours ({builds.length})</h3>
                {builds.length === 0 ? <p className="muted">No pipeline run matches.</p> : <BuildsTable builds={builds} withTask />}
              </section>}
              </div>
            </>)}
        </main>
      </div>
    </ErrorBoundary>
  );
}
