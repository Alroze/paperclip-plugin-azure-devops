// Background work reads a company-owned connection through ctx.connections: `list` (non-secret metadata, settings included) and `getCredential`
// (current credential; OAuth access tokens are refreshed by the host first; each call is audited). Never log or keep what getCredential returns.
import type { ConnectionInfo, ConnectorCredential } from './auth.ts';

export interface ConnectionSummary { id: string; name: string; appSlug: string; methodKey: string; ownership: 'company' | 'personal'; health: string; enabled: boolean; settings: Record<string, unknown> }
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function credentialFrom(raw: unknown): ConnectorCredential | undefined {
  const c = rec(raw);
  if (c.kind === 'oauth' && typeof c.accessToken === 'string' && c.accessToken) return { kind: 'oauth', accessToken: c.accessToken, ...(typeof c.expiresAt === 'string' ? { expiresAt: c.expiresAt } : {}) };
  if (c.kind === 'api_key' && typeof c.value === 'string' && c.value) {
    const values = Object.fromEntries(Object.entries(rec(c.values)).filter((e): e is [string, string] => typeof e[1] === 'string'));
    return { kind: 'api_key', value: c.value, ...(Object.keys(values).length ? { values } : {}) };
  }
  return undefined;
}

/** Join the connection's metadata with its current credential. Null when it is not a usable company-owned connection of this connector. */
export function connectionInfoFrom(summary: ConnectionSummary | undefined, rawCredential: unknown): ConnectionInfo | null {
  if (!summary || summary.ownership !== 'company' || summary.enabled === false || summary.appSlug !== 'azure-devops') return null;
  const credential = credentialFrom(rawCredential);
  return credential ? { id: summary.id, methodKey: summary.methodKey, settings: rec(summary.settings), credential } : null;
}

/** The slice of ctx.connections the plugin uses. */
export interface ConnectionsApi {
  list(input: { companyId: string }): Promise<ConnectionSummary[]>;
  getCredential(input: { companyId: string; connectionId: string }): Promise<unknown>;
}

export async function loadConnectionInfo(api: ConnectionsApi, companyId: string, connectionId: string): Promise<ConnectionInfo | null> {
  const summary = (await api.list({ companyId })).find((c) => c.id === connectionId);
  if (!summary || summary.ownership !== 'company') return null; // never ask for a personal connection's credential
  return connectionInfoFrom(summary, await api.getCredential({ companyId, connectionId }));
}
