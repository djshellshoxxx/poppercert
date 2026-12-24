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

Everything below ran on a local anvil chain (chain id 31337) seeded by `script/SeedLocal.s.sol` with mock vaults. It is not a deployment guide. The tools never sign or send: you sign every transaction in your own wallet, and printed commands use the placeholder RPC `https://rpc.example.org` and `--account <keystore>`. Never put a raw private key on a command line. `popper-hunt` and `popper-journal` are in no audit wave and need an owner decision before real use.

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
    slashable: 20,743.218134 mUSD [asset 0xe7f1...0512]; estimated hunter payout (paid in vault shares): 20,120.92159 mUSD [asset 0xe7f1...0512]
    commit deposit: 0.01 (native token); challenged: no; unbondReadyAt: not unbonding
...
A bond that has not been falsified is not evidence its claim is true; listed tiers are unaudited; commit-reveal does not remove sequencer censorship, ordering risk or state-only front-running.
```

`watch-bonds` prints one line per registry event, and without `--once` it keeps polling. Payouts are estimates at one block, paid in vault shares.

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
| `registrySolvency` | a witness built by `tools/solvency-witness.mjs` | see that tool's `--help` |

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

```bash
clear
node tools/popper-claim.mjs digest keyCompromise --claim-params "$CLAIM"
node tools/popper-claim.mjs proof keyCompromise --claim-params "$CLAIM" --signature-file "$WORK/signature.txt" --out "$WORK/proof.hex"
node tools/popper-claim.mjs digest signedRelease --name app --version 1.0.0 --signed-hash "$SIGNED_HASH"
node tools/popper-claim.mjs proof signedRelease --claim-params "$CLAIM" --manifest "$WORK/release-manifest.json" --name app --version 1.0.0 --signed-hash "$SIGNED_HASH" --signature-file "$WORK/signature.txt" --out "$WORK/proof.hex"
node tools/popper-claim.mjs proof onChainInvariant --claim-params "$CLAIM" --out "$WORK/proof.hex"
```

A local check (the commit step runs one when you pass `--rpc`) says the proof looks right for the claim. It is not acceptance by the on-chain verifier: that happens only when your reveal is mined.

## 4. Commit

The commit puts only a salted hash on chain. It also writes a backup file holding the proof and the salt. **That file is as sensitive as the proof. Keep it private, and don't lose it:** without it you can't reveal, and your deposit is gone.

Write the backup and print the commit transaction:

```bash
clear
node tools/popper-cli.mjs hunter commit --registry "$REGISTRY" --rpc https://rpc.example.org --bond "$BOND" --hunter "$ME" --proof-file "$WORK/proof.hex" --proof-format hex --out "$WORK/backup.json"
```

Trimmed output:

```text
# commitHash 0xcd85fcfdc432188f76d37ccc4588ee557e3900bb192c0dd70a1a6b7004a85d5f  (bond #13, hunter 0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc, chain 31337)
# backup written to $WORK/backup.json (mode 0600; KEEP SECRET UNTIL REVEAL - never upload or send to an RPC)
# local proof check: OK: keccak256(proof) equals the canary hash
# next: wait 600 s (COMMIT_MATURITY), then within 24 h run: node tools/popper-cli.mjs hunter reveal --backup $WORK/backup.json --rpc <url>
cast send 0x5FbDB2315678afecb367f032d93F642f64180aa3 "commitChallenge(uint256,bytes32)" 13 0xcd85fcfd...85d5f --value 10000000000000000 --rpc-url https://rpc.example.org --account <keystore> --chain 31337
```

Before you send it and pay the deposit, check the backup file offline and copy it somewhere safe:

```bash
clear
node tools/popper-journal.mjs verify --backup "$WORK/backup.json"
```

```text
backup OK: commit 0xcd85fcfdc432188f76d37ccc4588ee557e3900bb192c0dd70a1a6b7004a85d5f  bond #13  chain 31337
  the stored digest and commit hash match the file's own proof, salt and addresses. Nothing was checked on chain, and this says nothing about whether the proof falsifies the bond.
```

Then sign it with the keystore of `--hunter`. The deposit must be exact.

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
  reveal opens    2026-12-24 14:10:42 UTC (in 10m 00s)
  reveal deadline 2026-12-25 14:10:42 UTC (inclusive), 1d 00h 10m left
  WARNING: a reveal publishes the proof. Commit-reveal does not remove sequencer censorship, transaction ordering risk or state-only verifier front-running, and nothing here says the verifier will accept your proof.
```

