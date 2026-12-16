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
| D10 | Forfeited (never-revealed) commit deposit is **burned** (credited to `0x...dEaD`). It is refunded instead if the bond closed inside the hunter's window or its verifier code changed | **V10:** SPEC splits it between claimant and `FEE_SINK`. Review (CR/H1) showed any recipient creates a honeypot/farming motive: a claimant could pre-commit with a burner, or run a decoy bond that is cheap to defeat but lures commits, and collect forfeits. Burn removes the motive; the hunter's cost of a failed reveal is unchanged |
| D11 | Falsification payout: `fee = floor(S*300/1e4)`, `tranche = floor(S*trancheBps/1e4)`, hunter = remainder (rounding favours hunter). All shares incl. unharvested yield. No 10% yield skim on a slash | SPEC 4.1 |
| D12 | Tranche is **burn-only**: `trancheBps <= 1500`, credited to `0x...dEaD`. No recipient field | **V11:** SPEC 5.2 allows a victim/charity recipient. Review (ZA-1) showed a claimant-chosen recipient is a self-slash laundering channel: claimant slashes themselves via a burner, the "tranche" routes to a friendly address, so the claim signals credibility for ~3% (the sink fee). Burn is the only recipient that cannot be the claimant. Victim compensation belongs to wrapper contracts |
| D13 | Verifier call: assembly `staticcall`, strict ABI (returndata must be exactly 32 bytes, value 0 or 1), no returndata copy beyond that, revert on any failure. Verifier `extcodehash` recorded at creation and re-checked at `commitChallenge`, `revealAndFalsify` and `resolveCommit` (a changed hash refunds the hunter). Code starting `0xef0100` (EIP-7702 delegation designator) is rejected at creation. The call is gas-capped at `VERIFIER_GAS` = 300k and requires `gasleft() >= cap*64/63 + margin` or reverts `InsufficientGas`, so a hunter can never starve a verifier into a false negative, and a verifier that reverts is by definition "not falsified" | Returndata bombs; metamorphic verifier swap; EIP-7702 mutable code; gas-starvation of the verifier; SPEC 5.3 fingerprinting. Clients lint verifiers by `eth_call` with `from = verifier` to catch caller-dependent logic |
| D14 | Vault view calls are gas-capped (500k) through one assembly helper that also enforces the 63/64 gas floor (revert `InsufficientGas`; a caller cannot force the tolerant path by under-supplying gas). Inside `settle` a vault failure skips the fee and never blocks withdrawal. Explicit `skimYield`/`harvestYield`/`topUp` revert on vault failure | A hostile vault must never trap the claimant's principal; fee-dodge via a custom vault is possible regardless (see threats T9) |
| D15 | `initiateUnbond` is irreversible; no cancel. Min 14 d, max 365 d, chosen at creation | SPEC 3.3; cancel would let a claimant probe-and-return |
| D16 | Withdrawal holdback: `settle` requires `now > unbondReadyAt` **and** `now > holdUntil`, where `holdUntil` is the latest reveal deadline of any commit made while UNBONDING and before `unbondReadyAt`. Commits made at/after `unbondReadyAt` do not extend it | Honours "slashable until last second" while capping spam-pinning at one reveal window. **Boundary (CR-5):** reveal is valid through `committedAt + MATURITY + REVEAL_WINDOW` *inclusive*, so `settle` requires `now > unbondReadyAt` and `now > holdUntil` (strict) |
| D17 | SCD unit = *principal asset-units x seconds*, accrued only while ACTIVE, on `principalAssets` (the realised value at deposit, D22). **Normative rule:** every state or principal change first accrues `scdAccum += principalAssets * (now - scdCheckpoint)` and resets the checkpoint; the value freezes at `initiateUnbond` and at falsification. SCD is unit-bearing and unpriced: values on different assets are not comparable | No oracle. Client normalises per asset and shows `(asset, vault, verifier, SCD)` together; live slashable value is a separate view so drawdown is visible (ZA-4) |
| D18 | No claimant transfer, no bond transfer, no cancel, no migration | Minimal surface. Wrappers hold the claimant role |
| D19 | ReentrancyGuard (OZ storage variant) on every state-changing function that touches a token/vault/ETH | Portable; vault and asset are attacker-chosen |
| D20 | Bond creation records `specHash` (hash of the human-readable claim text) and emits `uri` in the event; `claimParams` (<= 2048 B) is stored on-chain | G6 (callable without log scans) |
| D21 | **Rate-capped skim** (V12). Recognised yield per call is `min(cur - base, base * 10000bps * min(now - lastSkimAt, MAX_SKIM_ELAPSED) / (BPS*YEAR))`; the mark moves to `base + y - fee`, so excess carries over. `harvestYield` takes only *recognised* yield `baseline - principal` (post-fee), bounded by shares above `previewWithdraw(principal)`. All stored amounts are `<= uint128` | A vault with a manipulable `convertToAssets` (donation, flash loan, rebasing) must not let a permissionless caller take fees on a transient spike (ACC-2) or let the claimant harvest a spike and hollow out the bond (H7). Genuine yield above 100 %/yr is charged over subsequent time; any excess uncharged at `settle` is forgone. `MAX_SKIM_ELAPSED = 90 days` clamps the idle time that can bank an allowance, so a vault that spoofs a spike after a long quiet period can cost the claimant at most `10% * 100%/yr * 90/365 ~= 2.47 %` of the mark in one call (no unbounded idle accrual) Goal G4 is thereby limited to vaults with a manipulation-resistant `convertToAssets` |
| D22 | **Principal at realised value** (V13). A deposit must be worth at least `assets - 1% - 1 wei` per `convertToAssets(received)`; principal, baseline and SCD are booked at that value, not at the claimed `assets`. `vault.asset()` is pinned at creation and re-checked on every `topUp`; `deposit()`'s return value must equal the measured share delta; `withdrawShares` requires the registry's balance to fall by exactly `amount` | A deposit-fee vault could otherwise inflate principal/SCD; a lying vault could desynchronise ledger and balance (ACC-6, H8, ZA-3). Do NOT use `max(baseline, principal)`: that opens a fee dodge |

