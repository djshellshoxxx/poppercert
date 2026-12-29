# PopperCert Persistent Engineering State

Single compact ledger of repository consolidation status, frozen pins, resolved engineering decisions, verification evidence, and remaining external release blockers.

> **Status:** Pre-audit, not deployed on any public network, no real funds. All reviews and tests below are engineering verification, not an independent human audit.

## 1. Frozen Core & Toolchain Pins (Unchanged)

- `HEAD:src` tree hash: `b795854cae81b53a6b9c5cf65d79faa7ce6612be`
- `PopperRegistry` runtime SHA-256 (`jq -rj '.deployedBytecode.object'`): `14e0169692a85ad7a63ab623af80f202e4c3218d41fbf992d4cb3cdcff0d7f9d` (21,361 B; EIP-170 headroom 3,215 B)
- Phase-1 verifier codehashes:
  - `CanaryPreimageFalsifier`: `0xe0c145df87d2d98ed57c57a0129acca7aae460a3efe306546d9c0434b55310c6` (723 B)
  - `KeyCompromiseFalsifier`: `0x2fe13953e45f9762f98f6a9ffe76fc5d4c8ec65636d1d6638475bd802d904371` (1,501 B)
  - `SignedReleaseFalsifier`: `0xea7679698129e0d68faa1cbf95deba3d21c4e6c700ee351aaeee65f5db22881f` (2,889 B)
  - `OnChainInvariantFalsifier`: `0x158f19dae3dbc00beecd79c5f6b0973ae97299d8ba3791560f2fe0c7ddf1d415` (2,305 B)
- `RegistrySolvencyFalsifier` (extensions profile, unaudited): `0x5eb0c4c06f6c49da335d1d18ca3e27d0f169ec6d2343000b5001d3d3842215ec` (4,764 B)
- Toolchain: Foundry `v1.5.1`, `solc 0.8.28` (`shanghai`, `optimizer_runs=20000`, `via_ir=false`, `bytecode_hash=none`, `cbor_metadata=false`), OZ `5.6.1`, Slither `0.11.6`, Node `v22.x`.
- `client/tiers.json`: unpinned (`registries: []`, `vaults: []`).

## 2. PR and Branch Consolidation Record

| PR / Branch | Status | Summary |
|---|---|---|
| PR #15 (`nodata/confident-fermi-f6rf3k`) | Merged (`ff1091f`) | Claimant/hunter/cert/extension/readiness tooling, 8 extra browser pages, Python verifier, 41 schemas, 11 guides, SDK surface. |
| PR #17 (`nodata/intelligent-turing-t14b9z`) | Merged (`85308c7`) | Completed deferred post-#15 items: shared `client/js/strict-json.js` duplicate-key rejection across Wave 2 tools (closing OT4), runbook `--deploy-tx` / `--fee-sink-kind` / `--report`, expanded `README.md` links, audit-scope LOC refresh. |
| PR #18 (`nodata/youthful-johnson-rjstep`) | Merged (`43ab863`) | Completed all 5 independent check packages on top of `pinned-source.mjs`: ledger replay (`popper-ledger`), offline tx/Safe review (`tx-decode`, `tx-review`, `popper-tx-review`), cross-language protocol vectors (`gen-vectors`, `protocol-vectors-v1.json`), opt-in sealed backups (`popper-seal`, scrypt + AES-256-GCM), and durable watcher restart/health (`watch-resume`, `checkpoint.mjs`). |
| Consolidation PR (`chore/p1-p3-consolidation-and-completion`) | Final consolidation PR | P1 efficiency layer (`AGENTS.md`, `docs/engineering/*`, `quiet-pipe`/`closed-output` unification, `popper-doctor` `gen-vectors` check) and P3 completion (`#/verify` offline banner fix, `#/export` Chrome E2E, all 7 `client/tools/` CLI contract todos resolved to 0, `CI_REQUIRE_PYTHON` guard, stale doc fixes). |
| Stale merged branches | Cleaned on remote | Deleted verified ancestors of `main`: `chore/pre-audit-finishes`, `claude/amazing-babbage-uxjd6k`, `claude/sleepy-sagan-2sy4ao`, `feat/client-discovery-claimant-ux`, `nodata/confident-fermi-f6rf3k`, `nodata/intelligent-turing-t14b9z` (`nodata/youthful-johnson-rjstep` and consolidation branch removed post-merge). |

## 3. Autonomous Engineering Decisions and Rationale

1. **Preserved overlapping tools with explicit canonical routing rather than deleting Wave 2 tools:** Wave 2 tools (`popper-cli`, `popper-tx`, `popper-pools`, `watch-bonds`, `popper-cert`) are in the owner-locked audit scope (`docs/audit-prep.md`), while newer specialized tools are in no wave. Deleting or rewriting Wave 2 tools would invalidate audit-scope continuity; instead, shared primitives (`strict-json.js`, `pinned-source.mjs`, `closed-output.mjs`) remove code duplication and `ARCHITECTURE-MAP.md` documents clear canonical selection.
2. **Kept `deploy/build-manifest.json` v1 core-only:** `docs/schemas/build-manifest.schema.json` enforces `additionalProperties: false` and a 5-contract frozen-core contract. Extension bytecode hashes and immutable offsets are already deterministically pinned and CI-checked in `client/js/extensions-code.js` (`node client/tools/gen-extensions-code.mjs --check`).
3. **Kept `CoUnderwritingPool` out of `script/DeployExtensions.s.sol`:** `DeployExtensions.s.sol` is inside audit scope and explicitly excludes `CoUnderwritingPool` because its large config should be reviewed per instance rather than assembled from loose env vars. Deployed instances are verified with `tools/verify-extension.mjs --kind CoUnderwritingPool --deploy-tx`.
4. **Kept `PUBLISH_EXTRA_PAGES = true`:** All 8 extra browser pages are pre-audit/unpinned (`client/tiers.json` has `registries: []`), verified in headless Chrome (`client/e2e/routes-e2e.mjs`), and now free of the `#/verify` stale chain-data banner bug. Holding them back remains a one-constant toggle (`client/js/routes.js`).
5. **Eliminated all 7 CLI contract `.todo` entries safely:** Added `--help`/`-h` and unknown-flag exit-2 guards to `client/tools/{gen-extensions-abi,gen-storage-layout,verifier-codehashes,capture-fixture}.mjs` (plus `isMain` on `capture-fixture.mjs`) and classified `client/tools/phase1.mjs` as a library module, so no script in `client/tools/` mutates files on `--help` or bad arguments.

