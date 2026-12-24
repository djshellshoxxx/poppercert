#!/usr/bin/env node
// popper-verify.mjs - offline verification report for a popper-certificate file. No network, no RPC flags, no key, nothing is
// signed or sent. It wraps client/js/certificate.js (through cert-formats.js and cert-report.js) and never decides on its own.
//
//   inspect  checks that a file is consistent with itself and shows what it says. Nothing is anchored to a real chain.
//   report   the full popper-verification-report/v1 against a registry address and block hash the reader got elsewhere.
//
// report can also take evidence that other tools or cast wrote to files: the registry's code, a chain of headers down to the
// certificate's block, a look at the bond now, a manifest. Each file fills one section of the report and is only held against a
// certificate that is PROVEN; otherwise the report says that it was not looked at. The report has no clock and no file names in
// it: the same inputs give the same bytes.
//
// Exit codes: 0 = ok (report: chain state proven and no supplied evidence speaks against it; inspect: self-consistent),
// 1 = not proven, invalid, contradicted, an unusable evidence file or a runtime error, 2 = CLI usage error. In no audit wave: needs an owner decision before real use. Licence: MIT.

import { createReadStream, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CertificateError, MAX_CERTIFICATE_CHARS, parseCertificate } from '../client/js/certificate.js';
import { EVIDENCE_INPUTS, ReportError, buildReport, errorVerdict, verifyForReport } from '../client/js/cert-report.js';
import { CODE_CHECK_NOTE, verifyRegistryCode } from '../client/js/code-check.js';
import { AnchorError, MAX_ANCHOR_CHARS, anchorSource, parseAnchor, verifyAnchor } from '../client/js/block-anchor.js';
import { MANIFEST_STATEMENT, MANIFEST_STATUS, MAX_MANIFEST_CHARS, ManifestError, parseManifest, verifyManifest } from '../client/js/cert-manifest.js';
import { parseTiers } from '../client/js/tiers.js';
import { parseAddress, toChecksumAddress } from '../client/js/address.js';
import { hexToBytes, isHex, isHexN } from '../client/js/bytes.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { parseChainId } from '../client/js/config.js';
import { formatTimestamp, sanitizeLine } from '../client/js/format.js';

const MAX_TIERS_BYTES = 1_000_000;
const MAX_CODE_BYTES = 2 + 2 * 65536 + 2; // 0x, 64 KiB of code, and the line ending cast prints
const MAX_CURRENT_BYTES = 64 * 1024;

export class UsageError extends Error {}

