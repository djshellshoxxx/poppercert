#!/usr/bin/env node
// read-hunt-pool.mjs - SDK example: read one HuntPool through two RPC endpoints, print its phase and the next actions.
// Read-only, never builds a reveal. The pool is a separate unaudited contract outside the frozen registry.
// Exit codes: 0 = read and cross-checked, 1 = not checked or runtime error, 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { address, extRead, format, registry, rpc, sources } from '../sdk/index.mjs';

export const USAGE = [
  'usage: node examples/read-hunt-pool.mjs --rpc <url> --rpc2 <url> --registry <0x...> --pool <0x...>',
  '         [--from <0x...> [--nonce <0x... commit nonce>]] [--chain <id>]',
  '  Both endpoints must be on different hosts. https only, plain http for localhost / 127.0.0.1.',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');
class UsageError extends Error {}

function options(argv) {
  const names = { rpc: 'string', rpc2: 'string', registry: 'string', pool: 'string', from: 'string', nonce: 'string', chain: 'string', help: 'boolean' };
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
const usable = (a) => address.parseAddress(a).ok && !/^0x0{40}$/i.test(a.trim());
const stamp = (t) => (t === 0n ? 'none' : format.formatTimestamp(t));

export async function main(argv, io = {}) {
  const out = io.writeOut || ((l) => process.stdout.write(l + '\n'));
  const err = io.writeErr || ((l) => process.stderr.write(l + '\n'));
  const mkClient = io.mkClient || ((u) => new rpc.RpcClient(u));
  try {
    const o = options(argv);
    if (o.help) return out(USAGE), 0;
    if (!o.rpc || !o.rpc2 || !usable(o.registry ?? '') || !usable(o.pool ?? '')) throw new UsageError('need --rpc, --rpc2, a valid --registry and --pool (see --help)');
    if (o.from !== undefined && !usable(o.from)) throw new UsageError('--from must be a valid address');
    if (o.nonce !== undefined && (o.from === undefined || !/^0x[0-9a-fA-F]{64}$/.test(o.nonce))) throw new UsageError('--nonce needs --from and is 32 bytes of hex');
    if (o.chain !== undefined && !/^[1-9][0-9]{0,18}$/.test(o.chain)) throw new UsageError('--chain must be a positive integer');
    try { [o.rpc, o.rpc2].forEach((u) => rpc.validateRpcUrl(u)); } catch (e) { throw new UsageError(e.message); }
    if (sources.hostKey(o.rpc) === sources.hostKey(o.rpc2)) throw new UsageError('--rpc2 shares a host with --rpc: that is one source, not two');

    const src = new sources.Sources([o.rpc, o.rpc2].map((u) => new registry.RegistryReader(mkClient(u), address.parseAddress(o.registry).address)));
    const info = await src.connect();
    if (o.chain !== undefined && info.chainId !== BigInt(o.chain)) throw new Error('the endpoints are on another chain than --chain');
    const m = await extRead.readHuntPool(src, o.pool, { account: o.from ?? null, nonce: o.nonce ?? null });
    if (src.agreement.level !== 'ok') throw new Error('not checked: ' + src.agreement.text);
    if (!m.agreement.crossChecked || m.unknown.length) throw new Error('not checked: parts of the pool could not be read from both endpoints');
    if (m.phase.phase === 'INCONSISTENT' || m.phase.phase === 'UNKNOWN') throw new Error(`the pool contradicts itself or the registry, or could not be read: ${m.phase.reason}`);

    out(`hunt pool ${m.address} at block ${m.block} (chain ${info.chainId}), agreed by 2 endpoints`);
    // The general text for HOLD says a commit may still be revealed, which is not so when the verifier code changed: give the reason.
    out(`phase: ${m.phase.phase} - ${m.phase.phase === 'HOLD' ? `no new pledges or commits: ${m.phase.reason}` : extRead.HUNT_PHASES[m.phase.phase]}`);
    out(`bond ${m.BOND_ID}, bounty token ${m.known.token}`);
    out(`total pledged: ${m.totalPledged} (token base units)`);
    if (m.account) out(`your pledge: ${m.pledged} (token base units)`);
    out(`deadline: ${stamp(m.DEADLINE)}, pledges held until: ${stamp(m.holdUntil)}`);
    out('next actions, as of that block:');
    for (const a of m.actions) out(`  ${a.allowed === true ? 'yes ' : a.allowed === false ? 'no  ' : '?   '} ${a.action} (${a.who})${a.reason ? `: ${a.reason}` : ''}`);
    if (m.actions.some((a) => a.action === 'hunt.reveal' && a.allowed === true)) out(`reveal with: ${extRead.HUNT_REVEAL_COMMAND}`);
    out('unsigned data for the others: node tools/popper-ext-tx.mjs export <action> (never a reveal)');
    for (const line of [...m.warnings, ...m.limits]) out(`note: ${line}`);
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
