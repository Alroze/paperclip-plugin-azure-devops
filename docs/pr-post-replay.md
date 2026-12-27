# Cross-run replay guard for pull request posts

**ado_pr_comment_post** and **ado_pr_review_post** are guarded against cross-run replays: if the outcome of a prior post is uncertain (the write may or may not have landed), a later run must not repeat the same logical post. This is fail-closed by design.

## What the guard protects

The same logical post (tool + provider-confirmed project/repository IDs + PR + actor + effective post parameters) is reserved before any mutation. Target aliases and equivalent argument defaults don't change the reservation. If the target cannot be confirmed in the configured scope, the tool won't write. While the prior attempt is in flight or its outcome is unresolved, a matching call sends no mutation, even with equivalent arguments in the same run.

Repeating an exact, confirmed call within one run still reports `duplicate: true`. The reservation is released after confirmed success or when nothing applied or might have applied. A definitive refusal releases it only if no earlier step applied or might have applied (for example, a reply can land before a thread status change is refused).

## Operator checks (read only)

1. **Check the pull request** in Azure DevOps for the expected comment or review vote. Readback is evidence only: an absent post does not prove non-delivery.
2. **Verdict ledger**: for reviews, the plugin records verdict rows per function, commit and iteration. Check whether a verdict exists for the exact head and iteration — but an absent row does not prove non-delivery.
3. **Correlation reference**: quote the value from the initial unknown outcome or replay denial. The logical-post reference matches across runs and equivalent arguments; an exact same-run replay can show a separate run-scoped reference.

## Escalation

Do not retry, reword, or delegate the same intended post, even in a later run. Do not bypass or reset the hold. Read-only readback is evidence only: absence does not prove non-delivery or clear the reservation. If the outcome cannot be established, escalate to the operator or Tech Lead with the correlation reference. If a review may hide a blocking verdict, alert the Tech Lead immediately and stop merge proposal, approval, and merge for that exact head pending resolution.

## What does not change

- No expiry, no automatic retry, no bypass or reset, no new reconciliation path.
- No changes to approval flow, host authorization, or repository scope.
- Ordinary cleanup does not expire unresolved cross-run reservations (`replay-identity:*` keys are skipped by housekeeping).
- If releasing a reservation fails (even after confirmed success), the failure is logged without post text, credentials, or raw provider errors. A retained reservation keeps blocking matching posts without expiry.
- The guard keys on effective payload and actor, not intent. Rewording or changing actors can evade the match; do not do either. Posts that were already unresolved before this guard was introduced have no reservation from it.
