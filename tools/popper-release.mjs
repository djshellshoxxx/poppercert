#!/usr/bin/env node
// popper-release.mjs - zero-dependency, local-only helper for popper-release-manifest/v1: hash release artifacts into a manifest, and
// check artifacts against one. The format, its validation and the Merkle root are client/js/release-manifest.js; nothing here is a
// second copy of them. No network, no key, nothing signed or sent. A manifest says which bytes a release is, not that they are safe
// or that any claim about them is true.
// In no audit wave: needs an owner decision before real use.
//
// Exit codes: 0 = ok, 1 = a changed or unlisted artifact, or a file error, 2 = usage error. Licence: MIT.

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak256Hex } from '../client/js/keccak.js';
import {
  HASH_ALGORITHMS, ManifestError, MANIFEST_SCHEMA, manifestRoot, MAX_MANIFEST_BYTES, MAX_MANIFEST_ENTRIES, MAX_NAME_CHARS,
  MAX_VERSION_CHARS, parseManifest, serializeManifest,
} from '../client/js/release-manifest.js';
import { AUDIT_NOTE, CliError, parseStrict, readRegular, runCli, UsageError, writeNew } from './popper-claim-doc.mjs';

/** keccak256 is computed in memory in plain JS, so artifacts are capped. */
export const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;

export const USAGE = [
  'popper-release: make a release manifest from files, or check files against one. Local only: no network, never signs.',
  '',
  '  node tools/popper-release.mjs create --algorithm <sha256|keccak256> --entry name@version=path [--entry ...] --out <new file> [--json]',
  '  node tools/popper-release.mjs check  --manifest <file> --entry name@version=path [--entry ...] [--json]',
  '',
  `Only regular files are hashed (no symlinks, no directories), at most ${MAX_ARTIFACT_BYTES} bytes each. One entry per (name, version): give`,
  'every artifact and platform its own name. The name may contain @ (the last @ before = starts the version), but not =.',
  'check looks only at the entries you give; it says how many manifest entries it did not look at.',
  'The manifest root does not bind hashAlgorithm: publish the manifest itself. Check it with popper-claim manifest verify.',
  'A matching artifact is the listed file. That does not make it safe, and it does not make any claim about it true.',
  'Exit codes: 0 = ok, 1 = a changed or unlisted artifact, or a file error, 2 = usage error.',
  AUDIT_NOTE,
].join('\n');

const FLAGS = {
  algorithm: { type: 'string' }, out: { type: 'string' }, manifest: { type: 'string' }, entry: { type: 'string', multiple: true },
};

/** "name@version=path" -> parts. Messages name the entry by position, never by its text. */
function parseEntry(text, i) {
  const eq = text.indexOf('=');
  const label = text.slice(0, eq);
  const at = label.lastIndexOf('@');
  const e = { name: label.slice(0, at), version: label.slice(at + 1), path: text.slice(eq + 1) };
  const ok = (s, max) => s.length > 0 && s.length <= max && /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(s);
  if (eq < 0 || at < 0 || e.path === '' || !ok(e.name, MAX_NAME_CHARS) || !ok(e.version, MAX_VERSION_CHARS)) {
    throw new UsageError(`--entry ${i + 1} must be name@version=path, with a printable ASCII name and version`);
  }
  return e;
}

function entriesOf(flags) {
  const list = flags.entry ?? [];
  if (list.length === 0) throw new UsageError('give at least one --entry name@version=path');
  if (list.length > MAX_MANIFEST_ENTRIES) throw new UsageError(`more than ${MAX_MANIFEST_ENTRIES} entries`);
  const entries = list.map(parseEntry);
  const pairs = new Set();
  entries.forEach((e, i) => {
    const pair = JSON.stringify([e.name, e.version]);
    if (pairs.has(pair)) throw new UsageError(`--entry ${i + 1} repeats a name and version; give every artifact and platform its own name`);
    pairs.add(pair);
  });
  return entries;
}

