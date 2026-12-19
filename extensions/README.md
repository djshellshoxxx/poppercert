# Popper Extensions (Second-Order Primitives)

Permissionless wrapper primitives built strictly **outside** the `src/` v1 core audit scope and compiled in isolation under `[profile.extensions]` (`foundry.toml`, `solc 0.8.28`, `evm_version = shanghai`).

None of these contracts has admin keys, owner roles, pause switches, upgradeability, or fees, and none requires a single byte of modification to `PopperRegistry`.

## Build & Test

```bash
FOUNDRY_PROFILE=extensions forge build --sizes
FOUNDRY_PROFILE=extensions forge test -vv
```

## Primitives

### 1. `PopperTrustGate.sol` — Composable Trust Gate (SPEC §6)

Stateless policy evaluator for DeFi routers, package managers, and AI agent frameworks that gate execution on a bond's live on-chain state.

- **`PopperTrustGateLib`**: internal library (`evaluate` / `enforce`) for zero-overhead inline integration.
- **`PopperTrustGate`**: stateless external view wrapper exposing identical `evaluate` / `enforce` entry points and `FAIL_*` bitmask constants for off-chain or cross-contract callers.

#### Policy & Failure Bitmask

`evaluate(registry, bondId, policy)` returns `(bool ok, uint256 failMask)` where `ok == (failMask == 0)`; `enforce(...)` reverts with `TrustGateFailed(bondId, failMask)` on failure.

| Bit | Constant | Trigger Condition |
|---:|---|---|
| `1 << 0` | `FAIL_NOT_ACTIVE` | `policy.requireActive` and `bond.state != ACTIVE` |
| `1 << 1` | `FAIL_NOT_OPEN` | `bond.state` is not `ACTIVE` or `UNBONDING` (`NONE`, `FALSIFIED`, or `WITHDRAWN`) |
| `1 << 2` | `FAIL_VAULT_MISMATCH` | `policy.requiredVault != address(0)` and `address(bond.vault) != policy.requiredVault` |
| `1 << 3` | `FAIL_VERIFIER_CODEHASH` | `policy.expectedVerifierCodehash != bytes32(0)` and `bond.verifierCodehash != policy.expectedVerifierCodehash` |
| `1 << 4` | `FAIL_VERIFIER_CHANGED` | `policy.requireVerifierIntact` and (`bond.verifierCodehash == bytes32(0)` or `address(bond.verifier).codehash != bond.verifierCodehash`) |
| `1 << 5` | `FAIL_PRINCIPAL_LOW` | `bond.principalAssets < policy.minPrincipalAssets` |
| `1 << 6` | `FAIL_LIVE_UNAVAILABLE` | `policy.minLiveSlashableAssets != 0` and `registry.slashableAssets(bondId)` returns `ok == false` |
| `1 << 7` | `FAIL_LIVE_LOW` | `policy.minLiveSlashableAssets != 0`, live check succeeded, and `liveAssets < policy.minLiveSlashableAssets` |
| `1 << 8` | `FAIL_SCD_LOW` | `policy.minSurvivalCapitalSeconds != 0` and `registry.survivalCapitalSeconds(bondId) < policy.minSurvivalCapitalSeconds` |
| `1 << 9` | `FAIL_UNBONDING_LOW` | `bond.unbondingPeriod < policy.minUnbondingPeriod` |
| `1 << 10` | `FAIL_TRANCHE_HIGH` | `bond.trancheBps > policy.maxTrancheBps` |
| `1 << 11` | `FAIL_CHALLENGED` | `policy.requireUnchallenged` and `registry.isChallenged(bondId)` |

#### Threat-Model Notes (`PopperTrustGate`)

- **Bounded external views:** only reads `IPopperRegistry` views and `extcodehash`; when `minLiveSlashableAssets > 0`, `PopperRegistry.slashableAssets` bounds the vault call via `SafeCalls.staticWord` (`VAULT_VIEW_GAS = 500_000`, so external `PopperTrustGate.evaluate` callers must supply > ~550k gas and inline `PopperTrustGateLib` callers > ~535k gas when live valuation is requested).
- **Read-only reentrancy (core threat-model T15):** registry views are unguarded; integrators must never invoke `PopperTrustGate` inside a vault or asset callback triggered during an in-flight `PopperRegistry` state change.
- **Static unbonding threshold:** `minUnbondingPeriod` checks the bond's immutable `unbondingPeriod` parameter, not remaining time until `unbondReadyAt`. Set `requireActive = true` to reject bonds currently in `UNBONDING`.
- **Chain-state independence on `NONE` bonds:** requiring `bond.verifierCodehash != bytes32(0)` ensures `FAIL_VERIFIER_CHANGED` evaluates identically on local chains (`address(0).codehash == 0`) and live networks where ETH has been burned to `address(0)` (`address(0).codehash == keccak256("")`).
- **Epistemic limits (core A3/A4):** passing a policy verifies on-chain bond depth, vault/verifier identity, and survival time at risk — never that a claim has been audited or is guaranteed true.

