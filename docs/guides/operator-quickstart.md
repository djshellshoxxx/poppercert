# Operator quickstart

Watch bonds, follow transactions, and check that a deployment is the code you think it is. None of it signs or sends anything.

Everything below ran on a local anvil chain (chain id 31337) seeded by `script/SeedLocal.s.sol`. It is not a deployment guide: for a public testnet go to the [Base Sepolia runbook](../base-sepolia-runbook.md). A bond that has not been falsified so far is not proof its claim is true, and nothing here is a security review.

Commands use the placeholder RPC `https://rpc.example.org`. Printed transactions use `--account <keystore>`: review each one and sign it yourself. `popper-track`, `build-manifest` and `deploy-evidence` are in no audit wave and need an owner decision before real use.

## Setup

Shell variables used below:

```bash
clear
export REGISTRY=<registry address>
export FEE_SINK=<fee sink address>
export BOND=<bond id>
export TX=<transaction hash>
export VERIFIERS=<CanaryPreimageFalsifier=0x..,KeyCompromiseFalsifier=0x..,SignedReleaseFalsifier=0x..,OnChainInvariantFalsifier=0x..>
export WORK=<private directory outside the checkout>
mkdir -p "$WORK"
chmod 700 "$WORK"
```

## Monitoring

### Keeper

`popper-keeper` scans bonds and lists the actions that are due: skim, settle, sweep fees and, with `--commits-from-block`, resolve a commit. It reads state only.

Scan once. Add `--unsigned` to get each due action as unsigned transaction data, and `--json` for one record per line:

```bash
clear
node tools/popper-keeper.mjs --rpc https://rpc.example.org --registry "$REGISTRY" --once
node tools/popper-keeper.mjs --rpc https://rpc.example.org --registry "$REGISTRY" --once --unsigned --json
node tools/popper-keeper.mjs --rpc https://rpc.example.org --registry "$REGISTRY" --once --commits-from-block 0
```

Trimmed output, two weeks after an unbond, with some yield in the mock vault (so most bonds have a skim due):

```text
DUE      skimYield bond=2 [anyone]
  why: fee 467989517 assets (10% of 4679895171 recognised yield); 14d 00h 14m since last skim (routine); credits 437514219179 shares to FEE_SINK
  $ cast send 0x5FbDB2315678afecb367f032d93F642f64180aa3 "skimYield(uint256)" 2 --gas-limit 3000000 --chain 31337 --rpc-url https://rpc.example.org --account <keystore>
...
DUE      settle bond=12 [anyone]
  why: unbonding finished: now 1799331660 > unbondReadyAt 1799330858 and > holdUntil 0; settle credits 48571408917440 shares to the claimant (tolerant final skim runs first)
  $ cast send 0x5FbDB2315678afecb367f032d93F642f64180aa3 "settle(uint256)" 12 --gas-limit 3000000 --chain 31337 --rpc-url https://rpc.example.org --account <keystore>
DUE      sweepFees [anyone]
...
LATER    settle bond=2 from t=1805897221: settle is legal from timestamp 1805897221 (strict > unbondReadyAt 1805897220); 75d 23h 46m to go
UNSUPPORTED resolveCommit: commits are stored under keccak(hunter, commitHash) and cannot be enumerated from state; pass --commits-from-block <n> to read ChallengeCommitted logs (eth_getLogs)
summary: 11 due, 0 optional, 1 upcoming, 0 blocked
```

The `--unsigned --json` records carry a `tx` field:

```text
{"type":"action","action":"settle",...,"tx":{"chainId":"31337","to":"0x5FbDB2315678afecb367f032d93F642f64180aa3","value":"0","data":"0x8df82800...000c","gas":"3000000",...}}
```

Without `--once` it polls. `--accounts <your addresses>` and `--include-optional` add your own claimant actions and credits, and `--rpc2` cross-checks every read against a second endpoint.

### Watcher

`watch-bonds` follows registry events and warns about unbonding windows.

Scan a block range once, or leave `--once` off to follow new blocks (Ctrl-C stops it):

```bash
clear
node tools/watch-bonds.mjs --rpc https://rpc.example.org --registry "$REGISTRY" --from-block 0 --to-block <latest block> --once
node tools/watch-bonds.mjs --rpc https://rpc.example.org --registry "$REGISTRY"
```

```text
[block 40] | UnbondingStarted | bond=#12 | readyAt=1799330435 | remaining=14d 00h 00m | state=UNBONDING | hunterNetShares=47114272750895 | hunterNetAssets=51308335939
[DONE] block=40 | range=0..40 | chunks=1 | events=31
```

In follow mode you also get `[STARTUP]`, `[SEED]` (bonds already unbonding) and `[HEARTBEAT]` lines. For your own commits and deadlines use `popper-journal`, see the [hunter quickstart](hunter-quickstart.md). A watcher that isn't running warns nobody.

## Following a transaction you sent

`popper-track wait` waits until the transaction is final (12 confirmations) and gives a script-safe exit code: 0 only when it succeeded and is final, 1 for everything else (including a timeout), 2 for bad usage.

