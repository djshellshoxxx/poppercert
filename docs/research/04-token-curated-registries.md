# Research notes 04: Token-Curated Registries 1.0 (Goldin)

Notes by paraphrase only. No copy of the document is stored in this repo. The owner holds the PDF and can re-supply it.
Citation convention: **p.N** = PDF page N of the 10-page file. Printed page numbers equal PDF page numbers. Footnotes are cited as "fn 1" or "fn 2" with their page.
"Popper inference" marks my own reasoning, which the document does not state. "My derivation" marks arithmetic I did myself.
Design-doc references: D1..D22 and V1..V14 are in `docs/superpowers/specs/2026-12-16-popper-core-design.md`; SPEC n.n means `docs/SPEC.md`.

## 1. Bibliographic block

| Field | Value |
|---|---|
| Title | Token-Curated Registries 1.0 |
| Author | Mike Goldin, ConsenSys (byline and affiliation printed on p.1) |
| Year | Not printed anywhere in the file, and the PDF carries no creation date. See Unverified |
| Venue | None printed. It is a self-contained design document, not a peer-reviewed paper. The file is a print of a Google Doc (PDF producer string: "Skia/PDF m140 Google Docs Renderer"). That string dates the print, not the writing |
| URL of the document itself | None printed. Do not cite a URL for it from this file |
| Links embedded in the PDF (extracted from the link annotations, not opened) | p.1: the author's name links to `http://hidden.computer`. p.6: "Partial-lock commit/reveal voting" links to `https://github.com/ConsenSys/PLCRVoting`. p.6: "Mike's Cryptosystems Manifesto" links to a Google Docs share URL (document id `1TcceAsBlAoFLWSQWYyhjmTsZCp0XqRhNdGMb6JbASxc`) |
| Pages / format | 10 pages, US letter, text only, no figures, no tables, no equations. Two footnotes (p.2 and p.4) |
| Access date | 2026-12-16 |
| How supplied | Owner uploaded `tcr.pdf` (222 KB) into the chat session on 2026-12-16 and said it can be re-supplied at any time |
| Copyright | No copyright or licence notice is printed. Treat as all rights reserved by the author. Do not commit the PDF. These notes paraphrase and quote only short fragments |
| Related items in the same upload batch | DECO (notes 01), Chiang thesis (notes 02), Nexus Mutual whitepaper, a second PDF and two web pages. Not used here |

## 2. Coverage statement

**Read in full: all 10 pages, each viewed as a page image** (one Read call, pages 1-10). Both footnotes were read. Nothing was unreadable.

Also done: extracted the text layer with `pdftotext` and searched it to confirm which terms are present or absent (this is how the "does not say" claims below were checked). Extracted the three link targets from the PDF annotations.

Not done:
- The three linked resources (author site, PLCRVoting repository, the manifesto) were **not opened**. Everything said about them comes from the sentence that links to them.
- No other source about TCRs was opened. Two web searches were made only to find exact titles for the follow-ups list (section 8). I read search-result summaries, not the papers.
- I did not check any of the author's claims against deployed contracts or on-chain data.

## 3. Summary

Goldin proposes a generic design for a "token-curated registry" (TCR): a list whose membership is decided by holders of an intrinsic token rather than by one curator. Candidates lock a minimum deposit of the token to apply. If nobody challenges within an application window they join the list as a "listee". Anyone can challenge an application or an existing listing by matching the deposit. A token-weighted commit-reveal vote then decides. The loser's deposit is forfeited: a configurable percentage goes to the winning party, and the rest goes to the voters on the winning side. The author argues that token holders, who profit when the token's price rises, are rationally pushed to keep the list high quality, because quality drives consumer interest, which drives candidate demand for the token. The document lists six parameters, a "touch-and-remove" rule for under-funded listings, and a catalogue of attacks (trolling, "madman" majority purchase, registry poisoning by listees, coin-flipping and vote memeing). It closes with open questions: limits of token-holder rationality, bootstrapping, minimum viable economy size, and governance of the parameters themselves. The text is a proposal and a position paper. It contains **no empirical data, no formal model, no theorems and no code**, and the only numbers are two illustrative ones (a 50 percent threshold and a 50 percent dispensation example).

