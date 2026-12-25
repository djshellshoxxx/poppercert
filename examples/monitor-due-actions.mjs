#!/usr/bin/env node
// monitor-due-actions.mjs - SDK example: one read-only scan of the registry that prints the actions due right now.
// The scan itself is tools/popper-keeper.mjs (imported, not rewritten). Exit codes: 0 = scan done, 1 = runtime or
// disagreement, 2 = usage. In no audit wave: needs an owner decision before real use. Licence: MIT.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { address, format, rpc, sources } from '../sdk/index.mjs';
import { formatHumanRecord, reportRecords, scanKeeper, validateConfig } from '../tools/popper-keeper.mjs';

export const USAGE = [
  'usage: node examples/monitor-due-actions.mjs --rpc <url> [--rpc2 <url>] --registry <0x...> [--chain <id>]',
  '  Scans once and exits. Without --rpc2 (a second host) nothing is cross-checked. For polling, accounts and commits',
  '  use tools/popper-keeper.mjs. Printed cast commands use a placeholder RPC and --account <keystore>.',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');
class UsageError extends Error {}

function options(argv) {
  const names = { rpc: 'string', rpc2: 'string', registry: 'string', chain: 'string', help: 'boolean' };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, strict: true, tokens: true, options: Object.fromEntries(Object.entries(names).map(([n, type]) => [n, { type }])) });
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
    if (!o.rpc || !address.parseAddress(o.registry).ok) throw new UsageError('need --rpc and a valid --registry (see --help)');
    if (o.chain !== undefined && !/^[1-9][0-9]{0,18}$/.test(o.chain)) throw new UsageError('--chain must be a positive integer');
    if (o.rpc2 !== undefined && !o.rpc2.trim()) throw new UsageError('--rpc2 is empty: leave it out for a single source');
    try { [o.rpc, ...(o.rpc2 === undefined ? [] : [o.rpc2])].forEach((u) => rpc.validateRpcUrl(u)); } catch (e) { throw new UsageError(e.message); }
    if (o.rpc2 !== undefined && sources.hostKey(o.rpc) === sources.hostKey(o.rpc2)) throw new UsageError('--rpc2 shares a host with --rpc: that is one source, not two');
    const cfg = validateConfig({ rpc: o.rpc, rpc2: o.rpc2, registry: o.registry, chain: o.chain, once: true });
    const report = await scanKeeper(cfg.rpcs.map((u) => mkClient(u)), cfg);
    out(cfg.rpcs.length === 2 ? 'cross-checked against 2 endpoints' : 'SINGLE SOURCE: not cross-checked');
    for (const record of reportRecords(report)) {
      // the keeper's text names a flag that this example does not take, so point at the keeper itself
      if (record.type === 'unsupported') out(`UNSUPPORTED ${record.feature}: commits are not scanned here, use tools/popper-keeper.mjs --commits-from-block <n>`);
      else out(formatHumanRecord(record));
    }
    return 0;
  } catch (e) {
    err('Error: ' + format.sanitizeLine(String(e?.message || 'failed'), 300));
    return e instanceof UsageError ? 2 : 1;
  }
}

// Real paths, so a symlinked start still runs: the check in tools/lib/is-main.mjs, inline because examples import only the SDK.
const real = (p) => { try { return realpathSync(p); } catch { return null; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
