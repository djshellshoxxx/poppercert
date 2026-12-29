# Threat model

Scope: `PopperRegistry`, the four phase-1 verifiers, and the static client. Section 3a, added later, covers the operator
tools in `tools/`. Written 2026-12-16 against the code in this repository. Decision ids (D, V, G) refer to
[the design](superpowers/specs/2026-12-16-popper-core-design.md); `A<n>` refers to
[the research implications](research/implications.md). **AI-assisted analysis, not an independent audit.** Items marked
*untested* are reasoning from the code and are listed so a test or a human reviewer can confirm or refute them. A
second adversarial review (section 7, [review-2.md](review-2.md)) changed T1, T3, T5, T7 to T10, T12 and T13. "Review 2"
finding ids (ACC-n, C1, V2, DCO-n, ...) are a separate namespace from the older review tags (ZA-n, CR-n, H-n) used in
the design.

## 1. What is protected

| Asset | Owner | Notes |
|---|---|---|
| Bonded vault shares | claimant until slashed or settled | custody is the registry; value depends on the vault |
| Hunter payout and commit deposit | hunter | ledger credits, pulled by the hunter |
| Fee stream | `FEE_SINK` | 10% of recognised yield, 3% of slashes; both constants and the sink are immutable |
| Protocol integrity | everyone | no admin key, no upgrade, no pause, no oracle; nothing to seize or switch off |
| Trust signal | readers of the client or a badge | the thing most likely to be attacked, because it is the thing that is monetised |

Not protected, by design: the *claim's truth*, the *verifier's quality*, the *vault's solvency*, and the *depth* of a
bond. A bond is a public, priced commitment. It is not insurance and not an audit.

## 2. Actors and trust

| Actor | Trusted for | Not trusted for |
|---|---|---|
| Registry code | everything below | nothing external |
| Claimant | nothing | choice of vault, verifier, claim, depth, unbonding, tranche, commit deposit |
| Hunter | nothing | honesty of commits; may grief with junk commits |
| Vault and asset | nothing | gas use, returndata, return values, reentrancy, solvency, share transferability |
| Verifier | determinism and purity are *assumed*, then bounded | fingerprinting, caller-dependence, mutable code, gas |
| `FEE_SINK` | receiving credits | nothing; it cannot reach bonds |
| RPC provider | nothing | the client cross-checks two endpoints and says what it compared |
| Sequencer / block builder | inclusion and ordering liveness | see T11 and T12: it can delay and reorder |
| Client host | serving unmodified static files | a malicious host can show anything; badge and tier data are non-authoritative |

## 3. Threats

Severity is the residual after the stated mitigation. "Core" means in `PopperRegistry`.

