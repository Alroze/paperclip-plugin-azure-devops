// The Azure DevOps connector declared in manifest.apps (written there by scripts/sync-manifest.mjs). Pure data: no imports.
export const APP_SLUG = 'azure-devops';
export const METHOD_PAT = 'pat';
export const METHOD_SP = 'service-principal';
export const METHOD_OAUTH = 'microsoft';

const GUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const ROLES_HELP = 'author: opens pull requests, comments and pushes code. reviewer: votes on pull requests and posts the review status. The two roles must be two different accounts. Choose both to enter a separate credential for each role on this one connection; a role you leave without credentials will not work.';
const botRoleSingle = { type: 'string', title: 'Bot role', description: 'author: opens pull requests, comments and pushes code. reviewer: votes on pull requests and posts the review status. The two roles must be two different accounts, so sign in once per role.', enum: ['author', 'reviewer'] };
const botRoleAny = { type: 'string', title: 'Roles this connection serves', description: ROLES_HELP, enum: ['both', 'author', 'reviewer'], default: 'both' };
const base = { transport: 'plugin', purpose: 'tool', ownershipModes: ['customer'], grantKinds: ['organization', 'user'], riskTier: 'S3', tools: { kind: 'dynamic' } } as const;

export const PAT_METHOD = {
  ...base, key: METHOD_PAT, label: 'Personal access token', auth: 'api_key',
  whenToUse: 'Quickest setup. Enter a token for the author, the reviewer or both on one connection. A PAT belongs to a person and expires, so prefer a service principal for a shared bot.',
  settingsSchema: { type: 'object', properties: { botRole: botRoleAny }, required: ['botRole'], additionalProperties: false },
  credentialFields: [
    { key: 'author_pat', label: 'Author personal access token', type: 'password', required: false, secret: true, placeholder: 'Paste the author bot token', helperMd: 'For the account that opens pull requests. Needs Code (read and write), Work Items (read and write) and Build (read and execute). Leave empty if this connection has no author.' },
    { key: 'reviewer_pat', label: 'Reviewer personal access token', type: 'password', required: false, secret: true, placeholder: 'Paste the reviewer bot token', helperMd: 'For a different account that votes on pull requests. Needs Code (read and write) and Build (read). Leave empty if this connection has no reviewer.' },
  ],
  guidanceMd: 'Create a personal access token for the bot account in Azure DevOps (User settings, Personal access tokens, New token). Choose the organization, a short expiry and only the scopes the role needs: author needs Code (read and write), Work Items (read and write) and Build (read and execute); reviewer needs Code (read and write, to vote) and Build (read). [Microsoft Learn: use personal access tokens](https://learn.microsoft.com/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate).',
  consoleLinks: { docs: 'https://learn.microsoft.com/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate' },
} as const;

