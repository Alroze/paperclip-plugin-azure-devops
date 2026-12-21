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
const GUID_SHAPED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const nonEmpty = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** The API-key value of one role: the role's own field, or the single value of a connection made before roles had their own fields. */
export function roleSecret(conn: ConnectionInfo, role: Role): string | null {
  const cred = conn.credential;
  if (!cred || cred.kind !== 'api_key') return null;
  const key = conn.methodKey === 'pat' || conn.methodKey === 'service-principal' ? SECRET_KEY[conn.methodKey](role) : null;
  const own = key ? nonEmpty(cred.values?.[key]) : null;
  if (own) return own;
  if (cred.values && Object.keys(cred.values).some((k) => k === 'tenant_id' || k.startsWith('author_') || k.startsWith('reviewer_'))) return null;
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

/** The tenant and client id of one role: the vaulted credential fields, or the connection settings of a connection made before they were secrets. */
function servicePrincipalIds(conn: ConnectionInfo, role: Role | null): { tenantId: string; clientId: string } {
  const values = conn.credential?.kind === 'api_key' ? conn.credential.values : undefined;
  const tenantId = nonEmpty(values?.tenant_id) ?? nonEmpty(conn.settings.tenantId) ?? '';
  const own = role ? nonEmpty(values?.[`${role}_client_id`]) ?? nonEmpty(conn.settings[`${role}ClientId`]) : null;
  const legacy = !role || botRoleOf(conn.settings) === role ? nonEmpty(conn.settings.clientId) : null;
  return { tenantId, clientId: own ?? legacy ?? '' };
}

/** The AADSTS code and a short reason from an Entra token error. Never includes request values; the description is cut before Entra's trace details. */
async function entraFailure(res: Response): Promise<{ code: string | null; reason: string | null }> {
  let body: { error?: unknown; error_description?: unknown; error_codes?: unknown } = {};
  try { body = (await res.json()) as typeof body; } catch { return { code: null, reason: null }; }
  const description = typeof body.error_description === 'string' ? body.error_description : '';
  const code = /AADSTS\d+/.exec(description)?.[0] ?? (Array.isArray(body.error_codes) && typeof body.error_codes[0] === 'number' ? `AADSTS${body.error_codes[0]}` : null);
  const reason = description.replace(/^AADSTS\d+:\s*/, '').split(/\r?\n|Trace ID:|\.\s/)[0]!.trim().replace(/\.$/, '').slice(0, 160);
  return { code, reason: reason || (typeof body.error === 'string' ? body.error.slice(0, 60) : null) };
}

async function mintServicePrincipalHeader(conn: ConnectionInfo, secret: string, deps: AuthDeps, role: Role | null): Promise<string> {
  const now = deps.now ?? Date.now;
  const who = role ?? 'application';
  const { tenantId, clientId } = servicePrincipalIds(conn, role);
  if (!GUID.test(tenantId) || !GUID.test(clientId)) throw new AdoError('ado_config', 0, `The ${who} service principal needs a tenant id and a client id, both GUIDs. Edit the connection and check them.`);
  const key = `${conn.id}:${role ?? 'single'}:${createHash('sha256').update(`${tenantId}:${clientId}:${secret}`).digest('hex')}`;
  const hit = minted.get(key);
  if (hit && hit.expiresAt - now() > 300_000) return `Bearer ${hit.value}`;
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: secret, scope: ENTRA_SCOPE });
  const res = await deps.fetch(`${deps.loginBase ?? 'https://login.microsoftonline.com'}/${tenantId}/oauth2/v2.0/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  if (!res.ok) {
    const { code, reason } = await entraFailure(res);
    const hint = GUID_SHAPED.test(secret) ? ` The ${who} client secret looks like a Secret ID, not the secret value: in Certificates & secrets copy the Value column (it is shown only once when the secret is created).` : '';
    const detail = [code, reason].filter(Boolean).join(': ');
    throw new AdoError(res.status >= 500 ? 'ado_unavailable' : 'ado_auth', res.status, `Microsoft Entra rejected the ${who} service principal (HTTP ${res.status}${detail ? `, ${detail}` : ''}). Check the tenant id, client id and client secret.${hint}`);
  }
  const json = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!json.access_token) throw new AdoError('ado_auth', 401, `Microsoft Entra returned no access token for the ${who} service principal.`);
  if (minted.size >= MAX_MINTED) minted.clear();
  minted.set(key, { value: json.access_token, expiresAt: now() + (json.expires_in ?? 3600) * 1000 });
  return `Bearer ${json.access_token}`;
}

/** Test seam. */
export const clearMintedTokens = (): void => minted.clear();