| ID | Threat | Mitigation | Residual |
|---|---|---|---|
| T1 | **Self-slash / insider-provable claims.** Claimant (or anyone holding the key or preimage) falsifies their own bond through a burner and exits in about 10 minutes, past the unbonding timelock, for roughly 3% plus the burn tranche. SPEC 5.2's "negative-EV" argument does not hold for Canary, KeyCompromise or SignedRelease, nor for an `OnChainInvariant` bond whose target the claimant controls or influences (an owner-set gauge, an upgradeable proxy, a multisig-controlled oracle): the claimant moves the value, a burner commits, and the bond is falsified about 10 minutes later (reproduced in review 2, V2). A codehash pin fixes code, not storage or the implementation behind a proxy | Tranche is burn-only (D12) so the claimant cannot route it to a friend (V11); forfeits are burned (D10, V10); the client labels `INSIDER-PROVABLE`; design section 9 says depth there measures commitment, not market-tested safety. The client cannot know who controls an invariant target, so it does not set `insiderProvable` for `OnChainInvariant` as a class (it is flagged flip-contestable); readers must check who can move the target value | **High, accepted and disclosed.** Not removable for those claim classes |
| T2 | **Hostile vault**: gas burn, returndata bomb, lying views, reentrancy, lying `deposit()` return, taxed or rebasing shares, fee-on-transfer asset | One assembly helper with a gas cap (500k), 63/64 gas floor and strict 32-byte decode (D14); every state-changing function `nonReentrant`; balance-diff checks on asset and shares, `deposit()` return must equal the measured delta, `asset()` pinned at creation (D22); `settle` tolerates view failure so the claimant can always exit; `withdrawShares` requires the balance to fall by exactly `amount` | **Medium.** The registry cannot make a vault's shares worth anything; a rug or a freeze of the underlying is the claimant's and hunter's risk. Vault tiering is client-side only. `sweepFees` and `withdrawShares` forward all remaining gas to the vault's share token (`balanceOf`, `transfer`); the 500k cap covers vault *views* only. Keepers must cap gas per call (a low-level call or try/catch with a gas limit) and sweep only vetted vaults. The registry deliberately does not cap it: a cap would turn honest hook-heavy share tokens into permanently stuck credits, a worse liveness failure than the griefing it prevents (review 2 I-5) |
| T3 | **Theater verifier** (can never be falsified) or a verifier that is caller-dependent | Codehash pinned at creation; client labels unaudited verifiers and runs the `validateClaim` lint. Hunters must read the verifier code and may simulate `isFalsified` with `from = registry` (and `tx.origin` a normal EOA); no single `eth_call` proves purity, and an unvetted verifier risks the commit deposit. RECOMMENDED for clients, NOT implemented in `client/` when review 2 was written: a best-effort `from = registry` probe (an earlier text said `from = verifier`, which is the wrong sender) | **Medium**, rated assuming no client probe. The core cannot judge a verifier's quality (G1: no allowlist) |
| T4 | **Verifier mutation**: metamorphic contract, `SELFDESTRUCT`+`CREATE2`, EIP-7702 delegation | `extcodehash` pinned and checked at `commitChallenge`, `revealAndFalsify` and `resolveCommit` (a changed hash refunds the hunter); `0xef0100` prefixed code rejected at creation | Low. Delegation set *after* creation changes the hash and is caught |
| T5 | **Front-running, copying or pre-committing a commit or reveal** | Hunter address and a salted digest of the proof are inside the commit hash (D8, D23): a copied commitment is useless, and a thief that does not hold the proof cannot compute any commitment that a later reveal of that proof would match; commitments are keyed `(hunter, hash)` so no one can squat another's hash; domain-separated by chain id and registry address. Hunters compute the digest offline and never send the proof to an RPC before the reveal | **Low** for verifiers whose proof stays secret until the reveal (Canary, KeyCompromise, SignedRelease) against an observer without ordering power (to steal, it must see the proof, commit, and keep the hunter's reveal out for 10 minutes, which takes ordering power). **Medium** for state-only verifiers (`OnChainInvariant` ignores the proof): any mature commit wins when the state flips and a hunter commit buys nothing (flip-contestable, section 9). **Medium** too for a verifier whose proof is built from public state (`extensions/RegistrySolvencyFalsifier`): the proof is not ignored, but the salted digest hides nothing, so anyone, the claimant's burner included, can keep a mature commit standing on a predictable witness and reveal first when a shortfall appears. **Not** against whoever orders transactions: see T12. *History:* before D23 the commit bound `keccak256(proof)`, which for Canary equals the public `claimParams` word; a thief holding no secret could park a standing commit and win by copying the secret from the hunter's reveal, with no delay and no ordering power (review 2 C1/V1, high, confirmed, fixed before deployment). This row used to read "Low against copying" |
| T6 | **Commit spam pinning settlement** | `holdUntil` caps the pin at one reveal window past the timelock (D16); each commit costs a deposit | Low. Worst case adds `MATURITY + REVEAL_WINDOW` to the minimum timelock |
| T7 | **Fee double-charge or fee dodge** | High-water-mark baseline (D4, V4); per-call property in design section 7; harvest takes only recognised yield (D21); the same unit of yield is charged once however often anyone calls skim | Low. Recognised yield per call is capped at `10000bps * min(gap, 90d) / year` of the mark (24.66% of the mark for any gap of 90 days or more), **not** "100%/year". Excess is deferred to later calls and what is still unrecognised at `settle` is forgone, so ordinary yield is under-charged if nobody calls `skimYield` for longer than ~90 days (example: 30%/year left unskimmed for two years charges 36% of the fee owed). Someone must call `skimYield` at least every ~90 days per bond, sooner for a vault above 100%/year; nothing on-chain pays the caller. A sink revenue leak only: no principal or hunter effect (review 2 ACC-2) |
| T8 | **Yield or price manipulation** (donation, flash loan, rebase) to inflate fees or to let the claimant harvest and hollow out the bond | Rate cap on recognised yield, with idle time clamped to 90 days (`MAX_SKIM_ELAPSED`); harvest bounded to recognised yield and to shares above `previewWithdraw(principal)`; amounts capped at `uint128` | **Medium** for vaults whose `convertToAssets` is flash-manipulable: the cap bounds, not removes, the effect (G4 holds only for manipulation-resistant vaults). **The bound has two legs per call after >= 90 days idle** (review 2 ACC-1): the fee leg is about 2.47% of the mark (to the sink), the harvest leg up to about 22.2% of the mark (about 17.8% of the shares, priced at the spiked price) to the claimant. Measured: 17.8% of shares to the claimant, 1.98% to the sink, 80.2% of the bond left after the price reverts, 62.4% left after four 90-day rounds (about 38% of the collateral per year at that cadence, each round needing a larger spike; up to about 63% per year in a continuous-cadence model, which is arithmetic, not a test). No `UnbondingStarted` signal. `harvestYield` is claimant-only: the claimant spends their own collateral and the harm falls on hunters (a smaller prize), wrapper underwriters and the sink. The remaining shares cover `principalAssets` only at the price seen inside the call. `harvestYield` is not gated by `isChallenged`, so a claimant who sees a public `ChallengeCommitted` can spike-harvest before the reveal lands (review 2 X-1): hunters must price depth on a vault with a manipulation-resistant `convertToAssets`. `MAX_SKIM_ELAPSED` and `MAX_YIELD_BPS_PER_YEAR` were **decided 2026-12-17: keep both** (Q12, design section 12 item 13). The alternatives considered: a 7-day clamp gives about 1.9% of the mark per call (fee about 0.19%, harvest about 1.7%) with the same annual bound but needs a keeper about every 7 days (T7); `MAX_YIELD_BPS_PER_YEAR = 5000` halves both legs but forgoes more sink fee on high-yield vaults |
| T9 | **Gas starvation of the verifier** to force a false "not falsified" | `gasleft() >= cap*64/63 + margin` or revert `InsufficientGas`; the callee always receives its full 300k | Low. The floor check alone needs about 315k left at the verifier call, and the total a reveal needs grows with the length of `claimParams` and of the proof. Against a verifier that spends its whole 300k cap, measured minimum transaction gas was 477k, 545k and 615k with `claimParams` of 32, 1,024 and 2,048 bytes. The 500,000 limit that the client and CLI use therefore covers short claims only; for long `claimParams` send more (800,000 covers the 2,048-byte maximum with a small proof). Below the need the reveal dies with an empty-data out-of-gas revert and no state change: it fails closed (no false negative, only lost gas), but a failed attempt in the last second of a window forfeits the deposit (review 2 C2) |
| T10 | **Liveness trap**: hostile contracts block `settle` or brick the registry; a hostile share token blocks share extraction | Falsify and settle write ledger credits only; pull payments; tolerant final skim; no loops over user data; no external call in commit, reveal, unbond, resolve | Low for `settle` and the registry: the ledger credit is always written. A reverting `FEE_SINK` or receiver blocks only its own pull. A vault whose share token reverts, taxes or rebases on transfer blocks `withdrawShares` and `sweepFees` for every credit holder of that vault, `FEE_SINK` and hunters included (the exact-balance check, D22); the credits stay recorded and are withdrawable again if the token behaves (review 2 I-4; vault risk, T2). `sweepFees` and `withdrawShares` forward all remaining gas to the share token: keepers cap gas per call and sweep only vetted vaults (T2, review 2 I-5) |
| T11 | **Sequencer or L1 censorship / delay** of a reveal | Reveal window is 24h; on a rollup a forced L1 path exists | **Medium, depends on the chain.** `REVEAL_WINDOW` must be sized against the forced-inclusion delay (A7, Q1); a forced *reveal* publishes the proof as calldata for the whole delay, a forced *commit* does not. Per-chain checks: [deployment-checklist.md](deployment-checklist.md) |
| T12 | **Ordering-authority proof theft** *(A5(i); modelled by the ordering-authority tests in `test/Registry.Sequencer.t.sol`)*: whoever orders transactions sees a reveal in plaintext, commits with their own address, withholds the hunter's reveal for at least `COMMIT_MATURITY` (10 minutes), then reveals first (first valid reveal wins, D3) | None in the core against this actor: any commit-reveal scheme whose proof is public at reveal time has this property, and a longer window does not help. D8 and D23 mean this is the only route for a thief that does not already hold the proof, because nobody can pre-commit to a proof they do not hold | **Medium for centralised sequencers.** Hunters on chains with a centralised sequencer should treat their payout as dependent on it. Before D23 (review 2 C1/V1, high) Canary needed no ordering power at all: a standing pre-commit built from the public `claimParams` word won with zero delay. A state-only verifier has no proof to steal: any mature commit wins (T5) |
| T13 | **Commit delayed past `unbondReadyAt`** gets no holdback (D16), so `settle` can run and the late commit refunds | Client implements the A11 unbonding-proximity warning (`UNBONDING_SOON` flag in list, detail, and badge when `unbondReadyAt - now <= forcedInclusionSeconds + 1h`, defaulting to 24h) and forced-inclusion guidance in the Hunt panel; hunters must still submit commits before the forced-inclusion window | Low, mitigated by client warning and documented |
| T14 | **Reveal races** between independent hunters | First valid reveal wins; later reveals revert `NotSlashable` (no state change, no deposit lost) | Low. Decided by ordering authority and priority fee |
| T15 | **Reentrancy through ETH or token callbacks** | `ReentrancyGuard` on every state-changing function; effects before interactions in pulls | Low. Views are unguarded: integrators must not read registry views inside a vault or asset callback they trigger (read-only reentrancy) |
| T16 | **Accounting overflow or rounding drift** | `uint128` ceiling on every stored amount, `mulDiv`, floors favour the claimant on fees and the hunter on payout dust; solvency and per-call fee properties are tested | Low |
| T17 | **Client spoofing** (hostile RPC, link-supplied RPCs, symbol or revert-text spoofing, stale render, unvetted vault shown as safe) | Two-endpoint cross-check at a pinned block; amber for link-supplied or single-source RPCs; symbols allow-listed; all chain text sanitised; no `innerHTML`; CSP meta; badge never prints an amount or symbol for an unvetted vault | **Medium.** The client is the highest-value target. A static host serving modified files defeats it; users should verify the hash of what they load |
| T18 | **Regulatory and custody exposure of `FEE_SINK`** | Pull-only credits; sink is an immutable address; ambiguity left to counsel (design section 12) | Not an engineering risk; owner and counsel decision (Q3) |