function hashFile(algorithm, path, i) {
  const bytes = readRegular(path, MAX_ARTIFACT_BYTES, `the file of --entry ${i + 1}`, { noFollow: true });
  return algorithm === 'sha256' ? '0x' + createHash('sha256').update(bytes).digest('hex') : keccak256Hex(bytes);
}

function runCreate(flags) {
  if (!HASH_ALGORITHMS.includes(flags.algorithm)) throw new UsageError(`--algorithm must be one of ${HASH_ALGORITHMS.join(', ')}`);
  if (flags.out === undefined) throw new UsageError('--out is required');
  const entries = entriesOf(flags).map((e, i) => ({ name: e.name, version: e.version, hash: hashFile(flags.algorithm, e.path, i) }));
  const manifest = { schema: MANIFEST_SCHEMA, hashAlgorithm: flags.algorithm, entries };
  const text = serializeManifest(manifest); // validates labels, duplicates and size
  if (text.length > MAX_MANIFEST_BYTES) throw new CliError(`the manifest would be larger than ${MAX_MANIFEST_BYTES} bytes`);
  const root = manifestRoot(manifest);
  writeNew(flags.out, text);
  return {
    ok: true, root, hashAlgorithm: flags.algorithm, entries: entries.length,
    lines: [
      'Manifest root:', root, '',
      `${entries.length} entries written to the --out file (${flags.algorithm}). Publish exactly those bytes.`,
      'The root says which files are listed, not that they are safe. ' + AUDIT_NOTE,
    ],
  };
}

function runCheck(flags) {
  if (flags.manifest === undefined) throw new UsageError('--manifest is required');
  const wanted = entriesOf(flags);
  const m = parseManifest(Buffer.from(readRegular(flags.manifest, MAX_MANIFEST_BYTES, '--manifest')).toString('utf8'));
  const results = wanted.map((w, i) => {
    const listed = m.entries.find((e) => e.name === w.name && e.version === w.version);
    const status = !listed ? 'not-listed' : hashFile(m.hashAlgorithm, w.path, i) === listed.hash ? 'match' : 'changed';
    return { name: w.name, version: w.version, status };
  });
  const failed = results.filter((r) => r.status !== 'match').length;
  const notChecked = m.entries.length - results.filter((r) => r.status !== 'not-listed').length;
  const root = manifestRoot(m);
  const words = { match: 'MATCH', changed: 'CHANGED (not the listed bytes)', 'not-listed': 'NOT LISTED in the manifest' };
  return {
    ok: failed === 0,
    ...(failed ? { error: `${failed} of ${results.length} entries did not match` } : {}),
    root, hashAlgorithm: m.hashAlgorithm, results, notChecked,
    lines: [
      ...results.map((r) => `${r.name} ${r.version}: ${words[r.status]}`),
      `Manifest root: ${root}  (compare it with the root in the bonded claim)`,
      ...(notChecked ? [`${notChecked} manifest entries were not checked (no --entry given for them).`] : []),
      'A match says the file is the listed one, not that it is safe. ' + AUDIT_NOTE,
    ],
  };
}

async function handle(argv) {
  const { values: flags, positionals } = parseStrict(argv, FLAGS);
  if (flags.help) return { help: USAGE };
  const [name, ...rest] = positionals;
  if ((name !== 'create' && name !== 'check') || rest.length) throw new UsageError('expected one command: create or check (see --help)');
  const allowed = name === 'create' ? ['algorithm', 'entry', 'out'] : ['manifest', 'entry'];
  const extra = Object.keys(flags).find((k) => k !== 'json' && !allowed.includes(k));
  if (extra) throw new UsageError(`--${extra} does not apply to ${name}`);
  try {
    return name === 'create' ? runCreate(flags) : runCheck(flags);
  } catch (e) {
    // the library's message for a repeated pair quotes the two labels
    if (e instanceof ManifestError && e.code === 'DUPLICATE') throw new CliError('the manifest has a repeated (name, version) pair or JSON key');
    throw e;
  }
}

export const main = (argv, io = {}) => runCli(argv, io, handle);

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
