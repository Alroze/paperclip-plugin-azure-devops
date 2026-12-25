# PR approval reuse (ALR-173)

PR completion and abandonment share the gated-action core. For one company,
organization, stable project/repository IDs, PR, action and exact head there is
at most one open request. Abandonment is head-bound too.

| Call while a request is open | Result |
| --- | --- |
| Same proposer, issue, arguments and configuration | The same action, card and task. Deadlines and approvers do not change. |
| Same head, anything else different (options, reason, issue, proposer) | `approval_conflict`, naming the open action. Nothing is created or changed. |
| Another head, another plugin configuration, or the request expired | The old request is revoked and its card or task withdrawn, then the new one is created. |

**Decision: a same-head variant is refused, not merged or superseded.** Dropping
the difference would let a person approve something other than what runs next,
and retiring the open request would let one proposer cancel another's. To change
a request, have it rejected first. A configuration change is different: the old
request can no longer be decided or applied by anyone, so retiring it takes
nothing away. A rejection holds for 30 minutes for the same action (its hash),
whatever the new reason or proposer. A running apply counts as open, whatever
its age.

One exception: an open request whose card can never be read (for example its
task became private) is replaced by the next proposal, whoever makes it and from
whichever task. It is ended first, so the old card can never apply; the card
itself cannot be withdrawn and may stay visible.

The existing effect ledger serializes proposals, decisions, application and
timeout escalation for a PR/action scope. An overlapping call receives
`approval_busy` and may retry. There is no timed takeover; see lock recovery.

Already-approved actions are not superseded; their live head recheck still
prevents applying an old head. A failed cleanup keeps the old action revoked and
blocks the replacement until cleanup succeeds, also after a head rollback.

## Lost or failed card and task creation

A call that fails unexpectedly after it recorded something (a card, task,
comment or withdrawal call) throws an unknown-outcome error instead of returning
`{ error }`, so the host does not run that identical call again by itself. Check
the task, then continue as below with a new call.

Cards keep their idempotency key and tasks carry the action ID as their origin
ID, so a surface whose creation reply was lost is found instead of made twice.

- **Card not created:** the action stays `proposed` and cannot be decided or
  applied. The same proposal call continues it under the same action and key.
- **Card created, reply lost:** it is found at once, on the next identical
  proposal, or by the settle job within a minute, and then attached.
- **Task not created:** the approvers are asked by comment. If that fails too,
  the next identical proposal asks again. The approval deadline is stored
  before anyone is asked, so timeout escalation works in every case.
- **Escalation or dual-control card failed:** the action stays
  `awaiting_approval`; the next tick or approver call repeats it. This also
  covers pipeline runs and policy queues.

One gap remains: a create that commits on the host only after both the error and
the lookup leaves a visible card. It belongs to an action that finds it on the
next lookup, or to a revoked one, which can never run.

## Withdrawal contract and compatibility

The inspected Paperclip host supports the authenticated REST endpoint
`POST /api/issues/:id/interactions/:interactionId/withdraw` with `{ "reason":
"...replacement action ID..." }`. This is administrative withdrawal, not an
accept/reject decision. The separate companion host/SDK change exposes
`ctx.issues.withdrawInteraction(issueId, interactionId, { reason }, companyId)`
over `issues.withdrawInteraction`, gated by the existing
`issue.interactions.create` capability (already declared by this plugin). It
dispatches only that fixed route through the existing internal HTTP dispatcher;
all route access, authenticated-run, containment, creator/assignee and review
policy checks, the withdrawal service, audit and notifications still run.
No new permission, endpoint, human attribution or accept/reject operation is
introduced. The actor is retained host-side from the authenticated invocation,
not supplied by the plugin. Missing/mismatched invocation actors, background
jobs and unauthorized agents cannot withdraw. New tool-created cards name the
actual creating agent through the existing SDK author option; background
escalation does not impersonate a stored proposer. An old unattributed card or
a dual-control card created by another approver may require its authorized
assignee/creator or a person to withdraw it through the supported route.

