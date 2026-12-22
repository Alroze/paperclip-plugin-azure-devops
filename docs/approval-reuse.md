# PR approval reuse (ALR-173)

PR completion and abandonment share the gated-action core. Reuse requires the
same company, organization, stable project/repository IDs, PR, action, exact
head, proposer, issue, stored arguments and configuration fingerprint. Reuse
does not refresh approval deadlines or replace approver identities. Abandonment
is now head-bound too. Configuration changes require a fresh proposal.

The existing effect ledger serializes proposals, decisions, application and
timeout escalation for a PR/action scope. An overlapping call receives
`approval_busy` and may retry. A process crash can leave this lock held:
reconcile the interrupted operation before clearing its `approval:<scope>`
effect. There is deliberately no timed takeover of an uncertain side effect.

A ready proposal at a different head revokes older pending scoped actions before
creating a replacement approval surface. Approval tasks are cancelled through
the existing issue-update API, with a comment naming the replacement action.
Already-approved actions are not superseded; their live head recheck still
prevents applying an old head. Unknown surface-creation outcomes remain
`proposed` and cannot be approved, applied or silently retried. Cleanup failures
revoke the old actions and block creation of a replacement surface.

## Incomplete: visible-card withdrawal

The inspected Paperclip host supports the authenticated REST endpoint
`POST /api/issues/:id/interactions/:interactionId/withdraw` with `{ "reason":
"...replacement action ID..." }`. This is administrative withdrawal, not an
accept/reject decision. The pinned plugin SDK and the local host SDK expose
`requestConfirmation`, `listInteractions` and `respondInteraction`, but **no
withdrawal bridge**. Tool contexts also supply no REST credential. Do not invent
an SDK method, impersonate a board user, mark a card rejected, write host tables,
or use an unrelated agent credential to hide this gap.

Consequently, a pending or unreadable stale card produces
`withdrawal_unavailable`: the stale plugin action is revoked, its card is not
falsely reported withdrawn, and no replacement card/task is created. The error
names the replacement ledger action for reconciliation through the supported
authenticated withdrawal endpoint. Once withdrawal has been confirmed, a retry
can finish cleanup and propose again. Automatic visible-card withdrawal and its
success-path integration test remain blocked on an authorized host bridge.

Existing rows without the new stable scope metadata are not guessed into a
scope or silently bulk-withdrawn. Their existing live rechecks remain in force.
Matching legacy pending rows block new proposals with `approval_scope_unknown`
until explicitly reconciled; this change is not a historical data cleanup.
Abandonment checks the head immediately before dispatch, but the existing ADO
abandonment API has no conditional-head write: an external push after that final
read is not claimed to be atomic with the write.

The expired-attempt concurrency scenario reproduces a code-level duplicate-card
race. It does not establish the historical cause of PR924, PR890 or PR899.
ALR-167 must wait for the missing withdrawal surface and independent acceptance
of this shared core. Independent review by another permitted agent is still
required; implementation tests are not that review.
