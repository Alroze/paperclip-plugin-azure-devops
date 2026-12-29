# ALR-1192 local follow-up receipt

## Scope

- Parent: `3ddf8bc0b86fafb723a1ab91f107f6044d9407d0`
- Local-only correction; no push, PR update, live Azure DevOps, CI, merge, or rollout.
- Synthetic fake-provider and local Postgres test data only.

## Changes

- Restored `allPolicyEvaluations` validation of every policy row's `configuration.type.displayName`, retaining offset paging.
- Board requeue treats policy-list shape/read failures as refusal, preserving its fail-closed behavior and existing refusal cases.
- Added an approval mock with a valid Build target on page one and a malformed row on page two; approved apply fails with zero PATCH writes.
- Kept the later-page duplicate Board identity refusal and existing Board positive case for one verified non-Build evaluation.

## Validation

- `npm run typecheck` — passed.
- `node --test --test-concurrency=1 tests/approval.pg.test.ts` — 93 passed, 0 failed, 0 skipped.
