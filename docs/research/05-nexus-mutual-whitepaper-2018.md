# Research notes 05: Nexus Mutual whitepaper (Karp and Melbardis)

Notes by paraphrase only. No copy of the document is stored in this repo. The owner holds the PDF and can re-supply it.
Citation convention: **p.N** = PDF page N of the 16-page file. Printed page numbers (footer "N | Nexus Mutual") equal PDF page numbers. Footnotes are cited as "fn N" with their page.
"Popper inference" marks my own reasoning, which the document does not state. "My derivation" marks arithmetic I did myself.
Design-doc references: D1..D23 and V1..V15 are in `docs/superpowers/specs/2026-12-16-popper-core-design.md` (G1..G6 are its goals, section 4a is the co-underwriting fork, 11c the residual risks); SPEC n.n means `docs/SPEC.md`.
Nothing here is legal advice. Where I restate the paper's legal claims, they are the authors' claims from 2018 and concern UK law only.

## 1. Bibliographic block

| Field | Value |
|---|---|
| Title | NEXUS MUTUAL: A peer-to-peer discretionary mutual on the Ethereum blockchain (title and subtitle as printed on p.1) |
| Authors | Hugh Karp, Reinis Melbardis (byline on p.1). No affiliation, email or date is printed on any page |
| Year | Not printed anywhere in the document. The owner's file name and brief say 2018. PDF metadata (not printed text) gives creation date 2019-01-09, producer Microsoft Word 2016. That dates this PDF file, not necessarily the first writing. See Unverified |
| Venue | None. A project whitepaper (self-published pre-launch design document), not peer reviewed |
| URL | None printed for the document itself. Do not cite a URL for it from this file |
| PDF metadata, for provenance only | Author field "Karp Hugh - London-UKLB-MR"; subject field carries an insurer's name and an office code. This looks like Word template metadata. Draw no conclusion about authors' affiliation from it, and do not cite it as one |
| Pages / format | 16 pages, A4, two-column text. Figures: architecture diagram (p.3), token price curve (p.4), claims-flow chart (p.6), capital-model module diagram (p.7), McKinsey cost chart (p.15). Formulas on p.4 and p.7-8 are not numbered. Appendix A (p.15-16) |
| Access date | 2026-12-16 |
| How supplied | Owner uploaded the PDF (file name `24051e30-nexus-mutual-whitepaper-2018-e8ff99ed739190b0309cc46dd32884a1.pdf`, 598,891 bytes) into the chat session on 2026-12-16 as one of a batch of source documents, and said it can be re-supplied at any time |
| Copyright | No copyright or licence notice is printed. Treat as all rights reserved by the authors. Do not commit the PDF. These notes paraphrase and quote only short fragments |
| Related items in the same upload batch | DECO (notes 01), Chiang thesis (notes 02, 03), Token-Curated Registries 1.0 (notes 04), plus further PDFs and web pages. Not used here |

## 2. Coverage statement

**Read in full: all 16 pages, each viewed as a page image** (one Read call, pages 1-16), including Appendix A and all footnotes. Nothing was unreadable.

Also done: extracted the text layer with `pdftotext` and used it to (a) confirm formula typesetting, (b) count whether given terms occur (this is how the "does not say" claims in 4.18 were checked), and (c) list the link annotations. Re-rendered p.8 and p.15 at higher resolution to confirm the formulas and the chart numbers. Ran a small calculation (my derivation) to check the p.7 worked example and the Appendix A percentages.

Not done:
- None of the documents the paper cites (Solvency II pages, MakerDAO white paper, McKinsey, Guy Carpenter, Verisk, Uniswap, Dharma, APRA, Munich Re, Questia) were opened. Everything said about them comes from the sentence that cites them.
- No Nexus Mutual material from after the whitepaper (later versions, docs, contracts, on-chain data) was read. Statements about what changed later are flagged as background knowledge and listed under Unverified.
- I did not check any claim against deployed contracts, regulators or lawyers.

## 3. Summary

The paper proposes Nexus Mutual, a UK company limited by guarantee run as a "discretionary mutual", with the risk-sharing machinery implemented on Ethereum. Members buy "cover" and also own a restricted ERC-20 "member token". The token price follows a continuous formula of the pool's capitalisation ratio (capital pool divided by a Minimum Capital Requirement calibrated to a 1-in-200-year, 99.5 percent standard borrowed from Solvency II) and of the MCR itself. The first and only initial product is fixed-sum "Smart Contract Cover" against "unintended code usage". Claims are decided by humans: members who stake tokens vote as claims assessors, a 70 percent consensus decides, a failed consensus escalates to all members, and an Advisory Board can burn the stake of assessors it judges dishonest. Prices combine a base algorithm with "decentralised risk assessment", where experts stake tokens against specific contracts to lower the price and lose the stake on an early claim. Per-contract exposure is capped as a percentage of the pool. The legal section argues that a discretionary mutual is not an insurer, so insurance regulation and Insurance Premium Tax do not apply, while admitting remaining uncertainty. Appendix A estimates 18 percent of premiums could be saved versus a traditional insurer. The paper is a pre-launch design: no code, no audit, no empirical test, many parameters left to calibration, and several admitted trust assumptions (off-chain MCR computation, an Advisory Board, human claims votes).

## 4. Detailed notes

