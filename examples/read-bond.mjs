#!/usr/bin/env node
// read-bond.mjs - SDK example: read one bond through two RPC endpoints and show it only if they agree. Read-only.
// Exit codes: 0 = read and cross-checked, 1 = not checked or runtime error, 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { address, format, registry, rpc, sources } from '../sdk/index.mjs';

export const USAGE = [
  'usage: node examples/read-bond.mjs --rpc <url> --rpc2 <url> --registry <0x...> --bond <id> [--chain <id>]',
  '  Both endpoints must be on different hosts. https only, plain http for localhost / 127.0.0.1.',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');
const STATES = ['NONE', 'ACTIVE', 'UNBONDING', 'FALSIFIED', 'WITHDRAWN'];
class UsageError extends Error {}

function options(argv) {
  const names = { rpc: 'string', rpc2: 'string', registry: 'string', bond: 'string', chain: 'string', help: 'boolean' };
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
    const reg = address.parseAddress(o.registry);
    const id = format.parseBondId(o.bond);
    if (!o.rpc || !o.rpc2 || !reg.ok || id === null) throw new UsageError('need --rpc, --rpc2, a valid --registry and --bond (see --help)');
    if (o.chain !== undefined && !/^[1-9][0-9]{0,18}$/.test(o.chain)) throw new UsageError('--chain must be a positive integer');
    try { [o.rpc, o.rpc2].forEach((u) => rpc.validateRpcUrl(u)); } catch (e) { throw new UsageError(e.message); }
    if (sources.hostKey(o.rpc) === sources.hostKey(o.rpc2)) throw new UsageError('--rpc2 shares a host with --rpc: that is one source, not two');

    const src = new sources.Sources([o.rpc, o.rpc2].map((u) => new registry.RegistryReader(mkClient(u), reg.address)));
    const info = await src.connect();
    const checked = () => {
      if (src.agreement.level !== 'ok') throw new Error('not checked: ' + src.agreement.text);
    };
    checked();
    if (o.chain !== undefined && info.chainId !== BigInt(o.chain)) throw new Error('the endpoints are on another chain than --chain');
    if (!info.registryCode?.size) throw new Error('there is no contract at --registry');
    const [view] = await src.loadBonds([id]);
    checked();
    if (view.unchecked.length || view.errors.length) throw new Error('not checked: parts of the bond could not be read from both endpoints');
    const b = view.bond;
    if (!b || b.state === 0n) throw new Error('no such bond');

    const open = b.state === 1n || b.state === 2n;
    out(`bond ${id} at block ${src.block.number} (chain ${info.chainId}), agreed by 2 endpoints`);
    out(`state: ${STATES[Number(b.state)] ?? 'unknown'}${view.challenged && open ? ' (a challenge window is running)' : ''}`);
    out(`claimant: ${address.toChecksumAddress(b.claimant)}`);
    out(`vault: ${address.toChecksumAddress(b.vault)}`);
    out(`verifier: ${address.toChecksumAddress(b.verifier)}`);
    if (open && view.verifierCode?.hash !== b.verifierCodehash) out('verifier CODE CHANGED since creation: challenges are rejected, so the bond cannot be falsified');
    out(open ? `principal booked: ${b.principalAssets} (asset base units)` : 'nothing is locked any more: the bond is closed');
    out(`survival capital-seconds: ${view.scs} (asset base units x seconds)`);
    out(b.state === 3n ? 'this bond was falsified' : 'not falsified so far, which is never proof that its claim is true');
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
