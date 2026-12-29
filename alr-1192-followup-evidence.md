# ALR-1192 local correction evidence

Base and required parent: `ece70195aa994b442147867ccb04eb3c4704a397`.

## Correction and evidence

- `src/tools/gate.ts`: Build marker handling now precedes closed/reported/expiry/provenance/drift paths. A recent marker holds an undecided action as in-flight; an abandoned marker or a terminal rejected/expired row becomes durable `outcome_unknown`. Direct replay also returns the applying state to a claim still owned by an active local call instead of retiring/replaying it.
- `src/tools/index.ts`: background selection includes Build actions with apply markers despite expiry or the 24-hour approval query limit, while retaining the Build-only restriction. Marker-bearing rows go through the gate before card-read or reported-card retirement checks.
- `src/board-policy-requeue.ts`, `src/worker.ts`: the independent Board requeue route delegates to a single-evaluation guard; it refuses a selected Build evaluation before PATCH, while the selected non-Build route remains available. It still requires `evaluationId` and does not restore fan-out.
- `tests/approval.pg.test.ts`: added host-clock 14/16-minute controls; active-owner concurrency; genuine unresolved, unreadable and expired background rows; approval-age exclusion; terminal rejection/expiry plus reported marker; drift and replacement controls; and the Board Build refusal/non-Build positive mock. Existing exact-target/human-approval, reviewer, non-Build, and zero-write controls remain in the suite.

The tests assert no additional provider PATCH for refused or duplicate retries and no new confirmation card for a refused replacement. No reason-validation scope was expanded. Exact-target selection and the human-approval gate remain unchanged.

## Validation

Run in the required worktree with its existing dependencies. Exact commands and raw TAP totals:

| Exact command | Raw result |
|---|---|
| `npm run typecheck` | `tsc --noEmit`; no diagnostics; exit 0. |
| `node --test --test-concurrency=1 tests/approval.pg.test.ts` | `tests 92; suites 0; pass 92; fail 0; cancelled 0; skipped 0; todo 0`. |
| `node --test --test-concurrency=1 tests/reviewer-heal.pg.test.ts` | `tests 43; suites 0; pass 43; fail 0; cancelled 0; skipped 0; todo 0`. |
| `node --test --test-concurrency=1 tests/autocomplete.pg.test.ts tests/flows.pg.test.ts tests/units.test.ts` | `tests 115; suites 0; pass 115; fail 0; cancelled 0; skipped 0; todo 0`. |

A deprecation warning about overlapping `client.query()` appeared during the autocomplete/flows/units command; all 115 tests passed. The full repository test suite was not run.

## Boundaries and provenance

- The starting HEAD was exactly `ece70195aa994b442147867ccb04eb3c4704a397`; preserved pre-existing untracked reports were not modified.
- `/home/paperclip/bin/code-graph --help`, `affected src/tools/gate.ts src/tools/index.ts src/worker.ts`, and `outline src/tools/gate.ts src/tools/index.ts src/worker.ts` were used before broad source reads. Their gate/import/test paths were confirmed against the source and local mocked tests.
- Worker/session/model for this execution: session `ses_d3ef530d3ffecOwNcosZn8Cfir`; model `orca-developer-secure` (`omniroute/orca-developer-secure`).
- Validation is synthetic/local only. No live Azure DevOps call, GitHub/PR update, PR 990 action, CI, push, publication, merge, plugin install or reload was performed. No statement files, statement fixtures, or personal data were opened. No repository copy or dependency installation was made.
- No changes were made to historical untracked reports. P3 strict reason type/length validation remains out of scope.