## 3a. Threats to the operator tools

The command line tools in `tools/` hold no keys and do not sign or send (`rehearse-local.mjs` is the one exception, and only
against a throwaway chain it starts itself). They do write and read secret files, take files somebody else wrote and print
transactions for you to sign. These entries describe what the tools in this repository do today. None of them has had a
human audit: `verify-deployment.mjs` is listed for audit wave 1, some others for wave 2, and the rest are in no audit wave
([tools/README.md](../tools/README.md)).
The per-task advice is in the [hunter quickstart](guides/hunter-quickstart.md), the
[claimant quickstart](guides/claimant-quickstart.md), the [extensions guide](guides/extensions-guide.md) and
[the trust model](guides/trust-model.md).

### OT1. Secret backup files (canary secret, commit backup with proof and salt)

- **What can go wrong:** someone reads the file and takes the bond or the hunt. A shared disk, a synced cloud folder or a
  backup service keeps copies you don't control. Or you lose it: a commit backup is the only copy of the salt.
- **Today:** `popper-claim.mjs` (`--generate-secret`, `proof`), `popper-cli.mjs hunter commit`, `popper-pools.mjs hunt commit`,
  `solvency-witness.mjs` and `popper-tx.mjs export revealAndFalsify` write these files with mode 0600 and refuse to
  overwrite one. `popper-backup.mjs verify`, `popper-journal.mjs` and `popper-config-check.mjs` warn when a backup is open
  to group or others. `popper-seal.mjs` makes an opt-in scrypt + AES-256-GCM encrypted copy (`seal`, `unseal`, `inspect`,
  mode 0600, never overwriting, passphrase read only from a file or descriptor) without changing existing tool defaults.
  For a lost commit backup, `popper-journal.mjs commits` and `popper-pool-keeper.mjs commits` can find
  the commit in the logs so it can be resolved.
