# Setup guide

Plan for about 30 minutes if you already have admin rights in Azure DevOps and Microsoft Entra. Steps 1 to 3 happen outside Paperclip; the rest is the in-product setup panel.

## 0. Requirements

- Paperclip 2026.1012.0 or newer (CalVer), or a source/git install of an equivalent or newer build that reports its package version (for example 0.3.1), with permission to install plugins and to change **Instance settings > Experimental**.
- An Azure DevOps organization, and rights to add users and change project permissions.
- For agent git access: a Linux host with `git` and `node` (18 or newer), and one `sudo` run. The installer pins the git and node it finds on root's PATH; if node comes from nvm, Volta or similar, run `sudo env "PATH=$PATH" host/install-git-access.sh ...`. macOS is untested. Not available inside containers where you cannot run a one-time root install.

## 1. Create two identities (Entra service principals)

The plugin uses two separate identities so that the author of a pull request can never be the one who approves it.

1. In the Entra portal, **App registrations > New registration**. Create `paperclip-author` and `paperclip-reviewer` (single tenant). Note each **Application (client) ID** and the **Directory (tenant) ID**.
2. For each app, **Certificates & secrets > New client secret**. Copy the secret value once.
3. In Azure DevOps, **Organization settings > Users > Add users**: add both service principals with access level **Basic**.

No Entra access? In the setup panel choose **Personal access tokens** and paste one PAT per bot account (two different accounts). Scopes: Code (read, write and status), Pull Request Threads, Work Items (read and write), Build (read and execute), Project and Team (read). A PAT belongs to a person and expires, so a service principal is better when you can have one; with a PAT the git token handed to agents is the PAT itself.

## 2. Give the identities access

In each project agents may use, **Project settings > Permissions**: put `paperclip-author` in a group that can **Contribute** and **Create branch**, and **Contribute to pull requests**. The reviewer needs **Read** and **Contribute to pull requests** only; if it can also push, the setup panel warns you. Never grant bypass or policy-edit rights; the plugin never uses them.

## 3. Turn on link chips (optional but recommended)

Paperclip **Instance settings > Experimental > External objects**. Without it, links to pull requests stay plain text.

## 4. Install the plugin

```
npm run build                      # in a clone of this repository
paperclipai plugin install --local /path/to/paperclip-plugin-azure-devops
```

Upgrade with `paperclipai plugin upgrade mzaferyahsi.azure-devops` after building. A release that asks for new capabilities needs an uninstall and install (the host refuses silent capability growth); settings and tables are kept.

## 5. The setup panel

Open the company settings, **Azure DevOps**. Work top to bottom; "Set up everything I can" does every step that needs no decision.

1. **Organization.** Paste the organization URL; the tenant id is read from Azure DevOps.
2. **Connect the two identities.** Paste each client id and secret once; they are stored as Paperclip secrets named `azure-devops/...`. Existing secrets with those names are reused and the panel says so.
3. **Projects.** Tick the projects agents may use.
4. **Roles.** Review the suggested authors, reviewers and operators.
5. **Agent tools.** "Give agents their tools" creates one company-wide tool profile. Roles are enforced by the plugin.
6. **Check permissions.** Shows what each identity can do and links to the Azure DevOps pages that fix any gap.
7. **Git without SSH keys.** Run the one command the panel prints:
   ```
   sudo host/install-git-access.sh --org <organization> --projects <project1,project2>
   ```
   then click "Apply to all runs". Re-run the command whenever you add projects. Agents then use plain `git clone/fetch/push` over HTTPS with no key on disk. Other hosts such as GitHub are unaffected.
8. **Webhooks (optional).** Without them a reconciler keeps state current within minutes. To get instant wake-ups, create service hooks with the recipe the panel shows.

## 6. Optional hardening

- Make the `paperclip/review` status a required **Status policy** on protected branches, so a merge needs the independent reviewer's verdict. Note that it also applies to pull requests nobody linked to a Paperclip issue; scope the policy to branch patterns agents use if people also work there.
- Add an edge rate limit for the public webhook route.

