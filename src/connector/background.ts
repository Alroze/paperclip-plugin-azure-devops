// Maps what the host returns for ctx.connections.getCredential onto ConnectionInfo. PENDING core: the exact response shape is not final, so this
// accepts the documented fields tolerantly and returns null for anything else (the settings identity is then not silently replaced: callers raise ado_config).
import type { ConnectionInfo, ConnectorCredential } from './auth.ts';

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export function connectionInfoFrom(raw: unknown, connectionId: string): ConnectionInfo | null {
  const r = rec(raw), cred = rec(r.credential);
  let credential: ConnectorCredential | undefined;
  if (cred.kind === 'oauth' && typeof cred.accessToken === 'string') credential = { kind: 'oauth', accessToken: cred.accessToken, ...(cred.expiresAt !== undefined ? { expiresAt: cred.expiresAt as string | number } : {}) };
  else if (cred.kind === 'api_key' && typeof cred.value === 'string') credential = { kind: 'api_key', value: cred.value };
  if (!credential) return null;
  const methodKey = typeof r.methodKey === 'string' ? r.methodKey : '';
  return { id: connectionId, methodKey, settings: rec(r.settings), credential };
}
