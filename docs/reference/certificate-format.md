# Certificate format: popper-certificate/v1

This is the byte-level specification of the portable bond certificate. It is written so that you can build a verifier from
this page alone, in any language, with nothing but a Keccak-256 function and big integers.

A certificate is a JSON file. It carries everything needed to check, offline, what one PopperRegistry contract had stored
about one bond at the end of one block. It is a set of Merkle proofs, not a signature: nobody vouches for it, and you do not
need to trust its author.

It proves chain state. It does not prove the claim behind the bond, and no certificate ever can. Section 9 lists what a
passing certificate leaves open. Nothing here has had an audit. `certificate.js` and the other files under `client/` are in the
scope of a planned audit wave that has not happened. The Python verifier below and `popper-verify.mjs` are in no audit wave, so
using them for real decisions needs an owner decision first.

The words MUST, MUST NOT and MAY are normative. The reference implementation is
[certificate.js](../../client/js/certificate.js), with [mpt.js](../../client/js/mpt.js), [rlp.js](../../client/js/rlp.js) and
the generated [storage-layout.js](../../client/js/storage-layout.js).
[docs-certificate-format.test.js](../../client/test/docs-certificate-format.test.js) checks this page against them.

[popper_cert_verify.py](../../tools/py/popper_cert_verify.py) is a second verifier in Python that was written from this page and
shares no code with the first. [popper-verify-py.test.mjs](../../tools/popper-verify-py.test.mjs) feeds both the same good and
hostile files and requires the same answers. Use it when you do not want to rest on one implementation. What the two share is
this page, so a mistake in the specification would sit in both, and their agreement is not an audit.
[Its README](../../tools/py/README.md) says how to run it.

## 1. Conventions

- `keccak256` is the original Keccak-256 used by the EVM (padding byte 0x01). It is not NIST SHA3-256. The hash of the empty
  string is `0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470`; if you get `0xa7ffc6f8...` you have SHA3-256.
- `a ++ b` is byte concatenation. `be32(x)` is the integer x as exactly 32 bytes, big-endian.
- A word is a 32-byte storage value, read as one big-endian 256-bit unsigned integer.
- An offset inside a word counts bytes from the least significant end. Offset 0 is the last byte of the hex text.
- A nibble is half a byte. A byte string is split into nibbles with the high half of each byte first.
- Slot arithmetic is modulo 2^256.
- Pattern matches always cover the whole string. Beware of regex engines where `$` also matches before a final newline.

Limits used below:

| Limit | Value | Unit |
|---|---|---|
| certificate text | 4194304 | characters |
| block header | 16384 | bytes |
| trie node | 1024 | bytes |
| nodes in one proof | 65 | nodes |
| claimParams | 2048 | bytes |
| storageProof entries | 77 | entries (1 + 12 + 2048 / 32) |

## 2. The file

### 2.1 Encoding and canonical JSON

The file is one JSON value (RFC 8259) in UTF-8 without a byte order mark. An acceptable file contains only ASCII, so
characters and bytes are the same count. Text longer than the limit MUST be refused before it is parsed (`SIZE`). A reader MAY
apply the limit to the bytes or to the decoded characters. The two differ only for a file that is refused either way.

The canonical text of a value is defined like this:

- Only objects, arrays and strings exist. Numbers, booleans and `null` are refused anywhere in the file.
- A string, member names included, may hold only the bytes 0x21 to 0x7e without 0x22 (quote) and 0x5c (backslash). So no
  spaces, no escapes, no non-ASCII. It is written as quote, content, quote.
- An array is `[`, the canonical elements in their order joined by `,`, then `]`.
- An object is `{`, the members joined by `,`, then `}`. A member is the canonical name, `:`, the canonical value. Members are
  sorted by name in ascending byte order.
- There is no whitespace and no final newline.
- The outermost value has depth 0, and each array or object adds one for what is inside it. Any value at depth 9 or more is
  refused.

A file on disk may differ from the canonical text in one way only: extra space, tab, line feed and carriage return characters
between tokens. The exact acceptance rule:

1. Parse the text as strict RFC 8259 JSON. If that fails, the code is `INPUT`. Some parsers also take `NaN` and `Infinity`,
   which are not JSON, and some abort with a stack error on deep nesting. Both MUST end in a refusal, not in a crash.
   A parser that gives up on deep nesting MAY report `CANONICAL`, which is what a file nested that deep gets in step 2 if it is
   JSON at all.
2. Build the canonical text of the parsed value. If the value has none, the code is `CANONICAL`.
3. Delete every 0x20, 0x09, 0x0a and 0x0d byte from the file text. The rest MUST equal the canonical text byte for byte,
   otherwise the code is `CANONICAL`.

Step 3 is what refuses duplicate member names, unsorted members and escape sequences. Do not skip it because your JSON
library "handles" duplicates: most of them silently keep one. Invalid UTF-8 is always refused; whether that shows up as
`INPUT` or `CANONICAL` depends on the decoder.

### 2.2 Certificate id

`certificateId = keccak256(canonical text)`, over the ASCII bytes of the canonical text from section 2.1, written as
0x and 64 lower-case hex digits. The exporter writes exactly the canonical text, with no final newline, so for an exported file
the id is also the Keccak-256 of the file itself. If somebody pretty-printed the file, hash the canonical text, not the file.

The id covers every member, the optional vault part included. The same bond at the same block with and without `vaultProof`
gives two different ids, and both can be valid. The id identifies contents. It says nothing about whether they are true.
Whether an answer of `INVALID` still names the id is up to the verifier.

### 2.3 Members

Types:

