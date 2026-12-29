# PopperCert Security Review & Audit Preparation Package

> **Status: pre-audit, not deployed.** All static analysis, adversarial multi-agent reviews, and tests in this
> repository are engineering preparation for independent human audits (design section 11b), not a replacement for them.

## 1. Review Goals & Scope

### Security Objectives
1. **Immutability & Zero Admin (G1):** Confirm zero upgradeability, zero owner/admin privileges, zero pause switches,
   zero parameter setters, and zero forbidden opcodes (`SELFDESTRUCT`, `DELEGATECALL`, `CALLCODE`, `CREATE`, `CREATE2`).
2. **Unblockable Ledger-Final Falsification (G2):** Confirm no Popper participant, hostile vault, or hostile verifier
   can block, steal (outside the documented T5/T12 ordering-authority residual), or pin a valid falsification reveal.
3. **Share & ETH Solvency (G3):** Confirm per-vault share solvency (`vault.balanceOf(reg) >= sum(bond.shares) + sum(shareCredits)`)
   and ETH solvency (`address(reg).balance >= sum(live commits) + sum(ethCredits)`).
4. **High-Water-Mark Yield Accounting (G4):** Confirm `skimYield` never charges principal, never double-charges yield,
   and bounds transient price-spike extraction under D21/T8.
5. **Client Anti-Spoofing (T17):** Confirm zero DOM injection, zero secret (`proof`/`salt`/`proofDigest`) exfiltration,
   strict two-RPC cross-checking, and fail-closed verification.

### Code Scope

| Scope Tier | Files | Purpose |
|---|---|---|
| **In-Scope Core (`src/`)** | `src/PopperRegistry.sol` (614 LOC)<br>`src/interfaces/IPopperRegistry.sol` (192 LOC)<br>`src/interfaces/IFalsifier.sol` (15 LOC)<br>`src/libraries/SafeCalls.sol` (51 LOC)<br>`src/libraries/StrictSig.sol` (28 LOC)<br>`src/libraries/MerkleLib.sol` (32 LOC)<br>`src/falsifiers/CanaryPreimageFalsifier.sol` (43 LOC)<br>`src/falsifiers/KeyCompromiseFalsifier.sol` (48 LOC)<br>`src/falsifiers/SignedReleaseFalsifier.sol` (80 LOC)<br>`src/falsifiers/OnChainInvariantFalsifier.sol` (100 LOC) | Frozen v1 immutable core (1,203 LOC total). Target for primary human audits. |
| **In-Scope Ops & Client** | `script/Deploy.s.sol` (162 LOC)<br>`tools/verify-deployment.mjs`<br>`client/js/*`, `client/tools/*`, `client/tiers.json`<br>Wave 2: `tools/watch-bonds.mjs`, `tools/popper-cli.mjs`, `tools/popper-keeper.mjs`, `tools/deploy-plan.mjs`, `tools/lib/cli-builders.mjs`, `tools/lib/reveal-rule.mjs`, `tools/lib/is-main.mjs`, `tools/lib/args.mjs`, `tools/lib/proof-rule.mjs`, `tools/lib/closed-output.mjs`, `tools/lib/pinned-source.mjs`, `tools/popper-claim.mjs`, `tools/popper-cert.mjs`, `tools/popper-tx.mjs`, `tools/popper-pools.mjs`, `tools/solvency-witness.mjs`, `tools/target-probe.mjs`, `tools/rehearse-local.mjs`, `script/DeployExtensions.s.sol`, `script/DeployTestVault.s.sol` | Deterministic deployment, reproducible immutability verification (SPEC §9.3), and zero-backend static client (unit tests and real Chrome E2E checks in CI `client-e2e`, including non-authoritative `RegistrySolvencyFalsifier` claim decoding). Wave 2 adds the read-only Hunter Watcher CLI (SPEC §7.3), the claimant and hunter CLI with its command builders, the reveal rule every tool shares, the read-only keeper scanner, the deploy planner, the other operator tools and the extension deploy scripts. Section 7 gives their LOC. |
| **Isolated Extensions (`extensions/`)** | `extensions/PopperTrustGate.sol` (245 LOC)<br>`extensions/HuntPool.sol` (453 LOC)<br>`extensions/HuntCommitEscrow.sol` (65 LOC)<br>`extensions/RegistrySolvencyFalsifier.sol` (544 LOC)<br>`extensions/CoUnderwritingPool.sol` (722 LOC) | Second-order permissionless primitives (SPEC §6, Research A18(2), Design §11b dogfood solvency verifier, Design §12 D1 co-underwriting), compiled under `[profile.extensions]`. Strictly outside `src/` v1 core bytecode; Wave 1 includes `PopperTrustGate`, Wave 2 covers `HuntPool`/`HuntCommitEscrow`, `RegistrySolvencyFalsifier`, and `CoUnderwritingPool`. |
| **Out of Scope (Test/Dev Only)** | `test/`, `test-realvault/`, `test-extensions/`, `test-fork/`, `script/SeedLocal.s.sol`, `client/test/`, `client/e2e/`, `lib/forge-std/`, `node_modules/@openzeppelin/` | Test harnesses (including local Shanghai tests over optional forked state), vendored `forge-std v1.12.0`, and pinned OpenZeppelin `5.6.1`. |

