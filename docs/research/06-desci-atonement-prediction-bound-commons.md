# Research notes 06: "DeSci Atonement #10: Prediction-Bound Commons" (Quantum Wiring web page)

Notes by paraphrase only. No copy of the page is stored in this repo. The owner supplied only a URL, so the page can be re-fetched, but a web page can change or vanish; the owner may want to archive a copy outside the repo.
Citation convention: the source is one unpaginated web page. **Main §N** = the Nth numbered section heading on the page (§1 ProofForge, §2 FalsiShield, §3 MeritForge, §4 DAGFlow, §5 TruthBond), plus "Why" for the section "Why These Solutions Work" and "Concl." for its closing section. Three sibling pages of the same series were also read: **S9** = Atonement #9, **S8** = Atonement #8, **SC** = the series "Conclusions" page. They are cited by their own section numbers.
"Popper inference" marks my own reasoning, which the source does not state. "My derivation" marks anything computed by me.
Design-doc references: D1..D22 and V1..V14 are in `docs/superpowers/specs/2026-12-16-popper-core-design.md`; G1..G6 are its goals (section 2); SPEC n.n means `docs/SPEC.md`.

## 1. Bibliographic block

| Field | Value |
|---|---|
| Title (HTML `<title>`) | "Quantum Wiring : DeSci Atonement #10: Prediction-Bound Commons". The article's own heading is "Cypherpunk Solutions to Hybrid Enclosures: Dismantling Double Rent-Seeking Through Cryptographic Commons". **"#10" is the tenth part of a numbered series, not a version number** ("1.0" in the task brief is a misreading of the URL slug `desci-atonement-10`) |
| Author | **None stated.** No byline, affiliation, contact, or "about" text on the page or on the three sibling pages. Site name is "Quantum Wiring". The footer says the site was made with Pelican (a static-site generator) using a theme adapted from "Monospace". Do not attribute authorship |
| Date | Displayed "Thu 19 June 2025"; machine-readable `2025-06-19T00:00:00+01:00`. The HTTP `Last-Modified` header says Mon, 23 Jun 2025 18:17:49 GMT, and it is identical on all four pages fetched. Popper inference: that is a site build or upload time, not an edit date for this page |
| URL | https://quantumwiring.com/2025-06/desci-atonement-10-prediction-bound-commons.html |
| Venue / status | Self-published website article. No peer review, no preprint server, no DOI, no reference list. Treat as a secondary, unreviewed source |
| Access date | 2026-12-16 |
| How supplied | The owner pasted the URL in the chat on 2026-12-16 (together with five PDFs and one other web page). Fetched by me on 2026-12-16 through the agent's outbound proxy. `WebFetch` returned only a condensed summary, so I downloaded the raw HTML with `curl` and converted the tags to plain text with a script kept outside the repo |
| Copyright / licence | None printed on the page. Assume all rights reserved by the site operator. These notes paraphrase and quote only short fragments |
| Series context | A series of 2025 posts on "DeSci" (decentralized science): "10 sins of DeSci", ten "DeSci Sin" posts, a bonus sin, an introduction, ten "DeSci Atonement" posts, and a closing "DeSci Atonement Conclusions" (dated 2025-06-23). This page is Atonement #10 and answers "DeSci Sin #10: Hybrid Enclosures", which I did not read. Titles are from the site navigation list on the page |
| Sibling pages read | S9 "DeSci Atonement #9: Truth-Staked Merit" (2025-06-17); S8 "DeSci Atonement #8: Dynamic Truth Networks" (2025-06-06); SC "DeSci Atonement Conclusions" (2025-06-23). URLs are the ones printed in the navigation of the main page |

## 2. Coverage statement

**Read in full:** the main page, every word of the article body (the title block, the TLDR list, the intro paragraph, §1 to §5, "Why These Solutions Work", the conclusion, and the site navigation list). The extracted text is about 12.5k characters including the navigation list.