- **What remains:** backup files written by the existing tools remain unencrypted by default (sealing with `popper-seal.mjs`
  is opt-in and leaves the unsealed source file on disk until you remove it), and nothing sets the mode of the folder they
  are in. The other tools that read a backup, the reveal commands included, do not look at its permissions. A mode means
  little on some filesystems, and a sync or backup agent running as you reads it anyway. `solvency-witness.mjs` writes into
  the current folder unless you give `--out`. A lost canary secret or commit backup cannot be rebuilt from the chain, and
  the commit can never be revealed.

### OT2. Proof or salt leaving your machine before the reveal

- **What can go wrong:** the proof or salt reaches an RPC endpoint, a process list, shell history, a log, a chat or a ticket,
  and someone else uses it first.
- **Today:** `popper-cli.mjs hunter commit` with `--rpc` checks the proof locally (for the known verifier kinds) and never puts
  it in a request. It prints only the salted commit hash. `solvency-witness.mjs` sends the proof to one place only, `--local-rpc`, which must be a loopback anvil or
  hardhat node. `popper-claim.mjs` takes secrets from a file or stdin. `popper-cli.mjs hunter reveal` needs `--rpc` or an
  explicit `--offline`, and with `--backup` the printed command reads the proof and salt from the file instead of holding
  them as text. `popper-ext-tx.mjs` exports no reveal and refuses `--safe` for `hunt.commit`. `deploy-evidence.mjs add`
  refuses files that look like they hold secrets (a plain text check that can miss things).