- `hexN`: a string, `0x` then exactly 2N digits from `0-9a-f`. Upper case is refused.
- `hex<=N`: a string, `0x` then an even number of digits from `0-9a-f`, at most 2N of them. `0x` alone fits this type.
- `uintN`: a decimal string that is `0`, or a digit 1 to 9 followed by at most 77 more digits, with a value below 2^N. No
  sign, no leading zero, no hex.
- `nodes`: an array of 0 to 65 strings, each `hex<=1024`. Every string is one RLP-encoded trie node, root first.

`[i]` stands for every element of the array.

| Member | Type | Required | Meaning |
|---|---|---|---|
| `format` | string | yes | exactly `popper-certificate/v1` |
| `chainId` | uint64 | yes | chain id the author declares. Never proven, see section 9 |
| `registry` | hex20 | yes | address of the registry contract |
| `bondId` | uint256 | yes | id of the bond |
| `block` | object | yes | the block the state belongs to |
| `block.number` | uint64 | yes | copy of the header field |
| `block.timestamp` | uint64 | yes | copy of the header field, unix seconds |
| `block.hash` | hex32 | yes | block hash |
| `block.headerRlp` | hex<=16384 | yes | RLP encoding of the block header |
| `registryProof` | object | yes | account and storage proofs of the registry |
| `registryProof.accountProof` | nodes | yes | proof of the registry account under the state root |
| `registryProof.codeHash` | hex32 | yes | copy of the proven code hash |
| `registryProof.storageHash` | hex32 | yes | copy of the proven storage root |
| `registryProof.storageProof` | array | yes | 0 to 77 objects, one per slot, in the order of section 5.2 |
| `registryProof.storageProof[i].key` | hex32 | yes | storage slot number, not hashed |
| `registryProof.storageProof[i].value` | hex32 | yes | word at that slot, zero if the slot is absent |
| `registryProof.storageProof[i].proof` | nodes | yes | proof under the storage root |
| `verifierProof` | object | yes | account proof of the bond's verifier contract |
| `verifierProof.address` | hex20 | yes | address of the verifier |
| `verifierProof.codeHash` | hex32 | yes | copy of the proven code hash, all zero if the account is absent |
| `verifierProof.accountProof` | nodes | yes | proof under the state root |
| `vaultProof` | object | no | account proof of the bond's vault contract |
| `vaultProof.address` | hex20 | yes | address of the vault |
| `vaultProof.codeHash` | hex32 | yes | copy of the proven code hash, all zero if the account is absent |
| `vaultProof.accountProof` | nodes | yes | proof under the state root |

"Required" for the three `vaultProof.` members means required when `vaultProof` is there. Leaving `vaultProof` out is fine;
setting it to `null` is not.

Every object MUST have exactly the members listed for it. A missing member, an unknown member, a wrong type or a value out of
bounds is `SCHEMA`. That includes an unknown `format`: a reader of v1 MUST NOT guess at another version.

## 3. Inputs the reader brings, and the verdict

### 3.1 Inputs

| Input | Form | Needed for `PROVEN` |
|---|---|---|
| trusted block hash | 32 bytes | yes |
| expected registry address | 20 bytes | yes |
| expected registry code hash | 32 bytes | no, extra check |
| expected chain id | positive integer | no, extra check |

These MUST come from somewhere other than the certificate and whoever gave it to you. The file can never supply them:

- **Trusted block hash.** Anyone can invent a chain, put any state in it and compute a perfectly consistent header and set of
  proofs. The only thing that ties the file to a real chain is a hash you got from your own node, or from several explorers
  that have no reason to lie together.
- **Expected registry address.** Anyone can deploy a look-alike contract on the real chain and prove its storage just as well.
  Only the address you expect tells the two apart.
- **Expected code hash.** This never replaces the address. Constructor code can write any storage and then return the genuine
  runtime code, so a matching code hash at an unknown address proves nothing about how the storage came to be.

An input that is given but malformed MUST stop the check with an error (`OPTIONS`). It MUST NOT be treated as "not given",
since that would silently weaken the check. Hex inputs may use either case of digits; compare them in lower case. A reader MAY
refuse a mixed-case address whose EIP-55 checksum is wrong, as another malformed input. The file only has room for chain ids below
2^64, so a reader MAY refuse a larger expected chain id as malformed too, or let it end in `CHAIN`.

### 3.2 Status

| Status | When |
|---|---|
| `PROVEN` | every check passed, and both a trusted block hash and an expected registry address were given and matched |
| `UNKNOWN_REGISTRY` | every check passed under the trusted block hash, but no expected registry address was given (with or without a matching code hash) |
| `UNANCHORED` | every check passed, but no trusted block hash was given. The file agrees with itself, which says nothing about a real chain. This wins over a missing registry address |
| `INVALID` | at least one check failed, or an input that was given does not match the file |

Only `PROVEN` counts as verified. For `UNKNOWN_REGISTRY` and `UNANCHORED` a reader MAY show the decoded contents, but MUST
label them as claimed and not as proven. For `INVALID` it MUST NOT show any contents as chain state.

The status is about the proofs, not about the bond. A certificate of a falsified bond is `PROVEN` too.

### 3.3 What a report says

One word invites a reader to take it for more than it is. So a report for people MUST keep these four statements apart, and
MUST make the last two whenever it shows contents, proven or claimed. For `INVALID` it MAY give only the failure:

1. **Authenticity of the file.** Do the proofs lead to the block hash the reader trusts, and is the registry at the address the
   reader expects? Yes only for `PROVEN`.
2. **State at that block.** What the registry had stored about the bond at the end of that block. Proven only for `PROVEN`,
   otherwise claimed (section 3.2), and not shown at all for `INVALID`.
3. **Current state.** Not checked. Nothing in the file can say what happened after that block.
4. **Truth of the claim.** Never proven, whatever the status and the state of the bond (section 9).

## 4. RLP rules

