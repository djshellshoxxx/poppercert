#!/usr/bin/env node
// popper-cert-manifest.mjs - build, identify and check "popper-certificate-manifest/v1" files (client/js/cert-manifest.js).
//
// Offline: it reads files and writes at most one new one. No RPC, no key, no signature, no transaction. A manifest says which
// certificates were listed together, never that a claim is true, and it carries no signature of anyone.
//
// Exit codes: 0 = ok (verify: authentic manifest, complete, every certificate PROVEN), 1 = anything else or a runtime error,
// 2 = usage. Error messages name files by position and never echo a path or an argument value.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { createReadStream, writeFileSync } from 'node:fs';
import { parseAddress } from '../client/js/address.js';
import { isHexN } from '../client/js/bytes.js';
import { parseChainId } from '../client/js/config.js';
import { sanitizeLine } from '../client/js/format.js';
import { CLAIM_STATEMENT, MAX_CERTIFICATE_CHARS, CertificateError, canonicalJson, parseCertificate } from '../client/js/certificate.js';
import { MANIFEST_STATEMENT, MAX_ENTRIES, MAX_MANIFEST_CHARS, ManifestError, buildManifest, manifestId, parseManifest, verifyManifest } from '../client/js/cert-manifest.js';
import { isMain } from './lib/is-main.mjs';

/** All certificate files of one run together: they are held in memory. */
export const MAX_TOTAL_CHARS = 256 * 1024 * 1024;
const MAX_HASH_FILE_CHARS = 1024 * 1024;
const NEEDS_OWNER = 'In no audit wave: needs an owner decision before real use.';

export const USAGE = [
  'popper-cert-manifest - list certificates together, offline. No signatures, and nothing about whether a claim is true.',
  '',
  'Usage:',
  '  node tools/popper-cert-manifest.mjs build <certificate files...> --out <new file> [--json]',
  '  node tools/popper-cert-manifest.mjs id <manifest file> [--json]',
  '  node tools/popper-cert-manifest.mjs verify <manifest file> <certificate files...> --manifest-id <0x..> --registry <0x..>',
  '       --block-hashes <file> [--chain <id>] [--json]',
  '',
  '  --manifest-id <0x..>   the manifest id you got from somewhere you trust, not from the manifest file',
  '  --registry <0x..>      address of the Popper registry you expect',
  '  --block-hashes <file>  one "number hash" pair per line: block hashes you trust, not copied from the certificates',
  '  --chain <id>           chain id you expect (default: the one the manifest names, which is only declared)',
  '  --out <file>           build writes here; an existing file is never overwritten',
  '  --json                 one JSON line: for build and id {ok, manifestId, entries, ...}, for verify the verdict',
  '',
  'verify reports a certificate file that does not parse as UNPARSABLE_FILE and still checks the others; build stops at it.',
  '',
  'Exit codes: 0 = ok, 1 = not authentic, incomplete, not proven or runtime error, 2 = usage error.',
  MANIFEST_STATEMENT,
  NEEDS_OWNER,
].join('\n');

class UsageError extends Error {}
class ToolError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

const SPECS = {
  build: { value: ['out'], bool: ['json'], min: 1, max: MAX_ENTRIES },
  id: { value: [], bool: ['json'], min: 1, max: 1 },
  verify: { value: ['manifest-id', 'registry', 'block-hashes', 'chain'], bool: ['json'], min: 2, max: 2 * MAX_ENTRIES + 1 },
};

