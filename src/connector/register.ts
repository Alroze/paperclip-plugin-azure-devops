// Serves the Azure DevOps connector: each connection lists only the tools its bot role may use (dynamic listing) and the same role rule
// is applied again on every call. The credential the host passes for the call is used for that call only.
import type { Service } from '../service.ts';
import { TOOLS, type ToolSpec } from '../tools/catalog.ts';
import type { RunCtx, ToolOut } from '../tools/common.ts';
import { APP_SLUG } from './app-def.ts';
import { connectionAuthHeader, connectionRoles, hasRoleCredential, type ConnectionInfo, type ConnectorCredential, type Role } from './auth.ts';
import { botRolesFor, toolsForBot } from './roles.ts';

/** The slice of the host's ToolRunContext a connector call uses. */
export interface ConnectorRunCtx {
  agentId: string; runId: string; companyId: string; projectId?: string;
  connection: { id: string; appSlug: string; methodKey: string; settings: Record<string, unknown>; credential?: ConnectorCredential };
}
type Run = (name: string, params: unknown, ctx: RunCtx) => Promise<ToolOut>;

export async function handleConnectorCall(svc: Service, runTool: Run, spec: Pick<ToolSpec, 'name' | 'role'>, params: unknown, run: ConnectorRunCtx): Promise<ToolOut> {
  const roles = connectionRoles(run.connection.settings ?? {});
  if (roles.length === 0) return { error: 'connection_not_configured', content: 'This Azure DevOps connection has no bot role (author, reviewer or both). Edit the connection on the Connections page.' };
  // Listing alone is not trusted: a stale catalog or a changed role must not widen what a connection can do.
  const allowed = botRolesFor(spec).filter((r) => roles.includes(r));
  if (allowed.length === 0) return { error: 'role_denied', content: `${spec.name} cannot run on a ${roles.join(' and ')} connection. Use the connection of the other bot role.` };
  const info: ConnectionInfo = { id: run.connection.id, methodKey: run.connection.methodKey, settings: run.connection.settings ?? {}, credential: run.connection.credential };
  const bot: Role | undefined = allowed.find((r) => hasRoleCredential(info, r));
  if (!bot) return { error: 'connection_not_configured', content: `This connection has no ${allowed.join(' or ')} credential for ${spec.name}. Add one on the Connections page.` };
  const host = svc.host;
  const header = () => connectionAuthHeader(info, { fetch: host.fetch, now: host.now, ...(host.clientDeps?.loginBase ? { loginBase: host.clientDeps.loginBase } : {}) }, bot);
  return svc.runWithConnection({ companyId: run.companyId, role: bot, connectionId: run.connection.id, header }, () => runTool(spec.name, params, { agentId: run.agentId, runId: run.runId, companyId: run.companyId, ...(run.projectId ? { projectId: run.projectId } : {}) }));
}

/** The worker context as far as the connector API goes. The plugin SDK this plugin is typed against predates it; the host provides it at run time. */
interface ConnectorsApi {
  register(appSlug: string, toolName: string, fn: (params: unknown, run: ConnectorRunCtx) => Promise<ToolOut>): void;
  listTools(appSlug: string, fn: (connection: { settings: Record<string, unknown> }) => Promise<ReturnType<typeof toolsForBot>>): void;
}

/** Returns false when the host has no connector support (the legacy tools then keep serving agents). */
export function registerConnector(ctx: { connectors?: ConnectorsApi }, svc: Service, runTool: Run): boolean {
  const c = ctx.connectors;
  if (!c) return false;
  c.listTools(APP_SLUG, async (conn) => toolsForBot(connectionRoles(conn.settings ?? {})));
  for (const t of TOOLS) c.register(APP_SLUG, t.name, (params, run) => handleConnectorCall(svc, runTool, t, params, run));
  return true;
}
