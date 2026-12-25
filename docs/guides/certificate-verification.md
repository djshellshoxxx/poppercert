# You were handed a certificate. What is it worth?

This is for someone who got a `popper-certificate/v1` file and wants to check it. It covers what the file can show, what you have to bring yourself, every command, every answer you can get, and where it stops.

None of this has had an audit. `popper-cert.mjs` and `client/` (the certificate page and `certificate.js`) are in the scope of planned audit waves that have not happened. `popper-verify.mjs`, `popper-verify-current.mjs`, `popper-anchor.mjs`, `popper-cert-manifest.mjs` and the Python verifier are in no audit wave: they need an owner decision before real use. Everything below is read-only. No tool here takes a key, signs or sends anything.

You need Node 22 or later and a checkout of this repository. No install step. Run commands from the repository root. `cast` (from Foundry) is only needed for a few optional lookups. There is also [a page in the browser client](#in-the-browser) and [a second verifier in Python](#a-second-verifier-in-python).

## What a certificate is

A JSON file holding what one PopperRegistry contract had stored about one bond at one block, together with the Merkle proofs that tie those values to the block hash. It is not signed, it says nothing about who made it, and it can be checked offline. The byte level format is in [certificate-format.md](../reference/certificate-format.md).

There are four separate questions. Keep them apart and ask them in this order:

1. **Is the file authentic against a block hash you trust?** The proofs have to lead to a block hash you got from somewhere else, and the registry has to be the address you expect.
2. **What was the bond's state at that block?** State, principal, claimant, verifier and so on, as stored then.
3. **What is the state now?** A separate check. It asks a node and you trust that node for the answer.
4. **Is the claim true?** Nothing here ever shows this.

The tools print this sentence with their verdicts:

> This is about what a contract stored at one block, not about the claim: a bond that was not falsified is only "not falsified so far", not proven true.

## What you bring yourself

Never take these from the file, from the person who sent it, or from a page they linked.

| You need | Why | Where to get it |
|---|---|---|
| Registry address | Any contract can store bond-shaped data and prove it just as well. | Whoever deployed the registry, through a channel you already trust. This repository publishes no canonical deployment: `client/tiers.json` lists no registry. |
| Block hash | It is the only anchor the proofs have. | See the three ways below. |
| Chain id (optional) | The file only declares one. | What you know about where the registry lives. |

Run `inspect` (below) to see which block number the file is about. The number is only a lookup key. The hash for it has to come from you:

- **An explorer plus a second source.** Look the block number up on a block explorer, then check the same hash somewhere independent: another explorer, another provider.
- **Your own node.** `cast block <number> -f hash --rpc-url <your node>`.
- **A newer block you already trust.** `popper-anchor.mjs` walks parent hashes from the newer hash back to the older block. See "Anchor from a newer block".

Whatever you use, the answer is only as good as that hash. No tool here checks finality, so a block that later gets reorganised away proves nothing.

## A worked example you can run now

The repository has a real certificate captured from a local test chain. These commands turn the test fixture into a certificate file and check it. The registry address and block hash below come from the fixture, which is fine for practice and exactly what you must not do with a real file.

Write the example certificate to `demo.cert.json`:

```sh
node --input-type=module -e "import { readFileSync, writeFileSync } from 'node:fs'; import { canonicalJson } from './client/js/certificate.js'; const f = JSON.parse(readFileSync('client/test/fixtures/certificate-anvil.json', 'utf8')); writeFileSync('demo.cert.json', canonicalJson(f.certificate));"
```

Set the two things you would normally bring yourself:

```sh
REGISTRY=0x5fbdb2315678afecb367f032d93f642f64180aa3
BLOCK_HASH=0x5d8b5ff26264b5c52167e74bf6a65210565cd23d44ecd648c0139d212cddf007
```

Look at the file without trusting anything. This never says more than self-consistent, and it exits 0 when the file agrees with itself:

```sh
node tools/popper-verify.mjs inspect demo.cert.json
```

First lines of the output:

```text
SELF-CONSISTENT, not verified: nothing here is anchored to a real chain
1. authenticity: NOT CHECKED. No trusted block hash: the file agrees with itself, which says nothing about any real chain.
```

Now check it for real. This is the command to use on a file somebody sent you:

```sh
node tools/popper-verify.mjs report demo.cert.json --registry $REGISTRY --block-hash $BLOCK_HASH
```

Output, trimmed (`...` marks lines left out):

```text
PROVEN chain state at block 35
1. authenticity: the file is proven against the block hash and registry address you gave.
   certificate id     0x146710a6cf4c61754ad4693c9f32dbbb207b6e77ea7fc68f6b5b029232424f5b
...
   chain id           31337 (declared by the file only)
   block hash from    you (--block-hash)
2. historical state at block 35, 1799417629 (2027-01-08 14:13:49 UTC):
   bond               #10 of 11, ACTIVE
   vault              0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0 (code hash 0x0c8898d46819eebbd942d394f82772530121c7e1445360f2f5538afb074d143c)
   value at stake     119999999999 base units of asset 0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512
...
3. current state: not checked. The bond may have been challenged, falsified or withdrawn since that block.
4. truth of the claim: never proven by a certificate.
...
```

(The dates are in the future because the test chain's clock was moved forward.)

The same file with a block hash that is not its own fails:

```sh
node tools/popper-verify.mjs report demo.cert.json --registry $REGISTRY --block-hash 0xabababababababababababababababababababababababababababababababab
```

```text
INVALID: block.hash is not the trusted block hash [BLOCK_HASH]
class: ANCHOR_MISMATCH
1. authenticity: NOT established. Nothing in this file should be relied on.
2. historical state: not available.
...
```

It exits 1. A failed check never falls back to "probably fine".

## Reading the report

`report` answers the four questions in order, then lists the optional evidence and any warnings. Things worth looking at:

- **value at stake**. A closed bond (FALSIFIED or WITHDRAWN) says nothing is at stake, and shows the old principal separately. For an open bond it is the recorded principal in asset base units. What the vault shares are worth is not proven.
- **vault**. A vault the claimant controls is possible. Check the address.
- **verifier**. `PINNED` means the code hash at creation is one of the verifier builds compiled into this client. `LISTED_BY_HOST` means only a `--tiers` file names it, and whoever wrote that file controls the label. `UNKNOWN` means you cannot tell what it does: it may never return true, so the bond might be impossible to falsify. None of these is an audit of the verifier.
- **verifier code**. If it says CHANGED, the registry refuses challenges and the bond cannot be falsified.
- **chain id**. "declared by the file only" unless you passed `--chain` and it matched.

Add `--json` for one `popper-verification-report/v1` object with the same facts. Its shape is in [verification-report.schema.json](../schemas/verification-report.schema.json). Passing the schema means well formed, not verified.

```sh
node tools/popper-verify.mjs report demo.cert.json --registry $REGISTRY --block-hash $BLOCK_HASH --chain 31337 --json
```

The report does not say when it was made and names no files, so the same inputs give the same bytes.

### The shorter view: popper-cert verify

`popper-cert verify` runs the same proof check and prints a flatter summary:

```sh
node tools/popper-cert.mjs verify demo.cert.json --registry $REGISTRY --block-hash $BLOCK_HASH
```

```text
PROVEN chain state at block 35
  bond               #10 of 11 in registry 0x5FbDB2315678afecb367f032d93F642f64180aa3 (address as expected)
...
  protocol state     ACTIVE
  challenge          no open reveal window
...
Not proven by this file:
...
```

Two things to know before relying on it. It does not print the vault address, and it prints the principal even for a closed bond, where nothing is at stake. Use `popper-verify report` when either matters.

It can also ask one or two nodes for the block hash. Then you are trusting those nodes. Nothing from the file is sent to them except the block number:

```sh
node tools/popper-cert.mjs verify demo.cert.json --registry $REGISTRY --rpc $RPC --rpc2 $RPC2
```

The two URLs must be on different hosts, and if they disagree it is an error.

The certificate id is the keccak256 of the canonical file. Use it to say "this exact file". It is not a signature:

```sh
node tools/popper-cert.mjs id demo.cert.json
```

```text
0x146710a6cf4c61754ad4693c9f32dbbb207b6e77ea7fc68f6b5b029232424f5b
```

## In the browser

The client has a certificate page, `#/certificate` (the code is [views-cert.js](../../client/js/views-cert.js)). It runs the same `certificate.js` as `popper-cert verify`, in your browser, and the file is not uploaded. Serve your own copy, because whoever hosts the page controls what it tells you:

```sh
python3 -m http.server 8080 --bind 127.0.0.1 --directory client
```

Open `http://localhost:8080/#/certificate` (the nav link is "Check a certificate"). Then:

1. Choose the file under "Certificate file", or paste it under "Or paste the certificate". Files over 4 MiB are refused.
2. Fill in "Expected registry address" from your own source. "Use the connected registry" copies the one in your connection settings, and is only offered when you typed or saved it yourself, not when a link brought it.
3. Fill in "Trusted block hash (of the block the certificate is for)". "Read the hash from both endpoints" asks two endpoints on different hosts, both saved by you or listed in `tiers.json`, for their chain id and for that block, and fills the field only if they agree. You are then trusting those two.
4. Press "Check certificate".

No connection is needed if you type both values. The answer is `PROVEN: CHAIN STATE`, `NOT PROVEN` (no block hash, or no registry address) or `INVALID` with a "Reason:" line that carries the same codes as `popper-cert`. Text that cannot be read as a certificate at all, or a mistyped address or hash, gives one line under the button instead, with no verdict and no code. That is not a pass. Only a proven file has its contents shown. The page then lists what you relied on, the proven state (every stored field of the bond, the vault address among them), what the registry rules made of it at that block, the standing of the claim, a line saying factual truth is not something a certificate can settle, what is not proven, and the certificate id. Changing any input removes the answer.

The chain id in the file is only compared when the hash came from the endpoints, or the registry from your connection. If you type both, nothing checks it.

What this page leaves to the command line, or to the report page below:

- whether the registry code is the frozen build (`--registry-code`); the page shows the code hash and compares it with nothing
- a newer block you trust instead of the block's own hash (`popper-anchor.mjs`, `--anchor`)
- the state now (`popper-verify-current.mjs`, `--current`)
- manifests (`popper-cert-manifest.mjs`, `--manifest`)
- the verifier label (`PINNED`, `LISTED_BY_HOST`, `UNKNOWN`), the expected chain id as an input of its own, and the JSON report

Like `popper-cert`, the page shows `principalAssets` for a closed bond too, although nothing is at stake then. The form at the bottom of the page only prints the `export` command for a bond id. It runs nothing. The page `#/export` (menu link "Export") makes the certificate in the browser when your first endpoint serves `eth_getProof` for the block.

### The four-part report as a page

A second page, `#/verify` (the nav link is "Verify", the code is [views-verify.js](../../client/js/views-verify.js)), makes the same report as `popper-verify report`, from files. It uses no connection and uploads nothing, and a link cannot fill in what you trust: the page ignores everything after the `?` in its address.

1. Choose the file under "Certificate file", or paste it under "Or paste the certificate".
2. Type "Expected registry address" and "Trusted block hash" yourself. With an anchor file, the hash is the one of the newer block the anchor starts at. "Expected chain id" is optional: type the chain you expect, in decimal or 0x hex.
3. Optional evidence, one file each: "Registry code file", "Block anchor file", "Current state file", "Manifest file" with "Expected manifest id (with a manifest file)". The files come from the same tools as on the command line (`cast code`, `popper-anchor.mjs collect`, `popper-verify-current.mjs --json`, `popper-cert-manifest.mjs build`). The page reads them; it does not make them.
4. Press "Check certificate".

The page shows the four parts and the failure class, and "Download report JSON" saves the same bytes `popper-verify report --json` prints. Without a registry address or a block hash it says `NOT PROVEN` and keeps the block hash and registry address that only the file vouches for off the screen. The downloaded report still contains them, as the command line's does. When a manifest does not have the id you typed, the page does not show the file's own id either. The verifier label is not an input here (there is no `--tiers` file). The expected chain id is what you type and nothing else: no file, address or connection fills it. Left empty, the report says the chain id is only declared by the file, and the result is what it would be without the field. Typed and equal to the file's id, the report shows the match; typed and different, the report fails with `IDENTITY_MISMATCH`, code `CHAIN`. A match is still only about what the file declares, because a block header does not name its chain. Text that is not a positive chain id gives one line and no report. Changing any input removes the report.

This page is newer than the audit scope and is in no audit wave: whether one covers it is an open owner decision.

## A second verifier, in Python

[popper_cert_verify.py](../../tools/py/popper_cert_verify.py) is one file, Python 3.8 or newer, standard library only, no network. Use it when you do not want to rest on one implementation, for example before you act on a certificate that matters, or when you have Python and no Node:

```sh
python3 -I tools/py/popper_cert_verify.py verify demo.cert.json --registry $REGISTRY --block-hash $BLOCK_HASH
```

For the demo certificate it starts with `PROVEN` and four numbered statements, and exits 0. Every other answer exits 1, a malformed certificate file included. Exit 2 is wrong usage or a malformed `--block-hash`, `--registry` or other value you typed. `--json` prints its own object, not `popper-verification-report/v1`.

It shares no code with the JavaScript verifier: Keccak-256, RLP and the trie walk are written again. It does share the [format specification](../reference/certificate-format.md) and the project that wrote both, so a mistake in the specification would sit in both, and two matching answers are not an audit. It takes `--registry`, `--block-hash`, `--registry-codehash` and `--chain`, and none of the optional evidence below. It cannot help with question 3 either. See [its README](../../tools/py/README.md).

## Optional evidence

`popper-verify report` takes extra files. Each fills one section. The anchor supplies the block hash; the others are only held against a certificate that is already PROVEN. Evidence can make a report fail. It can never rescue a failing certificate. Make these files yourself: the current state file in particular is not authenticated, so one sent along with the certificate is worth nothing.

### Anchor from a newer block

Use this when the hash you trust is for a newer block than the certificate's. `collect` reads headers (needs a node that still has them) and `verify` checks them offline. `$NEW_BLOCK` is the newer block, `35` is the block of the demo certificate and `$NEW_HASH` is the hash of the newer block from your own source:

```sh
node tools/popper-anchor.mjs collect --rpc $RPC --from-block $NEW_BLOCK --to-block 35 --out anchor.json
node tools/popper-anchor.mjs verify anchor.json --trusted-hash $NEW_HASH
```

Sample output from a throwaway local chain, for another certificate at block 30 (your numbers will differ):

```text
anchor written: 26 headers, chain id 31337 (one endpoint, not cross-checked)
  from  55 0xe1d295bb41f09bddd6748afaae27f64e6dbd0c616f0f79589aad2f4575414b15
  to    30 0x26daa3c5984ba4847f5e0644d8789809adacf5e3c7c02a87eb89d0b4d2cde862
These hashes are what the RPC says. Readers must get the hash of the "from" block from their own source, not from you or this file.
block 30 has hash 0x26daa3c5984ba4847f5e0644d8789809adacf5e3c7c02a87eb89d0b4d2cde862
  derived from the hash you trust: block 55, 25 parent links back
  chain id 31337 is only what the file says; no header carries a chain id
Next: popper-cert.mjs verify <certificate> --registry <0x..> --block-hash <the hash above>
This is as good as the hash you trust. Whether that block is final is for you to check.
```

Or hand the anchor straight to the report instead of `--block-hash`:

```sh
node tools/popper-verify.mjs report demo.cert.json --registry $REGISTRY --anchor anchor.json --trusted-hash $NEW_HASH
```

One anchor reaches at most 8191 blocks back. To go further, verify one anchor, then use the hash it derived as the trusted hash of the next. The command line tool only does the parent chain method. The library also has a history contract method, which no command here uses.

### Registry code check

Is the code at the registry address the frozen PopperRegistry build? Fetch the code at the certificate's block from a node, then give it to the report. The code is checked against the code hash that the certificate proves:

```sh
cast code $REGISTRY --block 35 --rpc-url $RPC > registry.code
node tools/popper-verify.mjs report demo.cert.json --registry $REGISTRY --block-hash $BLOCK_HASH --registry-code registry.code
```

A `MATCH` adds a line like this (from the local chain):

```text
   registry code      MATCH, the frozen PopperRegistry build with feeSink 0x90F79bf6EB2c4f870365E785982E1f101E93b906, minCommitDeposit 1000000000000000 wei, maxCommitDeposit 1000000000000000000 wei. ...
```

A match does **not** make the address the canonical deployment. Anyone can deploy the same code from their own constructor with storage of their choosing. Only your own registry address settles that. `MISMATCH` comes with a code: `LENGTH` (also what you get when there is no code at that address), `CODE_HASH` (not the code the certificate proves), `TEMPLATE` (a different build), `IMMUTABLE_COPIES`, `FEE_SINK_FORMAT`. Any of them fails the report with class `IDENTITY_MISMATCH`. A file that is not one line of hex was never compared: that is `EVIDENCE_INVALID`, so fetch the code again.

### What the bond looks like now

`popper-verify-current.mjs` checks the old certificate, reads the bond again at a recent block and compares. You trust the node for what the current block is:

```sh
node tools/popper-verify-current.mjs --cert demo.cert.json --registry $REGISTRY --block-hash $BLOCK_HASH --rpc $RPC
node tools/popper-verify-current.mjs --cert demo.cert.json --registry $REGISTRY --block-hash $BLOCK_HASH --rpc $RPC --json > current.json
node tools/popper-verify.mjs report demo.cert.json --registry $REGISTRY --block-hash $BLOCK_HASH --current current.json
```

Sample output from the local chain:

```text
SAME_STATE: the stored bond is identical at both blocks (time still passes: a reveal window or unbonding period may have ended)
  bond           #10
  certificate    block 30, id 0xbd3a64b70b4227473bec39df473207764394bf309ff6b4386396c2a9a8cca5ab
  current block  50 0x0228f8555f0b25a6f4de7a7c0a09ac6224b3bb99de17417b0d86a2739ebb7d65
  age            1 seconds (2026-12-24 14:08:06 UTC)
  warning        one endpoint only, not cross-checked
...
```

| Status | Meaning | What to do |
|---|---|---|
| `SAME_STATE` | The stored bond is identical. | Nothing changed in storage. Time still passes, so check the deadlines. |
| `CHANGED` | Still open, something differs. | Read the `changed` list. Export a new certificate if you need proof of the new state. |
| `CLOSED` | Now FALSIFIED or WITHDRAWN. | Nothing is at stake any more. Do not rely on the old certificate for the present. |
| `IMPOSSIBLE` | The two cannot both be true of one chain. | A fork, a wrong node or a different contract. Try another node and recheck your block hash. |
| `UNKNOWN` | It could not be checked. | Not a pass. Fix the node or the inputs and run it again. |
| `NOT_CHECKED` | Only in the report: you gave no `--current` file. | Treat the present as unknown. |

`SAME_STATE` exits 0. Everything else exits 1, `CHANGED` included. The hash of the current block comes from the node, so use two endpoints (`--rpc2`) when it matters.

The report is about the certified block, so it stays `PROVEN` and exits 0 when the current state is `CHANGED`, `CLOSED` or `UNKNOWN`. Read its line 3 (`currentState.status` in the JSON). Only `IMPOSSIBLE` fails the report. The report also carries how old that block was when it was checked (`currentState.ageSeconds`), how many endpoints were asked (`endpoints`) and codes for other warnings (`notes`). A block older than an hour or a single endpoint gets a warning, not another exit code. A current-state file that cannot belong to the certified bond is refused as `EVIDENCE_INVALID`.

### Certificate manifests

A manifest lists several certificates together. It has no signature. It is only worth something if you got its id from a source you trust:

```sh
node tools/popper-cert-manifest.mjs build demo.cert.json --out demo.manifest.json
node tools/popper-cert-manifest.mjs id demo.manifest.json
node tools/popper-cert-manifest.mjs verify demo.manifest.json demo.cert.json --manifest-id $MANIFEST_ID --registry $REGISTRY --block-hashes hashes.txt
node tools/popper-verify.mjs report demo.cert.json --registry $REGISTRY --block-hash $BLOCK_HASH --manifest demo.manifest.json --manifest-id $MANIFEST_ID
```

`hashes.txt` holds one `number hash` pair per line, for example `35` followed by the block hash. For the demo certificate, `verify` prints:

```text
OK: authentic manifest, every listed certificate is there and PROVEN
  manifest     AUTHENTIC, id 0xd4a673fe1b6f2abcedc987fd2e888851e91eefcf97beed66e8224a128c2df032
  bond 10 at block 35: OK, certificate file #1
...
```

The manifest itself is `AUTHENTIC` (the id matches yours) or `MISMATCH` (another manifest than you expected). The library also has `UNTRUSTED` (no id to compare with) and `INVALID` (not a manifest); the command insists on an id and prints an error for a file that is not a manifest. Each listed entry is `OK`, `MISSING_FILE` (ask for the file), `SWAPPED_FILE` (another certificate in its place, do not accept), `EXTRA_FILE` (you supplied one that is not listed), `UNPARSABLE_FILE` (you supplied a file that is not a certificate at all, so it matches no entry), `NOT_PROVEN` (the file is there but does not verify) or `ENTRY_MISMATCH` (the entry describes the file wrongly). In the report this shows as `LISTED`, `NOT_LISTED` or `NOT_AUTHENTIC`. The last two fail the report.

### Verifier labels

`--tiers <file>` lets a tiers file name verifiers this client does not know. Treat it as a label from whoever wrote the file:

```sh
node tools/popper-verify.mjs report demo.cert.json --registry $REGISTRY --block-hash $BLOCK_HASH --tiers client/tiers.json
```

## Making a certificate

If you are the one producing it. `export` reads one bond at one block over `eth_chainId`, `eth_getBlockByNumber`, `eth_getBlockByHash`, `eth_call` and `eth_getProof`, checks every proof, and writes the file. It never overwrites:

```sh
node tools/popper-cert.mjs export 10 --registry $REGISTRY --rpc $RPC --rpc2 $RPC2 --chain 31337 --out bond10.cert.json
```

Sample output (from the local chain, one endpoint):

```text
certificate id     0xbd3a64b70b4227473bec39df473207764394bf309ff6b4386396c2a9a8cca5ab
block              30 0x26daa3c5984ba4847f5e0644d8789809adacf5e3c7c02a87eb89d0b4d2cde862 (one endpoint, not cross-checked)
registry codehash  0x79fe7e56a0dd5f306938fda18360c3465ba37dbe00d4cbec292f562fdf89305d
Readers must get the block hash and the registry address from their own source, not from you or this file.
```

By default it certifies 5 blocks below the head. That distance is not finality. `--block <number|hash>` picks another one. Old blocks need an archive node: many ordinary nodes only keep proofs for recent state.

## Every verdict and failure

### Verdict status

| Status | Meaning | What to do |
|---|---|---|
| `PROVEN` | Proofs hold under your block hash and for your registry address. | Read sections 2 to 4. It is about one block. |
| `UNKNOWN_REGISTRY` | Proofs hold, but no registry address was given. You get this from `popper-cert verify` without `--registry`, or from the library. | Pass `--registry` from your own source. |
| `UNANCHORED` | The file only agrees with itself. No trusted block hash, which is also all `inspect` can say. | Pass `--block-hash`, an anchor, or `--rpc`. |
| `INVALID` | Something does not hold. | Do not rely on the file. Read the code and class. With class `TOOL_ERROR` the text output says `NOT CHECKED` instead: the input could not be read and nothing is known about the certificate. |
| `ERROR` | Only `popper-cert verify --json`: it could not give a verdict (unreadable or unparsable file, RPC failure). | Not a pass. Fix the input or the node. |

A `popper-verify report` whose evidence fails also has status `INVALID`, while `authenticity.status` still shows the result of the proof alone.

### Failure classes

Every failure in the report has a class and a code. `popper-cert` prints the code only, and two codes differ: it says `SCHEMA` for another or newer format where the report says `FORMAT` or `UNSUPPORTED_VERSION`, and `BLOCK_HASH` where the report says `HEADER_HASH`. So a `BLOCK_HASH` from `popper-cert` can also mean a damaged file: read the message, or run the report.

| Class | Codes | What to do |
|---|---|---|
| `MALFORMED` | `INPUT`, `CANONICAL`, `SIZE`, `SCHEMA`, `BYTES`, `FORMAT` | The file is not a readable certificate. Ask for the file as exported, unedited. |
| `UNSUPPORTED_VERSION` | `UNSUPPORTED_VERSION` | A newer format. Update your checkout. Do not guess. |
| `PROOF_INVALID` | `HEADER`, `HEADER_HASH`, `ACCOUNT`, `SLOT`, `RLP_*`, `MPT_*` | The file does not hang together: damaged or forged. Reject it. |
| `ANCHOR_MISMATCH` | `BLOCK_HASH` | Consistent, but not the block you trust. Check the block number and your hash. If they are right, the file is from another chain or a fork. |
| `IDENTITY_MISMATCH` | `CHAIN`, `REGISTRY`, `REGISTRY_CODE` | Another chain id or registry than you expect, or other registry code. Do not accept it as being about yours. |
| `STATE_IMPOSSIBLE` | `BOND` | The storage holds no valid bond: either a bond that does not exist at that block, or data a real registry cannot hold, so the contract is not a PopperRegistry. Reject it. |
| `EVIDENCE_INVALID` | `EVIDENCE_FILE`, `EVIDENCE_FORMAT`, `EVIDENCE_ANCHOR`, `EVIDENCE_OTHER_CERTIFICATE` | An extra file could not be used. It says nothing about the certificate. Remake that file. |
| `EVIDENCE_CONTRADICTS` | `CURRENT_IMPOSSIBLE`, `MANIFEST_NOT_AUTHENTIC`, `MANIFEST_NOT_LISTED` | Good evidence speaks against the report. Find out why before using it. |
| `TOOL_ERROR` | `OPTIONS`, `INTERNAL`, `RPC`, `FILE`, `ERROR` | A problem with the tool or its inputs, for example a file it cannot read. Nothing is known about the certificate. |

Evidence that could not be used shows as `UNUSABLE`. Evidence given with a certificate that is not proven shows as `NOT_EVALUATED` (`NOT EVALUATED` in the text output).

### Exit codes

| Command | 0 | 1 | 2 |
|---|---|---|---|
| `popper-verify inspect` | self-consistent (nothing is anchored) | invalid or unreadable | usage |
| `popper-verify report` | `PROVEN` and no evidence fails it. A current state of `CHANGED`, `CLOSED` or `UNKNOWN` still exits 0 | anything else | usage |
| `popper-cert verify` | `PROVEN`, whatever the bond's state | not proven, invalid or runtime error | usage |
| `popper-cert export`, `id` | done | runtime, RPC or invalid file | usage |
| `popper-anchor`, `popper-cert-manifest` | ok | not proven, invalid or runtime error | usage |
| `popper-verify-current` | `SAME_STATE` | any other status or an error | usage |

Check the status text, not only the exit code. An exit 0 from `popper-cert verify` on a FALSIFIED bond means the file is proven, not that the bond is in good shape.

## Limits

- **The chain id is declared, not proven.** A block header does not name its chain. The chain is wherever your block hash came from. `--chain` only compares the declaration.
- **Matching registry code does not make an address the canonical deployment.** Only your own registry address does.
- **No finality statement.** No tool here says whether the block is final.
- **Nothing after the certified block.** Question 3 is a separate check that trusts a node.
- **Not proven by the file:** the value of the vault shares, the text of the claim (only its hash), and whether the claim is true.
- **Old blocks need an archive node** to export a certificate from.
- **Header shapes.** Only block headers with 15, 16, 17, 20 or 21 fields are understood. Another chain or a later fork with a different header is refused, not guessed at.
- A bond nobody has falsified may simply be one nobody has tried, or one that cannot be falsified. See [the trust model](trust-model.md).

## For integrators

**In the browser.** Point your readers at [the certificate page](#in-the-browser) of a copy you host, and tell them where to get the registry address and block hash, not what they are. To build your own page instead, the verifier modules under `client/js` are plain ES modules that run in a browser.

**From the SDK.** `sdk/index.mjs` re-exports `certificate` (parse and verify). It also re-exports the report, anchor, manifest, comparison and code-check modules as `certReport`, `blockAnchor`, `certManifest`, `certCompare` and `codeCheck`. See [the SDK notes](../../sdk/README.md). The example script:

```sh
node examples/verify-certificate.mjs --cert demo.cert.json --trusted-block-hash $BLOCK_HASH --registry $REGISTRY
```

It exits 0 for `PROVEN`, 1 for anything else, 2 for usage. Note that it takes `--trusted-block-hash`, not `--block-hash`.

A second example builds the four-part report through the SDK, with the registry code as optional evidence, and uses no network:

```sh
node examples/verify-with-report.mjs --cert demo.cert.json --trusted-block-hash $BLOCK_HASH --registry $REGISTRY
```

**Your own verifier.** [certificate-format.md](../reference/certificate-format.md) is written so you can build one from that page alone. [The Python verifier](#a-second-verifier-in-python) was built that way and its README says how it is compared with the JavaScript one.

**The report format.** [verification-report.schema.json](../schemas/verification-report.schema.json), checked with `client/js/json-schema.js`. See [the schema notes](../schemas/README.md). A usage error prints `{"ok":false,"error":...}` instead of a report, and that object does not match.