**Read in full (siblings):** S9, S8 and SC, each as extracted text. I chose these because this page cites **no external primary reference at all** (its only links are "Previous Section" and "Next part"), so I used the three most relevant neighbouring pages instead: S9 and S8 hold the falsification and slashing mechanisms that this page summarises, and SC gives the series' own summary of its prediction-market primitive.

**How the text was read, and one limit:** the page text comes from raw HTML with tags stripped. Where a sentence in SC ends with a stray space before the full stop (for example after "oracle-verified results"), the original may have had citation markers that are now gone. This is my guess; I cannot see them.

**Not read:** the one image on the main page (a 300 by 300 JPEG in the header; I did not download or view it); the other 22 pages listed in the site navigation (20 are part of the DeSci series, including "DeSci Sin #10: Hybrid Enclosures", Atonements #1 to #7 and the introduction; 2 are unrelated health posts); the site's home page and its "Investors", "Timeline and Milestones" and similar pages; and every external link inside the sibling pages (a VitaDAO forum post, an Augur help-center page, a NounsDAO news article, nanopub.net, IPFS docs, a PubMed Central article, a GitHub repository, Augur's GitHub organisation, a YouTube "soundtrack" link). I made no search about who runs the site.

**Searches:** three web searches only to confirm exact titles for the follow-ups list (section 8). I read search-result summaries, not the papers.

**Unreachable hosts:** none. No request was refused.

## 3. Summary

The page is the tenth "atonement" in a blog series on decentralized science. It argues that "Hybrid Enclosures", meaning Web3 projects that pair token issuance with ordinary patent or licence monopolies, extract rent twice. It proposes five mechanisms to avoid IP dependence: ProofForge (CC0 release, on-chain provenance, optional Lightning micropayments), FalsiShield (zero-knowledge prior-art registries, prediction markets on litigation risk, defence pools that bet against patent validity), MeritForge (non-transferable contribution tokens with decaying voting power, and outcome-vested options), DAGFlow (Git-like versioned knowledge with falsification markets and forking), and TruthBond (researchers stake 30 percent of their funding in a bond that is slashed if independent replication fails, skeptics stake in challenge pools to win rewards, and long-term funding unlocks only after third-party confirmation of impact). Only FalsiShield's patent shorting, DAGFlow's falsification markets and TruthBond relate to falsification, and the page gives each as a few bullets with no rules for who decides an outcome, how disputes end, or how rewards are split. The page contains no evidence, no formal model, no code, no parameters beyond one stake percentage, and no references. It is useful to Popper as concept-level prior art and as a list of things a design would have to specify, not as a source of mechanisms or proof that they work.

## 4. Detailed notes

### 4.1 The problem the page says it answers
- "Hybrid Enclosures" is the page's term for Web3 projects that combine blockchain tokenization with traditional IP monopolies, which it calls "double rent-seeking" and says is worse than pure centralized control because value is extracted from both the decentralized community and the legacy patent system (intro). This is asserted; no example project is named on this page.
- The page's goal is mechanisms that "eliminate IP dependency while defending against IP-based attacks" (intro). Falsification appears as one tool among several, not as the organising idea. The phrase "prediction-bound" appears only in the page title, URL and navigation; the article body never uses or defines it (checked by text search).

### 4.2 The five mechanisms
**§1 ProofForge (commons licensing).**
- Base layer: every research output is placed under a CC0 public-domain dedication with a blockchain timestamp. Contracts mint "Provenance NFTs" recording creation, method and contributor attribution, explicitly without granting IP rights. Example: a gene-therapy study published on IPFS (§1).
- Value layer: commercial users may opt into Lightning Network micropayment streams for support, dataset upkeep and expert consultation. Payments go to contributors in proportion to Soulbound Contribution Tokens (SCTs). The page says this reproduces licensing economics, "as seen in successful open-source sustainability models", with no example or data (§1).

**§2 FalsiShield (adversarial IP defence).**
- "Prior Art Oracles": researchers submit work to decentralized prior-art databases using zero-knowledge proofs to establish priority without revealing content. Prediction markets let participants bet on whether a work will face IP challenges, "pricing" litigation risk in real time. High-risk work triggers crowdsourced prior-art mining (§2). The word "oracle" appears only in this heading; no oracle design is given.
- Legal defence pools: communities stake tokens in mutual-defence DAOs that fund challenges to frivolous IP claims. "Adversarial shorting": participants bet against a patent's validity and are rewarded for successful invalidation (§2). This is the only place on the page where a bettor profits from proving something false by an external process (a patent office or court), with no description of that process.

**§3 MeritForge (contribution-bound allocation).**
- Governance power comes from SCTs minted for verifiable work (peer reviews, replications, code commits). SCTs lose "some" voting power each year unless refreshed. The rate is not given on this page; S9 §3 says 10 percent a year.
- Contributors can fork the reputation graph when governance is captured and take a proportional share of the treasury.
- Outcome-vested funding: instead of speculative tokens, researchers get options that convert to governance tokens only if predefined impact metrics are met. The only example is 100 or more independent replications within two years (§3).

**§4 DAGFlow (Git-like knowledge evolution).**
- Research is stored as versioned "knowlets" in a Merkle DAG, so corrections do not erase history.
- Falsification markets: community members bet on claim validity. Failed assertions go to "retracted" branches. Successful challenges trigger "proportional" treasury redistribution from failed proposers to validators (§4). Who judges success, and how, is not stated.
- Forkable licensing: knowledge graphs fork if licence terms become restrictive, and contributors migrate to CC0-compliant branches (§4).

**§5 TruthBond (falsification-backed accountability), the part closest to Popper.**
- Adversarial escrows: researchers stake **30 percent of their funding** in falsification bonds, "slashed if work fails independent replication" (§5). Skeptics can stake tokens in challenge pools against a piece of research and claim rewards for a successful falsification. The page presents this as quality control "without relying on centralized peer review gatekeepers".
- Retroactive validation: long-term funding unlocks only after third-party confirmation of impact metrics, listed as successful replications, clinical outcomes or adoption rates. Failed validations trigger "proportional burns" of staked tokens, "redistributing funds to validation DAOs" (§5). The claim is that this stops "pump-and-dump" research cycles.

**What §5 does not specify** (checked against the full text):
- Who performs or certifies "independent replication", and what counts as failing it.
- Who decides a dispute, and any appeal path.
- The split of a slashed stake between challengers, validators and anyone else. The page gives no split. S9 §2 says challengers get 50 percent of the proposer's stake, and does not say where the other 50 percent goes.
- What a skeptic loses if the challenge fails, and how much a skeptic must stake.
- When the 30 percent is returned if nobody challenges, and for how long it is locked.
- Whether the stake is the researcher's own money or a holdback from the funder's grant. "30% of funding" reads as a holdback from the grant (my reading), which matters for who bears the loss.
- How a physical or human replication result gets on-chain.
- Any defence against collusion, Sybil accounts, bribery, or the researcher challenging their own work (the text contains none of the words Sybil, collusion, bribe or manipulation).

**Internal tension in §5:** it says failed validations "burn" staked tokens and also that funds are "redistributed" to validation DAOs. A burn destroys the tokens and a redistribution moves them, so the page does not say which happens.

### 4.3 "Why These Solutions Work" and the conclusion
- Three slogans organise the argument: "Cryptographic Over Legal" (contracts enforce commons licensing, ZK proofs establish prior art, timestamps replace patent systems), "Economic Over Coercive" (micropayments, prediction markets as "collective intelligence", burns and slashing as accountability) and "Exit Over Voice" (forkable repositories and reputation graphs, contribution-weighted treasury).
- The conclusion calls the mechanisms "self-healing commons" and ends with the line "commons thrive through code, not courts" (Concl.). No limitations section exists.

### 4.4 Numbers on the main page (all of them)
| Number | Where | Status |
|---|---|---|
| 30 percent of funding staked in a falsification bond | §5 | Unexplained; no derivation, no comparison |
| 100 or more independent replications within two years | §3 example | Illustrative threshold for an option |
| Annual voting-power decay, rate not given | §3 | Rate missing |

That is all: no fees, bond sizes, windows, probabilities, gas figures, latencies or proof sizes. A search for "%" finds one hit.

### 4.5 Relevant details from the three sibling pages
- **S9 §2 "FalsiMark: Adversarial Replication Markets":** stake tokens to bet that a study will fail replication; if falsified, challengers claim 50 percent of the proposer's stake. The example in the same section says skeptics "gain influence" if replication fails, which is a reputation reward, not a money reward, so the section is not internally consistent. It is said to mirror Augur's dispute slashing (link to an Augur help-center page, not opened).
- **S9 §3:** SCTs lose 10 percent of voting power a year. S9 §1: non-transferable SCTs minted for reviews, code commits and replications; credited to a VitaDAO forum discussion (not opened).
- **S8 §3 "DAGMark":** traders bet on whether a nanopublication will be retracted, using "Augur-like" markets; an invalidated claim triggers contracts that prune it from consensus datasets and redistribute stakes to "correctors".
- **S8 §2 "DAGCorr":** in a hydroxychloroquine example, after replication failures 70 percent of staked tokens migrate to the corrected branch. **S8 §4 "DAGStream":** claims that are not replicated auto-merge into an archive branch after 2 years and **funds are released to challengers**; the example is an ivermectin claim.
- **SC "Prediction Market Framework" (Primitive 1):** outcome-dependent allocation "driven by oracle-verified results", with 20 to 30 percent of budgets escrowed to reward successful challengers, milestone-triggered releases, "safety bonds" (validator stakes slashed if safety assessments prove incorrect) and impact-metric options. The main page says 30 percent (Main §5); SC says 20 to 30 percent. No oracle is described anywhere in the four pages.
- **SC "Programmable Access Control":** includes "counter-bond overrides", where a third party can accelerate the release of data by posting a larger stake. Not developed.

### 4.6 Evidence versus argument
- **Argument only.** There is no data, no case study, no simulation, no formal incentive analysis, no theorem, no code, no gas or latency figure, and no reference list. Every effect ("prevents pump-and-dump cycles", "makes enclosure attempts self-defeating", "creates market-driven quality control") is asserted.
- The named mechanism labels (ProofForge, FalsiShield, MeritForge, DAGFlow, TruthBond, FalsiMark and the like) appear to be this series' own coinages for proposals. Nothing on the pages says an implementation exists, and I did not search for one.

## 5. Relevance to Popper

Kinds: core | wrapper | client | docs | phase2. Everything in the "Popper inference" column is mine.

### 5.1 Prediction-bound claim versus Standing Falsification Bond

| Dimension | Page (TruthBond, FalsiMark, DAGMark) | Popper (SPEC 3.4, 5.1; D3, D6, D11, D13) |
|---|---|---|
| What is staked | Researcher stakes 30 percent of funding; skeptics stake tokens in challenge pools (Main §5) | Claimant locks own ERC-4626 shares (SPEC 3.2). A hunter posts only a small native-ETH commit deposit (D6) |
| What is falsified | "Work" failing "independent replication" (Main §5): an empirical, usually human or lab process | A claim fixed at creation; `IFalsifier.isFalsified(claimParams, proof)` returns 0 or 1 (SPEC 3.4, D13) |
| Who decides | **Not specified.** SC gestures at "oracle-verified results"; S8 and S9 point to Augur-like markets and dispute slashing | The verifier contract. No human, no oracle in core (G1, G2) |
| Timing | Release tied to later "third-party confirmation" (Main §5); two-year windows in examples (Main §3, S8 §4) | Standing: open until falsified or unbonded (14 to 365 days, D15) |
| Payout | Challengers share slashed stakes (split unstated, Main §5; 50 percent in S9 §2); burns and redistribution to "validation DAOs" (Main §5) | Hunter gets the remainder after the 3 percent fee and a burn-only tranche of at most 15 percent (D11, D12). No other recipient |
| Cost of a failed challenge | Not stated | Hunter loses the commit deposit only if the commit is never revealed (D9, D10). A reveal that fails verification reverts and costs nothing but gas |
| Who bears the loss | Possibly the funder's money, not the researcher's (my reading of "30% of funding") | The claimant's own capital (SPEC 1) |

Popper inference: a Standing Falsification Bond is the degenerate case of a prediction market in which the resolver is a pure function evaluated on-chain. The market designs on this page need a resolver for each claim, and the page never supplies one. That omission is exactly what Popper's core removes by accepting only deterministic verifiers, and it is also why Popper cannot yet cover replication-type claims (see 5.2 item 2).

### 5.2 Item-by-item mapping

| # | Target | What the source says (ref) | Popper inference | Kind |
|---|---|---|---|---|
| 1 | Falsification-as-market, SPEC 1 thesis | A bond slashed if replication fails plus skeptic challenge pools (Main §5); falsification markets (Main §4); shorting patent validity (Main §2). Dated 19 June 2025 | Concept-level prior art for "stake behind a claim, paid to whoever refutes it", aimed at research funding. It gives no mechanics and no evidence, so it cannot be cited as support that the idea works. If cited at all, cite it as an independent statement of the idea, with the caveat in section 6 | docs |
| 2 | Resolution problem for non-deterministic claims (replication, lab assays); SPEC 5.6, SPEC 7, Phase 2 | The page never says who resolves. "Prior Art Oracles" (Main §2) is a heading only. SC mentions "oracle-verified results" once with no design | Three possible routes, none from this source. (a) A deterministic verifier that checks a signed attestation (zkTLS report, signed lab assay), keeping the core unchanged. (b) A verifier that reads an Augur-style intersubjective outcome, which brings back human arbitration and must be labelled a separate trust tier in the client. (c) Keep such claims out of the launch set (SPEC 7 already warns against vague physical-world claims). Route (b) is technically possible under D13's strict `staticcall`, but I did not check it against the code | phase2 / client |
| 3 | Funding hunters; verifier's dilemma (owner's list) | Challengers are paid only on success: shares of slashed stakes (Main §5, S9 §2), "validation DAOs" funded from burned or redistributed stakes (Main §5), escrowed budget "to reward successful challengers" (SC). The term "dilemma" never appears in the article. No payment exists for monitoring a claim that stays true | The page does not address the verifier's dilemma. Popper pays on success only (D11), so the same gap exists. Any continuous-testing fund (for example, routing part of recognised yield to randomised testers) is not supported by this source and would be a wrapper, because core fees are immutable and fixed (SPEC 4.1, G1) | wrapper / docs |
| 4 | Challenge pools versus SPEC 3.1 Research Syndicates and SPEC 6 Adversarial Verification Syndicates | Skeptics pool stakes against a work and claim rewards on falsification (Main §5) | Same wrapper idea as SPEC 6 "Hunt Pool". The page gives no pro-rata rule, no free-rider handling and no minimum contribution, so there is nothing to copy. A pool contract would itself be the hunter address (D3 binds the hunter into the commitment) and split the payout; no core change needed | wrapper |
| 5 | Milestone-based release ("Retroactive Validation", Main §5; "Outcome-Vested Funding", Main §3) versus SPEC 3.5 SCD and SPEC 6 Composable Trust Gates | Funding unlocks only after third-party confirmation of impact | A vesting wrapper could release grant tranches only while a bond is ACTIVE, unfalsified and past an SCD threshold, acting as the claimant (D1, D18). Limits: SCD measures time at risk without a successful proof, not confirmation of truth (D17), and `initiateUnbond` cannot be cancelled (D15), so the wrapper must plan unbond timing. Strictly a wrapper | wrapper |
| 6 | Where slashed value goes; D10, D12 (burn-only) | Burns "and" redistribution to "validation DAOs" (Main §5), a recipient the page does not constrain; 70 percent migrating to a corrected branch (S8 §2) | Supports the design doc's reason for burn-only: any named recipient can be a friend of the claimant (self-slash laundering, V11). The page never considers this. Do not add a "validators" recipient to core | core (no change) / docs |
| 7 | Self-slash and wash credibility; SPEC 5.2 | The researcher posts the stake and others challenge it (Main §5). The page has no word on Sybil, collusion or self-challenge | Same attack class as SPEC 5.2 and the insider-provable verifiers (design doc section 9). The page offers no mitigation, so it gives no support either way | core (no change) / docs |
| 8 | Markets on falsification; SPEC 5.8 regulatory exposure; anti-goal "not a gambling product" | Prediction markets on litigation risk and betting against validity (Main §2, §4) | A tradeable "will bond X fall by date T" market is a derivative on the bond. For insider-provable claims the insider could self-slash and profit on the market side. It also sits close to the FATF/COSI and gambling framing the design doc rejects. At most a wrapper, after counsel review (design doc 12, item 3) | wrapper / docs |
| 9 | Safety bonds on validators (SC Primitive 1) versus Phase 2 assay or notary attestations | Validator stakes are slashed if safety assessments prove incorrect (SC) | Possible Phase 2 pattern: the attesting lab or notary posts its own bond against the correctness of each report type. Weakly supported (one line in SC, no mechanism) | phase2 |
| 10 | SCD versus decaying SCT reputation (Main §3, S9 §3) | Non-transferable tokens lose voting power yearly unless refreshed | SCD accrues only while capital is at risk and bonds cannot be transferred (D17, D18), so it is already work-bound in the page's sense. A recency-weighted score is an optional client display next to raw SCD; no core effect | client |
| 11 | Provenance and timestamping (ProofForge, Main §1) versus D20 `specHash` and `uri` | CC0 plus on-chain timestamps for outputs | Weak parallel. D20's `specHash` already timestamps the claim text. Useful only as docs wording for research-type claims | docs |
| 12 | Auto-expiry that pays challengers (S8 §4 DAGStream) | Unreplicated claims move to an archive after two years and escrow goes to challengers | **Do not adopt.** It pays challengers for the absence of confirmation, which is the opposite of falsification, and creates a motive to suppress replication. Popper's SCD correctly treats survival as "not yet refuted" (D17) | docs |
| 13 | Rhetoric "Cryptographic Over Legal" and "without courts" (Why, Concl.) versus SPEC 5.8 | Contracts "automatically" enforce commons licensing and remove dependence on state enforcement (Why) | Overstated. A CC0 dedication is a legal instrument, and a contract cannot stop off-chain copying. Popper docs should not borrow this language, because it could be read against the legal-exposure analysis in SPEC 5.8 | docs |
| 14 | Forking and exit (DAGFlow, MeritForge) | Fork graphs and treasuries when governance is captured | No governance in core (G1), so nothing to capture or fork. Not applicable | none |
| 15 | Zero-knowledge priority and prior-art proofs (Main §2) versus Phase 2 zk adapters | Named without any construction | Nothing usable. No scheme, circuit or soundness discussion (compare SPEC 5.6) | phase2 (none) |

