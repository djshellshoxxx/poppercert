# What you are trusting

This page answers one question per role: what am I trusting when I create a bond, rely on one, hunt one, verify a
certificate, use the browser client, or use an extension? It describes the code in this repository. Nothing is
deployed, no human audit has been done, and the [release gates](#release-gates-that-are-still-open)
are open. The diagrams and every timing constant are in [lifecycles.md](lifecycles.md). The threat list with severities
is in [the threat model](../threat-model.md).

If this page and the Solidity source disagree, the source wins. If `docs/SPEC.md` and the source disagree, the source wins
too; the cases that matter for timing, payouts and states are listed in
[lifecycles.md](lifecycles.md#where-the-spec-and-the-code-disagree), and every deviation is in
[design section 5](../superpowers/specs/2026-12-16-popper-core-design.md#5-decisions-d-and-deviations-from-spec-v).

## The one sentence to remember

"Not falsified so far" means: up to the block you looked at, nobody has made the bond's verifier return true through a
reveal. It is not proof that the claim is true, and it does not say that anybody looked. Survival capital-seconds measure
capital times time at risk, not diligence ([section 4 of the threat model](../threat-model.md#4-the-three-mechanism-design-risks-named-by-the-owner)).

## How to read the tables

| How it holds | Meaning |
|---|---|
| Contract code | The registry enforces it. No party can waive it, given correct code and a host chain that executes the EVM correctly |
| Cryptography | It rests on keccak-256 or secp256k1, plus the code that checks the hash or signature |
| Economic assumption | It holds only if people act on their incentives. Nothing enforces it |
| External dependency | It rests on something outside this repository's contracts: a vault, an RPC, a sequencer, a web host |
| Unresolved risk | Known, documented and not fixed. You carry it |

Line numbers point at `src/`, which is frozen. Other files are still being edited, so they are cited by section, table row or
function name.

## I create a bond

| Property | How it holds | Evidence | What would break it |
|---|---|---|---|
| Nobody can change the rules, pause the registry, or take your bond by privilege. There is no owner, proxy, pause, setter or allowlist | Contract code | [PopperRegistry L14-L24](../../src/PopperRegistry.sol#L14-L24), [FEE_SINK L73-L76](../../src/PopperRegistry.sol#L73-L76); [design section 2](../superpowers/specs/2026-12-16-popper-core-design.md#2-goals-non-goals-anti-goals) | A deployment that is not this code. Run `tools/verify-deployment.mjs` against the address, see [below](#checking-a-deployment) |
| Fees are fixed: 10% of recognised yield and 3% of slashed shares. With an honest vault price the yield fee never eats into principal | Contract code | [YIELD_FEE_BPS L31](../../src/PopperRegistry.sol#L31), [SLASH_FEE_BPS L32](../../src/PopperRegistry.sol#L32), [_skim L565-L596](../../src/PopperRegistry.sol#L565-L596), [_slash L327-L345](../../src/PopperRegistry.sol#L327-L345) | A vault whose `convertToAssets` can be pushed up for a moment: the fee is then charged on yield that was never there, up to about 2.47% of the mark per call after a long idle gap ([threat T8](../threat-model.md#3-threats)) |
| Fees go to `FEE_SINK`, which is set at deployment and cannot be changed. The sink only receives credits; it has no function that reaches a bond | Contract code | [FEE_SINK L73](../../src/PopperRegistry.sol#L73), [sweepFees L406-L412](../../src/PopperRegistry.sol#L406-L412); [threat T18](../threat-model.md#3-threats) | A wrong address at deployment. It can never be corrected |
| You can always start unbonding while the bond is `ACTIVE`, and nobody else can start it for you | Contract code | [initiateUnbond L222-L231](../../src/PopperRegistry.sol#L222-L231) | Losing the claimant key. There is no transfer, cancel or recovery ([design D18](../superpowers/specs/2026-12-16-popper-core-design.md#5-decisions-d-and-deviations-from-spec-v)) |
| After the unbonding time and any holdback, anyone can settle, and the shares are credited to you even if the vault's views fail | Contract code | [settle L236-L252](../../src/PopperRegistry.sol#L236-L252); [design D14](../superpowers/specs/2026-12-16-popper-core-design.md#5-decisions-d-and-deviations-from-spec-v), [design D16](../superpowers/specs/2026-12-16-popper-core-design.md#5-decisions-d-and-deviations-from-spec-v) | Too little gas: a starved call reverts instead of being tolerated, [InsufficientGas L30](../../src/libraries/SafeCalls.sol#L30) |
| Until `settle` has actually run, the whole bond can be taken by a valid reveal, also after the unbonding time has passed | Contract code | [revealAndFalsify L296-L313](../../src/PopperRegistry.sol#L296-L313) | Nothing. Plan for it: settle as soon as you can |
| What you get back is vault shares, and they are worth what the vault says and pays | External dependency | [withdrawShares L380-L389](../../src/PopperRegistry.sol#L380-L389), [_sendShares L513-L518](../../src/PopperRegistry.sol#L513-L518); [threat T2](../threat-model.md#3-threats), [threat T10](../threat-model.md#3-threats) | A vault that loses money, freezes, or has a share token that reverts, taxes or rebases on transfer. The credit stays recorded, but you cannot move it |
| You picked a verifier that says yes only to real counterexamples | Unresolved risk | [createBond L108-L142](../../src/PopperRegistry.sol#L108-L142) checks for code and rejects an EIP-7702 delegated account, nothing more; [threat T3](../threat-model.md#3-threats) | A bug or a back door in the verifier. The registry pays out on any clean `true` |
| Your `claimParams` make sense to the verifier | Unresolved risk | The registry never calls `validateClaim`, it is not part of [isFalsified L14](../../src/interfaces/IFalsifier.sol#L14). It is a lint you or a client can run | A malformed claim is accepted and stored for good. A lint that passes still cannot see an over-long canary secret or a wrong target, [LINT L13-L17](../../src/falsifiers/CanaryPreimageFalsifier.sol#L13-L17), [validateClaim L51-L58](../../src/falsifiers/OnChainInvariantFalsifier.sol#L51-L58) |

## I rely on somebody else's bond

| Property | How it holds | Evidence | What would break it |
|---|---|---|---|
| The claim is true | Unresolved risk | No contract, tool or certificate here shows it. See [the one sentence](#the-one-sentence-to-remember) and section 1 of [the threat model](../threat-model.md) | It was never established in the first place |
| The bond has not been falsified so far, under this verifier | Contract code | `FALSIFIED` is written only by [_slash L327-L345](../../src/PopperRegistry.sol#L327-L345), and `getBond` returns the stored state, [getBond L419-L421](../../src/PopperRegistry.sol#L419-L421) | An RPC that lies about the state, or reading an old block |
| Somebody would have falsified it if it were false | Economic assumption | [section 4 of the threat model](../threat-model.md#4-the-three-mechanism-design-risks-named-by-the-owner) on attention and on the price of silence | Checking is expensive and pays nothing while the claim holds. A holder of the proof may earn more by keeping quiet |
| Falsifying their own bond is costly for the claimant | Economic assumption | [threat T1](../threat-model.md#3-threats); the cost is the 3% fee plus the burned tranche, [_slash L327-L345](../../src/PopperRegistry.sol#L327-L345) | On canary, key compromise and signed release claims the insider can always do it, and is out after about 10 minutes instead of the unbonding period. The same goes for an on-chain invariant whose target the claimant can move |
| The verifier can return true at all | Unresolved risk | [threat T3](../threat-model.md#3-threats); the registry judges no verifier | An unknown verifier may never return true. Then the bond is theatre, whatever its size. Read the verifier's source and compare its code hash |
| The verifier still has the code it had at creation | Contract code | [_requireFalsified L316-L324](../../src/PopperRegistry.sol#L316-L324), [commitChallenge L271-L291](../../src/PopperRegistry.sol#L271-L291); [threat T4](../threat-model.md#3-threats) | While the code differs, commits and reveals revert, so the bond cannot be falsified. Check it: a pinned hash that no longer matches makes the bond worthless as a signal |
| The code hash pins the behaviour | Unresolved risk | [CAVEATS L22-L27](../../src/falsifiers/OnChainInvariantFalsifier.sol#L22-L27); [threat T1](../threat-model.md#3-threats) | A code hash does not cover storage, a proxy's implementation, or other contracts that the verifier or its target calls |
| The bonded amount is really worth the number shown | External dependency | [slashableAssets L449-L452](../../src/PopperRegistry.sol#L449-L452) asks the vault; [_deposit L523-L557](../../src/PopperRegistry.sol#L523-L557) books principal at the vault's own price | A claimant's own vault and token. The number then means nothing. Rely only on vaults and assets you know |
| The amount at stake never drops below the principal | Unresolved risk | [harvestYield L184-L214](../../src/PopperRegistry.sol#L184-L214); [threat T8](../threat-model.md#3-threats) | A price spike lets the claimant harvest up to about 22.2% of the mark per call after a long idle gap. The only trace is a `YieldHarvested` event; no unbonding starts |
| You get paid if the claim turns out false | Unresolved risk | [_slash L327-L345](../../src/PopperRegistry.sol#L327-L345) credits the hunter, the sink and the burn address, nobody else | A bond is not insurance. There is no path that pays a user who relied on the claim |

## I hunt

| Property | How it holds | Evidence | What would break it |
|---|---|---|---|
| Nobody can use a copy of your commitment. Your address, the chain id, the registry and the bond id are inside the hash | Cryptography | [_commitHash L465-L473](../../src/PopperRegistry.sol#L465-L473), [revealAndFalsify L296-L313](../../src/PopperRegistry.sol#L296-L313); [design D8](../superpowers/specs/2026-12-16-popper-core-design.md#5-decisions-d-and-deviations-from-spec-v) | A keccak-256 break |
| Nobody can commit in advance to a proof they do not hold, because the digest is blinded with your salt | Cryptography | [commitChallenge L259-L271](../../src/PopperRegistry.sol#L259-L271); [design D23](../superpowers/specs/2026-12-16-popper-core-design.md#5-decisions-d-and-deviations-from-spec-v), [threat T5](../threat-model.md#3-threats) | A salt or proof that leaks before the reveal, for example by sending the real proof to an RPC |
| The first valid reveal takes the bond, and is credited in the same call without touching the vault or any token | Contract code | [revealAndFalsify L293-L313](../../src/PopperRegistry.sol#L293-L313), [_slash L326-L345](../../src/PopperRegistry.sol#L326-L345); [design D3](../superpowers/specs/2026-12-16-popper-core-design.md#5-decisions-d-and-deviations-from-spec-v) | Somebody else's reveal lands first. Your later reveal then reverts, and your deposit is refundable if the bond closed by your reveal deadline |
| You receive 82% to 97% of the shares, depending on the tranche, and your deposit back | Contract code | [MAX_TRANCHE_BPS L33](../../src/PopperRegistry.sol#L33), [hunterShares L332-L342](../../src/PopperRegistry.sol#L332-L342); [design D11](../superpowers/specs/2026-12-16-popper-core-design.md#5-decisions-d-and-deviations-from-spec-v) | Nothing in the split. What the shares are worth is the vault's business, as above |
| A reveal that reverts costs you no deposit by itself, and you can retry inside the window | Contract code | [revealAndFalsify L293-L313](../../src/PopperRegistry.sol#L293-L313); [design D9](../superpowers/specs/2026-12-16-popper-core-design.md#5-decisions-d-and-deviations-from-spec-v) | It still publishes the proof. A late or failed reveal puts the proof in public calldata, and from then on anyone can commit it |
| Your transaction is included in time | External dependency | [threat T11](../threat-model.md#3-threats); [design section 11c](../superpowers/specs/2026-12-16-popper-core-design.md#11c-known-residual-risks-documented-not-fixed-in-code) | A censoring or halted sequencer can run out the 24 hours reveal window. Commit-reveal does nothing against that, and the deposit is then burned |
| Nobody who orders transactions steals the proof | Unresolved risk | [COMMIT_MATURITY L268-L270](../../src/PopperRegistry.sol#L268-L270); [threat T12](../threat-model.md#3-threats) | A sequencer or builder can read your reveal, hold it back for the 10 minutes maturity, commit under its own address and reveal first |
| Your commit gives you an edge on a state-only verifier | Unresolved risk | [isFalsified L42-L52](../../src/falsifiers/OnChainInvariantFalsifier.sol#L42-L52) ignores the proof; [threat T5](../threat-model.md#3-threats) | It does not. Any mature commit wins when the state flips, so these claims can be front-run. The same goes for a proof built from public state, as with `RegistrySolvencyFalsifier` |
| A forced transaction through L1 is a safe fallback | Unresolved risk | [design section 11c](../superpowers/specs/2026-12-16-popper-core-design.md#11c-known-residual-risks-documented-not-fixed-in-code) | It is fine for a commit, which exposes only a hash. A forced reveal shows the proof for the whole delay |
| A proof that passes the local check will be accepted on chain | Unresolved risk | [proof-check.js](../../client/js/proof-check.js), header comment | A locally validated proof is not a proof accepted by the on-chain verifier. The local check says what it skipped, and the chain may have moved since |
| A verifier you do not know is worth a deposit | Unresolved risk | [threat T3](../threat-model.md#3-threats) | It may answer differently to the registry than to your simulation, or never return true. You risk the deposit |
| The commit deposit is refunded if the bond closed by your reveal deadline or the verifier's code hash changed | Contract code | [resolveCommit L351-L373](../../src/PopperRegistry.sol#L351-L373) | Nothing pays it out by itself: call `resolveCommit`, then `withdrawEth`. A verifier that reverts or never returns true is no ground for a refund: without a valid reveal in time the deposit is burned |
| The bond is still as large when your reveal lands as when you committed | Unresolved risk | [threat T8](../threat-model.md#3-threats): `harvestYield` is not blocked by a pending commit | The claimant sees your commit and harvests recognised yield first |

## I verify a certificate

A certificate is a file with Merkle proofs. The verifier is `verifyCertificate` in
[certificate.js](../../client/js/certificate.js). `tools/popper-cert.mjs` and `tools/popper-verify.mjs` are command lines
around it, and the client page `#/certificate` runs it in your browser.
[A second verifier in Python](../../tools/py/popper_cert_verify.py) shares no code with it, only
[the format specification](../reference/certificate-format.md), so a mistake there would sit in both. In the browser you also
trust whoever hosts the page.

| Property | How it holds | Evidence | What would break it |
|---|---|---|---|
| Status `PROVEN` means: at one block, this registry address stored exactly this bond | Cryptography | `proveFacts` and `verifyCertificate` in [certificate.js](../../client/js/certificate.js) recompute every hash from the block header down | A block hash that is not from the chain you think, or a keccak-256 break |
| The block hash belongs to the real chain | External dependency | You supply it. Without one the status is `UNANCHORED` | Taking the hash from the file's author, or from an RPC that lies. With `--rpc` you trust those nodes for it |
| The block is final | External dependency | Not checked. `popper-cert export` stays a few blocks below the head by default, which is not finality | A reorganisation after the export. Use a block your own node calls finalised |
| The registry is the canonical one | External dependency | You supply the address. Without it the status is `UNKNOWN_REGISTRY` | A look-alike contract with forged storage. A matching code hash alone does not settle it |
| The chain id is right | Unresolved risk | It is only declared in the file and listed under `unproven` | Nothing in a block header names the chain. The chain is the one your trusted hash came from |
| The bond is still in that state now | Unresolved risk | Later blocks are listed under `unproven` | The bond may have been challenged, falsified or withdrawn one block later |
| The bond's value in assets | External dependency | `slashableAssets` is listed under `unproven`: the vault computes it, the registry does not store it | Same as for any vault value |
| The claim is true | Unresolved risk | `CLAIM_STATEMENT`, shown with every verdict | A certificate proves registry state, never the claim |

## I use the browser client

| Property | How it holds | Evidence | What would break it |
|---|---|---|---|
| The page is the page in this repository | External dependency | [threat T17](../threat-model.md#3-threats) | Whoever hosts it can serve different JavaScript, and then no other row in this table holds. Host it yourself or compare hashes |
| It never signs or sends. There is no wallet code, only text and unsigned data for your own tools | External dependency | [security.test.js](../../client/test/security.test.js) is a test that fails when a send or wallet call appears in the source | A modified copy. Read what you sign, in the wallet that signs it |
| Your proof and salt stay in the browser | External dependency | Hashes are computed locally in [commit.js](../../client/js/commit.js) | A modified copy, a hostile browser extension, or a leaked backup file. Anyone with the backup has the proof |
| The chain data is right | External dependency | Two sources are pinned to one block and compared, [sources.js](../../client/js/sources.js). If they answer differently the page shows an error and no data. One source alone is never green | Two endpoints that lie in the same way, or that share a backend. Two URLs on one host count as one source |
| A read that failed is not a pass | External dependency | `compareViews` in [sources.js](../../client/js/sources.js): a transport error is "could not cross-check", never agreement | A modified copy |
| `tiers.json` cannot hide what is known about the four phase-1 verifiers | External dependency | `effectiveRisk` in [tiers.js](../../client/js/tiers.js) starts from the hardcoded [phase1.js](../../client/js/phase1.js) and the file can only add risk flags to that | The same host serves both files, so this protects you from a bad list, not from a bad host |
| A label from `tiers.json` means something was vetted | Unresolved risk | The file is controlled by the host. Listing a registry, verifier or vault removes the "unknown", "unaudited" or "unvetted" warning for it, and an entry in `rpcs[]` makes an endpoint that arrived in a link count as trusted | An entry you did not check. For contracts, compare the address and the locally computed code hash that are shown beside every label |
| The code hash check proves what is deployed | External dependency | The client hashes the code itself, but the code comes from the RPC | A lying RPC. For anything that matters use your own node |

The command line tools in `tools/` hold no keys, and the ones that read a chain report it when two endpoints disagree. With one
`--rpc` you trust that one endpoint. They are read-only, with one exception: `tools/rehearse-local.mjs` does send transactions,
but only to a throwaway local node that it starts itself. It takes no RPC URL.

## I use an extension

The contracts in `extensions/` are separate from the core. They are compiled under their own profile, the registry does not
know they exist, and they have no special rights in it. They are unaudited, and so are the tools around them. Read the threat
notes in [extensions/README.md](../../extensions/README.md) before you put anything into one.

| Property | How it holds | Evidence | What would break it |
|---|---|---|---|
| A bug in an extension cannot change the registry's rules or reach bonds that do not belong to that extension | Contract code | Nothing in `src/` refers to an extension, and every permission in the registry follows from the caller's address, [NotClaimant L187](../../src/PopperRegistry.sol#L187), [NotClaimant L225](../../src/PopperRegistry.sol#L225), [withdrawShares L380-L383](../../src/PopperRegistry.sol#L380-L383); [design section 4a](../superpowers/specs/2026-12-16-popper-core-design.md#4a-who-owns-the-collateral-inside-a-bond) | A bug in the core itself. Your deposit inside the extension is a separate matter: an extension bug can lose it |
| The extensions have no owner, pause or upgrade path | Contract code | [extensions/README.md](../../extensions/README.md). `tools/verify-deployment.mjs` covers the registry and the four phase-1 verifiers; `tools/verify-extension.mjs` compares one deployed extension with your own build | A deployment that is not this code. A match says it is the local build, which is unaudited, not that the constructor or the pointed-at token, vault or bond are good |
| `PopperTrustGate`: a passing policy means a good bond | Unresolved risk | Its notes in [extensions/README.md](../../extensions/README.md) | It checks only the fields you set. Without a pinned claim hash it accepts a claim nobody can falsify. A policy with a minimum amount and no pinned vault fails every bond, and the gate does not judge the vault you do pin |
| `HuntPool`: your pledge rewards an honest hunter | Unresolved risk | Its notes in [extensions/README.md](../../extensions/README.md) | On an insider-provable claim the claimant can collect it through a burner address. Pledges have no early exit |
| `CoUnderwritingPool`: the first-loss part protects you | Unresolved risk | Its notes in [extensions/README.md](../../extensions/README.md) | It covers the yield fee only, neither a slash nor a vault loss. A sponsor who can falsify the claim can take the pool's collateral. Until the launch an underwriter can take its stake back with `withdrawUnderwriting`, and the funding period has a fixed maximum, but the sponsor picks the launch moment |
| `RegistrySolvencyFalsifier`: no slash means the registry is solvent | Unresolved risk | Its notes in [extensions/README.md](../../extensions/README.md) | A witness has a size limit, so a shortfall can be too spread out to show. A failed witness is not proof of solvency |

## Checking a deployment

The source has no admin, but you use an address, not the source. `tools/verify-deployment.mjs` checks a given address:
the runtime bytecode against your own build, empty proxy and owner storage slots, no delegation designator, no opcode that
could delegate, create or self-destruct, and the constants and immutables as every endpoint reports them.

- Build the repository yourself first. The tool compares against your local artifacts.
- Give it two independent endpoints, `--chain`, `--fee-sink`, both deposit bounds and the verifiers. Whatever you leave out is a
  warning, and `--strict` turns warnings into a failure.
- It checks that the code is this code. It does not check that this code is free of bugs, and it says nothing about a vault,
  a bond's claim, or an extension.

## Release gates that are still open

This is from [design section 11b](../superpowers/specs/2026-12-16-popper-core-design.md#11b-release-gates-za-6) and the [readiness record](../base-sepolia-runbook.md#readiness-record), both of which rule out real
value until every gate is closed.

| Gate | State |
|---|---|
| Two independent human audits of the final bytecode | Open. The reviews in this repository are AI-assisted preparation, not audits |
| Second audit wave, for the pools and `RegistrySolvencyFalsifier`, before they hold real value | Open. It also lists some of the operator tools and two deploy scripts. The rest are not in it: `popper-verify.mjs` and `popper-ext-tx.mjs` are in no wave. `PopperTrustGate` belongs to the first wave, with the core and `client/` ([design section 12](../superpowers/specs/2026-12-16-popper-core-design.md#12-owner-decisions-and-remaining-pre-mainnet-gates)) |
| Invariant campaign: at least 1,000,000 runs per property on the audit-freeze revision | Open. A run on an earlier snapshot does not count |
| Public testnet soak and bounty | Open |
| Reproducible build evidence for a deployed instance | Open. There is no deployed instance |
| Dogfood bond on the registry's own solvency | Open |
| Per-chain checks from [the deployment checklist](../deployment-checklist.md) | Open |
| Owner sign-off on the `FEE_SINK` address, and legal sign-off on fee routing | Open ([design section 12](../superpowers/specs/2026-12-16-popper-core-design.md#12-owner-decisions-and-remaining-pre-mainnet-gates)) |

Until then, treat everything here as unaudited software for testing. No page, tool or bond in this repository is
risk-free, and none of it is production-ready.
