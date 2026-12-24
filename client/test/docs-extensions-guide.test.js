// docs-extensions-guide.test.js - docs/guides/extensions-guide.md against the tools and ABI it describes: every `node tools/...`
// command parses against the real tool, contract functions exist, links resolve, wording rules hold. Lives in client/test so
// that it also runs for documentation-only pull requests. Reads files and runs argument parsing only: no forge build, no
// network (every client, file read and file write is a stub). Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HUNT_POOL_ABI, CO_POOL_ABI, TRUST_GATE_ABI, ERC20_ABI } from '../js/extensions-abi.js';
import { EXTENSION_ACTIONS } from '../js/ext-tx-export.js';
import { main as pools, revealGas } from '../../tools/popper-pools.mjs';
import { main as popperCli } from '../../tools/popper-cli.mjs';
import { main as extTx } from '../../tools/popper-ext-tx.mjs';
import { parseCli as parseVerify } from '../../tools/verify-extension.mjs';
import { parseArgs as parseWitness, validateConfig as validateWitness } from '../../tools/solvency-witness.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PATH = 'docs/guides/extensions-guide.md';
const DOC = readFileSync(resolve(ROOT, PATH), 'utf8');
const BLOCKS = [...DOC.matchAll(/^```sh\n([\s\S]*?)^```$/gm)].map((m) => m[1]);
const PROSE = DOC.replace(/^```[\s\S]*?^```$/gm, '');

/* ------------------------------------------------------------------ commands */

const A = (n) => '0x' + String(n).repeat(40);
/** Stand-ins for the shell variables of the guide. A variable that is not listed here fails the test. */
const VARS = {
  RPC: 'http://127.0.0.1:8545', REG: A(1), TOKEN: A(2), VAULT: A(3), CLAIMANT: A(4), HUNTER: A(5), PLEDGER: A(6), POOL: A(7), POOL2: A(8),
  ESCROW: A(9), LOSER_ESCROW: A(9), SOLV: A(1), CLAIM: '0x' + '00'.repeat(64), NONCE: '0x' + 'ab'.repeat(32), WORK: '/nonexistent', BLOCK: '54', DOGFOOD: '12', CREDIT: '1',
};