### 5.3 The owner's three mechanism-design risks (from the chat message)
This page does not discuss any of them, and none of its text supports them:
1. **Verifier's dilemma:** the term and the idea are absent; see item 3.
2. **Rational concealment versus bond depth:** no treatment of exploits worth more than the payout, or of bond size as a security bound.
3. **Challenge censorship and physical chain of custody:** the page says "independent replication" (Main §5) without any chain-of-custody, sample-integrity or censorship-resistance mechanism. Popper inference: it is an illustration of the gap, not a solution to it.

Those three risks belong to other sources the owner named (Teutsch and Reitwiessner, Breidenbach et al., TrueBit, EigenLayer, DECO). Do not cite this page for them.

## 6. Caveats and claims to treat with caution

- **No evidence.** Do not cite the page for the effectiveness of any mechanism. It supports at most "this idea was proposed in June 2025".
- **Authorship and motive unknown.** No author, no affiliation. The site navigation lists pages named "Investors" and "Timeline and Milestones" next to a longevity-related tagline, which suggests a project or company site; I did not open them. Treat the content as possibly promotional.
- **SPEC does not cite this page.** A text search of `docs/SPEC.md`, the design doc and `NOTES.md` found no mention of this source, DeSci, TruthBond or FalsiShield. Nothing in the repo currently attributes a claim to it. The three risks in the owner's chat message come from other papers (5.3).
- **Title versus body.** The page is titled "Prediction-Bound Commons" but the body is mostly about licensing, reputation and Git-like versioning. Only three bullet groups concern falsification or shorting (Main §2, §4, §5).
- **Inconsistent numbers across the series:** 30 percent (Main §5) versus 20 to 30 percent (SC); "some" voting power lost (Main §3) versus 10 percent (S9 §3); challengers get 50 percent of the stake (S9 §2) versus "reputation" in its own example.
- **Burn versus redistribute** contradiction in §5 (4.2).
- **Rhetorical overreach:** "eliminate the need for IP protection" and "trustless" claims (Concl.) are not argued. A zero-knowledge commitment may not count as public prior art in patent law, but I have not verified that legal point; see Unverified.
- **The series cites itself.** The pages link to each other as Previous or Next and the main page cites nothing external. SC's stray spaces before full stops hint that references may have been removed (my guess, not stated).
- **Terminology drift:** "retracted" branches (Main §4) versus "falsified" branches (S8 §2); "prediction market" versus "falsification market" are used loosely, and none is defined.

