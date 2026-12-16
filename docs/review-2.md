# Second adversarial review (AI-assisted, not an independent audit)

Written 2026-12-16 from the review reports. Base code for the reviews: commit `ad4e3ef` (before the fixes below). This
is an AI-assisted review. It is not an independent audit and not a guarantee of security; the release gates in the
[design](superpowers/specs/2026-12-16-popper-core-design.md) (section 11b) still require human audits.

Review ids (`ACC-n`, `C1`..`C4`, `I-n`, `V1`..`V7`, `DCO-n`, `CG-1`, `GAP-n`, `X-n`, `PROC-1`) are a separate namespace
from the older tags in the design (`ZA-n`, `CR-n`, `H-n`, `P1V-n`, and the older `ACC-2`, `ACC-6`), which came from the
first review. Where both appear, this document says "review 2".

## How it was run

- **Lenses (5):** accounting, challenge (commit-reveal and state machine), integration (deploy script, tokens, tests),
  verifiers (the four phase-1 falsifiers), docs-client-ops.
- **Agents (11):** per lens, one finder (wrote findings with a proof of concept) and one skeptic (re-derived each finding
  and re-ran or rewrote the proof of concept, then gave a verdict and a fix); plus one critic round that re-checked
  three suspicious verdicts, swept mutants, and ran cross-lens rounds.
- **Verdicts:** `confirmed`, `downgraded` (the mechanism is real, the severity or the claim is smaller than stated),
  `known-residual` (already documented or accepted; only wording was missing), `refuted`.
- **Counts (29 findings with verdicts):** 13 confirmed, 12 downgraded, 3 known-residual, 1 refuted. After the verdicts:
  1 high issue (found twice, as C1 and V1), 1 medium (DCO-2), 25 low, 1 none (refuted). The critic round added 7
  low-rated observations that were not put through a skeptic.
- **What this docs branch did not do:** re-run any proof of concept. Statuses marked *other branch* describe work the
  task assigned to the contract, test, client or CI agents; this branch cannot verify them, so check them at merge.

## Findings

Status key: **fixed in code / tests / client / CI** = done on another branch (verify at merge); **fixed in docs** = done
in this branch; **pinned residual** = documented and accepted, not removed; **open** = not fixed by anyone yet;
**refuted**.

### Accounting

