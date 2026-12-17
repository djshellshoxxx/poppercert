# Implications of the research notes for Popper: proposed amendments, SPEC corrections, open questions

Status: proposal for the owner, written 2026-12-16 from the ten notes files in this folder (`01` to `10`, indexed in
[`README.md`](README.md)). Several adopted items have since been implemented on `nodata/eager-albattani-nf1c86`:
A5/A6 (`Registry.Sequencer.t.sol`, `Registry.Thesis.t.sol`), A8 local Shanghai Groth16 benchmarks
(`Registry.VerifierGasBenchmark.t.sol`), A10-A12 (`client/`), and A18(2) (`extensions/HuntPool.sol`). Contract facts
come from `src/PopperRegistry.sol`; design references (D1..D23, V1..V15, G1..G6, CR-n, ZA-n) are in
`docs/superpowers/specs/2026-12-16-popper-core-design.md`; "SPEC n" is `docs/SPEC.md` (recovered sections 7-9 now
appended). "Popper inference" marks reasoning that no source states. Items I could not verify are marked "unverified"
and are not to be cited as fact.

Update after the second adversarial review ([`../review-2.md`](../review-2.md)): the commit scheme changed (design D23,
the proof is blinded inside the commitment), so A5 (i), A21, S11 and the Q5 and A10 arithmetic were corrected, Q12 was
added, and contract line references were replaced by symbol names. The notes themselves are paraphrases whose
fidelity to the source PDFs is **unverified** (section 5).

Conservatism rule used throughout: the core is immutable and not yet deployed, so every added line is forever. A
change goes into the core only if it cannot live in a verifier, wrapper, client or docs. On that test the literature
yields **no new core mechanism** and exactly **two constants and one deployment choice to decide before deployment**
(A7, A8, A9). Everything else is documentation, client behaviour, tests, or later wrappers and verifiers.

## 1. Summary table

| ID | Title | Layer | Urgency | Recommendation |
|---|---|---|---|---|
| A1 | Reword the TCR sentence in SPEC 2 | docs | before-mainnet | adopt |
| A2 | Fix attributions (Verifier's Dilemma, TrueBit, Hydra) before they reach a whitepaper | docs | before-mainnet | adopt |
| A3 | New threat: attention starvation; retract "directly mitigates" | docs | before-mainnet | adopt |
| A4 | New threat: rational concealment, price of silence, prize effect, bundling, hush margin | docs | before-mainnet | adopt |
| A5 | Add missing residual-risk entries and reword G2 | docs | before-any-deploy | adopt |
| A6 | Tests: sequencer actor, exploit-and-claim bundling, thesis-style invariants | docs (tests) | before-any-deploy | adopt |
| A7 | Size `REVEAL_WINDOW` against forced-inclusion delay | core-immutable (constant) | before-any-deploy | adopt as a decision; reject claimant-chosen window |
| A8 | Check `VERIFIER_GAS` headroom for Phase 2 proof verification | core-immutable (constant) | before-any-deploy | defer pending measurement; lean to raise if measured headroom is thin |
| A9 | Decide whether `FEE_SINK` is a plain address or a splitter | core-immutable (deployment parameter) | before-any-deploy | adopt as an owner decision; counsel item |
| A10 | Client: never "tested"; payout-now; depth against cost; claim type | client | before-mainnet | adopt |
| A11 | Client: forced-inclusion-aware commit and reveal behaviour | client | before-mainnet | adopt |
| A12 | Client: claim classes A to D, trust anchors, verifier flags, unbonding tiers | client | before-mainnet | adopt |
| A13 | Physical-goods stance in SPEC 3.4 and 7 | docs | before-mainnet | adopt |
| A14 | Mark SPEC 3.4 Phase 2 figures as unsourced | docs | before-mainnet | adopt |
| A15 | Phase 2 zkTLS falsifier requirements | verifier | later | adopt as a design checklist |
| A16 | Phase 2 AI, zkVM and optimistic-claim verifier shapes | verifier | later | adopt as a design checklist |
| A17 | N-version verifier patterns | verifier, wrapper | later | defer |
| A18 | Attention-funding wrappers (canaries, assurance pools, yield tax) | wrapper | later | defer; build after the core ships |
| A19 | Co-underwriting pool design rules | wrapper | later | adopt as a design checklist |
| A20 | Regulatory vocabulary; Nexus is not a precedent; SPEC 6 numbers | docs | before-mainnet | adopt; counsel |
| A21 | Commit-reveal wording; no privacy features; D6 as option premium | docs | before-mainnet | adopt |
| A22 | Literature and prior-art citations, with scope limits | docs | before-mainnet | adopt |
| A23 | Rejected core changes (R1..R14) | core-immutable | n/a | reject, with reasons |

Decision order for the owner: A7, A8, A9 first (they depend on the target chain and on Phase 2 plans), then A5 and
A6 (which may change A7), then the docs and client items.

## 2. Amendments

### A1. Reword the TCR sentence in SPEC 2
- **Target:** SPEC 2, "Previous decentralized trust experiments ... Token-Curated Registries collapsed under voter
  apathy and plutocratic capture".
- **Proposed change:** replace with: "Token-curated registries rest on token-weighted human voting, which even their
  founding proposal lists as exposed to passive voters, random and herd voting, and purchase of a majority of the
  active vote (Goldin, Token-Curated Registries 1.0, pp.7-9)." Add an empirical citation (turnout and holder
  concentration of a deployed registry) before using the word "collapsed".
- **Layer / urgency:** docs / before-mainnet.
- **Rationale:** the Goldin document is a 1.0 design proposal with no empirical content; the words apathy, plutocracy
  and collapse never appear (04 sections 4.14, 6.1). It supports "designers flagged these weaknesses", not "collapsed".
  Follow-up titles for empirical evidence are in 04 section 8 and were not opened.
- **Cost/risk:** none (text only).
- **Recommendation:** adopt.

