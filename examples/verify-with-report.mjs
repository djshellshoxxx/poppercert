#!/usr/bin/env node
// verify-with-report.mjs - SDK example: a certificate file and a block hash you trust, turned into the four-part report
// (authenticity, state at that block, state now, truth of the claim), with an optional check of the registry's code.
// No network. Exit codes: 0 = proven and nothing supplied speaks against it, 1 = anything else, 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { address, bytes, certificate, certReport, codeCheck, format } from '../sdk/index.mjs';

export const USAGE = [
  'usage: node examples/verify-with-report.mjs --cert <file> --trusted-block-hash <0x..32 bytes> --registry <0x...> [--chain <id>] [--registry-code <file>]',
  '  Get the block hash and registry address from somewhere other than whoever sent you the file.',
  '  --registry-code is one line of 0x hex, as `cast code <registry> --block <n>` prints it. No network is used.',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');
class UsageError extends Error {}

function options(argv) {
  const names = { cert: 'string', 'trusted-block-hash': 'string', registry: 'string', chain: 'string', 'registry-code': 'string', help: 'boolean' };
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

/** One message for every file problem, so neither the path nor the contents are echoed. */
function readCapped(path, max, what) {
  try {
    const st = statSync(path);
    if (st.isFile() && st.size <= max) return readFileSync(path, 'utf8');
  } catch (_) { /* fall through */ }
  throw new Error(`cannot read the ${what} file, or it is too large`);
}

export function main(argv, io = {}) {
  const out = io.writeOut || ((l) => process.stdout.write(l + '\n'));
  const err = io.writeErr || ((l) => process.stderr.write(l + '\n'));
  try {
    const o = options(argv);
    if (o.help) return out(USAGE), 0;
    const hash = String(o['trusted-block-hash'] ?? '').toLowerCase();
    const reg = address.parseAddress(o.registry);
    if (!o.cert || !bytes.isHexN(hash, 32) || !reg.ok) throw new UsageError('need --cert, a 32 byte --trusted-block-hash and a valid --registry (see --help)');
    if (o.chain !== undefined && !/^[1-9][0-9]{0,18}$/.test(o.chain)) throw new UsageError('--chain must be a positive integer');
    const cert = certificate.parseCertificate(readCapped(o.cert, certificate.MAX_CERTIFICATE_CHARS, 'certificate'));
    const verdict = certReport.verifyForReport(cert, { trustedBlockHash: hash, expectedRegistry: reg.address, expectedChainId: o.chain === undefined ? undefined : BigInt(o.chain) });
    let registryCodeCheck;
    if (o['registry-code'] !== undefined && verdict.status === certificate.STATUS.PROVEN) {
      const hex = readCapped(o['registry-code'], 100_000, 'registry code').replace(/\r?\n$/, '');
      if (!bytes.isHex(hex)) throw new Error('the registry code file must hold one line of 0x hex');
      const { status, code, immutables } = codeCheck.verifyRegistryCode(hex, verdict.proven.registry.codeHash);
      registryCodeCheck = { status, code, immutables };
    }
    const r = certReport.buildReport(verdict, { registryCodeCheck });
    const h = r.historicalState;
    out(`report: ${r.ok ? 'PROVEN chain state' : r.status}`);
    if (r.failure) out(`failed: ${r.failure.code}: ${r.failure.message}`);
    out(`1. authenticity: ${r.authenticity.status}${r.authenticity.block ? ` (block ${r.authenticity.block.number})` : ''}`);
    out(h.status !== 'AVAILABLE' ? '2. state at that block: not available' : `2. state at block ${h.blockNumber}${h.basis === 'proven' ? '' : ' (claimed, NOT proven)'}: bond #${h.bondId} ${h.bondState}, ${h.valueAtStake.assets} base units of asset ${address.toChecksumAddress(h.valueAtStake.asset)}`);
    out(`3. state now: ${r.currentState.status}. It may have been challenged, falsified or withdrawn since that block.`);
    out(`4. truth of the claim: never proven by a certificate. ${r.claim.statement}`);
    if (o['registry-code'] !== undefined) out(`registry code: ${{ MATCH: 'matches the local unaudited build', MISMATCH: 'MISMATCH', NOT_CHECKED: 'not looked at (certificate not proven)' }[r.registryCode.status]}`);
    for (const w of r.warnings) out(`warning: ${format.sanitizeLine(w, 300)}`);
    return r.ok ? 0 : 1;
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
