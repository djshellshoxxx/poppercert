# PopperCert SDK (repo-local)

One import surface for code that wants to read the registry, check a certificate or build unsigned transactions without
reaching into `client/js` file by file. In no audit wave: needs an owner decision before real use.

It is not published to any package registry, and `package.json` does not point at it. Import it by path from a checkout:

```js
// read-only setup: two independent RPC endpoints, cross-checked
import * as popper from '../sdk/index.mjs';

const readers = ['https://rpc-a.example.com', 'https://rpc-b.example.com']
  .map((url) => new popper.registry.RegistryReader(new popper.rpc.RpcClient(url), '0x0000000000000000000000000000000000000001'));
const sources = new popper.sources.Sources(readers);
```

Needs Node 22 or later. No dependencies and no build step. The modules are the browser client's own, so this is the same
code, not a second implementation.

## What is in it

"Reads" means it computes from what you give it or reads through an RPC or `fetch` you pass in. "Unsigned data" means it also
produces transaction data, a Safe batch, a command line or a message for you to review and sign somewhere else. The whole
surface is repository-local and unversioned until the owner decides otherwise.

| Namespace | What it is for | Reads or unsigned data |
|---|---|---|
| `abi` | ABI encoding and decoding, selectors | reads |
| `account` | credits one address holds in the registry, and the withdrawals for them | reads, unsigned data |
| `actions` | which calls are worth making on a bond now, with `cast` command text | reads, unsigned data |
| `address` | address parsing and EIP-55 checksums | reads |
| `blockAnchor` | derive an older block hash from a newer one you trust | reads |
| `bondWatch` | what changed on a claimant's bonds between two looks (pure, you do the reads) | reads |
| `bytes` | hex and byte helpers | reads |
| `certCompare` | compare the proven facts of two certificates | reads |
| `certEvidence` | from file contents to a finished verification report, as `popper-verify report` does | reads |
| `certExport` | read one bond at one block with storage proofs and build its certificate, as `popper-cert export` does (asks `eth_getProof`) | reads |
| `certFormats` | pick the verifier for a certificate's format version | reads |
| `certManifest` | build and check a list of certificates | reads |
| `certReport` | lay a certificate verdict out as the four-part report | reads |
| `certificate` | `popper-certificate/v1` parsing and offline verification | reads |
| `claimBuild` | claim parameters and proofs per verifier kind, and what to sign for them | reads, unsigned data |
| `claimDoc` | the claim document whose hash a bond pins | reads |
| `claims` | decode claim parameters for display | reads |
| `codeCheck` | does this bytecode match the local unaudited build of the registry | reads |
| `commit` | commit hashes, the commit backup format, commit status | reads |
| `commitBackup` | strict parser for a commit backup file (it holds a secret) | reads |
| `conditions` | the conditions of a bond in plain sentences | reads |
| `copoolRead` | state of a `CoUnderwritingPool` and which calls are open to whom | reads |
| `createTx` | the reads before `createBond` or a top-up, then the approve and create transactions | reads, unsigned data |
| `deadlines` | dates that matter for bonds and commits, with a JSON export | reads |
| `deployReport` | whether a `verify-deployment` report may back a registry pin or be filed as evidence | reads |
| `discover` | scan, filter and sort bonds | reads |
| `extCodeCheck` | does this bytecode match the local unaudited build of an extension contract, and which immutables it carries | reads |
| `extRead` | state and next steps of a `HuntPool` and its escrows | reads, unsigned data |
| `extTxExport` | `HuntPool`, escrow and `CoUnderwritingPool` transactions, never a reveal | unsigned data |
| `format` | safe text, numbers and dates for output | reads |
| `huntJournal` | where one commit stands and what to do next | reads, unsigned data |
| `jsonSchema` | the small validator for `docs/schemas` | reads |
| `keccak` | keccak-256 | reads |
| `mpt` | Merkle Patricia proof checks | reads |
| `preflight` | what `createBond` or `topUp` would refuse, from reads you supply | reads |
| `prepare` | is a bond action possible now, and its `cast` command | reads, unsigned data |
| `proofCheck` | the local proof check | reads |
| `registry` | read bonds at a pinned block | reads |
| `registryCode` | the frozen template data behind `codeCheck` | reads |
| `releaseManifest` | release manifests for the signed release verifier | reads, unsigned data |
| `rlp` | RLP decoding and encoding | reads |
| `rpc` | `RpcClient`, a size-capped JSON-RPC client; its helpers only read, `request()` sends whatever method you name | reads |
| `sources` | cross-check two RPC endpoints | reads |
| `strictJson` | strict JSON parsing that rejects duplicate keys and deep nesting | reads |
| `tiers` | local risk labels for verifiers and vaults | reads |
| `timeline` | what happened to a bond | reads |
| `topupTx` | the reads before a top-up: balance, allowance, the vault's preview and limit, and what blocks it | reads |
| `trustGateRead` | check a `PopperTrustGate` policy and ask the gate about one bond | reads |
| `trustPolicy` | pin a `PopperTrustGate` policy to a bond, read and write policy files, decide a policy without the gate | reads |
| `txDecode` | decode Popper core and extension calldata and check canonical ABI encoding | reads |
| `txExport` | unsigned registry transactions and Safe batches | unsigned data |
| `txReview` | verify an unsigned transaction or Safe batch against the canonical exporter before signing | reads |
| `txStatus` | follow a transaction hash | reads |

A few export names look like they sign or send. None does: `abi.signature`, `abi.typeSignature` and `actions.SIGNATURE` are
function signatures, `actions.castSend` returns a command as text, `claimBuild.signingRequest` returns the message for you to
sign elsewhere, `claimBuild.recoverSigner` and `claimBuild.signerProblem` check a signature you already have,
`txExport.buildUnsignedTx` builds the unsigned one, and `preflight.isDelegationDesignator` only has "sign" inside a word.
`tools/sdk.test.mjs` fails on any other such name.

Page code (`views-*.js`, `routes.js`) is not part of the SDK. The `CoUnderwritingPool` and `PopperTrustGate` read models are
exported, as `copoolRead` and `trustGateRead`.

The exact export names are snapshotted in `surface.json`. After an intended change run `node sdk/gen-surface.mjs --write`;
`node sdk/gen-surface.mjs --check` and `tools/sdk.test.mjs` fail on drift.

## Stable and not stable

Nothing is versioned yet and there is no compatibility promise. The snapshot only makes a change visible in review. The
on-disk formats (`popper-certificate/v1`, `popper-commit-backup/v1`, `popper-release-manifest/v1`) carry their version in the
file; function names and argument shapes can change between commits, so pin a commit.

## Limits

- Everything is read-only or produces unsigned data. Nothing takes a private key or seed, signs, sends or broadcasts.
- A bond that was not falsified is unchallenged so far. That is never proof that its claim is true.
- `proofCheck` passing is a local check, not acceptance by the on-chain verifier.
- Commit-reveal does not remove sequencer censorship, transaction-ordering risk or front-running of state-only verifiers.
- A proof, salt or proof digest must never reach an RPC before the reveal. For the reveal itself use
  `tools/popper-cli.mjs hunter reveal --backup` (for a hunt pool, `tools/popper-pools.mjs hunt reveal --backup`), which
  holds the timing rule.
- One RPC endpoint is never a cross-check. Treat anything other than agreement level `ok` as not checked.
