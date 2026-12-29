import { ErrorBoundary, usePluginData } from '@paperclipai/plugin-sdk/ui';
import type { PluginWidgetProps } from '@paperclipai/plugin-sdk/ui';
import { Banner, Chip, Styles, ago } from './kit.tsx';

export { SettingsPage } from './Settings.tsx';
export { IssueTab, AzureSidebarLink, AzureWorkPage } from './Work.tsx';

export function HealthWidget({ context }: PluginWidgetProps) {
  const prs = usePluginData<any>('pending-prs', { companyId: context.companyId });
  const ov = usePluginData<any>('overview', { companyId: context.companyId });
  if (ov.data && ov.data.configured === false) return null;
  const bad = (ov.data?.identities ?? []).filter((i: any) => i.lastErrorCode);
  return (
    <ErrorBoundary>
      <div className="ado"><Styles />
        <h3>Azure DevOps</h3>
        {bad.length ? <Banner tone="error">{bad.map((i: any) => `${i.role}: ${i.lastErrorCode}`).join(', ')}. Open Azure DevOps settings.</Banner> : null}
        {!prs.data ? <p className="muted">Loading</p> : prs.data.prs.length === 0 ? <p className="muted">No open pull requests.</p> : (
          <table><thead><tr><th>Pull request</th><th>State</th><th>Updated</th></tr></thead><tbody>
            {prs.data.prs.slice(0, 8).map((p: any) => <tr key={p.url}><td><a href={p.url} target="_blank" rel="noreferrer noopener">{p.repository}!{p.prId}</a> <span className="muted">{p.title}</span></td><td><Chip label={p.state.statusLabel} t={p.state.statusTone} /></td><td className="muted">{ago(p.changedAt)}</td></tr>)}
          </tbody></table>)}
      </div>
    </ErrorBoundary>
  );
}
