# Popperian Market Certification (Standing Falsification Bonds): Protocol Essay and Architectural Brief

> **Source of truth for product intent.** Supplied by the project owner. Reproduced here (formatting cleaned,
> duplicated formula renderings collapsed) so every contributor and review agent works from the same text.
> The first paste was **truncated inside section 7**; the owner later recovered and supplied the remainder
> (rest of section 7, sections 8 and 9, and the closing instruction), appended here in the same cleaned formatting.
> Engineering decisions and deliberate deviations from this brief are recorded in
> [`docs/superpowers/specs/2026-12-16-popper-core-design.md`](superpowers/specs/2026-12-16-popper-core-design.md).

Context: This document is a complete conceptual, economic, adversarial, and architectural specification for an
immutable, zero-admin EVM protocol called Popperian Market Certification (core primitive: Standing Falsification
Bonds). Use it to design the smart-contract state machine, modular verifier interfaces, formal threat mitigations,
and static client-side architecture.

## 1. Thesis: Replacing the Permission Cartel with Skin in the Game

Modern trust is monopolized by a global Compliance-Industrial Complex: regulatory agencies (FDA, SEC, CE), legacy
testing monopolies (UL, rating agencies), and enterprise audit cartels (SOC 2/AICPA, ISO 27001). Every one of these
institutions runs on the same broken epistemology: inductive permission.

Under inductive permission, a vendor pays a regulator or an auditor to inspect a snapshot of its operations and issue
a static PDF certificate. That system is structurally corruptible for four reasons:

1. **Issuer-Pays Capture:** Auditors are paid by the entities they judge, creating systemic incentives to
   rubber-stamp paperwork while ignoring real-world failure.
2. **Point-in-Time Decay:** A SOC 2 report proves only that a checklist was satisfied on audit day; it says nothing
   about whether a software update introduced silent telemetry or a product batch was degraded the next morning.
3. **Deadweight Cost:** Honest builders burn tens or hundreds of thousands of dollars every year on recurring
   compliance overhead that generates no productive value and acts as an artificial barrier protecting incumbents.
4. **Zero Skin in the Game:** When a certified product fails, leaks data, or turns out to be fraudulent, the
   certifying agency or auditor rarely forfeits its own capital to the people who discovered the lie.

Popperian Market Certification inverts this model by turning Karl Popper's falsifiability into an open, permissionless
financial market. No amount of friendly inspection proves "all swans are white", yet a single black swan disproves the
claim conclusively.

Instead of paying a bureaucrat for a sticker, a producer locks capital inside an immutable, yield-bearing smart
contract paired with a strict, machine-verifiable falsification condition. Anyone on Earth (competitors, independent
security researchers, automated fuzzers, cryptographers) can collect the entire bond by submitting a valid
cryptographic counterexample.

Trust is no longer a logo granted by authority. Trust becomes a live, un-forgeable metric: **Bond Depth x Survival Time
under open global adversarial attack.**

## 2. Why This Is Crypto-Anarchist and Structurally Disruptive

True crypto-anarchy (Timothy May's Crypto Anarchist Manifesto, Nick Szabo's smart contracts, Nassim Taleb's Skin in
the Game) is about using cryptography and voluntary markets to render coercive institutional monopolies obsolete.
Five foundational principles:

1. **Permissionless Epistemology:** No agency, trade association, or corporate gatekeeper decides who may make a claim
   or who may test it. An anonymous solo developer can out-certify a Fortune 500 corporation by locking capital
   behind stronger, strictly falsifiable guarantees.
2. **Non-Coercive Accountability:** Enforcement requires zero courts, subpoenas, regulatory raids, or human juries.
   Dishonesty is punished automatically by deterministic math.
3. **Turning Greed into Public Verification:** Rivals and mercenary researchers are financially incentivized to hunt
   for flaws in every bonded claim around the clock.
4. **Inverting Compliance from Tax to Asset:** Locked collateral sits inside yield-bearing vaults, so honest producers
   earn money while proving integrity instead of paying rent to gatekeepers.
5. **Perceived Danger Without Malice:** Incumbents will call it an "unregulated shadow certification regime". In
   reality it imposes harsher, faster, more transparent accountability than any agency. Its "danger" is that it strips
   rent-seeking institutions of their monopoly on credibility.

### Why it is structurally disruptive

