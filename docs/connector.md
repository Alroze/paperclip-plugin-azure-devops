# Azure DevOps on the Connections page

The plugin declares a real connector (`connectors.provide`, `manifest.apps`, app `azure-devops`). You sign in on the Connections page; the credential is stored there as a native Paperclip secret (company-owned, or user-scoped for a personal connection) and the host hands it to the plugin for each tool call. It is never copied into plugin state or configuration, and never logged.

## Methods

| Method | Credential (vaulted) | Settings on the connection | Status |
| --- | --- | --- | --- |
| Microsoft Entra service principal | tenant id, author client id, author client secret value, reviewer client id, reviewer client secret value (each role's pair optional) | roles (both, author, reviewer) | Shipped. The plugin mints an Entra token per call and caches it in memory only. |
| Personal access token | author PAT, reviewer PAT (each optional) | roles (both, author, reviewer) | Shipped. Sent as Basic ":"+PAT. |
| Sign in with Microsoft (OAuth, delegated) | OAuth tokens held and refreshed by the host; the plugin gets only a current access token per call | bot role (author or reviewer), tenant id | Shipped. Scope `499b84ac-1321-427f-aa17-267ca6975798/user_impersonation offline_access` (explicit delegated permission; `.default` is meant for client credentials). Endpoints use `login.microsoftonline.com/{tenantId}`; the redirect URI comes from the host's Connections page. |

A PAT or service principal connection has **roles**: `both` (the default), `author` or `reviewer`. With `both`, one Connect form holds a separate credential per role (two secret fields, and for a service principal a client id per role, sharing one tenant). Each credential is stored as its own Paperclip secret and used only for its role; a role left empty does not work, and a tool that needs it returns a clear error. The host delivers all secret fields to the worker by key (`credential.values`), and the plugin picks the one of the role a tool runs as. The two roles must be two different accounts. Connections made before this change (one `pat` or `client_secret`, a single `botRole`, or a tenant id and client ids kept in the connection settings) keep working unchanged: the plugin reads the tenant id and client ids from the vaulted fields first and falls back to the settings. For a service principal the tenant id and each client id are secret fields too, so each can be typed or picked from an existing Paperclip secret (local or an external vault such as Bitwarden). All credential values are trimmed of surrounding whitespace and newlines before use. When Entra rejects a service principal the error names the role, the AADSTS code and Entra's short reason, and when the client secret is shaped like a GUID it says that looks like the Secret ID and that the secret Value is needed. The secret itself is never included. Sign in with Microsoft is one account per sign-in, so it stays one role per connection: connect it once per role.

## Tools per role

The connector lists its tools dynamically. A connection lists the tools of the roles it serves (`both` lists all of them) (`src/connector/roles.ts`: author-role tools on author connections, reviewer-role tools on reviewer connections, the rest on both), and the same rule is applied again on every call, so a stale list cannot widen what a connection does. Agent permissions (which agent may use which tool) are still checked by the plugin from the roles in its settings. Tool names are unchanged, so tool-access risk and policy carry over.

A tool that internally acts as the other bot (for example posting the review status as the reviewer) keeps using that role's identity: the connection of that role if background work uses one, otherwise the identity in plugin settings.

## Background work

Webhooks, reconciling, gated actions and git access run without an agent. Under **Connection used for background work** choose a company-owned connection per role. The worker lists the connection (`ctx.connections.list`, metadata and settings only) and reads its credential with `ctx.connections.getCredential` (capability `connections.credentials.read`; company-owned connections only, OAuth tokens refreshed by the host, every read audited). The credential is read again for every burst of work and held for at most ten seconds, never across jobs. Personal connections cannot be used. While no connection is chosen, the identities in plugin settings (`patRef`, `clientSecretRef`) keep working unchanged; the page shows which source each role uses. A role with a chosen connection needs no identity in settings to save.

## Git hosting provider

The manifest declares `gitProviders` (`azure-devops`, hosts `dev.azure.com` and `*.visualstudio.com`) with the capabilities `git.credentials.provide` and `git.pull-requests.resolve`. The host then asks the plugin for git credentials (`onResolveGitCredential`) for managed checkouts and workspace preparation, and for pull request state (`onResolvePullRequest`, `onFindPullRequests`). Credentials are only handed out for repositories of the configured organization and selected projects (and the selected repositories, when the project lists any), as the author bot: its background connection when chosen, otherwise the settings identity. Pull requests map completed to merged, abandoned to closed, active to open (draft when it is a draft); the reviewer bot reads them. The agent's own in-shell git is not covered by the host yet: keep using `host/install-git-access.sh` for that.

## Migration for an existing install

Declaring `apps` makes the host stop offering the old implicit "Use Azure DevOps" connector (plugin-app-catalog.ts returns it only when the manifest has `tools` and no `apps`). Its connection row stays but is hidden and unavailable, and tool profile entries that name the legacy tools (`mzaferyahsi.azure-devops:<tool>`) stop matching. Agents lose their Azure DevOps tools until the profiles point at the new connections. Order of operations:

1. Deploy this version (merge, `npm run build`, the local install reloads). From this moment legacy access no longer works, so do the next steps straight away. The settings page shows a warning banner on every tab while any profile still names the legacy tools.
2. Connections page: create one connection with roles `both` and a credential for each role (service principal or PAT), or one per role; install it for the company or the agents.
3. Settings, Overview: **Move agent tool access to the new connections**. For each plugin-managed profile it adds the new connection(s) (All tools: both; author and operator profiles: author; reviewer profile: reviewer), reads the profile back, and only then removes the legacy entries. It shows a result per profile, can be run again safely, and keeps the legacy access of any profile where a step fails. Profiles you made yourself are listed as "manual" and left alone.
4. Optionally choose the connections for background work and clear the identities in plugin settings.

Capability changes (`connectors.provide`, `connections.credentials.read`, `git.credentials.provide`, `git.pull-requests.resolve`) need an uninstall and install: the host refuses silent capability growth. Settings and tables are kept.

Nothing in the settings schema changed incompatibly: `background` is a new optional block.

## Building

`npm run build` bundles the worker against the host's plugin SDK (default: the fork source, /home/paperclip/projects/paperclip-worktrees/plugin-host-extensions/packages/plugins/sdk; override with `PLUGIN_SDK_DIR`), because the connector RPC is newer than the published `@paperclipai/plugin-sdk` 2026.1012.0. The manifest is validated with the host's own validator when it is found.
