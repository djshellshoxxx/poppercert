// docs-lifecycles.test.js - docs/guides/trust-model.md and docs/guides/lifecycles.md against the code they describe: constants,
// state names, the calls in the diagrams, source line references, links and the wording rules. Lives in client/test so that it also runs for pull requests that
// only touch documentation. Reads files only; needs no forge build. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOND_STATES } from '../js/storage-layout.js';
import { COPOOL_STATES } from '../js/copool-read.js';
import { HUNT_PHASES } from '../js/ext-read.js';
import { CO_POOL_ABI, ERC20_ABI, HUNT_POOL_ABI } from '../js/extensions-abi.js';
import { HUNT_ESCROW_ABI } from '../js/ext-tx-export.js';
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

const EXTENSION_SOURCES = ['HuntPool', 'HuntCommitEscrow', 'CoUnderwritingPool'].map((name) => read(`extensions/${name}.sol`));
const EXTENSION_NAMES = EXTENSION_SOURCES.flatMap((source) => [...constantsOf(source, ['public']).keys(), ...[...source.matchAll(/ public immutable (\w+);/g)].map((m) => m[1])]);

/** The timing tables only: other sections have tables whose first cell is an upper-case name too. */
const TIMING = LIFECYCLES.slice(LIFECYCLES.indexOf('\n## Every timing constant and bound'));

/** The part of lifecycles.md under one `## ` heading. */
function section(title) {
  const from = LIFECYCLES.indexOf(`\n## ${title}\n`);
  assert.ok(from >= 0, `there is no section "${title}"`);
  const to = LIFECYCLES.indexOf('\n## ', from + 1);
  return LIFECYCLES.slice(from, to < 0 ? undefined : to);
}
const diagramOf = (text) => {
  const found = [...text.matchAll(/```mermaid\n([\s\S]*?)```/g)];
  assert.equal(found.length, 1);
  return found[0][1];
};
const changing = (abi) => abi.filter((x) => x.type === 'function' && !['view', 'pure'].includes(x.stateMutability));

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
  const rows = namedRows(TIMING);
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
  const words = Object.fromEntries(namedRows(TIMING).filter((r) => r.length === 5).map((r) => [r[0].slice(1, -1), r[3]]));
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
  const bound = Object.fromEntries(namedRows(TIMING).filter((row) => row.length === 4).map((row) => [row[0].slice(1, -1), row[1]]));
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
  const plain = new Set(['SPEC', 'README', 'HUNT_PHASES', 'COPOOL_STATES']); // the last two are read model exports
  const specOnly = new Set(['CHALLENGED', 'COMMIT_MATURITY_BLOCKS', 'MIN_UNBOND_DELAY']); // quoted as names that the code does NOT have
  const spec = read('docs/SPEC.md');
  for (const name of specOnly) assert.ok(spec.includes(name) && !REGISTRY.includes(name), name);
  const known = new Set([...BOND_STATES, ...CONSTANTS.keys(), ...LIMITS.keys(), ...IMMUTABLES, ...Object.keys(certificate.STATUS), ...plain, ...specOnly,
    ...Object.keys(HUNT_PHASES), ...COPOOL_STATES, ...EXTENSION_NAMES]);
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

/* ------------------------------------------------------------------ the extension diagrams */

