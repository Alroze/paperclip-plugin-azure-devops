# ALR-1192 consolidated fix evidence

## Pin and scope

- Starting HEAD: `5b1030e50429ac9f7e9667af4320c469d0678991`
- Scope: global case-insensitive uniqueness validation for the fully paged policy-evaluation list, plus unknown outcome handling for a Build PATCH reply whose 2xx body has no readable status.
- No publish, push, PR update, CI, Azure DevOps contact, merge, or rollout performed.

## Changes

- `AdoApi.allPolicyEvaluations` now rejects an evaluation ID repeated anywhere in the complete page set, case-insensitively. Both Board and Build evaluation-write paths use that validated list and refuse before PATCH.
- Governed Build apply now returns `outcome_unknown` with an unknown evaluation outcome when a successful HTTP response has no non-empty status. The write is attempted once and is not retried.
- Mock coverage retains selected-ID duplicate refusal, adds unrelated duplicate IDs across pages for Board and Build, and asserts one-attempt/no-retry handling for an unreadable Build 2xx reply. Board's existing unknown-outcome control remains.

## Validation

Commands run from the worktree at the starting pin:

1. `npm run typecheck`
   - Result: passed (`tsc --noEmit`, exit 0).
2. `node --test --test-concurrency=1 tests/approval.pg.test.ts tests/unreadable-approval.pg.test.ts tests/deploy-approval-get.pg.test.ts tests/deploy-approval-post.pg.test.ts tests/standing-policy.pg.test.ts`
   - Raw Node test totals: **276 tests; 276 pass; 0 fail; 0 cancelled; 0 skipped; 0 todo**.
   - Result: exit 0.

The focused run includes Board/Build exact-target binding and positive controls, reviewer-policy controls, malformed later-page rows, policy refusals, one PATCH on successful Board and exact-human Build approvals, 401/429 one-attempt controls, existing `outcome_unknown` no-new-write controls, and the new duplicate/unreadable-response cases.
