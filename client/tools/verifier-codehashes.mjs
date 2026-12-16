#!/usr/bin/env node
// verifier-codehashes.mjs - print (or check, or write) the tiers.json entries of the four Phase-1 verifiers.
//
// The verifiers are stateless and have no immutables, so their runtime code is exactly the `deployedBytecode` that
// `forge build` writes to out/<Name>.sol/<Name>.json (foundry.toml: solc 0.8.28, shanghai, bytecode_hash = none,
// cbor_metadata = false: the output is deterministic). The hash is computed with the client's own keccak.js, the same
// function the browser uses on eth_getCode output, so a match here is a match in the client.
//
//   node tools/verifier-codehashes.mjs              print the entries as JSON
//   node tools/verifier-codehashes.mjs --check      exit 1 if client/tiers.json differs from a fresh forge build
//   node tools/verifier-codehashes.mjs --write      rewrite the four entries in client/tiers.json (others untouched)
//
// Run `forge build` first. Licence: MIT.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PHASE1_VERIFIERS, runtimeCodehash } from './phase1.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const TIERS_PATH = resolve(here, '..', 'tiers.json');

/** The tiers.json entry for each Phase-1 verifier. `audited` is always false: nothing here has been audited. */
export function phase1Entries(root) {
  return PHASE1_VERIFIERS.map((v) => ({
    name: v.name,
    codehash: runtimeCodehash(v.name, root),
    source: `src/falsifiers/${v.name}.sol (forge build: solc 0.8.28, shanghai, optimizer 20000 runs, bytecode_hash none; runtime code = deployedBytecode, no immutables)`,
    audited: false,
    tier: v.label,
    insiderProvable: v.insiderProvable,
    flipContestable: v.flipContestable,
    claimKind: v.claimKind,
  }));
}

/** Replace entries of the same name in `tiers.verifiers`, append the missing ones, keep every other entry in place. */
export function mergeVerifiers(tiers, entries) {
  const out = { ...tiers, verifiers: [...(tiers.verifiers || [])] };
  for (const e of entries) {
    const i = out.verifiers.findIndex((x) => x && x.name === e.name);
    if (i >= 0) out.verifiers[i] = e;
    else out.verifiers.push(e);
  }
  return out;
}

/** Differences between the shipped file and a fresh build: [] when they agree. */
export function diffVerifiers(tiers, entries) {
  const problems = [];
  for (const e of entries) {
    const have = (tiers.verifiers || []).find((x) => x && x.name === e.name);
    if (!have) {
      problems.push(`${e.name}: missing from tiers.json`);
      continue;
    }
    for (const k of Object.keys(e)) {
      if (JSON.stringify(have[k]) !== JSON.stringify(e[k])) problems.push(`${e.name}: ${k} is ${JSON.stringify(have[k])}, a fresh build gives ${JSON.stringify(e[k])}`);
    }
  }
  return problems;
}

function main(argv) {
  const entries = phase1Entries();
  if (argv.includes('--check')) {
    const problems = diffVerifiers(JSON.parse(readFileSync(TIERS_PATH, 'utf8')), entries);
    if (problems.length) {
      console.error('tiers.json is out of date with the forge build:\n  ' + problems.join('\n  ') + '\nrun: node tools/verifier-codehashes.mjs --write');
      return 1;
    }
    console.log('tiers.json matches the forge build (' + entries.length + ' Phase-1 verifiers).');
    return 0;
  }
  if (argv.includes('--write')) {
    const merged = mergeVerifiers(JSON.parse(readFileSync(TIERS_PATH, 'utf8')), entries);
    writeFileSync(TIERS_PATH, JSON.stringify(merged, null, 2) + '\n');
    console.log('wrote ' + entries.length + ' verifier entries to ' + TIERS_PATH);
    return 0;
  }
  console.log(JSON.stringify(entries, null, 2));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error('error: ' + e.message);
    process.exitCode = 1;
  }
}
