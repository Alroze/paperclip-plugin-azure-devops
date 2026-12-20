// The Connections-page side of the settings: which connections of this plugin exist, which one background work uses, and the setup checklist.
import { APP_SLUG } from '../connector/app-def.ts';

export const PLUGIN_KEY = 'mzaferyahsi.azure-devops';
/** The catalog slug the host gives this plugin's connector: plugin-<hex of the plugin key>-<app>. */
export const connectorSlug = (): string => `plugin-${Array.from(PLUGIN_KEY, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('')}-${APP_SLUG}`;

export interface AdoConnection { id: string; name: string; methodKey: string; botRole: 'author' | 'reviewer' | 'both' | null; ownership: string; companyOwned: boolean; health: string; message: string | null }
export const servesRole = (c: Pick<AdoConnection, 'botRole'>, role: 'author' | 'reviewer'): boolean => c.botRole === role || c.botRole === 'both';
export const roleLabel = (r: AdoConnection['botRole']): string => (r === 'both' ? 'author and reviewer' : r ?? 'not set');
const asRole = (v: unknown): AdoConnection['botRole'] => (v === 'author' || v === 'reviewer' || v === 'both' ? v : null);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The connections of this plugin's connector in a Connections-page listing. Tolerates the fields the listing leaves out. */
export function adoConnections(raw: unknown): AdoConnection[] {
  const list = Array.isArray(rec(raw).connections) ? (rec(raw).connections as unknown[]) : Array.isArray(raw) ? raw : [];
  const slug = connectorSlug();
  return list.flatMap((item) => {
    const c = rec(item), cfg = { ...rec(c.transportConfig), ...rec(c.config) };
    if (cfg.sourceTemplateKey !== slug || cfg.legacyPluginTools === true) return [];
    const role = rec(cfg.settings).botRole;
    const ownership = String(c.ownership ?? '');
    return [{ id: String(c.id), name: String(c.name ?? 'Azure DevOps'), methodKey: String(cfg.connectionMethodKey ?? ''), botRole: asRole(role), ownership, companyOwned: c.credentialPolicy !== 'per_user' && c.credentialPolicy !== 'per_user_with_fallback' && c.status !== 'archived', health: String(c.healthStatus ?? 'unknown'), message: typeof c.healthMessage === 'string' ? c.healthMessage : null }];
  });
}

export type Item = { key: string; label: string; state: 'done' | 'todo' | 'warn' | 'optional'; detail: string; tab: 'connection' | 'access' | 'integrations' | 'overview' | 'merge' };
export interface ChecklistInput {
  cfg: Record<string, any>;
  overview: any;
  connections: AdoConnection[];
}

