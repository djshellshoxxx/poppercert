# Hunter quickstart

You find a bonded claim, show it is false, and take the stake. You commit to the evidence first and reveal it later.

> **Limits. Read before you put down a deposit.**
>
> - Commit-reveal does not remove sequencer censorship or transaction-ordering risk. Whoever orders transactions can delay or drop yours.
> - On state-only verifiers (`onChainInvariant`, and `registrySolvency` built from public state) your commit gives you no edge. Any mature commit wins when the state flips, so you can be front-run.
> - A reveal that is late, or that reverts, still publishes your proof. Someone else can use it.
> - Your deposit can be forfeited: if you don't reveal inside the window and the bond didn't close in it, the deposit is burned.
> - A passing local check is not acceptance by the on-chain verifier.
> - A bond that has not been falsified so far is not evidence its claim is true.

Everything below runs on a local anvil chain (chain id 31337) seeded by `script/SeedLocal.s.sol` with mock vaults. `tools/docs-quickstart.e2e.test.mjs` runs these blocks against such a chain and checks the bond, the commits and the payout. It skips the one reference block for the other proof kinds. Bond ids, hashes and amounts in the sample output are from one run and yours will differ. It is not a deployment guide. The tools never sign or send: you sign every transaction in your own wallet, and printed commands use the placeholder RPC `https://rpc.example.org` and `--account <keystore>`. Never put a raw private key on a command line. `popper-hunt`, `popper-journal` and `popper-bond` are in no audit wave and need an owner decision before real use.

