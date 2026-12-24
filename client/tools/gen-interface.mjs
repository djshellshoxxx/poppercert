#!/usr/bin/env node
// gen-interface.mjs - write the interface reference for the frozen core from the Foundry build artifacts in out/:
// docs/reference/abi/<Contract>.abi.json and docs/reference/interface.md. Reads artifacts and writes only those files;
// it never touches a network, a key or a transaction. An *.abi.json in that abi/ directory that it no longer writes fails
// --check and stops --write; --write --prune removes such files, and nothing else.
// Exit codes: 0 = ok, 1 = stale or failed, 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signature, selector, topic0 } from '../js/abi.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DOC = resolve(root, 'docs', 'reference', 'interface.md');
const ABI_DIR = resolve(root, 'docs', 'reference', 'abi');
const abiFile = (name) => resolve(ABI_DIR, `${name}.abi.json`);

/** The frozen core. Extensions are deliberately absent for now. */
export const CONTRACTS = Object.freeze([
  { name: 'PopperRegistry', source: 'src/PopperRegistry.sol' },
  { name: 'IFalsifier', source: 'src/interfaces/IFalsifier.sol' },
  { name: 'CanaryPreimageFalsifier', source: 'src/falsifiers/CanaryPreimageFalsifier.sol' },
  { name: 'KeyCompromiseFalsifier', source: 'src/falsifiers/KeyCompromiseFalsifier.sol' },
  { name: 'SignedReleaseFalsifier', source: 'src/falsifiers/SignedReleaseFalsifier.sol' },
  { name: 'OnChainInvariantFalsifier', source: 'src/falsifiers/OnChainInvariantFalsifier.sol' },
]);

