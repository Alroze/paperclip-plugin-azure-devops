import { CopyRow } from './kit.tsx';
import { GUIDE, PAT_SCOPES, type GuideBlock } from './guide-content.ts';

/** A collapsible "How to set this up in Azure" panel. Closed by default so the page stays short. */
export function Guide({ block, children }: { block: keyof typeof GUIDE; children?: React.ReactNode }) {
  const b: GuideBlock = GUIDE[block]!;
  return (
    <details className="adv guide">
      <summary>{b.title}</summary>
      <ol className="steps">{b.steps.map((s) => <li key={s}>{s}</li>)}</ol>
      {children}
      {b.note ? <p className="hint">{b.note}</p> : null}
      <p className="hint">{b.links.map((l, i) => <span key={l.href}>{i ? ' · ' : ''}<a href={l.href} target="_blank" rel="noopener noreferrer">{l.label}</a></span>)}</p>
    </details>
  );
}

export function PatScopes() {
  return <div className="field"><span className="field-label" style={{ fontWeight: 600 }}>Scopes per bot role</span>
    {(['author', 'reviewer'] as const).map((r) => <div key={r}><strong>{r === 'author' ? 'Author' : 'Reviewer'}</strong><ul style={{ margin: '2px 0 6px', paddingLeft: 18 }}>{PAT_SCOPES[r].map((s) => <li key={s}>{s}</li>)}</ul></div>)}</div>;
}

export { CopyRow };