## 7. Unverified

- Who writes or runs the Quantum Wiring site, and whether the series has an author or organisation behind it.
- Whether the page was edited after 2025-06-19 (the `Last-Modified` header only shows a site-wide timestamp, 2025-06-23).
- The content of the page's image.
- Whether any software exists under the names ProofForge, FalsiShield, MeritForge, DAGFlow, TruthBond, FalsiMark, DAGMark, DAGCorr or DAGStream.
- What "DeSci Sin #10: Hybrid Enclosures" says; I have only this page's one-sentence summary of it.
- Anything in the externally linked resources (VitaDAO, Augur, NounsDAO, nanopub, IPFS, PMC, GitHub). I report only the claims the sibling pages make about them.
- My background understanding of how Augur's reporting and dispute process works (intersubjective, reputation-token-based). I did not read Augur material, so treat that as unchecked recollection.
- Whether a ZK commitment can serve as legal prior art for patent purposes (Main §2). General knowledge, not checked here.
- The Dreber et al. figures in section 8 come from search-result summaries only.

## 8. Follow-ups

Titles from web-search summaries on 2026-12-16 (none opened or read in full); check each before citing.
1. Peterson, Krug, Zoltu, Williams and Alexander, "Augur: a decentralized oracle and prediction market platform", arXiv:1501.01042 (v1 2015 under a different title; v3 revised November 2020). The primary source for how an intersubjective oracle resolves market outcomes, which is the piece this page leaves out. Most relevant to item 2.
2. Dreber, Pfeiffer, Almenberg, Isaksson, Wilson, Chen, Nosek and Johannesson, "Using prediction markets to estimate the reproducibility of scientific research", PNAS 112(50): 15343-15347, doi 10.1073/pnas.1516179112. The search summary says markets for 44 psychology studies predicted replication outcomes better than a survey, and that a commentator cautioned against using them for individual studies. It is real empirical evidence on markets and replication, which the page lacks. Title as I queried it; confirm on the PDF.
3. Weyl, Ohlhaver and Buterin, "Decentralized Society: Finding Web3's Soul", SSRN abstract 4105763 (2022). The source of the non-transferable "soulbound token" idea the page uses without citing. Low priority for Popper.
4. This series, for context (titles from the page's navigation, unread): "DeSci Sin #10: Hybrid Enclosures", "DeSci Atonement #7: Provable Impact Chaining", "DeSci Atonement #6: Truth-Bound Liquidity". Read #7 and #6 only if the owner wants to know whether the series ever defines its oracle.
5. The Augur help-center page linked from S9 §2 (the link text is about "reporting or disputing"; exact title unknown) and the nanopub.net material linked from S8.
6. For the owner's list of risks: the Teutsch and Reitwiessner verifier's-dilemma source, the Breidenbach et al. source on rational concealment, and the TrueBit, EigenLayer and DECO sources (DECO is covered by notes 01).
