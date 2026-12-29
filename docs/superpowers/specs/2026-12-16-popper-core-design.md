# Popper core: design and decisions (v0.1)

Status: **proposed, built under owner's standing "start working" instruction.** Owner may reverse any call in
"Decisions" before mainnet; nothing is deployed. Normative product intent: [`docs/SPEC.md`](../../SPEC.md). Where this
document and SPEC.md differ, this document wins and the difference is listed in "Deviations from SPEC". Tags written "review 2" (ACC-n, C1, V2, DCO-n, ...)
are ids in [`docs/review-2.md`](../../review-2.md); unqualified ZA-n, CR-n, H-n and the older ACC-n tags come from the first
review.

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
- G2 A valid falsification cannot be blocked, censored, stolen, or delayed by Popper participants or contract logic
  (the Claimant, a vault, the fee sink, a hunter, a searcher who does not control ordering), assuming the verifier is
  sound and responsive. Inclusion depends on the host chain and, on a rollup, its sequencer; an ordering authority
  that can withhold a reveal for `COMMIT_MATURITY` can still steal it (T12, section 11c), and a state-only verifier
  is front-runnable by any mature commit (D23).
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
- Contract bytecode < 24,576 bytes (EIP-170); that limit is the only size gate in CI. The original target of < 20 KB
  was missed: the runtime is 21,361 B (3,215 B margin; run `forge build --sizes` for the current figure).