---

### 2. `HuntPool.sol` + `HuntCommitEscrow.sol` — Adversarial Verification Syndicate / Side-Bounty Pool (SPEC §3.1 & §6, Research A18(2))

Immutable, zero-admin, pull-based ERC-20 side-bounty pool targeting one `(REGISTRY, BOND_ID, BOUNTY_TOKEN, DEADLINE)`.

Skeptics or users pledge `BOUNTY_TOKEN` to subsidise expensive off-chain proving against `BOND_ID`. Each committer picks a `commitNonce` and computes their counterfactual per-commit `HuntCommitEscrow` address (`predictCommitter(committer, commitNonce)`) and blinded commitment (`commitHashFor(committer, commitNonce, proofDigest, salt)`) offline. `commitChallenge(commitNonce, commitHash)` deterministically deploys that dedicated `HuntCommitEscrow` via OpenZeppelin `Create2` so every commit has its own isolated `hunter` address on `PopperRegistry` (D3/D8). The first committer whose `revealAndFalsify(commitNonce, proof, salt)` falsifies the bond wins:
1. 100% of `totalPledged` in `BOUNTY_TOKEN` (`claimBounty`, which zeroes `totalPledged`),
2. 100% of the slashed vault shares credited to `winningEscrow` on `PopperRegistry` (`claimRegistryShares`), and
3. their refunded commit-deposit ETH (`withdrawEth(commitNonce, to, amount)` or directly via `HuntCommitEscrow.withdrawEth`).

#### Invariants & Threat-Model Notes (`HuntPool` / `HuntCommitEscrow`)

- **Per-commit ETH & share isolation:** every `(committer, commitNonce)` gets a single-use, immutable `HuntCommitEscrow` deployed via `CREATE2` (salt `keccak256(abi.encode(msg.sender, commitNonce))`). Because `REGISTRY.ethCredits(escrow)` belongs 100% exclusively to that commit's owner, external permissionless calls to `REGISTRY.resolveCommit` can never steal, mix, or trap another committer's deposit regardless of verifier breakage or resolution ordering, and copycat commit hashes cannot squat on a victim's commit slot.
- **Transfer-free falsification (preserves core G2):** `revealAndFalsify` executes zero ERC-20, vault, or ETH transfers; it forwards through `HuntCommitEscrow` to `REGISTRY.revealAndFalsify` and snapshots exact credit deltas. A hostile or blocklisting vault share token or bounty token cannot prevent a valid slash.
- **Anti-front-running inside the pool:** `commitHash` is bound to `predictCommitter(msg.sender, commitNonce)` on `PopperRegistry`, and `HuntCommitEscrow.revealAndFalsify` is restricted to `POOL`, which looks up `_escrows[msg.sender][commitNonce]`. Mempool searchers cannot steal either the side-bounty or registry payout.
- **Holdback anti-rug protection (mirrors core D16) & broken-verifier exit:** every commit posted at or before `DEADLINE` updates `holdUntil = max(holdUntil, block.timestamp + COMMIT_MATURITY + REVEAL_WINDOW)`. Both the constructor and `pledge()` revert `VerifierCodeChanged` if `address(b.verifier).codehash != b.verifierCodehash`. `canRefund()` returns `true` iff `winner == address(0)` and either the bond closed externally (`FALSIFIED` or `WITHDRAWN`), the verifier code changed and `block.timestamp > holdUntil`, or strictly past **both** `DEADLINE` and `holdUntil`. Because `commitChallenge` rejects commits after `DEADLINE`, `holdUntil` is bounded above by `DEADLINE + COMMIT_MATURITY + REVEAL_WINDOW`, making `canRefund() == true` and a future successful `revealAndFalsify` strictly mutually exclusive.
- **Token hygiene & reentrancy:** all `HuntPool` state-changing entry points are `nonReentrant` and follow CEI. `pledge`, `claimBounty`, and `refundPledge` use `SafeERC20` with exact balance-diff verification (supporting USDT-style non-returning ERC-20s). Fee-on-transfer and rebasing tokens are **unsupported** as `BOUNTY_TOKEN`: transfer-time fees are rejected at `pledge` / `_sendBounty`, while off-transfer rebasing tokens can desynchronise `totalPledged` from real balances and must not be used.
- **Residual risks (inherited from core):** sequencer/builder censorship during commit/reveal (core A5/A7) and lack of honest-state income for hunters when a claim is true (research A18(2)) remain off-chain / mechanism-level residuals.