export const USAGE = [
  'gen-interface: write or check docs/reference/interface.md and docs/reference/abi/*.abi.json from out/.',
  '',
  '  node client/tools/gen-interface.mjs --write    rewrite the generated files (run forge build first)',
  '  node client/tools/gen-interface.mjs --write --prune',
  '                                                 also remove *.abi.json files in docs/reference/abi/ that are no longer generated',
  '  node client/tools/gen-interface.mjs --check    exit 1 if a committed file is stale or an *.abi.json there is not generated',
  '  node client/tools/gen-interface.mjs --help',
  '',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');

/* ---- who may call: every state-changing registry function needs an entry, so a new one cannot slip in unlabelled */

const WRITE_CALLERS = Object.freeze({
  createBond: 'anyone; the caller becomes the claimant for good',
  topUp: 'anyone; the added stake belongs to the claimant',
  skimYield: 'anyone',
  harvestYield: 'claimant only',
  initiateUnbond: 'claimant only; cannot be undone',
  settle: 'anyone',
  commitChallenge: 'anyone; the caller is the hunter',
  revealAndFalsify: 'only the hunter who committed (the sender is part of the commit hash)',
  resolveCommit: 'anyone',
  withdrawShares: "anyone, but it only spends the caller's own share credit",
  withdrawEth: "anyone, but it only spends the caller's own ETH credit",
  sweepFees: 'anyone; always pays FEE_SINK',
});

const READ_NOTES = Object.freeze({
  commitHashOf: 'anyone (read); compute it locally, never send a real proofDigest and salt to an RPC',
  isFalsified: 'anyone (read); never send a real unrevealed proof to an RPC',
});

/* ---- ABI normalisation: stable key order, no compiler-specific internalType */

function slimParam(p) {
  const o = { name: p.name ?? '', type: p.type };
  if (p.components) o.components = p.components.map(slimParam);
  if (p.indexed !== undefined) o.indexed = p.indexed;
  return o;
}

function slimItem(i) {
  const o = { type: i.type };
  if (i.name !== undefined) o.name = i.name;
  o.inputs = (i.inputs ?? []).map(slimParam);
  if (i.outputs) o.outputs = i.outputs.map(slimParam);
  if (i.stateMutability) o.stateMutability = i.stateMutability;
  if (i.anonymous !== undefined) o.anonymous = i.anonymous;
  return o;
}

const TYPES = ['constructor', 'function', 'event', 'error'];
const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function normalise(name, artifact) {
  if (!Array.isArray(artifact?.abi)) throw new Error(`${name}: artifact has no abi`);
  for (const i of artifact.abi) if (!TYPES.includes(i.type)) throw new Error(`${name}: unexpected ABI item type`);
  const items = artifact.abi.map(slimItem);
  items.sort((a, b) => TYPES.indexOf(a.type) - TYPES.indexOf(b.type) || order(signature(a), signature(b)));

  // Cross-check our keccak selectors against solc's own list, in both directions.
  const ids = artifact.methodIdentifiers ?? {};
  const functions = items.filter((i) => i.type === 'function');
  if (functions.length !== Object.keys(ids).length) throw new Error(`${name}: function count differs from methodIdentifiers`);
  for (const f of functions) {
    if (`0x${ids[signature(f)]}` !== selector(f)) throw new Error(`${name}: selector mismatch for ${signature(f)}`);
  }
  return items;
}

/* ---- markdown */

function paramText(p, indexed) {
  const type = p.components ? `(${p.components.map((c) => paramText(c)).join(', ')})${p.type.slice('tuple'.length)}` : p.type;
  return [type, indexed && p.indexed ? 'indexed' : '', p.name].filter(Boolean).join(' ');
}

const list = (params, indexed) => (params ?? []).map((p) => paramText(p, indexed)).join(', ');

function callerFor(contract, f) {
  const read = f.stateMutability === 'view' || f.stateMutability === 'pure';
  if (read) return READ_NOTES[f.name] ?? 'anyone (read)';
  if (contract !== 'PopperRegistry' || !WRITE_CALLERS[f.name]) throw new Error(`${contract}: no caller rule for ${f.name}`);
  return WRITE_CALLERS[f.name];
}

function table(head, rows) {
  return [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
}

function contractSection({ name, source }, items) {
  const of = (type) => items.filter((i) => i.type === type);
  const parts = [`## ${name}`, `Source: \`${source}\`. ABI: [abi/${name}.abi.json](abi/${name}.abi.json).`];
  for (const c of of('constructor')) parts.push(`Constructor: \`constructor(${list(c.inputs)})\``);

  parts.push('### Functions', table(['Function', 'Selector', 'Mutability', 'Who may call'], of('function').map((f) => {
    const returns = f.outputs?.length ? ` returns (${list(f.outputs)})` : '';
    return [`\`${f.name}(${list(f.inputs)})${returns}\``, `\`${selector(f)}\``, f.stateMutability, callerFor(name, f)];
  })));

  if (of('event').length) {
    parts.push('### Events', table(['Event', 'topic0', 'Indexed fields'], of('event').map((e) => {
      if (e.anonymous) throw new Error(`${name}: anonymous events are not handled`);
      return [`\`${e.name}(${list(e.inputs, true)})\``, `\`${topic0(e)}\``, e.inputs.filter((i) => i.indexed).map((i) => i.name).join(', ') || 'none'];
    })));
  }
  if (of('error').length) {
    parts.push('### Errors', table(['Error', 'Selector'], of('error').map((e) => [`\`${e.name}(${list(e.inputs)})\``, `\`${selector(e)}\``])));
  }
  return parts.join('\n\n');
}

const PREFACE = `# PopperCert interface reference

<!-- GENERATED by client/tools/gen-interface.mjs from out/*.json. DO NOT EDIT BY HAND. -->

Functions, events and custom errors of the frozen core: the registry, the \`IFalsifier\` interface and the four Phase-1 verifiers. Extension contracts (\`extensions/\`) are not covered for now, because some of them are still changing.

A bond that has not been falsified is never proof that its claim is true, and this page is a lookup table, not an audit.

## How to read this

- **Units.** \`assets\` values are base units of the vault's underlying token. Payouts, \`shares\` and share credits are ERC-4626 vault shares, not the underlying. Commit deposits and ETH credits are wei. \`topUp\` and \`harvestYield\` return vault shares; \`withdrawShares\` \`amount\` is vault shares and \`withdrawEth\` \`amount\` is wei. \`survivalCapitalSeconds\` is underlying base units multiplied by seconds. Timestamps are unix seconds, and durations (unbonding period, commit and reveal windows) are plain seconds.
- **Selector** is the first 4 bytes of keccak-256 of the canonical signature (types only, no names). **topic0** is the whole hash for an event. Indexed fields are the following topics, in order; the other fields are in the log data.
- **Who may call** is what the contract enforces about the caller. It says nothing about whether the call will succeed: state, timing and amounts are checked too.
- **Client code.** The generated ABI in \`client/js/registry-abi.js\` is a read-only subset (no write functions, no events). The write signatures live in \`client/js/tx-export.js\` (\`WRITE_ABI\`).
- **Verifier errors.** When the registry calls a verifier during a reveal, a revert inside the verifier reaches the caller as \`VerifierCallFailed()\`, not as the verifier's own error.

To regenerate after \`forge build\`: \`node client/tools/gen-interface.mjs --write\`.`;

/** Every generated file as [path, text]. Throws before anything is written if any artifact is off. */
function build(readArtifact) {
  const files = [];
  const sections = [];
  for (const c of CONTRACTS) {
    const items = normalise(c.name, readArtifact(c));
    files.push([abiFile(c.name), JSON.stringify(items, null, 2) + '\n']);
    sections.push(contractSection(c, items));
  }
  files.push([DOC, [PREFACE, ...sections].join('\n\n') + '\n']);
  return files;
}

/* ---- command line */

/** *.abi.json entries (not directories) in the abi directory that this run does not write. Any other read error is thrown. */
function orphans(files) {
  let entries;
  try {
    entries = readdirSync(ABI_DIR, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw new Error('cannot list docs/reference/abi');
  }
  const written = new Set(files.map(([f]) => f));
  return entries.filter((e) => !e.isDirectory() && e.name.endsWith('.abi.json')).map((e) => resolve(ABI_DIR, e.name)).filter((f) => !written.has(f)).sort();
}

const shown = (f) => f.slice(root.length + 1).replace(/[^\x20-\x7e]/g, '?');

function loadArtifact({ name, source }) {
  let artifact;
  try {
    artifact = JSON.parse(readFileSync(resolve(root, 'out', `${name}.sol`, `${name}.json`), 'utf8'));
  } catch {
    throw new Error(`cannot read the ${name} artifact; run forge build first`);
  }
  if (artifact.metadata?.settings?.compilationTarget?.[source] !== name) throw new Error(`${name}: artifact was not built from ${source}`);
  return artifact;
}

export function main(argv, io = {}) {
  const out = io.writeOut ?? ((l) => process.stdout.write(l + '\n'));
  const err = io.writeErr ?? ((l) => process.stderr.write(l + '\n'));
  const readFile = io.readFile ?? ((f) => readFileSync(f, 'utf8'));
  const writeFile = io.writeFile ?? ((f, text) => {
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, text);
  });
  const prune = argv.length === 2 && argv.includes('--prune') && argv.includes('--write');
  const mode = prune ? '--write' : argv.length === 1 ? argv[0] : null;
  if (!['--write', '--check', '--help'].includes(mode)) {
    err('Error: give exactly one of --write, --check or --help (--prune goes only with --write)');
    return 2;
  }
  if (mode === '--help') {
    out(USAGE);
    return 0;
  }
  try {
    const files = build(io.readArtifact ?? loadArtifact);
    const extra = orphans(files);
    if (mode === '--write') {
      // Refused before anything is written, so a run that cannot finish changes nothing.
      if (extra.length && !prune) {
        for (const f of extra) err(`${shown(f)} is not generated any more`);
        err('Error: nothing was written; run: node client/tools/gen-interface.mjs --write --prune');
        return 1;
      }
      for (const [f, text] of files) writeFile(f, text);
      for (const f of extra) {
        unlinkSync(f);
        out(`removed ${shown(f)}`);
      }
      out(`wrote ${files.length} files`);
      return 0;
    }
    const stale = files.filter(([f, text]) => {
      try {
        return readFile(f) !== text;
      } catch {
        return true;
      }
    });
    for (const [f] of stale) err(`${f.slice(root.length + 1)} is stale; run: node client/tools/gen-interface.mjs --write`);
    for (const f of extra) err(`${shown(f)} is not generated any more; run: node client/tools/gen-interface.mjs --write --prune`);
    if (stale.length || extra.length) return 1;
    out('interface reference is up to date');
    return 0;
  } catch (e) {
    err(`Error: ${e.message}`);
    return 1;
  }
}

// Real paths, so a symlinked start still runs: the check in tools/lib/is-main.mjs, inline because a test runs a copy of this file without tools/.
// A path that does not resolve matches nothing, not even another path that does not resolve.
export function isEntry(started, self) {
  const real = (p) => { try { return realpathSync(p); } catch { return null; } };
  const mine = started ? real(started) : null;
  return mine !== null && mine === real(self);
}
if (isEntry(process.argv[1], fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
