# Scratch notes (decisions, working commands, pitfalls)

Working commands
- `export PATH="$HOME/.foundry/bin:$PATH"` (Foundry v1.5.1 installed from release tarball; github release downloads work, api.github.com/codeload do not)
- `npm ci --ignore-scripts --no-audit --no-fund` then `forge build` / `forge test` / `forge fmt`
- forge-std is vendored at lib/forge-std (v1.12.0). Obtained with `git clone --depth 1 --branch v1.12.0` (works through the proxy).

Pitfalls found
- OZ 5.6.1 `ERC20`/`ERC4626` implementations pull `Memory.sol` which uses `mcopy` (Cancun). Core (`src/`) and `extensions/` (`FOUNDRY_PROFILE=extensions`) ship with `evm_version = shanghai`, so default test mocks are dependency-free (`test/mocks/SimpleERC20.sol`, `MockVault.sol`). Real OZ 5.6.1 `ERC4626` compatibility tests live in `test-realvault/` under `[profile.realvault]` (`evm_version = cancun`). Interfaces/SafeERC20/Math/ReentrancyGuard are fine on Shanghai.
- `vm.prank` is consumed by the NEXT external call, including nested view calls in arguments (`reg.commitHashOf(...)` inside `reg.commit...(...)`): compute hashes before pranking.
- Stack-too-deep in `revealAndFalsify` (non-IR build): keep it split into `_requireFalsified` and `_slash`.
- SPEC 4.4 skim as written lets permissionless callers re-charge the same yield; fixed with a high-water-mark baseline (design D4). Regression: `test_skim_isIdempotentAndChargesTenPercentOnce`.
- SPEC says `previewWithdraw` "rounding down"; it rounds UP. Fee uses `convertToShares` (floor).
- Commit scheme (design D23): `commitHashOf(bondId, hunter, proofDigest, salt)` takes `proofDigest = keccak256(abi.encodePacked(salt, proof))`, never the proof; `revealAndFalsify(bondId, proof, salt)` is unchanged. Never compute commit hashes by hand in tests (use the helpers in test/Base.t.sol) and never send a proof to an RPC before the reveal. The old `keccak256(proof)` form let a thief with no secret pre-commit a Canary reveal (review 2 C1/V1).
- Reveal gas: use a 500,000 gas limit. The floor check needs ~315k left at the verifier call; a verifier that burns its whole 300k cap needs ~465k in total (review 2 C2).
- Review-2 ids (ACC-n, C1..C4, V1..V7, DCO-n, ...) are a different namespace from the older tags in the design (ZA-n, CR-n, H-n, ACC-2/ACC-6 of review 1). See docs/review-2.md.
- Agent worktrees can start at the scaffold commit instead of the integration tip (review 2 PROC-1). Check `git log` and the presence of docs/threat-model.md before editing; fast-forward if the branch has no commits of its own.

CI
- No third-party actions allowed. Foundry installed from pinned tarball (v1.5.1, sha256 in ci.yml).
- Actions pinned by tag (checkout@v4, cache@v4); pin to commit SHAs once the GitHub API is reachable.

Environment
- Agent proxy: raw.githubusercontent.com, registry.npmjs.org, binaries.soliditylang.org, pypi reachable. Do not probe other hosts.