After 10 minutes `watch --once` prints:

```text
REVEALABLE  bond #13  $WORK/backup.json  23h 58m left
```

Without `--once` it keeps polling. It remembers nothing between runs, and it can't alert you if it isn't running.

## 6. Reveal

Do this only when the phase is `REVEALABLE`, and early rather than late. **The command this prints contains your proof. Once sent, it is public.** Use a private relay where you can. Don't paste it anywhere.

Print the reveal transaction:

```bash
clear
node tools/popper-cli.mjs hunter reveal --backup "$WORK/backup.json" --rpc https://rpc.example.org
```

Trimmed output (the `cast send` line with the proof is left out here on purpose):

```text
# WARNING: the printed command contains the proof: once sent it is public. Sign it with the keystore of 0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc, the address the commit is bound to.
# commit REVEALABLE: Reveal window is open (23h 58m left until 2026-12-25 14:10:42 UTC). Reveal promptly through a private relay or private mempool where available.
# local proof check: OK: keccak256(proof) equals the canary hash
```

The first valid reveal wins. If the reveal reverts (bond already closed, settled first, verifier returns false, outside the window), your proof is still out there.

## 7. Resolve an unrevealed commit

If the bond closed inside your window before you revealed, or the verifier code changed, don't reveal. `resolve` credits your deposit back. Anyone can send it. If the bond was still open when your window ended, `resolve` burns the deposit instead, even if the bond closes later.

In the local run a second commit was made on the same bond, then the first one was revealed. The second commit then showed:

```text
  phase REFUNDABLE  (bond FALSIFIED)
  WARNING: do not reveal: it would revert and publish the proof. The deposit comes back only after someone calls resolveCommit and you then withdraw it.
```

Print the resolve transaction:

```bash
clear
node tools/popper-cli.mjs hunter resolve --backup "$WORK/backup.json" --rpc https://rpc.example.org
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
  ready   claimant withdraw-shares  credit holder share credit 18476190476191 available
  ready   claimant withdraw-eth     credit holder ETH credit 20000000000000000 available
```

(The `claimant` group name is just where `popper-cli` keeps these pull payments. Hunters use it too.)

Print the two withdrawals, then preview redeeming the shares at the vault:

```bash
clear
node tools/popper-cli.mjs claimant withdraw-shares --registry "$REGISTRY" --rpc https://rpc.example.org --vault "$VAULT" --to "$ME" --amount all --from "$ME"
node tools/popper-cli.mjs claimant withdraw-eth --registry "$REGISTRY" --rpc https://rpc.example.org --to "$ME" --amount all --from "$ME"
node tools/popper-bond.mjs redeem --vault "$VAULT" --owner "$ME" --rpc https://rpc.example.org
```

Run `redeem` after the shares have actually arrived. The vault may gate or delay it, the shares may be worth less than you expect, and there is no minimum-amount protection.

## Recovering after an interruption

The backup file is all you need. It has the registry, chain id, bond, hunter, proof and salt.

1. `popper-journal status --backup <file>` says where you are and prints the next command.
2. `MATURING` or `REVEALABLE`: wait, then `hunter reveal --backup <file>`.
3. `REFUNDABLE`: `hunter resolve --backup <file>`, then withdraw the deposit.
4. `FORFEITABLE`: the window is over and the deposit is lost. Don't reveal. `hunter resolve` only burns it, so there's nothing in it for you.
5. `NOT_FOUND`: either the commit was never sent or mined, or it was already revealed or resolved. The journal doesn't read event logs, so check your own transaction history. After a successful reveal you'll see `NOT_FOUND` with `bond FALSIFIED` and the credits in your address:

```text
  phase NOT_FOUND  (bond FALSIFIED)
  WARNING: no record of this commit on chain. Either the commit transaction was not sent or is not mined yet, or it was already revealed or resolved (refunded or forfeited). The journal does not read event logs, so check your own transaction history.
  WARNING: the hunter address has 18476190476191 vault shares credited in the registry (a successful falsification pays in shares)
```

Lose the file and there is nothing to recover from: the chain holds only the hash.