The block header, the trie nodes, the account record and every stored value are RLP. An item is a byte string or a list of
items. Decode exactly one item that fills the input completely, reading the first byte `b`:

| First byte | Item | Payload |
|---|---|---|
| 0x00 to 0x7f | byte string | the byte `b` itself, one byte long |
| 0x80 to 0xb7 | byte string | the next `b - 0x80` bytes |
| 0xb8 to 0xbf | byte string | the next `b - 0xb7` bytes are the payload length, big-endian, then the payload |
| 0xc0 to 0xf7 | list | the next `b - 0xc0` bytes are the encoded items, back to back |
| 0xf8 to 0xff | list | the next `b - 0xf7` bytes are the payload length, big-endian, then the encoded items |

A verifier MUST refuse every non-canonical form, so that one value has one encoding:

- a one-byte string below 0x80 written with a prefix (0x81 then that byte): `RLP_NONCANONICAL`
- a long form whose length has a leading zero byte, or whose length is below 56: `RLP_NONCANONICAL`
- a length field of more than 4 bytes: `RLP_SIZE`
- empty input, or a length field or payload that runs past the end of the input or of the enclosing list: `RLP_TRUNCATED`
- bytes left over after the outermost item: `RLP_TRAILING`

Limits: a trie node is at most 1024 bytes. A trie node, an account record and a stored value may have at most 16 lists nested
in each other (`RLP_DEPTH`), counting the outermost. A header is at most 16384 bytes, may not contain a list inside its outer
list (`RLP_DEPTH`), and has at most 64 items counting the outer list itself (`RLP_ITEMS`).

An RLP integer is a byte string holding the big-endian value with no leading zero byte. Zero is the empty string. So the byte
string `00` is not an integer. A list, a leading zero byte or more bytes than allowed is `RLP_INTEGER`.

## 5. Verification algorithm

Do the steps in this order. The first failure ends the check with status `INVALID` and the code shown. The order decides
only which code you report for a file with several faults, never whether it passes.

### 5.1 Steps

1. **Read.** Apply section 2.1 (`SIZE`, `INPUT`, `CANONICAL`) and compute the certificate id.
2. **Schema.** Apply section 2.3 (`SCHEMA`).
3. **Compare inputs.** For each input that was given, in this order: `block.hash` equals the trusted block hash, else
   `BLOCK_HASH`; `chainId` equals the expected chain id, else `CHAIN`; `registry` equals the expected address, else
   `REGISTRY`; `registryProof.codeHash` equals the expected code hash, else `REGISTRY`.
4. **Header hash.** `keccak256(headerRlp)` equals `block.hash`, else `BLOCK_HASH`.
5. **Header fields.** Decode `headerRlp` by section 5.3. Its `number` and `timestamp` equal `block.number` and
   `block.timestamp`, else `HEADER`. Take `stateRoot` from it.
6. **Registry account.** Verify `registryProof.accountProof` by section 5.4 for the address `registry`. An absent account is
   `ACCOUNT`. The proven code hash equals `registryProof.codeHash` and the proven storage root equals
   `registryProof.storageHash`, else `ACCOUNT`.
7. **Fixed slots.** `storageProof` has at least 13 entries and the first 13 keys are the ones from section 5.2, in order, else
   `SLOT`.
8. **Storage proofs.** For every entry in the list, in order, verify `proof` by section 5.5 under the proven storage root for
   the slot `key`. The proven word equals `value`, else `SLOT`.
9. **claimParams slots.** Read the length of `claimParams` from entry 12 by section 6.2 (`BOND` if impossible). The whole
   list of keys is exactly the list from section 5.2 for that length: nothing missing, extra or out of order, else `SLOT`.
10. **Existence.** `bondId` is not 0 and not greater than `bondCount` (the word of entry 0), else `BOND`.
11. **Decode the bond** by section 6. Dirty unused bits, dirty padding and a state other than 1 to 4 are `BOND`.
12. **Verifier.** `verifierProof.address` equals the decoded `verifier`, else `ACCOUNT`. Verify its `accountProof` by section
    5.4. The proven code hash equals `verifierProof.codeHash`, else `ACCOUNT`.
13. **Vault.** If `vaultProof` is present, do the same with the decoded `vault`. If it is absent, report the vault's code hash
    as not included.
14. **Survival.** Compute `survivalCapitalSeconds` by section 7.2 (`BOND` if impossible).
15. **Status.** Assign it by section 3.2.

In steps 6, 12 and 13 any error from sections 4 and 5.6 is reported with its own `RLP_` or `MPT_` code. The same goes for
step 8.

In step 12 the live code hash may well differ from the decoded `verifierCodehash`, which was pinned when the bond was made.
That is not a failure. It is a finding you must report: the registry refuses commits and reveals while the hashes differ, so
the bond cannot be falsified in that state. The same is true for an absent verifier account, whose code hash counts as 32
zero bytes, like the EVM's `EXTCODEHASH`. An account that exists without code has the code hash `keccak256("")` from section
1.

### 5.2 Slots

State variables of the registry:

| Variable | Slot |
|---|---|
| `bondCount` | 0 |
| `_bonds` | 1 |

`_bonds` is `mapping(uint256 => Bond)`. The struct of one bond starts at

    base = keccak256(be32(bondId) ++ be32(1))

read as an integer: the 64 bytes hashed are the key first, then the slot of the mapping. The struct takes 12 words, at
`base + 0` to `base + 11`.

`claimParams` is a Solidity `bytes`. Its head word is at `base + 11`. If it is 32 bytes or longer, the data is stored from

    data = keccak256(be32(base + 11))

in `ceil(length / 32)` words at `data + 0`, `data + 1` and so on.

`storageProof` lists these slots in exactly this order:

