# Deployment config

`tools/deploy-plan.mjs` reads a config and prints the environment and forge commands for `script/Deploy.s.sol`. It is plan-only: it makes no network calls, reads no keys and sends no transactions. Run the printed commands yourself after the readiness steps in `docs/base-sepolia-runbook.md` are complete.

```bash
node tools/deploy-plan.mjs --config deploy/base-sepolia.example.json   # fails until placeholders are replaced
node tools/deploy-plan.mjs --config <your-config.json> [--json]
```

The plan also prints what must **not** be set: `unset DEPLOY_SALT` when the config has no `deploySalt`, and
`export ALLOW_CONTRACT_SINK=0` when `allowContractSink` is false (JSON output: `unsetEnv` and `neutralEnv`). The same
`unset` line clears the build settings forge takes from the environment (the `FOUNDRY_*` and `DAPP_*` overrides such as
`FOUNDRY_EVM_VERSION` or `FOUNDRY_OPTIMIZER_RUNS`), and both forge commands start with `FOUNDRY_PROFILE=default`, so that
what you deploy is the build `tools/build-manifest.mjs --check` compared. Foundry also loads a project `.env` file and
`~/.foundry/foundry.toml`, and reads the override names in lower case too. None of that is cleared: a `DEPLOY_SALT` or a
build setting there survives the `unset`, so check the "deploy mode" line of the dry run and look at both files.

`tools/deploy-plan-extensions.mjs` prints the same `unset` line for every target, next to the names its script reads, and
pins the profile on each command (`extensions`, or `default` for the test vault). The same limits apply: a project `.env`
file, `~/.foundry/foundry.toml` and the lower-case spellings of the names are not cleared.

For the `extensions` and `hunt-pool` targets the plan also prints a `node tools/verify-extension.mjs --strict` command
with `--deploy-tx` for each instance, and says where each shell variable in it comes from. The test vault has no verify
kind. Each planner refuses an `rpcEnvVar` name that its script, forge or its printed commands already use, such as
`FOUNDRY_OUT` or `REGISTRY` (and `FEE_SINK` for the registry plan).

In CREATE2 mode a verifier already at its address is reused: the log says `reusing existing <Name> <address>` and the
contract is not in `run-latest.json`. A registry already at its address stops the run.

Config keys: `name`, `chainId`, `feeSink` (EIP-55 address, nonzero), `minCommitDeposit` and `maxCommitDeposit` (decimal wei strings, `0 < min <= max <= 2^96-1`), `allowContractSink` (boolean), `rpcEnvVar` (name of the env var holding the RPC URL, never the URL itself), optional `deploySalt` (bytes32; presence selects CREATE2). Unknown keys are rejected.

- Base chains (8453, 84532) must use the Q1 bounds: `5000000000000000` and `1000000000000000000`.
- A `--broadcast` command is printed only for testnet chain IDs on the allowlist (currently Base Sepolia, 84532). Other chains print `BLOCKED: pre-mainnet gates (docs/audit-prep.md section 7)`.
- Do not commit a real `feeSink` or RPC URL. Keep real configs outside the repository.

Exit codes: 0 valid, 1 invalid config, 2 usage error.
