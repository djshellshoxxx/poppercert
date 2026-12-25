# Extensions: participant guide

**Read this first.**

- The extensions are separate contracts, outside the frozen registry. Nothing here changes the registry.
- They are not audited. They are planned for human audits that have not happened (`PopperTrustGate` with the core, the others in a second wave), so don't use them for real value.
- This project has not deployed them anywhere. Any instance you find was deployed by somebody else, so check it (see [Check an instance first](#check-an-instance-first)).
- An open bond is only **not falsified so far**. That is never proof that its claim is true.

This guide covers [pledging](#pledge-to-a-hunt-pool), [hunting through a pool](#hunt-through-a-pool), [recovering a deposit](#recover-a-deposit-or-a-pledge), [unsigned transactions](#unsigned-transactions-for-a-hardware-wallet-or-a-safe), [co-underwriting](#underwrite-a-co-pool), the [trust gate](#gate-an-integration-on-a-bond) and the [solvency witness](#the-solvency-falsifier-witness). Contract behaviour is described in [extensions/README.md](../../extensions/README.md), and the states and timings of the registry in [lifecycles.md](lifecycles.md).

The tools hold no key and send nothing. They print `cast` commands or write unsigned transaction data, and you do the signing. `popper-ext-tx`, `popper-pool-keeper` and `verify-extension` are in no audit wave and need an owner decision before real use.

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

`--kind` can be `hunt-pool`, `hunt-escrow`, `co-underwriting`, `trust-gate` or `solvency-falsifier`. On a real chain add `--rpc2` (a second endpoint on another host), `--chain`, `--expect` for every immutable, and `--strict`, which fails unless all of that is there. Also give `--deploy-tx` with the hash of the creation transaction: `--strict` does not require it, and without it the report says the creation was NOT CHECKED.

**A pass means** the runtime code matches your local build of this repository, which is unaudited, and the immutables agree with the getters and your expectations.

**A pass does not mean:**

- that the token, the vault or the bond behind the instance is any good (only the facts listed are checked);
- that the registry at `--registry` is genuine (check it with `tools/verify-deployment.mjs`);
- that the constructor really ran, unless you add `--deploy-tx <hash>` and the row `Creation transaction` says PASS: a hostile deployer can install the same code with other immutables or pre-written storage, such as a pledge nobody made. The option covers an instance created directly by a transaction or through the standard CREATE2 factory. One made by a multisig, a smart account or another factory fails the check even when it is honest;
- that the claim is true.

If it fails, send nothing to that address.

## Pledge to a hunt pool

A pledge is an ERC-20 side bounty for whoever falsifies the bond through this pool.

**What you can lose:** the whole pledge. If anyone wins, all pledges go to the winner, and on an insider-provable verifier (canary preimage, key compromise, signed release, or an invariant whose target the claimant controls) the claimant can win its own pool. You cannot withdraw early. A pledge stays locked until the pool opens refunds: the bond closes, or the verifier code changes and the hold passes, or both the deadline and the hold pass with no winner. Any commit posted before the deadline can push the hold about 24 hours past it.

**Recovery:** `hunt refund`, once refunds are open (see [below](#recover-a-deposit-or-a-pledge)).

**Not checked:** `popper-pools` does not verify the pool code, the token's behaviour (fee-on-transfer and rebasing tokens are unsupported), or whether the claim is provable by an insider.

Look at the pool, then approve and pledge 1,000,000 base units. The browser client's [Extensions page](../../client/js/views-extensions.js) (`#/extensions`) is another way to read the state of a pool, escrow, co-pool or gate.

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

**Not checked:** with `--rpc`, `popper-pools hunt commit` first checks the proof on your machine against the bond's claim, for the verifier kinds it knows, and refuses one that cannot falsify. Without `--rpc`, or for a verifier it does not know, the proof is not checked at all. A proof that passes the local check is still not a proof the on-chain verifier has accepted. `hunt reveal` cannot tell whether the verifier will accept it either. The printed reveal reads the proof and salt from your backup file with `jq`, so the printed text holds neither, but they end up on a command line, which other users of your machine may see.

**The reveal rule:** `popper-pools hunt reveal` follows the reveal rule that `popper-cli hunter reveal` follows ([reveal-rule.mjs](../../tools/lib/reveal-rule.mjs)). It refuses to print a reveal unless you give `--rpc` or say `--offline`. With `--rpc` it refuses a commit that is not revealable (unless you add `--force`), and it checks the proof on your machine again. It adds one warning of its own: after the pool deadline this pool takes no new commit, so a missed reveal window cannot be made up for there. With `--offline` nothing is read from the chain, and the output says so.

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

Lost the backup? You can still resolve and withdraw if you know the pool, your address and the nonce (`hunt resolve --pool ... --from ... --nonce ...`). `popper-pool-keeper commits` finds the nonce and the escrow in the pool's logs and prints both follow-up commands. On a real chain, start at the block the pool was deployed in.

Look up the commits of one address:

```sh
clear
node tools/popper-pool-keeper.mjs commits --pool "$POOL" --committer "$PLEDGER" --from-block 0 --rpc "$RPC"
```

By hand, the nonce is the third indexed field of the `ChallengeCommitted` log that the **pool** emitted in your commit transaction. The registry emits another event with the same name in the same transaction, and that one has no nonce. Proof and salt cannot be recovered.

The sequence above calls `withdrawEth` straight on the escrow, which works even if the pool is the problem. `hunt withdraw-eth` through the pool does the same job. Either way the escrow only pays out credit the registry already holds for it, so resolve first. The file format is described [below](#unsigned-transactions-for-a-hardware-wallet-or-a-safe).

The second pool shows the failure: a commit that is never revealed, and a pledger who gets the pledge back because nobody won. The pledge is made with [exported unsigned transactions](#unsigned-transactions-for-a-hardware-wallet-or-a-safe).

## Unsigned transactions for a hardware wallet or a Safe

`popper-ext-tx` writes `{chainId, to, value, data, gas}` for one `HuntPool`, `HuntCommitEscrow` or `CoUnderwritingPool` call, or a Safe Transaction Builder batch. It reads no network. Actions for hunting: `hunt.approve`, `hunt.pledge`, `hunt.commit`, `hunt.resolve`, `hunt.claimBounty`, `hunt.claimShares`, `hunt.withdrawEth`, `hunt.refund` and `escrow.withdrawEth`. Actions for a co-pool: `co.approve`, `co.fundSponsor`, `co.underwrite`, `co.withdrawUnderwriting`, `co.cancelFunding`, `co.launchBond`, `co.initiateUnbond`, `co.finalize`, `co.claimUnderwriter` and `co.claimSponsor`. There is no reveal, and nothing for the trust gate, which has no call that changes state.

With `--safe`, `hunt.pledge`, `co.fundSponsor` and `co.underwrite` become a batch of the exact approve and then the call, so give `--token` too. `co.launchBond` needs `--min-underwritten`; 0 turns that bound off and the tool warns.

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

## Underwrite a co-pool

A `CoUnderwritingPool` posts one bond with several people's money. A **sponsor** puts in first-loss collateral and a premium, **underwriters** add senior capital, and once the sponsor launches, the pool itself is the bond's claimant. The vault, verifier, claim hash, spec hash, limits, deadline, term, tranche, unbonding period and commit deposit are fixed when the pool is deployed.

**What you can lose, as an underwriter:**

- All of your stake if the bond is falsified. You keep only your share of the premium. How much premium you earn is known only at launch: anyone, the sponsor included, can fill the pool just before it and dilute your share. The first-loss money does not protect you: in a slash it goes too.
- If the claim is insider-provable, the sponsor can do this on purpose through a second address, and a sponsor who can produce the proof can launch after learning the claim is false and take the stake back through a second address. `launchBond` never checks the claim.
- A share of any vault loss. Seniority is counted in vault shares, not in asset value, so a drop in the vault price hits underwriters and sponsor alike.

**What you can lose, as a sponsor:** all of your first loss if the bond is falsified. The premium is spent either way: it goes to the underwriters whether or not the bond is falsified, and comes back to you only if nobody underwrote or the pool is canceled. The registry's yield skim fee comes out of your shares first. Your money is locked from `fundSponsor` until the pool is finalized or, if you never launch, until the funding deadline passes (at most 180 days after deployment).

**A launch someone can make fail:** any underwriter, or the sponsor in that role, can show a large stake and take it back just before the launch. With `minUnderwritten` set, the launch then reverts and costs the sponsor gas. It can be repeated. With `minUnderwritten` at 0, one base unit left behind collects the whole premium.

`popper-pools` does not check the pool's code. Run `verify-extension` first. The walk below uses the printed `cast` commands. `popper-ext-tx` writes the same calls as unsigned files or Safe batches (the `co.` actions under [Unsigned transactions](#unsigned-transactions-for-a-hardware-wallet-or-a-safe)); it checks your inputs only.

Deploy a practice pool (no script covers this contract), check it, and mint mock tokens to an underwriter. The sponsor is the seed's claimant, the claim is one the seed's test verifier accepts (`underwritten proof`), and the premium minimum is 100 mock USD (6 decimals).

```sh
clear
UW=0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65
VERIFIER=$(echo "$SEED" | jq -r .honestVerifier)
CO_CLAIM=$(cast keccak "underwritten proof")
CLAIM_HASH=$(cast keccak "$CO_CLAIM")
SPEC=$(cast keccak "underwritten spec")
deploy_copool() {
  args=$(cast abi-encode "f((address,address,address,address,bytes32,bytes32,uint256,uint256,uint256,uint40,uint40,uint16,uint40,uint96))" \
    "($REG,$VAULT,$CLAIMANT,$VERIFIER,$CLAIM_HASH,$SPEC,1000000000,10000000000,100000000,$(( $(now) + $1 )),2592000,500,1209600,10000000000000000)")
  cast send --rpc-url "$RPC" --unlocked --from "$CLAIMANT" --json --create "$(jq -r .bytecode.object out-extensions/CoUnderwritingPool.sol/CoUnderwritingPool.json)${args#0x}" | jq -r .contractAddress
}
CO=$(cast to-check-sum-address "$(deploy_copool 604800)")
node tools/verify-extension.mjs --kind co-underwriting --address "$CO" --registry "$REG" --rpc "$RPC" --expect SPONSOR="$CLAIMANT"
cast send "$TOKEN" "mint(address,uint256)" "$UW" 30000000000 --rpc-url "$RPC" --unlocked --from "$UW" >/dev/null
cast send "$TOKEN" "mint(address,uint256)" "$CLAIMANT" 10000000000 --rpc-url "$RPC" --unlocked --from "$CLAIMANT" >/dev/null
```

Fund as sponsor, deposit as underwriter, take some back, and deposit again. `underwrite status` shows where the pool stands, and `--from` adds your own stake.

```sh
clear
node tools/popper-pools.mjs underwrite fund --pool "$CO" --first-loss 1000000000 --premium 100000000 --from "$CLAIMANT" --rpc "$RPC" --json | run_printed "$CLAIMANT"
node tools/popper-pools.mjs underwrite deposit --pool "$CO" --amount 5000000000 --claim-params "$CO_CLAIM" --from "$UW" --rpc "$RPC" --json | run_printed "$UW"
node tools/popper-pools.mjs underwrite withdraw --pool "$CO" --amount 1000000000 --to "$UW" --from "$UW" --rpc "$RPC" --json | run_printed "$UW"
node tools/popper-pools.mjs underwrite deposit --pool "$CO" --amount 1000000000 --from "$UW" --rpc "$RPC" --json | run_printed "$UW"
node tools/popper-pools.mjs underwrite status --pool "$CO" --from "$UW" --rpc "$RPC"
```

`withdrawUnderwriting` works only while the pool is `FUNDING`. A sponsor who sees your withdrawal waiting in the mempool can launch first. The sponsor's first loss and premium cannot leave this way.

Launch as the sponsor. `--min-underwritten` is the smallest underwriting you accept, and `--min-shares` should be quoted for your first loss plus that number, not for the total on display.

```sh
clear
MIN_SHARES=$(( $(cast call "$VAULT" "previewDeposit(uint256)(uint256)" 6000000000 --rpc-url "$RPC" | awk '{print $1}') * 995 / 1000 ))
node tools/popper-pools.mjs underwrite launch --pool "$CO" --claim-params "$CO_CLAIM" --min-underwritten 5000000000 --min-shares "$MIN_SHARES" --uri ipfs://practice-claim --from "$CLAIMANT" --rpc "$RPC" --json | run_printed "$CLAIMANT"
node tools/popper-pools.mjs underwrite status --pool "$CO" --from "$CLAIMANT" --rpc "$RPC"
```

From now on nothing leaves until the pool is finalized. The sponsor may start unbonding at any time, anyone may after the term (30 days here). The unbonding period (14 days here) then runs, and the bond stays fully slashable until `finalize` settles it.

Unbond, wait, finalize, and each party claims once.

```sh
clear
node tools/popper-pools.mjs underwrite unbond --pool "$CO" --from "$CLAIMANT" --rpc "$RPC" --json | run_printed "$CLAIMANT"
warp 1209601
node tools/popper-pools.mjs underwrite finalize --pool "$CO" --rpc "$RPC" --json | run_printed "$UW"
node tools/popper-pools.mjs underwrite claim --pool "$CO" --to "$UW" --from "$UW" --rpc "$RPC" --json | run_printed "$UW"
node tools/popper-pools.mjs underwrite claim --pool "$CO" --to "$CLAIMANT" --from "$CLAIMANT" --rpc "$RPC" --json | run_printed "$CLAIMANT"
```

Claims are paid as vault shares (and the premium as tokens), not as the underlying asset. A sponsor who also underwrote claims twice, with `--role underwriter` and `--role sponsor`.

Now the bad case. A second pool is launched and then falsified. Note that the underwriter gets only the premium back.

```sh
clear
CO2=$(cast to-check-sum-address "$(deploy_copool 604800)")
node tools/popper-pools.mjs underwrite fund --pool "$CO2" --first-loss 1000000000 --premium 100000000 --from "$CLAIMANT" --rpc "$RPC" --json | run_printed "$CLAIMANT"
node tools/popper-pools.mjs underwrite deposit --pool "$CO2" --amount 5000000000 --from "$UW" --rpc "$RPC" --json | run_printed "$UW"
node tools/popper-pools.mjs underwrite launch --pool "$CO2" --claim-params "$CO_CLAIM" --min-underwritten 5000000000 --from "$CLAIMANT" --rpc "$RPC" --json | run_printed "$CLAIMANT"
BOND=$(cast call "$CO2" "bondId()(uint256)" --rpc-url "$RPC")
printf 'underwritten proof' > "$WORK/co.bin"
node tools/popper-cli.mjs hunter commit --registry "$REG" --bond "$BOND" --hunter "$HUNTER" --proof-file "$WORK/co.bin" --out "$WORK/co-backup.json" --rpc "$RPC" --json | run_printed "$HUNTER"
warp 601
node tools/popper-cli.mjs hunter reveal --backup "$WORK/co-backup.json" --rpc "$RPC" --json | run_printed "$HUNTER"
node tools/popper-pools.mjs underwrite finalize --pool "$CO2" --rpc "$RPC" --json | run_printed "$UW"
node tools/popper-pools.mjs underwrite status --pool "$CO2" --from "$UW" --rpc "$RPC"
node tools/popper-pools.mjs underwrite claim --pool "$CO2" --to "$UW" --from "$UW" --rpc "$RPC" --json | run_printed "$UW"
```

And the launch that fails. The underwriter shows a large stake, the sponsor asks for at least that much, and the underwriter leaves. The sponsor's launch is refused (the same call sent anyway would revert), and after the funding deadline everyone takes back exactly what they put in. `underwrite refund` prints `cancelFunding` first when nobody has sent it yet.

```sh
clear
CO3=$(cast to-check-sum-address "$(deploy_copool 86400)")
node tools/popper-pools.mjs underwrite fund --pool "$CO3" --first-loss 1000000000 --premium 100000000 --from "$CLAIMANT" --rpc "$RPC" --json | run_printed "$CLAIMANT"
node tools/popper-pools.mjs underwrite deposit --pool "$CO3" --amount 5000000000 --from "$UW" --rpc "$RPC" --json | run_printed "$UW"
node tools/popper-pools.mjs underwrite withdraw --pool "$CO3" --amount all --to "$UW" --from "$UW" --rpc "$RPC" --json | run_printed "$UW"
node tools/popper-pools.mjs underwrite launch --pool "$CO3" --claim-params "$CO_CLAIM" --min-underwritten 5000000000 --from "$CLAIMANT" --rpc "$RPC" || true
warp 86401
node tools/popper-pools.mjs underwrite refund --pool "$CO3" --to "$CLAIMANT" --from "$CLAIMANT" --rpc "$RPC" --json | run_printed "$CLAIMANT"
```

An underwriter whose pool was canceled uses `underwrite refund` in the same way. If you are still `FUNDING` past the deadline, `underwrite withdraw` works too, without canceling.

## Gate an integration on a bond

`PopperTrustGate` is a stateless view: give it a registry, a bond id and a policy, and `evaluate` returns `(ok, failMask)`. The `enforce` form reverts instead. It holds nothing and keeps nothing, so there is nothing to lose in the gate itself. What you can lose is whatever you let through because of a weak policy.

**A pass is a statement about one bond at one block by an unaudited contract.** It is not about the claim: it does not say the claim is true, that anyone has tried to falsify it, or that the bond will still be there in the next block. The claimant can start unbonding right after your check, a hunter can falsify it, and the vault can lose value.

`gate check` reads the policy from a JSON file (`--policy`) or from flags, not both. Unset fields are no check, except `requireActive`, `requireUnchallenged` and `requireVerifierIntact`, which default to true. The tool warns when the vault, the verifier code or the claim is left open, and says nothing about an open spec hash, claimant or commit deposit.

`gate check` does not compare the code at `--gate` with anything, so a look-alike that answers `(true, 0)` reads as a pass. `popper-policy` is the stricter path. `pin` writes a policy file from one bond, `validate` checks a file offline, and `check` works out the answer on your machine from registry reads at one block. With `--gate` it asks the on-chain gate only when the code there equals the local `PopperTrustGate` build, and an answer that differs from the local one in any bit is no verdict. A pinned policy also passes for another bond of the same claimant with the same vault, verifier, claim and spec, whatever its stake, so set the thresholds yourself. `node tools/popper-policy.mjs --help` has the details. It is in no audit wave.

Deploy the gate, check it, create a bond to look at, and write a policy that pins the vault, the verifier code and the claim.

```sh
clear
GATE=$(DEPLOY_TRUST_GATE=1 FOUNDRY_PROFILE=extensions forge script script/DeployExtensions.s.sol:DeployExtensions --rpc-url "$RPC" --unlocked --sender "$CLAIMANT" --broadcast | sed -n 's/^ *PopperTrustGate \(0x[0-9a-fA-F]*\)$/\1/p')
node tools/verify-extension.mjs --kind trust-gate --address "$GATE" --registry "$REG" --rpc "$RPC"
cat > "$WORK/policy.json" <<POLICY
{
  "requiredVault": "$VAULT",
  "expectedVerifierCodehash": "$(cast keccak "$(cast code "$VERIFIER" --rpc-url "$RPC")")",
  "expectedClaimHash": "$(cast keccak "$(cast keccak 'proof one')")",
  "minPrincipalAssets": "1000000000",
  "minUnbondingPeriod": "1209600",
  "maxTrancheBps": "1000"
}
POLICY
node tools/popper-pools.mjs gate check --gate "$GATE" --registry "$REG" --bond 1 --policy "$WORK/policy.json" --rpc "$RPC"
```

The seed's bond 1 passes. A failing check exits 1 and names every bit that failed. In the next block a minimum is set without a vault, so the gate fails with `FAIL_VAULT_UNPINNED` no matter what the bond holds. A bond that does not exist fails too, with `FAIL_NOT_OPEN` among others.

```sh
clear
node tools/popper-pools.mjs gate check --gate "$GATE" --registry "$REG" --bond 1 --min-principal 1 --rpc "$RPC" || true
node tools/popper-pools.mjs gate check --gate "$GATE" --registry "$REG" --bond 999 --policy "$WORK/policy.json" --rpc "$RPC" || true
node tools/popper-pools.mjs gate decode --mask 65536
```

The bits of `failMask`, in order. Zero means every check passed.

| Bit (value) | Name | Fails when |
|---|---|---|
| 0 (1) | `FAIL_NOT_ACTIVE` | the policy requires `ACTIVE` and the bond is not |
| 1 (2) | `FAIL_NOT_OPEN` | the bond does not exist or is closed: nothing is at stake |
| 2 (4) | `FAIL_VAULT_MISMATCH` | the bond uses another vault than `requiredVault` |
| 3 (8) | `FAIL_VERIFIER_CODEHASH` | the pinned verifier code hash is not the expected one |
| 4 (16) | `FAIL_VERIFIER_CHANGED` | the verifier code no longer matches the hash in the bond, or there is none |
| 5 (32) | `FAIL_PRINCIPAL_LOW` | nominal principal below `minPrincipalAssets` |
| 6 (64) | `FAIL_LIVE_UNAVAILABLE` | the live value could not be read from the vault |
| 7 (128) | `FAIL_LIVE_LOW` | live slashable value below `minLiveSlashableAssets` |
| 8 (256) | `FAIL_SCD_LOW` | survival capital-seconds below `minSurvivalCapitalSeconds` |
| 9 (512) | `FAIL_UNBONDING_LOW` | unbonding period shorter than `minUnbondingPeriod` |
| 10 (1024) | `FAIL_TRANCHE_HIGH` | burned tranche above `maxTrancheBps` |
| 11 (2048) | `FAIL_CHALLENGED` | a commit is inside its reveal window |
| 12 (4096) | `FAIL_CLAIM_HASH` | `keccak256` of the bonded `claimParams` differs from `expectedClaimHash` |
| 13 (8192) | `FAIL_SPEC_HASH` | the spec hash differs from `expectedSpecHash` |
| 14 (16384) | `FAIL_CLAIMANT_MISMATCH` | the claimant differs from `requiredClaimant` |
| 15 (32768) | `FAIL_COMMIT_DEPOSIT_HIGH` | the hunter deposit is above `maxCommitDepositWei` |
| 16 (65536) | `FAIL_VAULT_UNPINNED` | an economic minimum is set without `requiredVault` |

Three things to know before you wire it into anything. A claimant can bond any amount of a worthless token it made itself, so a minimum means something only with a vault you chose, and the gate does not judge that vault either. Without `expectedClaimHash`, the policy accepts any claim that uses the verifier, including one nobody can ever falsify, so never take a bond id from the caller on the other fields alone. And `requireUnchallenged` can be held failed by anyone for one commit deposit per reveal window, so leave it off on a path that must stay up. With `minLiveSlashableAssets` set, forward at least 800,000 gas to `evaluate`. More in [extensions/README.md](../../extensions/README.md).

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

## What is not here

- `popper-ext-tx` covers `HuntPool`, `HuntCommitEscrow` and `CoUnderwritingPool` calls, and there is no reveal among them. It has nothing for `PopperTrustGate`, which has no call that changes state.
- The browser client only looks. Its [Extensions page](../../client/js/views-extensions.js) (`#/extensions`) reads one hunt pool, commit escrow, co-pool or trust gate verdict and prints command lines for the next steps. It builds no transaction data, signs and sends nothing, and never prints a reveal command with its arguments filled in. Before it shows anything it compares the code at the address with the unaudited build the client was generated from, and it shows nothing when the code differs or is bound to another registry. That does not show which constructor ran, so run `verify-extension` with `--deploy-tx` on an address before you act on what the page shows.
- Nothing resolves or refunds for you. `popper-pool-keeper scan` lists what is due on a hunt pool and `popper-pool-keeper co-scan` what is due on a co-pool, when you run it (see the [operator quickstart](operator-quickstart.md#hunt-pools) for `scan`), and you sign. With `--unsigned` both attach the unsigned transaction to each command they list as due (no launch and no stake taken back before launch).