| Entry | Slot |
|---|---|
| 0 | 0 (`bondCount`) |
| 1 to 12 | `base + 0` to `base + 11` |
| 13 onwards | `data + 0`, `data + 1`, ... only when claimParams is 32 bytes or longer |

So a certificate has 13 entries for short claimParams and 13 + ceil(length / 32) otherwise, at most 77.

### 5.3 Block header

`headerRlp` is an RLP list of byte strings in the order below. Forks appended fields at the end, and only complete groups
exist. The list MUST have exactly 15, 16, 17, 20 or 21 items, else `HEADER`. Never guess at another shape.

| Index | Field | Form |
|---|---|---|
| 0 | `parentHash` | 32 bytes |
| 1 | `sha3Uncles` | 32 bytes |
| 2 | `miner` | 20 bytes |
| 3 | `stateRoot` | 32 bytes |
| 4 | `transactionsRoot` | 32 bytes |
| 5 | `receiptsRoot` | 32 bytes |
| 6 | `logsBloom` | 256 bytes |
| 7 | `difficulty` | integer, at most 32 bytes |
| 8 | `number` | integer, at most 8 bytes |
| 9 | `gasLimit` | integer, at most 8 bytes |
| 10 | `gasUsed` | integer, at most 8 bytes |
| 11 | `timestamp` | integer, at most 8 bytes |
| 12 | `extraData` | any bytes |
| 13 | `mixHash` | 32 bytes |
| 14 | `nonce` | 8 bytes |
| 15 | `baseFeePerGas` | integer, at most 32 bytes |
| 16 | `withdrawalsRoot` | 32 bytes |
| 17 | `blobGasUsed` | integer, at most 8 bytes |
| 18 | `excessBlobGas` | integer, at most 8 bytes |
| 19 | `parentBeaconBlockRoot` | 32 bytes |
| 20 | `requestsHash` | 32 bytes |

| Items | Fields added to the shape above it |
|---|---|
| 15 | none, the original header |
| 16 | `baseFeePerGas` (London) |
| 17 | `withdrawalsRoot` (Shanghai) |
| 20 | `blobGasUsed`, `excessBlobGas`, `parentBeaconBlockRoot` (Cancun) |
| 21 | `requestsHash` (Prague) |

A fixed-size field of the wrong size is `HEADER`. An integer field that breaks its form is `RLP_INTEGER`. A list in place of
any field is refused while decoding (`RLP_DEPTH`, section 4), and an RLP item that is not a list is `HEADER`. `nonce` is a
fixed 8-byte string here, not an integer. All fields are checked for shape, but only `stateRoot`, `number` and `timestamp`
are used. A chain whose header has another shape cannot be certified with v1.

### 5.4 Account proof

The trie key is `keccak256(address)`, the hash of the 20 raw address bytes. Run section 5.6 with `stateRoot` as the root.

- If the key is absent, the account does not exist at this block.
- Otherwise the value is RLP: a list of exactly 4 items, else `MPT_VALUE`.

| Item | Field | Form |
|---|---|---|
| 0 | nonce | integer, at most 8 bytes, else `RLP_INTEGER` |
| 1 | balance | integer, at most 32 bytes, else `RLP_INTEGER` |
| 2 | storage root | 32 bytes, else `MPT_VALUE` |
| 3 | code hash | 32 bytes, else `MPT_VALUE` |

Nonce and balance are checked for form and then ignored.

### 5.5 Storage proof

The trie key is `keccak256(be32(slot))`. Run section 5.6 with the registry's storage root as the root.

- If the key is absent, the word is zero. A proof of absence is a real proof: it has to end where the trie shows that nothing
  is there. An empty or shortened node list is not one, except for the empty trie.
- Otherwise the value is itself RLP: one integer of at most 32 bytes, else `RLP_INTEGER`. Note the double encoding: the leaf
  item is a byte string whose contents are decoded as RLP once more.
- Ethereum clients delete a slot that becomes zero. Some development nodes keep a leaf holding the RLP integer zero (0x80).
  The root commits to that too, so a verifier accepts it as zero.

### 5.6 Walking a trie proof

Input: a 32-byte root, a 32-byte key (64 nibbles), the list of raw nodes. Output: the value bytes, or "absent".

To **load** a hash: take the next unused node from the list. If there is none, `MPT_MISSING`. If its `keccak256` is not that
hash, `MPT_HASH`. Decode it by section 4 (`RLP_` codes).

To **finish** with an answer: every node in the list MUST have been used, else `MPT_EXTRA`.

A **child reference** is one item inside a node:

- an empty byte string: no child
- a 32-byte string: the hash of the child, to be loaded from the list
- a list: the child node itself, embedded because its encoding is shorter than 32 bytes. Its encoding MUST be shorter than 32
  bytes, else `MPT_NODE`. It is never listed again in the proof
- a byte string of any other length: `MPT_NODE`

A **path** is the first item of a 2-item node in hex-prefix form. It MUST be a non-empty byte string. Its first nibble is the
flag:

| Flag | Node | Path nibbles |
|---|---|---|
| 0 | extension | after the second nibble, which MUST be 0 |
| 1 | extension | after the flag |
| 2 | leaf | after the second nibble, which MUST be 0 |
| 3 | leaf | after the flag |

Any other flag, or a non-zero padding nibble, is `MPT_NODE`.

The walk:

1. If the root is the hash of the empty trie, `keccak256(0x80)` =
   `0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421`: the list may be empty, or hold the single node
   `0x80`. If it is not empty, load the root (`MPT_HASH` if the first node is something else). Finish with "absent".
2. Otherwise load the root. This is the current node. The key position is 0.
3. The current node MUST be a list of 17 or 2 items, else `MPT_NODE`.
4. **17 items, a branch.** Items 0 to 15 are child references, item 16 is a value. Check the form of all 16 references, not
   just the one you follow. Item 16 MUST be a byte string, else `MPT_NODE`. If the whole key is used up, finish with item 16,
   or "absent" if it is empty. Otherwise take the child at the current key nibble and move the key position on by one. No
   child: finish with "absent".