## Settings you may want to change

| Setting | Default | Meaning |
| --- | --- | --- |
| `limits.maxToolCallsPerRun` | 60 | Azure DevOps tool calls one agent run may make (5 to 1000). Set it on the "Webhooks and limits" tab, "Tool calls per run". |
| `links.branchPattern` | `<agent>/<ISSUE-KEY>-<topic>` | How a branch name finds its issue. Keys are 2 to 10 letters or digits, then a dash and a number. |
| `reconcile.*` | 10 min active, 6 h dormant | How often open pull requests are re-read. |
| `roles.everyoneIsAuthor` | off | Every agent that is not a reviewer may open pull requests and push. |

The webhook password and header value are shown once when the panel creates them. Copy them into the service hook then; to rotate, delete the two `azure-devops/webhook-*` secrets and prepare again.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Test connection: 401 or 403 | Wrong secret, expired secret, or the service principal has no organization seat. |
| Git: "outside the selected projects" | The project is not ticked in the settings. |
| Git: "no Paperclip run identity" | You ran git outside an agent run. |
| Agents do not see `ado_*` tools | The tool profile is not applied (step 5). |
| Links are not chips | External objects flag is off. |
| New agent cannot push | It is not an author; tick it, or use "Every agent is an author". |

Uninstall: `paperclipai plugin uninstall mzaferyahsi.azure-devops`, and `sudo host/install-git-access.sh --uninstall`.


## Azure-side setup reference

The settings page shows these same steps next to the fields they relate to (collapsible "How to set this up in Azure" panels). Menu names follow the current Microsoft Entra admin center and Azure DevOps; if a label has moved, follow the Microsoft Learn link.

### Set up a service principal in Azure

1. Open the Microsoft Entra admin center, Entra ID, App registrations, New registration. Name it for its role (for example paperclip-author and paperclip-reviewer), choose "Accounts in this organizational directory only", and register. Make two apps: the author and the reviewer must be different accounts.
2. On the app Overview page copy the Directory (tenant) ID and the Application (client) ID. Those two go into the connection settings; they are ids, not secrets.
3. Open Certificates & secrets, New client secret. Choose an expiry (6 to 12 months is typical) and copy the secret VALUE straight away: it is shown once. Put it in the connection's secret field. Note the expiry date and rotate before it.
4. No API permission is needed: Azure DevOps authorizes the service principal inside the organization.
5. In Azure DevOps open Organization settings, Users, Add users. Enter the app name, set access level Basic, and add it to the projects the agents use.
6. Project settings, Permissions: add the author to a group that can Contribute, Create branch and Contribute to pull requests. The reviewer needs Read and Contribute to pull requests only. Never grant bypass or policy-edit rights; the plugin never uses them.

> If the organization is not connected to Microsoft Entra ID, service principals are not available: use a personal access token.