---

### 3. `RegistrySolvencyFalsifier.sol` — Design §11b Dogfood Solvency Bond Verifier

Stateless, immutable, zero-admin, zero-storage `IFalsifier` (`4,764 B` runtime, zero `SLOAD`/`SSTORE`/`CALL`/`DELEGATECALL`/`CREATE`/`CREATE2`/`SELFDESTRUCT`) allowing a dogfood bond to stake directly on `PopperRegistry`'s own share and ETH solvency invariants (Design §11b).

- **Claim encoding (`claimParams`, exact 64 bytes):** `abi.encode(address registry, address vault)` validated canonically by `validateClaim` (clean upper 12 address bits, non-zero contract `registry`, and either `vault == address(0)` for ETH-only solvency or a contract `vault` pinned to prevent third-party fake-vault spoofing).
- **Witness modes (`isFalsified`, strictly non-reverting / fail-closed):**
  - `KIND_SHARE_INSOLVENCY = 1` (requires `vault != address(0)`): `(uint8 kind, uint256[] bondIds, address[] creditHolders)` with strictly ascending duplicate-free keys (`1 <= totalItems <= 64`). Sums `b.shares` (only matching pinned `vault`) + `shareCredits(vault, account)` via memory-safe scratch-space raw `staticcall`s (return-bomb safe) and compares against `SafeCalls.staticWord(vault, balanceOf(registry), 50_000)`. Returns `true` iff `totalLiabilities > actualBalance`.
  - `KIND_ETH_INSOLVENCY = 2`: `(uint8 kind, CommitRef[] commits, address[] creditHolders)` with strictly ascending `(hunter, commitHash)` and `creditHolders`. Sums live `getCommit(hunter, commitHash).deposit` + `ethCredits(account)` and returns `true` iff `totalLiabilities > address(registry).balance`.

#### Threat-Model Notes (`RegistrySolvencyFalsifier`)

- **Cold-gas capacity under `VERIFIER_GAS = 300_000`:** cold witnesses fit up to 8 compact bonds (~270k), 1 max-2048B `claimParams` bond (~183k), all 64 share credits (~284k) or ETH credits (~265k), or ~30–35 commits+credits. Busy vaults exceeding that tail (or `>= 2` max-2048B bonds) leave an un-witnessable tail.
- **Commit-maturity balance-padding residual:** during `COMMIT_MATURITY` (10 min), a defender watching `ChallengeCommitted` can create a new liability outside the hunter's frozen proof (`createBond` on the same vault or `commitChallenge` on a dummy bond) at temporary capital-lockup cost, raising balance above the witness's sum; the verifier guarantees detection of catastrophic shortfalls exceeding the omitted tail plus defending liquidity.
- **ETH-mode commit-deposit floor:** on a dogfood bond hosted by the *same* `PopperRegistry`, the hunter's revealing deposit sits in `registry.balance` during `isFalsified` and cannot be included in its own pre-committed `proof`, so an ETH shortfall must exceed `commitDepositWei` (use `MIN_COMMIT_DEPOSIT`). Share solvency has no such floor.
- **Vault assumptions:** `vault.balanceOf(registry)` is capped at `BALANCE_CALL_GAS = 50_000` (ample for standard ERC-4626 vaults, fails closed on heavier custom chains) and assumes the pinned vault does not unilaterally rebase down or confiscate shares.

---

### 4. `CoUnderwritingPool.sol` — Actuarial Co-Underwriting Pool (SPEC §6, Design §12 D1)

