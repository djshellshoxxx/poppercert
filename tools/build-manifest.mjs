#!/usr/bin/env node
// build-manifest.mjs - records and re-checks which bytecode this checkout is supposed to build: PopperRegistry and the four
// Phase-1 verifiers, the compiler settings that decide their bytes, and the git tree of src/. Local files only: no network,
// no key, nothing signed or sent.
//
// Usage: node tools/build-manifest.mjs [--check | --write] [--clean-copy] [--json]
//
//   --check       (default) recompute everything from out/ and fail on any difference from deploy/build-manifest.json
//   --write       rewrite deploy/build-manifest.json, refused unless the registry is the frozen build
//   --clean-copy  build a copy of the sources in a temp directory and use that instead of out/ (slow, never cleans in place)
//
// tools/verify-deployment.mjs --strict refuses local artifacts that do not match the manifest. A match says the bytes are
// the pinned ones. It says nothing about whether the contracts are correct.
//
// The extension contracts are not pinned here yet: they are still changing and their pins follow later.
//
// Exit codes: 0 = ok, 1 = drift, unreadable input or failed build, 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isHexN, hexToBytes, bytesToHex } from '../client/js/bytes.js';
import { keccak256 } from '../client/js/keccak.js';
import { sanitizeLine } from '../client/js/format.js';
import { PHASE1_VERIFIERS, artifactPath } from '../client/tools/phase1.mjs';
import { isMain } from './lib/is-main.mjs';

export const FORMAT = 'popper-build-manifest/v1';
/** sha256 of the 0x-prefixed lower-case hex STRING of the registry runtime template (runbook Step 1). Never changes. */
export const FROZEN_REGISTRY_RUNTIME_SHA256 = '14e0169692a85ad7a63ab623af80f202e4c3218d41fbf992d4cb3cdcff0d7f9d';
export const REGISTRY = 'PopperRegistry';
export const PINNED_CONTRACTS = Object.freeze([REGISTRY, ...PHASE1_VERIFIERS.map((v) => v.name)]);
export const NOTE = 'PopperRegistry and the four Phase-1 verifiers only. Extension contracts are not pinned here: their pins follow later.';

const TOOL_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
/** Found from the tool's own location, so pointing a tool at other artifacts never swaps the manifest too. */
export const MANIFEST_PATH = join(TOOL_ROOT, 'deploy', 'build-manifest.json');
export const MANIFEST_NAME = 'deploy/build-manifest.json';

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_ARTIFACT_BYTES = 32 * 1024 * 1024;
const MAX_CODE_BYTES = 1 << 20;
const COPY_PARTS = ['foundry.toml', 'remappings.txt', 'src', 'lib', 'node_modules/@openzeppelin'];
const MANIFEST_KEYS = ['format', 'note', 'srcTree', 'compiler', 'contracts'];
const COMPILER_KEYS = ['solc', 'evmVersion', 'optimizer', 'optimizerRuns', 'bytecodeHash', 'cborMetadata', 'viaIr'];
const CODE_KEYS = ['runtimeSha256', 'runtimeKeccak256', 'runtimeSize', 'creationKeccak256', 'creationSize', 'immutableOffsets'];
const CONTRACT_KEYS = ['name', 'sourcePath', ...CODE_KEYS];

export class UsageError extends Error {}
export class ManifestError extends Error {}

