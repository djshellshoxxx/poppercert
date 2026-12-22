# Handoff: operator tools QA (PR #11)

Branch `claude/amazing-babbage-uxjd6k`, draft PR #11. Updated 2026-12-22.

## Done
- `tools/popper-cli.e2e.test.mjs`: live Anvil E2E. Runs every command `popper-cli` prints (verbatim) on a seeded registry, forces every CLI refusal and expects an on-chain revert, covers the `resolveCommit` forfeit and refund paths, runs `popper-keeper` (all due actions executed, `skimMath` equals the real `YieldSkimmed` event uncapped and rate-capped, rescan converges).
- `tools/deploy-plan.test.mjs`: drift test (env names vs `Deploy.s.sol`, printed `verify`/`pin` commands parse in the real tools).
- Bugs fixed (shared by CLI and browser form, `client/js/claimant.js`): metadata ref containing `, ( ) " \` or wrapped in `'` is rejected up front; an empty metadata ref is printed as `""` (it printed `,,`, which cast cannot parse, after the approve was already sent).
- CI runs the new E2E in the anvil job. Main merged into the branch (PR #10 merged meanwhile); client 382, tools 74 plus E2E 16 subtests pass locally.

## In progress
- Nothing. Waiting on CI for the latest push.

## Next (unblocked)
- Add the browser-form path to `client/e2e/e2e.mjs`: create a bond without a metadata ref and execute the printed commands (the empty-ref bug was invisible to unit tests because they never run `cast`).
- Same "run the printed text for real" check for `client/js/commit-lookup.js` and `views-actions.js` cast strings.

## Open owner questions
- None for this work. Release gates in `docs/audit-prep.md` section 7 (audits, testnet soak, FEE_SINK multisig, legal) are owner items and untouched.