- [Entra app registrations](https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade)
- [Microsoft Learn: service principals in Azure DevOps](https://learn.microsoft.com/azure/devops/integrate/get-started/authentication/service-principal-managed-identity)

### Set up "Sign in with Microsoft" in Azure

1. On the Connections page choose Azure DevOps, then "Sign in with Microsoft". Paperclip shows the redirect URI for your instance: copy it with its copy button (you need it in step 2). Browser redirects work even when Paperclip is on a private network, because only your browser has to reach it.
2. Microsoft Entra admin center, Entra ID, App registrations, New registration. Choose the supported account types (single tenant is the safest), set the redirect URI type to Web and paste the value from step 1.
3. API permissions, Add a permission, Azure DevOps, Delegated permissions, tick user_impersonation, Add permissions. If the button "Grant admin consent" is shown and your organization requires it, use it.
4. Certificates & secrets, New client secret: copy the VALUE straight away and note its expiry.
5. Overview page: copy the Directory (tenant) ID and the Application (client) ID. Back on the Connections page enter the tenant id in the connection settings (or "organizations" to allow any work account), the bot role, and the client id and secret when asked, then sign in.
6. The sign-in acts as that account. For a shared connection sign in with a dedicated bot account that is a member of the Azure DevOps organization (access level Basic) and has the project permissions the role needs.

> Paperclip refreshes the sign-in for you. If the account loses access or its password policy forces a new sign-in, the connection turns unhealthy: sign in again on the Connections page.

- [Entra app registrations](https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade)
- [Microsoft Learn: Entra OAuth for Azure DevOps](https://learn.microsoft.com/azure/devops/integrate/get-started/authentication/entra-oauth)

### Create a personal access token in Azure DevOps

1. Sign in to Azure DevOps as the bot account (a separate account for the author and for the reviewer).
2. Open User settings (top right), Personal access tokens, New token.
3. Organization: choose this organization only, not "All accessible organizations".
4. Expiration: choose a short custom expiry and set a reminder to rotate it.
5. Scopes: choose "Custom defined" and tick only the scopes below for the bot's role, then Create and copy the token once.

Scopes per bot role:

- author: Code: Read & write; Pull Request Threads: Read & write; Work Items: Read & write; Build: Read & execute; Project and Team: Read
- reviewer: Code: Read & write (needed to vote and post the review status; do not give it push rights through a group); Pull Request Threads: Read & write; Work Items: Read; Build: Read; Project and Team: Read

- [Microsoft Learn: personal access tokens](https://learn.microsoft.com/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate)

### Add the service hooks in Azure DevOps

1. Project settings, Service hooks, Create subscription, choose "Web Hooks", Next.
2. Trigger on the event named in the list (one subscription per event). Leave the filters on "any" or restrict to the repository you use.
3. Action: paste the URL, set Basic authentication username and password to the values below, and add the HTTP header with the hook token. Resource details to send: Minimal. Test, then Finish.
4. Repeat for each event. The two secret values are only shown once, when setup creates them.

> If this Paperclip is not reachable from the internet, Azure DevOps Services cannot deliver events. Skip this: the reconciler keeps everything current, a few minutes behind.

- [Microsoft Learn: web hooks](https://learn.microsoft.com/azure/devops/service-hooks/services/webhooks)

### Require the review status in Azure DevOps

1. Project settings, Repos, Repositories, choose the repository, Policies, Branch Policies, choose the branch (for example main).
2. Under Status checks, Add status policy, choose the status named below (it appears after the plugin has posted it once), set it to Required.
3. Scope the policy to the branches agents use: a required status also blocks pull requests nobody linked to a Paperclip issue.

- [Microsoft Learn: branch policies and status checks](https://learn.microsoft.com/azure/devops/repos/git/pr-status-policy)

### Set up the optional platform-admin identity

1. Only needed for variable groups, environment checks, secure files and release bundles. Create a third app registration or account the same way as the bots.
2. Give it the least rights that work: for variable groups, the Administrator role on the listed Library groups (Pipelines, Library, Security); for environments, the matching environment role.
3. The admin identity is saved in the plugin configuration (identities.admin). It must use secrets different from the author and reviewer.

- [Microsoft Learn: library security](https://learn.microsoft.com/azure/devops/pipelines/library/)

### Set up git access

1. Make sure the author bot can Contribute and Create branch in each project (see the service principal, sign-in or PAT steps).
2. Paperclip itself (managed checkouts, workspace preparation, pull request lookup) gets git credentials from this plugin automatically for repositories in the projects you selected; nothing to install for that.
3. Agents running git in their own shell are not covered by that yet. For them, run the one command the setup panel prints on the Paperclip host (sudo host/install-git-access.sh ...), then press "Apply to all runs". Re-run it when you add projects.

## Connections page and the setup checklist

The settings page starts with a **Setup checklist** ticked from real state: organization, author and reviewer bot health, projects, agent roles and whether webhooks are delivering (webhooks are optional; without them the reconciler covers it).

Credentials can be entered once on the Paperclip **Connections** page (Connect Azure DevOps) instead of in plugin settings. See `docs/connector.md`.

How often the background jobs run is set by an instance admin in the plugin's job schedules.