- **What remains:** when you run the printed reveal, the proof and salt are on the command line of `cast`, visible in a
  process list, and the endpoint you send it through sees them before it is mined (T12). `--salt` on `popper-cli.mjs` lands
  in shell history, so leave it out. A stray word typed as an argument can be echoed back, so never put a secret on a command
  line. Without `--rpc`, `popper-cli.mjs hunter commit` does not check the proof and only warns about that. `popper-pools.mjs hunt reveal` without `--rpc` prints the command after checking nothing
  ([extensions guide](guides/extensions-guide.md)). `--force` prints past a failed check, and a reveal that reverts still
  publishes the proof.

### OT3. An RPC endpoint that lies, or two run by the same party

- **What can go wrong:** an invented bond state, balance or receipt, so you pay a deposit, stop watching or trust a bond that
  is gone.
- **Today:** tools with `--rpc2` compare the answers, and a disagreement is an error or a "not confirmed" state, never a pass.
  Two URLs on one host are refused. The exceptions: `verify-deployment.mjs` and `verify-extension.mjs` warn (and fail with
  `--strict`), and `target-probe.mjs` records the result as single source. `popper-cert.mjs verify` can take `--block-hash`
  from a source you chose instead of asking a node.
- **What remains:** with one endpoint you trust it, and `popper-claim.mjs` takes only one. If the second endpoint is down,
  `popper-cli.mjs`, `popper-hunt.mjs`, `popper-bond.mjs` and `popper-journal.mjs` go on with one source: they say so in a
  warning or status line, but it is not an error. Two hosts of one provider, or two
  providers in front of the same node software or backend, pass the host check and can be wrong together. Use your own node
  where it matters.

### OT4. Hostile input files (certificates, manifests, policy files, deploy configs, evidence bundles)

- **What can go wrong:** a file built to exhaust memory, to show a person one value and the program another (a repeated JSON
  key), or to get its content echoed into your terminal or log.
- **Today:** certificates, certificate manifests, block anchors, release manifests, claim documents, trust policies, deploy
  configs and evidence bundles are size capped and reject repeated keys (check one with `popper-config-check.mjs`, which
  covers the file kinds its `--help` lists). `popper-backup.mjs`, `popper-journal.mjs`, `popper-claim.mjs`, `popper-cli.mjs`,
  `popper-tx.mjs` and `popper-pools.mjs` (including `--policy` in `gate check`) reject repeated JSON keys through the shared
  strict JSON parser (`client/js/strict-json.js`), and `popper-cli.mjs` enforces the size cap before reading `--proof-file`
  and `--backup` into memory. The commit hash in a commit backup is recomputed, so an edited value that does not match is refused.
- **What remains:** a well formed file can still say something untrue: whoever wrote a tiers or policy file controls what it
  says. Extra unknown keys in backups are refused by `popper-backup.mjs` and `popper-journal.mjs` (closed schema), while older
  readers (`popper-cli.mjs`, `popper-tx.mjs`, `popper-pools.mjs`, `popper-claim.mjs`) ignore unknown keys when all required
  fields and hashes match.

### OT5. Hostile contract answers, and a look-alike extension contract

