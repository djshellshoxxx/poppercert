# Threat model

Scope: `PopperRegistry`, the four phase-1 verifiers, and the static client. Written 2026-12-16 against the code in this
repository. Decision ids (D, V, G) refer to
[the design](superpowers/specs/2026-12-16-popper-core-design.md); `A<n>` refers to
[the research implications](research/implications.md). **AI-assisted analysis, not an independent audit.** Items marked
*untested* are reasoning from the code and are listed so a test or a human reviewer can confirm or refute them.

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
| T1 | **Self-slash / insider-provable claims.** Claimant (or anyone holding the key or preimage) falsifies their own bond through a burner and exits in about 10 minutes, past the unbonding timelock, for roughly 3% plus the burn tranche. SPEC 5.2's "negative-EV" argument does not hold for Canary, KeyCompromise or SignedRelease | Tranche is burn-only (D12) so the claimant cannot route it to a friend (V11); forfeits are burned (D10, V10); the client labels `INSIDER-PROVABLE`; design section 9 says depth there measures commitment, not market-tested safety | **High, accepted and disclosed.** Not removable for those claim classes |
| T2 | **Hostile vault**: gas burn, returndata bomb, lying views, reentrancy, lying `deposit()` return, taxed or rebasing shares, fee-on-transfer asset | One assembly helper with a gas cap (500k), 63/64 gas floor and strict 32-byte decode (D14); every state-changing function `nonReentrant`; balance-diff checks on asset and shares, `deposit()` return must equal the measured delta, `asset()` pinned at creation (D22); `settle` tolerates view failure so the claimant can always exit; `withdrawShares` requires the balance to fall by exactly `amount` | **Medium.** The registry cannot make a vault's shares worth anything; a rug or a freeze of the underlying is the claimant's and hunter's risk. Vault tiering is client-side only |
| T3 | **Theater verifier** (can never be falsified) or a verifier that is caller-dependent | Codehash pinned at creation; client labels unaudited verifiers; `validateClaim` lint; client advice to `eth_call` with `from = verifier` | **Medium.** The core cannot judge a verifier's quality (G1: no allowlist) |
| T4 | **Verifier mutation**: metamorphic contract, `SELFDESTRUCT`+`CREATE2`, EIP-7702 delegation | `extcodehash` pinned and checked at `commitChallenge`, `revealAndFalsify` and `resolveCommit` (a changed hash refunds the hunter); `0xef0100` prefixed code rejected at creation | Low. Delegation set *after* creation changes the hash and is caught |
| T5 | **Front-running or copying a commit or reveal** | Hunter address is inside the commit hash (D8); commitments are keyed `(hunter, hash)` so no one can squat another's hash; domain-separated by chain id and registry address | Low against copying. **Not** against whoever orders transactions: see T12 |
| T6 | **Commit spam pinning settlement** | `holdUntil` caps the pin at one reveal window past the timelock (D16); each commit costs a deposit | Low. Worst case adds `MATURITY + REVEAL_WINDOW` to the minimum timelock |
| T7 | **Fee double-charge or fee dodge** | High-water-mark baseline (D4, V4); per-call property in design section 7; harvest takes only recognised yield (D21); the same unit of yield is charged once however often anyone calls skim | Low. Yield faster than 100%/year is charged over later calls; excess still uncharged at `settle` is forgone |
| T8 | **Yield or price manipulation** (donation, flash loan, rebase) to inflate fees or to let the claimant harvest and hollow out the bond | Rate cap on recognised yield, with idle time clamped to 90 days (`MAX_SKIM_ELAPSED`), so a spoofed spike after a long quiet period costs at most about 2.5 % of the mark per call; harvest bounded to recognised yield and to shares above `previewWithdraw(principal)`; amounts capped at `uint128` | **Medium** for vaults whose `convertToAssets` is flash-manipulable: the cap bounds, not removes, the effect (G4 holds only for manipulation-resistant vaults) |
| T9 | **Gas starvation of the verifier** to force a false "not falsified" | `gasleft() >= cap*64/63 + margin` or revert `InsufficientGas`; the callee always receives its full 300k | Low. A hunter must supply about 400k gas to reveal |
| T10 | **Liveness trap**: hostile contracts block `settle`, `withdraw*` or the registry | Falsify and settle write ledger credits only; pull payments; tolerant final skim; no loops over user data; no external call in commit, reveal, unbond, resolve | Low. A reverting `FEE_SINK` or receiver only blocks its own pull |
| T11 | **Sequencer or L1 censorship / delay** of a reveal | Reveal window is 24h; on a rollup a forced L1 path exists | **Medium, depends on the chain.** `REVEAL_WINDOW` must be sized against the forced-inclusion delay (A7, Q1); a forced *reveal* publishes the proof as calldata for the whole delay, a forced *commit* does not |
| T12 | **Ordering-authority proof theft** *(untested, A5(i))*: whoever orders transactions sees a reveal in plaintext, commits with their own address, delays the hunter's reveal past the 10-minute maturity, then reveals first (first valid reveal wins, D3) | None in the core: any commit-reveal scheme whose proof is public at reveal time has this property, and a longer window does not help | **Medium for centralised sequencers.** Tests in the suite model a sequencer actor (A6). Hunters on chains with a centralised sequencer should treat their payout as dependent on it |
| T13 | **Commit delayed past `unbondReadyAt`** gets no holdback (D16), so `settle` can run and the late commit refunds | Client rule: commit at least the forced-inclusion delay plus margin before `unbondReadyAt` (A11) | Low, documented |
| T14 | **Reveal races** between independent hunters | First valid reveal wins; later reveals revert `NotSlashable` (no state change, no deposit lost) | Low. Decided by ordering authority and priority fee |
| T15 | **Reentrancy through ETH or token callbacks** | `ReentrancyGuard` on every state-changing function; effects before interactions in pulls | Low. Views are unguarded: integrators must not read registry views inside a vault or asset callback they trigger (read-only reentrancy) |
| T16 | **Accounting overflow or rounding drift** | `uint128` ceiling on every stored amount, `mulDiv`, floors favour the claimant on fees and the hunter on payout dust; solvency and per-call fee properties are tested | Low |
| T17 | **Client spoofing** (hostile RPC, link-supplied RPCs, symbol or revert-text spoofing, stale render, unvetted vault shown as safe) | Two-endpoint cross-check at a pinned block; amber for link-supplied or single-source RPCs; symbols allow-listed; all chain text sanitised; no `innerHTML`; CSP meta; badge never prints an amount or symbol for an unvetted vault | **Medium.** The client is the highest-value target. A static host serving modified files defeats it; users should verify the hash of what they load |
| T18 | **Regulatory and custody exposure of `FEE_SINK`** | Pull-only credits; sink is an immutable address; ambiguity left to counsel (design section 12) | Not an engineering risk; owner and counsel decision (Q3) |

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
about 0.82 of value). Client rule: never compute a "safe up to" figure from depth alone.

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
2. `VERIFIER_GAS` headroom for any phase-2 proof verifier (A8, Q2). Measure before deploy; raising the cap raises the
   minimum gas a revealing hunter must supply.
3. `FEE_SINK` plain address versus splitter (A9, Q3), with counsel.
4. Commit-deposit bounds per chain.

## 6. Out of scope here

Wrapper contracts (co-underwriting, canary pools, assurance pools), phase-2 verifiers (zkTLS, zkVM, AI weights,
optimistic claims), and physical-goods claims. Design checklists for them are in the research implications (A15 to A19).