## 4. Detailed notes

### 4.1 Purpose, framing and self-declared status (p.1)
- A TCR's product is a list. Lists are whitelists or blacklists whose members all satisfy a stated criterion (p.1). Examples given: shopping list, colleges whose graduates carry modest exit debt, wanted criminals.
- Useful lists are curated. A list anyone may append to decays into an everything-list, because every candidate wants to be on it (p.1, college-president example).
- Mechanism in one line: an intrinsic token assigns curation rights in proportion to token weight, so that holders who gain when the token appreciates are economically aligned with list quality (p.1).
- Self-declared status: it is version 1.0 "because" the design can almost certainly be improved, and it is offered as a conversation starter (p.1). The author says deployed TCRs resemble it but differ materially in mechanics, and states belief that a "right" way exists and that wholesale reuse of a canonical implementation should be possible (p.1).

### 4.2 Roles (p.1-2)
- **Consumers** want a high-quality list. They are hurt if the list's attestation later proves wrong (p.1-2).
- **Candidates** want inclusion, because it brings consumer attention (more applications, possibly higher prices; p.2). **Listees** are candidates already admitted (p.2). fn 1 (p.2): because registries are curated continuously, a listee is also always a candidate, but a candidate need not be a listee.
- **Token holders** want the token price up. They need not be consumers or candidates and may not care about the list's subject at all (p.2). Their causal chain: list quality up, then consumer interest up, then candidate desire to be listed up, then token demand and price up (p.2).
- Not a separate role in the text but implicit: **challengers** (any party able to stake MIN_DEPOSIT, p.4) and **voters** (any token holder, p.4).

### 4.3 Incentive argument (p.2-3)
- Candidate side: a candidate who expects to be rejected loses money by applying, so does not apply. Token holders earn extra tokens only from **marginal** candidates, those with a nonzero chance of both applying and being successfully challenged (p.2).
- Token-holder side: a "tactical" incentive exists to challenge and reject everyone, to win deposits. It conflicts with the "strategic" interest in token value, because an empty list attracts no consumers and so no candidates and no token demand (p.2-3). The author concludes that rational holders should act strategically and curate well (p.3).
- Tension inside the document: the informal summary on p.2 says a forfeited deposit is divided among token holders "who participated in the challenge process". The formal rule on p.4-5 is narrower: a dispensation share to the winning party, the remainder to voters in the **majority** bloc, none to minority voters. I treat p.4-5 as the operative rule.

### 4.4 Parameters (p.3)
All are defined in prose. **No parameter is given a recommended numeric value.**

| Parameter | Meaning (paraphrase) |
|---|---|
| MIN_DEPOSIT | Tokens a candidate must lock to apply and for as long as the listing lasts |
| APPLY_STAGE_LEN | Time (blocks or epoch time) in which an application can be challenged. If it passes unchallenged, the candidate becomes a listee |
| COMMIT_PERIOD_LEN | Time in which token holders can commit votes on a given challenge |
| REVEAL_PERIOD_LEN | Time in which they can reveal committed votes |
| DISPENSATION_PCT | Percentage of the forfeited deposit paid to the winning party as compensation for capital risk |
| VOTE_QUORUM | Percentage of the revealed tokens that must favour admitting or keeping the candidate for it to get or keep listee status. Non-voting and unrevealed tokens are excluded from the denominator. Example: 50 means simple majority (p.3) |

- "Current canonical" parameters are the live values. A **snapshot** freezes the values at some moment and does not change when the canonical ones later change. Each application and each challenge stores its own snapshot, and all actions on it use that snapshot (p.3-4).
- Observation (from my reading, checked against the text layer): despite the name, VOTE_QUORUM is a vote-share threshold. **No parameter sets a minimum turnout.** A challenge is decided by whatever tokens are revealed.