## 4. Verification Baselines

Verified on `chore/p1-p3-consolidation-and-completion` with frozen core unchanged:

- **Formatting (`forge fmt --check`):** pass across `src`, `test`, `script`, `test-realvault`, `extensions`, `test-extensions`, `test-fork`.
- **Foundry suites:**
  - Default (`forge test`, including `RegistryHoldBoundaryTest` 12, `RegistryCommitTest` 29, `RegistrySequencerTest` 32, `RegistryGasFloorTest` 8, `RegistryInvariantTest` 12, `RegistryThesisInvariantTest` 8): `416 passed, 0 failed`.
  - Extensions (`FOUNDRY_PROFILE=extensions forge test`): `141 passed, 0 failed`.
  - Real-vault integration (`FOUNDRY_PROFILE=realvault forge test`): `80 passed, 0 failed`.
  - Fork (`FOUNDRY_PROFILE=fork forge test`, no `FORK_RPC_URL` set): `5 passed, 7 skipped`.
- **Static analysis (Slither `0.11.6`, `--fail-medium`):** pass on `src/` (with documented exclusions) and `extensions/` (zero exclusions).
- **Generator & drift checks (11/11 pass) + `popper-doctor.mjs`:** `gen-abi`, `gen-storage-layout`, `gen-extensions-abi`, `gen-extensions-code`, `gen-registry-code`, `gen-interface`, `verifier-codehashes`, `build-manifest`, `gen-vectors`, `sdk/gen-surface`, `gen-cli-docs` all clean (`20 passed, 0 failed, 0 skipped` with `--base origin/main`).
- **Client tests (`CI_REQUIRE_BUILD=1 CI_REQUIRE_PYTHON=1 node --test test/*.test.js`):** `1740 passed, 0 failed, 0 skipped, 0 todo`.
- **Tools tests (`CI_REQUIRE_BUILD=1 CI_REQUIRE_PYTHON=1 node --test tools/*.test.mjs`):** `1493 passed, 0 failed, 2 skipped, 0 todo` (after plain `forge build` + `extensions` build; skips are opt-in `POPPER_CLEAN_COPY=1` and Playwright-gated `browser-routes.e2e.test.mjs`, covered directly below).
- **Headless Chrome E2E:**
  - `client/e2e/e2e.mjs`: `252 passed, 0 failed`.
  - `client/e2e/routes-e2e.mjs` (all 8 extra pages including `#/export` live proof export + offline `popper-verify` and `#/verify` banner check): `368 passed, 0 known gap(s)`.

## 5. Genuine Release Blockers (Require Owner / External Action)

These cannot be closed autonomously without external keys, budget, third-party reviewers, or live network authorization:

1. **Two independent human audits of final bytecode (Design §11b, Audit Wave 1 & Wave 2):** Zero human audits have been performed; all in-repo reviews (`docs/review-2.md`) are AI-assisted prep.
2. **Owner signing & broadcast authorization for Base Sepolia (`84532`) + live target-chain execution evidence (`docs/deployment-checklist.md` §§0-7):** Local Anvil rehearsals (`tools/rehearse-local.mjs`) and Foundry forks do not satisfy target-engine `PUSH0`/EIP-6780/EIP-7702, precompile `0x01`/`0x06`/`0x07`/`0x08` gas traces, real vault `VAULT_VIEW_GAS`, or live OP Stack `OptimismPortal`/`SystemConfig` forced-inclusion `F` checks.
3. **14-day public Base Sepolia soak, dogfood solvency bond, and public testnet bounty (Design §11b):** Requires authorized Base Sepolia deployment and two independent live RPC providers.
4. **§11b `>= 1,000,000` invariant runs per property gate:** CI `audit-freeze-invariants` currently runs `5,000 runs x 200 depth = 1,000,000 calls` (not `1,000,000 runs`), and needs owner decision on whether to interpret §11b as 1M calls or fund an expanded multi-hour 1M-run campaign on the final audit-freeze commit.
5. **Q3 `FEE_SINK` multisig/splitter creation & crypto-legal counsel sign-off (SPEC §5.8):** Pre-mainnet gate; no real address committed in-repo.
6. **Owner governance decisions on non-wave scope (`docs/guides/release-readiness.md` §4):** Which new tools/pages/`sdk/`/`tools/py/` enter future audit waves, whether `--deploy-tx` / `--fee-sink-kind` become mandatory under `verify-deployment --strict`, whether `--report` becomes mandatory in `pin-registry`, and schema/SDK compatibility versioning.
7. **Deferred non-blocking items:** Arbitrum One (`REVEAL_WINDOW = 48h` separate deployment), Phase-2 zkVM/zkTLS verifiers, Q9/Q11 research PDF verification before any external whitepaper.
