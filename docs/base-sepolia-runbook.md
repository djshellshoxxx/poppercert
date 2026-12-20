# Base Sepolia Testnet Deployment & §11b Rehearsal Runbook

> **TESTNET ONLY — DO NOT USE FOR MAINNET OR REAL VALUE.**
> This playbook targets **Base Sepolia (chain ID `84532`)** using a throwaway testnet `FEE_SINK` environment variable
> and testnet accounts only. **No real mainnet addresses or private keys are committed anywhere in this repository.**
> Mainnet Gnosis Safe / immutable splitter creation and crypto-legal counsel review (SPEC §5.8) remain pre-mainnet
> gates per [design §12 Q3](superpowers/specs/2026-12-16-popper-core-design.md). All release gates in design §11b
> (two independent human audits, ≥ 10⁶ invariant runs/property, public testnet soak, and completion of
> [docs/deployment-checklist.md](deployment-checklist.md)) remain mandatory before any mainnet deployment.

## Readiness record

**Preparation only. No deployment, signing, release or client activation is authorized here.** Copy this record
and the Step 7 table into a fresh private evidence directory per candidate. Leave missing, skipped, stale or
contradictory evidence open. Record each decision with the full commit SHA, UTC time, responsible person, result
and a link or digest for the supporting material. Exclude keys, endpoint URLs, unrevealed proofs and hunter salts.