Previous decentralized trust experiments recreated human bureaucracy on-chain: Token-Curated Registries collapsed under
voter apathy and plutocratic capture; optimistic dispute systems (UMA, Kleros) escalate to subjective jurors or token
votes; centralized Web3 bug-bounty platforms (Hats Finance) relied on human multisigs and centralized infrastructure
(Hats shut down its custodial UI and backend at the end of 2025). This protocol eliminates human tribunals:

- **Zero Human Arbitration:** claims are settled by deterministic on-chain verifiers (`IFalsifier` contracts).
- **Zero Admin Keys:** once deployed, no founder, DAO, or regulator can pause a bond, censor a hunter, or override a
  valid falsification proof.
- **Continuous Survival Pricing:** every day a bond survives intact increases its un-forkable historical credibility,
  creating a market-driven standard that ecosystems, exchanges, and consumers can query natively on-chain.

## 3. Complete Protocol Architecture and Mechanics

An immutable, minimal core on an EVM L2 (Arbitrum or Base, for low proof-verification gas) plus modular, stateless
falsification verifiers and zero-backend static clients (IPFS, GitHub Pages, Tor onion mirrors).

### 3.1 Core Actors

- **Claimant (Bond Poster):** any individual, pseudonymous builder, or organization posting collateral behind a
  machine-verifiable claim.
- **Co-Underwriters (optional actuarial stakers):** third-party capital providers who stake additional collateral onto
  a Claimant's bond in exchange for a yield premium paid by the Claimant, turning integrity into a live actuarial
  market.
- **Falsifier (Hunter):** any permissionless actor who discovers a counterexample violating the bond's invariant and
  submits a cryptographic proof to slash the bond and claim the bounty.
- **Research Syndicates (optional bounty poolers):** skeptics, competitors, or users who pool side-bounties to
  subsidize expensive off-chain proving (zkVM compute, independent lab assays) against a suspect bond.
- **Immutable Creator Sink:** a hardcoded, non-upgradeable fee-recipient address baked into the core bytecode at
  deployment.

### 3.2 Collateral and ERC-4626 Yield Engine

To avoid rebasing-token accounting bugs and maximize passive yield, the core integrates exclusively with compliant
ERC-4626 vaults (Sky sUSDS, about 3.80% APY via the Sky Savings Rate in late 2026; Aave V4 ERC-4626 vaults; ETH
staking vaults such as wstETH wrappers).

On deposit the core routes assets into the bond's chosen ERC-4626 vault and tracks the exact vault shares
(`totalShares`) alongside the principal asset watermark (`principalAssets`). Because share value accrues monotonically
as `totalAssets / totalSupply` rises, accrued yield is deterministic at any block:

```
CurrentAssets = vault.convertToAssets(bond.shares)
GrossYield    = max(0, CurrentAssets - bond.principalAssets)
```

**Permissionless vault selection (censorship resistance):** Claimants choose which ERC-4626 vault backs their bond at
creation. If a centralized stablecoin issuer blacklists an address, the core is unaffected because ETH-native and
decentralized vaults operate independently.

### 3.3 Bond Lifecycle State Machine

Every Standing Falsification Bond is an isolated struct managed by the singleton `PopperRegistry` with five states:

```
[CREATED / ACTIVE]
   |-- (Top-Up Principal / Co-Underwrite) --> [ACTIVE]
   |-- (Hunter submits Commit Hash + Deposit) --> [CHALLENGED]
   |       |-- (Valid Proof Revealed within Reveal Window) --> [FALSIFIED] (Terminal)
   |       '-- (Invalid Proof or Timeout; Deposit Slashed) --> [ACTIVE]
   '-- (Claimant initiates Unbond) --> [UNBONDING (Timelock: e.g., 14-30 days)]
           |-- (Valid Challenge Committed & Revealed during Timelock) --> [FALSIFIED] (Terminal)
           '-- (Timelock expires with no active Challenge) --> [WITHDRAWN] (Terminal)
```

- **ACTIVE:** principal earns yield; Survival Score accrues continuously; any Hunter may submit a challenge commit.
- **UNBONDING:** to prevent a Claimant from detecting an incoming exploit and yanking funds before a Hunter can
  generate a proof, withdrawal requires a mandatory, immutable Unbonding Timelock (minimum 14 days, configurable upward
  at bond creation). During UNBONDING, Survival Score stops accruing immediately, a public warning flag is emitted
  on-chain, and the bond remains 100% slashable.
