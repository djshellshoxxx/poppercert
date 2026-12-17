# Popper core: design and decisions (v0.1)

Status: **proposed, built under owner's standing "start working" instruction.** Owner may reverse any call in
"Decisions" before mainnet; nothing is deployed. Normative product intent: [`docs/SPEC.md`](../../SPEC.md). Where this
document and SPEC.md differ, this document wins and the difference is listed in "Deviations from SPEC".

## 1. Intent

Ship the immutable, zero-admin EVM core of Popperian Market Certification: a singleton `PopperRegistry` holding
Standing Falsification Bonds (ERC-4626 collateral, deterministic `IFalsifier` verifiers, commit-reveal slashing,
Survival Capital-Days metric, immutable fee sink), a Phase-1 set of dependency-free verifiers, a static zero-backend
client, and the tests and CI to defend it. Why: replace issuer-pays certification with capital at risk against open
adversaries; the owner earns passive immutable fees (10% of yield, 3% of slashes).

## 2. Goals, non-goals, anti-goals

Goals
- G1 No admin: no owner, proxy, pause, setter, allowlist, or oracle in core. Only `FEE_SINK` and the commit-deposit
  bounds are set (constructor immutables); every other parameter is a `constant`.
- G2 A valid falsification can never be blocked, censored, stolen, or delayed by the Claimant, a vault, the fee sink,
  a hunter, or an MEV searcher (assuming the verifier is sound and responsive).
- G3 Principal is never mis-accounted: per-bond share ledger, solvent against the vault share balance.
- G4 Fee skim can never take principal and can never re-charge yield already charged.
- G5 Smallest audited surface that still lets wrappers build co-underwriting, hunt pools, and trust gates.
- G6 Everything a client needs is readable by `eth_call` (no log scan required, no backend).

Non-goals (v1)
- Oracle/USD pricing, on-chain verifier or vault allowlists, governance, fee changes, bond migration.
- Per-staker accounting inside the core (see D1). Direct zk adapters (RISC Zero / SP1) and zkTLS adapters (Phase 2).
- Gas golfing beyond obvious wins. Cross-chain bonds.

Anti-goals (failure even if it "works")
- Any privileged path that lets a human override a falsification or pause a bond.
- A fee mechanic that a permissionless caller can inflate (see D4).
- Core logic that depends on a specific stablecoin, vault vendor, or off-chain service.
- Marketing/structuring the system as insurance, a mixer, or a gambling product (FATF/COSI, SPEC 5.8).

## 3. Constraints

- Solidity `0.8.28` pinned, `evm_version = shanghai` (portable across Base/Arbitrum; no transient storage, no MCOPY).
- Dependencies pinned: OpenZeppelin Contracts `5.6.1` (npm lockfile integrity), forge-std `v1.12.0` (vendored, test
  only). No other dependency in `src/`.
- Contract bytecode < 24,576 bytes (EIP-170). Target < 20 KB.
- Every external call out of the registry is classified (section 6) and bounded.
- The brief was truncated in section 7 (cold-start); nothing in this design depends on it.

## 4. Approaches considered (key forks)

### 4a. Who owns the collateral inside a bond

| Option | Description | Trade-off |
|---|---|---|
| **A. Single claimant per bond (chosen)** | One claimant owns 100% of bond shares; co-underwriting is a wrapper contract that *is* the claimant | Smallest immutable surface; wrapper bugs cannot touch core; direct staker exit semantics live in wrappers |
| B. Pooled "units" inside the bond | Anyone `topUp`s and gets units; pro-rata exit and yield | Spec-literal, but needs unit math, per-holder principal, yield-dilution ordering rules, a multi-claim exit; every extra line is forever |
| C. Per-staker independent sub-bonds | Each stake is its own bond sharing a claim | Fragments Survival score and hunter targeting; defeats "bond depth" |

Chosen A. Mid-life `harvestYield` *is* in core (a wrapper cannot add it later). Underwriter pools hold the claimant
role and pay premiums out of harvested yield. Reversible before mainnet.

### 4b. Custody: singleton vs EIP-1167 per-bond escrow (SPEC 5.7 asked for this evaluation)

The registry holds **ERC-4626 share tokens**, never the underlying stablecoin (the underlying is only in the registry
for the length of one `createBond`/`topUp` call, then moves into the vault). A token-layer freeze of the registry (e.g.
USDC blacklist) therefore cannot strand existing bonds; at worst it blocks new deposits in that asset. Per-bond clones
would cost ~40-100k extra gas per bond, add a factory (more bytecode to trust), and protect nothing the share-token
model does not already protect. **Chosen: singleton.** Residual risk: a vault *share* token that itself supports
freezing the registry (documented; client tiers vaults; claimants should avoid such vaults).

