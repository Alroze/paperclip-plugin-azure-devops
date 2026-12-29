# ALR-1192 Board policy identity correction

## Pins and scope

- Worktree: `/home/paperclip/orca/workspaces/paperclip-plugin-azure-devops/alr-1192-repo-alias-fix`
- Starting HEAD: `5562e977879d34a0b3ecc8ec12783d42496de5f1`
- Expected parent: `ece70195aa994b442147867ccb04eb3c4704a397`
- Scope: local source/test/report correction only; no PR or provider actions.

## Changes

- `src/board-policy-requeue.ts`: Board requeue now refuses unless there is exactly one enabled matching evaluation with a nonblank policy type display name; explicit Build remains refused (case-insensitive). A uniquely selected named non-Build evaluation retains the existing PATCH path.
- `tests/approval.pg.test.ts`: adds deterministic zero-write cases for unknown/missing policy type, conflicting same-ID identity, ambiguous duplicate target, and preserves explicit Build refusal plus the permitted non-Build write assertion.
- Existing untracked evidence reports were left untouched.

## Commands and raw results

- `/home/paperclip/bin/code-graph --help` — succeeded. `callers board-policy-requeue` and `outline src/board-policy-requeue.ts` were attempted for graph discovery, but the available shared graph did not contain this worktree's file/symbol. Confirmed callers directly in source: `src/worker.ts` registers `requeue-pr-policy` and calls the helper; focused mock test is in `tests/approval.pg.test.ts`.
- `npm run typecheck` — exit 0 (`tsc --noEmit`).
- `node --test --test-concurrency=1 tests/approval.pg.test.ts` — exit 0; raw totals: 92 tests, 92 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo.
- `git diff --check HEAD^ HEAD` and `git diff --check HEAD` — pending final verification before commit.

## Notes / gaps

The existing provider payload model exposes policy `type.displayName` and optional type ID. This guard requires the nonblank display name and rejects duplicate selected evaluation IDs; it does not add provider-specific type-ID allowlists or alter the exact-target Build approval flow. The source change is limited to the Board helper.
