// Settings checks that run in the browser while you type. They call the same parser and validator the worker uses to accept or refuse a save
// (onValidateConfig in worker.ts), so the page can say what is wrong before you press Save and can never disagree with the server.
import { parseConfig, validateConfig } from '../config.ts';

export type TabId = 'overview' | 'connection' | 'access' | 'merge' | 'pipelines' | 'integrations' | 'advanced' | 'tools';
export interface Issue { message: string; tab: TabId; blocking: boolean }

/** Mirror of the worker's onValidateConfig: nothing configured is fine; otherwise parse strictly, then run the semantic rules. */
export function checkConfig(raw: unknown): { errors: string[]; warnings: string[] } {
  try {
    const cfg = parseConfig(raw);
    if (!cfg.organization.name && cfg.projects.length === 0) return { errors: [], warnings: [] };
    const v = validateConfig(cfg);
    return { errors: v.errors, warnings: v.warnings };
  } catch (e) {
    return { errors: [e instanceof Error ? e.message : 'The configuration is not valid.'], warnings: [] };
  }
}

/** Which tab a technical message belongs to. */
export function tabFor(message: string): TabId {
  if (/platformAdmin|releaseBundle|deployApproval|pipelineEvents|autoComplete|standing|stagingLightGate|^Invalid platformAdmin/i.test(message)) return 'advanced';
  if (/webhook/i.test(message)) return 'integrations';
  if (/^(organization|author|reviewer|admin|project)\b|^author and reviewer must|tenantId|^No project/i.test(message)) return 'connection';
  if (/^approval/i.test(message)) return 'merge';
  if (/^role list|agent cannot be both author and reviewer/i.test(message)) return 'access';
  return 'overview';
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** Technical message to plain words for the common ones; the rest pass through unchanged. */
export function plain(message: string): string {
  const m: Array<[RegExp, (r: RegExpExecArray) => string]> = [
    [/^organization\.name is required.*/, () => 'Enter the Azure DevOps organization name (the part after dev.azure.com/).'],
    [/^(author|reviewer|admin): tenantId is required for entra/, (r) => `${cap(r[1]!)} bot: enter the Microsoft Entra tenant id (a GUID).`],
    [/^(author|reviewer|admin): a client id .*required for entra/, (r) => `${cap(r[1]!)} bot: enter the application (client) id as a GUID, or choose the secret that holds it.`],
    [/^(author|reviewer|admin): clientSecretRef is required for entra/, (r) => `${cap(r[1]!)} bot: choose the secret that holds the client secret.`],
    [/^(author|reviewer|admin): patRef is required for pat/, (r) => `${cap(r[1]!)} bot: choose the secret that holds the personal access token.`],
    [/^author and reviewer must be different identities/, () => 'The author and reviewer bots must be two different accounts.'],
    [/^an agent cannot be both author and reviewer.*/, () => 'An agent cannot be both an author and a reviewer.'],
  ];
  for (const [re, f] of m) { const r = re.exec(message); if (r) return f(r); }
  return message;
}

export function issuesOf(raw: unknown): Issue[] {
  const { errors, warnings } = checkConfig(raw);
  return [...errors.map((m) => ({ message: plain(m), tab: tabFor(m), blocking: true })), ...warnings.map((m) => ({ message: plain(m), tab: tabFor(m), blocking: false }))];
}

/** Webhook reachability: can Azure DevOps Services call this URL? Empty, plain http, localhost and private ranges cannot be reached from the internet. */
export function webhookReach(publicBaseUrl: string | undefined): { level: 'ok' | 'warn' | 'unset' | 'invalid'; text: string } {
  const v = (publicBaseUrl ?? '').trim();
  if (!v) return { level: 'unset', text: 'No public address set. Azure DevOps cannot push events, so the reconciler keeps pull requests current with a delay of a few minutes. That is fine if this Paperclip is not reachable from the internet.' };
  let u: URL;
  try { u = new URL(v); } catch { return { level: 'invalid', text: 'This is not a valid URL. Use the full address, for example https://paperclip.example.com' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { level: 'invalid', text: 'Use an https:// address.' };
  const h = u.hostname.toLowerCase();
  const priv = h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) || h === '::1' || h === '[::1]';
  if (priv) return { level: 'warn', text: 'This address is only reachable on your own network, so Azure DevOps Services cannot deliver events to it. The reconciler still keeps everything current, with a delay. Use it only with Azure DevOps Server on the same network.' };
  if (u.protocol === 'http:') return { level: 'warn', text: 'Plain http sends the hook token and password unencrypted. Use https.' };
  if (u.pathname.replace(/\/+$/, '') !== '' || u.search) return { level: 'warn', text: 'Enter only the address of Paperclip (scheme and host). The plugin adds the path itself.' };
  return { level: 'ok', text: 'Looks reachable from the internet. Azure DevOps will call it with the path shown below.' };
}

export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
