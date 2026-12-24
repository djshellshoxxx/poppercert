// docs-lifecycles.test.js - docs/guides/trust-model.md and docs/guides/lifecycles.md against the code they describe: constants,
// state names, source line references, links and the wording rules. Lives in client/test so that it also runs for pull requests that
// only touch documentation. Reads files only; needs no forge build. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOND_STATES } from '../js/storage-layout.js';
import * as certificate from '../js/certificate.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path) => readFileSync(resolve(ROOT, path), 'utf8');

const DOC_PATHS = ['docs/guides/trust-model.md', 'docs/guides/lifecycles.md'];
const DOCS = DOC_PATHS.map((path) => ({ path, text: read(path) }));
const LIFECYCLES = DOCS[1].text;
const REGISTRY = read('src/PopperRegistry.sol');
const DESIGN = 'docs/superpowers/specs/2026-12-16-popper-core-design.md';

/* ------------------------------------------------------------------ helpers */

const UNITS = { seconds: 1n, minutes: 60n, hours: 3600n, days: 86400n };

/** Value of a Solidity constant initialiser of the few shapes used in src/. Throws on anything else: a guess would hide drift. */
function evaluate(expr) {
  let m;
  if ((m = /^([\d_]+)(?: (seconds|minutes|hours|days))?$/.exec(expr))) return BigInt(m[1].replaceAll('_', '')) * (m[2] ? UNITS[m[2]] : 1n);
  if ((m = /^type\(uint(\d+)\)\.max$/.exec(expr))) return (1n << BigInt(m[1])) - 1n;
  if (/^0x[0-9a-fA-F]{40}$/.test(expr)) return expr;
  throw new Error('unsupported constant expression');
}

/** name -> value for constants of the given visibility. */
function constantsOf(source, visibility) {
  const out = new Map();
  for (const m of source.matchAll(/^\s*(?:uint\d+|address) (public|internal|private) constant (\w+) = ([^;]+);/gm)) {
    if (visibility.includes(m[1])) out.set(m[2], evaluate(m[3]));
  }
  return out;
}

const CONSTANTS = constantsOf(REGISTRY, ['public']);
const LIMITS = new Map();
for (const file of ['libraries/SafeCalls.sol', 'libraries/MerkleLib.sol', 'falsifiers/CanaryPreimageFalsifier.sol', 'falsifiers/OnChainInvariantFalsifier.sol']) {
  for (const m of read(`src/${file}`).matchAll(/uint256 (?:public|internal) constant (\w+) = ([\d_]+);/g)) LIMITS.set(m[1], evaluate(m[2]));
}
const IMMUTABLES = [...REGISTRY.matchAll(/ public immutable (\w+);/g)].map((m) => m[1]);

/** Rows of a table that start with a `NAME` cell, as arrays of trimmed cells. */
const namedRows = (text) =>
  text.split('\n').filter((l) => /^\| `[A-Z_]+` \|/.test(l)).map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));

/** Markdown without code fences, with links reduced to their text and link texts of citations ("name L12") dropped. */
const prose = (text) =>
  text.replace(/```[\s\S]*?```/g, '').replace(/\[[^\]]*\]\([^)]*#L\d+[^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');

const links = (text) => [...text.replace(/```[\s\S]*?```/g, '').matchAll(/\[([^\]]*)\]\(([^)\s]*)\)/g)].map((m) => ({ label: m[1], target: m[2] }));