### 4.5 Listings and authentication (p.3-4)
- A listing is one item in a uniform set, for example a string naming a college (p.3). The real-world thing must be authenticable against the listing. For colleges a name suffices, because faking a physical institution is costly (p.3-4).
- How to authenticate is left to the consumer: HTTPS certificates, a web of trust, or hashed secrets in listing metadata attested by an oracle (p.4). Listees and consumers need at least one shared de facto authentication method or the registry is useless (p.4).

### 4.6 Lifecycle: application, challenge, resolution (p.4-5)
1. **Apply.** Candidate deposits at least MIN_DEPOSIT. A snapshot of canonical parameters is stored with the application (p.4).
2. **Application window.** If APPLY_STAGE_LEN passes with no challenge, the candidate becomes a listee (p.3-4). A challenged application resolves when the challenge concludes (p.4).
3. **Challenge.** May target a candidate in its application period or an existing listee. At most one challenge may be active against a given candidate or listee at a time. The challenger stakes MIN_DEPOSIT against an item whose deposit is at least MIN_DEPOSIT. A parameter snapshot is stored with the challenge and a vote opens, in which any token holder can take part (p.4).
4. **Resolution.** Either the challenger's or the candidate's deposit is forfeited. DISPENSATION_PCT of the forfeited amount goes to the winning party. The remainder goes to voters in the majority bloc, in proportion to token weight. Minority voters lose nothing and gain nothing (p.4-5).
5. **Effect.** After a lost application the application is deleted and the candidate may or may not have become a listee. After a challenge to a listing, the listing may or may not be deleted (p.5). The text does not spell out re-application after rejection.
- Listees can withdraw their deposit "at any time" to end the listing (p.2). **The document does not say what happens if a listee tries to withdraw while a challenge or application is pending.** The only withdrawal rule that is spelled out concerns the excess above the current MIN_DEPOSIT (p.5).

### 4.7 Break-even arithmetic for challengers (fn 2, p.4)
- The author's footnote says DISPENSATION_PCT sets how sure a rational challenger must be of winning. With a 50 percent dispensation, the challenger must be above about 66 percent confident of winning the vote. The footnote's own arithmetic is (0.33)(-1) + (0.66)(0.5) = 0.
- My derivation (not in the document): with stake D and dispensation fraction d, a challenger who wins with probability p has expected value p*d*D - (1-p)*D, so break-even is p = 1/(1+d). d = 0.5 gives 2/3, matching the footnote. This ignores gas, the cost of locking tokens through the vote, and the cost of research, all of which raise the real threshold.

### 4.8 Touch-and-remove (p.5)
- If a challenge targets a listing whose deposit is below the **current** canonical MIN_DEPOSIT (possible after MIN_DEPOSIT is raised), the listing is removed at once and both deposits are returned. No vote.
- Reasons given: (a) challenge deposits must be equal in value, or voters are biased towards beating whichever party staked more, because that pays more; (b) matching the challenger's stake to a tiny listing deposit is unworkable, since a deposit can be worth less than the gas and opportunity cost of challenging and voting; (c) letting "activist" holders cheaply remove under-funded listings limits poisoning by listings too small to be worth challenging (p.5).
- Honest listees can defend by topping up. Any amount above the current canonical MIN_DEPOSIT can be withdrawn at any time. In a challenge only the current canonical MIN_DEPOSIT, snapshotted at challenge creation, is ever at stake (p.5).

### 4.9 Voting (p.5-6)
- The document names exactly two game-theoretic requirements: voting is **token-weighted** and **commit-reveal**. Beyond that, implementation is free, though token liquidity during voting should be maximised to encourage participation (p.5).
- Why token-weighted: those with most at stake get most say and have most reason to be diligent (p.5).
- Why commit-reveal: so the voting process itself does not push voters to vote differently from what they judge best for curation (p.5). The text does not spell out the hash construction, salts, or what happens to non-revealers beyond their tokens counting as non-voting (p.3).
- Partial-lock commit/reveal voting (PLCR) is described as presently the most efficient known token voting mechanism for TCRs (p.6, with a link to a GitHub repo; not opened).
- Not described anywhere: tie-breaking, vote-weight snapshot timing, locking rules, a second-round or appeal mechanism, and any penalty for voting against the eventual majority beyond missing the reward.