/** The short checklist at the top of the settings page, ticked from real state. */
export function checklist({ cfg, overview, connections }: ChecklistInput): Item[] {
  const items: Item[] = [];
  const org = String(cfg.organization?.name ?? '');
  items.push(org ? { key: 'org', label: 'Organization', state: 'done', detail: org, tab: 'connection' } : { key: 'org', label: 'Organization', state: 'todo', detail: 'Enter your Azure DevOps organization', tab: 'connection' });
  const ids: any[] = overview?.identities ?? [];
  for (const role of ['author', 'reviewer'] as const) {
    const label = role === 'author' ? 'Author bot' : 'Reviewer bot';
    const id = ids.find((i) => i.role === role);
    const conn = connections.find((c) => servesRole(c, role) && c.companyOwned);
    const via = id?.source === 'connection' ? 'via the connection chosen for background work' : id?.source === 'connection_unavailable' ? 'a connection is chosen but this host cannot deliver it yet, using the settings identity' : 'via plugin settings';
    if (id?.lastErrorCode) items.push({ key: role, label, state: 'warn', detail: `Azure DevOps rejected it (${id.lastErrorCode}). Test it again after fixing the credentials`, tab: 'connection' });
    else if (id?.lastOkAt) items.push({ key: role, label, state: 'done', detail: `Signed in${id.displayName ? ` as ${id.displayName}` : ''}, ${via}`, tab: 'connection' });
    else if (conn) items.push({ key: role, label, state: conn.health === 'healthy' || conn.health === 'ok' ? 'done' : 'warn', detail: `Connection "${conn.name}" is ${conn.health}`, tab: 'connection' });
    else items.push({ key: role, label, state: 'todo', detail: 'Connect it on the Connections page, or enter an identity under Connection', tab: 'connection' });
  }
  const projects = Array.isArray(cfg.projects) ? cfg.projects.length : 0;
  items.push(projects ? { key: 'projects', label: 'Projects', state: 'done', detail: `${projects} chosen`, tab: 'connection' } : { key: 'projects', label: 'Projects', state: 'todo', detail: 'Choose the projects agents may use', tab: 'connection' });
  const authors: string[] = cfg.roles?.authorAgentIds ?? [], reviewers: string[] = cfg.roles?.reviewerAgentIds ?? [];
  const overlap = authors.some((a) => reviewers.includes(a));
  items.push(overlap ? { key: 'roles', label: 'Agent roles', state: 'warn', detail: 'An agent cannot be both author and reviewer', tab: 'access' }
    : (authors.length || cfg.roles?.everyoneIsAuthor) && reviewers.length ? { key: 'roles', label: 'Agent roles', state: 'done', detail: `${cfg.roles?.everyoneIsAuthor ? 'every agent' : authors.length} author, ${reviewers.length} reviewer`, tab: 'access' }
      : { key: 'roles', label: 'Agent roles', state: 'todo', detail: 'Pick at least one author and one reviewer agent', tab: 'access' });
  const inbox = overview?.inbox ?? {};
  const got = Object.values(inbox).some((n) => Number(n) > 0);
  const hooked = !!cfg.webhook?.hookTokenRef?.secretId;
  items.push(got ? { key: 'webhook', label: 'Webhooks', state: 'done', detail: 'Receiving events from Azure DevOps', tab: 'integrations' }
    : hooked ? { key: 'webhook', label: 'Webhooks', state: 'optional', detail: 'Secrets ready, no event received yet. Add the service hooks in Azure DevOps', tab: 'integrations' }
      : { key: 'webhook', label: 'Webhooks', state: 'optional', detail: 'Not set up: the reconciler keeps things current a few minutes behind', tab: 'integrations' });
  return items;
}
export const checklistProgress = (items: Item[]): { done: number; total: number } => { const req = items.filter((i) => i.state !== 'optional'); return { done: req.filter((i) => i.state === 'done').length, total: req.length }; };

/** Ids of the legacy implicit connections of this plugin ("Use Azure DevOps"), which stop working once the connector is declared. */
export function legacyConnectionIds(raw: unknown): string[] {
  const list = Array.isArray(rec(raw).connections) ? (rec(raw).connections as unknown[]) : Array.isArray(raw) ? raw : [];
  const prefix = `plugin-${Array.from(PLUGIN_KEY, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('')}-`;
  return list.flatMap((item) => { const c = rec(item), cfg = { ...rec(c.transportConfig), ...rec(c.config) }; return cfg.legacyPluginTools === true && String(cfg.sourceTemplateKey ?? '').startsWith(prefix) ? [String(c.id)] : []; });
}

/** The worker's `connections` data (host metadata, no credentials) as page rows. Null when the host has no such API. */
export function fromWorker(raw: unknown): AdoConnection[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.map((x) => { const c = rec(x); const role = c.botRole; return { id: String(c.id), name: String(c.name ?? 'Azure DevOps'), methodKey: String(c.methodKey ?? ''), botRole: asRole(role), ownership: String(c.ownership ?? ''), companyOwned: c.ownership === 'company' && c.enabled !== false, health: String(c.health ?? 'unknown'), message: null }; });
}

/** The Connections page next to this settings page (…/company/settings/azure-devops becomes …/company/settings/connections). */
export const connectionsHref = (): string => (typeof window !== 'undefined' ? window.location.pathname.replace(/\/[^/]*\/?$/, '/connections') : '/company/settings/connections');