Wait for a sent transaction:

```bash
clear
node tools/popper-track.mjs wait "$TX" --registry "$REGISTRY" --rpc https://rpc.example.org --chain 31337 --timeout-s 30 --poll-ms 500
```

With too few confirmations and a short timeout:

```text
MINED: Succeeded, 1 of 12 confirmations.
  call: settle to 0x5FbDB2315678afecb367f032d93F642f64180aa3 bondId=12
...
RESULT: timed out: mined, not yet final (exit 1)
```

Once final:

```text
FINAL: Succeeded, 13 of 12 confirmations.
  call: settle to 0x5FbDB2315678afecb367f032d93F642f64180aa3 bondId=12
  The bond is closed and the shares are credited to the claimant. Ending unfalsified does not prove the claim was true.
RESULT: succeeded and final (exit 0)
```

Read the `call:` line. Exit 0 says the transaction went through, not that it was the call you meant, and not that any claim is true. On a local chain, `cast rpc anvil_mine 12` adds the confirmations.

For a one-shot look there is `popper-tx status`. It shows one moment, so don't branch a script on it; use `popper-track wait` for that.

Look once:

```bash
clear
node tools/popper-tx.mjs status "$TX" --rpc https://rpc.example.org --registry "$REGISTRY" --chain 31337
```

## Checking a deployment

### Verify what is on chain

`verify-deployment` compares the deployed bytecode, constants and proxy slots against your local build. It needs `forge build` artifacts (`out/`).

Run a plain check, then the strict one with everything supplied:

```bash
clear
node tools/verify-deployment.mjs --rpc https://rpc.example.org --registry "$REGISTRY" --chain 31337
node tools/verify-deployment.mjs --rpc https://rpc.example.org --registry "$REGISTRY" --chain 31337 --fee-sink "$FEE_SINK" --min-deposit 1000000000000000 --max-deposit 1000000000000000000 --verifiers "$VERIFIERS" --strict
```

Trimmed strict output on the local chain:

```text
[PASS] Local artifacts match the build manifest: 5 artifact(s) match deploy/build-manifest.json (sha256 6812aa3a...)
[PASS] Registry exact bytecode match: 21361 bytes matched (...)
[PASS] Verifier exact bytecode match: 4 verifier(s) matched compiled artifacts byte-for-byte (...)
[PASS] On-chain constants & immutables: all 15 constants + 3 immutables (...) + bondCount=13 verified
[WARN] single RPC endpoint only; pass --rpc2 <independent url> to cross-check against a second source

Result: FAIL (8 passed, 0 failed, 1 warning(s))
```

That `FAIL` is expected: `--strict` refuses any warning, and one RPC is a warning. Give it a second, independent endpoint with `--rpc2`. A pass says the bytes match, not that they are safe.

### Check the build against the manifest

`build-manifest --check` recomputes the pins from `out/` and fails on any difference from `deploy/build-manifest.json`.

Check the local build:

```bash
clear
node tools/build-manifest.mjs --check
```

```text
ok: 5 contracts, compiler settings and src/ match deploy/build-manifest.json (sha256 6812aa3a552373164b66ba1814cd9a6cab37d481be4383c9293ebfd1189ab6a1, from out/)
```

### Keep the evidence

`deploy-evidence` is a hash-chained folder of files you collect. It does not judge whether they are genuine.

Start a bundle, add the strict report, and look at what is still missing:

```bash
clear
node tools/deploy-evidence.mjs init --dir "$WORK/evidence" --commit 6ee3f82ba06aaad346146ad8345a2ab86d901f50 --chain 31337 --registry "$REGISTRY"
node tools/verify-deployment.mjs --rpc https://rpc.example.org --registry "$REGISTRY" --chain 31337 --fee-sink "$FEE_SINK" --min-deposit 1000000000000000 --max-deposit 1000000000000000000 --verifiers "$VERIFIERS" --strict --json > "$WORK/report.json"
node tools/deploy-evidence.mjs add --dir "$WORK/evidence" --role deployment-report "$WORK/report.json"
node tools/deploy-evidence.mjs verify --dir "$WORK/evidence"
node tools/deploy-evidence.mjs status --dir "$WORK/evidence"
```

Use your own commit. With one RPC the report is not `strictOk`, so `add` refuses it, which is the point:

```text
Error: refused as deployment-report: strictOk is not true. Keep it under the role "note" if you want it on file.
```

`status` lists every gate as open:

```text
open             Engineering candidate: missing build-check, ci-results, review-resolution
...
open             Human review: missing audit-report (0 of 2)
...
This tool never closes a gate. Closing a gate is an operator decision.
```

## Where the runbook takes over

This guide stops at local checks. For a real testnet deployment (two independent RPCs, reproducible build, dry run, broadcast, strict verification, target-chain gas and forced-inclusion checks, pinning, rehearsal) follow the [Base Sepolia runbook](../base-sepolia-runbook.md), then the [deployment checklist](../deployment-checklist.md). Deciding that a gate is met is the operator's and owner's call.