- **CHALLENGED:** triggered via a 2-step Commit-Reveal (section 5) so MEV searchers cannot front-run a Hunter's proof.
- **FALSIFIED:** terminal. Principal is atomically distributed to the winning Hunter (minus the immutable protocol slash
  fee and optional burn/victim tranche). The bond's permanent on-chain record is marked FALSIFIED forever.
- **WITHDRAWN:** terminal clean exit after UNBONDING expires unchallenged. Principal plus 90% of accrued yield returns
  to the Claimant; 10% of accrued yield is swept to the Immutable Creator Sink.

### 3.4 The Modular `IFalsifier` Interface

The core never hardcodes domain-specific logic. Every bond points immutably to a deployed, stateless verifier:

```solidity
interface IFalsifier {
    /// @notice Returns true if and only if `proof` mathematically falsifies `claimParams`.
    /// @dev Must be purely deterministic (view/pure) with zero admin backdoors or mutable state.
    function isFalsified(
        bytes calldata claimParams,
        bytes calldata proof
    ) external view returns (bool);
}
```

This decouples the financial engine from verification technology and enables a two-phase rollout.

**Phase 1: purely deterministic cryptographic claims** (zero maintenance, zero Web2 fragility):

- **Reproducible Build and Binary Integrity Bonds:** a vendor commits to
  `(sourceCommitHash, deterministicBuildEnvHash, publishedBinaryHash)`. A Hunter proves falsification with a zkVM proof
  (RISC Zero `risc0-ethereum` Groth16 Solidity verifier, or Succinct SP1) that compiling the public source yields a
  different binary, or by presenting a binary signed by the vendor's published release key whose hash contradicts the
  committed build manifest.
