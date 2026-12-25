// docs-testnet-readiness.test.js - docs/guides/testnet-readiness.md against the tools it names: every `node` command is
// given to the real tool's parser (offline, closed port, empty working directory), every readiness item has a row, links
// resolve and the wording rules hold. Lives in client/test so that it also runs for documentation-only pull requests.
// Needs no forge build. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs as parseVerifyDeployment, parseVerifiersArg } from '../../tools/verify-deployment.mjs';
import { parseArgs as parseDeployPlan } from '../../tools/deploy-plan.mjs';
import { parseCli as parseTargetProbe } from '../../tools/target-probe.mjs';
import { parseCli as parseVerifyExtension } from '../../tools/verify-extension.mjs';
import { parseArgs as parseRehearse } from '../../tools/rehearse-local.mjs';
import { ROLES } from '../../tools/lib/evidence-chain.mjs';
import { parseArgs as parsePinRegistry } from '../tools/pin-registry.mjs';
import { PHASE1_VERIFIERS } from '../tools/phase1.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DOC_PATH = 'docs/guides/testnet-readiness.md';
const DOC = readFileSync(resolve(ROOT, DOC_PATH), 'utf8');

const ITEMS = [
  'Reproducible contract builds', 'Deployment configuration validation', 'Dry-run deployment preparation',
  'Constructor parameter verification', 'Chain id validation', 'Fee-sink verification', 'Commit-deposit bound verification',
  'Registry bytecode verification', 'Verifier bytecode verification', 'Immutable parameter verification',
  'Proxy and delegation-slot verification', 'Forbidden opcode inspection', 'Independent RPC endpoint verification',
  'Registry address pinning preparation', 'Testnet rehearsal documentation', 'Deployment evidence collection',
];

/** The one inline script in the guide: a TCP forwarder. Anything else after `node -e` fails the test. */
const FORWARDER = "require('net').createServer(c=>{const u=require('net').connect(8611,'127.0.0.1');c.pipe(u);u.pipe(c);c.on('error',()=>u.destroy());u.on('error',()=>c.destroy())}).listen(8612,'127.0.0.1')";

const DUMMY = {
  RPC_URL: 'http://127.0.0.1:9', RPC_URL_2: 'http://127.0.0.1:10', DEPLOY_TX: '0x' + '22'.repeat(32), COMMIT: 'a'.repeat(40),
  MIN_COMMIT_DEPOSIT: '5000000000000000', MAX_COMMIT_DEPOSIT: '1000000000000000000', HEAD_DIGEST: '0'.repeat(64),
  WORK: 'work', RECORD: 'run-latest.json',
};
const ADDRESS_VARS = ['REGISTRY', 'FEE_SINK', 'CANARY_VERIFIER', 'KEY_VERIFIER', 'RELEASE_VERIFIER', 'INVARIANT_VERIFIER', 'SOLVENCY', 'POOL'];
for (const name of ADDRESS_VARS) DUMMY[name] = '0x' + '11'.repeat(20);

