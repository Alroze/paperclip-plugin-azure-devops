// What has to be done on the Azure / Azure DevOps side, written once and shown next to the fields it relates to (and mirrored in docs/setup.md).
// Menu names follow the current Microsoft Entra admin center and Azure DevOps; where a label moves often the step names the area and links the Microsoft Learn page.
export interface GuideBlock { id: string; title: string; steps: string[]; links: Array<{ label: string; href: string }>; note?: string }

const LEARN = 'https://learn.microsoft.com';
export const PAT_SCOPES = {
  author: ['Code: Read & write', 'Pull Request Threads: Read & write', 'Work Items: Read & write', 'Build: Read & execute', 'Project and Team: Read'],
  reviewer: ['Code: Read & write (needed to vote and post the review status; do not give it push rights through a group)', 'Pull Request Threads: Read & write', 'Work Items: Read', 'Build: Read', 'Project and Team: Read'],
} as const;

export const GUIDE: Record<string, GuideBlock> = {
  servicePrincipal: {
    id: 'service-principal', title: 'How to set up a service principal in Azure',
    steps: [
      'Open the Microsoft Entra admin center, Entra ID, App registrations, New registration. Name it for its role (for example paperclip-author and paperclip-reviewer), choose "Accounts in this organizational directory only", and register. Make two apps: the author and the reviewer must be different accounts.',
      'On the app Overview page copy the Directory (tenant) ID and the Application (client) ID. Those two go into the connection settings; they are ids, not secrets.',
      'Open Certificates & secrets, New client secret. Choose an expiry (6 to 12 months is typical) and copy the secret VALUE straight away: it is shown once. Put it in the connection\'s secret field. Note the expiry date and rotate before it.',
      'No API permission is needed: Azure DevOps authorizes the service principal inside the organization.',
      'In Azure DevOps open Organization settings, Users, Add users. Enter the app name, set access level Basic, and add it to the projects the agents use.',
      'Project settings, Permissions: add the author to a group that can Contribute, Create branch and Contribute to pull requests. The reviewer needs Read and Contribute to pull requests only. Never grant bypass or policy-edit rights; the plugin never uses them.',
    ],
    links: [{ label: 'Entra app registrations', href: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade' }, { label: 'Microsoft Learn: service principals in Azure DevOps', href: `${LEARN}/azure/devops/integrate/get-started/authentication/service-principal-managed-identity` }],
    note: 'If the organization is not connected to Microsoft Entra ID, service principals are not available: use a personal access token.',
  },
  oauth: {
    id: 'oauth', title: 'How to set up "Sign in with Microsoft" in Azure',
    steps: [
      'On the Connections page choose Azure DevOps, then "Sign in with Microsoft". Paperclip shows the redirect URI for your instance: copy it with its copy button (you need it in step 2). Browser redirects work even when Paperclip is on a private network, because only your browser has to reach it.',
      'Microsoft Entra admin center, Entra ID, App registrations, New registration. Choose the supported account types (single tenant is the safest), set the redirect URI type to Web and paste the value from step 1.',
      'API permissions, Add a permission, Azure DevOps, Delegated permissions, tick user_impersonation, Add permissions. If the button "Grant admin consent" is shown and your organization requires it, use it.',
      'Certificates & secrets, New client secret: copy the VALUE straight away and note its expiry.',
      'Overview page: copy the Directory (tenant) ID and the Application (client) ID. Back on the Connections page enter the tenant id in the connection settings (or "organizations" to allow any work account), the bot role (sign-in is per account, so connect once per role), and the client id and secret when asked, then sign in.',
      'The sign-in acts as that account. For a shared connection sign in with a dedicated bot account that is a member of the Azure DevOps organization (access level Basic) and has the project permissions the role needs.',
    ],
    links: [{ label: 'Entra app registrations', href: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade' }, { label: 'Microsoft Learn: Entra OAuth for Azure DevOps', href: `${LEARN}/azure/devops/integrate/get-started/authentication/entra-oauth` }],
    note: 'Paperclip refreshes the sign-in for you. If the account loses access or its password policy forces a new sign-in, the connection turns unhealthy: sign in again on the Connections page.',
  },
  pat: {
    id: 'pat', title: 'How to create a personal access token in Azure DevOps',
    steps: [
      'Sign in to Azure DevOps as the bot account (a separate account for the author and for the reviewer).',
      'Open User settings (top right), Personal access tokens, New token.',
      'Organization: choose this organization only, not "All accessible organizations".',
      'Expiration: choose a short custom expiry and set a reminder to rotate it.',
      'Scopes: choose "Custom defined" and tick only the scopes below for the bot\'s role, then Create and copy the token once.',
    ],
    links: [{ label: 'Microsoft Learn: personal access tokens', href: `${LEARN}/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate` }],
  },
  webhook: {
    id: 'webhook', title: 'How to add the service hooks in Azure DevOps',
    steps: [
      'Project settings, Service hooks, Create subscription, choose "Web Hooks", Next.',
      'Trigger on the event named in the list (one subscription per event). Leave the filters on "any" or restrict to the repository you use.',
      'Action: paste the URL, set Basic authentication username and password to the values below, and add the HTTP header with the hook token. Resource details to send: Minimal. Test, then Finish.',
      'Repeat for each event. The two secret values are only shown once, when setup creates them.',
    ],
    links: [{ label: 'Microsoft Learn: web hooks', href: `${LEARN}/azure/devops/service-hooks/services/webhooks` }],
    note: 'If this Paperclip is not reachable from the internet, Azure DevOps Services cannot deliver events. Skip this: the reconciler keeps everything current, a few minutes behind.',
  },
  statusPolicy: {
    id: 'status-policy', title: 'How to require the review status in Azure DevOps',
    steps: [
      'Project settings, Repos, Repositories, choose the repository, Policies, Branch Policies, choose the branch (for example main).',
      'Under Status checks, Add status policy, choose the status named below (it appears after the plugin has posted it once), set it to Required.',
      'Scope the policy to the branches agents use: a required status also blocks pull requests nobody linked to a Paperclip issue.',
    ],
    links: [{ label: 'Microsoft Learn: branch policies and status checks', href: `${LEARN}/azure/devops/repos/git/pr-status-policy` }],
  },
  admin: {
    id: 'admin', title: 'How to set up the optional platform-admin identity',
    steps: [
      'Only needed for variable groups, environment checks, secure files and release bundles. Create a third app registration or account the same way as the bots.',
      'Give it the least rights that work: for variable groups, the Administrator role on the listed Library groups (Pipelines, Library, Security); for environments, the matching environment role.',
      'The admin identity is saved in the plugin configuration (identities.admin). It must use secrets different from the author and reviewer.',
    ],
    links: [{ label: 'Microsoft Learn: library security', href: `${LEARN}/azure/devops/pipelines/library/` }],
  },
  git: {
    id: 'git', title: 'How to set up git access',
    steps: [
      'Make sure the author bot can Contribute and Create branch in each project (see the service principal, sign-in or PAT steps).',
      'Paperclip itself (managed checkouts, workspace preparation, pull request lookup) gets git credentials from this plugin automatically for repositories in the projects you selected; nothing to install for that.',
      'Agents running git in their own shell are not covered by that yet. For them, run the one command the setup panel prints on the Paperclip host (sudo host/install-git-access.sh ...), then press "Apply to all runs". Re-run it when you add projects.',
    ],
    links: [],
  },
};

/** The text of one guide block as plain lines, for the docs mirror and tests. */
export const guideText = (b: GuideBlock): string => [b.title, ...b.steps.map((s, i) => `${i + 1}. ${s}`), ...(b.note ? [`Note: ${b.note}`] : []), ...b.links.map((l) => `${l.label}: ${l.href}`)].join('\n');
