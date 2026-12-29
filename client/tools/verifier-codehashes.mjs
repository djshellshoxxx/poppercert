#!/usr/bin/env node
// verifier-codehashes.mjs - print (or check, or write) the shipped core and extension entries in tiers.json.
//
// The verifiers are stateless and have no immutables, so their runtime code is exactly the `deployedBytecode` that
// `forge build` writes to out/<Name>.sol/<Name>.json (foundry.toml: solc 0.8.28, shanghai, bytecode_hash = none,
// cbor_metadata = false: the output is deterministic). The hash is computed with the client's own keccak.js, the same
// function the browser uses on eth_getCode output, so a match here is a match in the client.
//
// Only the four Phase-1 codehashes are HARDCODED in the client (client/js/phase1.js, generated here): that table is what
// gives the four Phase-1 verifiers their INSIDER-PROVABLE / FLIP-CONTESTABLE class and claim decoder no matter what the
// (non-authoritative, host-controlled) tiers.json says, so tiers.json can add information but never remove a flag.
//
//   node tools/verifier-codehashes.mjs              print the entries as JSON
//   node tools/verifier-codehashes.mjs --check      exit 1 if client/tiers.json OR the hardcoded js/phase1.js differs from a fresh forge build
//   node tools/verifier-codehashes.mjs --write      rewrite shipped entries in client/tiers.json (others untouched) and regenerate js/phase1.js
// Anything else prints the usage and exits 2, so that a misspelled --check cannot pass for a check that found nothing.
//
// Run `forge build` and `FOUNDRY_PROFILE=extensions forge build` first. Licence: MIT.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../../tools/lib/is-main.mjs';
import { PHASE1_VERIFIERS, EXTENSION_VERIFIERS, runtimeCodehash } from './phase1.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const TIERS_PATH = resolve(here, '..', 'tiers.json');
export const PHASE1_MODULE_PATH = resolve(here, '..', 'js', 'phase1.js');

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
    claimClass: v.claimClass,
    needsPublicData: v.needsPublicData,
  }));
}

/** Non-authoritative extension verifier entries for tiers.json (NOT hardcoded in js/phase1.js). */
export function extensionEntries(root) {
  return EXTENSION_VERIFIERS.map((v) => ({
    name: v.name,
    codehash: runtimeCodehash(v.name, root, v.outDir),
    source: `${v.sourcePath} (${v.buildCmd}: solc 0.8.28, shanghai, optimizer 20000 runs, bytecode_hash none; runtime code = deployedBytecode, no immutables)`,
    audited: false,
    tier: v.label,
    insiderProvable: v.insiderProvable,
    flipContestable: v.flipContestable,
    claimKind: v.claimKind,
    claimClass: v.claimClass,
    needsPublicData: v.needsPublicData,
  }));
}

/** All shipped verifier entries for client/tiers.json (4 Phase-1 core + non-authoritative extension verifiers). */
export function shippedEntries(root) {
  return [...phase1Entries(root), ...extensionEntries(root)];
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

/** The hardcoded client table for these entries: codehash -> the facts the client must not take from tiers.json. */
export function phase1Table(entries) {
  return Object.fromEntries(entries.map((e) => [e.codehash, {
    name: e.name,
    claimKind: e.claimKind,
    claimClass: e.claimClass,
    needsPublicData: e.needsPublicData,
    insiderProvable: e.insiderProvable,
    flipContestable: e.flipContestable,
  }]));
}

/** Source text of client/js/phase1.js for a table (see phase1Table). */
export function renderPhase1Module(table) {
  const lines = Object.entries(table).map(([hash, t]) => `  '${hash}': Object.freeze({ name: '${t.name}', claimKind: '${t.claimKind}', claimClass: '${t.claimClass}', needsPublicData: ${t.needsPublicData}, insiderProvable: ${t.insiderProvable}, flipContestable: ${t.flipContestable} }),`);
  return `// phase1.js - GENERATED by tools/verifier-codehashes.mjs --write from a forge build; do not edit by hand.
// The runtime codehashes of the four Phase-1 verifiers, HARDCODED in the client. tiers.json is hosted next to the page, so
// whoever hosts the page controls it: it must never be able to take a risk flag or a claim decoder away from these four.
// tiers.js reads this table first (by locally computed codehash) and treats tiers.json only as an ADDITIVE layer.
// \`node tools/verifier-codehashes.mjs --check\` fails when this table differs from the forge build. Licence: MIT.

export const PHASE1_BY_CODEHASH = Object.freeze({
${lines.join('\n')}
});
`;
}

/** Differences between the hardcoded client table and a fresh build: [] when they agree (same codehashes, same facts). */
export function diffPhase1Table(actual, entries) {
  const problems = [];
  const want = phase1Table(entries);
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  for (const [hash, w] of Object.entries(want)) {
    if (!has(actual, hash)) {
      problems.push(`${w.name}: codehash ${hash} is not in the hardcoded table (js/phase1.js)`);
      continue;
    }
    for (const k of Object.keys(w)) {
      if (actual[hash][k] !== w[k]) problems.push(`${w.name}: hardcoded ${k} is ${JSON.stringify(actual[hash][k])}, a fresh build gives ${JSON.stringify(w[k])}`);
    }
  }
  for (const [hash, a] of Object.entries(actual)) {
    if (!has(want, hash)) problems.push(`${a.name}: hardcoded codehash ${hash} is not a Phase-1 verifier codehash of the forge build`);
  }
  return problems;
}

const USAGE = 'usage: node client/tools/verifier-codehashes.mjs [--check | --write | --help]   (no argument prints the entries)';

async function main(argv) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    console.log(USAGE);
    return 0;
  }
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== '--check' && argv[0] !== '--write')) {
    console.error(USAGE);
    return 2;
  }
  const coreEntries = phase1Entries();
  const entries = shippedEntries();
  if (argv.includes('--check')) {
    // Imported only here so that --write can regenerate a missing or stale js/phase1.js.
    const { PHASE1_BY_CODEHASH } = await import('../js/phase1.js');
    const problems = [
      ...diffVerifiers(JSON.parse(readFileSync(TIERS_PATH, 'utf8')), entries),
      ...diffPhase1Table(PHASE1_BY_CODEHASH, coreEntries),
    ];
    if (problems.length) {
      console.error('tiers.json / js/phase1.js are out of date with the forge build:\n  ' + problems.join('\n  ') + '\nrun: node tools/verifier-codehashes.mjs --write');
      return 1;
    }
    console.log('tiers.json (' + entries.length + ' verifiers: ' + coreEntries.length + ' Phase-1 + ' + (entries.length - coreEntries.length) + ' extension) and the hardcoded js/phase1.js table (' + coreEntries.length + ' Phase-1 verifiers) match the forge build.');
    return 0;
  }
  if (argv.includes('--write')) {
    const merged = mergeVerifiers(JSON.parse(readFileSync(TIERS_PATH, 'utf8')), entries);
    writeFileSync(TIERS_PATH, JSON.stringify(merged, null, 2) + '\n');
    writeFileSync(PHASE1_MODULE_PATH, renderPhase1Module(phase1Table(coreEntries)));
    console.log('wrote ' + entries.length + ' verifier entries to ' + TIERS_PATH + ' and the hardcoded table (' + coreEntries.length + ' Phase-1) to ' + PHASE1_MODULE_PATH);
    return 0;
  }
  console.log(JSON.stringify(entries, null, 2));
  return 0;
}

if (isMain(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (e) {
    console.error('error: ' + e.message);
    process.exitCode = 1;
  }
}
