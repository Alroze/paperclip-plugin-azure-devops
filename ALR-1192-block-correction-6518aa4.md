ALR-1192 Local Correction Follow-up
===================================

Repository: Paperclip Azure DevOps plugin
Starting commit: 66946c7412963b72d0f7163200dc1fbed66853bd
Full parent of starting commit: d63731e6ca31ba130a31712b2fce25e5230846b3

Scope and changes
-----------------
- Restricted abandoned-marker expiry and recheck-mismatch handling to Build policy queues. Non-Build approval/refusal behavior remains unchanged.
- Build rows with an abandoned apply marker are terminally settled as outcome_unknown before card rejection, card expiry, or card-read failures can obscure the possible prior write. No apply/requeue is attempted.
- Kept the missing-target cases on Board rows and repaired both approvers-only cases to retain a valid exact configuration/build-definition/evaluation target, isolating the legacy gate mode.
- Added a mock-backed non-Build expiry/state test proving an abandoned marker still returns action_expired without provider writes.

Focused Build cases covered
--------------------------
- Verified-person approval followed by head drift and an abandoned marker: direct replay and background settlement both end outcome_unknown, with no new provider writes.
- Missing/invalid exact target on a marked pending Board row: direct replay and background settlement both end terminally as outcome_unknown, not wrong_state/pending, with no provider writes.
- Valid exact target with legacy approvers-only mode and a marked row: direct replay and background settlement both end terminally as outcome_unknown, with no provider writes.
- Expiry with no marker remains action_expired; expired Build row with an abandoned marker returns outcome_unknown and is not replayed.
- Existing no-marker head-drift refusal remains state_changed/expired. Non-Build expiry with a marker remains action_expired.

Verification (raw command totals)
----------------------------------
- `npm run typecheck`: exit 0; `tsc --noEmit` emitted no diagnostics.
- `node --test --test-concurrency=1 tests/approval.pg.test.ts`: 86 tests, 86 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo.
- `node --test --test-concurrency=1 tests/reviewer-heal.pg.test.ts`: 43 tests, 43 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo.

The report intentionally does not include the follow-up commit SHA. This is local code-only work using mocks/embedded PostgreSQL; no Azure DevOps calls, publication, CI, or deployment were performed.