## 6. State machine and external-call classes

```
createBond --> ACTIVE --topUp/skim/harvest/commit--> ACTIVE
ACTIVE --initiateUnbond--> UNBONDING (scd frozen)
ACTIVE|UNBONDING --revealAndFalsify (valid)--> FALSIFIED (terminal)
UNBONDING --settle (> unbondReadyAt, > holdUntil)--> WITHDRAWN (terminal)
```

`isChallenged(id)` = `now <= challengeDeadline(id)` (informational). A reveal is valid through the deadline inclusive, so the flag and `revealAndFalsify` agree on every second. After a terminal state nothing changes except
ledger withdrawals and `resolveCommit`.

External calls:
1. Verifier `staticcall` (reveal only): cannot mutate state; strict decode; no state written before it returns.
2. Vault/asset calls in `createBond`, `topUp`, `skimYield`, `harvestYield`, `settle` (views only in settle).
   All behind `nonReentrant`, effects before interactions where an interaction follows.
3. Pull withdrawals: `withdrawShares`, `withdrawEth`, `sweepFees`. (There is no `sweepEth`: `FEE_SINK` only accrues an
   ETH credit when it acts as a hunter, and then pulls it with `withdrawEth` like anyone else.)
4. **No external call at all** in `commitChallenge`, `revealAndFalsify` (beyond 1), `initiateUnbond`, `resolveCommit`
   (`extcodehash` reads only).
5. Every state-changing function is `nonReentrant`. Views are not guarded (read-only reentrancy: integrators must not
   read registry views from inside a vault/asset callback they trigger).

## 7. Accounting (normative)

Per bond: `shares` (vault shares held for this bond), `principalAssets` (sum of realised deposit values),
`baselineAssets` (fee high-water mark, asset units), `lastSkimAt`, `scdAccum` (asset-seconds), plus timestamps. Every
stored amount is `<= MAX_AMOUNT = 2^128-1` (reverts `AmountTooLarge`), so no product below can overflow.

