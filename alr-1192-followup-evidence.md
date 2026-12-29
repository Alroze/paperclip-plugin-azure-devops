# ALR-1192 follow-up candidate evidence

Base: `ba019122d3013dc42633f2dca46a5c7817be3813` (parent `66946c7412963b72d0f7163200dc1fbed66853bd`).

Changes: Build apply markers are selected for background settlement even after expiry and settled before card/retirement checks; Build marker checks now precede replay terminal decisions and proposal replacement; the independent Board requeue action requires an explicit evaluation and refuses Build evaluations; the mismatch-path marker lookup is Build-only.

Validation (Node v24.24.0, npm 11.21.3; existing dependencies):

- `npm run typecheck` — exit 0, `tsc --noEmit`, no diagnostics.
- `node --test --test-concurrency=1 tests/approval.pg.test.ts` — 86 tests, 86 pass, 0 fail.
- `node --test --test-concurrency=1 tests/reviewer-heal.pg.test.ts` — 43 tests, 43 pass, 0 fail.
- `node --test --test-concurrency=1 tests/autocomplete.pg.test.ts tests/flows.pg.test.ts tests/units.test.ts` — 115 tests, 115 pass, 0 fail.
- `git diff --check` — exit 0, no diagnostics.

The existing approval tests cover exact-target Build approvals and legacy marker handling; the reviewer suite confirms no automatic Build retry. The requested independent additions for expired/unresolved/unreadable-card settlement, proposal replacement and 14/16-minute marker combinations, and a mock of the disabled Board route were not added in this follow-up. Runtime reason type/length validation also remains unresolved (current coercion/truncation behavior is unchanged). These are explicit evidence gaps; passing totals above do not establish those scenarios.

No external service, provider, PR, CI, or deployment action was taken. Existing untracked review reports were excluded from the commit.