- **Smart-Contract and Protocol Invariant Bonds:** a DeFi protocol, bridge, or privacy tool bonds capital behind an
  on-chain or zk-verified state invariant (e.g. "vault liabilities never exceed reserves", "no unannounced admin slot
  mutation occurred"). Hunters submit an on-chain state proof or RISC Zero Steel EVM view-call proof demonstrating
  violation at any historical block.
- **Cryptographic Key-Hygiene and Canary Bonds:** a custodian or privacy provider commits to public keys or salted
  canary hashes. A valid signature from a supposedly air-gapped/destroyed key, or a preimage of an "unleaked" canary
  hash, triggers instant slashing.
- **Deterministic AI Weight and Inference Bounds:** an AI vendor commits to a hash of model weights and deterministic
  output constraints; a Hunter submits a signed vendor API response (or zkVM trace) proving silent model swapping or
  constraint violation.

**Phase 2: real-world and Web2 attestation claims** (zkTLS + enclave assays). Once the immutable core has traction,
independent developers permissionlessly deploy new `IFalsifier` adapters without touching the core:

- **Web2 / zero-telemetry / solvency claims (zkTLS):** TLSNotary (April 2026 Proxy Mode cut proving to 1.6-4 s) with
  vlayer-style RISC Zero proof compression (about 300k gas on-chain) lets Hunters prove authenticated HTTPS payloads
  from a vendor's endpoints or exchange dashboards that contradict a bonded claim.
- **Physical goods and lab assays:** independent labs publish signed hardware-enclave / zkTLS assay certificates
  (supplement purity, heavy-metal thresholds) matched against batch QR cryptographic commitments.

### 3.5 The Un-Forkable Trust Metric: Survival Capital-Days (SCD)

```
SCD(T) = integral from t0 to T of B(t) dt
```

where `B(t)` is the active slashable principal (USD-equivalent or native asset units) at time `t`, integrated only
while the bond is ACTIVE. Example: a $1,000,000 bond surviving untouched for 180 days accumulates 180,000,000
Capital-Days.

Static badge widgets and browser extensions query `PopperRegistry` directly via public RPCs (no central API), showing
e.g. `$1.2M Bonded - 342 Days Unbroken - 0 Admin Keys`.

## 4. The Monetization Engine

Constraints: (1) zero post-launch operational work, (2) resistance to zero-fee forks, (3) zero upfront friction for
honest Claimants.

### 4.1 Dual Immutable Fee Streams

```solidity
address public immutable FEE_SINK;            // Hardcoded creator vault / split contract
uint16  public constant YIELD_FEE_BPS = 1000; // 10.00% of accrued yield ONLY (never principal)
uint16  public constant SLASH_FEE_BPS = 300;  //  3.00% of slashed principal on falsification
```

No `setFee()`, no `setTreasury()`, no owner address.

**Primary passive engine, the Yield Skim (10% of yield).** Whenever a Claimant harvests yield, tops up, unbonds, or
closes a bond, or when anyone calls permissionless `skimYield(bondId)`, the contract computes `GrossYield` from ERC-4626
share appreciation. 90% accrues to the Claimant (and Co-Underwriters); 10% is transferred in ERC-4626 shares to
`FEE_SINK`. Honest claimants still earn: $1,000,000 in an sUSDS vault at 3.8% nets 3.42% ($34,200/yr) while $3,800/yr
flows to `FEE_SINK`.

**Adversarial event cut, the Slash Fee (3% of slashed principal).** On successful falsification 97% of principal (plus
unharvested yield) goes to the Hunter and 3% atomically to `FEE_SINK`. It doubles as a game-theoretic defense against
self-slashing (section 5.2).

### 4.2 Revenue Scaling Projection

| Total Value Bonded | Blended APY | Annual Gross Yield | Yield Skim (10%) | Slash Fees (5% annual falsification x 3%) | Total |
|---|---|---|---|---|---|
| $10M | 4.0% | $400k | $40k | $15k | $55k |
| $100M | 4.0% | $4M | $400k | $150k | $550k |
| $1B | 4.0% | $40M | $4M | $1.5M | $5.5M |

### 4.3 Why Competitors Cannot Simply Fork Away the Fee

1. **Irreversible Survival History (Lindy moat):** a bond's value is its continuous Survival Capital-Days on the
   canonical ledger; migrating to a 0%-fee fork resets the clock to Day 0.
2. **Hunter Network Schelling Point:** adversarial researchers and prover bots monitor the canonical event stream; a
   bond on an obscure fork is not actually being hunted.
3. **Co-Underwriting and Indexing Ecosystem:** wallets, package managers, and badges index the canonical address.

### 4.4 Precision Accounting Invariant (critical implementation detail)

Never mix raw token balances across bonds. Track every bond strictly in ERC-4626 shares (`uint256 shares`) and its
principal baseline (`uint256 principalAssets`):

- **Deposit of `amount`:** record `sharesBefore`, execute `vault.deposit(amount, address(this))`, verify
  `sharesReceived >= minShares`, `bond.shares += sharesReceived`, `bond.principalAssets += amount`.
- **Yield harvest / skim:** `currentAssets = vault.convertToAssets(bond.shares)`. Only if
  `currentAssets > bond.principalAssets`: `yieldAssets = currentAssets - bond.principalAssets`;
  `feeAssets = yieldAssets * YIELD_FEE_BPS / 10_000`; convert to shares via `vault.previewWithdraw(feeAssets)`
  ("rounding down to protect principal solvency"); transfer fee shares to `FEE_SINK`; leave `bond.principalAssets`
  untouched.
- **Drawdown:** if `currentAssets < bond.principalAssets`, `yieldAssets = 0` and no fee is taken.

## 5. Vulnerable Points, Threat Model and Hardened Mitigations

Eight critical failure modes to architect around before any mainnet deployment.

### 5.1 Mempool Front-Running and MEV Proof Theft (CRITICAL)

*Attack:* a Hunter spends weeks finding a counterexample and submits `falsify(bondId, proof)`; an MEV searcher copies
`proof`, swaps `msg.sender`, pays more gas, and steals the bounty.

*Mitigation, mandatory 2-step commit-reveal.*

- **Commit:** `commitChallenge(bondId, commitHash)` plus a small anti-griefing deposit (e.g. 0.5% of bond principal,
  capped at $500-$2,000 equivalent), where
  `commitHash = keccak256(abi.encodePacked(bondId, hunterAddress, proofHash, salt))`. Hashing `hunterAddress` in makes
  copying the commitment useless.
  > *[Superseded in the build: the commit hash is domain-separated and binds `chainid`, the registry and a salt-blinded
  > `proofDigest = keccak256(abi.encodePacked(salt, proof))` instead of `proofHash`; see design decisions D8 and D23
  > and deviation V15. The original sentence is kept as supplied.]*
- **Delay and reveal:** after a minimum commit maturity (10-50 blocks, so the commit is final and cannot be re-orged
  cheaply), the Hunter calls `revealAndFalsify(bondId, proof, salt)` within a bounded reveal window (e.g. 24 hours).
  The contract verifies the hash, runs `IFalsifier(bond.verifier).isFalsified(bond.claimParams, proof)`, refunds the
  commit deposit, and pays the bounty.
- **Griefing prevention:** if the Hunter fails to reveal or submits an invalid proof, the deposit is forfeited (split
  between the Claimant and `FEE_SINK`), preventing attackers from pinning a bond in CHALLENGED permanently. Allow
  multiple concurrent commits in a queue, resolved strictly in first-valid-commit order, so a malicious Claimant cannot
  block a legitimate Hunter by committing a fake first.

### 5.2 Self-Slashing and Wash-Credibility Attacks (HIGH)

*Attack:* a scammer locks $500,000 behind a claim with a secret backdoor, farms credibility for 90 days, extracts value
from customers, then uses a burner wallet to falsify their own bond to exit, reclaiming principal at zero cost.

*Mitigation, asymmetric slash economics:* every slash permanently destroys capital via the 3% Creator Slash Fee plus an
optional Burn / Public-Goods / Victim-Pool tranche (5%-15% configurable at bond creation; higher percentages signal
more credibility). Anyone else can beat the scammer to the backdoor at any moment, making a planted backdoor a
negative-EV gamble.

### 5.3 "Fake Verifier" / Unfalsifiable Theater Bonds (HIGH)

*Attack:* a dummy `IFalsifier` that returns `false` always; the scammer locks $1M and advertises "$1M Bonded".

*Mitigation, canonical verifier fingerprinting (not gatekeeping):* the core stays 100% permissionless, but every
verifier's `extcodehash` is permanently indexed, and the static client categorizes verifiers into Tier 1 (audited,
open-source canonical verifiers with verified source hashes) versus Unverified Custom Verifiers (loud red warning:
"UNAUDITED VERIFIER - MAY BE UNFALSIFIABLE").