5. **2 items, a leaf.** Item 1 MUST be a non-empty byte string, else `MPT_NODE`. If the path equals the whole rest of the key,
   finish with item 1. Otherwise finish with "absent".
6. **2 items, an extension.** The path MUST NOT be empty and item 1 MUST be a child reference with a child, else `MPT_NODE`.
   If the rest of the key does not start with the path, finish with "absent". Otherwise move the key position on by the
   length of the path and take the child.
7. The child becomes the current node: use an embedded node as it is, load a hash. Go to step 3.

"Absent" is only ever reached at a node that really diverges from the key, and that node hashes up to the root. That is what
makes it a proof. Two things are deliberately not checked, because the root commits to them anyway: whether embedded
children off the path are well formed inside, and whether the trie is minimal (say, an extension followed by an extension).

## 6. The Bond struct

### 6.1 Layout

Word `w` is the storage word at `base + w`, which is entry `w + 1` of `storageProof`. A member of `n` bytes at offset `o` is
`(word >> (8 * o)) & (2^(8 * n) - 1)`.

| Word | Offset | Bytes | Member | Kind |
|---|---|---|---|---|
| 0 | 0 | 20 | `claimant` | address |
| 0 | 20 | 1 | `state` | enum |
| 0 | 21 | 5 | `createdAt` | uint |
| 0 | 26 | 5 | `unbondReadyAt` | uint |
| 1 | 0 | 5 | `unbondingPeriod` | uint |
| 1 | 5 | 5 | `holdUntil` | uint |
| 1 | 10 | 5 | `challengeDeadline` | uint |
| 1 | 15 | 5 | `scdCheckpoint` | uint |
| 1 | 20 | 5 | `closedAt` | uint |
| 1 | 25 | 5 | `lastSkimAt` | uint |
| 1 | 30 | 2 | `trancheBps` | uint |
| 2 | 0 | 20 | `vault` | address |
| 3 | 0 | 20 | `verifier` | address |
| 4 | 0 | 20 | `asset` | address |
| 4 | 20 | 12 | `commitDepositWei` | uint |
| 5 | 0 | 32 | `verifierCodehash` | bytes32 |
| 6 | 0 | 32 | `specHash` | bytes32 |
| 7 | 0 | 32 | `shares` | uint |
| 8 | 0 | 32 | `principalAssets` | uint |
| 9 | 0 | 32 | `baselineAssets` | uint |
| 10 | 0 | 32 | `scdAccum` | uint |
| 11 | 0 | 32 | `claimParams` | bytes |

An address or bytes32 is written as its big-endian bytes in hex. Bits that no member covers MUST be zero, else `BOND`: the
top byte of word 0, and the top 12 bytes of words 2 and 3. A real registry never sets them.

### 6.2 claimParams

Let `head` be word 11.

- **Lowest bit 0, the short form.** The length is the lowest byte divided by 2 and MUST be at most 31. The data is the first
  `length` bytes of the word from the most significant end. The bytes after it, up to and including the 31st byte of the word,
  MUST be zero. There are no data words.
- **Lowest bit 1, the long form.** The length is `head >> 1`, taken over the whole word, and MUST be from 32 to 2048. The data
  is the first `length` bytes of the data words `data + 0`, `data + 1`, ... put together in order. The bytes left over in the
  last data word MUST be zero.

Any violation is `BOND`. What the bytes mean depends on the verifier contract and is outside this format.

### 6.3 Members and units

| Member | Unit | Meaning |
|---|---|---|
| `claimant` | address | who made the bond and gets the stake back after settlement |
| `state` | enum | see below |
| `createdAt` | unix seconds | when the bond was made |
| `unbondReadyAt` | unix seconds | when the unbonding period ends, 0 if unbonding never started |
| `unbondingPeriod` | seconds | notice period fixed at creation |
| `holdUntil` | unix seconds | settlement is held up to and including this time because of a commit, 0 if never set |
| `challengeDeadline` | unix seconds | latest reveal deadline of any commit so far, 0 if there was none |
| `scdCheckpoint` | unix seconds | when `scdAccum` was last brought up to date |
| `closedAt` | unix seconds | when the bond was falsified or withdrawn, 0 while open |
| `lastSkimAt` | unix seconds | when a yield fee was last charged, or creation |
| `trancheBps` | basis points | part of the shares that is burned if the bond is falsified, 10000 = 100% |
| `vault` | address | ERC-4626 vault that holds the stake |
| `verifier` | address | contract that decides whether a proof falsifies the claim |
| `asset` | address | underlying token of the vault, pinned at creation |
| `commitDepositWei` | wei | exact native deposit a hunter posts with a commit |
| `verifierCodehash` | hash | code hash of the verifier when the bond was made |
| `specHash` | hash | hash of the human-readable claim text, not checked by the registry |
| `shares` | vault share base units | vault shares held for this bond, 0 once closed |
| `principalAssets` | underlying asset base units | sum of the deposits, each at its value when deposited |
| `baselineAssets` | underlying asset base units | high-water mark for the yield fee |
| `scdAccum` | underlying asset base units x seconds | survival capital-seconds up to `scdCheckpoint` |
| `claimParams` | bytes | parameters for the verifier |

`shares` counts vault shares, `principalAssets` counts the underlying asset. Never add or compare them. The token decimals
are not in the file, so show base units unless you know the decimals from elsewhere. `principalAssets` keeps its last value
after the bond closes, so a closed bond with a principal has nothing at stake.