### 4c. Payout model

| Option | Trade-off |
|---|---|
| Push shares to hunter/claimant/sink in the same tx | Simple, but any blacklisting/reverting recipient or hostile vault can block falsification or settlement |
| **Credit ledger + pull withdraw (chosen)** | Falsification and settlement perform **no token transfer and no vault call**; they only write ledger numbers. Recipients pull with `withdrawShares(vault, to, amount)` |

This makes G2 structural: the falsification path is verifier staticcall plus integer arithmetic.

## 5. Decisions (D) and deviations from SPEC (V)

| # | Decision | Why |
|---|---|---|
| D1 | Single-claimant core; wrappers co-underwrite (4a) | G5. **V1:** SPEC 3.1/3.3 list co-underwrite as a core transition. `topUp` is open to anyone but the stake belongs to the claimant |
| D2 | `CHALLENGED` is not a stored state. Stored states: `NONE, ACTIVE, UNBONDING, FALSIFIED, WITHDRAWN`. `isChallenged(id)` is derived from `challengeDeadline` | A stored exclusive state is pin-able by spam (SPEC 5.1 griefing). Concurrent commits are independent. **V2** |
| D3 | **First valid reveal wins** (not first-commit order). A fake or squatted commit cannot block anyone because nothing waits on other commits | SPEC's goal (no fake-first blocking) is met more simply. Hunter address is bound into the commitment, so a copied proof is worthless to a thief. **V3** |
| D4 | **High-water-mark yield accounting.** Each bond stores `baselineAssets`. Skim charges 10% of `max(0, currentAssets - baselineAssets)` then sets `baselineAssets` to the post-fee value | **V4 (critical):** SPEC 4.4 as written ("leave principalAssets untouched") makes the already-charged yield count again on the next skim; because `skimYield` is permissionless, anyone could call it N times and move ~100% of yield to `FEE_SINK`. Baseline fixes this. Drawdown pays no fee; recovery to the old mark pays none (standard HWM) |
| D5 | Fee shares computed with `convertToShares` (floor), not `previewWithdraw` | **V5:** `previewWithdraw` rounds *up*, contradicting SPEC's own "round down to protect principal". Floor takes slightly less fee, never more |
| D6 | Commit deposit is **native ETH** (`msg.value`), `commitDepositWei` chosen by claimant at creation within immutable `[MIN,MAX]` bounds | **V6:** SPEC's "0.5% of principal capped at USD $500-$2,000" needs a price oracle. No oracle allowed (G1). Claimant sizes it; clients display it |
| D7 | Commit maturity and reveal window are **seconds**, not blocks: 10 min and 24 h | **V7:** `block.number` on Arbitrum is an L1 estimate; timestamps are portable |
| D8 | Commitment = `keccak256(abi.encode(DOMAIN, chainid, registry, bondId, hunter, keccak256(proof), salt))` | Domain-separation vs SPEC's bare `encodePacked`; stops cross-chain/cross-deployment replay. Stored under key `(hunter, commitHash)` so no one can squat another hunter's hash. **V8** |
| D9 | Invalid reveal **reverts** (state unchanged, deposit untouched); an unrevealed commit is forfeited after its window by anyone via `resolveCommit` | No try/catch OOG ambiguity; retries inside the window are harmless; forfeiture economics identical. **V9** |
| D10 | Forfeited deposit: 50% credited to the bond's claimant, 50% to `FEE_SINK` | SPEC says "split between Claimant and FEE_SINK" |
| D11 | Falsification payout: `fee = floor(S*300/1e4)`, `tranche = floor(S*trancheBps/1e4)`, hunter = remainder (rounding favours hunter). All shares incl. unharvested yield. No 10% yield skim on a slash | SPEC 4.1 |
| D12 | Tranche recipient: address chosen at creation; `address(0)` means burn (credited to `0x...dEaD`, unwithdrawable). `trancheBps <= 1500` | SPEC 5.2 |
| D13 | Verifier call: assembly `staticcall`, strict ABI (returndata must be exactly 32 bytes, value 0 or 1), no returndata copy beyond that, revert on any failure. Verifier `extcodehash` recorded at creation and re-checked at reveal | Returndata bombs; metamorphic verifier swap; SPEC 5.3 fingerprinting |
| D14 | Vault view calls inside `settle` are gas-capped (500k) and failure-tolerant (fee skipped, withdrawal never blocked). Explicit `skimYield`/`harvestYield`/`topUp` revert on vault failure | A hostile vault must never trap the claimant's principal; fee-dodge via a custom vault is possible regardless (see threats T9) |
| D15 | `initiateUnbond` is irreversible; no cancel. Min 14 d, max 365 d, chosen at creation | SPEC 3.3; cancel would let a claimant probe-and-return |
| D16 | Withdrawal holdback: `settle` requires `now >= unbondReadyAt` **and** `now >= holdUntil`, where `holdUntil` is the latest reveal deadline of any commit made while UNBONDING and before `unbondReadyAt`. Commits made at/after `unbondReadyAt` do not extend it | Honours "slashable until last second" while capping spam-pinning at one reveal window |
| D17 | SCD unit = *principal asset-units x seconds*, accrued only while ACTIVE, on nominal `principalAssets` | No oracle. Client normalises; live slashable value is a separate view so drawdown is visible |
| D18 | No claimant transfer, no bond transfer, no cancel, no migration | Minimal surface. Wrappers hold the claimant role |
| D19 | ReentrancyGuard (OZ storage variant) on every state-changing function that touches a token/vault/ETH | Portable; vault and asset are attacker-chosen |
| D20 | Bond creation records `specHash` (hash of the human-readable claim text) and emits `uri` in the event; `claimParams` (<= 2048 B) is stored on-chain | G6 (callable without log scans) |