- **Deposit** (create/topUp), `a` assets: require `vault.asset() == bond.asset`; pull `a` (balance-diff must equal `a`:
  no fee-on-transfer assets); approve vault exactly `a`; `minted = vault.deposit(a, this)`; `received` = measured
  share delta; require `minted == received`, `received > 0`, `received >= minShares`; clear approval;
  `v = convertToAssets(received)`; require `v + a/100 + 1 >= a`; `shares += received; principalAssets += v;
  baselineAssets += v`. Skim runs *before* any deposit and SCD accrues before it (so new principal neither earns nor
  owes anything for the past).
- **Skim** (D21): `cur = convertToAssets(shares)`. If `cur > base`: `y = min(cur - base, base * 10000 * min(now -
  lastSkimAt, 90d) / (10000 * 365d))`; `feeAssets = y * 1000 / 10000`; `feeShares = convertToShares(feeAssets)`; if
  `0 < feeShares < shares`: `shares -= feeShares; shareCredits[vault][FEE_SINK] += feeShares; baselineAssets = base + y
  - feeAssets; lastSkimAt = now`. `now - lastSkimAt` is clamped to `MAX_SKIM_ELAPSED` (90 days) before the cap is
  computed. A view failure returns false and changes nothing. `lastSkimAt` only moves when a fee is actually
  charged, so allowance keeps accruing while there is no yield, up to the 90 day clamp.
- **Harvest** (claimant, ACTIVE): skim; `recognised = baseline - principal` (must be > 0); `reserved =
  previewWithdraw(principal)` (must be < shares); `h = min(convertToShares(recognised), shares - reserved)`;
  `shares -= h; baseline -= min(baseline, convertToAssets(h))`; credit `h` to claimant. Unrecognised excess stays in
  the bond and still owes its fee.
- **Settle**: tolerant final skim, then `shareCredits[vault][claimant] += shares; shares = 0`; state WITHDRAWN.
- **Falsify**: no vault call. See D11.
- **Solvency invariants.** Per share token `V`: `V.balanceOf(registry) >= sum(bond.shares on V) +
  sum(shareCredits[V][*])` (`>=` because direct donations are possible and ignored). ETH: `address(this).balance >=
  sum(live commit deposits) + sum(ethCredits[*])`; the burn address's credit is never withdrawn, so equality holds
  up to donations.
- **Fee property (per call, not cumulative).** A single skim charges `<= 10% * min(cur - base, cap)` of value above the
  mark and never moves the mark down; calling it again immediately charges nothing. The cumulative fee on a bond is
  therefore `<= 10%` of the yield the mark has recognised, plus floor-rounding dust, and `>=` that minus the
  deferred (capped) remainder. SPEC 4.4's "never charge principal" holds because the mark starts at principal and
  only yield above it is charged.

## 8. Commit-reveal (normative)

`commitChallenge(bondId, commitHash)` payable: bond ACTIVE or UNBONDING; `msg.value == bond.commitDepositWei`; key
`k = keccak256(abi.encode(msg.sender, commitHash))` must be unused; store `(committedAt, deposit, bondId)`; set
`challengeDeadline = max(challengeDeadline, now + MATURITY + REVEAL_WINDOW)`; if UNBONDING and `now < unbondReadyAt`
also `holdUntil = max(holdUntil, same)`.

`revealAndFalsify(bondId, proof, salt)`: bond slashable (ACTIVE|UNBONDING); recompute commitHash with `msg.sender`;
commit exists for `(msg.sender, hash)` and was made for `bondId`; `now >= committedAt + MATURITY`;
`now <= committedAt + MATURITY + REVEAL_WINDOW`; verifier codehash unchanged; verifier says true (else revert).
Effects: state FALSIFIED; ledger payouts (D11); delete commit; credit deposit refund to hunter in `ethCredits`.
The verifier call needs `gasleft() >= 300k*64/63 + 10k` or reverts `InsufficientGas`; supply >= 400k gas to reveal.
`commitChallenge` also requires the verifier's current `extcodehash` to equal the pinned one.

`resolveCommit(bondId, hunter, commitHash)` (anyone; credits only, no external call). Let `deadline = committedAt +
MATURITY + REVEAL_WINDOW`. The commit must exist. Then:
1. If the bond closed (FALSIFIED or WITHDRAWN) with `closedAt <= deadline`, or the verifier's `extcodehash` no longer
   equals the pinned value: the hunter lost a race, the bond ended inside their window, or the verifier broke. None of
   it is their fault: credit the full deposit back to `hunter`.
