#!/usr/bin/env node
// gen-surface.mjs - snapshot the SDK's export names into sdk/surface.json, or check that the snapshot is current.
// Reads and writes that one file, nothing else: no network, no keys.
// Exit codes: 0 = ok, 1 = drift or runtime error, 2 = usage. In no audit wave: needs an owner decision before real use.
// Licence: MIT.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sdk from './index.mjs';

const FILE = fileURLToPath(new URL('./surface.json', import.meta.url));
export const USAGE = [
  'usage: node sdk/gen-surface.mjs --write | --check',
  '  --write  rewrite sdk/surface.json from the exports of sdk/index.mjs',
  '  --check  exit 1 if sdk/surface.json is out of date',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');

/** {namespace: sorted export names}, namespaces sorted. */
export function currentSurface() {
  return Object.fromEntries(Object.keys(sdk).sort().map((n) => [n, Object.keys(sdk[n]).sort()]));
}

const render = () => JSON.stringify(currentSurface(), null, 2) + '\n';

export function checkSurface(text) {
  return text === render();
}

export function main(argv, io = {}) {
  const out = io.writeOut || ((l) => process.stdout.write(l + '\n'));
  const err = io.writeErr || ((l) => process.stderr.write(l + '\n'));
  const read = io.read || (() => readFileSync(FILE, 'utf8'));
  const write = io.write || ((t) => writeFileSync(FILE, t));
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    out(USAGE);
    return 0;
  }
  if (argv.length !== 1 || (argv[0] !== '--write' && argv[0] !== '--check')) {
    err('Error: give exactly one of --write or --check (see --help)');
    return 2;
  }
  try {
    if (argv[0] === '--write') {
      write(render());
      out('wrote sdk/surface.json');
      return 0;
    }
    if (checkSurface(read())) {
      out('sdk/surface.json is current');
      return 0;
    }
    err('Error: sdk/surface.json is out of date. Run: node sdk/gen-surface.mjs --write');
    return 1;
  } catch (_) {
    err('Error: could not read or write sdk/surface.json. Run: node sdk/gen-surface.mjs --write');
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