### A2. Fix attributions before they reach a whitepaper
- **Target:** any whitepaper or SPEC text derived from the owner's three-risk paragraph (risks 1 and 2 as written).
- **Proposed change:** (a) "The Verifier's Dilemma (Luu, Teutsch, Kulkarni and Saxena, CCS 2015); TrueBit (Teutsch and
  Reitwiessner, 2017) is the follow-up that tries to pay for checking." (b) For rational concealment cite "Enter the
  Hydra" (Breidenbach, Daian, Tramer, Juels, USENIX Security 2018) and say "grey markets" and "software and smart
  contracts", not "black market" and "firmware". (c) Do not write "bond depth is a lower bound on economic security"
  (see A4). (d) State that the Luu et al. paper was not read for this repository until the owner supplies it.
- **Layer / urgency:** docs / before-mainnet.
- **Rationale:** 08 section 6 (Reitwiessner is not an author of the dilemma paper; TB cites it as ref [50]); 07
  section 5.4 (opML credits Luu et al. too); 09 section 5.1 (scope and wording). 03 and 09 section 6 item 8: the thesis
  dates Hydra 2019 in one place, the correct year is 2018.
- **Cost/risk:** none.
- **Recommendation:** adopt.

### A3. New threat entry: attention starvation; retract "directly mitigates"
- **Target:** SPEC 5 (new entry after 5.8, or a new item in design doc 11c); SPEC 2 principle 3 ("rivals and
  mercenary researchers ... hunt ... around the clock") and SPEC 4.3 item 2 (Hunter Network Schelling Point).
- **Proposed change:** add a threat "5.9 Attention starvation": a bounty that pays only when the claim is false pays
  hunters nothing while the claim is true, so checking effort can fall as survival time grows. State the participation
  condition P >= (c/q + k)/f with its symbols, label inputs as assumptions, and say that SCD measures time at risk,
  not diligence. Replace any sentence implying that a yield slice or skeptic pool "directly mitigates" the problem with
  "can fund cheap automation (about 8.5 thousand USD per year at 25 percent of the yield of a 1 million USD bond)
  and cannot fund expert hunts". Soften principle 3 from a guarantee to a hope.
- **Layer / urgency:** docs / before-mainnet.
- **Rationale:** 08 sections 5.1 to 5.3 and 6; TB p.6, p.17; KR p.1; JSST p.13; 07 section 4.8. 04 section 5.2 item 17
  (passive holding analogue). SPEC 4.3 concedes only that an obscure fork is not hunted (08 section 5.1).
- **Cost/risk:** none. The hunter model is a toy with assumed inputs (08 section 6); present it as a shape, not a forecast.
- **Recommendation:** adopt.

### A4. New threat entry: rational concealment and the price of silence
- **Target:** SPEC 1 ("Bond Depth x Survival Time"), SPEC 3.5, SPEC 5.2; design doc 11c.
- **Proposed change:** add one sentence: "The net amount a hunter receives from a slash is the price of silence, the
  largest outside option the bond can buy; it is not a measure of what users are protected from, because the bond is not
  the protected asset." Add three named angles: (1) prize effect (for claims about an attackable asset a deeper bond is a
  bigger prize for attackers; depth deters only claims about the claimant's own conduct); (2) exploit-and-claim bundling
  (commit, wait out maturity, exploit and reveal in one transaction); (3) hush margin (the hunter's price is fee plus
  tranche below what the claimant will pay for silence). Add a claim-design rule: prefer "tripwire" claims that fail on
  precursors, and AI-weight or inference claims only against a specified deterministic reference implementation (07
  section 5.3 item 1). Do not import Hydra's divisor 1/(alpha x gap + 1) for ordinary claims (gap 1).
- **Layer / urgency:** docs / before-mainnet.
- **Rationale:** 09 sections 4.4, 5.1, 5.3, 6; the owner's second sentence is not in Hydra (09 section 5.1). Items (1) to
  (3) are Popper inference; no source tests them.
- **Cost/risk:** none. Risk is overstating; label as inference.
- **Recommendation:** adopt.

### A5. Add missing residual-risk entries and reword G2
- **Target:** design doc 11c (known residual risks) and goal G2.
- **Proposed change:** add entries for: (i) **ordering-authority proof theft**: whoever orders transactions sees a reveal
  in plaintext and can delay it past the 10-minute maturity while committing and revealing with its own address (first
  valid reveal wins, D3). Update (second review, C1/V1): this analysis assumed the thief commits only after seeing the
  proof; for Canary a thief with no secret could instead pre-commit from the public `claimParams` word and need no
  delay at all. D23 closes that variant, leaving (i) as written; a state-only verifier, which ignores the proof, stays
  front-runnable by any mature commit; (ii) **commit delayed past `unbondReadyAt`** gets no holdback by D16, so `settle` can run
  and the late commit reverts (client rule: commit at least the forced-inclusion delay plus margin before
  `unbondReadyAt`); (iii) **forced L1 reveal leaks the proof as calldata** for the whole delay; forced inclusion is
  safe for a commit and unsafe for a reveal; (iv) reveal races between independent hunters are decided by ordering
  authority and priority fees; (v) a hunter who has committed holds a free option to reveal or not, so the commit
  deposit is an option premium (D6); (vi) a visible commit tells a withholder that someone holds a proof; (vii) forced
  messages may alias contract-wallet senders: unverified. Reword G2 to: "cannot be blocked, stolen or delayed by Popper
  participants or contract logic; inclusion depends on the host chain's liveness and, on a rollup, its sequencer".
- **Layer / urgency:** docs / before-any-deploy (the owner should see these before freezing commit-reveal timing, 11b).
- **Rationale:** 10 section 5.1 items 1 to 5 (items 3 to 5 are inference from reading the contract, medium confidence;
  item 3 is now modelled by the sequencer suite; item 1 follows from `settle` and `commitChallenge` in the contract, high confidence); 02 section 5 items 1, 3, 4;
  03 section 5.2 item 2; 09 section 5.3.
- **Cost/risk:** none. Risk: false alarms if the sequencer analysis is wrong, which A6 would settle.
- **Recommendation:** adopt.

### A6. Tests: sequencer actor, exploit-and-claim bundling, thesis-style invariants
- **Target:** design doc section 11 (test plan) and 11b (release gates).
- **Proposed change:** add (a) a Foundry test with a "sequencer actor" that delays a hunter's reveal by the maturity,
  then commits and reveals as a thief, asserting the actual outcome and balances (confirms or refutes A5 item i); (b) a
  test of a hunter who commits, waits, exploits a mock subject and reveals in one transaction (09 section 8 item 10);
  (c) invariants in the style of the thesis lemmas: ledger conservation (shares and credits against vault balance),
  no theft (only the address bound in a matured commit receives the hunter payout), liveness of falsification
  (a matured valid commit with inclusion inside the window yields FALSIFIED unless another valid reveal came first),
  terminal finality, commit commutativity (commits commute because `challengeDeadline` uses a maximum; reveals do not),
  and "from ACTIVE or UNBONDING the only transition that moves principal to a non-claimant is a valid reveal".
- **Layer / urgency:** docs (tests live in the repo) / before-any-deploy.
- **Rationale:** 10 section 8 item 8; 02 section 5 item 5 (candidate statements, my wording; note that yield fees to
  `FEE_SINK` are not principal); design doc 11b requires 10^6 invariant runs per property.
- **Cost/risk:** none to the core; may reveal a need for A7.
- **Recommendation:** adopt.

### A7. Size `REVEAL_WINDOW` against forced-inclusion delay
- **Target:** `REVEAL_WINDOW = 24 hours` (the constant in `PopperRegistry`), design D7, CR-6, release gate "commit-reveal timing is
  unfixable after deploy" (11b).
- **Proposed change:** choose the constant at build time per target chain under the rule `REVEAL_WINDOW >=
  forced-inclusion delay F + COMMIT_MATURITY + margin`. Documented values (read only in summary form, re-check against
  the live contracts): OP Stack about 12 hours, Arbitrum up to about 24 hours (one search snippet conflicts). So Base or
  another OP Stack chain keeps 24 hours (about 2x slack); Arbitrum needs about 48 hours or an explicit decision to accept
  that a forced reveal lands at the inclusive edge of the window. Reject a claimant-chosen window (see cost) and an
  on-demand extendable window (A23 R6).
- **Layer / urgency:** core-immutable (constant only) / before-any-deploy.
- **Rationale:** 10 section 5.2 (arithmetic: a forced reveal sent at maturity lands near `committedAt + MATURITY +
  REVEAL_WINDOW` on Arbitrum at 24 hours); DAVE p.5 (a contract cannot see censorship); ECG p.2; CR-6 declined to raise
  the window to avoid pinning stakers. A longer window does **not** fix ordering-authority theft (A5 item i); it only
  lets a forced reveal land.
- **Cost/risk in the core:** a constant edit, no new logic. Cost: each extra hour adds at most one hour to the
  worst-case spam hold in D16, so 24 to 48 hours adds at most 24 hours to a 14-day minimum timelock (about 7 percent).
  A per-bond window would add a storage field and change `holdUntil` and `resolveCommit` arithmetic, and claimants would
  pick short windows, so it is rejected. Per-chain bytecode differs by one constant, which affects the "portable
  across Base and Arbitrum" claim in design doc section 3.
- **Recommendation:** adopt as an owner decision once the chain is chosen (question Q1). Verify F from the rollup
  contracts, not from documentation summaries, before freezing.

### A8. Check `VERIFIER_GAS` headroom for Phase 2 proof verification
- **Target:** `VERIFIER_GAS = 300_000` (the constant in `PopperRegistry`), D13, SPEC 3.4 Phase 2.
- **Proposed change:** before deployment, measure the on-chain cost of the intended Phase 2 verifiers on the target L2
  (a pinned-key Groth16 or RISC Zero verification plus signature checks). If the best measured figure leaves less than
  about 20 percent headroom under 300k gas, raise the constant before deploy (an exact value is the owner's call after
  measurement; the reveal must supply about cap times 64/63 plus margin, so a higher cap raises the minimum gas a hunter
  supplies and the worst-case cost a hostile verifier can impose on a reveal).
- **Layer / urgency:** core-immutable (constant) / before-any-deploy.
- **Rationale:** SPEC 3.4 itself states about 300k gas for a vlayer-style compressed proof, which equals the cap and
  leaves no room (08 section 5.3, 07 section 5.2); the figure is not supported by DECO (01 section 5 row 7) and is unverified
  here. The cap is the only place this limit can live: `isFalsified` is a single gas-capped staticcall (D13), so a
  Phase 2 verifier cannot exceed it, and after deployment the only remedy is a new registry, which resets every bond's SCD
  (the Lindy moat in SPEC 4.3). A stateful verifier that caches proofs is excluded by purity.
- **Cost/risk in the core:** a constant edit; no new logic. Risk: a hostile claimant-chosen verifier can burn up to the
  cap during a hunter's reveal (the hunter pays gas, the reveal reverts, nothing is pinned, D2); the cost to a hunter
  grows with the cap. Phase 1 verifiers are unaffected.
- **Recommendation:** defer until measured; do not raise on the current evidence, but put the measurement on the
  release-gate list (11b) so that the decision is made while change is still free.

### A9. Decide whether `FEE_SINK` is a plain address or a splitter
- **Target:** constructor immutable `FEE_SINK` (the `PopperRegistry` constructor); SPEC 4.1; SPEC 5.8 "fee and treasury flows".
- **Proposed change:** make the decision explicit before deployment. If the owner ever wants a share of the 10 percent
  yield skim and 3 percent slash fee to fund a canary or hunt treasury (A18), `FEE_SINK` must be a splitter contract
  from day one, because it cannot be changed. No core code changes: `sweepFees` pushes shares to the address with a plain
  transfer, so a splitter must accept the vault share tokens; forfeited commit deposits are burned, so no ETH flows to it. Include in the deploy dry run a test against the
  chosen sink.
- **Layer / urgency:** core-immutable (deployment parameter, no code) / before-any-deploy.
- **Rationale:** 08 section 5.5 rank 7 (at SPEC 4.2's 550 thousand USD per year at 100 million USD bonded, a 20 percent
  share is 110 thousand USD per year; arithmetic from SPEC figures). Aligns owner revenue with attention.
- **Cost/risk:** one more contract to audit; fee flows are one of the seven on-chain COSI indicators the SPEC wants
  handled (counsel item, design doc section 12 item 3; the FATF report itself was not read in any note). A splitter that
  reverts only blocks the sink's own sweep; credits stay recorded.
- **Recommendation:** adopt as an owner decision with counsel input (Q3); no engineering change to the core.

### A10. Client: never "tested"; payout now; depth against cost; claim type
- **Target:** design doc section 10 (client); SPEC 3.5 badge text.
- **Proposed change:** (1) show "unfalsified for N days at this depth", never "verified" or "tested"; (2) show hunter
  payout now (from `slashableAssets`, less 3 percent and the bond's tranche, labelled "before gas and vault exit
  haircut") with tranche and commit deposit beside it, and show tranche as a deterrence cost as well as a credibility
  signal (at the 15 percent cap hunter net falls from 0.97 to 0.82 of value, about 15.5 percent less hunter net, and the
  depth required to attract hunters rises about 18 percent); (3) show verifier
  check-cost class, unbonding length and the depth required for attention (the c/q table in 08 section 5.3, labelled
  as assumptions), and any hunt or canary coverage; (4) show claim type: conduct of the claimant versus attackable asset;
  (5) never compute a "safe up to" figure or traffic-light from depth alone; a depth ratio is shown only against a named
  denominator (spot value of an invariant target, labelled manipulable; or a claimant-declared exposure inside the
  `specHash` text, labelled unverified); (6) show count of burned commits only as a weak activity signal, since it can be faked.
- **Layer / urgency:** client / before-mainnet.
- **Rationale:** 08 section 5.5 rank 1; 09 section 5.5; 07 section 5.3 item 10 and Cat2 on finality language; 04 section 5.2 item 9
  (show live slashable value beside SCD).
- **Cost/risk:** none to the core; client text only.
- **Recommendation:** adopt.

### A11. Client: forced-inclusion-aware commit and reveal behaviour
- **Target:** design doc section 10; hunter tooling.
- **Proposed change:** reveal as soon as maturity passes; submit the commit through the sequencer and, if not included
  within minutes, also through the L1 forced path (safe, only a hash is exposed); use the forced path for a reveal only
  as a last resort and warn that the proof is public for the whole delay; warn when `unbondReadyAt - now` is less than F
  plus margin; display the chain's forced-inclusion delay beside `REVEAL_WINDOW`; document that contract-wallet sender
  aliasing on forced paths is unverified.
- **Layer / urgency:** client / before-mainnet.
- **Rationale:** 10 sections 5.1 and 5.2 (client behaviour list); OP and Arbitrum docs summaries.
- **Cost/risk:** none to core. Depends on A6 results.
- **Recommendation:** adopt.

### A12. Client: claim classes A to D, trust anchors, verifier flags, unbonding tiers
- **Target:** client tiers file; SPEC 5.3 tiering; design doc sections 9 and 10.
- **Proposed change:** (1) add a `claimClass` field: A digital deterministic self-contained (normal badge, with
  `insiderProvable` and `flipContestable` flags); B digital but attested off-chain (zkTLS, signed API, zkVM trace;
  "Attested" badge listing notary or prover set and proof system); C attested physical ("custody-dependent", persistent
  warning, show custodian, labs and procedure link; never "Bonded" without the label); D subjective, negative or
  victim-only ("not machine-verifiable"). (2) Rank hardware-attested adapters below cryptographic ones. (3) Add a
  `needsPublicData` flag for verifiers whose challengers must re-execute (weights, trace) with a link to where the data is
  published (`uri` stays inert, D20). (4) Show the on-chain verifier address and codehash beside any tier label (already
  planned). (5) Recommend unbonding length by claim type: static claims 14 to 30 days, dynamic or expensive-check claims
  30 to 90 days or more (core already allows up to 365). (6) Warn that spot-price invariants can be flipped inside one
  transaction with borrowed capital (already in design doc 9; keep the wording).
- **Layer / urgency:** client / before-mainnet.
- **Rationale:** 10 section 5.4 (table); 03 section 5.2 item 10; 07 section 5.3 item 9; 08 section 5.5 rank 2; 02 section 5
  item 6 (flash loans). Unbonding tiers help only if hunters mobilise (08 section 5.4).
- **Cost/risk:** none to core. The tiers file is non-authoritative by design (section 10); this adds fields to it.
- **Recommendation:** adopt.

### A13. Physical-goods stance in SPEC 3.4 and 7
- **Target:** SPEC 3.4 Phase 2 "Physical goods and lab assays"; SPEC 7 (truncated).
- **Proposed change:** state that physical-world claims are not offered in v1 and, if ever offered, are labelled
  "custody-dependent" with a public sampling procedure and k-of-n independent labs; that a signed lab report proves the
  report, not the sample's path; that physical custody evidence is procedural, not cryptographic. Record the
  "attestor-consistency bond" as a candidate (falsified by two valid conflicting signatures from one attestor for one
  sample serial) and its limit (it catches inconsistent lies, not consistent ones). Add the rule of thumb: a claim is
  bond-suitable only if falsifying evidence is public or provable on-chain, costly to forge relative to the bounty, and not
  creatable by hunter or vendor through physical access the contract cannot see.
- **Layer / urgency:** docs / before-mainnet.
- **Rationale:** 10 section 5.4; 01 section 5 row 8 and section 6 (the owner's third risk is half supported by DECO: it
  supports "server issued this content", says nothing of physical samples); JOH p.10-14 (213 seals defeated; a 2003
  paper); 05 section 5.2 (Nexus declined to cover what cannot be verified).
- **Cost/risk:** none. The seal evidence is dated and from a vulnerability-assessment team (10 section 6).
- **Recommendation:** adopt.

### A14. Mark SPEC 3.4 Phase 2 figures as unsourced
- **Target:** SPEC 3.4 "TLSNotary (April 2026 Proxy Mode cut proving to 1.6-4 s) with vlayer-style RISC Zero proof
  compression (about 300k gas on-chain)"; "Groth16 Solidity verifier".
- **Proposed change:** add a source citation to each figure from its primary documentation, or mark it "unverified" in
  the SPEC. Do not cite DECO or any note in this folder for them. Add a sentence that DECO's own proxy mode is cheap but
  assumes an injection-safe notary-to-server path and was not formally proved (01 section 4.6), and that its 2020
  comparison of TLSNotary concerns old versions, not current ones (01 section 4.11).
- **Layer / urgency:** docs / before-mainnet.
- **Rationale:** 01 sections 5 (rows 4, 7) and 6; 07 section 7; 08 section 5.3 (gas versus the cap, see A8).
- **Cost/risk:** none.
- **Recommendation:** adopt.

### A15. Phase 2 zkTLS falsifier requirements (checklist)
- **Target:** future `IFalsifier` adapters for web claims; SPEC 3.4 and 5.6.
- **Proposed change:** a zkTLS verifier is acceptable for listing only if its design states: (1) **who the verifier of
  the TLS session is**: DECO's verifier is an interactive, online party, so on chain a contract trusts one or more
  notary nodes, and the artifact checked is a notary or committee signature (Popper inference); (2) the notary set is
  fixed in `claimParams` or the verifier code, N-of-M, never claimant-controlled (a claimant-controlled notary is
  "unfalsifiable theatre", SPEC 5.3); economic security of the committee exceeds the bond it guards (collusion of
  prover and notary is outside DECO's analysis); (3) the attestation carries a notary timestamp and a challenge nonce and
  is bound to chain id, registry, bond id and hunter, mirroring D8; (4) `claimParams` fixes server identity, query
  template, statement, grammar, and a unique key and path, to defeat reflection and out-of-context quotes (01 section 4.5),
  and fits the 2048-byte limit (or commits to a hash of a larger spec supplied in the proof); (5) the session must be live:
  a Hunter cannot turn an old recording into a proof, so tooling and "probing services" must plan for a present notary;
  (6) proof-system risks: trusted-setup holders could forge, so pin verification-key hashes, use multiple notaries or
  proofs and cap exposure by verifier maturity (SPEC 5.6); (7) hunters need legal guidance (CFAA, site terms; 01 section 4.10);
  (8) gas against `VERIFIER_GAS` (A8).
- **Layer / urgency:** verifier / later.
- **Rationale:** 01 section 5 rows 1 to 14; 03 section 5.2 item 10.
- **Cost/risk:** none now; avoids building a verifier whose trust anchor is hidden.
- **Recommendation:** adopt as a design checklist; no code now.

### A16. Phase 2 AI, zkVM and optimistic-claim verifier shapes (checklist)
- **Target:** SPEC 3.4 "Deterministic AI Weight and Inference Bounds" and zkVM bonds; design V14.
- **Proposed change:** (1) keep interactive dispute games out of `IFalsifier` (single view call, passive claimant,
  pinning, fixed windows, stealable public game result, censorship surface per round; 07 section 5.1). (2) Admissible
  shapes for large computations: option A pure zk proof of re-execution contradicting the claim (proving must finish
  before the commit, so proving time must be well below the 14-day minimum timelock); option B non-interactive one-step
  fraud proof against a claimant-published trace (the hunter bisects alone off chain; the verifier checks Merkle
  openings and one VM step; the trace is insider-provable, so mark it `insiderProvable`; claimant must publish trace data,
  and a withholding claimant cannot be refuted); option D coarse committed trace plus zk for the one disputed node. (3)
  AI claims bind only a specified deterministic reference implementation (fixed seeds, fixed-point or software
  floating point), not a vendor's float-GPU stack, or last-bit differences cause false slashes. (4) Benchmark option B's
  gas against the verifier cap before promising it; the hash-count estimate in 07 section 5.2 is unmeasured. (5) A Solidity VM
  emulator and a zk phase-transition circuit are new trusted code: pin image hashes, differential-test against a
  reference VM, add negative vectors.
- **Layer / urgency:** verifier / later.
- **Rationale:** 07 sections 5.1 to 5.3 (the paper has no evaluation: no latency, gas or challenge-period figures; and its
  multi-phase design itself needs an on-chain zk proof, p.10).
- **Cost/risk:** none now.
- **Recommendation:** adopt as a design checklist.

### A17. N-version verifier patterns
- **Target:** Phase 2 verifier and wrapper design; SPEC 5.6 "multi-proof redundancy".
- **Proposed change:** document four patterns, all expressible without core change: (A) disagreement bond (a verifier
  contract calls two independent implementations inside the gas cap and returns true iff accept or reject differs);
  (B) AND-aggregator (slash only if both accept; cuts false slashes, raises false negatives; not recommended where the
  claimant chooses the pair); (C) multi-version subject with an invariant check that heads agree; (D) parallel bonds
  with different verifier versions. State the limit: independence is only as good as the claimant's choice; do not call two
  claimant-chosen verifiers independent.
- **Layer / urgency:** verifier, wrapper / later.
- **Rationale:** 09 section 5.4; 08 section 5.5 rank 3. Hydra's own independence evidence is a 1991 experiment (09 section 6).
- **Cost/risk:** none now; duplicates audit burden when built.
- **Recommendation:** defer.

### A18. Attention-funding wrappers
- **Target:** SPEC 3.1 Research Syndicates, SPEC 6 Adversarial Verification Syndicates; design G5.
- **Proposed change:** reference designs, built after the core ships, none touching it: (1) **class-level canary
  bonds** planted by third parties with jackpot J >= c / kappa (kappa the fraction of checked targets that are canaries;
  at c of 500 USD, J is 25 thousand USD at 2 percent, 10 thousand at 5 percent; assumed numbers) and a hidden flaw
  location; issuer addresses are public, so hunters can filter them, and a one-off claim has no class; randomness on an L2
  needs a beacon and trusts the sequencer; (2) **assurance-contract hunt pools** for one bond (refundable pledges until a
  threshold; the pool contract is itself the hunter address, D3 and D8, and forwards the payout), which fix free riding but
  create no honest-state income; (3) **claimant verification tax** (a wrapper that holds the claimant role routes a
  share of harvested yield to a hunt or canary fund); (4) **watcher services** that mobilise hunters on `UnbondingStarted`;
  (5) later research: proof-of-independent-execution stipends (a conjecture in KR, unproven). The attention challenge of
  opML needs a registered staked validator set and per-request events, so it does not fit standing bonds directly
  (07 section 5.3 item 6).
- **Layer / urgency:** wrapper / later.
- **Rationale:** 08 sections 5.3, 5.5, 5.6 (what does not transfer from TrueBit: forced errors need a controlled solver;
  planting must come from third parties); 06 section 5.2 item 4 (the DeSci page gives no pool rules); 09 section 5.7 row 5
  (alpha, the honest hunting rate, drives the needed bounty).
- **Cost/risk:** wrapper bugs cannot touch the core (D1, 4a). A canary issuer can self-claim at fee plus tranche only.
  Free riding on negative results remains.
- **Recommendation:** defer; revisit after the first bonds exist.

### A19. Co-underwriting pool design rules
- **Target:** SPEC 3.1 and 6 (Co-Underwriters, pools); design D1 and 4a.
- **Proposed change:** a wrapper that holds the claimant role must: cap exposure per bond, per verifier codehash and per
  vault as a share of the pool; model correlation (shared libraries, the same vault, the same verifier code, the same
  sequencer) instead of assuming independence; never let one stake back several bonds at once (it overstates "bonded
  credibility" and SCD); define exit semantics with caps or queues and publish a capitalisation ratio next to SCD; label
  any price or rate input as an oracle; keep any human claims process and any victim compensation in separate capital
  and out of the bond; do not copy Nexus's capital-ratio token price without separate analysis. A wrapper that adds
  privacy features (an Eagle-style committee) would be the hunter and custody the bounty for a moment and resembles the
  admin indicators of SPEC 5.8: warn.
- **Layer / urgency:** wrapper / later.
- **Rationale:** 05 sections 5.2 and 5.5; 03 section 5.2 item 5.
- **Cost/risk:** none to core.
- **Recommendation:** adopt as a checklist.

### A20. Regulatory vocabulary; Nexus is not a precedent; SPEC 6 numbers
- **Target:** SPEC 3.1 ("Co-Underwriters", "actuarial"), SPEC 5.8, SPEC 6.
- **Proposed change:** (1) commission a naming review with counsel of "underwriter", "premium", "actuarial" against SPEC 5.8's
  instruction never to market the system as unlicensed insurance (suggested neutral terms such as "stakers" and "yield
  share" are for counsel to judge); (2) do not cite Nexus's discretionary-mutual argument as support: it depends on a UK
  company, identified members, KYC and human claims discretion, none of which the core has; (3) remove or source the SPEC 6
  figures (2 percent premium, +0.5 percent, +15 percent spread, 50 thousand USD first-loss against 950 thousand USD
  staked): Nexus gives no rates, no spreads and never uses "actuarial" or "warranty"; (4) a wrapper that adds victim
  compensation moves toward Nexus's side of the line (D12) and inherits its legal question.
- **Layer / urgency:** docs / before-mainnet.
- **Rationale:** 05 sections 5.3, 6 item 10; design doc section 12 item 3.
- **Cost/risk:** none; legal outcome is for counsel (none of the notes is legal advice).
- **Recommendation:** adopt.

### A21. Commit-reveal wording; no privacy features; D6 as option premium
- **Target:** SPEC 5.1; design D6, D8, D9; client copy.
- **Proposed change:** say that Popper's commitment binds proof authorship (D8) and, since D23, hides the proof itself
  until the reveal, but does not hide the target or time of a challenge; that the thesis critique of commit-reveal concerns ordering fairness and does not apply directly (it neither
  supports nor refutes SPEC 5.1); that no privacy feature (submarine commitments, time-lock or delay encryption,
  threshold encryption, MPC committees) belongs in the core, because each needs a trusted party, exotic hardware or a
  committee (a privacy wrapper would be the hunter); and that "timelock" in SPEC 3.3 means a withdrawal delay, not time-lock
  cryptography. Describe the commit deposit as an option premium against a free reveal-or-not choice, noting its size
  cannot match the unknown value of concealment. The docs stance on privacy: pseudonymity only; counsel, not any note,
  answers COSI questions.
- **Layer / urgency:** docs / before-mainnet.
- **Rationale:** 02 section 5 items 1, 2, 13; 03 sections 5.1 and 5.2 items 1, 2, 3, 5, 9; 09 section 5.3.
- **Cost/risk:** none.
- **Recommendation:** adopt.

### A22. Literature and prior-art citations, with scope limits
- **Target:** SPEC 2 (prior-art paragraph); a future references section.
- **Proposed change:** (1) add Hydra as the nearest named prior art for an automated, trust-minimised bounty, noting the
  differences (09 section 5.2); (2) add one sentence that "optimistic" does not imply "subjective": opML's referee is a
  mechanical one-step VM, not jurors (SPEC's UMA and Kleros sentence is not contradicted; those systems were not read
  here); (3) cite the DeSci Atonement #10 page only as "an independent June 2025 statement of the idea", with the
  caveat that it has no author, no evidence, no resolver and no mechanism (06 section 6); (4) do not adopt its auto-expiry
  that pays challengers for the absence of replication (06 section 5.2 item 12); (5) cite DECO, TrueBit, opML and the
  rollup papers for what they establish, with their scope limits; (6) add the Luu et al. and EigenLayer papers once supplied.
- **Layer / urgency:** docs / before-mainnet.
- **Rationale:** 09, 07 section 5.3 item 12, 06 sections 5 and 6, 01 section 6.
- **Cost/risk:** none.
- **Recommendation:** adopt.

### A23. Rejected core changes
All proposals below would change an immutable core or its timing. Each was considered and is not recommended.

| ID | Proposal | Why rejected | Source |
|---|---|---|---|
| R1 | Submarine commitments (hidden commits) in core | Needs block-inclusion proofs or deposit-address tricks; depends on ordinary-traffic anonymity (2 to 3 percent of early-2018 Ethereum traffic); built for a miner-level rewinder not a sequencer; would break D3, D8, D9 and D16's visibility of commits; unfixable after deploy | 09 sections 5.6, 4.6; 03 section 5.2 item 3 |
| R2 | Earliest-commit-wins rule instead of first valid reveal (D3) | Reopens the pinning that D2 and D16 avoid: a fake early commit would block later hunters for a window; no evidence it is safer for visible commits | 09 section 5.6; design D2, D3 |
| R3 | Graded or partial payouts (verifier returns severity) | Breaks the strict 0/1 ABI (D13); Hydra's bounty is below the balance only because the balance is a separate asset | 09 section 5.6 |
| R4 | On-chain declared-exposure field | Unverifiable cheap talk; put it in `specHash` text and label it in the client | 09 section 5.6 |
| R5 | Lower `SLASH_FEE_BPS` or `MAX_TRANCHE_BPS` for hunter margin | Not on this evidence; revenue is fixed by SPEC 4.1 and the tranche prices self-slashing (D12); show the cost in the client instead (A10). Owner's call (Q5) | 09 section 5.6; 08 section 5.5 rank 9 |
| R6 | On-demand extendable reveal window | A contract cannot see censorship; a trigger needs an oracle or a human (G1) | 10 section 5.2; DAVE p.5 |
| R7 | Grace period so late commits still count | The edge only moves: settle must also wait the grace, which is equivalent to a longer minimum unbond (my analysis) | 10 section 5.1 item 1 |
| R8 | Intersubjective slashing, veto committee, human or token arbitration in core | Conflicts with G1, G2, deterministic timing, and COSI hardening; EigenLayer itself removed its global veto committee from the core | 10 section 5.3; 04; 05 |
| R9 | A core subsidy for hunting attention | Needs a payee rule, which is governance | 08 section 5.1 row 2 |
| R10 | Interactive dispute game inside the core | Does not fit a single view call; pinning; stealable public outcome | 07 section 5.1 |
| R11 | Raise `MIN_UNBONDING` above 14 days | Claimants would pick the minimum anyway and adoption falls; use client tiers (A12); revisit only if the owner wants a stricter floor (Q6) | 08 section 5.5 rank 2; 10 section 5.1 |
| R12 | Raise `MAX_CLAIM_PARAMS` above 2048 bytes | Not needed: large specs can be committed by hash and supplied in the proof | 01 section 5 row 2 (inference) |
| R13 | Voter or verifier-reward parameters | Popper has no voters; a split pool is what TCRs needed | 04 section 5.2 item 4 |
| R14 | Time-lock, delay or threshold encryption of reveals | Memory-heavy isogeny assumptions, FPGA extractors, committees; not zero-admin | 03 section 5.1 |

## 3. SPEC and message claims the literature does not support, or contradicts

Each item says where the claim sits, what the sources show, and the suggested handling. "Owner message" means the
paragraph the owner pasted when asking for these notes.

| # | Claim | What the sources show | Handling |
|---|---|---|---|
| S1 | SPEC 2: TCRs "collapsed under voter apathy and plutocratic capture" | Goldin's TCR 1.0 is a proposal with no outcomes; it lists these as risks (04 sections 4.14, 6.1) | A1 |
| S2 | Owner message: the Verifier's Dilemma is by "Teutsch and Reitwiessner" | Named in Luu, Teutsch, Kulkarni, Saxena (CCS 2015); TrueBit cites it as [50] (08 section 6; 07 section 5.4) | A2 |
| S3 | Owner message: "if a bond survives 500 days ... mercenary labs and fuzzers earn 0 and stop testing" | Directionally supported by TB p.6 and JSST p.13 only; neither models labs, fuzzers, batches or vendors who change behaviour; 500 days is inference (08 section 6) | A3 |
| S4 | Owner message: skeptic assay pools or a yield slice "directly mitigates" it | Not in TrueBit (it taxes task givers and randomises which task is faulty); KR and the Arbitrum paper report weaknesses of that design (08 section 6) | A3, A18 |
| S5 | Owner message: a zero-day is worth more "on the black market"; "in software/firmware" | Hydra says grey markets, covers software and smart contracts, never firmware (09 section 5.1) | A2, A4 |
| S6 | Owner message: "Bond depth therefore functions as a lower bound on the economic security of the claim" | Not in Hydra, which argues for escaping bounty >= value; true only as "price of silence" under stated assumptions; the bond is not the protected asset (09 section 5.1) | A4 |
| S7 | Owner message: TrueBit, EigenLayer, DECO as sources for challenge censorship and chain of custody | TrueBit assumes censorship away (TB p.9); DECO has no custody component; EigenLayer's intersubjective slashing is the 2024 EIGEN paper (unread) and addresses unverifiable faults, not censorship; the veto committee was dropped from core (10 section 6) | README 6.3; A13 |
| S8 | Owner message: zkTLS proves an independent lab issued a failing report but not that the sample was untampered | Supported: DECO treats the server's reply as ground truth and covers digital records only (01 section 6); custody is procedural (10 section 4.3) | A13 |
| S9 | SPEC 3.4: TLSNotary Proxy Mode 1.6 to 4 s; vlayer-style compression about 300k gas | Not in DECO (2020, no gas data) and not checked in any note; 300k equals `VERIFIER_GAS` leaving no headroom (01 section 6; 08 section 5.3) | A8, A14 |
| S10 | SPEC 3.4: zkVM and Groth16 verifier within the core's cap; deterministic AI-weight bonds | Needs measurement (A8); AI claims need a deterministic reference implementation, quantisation changes the verified object (07 section 6 item 8); V14 already cut them from phase 1 | A8, A16 |
| S11 | SPEC 5.1: commit-reveal means MEV searchers cannot front-run | Only partly true. A copied commitment is useless (D8) and, since D23, nobody can pre-commit to a proof they do not hold. A copied *proof* is not worthless: whoever orders transactions and sees the plaintext reveal can commit, hold the hunter's reveal for the 10-minute maturity and reveal first (10 section 5.1 item 3, modelled by the sequencer tests); first-valid-reveal races are ordering contests (02 section 5 item 4); a state-only verifier is front-runnable by any mature commit. Before D23 even the pre-commit variant won for Canary with no delay (second review C1/V1); this row used to say "true against copying a pending proof or commitment" | A5, A6 |
| S12 | SPEC 5.2: slashing yourself is negative-EV because anyone can beat you to the backdoor | Already qualified in design doc section 9 for insider-provable verifiers; Hydra adds prize effect and hush margin as further qualifiers (09 section 5.1) | A4 |
| S13 | SPEC 5.2: a higher burn tranche signals more credibility | It also lowers hunter net by up to about 15.5 percent (0.97 to 0.82; required depth rises about 18 percent) and widens the hush margin (09 section 5.3; 08 section 5.3) | A10 |
| S14 | Design G2: a valid falsification "can never be blocked, censored, stolen, or delayed" | Conditional on host-chain inclusion; already reworded as "ledger-final" in 11c; sequencer ordering can delay and steal (02 section 5 item 3, 10 section 5.1) | A5 |
| S15 | SPEC 1 and 3.5: "Bond Depth x Survival Time under open global adversarial attack" as a live trust metric | Survival is time without a successful proof, not evidence of testing; an unchallenged claim convinces only those who believe someone was watching (08 section 5.3; 07 Cat2; 09 section 5.5) | A3, A10 |
| S16 | SPEC 4.3: hunters monitor the canonical event stream (Schelling point) | Nothing in the sources shows attention follows the canonical ledger when checks are costly; attention starvation (08 section 5.1) | A3 |
| S17 | SPEC 6: "2 percent premium, +0.5 percent spread, +15 percent, 50 thousand and 950 thousand USD" and "actuarial" | Nexus has no rates or spreads and never uses "actuarial" (05 section 6 item 10); the figures have no support in these notes | A20 |
| S18 | SPEC 3.1, 6, 5.8: insurance vocabulary versus "never insurance" | Nexus's legal shelter relies on a legal person, membership and discretion; none transfers (05 section 5.3) | A20 |
| S19 | SPEC 5.1: "multiple concurrent commits resolved in first-valid-commit order" | Superseded by D3 (first valid reveal); Hydra's earliest-commit rule assumes hidden commits (09 section 5.3) | none (design doc governs); keep V3 note |
| S20 | Chiang thesis P4 reference dates Hydra 2019 | The USENIX proceedings date is 2018; ePrint report number is 2017/1090 (09 section 6 item 8) | A2 |
| S21 | SPEC 2: Hats, UMA, Kleros statements; Sky and Aave vaults; FATF COSI; OECD CARF | No note covers them; unverified here | outside scope; owner to supply sources |
| S22 | (Risk of misuse) DECO's remark that TLSNotary relies on deprecated TLS and offers no privacy from the oracle, if quoted against SPEC 3.4's TLSNotary | The remark dates from 2019-2020 and concerns old versions; it says nothing about current proxy-mode TLSNotary, so it neither supports nor contradicts SPEC 3.4 (01 section 4.11) | A14 |

## 4. Open questions for the owner

1. **Q1 Target chain.** Which chain or chains (Base, Arbitrum, other)? It sets the forced-inclusion delay and so A7.
   Should the bytecode be identical across chains (one conservative window) or built per chain?
2. **Q2 Phase 2 scope.** Will Phase 2 on-chain verifiers (zk proofs, Groth16, RISC Zero) be expected to run under the
   current core? If yes, A8 must be measured before deployment; if Phase 2 would be a new registry, say so openly in the SPEC.
3. **Q3 `FEE_SINK`.** Plain address, or a splitter that can fund a canary treasury (A9)? Counsel involvement and who
   holds the pseudonymous keys are yours to decide; no note answers the COSI question.
4. **Q4 Launch wedge.** Canary, KeyCompromise and SignedRelease claims are insider-provable, so depth does not
   function as market-priced security for them (design doc section 9). Do you accept that framing in public text? Please
   send the truncated remainder of SPEC 7 if the wedge should be revisited.
5. **Q5 Tranche cap.** Keep `MAX_TRANCHE_BPS` at 1500, knowing a full tranche lowers hunter net by about 15.5 percent (0.97 to 0.82; the depth needed to attract hunters rises about 18 percent)?
   The notes recommend keeping and displaying the cost (R5).
6. **Q6 Unbonding floor.** Keep `MIN_UNBONDING` at 14 days and tier by claim type in the client (A12), or set a higher floor?
7. **Q7 Physical goods.** Confirm that physical-world claims stay out of v1 (A13), and whether attestor-consistency bonds
   interest you for Phase 2.
8. **Q8 Wrapper ownership.** Will you build the canary or hunt-pool wrappers (A18) yourself, leave them to others, or both?
9. **Q9 Referee documents.** Please supply, when convenient: Luu et al. 2015; the EigenLayer and EIGEN whitepapers; the
   Hydra extended version (ePrint 2017/1090). Until then A2, A5 (EigenLayer parts) and README 6.3b carry the caveats noted.
10. **Q10 Publication.** Should corrected SPEC wording (A1, A3, A4, A20, A22) be applied to `docs/SPEC.md` (the owner's
   brief, reproduced as source of truth), or kept in the design doc with a deviations list as for V1..V15?
11. **Q11 Source questions for the docs.** UMA, Kleros, Hats and FATF statements in SPEC 2 and 5.8 need sources; do you
   want a second research pass on them?
12. **Q12 Skim constants.** Keep `MAX_SKIM_ELAPSED` at 90 days and `MAX_YIELD_BPS_PER_YEAR` at 10,000, knowing that on a
   flash-manipulable vault one call after at least 90 days idle can move about 22.2 percent of the mark to the claimant
   and about 2.47 percent to the sink (design D21, threat model T8)? A 7-day clamp or a 5,000 rate cap shrinks the
   spike at the cost of a keeper duty or of sink fee (design section 12, Q12). Added after the second review.

## 5. What these notes do not settle

- **Fidelity of these notes to the source PDFs is UNVERIFIED.** They are paraphrases written by the research pass; nobody
  has re-checked them page by page against the papers. The owner can re-supply the papers (Q9) so the notes can be audited.
- The sequencer-theft and commit-edge findings began as reasoning from the contract; the sequencer suite (A6) now models
  the ordering-authority case, but the L2-specific parts (forced inclusion, sender aliasing) cannot be exercised by an
  L1-style EVM test and remain unverified.
- The hunter expected-value tables use assumed inputs and a one-shot model; no source supplies hunt costs or priors (08 section 6).
- EigenLayer facts are second-hand from web summaries; forced-inclusion figures are from documentation summaries that
  may have changed.
- Nothing here is legal advice; Nexus's legal claims are a UK 2018 view and the FATF material was not read.
- Static analysis, audit and the release gates in design doc 11b remain the controlling checks for any change to the core.
