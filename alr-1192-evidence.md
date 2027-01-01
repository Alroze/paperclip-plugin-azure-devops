# ALR-1192 local follow-up receipt

**Starting HEAD:** `4a951b92c286f3606c1025c5965d6c4590000f6b`
**Exact parent:** `4a951b92c286f3606c1025c5965d6c4590000f6b`
**Scope:** Board policy requeue helper, focused synthetic coverage, and this receipt.

## Change

The Board requeue helper enumerates all policy evaluations before checking the selected evaluation's uniqueness. It keeps requiring canonical policy type IDs and matching `displayName` values for Build (`0609b952-1397-4640-95ec-e00a01b2c241`), minimum reviewers (`fa4e907d-c16b-4a4c-9dfa-4906e5d171dd`), and Status (`cbdc66da-9728-4af8-aada-9a5a32e4a226`). A contradictory optional provider `type.name` fails closed. Evaluation-ID comparison is case-insensitive, consistent with the governed route, while the provider's original selected ID is retained for the write/result. The exact-target Build approval path and shared Build response validation were not changed.

The official [Azure DevOps Evaluations - List REST documentation](https://learn.microsoft.com/en-us/rest/api/azure/devops/policy/evaluations/list?view=azure-devops-rest-7.1) documents `$top`/`$skip` offset pagination, `includeNotApplicable`, and the `7.1-preview.1` API version used here. Synthetic coverage verifies a same-ID duplicate on a later page, zero PATCHes for refusals (including canonical Status ID/displayName plus contradictory `name: Build`), and exactly one PATCH for a uniquely identified Status policy. Existing governed Build acceptance and Build paging tests remain covered.

## Verification

- `npm run typecheck` — exit 0 (`tsc --noEmit`), **1 typecheck command**.
- `env TMPDIR=/tmp/opencode/alr-1192-board-requeue-tests PC_HOST_PLUGIN_DB=/nonexistent/alr-1192-correction-host-sql-guard.js node --test --test-concurrency=1 tests/approval.pg.test.ts` — **92 tests, 92 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo**.
- Board helper mock write assertions: **0 PATCH** on refusal cases (including later-page duplicate and contradictory optional name); **exactly 1 PATCH** on the positive Status case.
- `git diff --check` passes.

Local mock-based verification only. No live Azure DevOps, CI, push, PR update, merge, or rollout.
