# Security review notes (AI-assisted, NOT an audit)

Status: v0.1, nothing deployed. This is an engineering review log, not a substitute for the independent human audit
required before the registry holds real value (design doc, open item 5).

Method (Trail of Bits-style workflow): static analysis (Slither), property-based/invariant testing, a mutation sweep
against the registry source, and a manual spec-to-code pass against `docs/SPEC.md` and the design doc.

## 1. Test evidence

| Layer | What | Result |
|---|---|---|
| Unit | every registry function and every custom error (`test/Registry.Unit.t.sol`) | 52 tests |
| Verifiers | four Phase-1 verifiers, incl. high-s signature, inner-node-as-leaf, gas/returndata hostile targets | 21 tests |
| Adversarial | reverting / gas-burning / returndata-bomb / non-canonical verifiers, hostile vault views, fee-on-transfer asset, asset-is-vault, vault re-entrancy, ETH re-entrancy, empty-vault donation, spam commits | 16 tests |
| Stateful invariants | 5 invariants, handler over all 15 state-changing actions (128 runs x depth 80; CI profile 512 x 200) | pass |
| Client | keccak vectors, ABI decode vs `cast`, tiers, plus a live end-to-end read against anvil | 9 tests + manual e2e |

Invariants checked after every handler action:

1. Share ledger: `vault.balanceOf(registry) == sum(bond.shares) + sum(shareCredits)` (exact equality).
2. ETH ledger: `registry.balance == sum(ethCredits) + deposits of unresolved commits` (exact equality).
3. Terminal states are final, hold zero shares and have `closedAt`; the registry holds no loose asset or allowance.
4. With no share-price loss, an open bond's shares always cover its nominal principal.
5. (Handler-side) Survival Capital-Seconds never decrease; a terminal bond never leaves its terminal state.

### Mutation sweep

26 hand-picked mutants of `src/PopperRegistry.sol` (boundary flips, removed checks, removed ledger writes, wrong
constants). First pass killed 17/26. Nine survivors exposed real test gaps, each now covered by a regression test:

- double refund of the winning commit if it were not deleted on reveal
- refund-vs-forfeit boundary when the bond closes on the exact last second of a window
- final Survival accrual on slash, and freeze on unbond
- fee-mark reset after `harvestYield`
- shares zeroed on `settle`
- commit hash domain separation (hunter, bond, proof, salt, chain)
- allowance cleared even when a vault under-pulls

Final pass: 25/26 killed. The survivor (`feeShares >= s` to `>` in `_skim`) is an equivalent mutant: a 10% fee can
never equal the whole position.

## 2. Findings fixed during this review

| # | Severity | Finding | Fix |
|---|---|---|---|
| F2 | Low | `SignedReleaseFalsifier` decoded the proof as one struct (extra leading offset word) while its NatSpec and the design doc specify flat `abi.encode(name, version, signedHash, sig, expectedHash, merkleProof)`. A hunter tool following the docs would have produced an undecodable proof for a bond that could then never be falsified. | Decode the flat tuple exactly as documented; tests build the proof the documented way. |
| F3 | Info | Client form used an inline `onsubmit` handler, which its own CSP (`script-src 'self'`) blocks. | Handler attached from `app.js`. |
| F1 | Low | `isChallenged` used `now < challengeDeadline` while a reveal is valid through `now == deadline`, so the last valid second showed "not challenged". | Inclusive `<=`; design doc section 6 updated; regression test. |

## 3. Slither triage (0.11.6, `--exclude-informational --exclude-low`)

Eight raw results, all reviewed and accepted; CI excludes exactly these detector ids.

| Detector | Location | Verdict |
|---|---|---|
| `reentrancy-balance`, `reentrancy-no-eth` | `_deposit` after `vault.deposit` | Accepted. Called only from `nonReentrant` entry points (`createBond`, `topUp`). The balance diff is intentional (share count is measured, never trusted from the vault). State written after the call is the bond's own accounting. The functions without the guard (`commitChallenge`, `resolveCommit`, `initiateUnbond`) cannot be used to extract value mid-deposit: commits are independent records, a refund/forfeit needs a closed or expired window, and `initiateUnbond` is claimant-only and only freezes that claimant's own bond. |
| `incorrect-equality` | `received == 0`, `feeAssets == 0`, `feeShares == 0` | Accepted. Zero checks on rounded values, not balance-equality gating. |
| `unused-return` | `vault.deposit` return; `tryRecover` third value | Accepted. The vault's return value is deliberately ignored (a lying vault must not matter); the recover value is the unused hash. |

## 4. Threat table (SPEC section 5 mapped to code)

| SPEC | Threat | Where handled |
|---|---|---|
| 5.1 | MEV proof theft / fake-first commit | Commit-reveal; hunter bound into `commitHashOf`; commit keyed by `(hunter, hash)`; first valid reveal wins (D3, D8) |
| 5.2 | Self-slash wash credibility | 3% slash fee + 0-15% tranche destroys capital (D11, D12); test `test_claimantCannotFalsifyAroundFee` |
| 5.3 | Fake verifier | `verifierCodehash` recorded at creation and re-checked at reveal (D13); client tiers (`client/data/tiers.json`) |
| 5.4 | Silent unbonding | 14d minimum, irreversible, slashable to the last second, holdback capped to one window (D15, D16) |
| 5.5 | ERC-4626 inflation / donation | Shares measured by balance diff; `minShares`; test `test_emptyVaultDonation_minSharesGuardTriggers` |
| 5.6 | Verifier soundness | Phase-1 verifiers use only `keccak256`, OZ `ECDSA` (low-s enforced) and double-hashed Merkle leaves |
| 5.7 | Issuer freeze | Registry holds ERC-4626 share tokens only; singleton chosen (design 4b) |
| 5.8 | COSI / FATF | No owner, proxy, pause, setter, allowlist or oracle in `src/`; static client with user-supplied RPC |

## 5. Residual risks and owner decisions (unchanged from the design doc, restated)

- A vault whose share token can freeze the registry can strand the bonds backed by it; clients tier vaults, claimants
  should avoid freezable vault shares.
- The first deposit into an empty or manipulated ERC-4626 vault is protected only by the caller's `minShares`.
- `OnChainInvariantFalsifier` with an unknown `op` or malformed params makes a bond unfalsifiable. Claimants must test
  their params; the client shows the verifier tier but cannot judge the claim text.
- `FEE_SINK`, commit-deposit bounds and chain(s) are deployment-time choices; counsel review before any fiat off-ramp
  (SPEC 5.8). Not an engineering decision.
- `NoSuchBond` is declared in `IPopperRegistry` but unused (a missing bond surfaces as `NotSlashable` or `WrongState`); left in place to keep the interface stable.
- Zero-knowledge verifier adapters (RISC Zero, SP1) and zkTLS adapters are Phase 2 and not in this repository.