- Every external call out of the registry is classified (section 6) and bounded.
- The remainder of SPEC sections 7-9 was later recovered and appended verbatim to `docs/SPEC.md` (`d7ace27`); where
  SPEC sections 8-9 use earlier blueprint names or mechanisms (`finalizeUnbond` vs `settle`, `SignedContradictionFalsifier`
  vs `SignedReleaseFalsifier`, event-scanning / tx-sending frontend vs read-only `eth_call` client), this design doc
  continues to govern (see V1-V15 and G6).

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
| D3 | **First valid reveal wins** (not first-commit order). A fake or squatted commit cannot block anyone because nothing waits on other commits | SPEC's goal (no fake-first blocking) is met more simply. The commitment binds the hunter address (D8) and a salted digest of the proof (D23): a copied commitment is useless, and nobody can pre-commit to a proof they do not hold. A copied *proof* is **not** worthless: a thief who sees a proof can still commit with its own address and win, if it can keep the hunter's reveal out for `COMMIT_MATURITY` (10 min), which only an ordering authority can do (T12, A5(i)). **V3** |
| D4 | **High-water-mark yield accounting.** Each bond stores `baselineAssets`. Skim charges 10% of `max(0, currentAssets - baselineAssets)` then sets `baselineAssets` to the post-fee value | **V4 (critical):** SPEC 4.4 as written ("leave principalAssets untouched") makes the already-charged yield count again on the next skim; because `skimYield` is permissionless, anyone could call it N times and move ~100% of yield to `FEE_SINK`. Baseline fixes this. Drawdown pays no fee; recovery to the old mark pays none (standard HWM) |
| D5 | Fee shares computed with `convertToShares` (floor), not `previewWithdraw` | **V5:** `previewWithdraw` rounds *up*, contradicting SPEC's own "round down to protect principal". Floor takes slightly less fee, never more |
| D6 | Commit deposit is **native ETH** (`msg.value`), `commitDepositWei` chosen by claimant at creation within immutable `[MIN,MAX]` bounds | **V6:** SPEC's "0.5% of principal capped at USD $500-$2,000" needs a price oracle. No oracle allowed (G1). Claimant sizes it; clients display it |
| D7 | Commit maturity and reveal window are **seconds**, not blocks: 10 min and 24 h | **V7:** `block.number` on Arbitrum is an L1 estimate; timestamps are portable |
| D8 | Commitment = `keccak256(abi.encode(keccak256("POPPER/Commit/v1"), chainid, registry, bondId, hunter, proofDigest, salt))` with `proofDigest = keccak256(abi.encodePacked(salt, proof))` (D23; before review 2 the fifth field was `keccak256(proof)`) | Domain-separation vs SPEC's bare `encodePacked`; stops cross-chain/cross-deployment replay. Binding the hunter address stops a copied *commitment*; on its own it does not stop a thief who can compute a valid commitment for its own address from public data, which is what D23 closes. Stored under key `(hunter, commitHash)` so no one can squat another hunter's hash. **V8** |
| D9 | Invalid reveal **reverts** (state unchanged, deposit untouched); an unrevealed commit is forfeited after its window by anyone via `resolveCommit` | No try/catch OOG ambiguity; retries inside the window are harmless; forfeiture economics identical. **V9** |
| D10 | Forfeited (never-revealed) commit deposit is **burned** (credited to `0x...dEaD`). It is refunded instead if the bond closed inside the hunter's window or its verifier code changed | **V10:** SPEC splits it between claimant and `FEE_SINK`. Review (CR/H1) showed any recipient creates a honeypot/farming motive: a claimant could pre-commit with a burner, or run a decoy bond that is cheap to defeat but lures commits, and collect forfeits. Burn removes the motive; the hunter's cost of a failed reveal is unchanged |
| D11 | Falsification payout: `fee = floor(S*300/1e4)`, `tranche = floor(S*trancheBps/1e4)`, hunter = remainder (rounding favours hunter). All shares incl. unharvested yield. No 10% yield skim on a slash | SPEC 4.1 |
| D12 | Tranche is **burn-only**: `trancheBps <= 1500`, credited to `0x...dEaD`. No recipient field | **V11:** SPEC 5.2 allows a victim/charity recipient. Review (ZA-1) showed a claimant-chosen recipient is a self-slash laundering channel: claimant slashes themselves via a burner, the "tranche" routes to a friendly address, so the claim signals credibility for ~3% (the sink fee). Burn is the only recipient that cannot be the claimant. Victim compensation belongs to wrapper contracts |
| D13 | Verifier call: assembly `staticcall`, strict ABI (returndata must be exactly 32 bytes, value 0 or 1), no returndata copy beyond that, revert on any failure. Verifier `extcodehash` recorded at creation and re-checked at `commitChallenge`, `revealAndFalsify` and `resolveCommit` (a changed hash refunds the hunter). Code starting `0xef0100` (EIP-7702 delegation designator) is rejected at creation. The call is gas-capped at `VERIFIER_GAS` = 300k and requires `gasleft() >= cap*64/63 + margin` or reverts `InsufficientGas`, so a hunter can never starve a verifier into a false negative, and a verifier that reverts is by definition "not falsified". The floor is not a sufficient gas limit: it needs about 315k left at the verifier call (`300k*64/63 + 10k`) and the ledger writes after the call need more, so a verifier that uses its whole 300k cap needs about 465k to 477k in total with cold storage and short `claimParams`. **Use a 500,000 gas limit** for those (long ones need more, see T9); below what is needed the reveal dies with an empty-data out-of-gas revert and no state change | Returndata bombs; metamorphic verifier swap; EIP-7702 mutable code; gas-starvation of the verifier; SPEC 5.3 fingerprinting. Caller-dependent logic: hunters must read the verifier code and may simulate `isFalsified` with `from = registry` (and `tx.origin` a normal EOA); no single `eth_call` proves purity (`tx.origin`, timestamp, `prevrandao`, `gasleft` and balance dependent verifiers are not detectable that way) and an unvetted verifier risks the commit deposit (T3). The `from = registry` probe is RECOMMENDED for clients and was NOT implemented in `client/` when this was written (the client labels verifiers by codehash and runs `validateClaim`; see `client/README.md` for its current state) |
| D14 | Vault view calls are gas-capped (500k) through one assembly helper that also enforces the 63/64 gas floor (revert `InsufficientGas`; a caller cannot force the tolerant path by under-supplying gas). Inside `settle` a vault failure skips the fee and never blocks `settle` (the ledger credit). Explicit `skimYield`/`harvestYield`/`topUp` revert on vault failure | A hostile vault must never be able to block settlement or brick the registry. It can still trap the *shares* behind its own share token (`withdrawShares` needs exact accounting, D22; T2, T10). Fee-dodge via a custom vault is possible regardless (T2, T8) |
| D15 | `initiateUnbond` is irreversible; no cancel. Min 14 d, max 365 d, chosen at creation | SPEC 3.3; cancel would let a claimant probe-and-return |
| D16 | Withdrawal holdback: `settle` requires `now > unbondReadyAt` **and** `now > holdUntil`, where `holdUntil` is the latest reveal deadline of any commit made while UNBONDING and before `unbondReadyAt`. Commits made at/after `unbondReadyAt` do not extend it | Honours "slashable until last second" while capping spam-pinning at one reveal window. **Boundary (CR-5):** reveal is valid through `committedAt + MATURITY + REVEAL_WINDOW` *inclusive*, so `settle` requires `now > unbondReadyAt` and `now > holdUntil` (strict) |
| D17 | SCD unit = *principal asset-units x seconds*, accrued only while ACTIVE, on `principalAssets` (the realised value at deposit, D22). **Normative rule:** every state or principal change first accrues `scdAccum += principalAssets * (now - scdCheckpoint)` and resets the checkpoint; the value freezes at `initiateUnbond` and at falsification. SCD is unit-bearing and unpriced: values on different assets are not comparable | No oracle. Client normalises per asset and shows `(asset, vault, verifier, SCD)` together; live slashable value is a separate view so drawdown is visible (ZA-4) |
| D18 | No claimant transfer, no bond transfer, no cancel, no migration | Minimal surface. Wrappers hold the claimant role |
| D19 | ReentrancyGuard (OZ storage variant) on every state-changing function that touches a token/vault/ETH | Portable; vault and asset are attacker-chosen |
| D20 | Bond creation records `specHash` (hash of the human-readable claim text) and emits `uri` in the event; `claimParams` (<= 2048 B) is stored on-chain | G6 (callable without log scans) |
| D21 | **Rate-capped skim** (V12). Recognised yield per call is `min(cur - base, base * 10000bps * min(now - lastSkimAt, MAX_SKIM_ELAPSED) / (BPS*YEAR))`; the mark moves to `base + y - fee`, so excess carries over. `harvestYield` takes only *recognised* yield `baseline - principal` (post-fee), bounded by shares above `previewWithdraw(principal)`. All stored amounts are `<= uint128` | A vault with a manipulable `convertToAssets` (donation, flash loan, rebasing) must not let a permissionless caller take fees on a transient spike (ACC-2) or let the claimant harvest a spike and hollow out the bond (H7). The cap defers, it does not forgive: yield above the per-call cap carries over to later calls, and whatever is still unrecognised at `settle` is forgone. The forgone threshold is *yield accrued since the last charge in one gap exceeds `10000bps * min(gap, 90d) / year` of the mark* (24.66 % of the mark for any gap of 90 days or more), **not** "100 %/yr" (review 2 ACC-2): someone must call `skimYield` at least every ~90 days per bond (sooner for a vault yielding above 100 %/yr), and nothing on-chain pays that caller. `MAX_SKIM_ELAPSED = 90 days` clamps the idle time that can bank an allowance. **The spike bound has two legs** (review 2 ACC-1). After >= 90 days idle on a vault whose `convertToAssets` is flash-manipulable, one transient spike lets one call recognise up to 24.66 % of the mark: the *fee leg* sends up to `10% * 24.66 % ~= 2.47 %` of the mark to the sink, and the *harvest leg* lets the claimant's `harvestYield` take up to `90% * 24.66 % ~= 22.2 %` of the mark (about 17.8 % of the shares, priced at the spiked price) per call. Measured on the mock vault: 17.8 % of the shares to the claimant, 1.98 % to the sink, 80.2 % of the bond left once the price reverts, 62.4 % left after four such 90-day rounds (about 38 % of the collateral gone per year at that cadence; each round needs a larger spike; about 63 % per year in a continuous-cadence model, which is arithmetic, not a test). There is no `UnbondingStarted` signal on this path. `harvestYield` is claimant-only, so the claimant spends their own collateral; the harm falls on hunters (a smaller prize), on underwriters of a wrapper that holds the claimant role, and the sink. The remaining shares cover `principalAssets` only at the price seen inside the call. `harvestYield` is not gated by `isChallenged`, so a claimant who sees a public `ChallengeCommitted` can spike-harvest before the reveal lands (review 2 X-1): hunters must price depth on a vault with a manipulation-resistant `convertToAssets`. Goal G4 is thereby limited to such vaults. `MAX_SKIM_ELAPSED` and `MAX_YIELD_BPS_PER_YEAR` were **decided 2026-12-17: keep both (Q12, section 12 item 13)** |
| D22 | **Principal at realised value** (V13). A deposit must be worth at least `assets - 1% - 1 wei` per `convertToAssets(received)`; principal, baseline and SCD are booked at that value, not at the claimed `assets`. `vault.asset()` is pinned at creation and re-checked on every `topUp`; `deposit()`'s return value must equal the measured share delta; `withdrawShares` requires the registry's balance to fall by exactly `amount` | A deposit-fee vault could otherwise inflate principal/SCD; a lying vault could desynchronise ledger and balance (ACC-6, H8, ZA-3). Do NOT use `max(baseline, principal)`: that opens a fee dodge |
| D23 | **The proof is blinded inside the commitment** (V15). `proofDigest = keccak256(abi.encodePacked(salt, proof))`; `commitHash = keccak256(abi.encode(keccak256("POPPER/Commit/v1"), chainid, registry, bondId, hunter, proofDigest, salt))`. `commitHashOf(bondId, hunter, proofDigest, salt)` takes the digest, `revealAndFalsify(bondId, proof, salt)` is unchanged and recomputes the digest from calldata. The digest must be computed **offline**: never send the proof to an RPC (an `eth_call` of `isFalsified` or `revealAndFalsify`, or anything else) before the reveal | **Review 2 (C1/V1, high, confirmed, fixed before deployment):** with the earlier `keccak256(proof)` the commitment of a Canary claim was computable from public data (`keccak256(preimage) == canaryHash`, which is the public `claimParams` word), so a thief holding no secret could park a standing commit, wait out maturity, and win by copying the secret from the hunter's reveal, with no ordering authority and no delay. What the commitment now gives: **(i)** hunter-address binding stops a copied commitment; **(ii)** the blinded digest stops any pre-commit by someone who does not hold the proof, so a thief must see the proof first, then commit and wait `COMMIT_MATURITY` (10 min), which only an ordering authority able to withhold the hunter's reveal for >= `COMMIT_MATURITY` can do (A5(i), T12); **(iii)** state-only verifiers (`OnChainInvariantFalsifier` ignores the proof) stay front-runnable by *any* mature commit, so a hunter commit buys nothing there (flip-contestable, section 9). **V15:** SPEC 5.1 commits to `proofHash`, which for a public-hash claim is public; this design commits to a salted digest. `salt` is a fixed 32 bytes placed first, so the packed preimage is unambiguous. The commitment format cannot be changed after deployment |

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
   ETH credit when it acts as a hunter, and then pulls it with `withdrawEth` like anyone else.) `withdrawShares` and
   `sweepFees` forward **all remaining gas** to the vault's share token (`balanceOf`, `transfer`); only vault *view*
   calls are gas-capped (D14). Keepers must cap gas per call and sweep only vetted vaults (T2, T10). The registry
   deliberately does not cap it: a cap would turn honest hook-heavy share tokens into permanently stuck credits.