## 6. State machine and external-call classes

```
createBond --> ACTIVE --topUp/skim/harvest/commit--> ACTIVE
ACTIVE --initiateUnbond--> UNBONDING (scd frozen)
ACTIVE|UNBONDING --revealAndFalsify (valid)--> FALSIFIED (terminal)
UNBONDING --settle (>= unbondReadyAt, >= holdUntil)--> WITHDRAWN (terminal)
```

`isChallenged(id)` = `now <= challengeDeadline(id)` (informational; inclusive, since the last second of the reveal window is still a valid reveal). After a terminal state nothing changes except
ledger withdrawals and `resolveCommit`.

External calls:
1. Verifier `staticcall` (reveal only): cannot mutate state; strict decode; no state written before it returns.
2. Vault/asset calls in `createBond`, `topUp`, `skimYield`, `harvestYield`, `settle` (views only in settle).
   All behind `nonReentrant`, effects before interactions where an interaction follows.
3. Pull withdrawals: `withdrawShares`, `withdrawEth`, `sweepFees`.
4. **No external call at all** in `commitChallenge`, `revealAndFalsify` (beyond 1), `initiateUnbond`, `resolveCommit`.

## 7. Accounting (normative)

Per bond: `shares` (vault shares held for this bond), `principalAssets` (sum of deposited assets), `baselineAssets`
(fee high-water mark, asset units), `scdAccum` (asset-seconds), plus timestamps.

- **Deposit** (create/topUp), `a` assets: pull `a` of `vault.asset()` (balance-diff must equal `a`, else revert: no
  fee-on-transfer assets), approve vault exactly `a`, `vault.deposit(a, this)`, `received = balance diff of vault
  shares`, require `received >= minShares && received > 0`, clear approval. `shares += received; principalAssets += a;
  baselineAssets += vault.convertToAssets(received)`.
- **Skim**: `cur = convertToAssets(shares)`. If `cur > baselineAssets`: `y = cur - baselineAssets`;
  `feeAssets = y * 1000 / 10000`; `feeShares = convertToShares(feeAssets)`; if `0 < feeShares < shares`:
  `shares -= feeShares; shareCredits[vault][FEE_SINK] += feeShares; baselineAssets = convertToAssets(shares)`.
  Skim runs *before* any principal change so yield earned earlier is charged on the old position.
- **Harvest** (claimant, ACTIVE): skim, then `reserved = vault.previewWithdraw(principalAssets)`; if
  `shares > reserved`: `h = shares - reserved`; `shares = reserved`; credit `h` to claimant;
  `baselineAssets -= min(baselineAssets, convertToAssets(h))`.
- **Settle**: tolerant final skim, then `shareCredits[vault][claimant] += shares; shares = 0`; state WITHDRAWN.
- **Falsify**: no vault call. See D11.
- **Solvency invariant** (per vault token `V`): `V.balanceOf(registry) >= sum(bond.shares for bonds on V) +
  sum(shareCredits[V][*])`. Strictly `>=` because direct donations are possible and ignored.
- **Fee invariant**: cumulative fee shares of a bond <= 10% of the maximum asset value ever above principal-plus-
  deposits (HWM), plus rounding dust of one share unit per skim.

