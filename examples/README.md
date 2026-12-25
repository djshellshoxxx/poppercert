# Examples

Eight small programs that show the SDK (`../sdk/README.md`). All are read-only or print unsigned data: no keys, nothing is
signed or sent. In no audit wave: needs an owner decision before real use.

Each takes `--help`, needs Node 22 or later and has no dependencies. Exit codes: 0 ok, 1 runtime, disagreement or "not
checked", 2 usage. The addresses and URLs below are placeholders.

## read-bond.mjs

```bash
# read bond 1 through two independent endpoints and cross-check
node examples/read-bond.mjs --rpc https://rpc-a.example.com --rpc2 https://rpc-b.example.com --registry 0x0000000000000000000000000000000000000001 --bond 1
```

Shows the bond only if both endpoints agree. If one is down, lags too far or answers differently, you get "not checked" and
exit 1. Two URLs on one host count as one source and are refused. A bond that was not falsified is not proof that its claim
is true.

## read-hunt-pool.mjs

```bash
# phase and next actions of one hunt pool, cross-checked
node examples/read-hunt-pool.mjs --rpc https://rpc-a.example.com --rpc2 https://rpc-b.example.com --registry 0x0000000000000000000000000000000000000001 --pool 0x0000000000000000000000000000000000000002
```

Reads a `HuntPool` through `extRead` from the SDK. Add `--from <your address>` to see what you can do, and `--nonce` for one
of your commits. Actions are marked `yes`, `no` or `?` (could not tell) as of the block read. A reveal is never built here:
when one is due it points at `tools/popper-pools.mjs hunt reveal`. Anything unread, or a pool that belongs to another
registry or contradicts itself, is exit 1 with nothing shown. `HuntPool` is a separate unaudited contract outside the frozen
registry, and the code at the address is not verified, so a look-alike that answers every getter would pass.

## verify-certificate.mjs

```bash
# check a certificate file offline against a block hash you got elsewhere
node examples/verify-certificate.mjs --cert cert.json --trusted-block-hash 0x0000000000000000000000000000000000000000000000000000000000000000 --registry 0x0000000000000000000000000000000000000001
```

No network. It prints the status, what is proven (or only claimed) and what the file cannot prove. Exit 0 only for `PROVEN`,
which needs the trusted block hash and the expected registry address. Make a certificate with `tools/popper-cert.mjs export`.

## build-unsigned-tx.mjs

```bash
# unsigned settle transaction plus a Safe Transaction Builder batch
node examples/build-unsigned-tx.mjs --action settle --bond 1 --registry 0x0000000000000000000000000000000000000001 --chain 84532
```

Prints `{transaction, safeBatch}`. It does not ask the chain whether the call would succeed. Reveals are deliberately left
out: use `tools/popper-cli.mjs hunter reveal --backup`.

## monitor-due-actions.mjs

```bash
# one scan of the registry, printing the actions due now
node examples/monitor-due-actions.mjs --rpc https://rpc-a.example.com --rpc2 https://rpc-b.example.com --registry 0x0000000000000000000000000000000000000001
```

The scan comes from `tools/popper-keeper.mjs`, so this one also imports that file, not only the SDK. Without `--rpc2` the
output is marked as a single source. A due action is only a suggestion at one block: review the command before you run it.

## verify-with-report.mjs

```bash
# four-part report for a certificate file, against a block hash and registry address you got elsewhere
node examples/verify-with-report.mjs --cert cert.json --trusted-block-hash 0x0000000000000000000000000000000000000000000000000000000000000000 --registry 0x0000000000000000000000000000000000000001
```

No network. It answers four separate questions: is the file authentic, what did the chain hold at that block, what is true now
(never checked here) and is the claim true (never shown by a certificate). Add `--registry-code code.hex`, a file holding the
output of `cast code` for the registry at the certificate's block, to see whether that code matches the local unaudited build.
It is only looked at when the certificate is proven. Exit 0 only when proven and nothing supplied speaks against it. The fuller
report, with anchors, manifests and a current-state file, is `tools/popper-verify.mjs report`.

## hunter-journal.mjs

```bash
# where does my commit stand, and what do I do next
node examples/hunter-journal.mjs --backup commit-backup.json --rpc https://rpc-a.example.com --rpc2 https://rpc-b.example.com
```

Reads the commit backup, keeps only its public part and asks both endpoints about that commit. It prints the phase, when a
reveal opens and closes, warnings (one if the block read is old by your clock) and the next command. It never prints or sends the proof, salt or proof digest, and it never
builds a reveal. It does not read your credit balances or warn about a readable backup file: `tools/popper-journal.mjs` does.
For an onChainInvariant bond it also does not ask the verifier whether the predicate is violated now, so it can say reveal
while a reveal would still revert. `tools/popper-journal.mjs` asks, and says wait while the predicate holds.
Commit-reveal does not remove sequencer censorship, transaction-ordering risk or front-running of state-only verifiers.

## claimant-preflight.mjs

```bash
# what would createBond refuse today, before any approve
node examples/claimant-preflight.mjs --rpc https://rpc-a.example.com --rpc2 https://rpc-b.example.com --registry 0x0000000000000000000000000000000000000001 --from 0x0000000000000000000000000000000000000002 --vault 0x0000000000000000000000000000000000000003 --verifier 0x0000000000000000000000000000000000000004 --spec-hash 0x0000000000000000000000000000000000000000000000000000000000000001 --unbonding-days 30 --commit-deposit-wei 10000000000000000 --assets 1000000
```

Same reads as the browser's create page (`client/js/create-tx.js`). It prints blockers, warnings and a suggested minimum share
amount, and builds nothing to sign. Exit 1 if there is a blocker or anything could not be cross-checked. An empty blocker list
is not a promise that the transaction succeeds: the vault figures are previews and nothing is simulated. Without `--min-shares`
you get a warning, and the suggestion is not filled in for you.
