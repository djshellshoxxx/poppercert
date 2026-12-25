# Testnet readiness: which tool checks what

For whoever is preparing the Base Sepolia rehearsal. It maps the readiness list to the tools in this checkout, then
walks through a rehearsal on a local chain.

Read this first:

- **Nothing was deployed to any public network by this work, and no registry address is pinned.**
- **Signing, broadcasting and a real testnet deployment each need separate, explicit authorization from the repository
  owner.** Having the commands is not permission to run them against a public chain.
- The authoritative procedure is still the [Base Sepolia runbook](../base-sepolia-runbook.md) and the
  [deployment checklist](../deployment-checklist.md). This page adds no step to them and replaces none. Where they and
  this page seem to disagree, they win.
- A passing check is evidence about one thing. It is not an audit, and a bond that has not been falsified is never
  proof that its claim is true.

## The readiness list, item by item

The last column says whether [tools/readiness-pipeline.e2e.test.mjs](../../tools/readiness-pipeline.e2e.test.mjs) runs
it. That test uses one local anvil with chain id 84532 and a loopback forwarder as the "second endpoint".

Most rows show only the flags that matter for that row. `verify-deployment` prints a `[WARN]` for every expected value you
left out, for a single endpoint, and for local artifacts that are not the pinned build. Without `--strict` a warning still
exits 0. So use the short commands to look at one thing, and the full strict command of
[step 5](#5-verify-the-deployment-strictly) for evidence.

| Item | Tool and command | What it proves | What it does not prove | In the E2E |
|---|---|---|---|---|
| Reproducible contract builds | `node tools/build-manifest.mjs --check`, `node tools/build-manifest.mjs --clean-copy`, `node client/tools/gen-registry-code.mjs --check`, `node client/tools/verifier-codehashes.mjs --check` | `build-manifest`: the registry and the four Phase-1 verifiers built here match `deploy/build-manifest.json`, `src/` and compiler settings included. The other two: the client's own code tables match the same local build | That a second machine gets the same bytes. Extension contracts are not in the manifest. `verifier-codehashes` also needs `FOUNDRY_PROFILE=extensions forge build` first | `--check` only |
| Deployment configuration validation | `node tools/deploy-plan.mjs --config deploy/base-sepolia.example.json` (fails until the sink placeholder is replaced); for extensions `node tools/deploy-plan-extensions.mjs --config deploy/extensions.example.json` (fails the same way) | The config is well formed: known keys, checksummed addresses, Base deposit bounds | That the values are the ones the owner approved. It never touches a chain | Core planner yes. Extension planner not here, but in `tools/deploy-plan-extensions.e2e.test.mjs` |
| Dry-run deployment preparation | `FOUNDRY_PROFILE=default forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC_URL" --account "$DEPLOYER_ACCOUNT"` (no `--broadcast`) | The script's guards pass against that RPC and nothing is sent | Real gas cost, or that a later broadcast behaves the same | Yes, with anvil's unlocked account instead of a keystore |
| Constructor parameter verification | `node tools/verify-deployment.mjs --rpc "$RPC_URL" --registry "$REGISTRY" --fee-sink "$FEE_SINK" --min-deposit "$MIN_COMMIT_DEPOSIT" --max-deposit "$MAX_COMMIT_DEPOSIT" --deploy-tx "$DEPLOY_TX"` | The deployed immutables equal what you passed, and the creation transaction used the pinned creation code plus exactly those arguments | That the expected values were right in the first place | Yes, including a wrong transaction hash and a second registry with another sink |
| Chain id validation | `chainId` in the planner config, `EXPECTED_CHAIN_ID` for the script, `--chain` on `node tools/verify-deployment.mjs --rpc "$RPC_URL" --registry "$REGISTRY" --chain 84532` | The endpoint reports the chain you named | Which network that is. A local anvil can report 84532 | Matching id only, no wrong-chain case |
| Fee-sink verification | `node tools/verify-deployment.mjs --rpc "$RPC_URL" --registry "$REGISTRY" --fee-sink "$FEE_SINK" --fee-sink-kind eoa` | The immutable sink is that address, and at the pinned block it is an EOA (or with `contract`, a contract), and not an EIP-7702 account when a kind is given | Who holds its key, or that a Safe is configured well. "eoa" only means no code at that block | `eoa` only, `contract` no |
| Commit-deposit bound verification | `node tools/verify-deployment.mjs --rpc "$RPC_URL" --registry "$REGISTRY" --min-deposit 5000000000000000 --max-deposit 1000000000000000000` | The deployed bounds equal those numbers | That the numbers are good economics | Matching values only |
| Registry bytecode verification | the `registry_bytecode` and `artifact_pin` checks of `node tools/verify-deployment.mjs --rpc "$RPC_URL" --rpc2 "$RPC_URL_2" --registry "$REGISTRY"` | Runtime code equals the local build outside the immutable slots, and (`artifact_pin`) that local build is the pinned one. Without `--strict` an unpinned build is only a warning | Anything about storage, or that this is the canonical deployment. It is not explorer source verification | Yes, and again with `verifyRegistryCode` from `client/js/code-check.js` (no command line for that one) |
| Verifier bytecode verification | `node tools/verify-deployment.mjs --rpc "$RPC_URL" --registry "$REGISTRY" --verifiers "CanaryPreimageFalsifier=$CANARY_VERIFIER,KeyCompromiseFalsifier=$KEY_VERIFIER,SignedReleaseFalsifier=$RELEASE_VERIFIER,OnChainInvariantFalsifier=$INVARIANT_VERIFIER"`; for an extension `node tools/verify-extension.mjs --kind solvency-falsifier --address "$SOLVENCY" --registry "$REGISTRY" --rpc "$RPC_URL"` | Each supplied address runs the code built from this checkout | That the verifier logic is correct | The four Phase-1 verifiers. `verify-extension` not here; `tools/deploy-plan-extensions.e2e.test.mjs` runs it on what the extension plan deploys |
| Immutable parameter verification | the `constants_and_immutables` check of `node tools/verify-deployment.mjs --rpc "$RPC_URL" --registry "$REGISTRY" --fee-sink "$FEE_SINK" --min-deposit "$MIN_COMMIT_DEPOSIT" --max-deposit "$MAX_COMMIT_DEPOSIT"`; for extension instances `node tools/verify-extension.mjs --kind hunt-pool --address "$POOL" --registry "$REGISTRY" --rpc "$RPC_URL" --expect BOND_ID=1` | Protocol constants and immutables read from the chain are the expected ones. An immutable you give no expected value for is only shown to agree with the bytecode, so a wrong sink passes with a warning | That an extension's creation transaction was honest, unless `verify-extension` gets its hash with `--deploy-tx`. Without that the creation is not checked. With it the creation input is compared with the local creation code and the immutables (not for `hunt-escrow`, which its pool creates). The commands `deploy-plan-extensions` prints pass it | Registry only. Extension instances in `tools/deploy-plan-extensions.e2e.test.mjs` |
| Proxy and delegation-slot verification | the `proxy_and_delegation` check of `node tools/verify-deployment.mjs --rpc "$RPC_URL" --registry "$REGISTRY"` | Known proxy slots are zero, no EIP-1167 clone or EIP-7702 designator | That no other upgrade pattern exists (the bytecode match covers the rest) | Passing case only; the failing cases are in `tools/verify-deployment.test.mjs` |
| Forbidden opcode inspection | the `forbidden_opcodes` check of `node tools/verify-deployment.mjs --rpc "$RPC_URL" --registry "$REGISTRY"` | No `CREATE`, `CREATE2`, `CALLCODE`, `DELEGATECALL` or `SELFDESTRUCT` in the checked code | Anything about a verifier a claimant picks later | Passing case only, as above |
| Independent RPC endpoint verification | `--rpc2` on `node tools/verify-deployment.mjs --rpc "$RPC_URL" --rpc2 "$RPC_URL_2" --registry "$REGISTRY" --chain 84532 --fee-sink "$FEE_SINK" --min-deposit "$MIN_COMMIT_DEPOSIT" --max-deposit "$MAX_COMMIT_DEPOSIT" --verifiers "CanaryPreimageFalsifier=$CANARY_VERIFIER,KeyCompromiseFalsifier=$KEY_VERIFIER,SignedReleaseFalsifier=$RELEASE_VERIFIER,OnChainInvariantFalsifier=$INVARIANT_VERIFIER" --strict`, and on `node tools/target-probe.mjs --rpc "$RPC_URL" --rpc2 "$RPC_URL_2"` | Both endpoints give the same answer and are on different hosts (another port counts only on loopback). On a shared host strict verification fails, while `target-probe` just reports a single source | That two different people run them. Picking independent providers is on you | Two-source code paths only: the forwarder is **not** independent |
| Registry address pinning preparation | `node client/tools/pin-registry.mjs --rpc "$RPC_URL" --rpc2 "$RPC_URL_2" --registry "$REGISTRY" --chain 84532 --report deployment.json` | The printed entry matches a strict report on address, chain id and code hash, and the client's parser takes it | That the report is genuine (unsigned local file). It writes nothing to `client/tiers.json` | Yes, with a failed report and a second registry refused |
| Testnet rehearsal documentation | this page, the runbook, and `node tools/rehearse-local.mjs --out rehearsal-out` for a local run of the runbook flow | The commands run on a local chain | Anything about Base Sepolia's engine, gas, sequencer or L1 contracts | No (`rehearse-local` has its own test) |
| Deployment evidence collection | `node tools/deploy-evidence.mjs init --dir bundle --commit "$COMMIT" --chain 84532 --registry "$REGISTRY"`, then `add`, `verify`, `status` | Files were not edited, dropped or reordered since they were added, as long as you kept the head digest elsewhere | That any file is true, genuine or complete. It closes no gate | Yes, with a tampered copy |

The per-chain gates (opcodes, precompiles, timestamps, L1 facts) are probed by `node tools/target-probe.mjs --rpc "$RPC_URL"`.
Its `open` items stay open whatever the exit code says.

### Flags the runbook does not mention yet

- `--deploy-tx` and `--fee-sink-kind` of `verify-deployment` are not in runbook Step 3 yet.
- `--report` of `pin-registry` is not in runbook Step 6b yet. Without it the tool still prints an entry, with a warning,
  and the entry's `source` text ends in "(no deployment report checked)". With it, the report must come from a run
  with `--deploy-tx` whose creation check passed: a report from runbook Step 3 as written is refused.
- The runbook's `forge script` lines have no `FOUNDRY_PROFILE=default` in front, and it has no line that unsets the
  build settings forge takes from the environment.
- `build-manifest`, `deploy-plan`, `deploy-evidence` and `verify-extension` are not runbook steps yet. The runbook's own
  manual checks remain the procedure. (`target-probe` is in it, at Step 4.)

The commands `deploy-plan` prints do carry them: both `forge script` commands start with `FOUNDRY_PROFILE=default`, the
broadcast command ends in `--broadcast --slow`, the verify command
has `--deploy-tx "$DEPLOY_TX"` and `--fee-sink-kind`, sends its report to `deployment-report.json`, and the pin command
reads that file with `--report` and writes its JSON answer to `pin-check.json`. That file is what you file as `pin-check`,
and its `entry` member is the entry for `client/tiers.json`.
You fill in `DEPLOY_TX`, the hash of the transaction whose receipt created the registry.
The walk-through below types the same options by hand, with its own file names.
`deploy-plan-extensions` prints the same `unset` line before its forge commands. Its broadcast command ends in
`--broadcast --slow`, and after it the plan prints a `verify-extension --strict` command with `--deploy-tx` for each
instance. The test vault has no verify kind, so the plan checks nothing about it.
`tools/deploy-plan-extensions.e2e.test.mjs` runs that plan on a local anvil chain. No testnet run was made.

## Local rehearsal, step by step

Everything here talks to anvil on loopback, using anvil's public test accounts through `--unlocked`. No key is typed,
stored or needed. Run the blocks in order, in **one** shell, from the repository root. You need Foundry, Node 22 or
newer and `jq`. The output shown is trimmed from a real run; your head digests will differ.

Move any `.env` file out of the repository root first: forge loads it. The scripts also leave records in `broadcast/`,
`cache/` and `cache-extensions/` (all ignored by git).

### 1. Start a chain and a second endpoint

The forwarder is a second port in front of the same node. It lets the two-endpoint checks run and is not a second
source. If port 8611 or 8612 is taken, pick others, or you could end up talking to somebody else's node.

Run: anvil with chain id 84532 plus a TCP forwarder, both in the background

```bash
clear
export PATH="$HOME/.foundry/bin:$PATH"
export WORK="$(mktemp -d)"
export RPC_URL=http://127.0.0.1:8611
export RPC_URL_2=http://127.0.0.1:8612
export SENDER=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266   # anvil public account 0
anvil --host 127.0.0.1 --port 8611 --chain-id 84532 --silent &
ANVIL_PID=$!
node -e "require('net').createServer(c=>{const u=require('net').connect(8611,'127.0.0.1');c.pipe(u);u.pipe(c);c.on('error',()=>u.destroy());u.on('error',()=>c.destroy())}).listen(8612,'127.0.0.1')" &
FORWARD_PID=$!
sleep 2
cast chain-id --rpc-url "$RPC_URL_2"
```

### 2. Check the build

Run: build, compare with the pinned manifest, save the result

```bash
clear
forge build
node tools/build-manifest.mjs --check
node tools/build-manifest.mjs --check --json > "$WORK/build-check.json"
```

```text
ok: 5 contracts, compiler settings and src/ match deploy/build-manifest.json (sha256 6812aa3a..., from out/)
```

### 3. Validate the config and take the environment from it

The fee sink is anvil's account 9, a throwaway. The `unset` and `export` lines are the ones the planner prints. The
`unset` line comes first: it clears a leftover salt and every build setting forge would take from the environment, so
that what you deploy is the build `build-manifest` checked. It does not clear a `.env` file in the project root or
`~/.foundry/foundry.toml`, and forge reads the same names in lower case too. The plan says so; look for yourself.

Run: make a config from the example, print the plan, export its values

```bash
clear
jq '.feeSink="0xa0Ee7A142d267C1f36714E4a8F75612F20a79720" | .name="Local rehearsal"' deploy/base-sepolia.example.json > "$WORK/config.json"
node tools/deploy-plan.mjs --config "$WORK/config.json"
unset DEPLOY_SALT FOUNDRY_CONFIG FOUNDRY_EVM_VERSION FOUNDRY_OPTIMIZER FOUNDRY_OPTIMIZER_RUNS FOUNDRY_OPTIMIZER_DETAILS FOUNDRY_VIA_IR FOUNDRY_SOLC FOUNDRY_SOLC_VERSION FOUNDRY_BYTECODE_HASH FOUNDRY_CBOR_METADATA FOUNDRY_OUT FOUNDRY_REMAPPINGS FOUNDRY_REVERT_STRINGS FOUNDRY_ADDITIONAL_COMPILER_PROFILES FOUNDRY_COMPILATION_RESTRICTIONS DAPP_EVM_VERSION DAPP_OPTIMIZER DAPP_OPTIMIZER_RUNS DAPP_OPTIMIZER_DETAILS DAPP_VIA_IR DAPP_SOLC DAPP_SOLC_VERSION DAPP_BYTECODE_HASH DAPP_CBOR_METADATA DAPP_OUT DAPP_REMAPPINGS DAPP_REVERT_STRINGS DAPP_ADDITIONAL_COMPILER_PROFILES DAPP_COMPILATION_RESTRICTIONS
export FEE_SINK=0xa0Ee7A142d267C1f36714E4a8F75612F20a79720
export MIN_COMMIT_DEPOSIT=5000000000000000
export MAX_COMMIT_DEPOSIT=1000000000000000000
export EXPECTED_CHAIN_ID=84532
export ALLOW_CONTRACT_SINK=0
```

```text
Deployment plan: Local rehearsal (chainId 84532, CREATE)
...
  unset DEPLOY_SALT FOUNDRY_CONFIG FOUNDRY_EVM_VERSION ...
  export FEE_SINK=0xa0Ee7A142d267C1f36714E4a8F75612F20a79720
...
  # set manually: DEPLOYER_ACCOUNT (keystore name, or use --ledger)
  # set manually: RPC_URL (RPC URL, not committed)
```

### 4. Dry run, then deploy to the local node

The planner prints `--account "$DEPLOYER_ACCOUNT"`. On anvil we use `--unlocked --sender` instead. `FOUNDRY_PROFILE=default`
in front keeps a profile left in your shell (the extensions or fork one, say) from changing the build.

Run: simulate, then broadcast to anvil only, and read the addresses back

```bash
clear
FOUNDRY_PROFILE=default forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC_URL" --unlocked --sender "$SENDER" | tee "$WORK/dry-run.txt"
FOUNDRY_PROFILE=default forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC_URL" --unlocked --sender "$SENDER" --broadcast --slow
export RECORD=broadcast/Deploy.s.sol/84532/run-latest.json
addr() { jq -r --arg n "$1" '.transactions[] | select(.contractName == $n) | .contractAddress' "$RECORD"; }
export REGISTRY="$(addr PopperRegistry)"
export CANARY_VERIFIER="$(addr CanaryPreimageFalsifier)"
export KEY_VERIFIER="$(addr KeyCompromiseFalsifier)"
export RELEASE_VERIFIER="$(addr SignedReleaseFalsifier)"
export INVARIANT_VERIFIER="$(addr OnChainInvariantFalsifier)"
export DEPLOY_TX="$(jq -r '.transactions[] | select(.contractName == "PopperRegistry") | .hash' "$RECORD")"
cast receipt "$DEPLOY_TX" contractAddress --rpc-url "$RPC_URL"
```

```text
SIMULATION COMPLETE. To broadcast these transactions, add --broadcast ...
ONCHAIN EXECUTION COMPLETE & SUCCESSFUL.
0x5FbDB2315678afecb367f032d93F642f64180aa3
```

Keep `--slow`, and check the receipt as in the last line: without `--slow` forge can file a hash under the wrong
contract in its record.

### 5. Verify the deployment, strictly

Run: strict two-endpoint verification with the creation transaction and the sink kind

```bash
clear
node tools/verify-deployment.mjs --rpc "$RPC_URL" --rpc2 "$RPC_URL_2" --registry "$REGISTRY" --chain 84532 \
  --fee-sink "$FEE_SINK" --min-deposit "$MIN_COMMIT_DEPOSIT" --max-deposit "$MAX_COMMIT_DEPOSIT" \
  --verifiers "CanaryPreimageFalsifier=$CANARY_VERIFIER,KeyCompromiseFalsifier=$KEY_VERIFIER,SignedReleaseFalsifier=$RELEASE_VERIFIER,OnChainInvariantFalsifier=$INVARIANT_VERIFIER" \
  --deploy-tx "$DEPLOY_TX" --fee-sink-kind eoa --strict --json > "$WORK/deployment.json"
jq -c '{strictOk, warnings, failed}, [.checks[] | "\(.id)=\(.ok)"]' "$WORK/deployment.json"
```

```text
{"strictOk":true,"warnings":[],"failed":0}
["rpc_agreement=true","artifact_pin=true","registry_bytecode=true","verifier_bytecodes=true","proxy_and_delegation=true","forbidden_opcodes=true","constants_and_immutables=true","fee_sink_code=true","deploy_tx=true"]
```

With another real transaction hash in `--deploy-tx` the same command exits 1, and only `deploy_tx` fails:

```text
the input is not the pinned creation code plus three constructor words (751 bytes, expected 21816); the transaction created 0xe7f1...0512, not the registry
```

### 6. Prepare the pin

This prints an entry. It does not edit `client/tiers.json`, and you should not commit a local address into it.

Run: print the registry entry, gated on the strict report, and keep the JSON answer for the evidence bundle

```bash
clear
node client/tools/pin-registry.mjs --rpc "$RPC_URL" --rpc2 "$RPC_URL_2" --registry "$REGISTRY" --chain 84532 \
  --name "Local rehearsal" --report "$WORK/deployment.json" --json > "$WORK/pin-check.json"
jq .entry "$WORK/pin-check.json"
```

```text
chain 84532, block 5, runtime code 21361 bytes, 2 RPC sources
The entry matches the strict deployment report (registry address, chain id, code hash). ...
{
  "name": "Local rehearsal",
  "codehash": "0xbabe39c333753fcee16ce65f82d637ecdab0cf78642618323ca206b0a9578ddb",
  "chainId": 84532,
  "address": "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  "source": "deployment pinned with client/tools/pin-registry.mjs",
  "audited": false
}
```

### 7. Probe the target (and see it fail here)

Anvil is not an OP Stack chain, so with chain id 84532 the probe fails and exits 1. That is the honest result, not
something to work around.

Run: probe once as text and once as JSON

```bash
clear
node tools/target-probe.mjs --rpc "$RPC_URL" --rpc2 "$RPC_URL_2" --chain 84532 --registry "$REGISTRY" --account "$FEE_SINK" > "$WORK/probe.txt"
grep -E "fail |failed," "$WORK/probe.txt"
node tools/target-probe.mjs --rpc "$RPC_URL" --rpc2 "$RPC_URL_2" --chain 84532 --registry "$REGISTRY" --account "$FEE_SINK" --json > "$WORK/probe.json"
```

```text
unsupported     fail   opstack.l1block                    not an OP Stack chain: no L1Block predeploy at 0x4200000000000000000000000000000000000015 (chain 84532 is expected to have one)
1 failed, 18 open (not settled by this probe). FAILED; this is evidence, not a clearance.
```

Do not read the reverse as reassurance either: a plain anvil with its own chain id 31337 finishes with no failed item.
The probe cannot tell a rehearsal from a real target.

### 8. The evidence bundle

The order is `init`, `add` each file under its role, `verify`, write the head down somewhere else, then
`verify --head` whenever you need to know nothing changed. `status` lists what each readiness decision still lacks.
`node tools/deploy-evidence.mjs --help` lists the roles.

`status` counts a file towards a readiness decision or leaves it out. The roles fall into three groups.

`add` refuses a wrong file, and `verify` fails on one, for three roles. `deployment-report` takes only a strict
two-source report for the bundle's chain and registry whose creation transaction was checked. `target-probe-report`
takes only a probe with the same chain id and no failed item, so the failing probe above is refused (keep it as `note`).
`extension-report` takes only an ok `verify-extension --strict --json` report for the bundle's chain and registry whose
creation transaction was checked (an escrow that its pool vouches for counts); `status` lists it for information and no
decision asks for it.

Some files are kept and not counted. `status` lists each `build-check` and `pin-check` left out this way, with the reason:

- `build-check` counts only as the `--json` answer of a passing `build-manifest --check`. That file names no commit and no
  chain, so nothing ties it to the bundle's commit.
- `pin-check` counts only as the `pin-registry --json` answer with `reportChecked` true, for the bundle's chain id and
  registry. A bare entry, the thing you paste into `client/tiers.json`, is not counted: it does not show that a report
  was checked. `--report` is still optional for `pin-registry` itself.
- `target-probe-report` does not count when one endpoint alone gave an engine, gas, vault, registry or account result.
  `status` says how many such probes there are while no other probe counts, and always as `probeSingleSource` in its
  `--json` answer.

A bundle made before the `build-check` and `pin-check` rules still verifies; such a file in it just stops counting.

Every other role is counted on presence alone (no decision asks for `note`): a `ci-results` file that says the run
failed counts like any other. All files go through a plain-text secret scan. The scan refuses JSON marked `"secret":
true` and a reveal call with a literal proof or salt that carries no transaction hash, and it can miss things (a reveal
inside a trace, for one), so read each file before you add it.

Run: create the bundle, add the outputs, verify and report

```bash
clear
node tools/deploy-evidence.mjs init --dir "$WORK/bundle" --commit "$(git rev-parse HEAD)" --chain 84532 --registry "$REGISTRY"
node tools/deploy-evidence.mjs add --dir "$WORK/bundle" --role build-check "$WORK/build-check.json"
node tools/deploy-evidence.mjs add --dir "$WORK/bundle" --role deployment-report "$WORK/deployment.json"
node tools/deploy-evidence.mjs add --dir "$WORK/bundle" --role dry-run-log "$WORK/dry-run.txt"
node tools/deploy-evidence.mjs add --dir "$WORK/bundle" --role broadcast-receipts "$RECORD"
node tools/deploy-evidence.mjs add --dir "$WORK/bundle" --role pin-check "$WORK/pin-check.json"
node tools/deploy-evidence.mjs add --dir "$WORK/bundle" --role target-probe-report "$WORK/probe.json"
node tools/deploy-evidence.mjs add --dir "$WORK/bundle" --role note "$WORK/probe.json"
HEAD_DIGEST="$(node tools/deploy-evidence.mjs verify --dir "$WORK/bundle" --json | jq -r .head)"
node tools/deploy-evidence.mjs verify --dir "$WORK/bundle" --head "$HEAD_DIGEST"
node tools/deploy-evidence.mjs status --dir "$WORK/bundle"
```

```text
Error: refused as target-probe-report: the probe has failed items. Keep it under the role "note" if you want it on file.
...
Records  : 6
PASS: files and chain are consistent.
...
open             Engineering candidate: missing ci-results, review-resolution
open             Target compatibility: missing target-probe-report, target-traces, fork-observations
open             Signing and broadcast: missing operator-approval
open             Deployment verification and pinning: missing source-verification, codehash-check, client-verdict
...
This tool never closes a gate. Closing a gate is an operator decision.
```

This bundle says chain 84532 although it came from anvil, and nothing inside it can tell. **Never file a local bundle
as testnet evidence.** Delete it, or label the folder as local where nobody can miss it.

### 9. Stop what you started

Run: stop the node and the forwarder by their process ids

```bash
clear
kill "$ANVIL_PID" "$FORWARD_PID"
```

To run the same chain of tools as a test, with the negative cases, after `forge build`:

Run: the end-to-end test (it starts and stops its own anvil)

```bash
clear
CI_REQUIRE_BUILD=1 node --test tools/readiness-pipeline.e2e.test.mjs
```

## What still needs the owner

- **Explicit authorization to sign and to broadcast**, for a named chain, account and set of inputs. Nothing on this
  page grants it.
- **The fee sink address and its sign-off.** It is immutable. The tools check that the chain holds the address you
  named, not that you named the right one. Before mainnet the runbook also asks for counsel sign-off on fee routing.
- **Deployment inputs**: deposit bounds, CREATE or CREATE2 (and the salt), and the independent RPC providers.
- **Open decisions the tools name themselves.** `build-manifest`, `deploy-evidence`, `verify-extension`,
  `deploy-plan-extensions` and `gen-registry-code` say in their `--help` that they are in no audit wave and need an
  owner decision before real use. The manifest has no extension pins yet, and the extension planner does not cover
  `CoUnderwritingPool`.
- **What `target-probe` leaves open**: the items it marks `needs-operator`, among them forced inclusion, transaction
  ordering, full verifier gas and the economic parameters.
- **Whether `--report` should be mandatory** for `pin-registry`. Today it is optional.
- **Whether `--strict` should require `--deploy-tx`** in `verify-deployment`. Today a strict run without it still exits
  0; the report says the creation was not checked (`deploy_tx` has `ok` null, `summary.creationChecked` is false), and
  such a report cannot back a pin. A script that reads only the exit code does not see the difference.
- **Which creation paths count.** The creation check knows a deployment made directly by a transaction or through the
  standard CREATE2 factory. One made by a Safe or another factory fails it, even when honest.
- **The human audits.** Two independent audits of the final bytecode are a release gate in the runbook. No tool here
  stands in for them.
