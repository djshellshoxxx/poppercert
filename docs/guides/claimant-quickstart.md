# Claimant quickstart

You put collateral behind a claim. Anyone who can show the claim is false takes it (minus a fee and an optional burn). This walks one bond from nothing to redeemed shares.

Everything below runs on a local anvil chain (chain id 31337) seeded by `script/SeedLocal.s.sol`, with mock vaults and a mock token. `tools/docs-quickstart.e2e.test.mjs` runs these blocks against such a chain and checks where the money ended up. It skips the one reference block for the other claim kinds. Bond ids, addresses and amounts in the sample output are from one run and yours will differ. It is not a deployment guide. For a public testnet, the [Base Sepolia runbook](../base-sepolia-runbook.md) is the place to start.

Read this first:

- A bond that has not been falsified is only not falsified so far. It is never proof that the claim is true.
- The tools never sign or send. Every transaction is signed by you, in your own wallet. Printed commands use the placeholder RPC `https://rpc.example.org` and `--account <keystore>`. Swap in your RPC and keystore name. Never put a raw private key on a command line.
- The new tools used here (`popper-bond`, `popper-claim-doc`, `popper-release`, `popper-backup`) are in no audit wave and need an owner decision before real use.

## Setup

Set the addresses once (the seed script prints them on its `SEED_JSON=` line). Keep `$WORK` outside the repository checkout, because secrets land in it.

Shell variables used by the rest of the guide:

```bash
clear
export REGISTRY=<registry address>
export VAULT=<vault address>
export VERIFIER=<canary verifier address>
export ME=<your address>
export ASSET=<mock token address, `asset` on the SEED_JSON line>
export WORK=<private directory outside the checkout>
mkdir -p "$WORK"
chmod 700 "$WORK"
```

On the local chain, `$ME` was a fresh anvil account (account 4), not the seed's claimant, so it starts with no tokens and no allowance. The mock token has a public mint, a real token does not.

Mint mock tokens to your address (local chain only):

```bash
clear
cast send "$ASSET" "mint(address,uint256)" "$ME" 100000000000 --rpc-url https://rpc.example.org --account <keystore>
```

## Who signs what

| Step | Signer |
| --- | --- |
| Claim parameters, claim document, manifest, backups, preflight, terms | nobody: local files and reads only |
| approve, createBond | you (the claimant), in your own wallet or Safe |
| approve and topUp | whoever adds the collateral |
| skim | anyone |
| harvest, unbond | the claimant only |
| settle | anyone |
| withdraw shares, redeem | the address that holds the credit or the shares |

## In the browser

