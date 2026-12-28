# Popper Extensions (Second-Order Primitives)

Permissionless wrapper primitives built strictly **outside** the `src/` v1 core audit scope and compiled in isolation under `[profile.extensions]` (`foundry.toml`, `solc 0.8.28`, `evm_version = shanghai`).

None of these contracts has admin keys, owner roles, pause switches, upgradeability, or fees, and none requires a single byte of modification to `PopperRegistry`.

## Build & Test

```bash
FOUNDRY_PROFILE=extensions forge build --sizes
FOUNDRY_PROFILE=extensions forge test -vv
```

## Deploy and operate

These contracts are unaudited.

- [`script/DeployExtensions.s.sol`](../script/DeployExtensions.s.sol) deploys `RegistrySolvencyFalsifier`,
  `PopperTrustGate` (`DEPLOY_TRUST_GATE=1`) and, with `--sig "runHuntPool()"`, one `HuntPool`. It does not cover
  `CoUnderwritingPool`. Run it with `FOUNDRY_PROFILE=extensions`, without `--broadcast --slow` first.
- [`script/DeployTestVault.s.sol`](../script/DeployTestVault.s.sol) deploys a worthless token and vault for testnet
  rehearsals (chain IDs 31337 and 84532 only).
- [`tools/popper-pools.mjs`](../tools/popper-pools.mjs) reads pool and gate state and prints `cast` commands for
  `HuntPool`, `CoUnderwritingPool` and `PopperTrustGate`. It never signs or sends. It does not verify the pool or gate
  bytecode: a look-alike contract can answer every read and keep what you send, a revealed proof included, so take the address
  from a source you trust.
  `hunt commit --rpc` checks the proof locally before a deposit is paid, and `hunt reveal` needs `--rpc` (the commit must be
  revealable and its window must not be ending) or an explicit `--offline`, and a backup that is a regular file.
- [`tools/solvency-witness.mjs`](../tools/solvency-witness.mjs) builds the witness for `RegistrySolvencyFalsifier`
  (exit 3 means a shortfall was found). A clean result covers only the accounts it enumerated, at one block.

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
| `1 << 12` | `FAIL_CLAIM_HASH` | `policy.expectedClaimHash != bytes32(0)` and `keccak256(bond.claimParams) != policy.expectedClaimHash` |
| `1 << 13` | `FAIL_SPEC_HASH` | `policy.expectedSpecHash != bytes32(0)` and `bond.specHash != policy.expectedSpecHash` |
| `1 << 14` | `FAIL_CLAIMANT_MISMATCH` | `policy.requiredClaimant != address(0)` and `bond.claimant != policy.requiredClaimant` |
| `1 << 15` | `FAIL_COMMIT_DEPOSIT_HIGH` | `policy.maxCommitDepositWei != 0` and `bond.commitDepositWei > policy.maxCommitDepositWei` |
| `1 << 16` | `FAIL_VAULT_UNPINNED` | `policy.requiredVault == address(0)` and any of `policy.minPrincipalAssets`, `policy.minLiveSlashableAssets`, `policy.minSurvivalCapitalSeconds` is non-zero |

#### Threat-Model Notes (`PopperTrustGate`)

