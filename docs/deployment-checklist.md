# Deployment checklist: per-chain checks the tests do not cover

Status: pre-deployment, AI-assisted, not an audit. Written after the second adversarial review
([review-2.md](review-2.md), GAP-2). The default and `extensions` suites run on Foundry's local EVM configured as
Shanghai, and `[profile.realvault]` runs on local Cancun against OpenZeppelin 5.6.1 ERC-4626 vaults. The opt-in
`test-fork/` suite loads remote state with `vm.createSelectFork`, but executes probes using Foundry's local EVM and
its configured Shanghai opcode and gas schedule. It is useful for lifecycle observations against forked state; it
does **not** establish target-chain opcode support, precompile behavior or pricing, or target-chain gas limits. Run
those gates through the target chain's own execution engine and record the chain id, date, tool versions and results
before pinning the registry in `client/tiers.json`.

`node tools/target-probe.mjs` ([runbook Step 4](base-sepolia-runbook.md#step-4-live-target-l2-precompile-gas--op-stack-forced-inclusion-checks))
reads part of this from the target chain. "Probe:" lines below name its item ids. An item it reports as
`needs-operator` is listed, not measured. A passing item does not tick a box by itself.

The registry is immutable, and several of its constants cannot change after deployment (design sections 11b and 12).
Run target-specific checks in an environment that executes with the target chain's own rules before deployment.

## 0. Before anything

- [ ] Toolchain matches the pins: Solidity 0.8.28, `evm_version = shanghai`, Foundry v1.5.1, OpenZeppelin 5.6.1,
  `bytecode_hash = none` (`foundry.toml`). Rebuild from a clean checkout and verify the frozen runtime template,
  ABI and five verifier hashes. After authorized deployment, verify the deployed instances in §6.
- [ ] Before any real-value deployment, meet all design §11b release gates. Keep the separate
  [testnet readiness record](base-sepolia-runbook.md#readiness-record) for rehearsals.

## 1. Opcode and precompile support

- [ ] **`PUSH0` (Shanghai).** The registry is compiled for Shanghai, and its runtime and init code contain `PUSH0`. A
  chain without Shanghai fails closed at deployment (invalid opcode), but check before spending time. The bytecode
  does not use `MCOPY` or transient storage. The fork test `test_fork_section1_push0AndCoreDeployment` checks the
  bytecode for `PUSH0`, but its local EVM execution does not prove the target chain accepts that opcode. Verify
  deployment and execute the probe with the target chain's own execution engine.
  Probe: `opcode.push0`, `opcode.baseline`, `opcode.create-call`.
- [ ] **`ecrecover` on the target chain** (the `KeyCompromise` and `SignedRelease` verifiers depend on precompile
  `0x01`). Some zk rollups implement or price precompiles differently. Run both verifiers on the target chain with a
  known-good signature and a known-bad one, and read the gas used: both must fit inside `VERIFIER_GAS` (300,000) with
  room to spare. The fork suite also exercises `0x06`/`0x07`/`0x08` BN254 Groth16, but local fork results are observations
  under Foundry's EVM and cannot satisfy this target-chain gate. Measure the BN254 cases on the target too.
  Probe: `precompile.ecrecover.*`, `precompile.ecadd.*`, `precompile.ecmul.*`, `precompile.pairing.*`,
  `gas.ecrecover-budget`, `gas.bn254-budget` (precompile cost only). Not measured: `verifiers.signature-cases`.
- [ ] **`SELFDESTRUCT` and EIP-6780.** Find out whether the chain implements EIP-6780 (Cancun semantics: code is
  deleted only in the creating transaction). If it does not, a verifier that can self-destruct and be recreated at the
  same address with other code makes its bond unfalsifiable: reveals revert `VerifierCodeChanged` and hunters are
  refunded (T4). The four phase-1 verifiers have no `SELFDESTRUCT`; a claimant-chosen verifier may. Decide how the
  client and the claim display label such verifiers on this chain.
  Not measured by the probe: `opcode.eip6780`.
- [ ] **EIP-7702.** Find out whether the chain has activated it. The registry rejects verifier code that starts with
  the `0xef0100` delegation designator at creation and re-checks the verifier's `extcodehash` at commit, reveal and
  resolve (D13, T4), which is only meaningful where delegation exists. Where it does not exist, confirm nothing else
  depends on it. The fork test `test_fork_section1_eip7702DelegationRejected` checks registry behavior under
  Foundry's local EVM.
  Probe: `account.<i>.delegation` for each `--account`. Not measured: `opcode.eip7702` (activation).

## 2. Gas accounting

- [ ] **The 63/64 rule and the gas floor, on this chain's gas schedule.** `SafeCalls` requires `gasleft() >=
  cap * 64 / 63 + 10,000` before every capped call: about 315k for the verifier (cap 300k) and about 518k for each
  vault view (cap 500k). Because `_skim` executes up to **two** capped vault views when yield is positive
  (`convertToAssets` and `convertToShares`), worst-case hostile `settle` / `skimYield` callers should supply > 1.05M
  gas. L2s that charge an L1 data component or report `gasleft()` differently (OP Stack, Arbitrum and others) can move
  these numbers. Check through the target chain's own execution engine on a testnet or other supported target-chain
  environment. A Foundry fork run is not evidence of the target chain's gas schedule:
  - [ ] a reveal with a verifier that uses its whole 300k cap and 32-byte `claimParams` succeeds at a **500,000** gas
    limit (longer `claimParams` need more, [threat model T9](threat-model.md)) (the review measured
    about 465k in total with cold storage on a mainnet-like schedule, review 2 C2; see also
    `test/Registry.VerifierGasBenchmark.t.sol` for worst-case Phase-1 and BN254 Groth16 benchmarks) and fails closed
    below what it needs (empty-data out-of-gas, no state change); a limit just above the floor but below the need also
    fails closed;
  - [ ] `createBond`, `topUp`, `skimYield`, `harvestYield` and `settle` succeed through the wallet or script you will
    use. Gas estimators may not see the floor, so set explicit gas limits (the local seeding script does).

  Not measured by the probe: `gas.full-verifier`, `gas.reveal-cap`, `gas.lifecycle-limits`.
- [ ] **Real-vault gas against `VAULT_VIEW_GAS` (500,000).** For each vault the client will vet, measure `asset()`,
  `convertToAssets`, `convertToShares` and `previewWithdraw` at realistic state size and compare with 500,000, with
  margin. A vault view that exceeds the cap makes `skimYield`, `harvestYield` and `topUp` revert, and makes the tolerant
  final skim in `settle` skip the fee. Measure these calls on the target chain; the fork suite's view-gas measurements
  use Foundry's local EVM and schedule. `deposit`, share `balanceOf` and share `transfer` are **not** capped: they get
  all remaining gas (T2, T10), so a keeper calling `sweepFees` must cap its own gas.
  Probe (per `--vault`): `vault.<i>.gas.asset`, `.gas.convertToAssets`, `.gas.convertToShares`,
  `.gas.previewWithdraw` at the current state, and `vault.<i>.proxy-slots`.
- [ ] **Target-chain production ERC-4626 vaults on a fork** (review 2 GAP-1). OpenZeppelin 5.6.1 `ERC4626` vaults
  (offsets 0 and 6, standard and USDT-like assets) are now tested in-repo under `test-realvault/`
  (`FOUNDRY_PROFILE=realvault forge test`). Before production deployment, run the same lifecycle (create, top up, skim,
  harvest, unbond, settle, withdraw, slash) on a fork of the target chain against the specific production vaults to be
  vetted (e.g., sUSDS, Aave vaults, wstETH wrappers), including any share transfer hooks or rounding edge cases.
  `FOUNDRY_PROFILE=fork FORK_RPC_URL="$RPC_URL" FORK_VAULT="$VAULT" forge test -vv` exercises lifecycle behavior
  against forked vault state using the local EVM. Record the block, vault and harvest diagnostic. No recognized
  yield means harvest was untested. Exact `NothingToHarvest()` records rounding only. Require a positive harvest
  and withdrawal for the successful path and investigate any other error.
  Not measured by the probe: `vault.lifecycle`.

## 3. Time

- [ ] **Block timestamp behaviour.** Maturity (10 minutes), the reveal window (24 hours), unbonding and the skim
  allowance all use `block.timestamp`. Find out how the chain sets it (sequencer-controlled? bounded drift from L1?
  can it lag?). A sequencer that can set timestamps shifts every deadline.
  Probe: `opstack.l1block`. Not measured: `time.timestamp-source`.
- [ ] **Equal timestamps in consecutive blocks vs the strict `>`.** `settle` needs `now > unbondReadyAt` and
  `now > holdUntil`; `resolveCommit` burns only when `now > deadline`; a reveal is valid through the deadline
  inclusive. On a chain whose consecutive blocks can share a timestamp, a keeper's `settle` or `resolveCommit` in the
  block after the boundary can revert harmlessly and must simply be retried; a client that computes readiness from the
  latest block's timestamp can be one block early. Confirm whether this chain can do it and say so in the keeper
  notes.
  Probe: `time.block-cadence` (equal timestamps seen in the sampled window; not seeing one proves nothing).

## 4. Inclusion and the reveal window

- [ ] **Forced-inclusion delay F against `REVEAL_WINDOW` (24 hours).** Rule: `REVEAL_WINDOW >= F + COMMIT_MATURITY +
  margin` (design 11b, A7). The figures in the notes (OP Stack about 12 hours, Arbitrum up to about 24 hours) come
  from documentation summaries and **must be re-verified against the live contracts**. The constant cannot change
  after deployment; per-chain bytecode may differ by this one value.
  Probe: `inclusion.reveal-window` checks the arithmetic for the `F` you supply. Not measured:
  `inclusion.portal-parameters`.
- [ ] **Sender aliasing on forced paths** for contract-wallet hunters (A5(vii)) is unverified; test it on the chain
  before documenting a forced-reveal procedure. A forced *reveal* publishes the proof as calldata for the whole delay
  (A5(iii)); a forced *commit* does not. Not measured by the probe: `inclusion.sender-aliasing`.
- [ ] **Who orders transactions.** On a single-sequencer chain, an ordering authority that can withhold a reveal for 10
  minutes can steal it (T12); state that in anything hunters read for this chain.
  Not measured by the probe: `inclusion.ordering`.

## 5. Economic parameters

- [ ] **Commit-deposit bounds in native-token wei.** The deposit is the chain's native token (D6). `MIN_COMMIT_DEPOSIT`
  and `MAX_COMMIT_DEPOSIT` are immutable and per chain. Planned Base (OP Stack) v1 defaults: `0.005 ether` min,
  `1 ether` max (Q1). Not measured by the probe: `econ.deposit-bounds`.
- [ ] **`FEE_SINK`** (Q3, pre-mainnet gate — no real address hardcoded in-repo): deploy a dedicated Gnosis Safe
  multisig (or minimal immutable splitter to Safe multisigs) on the target chain, verify the address twice and out of
  band (it is immutable), and pass it via `FEE_SINK` with `ALLOW_CONTRACT_SINK=1`. Confirm it can hold vault share
  tokens pushed by `sweepFees` (and pull `withdrawEth` if ever acting as a hunter) on Base Sepolia first. Complete
  legal counsel review (SPEC §5.8) before mainnet fee routing. Not measured by the probe: `econ.fee-sink`.
- [ ] **Skim constants** (`MAX_SKIM_ELAPSED = 90 days`, `MAX_YIELD_BPS_PER_YEAR = 10_000`): confirmed by owner (Q12)
  for blue-chip, non-manipulable ERC-4626 vaults (D21, T8).
- [ ] **Tranche cap and unbonding floor** (`MAX_TRANCHE_BPS = 1500`, `MIN_UNBONDING = 14 days`): confirmed by owner
  (Q5, Q6). Not measured by the probe: `econ.skim-and-tranche`.

## 6. Deployment and pinning

- [ ] Dry run first (no `--broadcast`) with `EXPECTED_CHAIN_ID` set. Require explicit signing and broadcast
  authorization before using a keystore or hardware wallet. Never put a private key in the environment.
- [ ] **Broadcast with `--broadcast --slow`**: without `--slow`, `forge script` v1.5.1 can write a transaction hash next to the
  wrong contract of the same run in `run-latest.json`. Before a hash goes into the evidence, check it on chain: the
  `contractAddress` in its receipt equals the recorded address (`check_run` in the
  [runbook](base-sepolia-runbook.md#test-vaults-after-step-1-before-the-vault-probe-in-step-4-broadcast-only-after-authorization)
  does this, for CREATE2 as well, where the receipt names no contract).
- [ ] **Verify deployed bytecode and immutability.** Run `node tools/verify-deployment.mjs --rpc "$RPC_URL" --rpc2
  "$RPC_URL_2" --registry "$REG" --chain "$EXPECTED_CHAIN_ID" --fee-sink "$FEE_SINK" --min-deposit
  "$MIN_COMMIT_DEPOSIT" --max-deposit "$MAX_COMMIT_DEPOSIT" --verifiers ... --strict` and cross-check
  `cast codehash $REG --rpc-url $RPC_URL` against the value printed by `Deploy.s.sol`. The script's own self-check
  only re-reads the values it was given. The report compares runtime code and constants, not how the registry was
  created: `check_creation` in runbook Step 2 compares the creation input. Supply all four Phase-1 verifiers and archive the strict JSON report
  per [runbook Step 3](base-sepolia-runbook.md#step-3-strict-multi-rpc-deployment--immutability-verification).
  Probe: `registry.code` (presence and codehash only); `registry.verify-deployment` points back to this step.
- [ ] `DEPLOY_SALT` (optional) selects CREATE2 by **presence** (`vm.envExists("DEPLOY_SALT")`), so an explicit
  `DEPLOY_SALT=0x00..00` deploys via CREATE2 while leaving it unset uses plain CREATE. The registry's CREATE2 address
  is reproducible across chains only for identical `(FEE_SINK, MIN_COMMIT_DEPOSIT, MAX_COMMIT_DEPOSIT)`; the four
  verifiers, which have no constructor arguments, share an address across chains.
- [ ] **Pin the registry** with its chain id, address and codehash in `client/tiers.json`
  (`node client/tools/pin-registry.mjs --rpc ... --rpc2 ... --registry 0x... --chain <id>`; two independent endpoints
  required for a green verdict). Use an isolated local client copy for testnet.
- [ ] **Pin the verifiers' codehashes** and confirm they match the table the client ships
  (`node client/tools/verifier-codehashes.mjs --check` after clean `forge build` and `FOUNDRY_PROFILE=extensions forge build`, covering the 4 Phase-1 verifiers in `out/` and the non-authoritative `RegistrySolvencyFalsifier` in `out-extensions/`). A changed verifier gets a new
  codehash and is shown as unvetted.
- [ ] Verify the source of the registry, the four verifiers and any deployed extension on the chain's explorer with the
  pinned compiler settings ([runbook Steps 2 and 5a](base-sepolia-runbook.md)).
- [ ] Open the client against the new chain with two independent RPC endpoints and check that the connection verdict
  is green only for the pinned registry.

## 7. After deployment

- [ ] Run the dogfood bond (design 11b) and a full hunter dry run on the live chain with small values: commit, wait
  `COMMIT_MATURITY`, reveal at the documented 500,000 gas limit, withdraw, `settle`. Hold the dogfood bond's collateral
  in a vault other than the one its claim names, and run the watcher from before the unbonding starts.
- [ ] Record the per-chain results above next to the pinned registry entry.