### 5.4 Silent Unbonding / Pre-Emptive Rug Timing (HIGH)

*Attack:* a Claimant sees a researcher probing and withdraws in one block before the proof is ready.

*Mitigation:* mandatory 14-day (recommended 30-day) UNBONDING queue; at `initiateUnbond()` the Survival Score freezes,
an `UnbondingStarted` event fires to watcher bots, and principal stays fully slashable until the last second.

### 5.5 ERC-4626 Share Inflation / Donation Attacks (MEDIUM-HIGH)

*Attack:* with a brand-new empty vault, an attacker front-runs the first deposit with a donation to inflate share price
and steal deposits via rounding.

*Mitigation:* OpenZeppelin ERC-4626 integration defenses (virtual-share awareness, `totalSupply` validation where
possible), always check `previewDeposit` against a caller-supplied `minSharesOut`, never use
`vault.balanceOf(address(this))` to infer a single bond's entitlement; all share math rounds against the
withdrawing/skimming party so no rounding dust can drain principal.

### 5.6 Verifier Circuit Soundness Bugs (MEDIUM)

*Attack:* under-constrained zkVM/circuit logic lets a Hunter forge a valid-looking proof for a false claim.

*Mitigation:* keep Phase 1 verifiers minimal (`ecrecover`, `keccak256`, Merkle proofs, deterministic ABI checks) before
zkVM guests; for zkVM verifiers pin immutable `imageId` / verification-key hashes, offer multi-proof redundancy (RISC
Zero and SP1 for multi-million bonds), and cap exposure proportional to verifier maturity.

### 5.7 Underlying Collateral Insolvency or Issuer Blacklisting (MEDIUM)

*Attack:* a stablecoin issuer (e.g. USDC) freezes the registry address at the token layer, locking all bonds in that
asset.

*Mitigation:* never hardcode a single stablecoin; support any ERC-4626 vault; optionally use EIP-1167 minimal clones so
each bond or vault class has an isolated escrow address. *Note: evaluate singleton registry vs EIP-1167 per-bond vaults
for gas cost vs freeze blast-radius.*

