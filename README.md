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

## Start here

- [Documents by role](docs/README.md): pick the line that sounds like you.
- [Claimant quickstart](docs/guides/claimant-quickstart.md) and [hunter quickstart](docs/guides/hunter-quickstart.md).
- [Integration guide](docs/guides/integration.md), the [SDK](sdk/README.md), the [examples](examples/README.md) and the [JSON Schemas](docs/schemas/README.md).
- [Tool map](tools/README.md), [testnet readiness](docs/guides/testnet-readiness.md) and [release readiness](docs/guides/release-readiness.md).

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
| `script/DeployExtensions.s.sol`, `script/DeployTestVault.s.sol` | deploy extension contracts; deploy a worthless test token and vault (31337 and 84532 only) |
| `tools/verify-deployment.mjs` | reproducible deployment and immutability verifier (exact bytecode, zero proxy slots, opcode scan, constants) |
| `tools/watch-bonds.mjs` | zero-dependency read-only Hunter Watcher CLI (SPEC §7.3: streams bond events, in follow mode watches bonds already unbonding at startup, A10 payouts, A11 `UNBONDING_SOON`, reorg and omitted-data alerts, 2-RPC checks) |
| `tools/popper-cli.mjs` | non-custodial CLI: validates inputs, reads bond state, prints `cast` commands for claimant (create, topup, harvest, skim, unbond, settle, withdraw, sweep) and hunter (commit, reveal, resolve) flows; never signs or sends |
| `tools/popper-claim.mjs` | encodes `claimParams` and proofs, raw signing digests and release manifest roots; never signs or sends |
| `tools/popper-cert.mjs` | exports and verifies portable bond certificates (chain state of one bond at one block) |
| `tools/popper-tx.mjs` | tracks a transaction (exit code 0 only when it succeeded and is final), or exports an unsigned one (and a Safe batch) |
| `tools/popper-pools.mjs` | reads `HuntPool`, `CoUnderwritingPool` and `PopperTrustGate` state and prints `cast` commands; does not verify their bytecode |
| `tools/solvency-witness.mjs` | checks the registry's share or ETH ledger and builds a solvency proof on a shortfall |
| `tools/target-probe.mjs` | read-only measurements on a target chain for the deployment checklist |
| `tools/rehearse-local.mjs` | runs the runbook flow on a throwaway local anvil; not testnet evidence |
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
node --test tools/*.test.mjs                   # operator tool tests (forge build both profiles first; some start anvil)
(cd client && CI_REQUIRE_BUILD=1 node --test test/*.test.js)  # client unit & contract-drift tests, zero dependencies
```

## Operator tools

All take `--help`. None signs or sends to a real network; the printed commands are
yours to review and run. A surviving bond is "not falsified so far", never "true".

```bash
node tools/popper-claim.mjs claim canary --generate-secret canary.json      # secret goes only to a new 0600 file
node tools/popper-cert.mjs export <bondId> --registry 0x.. --rpc "$RPC_URL" --out bond.json
node tools/popper-cert.mjs verify bond.json --registry 0x.. --block-hash 0x..   # offline; both values from outside the file
node tools/popper-tx.mjs status <txHash> --rpc "$RPC_URL" --registry 0x.. --chain <id>
node tools/popper-pools.mjs gate check --gate 0x.. --registry 0x.. --bond <id> --rpc "$RPC_URL"
node tools/solvency-witness.mjs --rpc "$RPC_URL" --registry 0x.. --vault 0x.. --from-block <deployBlock>
node tools/target-probe.mjs --rpc "$RPC_URL" --rpc2 "$RPC_URL_2" --chain 84532
node tools/rehearse-local.mjs --out "$(mktemp -d)"                            # local anvil only
```

Behaviour worth knowing:

- Error texts of an RPC endpoint are shown with `[URL hidden]` where they quote its URL (path, query, a key-like
  host label) or any other URL; the other words stay, also names of networks that the URL holds too. This finds plain and
  percent-encoded text, not other encodings, and a key piece of fewer than 8 characters only when it stands alone and mixes
  letters and digits. Where a host is shown, such a label reads `[hidden]`; the last two labels are always shown.
- `popper-cli`, `popper-pools`, `popper-claim`, `popper-cert` and `popper-tx` never repeat an argument they do not know: it
  may be a pasted secret. For an unknown flag the first four give the position, and the name if it is short.
- The same five tools and `solvency-witness` can be piped into a reader that stops early (`... | head -1`): the rest of the
  output is dropped and the exit code stays the one of the work.
- `popper-cli hunter commit --rpc` checks the proof locally and refuses one that cannot falsify (`--force` overrides).
  With `--rpc`, `claimant create` and `hunter commit` also refuse `claimParams` for which the verifier's `validateClaim`
  returns false (`--force` overrides). Offline, or if the call cannot be read, this is only a warning.
- `popper-cli claimant create --rpc` refuses a verifier without code or with EIP-7702 delegated code, because `createBond`
  reverts on both (`--force` overrides). It names the known verifier, or warns with the code hash of an unknown one. A
  delegated vault is only a warning: the registry accepts it. `popper-claim claim --rpc --verifier` applies the same verifier
  check without an override, and with `--rpc2` a second endpoint must give the same answers at the same block.
- `popper-cli hunter reveal` and `popper-tx export revealAndFalsify` need `--rpc` (refuses a commit that is not revealable)
  or an explicit `--offline`. From `--backup`, `hunter reveal` prints a command that reads the file with `jq`. Printed sends
  carry `--chain <id>` when the id is known.
- With `--rpc2` a disagreement is an error, except about the token data and the live value of a bond: contracts that its
  creator chose answer those and could else block every commit and reveal. `popper-cli` and `popper-tx` then go on, warn that
  the two endpoints differ, and list the parts under `disputed` in `--json`.
- A commit mined at or after `unbondReadyAt` does not hold `settle()` back. With `--rpc`, `hunter commit` warns before the
  deposit is spent, and both reveal paths warn when `settle()` can land first or less than 10 minutes are left: a reveal that
  lands too late reverts and has still published the proof. At the deadline, by the later of the newest block and your own
  clock, a reveal is refused (`--force` overrides).
- `popper-tx status` exits 0 only when the transaction succeeded and has the wanted confirmations, 3 while it is not final
  (pending, not found, reorged, too few confirmations, or not confirmed by both endpoints), 4 when it is final and failed, 1
  on a runtime error, a disagreement, a wrong chain or a Safe transaction whose effect no event shows (always so for a
  `skimYield` without a fee), 2 on a usage error, also for `--confirmations` above 256. `ok` in `--json` is true only with 0.
- `popper-cert verify --json` always prints one JSON object. `INVALID` means that the input was read and is not a valid
  certificate (also when it is not JSON), `ERROR` that there is no verdict (unreadable file, RPC failure, usage error).
- In follow mode, `watch-bonds` also watches bonds that were already unbonding at startup (newest 5000; the `seed` record
  gives the count) and alerts when they enter the warning window. It reports `BLOCK_DATA_OMITTED`, reorg and capping alerts.
  A node can answer "no logs" for a block it does not have yet, so every poll reads the newest 16 blocks again. `--once`
  does not: end it 16 blocks below the head (`--to-block`) when the newest ones matter.
  With `--rpc2` it shows nothing until both endpoints gave the same answer. When they differ (two honest ones can, for a
  moment, near the head) it prints `ENDPOINTS_DIFFER` and asks both again, at most 5 times and 60 seconds until a poll is
  confirmed by both, then exits 1 with `DISAGREEMENT`. A different chain id, registry code or protocol constant, a chain
  split more than 16 blocks deep, and any difference with `--once` exit 1 at once.
  A `heartbeat` means that the whole poll was read within 60 seconds and confirmed, except `BondMetadata` of a block
  reported as `BLOCK_DATA_OMITTED`. A slower poll goes on, but prints `POLL_SLOW` every 60 seconds and no heartbeat; an
  endpoint that only fails prints an `error` per poll and no heartbeat. So an event is printed at most 60 s + `--poll-ms`
  (12 s) + 60 s after both endpoints have its block, or one of these records, a `HEAD_BEHIND` alert or the exit says that
  something is wrong. The runbook has a restart loop and a staleness check.
- `popper-keeper` retries transient RPC failures after one good scan; watch for repeated `error` records. It still exits 1
  on endpoint disagreement, a chain id mismatch, other HTTP 4xx and oversized replies.
- `popper-pools hunt commit` and `hunt reveal` follow the same rules as `popper-cli`: a local proof check with `--rpc`, and a
  reveal only with `--rpc` or an explicit `--offline`, from a backup that is a regular file (no pipe, no `/dev/stdin`, no
  link that leads to one). With `--rpc`, `hunt commit` also warns before the deposit is spent when `settle()` can land first.
- `popper-pools` refuses a `--to` that would revert or lose the payout (pool, registry, vault, token, commit escrow, burn
  address; `--force` overrides). It does not verify the bytecode at `--pool` or `--gate`: take those addresses only from a
  source you trust.
- `popper-pools underwrite launch --rpc` refuses a verifier without code or with EIP-7702 delegated code (`--force` overrides).
- `popper-pools underwrite launch` needs `--min-underwritten <n>`: the launch reverts if less is underwritten when it is
  mined. `0` accepts any amount and lets a dust deposit take the whole premium. `popper-pools underwrite withdraw` takes
  an underwriter's own stake back, only before the launch.
- `popper-pools gate check` with a minimum principal, live value or survival needs `--required-vault`; the gate fails
  such a policy otherwise.
- `deploy-plan` also prints `unset DEPLOY_SALT` and `export ALLOW_CONTRACT_SINK=0` when the config does not set them, see
  [deploy/README.md](deploy/README.md).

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
forge script script/Deploy.s.sol --rpc-url "$RPC_URL" --account <keystore> --broadcast --slow   # real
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
