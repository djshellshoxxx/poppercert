# Popper: Standing Falsification Bonds

An immutable, zero-admin EVM registry. A **claimant** locks ERC-4626 vault shares behind a deterministic on-chain
verifier (`IFalsifier`). Anyone who can produce a proof the claim is false takes the bond, using a two-step
commit-reveal. The commitment binds the hunter's address and a salted digest of the proof, so a copied commitment is
useless and nobody can pre-commit to a proof they do not hold; it does not stop an ordering authority that can hold
back a reveal for the 10-minute maturity, and a state-only verifier is front-runnable by any mature commit (threat
model T5, T12). Bonds that survive earn yield (10% skimmed to a hardcoded `FEE_SINK`) and accrue *Survival
Capital-Seconds*. There is no owner, proxy, pause switch, allowlist, oracle, governance token or upgrade path.

> **Status: pre-audit, not deployed.** Reviews so far are AI-assisted (adversarial multi-agent review plus
> tests); they are not an independent audit and not a guarantee of security. Do not put real value in it before the
> release gates in [the design](docs/superpowers/specs/2026-12-16-popper-core-design.md) (section 11b) are met. A second
> adversarial review (also AI-assisted) is summarised in [docs/review-2.md](docs/review-2.md).

## Layout

| Path | What |
|---|---|
| `src/PopperRegistry.sol` | the singleton registry (the only stateful contract in v1 core) |
| `src/falsifiers/` | phase-1 verifiers: `CanaryPreimage`, `KeyCompromise`, `SignedRelease`, `OnChainInvariant` |
| `src/libraries/` | `SafeCalls` (gas-bounded strict STATICCALL), `StrictSig`, `MerkleLib` |
| `extensions/` | isolated second-order primitives (`PopperTrustGate`, `HuntPool`/`HuntCommitEscrow`, `CoUnderwritingPool`, `RegistrySolvencyFalsifier`), outside `src/` v1 bytecode |
| `test/` | unit, boundary, adversarial, fuzz, invariant, deploy, verifier gas benchmark, and stress suites |
| `test-realvault/` | real OpenZeppelin 5.6.1 ERC-4626 compatibility suite (`FOUNDRY_PROFILE=realvault`, Cancun) |
| `test-extensions/` | unit, adversarial, fuzz, and stress suites for `extensions/` (`FOUNDRY_PROFILE=extensions`, Shanghai) |
| `script/Deploy.s.sol` | deploy with env-supplied operational values, dry-run first; `script/SeedLocal.s.sol` seeds a local anvil |
| `tools/verify-deployment.mjs` | reproducible deployment and immutability verifier (exact bytecode, zero proxy slots, opcode scan, constants) |
| `tools/watch-bonds.mjs` | zero-dependency read-only Hunter Watcher CLI (SPEC §7.3: streams bond events, A10 payouts, A11 `UNBONDING_SOON`, 2-RPC checks) |
| `tools/popper-cli.mjs` | non-custodial CLI: validates inputs, reads bond state, prints `cast` commands for claimant (create, topup, harvest, skim, unbond, settle, withdraw, sweep) and hunter (commit, reveal, resolve) flows; never signs or sends |
| `tools/popper-keeper.mjs` | read-only keeper scanner: lists due `settle`, `skimYield`, `harvestYield`, `resolveCommit`, `sweepFees` and pull withdrawals with ready-to-run `cast` commands (`--json` for NDJSON) |
| `tools/deploy-plan.mjs` | plan-only deploy config validator: prints env, dry-run `forge script` and verify steps; `--broadcast` command only for allow-listed testnets |
| `client/` | static, zero-backend, read-only browser client (no build step, no third-party code; deployed to GitHub Pages via `.github/workflows/pages.yml`) |
| `docs/SPEC.md` | the original brief (cleaned; recovered remainder of section 7 and sections 8-9 appended) |
| `docs/superpowers/specs/` | the design: decisions D1-D23, deviations V1-V15, normative accounting, release gates |
| `docs/research/` | paraphrased reading notes on the papers behind the hardest risks (no copies of the papers) |
| `docs/threat-model.md` | assets, adversaries, threats, mitigations, residual risk |
| `docs/review-2.md` | second adversarial review: lenses, findings, verdicts, status (AI-assisted, not an audit) |
| `docs/audit-prep.md` | audit-prep package: scope, bytecode sizes, coverage, gas benchmarks, Slither triage, diagrams |
| `docs/deployment-checklist.md` | per-chain checks the tests do not cover, to run before a deployment |
| `docs/base-sepolia-runbook.md` | Base Sepolia readiness record, manual execution gates and authorized testnet rehearsal |
| `NOTES.md` | working notes and pitfalls |

## Build and test

Foundry (pinned in CI to v1.5.1), Solidity 0.8.28, `evm_version = shanghai`.

