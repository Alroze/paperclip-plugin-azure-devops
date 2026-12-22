# ALR-168: explicit issue linking investigation

## Result (2026-12-22)

The reported 2026-12-21 failure is **not reproduced** on plugin base
`623c3be6e3a11509e565edac746b02440489eb6d`. No runtime fix is justified by
the available evidence. The saved `tests/link-create.pg.test.ts` draft was
preserved and extended; no settings, access policy, or production state changed.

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
   `Issue not found in this company`. Missing/foreign issues, host-hidden issues,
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
can read the same issue. This is a plausible explanation, **not a verified
incident root cause**: deployed host revision, effective incident run context,
issue visibility, and host read outcome were not obtained from production.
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
worker RPC process end to end. There is no incident failing-before/passing-after
claim. Production code remains unchanged pending concrete runtime evidence.