/** Strict parser: unknown, duplicate and empty arguments are errors; a value never reaches an error message. */
export function parseArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };
  const command = argv[0];
  if (!Object.hasOwn(SPECS, command ?? '')) throw new UsageError('a command is required: build, id or verify');
  const spec = SPECS[command];
  const flags = {};
  const positionals = [];
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('-')) {
      if (token === '') throw new UsageError('empty argument');
      positionals.push(token);
      continue;
    }
    const name = token.slice(2);
    if (!token.startsWith('--') || !(spec.value.includes(name) || spec.bool.includes(name))) {
      // only the option name, never what follows "="; anything odd-looking is not repeated at all
      const shown = /^--?[a-z][a-z-]{0,30}$/.test(token.split('=')[0]) ? `: ${token.split('=')[0]}` : '';
      throw new UsageError(`unknown option for "${command}"${shown}`);
    }
    if (Object.hasOwn(flags, name)) throw new UsageError(`duplicate flag: --${name}`);
    if (spec.bool.includes(name)) {
      flags[name] = true;
      continue;
    }
    const v = argv[++i] ?? '';
    if (v === '' || v.startsWith('--')) throw new UsageError(`missing value for --${name}`);
    flags[name] = v;
  }
  if (positionals.length < spec.min || positionals.length > spec.max) throw new UsageError(`wrong number of files for "${command}" (see --help)`);
  return { command, positionals, flags, help: false };
}

