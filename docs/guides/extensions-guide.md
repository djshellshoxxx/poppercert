# Extensions: participant guide

**Read this first.**

- The extensions are separate contracts, outside the frozen registry. Nothing here changes the registry.
- They are not audited. They are in no audit wave and need an owner decision before real use.
- This project has not deployed them anywhere. Any instance you find was deployed by somebody else, so check it (see [Check an instance first](#check-an-instance-first)).
- An open bond is only **not falsified so far**. That is never proof that its claim is true.

This guide covers [pledging](#pledge-to-a-hunt-pool), [hunting through a pool](#hunt-through-a-pool), [recovering a deposit](#recover-a-deposit-or-a-pledge), [unsigned transactions](#unsigned-transactions-for-a-hardware-wallet-or-a-safe) and the [solvency witness](#the-solvency-falsifier-witness). Co-underwriting and the trust gate are [pending](#counderwritingpool-participation-pending). Contract behaviour is described in [extensions/README.md](../../extensions/README.md), and the states and timings of the registry in [lifecycles.md](lifecycles.md).

The tools hold no key and send nothing. They print `cast` commands or write unsigned transaction data, and you do the signing.

## How to run the examples

Every `sh` block below runs against a throwaway local chain, in order, in one shell, from the repository root. You need Foundry (`forge`, `cast`, `anvil`), Node 22 or newer with `npm`, and `jq`. Ports 8545 and 8546 must be free: if something else already answers on 8545, the blocks would talk to that node instead.

On the local chain the examples use anvil's unlocked accounts (`--unlocked --from`). On a real chain you read each printed command, then run it with your own `--account <keystore>` and your own RPC URL. The helper `run_printed` below exists only for the practice chain: it pipes printed commands straight into a shell, which you should never do with real funds.

`cast send` can exit 0 for a transaction that reverted. Read `status` in the receipt: `1` is success, `0` is a revert.

Set up the practice chain: install the OpenZeppelin sources, build, start anvil, seed a registry with mock tokens, and deploy two hunt pools.

```sh
clear
export PATH="$HOME/.foundry/bin:$PATH"
npm ci --ignore-scripts --no-audit --no-fund
forge build
FOUNDRY_PROFILE=extensions forge build
set -o pipefail
WORK=$(mktemp -d)
RPC=http://127.0.0.1:8545
anvil --port 8545 --silent &
ANVIL_PID=$!
until cast chain-id --rpc-url "$RPC" >/dev/null 2>&1; do sleep 0.2; done
SEED=$(forge script script/SeedLocal.s.sol --rpc-url "$RPC" --broadcast | sed -n 's/^ *SEED_JSON=//p')
REG=$(echo "$SEED" | jq -r .registry)
TOKEN=$(echo "$SEED" | jq -r .asset)
VAULT=$(echo "$SEED" | jq -r .vaultA)
CLAIMANT=$(echo "$SEED" | jq -r .claimant)
HUNTER=$(echo "$SEED" | jq -r .hunter)
PLEDGER=0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC
# local mock token only: a real bounty token has no public mint
cast send "$TOKEN" "mint(address,uint256)" "$PLEDGER" 5000000 --rpc-url "$RPC" --unlocked --from "$PLEDGER" >/dev/null
now() { cast block latest -f timestamp --rpc-url "$RPC"; }
warp() { cast rpc evm_increaseTime "$1" --rpc-url "$RPC" >/dev/null; cast rpc evm_mine --rpc-url "$RPC" >/dev/null; }
run_printed() { jq -r '.commands[].command' | sed -e "s#https://rpc.example.org#$RPC#g" -e "s#--account <keystore>#--unlocked --from $1#g" | bash -e; }
deploy_pool() {
  HUNT_REGISTRY="$REG" HUNT_BOND_ID="$1" HUNT_BOUNTY_TOKEN="$TOKEN" HUNT_DEADLINE=$(( $(now) + $2 )) \
  FOUNDRY_PROFILE=extensions forge script script/DeployExtensions.s.sol:DeployExtensions --sig "runHuntPool()" \
    --rpc-url "$RPC" --unlocked --sender "$CLAIMANT" --broadcast | sed -n 's/^ *HuntPool \(0x[0-9a-fA-F]*\)$/\1/p'
}
POOL=$(deploy_pool 3 604800)
POOL2=$(deploy_pool 1 86400)
```

Seeded bond 3 has a test verifier that accepts the text `the black swan`. Bond 1 is a second open bond, used for the failure cases.

## Check an instance first

Do this before you approve, pledge or commit anything. A look-alike contract can answer every getter the same way. The command-printing tools (`popper-pools`, `popper-ext-tx`) do **not** check the code for you; only `popper-pools hunt commit` compares the escrow address and the commit formula, which is not a code check.

Check that the first pool is the code in this repository and points where you expect.

```sh
clear
node tools/verify-extension.mjs --kind hunt-pool --address "$POOL" --registry "$REG" --rpc "$RPC" --chain 31337 --expect BOND_ID=3
```

`--kind` can be `hunt-pool`, `hunt-escrow`, `co-underwriting`, `trust-gate` or `solvency-falsifier`. On a real chain add `--rpc2` (a second endpoint on another host), `--chain`, `--expect` for every immutable, and `--strict`, which fails unless all of that is there.

**A pass means** the runtime code matches your local build of this repository, which is unaudited, and the immutables agree with the getters and your expectations.

**A pass does not mean:**

- that the token, the vault or the bond behind the instance is any good (only the facts listed are checked);
- that the registry at `--registry` is genuine (check it with `tools/verify-deployment.mjs`);
- that the constructor really ran: a hostile deployer can install the same code with other immutables or pre-written storage, such as a pledge nobody made, because this tool does not read the creation transaction;
- that the claim is true.

If it fails, send nothing to that address.

## Pledge to a hunt pool

A pledge is an ERC-20 side bounty for whoever falsifies the bond through this pool.

**What you can lose:** the whole pledge. If anyone wins, all pledges go to the winner, and on an insider-provable verifier (canary preimage, key compromise, signed release, or an invariant whose target the claimant controls) the claimant can win its own pool. You cannot withdraw early. A pledge stays locked until the pool opens refunds: the bond closes, or the verifier code changes and the hold passes, or both the deadline and the hold pass with no winner. Any commit posted before the deadline can push the hold about 24 hours past it.

**Recovery:** `hunt refund`, once refunds are open (see [below](#recover-a-deposit-or-a-pledge)).

**Not checked:** `popper-pools` does not verify the pool code, the token's behaviour (fee-on-transfer and rebasing tokens are unsupported), or whether the claim is provable by an insider.

Look at the pool, then approve and pledge 1,000,000 base units.

```sh
clear
node tools/popper-pools.mjs hunt status --pool "$POOL" --rpc "$RPC" --from "$PLEDGER"
node tools/popper-pools.mjs hunt pledge --pool "$POOL" --amount 1000000 --from "$PLEDGER" --rpc "$RPC" --json | run_printed "$PLEDGER"
node tools/popper-pools.mjs hunt status --pool "$POOL" --rpc "$RPC" --from "$PLEDGER"
```

Amounts are integers in the token's base units. `--from` is the address that will sign.

## Hunt through a pool

The order is commit, wait, reveal. The pool creates a one-use **escrow** contract for your address and a random nonce, and that escrow is the hunter the registry sees. You never deploy it yourself.

1. `commitChallenge` goes through the pool with the bond's commit deposit in ETH. Only a blinded hash is sent.
2. Wait at least 10 minutes after the commit is mined. Reveal no later than 24 hours after that.
3. `revealAndFalsify` through the pool. The first valid reveal wins.
4. The winner pulls the side bounty, the slashed vault shares and the deposit.

**What you can lose:**

- The deposit, if the bond is still open when your window ends and you have not made a valid reveal: you missed the window, the proof was wrong, you lost the proof or salt, or you prepared the commit offline with a wrong pool, registry or bond. A rejected reveal reverts and costs only gas. But the commit is bound to that one proof, so a different proof needs a new commit and a new deposit.
- The win: commit-reveal does not remove sequencer censorship, transaction-ordering risk or state-only verifier front-running. Somebody else can reveal first.
- Your advantage: the reveal publishes the proof.

**Back up the file.** `hunt commit` writes a backup (mode 0600) holding the proof and salt. It is the only copy of the salt. Lose it and the commit cannot be revealed. It is secret until the reveal.

**Not checked:** `popper-pools hunt commit` cannot tell whether your proof falsifies the claim, so test it offline first. `hunt reveal` cannot tell whether the verifier will accept it. The printed reveal passes the proof and salt on a command line, which other users of your machine may see.

Commit, check the new escrow, wait 10 minutes (warped here), then reveal. A second hunter, the pledger account, commits too and will lose.

```sh
clear
printf 'the black swan' > "$WORK/proof.bin"
printf 'a wrong guess' > "$WORK/guess.bin"
node tools/popper-pools.mjs hunt commit --pool "$POOL" --from "$HUNTER" --proof-file "$WORK/proof.bin" --out "$WORK/hunt.json" --rpc "$RPC" --json | run_printed "$HUNTER"
node tools/popper-pools.mjs hunt commit --pool "$POOL" --from "$PLEDGER" --proof-file "$WORK/guess.bin" --out "$WORK/loser.json" --rpc "$RPC" --json | run_printed "$PLEDGER"
ESCROW=$(jq -r .hunter "$WORK/hunt.json")
NONCE=$(jq -r .commitNonce "$WORK/hunt.json")
node tools/verify-extension.mjs --kind hunt-escrow --address "$ESCROW" --registry "$REG" --pool "$POOL" --owner "$HUNTER" --nonce "$NONCE" --rpc "$RPC"
warp 601
node tools/popper-pools.mjs hunt reveal --backup "$WORK/hunt.json" --rpc "$RPC" --json | run_printed "$HUNTER"
```

The reveal is prepared by `popper-pools hunt reveal` and nothing else: `popper-ext-tx` refuses to export it. Send at least 800,000 gas; the printed command sets 1,000,000 plus 50 per proof byte. Too little gas changes nothing and you can retry inside the window.

Claim the bounty, the vault shares and your deposit.

```sh
clear
node tools/popper-pools.mjs hunt claim-bounty --pool "$POOL" --to "$HUNTER" --from "$HUNTER" --rpc "$RPC" --json | run_printed "$HUNTER"
node tools/popper-pools.mjs hunt claim-shares --pool "$POOL" --to "$HUNTER" --amount all --from "$HUNTER" --rpc "$RPC" --json | run_printed "$HUNTER"
node tools/popper-pools.mjs hunt withdraw-eth --pool "$POOL" --nonce "$NONCE" --to "$HUNTER" --amount all --from "$HUNTER" --rpc "$RPC" --json | run_printed "$HUNTER"
```

Payouts are pulls: nothing arrives until you claim it. Vault shares are not the underlying asset. Never use the registry as `--to`: the share and ETH withdrawals would revert, and the tools do not refuse a bounty claim that would strand the tokens there.

## Recover a deposit or a pledge

Nothing is refunded automatically. An unrevealed commit ends in one of two ways when somebody calls `resolveCommit` (anyone may):

| Situation | Result |
|---|---|
| The bond closed before your reveal window ended (the 10 minute wait counts too), or the verifier code changed | The deposit is credited to your escrow. Withdraw it with `hunt withdraw-eth`. |
| Your window passed and neither happened | The deposit is **burned**. It is gone. |

A bond closing after your window does not bring a burned deposit back.

The losing hunter from above: the bond was falsified inside their window, so the deposit comes back.

```sh
clear
node tools/popper-pools.mjs hunt resolve --backup "$WORK/loser.json" --rpc "$RPC" --json | run_printed "$PLEDGER"
# the direct way out: the owner calls the escrow, with no pool in between
LOSER_ESCROW=$(jq -r .hunter "$WORK/loser.json")
CREDIT=$(cast call "$REG" "ethCredits(address)(uint256)" "$LOSER_ESCROW" --rpc-url "$RPC" | awk '{print $1}')
node tools/popper-ext-tx.mjs export escrow.withdrawEth --contract "$LOSER_ESCROW" --chain 31337 --to "$PLEDGER" --amount "$CREDIT" --out "$WORK/escrow.json"
cast send "$(jq -r .to "$WORK/escrow.json")" "$(jq -r .data "$WORK/escrow.json")" --gas-limit "$(jq -r .gas "$WORK/escrow.json")" --rpc-url "$RPC" --unlocked --from "$PLEDGER" >/dev/null
```

Lost the backup? You can still resolve and withdraw if you know the pool, your address and the nonce (`hunt resolve --pool ... --from ... --nonce ...`). The nonce is the third indexed field of the `ChallengeCommitted` log that the **pool** emitted in your commit transaction. The registry emits another event with the same name in the same transaction, and that one has no nonce. Proof and salt cannot be recovered.

The sequence above calls `withdrawEth` straight on the escrow, which works even if the pool is the problem. `hunt withdraw-eth` through the pool does the same job. Either way the escrow only pays out credit the registry already holds for it, so resolve first. The file format is described [below](#unsigned-transactions-for-a-hardware-wallet-or-a-safe).

The second pool shows the failure: a commit that is never revealed, and a pledger who gets the pledge back because nobody won. The pledge is made with [exported unsigned transactions](#unsigned-transactions-for-a-hardware-wallet-or-a-safe).

## Unsigned transactions for a hardware wallet or a Safe

`popper-ext-tx` writes `{chainId, to, value, data, gas}` for one `HuntPool` or `HuntCommitEscrow` call, or a Safe Transaction Builder batch. It reads no network. Actions: `hunt.approve`, `hunt.pledge`, `hunt.commit`, `hunt.resolve`, `hunt.claimBounty`, `hunt.claimShares`, `hunt.withdrawEth`, `hunt.refund` and `escrow.withdrawEth`. There is no reveal and nothing for co-underwriting or the trust gate.

**What you can lose:** the same as the printed commands, plus you can sign something wrong. The tool checks your inputs only, so the contract may still revert, and a wrong address is exported happily. Decode and compare `to` and `data` on your device.

**Recovery:** an exported file is not a transaction. Delete it and export again. Files are written with mode 0600 and never overwritten.

**Not checked:** the contract at `--contract`, your balance, allowance, deadlines and bond state. Run `verify-extension` first.

`hunt.commit` takes the nonce and hash from a `popper-pools hunt commit` backup and the exact deposit from `commitDepositWei` in `hunt status --json`. It has no `--safe` form: the account that commits must be the one that reveals, and a Safe proposal would share the reveal calldata (proof and salt) before it executes. So these tools give a Safe no batch route for hunting.

Export approve and pledge for the second pool, sign and send them here with `cast send`, and write the same pledge as a Safe batch for import into the Transaction Builder.

```sh
clear
node tools/verify-extension.mjs --kind hunt-pool --address "$POOL2" --registry "$REG" --rpc "$RPC" --expect BOND_ID=1
node tools/popper-ext-tx.mjs export hunt.approve --contract "$POOL2" --chain 31337 --token "$TOKEN" --amount 500000 --out "$WORK/approve.json"
node tools/popper-ext-tx.mjs export hunt.pledge --contract "$POOL2" --chain 31337 --amount 500000 --out "$WORK/pledge.json"
for f in approve pledge; do
  cast send "$(jq -r .to "$WORK/$f.json")" "$(jq -r .data "$WORK/$f.json")" --gas-limit "$(jq -r .gas "$WORK/$f.json")" --rpc-url "$RPC" --unlocked --from "$PLEDGER" >/dev/null
done
node tools/popper-ext-tx.mjs export hunt.pledge --contract "$POOL2" --chain 31337 --token "$TOKEN" --amount 500000 --safe --out "$WORK/pledge-safe.json"
```

With a hardware wallet, send `to`, `data`, `value` and `gas` through your signer, for example `cast send` with `--ledger` or `--trezor`. This project has not tried a device or a live Safe.

Now the failure case: commit on the second pool, let the window expire, resolve (the deposit burns), then refund the pledge.

```sh
clear
printf 'never revealed' > "$WORK/late.bin"
node tools/popper-pools.mjs hunt commit --pool "$POOL2" --from "$HUNTER" --proof-file "$WORK/late.bin" --out "$WORK/late.json" --rpc "$RPC" --json | run_printed "$HUNTER"
warp 87601
node tools/popper-pools.mjs hunt resolve --backup "$WORK/late.json" --rpc "$RPC" --json | run_printed "$HUNTER"
cast call "$POOL2" "ethCreditOf(address,bytes32)(uint256)" "$HUNTER" "$(jq -r .commitNonce "$WORK/late.json")" --rpc-url "$RPC"
node tools/popper-pools.mjs hunt refund --pool "$POOL2" --to "$PLEDGER" --from "$PLEDGER" --rpc "$RPC" --json | run_printed "$PLEDGER"
```

The `cast call` prints `0`: the forfeited deposit was credited to the registry's burn address, not to you.

## The solvency falsifier witness

`RegistrySolvencyFalsifier` is a verifier for a bond whose claim is "this registry can pay what it owes": in ETH, and in the shares of one vault if the claim names one. `tools/solvency-witness.mjs` adds up the liabilities it can enumerate at one block and, if the registry is short, builds the proof file and prints the commit command. It reads only.

**What you can lose:** your commit deposit, if the witness stops being true before the reveal (liabilities move or new liquidity arrives), if you commit against a verifier that is not this one, or if you miss the window. The witness is built from public state, so someone else can build the same one and reveal first. A bond that stakes shares of the vault it covers pays you in shares of a ledger that is already short.

**Recovery:** as for any registry commit, `popper-cli hunter resolve`, then `popper-cli claimant withdraw-eth`. A forfeited deposit is gone.

**Not checked:** "no shortfall found" covers only what was enumerated from the logs since `--from-block` (use the deployment block). It is not proof of solvency. One run reads one ledger: `--vault` for the shares, `--eth` for ETH. The claim below covers both, so a complete check needs both runs. Without `--local-rpc` the gas figure is an estimate and the verifier is not simulated.

Deploy the verifier, create a small bond on it, check it, and scan both ledgers. Exit code 0 means no shortfall was found.

```sh
clear
SOLV=$(FOUNDRY_PROFILE=extensions forge script script/DeployExtensions.s.sol:DeployExtensions --rpc-url "$RPC" --unlocked --sender "$CLAIMANT" --broadcast | sed -n 's/^ *RegistrySolvencyFalsifier \(0x[0-9a-fA-F]*\)$/\1/p')
CLAIM=$(cast abi-encode "f(address,address)" "$REG" "$VAULT")
cast send "$TOKEN" "mint(address,uint256)" "$CLAIMANT" 1000000 --rpc-url "$RPC" --unlocked --from "$CLAIMANT" >/dev/null
node tools/popper-cli.mjs claimant create --registry "$REG" --vault "$VAULT" --verifier "$SOLV" --claim-params "$CLAIM" --spec-hash 0x1111111111111111111111111111111111111111111111111111111111111111 --unbonding-days 30 --commit-deposit-wei 10000000000000000 --assets 1000000 --rpc "$RPC" --json | run_printed "$CLAIMANT"
DOGFOOD=$(cast call "$REG" "bondCount()(uint256)" --rpc-url "$RPC")
node tools/verify-extension.mjs --kind solvency-falsifier --address "$SOLV" --registry "$REG" --claim-params "$CLAIM" --rpc "$RPC"
node tools/solvency-witness.mjs --rpc "$RPC" --registry "$REG" --vault "$VAULT" --from-block 0 --bond "$DOGFOOD"
node tools/solvency-witness.mjs --rpc "$RPC" --registry "$REG" --eth --from-block 0 --bond "$DOGFOOD"
```

A healthy registry cannot be made short from outside, so to see the other branch we cheat: anvil lets us act as the registry and throw its vault shares away. This is impossible on a real chain.

```sh
clear
cast rpc anvil_impersonateAccount "$REG" --rpc-url "$RPC" >/dev/null
cast rpc anvil_setBalance "$REG" 0xde0b6b3a7640000 --rpc-url "$RPC" >/dev/null
HELD=$(cast call "$VAULT" "balanceOf(address)(uint256)" "$REG" --rpc-url "$RPC" | awk '{print $1}')
cast send "$VAULT" "transfer(address,uint256)" 0x000000000000000000000000000000000000dEaD "$(( HELD / 2 ))" --rpc-url "$RPC" --unlocked --from "$REG" >/dev/null
BLOCK=$(cast block-number --rpc-url "$RPC")
anvil --fork-url "$RPC" --fork-block-number "$BLOCK" --port 8546 --silent &
FORK_PID=$!
until cast chain-id --rpc-url http://127.0.0.1:8546 >/dev/null 2>&1; do sleep 0.2; done
node tools/solvency-witness.mjs --rpc "$RPC" --registry "$REG" --vault "$VAULT" --from-block 0 --block "$BLOCK" --bond "$DOGFOOD" --local-rpc http://127.0.0.1:8546 --out "$WORK/witness.hex" || test $? -eq 3
kill "$FORK_PID"
```

Exit code 3 means a shortfall was found. `--local-rpc` must be a loopback anvil or hardhat fork of the pinned block, because the proof is sent to it for the simulation and must not leave your machine. The tool then prints a commit command for `popper-cli hunter commit`. Fill in your address and a new backup path.

Commit to the witness, wait, and reveal with `popper-cli`.

```sh
clear
node tools/popper-cli.mjs hunter commit --rpc "$RPC" --registry "$REG" --bond "$DOGFOOD" --hunter "$HUNTER" --proof-file "$WORK/witness.hex" --proof-format hex --out "$WORK/witness-backup.json" --json | run_printed "$HUNTER"
warp 601
node tools/popper-cli.mjs hunter reveal --backup "$WORK/witness-backup.json" --rpc "$RPC" --json | run_printed "$HUNTER"
kill "$ANVIL_PID"
```

## CoUnderwritingPool participation: pending

Not written yet. The other engineering work in progress is changing `CoUnderwritingPool` right now, so steps written today would likely be wrong. What exists to read is section 4 of [extensions/README.md](../../extensions/README.md): a sponsor posts first-loss collateral and a premium, underwriters add senior capital, the pool launches one bond, and if that bond is falsified underwriters lose their principal and still claim the premium. Read its threat-model notes before you treat this as a plan for money. `popper-pools.mjs` has `underwrite` subcommands; this guide does not walk through them.

## PopperTrustGate integration: pending

Not written yet, for the same reason. Section 1 of [extensions/README.md](../../extensions/README.md) says it is a stateless policy evaluator: `evaluate` returns `(ok, failMask)`, and there is a form that reverts instead. A passing policy checks on-chain bond depth and the identities the policy pins, never that a claim is true. Read its threat-model notes, in particular on binding the claim and pinning the vault. `popper-pools.mjs` has `gate` subcommands; this guide does not walk through them.

## What is not here

- No browser page for pools. `client/js/ext-read.js` is a read model that no page uses yet.
- No tool finds your commits for you if you lost the nonce; read the logs.
- No tool watches a pool and resolves or refunds for you.
