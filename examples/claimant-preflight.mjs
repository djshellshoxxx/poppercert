#!/usr/bin/env node
// claimant-preflight.mjs - SDK example: before you approve anything, what would createBond refuse today? Reads through two
// RPC endpoints with the same gatherer as the browser page, then prints blockers, warnings and a suggested minimum share
// amount. Read-only. Exit codes: 0 = no blocker found, 1 = blockers, not checked or runtime error, 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { address, createTx, format, preflight, registry, rpc, sources } from '../sdk/index.mjs';

// option name -> field of the createBond input
const FIELDS = { vault: 'vault', verifier: 'verifier', 'claim-params': 'claimParams', 'spec-hash': 'specHash', 'metadata-ref': 'metadataRef',
  'unbonding-days': 'unbondingDays', 'tranche-bps': 'trancheBps', 'commit-deposit-wei': 'commitDepositWei', assets: 'assets', 'min-shares': 'minSharesOut' };
const NEEDED = ['rpc', 'rpc2', 'registry', 'from', 'vault', 'verifier', 'spec-hash', 'unbonding-days', 'commit-deposit-wei', 'assets'];
export const USAGE = [
  'usage: node examples/claimant-preflight.mjs --rpc <url> --rpc2 <url> --registry <0x...> --from <0x...> --vault <0x...> --verifier <0x...>',
  '  --spec-hash <0x..32 bytes> --unbonding-days <n> --commit-deposit-wei <n> --assets <raw units>',
  '  [--claim-params <0x...>] [--metadata-ref <text>] [--tranche-bps <n>] [--min-shares <n>]',
  '  Both endpoints must be on different hosts. No blocker is not a promise that the transaction succeeds.',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');
class UsageError extends Error {}

function options(argv) {
  const names = [...new Set([...NEEDED, ...Object.keys(FIELDS)])];
  let parsed;
  try {
    parsed = parseArgs({ args: argv, strict: true, tokens: true, options: Object.fromEntries([...names.map((n) => [n, { type: 'string' }]), ['help', { type: 'boolean' }]]) });
  } catch (_) {
    throw new UsageError('unknown option or bad arguments (see --help)');
  }
  const seen = parsed.tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  return parsed.values;
}

export async function main(argv, io = {}) {
  const out = io.writeOut || ((l) => process.stdout.write(l + '\n'));
  const err = io.writeErr || ((l) => process.stderr.write(l + '\n'));
  const mkClient = io.mkClient || ((u) => new rpc.RpcClient(u));
  try {
    const o = options(argv);
    if (o.help) return out(USAGE), 0;
    if (NEEDED.some((n) => !o[n])) throw new UsageError(`need ${NEEDED.map((n) => '--' + n).join(', ')} (see --help)`);
    if (sources.hostKey(o.rpc) === sources.hostKey(o.rpc2)) throw new UsageError('--rpc2 shares a host with --rpc: that is one source, not two');
    for (const n of ['registry', 'from']) {
      const a = address.parseAddress(o[n]);
      if (!a.ok || BigInt(a.address) === 0n) throw new UsageError(`--${n} must be a non-zero address with a correct checksum`);
    }

    const reader = new sources.Sources([o.rpc, o.rpc2].map((u) => new registry.RegistryReader(mkClient(u), o.registry)));
    const info = await reader.connect();
    const checked = () => {
      if (reader.agreement.level !== 'ok') throw new Error('not checked: ' + reader.agreement.text);
    };
    checked();
    if (!info.registryCode?.size) throw new Error('there is no contract at --registry');
    const input = Object.fromEntries(Object.entries(FIELDS).map(([flag, field]) => [field, o[flag] ?? '']));
    const r = await createTx.prepareCreate({ reader, info, registry: o.registry, from: o.from, input });
    checked();

    out(`preflight at block ${r.block.number} (chain ${info.chainId}), ${r.endpoints} endpoints`);
    for (const b of r.blockers) out(`BLOCKER ${b.code}: ${format.sanitizeLine(b.message, 400)}`);
    for (const w of r.warnings) out(`warning ${w.code}: ${format.sanitizeLine(w.message, 400)}`);
    out(`suggested minimum share amount (--min-shares): ${r.suggestedMinShares ?? 'none, the vault preview gave nothing to go on'}`);
    out(r.blockers.length === 0 ? 'no blocker found. ' + preflight.ADVISORY : `${r.blockers.length} blocker(s): do not approve or send anything yet`);
    return r.blockers.length === 0 ? 0 : 1;
  } catch (e) {
    err('Error: ' + format.sanitizeLine(String(e?.message || 'failed'), 300));
    return e instanceof UsageError || e?.kind === 'input' ? 2 : 1;
  }
}

// Real paths, so a symlinked start still runs: the check in tools/lib/is-main.mjs, inline because examples import only the SDK.
const real = (p) => { try { return realpathSync(p); } catch { return null; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
