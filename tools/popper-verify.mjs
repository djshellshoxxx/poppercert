#!/usr/bin/env node
// popper-verify.mjs - offline verification report for a popper-certificate file. No network, no RPC flags, no key, nothing is
// signed or sent. It wraps client/js/certificate.js (through cert-formats.js and cert-report.js) and never decides on its own.
//
//   inspect  checks that a file is consistent with itself and shows what it says. Nothing is anchored to a real chain.
//   report   the full popper-verification-report/v1 against a registry address and block hash the reader got elsewhere.
//
// Exit codes: 0 = ok (report: chain state proven; inspect: self-consistent), 1 = not proven, invalid or runtime error,
// 2 = CLI usage error. In no audit wave: needs an owner decision before real use. Licence: MIT.

import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CertificateError, MAX_CERTIFICATE_CHARS, parseCertificate } from '../client/js/certificate.js';
import { buildReport, errorVerdict, verifyForReport } from '../client/js/cert-report.js';
import { parseTiers } from '../client/js/tiers.js';
import { parseAddress, toChecksumAddress } from '../client/js/address.js';
import { isHexN } from '../client/js/bytes.js';
import { parseChainId } from '../client/js/config.js';
import { formatTimestamp, sanitizeLine } from '../client/js/format.js';

const MAX_TIERS_BYTES = 1_000_000;

export class UsageError extends Error {}

export const USAGE = [
  'popper-verify - offline verification report for a popper-certificate file.',
  '',
  'Usage:',
  '  node tools/popper-verify.mjs inspect <file | ->',
  '  node tools/popper-verify.mjs report <file | -> --registry <0x..> --block-hash <0x..> [--chain <id>] [--tiers <file>] [--json]',
  '',
  '  --registry <0x..>    address of the Popper registry you expect, from anywhere but the certificate',
  '  --block-hash <0x..>  block hash you trust, from anywhere but the certificate (own node, several explorers)',
  '  --chain <id>         chain id the file must declare (a certificate cannot prove its chain)',
  '  --tiers <file>       tiers.json used to label verifiers; whoever wrote it controls those labels',
  '  --json               the report as one JSON object (popper-verification-report/v1)',
  '',
  'Offline only. A proven report is about chain state at one block, never about the truth of the claim.',
  'Exit codes: 0 = ok, 1 = not proven, invalid or runtime error, 2 = usage error.',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');

/* ------------------------------------------------------------------ arguments */

const SPECS = {
  inspect: { value: [], bool: [] },
  report: { value: ['registry', 'block-hash', 'chain', 'tiers'], bool: ['json'] },
};

/** Strict parser: unknown, duplicate, empty or misplaced arguments are errors; no argument value ever reaches a message. */
export function parseArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };
  const command = argv[0];
  if (!Object.hasOwn(SPECS, command ?? '')) throw new UsageError('a command is required: inspect or report');
  const spec = SPECS[command];
  const flags = {};
  let file = null;
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-' || !token.startsWith('-')) {
      if (file !== null || token === '') throw new UsageError(`"${command}" takes exactly one certificate file (or - for stdin)`);
      file = token;
      continue;
    }
    const name = token.slice(2);
    if (!token.startsWith('--') || !(spec.value.includes(name) || spec.bool.includes(name))) {
      throw new UsageError(`unknown argument for "${command}" (see --help)`);
    }
    if (Object.hasOwn(flags, name)) throw new UsageError(`duplicate flag: --${name}`);
    if (spec.bool.includes(name)) {
      flags[name] = true;
      continue;
    }
    const v = (argv[++i] ?? '').trim();
    if (v === '' || v.startsWith('--')) throw new UsageError(`missing value for --${name}`);
    flags[name] = v;
  }
  if (file === null) throw new UsageError(`"${command}" needs a certificate file (or - for stdin)`);
  return { command, file, flags, help: false };
}

function reportOptions(flags) {
  for (const name of ['registry', 'block-hash']) if (flags[name] === undefined) throw new UsageError(`--${name} is required for "report"`);
  const address = parseAddress(flags.registry);
  if (!address.ok) throw new UsageError('--registry is not a valid address (checksum enforced if mixed-case)');
  if (!isHexN(flags['block-hash'], 32)) throw new UsageError('--block-hash must be 32 bytes of hex (0x + 64 hex characters)');
  let expectedChainId;
  if (flags.chain !== undefined) {
    expectedChainId = parseChainId(flags.chain);
    if (expectedChainId === null) throw new UsageError('--chain must be a positive chain id (decimal or 0x hex)');
  }
  return { expectedRegistry: address.address.toLowerCase(), trustedBlockHash: flags['block-hash'].toLowerCase(), expectedChainId };
}