- **Bind the claim:** a verifier codehash says how a claim is checked, not what is claimed. Without `expectedClaimHash`, a policy accepts any claim that uses the approved verifier, including one nobody can falsify. Never accept a caller-supplied `bondId` on the other fields alone; set `expectedClaimHash` together with `expectedVerifierCodehash` (the same bytes mean something else to another verifier), or hard-code a bond you have read.
- **Pin the vault:** the three economic minimums count units of the bond's own vault asset, and a claimant can bond any amount of a worthless token it made itself. The gate therefore fails every bond (`FAIL_VAULT_UNPINNED`) when one of them is set without `requiredVault`. A policy without economic minimums may leave the vault open; it then says nothing about value. The gate does not judge the vault you pin.
- **`requireUnchallenged` can be griefed:** any commit, a random hash included, sets `FAIL_CHALLENGED` for 24 h 10 min at the cost of one `commitDepositWei`, and can be repeated. Leave it off on paths that must stay live.
- **Gas floor:** only reads `IPopperRegistry` views and `extcodehash`. When `minLiveSlashableAssets > 0`, the capped vault call (`VAULT_VIEW_GAS = 500_000`) needs its full cap available: measured minimum call gas is ~572k with 64-byte `claimParams` and ~716k at the 2,048-byte maximum, and about the same at `evaluate()` entry for inline callers. Below that the call reverts `InsufficientGas` and returns no `failMask`. Forward at least 800k, because the claimant chooses the length of `claimParams`.
- **Read-only reentrancy (core threat-model T15):** registry views are unguarded; integrators must never invoke `PopperTrustGate` inside a vault or asset callback triggered during an in-flight `PopperRegistry` state change.
- **Static unbonding threshold:** `minUnbondingPeriod` checks the bond's immutable `unbondingPeriod` parameter, not remaining time until `unbondReadyAt`. Set `requireActive = true` to reject bonds currently in `UNBONDING`.
- **Chain-state independence on `NONE` bonds:** requiring `bond.verifierCodehash != bytes32(0)` ensures `FAIL_VERIFIER_CHANGED` evaluates identically on local chains (`address(0).codehash == 0`) and live networks where ETH has been burned to `address(0)` (`address(0).codehash == keccak256("")`).
- **Epistemic limits (core A3/A4):** passing a policy verifies on-chain bond depth, survival time at risk, and the identities the policy pins, never that a claim has been audited or is guaranteed true.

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
- **Anti-front-running inside the pool:** `commitHash` is bound to `predictCommitter(msg.sender, commitNonce)` on `PopperRegistry`, and `HuntCommitEscrow.revealAndFalsify` is restricted to `POOL`, which looks up `_escrows[msg.sender][commitNonce]`. So a copied commitment or reveal cannot be used from another address through the pool or its escrow. That is all it covers. With a state-only verifier any mature standing commit can win, a proof built from public state can be committed ahead by anyone, and whoever orders transactions can hold a reveal back and win with a commit of their own. Commit-reveal does not remove sequencer censorship, transaction-ordering risk or state-only verifier front-running (threat model [T5 and T12](../docs/threat-model.md); see also the [extensions guide](../docs/guides/extensions-guide.md#hunt-through-a-pool)).
- **Holdback anti-rug protection (mirrors core D16) & broken-verifier exit:** every commit posted at or before `DEADLINE` updates `holdUntil = max(holdUntil, block.timestamp + COMMIT_MATURITY + REVEAL_WINDOW)`. Both the constructor and `pledge()` revert `VerifierCodeChanged` if `address(b.verifier).codehash != b.verifierCodehash`. `canRefund()` returns `true` iff `winner == address(0)` and either the bond closed externally (`FALSIFIED` or `WITHDRAWN`), the verifier code changed and `block.timestamp > holdUntil`, or strictly past **both** `DEADLINE` and `holdUntil`. Because `commitChallenge` rejects commits after `DEADLINE`, `holdUntil` is bounded above by `DEADLINE + COMMIT_MATURITY + REVEAL_WINDOW`, making `canRefund() == true` and a future successful `revealAndFalsify` strictly mutually exclusive.
- **Token hygiene & reentrancy:** all `HuntPool` state-changing entry points are `nonReentrant` and follow CEI. `pledge`, `claimBounty`, and `refundPledge` use `SafeERC20` with exact balance-diff verification (supporting USDT-style non-returning ERC-20s). Fee-on-transfer and rebasing tokens are **unsupported** as `BOUNTY_TOKEN`: transfer-time fees are rejected at `pledge` / `_sendBounty`, while off-transfer rebasing tokens can desynchronise `totalPledged` from real balances and must not be used.
- **The winner can be the claimant:** on an insider-provable claim (`CanaryPreimage`, `KeyCompromise`, `SignedRelease`, or an `OnChainInvariant` whose target the claimant controls) the claimant can falsify its own bond through a burner and collect the pledges. A self-slash costs 3% plus the tranche of the bond value (core T1), so pledges worth more than that make it profitable: 1,800 on a 10,000 bond with a 15% tranche. Do not pledge more than that on such a claim.
- **No early exit for pledges:** `DEADLINE` has no practical upper bound, and pledges stay locked until it and any live commit's reveal window pass, while the bond is open and its verifier unchanged.
- **Gas:** send 800,000 to `revealAndFalsify` and 900,000 to `commitChallenge` (it deploys the escrow and used 823k). Measured minimum for a reveal against a verifier that spends its 300k cap: 555k through the pool and 477k directly, with 32-byte `claimParams`; 692k through the pool with 2,048-byte `claimParams`. The 500,000 limit advised for direct reveals can therefore be too low here. A reveal that runs out of gas changes nothing and can be retried inside the window.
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
- **Commit-maturity balance-padding residual:** during `COMMIT_MATURITY` (10 min), a defender watching `ChallengeCommitted` can create a new liability outside the hunter's frozen proof (`createBond` on the same vault or `commitChallenge` on a dummy bond) at temporary capital-lockup cost, raising balance above the witness's sum. Only shortfalls above the omitted tail plus defending liquidity are detectable.
- **Witness-building rule:** always list `FEE_SINK`, `BURN_ADDRESS`, the claimant of every listed bond and every hunter with a live commit on one as `creditHolders`, even at zero credit (~4k gas each); in ETH mode list `BURN_ADDRESS` and the hunter of every listed commit. Otherwise anyone can defeat a frozen witness for gas only, because `skimYield`, `settle`, `revealAndFalsify` and `resolveCommit` move liabilities from listed items to those credits while the registry is still short.
- **The witness is public:** the proof is built from public state, so a blinded commitment (D23) protects nothing here. Anyone, the claimant's burner included, can keep a mature commit standing on a predictable witness and reveal first when a shortfall appears. The bond is still slashed, but the hunter who found the shortfall gets nothing unless it kept a standing commit too (core T5).
- **Use uncorrelated collateral:** if the dogfood bond is held in the same vault its claim covers, the hunter wins a credit on the insolvent ledger, paid first come, first served and worth nothing after a total loss. A hunter who wins shares of a vault that is under stress should withdraw them at once.
- **`validateClaim` does not identify a registry:** any contract passes as `registry`, and a claim that names something else can never be falsified. Compare the decoded address with the registry that holds the bond.
- **ETH-mode commit-deposit floor:** on a dogfood bond hosted by the *same* `PopperRegistry`, the hunter's revealing deposit sits in `registry.balance` during `isFalsified` and cannot be included in its own pre-committed `proof`, so an ETH shortfall must exceed `commitDepositWei` (use `MIN_COMMIT_DEPOSIT`). Share solvency has no such floor.
- **Vault assumptions:** `vault.balanceOf(registry)` is capped at `BALANCE_CALL_GAS = 50_000` (ample for standard ERC-4626 vaults, fails closed on heavier custom chains) and assumes the pinned vault does not unilaterally rebase down or confiscate shares.

---

### 4. `CoUnderwritingPool.sol` — Actuarial Co-Underwriting Pool (SPEC §6, Design §12 D1)

Immutable, zero-admin, pull-based senior/junior co-underwriting pool targeting a single `(REGISTRY, VAULT, VERIFIER, CLAIM_PARAMS_HASH, SPEC_HASH, SPONSOR, MIN_FIRST_LOSS, MIN_PREMIUM, MAX_UNDERWRITER_ASSETS, FUNDING_DEADLINE, TERM_SECONDS, TRANCHE_BPS, UNBONDING_PERIOD, COMMIT_DEPOSIT_WEI)` with `MAX_TERM_SECONDS = 3650 days` (10 years).

A sponsor posts first-loss collateral (`>= MIN_FIRST_LOSS`) plus an upfront premium (`>= MIN_PREMIUM`) in `VAULT.asset()`, while permissionless co-underwriters supply senior capital up to `MAX_UNDERWRITER_ASSETS`. Once funded, the sponsor launches a single bond on `REGISTRY` backing `sponsorFirstLoss + totalUnderwritten` against the immutable `VERIFIER`, `CLAIM_PARAMS_HASH`, and `SPEC_HASH` pinned in the constructor. On settlement (`WITHDRAWN`), the waterfall operates strictly in **share counts**: co-underwriters receive senior-first shares up to `min(returnedShares, min(initialBondShares, mulDiv(initialBondShares, totalUnderwritten, totalBondedAssets, Ceil)))` plus their pro-rata share of any surplus shares (`returnedShares > initialBondShares`), and 100% of `premiumAssets` pro-rata; the sponsor absorbs yield-skim fee shares and share shortfalls below `initialBondShares` first. If the bond is `FALSIFIED`, co-underwriters lose 100% of their principal and still claim 100% of `premiumAssets` pro-rata. Until the launch an underwriter can take back part or all of its stake (`withdrawUnderwriting`); the sponsor's first loss and premium stay locked. If the sponsor does not launch before `FUNDING_DEADLINE`, anyone may call `cancelFunding()` so all depositors pull exact refunds.

#### Lifecycle & Threat-Model Notes (`CoUnderwritingPool`)

- **Share-count waterfall (drawdowns & `topUp` surplus):** seniority is measured in vault **shares**, not asset units. Standard ERC-4626 asset-per-share drawdowns reduce the value of every share equally and are therefore borne **pro-rata** by co-underwriters and sponsor. On `PopperRegistry` the skim fee is the only share shortfall a withdrawn bond can show, so the first-loss tranche covers that fee and nothing else: neither vault losses nor a slash. Permissionless third-party `topUp`s increase `returnedShares` above `initialBondShares`, creating surplus shares split pro-rata between co-underwriters and sponsor.
- **Insider-provable verifier warning:** because `VERIFIER` and `CLAIM_PARAMS_HASH` are pinned at deployment, co-underwriters must inspect them before depositing. Pairing the pool with an insider-provable verifier (e.g., `CanaryPreimageFalsifier`, `KeyCompromiseFalsifier`, `SignedReleaseFalsifier`, or an `OnChainInvariantFalsifier` whose target the sponsor controls) lets the sponsor self-slash via a burner and reclaim most of the pool's collateral minus the 3% sink fee and burned tranche (core §9, T1).
- **Already-false claims can be launched:** `launchBond` does not check the claim. If it turns false during `FUNDING`, an underwriter can leave with `withdrawUnderwriting`, but only if that is mined before the launch. A sponsor who learns first, or who sees the withdrawal pending, can still launch, falsify through a burner and take the principal of everyone still in, even when it controls neither a secret nor the target. With a state-only verifier anyone can race it, but the sponsor picks the moment. The exit helps underwriters who watch the claim, and whoever leaves first leaves the loss to the others. `minUnderwritten` makes this race free for such a sponsor: set to the stake it targets, it lets the launch through while that stake is in and, once the stake has left, reverts it at the cost of gas.
- **A dust deposit can take the whole premium if the sponsor allows it:** the premium is a lump sum split over whatever was underwritten. `launchBond` takes `minUnderwritten` and reverts with `InsufficientUnderwriting` below it. With `0`, one base unit deposited just before the launch, or left behind by a large stake that withdrew just before it, captures the whole premium of an otherwise sponsor-only pool and, with or without a premium, up to one whole vault share of the sponsor's (see the coarse shares note). Set it to the total the premium is meant to buy.
- **`minUnderwritten` is only a floor:** the bond may launch with exactly that much, the sponsor's own stake counts towards it, and it cannot say "nobody but me". A sponsor that launches alone with a premium defends by underwriting too: 1 USD of its own leaves a one-unit depositor under one cent of a 5,000 USD premium, and filling `MAX_UNDERWRITER_ASSETS` shuts others out.
- **A stake's part of the premium is known only at launch:** count on no more than `premiumAssets * stake / MAX_UNDERWRITER_ASSETS`. Anyone, the sponsor included, can fill the cap just before the launch, and `underwrite` has no counterpart to `minUnderwritten`: 1,000 deposited alone against a 5,000 premium earned 71 after the sponsor filled a 70,000 cap itself.
- **Quote `minShares` for the smallest launch you accept:** it counts the shares of the whole deposit. Quoted for the total on display, a small withdrawal makes the launch revert (`SlippageExceeded`) although `minUnderwritten` is met. Quote it for `sponsorFirstLoss + minUnderwritten`; it is then a loose price bound if more is underwritten.
- **A stake is no commitment before the launch:** any underwriter, the sponsor in that role included, can show a large stake and withdraw it just ahead of `launchBond`. Repeated joining and leaving can make one launch after another fail, or keep the cap filled and others out, for gas and the temporary use of the capital. The sponsor's money stays locked meanwhile, which gives underwriters the better hand if they ask for a larger premium.
- **Funding period:** `FUNDING_DEADLINE` is at most `MAX_FUNDING_PERIOD = 180 days` after deployment. Without a launch the sponsor's first loss and premium stay locked until then. The cap says nothing about the time after a launch: the term, the unbonding period and any holdback come on top, without an exit.
- **A full vault blocks launch:** `launchBond` bonds 100% of deposits and reverts if the vault cannot take them all, until capacity frees up, underwriters leave or `FUNDING_DEADLINE` passes. Anyone can cause this by depositing into the pool or the vault, and can take a pool deposit back afterwards. Keep `MIN_FIRST_LOSS + MAX_UNDERWRITER_ASSETS` well below `VAULT.maxDeposit(REGISTRY)`; that check only holds for the moment it is made.
- **A deployed pool may still be unlaunchable:** the constructor rejects what `createBond` would refuse as far as it can see (tranche, unbonding and deposit bounds, an EIP-7702 delegated verifier), but `CLAIM_PARAMS_HASH` can hide `claimParams` above the 2,048-byte limit. Ask for the preimage before depositing.
- **Coarse shares:** the underwriters' part is rounded up to a whole vault share, then each claim is rounded down and the remainder stays in the pool for good. If one share is worth more than a stake, as after a donation to a (nearly) empty vault, an underwriter who is alone receives one whole share at the sponsor's expense, and beside other underwriters it may receive none. Check the vault's `totalSupply()` before depositing; the sponsor alone chooses `minShares`.
- **Vault-pause & transferability coupling:** `finalize()` pulls shares from `REGISTRY` and `claimUnderwriter`/`claimSponsor` push shares and `ASSET` directly; a paused, frozen, or reverting vault share token blocks exit/claims until it resumes (core T2/T10).
- **Permissionless exit liveness:** `initiateUnbond()` is callable by `SPONSOR` anytime in `BONDED`, or by **anyone** once `block.timestamp >= launchedAt + TERM_SECONDS` (`TERM_SECONDS <= MAX_TERM_SECONDS = 3650 days`). `finalize()` accepts both `BONDED` and `UNBONDING` pool states so externally settled or falsified bonds never strand funds.
- **Role isolation & pull payments:** `claimUnderwriter(to)` and `claimSponsor(to)` are separate `nonReentrant` CEI pull functions, so a sponsor who also underwrites claims both roles independently. If `totalUnderwritten == 0` at finalization, `sponsorPremiumRefund` returns `premiumAssets` to the sponsor.
- **Reading totals:** the sum of `Underwritten` events is not the current total. Subtract `UnderwritingWithdrawn`, or read `totalUnderwritten` and `underwrites`. `previewUnderwriterClaim` shows nothing during `FUNDING`.
- **Token hygiene:** exact balance-diff verification on `ASSET` transfers (`_safeTransferFromExact` / `_safeTransferExact`) and share pulls (`_pullSharesFromRegistry`). Fee-on-transfer and rebasing tokens are unsupported.
- **Static analysis:** 0 High, 0 Medium Slither findings under `FOUNDRY_PROFILE=extensions` with zero exclusions (remaining findings are Low/Info only; exact bytecode/LOC/coverage/Slither rows are tracked in `docs/audit-prep.md`).