### 4.1 Problem framing and cost claims (p.1-2)
- Historical story: insurance began as community pooling where senior members decided whether to help. Scale and diversification pushed it to large institutions, because pooling more independent risks needs less capital per risk (p.1, with a law-of-large-numbers link in fn 2).
- Two problems of the institutional model, per the authors: **agency** (the insurer controls how money is invested, which risks it backs and when shareholders are paid, with an implied option that leaves customers hurt if it fails) and **transparency** (customers cannot assess an insurer's safety) (p.1). Developed nations answer these with prudential regulation: minimum capital, governance, reviews, reporting (p.1), at a cost.
- Claim: roughly 35 percent of premiums are lost to frictional costs and only about 65 percent come back as claims (p.2, fn 5 cites McKinsey and a Guy Carpenter benchmark; not opened). The authors say blockchain could remove about 18 percent of premium, "effectively halving" the friction (p.2, fn 6 points to Appendix A). The member token is said to restore the original mutual ethos by aligning incentives (p.2).

### 4.2 The component list and architecture (p.2-3)
- **The paper lists twelve components, not ten** (p.2-3): (1) Membership Tracking, (2) Claims Assessment Methodology, (3) Capital Model, (4) Funding, (5) Investment Returns, (6) Product, (7) Pricing, (8) Distribution, (9) Identity, (10) Governance, (11) Transparency, (12) Legal Framework. Competitive Strategy is an extra body section (p.14) that is not in the list. The later body sections follow roughly this order.
- Figure on p.3 contrasts a regular insurer (underwriting, capital provision, pricing expertise, product development, claims assessment, governance, investment management, all inside one entity, plus distribution partners) with Nexus Mutual "initially": an automated core (base pricing, investment management, product development) surrounded by crowd roles for capital provision, governance, risk assessment and claims assessment, plus distribution partners. The figure marks the core as "Automated".

### 4.3 Membership and the token (p.4-5)
- A simple ERC-20 compatible member token is "the key incentive mechanism" binding the mutual (p.4). It is **not** sold in a fixed-period ICO. It uses a continuous model: buy at any time at a variable price (p.4). The paper never uses the words "bonding curve" or "NXM" (text search). It calls this the "continuous token model" or "token price model".
- **Price formula (p.4):** TP = A + (MCR_ETH / C) * (MCR%)^4. TP is the price in Ether. MCR_ETH is the Minimum Capital Requirement in Ether, "calibrated to a 99.5 percent solvency level" (p.4). MCR% is the ratio of capital pool funds to the MCR. A and C are fixed constants "to be calibrated" to the Ether price before launch; **no values are given**. The exponent is shown as a superscript 4 after MCR%; p.4 has no footnote 4, so I read it as a fourth power (the text layer renders it "MCR%4").
- Intent of the formula (p.4): when funding is needed (low MCR%) the price is lower to attract funds; when funds are plentiful it is higher. Price also rises with business growth (growth in the MCR), which throttles issuance. The p.4 chart is a convex curve rising with MCR% and is captioned as illustrating funding level only. The chart carries no numeric axis.
- **How tokens can be created (p.4):** (1) initial tokens set aside for founders and early contributors at deployment; (2) purchase through the price model; (3) claims-assessment rewards, limited to a fixed percentage of the cost of cover; (4) risk-assessment rewards; (5) governance participation rewards. Supply is not fixed, but every route requires a specific contribution of funds or services (p.4).
- **How tokens are used (p.4-5):** (1) purchase cover by burning tokens at the model price; **90 percent of the tokens used are burned and 10 percent are locked for the cover period plus 35 days, because they are needed to submit a claim** (p.4-5); (2) claims-assessment stake; (3) risk-assessment stake; (4) redemption for Ether if the pool has funds, subject to: MCR% above 100 percent, a cap per transaction, sufficient Ether liquidity, and a sell price 2.5 percent below the prevailing buy price (p.5).
- Only members can hold tokens. Tokens cannot be transferred to an Ethereum address not designated as a member (p.5).

### 4.4 Claims assessment (p.5-6)
- Two approaches named (p.5): an oracle (trusted off-chain information provider, e.g. parametric triggers) or crowd-sourcing with voting (the paper's example is a prediction market). Under a discretionary mutual the law requires a group or subgroup of members to decide how funds are distributed, which "focusses" the design on crowd-sourcing (p.5).
- **Why not parametric triggers (p.5):** basis risk (customer loses but the trigger is not met), oracle failure (a back-up claims process would be needed), and a limited product set (needs a reliable, granular data oracle; IoT not yet widespread). fn 7 cites an article on basis risk (not opened).
- **Named attack (p.5):** an attacker buys cover for a small fraction of the cover amount, uses a large share of the payout to bribe claims assessors, and keeps the difference. Mitigation: assessors post a significant stake in member tokens for a period, returned if they assess honestly. If the Advisory Board judges an assessor dishonest it can **burn the staked tokens** (p.5).
- **Further incentive rules (p.6):**
  - Voting with the consensus outcome earns a share of a fee pool, paid in extra member tokens valued at a fixed percentage of the cost of cover.
  - Voting against consensus locks the stake for a longer period instead of burning it, to avoid automatically burning large sums over honest disagreement.
  - Voting power (the number of staked tokens used to vote) must add up to **more than 5 times the cover amount**. The text does not say how tokens are valued against cover to compare them.
  - No consensus gives a reduced fee pool and the claim is escalated to all members for a vote.
  - Tokens used in a claims vote become "inactive" and cannot back another claims assessment for **12 hours**. Purpose (p.6): stop an attacker staking heavily, submitting many fraudulent claims worth far more than the stake and approving all of them. The 12 hours give the Advisory Board time to step in and burn tokens. The paper argues members would still gain overall, because the burned tokens are accretive to the others.
  - The authors say the incentive calibrations still need to be refined in testing (p.6).
- **Flowchart (p.6):** claim submitted; assessors vote approve or deny; if the majority is over 70 percent the outcome stands; if not, escalate to all members with a simple-majority vote. A third box, "Use Claims Assessor Vote, Simple Majority", is drawn below the member vote with its own approve/deny outcomes. **The text never explains when that third path applies.** My reading is a fallback if the member vote does not produce a usable result; this is unverified.
- Authors' own assessment (p.6): "Designing incentive structures resilient to game theoretic attacks is very challenging." They say the approach has a basic incentive core with timing windows and human intervention overlaid for extreme cases.

### 4.5 Capital model and the MCR (p.7-8)
- Purpose: set the minimum capital the fund must hold. Funding rules (token price, redemption limits) reference the MCR (p.7).
- Borrowed from EIOPA's Solvency II method: capital sufficient to survive a one-year event with 99.5 percent probability, a 1-in-200 event. The paper says Australia, Bermuda, Japan, Mexico and Singapore either target 99.5 percent or are moving to "equivalence" with Solvency II (p.7; sources in fn 8-9, not opened).
- **Alternative named and rejected as a default (p.7):** 100 percent collateralisation (hold the full sum assured at all times). With on-chain immutability this gives consumers "extremely high" security, at the cost of severely reduced capital efficiency and the ability to raise funds at an appropriate price.
- **Worked example (p.7):** n = 10,000 identical policies, claim probability p = 1 percent, sum assured v = $100. Total exposure n*v = $1,000,000. Mean claims = p*n = 100. Std dev = sqrt(n*p*(1-p)) = 9.9499. MCR = v * (mean + 2.58 * std dev) = **$12,567**, i.e. 1.26 percent of exposure for solvency in 199 of 200 scenarios, against 1 percent expected claims. The authors stress the diversification benefit must be exploited or the mutual cannot compete with institutions. The example assumes independence.
  - My derivation: the arithmetic checks (100 * (100 + 25.67) = 12,567). The 2.58 multiplier is the one-sided 99.5 percent point of a normal distribution, so this is a normal approximation to a binomial; the paper does not say so. The exact binomial 99.5 percent quantile is 127 claims, i.e. $12,700 (1.27 percent), so the approximation is close here. The result is only as good as the independence assumption.
- **Module structure (p.7-8):** one module per product-and-currency pair (M1, M2, ...), a currency module (fx) and a combining module (CM) that yields MCR_Tot. The base currency is Ether because the pool is Ether-dominated initially; each module is computed in its own currency (ETH or DAI) then converted (p.7).
- **Formulas as printed (p.7-8):**
  - M1 (fixed-sum product): MCR_M1 = sqrt( sum over i,j of Corr(i,j) * Exp(i) * Exp(j) ), where Exp(i) is the total probability-weighted exposure (cover amount) in pricing risk cell i and Corr is a correlation matrix of pricing risk cells (p.8).
  - Under independence the paper prints the reduction as MCR_M1 = sqrt( sum over i of Exp(i) ) (p.8). My derivation: with an identity correlation matrix the double sum collapses to the sum of Exp(i) squared, so the printed form appears to be missing a square. The paper also does not show how either form reproduces the p.7 example (neither gives 12,567 from the example's inputs). Treat the module formulas as schematic.
  - Other products, in particular indemnity-based ones, may need different logic to reach a 99.5 percent confidence capital figure (p.8).
  - fx module: take each module's MCR in currency k, compare with the value actually held in that currency (V_k), apply a 50 percent currency shock up and down, take the maximum, sum over currencies, convert to Ether (p.8). The printed formula divides by 50 percent and reuses the index k in a way that is hard to parse; I record the prose and do not try to repair the formula.
  - Combining module: MCR_Tot = sqrt( sum over l,m of Corr(l,m) * MCR(l) * MCR(m) ), subject to a minimum value; Corr(l,m) is a correlation matrix between modules (p.8).
- **Operation (p.8):** a minimum MCR value is set at launch and can never be lower. MCR_Tot is calculated regularly, "probably at least once per day", because it drives funding triggers. Calculation is **off-chain** (gas), with the result notarised on-chain. Code is open source; inputs are on-chain, directly or via oracles for exchange rates; correct running will be verified on-chain; model and parameter updates go through governance; a specified block number fixes the inputs. **Initially the MCR is likely run "in a trusted manner" off-chain**, with trust-minimised alternatives to be investigated and a stated intention to remove that reliance.

### 4.6 Funding and investment returns (p.8-10)
- Funding is governed by the continuous token model (p.8). Capital pool value V is the sum of all asset values converted to Ether. **At launch no cover can be bought until MCR% reaches 100 percent**, after which the token model moves the price as needed (p.8-9).
- Multi-currency pool: trigger limits and targets per currency, updatable by governance; conversion between fiat-pegged tokens and Ether via Uniswap (p.9). The paper assumes a fiat-based crypto token will exist for each currency it wants; it names MakerDAO's DAI, which it says had "recently" gone live, as the one example. Initial currencies: Ether and DAI (p.9; fn 10 links the MakerDAO white paper, not opened).
- Investment returns are described as an under-appreciated source of insurer profit (p.9). Plan: hold only ETH and ERC-20 assets; automated Uniswap trading; buy-and-hold with rebalancing and liquidity triggers for claims; asset list changed via governance (p.9). Candidate yield sources: staking ETH under a future proof-of-stake system, collateralised lending (fn 13 links Dharma), guaranteeing state or payment channels (p.9). Ethereum proof of stake is "still some time away" and lending markets lack scale, so **the mutual will likely launch with no investment assets**, holding currencies matched to liabilities (p.10). A basket of ERC-20 tokens was considered and not favoured (p.10).

### 4.7 Product (p.10)
- One initial product: **Smart Contract Cover with a fixed cover amount** for "unintended code usage" where someone, not necessarily the buyer, suffered a financial loss on a smart contract. Examples given: the DAO hack and the two Parity multi-sig wallet issues. Not covered: loss, misuse or phishing of private keys, "as this cannot be verified" (p.10).
- Reasons for the choice (p.10): claims can be assessed entirely remotely from public block-explorer data; a fixed amount makes assessment a yes/no instead of a loss measurement; pricing can be largely automated with no mandatory manual underwriting; **no need to confirm an insurable interest**; no alternative products exist; developers worry about bugs even after audits; short policy durations suit the lack of on-chain investments.
- Future products named: indemnity cover, life, auto; many need underwriting and more complex claims assessment (p.10).

### 4.8 Pricing and capacity limits (p.10-11)
- No historic data on smart contract hacks, so code-security information assists pricing; new contracts are expected to start at a very high or uninsurable cost that falls as code is battle-tested (p.10). The paper gives **no base pricing formula, rate, or example premium**.
- **Decentralised risk assessment (p.11):** knowledgeable experts, e.g. smart-contract auditors, stake member tokens against a specific contract to reduce the price of cover. On an early claim part or all of the stake is lost. In return the assessor earns commission, paid in tokens, on cover sold for that address. Standard pricing algorithm plus decentralised risk assessment make "a complete pricing framework" (p.11).
- **Capacity limit (p.11):** exposure to any single smart contract (or related or very similar contracts) is limited to a fixed percentage of pool value, so one claim event cannot threaten solvency. The percentage is not given.
- Upgrades (p.11): any member can propose a one-off pricing review that resets the base rates; or pricing can come from an off-chain API (a likely first step, more flexible, adds trust in the API). Cover periods can be in daily increments with a formula for non-yearly periods.

### 4.9 Distribution (p.11-12)
- First, the small cryptocurrency community, to find teething problems. Initial segments: well-funded projects wanting cover to limit reputational damage, individuals wanting confidence before using a contract, ICO projects pre-purchasing cover, and multi-sig wallets (p.11).
- Long term: a B2B2C platform that distribution partners integrate through open APIs, analogous to open banking (p.12). Barriers: consumers accessing crypto tokens, consumers being used to indemnity products, and the broker channel (p.11-12).

### 4.10 Identity (p.12)
- All members must be identified because each member is a guarantor of the company, which UK company law requires. A one-time KYC links an Ethereum address to the customer; identifying information is not held on-chain. Stated dual purpose: legal compliance and some Sybil protection. The paper adds that the system "is designed to be Sybil resistant anyway" without explaining how (p.12).

### 4.11 Governance (p.12-13)
- Ideally all actions are code, but fall-backs are needed, so an **Advisory Board** handles decisions that touch the non-blockchain world and "some of the more extreme scenarios" (p.12). It has **no custodial rights** over the pool and cannot release funds to anyone; each member can be replaced at any time by member vote (p.12). Principles: Sustainability and Growth (p.12). Initial members are mutual members with insurance, mutual governance and blockchain expertise (p.12).
- Broad authorities, to be specified in a detailed list later (p.12): (1) implement members' wishes where code cannot; (2) punish bad actors in claims assessment; (3) meet legal and regulatory obligations of Nexus Mutual Ltd; (4) **implement emergency pause functionality if required**; (5) white-list and vote on proposals where required.
- Proposals carry defined outcomes, the Board's recommendation and the vote result. Majority prevails unless a specified quorum is missed, in which case the Board's recommendation stands (p.13). Members may submit proposals, which the Board can white-list at its discretion; the aim is to white-list all reasonable ones. A proposal that a member should join the Board goes straight to a full vote without white-listing (p.13).

### 4.12 Transparency (p.13)
- A website will report in real time: capitalisation ratio (MCR%), exposure by pricing cell and groupings, history of capital metrics and token price, total member tokens outstanding split into locked and transferable, and claims-assessment results with summary statistics. The authors contrast this with an insurer's financial reporting, which they say generally takes three months at best to produce a quarterly result (p.13).

### 4.13 Legal framework (p.13-14)
All of the following is the authors' stated position, UK-specific, as of the paper's date.
- Nexus Mutual is set up as a **UK company limited by guarantee** operating a **discretionary mutual** structure. Members have a legal right to proportional ownership and are responsible for the guarantee, set at **GBP 1 per member**: if the mutual runs out of money, each member is liable for a further GBP 1 only (p.13).
- Central claim: a discretionary mutual "is not a provider of insurance" (p.13). The authors describe it as a legal structure letting members trade with each other under one legal personality, so it is **not required to conform to insurance regulatory and legal requirements**. Products are also said not to be subject to UK Insurance Premium Tax; distributions or surplus are taxed in members' hands; the mutual pays tax on trades outside the mutual, such as VAT on services and corporation tax on investment income (p.13).
- Reach: a UK discretionary mutual can legally trade in the UK, and cover can be provided anywhere if members can legally join the UK company and local laws are followed. In practice cover is expected in most countries, with some restricted for securities, insurance or tax reasons (p.13-14).
- Being a real legal entity lets it deal with non-blockchain providers and with regulated insurers, notably for excess-of-loss cover on large exposures (p.14).
- It will follow the code of conduct of the Association of Financial Mutuals (the UK industry trade body) and investigate full membership (p.14).
- **Admitted uncertainty (p.14):** the views come from research and discussion with business and legal experts, and many aspects were verified through formal legal advice, but "there still remains uncertainty with how products and platforms like Nexus Mutual interact with the legal system". Joining members agree to **withdraw their membership if required for legal or regulatory reasons that would endanger the mutual's operation**. The authors state they fully intend to comply with all regulation.

### 4.14 Competitive strategy (p.14)
- The authors say open-source code can be copied wholesale, so barriers must come from network effects: a risk-assessor network (auditors first), the size of the capital pool (diversification gives lower prices and resilience, and a larger pool is harder to replicate), continual development, and member tokens (switching away would devalue holdings). They say each barrier can be overcome and the goal is network effects and scale.

### 4.15 Appendix A: cost reduction (p.15-16)
- Chart (p.15, from McKinsey Insurance 360 benchmarking, a Western European peer group as of H1 2015, total costs excluding commissions; I transcribed it from a raster image, so verify decimals against the source): operations plus IT are 47 percent of costs for life and 61 percent for property and casualty (P&C). P&C cells: product development 2.7, marketing 5.3, sales support 11.5, policy issuance 4.8, policy servicing 9.8, claims management 24.4, IT 22.2, postage and logistics 3.8, facilities 6.0, HR 2.1, finance 3.1, other support 4.2, total 100. The chart title says operations and IT are about 50 percent of a typical insurer's cost base.
- Text (p.15): P&C costs in this chart are about 25 percent of premium, most of the roughly 35 percent frictional loss. Claims are about 65 percent of premium (fn 15, citing Guy Carpenter and Verisk; not opened). Commission is excluded.
- **Authors' assumptions, not measurements:** marketing and sales support stays as is (no material savings); operations and IT costs are reduced by 90 percent (only gas, decentralised claims assessment rewards and smart-contract upgrades remain material); support functions are reduced by 90 percent (only an Advisory Board needed at first). Combined: non-commission frictional costs fall by about **72 percent**, equal to a further **18 percent of premiums** accruing to members (p.16). The authors expect lower costs still at the start, from a niche product and digital-only marketing (p.16).
- My derivation: weighting the P&C cells gives (61.2 + 19.2) / 100 * 90 percent = 72.4 percent, consistent with 72 percent, and 72 percent of 25 percent of premium is 18 percent. The numbers are internally consistent, but they rest wholly on the 90 percent assumptions.

### 4.16 Every number in the paper (quick reference)
| Number | Meaning | Page |
|---|---|---|
| 12 | components in the solution list | 2-3 |
| ~35 percent / ~65 percent | premium lost to friction / returned as claims | 2 (fn 5), 15 (fn 15) |
| ~18 percent | premium the authors think blockchain removes | 2, 16 |
| 99.5 percent, 1-in-200 | MCR solvency standard, from Solvency II | 4, 7 |
| exponent 4 | power on MCR% in token price | 4 |
| A, C | price constants, values not given | 4 |
| 90 percent / 10 percent / cover period + 35 days | tokens burned on buying cover / locked / lock duration | 4-5 |
| MCR% > 100 percent; 2.5 percent below buy price | redemption conditions and haircut | 5 |
| 70 percent | assessor consensus threshold | 6 |
| 5 times the cover amount | minimum assessor voting power | 6 |
| 12 hours | assessor token inactivity after voting | 6 |
| 10,000; 1 percent; $100; $1,000,000; 100; 9.9499; 2.58; $12,567; 1.26 percent; 199 of 200 | capital-model worked example | 7 |
| 50 percent | currency shock, up and down | 8 |
| at least daily ("probably") | MCR recalculation | 8 |
| 100 percent | MCR% needed before any cover can be sold | 8-9 |
| GBP 1 | guarantee per member | 13 |
| 3 months (at best) | insurer reporting lag the authors cite | 13 |
| 47 percent / 61 percent; 24.4; 22.2; etc. | McKinsey operations-plus-IT shares (life / P&C) and cells | 15 |
| ~25 percent; 90 percent; 90 percent; 72 percent; 18 percent | Appendix A cost assumptions and results | 15-16 |

### 4.17 Limitations the authors admit
- Incentive design against game-theoretic attack is "very challenging"; calibration is for testing (p.6).
- The MCR will first be computed off-chain by a trusted party (p.8).
- Parametric/oracle products are limited by basis risk, oracle failure and data availability (p.5); pricing lacks historical data (p.10); there are few investment options and proof of stake is distant (p.9-10); bugs can never be excluded even with audits (p.10).
- Assumes fiat-backed crypto tokens will exist for all currencies the mutual wants (p.9).
- Legal uncertainty remains, with a membership-withdrawal clause as the backstop (p.14).
- Open-source copyability is acknowledged as the core competitive risk (p.14).

### 4.18 What the document does not contain (checked against the full read and text search)
- No premium rates, base pricing formula, example price, or capacity-limit percentage. "premium" appears only in the cost discussion and governance text.
- No values for A, C, the minimum MCR, the claims-assessor fee percentage, the Advisory Board's burn rules, quorum levels, or the member-vote timeframe.
- No security analysis of the contracts, no audit, no code, no gas figures, no empirical or simulated results (the only data are the McKinsey figures).
- No game-theoretic model or theorem for the claims-assessment incentives; the words slash, bounty, deterministic, Schelling and dispute do not occur. "actuarial", "warranty" and "NXM" do not occur either.
- No treatment of bribery of the member-wide vote, only of assessors; no treatment of correlated claims beyond the correlation matrices (p.7-8).

## 5. Relevance to Popper

Kinds: core | wrapper | client | docs | phase2. Page references point to what the paper says; the reading of what that means for Popper is Popper inference (mine), not the paper's.

### 5.1 Structural contrast: discretionary human claims versus deterministic falsification

| Dimension | Nexus Mutual as described | Popper (SPEC 3.1, 3.4, 5.1; G1, G2, D1, D3, D13) |
|---|---|---|
| Who pays out and to whom | A shared pool pays the **cover buyer or loss victim** on an approved claim (p.5, 10) | The bonded collateral is slashed to the **Falsifier** who proves the claim false; no insured party exists (SPEC 3.1, D11) |
| How the trigger is decided | Human vote of staking members, 70 percent consensus, escalation to all members, Advisory Board burn power (p.5-6, 12) | `IFalsifier` returns 0 or 1; no voters, no board (SPEC 3.4, G1, G2) |
| Insurable interest | Not required to be confirmed (p.10) | Not applicable: anyone may falsify |
| Capital sizing | Pool sized to a 99.5 percent quantile by an MCR, off-chain, with diversification (p.7-8) | Claim-level 100 percent collateralisation by construction (D1, D22); no leverage in core |
| Pricing | Base algorithm plus staked expert assessment (p.10-11) | Free market between claimant and co-underwriters in wrappers (SPEC 6); no pricing in core |
| Discretion | Essential to the legal framing (p.5, 13) and to the Advisory Board (p.12-13) | Forbidden: G1, SPEC 5.8, anti-goal "privileged path that lets a human override a falsification" |
| Dominant failure modes | Collusive voting, bribery, stake gaming, board capture, legal challenge (p.5-6, 14) | Verifier soundness (SPEC 5.6), fake or unfalsifiable verifiers (SPEC 5.3), vault trust (D21, D22, 11c), claim-text/verifier mismatch |

The two designs share the aim of putting capital behind a promise about software, and Nexus's first product (smart-contract failure) is in the neighbourhood of the software-integrity claims in SPEC 6 trust gates. They differ in who is paid, who judges, and whether anyone has discretion.

### 5.2 Item-by-item mapping

| Nexus item (page) | Popper inference | Target | Kind |
|---|---|---|---|
| Risk assessors stake tokens against one contract address, lose on early claim, earn token commission on cover sold for it (p.11) | Closest precedent for SPEC 3.1 Co-Underwriters. Difference: in Nexus the stake is burned and the pool pays the victim; in Popper the stake goes to the Falsifier. The two-layer shape (pool-wide capital plus per-risk stake) is a usable template for a wrapper holding the claimant role (D1, 4a) | SPEC 3.1, SPEC 6, D1 | wrapper |
| Paper gives no premium rate or spread; says only new contracts start very expensive and cheapen with battle-testing (p.10-11) | The direction of SPEC 6's "trustworthy code is cheap, sketchy code is expensive" is consistent. The specific figures in SPEC 6 (2 percent premium, +0.5 percent, +15 percent, $50,000 / $950,000) have **no support in this source** | SPEC 6 | docs |
| 100 percent collateralisation named as the safe but capital-inefficient alternative (p.7) | A bond is exactly that at claim level. An MCR-style leverage question arises only for a wrapper that also promises **victim compensation** beyond the bond (D12 leaves victim compensation to wrappers). Such a wrapper would need a quantile and correlation analysis, not "sum of bonds" | SPEC 6, D12 | wrapper |
| Independence assumption in the worked example, correlation matrices in the module formulas (p.7-8) | Smart-contract and vault failures correlate (shared libraries, the same ERC-4626 vault, the same verifier code, the same L2 sequencer, 11c). A pool spanning many bonds must model correlation or cap clusters | SPEC 5.5-5.7, SPEC 6 | wrapper |
| Per-contract exposure capped at a percentage of pool (p.11) | Rule for a wrapper pool: cap per bond, per verifier code hash, per vault. Core analogue: SPEC 5.6 "cap exposure proportional to verifier maturity" | SPEC 5.6, SPEC 6 | wrapper |
| Tokens used in a vote are inactive for 12 hours so one stake cannot approve unlimited claims (p.6) | Same class of problem as one collateral pile being counted behind many bonds. Core avoids it (per-bond share ledger, G3). A wrapper must not let one stake back several bonds at once, or "$1,000,000 of bonded credibility" and SCD readings are overstated | G3, D17, SPEC 6 | wrapper |
| Redemption only if MCR% above 100 percent, capped per transaction, with a 2.5 percent haircut (p.5) | Run-protection for pooled capital, analogous to the UNBONDING queue (D15, SPEC 5.4). Wrapper stakers' exit semantics are theirs to define (4a); this is one worked example | D15, 4a | wrapper |
| Public real-time capitalisation ratio, exposure by cell, locked versus liquid tokens (p.13) | Fits G6 and the static client: show per wrapper "pool capital versus live exposure", not only SCD (D17 notes SCD is unpriced) | G6, D17 | client |
| Tokens needed to submit a claim are locked for the cover period plus 35 days (p.4-5) | Same anti-spam purpose as the commit deposit (D6). Nexus's is a lock that returns; Popper's forfeited deposit is burned (D10). No change implied | D6, D10 | docs |
| Parametric triggers rejected for basis risk, oracle failure, limited product set; back-up claims process needed (p.5) | These are Popper's own residual risks: claim text versus verifier mismatch, verifier soundness, and a thin catalogue of verifiers. **Popper has no human back-up** (G1). The trade-off should be stated plainly in docs. A wrapper could add a back-up court, at the cost of reintroducing discretion; keep it out of core | SPEC 5.3, 5.6, G1 | docs |
| Product limited to loss verifiable from public chain data; key loss and phishing excluded as unverifiable (p.10) | Supports SPEC 7's advice not to launch with vague physical-world claims. Nexus's answer in the same boundary case was to **not cover what cannot be verified**. Relevant to Phase-2 oracle and chain-of-custody problems the owner flagged | SPEC 7 | phase2 |
| Assessors, risk assessors and governance participants are paid from premium-linked token rewards (p.4, 6, 11) | Precedent for paying checkers out of flows. The owner's concern that honest vendors starve testers of income (the verifier's dilemma, as summarised in the owner's message; source not read here) is the same problem. A wrapper could fund continuous testing from a slice of yield; not core | SPEC 3.1 Research Syndicates, SPEC 6 | wrapper |
| Advisory Board powers: pause, white-list, burn stakes, legal compliance (p.12-13) | These are the kinds of levers SPEC 5.8 and G1 remove (pause switches, allowlists, admin keys). Useful as a checklist of what Popper must **not** acquire, including in wrappers marketed as part of "the protocol" | SPEC 5.8, G1 | core |
| Discretionary mutual, UK company limited by guarantee, GBP 1 guarantee, KYC of members (p.12-14) | See 5.3. The shelter the paper relies on needs a legal entity, a member list and human discretion. Popper deliberately has none of these | SPEC 5.8 | docs |
| KYC linking addresses to people (p.12) | Opposite of SPEC 5.8's "no accounts, no hosted gateway". Not adoptable in core or client | SPEC 5.8 | client |
| Investment returns central to insurer profit but no safe on-chain yield existed (p.9-10) | Popper's yield engine (SPEC 3.2) is a design choice the 2018 paper could not make. Its risk (vault trust, manipulable `convertToAssets`) is in D21, D22, 11c. Nothing to adopt | SPEC 3.2 | docs |
| Copy-paste competitor risk; moats are network, pool size, tokens (p.14) | Popper's answer (SPEC 4.3) is different (an immutable fee recipient in bytecode). The paper warns that a fork can be cheap; no conclusion beyond that | SPEC 4.3 | docs |

### 5.3 Regulatory framing (SPEC 5.8): warranty escrow, insurance, discretionary mutual
Stated as the paper states it, then my inference. Not legal advice.
- **What the paper says:** its non-insurer status rests on a legal structure (UK company limited by guarantee, discretionary mutual) in which members, who are identified guarantors (p.12-13), hold the discretion over claims (p.5). On that basis it says insurance regulation and Insurance Premium Tax do not apply (p.13). It also says uncertainty remains, regulators' guidance is still needed, members will leave if required, and the authors will comply (p.14).
- **Popper inference, structural gap:** that argument is built on a legal person, a membership and discretion. The immutable zero-admin core has no legal person, no members, no claims discretion and no KYC (G1, SPEC 5.8). Whatever protects a discretionary mutual in the authors' account therefore does not carry over, and the mutual's framing should **not** be cited as a precedent for Popper's own position. Popper's stated position is a different one (a commercial warranty or deterministic bug-bounty escrow, SPEC 5.8). Whether that position works is a question for counsel (design doc section 12, item 3).
- **Popper inference, vocabulary:** the paper itself uses the vocabulary of insurance (cover, premium, underwriting, claims, capital requirement), and its legal argument depends on structure, not words. SPEC 3.1 and SPEC 6 use "Co-Underwriters", "actuarial", "premium" and "underwriting", while SPEC 5.8 says never to market the system as unlicensed insurance. Worth a docs and client naming review by counsel (for example "stakers" and "yield share" rather than insurance terms). I make no claim about legal effect.
- **Popper inference, closest overlap:** Nexus pays on a defined event, a fixed sum, for a price, with a regulatory-style capital model. Popper's core pays the Falsifier, not a loss-bearer. A wrapper that adds **victim compensation** (D12 pushes this to wrappers) moves toward Nexus's side of the line and inherits the question the paper tried to answer with its structure.
- **Popper inference, evidence of the legal topic's difficulty:** the paper uses a withdrawal clause as a regulatory backstop. A zero-admin protocol has no such lever, which increases the weight of the counsel review before any fee off-ramp.

### 5.4 Human claims-assessment failure modes versus deterministic verifiers

| Failure mode (source of the mode) | Nexus handling | Popper counterpart |
|---|---|---|
| Bribing assessors with a share of the payout (paper, p.5) | Stake plus Advisory Board burn | No assessors to bribe. Nearest analogue is insider or self-slash gaming (SPEC 5.2, D12) and tampering with verifier code (D13) |
| Many fraudulent approvals from one large stake (paper, p.6) | 12-hour inactivity window plus human intervention | No approvals. Nearest: spam-pinning of unbonding (D16) and stake reuse in wrappers (5.2 above) |
| Honest disagreement penalised (paper, p.6) | Longer lock instead of burn | A sound verifier has no disagreement; an unsound one has a bug (SPEC 5.6) |
| Low participation or no consensus (paper, p.6) | Reduced fee pool, escalation to all members, board recommendation if quorum missed (p.13) | No turnout dependence. Liveness risk is a sequencer or reveal-window issue (11c) |
| Basis risk, oracle failure, thin product set (paper, p.5) | Chosen **against** by using human votes | Accepted by Popper; claim-to-verifier fit is anchored only by `specHash` (D20) and client verifier tiers (SPEC 5.3) |
| Capture or error of the arbiter (my inference, the paper trusts the Board) | Members can replace Board members by vote (p.12-13) | No arbiter, and no way to repair a wrong verifier after the fact (G1, anti-goals) |

Popper inference: moving from human assessment to a deterministic verifier removes voter-collusion and discretion risk but **relocates** the subjectivity into the verifier's encoding of the claim and the choice of which verifier counts (see also note 04, section 5.1, for the same relocation argument about token-curated registries).

### 5.5 Capital-adequacy ideas for wrapper pools (Popper inference)
- Publish a single capitalisation ratio per wrapper pool (staked capital versus maximum falsification payout it is liable for, p.13 idea). Show it next to SCD, which is unpriced (D17).
- If a wrapper promises victim compensation, size its reserve to a stated confidence quantile, document the correlation assumptions, and cap clusters (p.7-8, 11). Do not rely on independence.
- Keep per-bond, per-verifier and per-vault caps as percentages of the pool (p.11).
- Limit run risk with exit caps or queues (p.5; compare D15).
- Any price or exchange-rate input to a wrapper's capital model is an oracle. The paper uses oracles for FX and an off-chain trusted calculator initially (p.8). A wrapper may do so, but it should label that trust, because core takes no oracle (G1, D6).
- Do not copy the token-price-from-capital-ratio mechanism into a wrapper without separate analysis. It adds a speculative token, a price dependency on an off-chain MCR, and a governance surface. The paper itself leaves A and C, the minimum MCR and the redemption cap unspecified.

## 6. Caveats and claims to treat with caution

1. **Component count.** The task brief says ten components; the paper lists **twelve** (p.2-3). Competitive Strategy is a thirteenth body section outside the list.
2. **Age and status.** A pre-launch 2018 design, in the future tense throughout ("will", "likely", "to be calibrated"). It is not a description of any deployed system. Treat every parameter in 4.16 as a proposal.
3. **Likely outdated (background knowledge, not verified here; check current official Nexus Mutual documentation):** the claims-assessment parameters (70 percent, 5 times, 12 hours); the Advisory Board's role; the product set (one product at launch); ETH and DAI as the only currencies and Uniswap-based investing; the initial off-chain MCR; the token price constants. Ethereum has since moved to proof of stake, so the "still some time away" statement (p.9) is stale. MakerDAO's DAI has evolved since the Dec 2017 white paper the authors link. The UK and EU regulatory and tax landscape for crypto has changed; the legal section is a 2018 view only.
4. **Cost-saving figures are advocacy.** The 18 percent and 72 percent results rest on a 90 percent saving assumed for two cost groups (p.15-16). The 35 and 65 percent split comes from cited sources I did not open.
5. **Formula quality.** The MCR_M1 independence reduction omits a square (4.5), the fx formula is hard to parse, and neither module formula is reconciled with the p.7 worked example. Do not implement from these formulas.
6. **The "Sybil resistant anyway" claim (p.12) is asserted without an argument.** One-time KYC does not by itself prevent multiple identities or bribed identities.
7. **Unit ambiguity.** The 5 times voting-power rule compares staked tokens to a cover amount (p.6); the paper does not say how they are put in common units.
8. **The p.6 third flowchart box** is not explained in the text (4.4).
9. **Legal claims are the authors' own, UK-only and unverified.** They are not a safe harbour for Popper (5.3). The authors themselves say uncertainty remains (p.14).
10. **SPEC attribution check.** `docs/SPEC.md` does not cite this paper by name (text search). Nothing in the SPEC is attributed to it, so there is nothing to correct. But SPEC 6's numbers (2 percent premium, +0.5 percent spread, +15 percent, $50,000 and $950,000) and the word "actuarial" do **not** come from this source: the paper has no rates, no spreads and never uses "actuarial" or "warranty".
11. **Design-doc reference mismatch.** The task brief mentions D1..D20 and V1..V9; the design doc now contains D1..D23 and V1..V15, and this file cites the current numbering.
12. **Bonding curve.** The paper does not use the term. The price depends on the pool's capitalisation ratio and on the MCR, not directly on token supply (p.4). Calling it a bonding curve is my shorthand, not the paper's.

## 7. Unverified

- The publication date. Printed pages carry none; "2018" comes from the owner's file name and brief; the PDF metadata says 2019-01-09. Whether the file is the original release or a later re-save is unknown.
- Whether this PDF matches the version the authors published, or any later whitepaper revision.
- Every claim in the "likely outdated" caveat (6.3), including that the project launched and later changed its claims, capital and token mechanics. I did not read any post-launch material.
- The values of A and C, and whether the live system uses this price formula unchanged.
- That Solvency II sets the Solvency Capital Requirement at a 99.5 percent one-year level and the equivalence statements for Australia, Bermuda, Japan, Mexico and Singapore (p.7). I know the first as background knowledge only; none of the cited pages was opened.
- The McKinsey cost chart figures, as transcribed from a raster image, and the 35/65 percent split.
- Anything about UK company law, the Insurance Premium Tax position, the Association of Financial Mutuals, or the claim that a discretionary mutual is not an insurer.
- The reading of the p.4 superscript as a fourth power (supported by the absence of a footnote 4 on p.4 and by the text layer, but not by an explicit statement).
- What the third flowchart box on p.6 means.
- How the 5 times voting-power condition is measured.

## 8. Follow-ups

- Later official Nexus Mutual whitepaper or technical documentation (exact titles not verified; locate them from the project's official site). Purpose: check which of the p.4-6, 8 and 11 mechanisms changed and why. A claims-assessment postmortem, if one exists, would be the best evidence on human-vote failure modes.
- Directive 2009/138/EC (Solvency II) and EIOPA guidance, for the 99.5 percent one-year standard the paper borrows (p.7). Purpose: confirm the standard and how correlation aggregation is done there, since the paper's formulas are schematic.
- Breidenbach, Daian, Tramer and Juels, "Enter the Hydra: Towards Principled Bug Bounties and Exploit-Resistant Smart Contracts" (USENIX Security 2018), and Teutsch and Reitwiessner, "A scalable verification solution for blockchains". Titles as I know them; both are named in the owner's message and not part of this note. Relevant to rational concealment against bond depth and the verifier's dilemma, which Nexus's reward-funded assessors touch on.
- Buterin, "SchellingCoin: A Minimal-Trust Universal Data Feed" (Ethereum blog, 2014) and the Augur white paper, "Augur: a Decentralized Oracle and Prediction Market Platform", for the crowd-voting oracle design family the paper contrasts with parametric triggers (p.5). Kleros's short paper (I recall "Kleros: Short Paper v1.0.7"; verify the title) for a staked-juror court model. Purpose: a human-adjudication backstop for wrappers, kept out of core.
- Notes 04 (Token-Curated Registries) in this folder: same token-weighted, commit-reveal voting attack catalogue (madman attack, coin-flipping, vote memeing) that applies to Nexus's member-wide vote.
- Sources the paper itself cites and that I did not open: the McKinsey article behind fn 5 and fn 14 and its "Insurance 360 benchmarking" chart (title not printed), the Guy Carpenter "Insurance Risk Benchmarks Research Annual Statistical Review" PDF (fn 5, fn 15), the Verisk insurance results report for 2016 Q4 (fn 15), the MakerDAO Dai white paper (fn 10, file name `DaiDec17WP.pdf`), the APRA LAGIC regulation impact statement (fn 9), and the EIOPA Solvency II page (fn 8). All URLs are printed in the paper's footnotes, pages 1, 2, 5, 7, 9 and 15.
- A counsel question list for SPEC 5.8: whether the "warranty escrow" characterisation holds for Popper's core and for each wrapper type, and a naming review of "underwriter", "premium" and "actuarial" in the SPEC and client.