```bash
npm ci --ignore-scripts --no-audit --no-fund   # OpenZeppelin 5.6.1 (interfaces, SafeERC20, Math, ReentrancyGuard, Create2)
forge build --sizes                            # PopperRegistry must stay under 24,576 bytes
forge test                                     # default profile (unit, adversarial, fuzz, invariant, deploy, stress, benchmarks)
FOUNDRY_PROFILE=ci forge test                  # deep fuzz/invariant campaign (what CI runs on main and nightly)
FOUNDRY_PROFILE=realvault forge test           # real OpenZeppelin ERC-4626 compatibility suite (Cancun)
FOUNDRY_PROFILE=extensions forge test          # isolated primitives (PopperTrustGate, HuntPool, HuntCommitEscrow, CoUnderwritingPool, RegistrySolvencyFalsifier)
node --test tools/verify-deployment.test.mjs   # deployment/immutability verifier tests (uses local anvil)
node --test tools/watch-bonds.test.mjs         # Hunter Watcher CLI tests (uses local anvil)
node --test tools/popper-cli.e2e.test.mjs      # popper-cli live E2E: runs every printed cast command on a seeded local anvil registry
(cd client && CI_REQUIRE_BUILD=1 node --test test/*.test.js)  # client unit & contract-drift tests, zero dependencies
```

## Deploy (dry run first)

Follow the [readiness record](docs/base-sepolia-runbook.md#readiness-record) first. Signing and broadcast
require separate approval. For testnet, keep pins in an isolated client copy.

Every operational value is required and never defaulted; the fee sink and deposit bounds are **immutable forever**.

```bash
export FEE_SINK=0x...            # verify it twice
export MIN_COMMIT_DEPOSIT=...    # wei, per chain
export MAX_COMMIT_DEPOSIT=...    # wei, per chain
export EXPECTED_CHAIN_ID=...     # optional guard: reverts if RPC chain id mismatches
forge script script/Deploy.s.sol --rpc-url "$RPC_URL"                         # simulation only
forge script script/Deploy.s.sol --rpc-url "$RPC_URL" --account <keystore> --broadcast   # real
```

After `--broadcast`, verify the deployed bytecode, immutables, constants, zero proxy/delegation slots, and absence of
forbidden opcodes against your fresh local `forge build` across two independent RPC endpoints **before** pinning
anything:

```bash
REG=0x...                                  # the registry address the script printed
node tools/verify-deployment.mjs \
  --rpc "$RPC_URL" --rpc2 "$RPC_URL_2" \
  --registry "$REG" --chain "$EXPECTED_CHAIN_ID" \
  --fee-sink "$FEE_SINK" --min-deposit "$MIN_COMMIT_DEPOSIT" --max-deposit "$MAX_COMMIT_DEPOSIT" \
  --verifiers "CanaryPreimageFalsifier=${CANARY_VERIFIER},KeyCompromiseFalsifier=${KEY_VERIFIER},SignedReleaseFalsifier=${RELEASE_VERIFIER},OnChainInvariantFalsifier=${INVARIANT_VERIFIER}" \
  --strict --json
cast codehash "$REG" --rpc-url "$RPC_URL"   # must equal the printed registry codehash
```

The script's own self-check only re-reads the supplied inputs. Require strict exit 0 and complete the applicable
[per-chain checks](docs/deployment-checklist.md) before pinning the registry codehash, chain ID and address
with `client/tools/pin-registry.mjs`.

`DEPLOY_SALT` (optional) selects the standard CREATE2 factory by **presence**, not value (an explicit
`DEPLOY_SALT=0x0000000000000000000000000000000000000000000000000000000000000000` deploys via CREATE2; leaving
`DEPLOY_SALT` unset uses plain CREATE). The registry's CREATE2 address is reproducible across chains only for identical
`(FEE_SINK, MIN_COMMIT_DEPOSIT, MAX_COMMIT_DEPOSIT)`, because they are constructor arguments; only the four verifiers
(no constructor arguments) share an address across chains.

## What the protocol does and does not promise

- **Does:** guarantee that a valid proof against the immutable verifier takes the whole bond (less the 3% sink fee and a
  burn tranche of at most 15%) in a ledger-final way; that no participant or contract logic can block, steal or delay a
  valid falsification (inclusion still depends on the host chain and, on a rollup, its sequencer, and an ordering
  authority that sees a reveal can front-run it: threat model T11, T12; a state-only verifier is front-runnable by any
  mature commit: T5); that a hostile vault or verifier cannot block `settle()` (the ledger credit is always written) or
  brick the registry, although the credited shares' realisable value depends on the vault's share token, which can
  trap them (T2, T10); and that nobody holds an admin key.
- **Does not:** make a claim *true*, make a verifier *good*, make a vault *solvent*, or make a bond *deep enough*. A
  bond is a public, priced commitment. Claims whose proof only the claimant (or a key/preimage holder) can produce are
  **insider-provable**: slashing yourself costs about 3% plus the burn tranche, so those bonds measure commitment, not
  market-tested safety. An `OnChainInvariant` bond on a target the claimant controls or influences is insider-provable
  in practice too (threat model T1). The client labels each case. Read [the threat model](docs/threat-model.md) before relying on one.
