# ALR-168: explicit issue linking investigation

## Result (2026-12-23)

The reported 2026-12-21 failure is **not reproduced** on plugin base
`623c3be6e3a11509e565edac746b02440489eb6d`. Only the error message is changed;
issue access remains unchanged. The saved `tests/link-create.pg.test.ts` draft was
preserved and extended; no settings, access policy, or production state changed.

ALR-15, the issue in the failed calls, is private (checked 23 December 2026). The Paperclip host returns null to plugins for private issues: `pluginCanReadIssue` at `server/src/services/plugin-host-services.ts:789`, used by `issues.get` at line 2093 (host source `2938a58f59`). The plugin turned that null into "Issue not found in this company" (`src/tools/write.ts`). An agent's REST read uses the agent's own access, so it succeeds. This is the very likely cause. Not proven: that ALR-15 was already private on 21 December 2026, and the privacy mode and revision of the live host. The change only makes the error honest; it does not let private issues be linked.

With a synthetic ALR-15 UUID readable through the SDK host, registered worker
calls link both PR 918 and PR 923 in KippiOwl under runtime company
`fcd4e7b2-1590-4bef-9fc8-26b143044ec4`, with a Paperclip project context and an
explicit configured Azure DevOps project. These are local fixtures, not reads
of the incident issue or real pull requests.

## Resolution trace

1. `src/worker.ts` registers tools and passes the host-supplied run context
   unchanged to `makeToolRunner` in `src/tools/index.ts`. Company configuration,
   role checks, and handlers use that context, not `companyId` or `agentId`
   properties supplied inside tool arguments.
2. `ado_link_create` in `src/tools/write.ts` calls its local `resolveIssue`.
   The only other caller is `ado_pr_create`; both are covered. An explicit
   `issueId` must match the UUID shape. `ALR-15` produces `bad_request` /
   `issueId must be a UUID`, not the incident message.
3. Explicit UUID lookup calls `Host.issues.get(run.companyId, issueId)`.
   The worker adapter deliberately reverses these arguments for the SDK:
   `ctx.issues.get(issueId, companyId)`. This matches both the installed
   `@paperclipai/plugin-sdk@2026.1012.0` and the local host SDK used by the build.
   Its RPC serializes `{ issueId, companyId }`, not an agent or run identity.
4. The worker adapter converts a null result **or any thrown host read error**
   into null. The explicit resolver then returns `issue_not_found` with exactly
   `The plugin cannot read this issue. It may be missing, in another company, or private. Private issues cannot be linked, so use an open issue.` Missing/foreign issues, host-hidden issues,
   and host authorization errors therefore share the same outward result.
   This message alone does not establish a company mismatch.
5. Explicit lookup never falls back to checkout, in-progress issue, branch
   identifier, or direct SQL. Only when `issueId` is absent does resolution
   try checkout, then the agent's single in-progress issue, then (for PR
   creation) a branch identifier. Linking next checks assignee/operator authority
   and only then resolves the Azure DevOps project and fetches the PR. PR number,
   repository, and Azure DevOps project cannot cause the explicit lookup error.

## REST identity versus plugin visibility

Read-only inspection of local Paperclip host source at
`/home/paperclip/projects/paperclip-worktrees/plugin-host-extensions`
(HEAD `2938a58f59`) shows `server/src/services/plugin-host-services.ts` enforcing
company equality and, in privacy enforce mode, plugin visibility for
`issues.get`. Plugins use the non-member `{ type: "none" }` privacy actor.
By contrast, `server/src/routes/issues.ts` evaluates REST issue access using
`req.actor`. The tool endpoint validates run agent/company/project scope, but
that does not turn plugin issue RPC reads into REST reads as that agent.

Consequently, a successful REST GET by an agent does not prove that the plugin
can read the same issue. This is the very likely explanation, **not a verified
incident root cause**: deployed host revision, effective incident run context,
incident-time issue visibility, and host read outcome were not obtained from production.
The SDK test harness does not implement the complete host privacy engine;
null/throw visibility outcomes are injected. No SQL fallback or authorization
relaxation was added. Operator tool authority also cannot bypass a hidden issue.

## Validation

All databases are throwaway embedded Postgres instances on temporary Unix
sockets; Azure DevOps requests are redirected to the local `FakeAdo` server.
No production requests or installs were made.

The first command, `node --test --test-concurrency=1 tests/link-create.pg.test.ts`,
failed in setup (six hook failures): the workspace embedded Postgres package
lacks the `libpq.so.5` soname link. This is an environment failure, not a
reproduction. Selecting existing host binaries through the documented
`PC_HOST_NODE_MODULES` variable avoids changing dependencies or helpers.

Before extending the saved draft, this command passed all six tests on unchanged
runtime code (zero skipped):

```sh
PC_HOST_NODE_MODULES=/home/paperclip/.paperclip/cli/current/node_modules node --test --test-concurrency=1 tests/link-create.pg.test.ts
```

The extended coverage also exercises the existing-PR path of `ado_pr_create`,
invalid identifiers in both resolver callers, and hidden issues for operators.
During test development, an initial extension failed 2/7 tests; those test
fixtures were corrected, not runtime code. Those failures are not evidence of
the incident. Final related-suite validation passes **44/44, zero skipped**:

```sh
PC_HOST_NODE_MODULES=/home/paperclip/.paperclip/cli/current/node_modules node --test --test-concurrency=1 tests/link-create.pg.test.ts tests/tools.pg.test.ts tests/worker.test.ts tests/host.test.ts tests/flows.pg.test.ts
npm run typecheck
npm run build
```

Type checking and build pass. The build validates all 57 manifest tools and
uses the local host SDK. The regression harness imports source with the pinned
published SDK; it does not exercise a deployed host, REST gateway, or bundled
worker RPC process end to end. There is no failing-before/passing-after
claim for the incident. The only runtime change clarifies the unreadable-issue error.