### 5.8 Regulatory and FATF "Control or Sufficient Influence" (COSI) Exposure (CRITICAL)

In July 2026 FATF published its targeted DeFi report defining the COSI test across 12 indicators (7 on-chain, 5
off-chain). "Fee and treasury flows" is one of the seven on-chain indicators.

*Hardening:*

- **Zero out the other 11 indicators:** no upgradeable proxies, admin/owner keys, pause switches, parameter setters,
  allowlists, governance token concentration, proprietary oracle feeds, or centralized backends.
- **Stay inside warranty escrow:** never market it as unlicensed insurance, binary-options gambling, or a mixer. A
  Standing Falsification Bond is an automated commercial warranty / deterministic bug-bounty escrow.
- **Decouple the frontend:** static, open-source bundle running locally or over Tor against user-supplied RPCs; no
  hosted gateway, no API keys, no accounts.
- **Operational hygiene:** consult qualified crypto/securities counsel before routing protocol fees into a personal
  fiat off-ramp (tax reporting, e.g. OECD CARF since January 2026; whether to hold the sink via a licensing entity or
  deploy pseudonymously).

## 6. Second-Order Primitives

Permissionless wrapper layers can emerge without modifying a byte of the core:

- **Actuarial Co-Underwriting Pools:** a small wallet team with $50,000 posts a first-loss tranche and offers a 2%
  annual premium to Co-Underwriters staking $950,000, giving $1,000,000 of bonded credibility. Trustworthy code attracts
  cheap underwriting (about +0.5% spread); sketchy code demands about +15% or finds no takers.
- **Adversarial Verification Syndicates (shorting fraud):** skeptics deposit micro-contributions into a permissionless
  Hunt Pool targeting a bond; if the pool falsifies it, the bounty repays the pool pro-rata.
- **Composable Trust Gates:** package managers, DeFi routers, and AI agent frameworks enforce thresholds, e.g. "reject
  any third-party MCP plugin or wallet build with less than 5,000,000 Survival Capital-Days of reproducible-build
  backing."

## 7. Cold-Start Bootstrapping Strategy ("The First 10 Bonds")

An immutable protocol requires zero ongoing maintenance after product-market fit, so all leverage sits in the initial
launch wedge. Do not launch with vague physical-world claims (FDA supplements, food purity or consumer manufacturing) on day one.
Those domains require physical-world lab adapters, legal edge-case wrangling, and buyers who do not yet know how to
verify an on-chain proof.

Instead, Phase 1 must target high-paranoia, crypto-native digital niches where both Claimants and Hunters already live
on-chain, already distrust traditional auditors, and can verify falsification proofs with pure math:

1. Open-Source Privacy Tools, Wallets & Extensions (Reproducible Build Bonds):
   - Hardware wallet firmware, non-custodial crypto wallets, Tor/VPN clients, and privacy-focused browser extensions
     face constant user paranoia ("Did the latest release sneak in telemetry or a backdoor?").
   - A developer bonds $25k-$250k behind a strict release-manifest verifier: if any signed release binary fails to match
     the reproducible build hash or triggers a committed canary, the bond slashes instantly.
2. DeFi Vaults, Bridges & Custodial Exchanges (Live Invariant & Solvency Bonds):
   - Protocols currently spend $100k-$500k on point-in-time PDF audits that are obsolete after the next upgrade.
   - Bonding $500k-$5M behind deterministic on-chain invariants (e.g., "No unannounced proxy implementation change,"
     "Total liabilities never exceed verified reserves," or "Withdrawal queue never halts past X blocks") gives users a
     continuous, yield-earning alternative to audit theater.
3. Provocative "Dogfood" & Viral Challenge Bonds (Generating Hunter Gravity):
   - To ignite the Hunter network immediately, seed the protocol with 3-5 high-visibility, controversial bonds at
     launch, including a self-funded bond on the protocol's own canonical verifier/client release hashes, plus open
     challenges targeting verifiable AI model-integrity or cryptographic canary claims.
   - Pair the launch with a dead-simple, open-source Hunter Watcher CLI that streams `BondCreated` and
     `UnbondingStarted` events from public RPCs straight to security researchers' terminals. Once automated bots and
     independent researchers are watching the canonical contract address, every new Claimant gets instant adversarial
     coverage, locking in the Schelling point before a zero-fee fork can ever gain traction.

