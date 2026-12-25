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
import { EXTENSION_KINDS, route as extensionsRoute } from '../js/views-extensions.js';
import { main as pools, revealGas, parsePolicy, FAIL_BITS } from '../../tools/popper-pools.mjs';
import { main as popperCli } from '../../tools/popper-cli.mjs';
import { main as extTx } from '../../tools/popper-ext-tx.mjs';
import { main as poolKeeper } from '../../tools/popper-pool-keeper.mjs';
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
  ESCROW: A(9), LOSER_ESCROW: A(9), SOLV: A(1), UW: A(6), VERIFIER: A(8), GATE: A(2), CO: A(7), CO2: A(7), CO3: A(7), CO_CLAIM: '0x' + 'cd'.repeat(32), BOND: '13', MIN_SHARES: '1', CLAIM: '0x' + '00'.repeat(64), NONCE: '0x' + 'ab'.repeat(32), WORK: '/nonexistent', BLOCK: '54', DOGFOOD: '12', CREDIT: '1',
};

function tokens(command) {
  // Adjacent quoted and bare parts are one word, as in SPONSOR="$CLAIMANT".
  return [...command.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"']+)+/g)].map((m) => m[0].replace(/"([^"]*)"|'([^']*)'/g, (_, a, b) => a ?? b));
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
  'popper-pool-keeper': async (argv) => ((await poolKeeper(argv, quiet)) === 2 ? 'usage error' : null),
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
const NOT_CONTRACT = new Set(['chainId', 'commitDepositWei', 'run_printed']);
/** Parameter, return and struct field names of the extension ABI: a code span may name one of these. */
const fields = (list = []) => list.flatMap((i) => [i.name, ...fields(i.components)]);
const EXT_NAMES = new Set([...HUNT_POOL_ABI, ...CO_POOL_ABI, ...TRUST_GATE_ABI].flatMap((f) => [...fields(f.inputs), ...fields(f.outputs)]));
/** cast signatures that are not extension calls, and the only target each may be used on. */
const OTHER_CALLS = { mint: ['TOKEN'], transfer: ['VAULT'], balanceOf: ['VAULT'], previewDeposit: ['VAULT'], ethCredits: ['REG'], bondCount: ['REG'] };

test('every contract function the guide names exists in the generated extension ABI', () => {
  const named = [...PROSE.matchAll(/`([^`\n]+)`/g)]
    .map((m) => /^([a-z][A-Za-z0-9_]*)(\(.*\))?$/.exec(m[1]))
    .filter((m) => m && (m[2] || /[A-Z_]/.test(m[1]) || EXT_FUNCTIONS.has(m[1])) && !NOT_CONTRACT.has(m[1]) && !(EXT_NAMES.has(m[1]) && !m[2]))
    .map((m) => m[1]);
  assert.ok(named.length >= 5);
  for (const n of named) assert.ok(EXT_FUNCTIONS.has(n), `${n} is not a function of the extension ABI`);
  for (const n of ['commitChallenge', 'revealAndFalsify', 'resolveCommit', 'withdrawEth', 'evaluate', 'fundSponsor', 'launchBond', 'withdrawUnderwriting', 'cancelFunding', 'finalize']) assert.ok(named.includes(n), n);
});

test('every cast signature in the guide is an extension function, or a listed setup call on its own target', () => {
  const calls = [...BLOCKS.join('\n').matchAll(/cast (?:send|call) "?\$([A-Z0-9_]+)"? "([A-Za-z0-9_]+)\(/g)];
  assert.ok(calls.length >= 4);
  for (const [, target, name] of calls) {
    if (Object.hasOwn(OTHER_CALLS, name)) assert.ok(OTHER_CALLS[name].includes(target), `${name} on $${target}`);
    else {
      assert.ok(EXT_FUNCTIONS.has(name), `${name} is not a function of the extension ABI`);
      assert.match(target, /^(POOL2?|ESCROW|CO[23]?)$/);
    }
  }
});

test('every popper-ext-tx action the guide names exists', () => {
  const named = [...new Set([...DOC.matchAll(/\b(?:hunt|escrow|co)\.[a-z][A-Za-z]+\b(?!\.)/g)].map((m) => m[0]))].filter((a) => !/\.(json|bin|hex)$/.test(a));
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

const section = (title) => {
  const body = DOC.split(`\n## ${title}\n`)[1]?.split('\n## ')[0];
  assert.ok(body, `no section ${title}`);
  return body;
};
const flat = (text) => text.replace(/\s+/g, ' ');

test('the co-pool chapter runs every underwrite action and says what is lost', () => {
  const body = section('Underwrite a co-pool');
  for (const action of ['status', 'fund', 'deposit', 'withdraw', 'launch', 'unbond', 'finalize', 'claim', 'refund']) {
    assert.match(body, new RegExp(`node tools/popper-pools\\.mjs underwrite ${action} --pool`), action);
  }
  assert.match(body, /--kind co-underwriting/);
  for (const re of [
    /All of your stake if the bond is falsified/, /all of your first loss if the bond is falsified\. The premium is spent either way/, /comes back to you only if nobody underwrote or the pool is canceled/,
    /registry's yield skim fee comes out of your shares first/, /How much premium you earn is known only at launch/,
    /A launch someone can make fail/, /one base unit left behind collects the whole premium/, /`launchBond` never checks the claim/,
    /Seniority is counted in vault shares/, /`popper-ext-tx` writes the same calls as unsigned files or Safe batches/,
  ]) assert.match(flat(body), re);
  // the funding cap and the sixth argument of launchBond are the contract's
  const source = readFileSync(resolve(ROOT, 'extensions/CoUnderwritingPool.sol'), 'utf8');
  assert.match(source, /MAX_FUNDING_PERIOD = 180 days/);
  assert.match(body, /at most 180 days after deployment/);
  const launch = CO_POOL_ABI.find((f) => f.name === 'launchBond');
  assert.equal(launch.inputs[5].name, 'minUnderwritten');
});

test('the trust gate chapter lists every fail bit as the tool and the contract name it', () => {
  const body = section('Gate an integration on a bond');
  const rows = [...body.matchAll(/^\| (\d+) \((\d+)\) \| `(FAIL_[A-Z_]+)` \|/gm)];
  assert.deepEqual(rows.map((r) => r[3]), FAIL_BITS.map(([name]) => name));
  rows.forEach(([, bit, value], i) => assert.deepEqual([Number(bit), Number(value)], [i, 2 ** i]));
  // the client ABI is a subset (no constants, no enforce): the constants are checked in the contract source
  const gate = readFileSync(resolve(ROOT, 'extensions/PopperTrustGate.sol'), 'utf8');
  FAIL_BITS.forEach(([name], i) => assert.match(gate, new RegExp(`constant ${name} = 1 << ${i};`), name));
  for (const cmd of [/popper-pools\.mjs gate check --gate .*--policy /, /popper-pools\.mjs gate decode --mask 65536/, /--kind trust-gate/]) assert.match(body, cmd);
  assert.match(flat(body), /A pass is a statement about one bond at one block by an unaudited contract/);
  assert.match(flat(body), /It is not about the claim/);
});

test('the policy file the guide writes is one the tool accepts', () => {
  const json = /<<POLICY\n([\s\S]*?)\nPOLICY\n/.exec(DOC)?.[1];
  assert.ok(json, 'no policy heredoc');
  const policy = parsePolicy(JSON.parse(json.replace(/"\$VAULT"/, `"${A(3)}"`).replace(/"\$\(cast .*\)"/g, `"0x${'ab'.repeat(32)}"`)));
  assert.equal(policy.maxTrancheBps, 1000n);
  assert.equal(policy.requireActive, true);
});

test('the pooled reveal follows the shared reveal rule, as the guide states it', async () => {
  const lines = [];
  const io = { ...quiet, writeNewFile: refuse, writeOut: (l) => lines.push(l), writeErr: (l) => lines.push(l) };
  const needsMode = /--rpc <url> .*or an explicit --offline/;
  assert.equal(await popperCli(['hunter', 'reveal', '--backup', '/nonexistent'], io), 2);
  assert.match(lines.join('\n'), needsMode);
  lines.length = 0;
  assert.equal(await pools(['hunt', 'reveal', '--backup', '/nonexistent'], io), 2);
  assert.match(lines.join('\n'), needsMode);
  const source = readFileSync(resolve(ROOT, 'tools/popper-pools.mjs'), 'utf8');
  assert.match(source, /from '\.\/lib\/reveal-rule\.mjs'/, 'popper-pools left the shared rule: rewrite the paragraph');
  assert.match(source, /async function huntReveal[\s\S]{0,2000}checkProof\(/, 'the pooled reveal no longer checks the proof: rewrite the paragraph');
  assert.match(source, /async function huntCommit[\s\S]{0,6000}judgeProof\(/, 'the pooled commit no longer checks the proof: rewrite the paragraph');
  assert.match(flat(DOC), /`popper-pools hunt reveal` follows the reveal rule that `popper-cli hunter reveal` follows/);
  assert.match(flat(DOC), /It refuses to print a reveal unless you give `--rpc` or say `--offline`/);
  assert.match(flat(DOC), /With `--offline` nothing is read from the chain, and the output says so/);
  assert.match(flat(DOC), /with `--rpc`, `popper-pools hunt commit` first checks the proof on your machine .* Without `--rpc`, or for a verifier it does not know, the proof is not checked at all/);

  // and it really does: a backup made offline, for a commit that was never sent, yields a reveal only with --offline, and marked as such
  let backup = null;
  const offline = {
    ...io, writeOut: (l) => lines.push(l), writeNewFile: (_, text) => { backup = Buffer.from(text); },
    readFile: (path) => (path === 'proof' ? Buffer.from('a test proof') : backup),
  };
  const commit = ['hunt', 'commit', '--pool', A(7), '--from', A(5), '--proof-file', 'proof', '--out', 'b.json', '--registry', A(1), '--bond', '3', '--deposit-wei', '1', '--chain', '31337'];
  assert.equal(await pools(commit, offline), 0);
  assert.doesNotMatch(lines.join('\n'), /local proof check/, 'an offline commit checked the proof: rewrite the paragraph');
  lines.length = 0;
  assert.equal(await pools(['hunt', 'reveal', '--backup', 'b.json'], offline), 2);
  assert.doesNotMatch(lines.join('\n'), /cast send/);
  lines.length = 0;
  assert.equal(await pools(['hunt', 'reveal', '--backup', 'b.json', '--offline'], offline), 0);
  assert.match(lines.join('\n'), /cast send .*revealAndFalsify/);
  assert.match(lines.join('\n'), /NOT CHECKED \(--offline\): nothing was read from the chain/);
  const secrets = JSON.parse(backup);
  for (const s of [secrets.proofHex, secrets.salt]) assert.ok(!lines.join('\n').includes(s), 'the printed text holds the proof or the salt');
});

test('the audit wave statement agrees with the owner decision', () => {
  const design = flat(readFileSync(resolve(ROOT, 'docs/superpowers/specs/2026-12-16-popper-core-design.md'), 'utf8'));
  const [, one, two] = /\*\*Audit Wave 1:\*\*(.*?)\*\*Audit Wave 2:\*\*(.*?)13\. /.exec(design);
  assert.match(one, /extensions\/PopperTrustGate\.sol/);
  for (const name of ['HuntPool', 'HuntCommitEscrow', 'RegistrySolvencyFalsifier', 'CoUnderwritingPool']) assert.ok(two.includes(`extensions/${name}.sol`), name);
  const top = DOC.split('\n').slice(0, 12).join('\n');
  assert.doesNotMatch(top, /They are in no audit wave/);
  assert.match(top, /planned for human audits that have not happened \(`PopperTrustGate` with the core, the others in a second wave\)/);
  // the tools the guide runs that say they are in no wave are named as such
  const line = DOC.split('\n').find((l) => /in no audit wave/.test(l));
  for (const tool of new Set(commands().map((c) => c.tool))) {
    if (/in no audit wave/i.test(readFileSync(resolve(ROOT, `tools/${tool}.mjs`), 'utf8'))) assert.ok(line?.includes(`\`${tool}\``), tool);
  }
});

test('the guide does not deny a tool that exists: popper-pool-keeper finds a lost nonce', () => {
  assert.doesNotMatch(DOC, /No tool finds your commits/);
  assert.match(section('Recover a deposit or a pledge'), /node tools\/popper-pool-keeper\.mjs commits --pool /);
});

test('the pins gate check warns about are the ones the guide lists', async () => {
  const warned = async (policy) => {
    const out = [];
    await pools(['gate', 'check', '--gate', A(2), '--registry', A(1), '--bond', '1', '--policy', 'p.json', '--json'], { ...quiet, writeOut: (l) => out.push(l), readFile: () => Buffer.from(JSON.stringify(policy)) });
    return JSON.parse(out.join('')).warnings.filter((w) => / is unset: ANY /.test(w)).map((w) => w.split(' ')[0]);
  };
  assert.deepEqual(await warned({}), ['requiredVault', 'expectedVerifierCodehash', 'expectedClaimHash']);
  assert.match(flat(DOC), /warns when the vault, the verifier code or the claim is left open, and says nothing about an open spec hash, claimant or commit deposit/);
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

/* ------------------------------------------------------------------ what the documents say exists and what does not */

test('"What is not here" agrees with the actions popper-ext-tx has', () => {
  const body = flat(section('What is not here'));
  // one prefix per contract: a new one, or a dropped one, means this section is out of date
  const contracts = { hunt: 'HuntPool', escrow: 'HuntCommitEscrow', co: 'CoUnderwritingPool' };
  assert.deepEqual([...new Set(EXTENSION_ACTIONS.map((a) => a.split('.')[0]))].sort(), Object.keys(contracts).sort());
  const covers = /`popper-ext-tx` covers ([^.]*) calls/.exec(body)?.[1];
  assert.ok(covers, 'no sentence about what popper-ext-tx covers');
  assert.deepEqual([...covers.matchAll(/`([A-Za-z]+)`/g)].map((m) => m[1]).sort(), Object.values(contracts).sort());
  assert.doesNotMatch(body, /No unsigned transaction files or Safe batches for `CoUnderwritingPool`/);
  // the gate has nothing to export because it has no call that changes state
  assert.match(body, /nothing for `PopperTrustGate`, which has no call that changes state/);
  assert.ok(TRUST_GATE_ABI.filter((f) => f.type === 'function').every((f) => f.stateMutability === 'view' || f.stateMutability === 'pure'));
  assert.ok(!EXTENSION_ACTIONS.some((a) => /reveal/i.test(a)));
  assert.match(body, /no reveal/);
});

test('"What is not here" names the keeper command for each pool kind', async () => {
  const lines = [];
  assert.equal(await poolKeeper(['--help'], { writeOut: (l) => lines.push(l), writeErr: () => {} }), 0);
  const body = flat(section('What is not here'));
  assert.match(flat(lines.join('\n')), /co-scan reads CoUnderwritingPool addresses/);
  assert.match(body, /`popper-pool-keeper scan` lists what is due on a hunt pool and `popper-pool-keeper co-scan` what is due on a co-pool/);
});

test('the guide points at the browser page that reads the four contracts', () => {
  assert.equal(extensionsRoute.path, '/extensions');
  assert.match(readFileSync(resolve(ROOT, 'client/js/routes.js'), 'utf8'), /registerRoute\(extensionsRoute\)/);
  assert.deepEqual(Object.keys(EXTENSION_KINDS), ['hunt-pool', 'hunt-escrow', 'co-pool', 'trust-gate']);
  assert.doesNotMatch(flat(DOC), /No browser page for pools|no page uses yet/);
  for (const title of ['Pledge to a hunt pool', 'What is not here']) assert.match(section(title), /`#\/extensions`/, title);
  assert.match(flat(section('What is not here')), /signs and sends nothing/);
});

test('extensions/README claims for the pool binding only what the code enforces', () => {
  const file = 'extensions/README.md';
  const text = readFileSync(resolve(ROOT, file), 'utf8');
  assert.doesNotMatch(text, /cannot steal either|searchers cannot steal/i);
  const note = text.split('\n').find((l) => l.startsWith('- **Anti-front-running inside the pool:**'));
  assert.ok(note, 'the note is gone');
  for (const re of [
    /a copied commitment or reveal cannot be used from another address through the pool or its escrow/,
    /state-only verifier any mature standing commit can win/, /whoever orders transactions can hold a reveal back and win with a commit of their own/,
    /does not remove sequencer censorship, transaction-ordering risk or state-only verifier front-running/,
    /\[T5 and T12\]\(\.\.\/docs\/threat-model\.md\)/,
  ]) assert.match(note, re);
  // the two threats the note points at are still the ones it describes
  const threats = readFileSync(resolve(ROOT, 'docs/threat-model.md'), 'utf8').split('\n');
  assert.match(threats.find((l) => l.startsWith('| T5 |')), /any mature commit wins/);
  assert.match(threats.find((l) => l.startsWith('| T12 |')), /reveals first/);
  // what "from another address" rests on
  assert.match(readFileSync(resolve(ROOT, 'extensions/HuntPool.sol'), 'utf8'), /_escrows\[msg\.sender\]\[commitNonce\]/);
  const link = /\]\((\.\.\/docs\/guides\/extensions-guide\.md)#([a-z-]+)\)/.exec(note);
  assert.ok(link, 'no link to the guide');
  assert.ok(slugs(readFileSync(resolve(ROOT, dirname(file), link[1]), 'utf8')).has(link[2]), link[2]);
});