/* ------------------------------------------------------------------ files */

/** Read a file or stdin ("-") as text, refusing to buffer more than `max` bytes. */
async function readBounded(path, max, stdin = process.stdin) {
  const chunks = [];
  let total = 0;
  for await (const chunk of path === '-' ? stdin : createReadStream(path)) {
    total += chunk.length;
    if (total > max) throw new CertificateError('SIZE', 'input is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** True if an object in this (already valid) JSON text names a key twice: JSON.parse would silently keep the last one. */
function hasDuplicateKeys(text) {
  const tokens = text.match(/"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\]:,]/g) ?? [];
  const open = [];
  return tokens.some((t, i) => {
    if (t === '{') open.push(new Set());
    else if (t === '[') open.push(null);
    else if (t === '}' || t === ']') open.pop();
    else if (t.startsWith('"') && tokens[i + 1] === ':') {
      const key = JSON.parse(t);
      const seen = open[open.length - 1];
      if (seen.has(key)) return true;
      seen.add(key);
    }
    return false;
  });
}

async function loadTiersFile(path, env) {
  const text = await env.readInput(path, MAX_TIERS_BYTES);
  const value = JSON.parse(text);
  if (hasDuplicateKeys(text)) throw new Error('duplicate keys');
  return parseTiers(value);
}

/** The verdict for the certificate file, or for why it could not be checked. */
async function verdictFor(path, options, env) {
  let text;
  try {
    text = await env.readInput(path, MAX_CERTIFICATE_CHARS);
  } catch (e) {
    if (e instanceof CertificateError) return errorVerdict(e.code, e.message);
    return errorVerdict('FILE', `cannot read the certificate (${sanitizeLine(String(e?.code ?? 'error'), 20)})`);
  }
  try {
    return verifyForReport(parseCertificate(text), options);
  } catch (e) {
    if (e instanceof CertificateError) return errorVerdict(e.code, e.message);
    return errorVerdict('INTERNAL', 'the certificate could not be processed');
  }
}

/* ------------------------------------------------------------------ human output */

const row = (k, x) => `   ${k.padEnd(18)} ${x}`;
const time = (t) => `${t} (${formatTimestamp(BigInt(t))})`;
const checksum = (a) => toChecksumAddress(a);

function authenticityLines(r) {
  if (r.failure !== null) return ['1. authenticity: NOT established. Nothing in this file should be relied on.'];
  const a = r.authenticity;
  const lines = [{
    PROVEN: '1. authenticity: the file is proven against the block hash and registry address you gave.',
    UNKNOWN_REGISTRY: '1. authenticity: NOT established. No expected registry address: any contract can store bond-shaped data.',
    UNANCHORED: '1. authenticity: NOT CHECKED. No trusted block hash: the file agrees with itself, which says nothing about any real chain.',
  }[r.status]];
  lines.push(
    row('certificate id', r.certificateId),
    row('block', `${a.block.number} ${a.block.hash}`),
    row('registry', `${checksum(a.registry.address)}, code hash ${a.registry.codeHash}`),
    row('chain id', `${r.chainBinding.chainId} (${r.chainBinding.status === 'MATCHED' ? 'as you expected' : 'declared by the file only'})`),
  );
  if (r.anchor.kind !== 'NONE') lines.push(row('block hash from', r.anchor.kind === 'READER_SUPPLIED' ? 'you (--block-hash)' : r.anchor.kind));
  return lines;
}

function historicalLines(r) {
  const h = r.historicalState;
  if (h.status !== 'AVAILABLE') return ['2. historical state: not available.'];
  const v = r.verifierIdentity;
  const stake = h.valueAtStake;
  const lines = [
    `2. historical state at block ${h.blockNumber}, ${time(h.blockTimestamp)}${h.basis === 'proven' ? '' : ' (as the file claims)'}:`,
    row('bond', `#${h.bondId} of ${h.bondCount}, ${h.bondState}${h.settleable ? ', can be settled' : ''}`),
    row('vault', `${checksum(h.vault.address)} (${h.vault.codeHash === null ? 'code hash not included in the file' : 'code hash ' + h.vault.codeHash})`),
    row('value at stake', `${stake.assets} base units of asset ${checksum(stake.asset)}`),
    row('', stake.note),
  ];
  if (stake.status === 'NOTHING_AT_STAKE') lines.push(row('principal at close', `${stake.principalAtClose} base units`));
  if (h.challengePending) {
    lines.push(row('challenge', v.liveCodeUnchanged
      ? `a commit was posted, last possible reveal ${time(h.challengeDeadline)}`
      : 'a commit was posted, but no reveal can succeed while the verifier code differs from the code at creation'));
  }
  if (h.bondState === 'UNBONDING') lines.push(row('unbonding ends', time(h.unbondReadyAt) + (h.settlementHeld ? `, held until ${time(h.holdUntil)}` : '')));
  lines.push(
    row('claimant', checksum(h.claimant)),
    row('spec hash', h.specHash),
    row('verifier', `${checksum(v.address)}, ${v.status}${v.name === null ? '' : ' ' + v.name}`),
    row('verifier code', `at creation ${v.creationCodeHash}, at this block ${v.liveCodeUnchanged ? 'unchanged' : 'CHANGED to ' + v.liveCodeHash}`),
  );
  const claim = h.decodedClaim;
  if (claim?.ok) for (const [k, x] of claim.rows) lines.push(row('claim: ' + k, sanitizeLine(x, 200)));
  else if (claim) lines.push(row('claim parameters', `could not be decoded: ${sanitizeLine(claim.error, 160)}`));
  return lines;
}

function currentLine(c) {
  if (c.status === 'NOT_CHECKED') return '3. current state: not checked. The bond may have been challenged, falsified or withdrawn since that block.';
  if (c.status === 'UNKNOWN') return '3. current state: UNKNOWN. It could not be checked.';
  return `3. current state: ${c.status} at block ${c.blockNumber}${c.changed.length === 0 ? '' : ` (changed: ${c.changed.join(', ')})`}`;
}

/** Plain text, in a fixed order: authenticity, historical state, current state, truth of the claim. Decided by the report alone. */
export function renderReport(r) {
  let head;
  if (r.failure !== null) head = `INVALID: ${r.failure.message} [${r.failure.code}]`;
  else if (r.ok) head = `PROVEN chain state at block ${r.historicalState.blockNumber}`;
  else if (r.status === 'UNKNOWN_REGISTRY') head = 'NOT PROVEN: no expected registry address was given';
  else head = 'SELF-CONSISTENT, not verified: nothing here is anchored to a real chain';
  const lines = [head];
  if (r.failure !== null) lines.push(`class: ${r.failure.class}`);
  lines.push(
    ...authenticityLines(r),
    ...historicalLines(r),
    currentLine(r.currentState),
    '4. truth of the claim: never proven by a certificate.',
    `   ${r.claim.statement}`,
  );
  if (r.warnings.length > 0) lines.push('warnings:', ...r.warnings.map((w) => '  - ' + w));
  return lines;
}

/* ------------------------------------------------------------------ main */

export async function main(argv, io = {}) {
  const env = {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    readInput: io.readInput || readBounded,
  };
  try {
    const parsed = parseArgs(argv);
    if (parsed.help) {
      env.out(USAGE);
      return 0;
    }
    const { command, file, flags } = parsed;
    const inspect = command === 'inspect';
    const options = inspect ? {} : reportOptions(flags);
    if (file === '-' && flags.tiers === '-') throw new UsageError('stdin can only be read once');

    let tiers;
    let verdict = null;
    if (flags.tiers !== undefined) {
      try {
        tiers = await loadTiersFile(flags.tiers, env);
      } catch (_) {
        // the message of a parse error can quote the file, so none of it is passed on
        verdict = errorVerdict('FILE', 'cannot use the --tiers file (unreadable or not a valid tiers file)');
      }
    }
    const report = buildReport(verdict ?? (await verdictFor(file, options, env)), { tiers });
    env.out(flags.json ? JSON.stringify(report) : renderReport(report).join('\n'));
    return report.failure === null && (inspect || report.ok) ? 0 : 1;
  } catch (e) {
    const usage = e instanceof UsageError;
    const message = usage ? e.message : 'unexpected failure';
    if (argv.includes('--json')) env.out(JSON.stringify({ ok: false, error: message }));
    env.err('Error: ' + message + (usage ? '\nrun with --help for usage' : ''));
    return usage ? 2 : 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
