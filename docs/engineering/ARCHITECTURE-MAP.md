# PopperCert Architecture Map

One-page map of system layers, trust boundaries, and canonical tool/page selection. For exact file lists and targeted test commands, see [COMPONENT-INDEX.md](COMPONENT-INDEX.md). For current status and blockers, see [STATE.md](STATE.md).

## 1. System Layers and Trust Boundaries

```text
+---------------------------------------------------------------------------+
| ON-CHAIN: FROZEN V1 CORE (src/, Shanghai EVM, solc 0.8.28, Wave 1)        |
|  PopperRegistry.sol (singleton, zero-admin, pull-only credits)            |
|   ├── SafeCalls (gas-bounded staticcall), StrictSig (low-s), MerkleLib    |
|   └── 4 Phase-1 IFalsifier contracts:                                     |
|       CanaryPreimage | KeyCompromise | SignedRelease | OnChainInvariant   |
+---------------------------------------------------------------------------+
         ^  read / deposit / commit-reveal / pull credits
         |
+---------------------------------------------------------------------------+
| ON-CHAIN: ISOLATED EXTENSIONS (extensions/, Shanghai, outside src/)       |
|  Wave 1: PopperTrustGate (stateless policy evaluator, 17 fail bits)       |
|  Wave 2: HuntPool + HuntCommitEscrow (CREATE2 commit isolation)           |
|          CoUnderwritingPool (sponsor first-loss + underwriter pool)       |
|          RegistrySolvencyFalsifier (dogfood share/ETH solvency verifier)  |
+---------------------------------------------------------------------------+
         ^  read-only JSON-RPC (2 independent endpoints, pinned block)
         |  (NO key handling, NO signing, NO live broadcast anywhere below)
         |
+----------------------------------+  +-------------------------------------+
| STATIC BROWSER CLIENT (client/)  |  | OPERATOR CLIs & SDK (tools/, sdk/)  |
|  Zero deps, no build, CSP-locked |  |  Node 22 stdlib, zero external deps |
|  Core pages: #/ #/bond/:id       |  |  Shared libs:                       |
|   #/claimant #/hunt #/tx         |  |   client/js/strict-json.js (OT4)    |
|   #/certificate                  |  |   tools/lib/pinned-source.mjs       |
|  Extra pages (routes.js):        |  |   tools/lib/closed-output.mjs       |
|   #/account #/deadlines #/create |  |   tools/lib/reveal-rule.mjs         |
|   #/discover #/prepare #/export  |  |   tools/lib/proof-rule.mjs          |
|   #/extensions #/verify (offline)|  |  Independent Python cert verifier:  |
|  Re-exported via sdk/index.mjs   |  |   tools/py/popper_cert_verify.py    |
+----------------------------------+  +-------------------------------------+
         |                                      |
         +---- unsigned tx / Safe batch / cast commands (reviewed offline
               with tools/popper-tx-review.mjs, signed by external wallet) ---+
```

### Core Protocol Invariants (Enforced On-Chain)

- **State machine:** `NONE -> ACTIVE -> UNBONDING -> WITHDRAWN`; `ACTIVE | UNBONDING -> FALSIFIED`. `initiateUnbond` is irreversible (D15); `isChallenged` is derived from `block.timestamp <= challengeDeadline` (D2).
- **Challenge window & holdback (D7, D16, D23):**
  - `COMMIT_MATURITY = 600s` (10 min), `REVEAL_WINDOW = 86,400s` (24 h on Base/OP Stack), `MIN_UNBONDING = 14 days`, `MAX_UNBONDING = 365 days`.
  - Commitment hash binds `("POPPER/Commit/v1", chainId, registry, bondId, hunter, proofDigest, salt)` with `proofDigest = keccak256(salt || proof)`.
  - Only commits made while `UNBONDING` with `block.timestamp < unbondReadyAt` extend `holdUntil`; `settle()` requires strict `block.timestamp > unbondReadyAt && block.timestamp > holdUntil`. (Known frozen Low boundary: commit at exact `unbondReadyAt` does not extend `holdUntil` and refunds via `resolveCommit` after `settle`.)
  - Unrevealed commits burn to `0x...dEaD` after deadline unless bond closed inside window or verifier codehash changed (refund).
- **Verifier & vault safety (D13, D14, D22):** `VERIFIER_GAS = 300,000` and `VAULT_VIEW_GAS = 500,000` with `64/63 + 10,000` gas floor; EIP-7702 `0xef0100` verifiers refused at creation; `extcodehash` pinned; reveal tx budget `>= 500,000` gas (up to ~800k at 2048B `claimParams`).
- **Accounting & solvency (D4, D5, D11, D12, D21):** Rate-capped HWM yield skim (`10%` fee, max `10,000 bps/yr`, `90d` cap); slash split `3%` fee sink + `0..15%` burn tranche + remainder to hunter (pull-only credits). Per-vault `vault.balanceOf(reg) >= sum(bond.shares) + sum(shareCredits)` and ETH `balance >= sum(live commits) + sum(ethCredits)`.

## 2. Overlapping Tools and Pages Reconciliation Guide

The repository retains Wave 2 foundational CLIs alongside newer specialized tools (currently in no audit wave). No unique capability was deleted; use this table to pick the right entry point immediately.