## 8. Commit-reveal (normative)

`commitChallenge(bondId, commitHash)` payable: bond ACTIVE or UNBONDING; `msg.value == bond.commitDepositWei`; key
`k = keccak256(abi.encode(msg.sender, commitHash))` must be unused; store `(committedAt, deposit, bondId)`; set
`challengeDeadline = max(challengeDeadline, now + MATURITY + REVEAL_WINDOW)`; if UNBONDING and `now < unbondReadyAt`
also `holdUntil = max(holdUntil, same)`.

`revealAndFalsify(bondId, proof, salt)`: bond slashable (ACTIVE|UNBONDING); recompute commitHash with `msg.sender`;
commit exists for `(msg.sender, hash)` and was made for `bondId`; `now >= committedAt + MATURITY`;
`now <= committedAt + MATURITY + REVEAL_WINDOW`; verifier codehash unchanged; verifier says true (else revert).
Effects: state FALSIFIED; ledger payouts (D11); delete commit; credit deposit refund to hunter in `ethCredits`.

`resolveCommit(bondId, hunter, commitHash)` (anyone; credits only, no external call). Let `deadline = committedAt +
MATURITY + REVEAL_WINDOW`. The commit must exist. Then:
1. If the bond closed (FALSIFIED or WITHDRAWN) with `closedAt <= deadline`: the hunter lost a race or the bond ended
   inside their window, which is not their fault: credit the full deposit back to `hunter`.
2. Else if `now > deadline`: the bond was alive for the whole window and the hunter never revealed: forfeit per D10.
3. Else revert `CommitStillLive`.
The commit record is deleted in every successful case.

## 9. Phase-1 verifiers (this repo)

All stateless, no admin, no external calls except `ecrecover` precompile.

| Verifier | claimParams | proof | Falsified iff |
|---|---|---|---|
| `CanaryPreimageFalsifier` | `abi.encode(bytes32 canaryHash)` | `abi.encode(bytes preimage)` | `keccak256(preimage) == canaryHash` |
| `KeyCompromiseFalsifier` | `abi.encode(address key, bytes32 tag)` | `abi.encode(bytes sig)` | `sig` is a valid low-s signature by `key` over `keccak256("POPPER/KeyCompromise/v1", key, tag)` (the claimant publishes the tag and promises the key never signs it) |
| `SignedReleaseFalsifier` | `abi.encode(address releaseKey, bytes32 manifestRoot)` | `abi.encode(name, version, signedHash, sig, expectedHash, bytes32[] merkleProof)` | `releaseKey` signed `(name,version,signedHash)`, `leaf(name,version,expectedHash)` is in `manifestRoot`, and `signedHash != expectedHash` |
| `OnChainInvariantFalsifier` | `abi.encode(address target, bytes callData, uint8 op, uint256 bound)` | empty (any) | the gas-capped `staticcall(target, callData)` returns a uint256 `v` with `!(v op bound)`; reverting or malformed returns count as *not falsified* |

zkVM adapters (RISC Zero / SP1) are a separate later milestone; the interface slot exists.

## 10. Client (static, zero backend)

Vanilla ES modules, no build step, no third-party runtime dependency: hand-rolled ABI encode/decode for the registry's
view functions, user-supplied RPC URL(s), localStorage only. Views: bond list, bond detail (state, depth, SCD, days
unbroken, verifier tier + codehash, vault tier, hunter deposit, tranche), deep link per bond for badges. Verifier and
vault tiering is a **client-side data file** of known codehashes, loud red warning otherwise (SPEC 5.3).

## 11. Test plan

Unit (every function, every revert), fuzz (accounting math, commit hash binding), stateful invariants (solvency, fee
HWM, terminal-state finality, SCD monotonic), adversarial mocks (reentrant vault, reverting vault, gas-burning vault,
returndata-bomb verifier, fee-on-transfer asset, share-inflating vault, true-for-claimant-only verifier), fork-style
simulation of share-price drawdown. CI: build, test, fmt check, size check, slither-free static review, gas report.

## 12. Open items for the owner

1. Truncated SPEC section 7: send the rest if the launch wedge should drive the first verifier.
2. `FEE_SINK` address and deployment chain(s); commit-deposit bounds per chain.
3. Counsel review before routing fees to a personal off-ramp (SPEC 5.8). Not an engineering decision.
4. Confirm D1 (single-claimant core) or ask for the pooled-units variant.
5. Independent human audit before holding real value. This repo's reviews are AI-assisted, not an audit.
