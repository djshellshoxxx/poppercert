# PopperCert Agent Instructions

Compact operational guide for coding agents working on PopperCert. Follow these rules before scanning files or editing code.

## 1. Non-Negotiable Invariants

- **Frozen v1 core (`src/`):** Do NOT modify `src/`, `lib/`, `foundry.toml`, `remappings.txt`, `package.json`, or `package-lock.json` unless the owner explicitly authorizes a breaking contract change.
  - Frozen `HEAD:src` tree hash: `b795854cae81b53a6b9c5cf65d79faa7ce6612be`
  - Frozen `PopperRegistry` runtime SHA-256 (`jq -rj '.deployedBytecode.object'`): `14e0169692a85ad7a63ab623af80f202e4c3218d41fbf992d4cb3cdcff0d7f9d`
  - Compiler pins: `solc 0.8.28`, `evm_version = shanghai` (core & `extensions` profile), `optimizer_runs = 20000`, `via_ir = false`, `bytecode_hash = "none"`, `cbor_metadata = false`, Foundry `v1.5.1`, OZ `5.6.1`.
- **Zero admin & non-custodial:** No owner, proxy, pause switch, allowlist, or oracle in contracts. No private key, seed, mnemonic, signing, or live-network broadcasting in `client/`, `sdk/`, or `tools/` (only `tools/rehearse-local.mjs` sends to its own throwaway local Anvil).
- **Testnet restrictions:** Never commit real addresses, private keys, or RPC keys. Keep `client/tiers.json` unpinned (`registries: []`, `vaults: []`). Keep `script/DeployTestVault.s.sol` restricted to chain IDs `31337` and `84532`, and keep `tools/deploy-plan.mjs` blocking mainnet `--broadcast`.
- **Claim truth framing:** A surviving bond is always "not falsified so far", never "true", "audited", "risk-free", or "production-ready".
- **Secret hygiene:** Never send `proof`, `salt`, or `proofDigest` to any RPC before reveal (design D23). Never echo unknown CLI arguments or passphrases. All secret output files use mode `0600` create-only (`O_CREAT | O_EXCL`).

## 2. Targeted Context Retrieval (Read First — Do Not Scan the Whole Repo)

| Task area | Read these files first |
|---|---|
| System overview, trust boundaries, overlapping tools | `docs/engineering/ARCHITECTURE-MAP.md` |
| Finding files, audit waves, schemas, focused test commands | `docs/engineering/COMPONENT-INDEX.md` |
| Current PR/branch state, decisions, test baselines, blockers | `docs/engineering/STATE.md` |
| Normative v1 protocol spec, D1–D23, V1–V15, Q1–Q12 | `docs/superpowers/specs/2026-12-16-popper-core-design.md` |
| Contract invariants, gas/storage/accounting details | `src/PopperRegistry.sol`, `docs/audit-prep.md`, `NOTES.md` |
| Threats T1–T18 and operator-tool threats OT1–OT7 | `docs/threat-model.md`, `docs/review-2.md` |
| Base Sepolia deployment & readiness gates | `docs/base-sepolia-runbook.md`, `docs/deployment-checklist.md`, `docs/guides/testnet-readiness.md` |
| Operator CLIs & flags | `tools/README.md`, `docs/reference/cli.md` |
| Repo-local SDK | `sdk/README.md`, `sdk/index.mjs` |

## 3. Repository Contracts Enforced by Automated Tests

Before committing changes, respect these test-enforced invariants:

1. **No undeclared hand-written ABIs in `tools/`:** `tools/abi-drift.test.mjs` forbids `{ type: 'function' | 'event' }` literals outside its allowlist. Import from `client/js/registry-abi.js`, `client/js/extensions-abi.js`, `client/js/tx-export.js`, `client/js/ext-tx-export.js`, or read `docs/reference/abi/*.abi.json`.
2. **Strict JSON everywhere:** Parse untrusted JSON with `parseStrictJson` / `hasDuplicateJsonKey` from `client/js/strict-json.js` (rejects duplicate keys and nesting > 64).
3. **CLI entrypoint contract (`tools/cli-contract.test.mjs`, `tools/is-main.test.mjs`):** Every CLI in `tools/` and `client/tools/` must use `isMain(import.meta.url)` (`tools/lib/is-main.mjs`), handle closed pipes (`tools/lib/closed-output.mjs` or `tools/lib/quiet-pipe.mjs`), support `--help`/`-h` without writing, exit `2` on unknown/key flags without echoing values, and have zero side effects on import.
4. **Docs index & wording (`client/test/docs-index.test.js`, `docs-cli.test.js`, `docs-threat-model.test.js`):**
   - Every `.md` under `docs/` MUST be linked from `docs/README.md`.
   - `docs/README.md` and `docs/guides/release-readiness.md` forbid em-dashes (`—`) and unnegated `audited` / `risk-free` / `production-ready`.
   - Every operator CLI in `tools/*.mjs` (excluding `gen-*.mjs` and `*.test.mjs`) must have a row in `tools/README.md` matching its audit wave in `docs/audit-prep.md` and `docs/guides/release-readiness.md`, and `docs/reference/cli.md` must match `node tools/gen-cli-docs.mjs --check`.
5. **SDK surface (`tools/sdk.test.mjs`):** New non-view modules exported in `sdk/index.mjs` must be listed in `sdk/README.md`, `tools/sdk.test.mjs`, and snapshotted with `node sdk/gen-surface.mjs --write`.
6. **Runbook broadcast & creation checks (`tools/runbook-broadcast.test.mjs`, `tools/rehearse-local.test.mjs`):** Keep `--broadcast --slow`, `check_run()`, `check_creation()`, and Step 7 table field names aligned with `tools/rehearse-local.mjs`.
7. **Static client security (`client/test/security.test.js`):** Zero `innerHTML`, `eval`, `Function`, external dependencies, or `fetch` outside `client/js/rpc.js`.

## 4. Build, Drift Checks, and Verification Commands

```bash
export PATH="$HOME/.foundry/bin:$PATH"

# 1. Build both profiles (use plain `forge build`, not only `--sizes`, so script/test artifacts exist for abi-drift)
forge build
FOUNDRY_PROFILE=extensions forge build

# 2. All generator & drift checks
node client/tools/gen-abi.mjs --check
node client/tools/gen-storage-layout.mjs --check
node client/tools/gen-extensions-abi.mjs --check
node client/tools/gen-extensions-code.mjs --check
node client/tools/gen-registry-code.mjs --check
node client/tools/gen-interface.mjs --check
node client/tools/verifier-codehashes.mjs --check
node tools/build-manifest.mjs --check
node tools/gen-vectors.mjs --check
node sdk/gen-surface.mjs --check
node tools/gen-cli-docs.mjs --check

# 3. Focused tests (prefer targeted runs from docs/engineering/COMPONENT-INDEX.md during iteration)
forge test
FOUNDRY_PROFILE=extensions forge test
FOUNDRY_PROFILE=realvault forge test
FOUNDRY_PROFILE=fork forge test
(cd client && CI_REQUIRE_BUILD=1 CI_REQUIRE_PYTHON=1 node --test test/*.test.js)
CI_REQUIRE_BUILD=1 CI_REQUIRE_PYTHON=1 node --test tools/*.test.mjs

# 4. Chrome E2E (requires playwright-core + Chromium)
PLAYWRIGHT_MODULE=/tmp/pw-e2e/node_modules/playwright-core E2E_NO_SANDBOX=1 \
  CHROME_EXECUTABLE_PATH="$(command -v google-chrome-stable || command -v google-chrome)" \
  node client/e2e/e2e.mjs
PLAYWRIGHT_MODULE=/tmp/pw-e2e/node_modules/playwright-core E2E_NO_SANDBOX=1 \
  CHROME_EXECUTABLE_PATH="$(command -v google-chrome-stable || command -v google-chrome)" \
  node client/e2e/routes-e2e.mjs
```