export const SP_METHOD = {
  ...base, key: METHOD_SP, label: 'Microsoft Entra service principal', auth: 'api_key',
  whenToUse: 'Recommended for a shared bot: no person, no PAT expiry. Enter an app registration for the author, the reviewer or both on one connection; each client secret is vaulted and the plugin signs in for each call.',
  settingsSchema: { type: 'object', properties: { botRole: botRoleAny }, required: ['botRole'], additionalProperties: false },
  credentialFields: [
    { key: 'tenant_id', label: 'Tenant id', type: 'password', required: true, secret: true, placeholder: 'Directory (tenant) ID', helperMd: 'Directory (tenant) ID of the Microsoft Entra tenant, a GUID. Shown on the Overview page of the app registration.' },
    { key: 'author_client_id', label: 'Author application (client) id', type: 'password', required: false, secret: true, placeholder: 'Author application (client) ID', helperMd: 'Application (client) ID of the author bot app registration, a GUID. Leave empty if this connection has no author.' },
    { key: 'author_client_secret', label: 'Author client secret value', type: 'password', required: false, secret: true, placeholder: 'Paste the author secret value', helperMd: 'The secret VALUE (not the secret id) from Certificates & secrets in the author app registration.' },
    { key: 'reviewer_client_id', label: 'Reviewer application (client) id', type: 'password', required: false, secret: true, placeholder: 'Reviewer application (client) ID', helperMd: 'Application (client) ID of the reviewer bot app registration, a different app from the author. Leave empty if this connection has no reviewer.' },
    { key: 'reviewer_client_secret', label: 'Reviewer client secret value', type: 'password', required: false, secret: true, placeholder: 'Paste the reviewer secret value', helperMd: 'The secret VALUE (not the secret id) from Certificates & secrets in the reviewer app registration.' },
  ],
  guidanceMd: 'Register an application in Microsoft Entra ID, create a client secret, then add the service principal to your Azure DevOps organization (Organization settings, Users, Add users, access level Basic) and to the project groups the role needs. [Microsoft Learn: service principals and managed identities](https://learn.microsoft.com/azure/devops/integrate/get-started/authentication/service-principal-managed-identity).',
  consoleLinks: { register: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade', docs: 'https://learn.microsoft.com/azure/devops/integrate/get-started/authentication/service-principal-managed-identity' },
} as const;

/**
 * Sign in with Microsoft (delegated OAuth, customer-supplied app registration). The host fills {tenantId} in the endpoints from the connection's settings
 * (values must match [A-Za-z0-9._-]{1,128}: a tenant GUID, or "organizations" for any work account) and refreshes the token for every call.
 * Scope: `user_impersonation` is the explicit delegated permission of the Azure DevOps resource; `.default` would mean "whatever is consented" and is meant
 * for client-credentials, so the explicit scope is used, with offline_access so the host can refresh the sign-in.
 */
export const AZDO_RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';
export const OAUTH_METHOD = {
  ...base, key: METHOD_OAUTH, label: 'Sign in with Microsoft', auth: 'oauth', oauthClientSecretRequired: true,
  whenToUse: 'Sign in with a Microsoft work account. Actions are taken as that account, so use a dedicated bot account for a shared connection.',
  settingsSchema: { type: 'object', properties: { botRole: botRoleSingle, tenantId: { type: 'string', title: 'Tenant id', description: 'Directory (tenant) ID of the Microsoft Entra tenant, or "organizations" to allow any work account.', pattern: '^[A-Za-z0-9._-]{1,128}$' } }, required: ['botRole', 'tenantId'], additionalProperties: false },
  defaults: { authorizationEndpoint: 'https://login.microsoftonline.com/{tenantId}/oauth2/v2.0/authorize', tokenEndpoint: 'https://login.microsoftonline.com/{tenantId}/oauth2/v2.0/token', scopesHint: [`${AZDO_RESOURCE}/user_impersonation`, 'offline_access'] },
  guidanceMd: 'Register an application in Microsoft Entra ID with the redirect URI shown on this page, grant it the Azure DevOps user_impersonation delegated permission, create a client secret, then enter the tenant id here and the application (client) id and secret when asked. Sign-in is per account, so connect once for the author and once for the reviewer. [Microsoft Learn: Entra OAuth for Azure DevOps](https://learn.microsoft.com/azure/devops/integrate/get-started/authentication/entra-oauth).',
  consoleLinks: { register: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade', docs: 'https://learn.microsoft.com/azure/devops/integrate/get-started/authentication/entra-oauth' },
} as const;

export function appDefinition(includeOauth = true) {
  return {
    schemaVersion: 1, slug: APP_SLUG, name: 'Azure DevOps',
    description: 'Give agents pull requests, reviews, pipelines and work items in Azure DevOps, with separate author and reviewer identities.',
    categories: ['developer'], featured: false,
    // The host accepts https URLs or its own /brands/apps/*.svg files; it has no Azure DevOps file, so this points at the Simple Icons CDN (CC0 icon artwork). Switch to '/brands/apps/azure-devops.svg' once the host ships one.
    branding: { logoUrl: '/brands/apps/azure-devops.svg' },
    urlPatterns: ['https://dev.azure.com/*', 'https://*.visualstudio.com/*'],
    docsUrl: 'https://learn.microsoft.com/azure/devops/',
    methods: includeOauth ? [SP_METHOD, OAUTH_METHOD, PAT_METHOD] : [SP_METHOD, PAT_METHOD],
  };
}
