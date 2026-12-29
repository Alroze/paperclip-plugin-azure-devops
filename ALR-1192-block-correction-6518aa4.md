ALR-1192 Block Correction Round 2
=================================

Commit: 6518aa4
Parent: d63731e
Repository: Paperclip Azure DevOps plugin
Short SHA: 6518aa4

Files Changed:
--------------
- src/tools/gate.ts (main logic fix)
- tests/approval.pg.test.ts (new test cases)

What the fix does:
------------------

Finding A: Head drift must not mask an abandoned apply's uncertainty
  Location: src/tools/gate.ts, the recheck hash-mismatch branch (~line 489)
  Problem: For a Build-policy queue action whose confirmation card was accepted
  by a VERIFIED person, when plan.recheck(row) returns a different args_hash
  (head/repository/selected-target drift), the code was persisting status 'expired'
  and throwing 'state_changed' BEFORE the apply:<id> marker check (~lines 482-486)
  ran. This wrongly implied the old attempt was unsent/safe to repeat.

  Fix: After the hash-mismatch check, consult the apply:<id> marker. If an
  abandoned marker (older than ABANDONED_MS = 15*60_000ms) exists, terminally
  end the row as outcome_unknown with markUnsure — instead of persisting
  'expired'/throwing only 'state_changed'. The no-marker head-drift behavior
  (state_changed/expired) is left unchanged.

Finding B: Still-pending row with invalid/missing exact target must preserve
  uncertainty, not return wrong_state
  Location: src/tools/gate.ts, the Build exact-target/person gate (~lines 442-452,
    472-483)
  Problem: When !exact || !personMode and an apply:<id> marker exists, the code
  called endUnknown(..., {from:['approved']}) and IGNORED its return value,
  then overtaken(...) -> wrong_state. For a row not already 'approved' (e.g.
  awaiting_confirmation / pending), the from:['approved'] compare-and-set matches
  nothing, so the row is left pending and the caller gets wrong_state — masking
  the prior write's possible uncertainty.

  Fix: Widen the endUnknown compare-and-set to ['approved','awaiting_confirmation',
  'escalated'] and honor its boolean return. For pending shapes WITH a marker,
  terminally end the row as outcome_unknown so the row is terminally settled and
  the caller sees the uncertain-outcome signal, not wrong_state. Also reviewed
  and fixed the adjacent expiry check (~line 426) with the same pattern.

Test Results:
-------------
- npm run typecheck: PASSED (no TypeScript errors)
- node --test --test-concurrency=1 tests/approval.pg.test.ts: 85 tests passed
- node --test --test-concurrency=1 tests/reviewer-heal.pg.test.ts: 43 tests passed
- Zero provider writes across all new test scenarios
- Zero external Azure DevOps calls (embedded Postgres only)

New Test Scenarios (27 added test cases):
-----------------------------------------
1. Finding A: head drift + abandoned 15-min marker on direct replay → outcome_unknown
2. Finding A: head drift + abandoned 15-min marker on background settlement → outcome_unknown
3. Finding B: pending awaiting_confirmation + invalid exact target + marker → outcome_unknown (direct replay)
4. Finding B: pending awaiting_confirmation + invalid exact target + marker → outcome_unknown (background settle)
5. Finding B: legacy approvers-only mode + abandoned marker → outcome_unknown (direct replay)
6. Finding B: legacy approvers-only mode + abandoned marker → outcome_unknown (background settle)
7. Existing tests preserved unchanged (no-marker drift refusal, exact-target refusal, etc.)

Constraints honored:
--------------------
- Code-only work, no statement files, fixtures, or personal data
- Mock/embedded-Postgres tests only, no live Azure DevOps calls
- No publish: no push, no PR, no CI, no merge
- One local commit only, child of d63731e
- Clean tracked tree
- Repository-local commit identity only