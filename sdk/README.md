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

| Namespace | What it is for |
|---|---|
| `abi`, `bytes`, `keccak`, `address`, `format`, `rlp`, `mpt` | encoding, hashing, parsing and proof primitives |
| `rpc` | `RpcClient`, a size-capped JSON-RPC client; its helpers only read, `request()` sends whatever method you name |
| `registry`, `sources` | read bonds at a pinned block; cross-check two endpoints |
| `tiers`, `claims`, `claimBuild`, `releaseManifest` | local risk labels, claim parameters and proofs per verifier kind |
| `commit`, `proofCheck` | commit hashes, the commit backup format, the local proof check |
| `certificate` | `popper-certificate/v1` parsing and offline verification |
| `txExport`, `txStatus` | unsigned transactions and Safe batches; follow a transaction hash |
| `timeline`, `actions` | what happened to a bond and which calls are worth making now |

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
  `tools/popper-cli.mjs hunter reveal --backup`, which holds the timing rule.
- One RPC endpoint is never a cross-check. Treat anything other than agreement level `ok` as not checked.