The walkthrough falsifies a `canary` bond (bond #13, created for this run, see the [claimant quickstart](claimant-quickstart.md)). The "leaked secret" is the bond's own test secret.

## Setup

Keep `$WORK` outside the repository checkout. It will hold your evidence and backups.

Shell variables used by the rest of the guide:

```bash
clear
export REGISTRY=<registry address>
export VAULT=<vault address>
export ME=<your hunter address>
export BOND=<bond id>
export CLAIM=<claimParams from inspect>
export WORK=<private directory outside the checkout>
mkdir -p "$WORK"
chmod 700 "$WORK"
```

## 1. Find bonds

List open bonds (add `--kind` to filter, `--rpc2` for a second independent endpoint):

```bash
clear
node tools/popper-hunt.mjs list --registry "$REGISTRY" --rpc https://rpc.example.org --kind canary
node tools/watch-bonds.mjs --rpc https://rpc.example.org --registry "$REGISTRY" --from-block 0 --to-block <latest block> --once
```

Trimmed `list` output:

```text
#13 ACTIVE  kind canary  verifier 0x0165878A594ca255338adfa4d48449f69242Eb8F (CanaryPreimageFalsifier)
    tier: Phase 1: warrant canary (secret preimage); verifier code matches creation codehash: yes; validateClaim: true
    slashable: 19,999.999999 mUSD [asset 0xe7f1...0512]; estimated hunter payout (paid in vault shares): 19,400 mUSD [asset 0xe7f1...0512]
    commit deposit: 0.01 (native token); challenged: no; unbondReadyAt: not unbonding
...
A bond that has not been falsified is not evidence its claim is true; listed tiers are unaudited; commit-reveal does not remove sequencer censorship, ordering risk or state-only front-running.
```

`watch-bonds` prints one line per registry event, and without `--once` it keeps polling. Payouts are estimates at one block, paid in vault shares.

The vault and the token of a bond are contracts its creator chose. When one of them gives no usable answer, or your two endpoints differ about it, `list` names the bond as `NOT CHECKED` with the reason and shows no value for it. The other bonds are listed as usual. `popper-journal` and `popper-bond mine` do the same.

In the browser, the `#/discover` page of the [static client](../../client/README.md#the-newer-pages) scans bonds newest first with filters and links to each bond page. It only reads, and it says how far it got: bonds it has not scanned are unknown. It is in no audit wave and needs an owner decision before real use.

## 2. Look at the verifier and what it accepts

Show one bond's claim, warnings and timeline:

```bash
clear
node tools/popper-hunt.mjs inspect "$BOND" --registry "$REGISTRY" --rpc https://rpc.example.org
```

The verifier decides what a proof is. The proof for each known kind:

| Kind | Proof | Notes |
| --- | --- | --- |
| `canary` | the secret preimage, 1 to 1024 bytes | you must already hold the secret |
| `keyCompromise` | a 65-byte signature by the claim's key over the falsifying digest | the key holder can produce it |
| `signedRelease` | the signature plus the manifest path for a hash that differs from the listed one | needs the published manifest |
| `onChainInvariant` | empty | falsified only if the target breaks the predicate in the reveal block |
| `registrySolvency` | a witness built by `tools/solvency-witness.mjs` | `popper-hunt inspect` prints the command; [walk-through](extensions-guide.md#the-solvency-falsifier-witness) |

An unknown verifier means you have to read its code yourself. A bond whose verifier code changed is refused.

## 3. Prepare the evidence offline

The proof file is written with mode 0600. Nothing secret is printed.

For a canary, the secret comes from a file, never the command line. This run uses the claimant's own JSON backup. If you found the secret in the wild, put it in a file and use `--secret-format raw` for the exact bytes or `hex` for 0x text:

```bash
clear
node tools/popper-claim.mjs proof canary --claim-params "$CLAIM" --secret-file "$WORK/canary-secret.json" --secret-format json --out "$WORK/proof.hex"
```

```text
Proof written to the --out file (0x hex, mode 0600, 32 bytes). The proof is the secret itself.
Keep it offline until the reveal: do not paste it into a page or an RPC call, and do not "test" it with eth_call.
```

The other kinds, for reference. `digest` prints what to sign with your own keystore and the `cast wallet sign` command for it. Save the signature as `$WORK/signature.txt`, and never sign a digest someone else sends you. `$SIGNED_HASH` is the artifact hash the release key signed, the one that differs from the manifest. Pick the pair of lines for your kind: an existing `--out` file is never overwritten.

<!-- quickstart-test: skip: reference commands for the other proof kinds, they need your own signature and signed hash -->
```bash
clear
node tools/popper-claim.mjs digest keyCompromise --claim-params "$CLAIM"
node tools/popper-claim.mjs proof keyCompromise --claim-params "$CLAIM" --signature-file "$WORK/signature.txt" --out "$WORK/proof.hex"
node tools/popper-claim.mjs digest signedRelease --name app --version 1.0.0 --signed-hash "$SIGNED_HASH"
node tools/popper-claim.mjs proof signedRelease --claim-params "$CLAIM" --manifest "$WORK/release-manifest.json" --name app --version 1.0.0 --signed-hash "$SIGNED_HASH" --signature-file "$WORK/signature.txt" --out "$WORK/proof.hex"
node tools/popper-claim.mjs proof onChainInvariant --claim-params "$CLAIM" --out "$WORK/proof.hex"
```

A local check (the commit step runs one when you pass `--rpc`) says the proof looks right for the claim. It is not acceptance by the on-chain verifier: that happens only when your reveal is mined. The check covers the known verifier kinds only. With `--rpc`, a proof that fails it is refused:

```text
error: the proof fails the local check, its reveal would revert and publish it (keccak256(proof) does not equal the canary hash) (use --force to print the command anyway)
```

For a verifier the tool doesn't know, nothing is checked, so a wrong proof is not caught here.

## 4. Commit

The commit puts only a salted hash on chain. It also writes a backup file holding the proof and the salt. **That file is as sensitive as the proof. Keep it private, and don't lose it:** without it you can't reveal, and your deposit is gone.

Write the backup and print the commit transaction:

<!-- quickstart-test: send-at-section-end -->
```bash
clear
node tools/popper-cli.mjs hunter commit --registry "$REGISTRY" --rpc https://rpc.example.org --bond "$BOND" --hunter "$ME" --proof-file "$WORK/proof.hex" --proof-format hex --out "$WORK/backup.json"
```

Trimmed output:

```text
# commitHash 0x2e37b300e9b959eaee7de862e911211d94019b8b6c538fb5b3e5b1188e167ab9  (bond #13, hunter 0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc, chain 31337)
# backup written to $WORK/backup.json (mode 0600; KEEP SECRET UNTIL REVEAL - never upload or send to an RPC)
# local proof check: OK: keccak256(proof) equals the canary hash
# next: wait 600 s (COMMIT_MATURITY), then within 24 h run: node tools/popper-cli.mjs hunter reveal --backup $WORK/backup.json --rpc <url>
# next: send the reveal it prints only when it reports the commit REVEALABLE: a reveal that reverts still publishes the proof
cast send 0x5FbDB2315678afecb367f032d93F642f64180aa3 "commitChallenge(uint256,bytes32)" 13 0x2e37b300...67ab9 --value 10000000000000000 --rpc-url https://rpc.example.org --account <keystore> --chain 31337
```

Before you send it and pay the deposit, check the backup file offline and copy it somewhere safe:

```bash
clear
node tools/popper-journal.mjs verify --backup "$WORK/backup.json"
```

```text
backup OK: commit 0x2e37b300e9b959eaee7de862e911211d94019b8b6c538fb5b3e5b1188e167ab9  bond #13  chain 31337
  registry 0x5FbDB2315678afecb367f032d93F642f64180aa3  hunter 0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc
  the stored digest and commit hash match the file's own proof, salt and addresses. Nothing was checked on chain, and this says nothing about whether the proof falsifies the bond.
```

Then sign it with the keystore of `--hunter`. The deposit must be exact.

The local walk-through also makes a second commit on the same bond, to have something to resolve in step 7. Skip this on a real chain, it costs a second deposit. Sign it too:

```bash
clear
node tools/popper-cli.mjs hunter commit --registry "$REGISTRY" --rpc https://rpc.example.org --bond "$BOND" --hunter "$ME" --proof-file "$WORK/proof.hex" --proof-format hex --out "$WORK/second-backup.json"
```

## 5. Wait for maturity and watch the deadline

You can reveal from 10 minutes after the commit is mined until 24 hours after that (both ends inclusive). `popper-journal` reads your backups and never prints the proof.

Check one backup, or every backup in a directory:

```bash
clear
node tools/popper-journal.mjs status --backup "$WORK/backup.json" --rpc https://rpc.example.org
node tools/popper-journal.mjs list --dir "$WORK" --rpc https://rpc.example.org
node tools/popper-journal.mjs watch --dir "$WORK" --rpc https://rpc.example.org --once
```

Trimmed output, right after the commit:

```text
  phase MATURING  (bond ACTIVE)
  reveal opens    2027-01-07 15:07:45 UTC (in 9m 59s)
  reveal deadline 2027-01-08 15:07:45 UTC (inclusive), 1d 00h 09m left
  WARNING: a reveal publishes the proof. Commit-reveal does not remove sequencer censorship, transaction ordering risk or state-only verifier front-running, and nothing here says the verifier will accept your proof.
```

Asking for the reveal now is refused:

<!-- quickstart-test: refuses -->
```bash
clear
node tools/popper-cli.mjs hunter reveal --backup "$WORK/backup.json" --rpc https://rpc.example.org
```

```text
error: commit MATURING: Commit is maturing (9m 59s left until 2027-01-07 15:07:45 UTC). Wait until maturity before revealing. (use --force to print the command anyway)
```

On the local chain only, skip the wait, then look again:

```bash
clear
cast rpc evm_increaseTime 601 --rpc-url https://rpc.example.org
cast rpc evm_mine --rpc-url https://rpc.example.org
node tools/popper-journal.mjs watch --dir "$WORK" --rpc https://rpc.example.org --once
```

After 10 minutes `watch --once` prints a line like this for each commit:

```text
REVEALABLE  bond #13  $WORK/backup.json  23h 59m left
```

After that jump, `hunter reveal` and `popper-tx export` also warn that the newest block is ahead of your computer's clock. Here that is only the jump. On a real chain, take it seriously: the endpoint may be wrong and your reveal too early.

Without `--once` it keeps polling. It remembers nothing between runs, and it can't alert you if it isn't running.

### When the bond starts unbonding

The claimant can start unbonding at any time. Once the unbonding time (`unbondReadyAt`) and any hold have passed, anyone can `settle` the bond, and after that no reveal can win.

- The watcher shows an `UnbondingStarted` event and raises an `UNBONDING_SOON` alert as the end gets close. Let it run without `--once` for that: a single scan only reports events inside its block range. It covers bonds you haven't committed to yet. See [the watcher](operator-quickstart.md#watcher).
- `popper-journal watch` prints `BOND_UNBONDING` and then `SETTLE_READY` for the bonds in your backups.

A commit made while the bond is still `ACTIVE` is not at risk from this: unbonding takes at least 14 days. A commit mined while the bond is `UNBONDING` and before `unbondReadyAt` holds settlement open until your reveal window ends. A commit mined at or after `unbondReadyAt` holds nothing open: `settle` can land during your 10 minute wait, and your reveal then reverts and still publishes the proof. So commit well before that time, and reveal as soon as the commit is `REVEALABLE`. Someone else's valid reveal can beat you either way.

## 6. Reveal

Do this only when the phase is `REVEALABLE`, and early rather than late. **Once you send the reveal, your proof is public.** Use a private relay where you can.

`hunter reveal` will not print a reveal without looking at the chain first. Leave out `--rpc` and you get:

```text
error: hunter reveal needs --rpc <url> (checks the commit is revealable) or an explicit --offline: a reveal publishes the proof
```

With `--rpc` it checks that the commit exists, is mined, is mature and is still inside its window, and that the bond is open. Run too early, it refuses, as you saw in step 5.

`--offline` is the other way, for when you have no RPC. It prints the command with a `NOT CHECKED (--offline)` warning: nothing was read, so a reveal that is early, late or against a closed bond is on you.

Print the reveal transaction. If you sign with `cast`, send what it prints. If you use another signer, read the next part before you send anything:

<!-- quickstart-test: send-at-section-end -->
```bash
clear
node tools/popper-cli.mjs hunter reveal --backup "$WORK/backup.json" --rpc https://rpc.example.org
```

With `--backup`, the printed `cast send` reads the proof and the salt from your backup file with `jq`, so neither is in the printed text. They do end up on the `cast` command line when you run it, which other users of your machine may see. The command line is left out here on purpose:

```text
# WARNING: the printed command reads the proof and the salt from the backup file: once sent it is public. Sign it with the keystore of 0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc, the address the commit is bound to.
# commit REVEALABLE: Reveal window is open (23h 59m left until 2027-01-08 15:07:45 UTC). Reveal promptly through a private relay or private mempool where available.
# local proof check: OK: keccak256(proof) equals the canary hash
```

The local proof check there is the same offline check as at commit time. Passing it does not mean the on-chain verifier will accept the proof. The first valid reveal wins. If the reveal reverts (bond already closed, settled first, verifier returns false, outside the window), your proof is still out there.

### A signer that isn't cast

`popper-tx export` writes the same actions as unsigned transaction data, for a hardware wallet or another signer. Still run `hunter commit` first: it writes the backup and prints the commit hash. `export` checks only your inputs for these, not the chain.

Set the commit hash and the amounts. The two credits exist only once your reveal is mined (`status` in step 8 shows them), so fill those in then:

```bash
clear
export COMMIT_HASH=<commitHash from the commit step>
export DEPOSIT=<the bond's commit deposit in wei>
export SHARES=<your share credit>
export ETH_CREDIT=<your ETH credit in wei>
```

The commit and the reveal must be signed by the same address, the `--hunter` you gave `hunter commit`. **Don't commit from a Safe:** only that Safe could reveal, and a Safe proposal shares the proof before the reveal is mined. Anyone can send the resolve, and the address that holds the credit signs a withdrawal.

Export the commit, a resolve and the two withdrawals:

```bash
clear
node tools/popper-tx.mjs export commitChallenge --registry "$REGISTRY" --chain 31337 --bond "$BOND" --commit-hash "$COMMIT_HASH" --deposit-wei "$DEPOSIT"
node tools/popper-tx.mjs export resolveCommit --registry "$REGISTRY" --chain 31337 --bond "$BOND" --hunter "$ME" --commit-hash "$COMMIT_HASH"
node tools/popper-tx.mjs export withdrawShares --registry "$REGISTRY" --chain 31337 --vault "$VAULT" --to "$ME" --amount "$SHARES"
node tools/popper-tx.mjs export withdrawEth --registry "$REGISTRY" --chain 31337 --to "$ME" --amount "$ETH_CREDIT"
```

For the resolve or a withdrawal, `--safe` gives you a Safe Transaction Builder batch instead.

A reveal has no Safe batch: a Safe proposal shares the call data, so the proof and the salt, before anything executes. `--safe` is refused. What you can export is the raw transaction, only from the backup file and only into a new file (mode 0600). With `--rpc` it refuses a commit that is not revealable now. That file is as secret as the proof until the reveal is mined:

```bash
clear
node tools/popper-tx.mjs export revealAndFalsify --backup "$WORK/backup.json" --registry "$REGISTRY" --chain 31337 --rpc https://rpc.example.org --out "$WORK/reveal-tx.json"
```

## 7. Resolve an unrevealed commit

If the bond closed inside your window before you revealed, or the verifier code changed, don't reveal. `resolve` credits your deposit back. Anyone can send it. If the bond was still open when your window ended, `resolve` burns the deposit instead, even if the bond closes later.

In the local run a second commit was made on the same bond (step 4), then the first one was revealed. Check the second one:

```bash
clear
node tools/popper-journal.mjs status --backup "$WORK/second-backup.json" --rpc https://rpc.example.org
```

It shows:

```text
  phase REFUNDABLE  (bond FALSIFIED)
  WARNING: do not reveal: it would revert and publish the proof. The deposit comes back only after someone calls resolveCommit and you then withdraw it.
  WARNING: the bond is FALSIFIED
```

Print the resolve transaction for that second commit, and sign it:

```bash
clear
node tools/popper-cli.mjs hunter resolve --backup "$WORK/second-backup.json" --rpc https://rpc.example.org
```

```text
# commit REFUNDABLE: Refundable (the bond closed inside the reveal window): anyone can call resolveCommit() to credit the deposit back to the hunter.
cast send 0x5FbDB2315678afecb367f032d93F642f64180aa3 "resolveCommit(uint256,address,bytes32)" 13 <hunter> <commit hash> --rpc-url https://rpc.example.org --account <keystore> --chain 31337
```

## 8. Withdraw

The registry only credits you. The payout is in vault shares, the deposit is in the chain's native token, and each needs its own transaction. Check what's credited first:

```bash
clear
node tools/popper-cli.mjs status "$BOND" --registry "$REGISTRY" --rpc https://rpc.example.org --who "$ME"
```

```text
  ready   claimant withdraw-shares  credit holder share credit 18469275734244 available
  ready   claimant withdraw-eth     credit holder ETH credit 20000000000000000 available
```

(The `claimant` group name is just where `popper-cli` keeps these pull payments. Hunters use it too.)

Print the two withdrawals and sign them:

```bash
clear
node tools/popper-cli.mjs claimant withdraw-shares --registry "$REGISTRY" --rpc https://rpc.example.org --vault "$VAULT" --to "$ME" --amount all --from "$ME"
node tools/popper-cli.mjs claimant withdraw-eth --registry "$REGISTRY" --rpc https://rpc.example.org --to "$ME" --amount all --from "$ME"
```

Then, after the share withdrawal is mined, preview and print the redeem at the vault:

```bash
clear
node tools/popper-bond.mjs redeem --vault "$VAULT" --owner "$ME" --rpc https://rpc.example.org
```

The vault may gate or delay it, the shares may be worth less than you expect, and there is no minimum-amount protection.

## Recovering after an interruption

The backup file is all you need. It has the registry, chain id, bond, hunter, proof and salt.

1. `popper-journal status --backup <file>` says where you are and prints the next command.
2. `MATURING` or `REVEALABLE`: wait, then `hunter reveal --backup <file>`. For an onChainInvariant bond the journal says wait while the predicate still holds: a reveal then would revert.
3. `REFUNDABLE`: `hunter resolve --backup <file>`, then withdraw the deposit.
4. `FORFEITABLE`: the window is over and the deposit is lost. Don't reveal. `hunter resolve` only burns it, so there's nothing in it for you.
5. `NOT_FOUND`: either the commit was never sent or mined, or it was already revealed or resolved. `status` doesn't read event logs. `popper-journal commits` does, and shows how the commit ended. After a successful reveal you'll see `NOT_FOUND` with `bond FALSIFIED` and the credits in your address:

```text
  phase NOT_FOUND  (bond FALSIFIED)
  WARNING: no record of this commit on chain. Either the commit transaction was not sent or is not mined yet, or it was already revealed or resolved (refunded or forfeited). This command does not read event logs: popper-journal commits does, and shows how a commit ended.
  WARNING: the bond is FALSIFIED: if your reveal was the one mined, your deposit and payout are credited to you in the registry; if someone else won and your commit was mined, its record would normally still be there until resolved
  WARNING: the hunter address has 0.01 (native token) credited in the registry. A mined reveal or a refunding resolve credits the deposit, but credits are per address and not per commit, so this does not prove it came from this one.
  WARNING: the hunter address has 18469275734244 vault shares credited in the registry (a successful falsification pays in shares)
```

Lose the file and you can never reveal that commit, because the proof and the salt are not on the chain. The deposit is not always lost:

```bash
node tools/popper-journal.mjs commits --hunter "$ME" --registry "$REGISTRY" --from-block 12345678 --rpc https://rpc.example.org
```

Put the block of your first commit, or any earlier block, in place of `12345678`. That finds the commit again from the registry's event logs, says how it ended, and prints the `resolveCommit` command for one that is still live. Resolving refunds the deposit if the bond closed inside your reveal window or the verifier code changed. After the window it burns it otherwise. Add `--rpc2` with a second provider: a single node that pruned old logs, or leaves one out, answers with less than happened and only an empty answer carries a warning.