- **What can go wrong:** the bond creator wrote the vault, token or verifier. It can answer with huge data, answer differently
  per endpoint, revert, or print text made to look like tool output. A look-alike extension can answer every getter like the
  real one and take what you approve or pledge to it.
- **Today:** RPC answers have a size cap (2 MiB by default, more where a tool needs it) and a timeout, are decoded strictly,
  and text from the chain is sanitised before it is printed. Two endpoints that answer differently are an error.
  `popper-bond.mjs preflight` treats a reverting or wrong-sized vault answer as not answered. When that is `asset()` it is a
  blocker and no transaction data is printed (unless you `--force` it). For the previews it is only a "not checked" warning.
  `verify-extension.mjs` compares an instance with your own build (add `--deploy-tx` for the
  constructor), and `popper-policy.mjs check` with `--gate` asks a gate only if its code matches.
- **What remains:** the command line tools' vault reads do not set the 500,000 gas cap the registry uses, so a read that works
  here can fail on chain, and a vault can change its answer between your check and your transaction. `popper-keeper.mjs` prints
  `sweepFees` for vaults it has not vetted (T2). `popper-pools.mjs` and `popper-ext-tx.mjs` do not check a pool's code, and
  `popper-pools.mjs gate check` does not check the gate's. Run `verify-extension.mjs` first
  ([extensions guide](guides/extensions-guide.md)). A code match means "matches the local unaudited build", nothing more.

### OT6. Signing an export without checking it, or a file changed after export

- **What can go wrong:** you sign a wrong address or amount, or somebody edits the export file or Safe batch between export
  and signing.
- **Today:** `popper-tx.mjs export` and `popper-ext-tx.mjs export` write unsigned data, to a new mode 0600 file with `--out`,
  and never overwrite one. `popper-tx-review.mjs` decodes an unsigned transaction or Safe batch file offline and verifies that
  `to`, `value`, `data`, `chainId`, `gas`, Safe checksum and canonical ABI encoding match the canonical exporter (redacting
  reveal proof and salt by default and refusing reveals or `hunt.commit` inside a Safe batch). `popper-bond.mjs preflight`
  checks a create or top up first. `popper-track.mjs wait` says afterwards whether the transaction did what the call should do.
- **What remains:** apart from a reveal exported with `--rpc`, these exports and `popper-tx-review.mjs` check input shape and
  canonical encoding only, so the contract may still revert, and a wrong but well formed address is exported happily. The
  checksum inside a Safe batch is not a signature: whoever can edit the file can recompute it. Decode and compare `to`, `value`
  and `data` on the device or Safe that signs. Keeping the file from being changed is up to you.

### OT7. A stale checkout or stale build output

- **What can go wrong:** a tool compares a deployment with old or different code, and the "match" is about something else than
  you think.
- **Today:** `build-manifest.mjs` refuses `out/` that was not built from the sources on disk. `verify-extension.mjs` and
  `popper-policy.mjs check` with `--gate` compare source hashes too. `verify-deployment.mjs` requires `out/` to equal the
  committed pins in `deploy/build-manifest.json` (`--allow-unpinned-artifacts` turns that off, and such a run is never
  strictOk). `popper-doctor.mjs` checks the toolchain and generated files, and with `--base` that the frozen sources are
  unchanged.
- **What remains:** `verify-deployment.mjs` compares the build output with the pins, not with your `.sol` files, so edited
  sources that were not rebuilt go unnoticed there. Run `build-manifest.mjs` as well. No tool knows whether your checkout is
  the revision you meant to use, or an up to date one. A tampered checkout can tamper with its own checks.

## 4. The three mechanism-design risks named by the owner

These are economic, not code, risks. The core cannot remove them. Each entry says what the literature supports; see
[research/implications.md](research/implications.md) for sources and the places where the literature does *not* say
what the brief says (items S2 to S8).

**Verifier's Dilemma and attention starvation (A3).** A bounty that pays only when the claim is false pays hunters
nothing while the claim is true, so checking effort can fall as survival time grows. Survival capital-seconds measure
*time at risk*, not diligence. A yield slice can fund cheap automation and cannot fund expert hunts. Mitigations that
live outside the core: canary and assurance-pool wrappers (A18), a client that never says "tested" or "verified"
(A10), claim-design rules favouring cheap-to-check, precursor-failing "tripwire" claims. Residual: a bond on an
expensive-to-check claim can sit unexamined for years and still show a long streak.