test('the hunt pool sequence calls only functions that the receiving contract has, under their argument names', () => {
  const diagram = diagramOf(section('A hunt pool, call by call'));
  assert.match(diagram, /^sequenceDiagram\n/);
  const names = new Map([...diagram.matchAll(/^\s*(?:participant|actor) (\w+) as (.+)$/gm)].map((m) => [m[1], m[2].trim()]));
  const inputs = (abi) => new Map(changing(abi).map((f) => [f.name, f.inputs.map((i) => i.name)]));
  // The registry's write functions are in no generated ABI, so they are read from its interface.
  const registry = new Map([...read('src/interfaces/IPopperRegistry.sol').matchAll(/function (\w+)\(([^)]*)\)/g)]
    .map((m) => [m[1], m[2].split(',').filter((a) => a.trim()).map((a) => a.trim().split(/\s+/).at(-1))]));
  const receivers = new Map([['HuntPool', inputs(HUNT_POOL_ABI)], ['HuntCommitEscrow', inputs(HUNT_ESCROW_ABI)], ['PopperRegistry', registry]]);
  // ERC-20 standard names: the generated ERC20_ABI carries approve but not the two transfers.
  const token = new Set([...changing(ERC20_ABI).map((f) => f.name), 'transfer', 'transferFrom']);
  const called = new Map();
  let calls = 0;
  for (const m of diagram.matchAll(/^\s*(\w+)-{1,2}>>(\w+): (\w+)\(([^)]*)\)/gm)) {
    const [, , to, fn, args] = m;
    const receiver = names.get(to);
    assert.ok(receiver, `${to} is not a declared participant`);
    calls++;
    if (receiver === 'BOUNTY_TOKEN') {
      assert.ok(token.has(fn), `${fn} is not an ERC-20 call`);
      continue;
    }
    const abi = receivers.get(receiver);
    assert.ok(abi, `${receiver} takes no calls in this diagram`);
    assert.ok(abi.has(fn), `${receiver} has no function ${fn}`);
    assert.deepEqual(args.split(',').map((a) => a.trim()).filter(Boolean), abi.get(fn), `${receiver}.${fn}: argument names`);
    if (!called.has(receiver)) called.set(receiver, new Set());
    called.get(receiver).add(fn);
  }
  assert.ok(calls >= 20);
  // Nothing with a "(" after an arrow escaped the pattern above.
  assert.equal(calls, [...diagram.matchAll(/>>\w+: \w+\(/g)].length);
  assert.deepEqual([...called.get('HuntPool')].sort(), changing(HUNT_POOL_ABI).map((f) => f.name).sort(), 'a pool call is missing from the diagram');
});

