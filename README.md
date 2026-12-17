# poppercert: Popperian Market Certification

Immutable, zero-admin EVM core for **Standing Falsification Bonds**: a claimant locks ERC-4626 collateral behind a
deterministic on-chain verifier; anyone who proves the claim false takes the bond. No owner, no proxy, no pause, no
oracle. Product intent: [`docs/SPEC.md`](docs/SPEC.md). Decisions and deviations:
[`docs/superpowers/specs/2026-12-16-popper-core-design.md`](docs/superpowers/specs/2026-12-16-popper-core-design.md).
Review log: [`docs/SECURITY-REVIEW.md`](docs/SECURITY-REVIEW.md) (AI-assisted, **not an audit**).

## Layout

| Path | What |
|---|---|
| `src/PopperRegistry.sol` | Singleton registry (about 19.8 KB runtime) |
| `src/verifiers/` | Phase-1 verifiers: `CanaryPreimage`, `KeyCompromise`, `SignedRelease`, `OnChainInvariant` |
| `test/` | Unit, fuzz, adversarial, stateful invariant suites and hostile mocks |
| `client/` | Static zero-backend reader (vanilla ES modules, user-supplied RPC, CSP locked) |
| `script/DemoLocal.s.sol` | Local anvil demo deploy (uses open-mint mocks; never for real networks) |
| `scripts/` | `gen-tiers.sh` (verifier codehash table), `gen-client-fixture.sh` |

## Quick start

```bash
npm ci --ignore-scripts          # pins OpenZeppelin 5.6.1 by lockfile integrity
forge test                       # 105 tests incl. stateful invariants
npm run test:client              # client unit tests (node >= 20)
FOUNDRY_PROFILE=ci forge test    # deep fuzz/invariant campaign
```

Toolchain is pinned in `foundry.toml`: solc `0.8.28`, `evm_version = shanghai` (no transient storage or MCOPY, so the
same bytecode runs on any EVM L2).

## Try the client locally

```bash
anvil &
forge script script/DemoLocal.s.sol --rpc-url http://127.0.0.1:8545 --broadcast \
  --private-key 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80   # anvil dev key #0 only
python3 -m http.server -d client 8080       # then open http://localhost:8080, paste the RPC and registry address
```

Deep link a bond for a badge with `#/bond/<id>`. Verifiers whose runtime codehash is not in
`client/data/tiers.json` render a loud **UNAUDITED VERIFIER** warning.

## Not done / owner decisions

See design doc section 12 and `docs/SECURITY-REVIEW.md` section 5: `FEE_SINK` and chain choice, the truncated SPEC
section 7, counsel review, and an independent human audit before holding real value.

Licence: MIT. Third-party notices: `THIRD-PARTY-NOTICES`.