### 4.10 Parameterization and AdChain (p.6, p.10)
- Parameters must track token market conditions. Example: if the token price falls and application volume outruns holders' ability to audit, MIN_DEPOSIT should rise (p.6). How to do this ("really registry governance") is stated to be an open question (p.6).
- AdChain example: parameter changes work like listing applications, with a separate (possibly much higher) set of the same parameters. Reparameterization proposals are challengeable with stakes on both sides, and holders vote on changing registry parameters or the parameterizer's own parameters (p.6).
- Admitted weakness (p.10): the AdChain parameterizer could be driven into a permanently untenable state. Example: set MIN_DEPOSIT to zero, which makes it very cheap for trolls to keep it at zero forever by flooding the queue with further proposals that can be activated later. The text says registries recover from lapses by challenges, but "parameterizers can be permanently damaged if successfully attacked once" (p.10, 9 words).

### 4.11 Properties the author claims (p.6-7)
- **Token-necessity.** An intrinsic token is needed so holders feel both upside and downside of curation. If the stake were in an unrelated asset (the document uses Bitcoin), holders' only incentive would be to seize as much of it as possible via spurious challenges and collusive votes, since its price does not respond to registry quality (p.6).
- **Self-sustaining.** No entity has special privilege; weight is token weight; the creator can disappear without effect (p.6).
- **Public utility.** Permissionless, rent-free (tokens are only ever at stake where needed to motivate a task or deter griefing), and produces useful output (p.7).
- **"Peak predator of capitalism".** Lists are free to read, produced by a competitive market of curators (p.7). Better curators can buy the token, improve curation, and sell at a profit, so "if the market for tokens is efficient", tokens migrate to the most productive users (p.7).
- All of these are assertions by the author. The manifesto they are measured against was not opened.