test('the hunt pool phases are the ones of the read model, in the diagram and in the table', () => {
  const text = section('A hunt pool, call by call');
  const rows = [...text.matchAll(/^\| `([A-Z]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual([...rows].sort(), Object.keys(HUNT_PHASES).sort());
  const noted = new Set([...diagramOf(text).matchAll(/\b[A-Z]{3,}\b/g)].map((m) => m[0]).filter((w) => w !== 'DEADLINE'));
  assert.deepEqual([...noted].sort(), ['HOLD', 'OPEN', 'REFUND', 'WON']);
  for (const phase of noted) assert.ok(Object.hasOwn(HUNT_PHASES, phase), phase);
});

const SPONSOR_ONLY = 'if (msg.sender != SPONSOR) revert NotSponsor();';
const BEFORE_DEADLINE = 'if (block.timestamp > FUNDING_DEADLINE) revert DeadlinePassed();';
/** Label of each co-pool call, then the code in CoUnderwritingPool.sol that makes it true. */
const PRECONDITIONS = {
  fundSponsor: ['sponsor only, now <= FUNDING_DEADLINE', SPONSOR_ONLY, BEFORE_DEADLINE],
  underwrite: ['anyone, now <= FUNDING_DEADLINE, up to MAX_UNDERWRITER_ASSETS', BEFORE_DEADLINE, 'if (newTotalUnderwritten > MAX_UNDERWRITER_ASSETS) revert CapExceeded();'],
  withdrawUnderwriting: ['own stake only, also after the deadline until canceled', 'uint256 stake = underwrites[msg.sender]; if (assets > stake) revert', 'if (state != PoolState.FUNDING) revert'],
  launchBond: ['sponsor only, now <= FUNDING_DEADLINE, minimums met, pinned claim', SPONSOR_ONLY, BEFORE_DEADLINE, 'firstLoss < MIN_FIRST_LOSS', 'premiumAssets < MIN_PREMIUM', 'totalUnderwritten < minUnderwritten', 'keccak256(claimParams) != CLAIM_PARAMS_HASH'],
  cancelFunding: ['anyone, now > FUNDING_DEADLINE', 'if (block.timestamp <= FUNDING_DEADLINE) revert FundingActive();'],
  initiateUnbond: ['bond still open, sponsor at any time, anyone once now >= launchedAt + TERM_SECONDS', 'if (msg.sender != SPONSOR && block.timestamp < uint256(launchedAt) + uint256(TERM_SECONDS)) {', 'REGISTRY.initiateUnbond(bondId);'],
  finalize: ['anyone, the bond was falsified', 'if (b.state == IPopperRegistry.BondState.FALSIFIED) { state = PoolState.SETTLED_FALSIFIED;'],
  'finalize, withdrawn': ['anyone, the bond was settled, or now > unbondReadyAt and now > holdUntil', 'block.timestamp > b.unbondReadyAt && block.timestamp > b.holdUntil', 'if (b.state == IPopperRegistry.BondState.WITHDRAWN) { state = PoolState.SETTLED_WITHDRAWN;'],
  claimUnderwriter: ['account with a stake, once', 'if (stake == 0) revert NothingToClaim();', 'if (claimed[msg.sender]) revert AlreadyClaimed();'],
  claimSponsor: ['sponsor only, once', SPONSOR_ONLY, 'if (sponsorClaimed) revert AlreadyClaimed();'],
};

test('no state diagram has two arrows between the same states: Mermaid draws only one of several self-transitions', () => {
  for (const [, diagram] of LIFECYCLES.matchAll(/```mermaid\nstateDiagram-v2\n([\s\S]*?)```/g)) {
    const pairs = [...diagram.matchAll(/^\s*(\S+) --> ([^\s:]+)/gm)].map((m) => `${m[1]} ${m[2]}`);
    assert.ok(pairs.length > 0);
    assert.deepEqual(pairs.filter((p, i) => pairs.indexOf(p) !== i), []);
  }
});

test('the hunt pool diagram lets a hunter withdraw only a deposit that was credited, not one that was burned', () => {
  const lost = diagramOf(section('A hunt pool, call by call')).split('else nobody wins through the pool\n')[1];
  const branches = /\n( +)alt ([^\n]+)\n([\s\S]*?)\n\1else ([^\n]+)\n([\s\S]*?)\n\1end\n/.exec(lost);
  assert.ok(branches, 'the two outcomes of resolveCommit are not told apart');
  const [whole, , when, credited, otherwise, burned] = branches;
  assert.equal(when, 'the bond closed in the window of this commit, or the verifier code changed');
  assert.match(credited, /credited to the escrow[\s\S]*withdrawEth\(commitNonce, to, amount\)/);
  assert.equal(otherwise, 'the window passed and neither happened');
  assert.match(burned, /deposit burned/);
  assert.doesNotMatch(burned + lost.replace(whole, ''), /withdrawEth/);
});

test('the co-underwriting state diagram has the states of the read model and the transitions of the contract', () => {
  const diagram = diagramOf(section('A co-underwriting pool'));
  assert.match(diagram, /^stateDiagram-v2\n/);
  const arrows = [...diagram.matchAll(/^\s*(\S+) --> (\S+): (\w+)(.*)$/gm)].map((m) => ({ from: m[1], to: m[2], fn: m[3], rest: m[4].trim() }));
  assert.equal(arrows.length, [...diagram.matchAll(/-->/g)].length, 'a transition has no label');
  // Calls that leave the state as it is stand in a note, one per line. They are treated as arrows from the state to itself below.
  const notes = [...diagram.matchAll(/^ {4}note right of (\w+)\n([\s\S]*?)^ {4}end note$/gm)];
  assert.equal(notes.length, [...diagram.matchAll(/note /g)].length);
  for (const [, at, lines] of notes) {
    for (const line of lines.trim().split('\n')) {
      const m = /^\s*(\w+) (\(.+\))$/.exec(line);
      assert.ok(m, `${at}: ${line}`);
      arrows.push({ from: at, to: at, fn: m[1], rest: m[2] });
    }
  }
  const used = new Set(arrows.flatMap((a) => [a.from, a.to]).filter((s) => s !== '[*]'));
  assert.deepEqual([...used].sort(), [...COPOOL_STATES].sort());
  const pool = EXTENSION_SOURCES[2];
  const body = (fn) => new RegExp(`\\n    function ${fn}\\([\\s\\S]*?\\n    \\}\\n`).exec(pool)?.[0];
  const functions = new Set(changing(CO_POOL_ABI).map((f) => f.name));
  for (const { from, to, fn, rest } of arrows) {
    if (from === '[*]') {
      assert.deepEqual([to, fn], ['FUNDING', 'constructor']);
      continue;
    }
    assert.ok(functions.has(fn), `CoUnderwritingPool has no function ${fn}`);
    assert.match(rest, /^\(.+\)$/, `${from} --> ${to}: ${fn} has no precondition`);
    if (from !== to) assert.ok(body(fn).includes(`state = PoolState.${to}`), `${fn} does not set ${to}`);
    else assert.ok(!/\bstate = /.test(body(fn)), `${fn} changes the state`);
    // The precondition on the label: exactly this text, and the checks it stands for are in the function.
    const [text, ...checks] = PRECONDITIONS[to === 'SETTLED_WITHDRAWN' && fn === 'finalize' ? 'finalize, withdrawn' : fn];
    assert.equal(rest, `(${text})`, `${from} --> ${to}: ${fn}`);
    for (const check of checks) assert.ok(body(fn).replace(/\s+/g, ' ').includes(check), `${fn} does not check: ${check}`);
  }
  // Exactly these: the set follows the state checks in the contract.
  const claims = ['SETTLED_WITHDRAWN', 'SETTLED_FALSIFIED', 'CANCELED'].flatMap((s) => [`${s} ${s} claimUnderwriter`, `${s} ${s} claimSponsor`]);
  assert.deepEqual(arrows.filter((a) => a.from !== '[*]').map((a) => `${a.from} ${a.to} ${a.fn}`).sort(), [
    'FUNDING FUNDING fundSponsor', 'FUNDING FUNDING underwrite', 'FUNDING FUNDING withdrawUnderwriting',
    'FUNDING BONDED launchBond', 'FUNDING CANCELED cancelFunding', 'BONDED UNBONDING initiateUnbond',
    'BONDED SETTLED_FALSIFIED finalize', 'UNBONDING SETTLED_FALSIFIED finalize', 'UNBONDING SETTLED_WITHDRAWN finalize', ...claims,
  ].sort());
  assert.deepEqual([...new Set(arrows.map((a) => a.fn))].filter((f) => f !== 'constructor').sort(), [...functions].sort());
});

test('each extension diagram says what it does not show', () => {
  for (const title of ['A hunt pool, call by call', 'A co-underwriting pool']) {
    const text = section(title);
    const after = text.slice(text.lastIndexOf('```'));
    const list = prose(after.slice(after.indexOf('does not show'))).replace(/\s+/g, ' ');
    assert.ok(after.includes('does not show'), title);
    assert.match(list, /front-run/, title);
    assert.match(list, /look-alike/, title);
    assert.match(list, /not audited: a human audit is planned for (it|them) and has not happened/, title);
    assert.match(list, /never proof that (its|the) claim is true/, title);
  }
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
  assert.equal(diagrams.length, 7);
  for (const d of diagrams) assert.ok(/^(stateDiagram-v2|sequenceDiagram)\n/.test(d) && !/[;#]/.test(d));
});