async function readBounded(path, max) {
  const chunks = [];
  let total = 0;
  for await (const chunk of createReadStream(path)) {
    total += chunk.length;
    if (total > max) throw new ToolError('file is too large', 'SIZE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function load(env, path, max, what) {
  try {
    return await env.readInput(path, max);
  } catch (e) {
    if (e instanceof ToolError) throw new ToolError(`${what} is too large`, 'SIZE');
    throw new ToolError(`cannot read ${what} (${sanitizeLine(String(e?.code ?? 'error'), 20)})`, 'FILE');
  }
}

/** With keepUnparsable a file that does not parse becomes null instead of stopping the run (verify reports it by position). */
async function loadCertificates(env, paths, { keepUnparsable = false } = {}) {
  const out = [];
  let total = 0;
  for (const [i, path] of paths.entries()) {
    const what = `certificate file #${i + 1}`;
    const text = await load(env, path, MAX_CERTIFICATE_CHARS, what);
    total += text.length;
    if (total > MAX_TOTAL_CHARS) throw new ToolError('the certificate files are too large together', 'SIZE');
    try {
      out.push(parseCertificate(text));
    } catch (e) {
      if (!(e instanceof CertificateError)) throw e;
      if (keepUnparsable) {
        out.push(null);
        continue;
      }
      throw new ToolError(`${what} is not a certificate: ${e.message}`, e.code);
    }
  }
  return out;
}

async function loadManifest(env, path) {
  return parseManifest(await load(env, path, MAX_MANIFEST_CHARS, 'the manifest file'));
}

/** "number hash" per line, blank lines allowed. A repeated block number is refused. */
export function parseBlockHashes(text) {
  const out = new Map();
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.replace(/\r$/, '').trim();
    if (line === '') continue;
    const m = /^(0|[1-9][0-9]{0,17})[ \t]+(0x[0-9a-fA-F]{64})$/.exec(line);
    if (!m) throw new ToolError(`line ${i + 1} of the block hashes file is not "number hash"`, 'HASHES');
    const n = BigInt(m[1]);
    if (out.has(n)) throw new ToolError(`line ${i + 1} of the block hashes file repeats a block number`, 'HASHES');
    out.set(n, m[2].toLowerCase());
    if (out.size > MAX_ENTRIES) throw new ToolError('the block hashes file has too many lines', 'HASHES');
  }
  return out;
}

/** What build and id say under --json. The id is only worth as much as the way it reaches the reader. */
const summary = (manifest) => JSON.stringify({ ok: true, manifestId: manifestId(manifest), entries: manifest.entries.length, note: MANIFEST_STATEMENT, statement: CLAIM_STATEMENT });

async function runBuild({ positionals, flags }, env) {
  if (flags.out === undefined) throw new UsageError('--out is required for "build"');
  const manifest = buildManifest(await loadCertificates(env, positionals));
  try {
    env.writeNewFile(flags.out, canonicalJson(manifest)); // no final newline: the id is the keccak256 of the file
  } catch (e) {
    if (e?.code === 'EEXIST') throw new ToolError('--out already exists; it is never overwritten', 'FILE');
    throw new ToolError(`cannot write --out (${sanitizeLine(String(e?.code ?? 'error'), 20)})`, 'FILE');
  }
  if (flags.json) env.out(summary(manifest));
  else env.err([`manifest id  ${manifestId(manifest)}`, `entries      ${manifest.entries.length}`, MANIFEST_STATEMENT, NEEDS_OWNER].join('\n'));
  return 0;
}

async function runId({ positionals, flags }, env) {
  const manifest = await loadManifest(env, positionals[0]);
  env.out(flags.json ? summary(manifest) : manifestId(manifest));
  return 0;
}

function render(v) {
  const lines = [v.ok ? 'OK: authentic manifest, every listed certificate is there and PROVEN' : `NOT OK: ${v.failures.join(', ')}`];
  lines.push(`  manifest     ${v.status}, id ${v.manifestId ?? 'none'}`);
  for (const e of v.entries) {
    const why = e.verdict?.failure ? ` (${e.verdict.failure.code})` : e.verdict && e.code !== 'OK' ? ` (${e.verdict.status})` : '';
    lines.push(`  bond ${e.bondId} at block ${e.blockNumber}: ${e.code}${why}${e.file === null ? '' : `, certificate file #${e.file + 1}`}`);
  }
  for (const x of v.extra) lines.push(`  certificate file #${x.file + 1}: ${x.code}`);
  lines.push(v.note, v.statement, NEEDS_OWNER);
  return lines.join('\n');
}

async function runVerify({ positionals, flags }, env) {
  for (const name of ['manifest-id', 'registry', 'block-hashes']) if (flags[name] === undefined) throw new UsageError(`--${name} is required for "verify"`);
  if (!isHexN(flags['manifest-id'], 32)) throw new UsageError('--manifest-id must be 32 bytes of hex (0x + 64 hex characters)');
  const registry = parseAddress(flags.registry);
  if (!registry.ok) throw new UsageError(`--registry: ${registry.error}`);
  let chain = null;
  if (flags.chain !== undefined) {
    chain = parseChainId(flags.chain);
    if (chain === null) throw new UsageError('--chain must be a positive chain id (decimal or 0x hex)');
  }
  const trustedBlockHashes = parseBlockHashes(await load(env, flags['block-hashes'], MAX_HASH_FILE_CHARS, 'the block hashes file'));
  const [manifestPath, ...certPaths] = positionals;
  const manifest = await loadManifest(env, manifestPath);
  const certs = await loadCertificates(env, certPaths, { keepUnparsable: true });
  const v = verifyManifest(manifest, certs, { trustedManifestId: flags['manifest-id'], expectedRegistry: registry.address, expectedChainId: chain, trustedBlockHashes });
  env.out(flags.json ? JSON.stringify(v) : render(v));
  return v.ok ? 0 : 1;
}

const COMMANDS = { build: runBuild, id: runId, verify: runVerify };

export async function main(argv, io = {}) {
  const env = {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    readInput: io.readInput || readBounded,
    writeNewFile: io.writeNewFile || ((path, text) => writeFileSync(path, text, { flag: 'wx', mode: 0o600 })),
  };
  try {
    const parsed = parseArgs(argv);
    if (parsed.help) {
      env.out(USAGE);
      return 0;
    }
    return await COMMANDS[parsed.command](parsed, env);
  } catch (e) {
    const usage = e instanceof UsageError;
    const known = usage || e instanceof ToolError || e instanceof ManifestError;
    const message = known ? sanitizeLine(e.message, 300) : 'unexpected failure';
    if (argv.includes('--json')) env.out(JSON.stringify({ ok: false, error: message, statement: CLAIM_STATEMENT }));
    env.err(`error: ${message}` + (usage ? '\nrun with --help for usage' : ''));
    return usage ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
