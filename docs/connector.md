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

Declaring `apps` makes the host stop offering the old implicit "Use Azure DevOps" connector (plugin-app-catalog.ts returns it only when the manifest has `tools` and no `apps`). Its connection row stays but is hidden and unavailable, and tool profile entries that name the legacy tools (`mzaferyahsi.azure-devops:<tool>`) stop matching. Agents lose their Azure DevOps tools until the profiles point at the new connections. Order of operations:

1. Deploy this version (merge, `npm run build`, the local install reloads). From this moment legacy access no longer works, so do the next steps straight away. The settings page shows a warning banner on every tab while any profile still names the legacy tools.
2. Connections page: create the author and the reviewer connection (service principal or PAT), set each bot role, install them for the company or the agents.
3. Settings, Overview: **Move agent tool access to the new connections**. For each plugin-managed profile it adds the new connection(s) (All tools: both; author and operator profiles: author; reviewer profile: reviewer), reads the profile back, and only then removes the legacy entries. It shows a result per profile, can be run again safely, and keeps the legacy access of any profile where a step fails. Profiles you made yourself are listed as "manual" and left alone.
4. Optionally choose the connections for background work and clear the identities in plugin settings (needs the pending core API).

Nothing in the settings schema changed incompatibly: `background` is a new optional block.

## Building

`npm run build` bundles the worker against the host's plugin SDK (default: the fork source, /home/paperclip/projects/paperclip/packages/plugins/sdk; override with `PLUGIN_SDK_DIR`), because the connector RPC is newer than the published `@paperclipai/plugin-sdk` 2026.1012.0. The manifest is validated with the host's own validator when it is found.