/** Words of a shell command up to the first pipe or redirect, with $NAMES filled in. */
function words(command) {
  const out = [];
  for (const [w] of command.matchAll(/"[^"]*"|'[^']*'|[|>&;)]|[^\s"'|>&;)]+/g)) {
    if (/^[|>&;)]$/.test(w)) break;
    out.push(w.replace(/^["']|["']$/g, '').replace(/\$\(git rev-parse HEAD\)/, DUMMY.COMMIT));
  }
  return out;
}

const fill = (argv) => argv.map((w) => w.replace(/\$([A-Z_][A-Z0-9_]*)/g, (_, n) => {
  assert.ok(Object.hasOwn(DUMMY, n), `no dummy value for $${n}: a new variable in the guide?`);
  return DUMMY[n];
}));

const BLOCKS = [...DOC.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1].replace(/\\\n\s*/g, ' '));
const PROSE = DOC.replace(/```[\s\S]*?```/g, '');

/** Every `node ...` command: inline code spans and command lines (also inside `$(...)`) of the bash blocks. */
function commands() {
  const found = [...PROSE.matchAll(/`(node [^`]+)`/g)].map((m) => m[1]);
  for (const line of BLOCKS.join('\n').split('\n')) {
    if (line.startsWith('node -e ')) found.push(line);
    else {
      const m = /(?:^|\$\()\s*(?:[A-Z_]+=[^\s"$]+ )*(node .*)$/.exec(line);
      if (m) found.push(m[1]);
    }
  }
  return found;
}

/** Run a tool whose parser is not exported. Exit 2 is every tool's "usage error". */
function exitCode(script, args, cwd) {
  const r = spawnSync(process.execPath, [join(ROOT, script), ...args], { cwd, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.error, undefined);
  return r.status;
}

/** A parser only checks option names. The endpoints are closed, so a run that accepts every value fails later, with 1. */
function acceptsValues(script, args, cwd) {
  assert.equal(exitCode(script, args, cwd), 1, 'expected a network failure: a usage error (2) means a bad value');
}

/** Throws unless the tool accepts `args`, values included where that needs no build. */
const PARSERS = {
  'tools/verify-deployment.mjs': (args, cwd) => {
    const parsed = parseVerifyDeployment(args);
    assert.ok(parsed.rpc && parsed.registry, '--rpc and --registry are required');
    const i = args.indexOf('--verifiers');
    if (i >= 0) assert.deepEqual(parseVerifiersArg(args[i + 1]).map((v) => v.name).sort(), PHASE1_VERIFIERS.map((v) => v.name).sort());
    acceptsValues('tools/verify-deployment.mjs', args, cwd);
  },
  'tools/deploy-plan.mjs': (args) => assert.ok(parseDeployPlan(args).config),
  'tools/target-probe.mjs': (args, cwd) => {
    assert.ok(parseTargetProbe(args).options.rpc);
    acceptsValues('tools/target-probe.mjs', args, cwd);
  },
  'tools/verify-extension.mjs': (args) => parseVerifyExtension(args),
  'tools/rehearse-local.mjs': (args) => parseRehearse(args),
  'client/tools/pin-registry.mjs': (args, cwd) => {
    const parsed = parsePinRegistry(args);
    assert.ok(parsed.rpc && parsed.registry);
    acceptsValues('client/tools/pin-registry.mjs', args, cwd);
  },
  // Its parser is not exported. In an empty directory `init` works and the rest can fail (1), but not as a usage error (2).
  'tools/deploy-evidence.mjs': (args, cwd) => {
    const i = args.indexOf('--role');
    if (i >= 0) assert.ok(ROLES.includes(args[i + 1]), 'unknown role');
    const code = exitCode('tools/deploy-evidence.mjs', args, cwd);
    if (args[0] === 'init') assert.equal(code, 0);
    else assert.notEqual(code, 2);
  },
  // These reject unknown options before they look at --help.
  'tools/build-manifest.mjs': (args, cwd) => assert.equal(exitCode('tools/build-manifest.mjs', [...args, '--help'], cwd), 0),
  'tools/deploy-plan-extensions.mjs': (args, cwd) => {
    assert.ok(args.includes('--config'));
    assert.equal(exitCode('tools/deploy-plan-extensions.mjs', [...args, '--help'], cwd), 0);
  },
  'client/tools/gen-registry-code.mjs': (args, cwd) => assert.notEqual(exitCode('client/tools/gen-registry-code.mjs', args, cwd), 2),
  // This one ignores arguments it does not know, so only the exact documented form is allowed.
  'client/tools/verifier-codehashes.mjs': (args) => assert.deepEqual(args, ['--check']),
};

test('every node command in the guide is accepted by the real tool', () => {
  const list = commands();
  assert.ok(list.length >= 40, `only ${list.length} commands found: the extraction is broken`);
  const cwd = mkdtempSync(join(tmpdir(), 'popper-docs-readiness-'));
  mkdirSync(join(cwd, DUMMY.WORK));
  const used = new Set();
  try {
    for (const command of list) {
      const [node, script, ...rest] = words(command);
      assert.equal(node, 'node');
      if (script === '-e') {
        assert.equal(rest[0], FORWARDER);
        continue;
      }
      if (script === '--test') {
        for (const f of rest) assert.ok(existsSync(resolve(ROOT, f)), `${f} does not exist`);
        continue;
      }
      assert.ok(Object.hasOwn(PARSERS, script), `no parser check for ${script}`);
      used.add(script);
      try {
        PARSERS[script](fill(rest), cwd);
      } catch (e) {
        assert.fail(`rejected: ${command}\n${e.message}`);
      }
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  assert.deepEqual([...used].sort(), Object.keys(PARSERS).sort(), 'a tool of the readiness list is no longer in the guide');
});

test('the parser checks can fail', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'popper-docs-readiness-'));
  try {
    for (const [script, check] of Object.entries(PARSERS)) {
      const args = ['--check', '--config', 'x.json', '--rpc', DUMMY.RPC_URL, '--registry', DUMMY.REGISTRY, '--no-such-flag'];
      const own = script === 'tools/deploy-evidence.mjs' ? ['verify', '--dir', 'x', '--no-such-flag'] : args;
      assert.throws(() => check(own, cwd), `${script} accepted an unknown flag`);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('a value the tool rejects is caught, not only an unknown option', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'popper-docs-readiness-'));
  const base = ['--rpc', DUMMY.RPC_URL, '--registry', DUMMY.REGISTRY];
  try {
    for (const [script, ...bad] of [
      ['tools/verify-deployment.mjs', '--fee-sink-kind', 'eao'], ['tools/verify-deployment.mjs', '--min-deposit', '0.005'],
      ['client/tools/pin-registry.mjs', '--chain', 'abc'], ['tools/target-probe.mjs', '--chain', 'abc'],
    ]) assert.throws(() => PARSERS[script]([...base, ...bad], cwd), /bad value/, `${script} ${bad.join(' ')}`);
    assert.throws(() => PARSERS['tools/deploy-evidence.mjs'](['init', '--dir', 'b', '--commit', 'HEAD', '--chain', '84532'], cwd));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

const VERIFY = 'node tools/verify-deployment.mjs ';

test('a --strict command in the guide leaves out nothing that strict mode needs', () => {
  const strict = commands().filter((c) => c.startsWith(VERIFY) && c.includes('--strict'));
  assert.ok(strict.length >= 2);
  for (const command of strict) {
    const args = fill(words(command).slice(2)).filter((a) => a !== '--json');
    const r = spawnSync(process.execPath, [join(ROOT, 'tools/verify-deployment.mjs'), ...args, '--json'], { encoding: 'utf8', timeout: 60_000 });
    assert.deepEqual(JSON.parse(r.stdout).warnings, [], `can never be strictOk: ${command}`);
  }
});

test('rows that promise expected values pass them, and the guide says what a warning does', () => {
  const need = {
    'Constructor parameter verification': ['--fee-sink ', '--min-deposit ', '--max-deposit ', '--deploy-tx '],
    'Immutable parameter verification': ['--fee-sink ', '--min-deposit ', '--max-deposit '],
    'Fee-sink verification': ['--fee-sink ', '--fee-sink-kind '],
    'Commit-deposit bound verification': ['--min-deposit ', '--max-deposit '],
    'Chain id validation': ['--chain '],
  };
  for (const [item, flags] of Object.entries(need)) {
    const row = DOC.split('\n').find((l) => l.startsWith(`| ${item} |`));
    const command = [...row.matchAll(/`(node [^`]+)`/g)].map((m) => m[1]).find((c) => c.startsWith(VERIFY));
    for (const flag of flags) assert.ok(command.includes(flag), `${item}: without ${flag.trim()} the tool only checks self-consistency`);
  }
  assert.match(DOC.replace(/\s+/g, ' '), /without `--strict` a warning still exits 0/i);
});