/** Heading anchors as GitHub makes them. */
const slugs = (text) =>
  new Set([...text.matchAll(/^#+ (.+)$/gm)].map((m) => m[1].trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-')));

/** Lines inside code fences: diagram labels are read like prose, so the wording and value rules hold there too. */
const fenced = (text) => [...text.matchAll(/```\w*\n([\s\S]*?)```/g)].flatMap((m) => m[1].split('\n'));

/** Clauses, table cells and diagram lines that use a forbidden word without a negation of their own. */
function unnegatedClaims(text) {
  return [...prose(text).replace(/\n(?!\n|\||[-*#])/g, ' ').split(/[.!?;:](?=\s)|, (?=(?:and|but|so|while) )|\||\n/), ...fenced(text)]
    .filter((s) => /\b(audited|risk[- ]free|production[- ]ready)\b/i.test(s) && !/\b(no|not|none|never|nothing|neither|nor|without)\b/i.test(s))
    .map((s) => s.trim());
}

const percent = (num, den) => String(Math.round((Number(num) / Number(den)) * 10000) / 100);
const c = (name) => {
  assert.ok(CONSTANTS.has(name), `${name} is no longer a public constant of the registry`);
  return CONSTANTS.get(name);
};

/** Every quantity the prose may state, computed from the source. A number that is not derived here must not be in the documents. */
function allowedQuantities() {
  const BPS = 10000n;
  const year = 365 * 86400;
  const cap = (Number(c('MAX_YIELD_BPS_PER_YEAR')) / 1e4) * (Number(c('MAX_SKIM_ELAPSED')) / year); // most yield one skim recognises
  const feeRate = Number(c('YIELD_FEE_BPS')) / 1e4;
  return new Set([
    `${percent(c('YIELD_FEE_BPS'), BPS)} %`,
    `${percent(BPS - c('YIELD_FEE_BPS'), BPS)} %`,
    `${percent(c('SLASH_FEE_BPS'), BPS)} %`,
    `${percent(c('MAX_TRANCHE_BPS'), BPS)} %`,
    '0 %', // smallest tranche
    `${percent(c('MAX_DEPOSIT_LOSS_BPS'), BPS)} %`,
    `${percent(c('MAX_YIELD_BPS_PER_YEAR'), BPS)} %`,
    `${percent(BPS - c('SLASH_FEE_BPS'), BPS)} %`, // hunter, no tranche
    `${percent(BPS - c('SLASH_FEE_BPS') - c('MAX_TRANCHE_BPS'), BPS)} %`, // hunter, largest tranche
    `${(cap * 100).toFixed(2)} %`,
    `${(cap * feeRate * 100).toFixed(2)} %`, // fee leg of a price spike
    `${(cap * (1 - feeRate) * 100).toFixed(1)} %`, // harvest leg of a price spike
    `${c('COMMIT_MATURITY') / 60n} minutes`,
    `${c('REVEAL_WINDOW') / 3600n} hours`,
    `${c('MIN_UNBONDING') / 86400n} days`,
    `${c('MAX_UNBONDING') / 86400n} days`,
    `${c('MAX_SKIM_ELAPSED') / 86400n} days`,
    `${(c('VERIFIER_GAS') * 64n) / 63n + LIMITS.get('GAS_MARGIN')} gas`, // floor of SafeCalls.staticWord
    '1000000 runs', // design section 11b, checked below
  ]);
}

const quantities = (text) =>
  [...[prose(text), ...fenced(text)].join(' | ').replace(/\s+/g, ' ').matchAll(/(\d[\d,]*(?:\.\d+)?) ?(%|seconds?|minutes?|hours?|days?|gas|blocks?|bytes|runs|bps|wei|ether)(?!\w)/g)]
    .map((m) => `${m[1].replaceAll(',', '')} ${m[2]}`);

/* ------------------------------------------------------------------ constants */

test('the source parser reads the constants it should and refuses what it does not know', () => {
  assert.equal(CONSTANTS.size, [...REGISTRY.matchAll(/ public constant /g)].length);
  assert.ok(CONSTANTS.size >= 15);
  assert.equal(evaluate('10 minutes'), 600n);
  assert.equal(evaluate('10_000'), 10000n);
  assert.equal(evaluate('type(uint128).max'), 2n ** 128n - 1n);
  for (const bad of ['', '1 weeks', '2 * 3', 'OTHER', '0x12', '1e18']) assert.throws(() => evaluate(bad), /unsupported/, bad);
});

test('lifecycles.md lists every public constant and every immutable of the registry, with the value in the source', () => {
  const rows = namedRows(LIFECYCLES);
  const seen = rows.map((r) => r[0].slice(1, -1));
  assert.equal(new Set(seen).size, seen.length, 'a name is listed twice');
  for (const name of [...CONSTANTS.keys(), ...IMMUTABLES]) assert.ok(seen.includes(name), `${name} is missing`);
  for (const [cell, value] of rows) {
    const name = cell.slice(1, -1);
    const expected = CONSTANTS.get(name) ?? LIMITS.get(name);
    if (expected !== undefined) assert.equal(value, String(expected), name);
    else assert.ok(IMMUTABLES.includes(name) || Object.hasOwn(certificate.STATUS, name), `${name} is in a table but not in the source`);
  }
  for (const name of ['GAS_MARGIN', 'MAX_PREIMAGE', 'TARGET_GAS', 'MAX_CALLDATA', 'MAX_DEPTH']) assert.ok(seen.includes(name) && LIMITS.has(name), name);
});

test('the wording next to a value in the constants table says the same as the value', () => {
  const words = Object.fromEntries(namedRows(LIFECYCLES).filter((r) => r.length === 5).map((r) => [r[0].slice(1, -1), r[3]]));
  const has = (name, text) => assert.ok(words[name].startsWith(text), `${name}: expected the text to start with ${text}`);
  has('COMMIT_MATURITY', `${c('COMMIT_MATURITY') / 60n} minutes`);
  has('REVEAL_WINDOW', `${c('REVEAL_WINDOW') / 3600n} hours`);
  for (const name of ['MIN_UNBONDING', 'MAX_UNBONDING', 'MAX_SKIM_ELAPSED']) has(name, `${c(name) / 86400n} days`);
  for (const name of CONSTANTS.keys()) if (/_BPS/.test(name)) has(name, `${percent(c(name), 10000n)}%`);
  has('MAX_AMOUNT', '2^128 - 1');
});

test('every quantity in the text of both documents is derived from the source', () => {
  const allowed = allowedQuantities();
  for (const { path, text } of DOCS) {
    const found = quantities(text);
    assert.ok(found.length > 5, `${path}: the quantity scan found almost nothing`);
    for (const q of found) assert.ok(allowed.has(q), `${path} states "${q}", which no constant gives`);
  }
  assert.match(read(DESIGN), /at least 10\^6\s+invariant runs per property/);
  // the scan itself must catch a wrong value
  for (const wrong of ['after 11 minutes', 'a 4% fee', 'within 48 hours', 'about 400,000 gas', '```mermaid\nNote over H: wait 20 minutes\n```']) {
    assert.ok(quantities(wrong).length === 1 && !allowed.has(quantities(wrong)[0]), wrong);
  }
});

test('the constructor bounds in the immutables table are the ones the constructor checks', () => {
  const max = /maxCommitDeposit > type\(uint(\d+)\)\.max/.exec(REGISTRY);
  assert.ok(max && REGISTRY.includes('minCommitDeposit == 0 || maxCommitDeposit < minCommitDeposit') && REGISTRY.includes('feeSink == address(0)'));
  const bound = Object.fromEntries(namedRows(LIFECYCLES).filter((row) => row.length === 4).map((row) => [row[0].slice(1, -1), row[1]]));
  assert.equal(bound.MAX_COMMIT_DEPOSIT, `at least the minimum, at most 2^${max[1]} - 1`);
  assert.equal(bound.MIN_COMMIT_DEPOSIT, 'above 0');
  assert.equal(bound.FEE_SINK, 'not the zero address');
});

/* ------------------------------------------------------------------ names */

test('state names match BOND_STATES, and the bond diagram has exactly those states', () => {
  const diagram = /```mermaid\nstateDiagram-v2\n([\s\S]*?)```/.exec(LIFECYCLES)[1];
  assert.match(diagram, /createBond/, 'the first state diagram is the bond');
  const used = new Set([...diagram.matchAll(/^\s*(\S+) --> ([^\s:]+)/gm)].flatMap((m) => [m[1], m[2]]).filter((s) => s !== '[*]'));
  assert.deepEqual([...used].sort(), BOND_STATES.filter((s) => s !== 'NONE').sort());
  for (const s of BOND_STATES) assert.ok(LIFECYCLES.includes('`' + s + '`'), `${s} is not explained`);
  const declared = /enum BondState \{([^}]*)\}/.exec(read('src/interfaces/IPopperRegistry.sol'))[1].split(',').map((s) => s.trim());
  assert.deepEqual([...BOND_STATES], declared);
});

test('every upper-case name in the documents exists where it should', () => {
  const plain = new Set(['SPEC', 'README']);
  const specOnly = new Set(['CHALLENGED', 'COMMIT_MATURITY_BLOCKS', 'MIN_UNBOND_DELAY']); // quoted as names that the code does NOT have
  const spec = read('docs/SPEC.md');
  for (const name of specOnly) assert.ok(spec.includes(name) && !REGISTRY.includes(name), name);
  const known = new Set([...BOND_STATES, ...CONSTANTS.keys(), ...LIMITS.keys(), ...IMMUTABLES, ...Object.keys(certificate.STATUS), ...plain, ...specOnly]);
  for (const { path, text } of DOCS) {
    const all = text.replace(/\[[^\]]*\]\([^)]*#L\d+[^)]*\)/g, '').replace(/\]\([^)]*\)/g, ']');
    for (const [name] of all.matchAll(/\b[A-Z][A-Z0-9_]{3,}\b/g)) {
      assert.ok(known.has(name) || Object.hasOwn(certificate, name), `${path} uses ${name}, which is no state, constant or status`);
    }
  }
});

test('the certificate exports and statuses that the documents describe exist', () => {
  for (const name of ['STATUS', 'CLAIM_STATEMENT', 'verifyCertificate']) assert.ok(name in certificate, `certificate.js no longer exports ${name}`);
  for (const status of Object.keys(certificate.STATUS)) assert.ok(LIFECYCLES.includes('| `' + status + '` |'), `${status} is not in the status table`);
});

test('every state-changing function is covered, and every named error exists', () => {
  const functions = [...REGISTRY.matchAll(/^ {4}function (\w+)\([^{]*?\bexternal\b([^{]*)\{/gm)].filter((m) => !/\bview\b/.test(m[2])).map((m) => m[1]);
  assert.ok(functions.length >= 12, 'the function scan found too few functions');
  for (const name of functions) assert.ok(LIFECYCLES.includes('`' + name + '`'), `${name} is not described`);
  const errors = read('src/interfaces/IPopperRegistry.sol') + read('src/libraries/SafeCalls.sol');
  const table = LIFECYCLES.slice(LIFECYCLES.indexOf('| Moment | Reveal |'), LIFECYCLES.indexOf('**The refund rule**'));
  const named = [...table.matchAll(/reverts `(\w+)`/g)].map((m) => m[1]).concat(['DepositLossTooHigh', 'InsufficientGas', 'NotSlashable']);
  assert.ok(new Set(named).size >= 6);
  for (const name of named) {
    assert.ok(errors.includes(`error ${name}(`), `error ${name} does not exist`);
    assert.ok(LIFECYCLES.includes('`' + name + '`'), name);
  }
});

test('the tool commands in the documents exist', () => {
  const commands = new Set(DOCS.flatMap(({ text }) => [...text.matchAll(/`(popper-[a-z]+) ([a-z -]+)`/g)].map((m) => `${m[1]} ${m[2]}`)));
  assert.ok(commands.size >= 10);
  for (const command of commands) {
    const [tool, ...words] = command.split(' ');
    const source = read(`tools/${tool}.mjs`);
    for (const word of words) assert.match(source, new RegExp(`(?<![\\w-])${word}(?![\\w-])`), command);
    if (tool === 'popper-cli') { // the action must belong to that group: `claimant resolve` is made of two real words and does not exist
      const group = new RegExp(`popper-cli\\.mjs ${words[0]} <([a-z|-]+)>`).exec(source);
      assert.ok(group && group[1].split('|').includes(words[1]), command);
    }
  }
  for (const { text } of DOCS) for (const m of text.matchAll(/`(tools\/[\w./-]+)`/g)) assert.ok(existsSync(resolve(ROOT, m[1])), m[1]);
});

/* ------------------------------------------------------------------ links */

test('the reveal paragraph matches the rule in the tools', () => {
  const rule = readFileSync(new URL('../../tools/lib/reveal-rule.mjs', import.meta.url), 'utf8');
  assert.match(rule, /offline/);
  const doc = readFileSync(new URL('../../docs/guides/lifecycles.md', import.meta.url), 'utf8');
  assert.match(doc, /Without `--rpc` it refuses unless you say\n`--offline`/);
  assert.match(doc, /`popper-tx export revealAndFalsify` follows the same rule/);
  for (const tool of ['popper-cli', 'popper-tx']) assert.match(readFileSync(new URL(`../../tools/${tool}.mjs`, import.meta.url), 'utf8'), /revealModeProblem/, tool);
  assert.match(doc, /None of\nthis removes sequencer censorship/);
});

test('the trust model rows about the extensions match their sources', () => {
  const trust = read('docs/guides/trust-model.md');
  assert.match(read('extensions/PopperTrustGate.sol'), /FAIL_VAULT_UNPINNED/);
  assert.match(trust, /A policy with a minimum amount and no pinned vault fails every bond/);
  const pool = read('extensions/CoUnderwritingPool.sol');
  assert.ok(trust.includes('`withdrawUnderwriting`') && pool.includes('function withdrawUnderwriting('));
  assert.match(pool, /constant MAX_FUNDING_PERIOD = /);
  assert.ok(trust.includes('`tools/verify-extension.mjs`') && existsSync(resolve(ROOT, 'tools/verify-extension.mjs')));
  assert.ok(trust.includes('#/certificate') && read('client/js/app.js').includes("'#/certificate'"));
});

test('the audit wave row does not claim more tools than design section 12 lists', () => {
  const design = read('docs/superpowers/specs/2026-12-16-popper-core-design.md');
  const wave2 = /\*\*Audit Wave 2:\*\*([\s\S]*?)\n13\./.exec(design)[1];
  const trust = read('docs/guides/trust-model.md');
  assert.match(trust, /It also lists some of the operator tools/);
  for (const tool of ['popper-cli', 'popper-cert']) assert.ok(wave2.includes(`tools/${tool}.mjs`), tool);
  assert.ok(!wave2.includes('popper-verify.mjs') && !design.includes('popper-ext-tx.mjs'), 'the scope grew: update the row');
  assert.match(trust, /`popper-verify\.mjs` and `popper-ext-tx\.mjs` are in no wave/);
});

test('every relative link resolves inside the repository, anchors included', () => {
  for (const { path, text } of DOCS) {
    const all = links(text);
    assert.ok(all.length > 20, `${path}: the link scan found almost nothing`);
    for (const { label, target } of all) {
      assert.ok(!/^[a-z]+:/i.test(target), `${path}: "${label}" is not a relative link`);
      const [file, hash] = target.split('#');
      const full = file === '' ? resolve(ROOT, path) : resolve(ROOT, dirname(path), file);
      assert.ok(!relative(ROOT, full).startsWith('..' + sep), `${path}: ${target} leaves the repository`);
      assert.ok(existsSync(full) && statSync(full).isFile(), `${path}: ${target} does not exist`);
      if (hash !== undefined && full.endsWith('.md')) assert.ok(slugs(readFileSync(full, 'utf8')).has(hash), `${path}: no heading for ${target}`);
    }
  }
});

test('a source citation names something that is really on the cited lines', () => {
  let count = 0;
  for (const { path, text } of DOCS) {
    for (const { label, target } of links(text)) {
      const at = /#L(\d+)(?:-L(\d+))?$/.exec(target);
      if (!at) {
        assert.ok(!/\bL\d+/.test(label), `${path}: "${label}" has a line number but no line anchor`);
        continue;
      }
      // Only src/ is frozen. Line numbers into any other file would go stale without anybody noticing.
      assert.ok(target.startsWith('../../src/'), `${path}: line anchor into a file that is not frozen (${target})`);
      const name = /^(\w+) (L\d+(?:-L\d+)?)$/.exec(label);
      assert.ok(name && target.endsWith('#' + name[2]), `${path}: label and anchor differ in "${label}"`);
      const lines = readFileSync(resolve(ROOT, dirname(path), target.split('#')[0]), 'utf8').split('\n');
      const [from, to] = [Number(at[1]), Number(at[2] ?? at[1])];
      assert.ok(from >= 1 && from <= to && to <= lines.length, `${path}: ${label} is out of range`);
      assert.match(lines.slice(from - 1, to).join('\n'), new RegExp(`\\b${name[1]}\\b`), `${path}: ${label} does not show ${name[1]}`);
      count++;
    }
  }
  assert.ok(count > 60);
});

test('threat ids, design decisions and section numbers that are cited exist', () => {
  const threats = read('docs/threat-model.md');
  const design = read(DESIGN);
  const spec = read('docs/SPEC.md');
  for (const { path, text } of DOCS) {
    for (const { label } of links(text)) {
      let m;
      if ((m = /^threat (T\d+)$/.exec(label))) assert.ok(threats.includes(`\n| ${m[1]} |`), `${path}: ${label}`);
      else if ((m = /^design (D\d+)$/.exec(label))) assert.ok(design.includes(`\n| ${m[1]} |`), `${path}: ${label}`);
      else if ((m = /^design section (\w+)$/.exec(label))) assert.match(design, new RegExp(`^#+ ${m[1]}\\. `, 'm'), `${path}: ${label}`);
      else if ((m = /^SPEC ([\d.]+)$/.exec(label))) assert.match(spec, new RegExp(`^#+ ${m[1].replace('.', '\\.')} `, 'm'), `${path}: ${label}`);
    }
  }
});

test('nothing in src/ refers to the extensions, as the trust model says', () => {
  const files = readdirSync(resolve(ROOT, 'src'), { recursive: true }).filter((f) => f.endsWith('.sol'));
  assert.ok(files.length >= 9);
  for (const f of files) assert.doesNotMatch(read(`src/${f}`), /extensions\/|HuntPool|HuntCommitEscrow|CoUnderwriting|PopperTrustGate|RegistrySolvency/, f);
});

/* ------------------------------------------------------------------ wording */

test('no em dash, and no unqualified claim of safety', () => {
  for (const { path, text } of DOCS) {
    assert.ok(!text.includes('\u2014') && !text.includes('\u2013'), `${path} contains a long dash`);
    assert.deepEqual(unnegatedClaims(text), [], path);
  }
  assert.deepEqual(unnegatedClaims('The core is audited. It is not production-ready.'), ['The core is audited']);
  assert.equal(unnegatedClaims('| Gate | risk-free |').length, 1);
  assert.equal(unnegatedClaims('No page is risk-free, and all of it is production ready.').length, 1);
  assert.equal(unnegatedClaims('```mermaid\nNote over R: audited\n```').length, 1);
  assert.equal(unnegatedClaims('No part of this is risk-free.\nNone of it is\nproduction-ready.').length, 0);
});

test('the statements a reader must not miss are there', () => {
  const [trust, life] = DOCS.map(({ text }) => prose(text).replace(/\s+/g, ' '));
  assert.match(trust, /It is not proof that the claim is true/);
  assert.match(trust, /A locally validated proof is not a proof accepted by the on-chain verifier/);
  assert.match(trust, /An unknown verifier may never return true/);
  assert.match(trust, /never calls `validateClaim`/);
  assert.match(life, /Neither state is proof that the claim is true/);
  assert.match(life, /does not remove sequencer censorship, transaction-ordering risk, or front-running/);
  assert.match(life, /the code wins/);
  // The refund depends on the pinned code hash, not on whether the verifier works (resolveCommit).
  assert.doesNotMatch(trust, /verifier broke/);
  assert.match(trust, /refunded if the bond closed by your reveal deadline or the verifier's code hash changed/);
  assert.match(trust, /A verifier that reverts or never returns true is no ground for a refund/);
  assert.match(life, /the refund rule holds if the bond closed at or before your `deadline`/);
  // rehearse-local.mjs is the one tool that sends transactions, to the node it starts itself.
  assert.match(read('tools/rehearse-local.mjs'), /it does send transactions, but only to that node/);
  assert.match(trust, /`tools\/rehearse-local\.mjs` does send transactions/);
  // tiers.json can lift the amber cap of endpoints that arrived in a link (assessConnection).
  assert.match(trust, /`rpcs\[\]`/);
  assert.match(life, /`CHALLENGED` is a state/);
  // Shape only: a fence that is left open or a semicolon in a message breaks the rendering on GitHub.
  const diagrams = [...LIFECYCLES.matchAll(/```mermaid\n([\s\S]*?)```/g)].map((m) => m[1]);
  assert.equal(diagrams.length, 5);
  for (const d of diagrams) assert.ok(/^(stateDiagram-v2|sequenceDiagram)\n/.test(d) && !/[;#]/.test(d));
});