Zero-Touch Distribution Loop:

- Provide a copy-pasteable, client-side verification badge (pure static JS/SVG querying a public RPC, zero central API)
  that projects embed in their `README.md`, release pages, and landing pages.
- Every badge links back to the canonical static explorer (hosted simultaneously on IPFS, GitHub Pages, and a Tor
  `.onion` mirror), turning every bonded project's user base into organic distribution for the protocol.

## 8. Actionable Engineering Specification for Claude

Use the following blueprint to design, implement, and test the protocol cleanly from first principles. Prioritize
minimalism, immutability, and zero external runtime dependencies.

### 8.1 Core Smart-Contract Architecture (Solidity `^0.8.24`)

Design the following modular contracts with zero upgradeability, zero admin/owner roles, zero pause switches, and zero
mutable fee parameters:

1. `PopperRegistry.sol` (Core Financial & State Machine):
   - Immutable Deployment Constants:
     - `address public immutable FEE_SINK;`
     - `uint16 public constant YIELD_FEE_BPS = 1000;` (10% of yield only)
     - `uint16 public constant SLASH_FEE_BPS = 300;` (3% of slashed principal)
     - `uint64 public constant MIN_UNBOND_DELAY = 14 days;`
     - `uint32 public constant COMMIT_MATURITY_BLOCKS = 20;` (configurable per target L2 finality)
     - `uint64 public constant REVEAL_WINDOW = 24 hours;`
   - Core Data Structures:
     - `Bond`: `claimant`, `vault` (ERC-4626), `verifier` (`IFalsifier`), `verifierCodeHash` (`extcodehash` snapshotted
       at creation), `claimParamsHash`, `principalAssets`, `shares`, `burnBps` (optional claimant-chosen burn/victim-pool
       slash tranche), `unbondDelay`, `unbondRequestedAt`, `lastScdUpdate`, `accumulatedScd`, `state` (`ACTIVE`,
       `UNBONDING`, `FALSIFIED`, `WITHDRAWN`).
     - `ChallengeCommit`: `hunter`, `commitHash`, `depositAmount`, `committedBlock`, `committedAt`, `resolved`.
   - Architectural Trade-Off to Evaluate: Explicitly compare and recommend between:
     - Option A (Singleton Registry): All ERC-4626 shares held inside `PopperRegistry` with per-bond share accounting
       (lower deployment gas, simpler indexing, higher freeze blast radius if a centralized stablecoin blacklists the
       contract).
     - Option B (EIP-1167 Minimal Clone Vaults): Each bond deploys a minimal escrow clone holding its own ERC-4626
       shares, controlled strictly by `PopperRegistry` logic (isolates blacklisting blast radius per bond at a slight
       gas overhead).
   - Concurrent Commit Queue: Support multiple concurrent `ChallengeCommit` entries per bond so a malicious Claimant
     cannot DoS a real Hunter by submitting a bogus commit first. The first valid reveal that passes `isFalsified()`
     atomically transitions the bond to `FALSIFIED`, pays the winning Hunter (minus `SLASH_FEE_BPS` and any configured
     `burnBps`), refunds non-malicious pending commits, and closes the bond.
   - Unbonding Guard: `finalizeUnbond(bondId)` MUST revert if `block.timestamp` is less than
     `unbondRequestedAt + unbondDelay` OR if any unexpired, unresolved `ChallengeCommit` exists on that bond.
   - Permissionless Yield Skimming: Expose `skimYield(bondId)` so anyone (or the Claimant during top-up/harvest) can
     crystallize accrued ERC-4626 yield, routing 90% of yield shares to the Claimant's claimable balance (or compounding
     into principal if requested) and 10% directly to `FEE_SINK`.
2. Phase-1 Reference `IFalsifier` Contracts (Stateless, Purely Deterministic):
   - `CanaryPreimageFalsifier.sol`: `claimParams` encodes `bytes32 canaryHash`. `isFalsified()` returns `true` iff
     `keccak256(proof) == canaryHash`. Zero external dependencies; ideal for key-hygiene, anti-leak, and
     operational-security bonds.
   - `SignedContradictionFalsifier.sol`: `claimParams` encodes `(address releaseSigner, bytes32 allowedManifestRoot)`.
     `isFalsified()` verifies an ECDSA signature from `releaseSigner` over a release payload whose hash is not in the
     committed manifest, proving the vendor signed an unauthorized or backdoored binary without needing a zkVM.
   - `ZkVmVerifierAdapter.sol`: Thin stateless adapter wrapping a pinned, immutable RISC Zero (`IRiscZeroVerifier`) or
     SP1 Groth16 verifier with a hardcoded `bytes32 imageId` / `vkey` inside `claimParams`, enabling reproducible-build,
     EVM state-invariant (Steel), and Phase-2 zkTLS proof verification.