**Rational concealment versus bond depth (A4).** What a hunter nets from a slash is the *price of silence*: the
largest outside option the bond can buy. It is not a measure of what users are protected from, because the bond is not
the protected asset. Three angles, all Popper inference: the prize effect (for claims about an attackable asset a deeper
bond is a bigger prize, so depth deters only claims about the claimant's own conduct); exploit-and-claim bundling
(commit, wait out maturity, exploit and reveal in one transaction); and the hush margin (the fee plus tranche reduce
what a hunter nets below what the claimant would pay for silence; a 15% tranche lowers hunter net from about 0.97 to
about 0.82 of value, about 15.5% less, while the depth needed to attract hunters rises about 18%). Client rule: never compute a "safe up to" figure from depth alone.

**Challenge censorship and physical chain of custody (A13).** On-chain, a valid reveal cannot be blocked by any
Popper participant, but inclusion depends on the host chain (T11, T12). Physical-world claims are **out of scope for
v1**: a signed lab report proves the *report*, not the sample's path, and physical custody evidence is procedural, not
cryptographic. If ever offered they must carry a persistent "custody-dependent" label, a public sampling procedure and
k-of-n independent labs. A claim is bond-suitable only if falsifying evidence is public or provable on-chain, costly to
forge relative to the bounty, and not creatable by the hunter or vendor through physical access the contract cannot see.

## 5. Decisions the immutable parameters force (before any deployment)

1. `REVEAL_WINDOW` against the target chain's forced-inclusion delay (A7, Q1). OP Stack is documented at about 12h and
   Arbitrum up to about 24h (from documentation summaries; re-verify against the live contracts). Per-chain bytecode may
   differ by this one constant.
2. `VERIFIER_GAS` headroom for any phase-2 proof verifier (A8, Q2). Local Shanghai benchmarks
   (`test/Registry.VerifierGasBenchmark.t.sol`) confirm 4-pair BN254 Groth16 verifiers (1-5 public inputs) use
   193k-222k gas (78k-107k headroom under 300k; >25% margin) with compact 32-byte `claimParams`; still re-verify
   precompile pricing on the target L2 before deploy.
3. `FEE_SINK` plain address versus splitter (A9, Q3), with counsel.
4. Commit-deposit bounds per chain.
5. Per-chain behaviour that no test covers (gas accounting, `SELFDESTRUCT`, EIP-7702, block timestamps, `ecrecover`,
   `PUSH0`, real vault gas): [deployment-checklist.md](deployment-checklist.md).
6. The skim constants `MAX_SKIM_ELAPSED` and `MAX_YIELD_BPS_PER_YEAR` (Q12, T8): decided 2026-12-17, keep 90 days and
   10,000 bps (design section 12 item 13).

## 6. Out of scope here

The sections above cover the core (`src/` and `client/`) and, in section 3a, the operator tools in `tools/`. The audit scope is wider and has two waves (design section 12
items 12 and 19). Isolated second-order reference primitives (`PopperTrustGate`, `HuntPool`, `HuntCommitEscrow`,
`CoUnderwritingPool`, `RegistrySolvencyFalsifier`) live under `extensions/` (`FOUNDRY_PROFILE=extensions`)
with their own threat notes in `extensions/README.md`. The gate refuses an economic minimum without a pinned vault, and
co-underwriters can leave a pool until its launch is mined, but not after it (design section 12 items 15 to 18). Canary
pools, phase-2 verifiers (zkTLS, zkVM, AI weights, optimistic claims), and physical-goods claims remain out of scope for
v1; design checklists are in `docs/research/implications.md` (A15 to A19).

## 7. Second adversarial review (AI-assisted, not an independent audit)

A second adversarial review ran against the code after the first design pass: five lenses (accounting, challenge,
integration, verifiers, docs-client-ops), each with a finder and a skeptic that re-ran the proofs of concept, and a
critic round, 11 agents in all. One finding was high: **C1/V1**, found independently by two lenses: a thief that
holds no secret could pre-commit using public data and win a Canary reveal with no delay (T5, T12). It is fixed
before deployment by D23. Everything else was rated low or is a documented residual. Rated "low" does not mean
closed: several are residuals listed in the table above (T1, T2, T3, T7 to T10, T13). The full table, with severity,
verdict and status per finding, is in [review-2.md](review-2.md). Like the first review it is AI-assisted; none of
this replaces the human audits in the release gates (design section 11b).