| Decision | Evidence required to close it |
|---|---|
| Engineering candidate | Clean checkout, Step 1 hashes, generated ABI and five verifier pins, exact-head contracts, client, client-e2e and static-analysis results, and resolved substantive reviews. Record the merged main SHA separately. |
| Target compatibility | Complete Step 4 and checklist §§1–5 for the exact target. Save target-engine traces or receipts with block numbers and hashes, input cases, return values and gas. Record local fork observations separately. |
| Signing and broadcast | Named operator approval for the specific chain, accounts, sink, bounds, deployment mode and dry-run output. Obtain explicit broadcast authorization before Step 2c or any other transaction, including Step 5. |
| Deployment verification and pinning | After authorized execution, record receipts, source verification, Step 3 strict report, independent codehash checks and Step 6 isolated-client results. Public pins and activation require a separate decision. |
| Audit freeze | Record the selected final SHA and both invariant suite logs from the separate `audit-freeze` dispatch. The workflow runs 5,000 sequences × 200 calls per property. Preserve the distinction between calls and the §11b requirement of 10⁶ runs per property. |
| Human review | Obtain two independent human audits of the final bytecode and record scope, findings and disposition. See [audit scope](audit-prep.md#7-locked-owner-decisions--remaining-pre-mainnet-gates) for the separate extension wave. |
| Public rehearsal | Document public testnet soak, bounty, dogfood bond, successful reveal and withdrawal, delayed settlement and watcher results. |
| Owner and legal | Before mainnet, obtain owner confirmation of the independently verified multisig or splitter and separate counsel sign-off on fee routing. A test sink cannot satisfy either gate. |

[Run 50581924311](https://github.com/djshellshoxxx/poppercert/actions/runs/50581924311) passed both invariant
jobs on `99d62eda86c51e2c217224daa7dff6d6eb3549c2`. It only covers that snapshot. A skipped matrix on a PR
does not count. Keep all real-value gates open pending the [§11b requirements](superpowers/specs/2026-12-16-popper-core-design.md#11b-release-gates-za-6).

## Prerequisites & Environment Setup

- Pinned toolchain: Foundry `v1.5.1`, `solc 0.8.28`, `evm_version = shanghai`, `optimizer = true`,
  `optimizer_runs = 20000`, `bytecode_hash = none`, `cbor_metadata = false`, Node.js `>= 22`, `jq`, `sha256sum`.
- Two **independent** Base Sepolia JSON-RPC endpoints (distinct providers / normalized hostnames) and an Ethereum
  Sepolia L1 RPC (for reading L1 OP Stack `OptimismPortal` / `SystemConfig` parameters).
- Encrypted Foundry keystores (`cast wallet import <name> --interactive`) or a hardware wallet (`--ledger`). Never
  export raw private keys into shell history or environment variables.
- Small Base Sepolia ETH balances on the deployer and hunter accounts, plus a testnet ERC-4626 vault (or an audited
  OpenZeppelin 5.6.1 test vault deployed separately for the soak) and underlying test ERC-20 tokens for Step 5.

```bash
export PATH="$HOME/.foundry/bin:$PATH"

# Two independent Base Sepolia RPCs (chain ID 84532) — different providers/hosts required
export RPC_URL="https://<base-sepolia-provider-1>"
export RPC_URL_2="https://<base-sepolia-provider-2>"
export L1_SEPOLIA_RPC="https://<ethereum-sepolia-rpc>"

# Deployer / hunter Foundry keystore names (or replace `--account ...` with `--ledger`)
export DEPLOYER_ACCOUNT="base-sepolia-deployer"
export HUNTER_ACCOUNT="base-sepolia-hunter"

# Testnet-only throwaway FEE_SINK (never a real mainnet address).
# Set ALLOW_CONTRACT_SINK=1 if rehearsing a Base Sepolia Gnosis Safe / contract sink.
export EXPECTED_CHAIN_ID=84532
export FEE_SINK="0x<THROWAWAY_BASE_SEPOLIA_FEE_SINK>"
export MIN_COMMIT_DEPOSIT=5000000000000000        # 0.005 ether (design §12 Q1)
export MAX_COMMIT_DEPOSIT=1000000000000000000     # 1 ether     (design §12 Q1)
# Optional: set DEPLOY_SALT (bytes32) to deploy via CREATE2; leave UNSET for plain CREATE.
# export DEPLOY_SALT=0x0000000000000000000000000000000000000000000000000000000000000001
```

---

## Step 1: Clean Reproducible Build Verification

Verify the checkout matches the pinned compiler (`solc 0.8.28`, `shanghai`) and exact `PopperRegistry` runtime
bytecode digest before broadcasting anything:

```bash
set -euo pipefail
git rev-parse HEAD
test -z "$(git status --porcelain)"
test "$(git rev-parse HEAD:src)" = b795854cae81b53a6b9c5cf65d79faa7ce6612be
forge --version
npm ci --ignore-scripts --no-audit --no-fund

# Clean rebuild of core (default profile: solc 0.8.28, shanghai) and extensions
forge clean
forge build --sizes
FOUNDRY_PROFILE=extensions forge build --sizes

# Verify ABI and Phase-1 verifier codehash pins have zero drift
node client/tools/gen-abi.mjs --check
node client/tools/verifier-codehashes.mjs --check

# Verify PopperRegistry runtime bytecode SHA-256 (0x-prefixed hex string)
# Expected: 14e0169692a85ad7a63ab623af80f202e4c3218d41fbf992d4cb3cdcff0d7f9d
jq -erj '.deployedBytecode.object' out/PopperRegistry.sol/PopperRegistry.json | \
  sha256sum -c <(echo '14e0169692a85ad7a63ab623af80f202e4c3218d41fbf992d4cb3cdcff0d7f9d  -')
```

Expected checkpoints:
- `PopperRegistry` runtime size: `21,361 B` (EIP-170 limit `24,576 B`, margin `3,215 B`).
- `jq -rj '.deployedBytecode.object' out/PopperRegistry.sol/PopperRegistry.json | sha256sum` equals
  `14e0169692a85ad7a63ab623af80f202e4c3218d41fbf992d4cb3cdcff0d7f9d` (raw decoded-bytes SHA-256:
  `1d2c8a76443d2a871ee7fa77e67d76f20dcf96856e46f04b56ccbd77de8504ae`).
- Four Phase-1 verifiers match both tables. The unaudited solvency extension matches only `client/tiers.json`.
  The template digest above precedes immutable substitution. Record the deployed Keccak codehash separately.

---

## Step 2: Deploy `PopperRegistry` + Four Phase-1 Verifiers (`script/Deploy.s.sol`)

Complete the pre-deployment target checks in Step 4 first. Keep any unmeasured paths open.
Always run a **simulation dry run** first (omit `--broadcast`) with `EXPECTED_CHAIN_ID=84532`. Confirm chain ID,
deploy mode (`CREATE` vs `CREATE2`), throwaway `FEE_SINK`, and commit-deposit bounds before broadcasting.

```bash
# 2a. Confirm both RPCs report Base Sepolia (84532)
cast chain-id --rpc-url "$RPC_URL"
cast chain-id --rpc-url "$RPC_URL_2"

# 2b. Dry run (simulation only — NO --broadcast)
forge script script/Deploy.s.sol:Deploy \
  --rpc-url "$RPC_URL" \
  --account "$DEPLOYER_ACCOUNT" \
  -vvv

```

**Stop here until signing and broadcast are explicitly approved.** Check the dry run against the approved inputs.

```bash
# 2c. Broadcast deployment (use --ledger instead of --account if signing on hardware)
# Add ALLOW_CONTRACT_SINK=1 in the env ONLY if FEE_SINK is a deployed Base Sepolia Safe/contract.
forge script script/Deploy.s.sol:Deploy \
  --rpc-url "$RPC_URL" \
  --account "$DEPLOYER_ACCOUNT" \
  --broadcast \
  -vvv
```

Record the deployed addresses from `broadcast/Deploy.s.sol/84532/run-latest.json` and export them for Steps 3–6:

```bash
export REGISTRY="0x<PopperRegistry>"
export CANARY_VERIFIER="0x<CanaryPreimageFalsifier>"
export KEY_VERIFIER="0x<KeyCompromiseFalsifier>"
export RELEASE_VERIFIER="0x<SignedReleaseFalsifier>"
export INVARIANT_VERIFIER="0x<OnChainInvariantFalsifier>"
export DEPLOY_BLOCK="<block_number_of_deploy_tx>"

# Independent on-chain codehash cross-check against Deploy.s.sol output
cast codehash "$REGISTRY" --rpc-url "$RPC_URL"
cast codehash "$REGISTRY" --rpc-url "$RPC_URL_2"
```

Verify source on Sourcify / Base Sepolia Blockscout with the pinned compiler settings (`solc 0.8.28`, `shanghai`,
optimizer `20000` runs, `bytecode_hash = none`, `cbor_metadata = false`):

```bash
forge verify-contract "$REGISTRY" src/PopperRegistry.sol:PopperRegistry \
  --chain-id 84532 \
  --verifier sourcify \
  --constructor-args "$(cast abi-encode 'constructor(address,uint256,uint256)' "$FEE_SINK" "$MIN_COMMIT_DEPOSIT" "$MAX_COMMIT_DEPOSIT")"
```

---

## Step 3: Strict Multi-RPC Deployment & Immutability Verification

Run `tools/verify-deployment.mjs --strict` against **both** independent Base Sepolia RPCs. This pins one common block
and checks exact runtime bytecode (masking only `immutableReferences`), all 4 Phase-1 verifier bytecodes, zero proxy /
delegation slots (EIP-1967, EIP-1822, ERC-7201, EIP-1167, EIP-7702), zero forbidden opcodes (`CREATE`, `CREATE2`,
`CALLCODE`, `DELEGATECALL`, `SELFDESTRUCT`), and every immutable / protocol constant.

```bash
set -euo pipefail
umask 077
EVIDENCE="$(mktemp -d)"
git rev-parse HEAD > "$EVIDENCE/commit.txt"
node tools/verify-deployment.mjs \
  --rpc "$RPC_URL" \
  --rpc2 "$RPC_URL_2" \
  --registry "$REGISTRY" \
  --chain 84532 \
  --fee-sink "$FEE_SINK" \
  --min-deposit "$MIN_COMMIT_DEPOSIT" \
  --max-deposit "$MAX_COMMIT_DEPOSIT" \
  --verifiers "CanaryPreimageFalsifier=${CANARY_VERIFIER},KeyCompromiseFalsifier=${KEY_VERIFIER},SignedReleaseFalsifier=${RELEASE_VERIFIER},OnChainInvariantFalsifier=${INVARIANT_VERIFIER}" \
  --strict --json > "$EVIDENCE/report.partial"
jq -e '.strictOk == true and .exitCode == 0 and .failed == 0 and .warnings == [] and
       .summary.chainId == "84532" and .summary.sources == 2 and
       (.summary.blockHash | test("^0x[0-9a-fA-F]{64}$")) and
       ([.checks[] | select(.id == "verifier_bytecodes" and .ok) | .verifiers[]] | length == 4)' \
  "$EVIDENCE/report.partial"
mv "$EVIDENCE/report.partial" "$EVIDENCE/deployment.json"
(cd "$EVIDENCE" && sha256sum commit.txt deployment.json > SHA256SUMS)
printf 'Private evidence directory %s\n' "$EVIDENCE"
```

Require exit 0 from the verifier and the report checks. A partial file or `ok` alone is insufficient.
Review the pinned block, registry, constructor values and each address against approved inputs and receipts.
Archive the report with Step 7. Distinct hostnames alone cannot establish independent provider ownership.

---

## Step 4: Live Target-L2 Precompile Gas & OP Stack Forced-Inclusion Checks

### 4a. Target-L2 Precompile Gas (`0x01` `ecrecover`, `0x06`/`0x07`/`0x08` BN254 Groth16)

The fork command below loads remote state into Foundry's local Shanghai EVM. Treat it as a local baseline.
Direct RPC estimates are preliminary and include transaction overhead. Neither establishes full verifier or
reveal costs. Measure opcode support and pricing using Base Sepolia's own execution engine (`VERIFIER_GAS = 300,000`, documented reveal tx budget `500,000`;
design §12 Q2 / `docs/deployment-checklist.md` §1–§2):

```bash
# 1. Run the full cold-state Phase-1 + BN254 Groth16 (1/2/5 pubInputs) benchmark suite against a live Base Sepolia fork
forge test \
  --match-path test/Registry.VerifierGasBenchmark.t.sol \
  --fork-url "$RPC_URL" \
  -vv

# 2. Direct live RPC gas probe against Base Sepolia precompiles:
#    0x01 ecrecover (32B hash + 32B v + 32B r + 32B s)
cast estimate 0x0000000000000000000000000000000000000001 \
  "0x$(printf '%064x%064x%064x%064x' 1 27 1 1)" \
  --rpc-url "$RPC_URL"

#    0x06 ecAdd (G1 + G1) and 0x07 ecMul (2 * G1)
cast estimate 0x0000000000000000000000000000000000000006 \
  "0x$(printf '%064x%064x%064x%064x' 1 2 1 2)" \
  --rpc-url "$RPC_URL"
cast estimate 0x0000000000000000000000000000000000000007 \
  "0x$(printf '%064x%064x%064x' 1 2 2)" \
  --rpc-url "$RPC_URL"

#    0x08 ecPairing (1-pair 192-byte input — invokes ecPairing, ~100.8k gas; the local 4-pair benchmark is separate)
cast estimate 0x0000000000000000000000000000000000000008 \
  "0x$(printf '%0384x' 0)" \
  --rpc-url "$RPC_URL"
```

Record a target-side Shanghai `PUSH0` execution, correct and incorrect signature cases, precompile outputs and
full Phase-1 and 4-pair BN254 execution traces. Require ≥ 20% headroom under `VERIFIER_GAS = 300,000` and total
reveal gas `< 500,000`. Check the cap-burning reveal, gas-floor failures and each vault separately per
[checklist §§1–2](deployment-checklist.md). A successful canary reveal covers only that path.

### 4b. OP Stack `L1Block` / `OptimismPortal` Forced-Inclusion Delay & Timestamp Check

Verify Base Sepolia's live OP Stack forced-inclusion delay `F` against the design §11b rule:

> **Rule:** `REVEAL_WINDOW (86,400 s / 24 h) >= F + COMMIT_MATURITY (600 s) + margin`

```bash
# L2 OP Stack L1Block predeploy (canonical OP Stack address 0x4200...0015): check L1 timestamp & block cadence
export L1_BLOCK_PREDEPLOY=0x4200000000000000000000000000000000000015
cast call "$L1_BLOCK_PREDEPLOY" "number()(uint64)" --rpc-url "$RPC_URL"
cast call "$L1_BLOCK_PREDEPLOY" "timestamp()(uint64)" --rpc-url "$RPC_URL"
cast call "$L1_BLOCK_PREDEPLOY" "sequenceNumber()(uint64)" --rpc-url "$RPC_URL"

# Check consecutive L2 block timestamps (confirm whether Base Sepolia can emit equal timestamps in consecutive blocks)
HEAD=$(cast block-number --rpc-url "$RPC_URL")
for b in $((HEAD-3)) $((HEAD-2)) $((HEAD-1)) "$HEAD"; do
  echo "block $b: $(cast block "$b" --field timestamp --rpc-url "$RPC_URL")"
done

# Look up the official Base Sepolia L1 OptimismPortal and SystemConfig addresses from the Base / Superchain Registry
# (do NOT rely on stale addresses — verify from official Base docs at rehearsal time), then inspect live L1 parameters:
export BASE_SEPOLIA_OPTIMISM_PORTAL="0x<VERIFY_FROM_BASE_DOCS>"
export BASE_SEPOLIA_SYSTEM_CONFIG="0x<VERIFY_FROM_BASE_DOCS>"
cast call "$BASE_SEPOLIA_OPTIMISM_PORTAL" "version()(string)" --rpc-url "$L1_SEPOLIA_RPC"
cast call "$BASE_SEPOLIA_SYSTEM_CONFIG" "version()(string)" --rpc-url "$L1_SEPOLIA_RPC"
```

Cross-check `sequencerWindowSize` (L1 blocks × 12 s) and `maxSequencerDrift` in the live Base Sepolia rollup config
(`superchain-registry` / Base docs — historically ~12 h = `43,200 s` on Base). Confirm `86,400 s >= F + 600 s + margin`.
Note the operational rules from A5/A11:
- **Forced L1 commit** (`OptimismPortal.depositTransaction` calling `commitChallenge`) exposes only a hash and is safe
  when the sequencer delays inclusion — submit well before `unbondReadyAt` (D16 gives no holdback past `unbondReadyAt`).
- **Forced L1 reveal** exposes the plaintext proof in L1 calldata for the entire delay `F` and is **unsafe** (last resort only).
- **Contract-wallet sender aliasing** on OP Stack forced paths (`L1 -> L2` `+0x1111...1111` alias) is unverified (A5(vii)).

---

## Step 5: §11b Dogfood Solvency Bond & Full Hunter Dry Run

Bond numbers below assume a fresh, uncontested registry. Verify each `BondCreated` event and claimant before
continuing. If IDs differ, substitute the observed IDs everywhere, including the offline commit calculation.

### 5a. Deploy `RegistrySolvencyFalsifier` & Create Dogfood Solvency Bond

`extensions/RegistrySolvencyFalsifier.sol` is stateless, zero-admin, and proves `PopperRegistry` share or ETH
insolvency (`claimParams = abi.encode(address registry, address vault)`, exact 64 bytes; use `address(0)` as `vault`
for ETH-only solvency, or a vetted non-rebasing ERC-4626 vault address for share + ETH solvency):

```bash
# Deploy RegistrySolvencyFalsifier under [profile.extensions] (zero constructor args)
FOUNDRY_PROFILE=extensions forge create \
  extensions/RegistrySolvencyFalsifier.sol:RegistrySolvencyFalsifier \
  --rpc-url "$RPC_URL" \
  --account "$DEPLOYER_ACCOUNT" \
  --broadcast

export SOLVENCY_VERIFIER="0x<RegistrySolvencyFalsifier>"
# Compare the extension separately against the drift-checked, non-authoritative table.
EXPECTED_SOLVENCY_HASH="$(jq -er '.verifiers[] | select(.claimKind == "registrySolvency" and .audited == false) | .codehash' client/tiers.json)"
for endpoint in "$RPC_URL" "$RPC_URL_2"; do
  test "$(cast codehash "$SOLVENCY_VERIFIER" --rpc-url "$endpoint")" = "$EXPECTED_SOLVENCY_HASH"
done
export TEST_VAULT="0x<BaseSepolia_ERC4626_Vault>"
export TEST_ASSET="$(cast call "$TEST_VAULT" "asset()(address)" --rpc-url "$RPC_URL")"

# Encode & validate canonical 64-byte claimParams = abi.encode(registry, vault)
export SOLVENCY_CLAIM_PARAMS="$(cast abi-encode 'f(address,address)' "$REGISTRY" "$TEST_VAULT")"
cast call "$SOLVENCY_VERIFIER" "validateClaim(bytes)(bool)" "$SOLVENCY_CLAIM_PARAMS" --rpc-url "$RPC_URL"
# Expected: true

# Approve underlying asset and create the dogfood solvency bond (Bond #1, 30-day unbond, 0% tranche)
# Explicit --gas-limit 3000000 ensures SafeCalls receives its full vault-view gas floor.
export DOGFOOD_ASSETS="<small_amount_in_asset_units>"
export DOGFOOD_SPEC_HASH="$(cast keccak "PopperRegistry Base Sepolia solvency invariant (design §11b)")"

cast send "$TEST_ASSET" "approve(address,uint256)" "$REGISTRY" "$DOGFOOD_ASSETS" \
  --rpc-url "$RPC_URL" --account "$DEPLOYER_ACCOUNT"

cast send "$REGISTRY" \
  "createBond((address,address,bytes,bytes32,string,uint40,uint16,uint96,uint256,uint256))" \
  "($TEST_VAULT,$SOLVENCY_VERIFIER,$SOLVENCY_CLAIM_PARAMS,$DOGFOOD_SPEC_HASH,ipfs://base-sepolia-dogfood-solvency,2592000,0,$MIN_COMMIT_DEPOSIT,$DOGFOOD_ASSETS,0)" \
  --gas-limit 3000000 \
  --rpc-url "$RPC_URL" --account "$DEPLOYER_ACCOUNT"
```

### 5b. Full Hunter Dry Run (Offline Commit → 600s Maturity → Exact `500,000` Gas Reveal → Pulls & `settle`)

Create two small rehearsal bonds with `CanaryPreimageFalsifier`:
- **Bond #2 (slash dry run):** 30-day unbond, `500` bps (`5%`) burn tranche, known test canary preimage.
- **Bond #3 (unbond + `settle` dry run):** 14-day (`1209600` s) unbond, `0` bps tranche, initiate unbond immediately.

```bash
export CLAIMANT_ADDR="$(cast wallet address --account "$DEPLOYER_ACCOUNT")"
export HUNTER_ADDR="$(cast wallet address --account "$HUNTER_ACCOUNT")"
export TEST_ASSETS="<small_amount_in_asset_units>"

# Bond #2: Canary bond to falsify (5% burn tranche = 500 bps so hunter/fee/tranche/sweepFees are all exercised)
export PROOF_HEX="$(cast from-utf8 "base-sepolia-dry-run-canary-secret")"
export CANARY_HASH="$(cast keccak "$PROOF_HEX")"
export CANARY_CLAIM_PARAMS="$(cast abi-encode 'f(bytes32)' "$CANARY_HASH")"
export CANARY_SPEC_HASH="$(cast keccak "Base Sepolia hunter dry-run canary")"

APPROVE_TOTAL="$(python3 -c 'import os; print(int(os.environ["TEST_ASSETS"]) * 2)')"
cast send "$TEST_ASSET" "approve(address,uint256)" "$REGISTRY" "$APPROVE_TOTAL" \
  --rpc-url "$RPC_URL" --account "$DEPLOYER_ACCOUNT"

cast send "$REGISTRY" \
  "createBond((address,address,bytes,bytes32,string,uint40,uint16,uint96,uint256,uint256))" \
  "($TEST_VAULT,$CANARY_VERIFIER,$CANARY_CLAIM_PARAMS,$CANARY_SPEC_HASH,ipfs://base-sepolia-dry-run-canary,2592000,500,$MIN_COMMIT_DEPOSIT,$TEST_ASSETS,0)" \
  --gas-limit 3000000 --rpc-url "$RPC_URL" --account "$DEPLOYER_ACCOUNT"

# Bond #3: 14-day unbond + settle dry run
export SETTLE_CLAIM_PARAMS="$(cast abi-encode 'f(bytes32)' "$(cast keccak 'unrevealed-settle-dry-run')")"
cast send "$REGISTRY" \
  "createBond((address,address,bytes,bytes32,string,uint40,uint16,uint96,uint256,uint256))" \
  "($TEST_VAULT,$CANARY_VERIFIER,$SETTLE_CLAIM_PARAMS,$(cast keccak 'settle dry run'),ipfs://base-sepolia-settle-dry-run,1209600,0,$MIN_COMMIT_DEPOSIT,$TEST_ASSETS,0)" \
  --gas-limit 3000000 --rpc-url "$RPC_URL" --account "$DEPLOYER_ACCOUNT"

cast send "$REGISTRY" "initiateUnbond(uint256)" 3 \
  --gas-limit 500000 --rpc-url "$RPC_URL" --account "$DEPLOYER_ACCOUNT"
```

Now run the **offline commit-reveal** on Bond #2 (NEVER pass real `PROOF_HEX` or `SALT` to `cast call --rpc-url`):

```bash
# 1. Compute proofDigest and commitHash 100% OFFLINE (or in the static client Hunt panel + JSON backup download)
export SALT="0x$(openssl rand -hex 32)"
export DOMAIN_HASH="$(cast keccak "POPPER/Commit/v1")"
export PROOF_DIGEST="$(cast keccak "$(cast concat-hex "$SALT" "$PROOF_HEX")")"
export COMMIT_HASH="$(cast keccak "$(cast abi-encode 'f(bytes32,uint256,address,uint256,address,bytes32,bytes32)' "$DOMAIN_HASH" 84532 "$REGISTRY" 2 "$HUNTER_ADDR" "$PROOF_DIGEST" "$SALT")")"

# 2. Submit Step 1 commit (hash only) with exact commitDepositWei
cast send "$REGISTRY" "commitChallenge(uint256,bytes32)" 2 "$COMMIT_HASH" \
  --value "$MIN_COMMIT_DEPOSIT" \
  --gas-limit 3000000 \
  --rpc-url "$RPC_URL" --account "$HUNTER_ACCOUNT"

# 3. Wait COMMIT_MATURITY (600 seconds / 10 minutes), confirm on-chain commit is mature (REVEALABLE in client)
sleep 610
cast call "$REGISTRY" "getCommit(address,bytes32)((uint256,uint96,uint40))" "$HUNTER_ADDR" "$COMMIT_HASH" --rpc-url "$RPC_URL"

# 4. Submit Step 2 reveal at the EXACT documented 500,000 gas limit (review-2 C2 check!)
cast send "$REGISTRY" "revealAndFalsify(uint256,bytes,bytes32)" 2 "$PROOF_HEX" "$SALT" \
  --gas-limit 500000 \
  --rpc-url "$RPC_URL" --account "$HUNTER_ACCOUNT"

# 5. Pull hunter vault shares, pull refunded hunter ETH deposit, and sweep protocol fees to FEE_SINK
#    Strip Foundry's trailing scientific-notation annotation (e.g. "5000000000000000 [5e15]") via awk '{print $1}'.
HUNTER_SHARES="$(cast call "$REGISTRY" "shareCredits(address,address)(uint256)" "$TEST_VAULT" "$HUNTER_ADDR" --rpc-url "$RPC_URL" | awk '{print $1}')"
HUNTER_ETH="$(cast call "$REGISTRY" "ethCredits(address)(uint256)" "$HUNTER_ADDR" --rpc-url "$RPC_URL" | awk '{print $1}')"

cast send "$REGISTRY" "withdrawShares(address,address,uint256)" "$TEST_VAULT" "$HUNTER_ADDR" "$HUNTER_SHARES" \
  --gas-limit 1000000 --rpc-url "$RPC_URL" --account "$HUNTER_ACCOUNT"

cast send "$REGISTRY" "withdrawEth(address,uint256)" "$HUNTER_ADDR" "$HUNTER_ETH" \
  --gas-limit 300000 --rpc-url "$RPC_URL" --account "$HUNTER_ACCOUNT"

cast send "$REGISTRY" "sweepFees(address)" "$TEST_VAULT" \
  --gas-limit 1000000 --rpc-url "$RPC_URL" --account "$DEPLOYER_ACCOUNT"

# Verify FEE_SINK received the 3% slash fee shares and BURN_ADDRESS (0x...dead) holds the 5% burned tranche credit
cast call "$TEST_VAULT" "balanceOf(address)(uint256)" "$FEE_SINK" --rpc-url "$RPC_URL"
cast call "$REGISTRY" "shareCredits(address,address)(uint256)" "$TEST_VAULT" 0x000000000000000000000000000000000000dEaD --rpc-url "$RPC_URL"
```

After Bond #3's 14-day unbonding period elapses (`block.timestamp > unbondReadyAt && block.timestamp > holdUntil`):

```bash
# 6. Settle Bond #3 and pull claimant shares (tolerant skim needs > 1.05M gas headroom on hostile/heavy vaults)
cast send "$REGISTRY" "settle(uint256)" 3 \
  --gas-limit 3000000 --rpc-url "$RPC_URL" --account "$DEPLOYER_ACCOUNT"

CLAIMANT_SHARES="$(cast call "$REGISTRY" "shareCredits(address,address)(uint256)" "$TEST_VAULT" "$CLAIMANT_ADDR" --rpc-url "$RPC_URL" | awk '{print $1}')"
cast send "$REGISTRY" "withdrawShares(address,address,uint256)" "$TEST_VAULT" "$CLAIMANT_ADDR" "$CLAIMANT_SHARES" \
  --gas-limit 1000000 --rpc-url "$RPC_URL" --account "$DEPLOYER_ACCOUNT"
```

---

## Step 6: Start Hunter Watcher & Pin Testnet Registry in Local Client Copy

### 6a. Run `tools/watch-bonds.mjs` Against Two Independent Base Sepolia RPCs

```bash
# One-shot historical verification from deployment block
node tools/watch-bonds.mjs \
  --rpc "$RPC_URL" \
  --rpc2 "$RPC_URL_2" \
  --registry "$REGISTRY" \
  --from-block "$DEPLOY_BLOCK" \
  --forced-inclusion-s "${VERIFIED_F_SECONDS:?set from Step 4b}" \
  --once

# Continuous live soak watcher (append --json for NDJSON logs)
node tools/watch-bonds.mjs \
  --rpc "$RPC_URL" \
  --rpc2 "$RPC_URL_2" \
  --registry "$REGISTRY" \
  --from-block "$DEPLOY_BLOCK" \
  --forced-inclusion-s "${VERIFIED_F_SECONDS:?set from Step 4b}"
```

Confirm startup prints matching constants (`SLASH_FEE_BPS=300`, `YIELD_FEE_BPS=1000`, `MAX_TRANCHE_BPS=1500`,
`COMMIT_MATURITY=600`, `REVEAL_WINDOW=86400`), two-RPC agreement, and zero disagreement alerts, and emits
`UNBONDING_SOON` when Bond #3 enters its final verified F + 1h window.

### 6b. Pin Testnet Registry into a Local (Uncommitted) Client Copy & Verify Green Verdict

Do **not** commit testnet addresses into the repository's shipped `client/tiers.json`. Pin into an isolated local copy:

```bash
# 1. Generate the pinned registries[] JSON entry using two independent RPCs
node client/tools/pin-registry.mjs \
  --rpc "$RPC_URL" \
  --rpc2 "$RPC_URL_2" \
  --registry "$REGISTRY" \
  --chain 84532 \
  --name "PopperRegistry (Base Sepolia soak)" \
  --source "https://sepolia.basescan.org/address/${REGISTRY}"

# 2. Copy client/ to a temporary local directory and edit ONLY that local tiers.json
LOCAL_CLIENT="$(mktemp -d)"
cp -r client/* "$LOCAL_CLIENT/"
# Paste the generated entry into "$LOCAL_CLIENT/tiers.json" -> registries[], adding:
#   "forcedInclusionSeconds": <verified numeric F from Step 4b>
# Optionally add both Base Sepolia RPC origins under rpcs[] (origin only, no path/API keys) and TEST_VAULT under vaults[].

# 3. Serve locally on loopback only
python3 -m http.server 8080 --bind 127.0.0.1 --directory "$LOCAL_CLIENT"
```

Open `http://127.0.0.1:8080/index.html`, enter both Base Sepolia RPC URLs, `$REGISTRY`, and chain ID `84532`, and
click **Connect and save**. Verify:
1. Top status banner is **`CONNECTION: GREEN`** (`2 RPC ENDPOINTS AGREE`, `FRESH`, pinned registry recognised).
2. Bond #1 (Dogfood Solvency), Bond #2 (`FALSIFIED`), and Bond #3 (`UNBONDING` / `UNBONDING SOON` / `WITHDRAWN`)
   render accurately with zero console or CSP errors.
3. Changing a single character of the registry address (or removing the pin) immediately turns the connection **`RED`**
   (`UNKNOWN REGISTRY BYTECODE` or `NO CODE AT REGISTRY ADDRESS`).
4. Remove `$LOCAL_CLIENT` when finished so no temporary files or RPC keys linger.

---

## Step 7: Rehearsal Recording Template (Feeds into `docs/deployment-checklist.md`)

Copy and fill in this table after executing Steps 1–6, then link or transcribe the verified results next to the
checklist items in [docs/deployment-checklist.md](deployment-checklist.md):

| Field | Recorded Value |
|---|---|
| Rehearsal date (UTC) | `YYYY-MM-DD` |
| Git commit SHA | `<40-char commit SHA>` |
| Toolchain versions | `foundry v1.5.1 / solc 0.8.28 (shanghai, 20000 runs, bytecode_hash=none) / node v22.x` |
| `PopperRegistry` runtime SHA-256 (`jq -rj .deployedBytecode.object`) | `14e0169692a85ad7a63ab623af80f202e4c3218d41fbf992d4cb3cdcff0d7f9d` |
| Chain ID | `84532` (Base Sepolia) |
| Primary RPC / Secondary RPC (provider names only, no keys) | `<provider-1> / <provider-2>` |
| Deploy block number & timestamp | `<block> / <unix-ts>` |
| Deploy mode (`CREATE` or `CREATE2` + salt) | `<CREATE | CREATE2 (0x...)>` |
| Throwaway testnet `FEE_SINK` (EOA / testnet Safe) | `0x...` (`ALLOW_CONTRACT_SINK=<0|1>`) |
| `MIN_COMMIT_DEPOSIT` / `MAX_COMMIT_DEPOSIT` | `5000000000000000` / `1000000000000000000` |
| `PopperRegistry` address & deploy tx hash | `0x...` / `0x...` |
| `PopperRegistry` on-chain `cast codehash` | `0x...` |
| `CanaryPreimageFalsifier` address & `cast codehash` | `0x...` / `0xe0c145df87d2d98ed57c57a0129acca7aae460a3efe306546d9c0434b55310c6` |
| `KeyCompromiseFalsifier` address & `cast codehash` | `0x...` / `0x2fe13953e45f9762f98f6a9ffe76fc5d4c8ec65636d1d6638475bd802d904371` |
| `SignedReleaseFalsifier` address & `cast codehash` | `0x...` / `0xea7679698129e0d68faa1cbf95deba3d21c4e6c700ee351aaeee65f5db22881f` |
| `OnChainInvariantFalsifier` address & `cast codehash` | `0x...` / `0x158f19dae3dbc00beecd79c5f6b0973ae97299d8ba3791560f2fe0c7ddf1d415` |
| `RegistrySolvencyFalsifier` address & `cast codehash` | `0x...` / `0x...` |
| Strict report, SHA-256, pinned block number and hash | `<result / file digest / block / hash>` |
| Target PUSH0, EIP-6780 and EIP-7702 evidence | `<chain rules / execution records>` |
| Cap-burning reveal, negative cases and vault view gas | `<target traces / gas / outcome>` |
| Local fork observations only | `<fork block / vault / harvest outcome or skipped>` |
| Precompile gas (`0x01` ecrecover; `0x06`/`0x07`/`0x08` + 5-input Groth16) | `<gas readings & VERIFIER_GAS headroom>` |
| OP Stack L1 `OptimismPortal` / `SystemConfig` & verified `F` | `0x...` / `0x...` / `F = <seconds>` (`REVEAL_WINDOW=86400s >= F+600s+margin`: `<YES/NO>`) |
| Consecutive equal timestamps observed? | `<YES/NO>` (block cadence: `<seconds>`) |
| Dogfood Solvency Bond #1 tx hash & `createBond` gas used | `0x...` / `<gas>` |
| Dry-run Bond #2 `commitChallenge` tx hash & gas used | `0x...` / `<gas>` |
| Dry-run Bond #2 `revealAndFalsify` (`--gas-limit 500000`) tx hash & gas used | `0x...` / `<gas> / 500,000` |
| Dry-run `withdrawShares` / `withdrawEth` / `sweepFees` tx hashes | `0x...` / `0x...` / `0x...` |
| Dry-run Bond #3 `initiateUnbond` & `settle` tx hashes & gas used | `0x...` / `0x...` (`<gas>`) |
| `tools/watch-bonds.mjs` 2-RPC soak result | `<result / disagreement count / observation period>` |
| Local pinned client 2-RPC verdict (`CONNECTION: GREEN` + fail-closed `RED`) | `<observed results>` |
