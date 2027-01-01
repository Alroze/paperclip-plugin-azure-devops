# ALR-1192 marker-threshold correction

- Exact starting pin: `972e047bbb2dae847b8b401b081db348a584bd6a`
- Scope: test-only correction in `tests/approval.pg.test.ts`; no production changes.
- Marker timestamps are relative to `h!.host.now()`: 16 minutes exercises the abandoned branch (threshold: 15 minutes), and 7 minutes exercises the recent marker path.
- Coverage: abandoned legacy approved Board row in direct replay and background settlement, plus the pending accepted row; each asserts terminal `outcome_unknown` and zero provider writes. The recent marker remains pending/uncertain rather than an ordinary refusal. Existing no-marker provenance refusal coverage continues to assert `unverified_human_approval` with zero provider writes.
- Corrected the legacy test title/comment to describe the >15-minute behavior.

## Verification

- `npm run typecheck` — passed.
- `node --test --test-concurrency=1 tests/approval.pg.test.ts` — 79 passed, 0 failed.
- `node --test --test-concurrency=1 tests/reviewer-heal.pg.test.ts` — 43 passed, 0 failed.

## Limitations

These are local mock/embedded-Postgres tests; they do not call Azure DevOps or verify provider-side state. No provider write was performed by this work. No CI, push, PR update, merge, or rollout was performed.
