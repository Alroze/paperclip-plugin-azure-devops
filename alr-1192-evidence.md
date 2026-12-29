# ALR-1192 local follow-up receipt

**Starting HEAD:** `de9f3707ddecf0f4bea54157b8a34d072b787109`
**Exact parent:** `32031256842c566d128bf50ad9a4fc2cbe2332f6`
**Scope:** Board policy requeue helper, focused synthetic coverage, and this receipt.

## Change

The Board requeue helper now enumerates all policy evaluations before checking the selected evaluation's uniqueness. It requires a recognized policy type ID and the matching `displayName`: Build `0609b952-1397-4640-95ec-e00a01b2c241`, minimum reviewers `fa4e907d-c16b-4a4c-9dfa-4906e5d171dd`, or status `cbdc66da-9728-4af8-aada-9a5a32e4a226`. Explicit Build, unknown IDs, missing identity, contradictory ID/name, disabled or ambiguous selections refuse before PATCH. The exact-target Build approval path and reviewer tool remain unchanged.

Enumeration uses the official Evaluations List `top`/`skip` offset pagination, continues until a short page, and fails closed at the bounded page limit. Synthetic coverage verifies multi-page enumeration as well as zero PATCHes for refusals and exactly one PATCH for a uniquely identified Status policy.

## Verification

Raw typecheck command: `npm run typecheck` — exit 0 (`tsc --noEmit`).

Raw focused approval command: `node --test --test-concurrency=1 tests/approval.pg.test.ts` — **92 tests, 92 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo**. Board helper mock write totals: **0** for each refusal case; **1** for the proven non-Build case.

`git diff --check` passes. No live Azure DevOps calls, CI, push, PR update, merge, or rollout.
