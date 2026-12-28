#!/usr/bin/env node
// build-unsigned-tx.mjs - SDK example: the unsigned transaction and the Safe Transaction Builder batch for one bond action.
// No network, no keys: it prints JSON for you to review and sign elsewhere. Exit codes: 0 = ok, 1 = invalid input, 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { format, txExport } from '../sdk/index.mjs';

// The one-argument calls. A reveal is left out on purpose: use tools/popper-cli.mjs hunter reveal --backup.
const ACTIONS = ['settle', 'skimYield', 'harvestYield', 'initiateUnbond'];
export const USAGE = [
  `usage: node examples/build-unsigned-tx.mjs --action <${ACTIONS.join('|')}> --bond <id> --registry <0x...> --chain <id>`,
  '  Prints {transaction, safeBatch}. Nothing is checked on chain, signed or sent. harvestYield and initiateUnbond are claimant only,',
  '  and initiateUnbond cannot be undone. Save .safeBatch to a file to load it in the Safe Transaction Builder.',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');
class UsageError extends Error {}

function options(argv) {
  const names = { action: 'string', bond: 'string', registry: 'string', chain: 'string', help: 'boolean' };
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

export function main(argv, io = {}) {
  const out = io.writeOut || ((l) => process.stdout.write(l + '\n'));
  const err = io.writeErr || ((l) => process.stderr.write(l + '\n'));
  try {
    const o = options(argv);
    if (o.help) return out(USAGE), 0;
    if (!ACTIONS.includes(o.action) || !o.bond || !o.registry || !o.chain) throw new UsageError('need --action, --bond, --registry and --chain (see --help)');
    const transaction = txExport.buildUnsignedTx({ action: o.action, chainId: o.chain, registry: o.registry, params: { bondId: o.bond } });
    const safeBatch = txExport.buildSafeBatch([transaction]);
    out(JSON.stringify({ transaction, safeBatch }, null, 2));
    err('Unsigned. Nothing was sent. Check the chain, target and data before you sign.');
    return 0;
  } catch (e) {
    err('Error: ' + format.sanitizeLine(String(e?.message || 'failed'), 300));
    return e instanceof UsageError ? 2 : 1;
  }
}

// Real paths, so a symlinked start still runs: the check in tools/lib/is-main.mjs, inline because examples import only the SDK.
const real = (p) => { try { return realpathSync(p); } catch { return null; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
