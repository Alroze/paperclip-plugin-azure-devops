// The Azure DevOps connector declared in manifest.apps (written there by scripts/sync-manifest.mjs). Pure data: no imports.
export const APP_SLUG = 'azure-devops';
export const METHOD_PAT = 'pat';
export const METHOD_SP = 'service-principal';
export const METHOD_OAUTH = 'microsoft';

const GUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const botRole = { type: 'string', title: 'Bot role', description: 'author: opens pull requests, comments and pushes code. reviewer: votes on pull requests and posts the review status. The two roles must be two different accounts.', enum: ['author', 'reviewer'] };
const base = { transport: 'plugin', purpose: 'tool', ownershipModes: ['customer'], grantKinds: ['organization', 'user'], riskTier: 'S3', tools: { kind: 'dynamic' } } as const;

export const PAT_METHOD = {
  ...base, key: METHOD_PAT, label: 'Personal access token', auth: 'api_key',
  whenToUse: 'Quickest setup. A PAT belongs to a person and expires, so prefer a service principal for a shared bot.',
  settingsSchema: { type: 'object', properties: { botRole }, required: ['botRole'], additionalProperties: false },
  credentialFields: [{ key: 'pat', label: 'Personal access token', type: 'password', required: true, secret: true, placeholder: 'Paste the token', helperMd: 'Create it in Azure DevOps under User settings, Personal access tokens, for this organization only.' }],
  guidanceMd: 'Create a personal access token for the bot account in Azure DevOps (User settings, Personal access tokens, New token). Choose the organization, a short expiry and only the scopes the role needs: author needs Code (read and write), Work Items (read and write) and Build (read and execute); reviewer needs Code (read and write, to vote) and Build (read). [Microsoft Learn: use personal access tokens](https://learn.microsoft.com/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate).',
  consoleLinks: { docs: 'https://learn.microsoft.com/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate' },
} as const;

export const SP_METHOD = {
  ...base, key: METHOD_SP, label: 'Microsoft Entra service principal', auth: 'api_key',
  whenToUse: 'Recommended for a shared bot: no person, no PAT expiry; the client secret is vaulted and the plugin signs in for each call.',
  settingsSchema: { type: 'object', properties: { botRole, tenantId: { type: 'string', title: 'Tenant id', description: 'Directory (tenant) ID of the Microsoft Entra tenant.', pattern: GUID_PATTERN }, clientId: { type: 'string', title: 'Application (client) id', description: 'Application (client) ID of the app registration.', pattern: GUID_PATTERN } }, required: ['botRole', 'tenantId', 'clientId'], additionalProperties: false },
  credentialFields: [{ key: 'client_secret', label: 'Client secret value', type: 'password', required: true, secret: true, placeholder: 'Paste the secret value', helperMd: 'The secret VALUE (not the secret id) from Certificates & secrets in the app registration.' }],
  guidanceMd: 'Register an application in Microsoft Entra ID, create a client secret, then add the service principal to your Azure DevOps organization (Organization settings, Users, Add users, access level Basic) and to the project groups the role needs. [Microsoft Learn: service principals and managed identities](https://learn.microsoft.com/azure/devops/integrate/get-started/authentication/service-principal-managed-identity).',
  consoleLinks: { register: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade', docs: 'https://learn.microsoft.com/azure/devops/integrate/get-started/authentication/service-principal-managed-identity' },
} as const;

/**
 * Sign in with Microsoft (delegated OAuth). NOT in manifest.apps yet: the installed host rejects `auth: "oauth"` on plugin-served methods.
 * It is added by scripts/sync-manifest.mjs when PUBLISH_OAUTH_METHOD=1 is set, once the host accepts it (see docs/connector.md).
 * The call path already handles `{ kind: 'oauth', accessToken }` credentials (src/connector/auth.ts).
 */
export const OAUTH_METHOD = {
  ...base, key: METHOD_OAUTH, label: 'Sign in with Microsoft', auth: 'oauth', oauthClientSecretRequired: true,
  whenToUse: 'Each person signs in with their own Microsoft account. Actions are taken as that person.',
  settingsSchema: { type: 'object', properties: { botRole, tenantId: { type: 'string', title: 'Tenant id', description: 'Directory (tenant) ID, or "organizations" to allow any work account.' } }, required: ['botRole', 'tenantId'], additionalProperties: false },
  defaults: { authorizationEndpoint: 'https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize', tokenEndpoint: 'https://login.microsoftonline.com/organizations/oauth2/v2.0/token', scopesHint: ['499b84ac-1321-427f-aa17-267ca6975798/user_impersonation', 'offline_access'] },
  guidanceMd: 'Register an application in Microsoft Entra ID with the redirect URI shown by Paperclip, grant it the Azure DevOps user_impersonation delegated permission, create a client secret, and enter its client id and secret here.',
} as const;

export function appDefinition(includeOauth = false) {
  return {
    schemaVersion: 1, slug: APP_SLUG, name: 'Azure DevOps',
    description: 'Give agents pull requests, reviews, pipelines and work items in Azure DevOps, with separate author and reviewer identities.',
    categories: ['developer'], featured: false,
    branding: { logoUrl: '/brands/apps/api-key-generic.svg' },
    urlPatterns: ['https://dev.azure.com/*', 'https://*.visualstudio.com/*'],
    docsUrl: 'https://learn.microsoft.com/azure/devops/',
    methods: includeOauth ? [OAUTH_METHOD, SP_METHOD, PAT_METHOD] : [SP_METHOD, PAT_METHOD],
  };
}