| Value | State | Meaning |
|---|---|---|
| 0 | `NONE` | no such bond. Refused with `BOND` |
| 1 | `ACTIVE` | open and accruing survival time |
| 2 | `UNBONDING` | the claimant asked to leave, the stake can still be slashed |
| 3 | `FALSIFIED` | the verifier contract accepted a falsifying proof, terminal |
| 4 | `WITHDRAWN` | settled back to the claimant without having been falsified, terminal |

Any value above 4 is refused with `BOND`.

## 7. Derived values

A reader that reports these values MUST compute them like this. `t` is the header timestamp.

### 7.1 Protocol state

| Value | Rule |
|---|---|
| `challengePending` | state is ACTIVE or UNBONDING, and `t <= challengeDeadline` |
| `settlementHeld` | state is UNBONDING, and `t <= holdUntil` |
| `settleable` | state is UNBONDING, `t > unbondReadyAt` and `t > holdUntil` |
| `verifierCodeUnchanged` | the verifier's proven code hash equals `verifierCodehash` |

`challengePending` only means that somebody posted a commit whose reveal deadline had not passed. It can stay true after that
commit was resolved, and it says nothing about whether a valid proof exists.

### 7.2 Survival capital-seconds

If the state is ACTIVE, the value is `scdAccum + principalAssets * (t - scdCheckpoint)`. A checkpoint later than `t`, or a
result of 2^256 or more, is `BOND`. In every other state the value is `scdAccum`. The unit is underlying asset base units x
seconds. Values of bonds on different assets cannot be compared.

## 8. Failure codes

A verdict of `INVALID` carries one code. Prefixes: `RLP_` for section 4, `MPT_` for section 5.6 and the account record.

| Code | Status | Raised when |
|---|---|---|
| `INPUT` | `INVALID` | the text is not JSON |
| `CANONICAL` | `INVALID` | JSON, but not canonical: numbers, null, booleans, duplicate or unsorted names, escapes, odd characters, too deep |
| `SIZE` | `INVALID` | the text is longer than the limit |
| `SCHEMA` | `INVALID` | missing or unknown member, wrong type or bounds, other format version |
| `BLOCK_HASH` | `INVALID` | `block.hash` is not the trusted hash, or the header does not hash to `block.hash` |
| `CHAIN` | `INVALID` | declared chain id is not the expected one |
| `REGISTRY` | `INVALID` | registry address or code hash is not the expected one |
| `HEADER` | `INVALID` | unknown header shape, wrong field size, or number or timestamp differ |
| `ACCOUNT` | `INVALID` | registry account absent, a declared code hash or storage root differs from the proven one, or a proof is for another address than the bond's verifier or vault |
| `SLOT` | `INVALID` | slot list is not exactly the expected one, or a declared value differs from the proven one |
| `BOND` | `INVALID` | bond does not exist, or its words are something the registry never writes |
| `RLP_SIZE` | `INVALID` | length field of more than 4 bytes, or input over the limit |
| `RLP_DEPTH` | `INVALID` | lists nested too deep |
| `RLP_ITEMS` | `INVALID` | too many items |
| `RLP_TRUNCATED` | `INVALID` | input empty, or a length runs past the end |
| `RLP_TRAILING` | `INVALID` | bytes after the item |
| `RLP_NONCANONICAL` | `INVALID` | value not in its shortest form |
| `RLP_INTEGER` | `INVALID` | leading zero byte, too wide, or a list where an integer is expected |
| `MPT_HASH` | `INVALID` | a node does not match the hash that refers to it |
| `MPT_MISSING` | `INVALID` | the list ends before the key is resolved |
| `MPT_EXTRA` | `INVALID` | nodes left over after the walk |
| `MPT_NODE` | `INVALID` | malformed node, path or child reference |
| `MPT_VALUE` | `INVALID` | account record does not have the right form |
| `OPTIONS` | no verdict | a reader input is malformed or unknown, so the check does not run |
| `RLP_INPUT` | `INVALID` | internal type guard of the reference code, no file can cause it |
| `MPT_INPUT` | `INVALID` | internal type guard of the reference code, no file can cause it |
| `BYTES` | `INVALID` | internal hex guard of the reference code, no file can cause it |
| `INTERNAL` | `INVALID` | unexpected exception in the reference code, possibly followed by the runtime's own code. Fails closed |

Your own verifier needs none of the last four. Whatever goes wrong unexpectedly MUST NOT end in a passing status.

In the reference library the codes `INPUT`, `SIZE` and the text comparison of `CANONICAL` come out of the parsing function as
an exception, before a verdict object exists. Treat such a file as `INVALID`. Builder functions reuse `INPUT`, `HEADER` and
others for bad RPC answers, which is outside this format.

## 9. What PROVEN does not show

`PROVEN` means: in the block with the hash you trust, the contract at the address you gave had this bond in its storage. That
is all. In particular it does not show:

- **The chain id.** A block header does not name its chain. `chainId` is a declaration by the author. Comparing it with the id
  you expect catches honest mix-ups, not lies. The chain is whichever one your trusted hash came from.
- **That the registry is the canonical deployment.** You supplied the address, and the result is as good as your source for it.
- **That the registry runs the frozen build.** Its code hash is proven, and nothing compares it with a known build unless you
  supply one. Show it as proven but not compared.
- **That the verifier or the vault are any good.** The code hashes are proven. Whether the verifier can ever return true, or
  whether the vault can be drained or lie about its price, is not looked at.
- **What the stake is worth.** The slashable value is computed by the vault contract and is not in registry storage.
- **The claim text.** Only its hash is on chain.
- **Finality.** A block can still be reorganised away. Check that your hash is of a finalised block, by your own means.
- **Anything after that block.** The bond may have been challenged, falsified or withdrawn a second later.
- **That the claim is true.** No state of any bond shows this.