The pinned published SDK `2026.1012.0` does not expose this bridge. Runtime
feature detection keeps it compatible: without the companion host/SDK, a
pending or unreadable stale card produces `withdrawal_unavailable`, revokes the
old action and blocks a replacement. Withdrawal errors and unconfirmed readback
also fail closed; retry finishes cleanup before any new surface. Terminal
interaction replay may return a host conflict; plugin retry first reads its
status and does not repeat an already completed withdrawal. The companion must
be independently reviewed and integrated into the host runtime SDK as well as
the server; merely rebuilding this plugin does not add the host capability.
Build the companion SDK first with `pnpm --filter @paperclipai/plugin-sdk build`
in its worktree, then build this plugin with
`PLUGIN_SDK_DIR="$HOST_WORKTREE/packages/plugins/sdk" npm run build`.
The build's installed-host default may point elsewhere: check the printed SDK
path. No installation, publishing or deployment is part of this procedure.
Base `d16c5264` alone does not validate this plugin's connector/git capabilities
and connection-method declarations. The bridge applies unchanged to
`4f8a0e7cc9` (`deploy/combined`), which contains both `d16c5264` and the plugin
host extensions (`2938a58f`); there the manifest validates and the worker
bundles the bridge. Integrate on that line. The default build is a compatible,
fail-closed build without withdrawal.

Agents on the native MCP gateway (`/mcp/gateways/...`) have no agent JWT. The
host takes their actor from the verified gateway session: agent, run,
responsible user and that user's memberships. Tokens without a run, runs being
cancelled and skill-test runs get no actor, so their withdrawal is refused.

Legacy completion and abandonment hashes both differ from the new hashes.
Pending legacy actions cannot be decided, applied or escalated as executable
approvals. Running and finished ones keep their own answer, including
`outcome_unknown` (check Azure DevOps before proposing again).
For cleanup only, a proposal binds a legacy row using its unique pre-existing
exact issue/PR link (company, organization and stable project/repository IDs),
and verifies the original base-format hash, without trusting mutable names.
That binding happens under the same PR/action lock as retirement. A bound row
in another organization is not changed or used as a proposal blocker. A row
without an unambiguous historical link/hash fails closed with
`approval_scope_unknown`; it requires explicit historical reconciliation, not
guessing an organization from the current configuration. This also means an
unresolvable row can block proposals for that company's same PR number until
reconciled; no automatic cross-organization guess is safe for those rows.
For a stopped-worker legacy reconciliation, first establish the external
outcome, withdraw any pending card through the supported authenticated route,
and close any pending approval task through the supported issue API. Using
only the plugin-owned action ledger through its trusted maintenance DB adapter,
record `status='expired'` with `result.withdrawalPending=false` and an explanatory
`reconciliationReason`, scoped to the exact company/action ID. Do not clear the
marker while any outcome or surface is uncertain. That explicitly retired row
is no longer a blocker and remains non-executable; no stable identity is guessed.
Abandonment checks the head immediately before dispatch, but the existing ADO
abandonment API has no conditional-head write: an external push after that final
read is not claimed to be atomic with the write.

The expired-attempt concurrency scenario reproduces a code-level duplicate-card
race. It does not establish the historical cause of PR924, PR890 or PR899.
ALR-167 must wait for independent acceptance of this shared core and companion
host bridge. Independent review by another permitted agent is still
required; implementation tests are not that review.

## Stopped-worker crash-lock recovery

A worker that dies inside an approval change leaves its lock, and that PR/action
answers `approval_busy`. A board member releases it through the plugin's existing
action endpoint; agents are refused, and there is no SQL to write.

1. List the locks: `POST /api/plugins/mzaferyahsi.azure-devops/actions/approval-locks`
   with `{ "companyId": "...", "params": { "companyId": "..." } }`. Each has its `scope`, `at`,
   `owner`, related actions and `recoverable`.
2. Release one: `.../actions/recover-approval-lock` with `scope`, `at`, `owner`
   exactly as listed, and a `reason`. The request and its outcome are audited.

It is refused while the running worker holds the lock, and during its first 10
minutes, when calls of the dead worker may still be in flight. `released: false`
means the lock changed hands: list again.

Pending actions need no preparation. Nothing was sent to Azure DevOps for them,
and the settle job then applies whatever a person decided in the meantime. An
action whose apply had started is settled from the live pull request first:
`applied` if it is completed at the approved head (or abandoned), otherwise
`failed`. It never runs again. If the pull request cannot be read, or its merge is
still queued, the lock stays.