### 4.12 Attacks and mitigations as listed by the author (p.7-9)
The author states the order is his subjective ordering by severity, complexity and uncertainty, and that unknown attacks probably exist (p.7).
1. **Simple trolling (p.7).** A troll applies with a bad listing and loses the deposit to a rational challenger. Beating this requires escalating to the next item.
2. **Madman attack (p.7-8).** A well-resourced party with a rational motive (for example an incumbent that the registry's output harms) buys a majority of the **active** voting tokens, then fills the registry with junk. The author likens its security to a 51 percent attack on a chain with economic finality, where the attacker's resource can be destroyed (p.8, quoting a passage attributed only to "Vitalik" about Casper, with no title or date). **Admitted gap (p.8):** only a minority of tokens is likely to vote at any time, so this attack may be cheaper than "majority validator attack" implies. Quote: "Mitigating passive token-holding is an important open question in token-curated registries" (p.8).
3. **Registry poisoning by a listee (p.8).** A listee degrades after admission (the tuition example). Rational holders should watch and challenge. Admitted loophole: a listee can wait until MIN_DEPOSIT is raised, so that discovery leads only to touch-and-remove and its original deposit is not forfeited. The author notes the listee still loses re-listing opportunity through reputational damage (p.8). Called "underexplored".
4. **Coin-flipping (p.8).** There are "no direct penalties" for bad votes (p.8), so voting at random may beat doing the work. Mitigated only by holders' long-term interest in token demand, and the author says it is not known how much that will weigh on the critical mass of voters (p.8). Judged mild: if coin-flips split evenly, a small activist minority tips outcomes (p.8).
5. **Vote memeing (p.8-9).** A group norm of always voting the way that seems to be the majority, to be on the winning side. Worse than coin-flipping because activists cannot tip it (p.9). Both are called complex attacks because they probe the limits of holder rationality (p.9).

### 4.13 Open questions the author states (p.9-10)
- **Limits of rationality (p.9).** Strategies rational in the short run but harmful in the long run (passive holding, coin-flipping, vote memeing). Might the resulting lists be of middling quality, worse than centrally curated ones? Left open.
- **Bootstrapping (p.9).** A chicken-and-egg problem: nobody wants an empty list. No approach is proven. Two options floated: delegate initial listings to existing "legacy" governing bodies such as industry lobbies or advisory boards, or distribute initial tokens to prospective consumers and candidates.
- **Minimum economy size (p.9).** How much consumer interest is needed for decentralised curation to pay? The grocery-list example asks whether dispersed holders could judge something as mundane as whether a shopper has enough cheese.
- **Parameterization (p.10).** Not well solved (see 4.10).

### 4.14 What the document does not contain (checked against the full read and text search)
- No empirical evidence of any kind: no deployment data, turnout, outcome statistics, price series, or case study. The words apathy, plutocracy, collapse, empirical, whale, bribe and Sybil do not occur. "Collude" occurs once, in the Bitcoin argument on p.6.
- No formal game model, equilibrium analysis or theorem. "Less-than-mathematical" is the author's own description (p.1).
- No contract code, gas figures, latencies or recommended parameter values.
- No treatment of wealth concentration, vote buying or bribery as such. The nearest items are the madman attack (p.7-8) and the passive-holder concern (p.8).
- No second-level dispute resolution or appeals.

## 5. Relevance to Popper

Kinds: core | wrapper | client | docs | phase2. Everything in the third and fourth columns after "Popper inference" is mine.

### 5.1 Structural difference: curation (subjective) versus falsification (objective)

| Dimension | TCR as described here | Popper (SPEC 3.4, 5.1; D3, D13) |
|---|---|---|
| What decides the outcome | A token-weighted vote of whichever tokens are revealed (p.3-5). No turnout floor (4.4) | `IFalsifier.isFalsified(claimParams, proof)` returns 0 or 1 deterministically. No voters |
| What is being judged | A list criterion such as "good" or "high quality" (p.1). Truth is whatever the majority says | A machine-checkable claim fixed at creation. "Falsified" has a mechanical meaning |
| Burden on the challenger | Win a social vote. Even a correct challenger has p < 1 (fn 2, p.4) | Produce a proof that verifies. If the verifier is sound, a valid proof wins with certainty. The risk is search cost and reveal failure (D9, D13), not a vote |
| Who is paid besides the winner | Majority voters, which pays agreement, not accuracy (p.5; admitted coin-flip and meme risks p.8-9) | Nobody. The payout goes to the Hunter after the 3% fee and optional burn tranche (D11, D12) |
| Parameters | Mutable by token vote, with admitted unsolved governance (p.6, p.10) | Constants or per-bond immutables (G1, D6, D15) |
| Dominant failure modes | Apathy, coin-flipping, vote memeing, buying a majority of active votes (p.7-9) | Verifier soundness bugs (SPEC 5.6), fake or theatrical verifiers (SPEC 5.3), vault manipulation (D21, D22), Phase-2 oracle trust |
| What a long-lived entry means | Listed means "not successfully challenged and the voters agreed" | Surviving means "no counterexample presented yet". SCD (D17) measures time at risk, not truth |

Popper inference on the limit of this table: the subjectivity is **moved, not removed**. It reappears in (a) whether a given `IFalsifier` really encodes the English claim, which is the same "authenticate the real thing against the listing" problem the document raises on p.3-4 and which D20's `specHash` only anchors; and (b) the client's Tier 1 versus Unverified verifier tiering (SPEC 5.3), which is a curated list maintained off-chain by whoever runs the client. That is the problem TCRs tried to decentralise, kept out of the core by design (non-goal: no on-chain verifier allowlist, design doc section 2) but still present in the client.

### 5.2 Item-by-item mapping

| # | Target | What the source says (ref) | Popper inference | Kind |
|---|---|---|---|---|
| 1 | SPEC 2 "TCRs collapsed under voter apathy and plutocratic capture" | This document is a 1.0 proposal with no empirical content (4.14). It names passive holding, coin-flipping, vote memeing and majority purchase as risks and open questions (p.8-9), and states that "mitigating passive token-holding" is open (p.8) | The document supports "designers themselves flagged these weaknesses". It does **not** support "collapsed". See 6.1 for suggested wording and the evidence that would be needed | docs |
| 2 | Why Popper avoids subjective voting (SPEC 2 "Zero Human Arbitration"; G2) | Outcome rests on vote majority. Voters are rewarded for the majority side, not for being right (p.5). No direct penalty for bad votes (p.8) | A vote-decided falsification could be delayed, bought or coin-flipped, which violates G2 (a valid falsification must never be blocked or delayed). A deterministic verifier removes the voter set, so apathy and majority purchase have no target | core / docs |
| 3 | Deposit-and-challenge economics: SPEC 5.1 commit deposit; D6, D9, D10 | Challenger stakes a matching deposit; winner gets DISPENSATION_PCT of the loser's, voters the rest (p.4-5). Deposits must be equal to avoid biasing voters (p.5) | The equal-stake logic exists to protect voters from bias. Popper has no voters, so the commit deposit can be small and claimant-sized within bounds (D6) and need not match principal. The forfeiture idea (a loser or non-performer pays) is reused, though Popper burns the forfeited deposit (D10) rather than paying anyone | core |
| 4 | Parameter idea: DISPENSATION_PCT versus D11 payout | Dispensation below 100 percent leaves a pool to pay voters (p.4-5) | Popper's analogue is the Hunter's remainder after the 3% fee and `trancheBps` (D11, D12). Because no voter pool is needed, there is no reason to cut the Hunter's share further. Do not import a "voter reward" parameter. A pool for verifier auditors or maintainers would be a wrapper idea at most | core (no change) / wrapper |
| 5 | Parameter ideas: break-even confidence (fn 2, p.4) | p = 1/(1+d), my derivation (4.7) | Useful as a docs framing: for Popper the Hunter's break-even is about whether a counterexample can be found and proven within budget, not about predicting a vote | docs |
| 6 | D2, D3: no stored CHALLENGED state, concurrent commits independent | TCR allows only one active challenge per item (p.4) | A single active challenge is the exclusive, pin-able state D2 removes. In a TCR the exclusivity is paid for by a full matching stake plus a bounded vote. Popper's cheap commits could not afford the same rule without a pinning attack. Supports D2 | core (no change) |
| 7 | Commit-reveal purpose (SPEC 5.1; D3, D7, D8) | Commit-reveal hides votes so that others' votes do not sway a voter (p.5). Windows are COMMIT_PERIOD_LEN and REVEAL_PERIOD_LEN (p.3). Non-revealed tokens just count as non-voting (p.3) | Same primitive, different goal: Popper hides a **proof** to stop theft (MEV); the TCR hides **votes** to stop herding. The TCR's soft treatment of non-reveal does not transfer, since Popper commits are spam-able and need the forfeited deposit (D9, D10). Citing TCRs as precedent for commit-reveal is accurate only for the mechanism, not the threat model | core / docs |
| 8 | Parameter snapshots (p.3-4) versus G1 (no admin, constants) | Snapshots exist because parameters are mutable by governance. Governance is admitted to be unsolved (p.6, p.10), and a parameterizer can be damaged for good by one successful attack (p.10) | Strong support for the non-goal "governance, fee changes" and for freezing per-bond fields at creation (D6, D13, D15). The document is the best internal evidence in this batch that mutable parameters are an attack surface of their own | core / docs |
| 9 | Touch-and-remove and dust listings versus SPEC 5.4, D17 | A deposit can become worth less than the cost of challenging (p.5). Poisoning via under-funded listings (p.5, p.8) | Popper analogue: a bond whose live value has fallen (vault drawdown) but whose SCD keeps accruing on realised principal (D17, D22). The design doc already says live slashable value is a separate view (D17, ZA-4). Make sure the client shows it next to SCD | client / docs |
| 10 | Withdrawal while challenged versus SPEC 5.4, D15, D16 | Listees may withdraw at any time (p.2). The text is silent on pending challenges (4.6) | This is the silent-unbonding race of SPEC 5.4. Popper's mandatory 14 to 365 day unbond and the holdback (D15, D16) answer a gap this document leaves open | core (no change) |
| 11 | Registry poisoning versus claim degradation (SPEC 5.2, 5.4) | A listee can degrade after admission and exploit a MIN_DEPOSIT raise to avoid forfeiture (p.8) | In Popper a degraded claim is falsified by a proof, and principal stays slashable until the unbond ends (SPEC 5.4, D16). Constants mean the "raise MIN_DEPOSIT, then misbehave" dodge has no analogue in the core | core (no change) |
| 12 | Madman attack versus Popper attacker models | Majority purchase of active tokens (p.7-8) | There is no majority to buy. The corresponding cost to an adversary who wants to hide a falsification is bribing or controlling the verifier, the vault, or (Phase 2) the notary or oracle. Popper's economic security is bond depth against those, not token price | phase2 / docs |
| 13 | Token-necessity (p.6) versus Popper having no token | Intrinsic token aligns holders with list quality (p.6) | Popper's alignment comes from capital at risk against open adversaries, not from a token price. The FEE_SINK recipient gets fees but curates nothing. Docs should not describe the sink as a curator | docs |
| 14 | SPEC 3.1 actor mapping | Candidates, listees, challengers, voters, consumers (p.1-5) | Claimant is roughly candidate and listee. Hunter is roughly challenger. Clients and integrators are consumers. There is no voter role. Do not use the word "listing" in Popper docs for an ACTIVE bond without noting that nobody admitted it | docs |
| 15 | SPEC 7 cold start; minimum economy size (p.9) | Chicken-and-egg; legacy bodies as seed curators; token distribution to consumers and candidates; unanswered "minimum economy" question (p.9) | Popper's own chicken-and-egg is claimants versus Hunters. The brief's section 7 is truncated in the source (design doc section 3), so I cannot say whether it overlaps. The minimum-economy question translates to "at what bond size does hunting pay", relevant to the commit-deposit bounds (D6) | docs / wrapper |
| 16 | Authentication of the real thing (p.3-4) | The listed item must be checkable against reality, by a method both sides accept (p.3-4) | Equivalent of binding English claim text, `specHash` and `claimParams` to what the verifier actually tests (D20). Docs should say that the verifier is the only oracle of "true to the claim", and that a mismatch is a claim-design failure that no vote can repair | docs / client |
| 17 | Verifier's dilemma and rational apathy (owner's list, not this source) | This document's analogue is passive holding and coin-flipping (p.8-9). It does not cite or discuss the verifier's dilemma | Both are free-rider effects when verification effort is uncompensated. Popper pays only on success, so apathy of voters is moot, but a "search effort" free-rider problem remains. Cross-reference to the Teutsch and Reitwiessner notes if written; I did not read that source for this file | docs / wrapper |