2. Else if `now > deadline`: the bond was alive for the whole window and the hunter never revealed: burn the deposit
   per D10.
3. Else revert `CommitStillLive`.
The commit record is deleted in every successful case.

## 9. Phase-1 verifiers (this repo)

All stateless, no admin, no external call except the `ecrecover` precompile (and, for the invariant verifier, one
gas-capped `staticcall`). Every verifier must fit in `VERIFIER_GAS` = 300k.

**Launch wedge:** Canary, KeyCompromise and SignedRelease. They are *insider-provable* (only the key or preimage holder
can produce the proof), so SPEC 5.2's "slashing yourself is negative-EV" does **not** hold for them: a claimant can
self-slash through a burner at the cost of the 3% sink fee plus the 15%-capped burn (D12). Their value is as a
*commitment device with a public cost*, not a market-priced security guarantee, and clients must say so (tiers file,
`insiderProvable: true`). `OnChainInvariantFalsifier` is a **current-block spot predicate**: it is flash-loan and
donation manipulable and cannot prove anything about history; it is flagged `flipContestable` in the tiers file and
must be pointed only at targets whose reported value cannot be moved inside one transaction. Historical proofs and
zk/AI verifiers are cut from phase 1 (**V14**) and left to later verifier contracts using the same interface.

Normative encodings (everything else reverts, which the core reads as *not falsified*):

| Verifier | claimParams (fixed length) | proof | Falsified iff |
|---|---|---|---|
| `CanaryPreimageFalsifier` | `abi.encode(bytes32 canaryHash)` (32 B) | raw preimage bytes, length 1..1024 | `keccak256(preimage) == canaryHash` |
| `KeyCompromiseFalsifier` | `abi.encode(address key, bytes32 tag)` (64 B), `key != 0` | 65-byte signature `r,s,v` | `ecrecover(digest, v, r, s) == key` with `v in {27,28}`, `s <= secp256k1n/2` (low-s), recovered address non-zero, `digest = keccak256(abi.encode("POPPER/KeyCompromise/v1", key, tag))` (deliberately chain-independent: a key compromise is universal, so one signature falsifies the claim on every chain) |
| `SignedReleaseFalsifier` | `abi.encode(address releaseKey, bytes32 manifestRoot)` (64 B), `releaseKey != 0` | `abi.encode(bytes32 nameHash, bytes32 versionHash, bytes32 signedHash, bytes32 expectedHash, bytes sig, bytes32[] merkleProof)`, `merkleProof.length <= 32` | `releaseKey` signed (low-s, 65 B) `keccak256(abi.encode("POPPER/Release/v1", nameHash, versionHash, signedHash))`; `leaf = keccak256(0x00 ++ abi.encode(nameHash, versionHash, expectedHash))` verifies against `manifestRoot` with nodes `keccak256(0x01 ++ left ++ right)`; and `signedHash != expectedHash` |
| `OnChainInvariantFalsifier` | `abi.encode(address target, bytes32 targetCodehash, bytes callData, uint8 op, uint256 bound)`; `op` in 0..5 (`< <= > >= == !=`); `target.codehash == targetCodehash` | ignored | the gas-capped `staticcall(target, callData)` returns exactly 32 bytes `v` and `!(v op bound)`; revert or malformed return is *not falsified*; hash of the encoded params must match `claimParams` (no re-encoding ambiguity) |

Required negative-vector tests per verifier: empty proof, truncated/oversized proof, trailing bytes, `v` outside
{27,28}, high-s, zero signer, zero key, wrong length claimParams, Merkle proof of length 33, leaf/node domain
confusion, preimage length 0 and > 1024, `op` outside 0..5, target codehash mismatch, reverting target, returndata
bomb target, non-32-byte return.

## 10. Client (static, zero backend)

