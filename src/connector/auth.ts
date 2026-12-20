// Turns the credential the host passes for one connector call into an Authorization header for Azure DevOps.
// Nothing here is persisted or logged. The Entra access token minted for a service principal is cached in memory only, keyed by the connection
// id and a hash of the client secret, so replacing the secret in the vault takes effect on the next call.
import { createHash } from 'node:crypto';
import { AdoError, type FetchPort } from '../ado/client.ts';

export const ENTRA_SCOPE = '499b84ac-1321-427f-aa17-267ca6975798/.default';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The credential shapes the host delivers: an API key (PAT, client secret) and, once core lands, an OAuth access token. */
export type ConnectorCredential = { kind: 'api_key'; value: string; values?: Record<string, string> } | { kind: 'oauth'; accessToken: string; expiresAt?: string | number };

export interface ConnectionInfo {
  id: string;
  methodKey: string;
  settings: Record<string, unknown>;
  credential?: ConnectorCredential;
}

interface Minted { value: string; expiresAt: number }
const minted = new Map<string, Minted>();
const MAX_MINTED = 200;

export interface AuthDeps { fetch: FetchPort; now?: () => number; loginBase?: string }

export type Role = 'author' | 'reviewer';
export const botRoleOf = (settings: Record<string, unknown>): 'author' | 'reviewer' | null => (settings.botRole === 'author' || settings.botRole === 'reviewer' ? settings.botRole : null);
/** The roles a connection serves: a single role, or both for a connection that holds a credential per role. */
export const connectionRoles = (settings: Record<string, unknown>): Role[] => (settings.botRole === 'both' ? ['author', 'reviewer'] : settings.botRole === 'author' ? ['author'] : settings.botRole === 'reviewer' ? ['reviewer'] : []);

const SECRET_KEY = { pat: (role: Role) => `${role}_pat`, 'service-principal': (role: Role) => `${role}_client_secret` } as const;
const nonEmpty = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

/** The API-key value of one role: the role's own field, or the single value of a connection made before roles had their own fields. */
export function roleSecret(conn: ConnectionInfo, role: Role): string | null {
  const cred = conn.credential;
  if (!cred || cred.kind !== 'api_key') return null;
  const key = conn.methodKey === 'pat' || conn.methodKey === 'service-principal' ? SECRET_KEY[conn.methodKey](role) : null;
  const own = key ? nonEmpty(cred.values?.[key]) : null;
  if (own) return own;
  if (cred.values && Object.keys(cred.values).some((k) => k.startsWith('author_') || k.startsWith('reviewer_'))) return null;
  return botRoleOf(conn.settings) === role ? nonEmpty(cred.value) : null;
}

/** True when the connection can sign in as this role. Never reads or exposes the credential. */
export const hasRoleCredential = (conn: ConnectionInfo, role: Role): boolean => (conn.credential?.kind === 'oauth' ? botRoleOf(conn.settings) === role && connectionRoles(conn.settings).includes(role) : roleSecret(conn, role) !== null);

/** The Authorization header for one call. Throws AdoError ado_config / ado_auth with text that never contains the credential. */
export async function connectionAuthHeader(conn: ConnectionInfo, deps: AuthDeps, role: Role | null = botRoleOf(conn.settings)): Promise<string> {
  const cred = conn.credential;
  if (!cred) throw new AdoError('ado_config', 0, 'This connection has no credential. Reconnect it on the Connections page.');
  if (cred.kind === 'oauth') {
    if (cred.expiresAt !== undefined) { const at = typeof cred.expiresAt === 'number' ? cred.expiresAt : Date.parse(cred.expiresAt); if (Number.isFinite(at) && at <= (deps.now ?? Date.now)()) throw new AdoError('ado_auth', 401, 'The Microsoft sign-in has expired. Sign in again on the Connections page.'); }
    if (!cred.accessToken) throw new AdoError('ado_config', 0, 'The sign-in has no access token. Reconnect it on the Connections page.');
    return `Bearer ${cred.accessToken}`;
  }
  const unscoped = connectionRoles(conn.settings).length === 0;
  if (role && !unscoped && !connectionRoles(conn.settings).includes(role)) throw new AdoError('ado_config', 0, 'This connection does not serve that bot role. Edit the connection on the Connections page.');
  const secret = role && !unscoped ? roleSecret(conn, role) : nonEmpty(cred.value);
  if (!secret) throw new AdoError('ado_config', 0, role ? `This connection has no ${role} credential. Add one on the Connections page, or use a connection that has it.` : 'This connection has an empty credential. Reconnect it on the Connections page.');
  if (conn.methodKey === 'pat') return 'Basic ' + Buffer.from(`:${secret}`).toString('base64');
  if (conn.methodKey === 'service-principal') return mintServicePrincipalHeader(conn, secret, deps, unscoped ? null : role);
  throw new AdoError('ado_config', 0, `Unknown connection method "${conn.methodKey.slice(0, 40)}".`);
}

async function mintServicePrincipalHeader(conn: ConnectionInfo, secret: string, deps: AuthDeps, role: Role | null): Promise<string> {
  const now = deps.now ?? Date.now;
  const tenantId = typeof conn.settings.tenantId === 'string' ? conn.settings.tenantId.trim() : '';
  const rawClientId = (role ? nonEmpty(conn.settings[`${role}ClientId`]) : null) ?? (!role || botRoleOf(conn.settings) === role ? nonEmpty(conn.settings.clientId) : null);
  const clientId = rawClientId ? rawClientId.trim() : '';
  if (!GUID.test(tenantId) || !GUID.test(clientId)) throw new AdoError('ado_config', 0, `The connection needs the tenant id and the ${role ?? 'application'} (client) id, both as GUIDs. Edit the connection settings.`);
  const key = `${conn.id}:${role ?? 'single'}:${createHash('sha256').update(secret).digest('hex')}`;
  const hit = minted.get(key);
  if (hit && hit.expiresAt - now() > 300_000) return `Bearer ${hit.value}`;
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: secret, scope: ENTRA_SCOPE });
  const res = await deps.fetch(`${deps.loginBase ?? 'https://login.microsoftonline.com'}/${tenantId}/oauth2/v2.0/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  if (!res.ok) throw new AdoError(res.status >= 500 ? 'ado_unavailable' : 'ado_auth', res.status, `Microsoft Entra rejected the service principal (HTTP ${res.status}). Check the tenant id, client id and client secret.`);
  const json = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!json.access_token) throw new AdoError('ado_auth', 401, 'Microsoft Entra returned no access token.');
  if (minted.size >= MAX_MINTED) minted.clear();
  minted.set(key, { value: json.access_token, expiresAt: now() + (json.expires_in ?? 3600) * 1000 });
  return `Bearer ${json.access_token}`;
}

/** Test seam. */
export const clearMintedTokens = (): void => minted.clear();