test('every readiness item has a row with all five cells filled', () => {
  const rows = DOC.split('\n').filter((l) => l.startsWith('| ')).map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));
  for (const item of ITEMS) {
    const row = rows.filter((r) => r[0] === item);
    assert.equal(row.length, 1, `expected exactly one row for: ${item}`);
    assert.equal(row[0].length, 5, `${item}: the table needs five cells (a pipe inside a cell?)`);
    assert.ok(row[0].every((c) => c.length > 0), `${item}: empty cell`);
  }
});

test('check ids named in the guide are ones verify-deployment reports', () => {
  const source = readFileSync(resolve(ROOT, 'tools/verify-deployment.mjs'), 'utf8');
  const named = [...PROSE.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]);
  assert.ok(named.includes('registry_bytecode'));
  for (const id of new Set(named)) assert.ok(source.includes(`'${id}'`), `${id} is not a check id`);
});

test('relative links resolve, anchors included', () => {
  const links = [...PROSE.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
  assert.ok(links.includes('../base-sepolia-runbook.md') && links.includes('../deployment-checklist.md'));
  for (const link of links) {
    assert.ok(!/^[a-z]+:/i.test(link), `external link: ${link}`);
    const [path, anchor] = link.split('#');
    const target = path === '' ? resolve(ROOT, DOC_PATH) : resolve(ROOT, dirname(DOC_PATH), path);
    assert.ok(existsSync(target), `broken link: ${link}`);
    if (anchor) {
      const slugs = [...readFileSync(target, 'utf8').matchAll(/^#+ (.+)$/gm)]
        .map((m) => m[1].trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-'));
      assert.ok(slugs.includes(anchor), `broken anchor: ${link}`);
    }
  }
});

test('wording: no em dash, strong words only when negated, and the two plain statements are there', () => {
  assert.ok(!DOC.includes('\u2014'), 'em dash');
  // the client's own field name in the printed pin entry is a negation by value
  const text = DOC.replaceAll('"audited": false', '').replace(/\n(?!\n|\||[-*#])/g, ' ');
  for (const clause of text.split(/[.!?;:](?=\s)|\||\n/)) {
    if (/\b(audited|risk[- ]free|production[- ]ready)\b/i.test(clause)) {
      assert.match(clause, /\b(no|not|none|never|nothing|neither|nor|without)\b/i, `unnegated claim: ${clause.trim()}`);
    }
  }
  const flat = DOC.replace(/\s+/g, ' ');
  assert.match(flat, /Nothing was deployed to any public network by this work, and no registry address is pinned/);
  assert.match(flat, /Signing, broadcasting and a real testnet deployment each need separate, explicit authorization from the repository owner/);
  assert.match(flat, /## What still needs the owner/);
});

test('what the guide says the planner prints is what it prints', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'popper-docs-readiness-'));
  try {
    const config = JSON.parse(readFileSync(resolve(ROOT, 'deploy/base-sepolia.example.json'), 'utf8'));
    writeFileSync(join(cwd, 'config.json'), JSON.stringify({ ...config, feeSink: '0xa0Ee7A142d267C1f36714E4a8F75612F20a79720', name: 'Local rehearsal' }));
    const r = spawnSync(process.execPath, [join(ROOT, 'tools/deploy-plan.mjs'), '--config', join(cwd, 'config.json')], { cwd, encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.split('\n').map((l) => l.trim());
    // both forge commands pin the build profile, and the guide's own forge commands do too
    const forge = lines.filter((l) => l.includes('forge script '));
    assert.equal(forge.length, 2);
    for (const l of forge) assert.ok(l.startsWith('FOUNDRY_PROFILE=default forge script '), l);
    assert.ok(forge.some((l) => l.endsWith('--broadcast --slow')), 'broadcast command');
    for (const [l] of DOC.matchAll(/^.*forge script .*$/gm)) assert.match(l, /FOUNDRY_PROFILE=default forge script /, l);
    // the unset line the guide tells you to paste is the planner's, word for word
    const unset = lines.find((l) => l.startsWith('unset '));
    assert.ok(unset && DOC.includes(`\n${unset}\n`), 'the unset line of the planner');
    const verify = lines.find((l) => l.startsWith(VERIFY));
    for (const part of ['--deploy-tx "$DEPLOY_TX"', '--fee-sink-kind ', '> deployment-report.json']) assert.ok(verify.includes(part), part);
    assert.ok(lines.some((l) => l.startsWith('node client/tools/pin-registry.mjs ') && l.includes('--report deployment-report.json')));
    // every "set manually" line the guide pastes is a line the planner prints
    for (const [line] of DOC.matchAll(/# set manually: .*/g)) assert.ok(lines.includes(line), line);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('the tools said to be missing from the runbook are missing, and target-probe is in it', () => {
  const runbook = readFileSync(resolve(ROOT, 'docs/base-sepolia-runbook.md'), 'utf8');
  const [, named] = /- (`build-manifest`[^.]*) are not runbook steps yet/.exec(DOC.replace(/\n +/g, ' '));
  for (const [, tool] of named.matchAll(/`([a-z-]+)`/g)) assert.ok(!runbook.includes(`tools/${tool}.mjs`), `the runbook now runs ${tool}`);
  assert.ok(runbook.includes('tools/target-probe.mjs'));
});