Vanilla ES modules, no build step, no third-party runtime dependency: hand-rolled ABI encode/decode for the registry's
view functions, user-supplied RPC URL(s), localStorage only. Views: bond list, bond detail (state, depth, SCD, days
unbroken, verifier tier + codehash, vault tier, hunter deposit, tranche), deep link per bond for badges. Verifier and
vault tiering is a **client-side data file** of known codehashes, loud red warning otherwise (SPEC 5.3). The tiers
file is *non-authoritative* (it can be wrong or stale): the client shows the on-chain verifier address and codehash
beside any tier label and decodes `claimParams` for Tier-1 verifiers so a user can see what is actually claimed.
Anti-spoofing (ZA-9): require at least two RPC endpoints, display block number and age, go red on disagreement; no
`specHash` grouping; follow-lists are local; `uri` is displayed inert (never fetched, never rendered as HTML); a bond
badge links to the local client, never a hosted one. Insider-provable and flip-contestable verifiers carry a visible
warning (section 9).

## 11. Test plan

- Unit: every function and every revert; boundary timing (reveal at `committedAt + MATURITY` and at the deadline,
  settle at `unbondReadyAt`, `unbondReadyAt + 1`, `holdUntil`, `holdUntil + 1`); verifier negative-vector matrix.
- Fuzz: accounting math (skim/harvest/deposit with random yield, drawdown and time), commit-hash binding.
- Stateful invariants: share solvency per token; ETH-ledger solvency; per-call fee property; SCD ghost bound
  (`scd(t) <= sum principal_i * dt_i`, frozen after unbond/falsify); terminal-state finality; claimant can always
  settle (liveness) against a hostile vault.
- Adversarial mocks: reentrant vault/asset, spoof-then-revert vault, gas-burn vault, returndata-bomb vault and
  verifier, fee-on-transfer asset, deposit-fee vault, rebasing and taxed share tokens, share-inflating vault, `deposit`
  lying about its return, caller-dependent verifier, standing-commit claimant vs hunter race.
- Simulation: share-price drawdown and donation spikes against the rate cap.
- CI: build, test, fmt check, size check (24,576 B), gas report. Static analysis is run where available and its output
  is reviewed by hand; this repo makes no "tool-clean" claim. GitHub Actions are pinned by tag today; commit-SHA pins
  are to be added where the SHAs can be fetched (ZA-10).

## 11b. Release gates (ZA-6)

Nothing is deployable with real value until: two independent human audits of the final bytecode; at least 10^6
invariant runs per property on the final revision; a public testnet bounty; a reproducible build (pinned compiler,
`bytecode_hash = none`, verifiable on an explorer); and a dogfood bond whose claim is the registry's own solvency.
Three constants/parameters must be *decided with evidence before deploy* because they cannot change afterwards:
`REVEAL_WINDOW` against the target chain's forced-inclusion delay (rule: `>= F + COMMIT_MATURITY + margin`; OP Stack
about 12 h and Arbitrum up to about 24 h per documentation summaries to be re-verified against the live contracts, so
24 h is about 2x slack on OP Stack and thin on Arbitrum; per-chain bytecode may differ by this one constant; a claimant-
chosen window is rejected); `VERIFIER_GAS` headroom (measure the intended phase-2 verifier on the target chain; if less
than about 20% headroom under 300k, raise before deploy, knowing a higher cap raises the minimum gas a revealing hunter
must supply); and `FEE_SINK` as a plain address or a splitter (a splitter must accept both share pushes and ETH, since
the sink cannot be changed; counsel item). Research basis: `docs/research/implications.md` A7, A8, A9.
**Unfixable after deploy** (so reviewed hardest): fee constants, `FEE_SINK`, deposit bounds, the commit-reveal timing,
the accounting rules in section 7, and anything in a verifier. There is deliberately no on-chain TVL cap. Sweep
functions are covered by a deploy-script dry run, and sanctions screening of `FEE_SINK` is a counsel item (section 12).

## 11c. Known residual risks (documented, not fixed in code)

- **Sequencer liveness (CR-6):** on an L2 a halted or censoring sequencer can run out a hunter's reveal window.
  `REVEAL_WINDOW` is deliberately not raised further because it pins stakers; hunters should reveal early.
