# ALR-1192 local receipt

- Starting HEAD: `8d5eb77cbdac050e90b212a5816989f733c8141c`; tracked tree clean.
- Change: Build PATCH response status is validated against the recognized evaluation states shared with `readBuildEvaluations`. Unknown status is terminal `outcome_unknown`; Board/reviewer behavior is unchanged.
- Regression: synthetic human-accepted Build card, HTTP 200 with unknown nonblank status; verifies one PATCH, uncertain notice without apply/non-apply claim, terminal replay with no write, and fresh-card prior-uncertainty warning with no pre-approval write.
- Independent review: completed, no findings.
- Commands/results:
  - `/home/paperclip/bin/code-graph --help` — passed.
  - `code-graph def gate` — ambiguous lookup (exit 3); source confirmed directly.
  - `npm test -- --test-name-pattern='Build acceptance|Build background settle|policy.*reviewers'` — full suite: 1,087 passed, 0 failed, 1 skipped.
  - `npm run typecheck` — passed.
  - `git diff --check` — passed.
- No remote operations or host-wide settings changes.
