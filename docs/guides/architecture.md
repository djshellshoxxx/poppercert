# Architecture

PopperCert is a registry of "standing falsification bonds". Somebody locks collateral behind a claim and names a small
contract that can recognise a counterexample. Anyone who produces one takes the bond. A bond that has not been falsified
so far is never proof that its claim is true: it only says nobody has made the verifier return true through a reveal.

This page is the map for a developer who has never seen the code. Nothing is deployed, no human audit has been done and the
[release gates](trust-model.md#release-gates-that-are-still-open) are open.

Where this page and the source disagree, the source wins. Where [docs/SPEC.md](../SPEC.md) (the original brief) and the code
disagree, the code wins, and [the last section](#where-the-spec-and-the-code-disagree) says where. Line numbers point only at
`src/`, which is frozen. Other files are still changing, so they are cited by name.

Related pages: [lifecycles.md](lifecycles.md) (state machines and timing), [trust-model.md](trust-model.md) (what you are
trusting), [integration.md](integration.md) (using it from another project).

## The pieces

```mermaid
flowchart TB
    subgraph chain[On chain]
        R[PopperRegistry, src]
        F[Four Phase-1 verifiers, src/falsifiers]
        V[ERC-4626 vault and asset, not ours]
        X[Extensions, extensions]
    end
    subgraph off[Off chain, no backend]
        C[Static browser client, client]
        T[Operator CLIs, tools]
        S[SDK and examples, sdk and examples]
    end
    W[Your wallet or Safe]
    N[JSON-RPC endpoints you choose]
    R -->|STATICCALL isFalsified| F
    R -->|deposit, convertToAssets| V
    X -->|same public functions as anyone| R
    C -->|reads| N
    T -->|reads| N
    S -->|reads| N
    N --> R
    C -.->|unsigned data or cast text| W
    T -.->|unsigned data or cast text| W
    S -.->|unsigned data| W
    W -->|signed transactions| N
```

| Part | Where | What it is |
|---|---|---|
| Registry | [PopperRegistry.sol](../../src/PopperRegistry.sol) | The only contract that holds bonds |
| Verifiers | [src/falsifiers](../../src/falsifiers), [IFalsifier.sol](../../src/interfaces/IFalsifier.sol) | Decide whether a proof falsifies a claim |
| Extensions | [extensions](../../extensions) | Optional wrappers, compiled separately |
| Browser client | [client](../../client) | Static read-only page plus an embeddable badge |
| Operator tools | [tools](../../tools) | Node command line programs |
| SDK | [sdk/index.mjs](../../sdk/index.mjs), [examples](../../examples) | Import surface and small sample programs |
| Schemas | [docs/schemas](../schemas/README.md) | JSON Schemas for most of the files and records the tools write |

## The frozen registry

[PopperRegistry](../../src/PopperRegistry.sol#L24) is one contract with a constructor and nothing that can reconfigure it.
"Zero admin" means these concrete things:

- There is no owner, proxy, pause, setter, allowlist or oracle ([contract notes L17-L22](../../src/PopperRegistry.sol#L17-L22)).
- Only three values are chosen at deployment, all immutable: `FEE_SINK` and the two commit deposit bounds
  ([immutables L68-L76](../../src/PopperRegistry.sol#L68-L76), [constructor L90-L101](../../src/PopperRegistry.sol#L90-L101)).
  Everything else is a constant ([constants L27-L66](../../src/PopperRegistry.sol#L27-L66)).
- The fee sink only receives ledger credits. Anyone can push them out with `sweepFees`, always to `FEE_SINK`
  ([sweepFees L406](../../src/PopperRegistry.sol#L406)).
- Nothing upgrades it. A fix means a new deployment that old bonds do not move to.
- The verifier of a bond is stored with its code hash at creation and checked again at commit and reveal
  ([commitChallenge L271](../../src/PopperRegistry.sol#L271), [_requireFalsified L316](../../src/PopperRegistry.sol#L316)).
  A delegated (EIP-7702) account cannot be a verifier ([_isDelegated L500](../../src/PopperRegistry.sol#L500)).

What it does not mean: the vault, the asset and the verifier are chosen by whoever creates the bond, and any of them can be
hostile or broken. A vault may be upgradeable or pausable. The registry judges none of them.

Falsifying and settling transfer no token and no vault share. (`settle` does ask the vault for a price to take a last fee,
and carries on if that fails, [settle L236](../../src/PopperRegistry.sol#L236).) They only write credits, and recipients pull
them with `withdrawShares` and `withdrawEth` ([_slash L327](../../src/PopperRegistry.sol#L327),
[withdrawShares L380](../../src/PopperRegistry.sol#L380), [withdrawEth L392](../../src/PopperRegistry.sol#L392)).
Collateral goes in through the vault and is credited by measured share balance
([_deposit L523](../../src/PopperRegistry.sol#L523)). Payouts are vault shares, not the underlying token.

The full function, event and error list is generated into [reference/interface.md](../reference/interface.md), with ABI files
such as [PopperRegistry.abi.json](../reference/abi/PopperRegistry.abi.json).

## The verifier interface

[IFalsifier](../../src/interfaces/IFalsifier.sol) is one function, `isFalsified(claimParams, proof) view returns (bool)`.
The registry calls it with `STATICCALL` and 300,000 gas ([VERIFIER_GAS L59](../../src/PopperRegistry.sol#L59)). A revert,
running out of gas or a malformed answer all mean "not falsified" ([IFalsifier.sol](../../src/interfaces/IFalsifier.sol)).
Anyone can deploy a new verifier without touching the registry.

| Phase-1 verifier | Claim | Falsified when | Who can always prove it |
|---|---|---|---|
| [CanaryPreimageFalsifier](../../src/falsifiers/CanaryPreimageFalsifier.sol) | a secret stays secret | the proof is the preimage of the bonded hash | the claimant |
| [KeyCompromiseFalsifier](../../src/falsifiers/KeyCompromiseFalsifier.sol) | a key never signs a fixed digest | a valid signature over that digest | whoever holds the key |
| [SignedReleaseFalsifier](../../src/falsifiers/SignedReleaseFalsifier.sol) | releases match a manifest | the release key signed a hash that differs from the manifest entry | whoever holds the release key |
| [OnChainInvariantFalsifier](../../src/falsifiers/OnChainInvariantFalsifier.sol) | a view call on a pinned contract stays within a bound | the call returns a word that breaks it | anyone, and the claimant too if it can move the value |

The first three carry a secret proof, so the claimant can falsify their own bond through another address. The fourth ignores
the proof entirely, so there is nothing to hide and any mature commit can race any other. Exact byte layouts are in each
file's header and in [design section 9](../superpowers/specs/2026-12-16-popper-core-design.md#9-phase-1-verifiers-this-repo).

Falsification takes two steps: `commitChallenge` posts a salted hash and a deposit, then `revealAndFalsify` shows the proof,
at the earliest 10 minutes after the commit and at the latest 24 hours after that
([commitChallenge L271](../../src/PopperRegistry.sol#L271),
[revealAndFalsify L296](../../src/PopperRegistry.sol#L296),
[COMMIT_MATURITY L53](../../src/PopperRegistry.sol#L53)). This stops copied commitments. It does not remove sequencer
censorship, transaction-ordering risk or front-running of state-only verifiers.

## Extensions

The contracts in [extensions](../../extensions) are outside the core on purpose: they are second-order products, they are
compiled under their own Foundry profile ([foundry.toml](../../foundry.toml), `[profile.extensions]`), and the registry has
no reference to them. They hold no special rights. A bug in one can lose what you put into it, but it cannot change the
registry's rules. They are unaudited. Which review wave each one needs is in
[trust-model.md](trust-model.md#release-gates-that-are-still-open); see also
[what using one means](trust-model.md#i-use-an-extension) and [extensions/README.md](../../extensions/README.md).

| Contract | Role |
|---|---|
| [PopperTrustGate.sol](../../extensions/PopperTrustGate.sol) | stateless policy check another contract can call or inline |
| [HuntPool.sol](../../extensions/HuntPool.sol), [HuntCommitEscrow.sol](../../extensions/HuntCommitEscrow.sol) | pooled side bounty on one bond, one escrow per commit |
| [CoUnderwritingPool.sol](../../extensions/CoUnderwritingPool.sol) | shared collateral with a first-loss tranche |
| [RegistrySolvencyFalsifier.sol](../../extensions/RegistrySolvencyFalsifier.sol) | a verifier for the claim that the registry can cover its ledger |

## The static client

No build step, no server, no dependencies. [index.html](../../client/index.html) loads ES modules from
[client/js](../../client/js) under a strict content security policy, and [badge.html](../../client/badge.html) renders a
text badge for one bond. [pages.yml](../../.github/workflows/pages.yml) publishes exactly those files, `css/`, `js/` and
[tiers.json](../../client/tiers.json).

| Module group | Modules |
|---|---|
| Encoding and hashing | [abi.js](../../client/js/abi.js), [bytes.js](../../client/js/bytes.js), [keccak.js](../../client/js/keccak.js), [address.js](../../client/js/address.js), [format.js](../../client/js/format.js), [rlp.js](../../client/js/rlp.js), [mpt.js](../../client/js/mpt.js) |
| Reading the chain | [rpc.js](../../client/js/rpc.js), [registry.js](../../client/js/registry.js), [sources.js](../../client/js/sources.js), [yield-reads.js](../../client/js/yield-reads.js), [tx-status.js](../../client/js/tx-status.js), [ext-read.js](../../client/js/ext-read.js) |
| Trust labels and warnings | [tiers.js](../../client/js/tiers.js), [phase1.js](../../client/js/phase1.js), [assess.js](../../client/js/assess.js), [claims.js](../../client/js/claims.js) |
| Lifecycle logic | [actions.js](../../client/js/actions.js), [timeline.js](../../client/js/timeline.js), [metrics.js](../../client/js/metrics.js), [preflight.js](../../client/js/preflight.js), [conditions.js](../../client/js/conditions.js), [deadlines.js](../../client/js/deadlines.js), [account.js](../../client/js/account.js), [discover.js](../../client/js/discover.js), [prepare.js](../../client/js/prepare.js) |
| Claim and hunt | [claim-build.js](../../client/js/claim-build.js), [claim-doc.js](../../client/js/claim-doc.js), [release-manifest.js](../../client/js/release-manifest.js), [proof-check.js](../../client/js/proof-check.js), [commit.js](../../client/js/commit.js), [commit-backup.js](../../client/js/commit-backup.js), [commit-lookup.js](../../client/js/commit-lookup.js), [hunt-journal.js](../../client/js/hunt-journal.js) |
| Unsigned output | [claimant.js](../../client/js/claimant.js), [tx-export.js](../../client/js/tx-export.js), [ext-tx-export.js](../../client/js/ext-tx-export.js), [create-tx.js](../../client/js/create-tx.js), [extensions-abi.js](../../client/js/extensions-abi.js) (generated) |
| Certificates | see [the pipeline](#the-certificate-pipeline) |

The pages you can reach today, from [app.js](../../client/js/app.js): the bond list, a bond's detail, the claimant command
builder, the hunt page, the certificate check ([views-cert.js](../../client/js/views-cert.js)) and transaction status.
Seven more pages are registered in [routes.js](../../client/js/routes.js) and linked from the section menu:
[views-account.js](../../client/js/views-account.js), [views-deadlines.js](../../client/js/views-deadlines.js),
[views-discover.js](../../client/js/views-discover.js), [views-prepare.js](../../client/js/views-prepare.js),
[views-create.js](../../client/js/views-create.js), [views-extensions.js](../../client/js/views-extensions.js) and
[views-verify.js](../../client/js/views-verify.js).
`routes.js` is the registry for such pages: a new one is a single `registerRoute()` call there, and `app.js` asks the
registry for the page, its menu link and its stop function. An address that matches no page shows "No such page". These
seven were added after the audit scope was drawn up: whether an audit wave covers them is an open owner decision.

**The two-source read rule** ([sources.js](../../client/js/sources.js)). With two endpoints the client pins both to one block
and compares what it decoded. Different answers are shown as an error and no data. A read that failed on either side is "could
not cross-check", never agreement. Two URLs on one host count as one source, and one source is never green. Even two agreeing
endpoints that came from a link are capped at amber, unless you saved them yourself or the
host's `tiers.json` lists them.

**What the page can do:** read bonds, show warnings, compute a commit hash locally, make a salt and offer a backup download,
build claim parameters, print `cast` commands, export unsigned transactions, and follow a transaction hash.

**What it cannot do:** connect a wallet, sign, send or broadcast, scan for event logs, or keep a server side record.
Following a transaction hash reads the logs inside that one receipt, and nothing asks a node for a range of logs. A test fails
when a send or wallet call shows up in the source ([security.test.js](../../client/test/security.test.js)). That says
nothing about a modified copy on somebody else's host.

## The operator tools

The programs in `tools/` are Node 22 programs with no npm dependencies, plus one Python script in `tools/py`. `verify-deployment.mjs`, `verify-extension.mjs` and `build-manifest.mjs` compare against your own `forge build`, and `rehearse-local.mjs` needs Foundry
itself. None of them takes a private key, and none sends a transaction on a network you point it at. The one that sends,
[rehearse-local.mjs](../../tools/rehearse-local.mjs), only talks to a throwaway local node it starts itself.
Run any of them with `--help`.

| Role | Tools |
|---|---|
| Claimant | [popper-claim.mjs](../../tools/popper-claim.mjs), [popper-claim-doc.mjs](../../tools/popper-claim-doc.mjs), [popper-release.mjs](../../tools/popper-release.mjs), [popper-bond.mjs](../../tools/popper-bond.mjs), [popper-backup.mjs](../../tools/popper-backup.mjs), [popper-cli.mjs](../../tools/popper-cli.mjs) |
| Hunter | [popper-hunt.mjs](../../tools/popper-hunt.mjs), [popper-cli.mjs](../../tools/popper-cli.mjs), [popper-journal.mjs](../../tools/popper-journal.mjs), [popper-pools.mjs](../../tools/popper-pools.mjs) |
| Keeper and watcher | [popper-keeper.mjs](../../tools/popper-keeper.mjs), [watch-bonds.mjs](../../tools/watch-bonds.mjs), [solvency-witness.mjs](../../tools/solvency-witness.mjs) |
| Transaction hand-off | [popper-tx.mjs](../../tools/popper-tx.mjs), [popper-track.mjs](../../tools/popper-track.mjs) |
| Extension calls | [popper-ext-tx.mjs](../../tools/popper-ext-tx.mjs), [popper-pool-keeper.mjs](../../tools/popper-pool-keeper.mjs) |
| Checking your setup | [popper-doctor.mjs](../../tools/popper-doctor.mjs), [popper-config-check.mjs](../../tools/popper-config-check.mjs) |
| Certificates | [popper-cert.mjs](../../tools/popper-cert.mjs), [popper-verify.mjs](../../tools/popper-verify.mjs), [popper-verify-current.mjs](../../tools/popper-verify-current.mjs), [popper-anchor.mjs](../../tools/popper-anchor.mjs), [popper-cert-manifest.mjs](../../tools/popper-cert-manifest.mjs) |
| Deployment and evidence | [deploy-plan.mjs](../../tools/deploy-plan.mjs), [deploy-plan-extensions.mjs](../../tools/deploy-plan-extensions.mjs), [verify-deployment.mjs](../../tools/verify-deployment.mjs), [verify-extension.mjs](../../tools/verify-extension.mjs), [target-probe.mjs](../../tools/target-probe.mjs), [build-manifest.mjs](../../tools/build-manifest.mjs), [deploy-evidence.mjs](../../tools/deploy-evidence.mjs) |

Flags and exit codes are in [tools/README.md](../../tools/README.md) and the generated [reference/cli.md](../reference/cli.md).

Deployment itself is a Foundry script, [Deploy.s.sol](../../script/Deploy.s.sol), which creates the registry and the four
verifiers. On a real network a person runs it. Of the tools, only `rehearse-local.mjs` runs it, against its own local node.

## The certificate pipeline

A certificate is a file with Merkle proofs showing what the registry stored about one bond at one block. It never shows that
the claim is true. Format: [certificate-format.md](../reference/certificate-format.md).

```mermaid
flowchart LR
    N[Node with eth_getProof] --> E[popper-cert export]
    E --> F[certificate file]
    A[block hash and registry address from somewhere else] --> K[certificate.js verifyCertificate]
    F --> K
    K --> P[verdict]
    P --> Q[report, compare, manifest]
    B[popper-anchor, newer trusted hash] --> A
```

- [certificate.js](../../client/js/certificate.js) is the one parser and verifier.
- [cert-formats.js](../../client/js/cert-formats.js) dispatches by format version and [cert-report.js](../../client/js/cert-report.js)
  lays a verdict out as separate questions.
- [cert-evidence.js](../../client/js/cert-evidence.js) goes from the contents of the files (certificate, registry code,
  block anchor, current-state result, manifest) to that report. `popper-verify` uses it, and it runs in a browser too.
- [code-check.js](../../client/js/code-check.js) with [registry-code.js](../../client/js/registry-code.js) checks a runtime
  bytecode against the frozen build.
- [ext-code-check.js](../../client/js/ext-code-check.js) with [extensions-code.js](../../client/js/extensions-code.js) does
  the same for the extension contracts, against the local unaudited build.
- [cert-compare.js](../../client/js/cert-compare.js), [cert-manifest.js](../../client/js/cert-manifest.js) and
  [block-anchor.js](../../client/js/block-anchor.js) compare two proven verdicts, list certificates together, and carry trust
  from a newer block hash back to an older one.

The reader has to bring the block hash and the registry address. Without them the verdict is not `PROVEN`.

The same `verifyCertificate` runs behind `popper-cert verify`, `popper-verify report` and the `#/certificate` page.
[popper_cert_verify.py](../../tools/py/popper_cert_verify.py) is a second verifier in Python that shares no code with it, only
the format specification. [popper-verify-current.mjs](../../tools/popper-verify-current.mjs) asks a node what the bond looks
like now, which a certificate cannot say. See [the certificate guide](certificate-verification.md).

## SDK and schemas

[sdk/index.mjs](../../sdk/index.mjs) re-exports the portable client modules under namespaces, so integrators use the same code
as the page. It is not published anywhere and has no compatibility promise ([sdk/README.md](../../sdk/README.md)). Small
sample programs are in [examples](../../examples/README.md). [docs/schemas](../schemas/README.md) holds JSON Schemas for
certificates, backups, unsigned transactions, Safe batches and tool output, checked by
[json-schema.js](../../client/js/json-schema.js). A file that passes a schema is well formed, not verified.

## Data flow: create a bond

```mermaid
sequenceDiagram
    actor C as Claimant
    participant T as Page or popper-claim and popper-bond
    participant N as RPC endpoints
    participant W as Wallet
    participant R as PopperRegistry
    participant V as Vault
    C->>T: claim text, verifier, vault, amounts
    T->>T: encode claimParams, hash the claim text
    T->>N: optional preflight reads
    T-->>C: unsigned transactions or cast commands
    C->>W: review
    W->>N: approve the asset
    W->>N: createBond
    N->>R: createBond
    R->>V: deposit
    V-->>R: shares, measured by balance
    Note over R: ACTIVE, BondCreated event
```

References: [claim-build.js](../../client/js/claim-build.js), [claim-doc.js](../../client/js/claim-doc.js),
[preflight.js](../../client/js/preflight.js), [createBond L108](../../src/PopperRegistry.sol#L108). The registry does not call
`validateClaim`, so a claim that no proof can falsify is accepted.

## Data flow: falsify a bond

```mermaid
sequenceDiagram
    actor H as Hunter
    participant T as popper-cli
    participant N as RPC endpoints
    participant W as Wallet
    participant R as PopperRegistry
    participant F as Verifier
    H->>T: proof file
    T->>T: make salt, write the backup, check the proof if given an RPC
    T-->>H: commit command, only a hash
    H->>W: review
    W->>N: commitChallenge with the deposit
    N->>R: commitChallenge
    Note over H,R: wait at least 10 minutes, at most 24 hours more
    H->>T: hunter reveal with the backup
    T->>N: is the commit revealable
    T-->>H: reveal command, carries the proof
    H->>W: review
    W->>N: revealAndFalsify
    N->>R: revealAndFalsify
    R->>F: isFalsified
    F-->>R: true
    Note over R: FALSIFIED, credits written, BondFalsified event
    H->>W: withdrawShares and withdrawEth
    W->>N: pull the credits
```

References: [proof-check.js](../../client/js/proof-check.js) (a local pass is not acceptance on chain),
[commit.js](../../client/js/commit.js), [popper-cli.mjs](../../tools/popper-cli.mjs),
[revealAndFalsify L296](../../src/PopperRegistry.sol#L296), [_slash L327](../../src/PopperRegistry.sol#L327). Use `popper-cli`
with `--rpc` for the reveal: it checks the timing before it prints. Without `--rpc` it refuses unless you add `--offline`, and
`--force` turns a failed check into a warning. `popper-tx.mjs export revealAndFalsify` follows the same rule
([reveal-rule.mjs](../../tools/lib/reveal-rule.mjs)). The pooled `popper-pools.mjs hunt reveal` is different: without `--rpc`
it still prints, with an "offline ... not checked" warning, and it has no `--offline` flag. The proof must not reach an RPC
before the reveal itself.

## Trust boundaries

What each one costs you is in [trust-model.md](trust-model.md). This table only names them.

| Boundary | Crossing it means trusting | Detail |
|---|---|---|
| Your reader to the RPC endpoints | that they are independent and honest about the chain | [browser client](trust-model.md#i-use-the-browser-client) |
| Your browser to the host of the page | the JavaScript and `tiers.json` it serves | [browser client](trust-model.md#i-use-the-browser-client) |
| You to the registry address | that it really is this bytecode | [checking a deployment](trust-model.md#checking-a-deployment) |
| The registry to a vault and asset | a third party's contracts | [relying on a bond](trust-model.md#i-rely-on-somebody-elses-bond) |
| The registry to a verifier | that "true" means what the claim says | [creating a bond](trust-model.md#i-create-a-bond) |
| Your proof to the public chain | the ordering of your reveal | [hunting](trust-model.md#i-hunt) |
| A certificate file to its reader | a block hash and address from another source | [verifying](trust-model.md#i-verify-a-certificate) |
| You to an extension | its own unaudited code | [extensions](trust-model.md#i-use-an-extension) |

## Where the SPEC and the code disagree

[lifecycles.md](lifecycles.md#where-the-spec-and-the-code-disagree) lists the state, timing and payout differences. The ones
that change the architecture:

| SPEC says | The code does |
|---|---|
| [SPEC 8.2](../SPEC.md): the client rebuilds bonds from registry logs | The page reads state by id and no logs ([registry.js](../../client/js/registry.js)). The keeper and watcher tools do read logs |
| [SPEC 8.2](../SPEC.md): the client sends the commit and reveals by itself | It never sends anything ([security.test.js](../../client/test/security.test.js)) |
| [SPEC 8.1](../SPEC.md): a zkVM verifier adapter is part of Phase 1 | `src/` has no zkVM adapter. The fourth verifier is [OnChainInvariantFalsifier](../../src/falsifiers/OnChainInvariantFalsifier.sol) |
| [SPEC 8.1](../SPEC.md): Solidity `^0.8.24` | The registry is pinned to `0.8.28` ([pragma L2](../../src/PopperRegistry.sol#L2)) |