The strongest thing to say about an open bond is that it was not falsified so far. That means exactly this: up to that block the
registry had not accepted a falsifying proof for it. Perhaps nobody looked. Perhaps somebody has a proof and is waiting, or has
been censored or outrun. Perhaps the verifier cannot return true at all. It is an observation with a date on it, not an
assurance, and a reader SHOULD NOT shorten it to "verified claim" or anything like it. In the same way `FALSIFIED` means that
the verifier contract accepted a proof, which is only as meaningful as that contract. The
[threat model](../threat-model.md) covers this in more depth.

## 10. Worked example

The committed fixture [certificate-anvil.json](../../client/test/fixtures/certificate-anvil.json) comes from a local
development node. The certificate is its `certificate` member; `blockHash` and `registry` next to it play the part of the
reader's own inputs. In real use they must not travel with the file.

### 10.1 Header and accounts

| Step | Value |
|---|---|
| length of the canonical text, bytes | `45088` |
| certificate id | `0x146710a6cf4c61754ad4693c9f32dbbb207b6e77ea7fc68f6b5b029232424f5b` |
| header length, bytes | `609` |
| header items | `21` |
| keccak256(headerRlp) = block hash | `0x5d8b5ff26264b5c52167e74bf6a65210565cd23d44ecd648c0139d212cddf007` |
| header number | `35` |
| header timestamp | `1799417629` |
| header stateRoot | `0x463f06c18d7ce14fa3ba5929936690496a4fadbb482ef8059289992ce294cfd8` |
| registry address | `0x5fbdb2315678afecb367f032d93f642f64180aa3` |
| registry account key = keccak256(address) | `0x44e659e60b21cc961f64ad47f20523c1d329d4bbda245ef3940a76dc89d0911b` |
| account node 0, branch, hash | `0x463f06c18d7ce14fa3ba5929936690496a4fadbb482ef8059289992ce294cfd8` |
| account node 1, branch, hash (child 4 of node 0) | `0x16f57535f861c3822fa7924dc559b7eba329700c0dfe8a760969d15f198de758` |
| account node 2, leaf, hash (child 4 of node 1) | `0x63b28a7414e3644b261d527613af15270041329270f7e10809a6a11135b892d2` |
| account leaf path item (flag 2, padding 0, 62 nibbles) | `0x20e659e60b21cc961f64ad47f20523c1d329d4bbda245ef3940a76dc89d0911b` |
| registry nonce | `1` |
| registry storage root | `0xa9b48f8a30a9e13777e1d7f0a22c4a88634e8c9282061e5ecfef5f604ca82d41` |
| registry code hash | `0x79fe7e56a0dd5f306938fda18360c3465ba37dbe00d4cbec292f562fdf89305d` |

The key starts with the nibbles 4, 4. They pick child 4 in the two branches, and the leaf holds the other 62.

### 10.2 One slot that is present: word 0 of bond 10

| Step | Value |
|---|---|
| base = keccak256(be32(10) ++ be32(1)) | `0x2a32391a76c35a36352b711f9152c0d0a340cd686850c8ef25fbb11c71b89e7b` |
| trie key = keccak256(be32(base)) | `0xe330d7e4c7869a691e8d5dc7e835c6b7249f4f4655d2e898324fcd3456c3e477` |
| storage node 0, branch, hash = storage root | `0xa9b48f8a30a9e13777e1d7f0a22c4a88634e8c9282061e5ecfef5f604ca82d41` |
| storage node 1, branch, hash (child e of node 0) | `0x367f6c07132cd9bc7fa5177eac39a641a0dc7517fb0c2dbc1c41c84c6314e715` |
| storage node 2, leaf, hash (child 3 of node 1) | `0xd29900862c8b6c351151a6de8e5aa3c54964cc376b2977bc55725c1c6d3535f8` |
| leaf path item | `0x2030d7e4c7869a691e8d5dc7e835c6b7249f4f4655d2e898324fcd3456c3e477` |
| leaf value item, still RLP | `0x996b2cf5d001f39fd6e51aad88f6f4ce6ab8827279cfffb92266` |
| word 0 | `0x000000000000006b2cf5d001f39fd6e51aad88f6f4ce6ab8827279cfffb92266` |

`0x99` announces a string of 25 bytes, which is the word without its leading zeros. Reading the word from the right:

| Member of word 0 | Bytes in the word | Value |
|---|---|---|
| claimant | `f39fd6e51aad88f6f4ce6ab8827279cfffb92266` | `0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266` |
| state | `01` | `1` |
| createdAt | `006b2cf5d0` | `1798108624` |
| unbondReadyAt | `0000000000` | `0` |
| unused | `00` | `0` |

### 10.3 One slot that is absent: word 10, scdAccum

| Step | Value |
|---|---|
| slot = base + 10 | `0x2a32391a76c35a36352b711f9152c0d0a340cd686850c8ef25fbb11c71b89e85` |
| trie key | `0xce4a54b366ca52d1eeb189ffd0f55b02fd5605c060585be8eaa705907d2f513f` |
| absent: node 1, branch, hash (child c of node 0) | `0x96f6994fa81bbf3d82d2e062cd96a7c9acdda73dfabc147bb6ad6a75a9591cf7` |
| child e of node 1 | `0x` |
| word 10 | `0x0000000000000000000000000000000000000000000000000000000000000000` |

The branch has no child at nibble e and no node is left over, so the slot is proven empty.

### 10.4 claimParams and the totals