export const USAGE = [
  'build-manifest: records and re-checks the bytecode this checkout is supposed to build',
  '',
  '  node tools/build-manifest.mjs [--check | --write] [--clean-copy] [--json]',
  '',
  '  --check       (default) recompute from out/ and fail on any difference from ' + MANIFEST_NAME,
  '  --write       rewrite the manifest; refused unless the registry is the frozen build',
  '  --clean-copy  build a temp copy of the sources with forge and use that instead of out/ (slow)',
  '  --json        one JSON line',
  '',
  'Covers PopperRegistry and the four Phase-1 verifiers. Extension pins follow later.',
  'Exit codes: 0 ok, 1 drift or failure, 2 usage.',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');

/* ------------------------------------------------------------------ one artifact */

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function codeHex(art, field, name) {
  const code = art && art[field];
  const hex = code && code.object;
  // an unlinked library placeholder is not hex, so it is refused here too
  if (typeof hex !== 'string' || hex.length > 2 + 2 * MAX_CODE_BYTES || !/^0x([0-9a-fA-F]{2})+$/.test(hex)) {
    throw new ManifestError(`${name}: artifact has no usable ${field}`);
  }
  return hex.toLowerCase();
}

/**
 * Offsets of the immutable placeholders, one sorted list per immutable, lists ordered by first offset. The compiler's AST ids
 * are left out on purpose: they depend on which other files were compiled in the same run.
 */
function immutableOffsets(art, size, name) {
  const refs = art.deployedBytecode.immutableReferences ?? {};
  if (typeof refs !== 'object' || refs === null || Array.isArray(refs)) throw new ManifestError(`${name}: malformed immutableReferences`);
  const groups = Object.values(refs).map((list) => {
    if (!Array.isArray(list) || list.length === 0) throw new ManifestError(`${name}: malformed immutableReferences`);
    return list.map((r) => {
      if (!r || r.length !== 32 || !Number.isSafeInteger(r.start) || r.start < 0 || r.start + 32 > size) {
        throw new ManifestError(`${name}: malformed immutableReferences`);
      }
      return r.start;
    }).sort((a, b) => a - b);
  });
  return groups.sort((a, b) => a[0] - b[0]);
}

/** Everything about a parsed Foundry artifact that decides what it compares and deploys. */
export function artifactFingerprint(art, name) {
  const runtime = codeHex(art, 'deployedBytecode', name);
  const creation = codeHex(art, 'bytecode', name);
  const runtimeSize = (runtime.length - 2) / 2;
  return {
    runtimeSha256: sha256(runtime),
    runtimeKeccak256: bytesToHex(keccak256(hexToBytes(runtime, MAX_CODE_BYTES))),
    runtimeSize,
    creationKeccak256: bytesToHex(keccak256(hexToBytes(creation, MAX_CODE_BYTES))),
    creationSize: (creation.length - 2) / 2,
    immutableOffsets: immutableOffsets(art, runtimeSize, name),
  };
}

/** Human-readable list of the artifacts that are not the pinned ones. Empty means every pinned contract matched. */
export function comparePins(manifest, artifacts) {
  const problems = [];
  for (const pin of manifest.contracts) {
    const art = artifacts[pin.name];
    if (!art) {
      problems.push(`${pin.name}: no readable artifact`);
      continue;
    }
    let got;
    try {
      got = artifactFingerprint(art, pin.name);
    } catch (e) {
      problems.push(e instanceof ManifestError ? e.message : `${pin.name}: malformed artifact`);
      continue;
    }
    const diff = CODE_KEYS.filter((k) => JSON.stringify(got[k]) !== JSON.stringify(pin[k]));
    if (diff.length) problems.push(`${pin.name}: ${diff.join(', ')} differ`);
  }
  return problems;
}

/* ------------------------------------------------------------------ manifest file */

const exactKeys = (o, keys) => o !== null && typeof o === 'object' && !Array.isArray(o)
  && JSON.stringify(Object.keys(o)) === JSON.stringify(keys);
const isSize = (n) => Number.isSafeInteger(n) && n > 0 && n <= MAX_CODE_BYTES;

export function serializeManifest(manifest) {
  // offset lists on one line each, everything else indented: short diffs, and one canonical byte form per manifest
  return JSON.stringify(manifest, null, 2).replace(/\[\s+([0-9,\s]+?)\s+\]/g, (_, body) => `[${body.replace(/\s+/g, ' ')}]`) + '\n';
}

/** Strict parse. Only the canonical bytes are accepted, which also rules out duplicate keys and extra fields. */
export function parseManifest(text) {
  const bad = (why) => new ManifestError(`${MANIFEST_NAME} is not a valid ${FORMAT} file: ${why}`);
  if (typeof text !== 'string' || text.length > MAX_MANIFEST_BYTES) throw bad('too large');
  let m;
  try {
    m = JSON.parse(text);
  } catch (_) {
    throw bad('not JSON');
  }
  if (!exactKeys(m, MANIFEST_KEYS) || m.format !== FORMAT || m.note !== NOTE) throw bad('unexpected fields or format');
  if (typeof m.srcTree !== 'string' || !/^[0-9a-f]{40}$/.test(m.srcTree)) throw bad('srcTree');
  const c = m.compiler;
  if (!exactKeys(c, COMPILER_KEYS) || typeof c.solc !== 'string' || typeof c.evmVersion !== 'string' || typeof c.bytecodeHash !== 'string'
    || typeof c.optimizer !== 'boolean' || typeof c.cborMetadata !== 'boolean' || typeof c.viaIr !== 'boolean'
    || !Number.isSafeInteger(c.optimizerRuns)) throw bad('compiler');
  if (!Array.isArray(m.contracts) || m.contracts.length !== PINNED_CONTRACTS.length) throw bad('contracts');
  m.contracts.forEach((e, i) => {
    if (!exactKeys(e, CONTRACT_KEYS) || e.name !== PINNED_CONTRACTS[i] || typeof e.sourcePath !== 'string'
      || typeof e.runtimeSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(e.runtimeSha256)
      || !isHexN(e.runtimeKeccak256, 32) || !isHexN(e.creationKeccak256, 32) || !isSize(e.runtimeSize) || !isSize(e.creationSize)
      || !Array.isArray(e.immutableOffsets)
      || !e.immutableOffsets.every((g) => Array.isArray(g) && g.length > 0 && g.every((n) => Number.isSafeInteger(n) && n >= 0))) {
      throw bad(`contract entry ${i + 1}`);
    }
  });
  if (m.contracts[0].runtimeSha256 !== FROZEN_REGISTRY_RUNTIME_SHA256) throw bad('the registry entry is not the frozen build');
  if (serializeManifest(m) !== text) throw bad('not in canonical form (duplicate keys or edited by hand)');
  return m;
}

/** Reads and validates the manifest. `sha256` is over the file bytes, for a report to name the exact manifest it used. */
export function loadManifest(path = MANIFEST_PATH) {
  let bytes;
  try {
    if (statSync(path).size > MAX_MANIFEST_BYTES) throw new ManifestError(`${MANIFEST_NAME} is too large`);
    bytes = readFileSync(path);
  } catch (e) {
    if (e instanceof ManifestError) throw e;
    throw new ManifestError(`cannot read ${MANIFEST_NAME}`);
  }
  return { manifest: parseManifest(bytes.toString('utf8')), sha256: sha256(bytes) };
}

/* ------------------------------------------------------------------ recomputing */

const gitObject = (type, body) => createHash('sha1').update(`${type} ${body.length}\0`).update(body).digest();

/**
 * Git tree id of a directory as it is on disk, the same value as `git rev-parse HEAD:<dir>` when nothing changed. Computed here
 * so that uncommitted edits and stray files count, and so that it works outside a git checkout.
 */
export function gitTreeHash(dir) {
  const walk = (d) => {
    const entries = readdirSync(d).map((name) => {
      const path = join(d, name);
      const st = lstatSync(path);
      if (st.isDirectory()) return { name, sort: name + '/', mode: '40000', id: walk(path) };
      if (!st.isFile()) throw new ManifestError('src/ holds something that is neither a file nor a directory');
      return { name, sort: name, mode: st.mode & 0o100 ? '100755' : '100644', id: gitObject('blob', readFileSync(path)) };
    });
    entries.sort((a, b) => Buffer.compare(Buffer.from(a.sort), Buffer.from(b.sort)));
    return gitObject('tree', Buffer.concat(entries.flatMap((e) => [Buffer.from(`${e.mode} ${e.name}\0`), e.id])));
  };
  return walk(dir).toString('hex');
}

/** Keys of [profile.default] that say where things are or what tests may do, not what the compiler emits. */
const OTHER_DEFAULT_KEYS = ['src', 'out', 'libs', 'test', 'script', 'fs_permissions', 'ffi', 'verbosity'];

/**
 * Parts of a table header such as `[ profile . "default" ]`, or null when it is not one this parser can read for sure
 * (escapes included: "d\u0065fault" is "default" to forge).
 */
function headerParts(line) {
  const m = /^(\[\[?)([^[\]]*)(\]\]?)\s*(?:#.*)?$/.exec(line);
  if (!m || m[1].length !== m[3].length) return null;
  const parts = m[2].split('.').map((p) => /^(?:([A-Za-z0-9_-]+)|"([^"\\]*)"|'([^']*)')$/.exec(p.trim()));
  return parts.every(Boolean) ? parts.map((p) => p[1] ?? p[2] ?? p[3]) : null;
}

/** True when every bracket and brace of a value closes on the same line (strings and the comment are skipped). */
function closedOnItsLine(value) {
  let depth = 0;
  for (const [token] of value.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'|#.*|[[\]{}"']/g)) {
    if (token === '[' || token === '{') depth++;
    else if (token === ']' || token === '}') depth--;
    else if (token === '"' || token === "'") return false;
  }
  return depth === 0;
}

