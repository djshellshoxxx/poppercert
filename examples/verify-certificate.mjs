#!/usr/bin/env node
// verify-certificate.mjs - SDK example: check a popper-certificate/v1 file offline against a block hash you trust.
// No network. Exit codes: 0 = PROVEN, 1 = anything else, 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { address, bytes, certificate, format } from '../sdk/index.mjs';

export const USAGE = [
  'usage: node examples/verify-certificate.mjs --cert <file> --trusted-block-hash <0x..32 bytes> [--registry <0x...>] [--chain <id>]',
  '  Get the block hash (and the registry address) from somewhere other than whoever sent you the file.',
  '  PROVEN needs both. It is about what the contract stored at one block, never about whether the claim is true.',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');
class UsageError extends Error {}

function options(argv) {
  const names = { cert: 'string', 'trusted-block-hash': 'string', registry: 'string', chain: 'string', help: 'boolean' };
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

function readCapped(path) {
  let st;
  try {
    st = statSync(path);
    if (st.isFile() && st.size <= certificate.MAX_CERTIFICATE_CHARS) return readFileSync(path, 'utf8');
  } catch (_) { /* fall through: one message, no path or contents echoed */ }
  throw new Error(st && st.isFile() && st.size > certificate.MAX_CERTIFICATE_CHARS ? 'the certificate file is too large' : 'cannot read the certificate file');
}

export function main(argv, io = {}) {
  const out = io.writeOut || ((l) => process.stdout.write(l + '\n'));
  const err = io.writeErr || ((l) => process.stderr.write(l + '\n'));
  try {
    const o = options(argv);
    if (o.help) return out(USAGE), 0;
    const hash = String(o['trusted-block-hash'] ?? '').toLowerCase();
    if (!o.cert || !bytes.isHexN(hash, 32)) throw new UsageError('need --cert and a 32 byte --trusted-block-hash (see --help)');
    const opts = { trustedBlockHash: hash };
    if (o.registry !== undefined) {
      const reg = address.parseAddress(o.registry);
      if (!reg.ok) throw new UsageError('--registry: ' + reg.error);
      opts.expectedRegistry = reg.address;
    }
    if (o.chain !== undefined) {
      if (!/^[1-9][0-9]{0,18}$/.test(o.chain)) throw new UsageError('--chain must be a positive integer');
      opts.expectedChainId = BigInt(o.chain);
    }
    const v = certificate.verifyCertificate(certificate.parseCertificate(readCapped(o.cert)), opts);
    out(`status: ${v.status}`);
    out(v.statement);
    if (v.failure) out(`failed: ${v.failure.code}: ${v.failure.message}`);
    const facts = v.proven || v.claimed;
    if (facts) {
      out(v.proven ? 'proven at that block:' : 'the file CLAIMS this, NOT proven:');
      out(`  bond ${facts.bondId} of registry ${address.toChecksumAddress(facts.registry.address)} at block ${facts.block.number}`);
      out(`  bond state: ${v.protocolState.state}`);
      out(`  claimant: ${address.toChecksumAddress(facts.bond.claimant)}`);
      out(`  survival capital-seconds: ${facts.survivalCapitalSeconds}`);
      if (v.protocolState.challengePending) out('  a commit is pending: its reveal deadline had not passed at that block');
      if (!v.protocolState.verifierCodeUnchanged) out('  verifier CODE CHANGED since creation: challenges are rejected, so the bond cannot be falsified');
      out('not proven by this file:');
      for (const u of v.unproven) out(`  - ${u.what}: ${u.why}`);
    }
    return v.status === certificate.STATUS.PROVEN ? 0 : 1;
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