export const USAGE = [
  'popper-verify - offline verification report for a popper-certificate file.',
  '',
  'Usage:',
  '  node tools/popper-verify.mjs inspect <file | ->',
  '  node tools/popper-verify.mjs report <file | -> --registry <0x..> --block-hash <0x..> [--chain <id>] [--tiers <file>] [--json] [evidence]',
  '  node tools/popper-verify.mjs report <file | -> --registry <0x..> --anchor <file> --trusted-hash <0x..> [the same options]',
  '',
  '  --registry <0x..>    address of the Popper registry you expect, from anywhere but the certificate',
  '  --block-hash <0x..>  block hash you trust, from anywhere but the certificate (own node, several explorers)',
  '  --chain <id>         chain id the file must declare (a certificate cannot prove its chain)',
  '  --tiers <file>       tiers.json used to label verifiers; whoever wrote it controls those labels',
  '  --json               the report as one JSON object (popper-verification-report/v1)',
  '',
  'Optional evidence, each a file, each filling one section of the report:',
  '  --registry-code <file>  runtime code of the registry (cast code <registry> --block <certificate block>): is it the frozen',
  '                          PopperRegistry build, and which immutables does it hold',
  '  --anchor <file>         from popper-anchor.mjs collect, instead of --block-hash: derives the hash of the certificate block',
  '  --trusted-hash <0x..>   with --anchor: hash of the newer block it starts at, from anywhere but that file',
  '  --current <file>        from popper-verify-current.mjs --json for this same certificate. You trust the node it asked',
  '  --manifest <file>       from popper-cert-manifest.mjs build: is this certificate listed in it',
  '  --manifest-id <0x..>    with --manifest: the id you expect, from anywhere but that file',
  'An evidence file that cannot be read or used is class EVIDENCE_INVALID, which says nothing about the certificate.',
  '',
  'Offline only. The report has no time and no file names in it: the same inputs give the same output.',
  'A proven report is about chain state at one block, never about the truth of the claim.',
  'Exit codes: 0 = ok, 1 = not proven, invalid, contradicted by the evidence, evidence not usable or runtime error, 2 = usage error.',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');

/* ------------------------------------------------------------------ arguments */

const SPECS = {
  inspect: { value: [], bool: [] },
  report: { value: ['registry', 'block-hash', 'chain', 'tiers', 'registry-code', 'anchor', 'trusted-hash', 'current', 'manifest', 'manifest-id'], bool: ['json'] },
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

/** Checks everything about the flags that needs no file. `trustedBlockHash` is undefined when it is to come from --anchor. */
function reportOptions(flags) {
  if (flags.registry === undefined) throw new UsageError('--registry is required for "report"');
  if (flags['block-hash'] === undefined && flags.anchor === undefined) throw new UsageError('--block-hash (or --anchor with --trusted-hash) is required for "report"');
  if (flags['block-hash'] !== undefined && flags.anchor !== undefined) throw new UsageError('--block-hash and --anchor exclude each other');
  for (const [file, value] of [['anchor', 'trusted-hash'], ['manifest', 'manifest-id']]) {
    if ((flags[file] === undefined) !== (flags[value] === undefined)) throw new UsageError(`--${file} and --${value} go together`);
  }
  const address = parseAddress(flags.registry);
  if (!address.ok) throw new UsageError('--registry is not a valid address (checksum enforced if mixed-case)');
  for (const name of ['block-hash', 'trusted-hash', 'manifest-id']) {
    if (flags[name] !== undefined && !isHexN(flags[name], 32)) throw new UsageError(`--${name} must be 32 bytes of hex (0x + 64 hex characters)`);
  }
  let expectedChainId;
  if (flags.chain !== undefined) {
    expectedChainId = parseChainId(flags.chain);
    if (expectedChainId === null) throw new UsageError('--chain must be a positive chain id (decimal or 0x hex)');
  }
  return { expectedRegistry: address.address.toLowerCase(), trustedBlockHash: flags['block-hash']?.toLowerCase(), expectedChainId };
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

/** {cert} for a file that can be read as a certificate, or {verdict} saying why not. */
async function loadCertificate(path, env) {
  let text;
  try {
    text = await env.readInput(path, MAX_CERTIFICATE_CHARS);
  } catch (e) {
    if (e instanceof CertificateError) return { verdict: errorVerdict(e.code, e.message) };
    return { verdict: errorVerdict('FILE', `cannot read the certificate (${sanitizeLine(String(e?.code ?? 'error'), 20)})`) };
  }
  try {
    return { cert: parseCertificate(text) };
  } catch (e) {
    if (e instanceof CertificateError) return { verdict: errorVerdict(e.code, e.message) };
    return { verdict: errorVerdict('INTERNAL', 'the certificate could not be processed') };
  }
}

function verdictFor(cert, options) {
  try {
    return verifyForReport(cert, options);
  } catch (_) {
    return errorVerdict('INTERNAL', 'the certificate could not be processed');
  }
}

/* ------------------------------------------------------------------ optional evidence */

/** An evidence file that cannot be used. `code` is one that cert-report.js puts in the class EVIDENCE_INVALID. */
class EvidenceError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const unusable = (code, message) => {
  throw new EvidenceError(code, message);
};

async function readEvidence(env, path, max) {
  try {
    return await env.readInput(path, max);
  } catch (e) {
    if (e instanceof CertificateError) unusable('EVIDENCE_FILE', 'the file is too large');
    return unusable('EVIDENCE_FILE', `the file cannot be read (${sanitizeLine(String(e?.code ?? 'error'), 20)})`);
  }
}

/** Step 1: the hash of the certificate's block, from the newer hash the reader trusts. */
async function readAnchorFile(env, flags, cert) {
  const text = await readEvidence(env, flags.anchor, MAX_ANCHOR_CHARS);
  let anchor;
  try {
    anchor = parseAnchor(text);
  } catch (e) {
    if (e instanceof AnchorError) unusable('EVIDENCE_FORMAT', `not a usable anchor: ${e.message}`);
    throw e;
  }
  const r = verifyAnchor(anchor, { trustedBlockHash: flags['trusted-hash'] });
  if (!r.ok) unusable(r.code === 'FORMAT' ? 'EVIDENCE_FORMAT' : 'EVIDENCE_ANCHOR', `the anchor does not hold: ${r.message}`);
  if (typeof cert.chainId === 'string' && cert.chainId !== r.declaredChainId.toString()) {
    unusable('EVIDENCE_OTHER_CERTIFICATE', 'the anchor names another chain id than the certificate');
  }
  return { ...r, headers: anchor.headers }; // newest first, all of them proven
}

async function checkRegistryCode(env, path, facts) {
  const text = (await readEvidence(env, path, MAX_CODE_BYTES)).replace(/\r?\n$/, '');
  if (!isHex(text)) unusable('EVIDENCE_FORMAT', 'the registry code must be one line of 0x hex, as cast code prints it');
  const { status, code, immutables } = verifyRegistryCode(text, facts.registry.codeHash);
  return { status, code, immutables };
}

const isObject = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
const hasExactly = (o, keys) => isObject(o) && Object.keys(o).sort().join() === [...keys].sort().join();
const CURRENT_FIELDS = ['ok', 'currentState', 'current', 'reason', 'certificate', 'endpoints', 'warnings', 'trust', 'statement'];

/**
 * The `current` member of a popper-verify-current --json result, once it is certain that the result is for this certificate and,
 * as far as the anchor reaches, for the chain of the block hash the reader trusts.
 */
async function readCurrentFile(env, path, verdict, derived) {
  const text = await readEvidence(env, path, MAX_CURRENT_BYTES);
  let value;
  try {
    value = JSON.parse(text);
  } catch (_) {
    unusable('EVIDENCE_FORMAT', 'not valid JSON');
  }
  if (hasDuplicateKeys(text)) unusable('EVIDENCE_FORMAT', 'a JSON key is given twice');
  if (isObject(value) && Object.hasOwn(value, 'error')) unusable('EVIDENCE_FORMAT', 'it holds an error of popper-verify-current, not a comparison');
  if (!hasExactly(value, CURRENT_FIELDS) || !hasExactly(value.certificate, ['bondId', 'blockNumber', 'blockHash', 'certificateId']) || !isObject(value.current)) {
    unusable('EVIDENCE_FORMAT', 'not the output of popper-verify-current --json');
  }
  const { current, currentState, certificate } = value;
  const agrees = isObject(currentState) && Object.keys(current).every((k) => JSON.stringify(current[k]) === JSON.stringify(currentState[k]));
  if (!agrees || value.ok !== (current.status === 'SAME_STATE')) unusable('EVIDENCE_FORMAT', 'its members contradict each other');
  // The file does not name the registry. The certificate id does: it is the hash of the whole certificate, registry included.
  const { block, bondId } = verdict.proven;
  if (
    certificate.certificateId !== verdict.certificateId || certificate.bondId !== bondId.toString() ||
    certificate.blockNumber !== block.number.toString() || certificate.blockHash !== block.hash
  ) unusable('EVIDENCE_OTHER_CERTIFICATE', 'it is about another certificate');
  try {
    buildReport(verdict, { current }); // its strict checks, run here so that a failure is put down to this file
  } catch (e) {
    if (e instanceof ReportError) unusable('EVIDENCE_FORMAT', e.message);
    throw e;
  }
  if (derived !== undefined && current.status !== 'IMPOSSIBLE' && current.blockNumber !== null) {
    const steps = derived.from.number - BigInt(current.blockNumber); // back from the trusted block; negative is above it
    if (steps >= 0n && steps <= BigInt(derived.depth) && keccak256Hex(hexToBytes(derived.headers[Number(steps)])) !== current.blockHash.toLowerCase()) {
      unusable('EVIDENCE_FORMAT', 'it names a block that is not on the chain of the hash you trust: that is a fork');
    }
  }
  return current;
}

async function checkManifest(env, flags, cert, verdict, options) {
  const text = await readEvidence(env, flags.manifest, MAX_MANIFEST_CHARS);
  let manifest;
  try {
    manifest = parseManifest(text);
  } catch (e) {
    if (e instanceof ManifestError) unusable('EVIDENCE_FORMAT', `not a usable manifest: ${e.message}`);
    throw e;
  }
  const { number, hash } = verdict.proven.block;
  const v = verifyManifest(manifest, [cert], {
    trustedManifestId: flags['manifest-id'], expectedRegistry: options.expectedRegistry, expectedChainId: options.expectedChainId,
    trustedBlockHashes: new Map([[number, hash]]),
  });
  const { manifestId } = v;
  if (v.status !== MANIFEST_STATUS.AUTHENTIC) return { status: 'NOT_AUTHENTIC', manifestId, code: 'MANIFEST_ID' };
  // v.ok also asks for every other listed file. Here only the entry of this one certificate counts.
  const code = v.entries.find((e) => e.file === 0)?.code ?? 'EXTRA_FILE';
  return code === 'OK' ? { status: 'LISTED', manifestId, code: null } : { status: 'NOT_LISTED', manifestId, code };
}

/** Read, check and lay out everything that was given. */
async function makeReport(file, flags, options, env) {
  let tiers;
  if (flags.tiers !== undefined) {
    try {
      tiers = await loadTiersFile(flags.tiers, env);
    } catch (_) {
      // the message of a parse error can quote the file, so none of it is passed on
      tiers = null;
    }
  }
  const evidence = {};
  const problems = [];
  const attempt = async (input, body) => {
    try {
      return await body();
    } catch (e) {
      // anything unforeseen (absurdly deep nesting, say) is still a problem of this file, never of the certificate
      const known = e instanceof EvidenceError;
      problems.push({ input, status: 'UNUSABLE', code: known ? e.code : 'EVIDENCE_FORMAT', message: known ? e.message : 'the file could not be processed' });
      return undefined;
    }
  };

  let { cert, verdict } = tiers === null
    ? { verdict: errorVerdict('FILE', 'cannot use the --tiers file (unreadable or not a valid tiers file)') }
    : await loadCertificate(file, env);
  let derived;
  if (verdict === undefined) {
    if (flags.anchor !== undefined) derived = await attempt('anchor', () => readAnchorFile(env, flags, cert));
    verdict = verdictFor(cert, derived === undefined ? options : { ...options, trustedBlockHash: derived.blockHash });
    if (derived !== undefined && verdict.trust.blockHash === 'supplied') evidence.anchor = anchorSource(derived);
    if (derived !== undefined && verdict.failure?.code === 'BLOCK_HASH') {
      verdict = { ...verdict, failure: { code: 'BLOCK_HASH', message: `the anchor ends at block ${derived.blockNumber}, which is not the block of this certificate` } };
    }
  }
  if (verdict.status === 'PROVEN') {
    if (flags['registry-code'] !== undefined) evidence.registryCodeCheck = await attempt('registry-code', () => checkRegistryCode(env, flags['registry-code'], verdict.proven));
    if (flags.current !== undefined) evidence.current = await attempt('current', () => readCurrentFile(env, flags.current, verdict, derived));
    if (flags.manifest !== undefined) evidence.manifest = await attempt('manifest', () => checkManifest(env, flags, cert, verdict, options));
  } else {
    const used = (input) => (input === 'anchor' && evidence.anchor !== undefined) || problems.some((p) => p.input === input);
    for (const input of EVIDENCE_INPUTS.filter((name) => flags[name] !== undefined && !used(name))) {
      problems.push({ input, status: 'NOT_EVALUATED', code: null, message: 'the certificate is not proven, so there is nothing to hold it against' });
    }
  }
  return buildReport(verdict, { tiers: tiers ?? undefined, ...evidence, evidenceProblems: problems });
}

/* ------------------------------------------------------------------ human output */

const row = (k, x) => `   ${k.padEnd(18)} ${x}`;
const time = (t) => `${t} (${formatTimestamp(BigInt(t))})`;
const checksum = (a) => toChecksumAddress(a);

function authenticityLines(r) {
  const a = r.authenticity;
  if (a.status === 'INVALID') return ['1. authenticity: NOT established. Nothing in this file should be relied on.'];
  const lines = [{
    PROVEN: '1. authenticity: the file is proven against the block hash and registry address you gave.',
    UNKNOWN_REGISTRY: '1. authenticity: NOT established. No expected registry address: any contract can store bond-shaped data.',
    UNANCHORED: '1. authenticity: NOT CHECKED. No trusted block hash: the file agrees with itself, which says nothing about any real chain.',
  }[a.status]];
  if (r.registryCode.status === 'MISMATCH') lines.push(row('but', 'the registry code check failed (see "registry code" below). The block hash proof itself did not fail.'));
  lines.push(
    row('certificate id', r.certificateId),
    row('block', `${a.block.number} ${a.block.hash}`),
    row('registry', `${checksum(a.registry.address)}, code hash ${a.registry.codeHash}`),
    row('chain id', `${r.chainBinding.chainId} (${r.chainBinding.status === 'MATCHED' ? 'as you expected' : 'declared by the file only'})`),
  );
  if (r.anchor.kind !== 'NONE') lines.push(row('block hash from', { READER_SUPPLIED: 'you (--block-hash)', PARENT_CHAIN: 'the anchor, derived from the newer hash you trust' }[r.anchor.kind] ?? r.anchor.kind));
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
  const changed = c.changed.length === 0 ? '' : ` (changed: ${c.changed.join(', ')})`;
  return `3. current state: ${c.status} at block ${c.blockNumber}${changed}. This part trusts the node that was asked; the certificate does not prove it.`;
}

const SECTION = { 'registry-code': 'registryCode', anchor: 'anchor', current: 'currentState', manifest: 'manifest' };

/** One line for a piece of evidence that is in the report. */
function evidenceText(r, input) {
  const x = r[SECTION[input]];
  if (input === 'registry-code') {
    if (x.status === 'MISMATCH') return `MISMATCH [${x.code}]. The supplied code is not the frozen PopperRegistry build with the code hash in the certificate.`;
    const i = x.immutables;
    const values = i === null ? '' : ` with feeSink ${checksum(i.feeSink)}, minCommitDeposit ${i.minCommitDeposit} wei, maxCommitDeposit ${i.maxCommitDeposit} wei`;
    return `MATCH, the frozen PopperRegistry build${values}. That build is unaudited. ${CODE_CHECK_NOTE}`;
  }
  if (input === 'anchor') return `${x.kind} from block ${x.fromNumber} ${x.fromHash}, ${x.depth} blocks back. As good as your trust in that newer hash, and in that block being final.`;
  if (input === 'current') return `${x.status}, see 3. It rests on the node that was asked.`;
  return `${x.status}${x.code === null ? '' : ` [${x.code}]`}, manifest id ${x.manifestId}. ${MANIFEST_STATEMENT}`;
}

function evidenceLines(r) {
  return ['optional evidence:', ...EVIDENCE_INPUTS.map((input) => {
    const problem = r.evidenceProblems.find((p) => p.input === input);
    const x = r[SECTION[input]];
    const absent = input === 'anchor' ? x.fromHash === undefined : x.status === 'NOT_CHECKED';
    return row(input.replace('-', ' '), problem ? `${problem.status.replace('_', ' ')}. ${problem.message}` : absent ? 'not given' : evidenceText(r, input));
  })];
}

/** Plain text, in a fixed order: authenticity, historical state, current state, truth of the claim, optional evidence. Decided by the report alone. */
export function renderReport(r) {
  let head;
  // A failure of the evidence is not a failure of the certificate, and the first word already says so.
  if (r.failure !== null) head = `${r.authenticity.status === 'INVALID' ? 'INVALID' : 'NOT OK'}: ${r.failure.message} [${r.failure.code}]`;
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
    ...evidenceLines(r),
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
    if ([file, flags.tiers, ...EVIDENCE_INPUTS.map((name) => flags[name])].filter((path) => path === '-').length > 1) throw new UsageError('stdin can only be read once');

    const report = await makeReport(file, flags, options, env);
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

/** True when this file is the program, also through a symlink: skipping main there would exit 0 having checked nothing. */
function isProgram() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false; // no script path (node -e, a REPL): imported, not run
  }
}

if (isProgram()) {
  process.exitCode = await main(process.argv.slice(2));
}