/**
 * The bytecode-deciding keys of [profile.default]. Every key must be written out: a missing one is an error, not a default.
 * Anything else that could change the default build is refused, because this check would not see it: an unknown key, a
 * sub-table such as [profile.default.optimizer_details], an inline or dotted form, [global], or the other spellings of the
 * profile.
 * The reader is deliberately narrow and refuses what it is not sure about. FOUNDRY_* variables, .env and the user's global
 * foundry.toml are outside this check.
 */
export function parseFoundryToml(text) {
  const wanted = { solc_version: 'string', evm_version: 'string', optimizer: 'boolean', optimizer_runs: 'number', bytecode_hash: 'string', cbor_metadata: 'boolean', via_ir: 'boolean' };
  const got = {};
  let section = null;
  let sections = 0;
  if (/"{3}|'{3}/.test(text)) throw new ManifestError('foundry.toml: multi-line strings are not supported here');
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    // a row of a multi-line array that starts with "[" is refused too unless it reads as a header: fail closed
    if (line.startsWith('[')) {
      const parts = headerParts(line);
      if (!parts) throw new ManifestError('foundry.toml: cannot read a table header');
      section = parts.join('.');
      // forge matches these names without case, and its [global] table wins over every profile
      const [first, second] = parts.map((p) => p.toLowerCase());
      const plain = section === 'profile.default' && !line.startsWith('[[');
      if (!plain && (first === 'default' || first === 'global' || (first === 'profile' && (second === undefined || second === 'default')))) {
        throw new ManifestError('foundry.toml: the default profile may only be set in one plain [profile.default] table');
      }
      if (plain) sections++;
      continue;
    }
    if (section === null) throw new ManifestError('foundry.toml: keys before the first table are not supported here');
    if (section !== 'profile.default') continue;
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!kv) throw new ManifestError('foundry.toml: [profile.default] has a line this check cannot read');
    const [, key, value] = kv;
    if (OTHER_DEFAULT_KEYS.includes(key)) {
      if (!closedOnItsLine(value)) throw new ManifestError(`foundry.toml: ${key} in [profile.default] must fit on one line`);
      continue;
    }
    if (!Object.hasOwn(wanted, key)) {
      throw new ManifestError(`foundry.toml: [profile.default] sets ${key.slice(0, 40)}, which this check does not compare`);
    }
    const val = /^(?:"([^"\\]*)"|(true|false)|([0-9]{1,9}))\s*(?:#.*)?$/.exec(value);
    if (!val || Object.hasOwn(got, key)) throw new ManifestError(`foundry.toml: cannot read ${key} in [profile.default]`);
    got[key] = val[1] !== undefined ? val[1] : val[2] !== undefined ? val[2] === 'true' : Number(val[3]);
  }
  for (const [key, type] of Object.entries(wanted)) {
    if (sections !== 1 || typeof got[key] !== type) throw new ManifestError(`foundry.toml: [profile.default] must set ${key} exactly once`);
  }
  return got;
}

