# Azure DevOps on the Connections page

The plugin declares a real connector (`connectors.provide`, `manifest.apps`, app `azure-devops`). You sign in on the Connections page; the credential is stored there as a native Paperclip secret (company-owned, or user-scoped for a personal connection) and the host hands it to the plugin for each tool call. It is never copied into plugin state or configuration, and never logged.

## Methods

| Method | Credential (vaulted) | Settings on the connection | Status |
| --- | --- | --- | --- |
| Microsoft Entra service principal | client secret value | bot role, tenant id, client id | Shipped. The plugin mints an Entra token per call and caches it in memory only. |
| Personal access token | the PAT | bot role | Shipped. Sent as Basic ":"+PAT. |
| Sign in with Microsoft (OAuth, delegated) | OAuth tokens held and refreshed by the host | bot role, tenant | **Pending core.** Defined in `src/connector/app-def.ts` (`OAUTH_METHOD`), not published: the installed host refuses `auth: "oauth"` on plugin-served methods. Publish it with `PUBLISH_OAUTH_METHOD=1 npm run build` once core accepts it. The call path already turns `{kind:"oauth", accessToken}` into a Bearer header. |

Each connection has one **bot role** (author or reviewer). Create two connections: the two roles must be two different accounts.

## Tools per role

The connector lists its tools dynamically. A connection lists only the tools its bot role may use (`src/connector/roles.ts`: author-role tools on author connections, reviewer-role tools on reviewer connections, the rest on both), and the same rule is applied again on every call, so a stale list cannot widen what a connection does. Agent permissions (which agent may use which tool) are still checked by the plugin from the roles in its settings. Tool names are unchanged, so tool-access risk and policy carry over.

A tool that internally acts as the other bot (for example posting the review status as the reviewer) keeps using that role's identity: the connection of that role if background work uses one, otherwise the identity in plugin settings.

## Background work

Webhooks, reconciling, gated actions and git access run without an agent. Under **Connection used for background work** choose a company-owned connection per role; the plugin then asks the host for its credential (`ctx.connections.getCredential`, pending core). Until the host provides that API, or while no connection is chosen, the identities in plugin settings (`patRef`, `clientSecretRef`) keep working unchanged; the page shows which source each role uses. A role with a chosen connection no longer needs an identity in settings to save.

## Migration for an existing install

1. Build and deploy this version. The legacy tools stay declared, so the host keeps working with existing profiles while you switch.
2. On the Connections page create the connections (author, reviewer) and install them for the agents or the company.
3. Tool profiles and agent bindings that referenced the old implicit "Use Azure DevOps" connection must be re-bound to the new connection(s): the connector's tools live under a new namespace. Add the new connection to the profiles, then remove the old one.
4. Optionally choose the connections for background work and clear the identities in plugin settings.

Nothing in the settings schema changed incompatibly: `background` is a new optional block.

## Building

`npm run build` bundles the worker against the host's plugin SDK (default: the installed host; override with `PLUGIN_SDK_DIR`), because the connector RPC is newer than the published `@paperclipai/plugin-sdk` 2026.1012.0. The manifest is validated with the host's own validator when it is found.