### 8.2 Zero-Backend Static Client & Indexer Specification

Design the frontend as a 100% static, self-contained bundle (no backend database, no proprietary API, no analytics,
compatible with IPFS, GitHub Pages, and Tor):

- Direct Event Indexing: Reconstruct active bonds, Survival Capital-Days (SCD), unbonding alerts, and challenge queues
  directly from `PopperRegistry` logs via user-configurable RPC endpoints.
- Verifier Trust Categorization: Match each bond's snapshotted `verifierCodeHash` against a local, auditable manifest of
  canonical audited verifiers. Flag any unknown `extcodehash` with a prominent warning (`UNAUDITED VERIFIER — INSPECT
  SOURCE BEFORE TRUSTING`) to neutralize fake-verifier theater.
- Local Commit-Reveal Workflow: Generate cryptographic salts locally in-browser (with downloadable JSON backup), compute
  `commitHash`, submit the commit transaction, track block maturity locally, and execute the reveal transaction
  automatically once mature.

## 9. Formal Verification, Threat Testing & Pre-Launch Checklist

Because the protocol has zero admin keys and zero upgrade paths, a deployed contract bug is permanent. Before any
mainnet L2 deployment, Claude must generate and pass the following verification suite:

1. Foundry Unit, Fuzz & Stateful Invariant Tests:
   - Solvency Invariant: Across arbitrary sequences of deposits, yield accruals, vault drawdowns, skims, top-ups, and
     slashes, `sum(bond.shares)` MUST always be less than or equal to `vault.balanceOf(escrow)`, and `skimYield()` MUST
     NEVER reduce any bond's `principalAssets`.
   - Rounding Direction Audit: Verify that every `convertToAssets`, `convertToShares`, and `previewWithdraw` call
     rounds against the withdrawing/skimming party so zero wei can be leaked via dust loops.
   - ERC-4626 Adversarial Tests: Simulate first-depositor inflation/donation attacks, vault share-price drawdowns (loss
     events where `currentAssets` is less than `principalAssets`), and non-standard/fee-on-transfer tokens (which must
     revert cleanly).
   - MEV & Griefing Resistance Tests: Verify that copying another hunter's `commitHash` fails at reveal, that a Claimant
     submitting a dummy commit cannot block a valid Hunter's concurrent commit, and that expired unrevealed commits
     forfeit their anti-griefing deposit.
   - Timelock & State Transition Tests: Prove no state transition can exit `FALSIFIED` or `WITHDRAWN`, and that
     `UNBONDING` halts SCD accrual immediately while keeping 100% of principal slashable until the exact final second.
2. Static Analysis & Symbolic Execution:
   - Run Slither, Mythril, and Echidna/Halmos invariant campaigns targeting reentrancy, integer overflow/underflow in
     SCD integration (`principal * deltaTime`), and unchecked low-level calls to untrusted `IFalsifier` contracts
     (enforce bounded gas or revert-safe handling where needed so a malicious verifier cannot brick `finalizeUnbond` or
     grief other bonds).
3. Deterministic Deployment & Immutability Proof:
   - Deploy via `CREATE2` on target L2s (e.g., Arbitrum One and Base) for identical canonical addresses.
   - Verify full source on Sourcify and Blockscout, and publish a reproducible verification script confirming zero
     proxy slots, zero owner storage, and exact bytecode match with the audited commit.

### Immediate Next Step for Claude

Start by designing the complete Solidity architecture for `PopperRegistry.sol` (resolving the Singleton vs. EIP-1167
per-bond escrow trade-off), `IFalsifier.sol`, and the first two zero-dependency Phase-1 verifiers
(`CanaryPreimageFalsifier.sol` and `SignedContradictionFalsifier.sol`), accompanied by a Foundry invariant test plan
covering every threat vector in Section 5.