LOC are `wc -l`. Until 2026-12-24 this document gave `src/` as 1,212 LOC by another count; the files have not changed.

### Pinned Toolchain & Build Instructions

- Compiler: `solc 0.8.28`, `evm_version = shanghai` (default & `extensions` profiles; `realvault` uses `cancun` for OZ 5.6.1 `ERC4626` `mcopy` compatibility testing only).
- Optimizer: `optimizer = true`, `optimizer_runs = 20000`, `via_ir = false`, `bytecode_hash = "none"`, `cbor_metadata = false`.
- Foundry: `v1.5.1` (SHA-256 `73640b01bd9ed29fdb4965085099371f8cf0dbbec3e2086cf54564efc4dcfe88`).
- OpenZeppelin Contracts: `5.6.1` (`package-lock.json` integrity-verified; only `IERC20`, `IERC4626`, `SafeERC20`, `ReentrancyGuard`, `Math`, `Create2` imported in `src/` and `extensions/`).

```bash
npm ci --ignore-scripts --no-audit --no-fund
forge fmt --check src test script test-realvault extensions test-extensions test-fork
forge build --sizes
FOUNDRY_PROFILE=extensions forge build --sizes
node client/tools/gen-abi.mjs --check
node client/tools/gen-storage-layout.mjs --check
node client/tools/gen-extensions-abi.mjs --check
node client/tools/verifier-codehashes.mjs --check
CI_REQUIRE_BUILD=1 node --test tools/*.test.mjs   # operator tools (some need anvil)
(cd client && CI_REQUIRE_BUILD=1 node --test test/*.test.js)
node client/e2e/e2e.mjs   # automated in CI job `client-e2e` with headless Chrome
forge test
FOUNDRY_PROFILE=extensions forge test
FOUNDRY_PROFILE=realvault forge test
FOUNDRY_PROFILE=fork forge test   # offline harvest regressions plus optional local replay over forked state
FOUNDRY_PROFILE=ci forge test
```