4. **No external call at all** in `commitChallenge`, `revealAndFalsify` (beyond 1), `initiateUnbond`, `resolveCommit`
   (`extcodehash` reads only).
5. Every state-changing function is `nonReentrant`. Views are not guarded (read-only reentrancy: integrators must not
   read registry views from inside a vault/asset callback they trigger).

## 7. Accounting (normative)

Per bond: `shares` (vault shares held for this bond), `principalAssets` (sum of realised deposit values),
`baselineAssets` (fee high-water mark, asset units), `lastSkimAt`, `scdAccum` (asset-seconds), plus timestamps. Every
stored amount is `<= MAX_AMOUNT = 2^128-1` (reverts `AmountTooLarge`), so no product below can overflow.

- **Deposit** (create/topUp), `a` assets: require `vault.asset() == bond.asset` and `address(asset) != address(vault)`
  (`AssetIsVault`); pull `a` (balance-diff must equal `a`:
  no fee-on-transfer assets); approve vault exactly `a`; `minted = vault.deposit(a, this)`; `received` = measured
  share delta; require `minted == received`, `received > 0`, `received >= minShares`; clear approval;
  `v = convertToAssets(received)`; require `v + a/100 + 1 >= a`; `shares += received; principalAssets += v;
  baselineAssets += v`. Skim runs *before* any deposit and SCD accrues before it (so new principal neither earns nor
  owes anything for the past).
