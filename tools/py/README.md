# popper_cert_verify.py

A second verifier for the portable bond certificate, in one Python file. It was written from the
[format specification](../../docs/reference/certificate-format.md), not from the JavaScript verifier, and shares no code with
it. Keccak-256, RLP and the Merkle Patricia walk are all in the file. If the two ever disagree about a certificate, at least one
of them or the specification is wrong, and that is worth a bug report.

Unaudited. In no audit wave: needs an owner decision before real use.

## When to use it

Use it when you do not want to rest on one implementation, or when you have Python and no Node. It answers the offline question
only: it takes no anchor, no current state, no manifest and no registry code, so for those use `tools/popper-verify.mjs` (the
[certificate guide](../../docs/guides/certificate-verification.md) walks through both). What the two share is the specification,
so agreement between them does not rule out a mistake in it, and it is not an audit.

## Run it

Python 3.8 or newer, standard library only, nothing to install. It opens no network connection and writes no file.

```sh
python3 -I tools/py/popper_cert_verify.py verify bond-10.json \
  --registry 0x5fbdb2315678afecb367f032d93f642f64180aa3 \
  --block-hash 0x5d8b5ff26264b5c52167e74bf6a65210565cd23d44ecd648c0139d212cddf007
```

`-` instead of a file name reads standard input. `-I` is optional. It keeps Python from loading modules that happen to lie next
to the script.

| Option | Meaning |
|---|---|
| `--block-hash` | the block hash you trust. Without it the answer is `UNANCHORED` at best |
| `--registry` | the registry address you expect. Without it the answer is `UNKNOWN_REGISTRY` at best |
| `--registry-codehash` | extra check of the registry's code hash. Never enough alone |
| `--chain` | the chain id the file must declare, decimal or 0x hex. A block header does not name its chain, so this only catches mix-ups |
| `--json` | one line of JSON. Every number is a decimal string |

Get the block hash and the address from anywhere but the file and whoever sent it. Anyone can invent a chain and prove whatever
they like on it.

Exit codes: 0 for `PROVEN`, 1 for every other answer and for a file that cannot be read, 2 for wrong usage or a malformed option
value. A malformed certificate file is INVALID and exits 1.
`--help` works only on its own, so 0 from a call with a file always means `PROVEN`.

## What it shows and what it does not

Each answer has four separate statements:

1. **Authenticity of the file.** The proofs lead to the block hash you gave, and the registry is at the address you gave.
2. **State at that block.** The registry had stored the bond like this at the end of that block.
3. **Current state.** Not checked. The bond may have been challenged, falsified or withdrawn since.
4. **Truth of the claim.** Never proven. A certificate never shows that the claim behind a bond is true. An open bond was not
   falsified so far, and that is all.

Section 9 of the specification has the full list, finality and the quality of the verifier and the vault included.

## How it was tested

`node --test tools/popper-verify-py.test.mjs` feeds the same certificates to this script and to the JavaScript verifier. Status
and failure code have to be the same (the code may differ only where the specification leaves it open, such as bad UTF-8), and for
a file that passes also every value:

- the committed fixture with all 81 combinations of missing, right and wrong reader inputs
- 80 generated certificates: 15, 16, 17, 20 and 21 header fields, all four bond states, short and long `claimParams`, with and
  without the vault
- a flipped byte in every proof node of 6 certificates and in 4 nodes of each of the other 75
- edits of whole files, of every member, and of the text (duplicates, escapes, truncation, nesting, size, bad UTF-8)
- headers, account records, trie nodes and bonds that are malformed but sit behind correct hashes, most of them with the answer
  the specification asks for written down by hand
- 1000 trie proofs from a generator with a fixed seed, each with two declared values

Keccak-256 is checked against known vectors and against the JavaScript one. The test skips if there is no `python3` on the
path, and fails instead with `CI_REQUIRE_PYTHON=1`.

What that does not cover: the two verifiers were built from the same page by the same project, so a mistake in the specification
can sit in both. The chains in the corpus come from a trie builder in this repository, and only the fixture was made by a real
(development) node.

## Speed

Measured on a 4-core Linux machine, start of the interpreter included, with Python 3.8, 3.11, 3.12 and 3.13:

- the committed fixture, 45 kB: 0.1 to 0.2 seconds
- a generated certificate with 2048 bytes of `claimParams`, 267 kB: 0.6 seconds (3.13)

Nearly all of it is Keccak-256 in plain Python, about 0.2 ms for every 136 bytes. Hashing 4 MiB, the largest text that is
accepted, takes about 6 seconds, so a file made to be slow costs some seconds and not minutes.
