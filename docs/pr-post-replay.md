# Cross-run replay guard for pull request posts

**ado_pr_comment_post** and **ado_pr_review_post** are guarded against cross-run replays: if the outcome of a prior post is uncertain (the write may or may not have landed), a later run must not repeat the same logical post. This is fail-closed by design.

## What the guard protects

The same logical post (tool + provider-confirmed project/repository IDs + PR + actor + effective post parameters) is reserved before any mutation. Target aliases and equivalent argument defaults don't change the reservation. If the target cannot be confirmed in the configured scope, the tool won't write. While the first run is in flight or its outcome is unresolved, a matching post from another run sends no mutation and returns a short correlation reference (also logged for operators).

Repeating an exact, confirmed call within one run still reports `duplicate: true`. Confirmed success and definitive provider refusal do not retain a cross-run reservation.

## Operator checks (read only)

1. **Check the pull request** in Azure DevOps for the expected comment or review vote. Readback is evidence only: an absent post does not prove non-delivery.
2. **Verdict ledger**: for reviews, the plugin records verdict rows per function, commit and iteration. Check whether a verdict exists for the exact head and iteration — but an absent row does not prove non-delivery.
3. **Correlation reference**: quote the correlation value from the refusal when asking the operator or Tech Lead to investigate.

## Escalation

Do not retry a matching held post, whether or not it appears in readback. Readback does not clear a reservation. Escalate unresolved posts to the operator or Tech Lead. If a block verdict may be missing, do not propose, approve, or merge that exact pull request head. Notify the Tech Lead immediately.

## What does not change

- No expiry, no automatic retry, no bypass or reset, no new reconciliation path.
- No changes to approval flow, host authorization, or repository scope.
- Ordinary cleanup does not expire unresolved cross-run reservations (`replay-identity:*` keys are skipped by housekeeping).
- Release failures are logged with no message text, credentials, or raw provider error.