function tokens(command) {
  return [...command.matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

/** Every `node tools/<tool>.mjs args` of the sh blocks, with variables filled in. */
function commands() {
  const out = [];
  for (const block of BLOCKS) {
    for (const line of block.replace(/\\\n/g, ' ').split('\n')) {
      if (line.startsWith('#')) continue;
      for (const m of line.matchAll(/node tools\/([a-z-]+)\.mjs/g)) {
        // Arguments end at a pipe, a fallback or the closing parenthesis of $(...), outside quotes.
        const rest = /^(?:"[^"]*"|'[^']*'|\$\((?:[^()]|\([^()]*\))*\)|[^|;"'()])*/.exec(line.slice(m.index + m[0].length))[0];
        const filled = rest
          .replace(/"\$\(jq -r \.commitNonce [^)]*\)"/g, VARS.NONCE)
          .replace(/\$\{?([A-Z][A-Z0-9_]*)\}?/g, (_, name) => {
            assert.ok(Object.hasOwn(VARS, name), `no stand-in for $${name} in: ${line}`);
            return VARS[name];
          });
        out.push({ tool: m[1], argv: tokens(filled), line });
      }
    }
  }
  return out;
}

const refuse = () => { throw new Error('stubbed: no network and no files in this test'); };
const quiet = { writeOut() {}, writeErr() {}, mkClient: refuse, readFile: refuse };

/** Returns null when the real tool accepts the arguments, otherwise why not. Exit 2 is each tool's "usage error". */
const PARSERS = {
  'popper-pools': async (argv) => ((await pools(argv, { ...quiet, writeNewFile: refuse })) === 2 ? 'usage error' : null),
  'popper-cli': async (argv) => ((await popperCli(argv, { ...quiet, writeNewFile: refuse })) === 2 ? 'usage error' : null),
  // Everything is offline in popper-ext-tx, so a documented command must succeed outright.
  'popper-ext-tx': async (argv) => ((await extTx(argv, { ...quiet, writeNew() {} })) === 0 ? null : 'refused'),
  'verify-extension': async (argv) => { parseVerify(argv); return null; },
  'solvency-witness': async (argv) => { validateWitness(parseWitness(argv)); return null; },
};

async function check(tool, argv) {
  assert.ok(Object.hasOwn(PARSERS, tool), `no parser wired up for tools/${tool}.mjs`);
  try {
    return await PARSERS[tool](argv);
  } catch (e) {
    return e.message;
  }
}

test('every tool command in the guide parses against the real tool', async () => {
  const all = commands();
  assert.ok(all.length >= 25, `only ${all.length} commands found: the extractor lost some`);
  assert.equal(all.length, BLOCKS.join('\n').split('\n').filter((l) => !l.startsWith('#')).join('\n').split('node tools/').length - 1);
  for (const { tool, argv, line } of all) assert.equal(await check(tool, argv), null, line);
  for (const tool of Object.keys(PARSERS)) assert.ok(all.some((c) => c.tool === tool), `the guide no longer runs ${tool}`);
});

test('the command check does reject a wrong flag or a missing one', async () => {
  for (const { tool } of [...new Map(commands().map((c) => [c.tool, c])).values()]) {
    const good = commands().find((c) => c.tool === tool).argv;
    assert.notEqual(await check(tool, [...good, '--no-such-flag', 'x']), null, tool);
  }
  assert.notEqual(await check('popper-pools', ['hunt', 'pledge', '--pool', A(7)]), null);
  assert.notEqual(await check('popper-ext-tx', ['export', 'hunt.reveal', '--contract', A(7), '--chain', '31337']), null);
});

test('every subcommand the prose names exists in the real tool', async () => {
  // `hunt x` is short for popper-pools; both tools list the valid actions when they are given one they do not know.
  const named = [...PROSE.matchAll(/`(?:popper-(pools|cli) )?(hunt|hunter|claimant) ([a-z][a-z-]*)[^`\n]*`/g)]
    .map(([, tool, group, action]) => ({ main: (tool ?? (group === 'hunt' ? 'pools' : 'cli')) === 'pools' ? pools : popperCli, group, action }));
  const unknownAction = async ({ main, group, action }) => {
    const out = [];
    await main([group, action, '--json'], { ...quiet, writeNewFile: refuse, writeOut: (l) => out.push(l) });
    return /unknown (command|\w+ action)|needs an action:/.test(JSON.parse(out.join('')).error.message);
  };
  for (const [main, group] of [[pools, 'hunt'], [popperCli, 'hunter'], [popperCli, 'claimant']]) assert.equal(await unknownAction({ main, group, action: 'nope' }), true, group);
  for (const c of named) assert.equal(await unknownAction(c), false, `${c.group} ${c.action}`);
  for (const want of ['hunt refund', 'hunt resolve', 'hunter resolve', 'claimant withdraw-eth']) assert.ok(named.some((c) => `${c.group} ${c.action}` === want), want);
});

test('the setup installs the npm dependencies before the first build', () => {
  // Without node_modules (OpenZeppelin) a fresh checkout does not compile.
  const install = BLOCKS[0].indexOf('npm ci --ignore-scripts');
  assert.ok(install !== -1 && install < BLOCKS[0].indexOf('forge build'));
});

test('the reveal gas the guide states is what the tool prints', () => {
  const m = /printed command sets ([\d,]+) plus (\d+) per proof byte/.exec(DOC);
  assert.ok(m, 'no reveal gas sentence');
  const base = Number(m[1].replaceAll(',', ''));
  assert.equal(base, revealGas(0));
  assert.equal(base + 1000 * Number(m[2]), revealGas(1000));
});

/* ------------------------------------------------------------------ contract functions */

const EXT_FUNCTIONS = new Set([...HUNT_POOL_ABI, ...CO_POOL_ABI, ...TRUST_GATE_ABI, ...ERC20_ABI].filter((f) => f.type === 'function').map((f) => f.name));
/** Code spans that look like a function but are not a contract function. */
const NOT_CONTRACT = new Set(['chainId', 'commitDepositWei', 'failMask', 'run_printed']);
/** cast signatures that are not extension calls, and the only target each may be used on. */
const OTHER_CALLS = { mint: ['TOKEN'], transfer: ['VAULT'], balanceOf: ['VAULT'], ethCredits: ['REG'], bondCount: ['REG'] };

test('every contract function the guide names exists in the generated extension ABI', () => {
  const named = [...PROSE.matchAll(/`([^`\n]+)`/g)]
    .map((m) => /^([a-z][A-Za-z0-9_]*)(\(.*\))?$/.exec(m[1]))
    .filter((m) => m && (m[2] || /[A-Z_]/.test(m[1]) || EXT_FUNCTIONS.has(m[1])) && !NOT_CONTRACT.has(m[1]))
    .map((m) => m[1]);
  assert.ok(named.length >= 5);
  for (const n of named) assert.ok(EXT_FUNCTIONS.has(n), `${n} is not a function of the extension ABI`);
  for (const n of ['commitChallenge', 'revealAndFalsify', 'resolveCommit', 'withdrawEth', 'evaluate']) assert.ok(named.includes(n), n);
});

test('every cast signature in the guide is an extension function, or a listed setup call on its own target', () => {
  const calls = [...BLOCKS.join('\n').matchAll(/cast (?:send|call) "?\$([A-Z0-9_]+)"? "([A-Za-z0-9_]+)\(/g)];
  assert.ok(calls.length >= 4);
  for (const [, target, name] of calls) {
    if (Object.hasOwn(OTHER_CALLS, name)) assert.ok(OTHER_CALLS[name].includes(target), `${name} on $${target}`);
    else {
      assert.ok(EXT_FUNCTIONS.has(name), `${name} is not a function of the extension ABI`);
      assert.match(target, /^(POOL2?|ESCROW)$/);
    }
  }
});

test('every popper-ext-tx action the guide names exists', () => {
  const named = [...new Set([...DOC.matchAll(/\b(?:hunt|escrow)\.[a-z][A-Za-z]+\b(?!\.)/g)].map((m) => m[0]))].filter((a) => !/\.(json|bin|hex)$/.test(a));
  for (const a of named) assert.ok(EXTENSION_ACTIONS.includes(a), a);
  for (const a of EXTENSION_ACTIONS) assert.ok(named.includes(a), `${a} is not in the guide`);
});

/* ------------------------------------------------------------------ text */

/** Heading anchors as GitHub makes them. */
const slugs = (text) =>
  new Set([...text.replace(/^```[\s\S]*?^```$/gm, '').matchAll(/^#+ (.+)$/gm)].map((m) => m[1].trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-')));

test('relative links and repository paths resolve', () => {
  const links = [...PROSE.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
  assert.ok(links.length >= 8);
  for (const link of links) {
    assert.ok(!/^[a-z]+:/i.test(link), `external link ${link}`);
    const [file, anchor] = link.split('#');
    const target = file ? resolve(ROOT, dirname(PATH), file) : resolve(ROOT, PATH);
    assert.ok(existsSync(target), link);
    if (anchor) assert.ok(slugs(readFileSync(target, 'utf8')).has(anchor), link);
  }
  for (const m of DOC.matchAll(/\b(?:tools|client\/js|script)\/[A-Za-z0-9./-]+\.(?:mjs|js|sol)\b/g)) assert.ok(existsSync(resolve(ROOT, m[0])), m[0]);
});

test('no em or en dash', () => {
  assert.doesNotMatch(DOC, /[\u2013\u2014]/);
});

test('audited, risk-free and production-ready appear only in negated sentences', () => {
  const claims = (text) => text
    .replace(/\n(?!\n|[-*#|]|\d)/g, ' ')
    .split(/[.!?;:](?=\s)|\n/)
    .filter((s) => /\b(audited|risk[- ]free|production[- ]ready)\b/i.test(s) && !/\b(no|not|never|none|nothing|without)\b/i.test(s));
  assert.equal(claims('It is audited. It is not audited.').length, 1);
  assert.deepEqual(claims(DOC), []);
});

test('the first screen says what the extensions are not', () => {
  const top = DOC.split('\n').slice(0, 12).join('\n');
  for (const re of [/separate contracts, outside the frozen registry/, /not audited/, /not deployed them anywhere/, /not falsified so far/, /never proof/]) assert.match(top, re);
});

test('the two contracts that are changing are marked pending, point to extensions/README.md and have no commands', () => {
  for (const name of ['CoUnderwritingPool participation', 'PopperTrustGate integration']) {
    const section = DOC.split(`## ${name}: pending\n`)[1]?.split('\n## ')[0];
    assert.ok(section, `${name} has no pending section`);
    assert.match(section, /is changing|same reason/);
    assert.match(section, /\]\(\.\.\/\.\.\/extensions\/README\.md\)/);
    assert.doesNotMatch(section, /```|node tools\//);
  }
});

test('facts that cost money when they are wrong', () => {
  // PopperRegistry._requireFalsified reverts, so the commit and its deposit are untouched by a rejected reveal.
  assert.doesNotMatch(DOC, /deposit, if you[^\n]*send a proof the verifier rejects/);
  assert.match(DOC, /rejected reveal reverts/);
  // `cast send` prints `status 0 (failed)` and still exits 0.
  assert.match(DOC, /`status`/);
  // solvency-witness reads one ledger per run, and the claim built in the guide covers both.
  assert.match(DOC, /`--eth`/);
});

/* ------------------------------------------------------------------ safety of what the guide tells people to run */

test('no sh block takes a private key, and each one is introduced by a sentence', () => {
  assert.doesNotMatch(DOC, /--private-key|--mnemonic/);
  const lines = DOC.split('\n');
  lines.forEach((l, i) => {
    if (l === '```sh') assert.ok(lines[i - 1] === '' && lines[i - 2].trim() !== '' && !lines[i - 2].startsWith('```'), `block at line ${i + 1} has no label`);
  });
});