See the [Base Sepolia evidence packet](base-sepolia-runbook.md#readiness-record) for the separation between
build checks, target execution, authorization and release evidence.

## 2. Bytecode Size & EIP-170 Headroom (`solc 0.8.28`, `shanghai`)

| Contract | Profile | Runtime Size (B) | EIP-170 Limit (B) | Runtime Margin (B) | Initcode Size (B) |
|---|---|---:|---:|---:|---:|
| `PopperRegistry` | default (`src/`) | 21,361 | 24,576 | 3,215 | 21,720 |
| `CanaryPreimageFalsifier` | default (`src/`) | 723 | 24,576 | 23,853 | 751 |
| `KeyCompromiseFalsifier` | default (`src/`) | 1,501 | 24,576 | 23,075 | 1,529 |
| `OnChainInvariantFalsifier` | default (`src/`) | 2,305 | 24,576 | 22,271 | 2,333 |
| `SignedReleaseFalsifier` | default (`src/`) | 2,889 | 24,576 | 21,687 | 2,917 |
| `PopperTrustGate` | `extensions` | 3,823 | 24,576 | 20,753 | 3,851 |
| `HuntCommitEscrow` | `extensions` | 2,701 | 24,576 | 21,875 | 3,068 |
| `HuntPool` | `extensions` | 17,477 | 24,576 | 7,099 | 19,694 |
| `RegistrySolvencyFalsifier` | `extensions` | 4,764 | 24,576 | 19,812 | 4,792 |
| `CoUnderwritingPool` | `extensions` | 15,931 | 24,576 | 8,645 | 18,774 |

All 5 core contracts (plus `RegistrySolvencyFalsifier`) contain **zero** `SELFDESTRUCT` (`0xff`), `DELEGATECALL`
(`0xf4`), `CALLCODE` (`0xf2`), `CREATE` (`0xf0`), and `CREATE2` (`0xf5`) opcodes (verified statically by
`tools/verify-deployment.test.mjs` and `test-extensions/RegistrySolvencyFalsifier.t.sol`).

### `PopperTrustGate.Policy` fields added at the end of the tuple

The `evaluate` and `enforce` selectors changed with the tuple type. Bits 0 to 11 are unchanged. Zero skips a field.

| Field | Fail bit | Check |
|---|---|---|
| `bytes32 expectedClaimHash` | 12 `FAIL_CLAIM_HASH` | `keccak256(bond.claimParams)` |
| `bytes32 expectedSpecHash` | 13 `FAIL_SPEC_HASH` | `bond.specHash` |
| `address requiredClaimant` | 14 `FAIL_CLAIMANT_MISMATCH` | `bond.claimant` |
| `uint96 maxCommitDepositWei` | 15 `FAIL_COMMIT_DEPOSIT_HIGH` | `bond.commitDepositWei` upper bound |

Bit 16 `FAIL_VAULT_UNPINNED` has no field of its own: it is set when `requiredVault` is zero while a minimum principal,
live value or survival is non-zero (design section 12 item 18). It fails the policy, whatever the bond.

## 3. Measured Test Coverage (`forge coverage`)

Measured on Foundry v1.5.1, without the invariant suites (they do not compile for coverage, which turns the optimizer
off) and without the gas-floor and gas-benchmark suites (instrumentation changes gas):

```bash
forge coverage --skip 'test/invariant/*' --no-match-contract 'GasFloor|VerifierGasBenchmark' --report summary   # src/, script/
FOUNDRY_PROFILE=extensions forge coverage --report summary                                                      # extensions/
```

| File | Lines | Statements | Branches | Functions |
|---|---:|---:|---:|---:|
| `src/PopperRegistry.sol` | 100.00% (284/284) | 99.51% (410/412) | 100.00% (76/76) | 100.00% (31/31) |
| `src/falsifiers/CanaryPreimageFalsifier.sol` | 100.00% (8/8) | 100.00% (16/16) | 100.00% (3/3) | 100.00% (2/2) |
| `src/falsifiers/KeyCompromiseFalsifier.sol` | 100.00% (12/12) | 100.00% (20/20) | 100.00% (4/4) | 100.00% (3/3) |
| `src/falsifiers/OnChainInvariantFalsifier.sol` | 100.00% (32/32) | 100.00% (61/61) | 100.00% (15/15) | 100.00% (5/5) |
| `src/falsifiers/SignedReleaseFalsifier.sol` | 100.00% (21/21) | 100.00% (34/34) | 100.00% (7/7) | 100.00% (3/3) |
| `src/libraries/MerkleLib.sol` | 100.00% (11/11) | 100.00% (13/13) | 100.00% (1/1) | 100.00% (3/3) |
| `src/libraries/SafeCalls.sol` | 100.00% (12/12) | 100.00% (23/23) | 100.00% (3/3) | 100.00% (2/2) |
| `src/libraries/StrictSig.sol` | 100.00% (11/11) | 100.00% (19/19) | 100.00% (3/3) | 100.00% (1/1) |
| `script/Deploy.s.sol` | 98.48% (65/66) | 98.84% (85/86) | 87.88% (29/33)* | 100.00% (4/4) |
| `extensions/PopperTrustGate.sol` | 100.00% (52/52) | 100.00% (72/72) | 100.00% (22/22) | 100.00% (4/4) |
| `extensions/HuntCommitEscrow.sol` | 100.00% (23/23) | 100.00% (32/32) | 100.00% (8/8) | 100.00% (6/6) |
| `extensions/HuntPool.sol` | 100.00% (146/146) | 99.57% (231/232) | 97.87% (46/47) | 100.00% (16/16) |
| `extensions/RegistrySolvencyFalsifier.sol` | 100.00% (215/215) | 100.00% (310/310) | 100.00% (51/51) | 100.00% (17/17) |
| `extensions/CoUnderwritingPool.sol` | 100.00% (270/270) | 100.00% (385/385) | 100.00% (91/91) | 100.00% (19/19) |

\*The 4 unhit branches in `script/Deploy.s.sol` are the unreachable false paths of the three post-constructor echo
`require`s and the warning for `ALLOW_CONTRACT_SINK=1` with a sink that has no code (the one unhit line).

## 4. Cold-State Verifier Gas Benchmarks (Design Q2 / Research A8)

Measured in `test/Registry.VerifierGasBenchmark.t.sol` on Shanghai (`solc 0.8.28`, `optimizer_runs = 20000`) with
`vm.cool()` on storage slots plus a `-5,000` live EIP-2929 cold-account adjustment (`+2,500` cold `EXTCODEHASH(verifier)`
+ `+2,500` cold `EXTCODEHASH(target)`):

| Verifier (Worst-Case Valid Input) | `isFalsified` (cold-slot) | `VERIFIER_GAS` (300k) Live Headroom | Total Tx Gas (`tranche=15%`) | `500k` Tx Budget Live Headroom |
|---|---:|---:|---:|---:|
| `CanaryPreimageFalsifier` (1,024 B non-zero) | 1,566 | 293,434 | 191,414 | 303,586 |
| `KeyCompromiseFalsifier` (65 B canonical sig) | 5,112 | 289,888 | 179,294 | 315,706 |
| `SignedReleaseFalsifier` (depth-32 Merkle + sig) | 24,993 | 270,007 | 221,887 | 273,113 |
| `OnChainInvariantFalsifier` (512 B + 1-SLOAD target) | 6,653 | 288,347 | 223,040 | 271,960 |
| `OnChainInvariantFalsifier` (512 B + ~144k heavy target) | 147,944 | 147,056 | 364,331 | 130,669 |
| `BenchGroth16Verifier` (4-pair BN254 + 1 pubInput) | 192,974 | 102,026 | 369,121 | 125,879 |
| `BenchGroth16Verifier` (4-pair BN254 + 2 pubInputs / SP1) | 200,284 | 94,716 | 376,938 | 118,062 |
| `BenchGroth16Verifier` (4-pair BN254 + 5 pubInputs / RISC0) | 222,332 | 72,668 | 400,217 | 94,783 |

**Caveat for Phase-2 ZK Verifiers:** The 400.2k total tx figure assumes compact hashed 32-byte `claimParams`. Storing a
full `MAX_CLAIM_PARAMS = 2048`-byte statement adds ~132k cold SLOAD gas and requires a higher tx gas limit (above 500k).
Precompile pricing (`0x01`, `0x06`, `0x07`, `0x08`) must still be verified on the exact target L2 (`docs/deployment-checklist.md`, `docs/base-sepolia-runbook.md`).

## 5. Static Analysis Triage (`slither-analyzer 0.11.6`)

### Core (`src/` including `src/libraries/` — 21 contracts, 102 detectors)

| Impact | Detector | Location | Triage Verdict |
|---|---|---|---|
| High | `reentrancy-balance` | `PopperRegistry._deposit` (`src/PopperRegistry.sol#523-557`) | **False positive (benign by design).** `_deposit` is `private`, reachable only from `nonReentrant` `createBond`/`topUp`. Measuring `vault.balanceOf(this)` before and after `vault.deposit` is the intentional D22 share-accounting invariant; `ReentrancyGuard` blocks all 12 mutators on re-entry (`test/Registry.Adversarial.t.sol`). |
| Medium | `reentrancy-no-eth` | `PopperRegistry._deposit` -> view functions (`getBond`, `isChallenged`, `slashableAssets`, `survivalCapitalSeconds`) | **Accepted residual (T15: read-only reentrancy).** State-changing re-entry is blocked by `ReentrancyGuard`. External integrators must not read registry views from inside a vault/asset callback they trigger. |
| Medium | `incorrect-equality` | `PopperRegistry._deposit`, `_skim`, `_vaultAsset`, `harvestYield` | **False positive.** All flagged comparisons are `== 0` guards (`received == 0`, `feeAssets == 0`, `feeShares == 0`, `w == 0`, `harvested == 0`), never exact token-balance equality traps. |
| Low | `timestamp` | `PopperRegistry` timing comparisons | **Accepted by design (D7).** Seconds-based timestamps are required for portable L2 maturity (10 min), reveal window (24 h), unbonding (>= 14 d), and rate-cap clamping (`90 d`); sequencer timestamp assumptions are documented in `docs/deployment-checklist.md` §3. |
| Low | *(manual review)* 1-s boundary mismatch | `PopperRegistry.commitChallenge` (`src/PopperRegistry.sol#287`) vs `settle` (`#240`) | **Accepted (frozen core).** `commitChallenge` checks `block.timestamp < b.unbondReadyAt` while `settle` checks `<=`; a commit at exact `unbondReadyAt` does not extend `holdUntil`, and its ETH deposit is refunded via `resolveCommit` once `settle` closes the bond. |
| Info | `assembly`, `low-level-calls`, `naming-convention`, `too-many-digits` | `PopperRegistry._isDelegated`, `SafeCalls.staticWord`, `StrictSig.recover`, `withdrawEth`, immutables | **Intentional.** Memory-safe EIP-7702 3-byte prefix check, gas-bounded return-bomb-safe `staticcall` (`SafeCalls`), canonical 65-byte signature parsing (`StrictSig`), pull-only ETH transfer with CEI + `nonReentrant`, `SCREAMING_SNAKE_CASE` immutables. |

### Extensions (`extensions/` — 25 contracts, 102 detectors)

**0 High, 0 Medium** findings (`--fail-medium` enforced with zero exclusions in CI; `RegistrySolvencyFalsifier.sol` has **0 High, 0 Medium, 0 Low**).

| Impact | Detector | Location | Triage Verdict |
|---|---|---|---|
| Low | `reentrancy-benign` | `HuntPool.revealAndFalsify`, `CoUnderwritingPool.launchBond` / `finalize` | **Benign by design.** `nonReentrant`, state written before external calls to immutable `PopperRegistry`, and exact credit/balance-delta accounting. |
| Low | `timestamp` | `HuntPool` deadline / `holdUntil`, `CoUnderwritingPool` funding/term/finalize checks | **Accepted by design.** Mirrors `PopperRegistry` D7/D16 timestamp semantics. |
| Info | `assembly`, `cyclomatic-complexity`, `naming-convention`, `too-many-digits` | `RegistrySolvencyFalsifier` scratch-space `staticcall` helpers, `PopperTrustGateLib.evaluate`, `CoUnderwritingPool` constructor/`finalize`, `HuntPool`/`HuntCommitEscrow`/`CoUnderwritingPool` immutables, `CoUnderwritingPool._isDelegated`, `predictCommitter` | **Intentional.** Memory-safe return-bomb-proof raw `staticcall`s; flat policy evaluator; explicit validation/waterfall; `SCREAMING_SNAKE_CASE` immutables; `type(HuntCommitEscrow).creationCode` literal inside `CREATE2` initcode hash. |

## 6. Architecture, State Machine & Actor Privilege Matrix

### Bond Lifecycle State Machine (`PopperRegistry`)

```mermaid
stateDiagram-v2
    [*] --> ACTIVE: createBond (ERC-4626 deposit, D22)
    ACTIVE --> ACTIVE: topUp / skimYield / harvestYield / commitChallenge
    ACTIVE --> UNBONDING: initiateUnbond (claimant only, irreversible D15, SCD frozen)
    UNBONDING --> UNBONDING: skimYield / commitChallenge (extends holdUntil if now < unbondReadyAt)
    ACTIVE --> FALSIFIED: revealAndFalsify (valid proof, ledger credits only, D11/D12)
    UNBONDING --> FALSIFIED: revealAndFalsify (valid proof, ledger credits only, D11/D12)
    UNBONDING --> WITHDRAWN: settle (now > unbondReadyAt and now > holdUntil, tolerant skim D14)
    FALSIFIED --> [*]
    WITHDRAWN --> [*]
```

### Pull-Payment & External-Call Isolation

```mermaid
flowchart LR
    C[Claimant / Payer] -->|ERC-20 asset| R[PopperRegistry]
    R -->|deposit| V[ERC-4626 Vault]
    V -->|vault shares| R
    H[Hunter] -->|ETH deposit + commitHash| R
    H -->|proof + salt| R
    R -->|gas-capped staticcall 300k| F[IFalsifier]
    R -.->|ledger credit only on slash/settle| L[(shareCredits / ethCredits)]
    L -->|withdrawShares / withdrawEth / sweepFees| Rec[Claimant / Hunter / FEE_SINK]
```

### Actor & Privilege Matrix

| Function | Caller Restriction | External Calls | Modifies State | Reentrancy Guard |
|---|---|---|---|---|
| `createBond` | Permissionless (caller becomes `claimant`) | Vault `asset()` (capped), ERC-20 `transferFrom`/`forceApprove`, Vault `deposit`/`balanceOf`/`convertToAssets` | `_bonds`, `bondCount` | `nonReentrant` |
| `topUp` | Permissionless (stake belongs to `claimant`) | `_skim` capped views + deposit calls | `_bonds` (shares, principal, baseline, SCD), `shareCredits[FEE_SINK]` | `nonReentrant` |
| `skimYield` | Permissionless | Vault `convertToAssets` & `convertToShares` (500k cap each) | `_bonds` (shares, baseline, `lastSkimAt`), `shareCredits[FEE_SINK]` | `nonReentrant` |
| `harvestYield` | `bond.claimant` only (`ACTIVE` only) | `_skim` + Vault `previewWithdraw`, `convertToShares`, `convertToAssets` (500k cap each) | `_bonds` (shares, baseline), `shareCredits[claimant]` | `nonReentrant` |
| `initiateUnbond` | `bond.claimant` only (`ACTIVE` only) | None | `_bonds` (state, `unbondReadyAt`, SCD) | `nonReentrant` |
| `settle` | Permissionless (`UNBONDING`, `now > unbondReadyAt && now > holdUntil`) | Tolerant `_skim` (up to 2 capped views; failure ignored) | `_bonds` (state, shares=0, `closedAt`), `shareCredits[claimant]` | `nonReentrant` |
| `commitChallenge` | Permissionless (payable exact `commitDepositWei`) | None (`extcodehash` only) | `_commits`, `_bonds` (`challengeDeadline`, `holdUntil`) | `nonReentrant` |
| `revealAndFalsify` | Committing `hunter` (`msg.sender` bound in hash) | `IFalsifier.isFalsified` (`STATICCALL`, 300k cap, strict 32-byte bool) | `_commits` (delete), `_bonds` (terminal `FALSIFIED`), `shareCredits`, `ethCredits` | `nonReentrant` |
| `resolveCommit` | Permissionless | None (`extcodehash` only) | `_commits` (delete), `ethCredits[hunter or BURN]` | `nonReentrant` |
| `withdrawShares` | Credit holder (`shareCredits[vault][msg.sender]`) | Share token `balanceOf`, `safeTransfer`, `balanceOf` (unbounded gas) | `shareCredits` (CEI before transfer) | `nonReentrant` |
| `withdrawEth` | Credit holder (`ethCredits[msg.sender]`) | Low-level ETH `call{value: amount}("")` | `ethCredits` (CEI before call) | `nonReentrant` |
| `sweepFees` | Permissionless (always pushes to immutable `FEE_SINK`) | Share token `balanceOf`, `safeTransfer`, `balanceOf` (unbounded gas) | `shareCredits[vault][FEE_SINK] = 0` (CEI before transfer) | `nonReentrant` |

**Zero privileged / admin / owner / governance / pauser functions exist anywhere in `src/` or `extensions/`.**

## 7. Locked Owner Decisions & Remaining Pre-Mainnet Gates

See `docs/superpowers/specs/2026-12-16-popper-core-design.md` section 12 for full rationale (locked 2026-12-17, items 15 to 19 on 2026-12-24):
- **Q1 (Target chain & bounds — DECIDED):** Primary v1 launch on **Base (OP Stack)** (`REVEAL_WINDOW = 24 hours`, `MIN_COMMIT_DEPOSIT = 0.005 ether`, `MAX_COMMIT_DEPOSIT = 1 ether`); Arbitrum deferred to a separate `48 hours` deployment after live `SequencerInbox` check.
- **Q2 (`VERIFIER_GAS` — DECIDED):** Keep `300_000`; Phase-2 ZK verifiers use compact 32-byte `claimParams`, with target-L2 precompile gas (`0x01`/`0x06`/`0x07`/`0x08`) checked pre-deploy.
- **Q3 (`FEE_SINK` & legal counsel — DEFERRED TO PRE-MAINNET):** Planned Gnosis Safe multisig (or immutable splitter to Safes) passed at deploy time via `FEE_SINK` env var (`ALLOW_CONTRACT_SINK=1`); no real ETH address committed in-repo. Final multisig address and legal counsel review (SPEC §5.8) are pre-mainnet gates, not blockers for code freeze, testnet soak, or external audits.
- **D1 / Q4 / Q5 / Q6 / Q7 / Q8 / Q10 / Q12 — DECIDED:** Single-claimant core; insider-provable framing accepted; keep `MAX_TRANCHE_BPS = 1500`, `MIN_UNBONDING = 14d`, `MAX_SKIM_ELAPSED = 90d`, `MAX_YIELD_BPS_PER_YEAR = 10000`; physical goods out of v1; `extensions/` as MIT public-good reference wrappers; `docs/SPEC.md` preserved as historical brief.
- **Extension economics (DECIDED 2026-12-24, items 15 to 18):** `launchBond` takes `minUnderwritten`; `MAX_FUNDING_PERIOD = 180 days`; underwriters can withdraw until the launch; the gate fails an economic minimum without a pinned vault. Not adopted: a claim check at launch and a deadline cap for `HuntPool`.
- **Audit Scope (DECIDED, extended 2026-12-24, item 19):**
  - **Wave 1:** `src/` (1,203 LOC) + `extensions/PopperTrustGate.sol` (245 LOC) + `script/Deploy.s.sol` + `tools/verify-deployment.mjs` + `client/`.
  - **Wave 2:** `extensions/HuntPool.sol` + `extensions/HuntCommitEscrow.sol` (518 LOC) + `extensions/RegistrySolvencyFalsifier.sol` (544 LOC) + `extensions/CoUnderwritingPool.sol` (722 LOC) before promoting those extensions for real value, plus `tools/watch-bonds.mjs` (2,625 LOC), `tools/popper-cli.mjs` (1,332 LOC), `tools/popper-keeper.mjs` (760 LOC), `tools/deploy-plan.mjs` (343 LOC), `tools/lib/cli-builders.mjs` (283 LOC), `tools/lib/reveal-rule.mjs` (74 LOC), `tools/lib/is-main.mjs` (36 LOC), `tools/lib/args.mjs` (13 LOC), `tools/lib/proof-rule.mjs` (38 LOC), `tools/lib/closed-output.mjs` (29 LOC), `tools/lib/pinned-source.mjs` (107 LOC), `tools/popper-claim.mjs` (426 LOC), `tools/popper-cert.mjs` (441 LOC), `tools/popper-tx.mjs` (297 LOC), `tools/popper-pools.mjs` (1,639 LOC), `tools/solvency-witness.mjs` (759 LOC), `tools/target-probe.mjs` (896 LOC), `tools/rehearse-local.mjs` (681 LOC), `script/DeployExtensions.s.sol` (87 LOC) and `script/DeployTestVault.s.sol` (230 LOC).
- **Frozen Core Boundary Note (Low):** `src/PopperRegistry.sol:287` (`commitChallenge`) checks `block.timestamp < b.unbondReadyAt` while `settle` (`src/PopperRegistry.sol:240`) checks `<=`; a commit landing at exact `unbondReadyAt` does not extend `holdUntil`, and its ETH deposit is refunded via `resolveCommit` once `settle` closes the bond.
- **Remaining Pre-Mainnet Gates (§11b):** Two independent human audits of final bytecode, `>= 10^6` invariant runs per property on the audit-freeze commit, public testnet soak + bounty (Base Sepolia), dogfood solvency bond, per-chain execution of `docs/deployment-checklist.md`, and Q3 multisig + legal counsel sign-off.