| Step | Value |
|---|---|
| head slot = base + 11 | `0x2a32391a76c35a36352b711f9152c0d0a340cd686850c8ef25fbb11c71b89e86` |
| head word | `0x00000000000000000000000000000000000000000000000000000000000001c1` |
| length = 0x1c1 >> 1 | `224` |
| data words | `7` |
| entries in storageProof | `20` |
| first data slot = keccak256(be32(head slot)) | `0x1ab3cf4800e084b8bfcb180355939effa8c6a8bee40872f04a938c2c8f025d09` |
| first data word | `0x0000000000000000000000009fe46736679d2d9a65f0992f2272de9f3c7fa6e0` |
| bondCount | `11` |
| principalAssets | `119999999999` |
| scdCheckpoint | `1798108624` |
| survivalCapitalSeconds = 0 + 119999999999 * (1799417629 - 1798108624) | `157080599998690995` |

### 10.5 Expected answers

Run your verifier against these. "Both inputs" means the fixture's `blockHash` and `registry`. Each edit starts from the
unchanged certificate, with both inputs given.

| Case | Status | Code |
|---|---|---|
| both inputs | `PROVEN` | none |
| both inputs and chain id 31337 | `PROVEN` | none |
| only the block hash | `UNKNOWN_REGISTRY` | none |
| only the registry address | `UNANCHORED` | none |
| no inputs | `UNANCHORED` | none |
| block hash of 32 bytes 0xab | `INVALID` | `BLOCK_HASH` |
| registry address of 20 bytes 0xab | `INVALID` | `REGISTRY` |
| expected chain id 1 | `INVALID` | `CHAIN` |
| `vaultProof` removed | `PROVEN` | none |
| `vaultProof` replaced by `verifierProof` | `INVALID` | `ACCOUNT` |
| member `note` added at the top level | `INVALID` | `SCHEMA` |
| `bondId` set to the JSON number 10 | `INVALID` | `CANONICAL` |
| `bondId` set to "9" | `INVALID` | `SLOT` |
| `block.number` set to "36" | `INVALID` | `HEADER` |
| last entry of `storageProof` removed | `INVALID` | `SLOT` |
| `storageProof[1].value` set to zero | `INVALID` | `SLOT` |
| last node of `storageProof[1].proof` removed | `INVALID` | `MPT_MISSING` |
| last node of `storageProof[1].proof` repeated | `INVALID` | `MPT_EXTRA` |
| last node of `storageProof[1].proof` replaced by its first node | `INVALID` | `MPT_HASH` |
| `storageProof[11].proof` cut to its first node | `INVALID` | `MPT_MISSING` |

## 11. Rebuild the evidence by hand with cast

You can gather the same proofs yourself, without any PopperCert code, using Foundry's `cast` and a node that serves
`eth_getProof` for the block (an archive node for old blocks). Every command only reads. Replace the RPC, the
address, the bond id and the block number with your own.

```sh
export ETH_RPC_URL=https://rpc.example.org
REGISTRY=0x5fbdb2315678afecb367f032d93f642f64180aa3
BOND=10
BLOCK=35

# 1. the header: both lines must print the same hash
cast block "$BLOCK" --field hash
HEADER=$(cast block "$BLOCK" --raw)
cast keccak "$HEADER"

# 2. the header fields: item 3, counting from 0, is the state root
cast from-rlp "$HEADER"

# 3. the trie key of the registry account
cast keccak "$REGISTRY"

# 4. the first slot of the bond, and the trie key of that slot
SLOT=$(cast index uint256 "$BOND" 1)
echo "$SLOT"
cast keccak "$SLOT"

# 5. account proof, code hash, storage root, and proofs for bondCount and word 0 of the bond
cast proof "$REGISTRY" 0 "$SLOT" --block "$BLOCK"

# 6. the slot of the claimParams head word, and the first claimParams data slot
HEAD=$(python3 -c 'import sys; print("0x%064x" % ((int(sys.argv[1], 16) + 11) % 2**256))' "$SLOT")
cast keccak "$HEAD"
```

Then walk the nodes that step 5 printed:

1. `cast keccak <first accountProof node>` is the state root from step 2.
2. `cast from-rlp <node>` shows the items of a node. Pick the child at the next nibble of the key from step 3. `cast keccak` of
   the next node is that child. Repeat until the 2-item leaf. If the first item of a 2-item node starts with 0x0 or 0x1, it is an
   extension, not a leaf: section 5.6 says how to follow it.
3. `cast from-rlp <second item of the leaf>` shows nonce, balance, storage root and code hash.
4. `cast keccak <first proof node of a slot>` is that storage root. Walk down in the same way with the key from step 4.
5. `cast from-rlp <second item of the storage leaf>` gives the word without its leading zeros. Cut it up by section 6.1.

Steps 1 and 3 work on the fixture without a node: feed `block.headerRlp` and `registry` from the file to `cast keccak` and
compare with section 10.1. `cast proof` believes the node it asks. The walk is what checks the answer, and the block hash still
has to be one you trust.

## 12. Notes for exporters

- Write the canonical text and nothing else, no final newline.
- Take only proof nodes and header fields from the RPC. Derive every other value from them, so that a wrong RPC answer gives an
  error and not a wrong file. Encode the header yourself and check that it hashes to the block hash.
- Some clients repeat nodes that are embedded in their parent as separate list entries. Drop every node shorter than 32 bytes,
  except the first one of a proof, or verifiers will answer `MPT_EXTRA`.
- Verify the finished file by section 5 before you hand it out.
- Put nothing in it about yourself, your RPC or the time of the export. There is no member for it, and the schema refuses it.

Tooling in this repository: `tools/popper-cert.mjs` exports and verifies. The client page `#/certificate`
([views-cert.js](../../client/js/views-cert.js)) verifies in a browser. `tools/popper-verify.mjs` adds a report
format and optional evidence on top of the same verifier; its report codes, such as `FORMAT` and `UNSUPPORTED_VERSION`, belong
to that report and are not codes of this format. [The certificate guide](../guides/certificate-verification.md) walks through all
of them.
