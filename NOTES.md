# Scratch notes (decisions, working commands, pitfalls)

Working commands
- `export PATH=/root/.foundry/bin:$PATH` (Foundry v1.5.1 installed from release tarball; github release downloads work, api.github.com/codeload do not)
- `npm ci --ignore-scripts --no-audit --no-fund` then `forge build` / `forge test` / `forge fmt`
- forge-std is vendored at lib/forge-std (v1.12.0). Obtained with `git clone --depth 1 --branch v1.12.0` (works through the proxy).

Pitfalls found
- OZ 5.6.1 `ERC20`/`ERC4626` implementations pull `Memory.sol` which uses `mcopy` (Cancun). Core ships with `evm_version = shanghai`, so test mocks are dependency-free (test/mocks/SimpleERC20.sol, MockVault.sol). Interfaces/SafeERC20/Math/ReentrancyGuard are fine on Shanghai.
- `vm.prank` is consumed by the NEXT external call, including nested view calls in arguments (`reg.commitHashOf(...)` inside `reg.commit...(...)`): compute hashes before pranking.
- Stack-too-deep in `revealAndFalsify` (non-IR build): keep it split into `_requireFalsified` and `_slash`.
- SPEC 4.4 skim as written lets permissionless callers re-charge the same yield; fixed with a high-water-mark baseline (design D4). Regression: `test_skim_isIdempotentAndChargesTenPercentOnce`.
- SPEC says `previewWithdraw` "rounding down"; it rounds UP. Fee uses `convertToShares` (floor).

CI
- No third-party actions allowed. Foundry installed from pinned tarball (v1.5.1, sha256 in ci.yml).
- Actions pinned by tag (checkout@v4, cache@v4); pin to commit SHAs once the GitHub API is reachable.

Environment
- Agent proxy: raw.githubusercontent.com, registry.npmjs.org, binaries.soliditylang.org, pypi reachable. Do not probe other hosts.