- **G2 reworded (H2/ZA-3, A5):** a valid falsification cannot be blocked, stolen or delayed by Popper participants or
  contract logic; inclusion depends on the host chain's liveness and, on a rollup, its sequencer. It is *ledger-final*:
  the realisable value of the shares credited to the hunter depends on the vault's share-token transferability and share
  price at withdrawal.
- **Ordering-authority proof theft (A5 i, untested):** whoever orders transactions sees a reveal in plaintext, can commit
  with their own address, delay the hunter's reveal past the 10-minute maturity, and reveal first (D3). Commit-reveal
  stops copying by mempool observers, not by the ordering authority. A longer window does not help.
- **Commit delayed past `unbondReadyAt` (A5 ii):** gets no holdback (D16); `settle` can run and the late commit refunds.
  Client rule: commit at least the forced-inclusion delay plus margin before `unbondReadyAt`.
- **Forced L1 reveal leaks the proof (A5 iii):** forced inclusion is safe for a *commit* (only a hash is exposed) and
  unsafe for a *reveal* (the proof is public calldata for the whole delay).
- **Reveal races (A5 iv), free option (A5 v), visible commits (A5 vi):** races between independent hunters are decided
  by ordering authority and priority fee; a committed hunter holds a free option to reveal, so the commit deposit is an
  option premium (D6); a visible commit tells a withholder that someone holds a proof. Contract-wallet sender aliasing
  on forced paths is **unverified**.
- **Attention starvation and the price of silence (A3, A4):** see `docs/threat-model.md` section 4. Survival capital-
  seconds measure time at risk, not diligence; a slash payout is the price of silence, not a measure of protection.
- **Unharvested yield (CR-7):** only recognised yield is harvestable; the rest is part of the slashable shares.
- **Insider-provable claims and flip contests (ZA-1/P1V-2/3):** see section 9. A claim's credibility is the public cost
  of failing it, not the absence of a possible self-slash.
- **Vault trust:** the vault is the claimant's choice and is a full trust assumption for value; the core bounds what a
  hostile vault can do (gas, returndata, reentrancy, solvency accounting, withdrawal liveness) but cannot make its
  shares worth anything.

## 12. Open items for the owner

1. Truncated SPEC section 7: send the rest if the launch wedge should drive the first verifier.
2. **Q1 target chain(s)** and whether the bytecode is identical across chains. This fixes `REVEAL_WINDOW` (section 11b)
   and the commit-deposit bounds per chain.
3. **Q2 phase-2 scope:** must on-chain proof verifiers (Groth16, RISC Zero) run under the current core? If yes, measure
   `VERIFIER_GAS` headroom before deploy; if no, say openly that phase 2 would be a new registry (which resets SCD).
4. **Q3 `FEE_SINK`:** plain address or splitter; counsel review before routing fees to a personal off-ramp (SPEC 5.8).
   Not an engineering decision.
5. **Q4 launch wedge framing:** Canary, KeyCompromise and SignedRelease are insider-provable (section 9). Do you accept
   that framing in public text?
6. Confirm D1 (single-claimant core; co-underwriting only through wrapper contracts, deviation V1) or ask for the
   pooled-units variant.
7. **Q5 tranche cap** (`MAX_TRANCHE_BPS` 1500; a full tranche lowers hunter net by about 18%) and **Q6 unbonding floor**
   (`MIN_UNBONDING` 14 days; the client tiers by claim type).
8. **Q7 physical goods** stay out of v1; **Q8 wrapper ownership** (canary or hunt-pool wrappers: yours, others', both).
9. **Q9 referee documents** to supply when convenient: Luu et al. 2015 (Verifier's Dilemma), the EigenLayer and EIGEN
   whitepapers, the Hydra extended version (ePrint 2017/1090). Until then those claims carry caveats in the notes.
10. **Q10 publication:** apply corrected wording to `docs/SPEC.md` (the brief as source of truth) or keep it in the
    design doc with a deviations list. Currently the latter; `docs/SPEC.md` is untouched.
11. **Q11 sources** for the SPEC statements about UMA, Kleros, Hats, Sky/Aave vaults, FATF COSI and OECD CARF: no note
    covers them; do you want a second research pass?
12. Independent human audit before holding real value. This repo's reviews are AI-assisted, not an audit.