| ID | Finding | Found | Verdict | Status |
|---|---|---|---|---|
| ACC-1 | The documented "about 2.5% of the mark per call" is only the fee leg; the harvest leg is up to about 22.2% of the mark (about 17.8% of shares) per call after >= 90 days idle on a flash-manipulable vault | medium | downgraded (low): precondition is the already-accepted T8 residual, claimant-only, bound understated | **fixed in docs** (design D21, T8). Exposure is a **pinned residual** (T8, Medium). Constant tuning is an **open owner decision (Q12)**. The matching NatSpec in `src/` belongs to the contract owner |
| ACC-2 | "Yield faster than 100%/yr is charged over later calls" is wrong: the 90-day clamp forgoes fee on ordinary yield when nobody skims for a long time | low | confirmed | **fixed in docs** (D21, design section 7, T7). Keeper duty (skim at least every ~90 days, nothing pays the caller) is a **pinned residual** |
| ACC-3 | D22 "+1 wei" rounding and "approve exactly assets" not pinned by any test | low | confirmed (test gap) | **fixed in tests** (other branch) |
| ACC-4 | `IPopperRegistry.Bond.principalAssets` NatSpec says "sum of deposited assets" but the code books realised value (D22) | low | confirmed | **open**: comment-only edit in `src/interfaces/IPopperRegistry.sol`. Design D22 and section 7 already say realised value |
| ACC-5 | Wrong arithmetic: a full 15% tranche lowers hunter net by about 15.5% (0.97 to 0.82), not 18%; 18% is the rise in required depth | low | confirmed | **fixed in docs** (six sites; the 08 note's line on thresholds, which already said 18% for depth, was correct) |

### Challenge (commit-reveal, state machine)

| ID | Finding | Found | Verdict | Status |
|---|---|---|---|---|
| C1 | A standing pre-commit built from the public Canary hash lets a thief with no secret steal a reveal with zero delay; the address-bound commitment does not stop it | high | **confirmed (high)**, reproduced | **fixed in code** (D23: proof blinded in the commitment, other branch) and **fixed in docs** (D3, D8, D23, design sections 8, 10 and 11c, T5, T12, README, research implications A5/S11 and notes). State-only verifiers remain front-runnable by any mature commit: **pinned residual** |
| C2 | Docs say a reveal needs about 400k gas; a verifier using its 300k cap needs about 465k with cold storage, and in between the reveal dies with an empty-data revert | low | downgraded: fails closed, doc number only | **fixed in docs** (500,000 gas limit: D13, design section 8, T9); regression pin on another branch |
| C3 | D13/T3 say clients lint verifiers with `eth_call` from the verifier; the client does not, and the verifier is the wrong sender | low | known-residual (accepted T3) | **fixed in docs** (D13, T3: read the code, simulate with `from = registry`, no single call proves purity, marked recommended and not implemented in `client/`). The probe itself is a **pinned residual** |
| C4 | Client `settleReady` is true one second early (>= instead of the contract's strict >) | low | downgraded (cosmetic) | **fixed in client** (strict `now > unbondReadyAt && now > holdUntil`, boundary tests; same item as DCO-3) |

### Integration (deploy script, tokens, tests)

| ID | Finding | Found | Verdict | Status |
|---|---|---|---|---|
| I-1 | Tests cannot detect removal of SafeERC20 or of the allowance reset (no non-standard ERC-20 mock) | low | confirmed (test gap, shipped code correct) | **fixed in tests** (other branch) |
| I-2 | `DEPLOY_SALT=0x0` silently falls back to plain CREATE; "reproducible across chains" is wrong for the registry | low | downgraded: sentinel part real, the reproducibility part is what CREATE2 means (constructor args are in the init code) | **fixed in script** (other branch, ops). README now says the registry address is CREATE2-reproducible only for identical (`FEE_SINK`, min, max) |
| I-3 | Deploy self-check is tautological; no chain pin or artifact codehash check | low | downgraded (operator error, fails closed at the client) | **fixed in docs** (README deploy step: `cast codehash` compare before pinning; [deployment-checklist.md](deployment-checklist.md)); script wording is the other branch |
| I-4 | README, design 11c and T10 overclaim that a hostile vault cannot trap the claimant's withdrawal (shares can be trapped by a hostile share token) | low | downgraded (partly documented in T2) | **fixed in docs** (README, design 11c and D14, T10). Share-token trap is a **pinned residual** (vault risk, T2) |
| I-5 | `sweepFees` (permissionless) forwards all gas to an attacker-chosen vault's share token and can burn a blind keeper's gas limit | low | downgraded: voluntary call, caller picks the limit | **fixed in docs** (T2, T10, design section 6). The registry deliberately does not cap this gas (honest hook-heavy tokens would get stuck): **pinned** |

### Verifiers

| ID | Finding | Found | Verdict | Status |
|---|---|---|---|---|
| V1 | Same issue as C1, found independently from the verifier side (Canary hash public, so a no-secret commit is computable) | high | **confirmed (high)** | as C1 |
| V2 | `OnChainInvariant` hardcoded `insiderProvable=false`; a claimant-controlled target is a 10-minute self-slash | medium | known-residual (low): already covered by "anyone who can move the value", only the claimant case was unwritten | **fixed in docs** (T1, design section 9). `insiderProvable` is deliberately **not** hardcoded true (the client cannot know target ownership). **Pinned residual** |
| V3 | Design section 9 "normative encodings" disagree with the code (domain word is a hash, Merkle nodes are sorted pairs) | low | confirmed; contract NatSpec was already correct | **fixed in docs** (section 9 table, checked against `src/falsifiers/` and `MerkleLib`) |
| V4 | `OnChainInvariantFalsifier.validateClaim` says canonical but does not check; reverts instead of returning false on malformed input | low | confirmed | **fixed in code** (other branch) |
| V5 | A Canary secret over 1024 bytes (or empty) can never be proven; lint says valid | low | confirmed | **fixed in docs** (design section 9 notes: 1..1024 bytes, hash a large file first). Client caveat text is the client agent's |
| V6 | SignedRelease footguns: several leaves per (name, version) are slashed by the key's own signatures; manifest not required public | low | downgraded (claim-design error, not a verifier bug) | **fixed in docs** (design section 9 notes: one leaf per (nameHash, versionHash), distinct nameHash per artifact, publish the manifest at `uri`) |
| V7 | Two "required negative-vector" tests cannot fail (inner-node-as-leaf, returndata bomb) | low | downgraded | **fixed in tests** (other branch) |

### Docs, client, ops

| ID | Finding | Found | Verdict | Status |
|---|---|---|---|---|
| DCO-1 | CI never runs client-to-contract drift checks; four client tests silently skip in CI | medium | downgraded (low): drift fails safe | **fixed in CI** (other branch) |
| DCO-2 | Client connection verdict and age are computed once at connect and never re-evaluated | medium | **confirmed (medium)** | **fixed in client** (re-evaluated every 15 s, on `visibilitychange` and at the start of every route; e2e skews the clock +2 h and sees amber STALE DATA without a reload) |
| DCO-3 | Client `settleReady` off by one against the contract's strict `>`; "slashable until T" understates | low | confirmed | **fixed in client** (strict compare; wording now "slashable until T and until settle() is called") |
| DCO-4 | Docs claim client mitigations that do not exist (`from = verifier` lint, A11 rule, "uri displayed inert", "require two RPC endpoints") | low | downgraded: two sub-claims hold, two refuted as stated | **fixed in docs** (D13, T3, T13 and design section 10 mark the first two as recommended, not implemented; the other two reworded to what the client does) |
| DCO-5 | README "Does" list states guarantees the design and threat model make conditional | low | downgraded | **fixed in docs** (README) |
| DCO-6 | Stale text after `sweepEth` removal and renumbering (size target, "gas report", line references, entry-point count, `D1..D20`) | low | confirmed | **fixed in docs** for design sections 3 and 11 and the research line references (now symbol names). Also **fixed** in `src/` and `test/` comments (`D1..D22` header in `PopperRegistry.sol`; `test/mocks/adv/Misbehave.sol` now says 12 entry points and no longer claims a mutation kill rate) |
| DCO-7 | No anti-framing; origin-wide `localStorage` trust anchor | low | known-residual | **hardened in client** (a framed page no longer saves, reads saved settings or shows "saved by you"; red frame warning). **Residual:** path gateways share `localStorage` across CIDs; mitigated only by README host advice (subdomain gateway or own origin), and a meta tag cannot carry `frame-ancestors` |
| DCO-8 | Review ids used as authority but never defined in the repo | low | **refuted** (ids sit next to self-contained rationale) | **refuted**; this document defines the review-2 ids |

### Critic round (not put through a skeptic; all rated low by the critic)

| ID | Observation | Status |
|---|---|---|
| CG-1 | The copy-cat tests and six doc or NatSpec sites assert "copied proof worthless" and omit the pre-commit variant, so C1 passed every test | **fixed in docs** (every doc site in this branch). The test-oracle change belongs to the C1 test work (other branch); the `src/` NatSpec site is the contract owner's |
| GAP-1 | No lens ran the registry against a real ERC-4626 (all vaults are mocks) | **open**: no repo test. The critic's own probe (OpenZeppelin ERC-4626 with offsets 0 and 6, built with `cancun`, 4000 fuzz runs) found no bug. Real-vault gas is a deployment-checklist item |
| GAP-2 | Chain-semantics assumptions were never exercised (all lenses assumed mainnet-like EVM) | **fixed in docs**: [deployment-checklist.md](deployment-checklist.md). The checks themselves still have to be performed per target chain |
| GAP-3 | Surfaces no lens covered (client tools, e2e, `SeedLocal`, hunt-panel advice) | **open** |
| X-1 | Cross-lens: spike-harvest x public commit window; `harvestYield` is not gated by `isChallenged` | **fixed in docs** (D21, T8). **Pinned residual** |
| X-2 | The C1 fix must be re-run through the verifiers, client commit mirror, generated ABI and codehash pins | **open at merge**: check the client commit helper, the generated ABI, the pinned registry codehash and the tests against the merged contract |
| PROC-1 | The assigned worktree started at the scaffold commit, not the integration tip | **process note**: this branch was fast-forwarded to `ad4e3ef` before any edit; see `NOTES.md` |

### What the critic round tried and found clean

- Re-read three verdicts that looked suspicious (the ACC-1 downgrade, the V2 known-residual, the C1 high) by reading the
  code, and agreed with each; no objection to the other downgrades (DCO-5, DCO-3, C4, C3, I-4, I-5, V6).
- Mutation sweep over challenge, state-machine and bounds lines: 72 mutants, 69 killed by the unit and fuzz suites, 3
  survivors (one reachable only with a lying vault, one equivalent because deployed code cannot start with `0xEF`, one
  no-op).
- Supply chain: vendored `forge-std` identical to upstream `v1.12.0`; OpenZeppelin `5.6.1` identical to the npm tarball
  and to the lockfile integrity value.
- Invariant harness is not vacuous (deterministic campaigns assert that each named behaviour is reached).
- Role aliasing (hunter equals claimant, `FEE_SINK` as a participant, vault or verifier equal to the registry).

## What changed in the docs because of it

New decision **D23** (the proof is blinded inside the commitment) and deviation **V15** in the design; threat-model rows
T1, T2, T3, T5, T7, T8, T9, T10, T12, T13 rewritten; open owner decision **Q12** (skim constants); this table; a new
[deployment checklist](deployment-checklist.md). Open owner decisions are listed in design section 12.