- **Skim** (D21): `cur = convertToAssets(shares)`. If `cur > base`: `y = min(cur - base, base * 10000 * min(now -
  lastSkimAt, 90d) / (10000 * 365d))`; `feeAssets = y * 1000 / 10000`; `feeShares = convertToShares(feeAssets)`; if
  `0 < feeShares < shares`: `shares -= feeShares; shareCredits[vault][FEE_SINK] += feeShares; baselineAssets = base + y
  - feeAssets; lastSkimAt = now`. `now - lastSkimAt` is clamped to `MAX_SKIM_ELAPSED` (90 days) before the cap is
  computed. A view failure (or `newBase > MAX_AMOUNT`) returns false and changes nothing. `lastSkimAt` only moves when
  a fee is actually charged, so allowance keeps accruing while there is no yield, up to the 90 day clamp. Consequence
  (review 2 ACC-2): yield accrued in one gap above `10000bps * min(gap, 90d) / year` of the mark (24.66 % for a gap of
  90 days or more) is deferred, and what is still unrecognised at `settle` is forgone; so someone must call `skimYield`
  at least every ~90 days per bond, and nothing on-chain pays the caller.
- **Harvest** (claimant, ACTIVE): skim; `recognised = baseline - principal` (must be > 0); `reserved =
  previewWithdraw(principal)` (must be < shares); `h = min(convertToShares(recognised), shares - reserved)`;
  `shares -= h; baseline -= min(baseline, convertToAssets(h))`; credit `h` to claimant. Unrecognised excess stays in
  the bond and still owes its fee. All of these are priced at the price seen inside the call, so after a transient
  spike the remaining shares cover `principalAssets` only at that price (D21, two-leg bound).
- **Settle**: tolerant final skim (up to two capped `VAULT_VIEW_GAS` calls when yield > 0: `convertToAssets` and
  `convertToShares`, D21), then `shareCredits[vault][claimant] += shares; shares = 0`; state WITHDRAWN.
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

The commitment (D8, D23): `proofDigest = keccak256(abi.encodePacked(salt, proof))`, `commitHash =
keccak256(abi.encode(keccak256("POPPER/Commit/v1"), chainid, registry, bondId, hunter, proofDigest, salt))`.
`commitHashOf(bondId, hunter, proofDigest, salt)` is a view that takes the digest, never the proof. **Compute the
digest offline.** Do not send the proof to an RPC before the reveal (no `eth_call` of `isFalsified` or
`revealAndFalsify` against a third-party endpoint; simulate on your own node or a local fork): whoever operates that
endpoint then holds a plaintext proof. Use a random 32-byte salt.

`revealAndFalsify(bondId, proof, salt)`: bond slashable (ACTIVE|UNBONDING); recompute `proofDigest` from the calldata
`proof` and `salt`, then the commitHash with `msg.sender`;
commit exists for `(msg.sender, hash)` and was made for `bondId`; `now >= committedAt + MATURITY`;
`now <= committedAt + MATURITY + REVEAL_WINDOW`; verifier codehash unchanged; verifier says true (else revert).
Effects: state FALSIFIED; ledger payouts (D11); delete commit; credit deposit refund to hunter in `ethCredits`.
The verifier call needs `gasleft() >= 300k*64/63 + 10k` (about 315k) or reverts `InsufficientGas`. That floor is not
enough to finish: **use a 500,000 gas limit** for short `claimParams` (a verifier that uses its whole 300k cap then needs
about 465k to 477k in total with cold storage; long ones need up to about 615k, see
[T9](../../threat-model.md); below what is needed the reveal dies with an empty-data out-of-gas revert and no state change; review 2 C2).
`commitChallenge` also requires the verifier's current `extcodehash` to equal the pinned one.

What the commitment gives, precisely (D23): a copied commitment is useless to anyone but its hunter (i); nobody can
pre-commit to a proof they do not hold, so a thief must see the proof first and then wait `COMMIT_MATURITY` with the
hunter's reveal withheld, which needs ordering power (ii; T12); a state-only verifier has no proof to hide, so any
mature commit on that bond wins the race when the state flips and a hunter commit buys nothing (iii; T5).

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
must be pointed only at targets whose reported value cannot be moved inside one transaction. **The claimant is one of
the parties who may be able to move the value** (review 2 V2): an `OnChainInvariant` bond whose target the claimant
controls or influences (an owner-set gauge, an upgradeable proxy, a multisig-controlled oracle) is insider-provable
in practice. The claimant moves the value, a burner commits, and about ten minutes later (`COMMIT_MATURITY`) the bond
is falsified and the claimant keeps about 97 % instead of waiting out a long unbonding period. A codehash pin fixes
code, not storage or the implementation behind a proxy. The client cannot know who controls a target, so
`insiderProvable` is not set for this verifier as a class; whoever relies on such a bond must check who can move the
target value. Historical proofs and
zk/AI verifiers are cut from phase 1 (**V14**) and left to later verifier contracts using the same interface.

Normative encodings (everything else reverts, which the core reads as *not falsified*):