Immutable, zero-admin, pull-based senior/junior co-underwriting pool targeting a single `(REGISTRY, VAULT, VERIFIER, CLAIM_PARAMS_HASH, SPEC_HASH, SPONSOR, MIN_FIRST_LOSS, MIN_PREMIUM, MAX_UNDERWRITER_ASSETS, FUNDING_DEADLINE, TERM_SECONDS, TRANCHE_BPS, UNBONDING_PERIOD, COMMIT_DEPOSIT_WEI)` with `MAX_TERM_SECONDS = 3650 days` (10 years).

A sponsor posts first-loss collateral (`>= MIN_FIRST_LOSS`) plus an upfront premium (`>= MIN_PREMIUM`) in `VAULT.asset()`, while permissionless co-underwriters supply senior capital up to `MAX_UNDERWRITER_ASSETS`. Once funded, the sponsor launches a single bond on `REGISTRY` backing `sponsorFirstLoss + totalUnderwritten` against the immutable `VERIFIER`, `CLAIM_PARAMS_HASH`, and `SPEC_HASH` pinned in the constructor. On settlement (`WITHDRAWN`), the waterfall operates strictly in **share counts**: co-underwriters receive senior-first shares up to `min(returnedShares, min(initialBondShares, mulDiv(initialBondShares, totalUnderwritten, totalBondedAssets, Ceil)))` plus their pro-rata share of any surplus shares (`returnedShares > initialBondShares`), and 100% of `premiumAssets` pro-rata; the sponsor absorbs yield-skim fee shares and share shortfalls below `initialBondShares` first. If the bond is `FALSIFIED`, bond shares are 0 and co-underwriters still claim 100% of `premiumAssets` pro-rata. If the sponsor does not launch before `FUNDING_DEADLINE`, anyone may call `cancelFunding()` so all depositors pull exact refunds.

#### Lifecycle & Threat-Model Notes (`CoUnderwritingPool`)

- **Share-count waterfall (drawdowns & `topUp` surplus):** seniority is measured in vault **shares**, not asset units. Standard ERC-4626 asset-per-share drawdowns reduce the value of every share equally and are therefore borne **pro-rata** by co-underwriters and sponsor; the sponsor absorbs yield-skim fee shares and any share-count shortfall below `initialBondShares` first. Permissionless third-party `topUp`s increase `returnedShares` above `initialBondShares`, creating surplus shares split pro-rata between co-underwriters and sponsor.
- **Insider-provable verifier warning:** because `VERIFIER` and `CLAIM_PARAMS_HASH` are pinned at deployment, co-underwriters must inspect them before depositing. Pairing the pool with an insider-provable verifier (e.g., `CanaryPreimageFalsifier`, `KeyCompromiseFalsifier`, `SignedReleaseFalsifier`, or an `OnChainInvariantFalsifier` whose target the sponsor controls) lets the sponsor self-slash via a burner and reclaim most of the pool's collateral minus the 3% sink fee and burned tranche (core §9, T1).
- **Vault-pause & transferability coupling:** `finalize()` pulls shares from `REGISTRY` and `claimUnderwriter`/`claimSponsor` push shares and `ASSET` directly; a paused, frozen, or reverting vault share token blocks exit/claims until it resumes (core T2/T10).
- **Permissionless exit liveness:** `initiateUnbond()` is callable by `SPONSOR` anytime in `BONDED`, or by **anyone** once `block.timestamp >= launchedAt + TERM_SECONDS` (`TERM_SECONDS <= MAX_TERM_SECONDS = 3650 days`). `finalize()` accepts both `BONDED` and `UNBONDING` pool states so externally settled or falsified bonds never strand funds.
- **Role isolation & pull payments:** `claimUnderwriter(to)` and `claimSponsor(to)` are separate `nonReentrant` CEI pull functions, so a sponsor who also underwrites claims both roles independently. If `totalUnderwritten == 0` at finalization, `sponsorPremiumRefund` returns `premiumAssets` to the sponsor.
- **Token hygiene:** exact balance-diff verification on `ASSET` transfers (`_safeTransferFromExact` / `_safeTransferExact`) and share pulls (`_pullSharesFromRegistry`). Fee-on-transfer and rebasing tokens are unsupported.
- **Static analysis:** 0 High, 0 Medium Slither findings under `FOUNDRY_PROFILE=extensions` with zero exclusions (remaining findings are Low/Info only; exact bytecode/LOC/coverage/Slither rows are tracked in `docs/audit-prep.md`).
