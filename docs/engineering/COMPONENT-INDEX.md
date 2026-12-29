# PopperCert Component Index and Focused Test Map

Fast lookup table for targeted retrieval and focused testing. When editing a subsystem, run its focused test command first instead of the full suite.

## 1. Smart Contracts and Foundry Suites

| Directory / File | Audit Wave | Purpose | Focused Verification Command |
|---|---|---|---|
| `src/PopperRegistry.sol`, `src/interfaces/*`, `src/libraries/*` | Wave 1 (Frozen) | Singleton registry, `SafeCalls`, `StrictSig`, `MerkleLib` | `forge test --match-path "test/Registry.*.t.sol"` |
| `src/falsifiers/*.sol` | Wave 1 (Frozen) | 4 Phase-1 verifiers (`CanaryPreimage`, `KeyCompromise`, `SignedRelease`, `OnChainInvariant`) | `forge test --match-path test/falsifiers/Falsifiers.t.sol` |
| `test/invariant/*.sol` | Test | Invariant & thesis suites (`RegistryInvariantTest`, `RegistryThesisInvariantTest`) | `forge test --match-path "test/invariant/*.t.sol"` (deep: `FOUNDRY_PROFILE=ci`) |
| `test/Registry.HoldBoundary.t.sol`, `Registry.Commit.t.sol`, `Registry.Sequencer.t.sol`, `Registry.GasFloor.t.sol` | Test | Challenge-window boundaries, settlement race, gas floor, sequencer delay | `forge test --match-path "test/Registry.{HoldBoundary,Commit,Sequencer,GasFloor}.t.sol"` |
| `extensions/PopperTrustGate.sol` | Wave 1 | Stateless 17-bit bond trust policy evaluator | `FOUNDRY_PROFILE=extensions forge test --match-path test-extensions/PopperTrustGate.t.sol` |
| `extensions/HuntPool.sol`, `HuntCommitEscrow.sol`, `CoUnderwritingPool.sol`, `RegistrySolvencyFalsifier.sol` | Wave 2 | Crowdfunded hunt pools, co-underwriting pools, dogfood solvency verifier | `FOUNDRY_PROFILE=extensions forge test` |
| `test-realvault/*.sol` | Test (Cancun) | Real OpenZeppelin 5.6.1 ERC-4626 & USDT-like compatibility | `FOUNDRY_PROFILE=realvault forge test` |
| `test-fork/*.sol` | Test (Opt-in) | Deployment checklist fork suite (skips cleanly without `FORK_RPC_URL`) | `FOUNDRY_PROFILE=fork forge test` |
| `script/Deploy.s.sol`, `DeployExtensions.s.sol`, `DeployTestVault.s.sol` | Wave 1 / 2 | Deterministic CREATE/CREATE2 deployment & testnet-only (`31337`/`84532`) test vault | `forge test --match-path "test/Deploy*.t.sol"` and `FOUNDRY_PROFILE=extensions forge test --match-path test-extensions/DeployExtensions.t.sol` |

## 2. Client Modules, Generators, and Browser E2E (`client/`)

| Subsystem | Key Files | Focused Verification Command |
|---|---|---|
| Core RPC, ABI, Crypto, Strict JSON | `client/js/{rpc,sources,abi,keccak,rlp,mpt,bytes,address,format,config,strict-json}.js` | `(cd client && node --test test/{rpc,sources,abi,keccak,rlp,mpt,address,format,config,strict-json}.test.js)` |
| Registry Reads, Metrics, Actions, Yield | `client/js/{registry,metrics,actions,timeline,holdback,yield-reads,tiers,status,claims,claim-build,commit,commit-backup,proof-check}.js` | `(cd client && CI_REQUIRE_BUILD=1 node --test test/{registry,actions,timeline,yield-reads,tiers,status,claims,claim-build,claim-build.anvil,proof-check,crosscheck}.test.js)` |
| Certificates & Offline Verification | `client/js/{certificate,cert-formats,cert-export,cert-report,cert-evidence,cert-compare,cert-manifest,block-anchor,code-check}.js` | `(cd client && CI_REQUIRE_BUILD=1 node --test test/{certificate,cert-formats,cert-export,cert-report,cert-evidence,cert-compare,cert-manifest,block-anchor,code-check}.test.js)` |
| Unsigned Tx, Safe Batch & Tx Review | `client/js/{tx-export,ext-tx-export,tx-decode,tx-review,tx-status,create-tx,topup-tx,preflight,prepare}.js` | `(cd client && CI_REQUIRE_BUILD=1 node --test test/{tx-export,ext-tx-export,tx-decode,tx-review,tx-status,tx-status-ext,create-tx,topup-tx,preflight,prepare}.test.js)` |
| Extensions, Discovery & Journal Models | `client/js/{ext-read,ext-code-check,copool-read,trust-gate-read,trust-policy,account,deadlines,discover,bond-watch,hunt-journal,claim-doc,conditions,deploy-report,release-manifest,json-schema}.js` | `(cd client && CI_REQUIRE_BUILD=1 node --test test/{ext-read,ext-code-check,copool-read,trust-gate-read,trust-policy,account,deadlines,discover,bond-watch,hunt-journal,claim-doc,conditions,deploy-report}.test.js)` |
| Router & Views | `client/js/{app,dom,layout,list-controls,routes,views,views-*}.js` | `(cd client && CI_REQUIRE_BUILD=1 node --test test/{routes,layout,list-controls,a11y,security,views-*}.test.js)` |
| Generated Tables & Codehash Pins | `client/js/{registry-abi,extensions-abi,storage-layout,registry-code,extensions-code,phase1}.js`, `client/tiers.json` | `node client/tools/gen-abi.mjs --check && node client/tools/gen-extensions-abi.mjs --check && node client/tools/gen-storage-layout.mjs --check && node client/tools/gen-registry-code.mjs --check && node client/tools/gen-extensions-code.mjs --check && node client/tools/verifier-codehashes.mjs --check` |
| Headless Chrome E2E | `client/e2e/e2e.mjs`, `client/e2e/routes-e2e.mjs` | `node client/e2e/e2e.mjs` and `node client/e2e/routes-e2e.mjs` (set `PLAYWRIGHT_MODULE`, `CHROME_EXECUTABLE_PATH`, `E2E_NO_SANDBOX=1`) |

