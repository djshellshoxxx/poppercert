# Handoff: operator tools QA (PR #11)

- Done: live Anvil E2E (`tools/popper-cli.e2e.test.mjs`) runs every printed `popper-cli` and `popper-keeper` command for real; deploy-plan drift test; two builder fixes in `client/js/claimant.js` (untransportable metadata refs rejected, empty ref printed as `""`).
- Next: drive the claimant form in `client/e2e/e2e.mjs` and execute the printed commands; same for `commit-lookup.js` / `views-actions.js` cast strings.
- Open owner questions: none. Release gates (audits, soak, FEE_SINK multisig, legal) in `docs/audit-prep.md` section 7 are owner items.
