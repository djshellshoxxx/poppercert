# Integrating PopperCert

How another project reads bonds, checks certificates, builds unsigned transactions and watches for due actions without
trusting anybody's hosted page. You work from your own checkout, with your own RPC endpoints and your own copy of the registry
address.

Nothing is deployed, no human audit has been done, and the [release gates](trust-model.md#release-gates-that-are-still-open)
are open. Treat this as test software. Background: [architecture.md](architecture.md) and [trust-model.md](trust-model.md).

## What you must not conclude

- **An open bond is not proof of its claim.** `ACTIVE`, `UNBONDING` or `WITHDRAWN` only means nobody has falsified it through
  a reveal up to the block you read. It does not say anybody looked.
- **Tiers are hints from whoever hosts them.** [tiers.json](../../client/tiers.json) labels are controlled by the host of that
  file. Compare the address and the code hash yourself.
- **A `PROVEN` certificate is about registry state** at one block, never about the claim or about what happened later.
- **A local proof check that passes** is not a proof accepted by the on-chain verifier.
- **Commit-reveal does not remove** sequencer censorship, transaction-ordering risk or front-running of state-only verifiers.
- **A passing trust gate** checks only the fields you set.

## Setup

You need Node 22 or later and a checkout of this repository. There are no dependencies and nothing to build for anything on
this page except where it says so. The [SDK](../../sdk/index.mjs) is imported by path, is not published to any package
registry and has no compatibility promise, so pin a commit. See [sdk/README.md](../../sdk/README.md).

Every address, hash and URL below is a placeholder. Bring your own.

## Reading a bond with two endpoints

The sample program is [examples/read-bond.mjs](../../examples/read-bond.mjs):

```bash
# read bond 1 through two independent endpoints and cross-check
node examples/read-bond.mjs --rpc https://rpc-a.example.com --rpc2 https://rpc-b.example.com --registry 0x0000000000000000000000000000000000000001 --bond 1
```

It prints the bond only when both agree. If they differ or one cannot be read it exits 1 and says so. The same thing from your own code,
saved in the root of the checkout:

```js
// read-my-bond.mjs: two endpoints, one block, fail closed
import * as popper from './sdk/index.mjs';

const REGISTRY = '0x0000000000000000000000000000000000000001';
const URLS = ['https://rpc-a.example.com', 'https://rpc-b.example.com'];
if (popper.sources.hostKey(URLS[0]) === popper.sources.hostKey(URLS[1])) throw new Error('that is one source, not two');

const sources = new popper.sources.Sources(
  URLS.map((url) => new popper.registry.RegistryReader(new popper.rpc.RpcClient(url), REGISTRY)),
);
const info = await sources.connect();
const agreed = () => {
  if (sources.agreement.level !== 'ok') throw new Error('not checked: ' + sources.agreement.text);
};
agreed();
if (!info.registryCode?.size) throw new Error('no contract at that address');
const [view] = await sources.loadBonds([1n]);
agreed();
if (view.unchecked.length || view.errors.length) throw new Error('not checked: parts of the bond were not read');
if (view.bond.state === 0n) throw new Error('no such bond');
console.log(`block ${sources.block.number}, state ${view.bond.state} (1 active, 2 unbonding, 3 falsified, 4 withdrawn)`);
```

Rules worth keeping in your own code ([sources.js](../../client/js/sources.js)):

- Anything other than agreement level `ok` is "not checked", never a pass. One endpoint is never `ok`.
- A different answer is an error, not a reason to pick one.
- Two hosts can still share a backend. Run your own node for anything that matters.
- Compare the chain id with the one you expect. Two endpoints on the wrong chain agree with each other. Pass `--chain <id>` to
  `read-bond.mjs`, or compare `info.chainId` in your code.
- Agreement says nothing about whether the address is the real registry. Check it with
  [verify-deployment.mjs](../../tools/verify-deployment.mjs), which needs your own `forge build` to compare against.
- A verifier whose code no longer matches the bond's pinned hash cannot be falsified. `read-bond.mjs` warns about it, and your
  code should too.

## Verifying a certificate offline

A certificate is a file with Merkle proofs of one bond at one block. Format:
[certificate-format.md](../reference/certificate-format.md). Making one needs an endpoint that serves `eth_getProof`:

```bash
# export a certificate for bond 1 (needs network)
node tools/popper-cert.mjs export 1 --registry 0x0000000000000000000000000000000000000001 --rpc https://rpc-a.example.com --rpc2 https://rpc-b.example.com --out cert.json
```

Checking it needs no network. Get the block hash and the registry address from somewhere other than whoever sent you the file.
Without both, the result is not `PROVEN`. [examples/verify-certificate.mjs](../../examples/verify-certificate.mjs):

```bash
# check a certificate file offline
node examples/verify-certificate.mjs --cert cert.json --trusted-block-hash 0x0000000000000000000000000000000000000000000000000000000000000000 --registry 0x0000000000000000000000000000000000000001
```

The same check through [popper-verify.mjs](../../tools/popper-verify.mjs), which answers as separate questions with a failure
class:

```bash
# offline verification report
node tools/popper-verify.mjs report cert.json --registry 0x0000000000000000000000000000000000000001 --block-hash 0x0000000000000000000000000000000000000000000000000000000000000000 --json
```

In code, `popper.certificate.parseCertificate` and `popper.certificate.verifyCertificate` are the only parser and verifier.
Treat every status except `PROVEN` as a failure, and do not read `claimed` as if it were `proven`. The chain id is only
declared by the file. The wording of the claim statement may change, so import `popper.certificate.CLAIM_STATEMENT` and do not
copy its text.

A second verifier, written from [the format specification](../reference/certificate-format.md) in another language, is
[tools/py/popper_cert_verify.py](../../tools/py/popper_cert_verify.py) (one file, Python standard library only). A test
compares it with the JavaScript verifier on a few thousand good and bad files. Both follow the same specification, so a
mistake in the specification would sit in both. The two verifiers are not audited.

For readers without a command line, the client has a certificate page, `#/certificate`. It runs the same verifier and leaves
the optional evidence to `popper-verify`. [The certificate guide](certificate-verification.md) has the steps and the limits.

## Building unsigned transactions

[examples/build-unsigned-tx.mjs](../../examples/build-unsigned-tx.mjs) covers `settle`, `skimYield`, `harvestYield` and
`initiateUnbond`:

```bash
# unsigned settle transaction plus a Safe Transaction Builder batch
node examples/build-unsigned-tx.mjs --action settle --bond 1 --registry 0x0000000000000000000000000000000000000001 --chain 84532
```

It prints `{transaction, safeBatch}` and checks nothing on chain. Save `safeBatch` to a file to load it in the Safe
Transaction Builder. For a plain wallet, `transaction` has `chainId`, `to`, `value`, `data` and a suggested `gas`.

For the other registry calls use `popper.txExport.buildUnsignedTx` and `popper.txExport.buildSafeBatch`, or
[popper-tx.mjs](../../tools/popper-tx.mjs):

```bash
# unsigned topUp as a Safe batch
node tools/popper-tx.mjs export topUp --bond 1 --assets 1000000 --registry 0x0000000000000000000000000000000000000001 --chain 84532 --safe
```

Things to know:

- `createBond` and `topUp` need a token `approve` first. [popper-bond.mjs](../../tools/popper-bond.mjs) `preflight` says what
  the registry would refuse today.
- Do not assemble a reveal yourself. Use `tools/popper-cli.mjs hunter reveal --backup <file> --rpc <url>`, which checks the
  timing on chain first. Without `--rpc` it refuses unless you say `--offline`, which checks nothing, and `--force` turns a
  failed check into a warning. `popper-tx.mjs export revealAndFalsify` follows the same rule. The SDK's
  builder accepts `revealAndFalsify` but does not check timing, and a reveal publishes the proof.
- A Safe or smart wallet that commits is the hunter, and must also be the one that reveals.
- Extension calls are built by [ext-tx-export.js](../../client/js/ext-tx-export.js), which the SDK exports as
  `popper.extTxExport`. For reading there are `popper.extRead`, `popper.copoolRead` and `popper.trustGateRead`. On the
  command line, [popper-ext-tx.mjs](../../tools/popper-ext-tx.mjs) writes unsigned `HuntPool`, `HuntCommitEscrow` and `CoUnderwritingPool`
  calls or Safe batches (not for `hunt.commit`). It has no reveal, and nothing for the trust gate, which has no
  state-changing call. It does not check the contract you point it at, so run [verify-extension.mjs](../../tools/verify-extension.mjs) first.
- After you send, [popper-track.mjs](../../tools/popper-track.mjs) waits for the transaction and exits 0 only when it is final.

## Monitoring due actions

[examples/monitor-due-actions.mjs](../../examples/monitor-due-actions.mjs) does one scan and prints what can be done now:

```bash
# one scan of the registry, printing the actions due now
node examples/monitor-due-actions.mjs --rpc https://rpc-a.example.com --rpc2 https://rpc-b.example.com --registry 0x0000000000000000000000000000000000000001
```

The scan comes from [popper-keeper.mjs](../../tools/popper-keeper.mjs). Without `--rpc2` the output says it is a single
source. This example does not scan commits: for those, and for polling and NDJSON output, run the keeper itself:

```bash
# keep watching, with commits from a block on, as JSON lines
node tools/popper-keeper.mjs --rpc https://rpc-a.example.com --rpc2 https://rpc-b.example.com --registry 0x0000000000000000000000000000000000000001 --commits-from-block 1 --json
```

A due action is a suggestion at one block. Read it before you sign. Nobody is paid to run a keeper, so if a bond matters to
you, run your own.

## Validating files

[docs/schemas](../schemas/README.md) has JSON Schemas for most of the files and records the tools write (its list says which;
a format that is not in the list has none), and
[json-schema.js](../../client/js/json-schema.js) validates them with no dependencies. Passing a schema means the file is well
formed, not that anything in it is true. The validator cannot see duplicate JSON keys, so also run the real reader (for a
certificate, `parseCertificate`). Backups that hold a proof, salt or secret must never be uploaded, pasted or logged.

## Machine-readable interface

- [reference/interface.md](../reference/interface.md): every function, event and error of the registry and the four
  verifiers, with selectors and topics.
- ABI files: [PopperRegistry](../reference/abi/PopperRegistry.abi.json), [IFalsifier](../reference/abi/IFalsifier.abi.json),
  [CanaryPreimageFalsifier](../reference/abi/CanaryPreimageFalsifier.abi.json),
  [KeyCompromiseFalsifier](../reference/abi/KeyCompromiseFalsifier.abi.json),
  [SignedReleaseFalsifier](../reference/abi/SignedReleaseFalsifier.abi.json),
  [OnChainInvariantFalsifier](../reference/abi/OnChainInvariantFalsifier.abi.json).
- The same page and `docs/reference/abi/` also cover `HuntPool`, `HuntCommitEscrow`, `CoUnderwritingPool`,
  `PopperTrustGate` and `RegistrySolvencyFalsifier`: separate unaudited contracts outside the frozen registry. The client
  keeps the fragments it uses in [extensions-abi.js](../../client/js/extensions-abi.js), and
  [read-hunt-pool.mjs](../../examples/read-hunt-pool.mjs) shows a read.

Units trip people up: `assets` are base units of the underlying token, shares and payouts are ERC-4626 vault shares, deposits
are wei, and survival capital-seconds are asset base units times seconds.

## Gating a contract on a bond

A consumer contract inlines the library from [PopperTrustGate.sol](../../extensions/PopperTrustGate.sol) and reverts unless
the bond meets a policy. A test compiles this snippet with the repository's compiler settings. Compiling is all it checks: the
contract below is not deployed or tested against a chain, and the extensions are unaudited. Put it next to the library (the
import paths assume that) or adjust them to your remappings, and compare it with the file in the commit you pin.

```solidity
// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPopperRegistry} from "../src/interfaces/IPopperRegistry.sol";
import {PopperTrustGateLib} from "./PopperTrustGate.sol";

contract GatedByBond {
    using PopperTrustGateLib for IPopperRegistry;

    IPopperRegistry public immutable registry;
    uint256 public immutable bondId;
    address public immutable vault;
    bytes32 public immutable verifierCodehash;
    bytes32 public immutable claimHash; // keccak256 of the bond's claimParams, read and checked by you

    constructor(IPopperRegistry registry_, uint256 bondId_, address vault_, bytes32 verifierCodehash_, bytes32 claimHash_) {
        require(vault_ != address(0) && verifierCodehash_ != bytes32(0) && claimHash_ != bytes32(0), "pin everything");
        registry = registry_;
        bondId = bondId_;
        vault = vault_;
        verifierCodehash = verifierCodehash_;
        claimHash = claimHash_;
    }

    function guardedAction() external view {
        registry.enforce(bondId, policy());
        // your code here
    }

    function policy() internal view returns (PopperTrustGateLib.Policy memory) {
        return PopperTrustGateLib.Policy({
            requiredVault: vault,
            expectedVerifierCodehash: verifierCodehash,
            minPrincipalAssets: 1_000e6, // base units of YOUR pinned vault's asset
            minLiveSlashableAssets: 1_000e6,
            minSurvivalCapitalSeconds: 0,
            minUnbondingPeriod: 14 days,
            maxTrancheBps: 1500,
            requireActive: true,
            requireUnchallenged: false,
            requireVerifierIntact: true,
            expectedClaimHash: claimHash,
            expectedSpecHash: bytes32(0),
            requiredClaimant: address(0),
            maxCommitDepositWei: 0
        });
    }
}
```

Why those pins matter (the full list is in [extensions/README.md](../../extensions/README.md)):

- **Claim.** A verifier code hash says how a claim is checked, not what is claimed. Without `expectedClaimHash` the gate
  accepts any claim using that verifier, including one nobody can falsify.
- **Vault.** The three minimum amounts count units of the bond's own vault asset, and anyone can bond a worthless token they
  made. So with `requiredVault` at zero, setting any of them fails every bond (`FAIL_VAULT_UNPINNED`).
- **Bond id and registry.** Hard-code them. Never take a bond id from the caller.
- **`requireUnchallenged`** is off because any commit, even a random hash, sets it for a day. Turn it on only if a stall is
  acceptable.
- **Gas.** With `minLiveSlashableAssets` set, forward at least 800,000 gas. Below a floor that grows with the length of the
  bond's `claimParams`, the call reverts for lack of gas instead of answering.
- **Reentrancy.** Do not call the gate from inside a vault or asset callback during a registry write.

### Reading a failure mask

`evaluate` returns a mask and `enforce` reverts with `TrustGateFailed(bondId, failMask)`. Every bit that is set failed:

| Bit | Name | Set when |
|---|---|---|
| 0 | `FAIL_NOT_ACTIVE` | the policy wants an `ACTIVE` bond (`requireActive`) and it is not |
| 1 | `FAIL_NOT_OPEN` | the bond is neither `ACTIVE` nor `UNBONDING` |
| 2 | `FAIL_VAULT_MISMATCH` | the vault is not `requiredVault` |
| 3 | `FAIL_VERIFIER_CODEHASH` | the pinned verifier code hash is not `expectedVerifierCodehash` |
| 4 | `FAIL_VERIFIER_CHANGED` | the verifier code is not what the bond pinned (`requireVerifierIntact`) |
| 5 | `FAIL_PRINCIPAL_LOW` | principal below `minPrincipalAssets` |
| 6 | `FAIL_LIVE_UNAVAILABLE` | the live vault value could not be read |
| 7 | `FAIL_LIVE_LOW` | the live vault value is below `minLiveSlashableAssets` |
| 8 | `FAIL_SCD_LOW` | survival capital-seconds below `minSurvivalCapitalSeconds` |
| 9 | `FAIL_UNBONDING_LOW` | the unbonding period is below `minUnbondingPeriod` |
| 10 | `FAIL_TRANCHE_HIGH` | the burned tranche is above `maxTrancheBps` |
| 11 | `FAIL_CHALLENGED` | a reveal window is open (`requireUnchallenged`) |
| 12 | `FAIL_CLAIM_HASH` | the claim is not `expectedClaimHash` |
| 13 | `FAIL_SPEC_HASH` | the spec hash is not `expectedSpecHash` |
| 14 | `FAIL_CLAIMANT_MISMATCH` | the claimant is not `requiredClaimant` |
| 15 | `FAIL_COMMIT_DEPOSIT_HIGH` | the commit deposit is above `maxCommitDepositWei` |
| 16 | `FAIL_VAULT_UNPINNED` | the policy itself: a minimum amount is set while `requiredVault` is zero |

`node tools/popper-pools.mjs gate decode --mask <n>` prints the names for a number, and
`gate check --gate <address> --registry <address> --bond <id> --rpc <url>` asks a deployed gate about one bond. The second one
only reads. Give it your policy too, with `--policy <file>` or the policy flags in its `--help`: what you leave out is not
pinned, and it warns about an open vault, verifier or claim.

A pass does not say the claim is true. It says the bond you named meets the numbers you chose, at that moment.