## 3. Operator CLIs, Shared Libs, SDK, Python Verifier (`tools/`, `sdk/`)

| Subsystem | Key Files (Audit Wave) | Focused Verification Command |
|---|---|---|
| Shared Tool Libraries | Wave 2: `tools/lib/{cli-builders,reveal-rule,is-main,args,proof-rule,closed-output,pinned-source}.mjs`<br>No wave: `tools/lib/{build-env,deploy-tx-check,evidence-chain,ext-attest,invariant-check,isolated-bonds,isolated-reads,quiet-pipe,ledger-replay,seal,checkpoint}.mjs` | `node --test tools/{closed-output,quiet-pipe,is-main,reveal-rule,build-env,deploy-tx-check,invariant-check,isolated-bonds,isolated-reads}.test.mjs` |
| Claimant & Hunter CLIs | Wave 2: `popper-cli`, `popper-claim`<br>No wave: `popper-bond`, `popper-hunt`, `popper-journal`, `popper-backup`, `popper-claim-doc`, `popper-release`, `popper-seal` | `CI_REQUIRE_BUILD=1 node --test tools/{popper-cli,popper-claim,popper-bond,popper-hunt,popper-journal,popper-backup,popper-claim-doc,popper-release,popper-seal}*.test.mjs` |
| Tx Export, Review & Tracking | Wave 2: `popper-tx`<br>No wave: `popper-ext-tx`, `popper-tx-review`, `popper-track` | `CI_REQUIRE_BUILD=1 node --test tools/{popper-tx,popper-ext-tx,popper-tx-review,popper-track}*.test.mjs` |
| Keepers, Watchers & Solvency/Ledger | Wave 2: `popper-keeper`, `watch-bonds`, `solvency-witness`<br>No wave: `popper-pool-keeper`, `watch-resume`, `popper-ledger` | `CI_REQUIRE_BUILD=1 node --test tools/{popper-keeper,popper-pool-keeper,watch-bonds,watch-resume,solvency-witness,popper-ledger}*.test.mjs` |
| Extensions & Policy | Wave 2: `popper-pools`<br>No wave: `popper-policy`, `verify-extension` | `CI_REQUIRE_BUILD=1 node --test tools/{popper-pools,popper-policy,verify-extension}*.test.mjs` |
| Certificates & Python Verifier | Wave 2: `popper-cert`<br>No wave: `popper-verify`, `popper-verify-current`, `popper-anchor`, `popper-cert-manifest`, `tools/py/popper_cert_verify.py` | `CI_REQUIRE_BUILD=1 CI_REQUIRE_PYTHON=1 node --test tools/{popper-cert,popper-verify,popper-verify-current,popper-anchor,popper-cert-manifest,popper-verify-py}*.test.mjs` |
| Deployment, Readiness & Doctor | Wave 1: `verify-deployment`<br>Wave 2: `deploy-plan`, `target-probe`, `rehearse-local`<br>No wave: `build-manifest`, `deploy-evidence`, `deploy-plan-extensions`, `popper-config-check`, `popper-doctor`, `popper` | `CI_REQUIRE_BUILD=1 node --test tools/{verify-deployment,deploy-plan,deploy-plan-extensions,target-probe,rehearse-local,build-manifest,deploy-evidence,readiness-pipeline,popper-config-check,popper-doctor,popper,runbook-broadcast}*.test.mjs` |
| SDK, Examples & Cross-Language Vectors | `sdk/{index,gen-surface}.mjs`, `sdk/surface.json`, `examples/*.mjs`, `tools/gen-vectors.mjs`, `client/test/fixtures/protocol-vectors-v1.json` | `CI_REQUIRE_BUILD=1 CI_REQUIRE_PYTHON=1 node --test tools/{sdk,examples,examples.e2e,protocol-vectors}.test.mjs` |
| Repo-Wide Drift, ABI, Docs & CLI Contracts | `tools/{abi-drift,cli-contract}.test.mjs`, `client/test/docs-*.test.js`, `client/test/schema*.test.js` | `CI_REQUIRE_BUILD=1 CI_REQUIRE_PYTHON=1 node --test tools/{abi-drift,cli-contract}.test.mjs client/test/docs-*.test.js client/test/schema*.test.js` |

## 4. Reference Artifacts and Schemas

- **Machine-readable ABIs:** `docs/reference/abi/*.abi.json` (11 files, generated by `client/tools/gen-interface.mjs`).
- **JSON Schemas:** `docs/schemas/*.schema.json` (41 schemas, validated by `client/test/schema*.test.js`).
- **Frozen Build Manifest:** `deploy/build-manifest.json` (core 5 contracts; checked by `tools/build-manifest.mjs --check`).
- **Extension Bytecode Pins:** `client/js/extensions-code.js` (5 extension contracts; checked by `client/tools/gen-extensions-code.mjs --check`).
- **Protocol Vectors:** `client/test/fixtures/protocol-vectors-v1.json` (4 domains; checked by `tools/gen-vectors.mjs --check` & `tools/protocol-vectors.test.mjs`).
