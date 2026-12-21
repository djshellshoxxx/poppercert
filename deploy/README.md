# Deployment config

`tools/deploy-plan.mjs` reads a config and prints the environment and forge commands for `script/Deploy.s.sol`. It is plan-only: it makes no network calls, reads no keys and sends no transactions. Run the printed commands yourself after the readiness steps in `docs/base-sepolia-runbook.md` are complete.

```bash
node tools/deploy-plan.mjs --config deploy/base-sepolia.example.json   # fails until placeholders are replaced
node tools/deploy-plan.mjs --config <your-config.json> [--json]
```

Config keys: `name`, `chainId`, `feeSink` (EIP-55 address, nonzero), `minCommitDeposit` and `maxCommitDeposit` (decimal wei strings, `0 < min <= max <= 2^96-1`), `allowContractSink` (boolean), `rpcEnvVar` (name of the env var holding the RPC URL, never the URL itself), optional `deploySalt` (bytes32; presence selects CREATE2). Unknown keys are rejected.

- Base chains (8453, 84532) must use the Q1 bounds: `5000000000000000` and `1000000000000000000`.
- A `--broadcast` command is printed only for testnet chain IDs on the allowlist (currently Base Sepolia, 84532). Other chains print `BLOCKED: pre-mainnet gates (docs/audit-prep.md section 7)`.
- Do not commit a real `feeSink` or RPC URL. Keep real configs outside the repository.

Exit codes: 0 valid, 1 invalid config, 2 usage error.