The static client has pages for part of this walk-through. [client/README.md](../../client/README.md#the-seven-newer-pages) says how to run it and what each page reads. They are in no audit wave and need an owner decision before real use. They never sign or send: you take an unsigned transaction to your own wallet or Safe.

| Page | Covers | What it does not do |
| --- | --- | --- |
| `#/create` | steps 2 and 6: the claim builder, a preflight, the bond's terms, then the unsigned `approve` and `createBond` (and a Safe batch for both) | it never sees your claim text, so paste the spec hash from step 4; it makes no claim document or manifest (steps 4 and 5 stay on the command line), and nothing is simulated |
| `#/prepare` | steps 8 to 11: `topUp`, `skimYield`, `harvestYield`, `initiateUnbond`, `settle` (and `approve`), one at a time | no `createBond`; a simulation that did not revert is not a promise, so for a top up still take the share minimum from the step 8 preflight |
| `#/account` | step 12: your ETH and vault share credits and the unsigned withdrawal | no redeem at the vault (use `popper-bond redeem`), and only the vaults of the newest bonds plus the ones you type |
| `#/deadlines` | what is due on a bond: unbond, hold, challenge and skim times | no reminders and no auto refresh |

Checking a backup (step 3) and reading terms against your documents (step 7) stay on the command line. The bond page (`#/bond/<id>`) shows the chain side.

## 1. Pick a claim kind and verifier

The verifier contract decides what "false" means. Pick it first, because the vault, verifier, claim parameters, unbonding period, tranche and deposit can't be changed later.

| Kind | Falsified by | What it can show | What it can't show | Insider-provable? |
| --- | --- | --- | --- | --- |
| `canary` | the preimage of a hash | a secret you planted got out | anything about leaks that don't expose that secret | yes, whoever knows the secret, including you through a burner address |
| `keyCompromise` | a signature from a named key over a fixed digest | that key was used to sign it | who used the key, or other keys | yes, the key holder. The signature works on every chain |
| `signedRelease` | the release key signing a hash that differs from the manifest | the key vouched for a different build | that a listed build is safe, or that nothing else was shipped | yes, the key holder |
| `onChainInvariant` | a read call returning a value that breaks your predicate, at the reveal block | the predicate was false in that block | anything about other blocks | contestable: anyone who can move the value for one block, including you if you control the target |
| `registrySolvency` | a witness of a registry shortfall | a specific insolvency | that the registry is solvent: a shortfall spread over too many holders does not fit in one reveal | no secret involved: anyone who can build the witness, so it can be front-run |

The first four verifiers are part of the core. `registrySolvency` is an extension from [extensions/](../../extensions/README.md). None of them has had a human audit.

On an insider-provable claim, falsifying your own bond costs you the protocol fee plus the burned tranche, and takes about 10 minutes instead of the unbonding period. So the bond is a public commitment device, not a market-priced guarantee. See [the trust model](trust-model.md).

## 2. Build the claim parameters

This walkthrough uses `canary`. `--generate-secret` writes a new random secret to a 0600 file. With `--rpc` and `--verifier` it also asks the verifier whether the parameters are well formed. Nothing secret is printed or sent.

Generate the secret and the canary claim parameters:

```bash
clear
node tools/popper-claim.mjs claim canary --generate-secret "$WORK/canary-secret.json" --rpc https://rpc.example.org --verifier "$VERIFIER"
```

Trimmed output:

```text
claimParams:
0xe54fd0e9c07a90e95ec204239492c8d32836d248752ca4f12804c044a5a07e1d
...
A new 32-byte secret was written to the --generate-secret file (mode 0600). Whoever learns it can take the bond. Back it up offline.
validateClaim: true at 0x0165878A594ca255338adfa4d48449f69242Eb8F (chain 31337, block 30, single RPC source).
It checks the format, not whether the claim is true.
```

Keep the printed word for later commands:

```bash
clear
export CLAIM=<claimParams printed above>
```

What can go wrong: a lost secret means you can't prove your own canary leaked, and a leaked one means someone else takes the bond. Back the file up offline before you stake anything.

The other kinds take public inputs only. These are the matching commands, for reference (set `$KEY`, `$TARGET` and `$TARGET_CODEHASH` yourself; `signedRelease` needs the manifest from step 5 first):

<!-- quickstart-test: skip: reference commands for the other claim kinds, they need your own key, target and codehash -->
```bash
clear
node tools/popper-claim.mjs claim keyCompromise --key "$KEY" --tag random
node tools/popper-claim.mjs claim signedRelease --key "$KEY" --manifest "$WORK/release-manifest.json"
node tools/popper-claim.mjs claim onChainInvariant --target "$TARGET" --codehash "$TARGET_CODEHASH" --call-data 0x18160ddd --op '>=' --bound 1
node tools/popper-claim.mjs claim registrySolvency --registry "$REGISTRY" --vault "$VAULT"
```

For `keyCompromise`, use a fresh tag for every bond and never sign the printed falsifying digest yourself. A contract or smart wallet address passes the lint but can never be falsified. For `onChainInvariant`, a wrong target codehash, or a call that doesn't return one 32-byte word, makes a claim that can never be falsified.

## 3. Back up and check the canary secret

Check the backup against the claim word before you create the bond:

```bash
clear
node tools/popper-backup.mjs verify --backup "$WORK/canary-secret.json" --claim-params "$CLAIM"
```

```text
MATCH: the secret in this backup hashes to the claim word.
Compared with --claim-params only; no chain was read.
Not checked: which verifier the bond uses, and whether a reveal would be accepted on chain.
```

It warns if other users on the machine can read the file.

## 4. Write the claim down and hash it

The chain stores only a `specHash` of your claim text. `popper-claim-doc` computes it from the exact bytes of a file, so a changed line ending changes the hash. Publish the text and the document.

Decide now where you'll publish. The address goes into the bond's `uri` through `--metadata-ref`. It is only recorded in the creation event, so you can't add or change it later, and without it nobody is told where the text is. For a `signedRelease` bond, point it at the manifest from step 5.

Write the claim text, hash it, and build the claim document:

```bash
clear
export META=<public URL of the claim document or manifest>
echo "Our service never leaks the canary value placed in its production database." > "$WORK/claim.txt"
node tools/popper-claim-doc.mjs hash --text "$WORK/claim.txt"
node tools/popper-claim-doc.mjs build --text "$WORK/claim.txt" --kind canary --claim-params "$CLAIM" --verifier "$VERIFIER" --chain 31337 --registry "$REGISTRY" --metadata-ref "$META" --out "$WORK/claim-doc.json"
node tools/popper-claim-doc.mjs verify --doc "$WORK/claim-doc.json" --text "$WORK/claim.txt"
```

```text
specHash: 0x8f5b9abcb6a722fa9f723a81c511f994cb43bc4f151eac02e2a65360e3e068f9
...
The text matches the document (specHash and sha256).
Nothing on chain was checked (add --bond, --registry and --rpc).
```

Keep the hash for the preflight:

```bash
clear
export SPEC=<specHash printed above>
```

A match says which text was bonded. It says nothing about whether the text is true.

## 5. Release manifest (signedRelease claims only)

If you're bonding a `signedRelease` claim, the manifest lists the hash of each artifact. Give every artifact and platform its own name. Publish the manifest bytes at the bond's `uri` (`$META` above): a hunter needs them.

Create a manifest from a file, check the file against it, and print its Merkle root:

```bash
clear
printf 'v1\n' > "$WORK/app.bin"
node tools/popper-release.mjs create --algorithm sha256 --entry app@1.0.0="$WORK/app.bin" --out "$WORK/release-manifest.json"
node tools/popper-release.mjs check --manifest "$WORK/release-manifest.json" --entry app@1.0.0="$WORK/app.bin"
node tools/popper-claim.mjs manifest root --manifest "$WORK/release-manifest.json"
```

```text
app 1.0.0: MATCH
Manifest root: 0x5575366bb8af36f27daa93de3fb3b03ae228fb07c7331cc934192e905cc0ff1e  (compare it with the root in the bonded claim)
```

A match says the file is the listed one, not that it is safe.

## 6. Preflight, then approve and create

`--assets` is in raw units of the vault asset (this mock token has 6 decimals, so `50000000000` is 50,000). The commit deposit is in wei and must be within the registry's limits. `--unbonding-days` is 14 to 365.

Check the bond before you stake:

```bash
clear
node tools/popper-bond.mjs preflight create --registry "$REGISTRY" --rpc https://rpc.example.org --from "$ME" --vault "$VAULT" --verifier "$VERIFIER" --spec-hash "$SPEC" --metadata-ref "$META" --unbonding-days 14 --commit-deposit-wei 10000000000000000 --assets 50000000000 --claim-params "$CLAIM" --kind canary
```

Trimmed output:

```text
warning [NotCrossChecked] single RPC source: not cross-checked (add --rpc2 for a second independent endpoint)
warning [ApproveNeeded] the allowance to the registry is 0, short of 50000000000: approve first
warning [MinSharesZero] minShares is 0, so any share amount above 0 is accepted; consider 47380952380953 (preview minus 50 bps). It is not set for you.
...
Suggested --min-shares-out 47380952380953 (not applied for you)
```

Don't sign anything with a share minimum of 0: it is what stops the deposit if the vault's price moves against you before your transaction lands. Set it, then run the preflight again to get the unsigned transactions and a Safe batch:

```bash
clear
export MIN_SHARES=<suggested --min-shares-out>
node tools/popper-bond.mjs preflight create --registry "$REGISTRY" --rpc https://rpc.example.org --from "$ME" --vault "$VAULT" --verifier "$VERIFIER" --spec-hash "$SPEC" --metadata-ref "$META" --unbonding-days 14 --commit-deposit-wei 10000000000000000 --assets 50000000000 --claim-params "$CLAIM" --kind canary --min-shares-out "$MIN_SHARES" --unsigned --safe-out "$WORK/create-safe.json"
```

Trimmed output:

```text
warning [ApproveNeeded] the allowance to the registry is 0, short of 50000000000: approve first
...
No blockers found by these checks (0 not checked). These checks use a vault preview and the state at one block. They can miss things and the state can change: they are not a promise that the transaction succeeds.
Unsigned transaction 1 of 2: approve: let the registry 0x5FbDB2315678afecb367f032d93F642f64180aa3 take up to 50000000000 raw units of token 0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512
{"chainId":"31337","to":"0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512","value":"0","data":"0x095ea7b3...","gas":"100000"}
Unsigned transaction 2 of 2: createBond: stake 50000000000 raw asset units in vault 0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0 behind verifier 0x0165878A594ca255338adfa4d48449f69242Eb8F
{"chainId":"31337","to":"0x5FbDB2315678afecb367f032d93F642f64180aa3","value":"0","data":"0x3048d495...","gas":"3000000"}
Wrote an unsigned Safe batch to the --safe-out file.
```

You now have three ways to sign, all of them yours:

1. Sign the two unsigned transactions in your own wallet or signing tool.
2. Import `create-safe.json` into the Safe Transaction Builder and have your Safe's owners approve it.
3. Ask `popper-cli` for `cast` commands, which is what this walkthrough did:

```bash
clear
node tools/popper-cli.mjs claimant create --registry "$REGISTRY" --rpc https://rpc.example.org --vault "$VAULT" --verifier "$VERIFIER" --spec-hash "$SPEC" --metadata-ref "$META" --unbonding-days 14 --commit-deposit-wei 10000000000000000 --assets 50000000000 --claim-params "$CLAIM" --min-shares-out "$MIN_SHARES"
```

```text
ASSET="$(cast call 0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0 "asset()(address)" --rpc-url https://rpc.example.org)"
cast send "$ASSET" "approve(address,uint256)" 0x5FbDB2315678afecb367f032d93F642f64180aa3 50000000000 --rpc-url https://rpc.example.org --account <keystore> --chain 31337
cast send 0x5FbDB2315678afecb367f032d93F642f64180aa3 "createBond((address,address,bytes,bytes32,string,uint40,uint16,uint96,uint256,uint256))" '(...)' --gas-limit 3000000 --rpc-url https://rpc.example.org --account <keystore> --chain 31337
```

The new bond got id 12 here (the seed already holds 11). `popper-hunt list` (see the [hunter quickstart](hunter-quickstart.md)) or your wallet's receipt tells you yours.

What can go wrong: a failed preflight blocker means no transaction data is printed (`--force` overrides, and the registry may still revert). `createBond` reverts if the deposit loses more than 1% in the vault or yields fewer shares than `--min-shares-out`, and the vault can change between preflight and signing. A verifier that is a delegated EOA is refused.

## 7. Read the bond's terms

Set the new bond id, then read its conditions and check your documents against the chain:

```bash
clear
export BOND=<new bond id>
node tools/popper-bond.mjs terms "$BOND" --registry "$REGISTRY" --rpc https://rpc.example.org
node tools/popper-claim-doc.mjs verify --doc "$WORK/claim-doc.json" --text "$WORK/claim.txt" --bond "$BOND" --registry "$REGISTRY" --rpc https://rpc.example.org
node tools/popper-backup.mjs verify --backup "$WORK/canary-secret.json" --bond "$BOND" --registry "$REGISTRY" --rpc https://rpc.example.org
node tools/popper-cli.mjs status "$BOND" --registry "$REGISTRY" --rpc https://rpc.example.org
```

Trimmed output of `terms`:

```text
Bond #12: ACTIVE (chain 31337, block 32)
Terms:
  - The stake is slashable now. Starting to unbond does not end that: it stays slashable through UNBONDING (at least 14d 00h 00m) until settle actually executes.
  - The claimant cannot cancel the bond: there is no cancel function. The regular way to get the stake back is initiateUnbond (irreversible), the unbonding period, then settle. But the claimant is not barred from falsifying it. While the bond can be falsified, a claimant who can produce a valid proof can commit and reveal against its own bond (from its own or any other address) about 10 minutes after its commit, without waiting for unbonding. It gets the shares back as the falsifier and loses the slash fee and the burned tranche.
  - The protocol takes 10% of recognised vault yield as a fee.
  - If it is falsified, the protocol takes 3% of the shares as a fee and 0% of them is burned (this bond's tranche, at most 15%); the hunter gets the rest.
  - Payouts are vault shares, not the underlying asset. Turning shares into assets is a separate call to the vault, which may delay or refuse it.
  - The stake sits in the vault. A loss, pause, upgrade or block in that vault or its asset shrinks or traps what a hunter or claimant gets.
  ...
  - A bond that has not been falsified is not proof that its claim is true.
```

On a local seed `status` also prints a red `UNKNOWN_REGISTRY` warning, because this registry is not the canonical deployment. On a real chain, don't ignore it.

## 8. Top up

Anyone can add collateral to an `ACTIVE` bond. It still belongs to you.

Preflight the top up to get the share minimum for this amount:

```bash
clear
node tools/popper-bond.mjs preflight topup --registry "$REGISTRY" --rpc https://rpc.example.org --from "$ME" --bond "$BOND" --assets 1000000000
```

Then print it, either as unsigned transactions or as `cast` commands (approve first if the allowance is short):

```bash
clear
export MIN_SHARES=<suggested --min-shares-out for the top up>
node tools/popper-bond.mjs preflight topup --registry "$REGISTRY" --rpc https://rpc.example.org --from "$ME" --bond "$BOND" --assets 1000000000 --min-shares-out "$MIN_SHARES" --unsigned
node tools/popper-cli.mjs claimant topup --registry "$REGISTRY" --rpc https://rpc.example.org --bond "$BOND" --assets 1000000000 --min-shares-out "$MIN_SHARES"
```

You sign the approve and the `topUp` yourself.

## 9. Skim and harvest yield

`skim` updates the fee high-water mark and takes the 10% protocol fee on recognised yield. Anyone can run it, and it should run at least every 90 days. `harvest` credits the rest of the recognised yield to you, so only the claimant can sign it, and only while the bond is `ACTIVE`.

Print the skim and harvest transactions:

<!-- quickstart-test: refuses -->
```bash
clear
node tools/popper-cli.mjs claimant skim --registry "$REGISTRY" --rpc https://rpc.example.org --bond "$BOND"
node tools/popper-cli.mjs claimant harvest --registry "$REGISTRY" --rpc https://rpc.example.org --bond "$BOND"
```

With no yield, the harvest command is refused and nothing is printed:

```text
error: bond #12: recognised yield is 0 (baseline <= principal) (NothingToHarvest) (use --force to print the command anyway)
```

To see it work on the local chain, give the mock vault some yield first (`simulateYield` is a mock-only function):

```bash
clear
cast send "$VAULT" "simulateYield(uint256)" 1000000000 --rpc-url https://rpc.example.org --account <keystore>
```

Send the skim printed above if you like, then run the same two commands again. This time both print a transaction. Sign the skim first, then the harvest:

```bash
clear
node tools/popper-cli.mjs claimant skim --registry "$REGISTRY" --rpc https://rpc.example.org --bond "$BOND"
node tools/popper-cli.mjs claimant harvest --registry "$REGISTRY" --rpc https://rpc.example.org --bond "$BOND"
```

Don't expect much right after creation. Recognised yield is rate-capped by elapsed time (at most 100% a year), so a price jump a few seconds after creation is recognised in tiny amounts. A vault whose price can be pushed up for a moment is a real risk, see [the trust model](trust-model.md).

## 10. Start unbonding

This is irreversible. The stake stays slashable all the way through `UNBONDING`, until a `settle` transaction actually executes. A passed timer on its own changes nothing.

Start the unbonding clock:

```bash
clear
node tools/popper-cli.mjs claimant unbond --registry "$REGISTRY" --rpc https://rpc.example.org --bond "$BOND"
```

```text
# Initiate unbonding (claimant only - IRREVERSIBLE)
# Freezes survival capital-seconds immediately and starts the unbonding clock. The bond stays fully slashable until unbondReadyAt AND holdUntil have passed and settle() is called.
cast send 0x5FbDB2315678afecb367f032d93F642f64180aa3 "initiateUnbond(uint256)" 12 --gas-limit 500000 --rpc-url https://rpc.example.org --account <keystore> --chain 31337
```

## 11. Settle

Ask too early and the tool refuses:

<!-- quickstart-test: refuses -->
```bash
clear
node tools/popper-cli.mjs claimant settle --registry "$REGISTRY" --rpc https://rpc.example.org --bond "$BOND"
```

```text
error: bond #12 cannot be settled yet: block.timestamp must be strictly greater than unbondReadyAt (1799333736) and holdUntil (0); earliest 2027-01-07 14:55:37 UTC (14d 00h 00m after the pinned block) (use --force to print the command anyway)
```

On a real chain you wait. A hunter's commit made during `UNBONDING` but before `unbondReadyAt` sets `holdUntil` to 24 hours and 10 minutes after that commit, so settling can slip by up to that much.

On the local chain only, jump past the 14 days:

```bash
clear
cast rpc evm_increaseTime 1209601 --rpc-url https://rpc.example.org
cast rpc evm_mine --rpc-url https://rpc.example.org
```

Print the settle transaction once it is due (anyone can send it):

```bash
clear
node tools/popper-cli.mjs claimant settle --registry "$REGISTRY" --rpc https://rpc.example.org --bond "$BOND"
```

After you send it, `tools/popper-track.mjs wait` tells a script whether it is final. See the [operator quickstart](operator-quickstart.md).

## 12. Withdraw vault shares, then redeem them

Settle only credits shares to you. Withdrawing sends vault shares to your address. Redeeming at the vault turns them into the asset, and it is a separate transaction.

Print the share withdrawal:

```bash
clear
node tools/popper-cli.mjs claimant withdraw-shares --registry "$REGISTRY" --rpc https://rpc.example.org --vault "$VAULT" --to "$ME" --amount all --from "$ME"
```

Then, after that is mined, preview and print the redeem:

```bash
clear
node tools/popper-bond.mjs redeem --vault "$VAULT" --owner "$ME" --rpc https://rpc.example.org
```

```text
warning [NoMinimum] ERC-4626 redeem has no minimum amount: you get what the vault gives at execution time, which may be less than the preview
owner holds 48569610779615 shares; redeeming 48569610779615 (preview 51017184576 raw asset units)
cast send 0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0 "redeem(uint256,address,address)" 48569610779615 <your address> <your address> --gas-limit 1000000 --rpc-url https://rpc.example.org --account <keystore> --chain 31337
```

It also prints the same call as unsigned transaction data, for a hardware wallet or a Safe.

What can go wrong: the vault may gate, delay or refuse the redeem, and the shares may be worth less than you expect. The registry can't help with either.
