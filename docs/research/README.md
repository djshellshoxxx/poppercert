# Research notes: index, reading guide, and the three mechanism-design risks

Status: synthesis of the ten source-notes files in this folder (`01` to `10`), written 2026-12-16 (D23 and the line-reference
changes were folded in after the second review, `../review-2.md`). Companion file:
[`implications.md`](implications.md) (decision-ready amendments A1..A23, SPEC claims the literature does not support,
open questions). Nothing here is legal advice. "Popper inference" always marks reasoning that is ours, not the
source's. Page and section references point into the individual notes files, which in turn point into the sources.

## 1. Policy: what is and is not stored here

- **No source PDF is stored in this repo, and no long passage is copied.** Every notes file paraphrases, keeps quotes
  to a few words with a page reference, and records the licence situation of its source.
- **The owner holds the originals and can re-supply any of them at any time**, to be used as referee when a claim
  in these notes is challenged. Files the owner uploaded: the two DECO PDFs (CCS'20 and the arXiv extended print), the
  Chiang thesis, the TCR 1.0 document, and the Nexus Mutual whitepaper. Web pages the owner linked (DeSci Atonement
  #10 and the awesome-zk-ai opML entry) can be re-fetched, but the DeSci page is an unreviewed personal site and may
  change or vanish.
- Sources the owner could not find were located on the open web by the workflow (notes 08, 09, 10). Those that are
  open access (TrueBit on arXiv, Hydra at USENIX, the arXiv papers) can be re-fetched; the ones that could not be
  opened are listed in section 4 and are the first things worth re-supplying.
- **Fidelity of the notes to the source PDFs is UNVERIFIED.** The notes are paraphrases; nobody has re-checked them page
  by page against the papers, and the owner can re-supply any paper for that check.
- Notes record what was read in full, skimmed, or not read. A claim marked "Unverified" in a notes file must not be
  cited from here without checking.

## 2. Source index

Type key: **owner PDF** = uploaded by the owner; **owner URL** = linked by the owner; **located** = found by the
workflow because the owner could not find it. The notes do not record which upload file name is which DECO version;
the two DECO files are the CCS'20 camera-ready and the arXiv extended print.

| Notes | Source | Type | Coverage (as recorded) | One-line takeaway | How it affects Popper |
|---|---|---|---|---|---|
| [01](01-deco-tls-oracles.md) | Zhang, Maram, Malvai, Goldfeder, Juels, "DECO: Liberating Web Data Using Decentralized Oracles for TLS", CCS 2020 (arXiv 1909.00938) | owner PDF (two versions) | CCS version 20 of 20 pages in full; extended version 161 pages partly viewed (figure frames blank in the print), rest by text layer | Proves a server returned given content, with an interactive notary-style verifier; a contract must trust oracle nodes; no gas figures; nothing on physical custody | Phase 2 zkTLS design constraints; SPEC 3.4's TLSNotary and gas figures are not from this paper |
| [02](02-chiang-thesis-part1.md) | Chiang, "Formal Security and Privacy in Cryptoeconomic Systems", DTU PhD thesis, 2023, PDF pp.1-200 | owner PDF | pp.1-12 viewed as images, rest by text extraction; figures not viewed | Background and analogies (leader power, selective abort, MEV game, flash loans); no bounty, slashing or verifier material | Wording of G2; thesis-style invariants; docs on race and ordering residuals |
| [03](03-chiang-thesis-part2.md) | Same thesis, PDF pp.190-376 | owner PDF | text extraction; P5-P9 read, proofs and appendices mostly not | Every technique that hides inputs beyond hash commit-reveal needs a trusted committee or exotic hardware; FATF not covered | Confirms no privacy features in core; commit-reveal hides authorship not target |
| [04](04-token-curated-registries.md) | Goldin, "Token-Curated Registries 1.0" (undated) | owner PDF | 10 of 10 pages in full | A proposal with no empirical data that lists its own weaknesses (passive holders, coin-flipping, majority purchase, ungoverned parameters) | SPEC 2 sentence on TCRs needs rewording; supports "no governance, no mutable parameters" |
| [05](05-nexus-mutual-whitepaper-2018.md) | Karp, Melbardis, "Nexus Mutual" whitepaper (pre-launch design, date not printed) | owner PDF | 16 of 16 pages in full | Human claims voting plus a discretionary-mutual legal wrapper; no rates; admits incentive design is hard | Wrapper design lessons (caps, correlation, exits); regulatory framing does not transfer; SPEC 6 numbers have no support here |
| [06](06-desci-atonement-prediction-bound-commons.md) | "DeSci Atonement #10: Prediction-Bound Commons", Quantum Wiring, 2025-06-19 (no author) | owner URL | main page and three sibling pages in full | Concept-level prior art ("stake behind a claim, paid to whoever refutes it"); no resolver, no evidence | Cite only as prior art; do not adopt its auto-expiry payout |
| [07](07-opml-optimistic-ml.md) | Conway, So, Yu, Wong, "opML: Optimistic Machine Learning on Blockchain", arXiv 2401.17555 (2024), via the awesome-zk-ai catalogue | owner URL (paper located from it) | 20 of 20 pages in full; catalogue entry in full | Interactive bisection fraud proofs; a formal verifier's-dilemma game and a lottery fix; no measurements | Interactive games do not fit `IFalsifier`; menu of Phase 2 verifier shapes |
| [08](08-verifiers-dilemma-and-truebit.md) | Teutsch and Reitwiessner, "A scalable verification solution for blockchains" (TrueBit, 2017); Luu et al. CCS 2015 (not read); follow-ups | located | TrueBit 50 of 50 pages in full; Luu et al. NOT read (second-hand only); four follow-ups partly | Paying for checking is ungameable; TrueBit plants errors and pays jackpots; later work finds weak points | Defines "attention starvation"; mitigation menu; attribution fix |
| [09](09-hydra-exploit-gap-bug-bounties.md) | Breidenbach, Daian, Tramer, Juels, "Enter the Hydra", USENIX Security 2018 | located | 19 of 19 pages in full; extended ePrint version unreachable (403) | Bounties lose to grey markets unless an "exploit gap" is engineered; plain commit-reveal does not stop a withholder | Owner's second risk; client wording; no core change recommended |
| [10](10-challenge-censorship-intersubjective-slashing.md) | Challenge censorship (ECG, DAVE, TrueBit), EigenLayer / EIGEN (blogs, forum), chain-of-custody (Johnston 2003, CISA, WADA guideline) | located | ECG and DAVE partly; custody papers read; EigenLayer and EIGEN whitepapers NOT read; web pages in summary form only | Censorship is answered by time, not by social slashing; intersubjective layers are social consensus; physical custody is procedural | Reveal-window sizing; sequencer-theft scenario; claim-class guidance |

## 3. Reading guide

1. Start with this file, section 6, then [`implications.md`](implications.md) section 1 (summary table).
2. If you only read three notes: **08** (attention starvation and the hunter expected-value model), **09** (what
   rational concealment does and does not say about bond depth), **10** section 5 (sequencer and censorship risks
   read against `PopperRegistry.sol`).
3. For Phase 2 verifier design read **01** section 5, **07** section 5, then **10** section 5.4 (claim classes).
4. For wrapper design read **05** section 5, **08** section 5.5, **06** section 5.2, **03** section 5.2 item 5.
5. For SPEC wording audits read the "Caveats" section (6) of each file, then implications section 3.
6. Each notes file follows the same layout: bibliographic block, coverage statement, summary, detailed notes (what
   the source says), relevance to Popper (kind tags: core, wrapper, client, docs, phase2), caveats, unverified, follow-ups.

## 4. What was not read, and what to re-supply

| Missing | Why it matters | Where recorded |
|---|---|---|
| Luu, Teutsch, Kulkarni, Saxena, "Demystifying Incentives in the Consensus Computer", CCS 2015 | Origin of the Verifier's Dilemma; everything we say about it is second-hand | 08 sections 2, 4.1, 7 |
| EigenLayer whitepaper ("The Restaking Collective", 2023) and EIGEN whitepaper (2024) | Owner's risk 3 cites EigenLayer; only blogs and forum summaries were read | 10 sections 2, 6, 7 |
| Hydra extended version (IACR ePrint 2017/1090) | Proof of Theorem 3, the formal attack model | 09 section 2, 7 |
| Remainder of SPEC section 7 | The brief was truncated mid-sentence; the launch wedge is chosen without it | design doc section 12, item 1 |
| UMA, Kleros, Hats Finance, Sky/Aave vault, FATF COSI and OECD CARF material | SPEC statements about them are not covered by any note | implications section 3 |

## 5. Cross-cutting findings (short)

- **Nothing in the literature requires a core change by itself.** The two places where the immutable core may need a
  decision before deployment are constants, not mechanisms: `REVEAL_WINDOW` against rollup forced-inclusion delay,
  and `VERIFIER_GAS` against Phase 2 proof-verification cost (implications A7, A8). One more is a deployment choice:
  whether `FEE_SINK` is a plain address or a splitter contract (A9).
- **"Survival" is not "tested".** Four sources (07, 08, 09, 10) agree in different words that an unchallenged claim
  convinces only someone who believes a competent party was watching. SCD measures time at risk, never diligence.
- **Subjectivity is moved, not removed.** Deterministic verifiers remove voters and arbiters, but the fit between the
  English claim and the verifier, and the choice of which verifier counts, remain human judgments (04 section 5.1,
  05 section 5.4, 07 section 5.3).
- **Chain ordering authority is a bigger exposure than L1 bribery.** On a single-sequencer L2 the orderer sees a
  reveal in plaintext (10 section 5.1, Popper inference; modelled by the repo's sequencer tests).
- **Physical-world claims are outside what a deterministic bond can certify.** No source closes the gap between a
  signed lab report and the sample's path (01, 09, 10).

## 6. The owner's three mechanism-design risks

The owner's message summarised three risks and attributed them to named literatures. Each section below gives what
the sources really say, how the risk bites Popper, what the design already does, what is left, and a ranked list of
proposed mitigations by layer. Ranks mean benefit per unit of risk and effort. All "how it bites" analysis is Popper
inference unless a source reference is given; the expected-value tables in notes 08 use assumed inputs, not data.

### 6.1 Risk 1: the Verifier's Dilemma

**What the literature says.**
- The dilemma is named in Luu, Teutsch, Kulkarni and Saxena (CCS 2015). That paper was **not read**; its content
  reaches us through restatements in TrueBit, JSST, Arbitrum, Alharby et al. and opML (08 section 4.1). Teutsch and
  Reitwiessner wrote TrueBit (the proposed fix) and, with Koch, a later redesign. The owner's text credits the
  dilemma to "Teutsch and Reitwiessner"; that is imprecise (08 section 6; 07 section 5.4).
- TrueBit's core observation: a bounty that pays only when a bug exists gives a checker no reason to look unless it
  believes a bug exists, and paying for checking fails because diligence on a clean result cannot be proven
  (TB p.6, p.17, KR p.1; 08 section 4.2). Its fix plants errors on purpose and pays jackpots for catching them, funded
  by a tax on task givers estimated at 500 to 5000 percent of task cost, "to be determined experimentally" (TB p.19-20).
- Later critiques: payouts are hard to predict (KR p.1); in a repeated game there is an equilibrium where one Sybil
  verifier is the only checker (Arbitrum paper, Theorem 1, existence not prediction; 08 section 4.3); a 50x prize is
  still declined if the checker believes the chance of finding an error is 1 in 5000 (JSST p.13).
- opML gives a formal two-player game: in the mixed equilibrium the submitter cheats with probability C/(R+L) and
  the validator checks with probability (B+C)/(B+S); its "attention challenge" forces randomly selected staked
  validators to respond or lose a deposit (07 section 4.8). The paper's section 8 has algebra slips and a worked
  example that sits on the theorem's boundary (07 section 4.8, "My checks").
- TCR 1.0 lists passive holding as an open problem (04 section 4.12). The DeSci page never mentions the dilemma
  (06 section 5.3). The Chiang thesis does not discuss it (02, 03 section 6).
- **Not in any source:** labs, fuzzers, physical batches, long-lived claims, vendors who degrade after bonding, and
  the "500 days" figure. The owner's scenario is an extrapolation (08 section 6). The claim that a slice of bond
  yield routed to randomised testing "directly mitigates" the problem is not shown by the literature; TrueBit funds
  jackpots from large task-giver taxes and randomises which task is faulty, not which target is tested (08 section 6).

**How it bites Popper.**
- Popper pays only on success, winner takes all (D3, D11). Let P be the slashable value, f the hunter's share
  (0.97 minus the burn tranche), c the up-front cost of a hunt campaign, q the hunter's belief that it wins, k the
  cost of producing and submitting the proof. A rational hunter participates only if P >= (c/q + k)/f (08 section
  5.3, Popper inference). With an honest vendor the true q is zero, income to hunters is zero, and every clean day
  lowers every hunter's q: attention decays as SCD grows, while a vendor's incentive to degrade does not.
- With free entry total hunting spend is bounded by f x P x pi, where pi is the market's probability that the claim
  is false: about 9 thousand USD for a 1 million USD bond at pi of 1 percent (08 section 5.3, assumed inputs).
- It bites by verifier class (08 section 5.2): not at all for Canary, KeyCompromise and SignedRelease (the proof
  falls out of a leak or signing event, nobody searches); weakly for `OnChainInvariantFalsifier` (cheap watcher bots,
  but see flip-contestability); hardest for reproducible-build, zkVM, zkTLS, lab-assay and AI-weight claims, which
  are Phase 2. Static claims need one competent check ever; only claims about ongoing behaviour (API, production
  line, key custody) allow "stop testing, then degrade".
- The unbonding delay is a proof-submission window, not an attention generator. If no one hunts, even 365 days does
  nothing (08 section 5.4, assumed search times).

**Current mitigations in the design.** Winner-take-all with no split rule to flood (D3); the whole bond less 3
percent and a capped burn is paid to the hunter (D11, D12); unbonding of 14 to 365 days (D15) with a holdback
(D16); `UnbondingStarted` event for watcher bots; SCD declared unpriced (D17); verifier and vault tiers in the
client (SPEC 5.3); a launch wedge of insider-provable claims where no search is needed (design doc section 9).

**Residual risk.** For expensive-check claims the bond can look safest exactly when it is least watched. No SPEC
threat entry names this; no client text warns against reading SCD as "tested".

**Ranked mitigations.**

| Rank | Mitigation | Layer | Amendment |
|---|---|---|---|
| 1 | Never label SCD "tested"; show check-cost class, depth against the c/q table, unbonding length, hunt coverage; add the threat to SPEC | client, docs | A3, A10 |
| 2 | Tier unbonding by claim type (static 14 to 30 days; dynamic or expensive 30 to 90 days or more) | client (core already allows up to 365 days) | A12 |
| 3 | Reduce c: automation, bots that re-run deterministic checks, N-version verifiers whose disagreement is machine-checkable | verifier, wrapper | A16, A17 |
| 4 | Class-level canary bonds planted by third parties, jackpot J >= c / kappa | wrapper | A18 |
| 5 | Assurance-contract hunt pools, the pool contract being the hunter address | wrapper | A18 |
| 6 | Claimant "verification tax": wrapper routes a share of harvested yield to a hunt or canary fund (about 8.5 thousand USD per year at 25 percent of a 1 million USD bond: cheap automation only) | wrapper, client | A18 |
| 7 | `FEE_SINK` as a splitter that funds a canary treasury (counsel item; FATF "fee and treasury flows") | owner policy, deployment | A9 |
| 8 | Proof-of-independent-execution style stipends for provable diligence on deterministic checks | verifier (research) | A18 |
| 9 | Core attention subsidy | rejected: needs a payee rule, which is governance (G1) | A23 R9 |

### 6.2 Risk 2: rational concealment versus bond depth

**What the literature says (09).**
- Hydra's premise: grey-market prices for critical bugs can be 10 to 100 times a vendor bounty (second-hand, from a
  RAND report cited on p.2), so rational hackers often sell or exploit. The text says "grey markets", never "black
  market", and covers software and smart contracts, not firmware or hardware.
- The paper's contribution is an **escape** from needing bounty >= value: engineer an "exploit gap" so that many
  bugs are detectable but not exploitable (N independent versions that must all agree). In its Case 2 a bug found in
  a strict subset of versions is disclosed rationally iff bounty > balance / (alpha x gap + 1), where alpha is the honest
  hunting rate relative to the adversary's (p.8). Gap numbers (average 4400 for three versions) come from a 1991
  experiment re-analysed, not from smart contracts (09 section 6).
- On a public chain a naive bounty fails to **bug withholding**: an adversary who already holds a bug waits for an
  honest commit and front-runs it. Plain commit-reveal is not enough because the commit is visible; "submarine
  commitments" and an earliest-commit rule are the authors' fix (p.8-10).
- The owner's sentence is partly supported. "Exploit rather than slash when the exploit is worth more" matches the
  paper's premise. "Bond depth therefore functions as a lower bound on the economic security of the claim" is not in
  the paper, and the paper argues the opposite direction (escape the need for bounty >= value) (09 section 5.1).

**How it bites Popper (09 section 5.1, Popper inference).**
- Net hunter payout P_net = (0.97 minus the burn tranche) x realisable value, less gas and discovery cost. A risk-
  neutral hunter who can do only one of "claim" or "use elsewhere" claims iff P_net >= E, the counterexample's value
  to them elsewhere. So P_net is the **price of silence**: what the bond can buy, not what users are protected from.
  The bond is not the protected asset.
- *Prize effect.* For claims about an attackable asset (for example "this key never signs"), a deeper bond is a bigger
  prize for whoever attacks the subject. Depth deters only claims about the claimant's own conduct (lying about a
  build). In Hydra the outsider's exploit is not claimable; in Popper it is.
- *Exploit-and-claim bundling.* A hunter whose witness is also usable against the subject can commit, wait out the
  10-minute maturity, then exploit and reveal in one transaction; the bond adds to the take instead of competing.
- *Hush margin.* The claimant can bid up to B for silence; the hunter's price is (1 minus 3 percent minus tranche) x B,
  so fee plus tranche is exactly the margin by which hush money beats being slashed. Enforcement of such a deal is
  poor (no fair exchange), so rated low in practice.
- *Visible commit.* Hydra shows why visible commits do not stop a withholder who already holds the bug. In Popper
  the hash binds the hunter (D8) and a salted digest of the proof (D23), maturity is 10 minutes, and nothing waits on
  other commits (D3), so copying a commitment, pre-committing to a proof one does not hold, and late commits lose; what
  stays open is a thief who sees the proof and an ordering authority that can withhold the reveal for the maturity
  (A5(i)), a withholder who learns that someone holds a proof, and, for state-only verifiers, any mature commit
  (09 section 5.3).
- **Exploit gap for Popper claims** can only come from claim design: "tripwire" claims that fail on precursors or
  near-misses and are strictly stronger than the harm users fear (a canary preimage, any admin-slot write, any binary
  mismatch). Then the hunter can collect before the exploit exists. The Case 2 factor must not be imported for an
  ordinary claim (gap 1).

**Current mitigations.** D3, D8 and D23 (copy and pre-commit resistance), maturity (D7), burn-only tranche (D12, which removes a
laundering recipient), insider-provable verifiers flagged for clients (design doc section 9), reveal verdict
independent of any human (G1, G2).

**Residual risk.** The "bond depth equals security" reading in SPEC 1 and 3.5 is unsupported; no document warns about the prize
effect, bundling or the hush margin; a higher tranche (a credibility signal in SPEC 5.2) lowers hunter net by up to
about 15.5 percent at the 15 percent cap (0.97 to 0.82; required depth rises about 18 percent) (09 section 5.3; 08
section 5.3).

**Ranked mitigations.**

| Rank | Mitigation | Layer | Amendment |
|---|---|---|---|
| 1 | Reword depth claims: "net hunter payout is the price of silence"; add the three angles to the threat model | docs | A4 |
| 2 | Client shows hunter payout now (via `slashableAssets`), tranche as a deterrence cost, claim type (conduct versus attackable asset), "unfalsified for N days", never a "safe up to" figure | client | A10 |
| 3 | Claim-design rule: prefer tripwire claims and deterministic reference implementations | docs, verifier | A4, A16 |
| 4 | Add exploit-and-claim bundling and sequencer-ordering tests to the test plan | docs (tests) | A6 |
| 5 | Verifier-level N-version patterns (disagreement bond, parallel bonds) | verifier, wrapper | A17 |
| 6 | Core changes (submarine commitments, earliest-commit rule, graded payout, declared exposure): rejected on this evidence | none | A23 R1-R4 |

### 6.3 Risk 3: challenge censorship and physical-world chain of custody

This is a valid composite of three separate problems; no source treats them as one result (10 section 6). Treat
them separately.

**3a. Challenge censorship.**
- *Literature.* TrueBit assumes censorship of individual transactions does not happen (TB p.9); opML assumes
  availability and anti-censorship are handled by "orthogonal countermeasures" (p.13; 07 section 4.7); neither
  solves it. Recent rollup work answers censorship with **time**: challenge windows of about one week sized to a
  censorship budget (ECG p.2, DAVE p.3), a proof that bribing proposers costs roughly in proportion to the number of
  rounds the defender needs (ECG Theorem 1; budgets for Arbitrum BoLD of about 5.6 to 12 million USD, 2025
  parameters), and the observation that a contract cannot tell censorship from inaction (DAVE p.5). Forced inclusion
  bounds delay rather than removing it: about 12 hours on OP Stack and up to about 24 hours on Arbitrum, per
  documentation read only in summary form (10 section 4.2; the Arbitrum figure has a conflicting search snippet).
- *How it bites (10 section 5.1, Popper inference, confidence stated there; the ordering-authority case is now modelled by the repo's sequencer tests).* (1) A commit delayed past
  `unbondReadyAt` gets no holdback by design (D16), so the claimant can `settle` and the commit reverts; this follows
  from the contract (confidence high); exposure is proofs finished in the last forced-inclusion delay of the minimum
  timelock. (2) A reveal censored for all of `REVEAL_WINDOW` loses the commit deposit by burn (CR-6 already records
  this). (3) **Ordering-authority proof theft:** the reveal carries the proof in plaintext; on a single-sequencer L2
  the sequencer can delay it 10 minutes, commit and reveal with its own address, and the hunter's reveal then
  reverts. Lengthening maturity does not help unless it exceeds the forced-inclusion delay. (4) A forced L1
  reveal exposes the proof as calldata for the whole delay before executing; forced inclusion is safe for a commit
  and unsafe for a reveal. (5) Sender aliasing on forced paths for contract wallets is unverified. By contrast
  bribing L1 proposers to hold one transaction for 12 to 24 hours looks expensive in ECG's model (my derivation,
  priority fees only).
- *Current mitigations.* Pull payments and ledger-only falsification (G2 structure); 14-day minimum unbond covers
  the 7-day yardstick twice; `holdUntil` bounds spam to one window; refund when the bond closes inside a hunter's
  window; sequencer liveness listed as CR-6; G2 already reworded as "ledger-final".
- *Ranked mitigations.* (1) Decide `REVEAL_WINDOW` against the chosen chain's forced-inclusion delay before the
  timing is frozen (A7); (2) add a "sequencer actor" test and the missing residual-risk entries (A5, A6); (3) client
  rules: reveal at maturity, commit through the sequencer and also the L1 forced path if not included, warn when
  `unbondReadyAt - now` is short, never use the forced path for a reveal except as a last resort (A11); (4) prefer a
  chain with a decentralised or forced-inclusion-safe sequencer, or an encrypted submission path, as a chain-selection
  and wrapper concern (A5, A11); (5) rejected: on-demand extendable window, grace period for late commits,
  earliest-commit rule (A23 R2, R6, R7).

**3b. Intersubjective slashing (EigenLayer / EIGEN).**
- *Literature.* "Intersubjective fault" and fork-based slashing belong to the 2024 EIGEN paper, which was not read;
  the blog describes a last-resort fork of the token with social consensus, a challenger bond, and no stated
  windows or quorums, partly implemented at launch (10 section 4.1, second-hand). What EigenLayer shipped as
  "slashing" in April 2025 is application-defined, and the global veto committee was dropped from the core
  (EL-F2, EL-F3, summaries). The 2023 whitepaper was not read, so it cannot be said what it contains. The literature's
  answer to censorship is time, not intersubjective slashing; the latter addresses faults no contract can verify.
- *Fit.* An intersubjective layer needs a decider (fork-token holders, a bond schedule, a coordinator) and has no
  hard deadlines, which conflicts with G1, G2, `settle`/`holdUntil` timing and the COSI hardening in SPEC 5.8
  (10 section 5.3). It can live only in wrappers (separate compensation capital, hunt pools, k-of-n lab signature
  verifiers with named anchors) or Phase 2 verifiers, flagged in client tiers. Rejected for core (A23 R8).

**3c. Physical chain of custody.**
- *Literature.* DECO proves that a server returned content; it models an honest server as ground truth and every
  demo is a digital record (01 section 4.1, row 8 of section 5). Custody is procedural: CISA and the WADA guideline
  rely on logs, serialisation and tamper-evident kits; the Los Alamos study found all 213 tested seals defeatable by
  low-tech means, mean under 3 minutes, and called adding cryptography to a seal usually a fallacy (JOH p.10-14;
  a 2003 paper) (10 section 4.3). No source in the batch addresses custody for a bond.
- *How it bites.* A hunter can adulterate a retail unit and obtain a genuine failing lab report; a vendor can control
  which units reach the lab or bribe it; a friendly lab enables self-slashing at fee plus tranche; batch QR codes
  identify units but do not detect lifting (10 section 5.4). The cheap-to-forge proof breaks the Popperian premise
  that falsification is hard to fake.
- *Mitigation.* Keep physical-world claims out of v1 (consistent with the opening of SPEC 7); if ever offered, label
  as custody-dependent with published sampling procedure and k-of-n independent labs; prefer "attestor-consistency"
  bonds (the lab never signs two conflicting records for one sample serial), which catch inconsistent lies only;
  client claim classes A to D (10 section 5.4). Amendments A12, A13, A15.

## 7. Where to go next

All proposed changes, with target, exact wording, layer, urgency, cost in the immutable core and a recommendation,
are in [`implications.md`](implications.md). Items needing the owner's decision before any deployment are A5 to A9.