/** Compiler settings from foundry.toml, refused unless the artifact's own metadata says it was built with the same ones. */
function crossCheckSettings(toml, meta, name) {
  const s = meta && meta.settings;
  const version = meta && meta.compiler && meta.compiler.version;
  if (!s || typeof version !== 'string' || !s.optimizer || !s.metadata) throw new ManifestError(`${name}: artifact has no compiler metadata`);
  const pairs = [
    ['solc_version', version.split('+')[0], toml.solc_version],
    ['evm_version', s.evmVersion, toml.evm_version],
    ['optimizer', s.optimizer.enabled, toml.optimizer],
    ['optimizer_runs', s.optimizer.runs, toml.optimizer_runs],
    ['bytecode_hash', s.metadata.bytecodeHash, toml.bytecode_hash],
    ['cbor_metadata', s.metadata.appendCBOR ?? true, toml.cbor_metadata],
    ['via_ir', s.viaIR ?? false, toml.via_ir],
  ];
  const diff = pairs.filter(([, got, want]) => got !== want).map(([k]) => k);
  if (diff.length) throw new ManifestError(`${name}: artifact was not built with foundry.toml's ${diff.join(', ')} (run "forge build")`);
  return {
    solc: version,
    evmVersion: toml.evm_version,
    optimizer: toml.optimizer,
    optimizerRuns: toml.optimizer_runs,
    bytecodeHash: toml.bytecode_hash,
    cborMetadata: toml.cbor_metadata,
    viaIr: toml.via_ir,
  };
}