| Workflow | Wave 1/2 Canonical Tool | Newer Specialized Tool(s) (No Wave) | When to use which |
|---|---|---|---|
| Claimant create / top-up / lifecycle | `tools/popper-cli.mjs claimant` | `tools/popper-bond.mjs`, `tools/popper-claim-doc.mjs`, `tools/popper-backup.mjs`, `tools/popper-release.mjs` | Use `popper-cli` for Wave 2 `cast` commands; use `popper-bond preflight` for blocker analysis and Safe batches, `popper-bond mine` to track claimant bonds, `popper-backup` for strict canary backup verification. |
| Hunter discovery & commit tracking | `tools/popper-cli.mjs hunter` | `tools/popper-hunt.mjs`, `tools/popper-journal.mjs` | Use `popper-hunt` to scan/filter bonds and test predicates; use `popper-journal` to monitor backup deadlines and recover lost commit hashes from logs; ALWAYS use `popper-cli hunter reveal` for core reveals. |
| Unsigned tx export, review & tracking | `tools/popper-tx.mjs` | `tools/popper-ext-tx.mjs`, `tools/popper-tx-review.mjs`, `tools/popper-track.mjs` | Use `popper-tx export` for 13 core actions, `popper-ext-tx export` for 19 extension actions (no reveals), `popper-tx-review` offline before signing any export/Safe batch, and `popper-track wait` in scripts needing blocking finality (exit 0 only on confirmed+effect). |
| Extensions (HuntPool, CoPool, Gate) | `tools/popper-pools.mjs` | `tools/verify-extension.mjs`, `tools/popper-policy.mjs`, `tools/popper-pool-keeper.mjs`, `tools/popper-ext-tx.mjs` | ALWAYS run `verify-extension.mjs --deploy-tx` before trusting an extension address (`popper-pools` does not check bytecode). Use `popper-pools hunt reveal` for HuntPool reveals; use `popper-policy` for code-checked gate evaluation. |
| Keepers & watchers | `tools/popper-keeper.mjs`, `tools/watch-bonds.mjs` | `tools/popper-pool-keeper.mjs`, `tools/watch-resume.mjs` | Use `popper-keeper` for core due actions (`--unsigned` supported) and `popper-pool-keeper` for extension pools. Use `watch-resume run` + `status` in production/soak for durable checkpointing and restart reorg recovery around `watch-bonds`. |
| Certificates & independent verification | `tools/popper-cert.mjs` | `tools/popper-verify.mjs`, `tools/popper-verify-current.mjs`, `tools/popper-anchor.mjs`, `tools/popper-cert-manifest.mjs`, `tools/py/popper_cert_verify.py` | Use `popper-cert export` to produce a `popper-certificate/v1`. Use `popper-verify report` for the 4-part offline report (matching `#/verify` byte-for-byte) and `popper_cert_verify.py` for independent Python cross-checks. |
| Accounting & backup security | `tools/solvency-witness.mjs` | `tools/popper-ledger.mjs`, `tools/popper-seal.mjs`, `tools/gen-vectors.mjs` | Use `solvency-witness` to build an on-chain solvency proof; use `popper-ledger` for full 11-event ledger replay and solvency verification; use `popper-seal` for opt-in scrypt + AES-256-GCM encrypted backup copies; use `gen-vectors` for cross-language protocol vectors. |
| Deployment & readiness | `tools/verify-deployment.mjs` (Wave 1), `tools/deploy-plan.mjs`, `tools/target-probe.mjs`, `tools/rehearse-local.mjs` | `tools/build-manifest.mjs`, `tools/deploy-evidence.mjs`, `tools/deploy-plan-extensions.mjs`, `tools/popper-doctor.mjs`, `tools/popper-config-check.mjs` | Run `popper-doctor`, `build-manifest --check`, `deploy-plan`, `target-probe`, `verify-deployment --strict --deploy-tx --fee-sink-kind`, `deploy-evidence`, and `client/tools/pin-registry.mjs --report`. |
| Browser certificate pages | `#/certificate` (`views-cert.js`) | `#/verify` (`views-verify.js`), `#/export` (`views-export.js`) | `#/certificate` = quick single verdict + optional 2-RPC block-hash fetch; `#/verify` = 100% offline 4-part report + JSON download; `#/export` = live `eth_getProof` certificate builder. |
| Browser claimant & hunter pages | `#/claimant`, `#/hunt` (`views.js`) | `#/create`, `#/prepare`, `#/discover`, `#/deadlines`, `#/account`, `#/extensions` | Built-in pages stay intact for Wave 1 continuity; extra pages registered in `client/js/routes.js` (`PUBLISH_EXTRA_PAGES = true`) provide guided workflows and all 8 are verified in headless Chrome (`client/e2e/routes-e2e.mjs`). |

## 3. Shared Consolidation Primitives

- **Strict JSON (duplicate-key & depth rejection):** `client/js/strict-json.js` (`parseStrictJson`, `hasDuplicateJsonKey`) shared across `client/` and `tools/`.
- **Pinned multi-endpoint reads & log scan:** `tools/lib/pinned-source.mjs` (`Sources`, `pinBlock`, `scanLogs`, `coversDeployment`, Wave 2) shared by `solvency-witness`, `popper-ledger`, and `watch-resume`.
- **Closed pipe handling:** `tools/lib/closed-output.mjs` (`CLOSED_PIPE_CODES`, `isClosedPipeError`, `ignoreClosedOutput`, `stopOnClosedOutput`) shared with `tools/lib/quiet-pipe.mjs`.
- **Reveal & proof guards:** `tools/lib/reveal-rule.mjs`, `tools/lib/proof-rule.mjs`, `tools/lib/is-main.mjs`, `tools/lib/args.mjs`.
