#!/usr/bin/env node
// popper-claim.mjs - zero-dependency, non-custodial builder for bond claims and for the evidence that falsifies them.
//
//   claim     encode the claimParams a claimant bonds (public)          digest    the exact 32 bytes a key signs, and how to sign them
//   proof     encode the proof bytes a hunter reveals (SECRET)          manifest  root / verify / canonical form of a release manifest
//
// It never holds a key, never signs, never sends a transaction. The encoders live in client/js/claim-build.js and release-manifest.js.
// Secrets (canary secret, signature) are read from a file or stdin ("-"), never from the command line, and are never printed: a
// generated secret and a proof only ever go to a NEW file with mode 0600. The one network use is the optional
// `claim --rpc [--rpc2] --verifier` check (eth_chainId, eth_getBlockByNumber, eth_getCode, eth_call of validateClaim) with the public
// claimParams; with --rpc2 both endpoints are read at one block and must give the same answers. `proof` has no --rpc at all, because a
// proof must not reach an RPC before the reveal (design D23).
//
// Exit codes: 0 = ok, 1 = file / RPC error or disagreement, evidence that does not falsify the claim, a claim the verifier refuses, or a
// verifier the registry refuses, 2 = usage error.
// Licence: MIT.

import { closeSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UsageError, CliError, knownVerifier } from './popper-cli.mjs';
import { readFlags, same, agreedChainId, agreedBlockHash } from './popper-cert.mjs';
import { decodeOutputs, encodeCall } from '../client/js/abi.js';
import { parseAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { bytesToHex, bytesToUtf8, hexToBytes, isHex, isHexN } from '../client/js/bytes.js';
import {
  buildCanaryBackup, buildClaimParams, buildProof, CANARY_BACKUP_SCHEMA, ClaimBuildError, parseCanaryBackup, parseClaimParams, signingRequest, UNCHECKED,
} from '../client/js/claim-build.js';
import { sanitizeLine } from '../client/js/format.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { describeFailure, hashCode, verifierCodeProblem } from '../client/js/registry.js';
import { VERIFIER_ABI } from '../client/js/registry-abi.js';
import {
  inclusionPath, ManifestError, manifestRoot, MAX_MANIFEST_BYTES, parseManifest, serializeManifest,
} from '../client/js/release-manifest.js';
import { RpcClient, RpcError } from '../client/js/rpc.js';
import { CLAIM_KINDS, parseTiers } from '../client/js/tiers.js';

const TIERS_URL = new URL('../client/tiers.json', import.meta.url);
const MAX_SMALL_FILE = 64 * 1024;

/** Value flags per command: anything else is a usage error, so a stray --private-key or --secret can never be swallowed silently. */
const CHECK = ['rpc', 'rpc2', 'verifier', 'chain'];
const SPECS = {
  'claim canary': { value: [...CHECK, 'hash', 'secret-file', 'secret-format', 'generate-secret'], required: [] },
  'claim keyCompromise': { value: [...CHECK, 'key', 'tag'], required: ['key', 'tag'] },
  'claim signedRelease': { value: [...CHECK, 'key', 'root', 'manifest'], required: ['key'] },
  'claim onChainInvariant': { value: [...CHECK, 'target', 'codehash', 'call-data', 'op', 'bound'], required: ['target', 'codehash', 'call-data', 'op', 'bound'] },
  'claim registrySolvency': { value: [...CHECK, 'registry', 'vault'], required: ['registry', 'vault'] },
  'digest keyCompromise': { value: ['claim-params', 'key', 'tag'], required: [] },
  'digest signedRelease': { value: ['name', 'version', 'signed-hash'], required: ['name', 'version', 'signed-hash'] },
  'proof canary': { value: ['claim-params', 'secret-file', 'secret-format', 'out'], required: ['claim-params', 'secret-file', 'out'] },
  'proof keyCompromise': { value: ['claim-params', 'signature-file', 'out'], required: ['claim-params', 'signature-file', 'out'] },
  'proof signedRelease': {
    value: ['claim-params', 'manifest', 'name', 'version', 'signed-hash', 'signature-file', 'out'],
    required: ['claim-params', 'manifest', 'name', 'version', 'signed-hash', 'signature-file', 'out'],
  },
  'proof onChainInvariant': { value: ['claim-params', 'out'], required: ['claim-params', 'out'] },
  'manifest root': { value: ['manifest', 'out'], required: ['manifest'] },
  'manifest verify': { value: ['manifest', 'root', 'name', 'version'], required: ['manifest', 'root'] },
};
const VALUE_FLAGS = new Set(Object.values(SPECS).flatMap((s) => s.value));
const BOOL_FLAGS = new Set(['json', 'help']);

export const USAGE = [
  'popper-claim - build bond claimParams and falsification proofs. Zero-dep, non-custodial: never signs, never sends.',
  '',
  'Usage: node tools/popper-claim.mjs <claim|digest|proof> <kind> [options]',
  '       node tools/popper-claim.mjs manifest <root|verify> --manifest <file> [options]',
  `Kinds: ${CLAIM_KINDS.join(', ')} (no proof here for registrySolvency)`,
  '',
  'claim canary            --hash <0x..32> | --secret-file <file|-> [--secret-format raw|hex|json] | --generate-secret <new file>',
  'claim keyCompromise     --key <0x..> --tag <0x..32 | random>',
  'claim signedRelease     --key <0x..> (--manifest <file> | --root <0x..32>)',
  "claim onChainInvariant  --target <0x..> --codehash <0x..32> --call-data <0x..> --op <0..5 or '<' '<=' '>' '>=' '==' '!='> --bound <uint256>",
  'claim registrySolvency  --registry <0x..> --vault <0x.. | zero address for ETH only>',
  '  any claim: [--rpc <url> --verifier <0x..> [--rpc2 <url>] [--chain <id>]]  read-only: asks the verifier validateClaim(claimParams)',
  '    and checks its code. --rpc2 is a second, independent endpoint (different host): any difference is an error.',
  '',
  'digest keyCompromise    --claim-params <0x..> | --key <0x..> --tag <0x..32>',
  'digest signedRelease    --name <s> --version <s> --signed-hash <0x..32>',
  '',
  'proof canary            --claim-params <0x..> --secret-file <file|-> [--secret-format raw|hex|json] --out <new file>',
  'proof keyCompromise     --claim-params <0x..> --signature-file <file|-> --out <new file>',
  'proof signedRelease     --claim-params <0x..> --manifest <file> --name <s> --version <s> --signed-hash <0x..32> --signature-file <file|-> --out <new file>',
  'proof onChainInvariant  --claim-params <0x..> --out <new file>',
  '',
  'manifest root           --manifest <file> [--out <new file>]   print the Merkle root; --out writes the canonical bytes to publish',
  'manifest verify         --manifest <file> --root <0x..32> [--name <s> --version <s>]',
  '',
  'Secrets come from a file or stdin (-), never from the command line. --generate-secret writes 32 random bytes as a JSON backup (read it',
  'back with --secret-format json). A proof is written as 0x hex with mode 0600 for `popper-cli hunter commit --proof-format hex`.',
  'Nothing secret is ever printed, and no existing file is overwritten. Keep a proof offline until the reveal.',
  '  --json  one JSON object on stdout      --help, -h  this help',
  'Exit codes: 0 = ok, 1 = file/RPC error or disagreement, evidence does not falsify the claim, or verifier refuses it or is refused by',
  '            the registry, 2 = usage or input error.',
].join('\n');

/* ------------------------------------------------------------------ arguments */

/** Parse argv into {key, flags, json, help}. A flag VALUE is never echoed: someone may have pasted a secret. */
export function parseArgs(argv) {
  const out = { key: null, flags: {}, json: false, help: false };
  const words = [];
  let i = 0;
  while (i < argv.length && words.length < 2 && !String(argv[i]).startsWith('-')) words.push(String(argv[i++]));
  const seen = new Set();
  for (; i < argv.length; i++) {
    const token = String(argv[i]);
    const name = token === '-h' ? 'help' : token.startsWith('--') ? token.slice(2) : null;
    if (name === null) throw new UsageError('unexpected argument (secrets are never accepted on the command line)');
    if (!BOOL_FLAGS.has(name) && !VALUE_FLAGS.has(name)) throw new UsageError('unknown argument' + (/^[a-z][a-z-]{0,30}$/.test(name) ? `: --${name}` : ''));
    if (seen.has(name)) throw new UsageError(`duplicate flag: --${name}`);
    seen.add(name);
    if (BOOL_FLAGS.has(name)) {
      out[name] = true;
      continue;
    }
    const value = i + 1 < argv.length ? String(argv[++i]).trim() : '';
    if (value === '' || value.startsWith('--')) throw new UsageError(`missing value for --${name}`);
    out.flags[name] = value;
  }
  if (out.help) return out;
  const key = words.join(' ');
  if (!Object.prototype.hasOwnProperty.call(SPECS, key)) throw new UsageError(`expected one of: ${Object.keys(SPECS).join(', ')}`);
  const spec = SPECS[key];
  for (const n of Object.keys(out.flags)) if (!spec.value.includes(n)) throw new UsageError(`--${n} is not valid for "${key}"`);
  for (const n of spec.required) if (out.flags[n] === undefined) throw new UsageError(`--${n} is required for "${key}"`);
  out.key = key;
  return out;
}

/** Exactly one of `names` must be given; returns it. */
function oneOf(flags, names) {
  const given = names.filter((n) => flags[n] !== undefined);
  if (given.length !== 1) throw new UsageError(`give exactly one of ${names.map((n) => '--' + n).join(', ')}`);
  return given[0];
}

/* ------------------------------------------------------------------ files */

/** Read at most `max` bytes of a file or of stdin ("-"); more is an error, so a huge or endless input cannot fill memory. */
function readBounded(path, max) {
  const fd = path === '-' ? 0 : openSync(path, 'r');
  try {
    const buf = Buffer.alloc(max + 1);
    let n = 0;
    for (let got = -1; got !== 0 && n <= max; n += got) got = readSync(fd, buf, n, max + 1 - n, null);
    if (n > max) throw Object.assign(new Error('too large'), { code: 'TOO_LARGE' });
    return new Uint8Array(buf.subarray(0, n));
  } finally {
    if (fd !== 0) closeSync(fd);
  }
}

function makeEnv(io) {
  return {
    out: io.writeOut || ((line) => process.stdout.write(line + '\n')),
    err: io.writeErr || ((line) => process.stderr.write(line + '\n')),
    mkClient: io.mkClient || ((u) => new RpcClient(u)),
    read: io.read || readBounded,
    random: io.randomBytes || ((n) => new Uint8Array(randomBytes(n))),
  };
}

function readInput(env, path, max, flag) {
  try {
    return env.read(path, max);
  } catch (e) {
    const code = e && e.code ? String(e.code) : 'error';
    throw new CliError(code === 'TOO_LARGE' ? `--${flag}: larger than ${max} bytes` : `cannot read --${flag} (${sanitizeLine(code, 20)})`, 'FILE');
  }
}

/** Create-only write: an existing file (perhaps the only copy of a secret) or a symlink in its place is never written through. */
function writeNew(path, data, flag, mode) {
  try {
    writeFileSync(path, data, { flag: 'wx', mode }); // the umask can only narrow `mode`
  } catch (e) {
    const code = e && e.code ? String(e.code) : 'error';
    throw new CliError(code === 'EEXIST' ? `--${flag}: the file already exists and is not overwritten` : `cannot write --${flag} (${sanitizeLine(code, 20)})`, 'FILE');
  }
}

/**
 * The secret's bytes. `expected` is the canary hash a proof must match. Raw is the default format, so a backup read without
 * --secret-format json would silently become a claim on the hash of the JSON text, which the real secret can never falsify: refuse it,
 * unless those very bytes are what the claim pins.
 */
function readSecret(env, flags, expected = null) {
  const format = flags['secret-format'] ?? 'raw';
  if (!['raw', 'hex', 'json'].includes(format)) throw new UsageError('--secret-format must be raw, hex or json');
  const bytes = readInput(env, flags['secret-file'], MAX_SMALL_FILE, 'secret-file');
  if (format === 'raw') {
    if (Buffer.from(bytes).includes(CANARY_BACKUP_SCHEMA) && keccak256Hex(bytes) !== expected) {
      throw new CliError(`--secret-file is a ${CANARY_BACKUP_SCHEMA} backup, not a raw secret; add --secret-format json`, 'FILE');
    }
    return bytes;
  }
  const text = bytesToUtf8(bytes).trim();
  if (format === 'json') return parseCanaryBackup(text);
  if (!isHex(text)) throw new CliError('--secret-file (hex format) must hold 0x followed by an even number of hex digits', 'FILE');
  return hexToBytes(text);
}

const readSignature = (env, flags) => bytesToUtf8(readInput(env, flags['signature-file'], MAX_SMALL_FILE, 'signature-file'));
const readManifest = (env, flags) => parseManifest(bytesToUtf8(readInput(env, flags.manifest, MAX_MANIFEST_BYTES, 'manifest')));

/* ------------------------------------------------------------------ optional read-only verifier check */

function checkTarget(flags) {
  if (CHECK.every((n) => flags[n] === undefined)) return null;
  if (flags.rpc === undefined || flags.verifier === undefined) throw new UsageError('the verifier check needs both --rpc and --verifier');
  const { urls, chain } = readFlags({ rpc: flags.rpc, rpc2: flags.rpc2, chain: flags.chain }); // --registry here is part of a claim
  const v = parseAddress(flags.verifier);
  if (!v.ok) throw new UsageError('--verifier: ' + v.error);
  if (v.address === ZERO_ADDRESS) throw new UsageError('--verifier must not be the zero address');
  return { urls, verifier: v.checksum, chain };
}

/**
 * Ask the verifier itself. Its codehash matters as much as its answer: a keyCompromise, a signedRelease and a registrySolvency claim
 * are all 64 bytes, so the WRONG verifier can lint a claim valid. With two endpoints every read is made on both at their newest common
 * block; a difference, or an endpoint that does not answer, is an error.
 */
async function checkOnChain(env, target, built, warnings) {
  const clients = target.urls.map((u) => env.mkClient(u));
  const chainId = await agreedChainId(clients, null);
  if (target.chain !== null && chainId !== target.chain) throw new CliError(`the RPC reports chain id ${chainId} but --chain is ${target.chain}`, 'CHAIN_MISMATCH');
  const block = (await Promise.all(clients.map((c) => c.latestBlock()))).reduce((a, b) => (b.number < a.number ? b : a));
  if (clients.length > 1) await agreedBlockHash(clients, block.number);
  const codeAt = async (address, what) => {
    const codes = (await Promise.all(clients.map((c) => c.getCode(address, block.numberHex)))).map(hashCode);
    same(codes.map((c) => c.hash), what);
    return codes[0];
  };
  const code = await codeAt(target.verifier, 'verifier code');
  const problem = verifierCodeProblem(code);
  if (problem !== null) throw new CliError(problem, code.size === 0 ? 'NO_VERIFIER' : 'DELEGATED_VERIFIER');
  const { name, claimKind: kind } = knownVerifier(parseTiers(JSON.parse(readFileSync(TIERS_URL, 'utf8'))), code.hash);
  if (kind !== null && kind !== built.kind) throw new CliError(`the contract at --verifier is the ${kind} verifier, not a ${built.kind} one`, 'KIND_MISMATCH');
  if (kind === null) warnings.push(`the codehash at --verifier (${code.hash}) is not one this repository knows: its validateClaim answer may mean anything`);
  const data = encodeCall(VERIFIER_ABI[0], [built.claimParams]);
  const valid = same(await Promise.all(clients.map(async (c) => decodeOutputs(VERIFIER_ABI[0], await c.ethCall(target.verifier, data, block.numberHex))[0])), 'answer of validateClaim');
  if (!valid) throw new CliError('the verifier refuses these claimParams (validateClaim returned false)', 'CLAIM_REFUSED');
  // The builder's "Not checked here" warnings are now out of date: keep only what is still unchecked.
  if (kind === 'registrySolvency') warnings.splice(warnings.indexOf(UNCHECKED.registrySolvency), 1); // it answers true only if both have code
  if (built.kind === 'onChainInvariant') {
    warnings[warnings.indexOf(UNCHECKED.onChainInvariant)] = 'Not checked here: that the call returns one 32-byte word. If it does not, the claim can never be falsified.';
    const claim = parseClaimParams(built.kind, built.claimParams);
    if ((await codeAt(claim.target, 'target code')).hash !== claim.targetCodehash) {
      warnings.push('the target does not have the pinned codehash on this chain now, so the claim cannot be falsified as it stands');
    }
  }
  return { chainId, block: block.number, verifier: target.verifier, codehash: code.hash, knownKind: kind, knownName: name, validateClaim: true, sources: clients.length };
}

/* ------------------------------------------------------------------ commands: each returns {fields for --json, lines for people} */

async function runClaim(kind, flags, env) {
  const target = checkTarget(flags);
  const extra = {};
  const lines = [];
  const notes = [];
  let input;
  if (kind === 'canary') {
    const source = oneOf(flags, ['hash', 'secret-file', 'generate-secret']);
    if (flags['secret-format'] !== undefined && source !== 'secret-file') throw new UsageError('--secret-format goes with --secret-file');
    if (source === 'hash') input = { canaryHash: flags.hash };
    else input = { secret: source === 'secret-file' ? readSecret(env, flags) : env.random(32) };
    if (source === 'secret-file' && (flags['secret-format'] ?? 'raw') === 'raw') {
      if (input.secret.at(-1) === 10) {
        notes.push('The secret file ends with a line break, and that byte is part of the secret: the proof needs exactly the same bytes.');
      }
      if (isHex(bytesToUtf8(input.secret).trim())) {
        notes.push('The secret file holds 0x hex text and was hashed as text. If the secret is the bytes it encodes, add --secret-format hex.');
      }
    }
  } else if (kind === 'keyCompromise') {
    input = { key: flags.key, tag: flags.tag === 'random' ? bytesToHex(env.random(32)) : flags.tag };
  } else if (kind === 'signedRelease') {
    input = { releaseKey: flags.key, manifestRoot: flags.root };
    if (oneOf(flags, ['manifest', 'root']) === 'manifest') {
      const m = readManifest(env, flags);
      input.manifestRoot = manifestRoot(m);
      extra.entries = m.entries.length;
      lines.push(`Manifest: ${m.entries.length} entries. Publish it (canonical form: manifest root --out): a hunter needs it to prove a deviation.`);
    }
  } else if (kind === 'onChainInvariant') {
    input = { target: flags.target, targetCodehash: flags.codehash, callData: flags['call-data'], op: flags.op, bound: flags.bound };
  } else {
    input = { registry: flags.registry, vault: flags.vault };
  }
  const { signing, caveat, ...built } = buildClaimParams(kind, input);
  const warnings = [...built.warnings, ...notes];
  const check = target ? await checkOnChain(env, target, built, warnings) : null;
  if (flags['generate-secret'] !== undefined) {
    // Written last and before anything is printed: a failed check leaves no orphan secret, a failed write shows no hash to bond.
    writeNew(flags['generate-secret'], JSON.stringify(buildCanaryBackup(input.secret), null, 2) + '\n', 'generate-secret', 0o600);
    extra.secretFile = flags['generate-secret'];
    lines.push('A new 32-byte secret was written to the --generate-secret file (mode 0600). Whoever learns it can take the bond. Back it up offline.');
  }
  if (signing) lines.push(`Falsifying digest: ${signing.digest}`, signing.note);
  if (check) {
    lines.push(`validateClaim: true at ${check.verifier} (chain ${check.chainId}, block ${check.block}, ${check.sources > 1 ? `${check.sources} RPC endpoints agree` : 'single RPC source'}).`,
      'It checks the format, not whether the claim is true.');
    if (check.knownName) lines.push(`Verifier code: ${check.knownName}, code hash ${check.codehash}`);
  }
  return {
    ...extra, kind, claimParams: built.claimParams, decoded: Object.fromEntries(built.rows), warnings, caveat, check,
    ...(signing ? { signing } : {}),
    lines: ['claimParams:', built.claimParams, '', ...built.rows.map(([k, v]) => `${k}: ${v}`), ...lines, `Caveat: ${caveat}`],
  };
}

function runDigest(kind, flags) {
  let input = { name: flags.name, version: flags.version, signedHash: flags['signed-hash'] };
  if (kind === 'keyCompromise') {
    const given = ['claim-params', 'key', 'tag'].filter((n) => flags[n] !== undefined).join(' ');
    if (given !== 'claim-params' && given !== 'key tag') throw new UsageError('give either --claim-params, or --key and --tag');
    input = given === 'claim-params' ? parseClaimParams(kind, flags['claim-params']) : { key: flags.key, tag: flags.tag };
  }
  const s = signingRequest(kind, input);
  return {
    kind, ...s,
    lines: [
      'Digest to sign:', s.digest, '', s.note, `Scheme: ${s.scheme}`, '',
      'Sign it elsewhere with your own keystore (the output is the proof material: keep the file private):',
      `(umask 077; ${s.signCommand} > signature.txt)`,
      'A raw digest says nothing about itself: compute it with your own copy of this tool, and never sign one that someone sends you.',
    ],
  };
}

function runProof(kind, flags, env) {
  if (['secret-file', 'signature-file', 'manifest'].filter((n) => flags[n] === '-').length > 1) throw new UsageError('only one input can come from stdin (-)');
  const input = { claimParams: flags['claim-params'], name: flags.name, version: flags.version, signedHash: flags['signed-hash'] };
  const claim = parseClaimParams(kind, input.claimParams); // a bad command line is reported before any file is read
  if (kind === 'canary') input.secret = readSecret(env, flags, claim.canaryHash);
  if (flags.manifest !== undefined) input.manifest = readManifest(env, flags);
  if (flags['signature-file'] !== undefined) input.signature = readSignature(env, flags);
  const p = buildProof(kind, input);
  writeNew(flags.out, p.proofHex + '\n', 'out', 0o600);
  return {
    kind, out: flags.out, bytes: p.proof.length, note: p.note,
    lines: [
      `Proof written to the --out file (0x hex, mode 0600, ${p.proof.length} bytes). ${p.note}`,
      'Keep it offline until the reveal: do not paste it into a page or an RPC call, and do not "test" it with eth_call.',
      'Next: node tools/popper-cli.mjs hunter commit --proof-format hex --proof-file <that file> ...',
    ],
  };
}

function runManifest(action, flags, env) {
  const m = readManifest(env, flags);
  const root = manifestRoot(m);
  const base = { schema: m.schema, hashAlgorithm: m.hashAlgorithm, entries: m.entries.length, root };
  if (action === 'root') {
    if (flags.out !== undefined) writeNew(flags.out, serializeManifest(m), 'out', 0o644);
    return {
      ...base, ...(flags.out !== undefined ? { out: flags.out } : {}),
      lines: ['Manifest root:', root, '', `${m.entries.length} entries, one per (name, version); hashes are ${m.hashAlgorithm}.`],
    };
  }
  if (!isHexN(flags.root, 32)) throw new UsageError('--root must be 32 bytes of hex (0x + 64 characters)');
  if ((flags.name === undefined) !== (flags.version === undefined)) throw new UsageError('--name and --version go together');
  if (root !== flags.root.toLowerCase()) throw new CliError(`the manifest does not match --root: its root is ${root}`, 'ROOT_MISMATCH');
  const entry = flags.name === undefined ? null : inclusionPath(m, flags.name, flags.version);
  return {
    ...base, matches: true, ...(entry ? { entry } : {}),
    lines: [
      `The manifest matches the root ${root} (${m.entries.length} entries). This says the file is the bonded one, not that its hashes are right.`,
      ...(entry ? [`Expected ${m.hashAlgorithm} hash: ${entry.expectedHash}`, `Merkle path: ${entry.path.length} nodes`, ...entry.path] : []),
    ],
  };
}

/* ------------------------------------------------------------------ main */

// Input properties whose value comes from a file: a problem there is bad evidence (exit 1), not a bad command line (exit 2).
const FROM_FILE = new Set(['secret', 'signature', 'manifest']);

function describeError(e, argv) {
  if (e instanceof UsageError) return { exit: 2, code: 'USAGE', message: e.message };
  if (e instanceof ClaimBuildError && e.code === 'INPUT' && !FROM_FILE.has(e.field)) return { exit: 2, code: 'USAGE', message: e.message };
  if (e instanceof ClaimBuildError) return { exit: 1, code: e.code, message: e.message };
  if (e instanceof CliError) return { exit: 1, code: e.code, message: e.message };
  if (e instanceof ManifestError) return { exit: 1, code: 'MANIFEST', message: e.message };
  if (e instanceof RpcError) return { exit: 1, code: 'RPC_ERROR', message: describeFailure(e, argv) };
  return { exit: 1, code: 'ERROR', message: describeFailure(e) };
}

export async function main(argv, io = {}) {
  const env = makeEnv(io);
  const json = argv.includes('--json');
  try {
    const { key, flags, help } = parseArgs(argv);
    if (help) {
      env.out(USAGE);
      return 0;
    }
    const [group, what] = key.split(' ');
    const run = { claim: runClaim, digest: runDigest, proof: runProof, manifest: runManifest }[group];
    const { lines, ...res } = await run(what, flags, env);
    if (json) {
      env.out(JSON.stringify({ ok: true, command: key, ...res }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    } else {
      for (const l of lines) env.out(l);
      for (const w of res.warnings ?? []) env.out('WARNING: ' + w);
    }
    return 0;
  } catch (e) {
    const d = describeError(e, argv);
    const message = sanitizeLine(d.message, 500);
    if (json) env.out(JSON.stringify({ ok: false, error: { code: d.code, message } }));
    env.err(`error: ${message}` + (d.exit === 2 ? '\nrun with --help for usage' : ''));
    return d.exit;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => void (process.exitCode = code));
}