/** A stale out/ still hashes fine, so check that the artifact was compiled from the source files that are on disk now. */
function checkSources(root, meta, name) {
  const sources = Object.entries((meta && meta.sources) || {});
  if (!sources.length) throw new ManifestError(`${name}: artifact metadata lists no sources`);
  for (const [path, info] of sources) {
    if (isAbsolute(path) || path.split(/[\\/]/).includes('..')) throw new ManifestError(`${name}: artifact metadata names a source outside the project`);
    let bytes;
    try {
      bytes = readFileSync(join(root, path));
    } catch (_) {
      throw new ManifestError(`${name}: cannot read source ${sanitizeLine(path, 120)}`);
    }
    if (!info || info.keccak256 !== bytesToHex(keccak256(new Uint8Array(bytes)))) {
      throw new ManifestError(`${name}: source ${sanitizeLine(path, 120)} is not the one the artifact was built from (run "forge build")`);
    }
  }
}

function readArtifact(name, artifactRoot) {
  try {
    const path = artifactPath(name, artifactRoot);
    if (statSync(path).size > MAX_ARTIFACT_BYTES) throw new Error('size');
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (_) {
    throw new ManifestError(`cannot read the Foundry artifact out/${name}.sol/${name}.json (run "forge build" first)`);
  }
}

/** Recomputes the whole manifest from sources under `root` and artifacts under `artifactRoot`/out. */
export function computeManifest({ root = TOOL_ROOT, artifactRoot = root } = {}) {
  let toml;
  try {
    toml = readFileSync(join(root, 'foundry.toml'), 'utf8');
  } catch (_) {
    throw new ManifestError('cannot read foundry.toml');
  }
  toml = parseFoundryToml(toml);
  let compiler = null;
  const contracts = PINNED_CONTRACTS.map((name) => {
    const art = readArtifact(name, artifactRoot);
    const meta = art && art.metadata;
    const settings = crossCheckSettings(toml, meta, name);
    if (compiler && JSON.stringify(compiler) !== JSON.stringify(settings)) throw new ManifestError(`${name}: built with another compiler than ${REGISTRY}`);
    compiler = settings;
    const target = Object.entries(meta.settings.compilationTarget || {});
    if (target.length !== 1 || target[0][1] !== name || !target[0][0].startsWith('src/')) throw new ManifestError(`${name}: artifact is for another contract`);
    checkSources(root, meta, name);
    return { name, sourcePath: target[0][0], ...artifactFingerprint(art, name) };
  });
  let srcTree;
  try {
    srcTree = gitTreeHash(join(root, 'src'));
  } catch (e) {
    throw e instanceof ManifestError ? e : new ManifestError('cannot read src/');
  }
  return { format: FORMAT, note: NOTE, srcTree, compiler, contracts };
}

/** Names of the fields that differ, e.g. "PopperRegistry.runtimeSha256". */
export function diffManifests(pinned, actual) {
  const out = [];
  if (pinned.srcTree !== actual.srcTree) out.push('srcTree');
  for (const k of COMPILER_KEYS) if (pinned.compiler[k] !== actual.compiler[k]) out.push(`compiler.${k}`);
  pinned.contracts.forEach((p, i) => {
    for (const k of CONTRACT_KEYS) if (JSON.stringify(p[k]) !== JSON.stringify(actual.contracts[i][k])) out.push(`${p.name}.${k}`);
  });
  return out;
}

export function assertFrozen(manifest) {
  if (manifest.contracts[0].name !== REGISTRY || manifest.contracts[0].runtimeSha256 !== FROZEN_REGISTRY_RUNTIME_SHA256) {
    throw new ManifestError('the built PopperRegistry is not the frozen runtime: refusing to write a manifest for it');
  }
}

/** Builds a copy of the sources in a fresh temp directory and computes the manifest there. The checkout is only read. */
export async function computeFromCleanCopy(root = TOOL_ROOT) {
  const dir = mkdtempSync(join(tmpdir(), 'popper-build-manifest-'));
  try {
    for (const part of COPY_PARTS) {
      if (!existsSync(join(root, part))) throw new ManifestError(`cannot copy ${part}: it is missing (run "npm ci --ignore-scripts" for node_modules)`);
      cpSync(join(root, part), join(dir, part), { recursive: true });
    }
    // Built from scratch so no FOUNDRY_* override leaks in. forge runs in the copy, which has no .env.
    const env = { HOME: homedir(), PATH: [join(homedir(), '.foundry', 'bin'), process.env.PATH || ''].join(delimiter), FOUNDRY_OFFLINE: 'true' };
    const code = await new Promise((res) => {
      execFile('forge', ['build'], { cwd: dir, env, timeout: 600_000, maxBuffer: 1 << 24 }, (err) => res(err ? err.code ?? 'killed' : 0));
    });
    if (code !== 0) throw new ManifestError(`forge build failed in the clean copy (${sanitizeLine(String(code), 20)}); solc 0.8.28 must already be installed`);
    return computeManifest({ root: dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ CLI */

function parse(argv) {
  const options = Object.fromEntries(['check', 'write', 'clean-copy', 'json'].map((k) => [k, { type: 'boolean' }]));
  options.help = { type: 'boolean', short: 'h' };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: false, strict: true, tokens: true });
  } catch (_) {
    throw new UsageError('unknown or malformed argument (see --help)');
  }
  const seen = parsed.tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  if (parsed.values.check && parsed.values.write) throw new UsageError('--check and --write exclude each other');
  return parsed.values;
}

/** `io.root`, `io.artifactRoot` and `io.manifestPath` exist for the tests; the CLI always uses its own checkout. */
export async function main(argv, io = {}) {
  const out = io.writeOut || ((l) => process.stdout.write(l + '\n'));
  const err = io.writeErr || ((l) => process.stderr.write(l + '\n'));
  const root = io.root || TOOL_ROOT;
  const path = io.manifestPath || MANIFEST_PATH;
  let json = argv.includes('--json');
  try {
    const flags = parse(argv);
    json = !!flags.json;
    if (flags.help) {
      out(USAGE);
      return 0;
    }
    const actual = flags['clean-copy'] ? await computeFromCleanCopy(root) : computeManifest({ root, artifactRoot: io.artifactRoot || root });
    const source = flags['clean-copy'] ? 'clean copy' : 'out/';
    if (flags.write) {
      assertFrozen(actual);
      const text = serializeManifest(actual);
      parseManifest(text); // never write something --check would refuse to read
      const tmp = `${path}.${process.pid}.tmp`;
      try {
        writeFileSync(tmp, text, { flag: 'wx' });
        renameSync(tmp, path);
      } catch (_) {
        rmSync(tmp, { force: true });
        throw new ManifestError(`cannot write ${MANIFEST_NAME}`);
      }
      out(json ? JSON.stringify({ ok: true, action: 'write', source, manifestSha256: sha256(text) }) : `wrote ${MANIFEST_NAME} (sha256 ${sha256(text)})`);
      return 0;
    }
    const pinned = loadManifest(path);
    const drift = diffManifests(pinned.manifest, actual);
    if (drift.length) throw new ManifestError(`build differs from ${MANIFEST_NAME}: ${drift.join(', ')}`);
    out(json
      ? JSON.stringify({ ok: true, action: 'check', source, manifestSha256: pinned.sha256, contracts: actual.contracts.length })
      : `ok: ${actual.contracts.length} contracts, compiler settings and src/ match ${MANIFEST_NAME} (sha256 ${pinned.sha256}, from ${source})`);
    return 0;
  } catch (e) {
    const known = e instanceof UsageError || e instanceof ManifestError;
    const message = sanitizeLine(known ? e.message : 'unexpected failure', 600);
    if (json) out(JSON.stringify({ ok: false, error: message }));
    err('Error: ' + message);
    return e instanceof UsageError ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