| Verifier | claimParams (fixed length) | proof | Falsified iff |
|---|---|---|---|
| `CanaryPreimageFalsifier` | `abi.encode(bytes32 canaryHash)` (32 B) | raw preimage bytes, length 1..1024 | `keccak256(preimage) == canaryHash` |
| `KeyCompromiseFalsifier` | `abi.encode(address key, bytes32 tag)` (64 B), `key != 0` | 65-byte signature `r,s,v` | `ecrecover(digest, v, r, s) == key` with `v in {27,28}`, `s <= secp256k1n/2` (low-s), recovered address non-zero, `digest = keccak256(abi.encode(keccak256("POPPER/KeyCompromise/v1"), key, tag))` (the domain word is the *hash* of the tag string; deliberately chain-independent: a key compromise is universal, so one signature falsifies the claim on every chain) |
| `SignedReleaseFalsifier` | `abi.encode(address releaseKey, bytes32 manifestRoot)` (64 B), `releaseKey != 0` (clean word), `manifestRoot != 0` | canonical `abi.encode(bytes32 nameHash, bytes32 versionHash, bytes32 signedHash, bytes32 expectedHash, bytes sig, bytes32[] merkleProof)` (re-encoding must match `proof` byte-for-byte; rejects trailing bytes, aliased offsets, non-minimal padding), `merkleProof.length <= 32` | `releaseKey` signed (low-s, 65 B) `keccak256(abi.encode(keccak256("POPPER/Release/v1"), nameHash, versionHash, signedHash))`; `leaf = keccak256(0x00 ++ abi.encode(nameHash, versionHash, expectedHash))` verifies against `manifestRoot` with inner nodes `keccak256(0x01 ++ min(a,b) ++ max(a,b))` (sorted pair by unsigned value, no direction bits; an empty proof means `manifestRoot == leaf`); and `signedHash != expectedHash` |
| `OnChainInvariantFalsifier` | canonical `abi.encode(address target, bytes32 targetCodehash, bytes callData, uint8 op, uint256 bound)` with `target != 0`, `targetCodehash != 0`, `4 <= callData.length <= 512`, `op` in 0..5 (`< <= > >= == !=`), and `target.codehash == targetCodehash` | ignored | hand-parsed non-reverting canonical check (clean address/op words, `callData` offset `0xa0`, zero padding, no trailing bytes; shared by `isFalsified` and `validateClaim`); the gas-capped `staticcall(target, callData)` returns exactly 32 bytes `v` and `!(v op bound)`; revert or malformed return is *not falsified* |

