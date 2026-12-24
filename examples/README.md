# Examples

Four small programs that show the SDK (`../sdk/README.md`). All are read-only or print unsigned data: no keys, nothing is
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