## 6. Caveats and claims to treat with caution

### 6.1 Owner's SPEC 2 sentence, honesty check
- SPEC 2 says TCRs "collapsed under voter apathy and plutocratic capture". **This document does not support that as an empirical claim.** It is a design proposal and reports no outcomes. The words apathy, plutocracy and collapse never appear (4.14).
- What it does support: the author lists the **risks** himself. Passive token holding is called an open question (p.8). A minority of tokens is expected to be active, so buying a majority may be cheaper than it sounds (p.8). Coin-flipping and vote memeing are named, and vote memeing may be unfixable by activists (p.8-9). Token-weighted voting is explicitly intended (p.5), which is plutocratic in structure, but the text frames it as a feature and discusses no concentration or bribery scenario. The author also doubts that lists would beat centrally curated ones (p.9).
- Evidence needed to assert "collapsed": per-registry data from deployed TCRs such as number of challenges, share of challenges with any votes, turnout as a share of supply, token holder concentration among actual voters, listing churn and share of spam listings that survived, and whether the registry was abandoned or went unused. I opened no such source. A single web search for empirical adChain turnout studies surfaced theoretical and simulation papers and an adjacent DAO study but no field study of a TCR (search summaries only, section 8). That is weak negative evidence and not a finding.
- Suggested replacement wording for SPEC 2 (owner's call): "Token-curated registries rest on token-weighted human voting, which even their designer's founding proposal lists as exposed to passive voters, random and herd voting, and purchase of a majority of the active vote (Goldin, TCR 1.0, pp.7-9)." Add an empirical citation before saying "collapsed".

### 6.2 Other caveats
- **Assertions, not results.** "Peak predators of capitalism", "truly decentralized systems", "rent-free", and "profitability and productivity are well-aligned" are the author's claims, conditional in places on an efficient token market (p.7). No evidence is offered.
- **Madman analogy is by analogy only.** The comparison to attacks on a chain with economic finality (p.8) is not quantified, and the author immediately weakens it with the low-turnout caveat (p.8).
- **Internal inconsistency on who gets rewards** (4.3). Use the p.4-5 version.
- **Footnote 2 is a first-order calculation** (4.7). It omits gas, voter costs, capital lock-up and correlated votes.
- **Voting rewards pay agreement.** The document says there are no direct penalties for bad votes (p.8) while rewarding the majority bloc (p.5). My reading: the payoff structure favours predicting the majority over assessing the item, which is the structure the author's own meme-voting concern describes (p.8-9). This is an inference, not a statement in the text.
- **Date and drift.** The year is not printed (Unverified). Deployed TCRs differ from this 1.0 by the author's own account (p.1), so conclusions about "TCRs" in general should not be drawn from this document alone.
- **The "Vitalik" quote on p.8** is attributed only by first name, with no title or date, so I could not verify the wording or its context. I assume, but cannot confirm, that Vitalik Buterin is meant.
- **PLCR efficiency claim (p.6)** is stated as of the writing and I did not open the linked repository.

## 7. Unverified

- Publication year and original venue of the document. My background recollection is that it circulated around 2017 as a shared document and blog post, but nothing in this file confirms that. Do not cite a year without checking.
- The contents of the three linked resources (author site, PLCRVoting repository, "Mike's Cryptosystems Manifesto").
- The source and exact wording context of the passage attributed to "Vitalik" on p.8.
- Any current status or governance details of adChain beyond what pp.6 and 10 say.
- Whether the empirical claim "TCRs collapsed" is true of any particular deployed registry.
- Whether later TCR designs fixed the weaknesses listed on p.8-10. I did not read any.

## 8. Follow-ups

Titles below were identified by a web search on 2026-12-16 (search-result summaries only; **none opened or read**). Check each before citing.
1. Asgaonkar, A. and Krishnamachari, B., "Token Curated Registries - A Game Theoretic Approach", arXiv:1809.01756 (2018). A game-theoretic model of challenge and voting. The search summary says multiple equilibria (all-accept and all-reject) can exist.
2. Wang, A. and Krishnamachari, B., "Enhancing Engagement in Token-Curated Registries via an Inflationary Mechanism", arXiv:1811.09680. Addresses participation, so it bears on the apathy question.
3. "Token-curated registry (TCR) in a scholarly journal: blockchain meets invisible colleges", arXiv:2005.11534. Application study.
4. "Token-Curated Registry with Citation Graph", arXiv:1906.03300. Variant design.
5. "Democracy for DAOs: An Empirical Study of Decentralized Governance and Dynamics", arXiv:2507.20234. Not about TCRs, but an empirical study of voting participation in token governance, so a starting point for the apathy and concentration evidence the SPEC sentence needs.
6. From this document's own links: the PLCRVoting repository (ConsenSys/PLCRVoting), and "Mike's Cryptosystems Manifesto" (p.6).
7. On-chain turnout and concentration data for the adChain registry, which this document names (p.6, p.10). I have no source for where to obtain it.
8. For the owner's list: the Teutsch and Reitwiessner verifier's-dilemma source, to cross-read against item 17 of section 5.2.