Claim-design notes (review 2 V3, V5, V6; verified against `src/falsifiers/` and `src/libraries/MerkleLib.sol`). The
domain word in a signed digest is the *hash* of the tag string, so a digest built from the literal string does not
match and a signature over it falsifies nothing. Merkle nodes are sorted pairs: a manifest root built positionally
(`left ++ right`) is not reproduced by the verifier unless every pair happens to be ordered. **Canary:** the preimage
must be 1..1024 bytes; `validateClaim` rejects `bytes32(0)` and `keccak256("")` (empty preimage), but cannot see the
length of the secret behind a hash, so a longer secret (a PEM or armored PGP key, a seed file) still lints valid yet
can never be proven. Hash a large file first and bond a secret that fits. **SignedRelease:** use one leaf per `(nameHash, versionHash)` and a distinct `nameHash` per artifact or
platform. The signed digest has no artifact binding, so if a manifest holds several leaves with different
`expectedHash` under one `(nameHash, versionHash)`, the key's own legitimate signature on one artifact falsifies the
claim through another leaf. Only the root is on chain: publish the manifest at the bond's `uri`, otherwise a genuine
deviating signature cannot be turned into a Merkle path. These are claim-design errors, not verifier bugs, and no
lint can see them.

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
Anti-spoofing (ZA-9): a green verdict needs two agreeing endpoints (one endpoint is allowed but is amber "single
source"), the block number and age are displayed, disagreement goes red; no `specHash` grouping; follow-lists are
local; the client never reads event logs and never fetches or renders `uri` (it exists only in an event); a bond
badge links to the local client, never a hosted one. Insider-provable and flip-contestable verifiers carry a visible
warning (section 9).

Client features added post-review-2 (see `client/README.md`): A10 hunter net payout now + tranche deterrence cost, A11
unbonding-proximity warning (`UNBONDING_SOON` flag when `unbondReadyAt - now <= forcedInclusionSeconds + 1h`, default
24h) + forced-inclusion guidance, A12 claim classes (`A`–`D`) and `needsPublicData`, and SPEC 8.2 local JSON commitment
backup + public `getCommit` status lookup + `resolveCommit` command generator. Automatic RPC probing of custom verifiers
(`from = registry`, D13/T3) remains deliberately not implemented (the hunt panel prints a local-fork `cast call` snippet
for manual use).

Hunt panel (D23). At the review 2 base commit the panel (`client/js/views.js`) said the two steps exist "so that a
mempool observer cannot steal the proof" and computed `keccak256(proof)`. Under D23 it must compute `proofDigest =
keccak256(abi.encodePacked(salt, proof))` locally and state the narrower guarantee of D23 (i)-(iii): a copied
commitment is useless and nobody can pre-commit to a proof they do not hold, but an ordering authority that sees the
plaintext reveal and can withhold it for 10 minutes can still steal it, and a state-only verifier is front-runnable by
any mature commit. Neither the proof, the salt nor the real digest may reach an RPC before the reveal: an RPC operator
holding `(proofDigest, salt)` can compute its own commit hash for its own address without ever knowing the proof, so the
digest and salt together are enough to pre-commit and race the reveal. The shipped hunt panel therefore cross-checks the
registry and chain with a THROWAWAY vector (random salt and random proof, same chain, registry, bond and hunter) through
`commitHashOf`; the formula is identical, so a match proves the RPC, registry address and chain id are right. Unit and
end-to-end tests assert that the real values never leave the page (the e2e spy endpoints see only the throwaway
vector). The only network exposure of the real values is the reveal transaction itself, which is where A5(i) applies.

## 11. Test plan

- Unit: every function and every revert; boundary timing (reveal at `committedAt + MATURITY` and at the deadline,
  settle at `unbondReadyAt`, `unbondReadyAt + 1`, `holdUntil`, `holdUntil + 1`); verifier negative-vector matrix;
  `script/Deploy.s.sol` CREATE/CREATE2 and guard suite (`test/Deploy.t.sol`).
- Fuzz: accounting math (skim/harvest/deposit with random yield, drawdown and time), commit-hash binding.
- Stateful invariants: share solvency per token; ETH-ledger solvency; per-call fee property; SCD ghost bound
  (`scd(t) <= sum principal_i * dt_i`, frozen after unbond/falsify); terminal-state finality; claimant can always
  settle (liveness) against a hostile vault.
- Adversarial mocks & stress: reentrant vault/asset, spoof-then-revert vault, gas-burn vault, returndata-bomb vault and
  verifier, fee-on-transfer asset, deposit-fee vault, rebasing and taxed share tokens, share-inflating vault, `deposit`
  lying about its return, caller-dependent verifier, standing-commit claimant vs hunter race; multi-vault/60-hunter/10-year
  stress (`test/Registry.Stress.t.sol`), real OZ 5.6.1 ERC-4626 compatibility (`test-realvault/`), and cold-state
  Phase-1 + BN254 Groth16 gas benchmarks (`test/Registry.VerifierGasBenchmark.t.sol`).
- Required regression (review 2 C1/V1): a thief that pre-commits without holding the proof must never win, for every
  hash derivable from public data (including the old unblinded `keccak256(proof)`), alongside the post-reveal thief
  that wins only with a delay of at least `COMMIT_MATURITY`.
- Simulation: share-price drawdown and donation spikes against the rate cap.
- CI: see `.github/workflows/ci.yml` for the current steps (format check across `src`, `test`, `script`, `test-realvault`,
  `extensions`, `test-extensions`; build with 24,576 B EIP-170 size gates; ABI & verifier codehash drift checks; client
  tests with `CI_REQUIRE_BUILD=1`; `tools/verify-deployment.test.mjs`; `extensions` profile tests; `default`/`ci`
  Foundry suites; `realvault` suite; and pinned Slither static analysis). See `docs/audit-prep.md` for Slither triage
  and coverage. All GitHub Actions are pinned to full 40-char commit SHAs in `.github/workflows/ci.yml` and
  `.github/workflows/pages.yml` (ZA-10). Mythril, Echidna, and Halmos are deferred / not run in CI; current automated
  verification uses Foundry unit/fuzz/invariant suites plus Slither 0.11.6.

## 11b. Release gates (ZA-6)

Nothing is deployable with real value until: two independent human audits of the final bytecode; at least 10^6
invariant runs per property on the final revision; a public testnet bounty; a reproducible build (pinned compiler,
`bytecode_hash = none`, verifiable via `tools/verify-deployment.mjs --strict` and on an explorer); and a dogfood bond
whose claim is the registry's own solvency.
Three constants/parameters must be *decided with evidence before deploy* because they cannot change afterwards:
`REVEAL_WINDOW` against the target chain's forced-inclusion delay (rule: `>= F + COMMIT_MATURITY + margin`; OP Stack
about 12 h and Arbitrum up to about 24 h per documentation summaries to be re-verified against the live contracts, so
24 h is about 2x slack on OP Stack and thin on Arbitrum; per-chain bytecode may differ by this one constant; a claimant-
chosen window is rejected); `VERIFIER_GAS` headroom (local Shanghai benchmarks in
`test/Registry.VerifierGasBenchmark.t.sol` confirm 4-pair BN254 Groth16 verifiers with 1–5 public inputs fit in
193k–222k gas — 73k–102k live headroom under 300k, >24% margin — assuming compact 32-byte `claimParams`; still measure
precompile pricing on the exact target L2 before deploy); and `FEE_SINK` as a plain address or a splitter (a splitter
must accept both share pushes and ETH, since the sink cannot be changed; counsel item). Research basis:
`docs/research/implications.md` A7, A8, A9. Per-chain checks that no test covers are listed in
[`docs/deployment-checklist.md`](../../deployment-checklist.md).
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
- **Ordering-authority proof theft (A5 i; the ordering-authority tests in `test/Registry.Sequencer.t.sol` model it):**
  whoever orders transactions sees a reveal in plaintext, can commit with their own address, delay the hunter's reveal
  past the 10-minute maturity, and reveal first (D3). The commitment (D8, D23) stops a copied commitment and any
  pre-commit by someone who does not hold the proof, so an observer that cannot withhold a reveal for
  `COMMIT_MATURITY` cannot steal it; it does not stop the ordering authority itself. A longer window does not help.
  Before D23 this was not true for Canary: a standing pre-commit built from the public `claimParams` word needed no
  delay and no ordering power (review 2 C1/V1).
- **State-only verifiers (D23 iii):** `OnChainInvariantFalsifier` ignores the proof, so a standing mature commit on such
  a bond (a thief's, or the claimant's own burner) wins any race when the state flips, and the hunter's commit buys
  nothing. Flip-contestable by design (section 9); the only price is one deposit per ~24 h 10 min per bond, refunded
  on a win. The same race exists for a verifier whose proof is built from public state, such as the section 11b
  dogfood verifier (`extensions/RegistrySolvencyFalsifier.sol`): its witness is predictable while the registry is still
  solvent, so blinding it (D23) protects nothing. The bond is slashed all the same; only the finder's reward is lost.
- **Spike-harvest and skim keeping (review 2 ACC-1, ACC-2, X-1):** both legs of the spike bound, the window in which
  `harvestYield` is not gated by `isChallenged`, and the ~90 day `skimYield` duty are documented in D21; the
  constants stay as they are (Q12, decided 2026-12-17, section 12 item 13).
- **Commit delayed past `unbondReadyAt` (A5 ii):** gets no holdback (D16); `settle` can run and the late commit refunds.
  Client now raises `UNBONDING_SOON` (A11) when `unbondReadyAt - now` is within the forced-inclusion margin (default
  24h, configurable via `forcedInclusionSeconds` in `tiers.json`); hunters must still submit commits before that window.
- **Exact `unbondReadyAt` 1-second boundary (Low, frozen `src/PopperRegistry.sol:287`):** `commitChallenge` checks
  `block.timestamp < b.unbondReadyAt` while `settle` (`src/PopperRegistry.sol:240`) checks `<=`; a commit landing at
  exact `unbondReadyAt` does not extend `holdUntil`, and its ETH deposit is refunded via `resolveCommit` once `settle`
  closes the bond.
- **Forced L1 reveal leaks the proof (A5 iii):** forced inclusion is safe for a *commit* (only a hash is exposed) and
  unsafe for a *reveal* (the proof is public calldata for the whole delay).
- **Reveal races (A5 iv), free option (A5 v), visible commits (A5 vi):** races between independent hunters are decided
  by ordering authority and priority fee; a committed hunter holds a free option to reveal, so the commit deposit is an
  option premium (D6); a visible commit tells a withholder that someone holds a proof. Contract-wallet sender aliasing
  on forced paths is **unverified**.
- **Attention starvation and the price of silence (A3, A4):** see `docs/threat-model.md` section 4. Survival capital-
  seconds measure time at risk, not diligence; a slash payout is the price of silence, not a measure of protection.
- **Unharvested yield (CR-7):** only recognised yield is harvestable; the rest is part of the slashable shares.
- **Insider-provable claims and flip contests (ZA-1/P1V-2/3):** see section 9, including a claimant-controlled
  `OnChainInvariant` target (review 2 V2). A claim's credibility is the public cost of failing it, not the absence of
  a possible self-slash.
- **Vault trust:** the vault is the claimant's choice and is a full trust assumption for value; the core bounds what a
  hostile vault can do (gas, returndata, reentrancy, solvency accounting, settle liveness) but cannot make its
  shares worth anything or extract them past its own share token. A share token that reverts, taxes or rebases on
  transfer blocks `withdrawShares` and `sweepFees` for every credit holder of that vault, including `FEE_SINK` and
  hunters; the credits stay recorded and become withdrawable again if the token behaves (review 2 I-4). `settle`
  always writes the credit.

## 12. Owner decisions and remaining pre-mainnet gates

Decisions below were confirmed by the owner (items 1 to 14 on 2026-12-17, items 15 to 19 on 2026-12-24) so core
bytecode can freeze for external audits. Items 15 to 19 change `extensions/` and the audit scope only. Items marked
**Deferred (pre-mainnet)** are not needed for code freeze, testnet soak, or external audits, and must be completed before
deploying with real value.

1. *(Closed in `d7ace27`, confirmed 2026-12-17)* Launch wedge remains the four Phase-1 verifiers (`CanaryPreimage`,
   `KeyCompromise`, `SignedRelease`, `OnChainInvariant`).
2. **Q1 target chain(s) — DECIDED:** Primary v1 launch targets **Base (OP Stack)** using `REVEAL_WINDOW = 24 hours`
   and deploy-time deposit bounds `MIN_COMMIT_DEPOSIT = 0.005 ether`, `MAX_COMMIT_DEPOSIT = 1 ether` (re-verify live OP
   Stack forced-inclusion delay `F` on Base before deploy). Any future **Arbitrum One** deployment is deferred to a
   separate deployment with `REVEAL_WINDOW = 48 hours` after verifying live `SequencerInbox.maxTimeVariation`.
3. **Q2 phase-2 scope — DECIDED:** Keep `VERIFIER_GAS = 300_000`. Local Shanghai benchmarks
   (`test/Registry.VerifierGasBenchmark.t.sol`) confirm 4-pair BN254 Groth16 verifiers (1–5 public inputs) fit in
   193k–222k gas (73k–102k live headroom, >24%) assuming compact 32-byte `claimParams`. Phase-2 ZK verifiers must hash
   large statements into a compact `claimParams` commitment; target-L2 precompile pricing (`0x01`, `0x06`, `0x07`,
   `0x08`) remains a pre-deploy check in `docs/deployment-checklist.md`.
4. **Q3 `FEE_SINK` & legal counsel — ARCHITECTURE DECIDED; ADDRESS & COUNSEL DEFERRED (pre-mainnet):** Use a
   dedicated Gnosis Safe multisig (or minimal immutable splitter routing to Safe multisigs) deployed before
   `PopperRegistry` and passed via the `FEE_SINK` env var with `ALLOW_CONTRACT_SINK=1` in `script/Deploy.s.sol` (never a
   single personal EOA, and no real ETH address committed in the repo). Final multisig address creation and crypto-legal
   counsel review (SPEC §5.8) are intentionally deferred until pre-mainnet before routing real-value fees.
5. **Q4 launch wedge framing — DECIDED:** Accept and state explicitly in public docs and client UI that `Canary`,
   `KeyCompromise`, and `SignedRelease` are insider-provable (section 9).
6. **D1 core architecture — CONFIRMED:** Keep `PopperRegistry` single-claimant per bond (deviation V1); co-underwriting
   and adversarial verification syndicates live in external wrappers (`extensions/`).
7. **Q5 & Q6 economic floors — DECIDED:** Keep `MAX_TRANCHE_BPS = 1500` (15%) and `MIN_UNBONDING = 14 days`.
8. **Q7 & Q8 scope & wrappers — DECIDED:** Physical goods remain out of v1; `extensions/` (`PopperTrustGate`,
   `HuntPool`, `HuntCommitEscrow`, `RegistrySolvencyFalsifier`, `CoUnderwritingPool`) are published as MIT, zero-admin
   public-good reference wrappers.
9. **Q9 referee documents — DEFERRED (non-blocking):** Luu et al. 2015, EigenLayer/EIGEN whitepapers, and Hydra
   ePrint 2017/1090 keep explicit caveats in `docs/research/` until supplied by the owner.
10. **Q10 publication — DECIDED:** Keep `docs/SPEC.md` untouched as the historical brief; this design document is the
    normative v1 specification with explicit deviations V1–V15.
11. **Q11 secondary research sources — DEFERRED (non-blocking):** UMA, Kleros, Hats, Sky/Aave vaults, FATF COSI, and
    OECD CARF notes are not required to block engineering or audits.
12. **External audits & scope — DECIDED; EXECUTION OPEN (pre-mainnet):** All in-repo reviews are AI-assisted prep
    ([`docs/review-2.md`](../../review-2.md), [`docs/audit-prep.md`](../../audit-prep.md)), not independent human audits.
    - **Audit Wave 1:** `src/` (1,203 LOC) + `extensions/PopperTrustGate.sol` (245 LOC) + `script/Deploy.s.sol` +
      `tools/verify-deployment.mjs` + `client/`.
    - **Audit Wave 2:** `extensions/HuntPool.sol` + `extensions/HuntCommitEscrow.sol` (518 LOC) +
      `extensions/RegistrySolvencyFalsifier.sol` (544 LOC) + `extensions/CoUnderwritingPool.sol` (722 LOC) before
      promoting those extensions for real value; and, since 2026-12-24 (item 19), `tools/popper-cli.mjs` (1,332 LOC),
      `tools/popper-keeper.mjs` (760 LOC), `tools/deploy-plan.mjs` (343 LOC), `tools/lib/cli-builders.mjs` (283 LOC),
      `tools/popper-claim.mjs` (426 LOC), `tools/popper-cert.mjs` (441 LOC), `tools/popper-tx.mjs` (297 LOC),
      `tools/popper-pools.mjs` (1,639 LOC), `tools/solvency-witness.mjs` (759 LOC), `tools/lib/pinned-source.mjs` (107 LOC), `tools/target-probe.mjs` (896 LOC),
      `tools/rehearse-local.mjs` (681 LOC), `script/DeployExtensions.s.sol` (87 LOC) and
      `script/DeployTestVault.s.sol` (230 LOC), and `tools/watch-bonds.mjs` (2,625 LOC).
13. **Q12 skim constants — DECIDED:** Keep `MAX_SKIM_ELAPSED = 90 days` and `MAX_YIELD_BPS_PER_YEAR = 10_000` (zero
    core bytecode change; matches blue-chip ERC-4626 vaults with ~90-day keeper cadence).
14. **Research-note fidelity — UNVERIFIED (non-blocking):** Notes in `docs/research/` remain paraphrased summaries with
    explicit caveats until page-by-page verification against original PDFs before any external whitepaper release.
15. **POOL-1 premium for dust (2026-12-24, DECIDED):** `CoUnderwritingPool.launchBond` takes `minUnderwritten` as its
    last parameter and reverts with `InsufficientUnderwriting` below it, before any external call. `0` accepts any
    amount. The premium stays a lump sum. What remains: a sponsor who passes `0` is exposed as before, the value is a
    floor that cannot exclude other underwriters, and underwriters have no matching minimum for their part of the
    premium, which anyone can dilute until the launch.
16. **POOL-2 open-ended funding (2026-12-24, DECIDED):** `CoUnderwritingPool.MAX_FUNDING_PERIOD = 180 days`; the
    constructor rejects a later `FUNDING_DEADLINE`. Not adopted: a cap for `HuntPool`, whose `DEADLINE` keeps no
    practical upper bound (`tools/popper-pools.mjs` warns above 90 days). What remains: the cap does not limit the time
    after a launch.
17. **POOL-3 launch of an already false claim (2026-12-24, DECIDED):** underwriters can take back part or all of their
    stake while the pool is `FUNDING` (`withdrawUnderwriting`), also after the deadline until it is canceled. The
    sponsor's first loss and premium stay locked. Not adopted: a claim check at launch, so an already false claim can
    still be launched. What remains: the exit helps only if it is mined before the launch, a sponsor that passes the
    stake it targets as `minUnderwritten` loses only gas when it loses that race, and a stake is no commitment before
    the launch.
18. **GATE-3 minimums without a pinned vault (2026-12-24, DECIDED):** `PopperTrustGate` fails every bond with
    `FAIL_VAULT_UNPINNED` (`1 << 16`) when `requiredVault` is zero and a minimum principal, live value or survival is
    set. Bits 0 to 15 and the policy tuple are unchanged, and a policy without economic minimums may still leave the
    vault open. What remains: the gate does not judge the vault a policy pins.
19. **Audit scope of the operator tools (2026-12-24, DECIDED):** Audit Wave 2 also covers `tools/popper-cli.mjs`,
    `tools/popper-keeper.mjs`, `tools/deploy-plan.mjs` and `tools/lib/cli-builders.mjs`, and by later decisions of the
    same day the seven operator tools and two extension deploy scripts added on 2026-12-24, and `tools/watch-bonds.mjs`
    (item 12 has the full list).
