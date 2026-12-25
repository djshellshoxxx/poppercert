// deploy-plan-extensions.test.mjs - validation rules, refused chains, agreement with the deploy scripts, and error
// hygiene for tools/deploy-plan-extensions.mjs. No forge and no network.
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  buildPlan, formatPlan, main, parseConfigText, TARGETS, NOTICE, MAX_UINT40, COMMIT_MATURITY_S, REVEAL_WINDOW_S,
} from './deploy-plan-extensions.mjs';
import { BUILD_NOTE, BUILD_OVERRIDE_ENV } from './lib/build-env.mjs';
import { parseAddress, ZERO_ADDRESS } from '../client/js/address.js';
import { parseBondId } from '../client/js/format.js';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const EXAMPLE = join(ROOT, 'deploy/extensions.example.json');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const ADDR = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const TOKEN = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
const SALT = '0x' + 'Ab'.repeat(32);
const NOW = 1_800_000_000n;
const MARK = 'SECRETMARKER';

const hunt = (over = {}) => ({ registry: ADDR, bondId: '1', bountyToken: TOKEN, deadline: 1_900_000_000, ...over });
const base = (over = {}) => ({
  chainId: 84532, rpcEnvVar: 'RPC_URL', extensions: { deployTrustGate: false }, huntPool: hunt(), testVault: {}, ...over,
});
const build = (cfg, target) => buildPlan(cfg, { now: NOW, target });
const only = (target, cfg = base()) => {
  const r = build(cfg, target);
  assert.equal(r.ok, true, r.errors.join('; '));
  assert.equal(r.plan.targets.length, 1);
  return r.plan.targets[0];
};

function withFile(content, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'plan-ext-'));
  try {
    const f = join(dir, 'c.json');
    writeFileSync(f, content);
    return fn(f, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
function run(argv) {
  let out = '';
  let err = '';
  const code = main(argv, { out: (s) => { out += s; }, err: (s) => { err += s; }, now: () => NOW });
  return { code, out, err };
}

test('the client helpers this tool imports still exist', () => {
  assert.equal(typeof parseAddress, 'function');
  assert.equal(typeof parseBondId, 'function');
  assert.equal(typeof ZERO_ADDRESS, 'string');
});

test('extensions target: env, profile, dry run without --broadcast, broadcast command', () => {
  const p = only('extensions');
  assert.deepEqual(p.env, { DEPLOY_TRUST_GATE: '0', EXPECTED_CHAIN_ID: '84532' });
  assert.equal(p.dryRun.command,
    'FOUNDRY_PROFILE=extensions forge script script/DeployExtensions.s.sol:DeployExtensions --rpc-url "$RPC_URL" --account "$DEPLOYER_ACCOUNT" -vvv');
  // --slow keeps forge's run record right: the --deploy-tx values are read from it
  assert.equal(p.broadcast.command, `${p.dryRun.command} --broadcast --slow`);
  const gate = only('extensions', base({ extensions: { deployTrustGate: true, deploySalt: SALT } }));
  assert.equal(gate.env.DEPLOY_TRUST_GATE, '1');
  assert.equal(gate.env.DEPLOY_SALT, SALT.toLowerCase());
});

test('hunt-pool target: runHuntPool() signature and HUNT_ values', () => {
  const p = only('hunt-pool');
  assert.deepEqual(p.env, {
    HUNT_REGISTRY: ADDR, HUNT_BOND_ID: '1', HUNT_BOUNTY_TOKEN: TOKEN, HUNT_DEADLINE: '1900000000', EXPECTED_CHAIN_ID: '84532',
  });
  assert.ok(p.dryRun.command.startsWith('FOUNDRY_PROFILE=extensions forge script script/DeployExtensions.s.sol:DeployExtensions --sig "runHuntPool()" '));
  assert.ok(p.notes.some((n) => n.includes('not checked')));
});

test('test-vault target: local chain, default profile, says rehearsal only', () => {
  const p = only('test-vault', base({ chainId: 31337, testVault: { deploySalt: SALT } }));
  assert.ok(p.dryRun.command.startsWith('FOUNDRY_PROFILE=default forge script script/DeployTestVault.s.sol:DeployTestVault '));
  assert.ok(p.broadcast.command.endsWith(' --broadcast --slow'));
  assert.deepEqual(p.env, { EXPECTED_CHAIN_ID: '31337', DEPLOY_SALT: SALT.toLowerCase() });
  assert.match(p.notes.join(' '), /local and testnet rehearsal only/);
});

test('no --target plans every section present; absent sections are skipped or refused', () => {
  assert.deepEqual(build(base()).plan.targets.map((t) => t.target), ['extensions', 'hunt-pool', 'test-vault']);
  const cfg = { chainId: 84532, rpcEnvVar: 'RPC_URL', testVault: {} };
  assert.deepEqual(build(cfg).plan.targets.map((t) => t.target), ['test-vault']);
  assert.equal(build(cfg, 'hunt-pool').ok, false);
  assert.equal(build({ chainId: 84532, rpcEnvVar: 'RPC_URL' }).ok, false);
  assert.equal(build(cfg, 'co-underwriting').ok, false);
});

test('only chains 84532 and 31337 get a plan at all', () => {
  for (const chainId of [1, 8453, 10, 11155111, 0, -1, 1.5, '84532', null, undefined, 2 ** 60]) {
    const r = build(base({ chainId }));
    assert.equal(r.ok, false, String(chainId));
    assert.equal(r.plan, null);
    assert.ok(r.errors.some((e) => e.startsWith('chainId:')));
  }
});

test('each validation rule refuses a bad value', () => {
  const bad = [
    null, [], 'x', 7,
    base({ extra: 1 }), base({ rpcEnvVar: undefined }), base({ rpcEnvVar: 'rpc-url' }), base({ rpcEnvVar: 'HUNT_REGISTRY' }),
    base({ rpcEnvVar: 'DEPLOY_SALT' }), base({ rpcEnvVar: 'DEPLOYER_ACCOUNT' }), base({ rpcEnvVar: 'FOUNDRY_PROFILE' }),
    base({ _comments: 'x' }), base({ _comments: { nope: 'x' } }), base({ _comments: { chainId: 1 } }),
    base({ extensions: null }), base({ extensions: {} }), base({ extensions: { deployTrustGate: 1 } }),
    base({ extensions: { deployTrustGate: '0' } }), base({ extensions: { deployTrustGate: false, other: 1 } }),
    base({ extensions: { deployTrustGate: false, deploySalt: '0x12' } }),
    base({ testVault: [] }), base({ testVault: { deploySalt: null } }), base({ testVault: { x: 1 } }),
    base({ huntPool: 1 }),
    ...['registry', 'bondId', 'bountyToken', 'deadline'].map((k) => base({ huntPool: hunt({ [k]: undefined }) })),
    base({ huntPool: hunt({ extra: 1 }) }),
    ...['registry', 'bountyToken'].flatMap((k) => [
      ZERO_ADDRESS, ADDR.toLowerCase(), ADDR.replace('aAeb', 'AAeb'), ` ${ADDR}`, '0x1234', 5,
    ].map((v) => base({ huntPool: hunt({ [k]: v }) }))),
    ...[1, '0', '-1', '01', '1.0', '0x1', '', (1n << 256n).toString()].map((bondId) => base({ huntPool: hunt({ bondId }) })),
    ...['1900000000', 0, -5, 1.5, Number(NOW), Number(NOW) - 1, Number(MAX_UINT40) + 1,
      Number(MAX_UINT40 - COMMIT_MATURITY_S - REVEAL_WINDOW_S) + 1].map((deadline) => base({ huntPool: hunt({ deadline }) })),
    base({ huntPool: hunt({ deploySalt: 'x' }) }),
  ];
  bad.forEach((cfg, i) => {
    const r = build(cfg);
    assert.equal(r.ok, false, `case ${i}`);
    assert.ok(r.errors.length > 0);
  });
  // A broken section fails the whole file, whatever --target says.
  assert.equal(build(base({ huntPool: hunt({ bondId: '0' }) }), 'extensions').ok, false);
});

test('boundary values are accepted, and a short deadline only warns', () => {
  const top = Number(MAX_UINT40 - COMMIT_MATURITY_S - REVEAL_WINDOW_S);
  assert.equal(build(base({ huntPool: hunt({ deadline: top }) })).ok, true);
  assert.equal(build(base({ huntPool: hunt({ bondId: '9'.repeat(77) }) })).ok, true);
  const soon = build(base({ huntPool: hunt({ deadline: Number(NOW) + 1 }) }));
  assert.equal(soon.ok, true);
  assert.ok(soon.warnings.some((w) => w.includes('huntPool.deadline')));
  assert.throws(() => buildPlan(base()), TypeError, 'the clock is never guessed');
});

test('hand-copied timing constants and limits match the registry and the pool source', () => {
  const reg = read('src/PopperRegistry.sol');
  assert.match(reg, /COMMIT_MATURITY = 10 minutes;/);
  assert.match(reg, /REVEAL_WINDOW = 24 hours;/);
  assert.equal(COMMIT_MATURITY_S, 600n);
  assert.equal(REVEAL_WINDOW_S, 86400n);
  assert.equal(MAX_UINT40, (1n << 40n) - 1n);
  const pool = read('extensions/HuntPool.sol');
  assert.match(pool, /deadline_ <= block\.timestamp\) revert InvalidDeadline/);
  assert.match(pool, /uint256\(deadline_\) \+ uint256\(commitMaturity\) \+ uint256\(revealWindow\) > type\(uint40\)\.max/);
});

/** Body of one Solidity function, by brace matching. */
function body(sol, name) {
  const at = sol.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `${name}() is gone`);
  let i = sol.indexOf('{', at);
  const start = i;
  for (let depth = 0; ; i++) {
    assert.ok(i < sol.length);
    if (sol[i] === '{') depth++;
    else if (sol[i] === '}' && --depth === 0) return sol.slice(start, i + 1);
  }
}
const envReads = (text) => new Set([...text.matchAll(/vm\.env[A-Za-z0-9_]*\(\s*"([A-Z0-9_]+)"/g)].map((m) => m[1]));
const requires = (text) => [...text.matchAll(/require\([^;]*?,\s*"([^"]+)"\s*\);/g)].map((m) => m[1]).sort();

test('script drift: printed env names are exactly the ones each entry point reads', () => {
  const ext = read('script/DeployExtensions.s.sol');
  const vault = read('script/DeployTestVault.s.sol');
  const vaultScript = vault.slice(vault.indexOf('contract DeployTestVault is Script'));
  const reads = {
    extensions: envReads(body(ext, 'run') + body(ext, '_guard')),
    'hunt-pool': envReads(body(ext, 'runHuntPool') + body(ext, '_guard')),
    'test-vault': envReads(body(vaultScript, 'run')),
  };
  // The whole file holds no env read outside the functions above.
  assert.deepEqual([...envReads(ext)].sort(), [...new Set([...reads.extensions, ...reads['hunt-pool']])].sort());
  assert.deepEqual([...envReads(vault)].sort(), [...reads['test-vault']].sort());
  assert.deepEqual(Object.keys(reads), [...TARGETS]);

  const full = base({
    extensions: { deployTrustGate: true, deploySalt: SALT }, huntPool: hunt({ deploySalt: SALT }), testVault: { deploySalt: SALT },
  });
  for (const cfg of [base(), full]) {
    for (const target of TARGETS) {
      const text = formatPlan(build(cfg, target).plan);
      const printed = new Set();
      for (const line of text.split('\n')) {
        const u = /^ {2}unset (.+)$/.exec(line);
        const e = /^ {2}export ([A-Z0-9_]+)=/.exec(line);
        if (u) for (const n of u[1].split(' ')) printed.add(n);
        if (e) printed.add(e[1]);
      }
      // besides what the script reads, only the build overrides, and no script reads one of those
      assert.ok(BUILD_OVERRIDE_ENV.every((n) => printed.has(n) && !reads[target].has(n)), target);
      for (const n of BUILD_OVERRIDE_ENV) printed.delete(n);
      assert.deepEqual([...printed].sort(), [...reads[target]].sort(), target);
    }
  }
});

test('script drift: entry points, contracts and require messages are the ones this validator mirrors', () => {
  const ext = read('script/DeployExtensions.s.sol');
  assert.match(ext, /contract DeployExtensions is Script/);
  assert.match(ext, /function runHuntPool\(\) external/);
  assert.match(read('script/DeployTestVault.s.sol'), /contract DeployTestVault is Script/);
  assert.match(read('script/DeployTestVault.s.sol'), /block\.chainid != 31337 && block\.chainid != 84532/);
  // A new require in either script must be looked at here (and mirrored if it is about an input).
  assert.deepEqual(requires(ext), [
    'DEPLOY_TRUST_GATE must be 0 or 1', 'HUNT_DEADLINE exceeds uint40', 'pool mismatch', 'pool mismatch',
    'trust gate: constants', 'validateClaim: sample', 'validateClaim: zero registry', 'wrong chain: EXPECTED_CHAIN_ID',
  ]);
  const vault = read('script/DeployTestVault.s.sol');
  assert.deepEqual(requires(vault.slice(vault.indexOf('contract DeployTestVault is Script'))), ['vault asset mismatch', 'wrong chain: EXPECTED_CHAIN_ID']);
});

test('the unset line comes first and clears stale shell values', () => {
  for (const target of TARGETS) {
    const lines = formatPlan(build(base(), target).plan).split('\n').filter((l) => /^ {2}(export|unset) /.test(l));
    assert.match(lines[0], /^ {2}unset /);
    const r = spawnSync('bash', ['-c', [...lines, 'echo "${DEPLOY_SALT-unset}"'].join('\n')], {
      env: { PATH: process.env.PATH, DEPLOY_SALT: SALT }, encoding: 'utf8',
    });
    assert.equal(r.stdout.trim(), 'unset', r.stderr);
  }
});

test('every plan ends with the notice and never mentions a co-underwriting deployment or a key flag', () => {
  for (const target of TARGETS) {
    const text = formatPlan(build(base(), target).plan);
    assert.ok(text.trimEnd().endsWith(NOTICE), target);
    assert.doesNotMatch(text, /CoUnderwriting|private-key|mnemonic|cast send/);
  }
  assert.match(NOTICE, /nothing here is deployed by this tool/i);
  assert.match(NOTICE, /separate explicit authorisation/);
  assert.match(NOTICE, /unaudited/);
});

test('the example file fails for every target until its placeholders are replaced', () => {
  const example = JSON.parse(readFileSync(EXAMPLE, 'utf8'));
  for (const target of [undefined, ...TARGETS]) assert.equal(build(example, target).ok, false);
  assert.equal(run(['--config', EXAMPLE]).code, 1);
  // Only the placeholders are wrong: filling them in gives a valid file.
  const filled = { ...example, huntPool: { ...example.huntPool, ...hunt() } };
  const r = build(filled);
  assert.equal(r.ok, true, r.errors.join('; '));
});

test('duplicate keys are refused at any depth, including escaped spellings', () => {
  for (const text of [
    '{"chainId":1,"chainId":84532}', '{"a":{"x":1,"x":2}}', '{"a":[{"x":1,"x":1}]}', '{"chainId":1,"chain\\u0049d":2}',
  ]) assert.throws(() => parseConfigText(text), /duplicate JSON key/);
  assert.deepEqual(parseConfigText('{"a":{"x":"y:\\"{"},"b":{"x":[":",2]}}'), { a: { x: 'y:"{' }, b: { x: [':', 2] } });
});

test('main: exit codes and --json shape', () => {
  withFile(JSON.stringify(base()), (f, dir) => {
    const ok = run(['--config', f]);
    assert.equal(ok.code, 0, ok.err);
    assert.ok(ok.out.includes('runHuntPool()'));
    const j = JSON.parse(run(['--config', f, '--target', 'hunt-pool', '--json']).out);
    assert.deepEqual(Object.keys(j), ['ok', 'errors', 'warnings', 'plan']);
    assert.equal(j.ok, true);
    assert.equal(j.plan.chainId, '84532');
    assert.deepEqual(Object.keys(j.plan.targets[0]), [
      'target', 'title', 'deployMode', 'unsetEnv', 'env', 'buildNote', 'requiredManual', 'dryRun', 'broadcast', 'verify', 'notes', 'notice',
    ]);
    assert.equal(run(['--config', join(dir, 'missing.json')]).code, 2);
    assert.equal(run(['--config', dir]).code, 2);
  });
  withFile(JSON.stringify(base({ huntPool: hunt({ deadline: Number(NOW) + 1 }) })), (f) => {
    const r = run(['--config', f]);
    assert.ok(r.out.startsWith('Warnings:'));
    assert.ok(r.out.trimEnd().endsWith(NOTICE));
  });
  const help = run(['--help']);
  assert.equal(help.code, 0);
  assert.ok(help.out.trimEnd().endsWith('In no audit wave: needs an owner decision before real use.'));
  for (const argv of [
    [], ['--config'], ['--config', '--json'], ['--config', 'a', '--config', 'b'], ['--json', '--json', '--config', 'a'],
    ['--config', 'a', '--target'], ['--config', 'a', '--target', 'nope'], ['--private-key', 'x'], ['extra'],
  ]) assert.equal(run(argv).code, 2, argv.join(' '));
});

test('errors never echo argument values, file paths, unknown keys or file content', () => {
  const check = (r, code) => {
    assert.equal(r.code, code, r.err);
    assert.ok(!(r.out + r.err).includes(MARK), r.out + r.err);
  };
  for (const json of [[], ['--json']]) {
    check(run([...json, `--${MARK}`]), 2);
    check(run([...json, MARK]), 2);
    check(run([...json, '--config', 'x', '--target', MARK]), 2);
    check(run([...json, '--config', `/nonexistent/${MARK}`]), 2);
    for (const content of [
      `${MARK} not json`, `{"${MARK}": 1`, `{"${MARK}":1,"${MARK}":2}`, `"${MARK}"`,
      JSON.stringify(base({ [MARK]: MARK })),
      JSON.stringify(base({ rpcEnvVar: MARK.toLowerCase(), chainId: MARK, _comments: { [MARK]: MARK } })),
      JSON.stringify(base({ extensions: { deployTrustGate: MARK, deploySalt: MARK, [MARK]: 1 } })),
      JSON.stringify(base({ huntPool: hunt({ registry: MARK, bondId: MARK, bountyToken: MARK, deadline: MARK }) })),
      ' '.repeat(70_000) + MARK,
    ]) withFile(content, (f) => check(run([...json, '--config', f]), 1));
  }
  withFile(Buffer.from([0x7b, 0xff, 0x7d]), (f) => check(run(['--config', f]), 1));
});

// Each case is otherwise a valid config, so only the guard under test can refuse it.
test('file guards: size cap, strict UTF-8 and non-regular files', () => {
  const good = JSON.stringify(base());
  withFile(good + ' '.repeat(70_000), (f) => {
    const r = run(['--config', f]);
    assert.equal(r.code, 1);
    assert.match(r.err, /config file is too large/);
  });
  const bytes = Buffer.from(JSON.stringify(base({ _comments: { chainId: 'X' } })));
  bytes[bytes.indexOf('"X"') + 1] = 0xff;
  withFile(bytes, (f) => {
    const r = run(['--config', f]);
    assert.equal(r.code, 1);
    assert.match(r.err, /not valid UTF-8/);
  });
  // A FIFO with no writer must neither hang the tool nor be read. Run it as a child so a hang cannot stall the suite.
  withFile(good, (_f, dir) => {
    const fifo = join(dir, 'fifo');
    assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
    const r = spawnSync(process.execPath, [join(here, 'deploy-plan-extensions.mjs'), '--config', fifo], {
      encoding: 'utf8', timeout: 20_000,
    });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /cannot read config file/);
  });
});

test('a repeated option is refused even when the config itself is valid', () => {
  withFile(JSON.stringify(base()), (f) => {
    for (const argv of [
      ['--config', f, '--config', f], ['--json', '--json', '--config', f],
      ['--config', f, '--target', 'extensions', '--target', 'hunt-pool'],
    ]) {
      const r = run(argv);
      assert.equal(r.code, 2, argv.join(' '));
      assert.match(r.err, /an option was given twice/);
    }
  });
});

test('--json: every failure is one line with an error string, shaped like deploy-plan', () => {
  const lines = (r) => r.out.trimEnd().split('\n');
  const shape = (r, code, errors) => {
    assert.equal(r.code, code, r.err);
    assert.equal(lines(r).length, 1, r.out);
    const j = JSON.parse(r.out);
    assert.deepEqual(Object.keys(j), ['ok', 'error', 'errors', 'warnings', 'plan']);
    assert.equal(j.ok, false);
    assert.equal(typeof j.error, 'string');
    assert.ok(j.error.length > 0);
    assert.equal(j.plan, null);
    if (errors) assert.deepEqual(j.errors, errors);
    else assert.deepEqual(j.errors, [j.error]);
    return j;
  };
  shape(run(['--json']), 2);
  shape(run(['--json', '--nope']), 2);
  shape(run(['--config', '/nonexistent/x', '--json']), 2);
  withFile('{', (f) => shape(run(['--config', f, '--json']), 1));
  withFile(JSON.stringify(base({ chainId: 1 })), (f) => {
    const r = run(['--config', f, '--json']);
    const j = shape(r, 1, ['chainId: only 84532 (Base Sepolia) and 31337 (local) are accepted']);
    assert.equal(j.error, 'config invalid');
  });
});

test('runs as a script', () => {
  const r = spawnSync(process.execPath, [join(here, 'deploy-plan-extensions.mjs'), '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('every target clears the build overrides left in a shell before its commands', () => {
  const stale = Object.fromEntries(BUILD_OVERRIDE_ENV.map((n) => [n, 'stale']));
  for (const target of TARGETS) {
    const t = only(target);
    assert.deepEqual(t.unsetEnv.filter((n) => BUILD_OVERRIDE_ENV.includes(n)), [...BUILD_OVERRIDE_ENV], target);
    const text = formatPlan(build(base(), target).plan);
    const lines = text.split('\n');
    assert.ok(lines.findIndex((l) => l.startsWith('  unset ')) < lines.findIndex((l) => l.includes('forge script')), target);
    assert.ok(lines.includes(`  # ${BUILD_NOTE}`), target);
    const shell = lines.filter((l) => /^ {2}(export|unset) /.test(l));
    const r = spawnSync('bash', ['-c', [...shell, 'env'].join('\n')], { env: { PATH: process.env.PATH, ...stale }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /=stale$/m, target);
  }
});

test('--help says what the unset line does not clear, in the words deploy-plan uses', () => {
  const help = run(['--help']).out.replace(/\s+/g, ' ');
  assert.ok(help.includes(BUILD_NOTE), help);
  for (const what of ['.env file', '~/.foundry/foundry.toml', 'lower case']) assert.ok(help.includes(what), what);
});

test('rpcEnvVar cannot be a name the unset line clears', () => {
  for (const name of BUILD_OVERRIDE_ENV) {
    const r = build(base({ rpcEnvVar: name }));
    assert.equal(r.ok, false, name);
    assert.ok(r.errors.some((e) => e.startsWith('rpcEnvVar:')), name);
  }
});

test('foundry.toml: the extensions profile sets only where sources, tests, output and cache are', () => {
  const toml = read('foundry.toml');
  const section = toml.slice(toml.indexOf('[profile.extensions]')).split('\n').slice(1);
  // Only the next table header ends a TOML table: a key below a comment line still belongs to this profile.
  const end = section.findIndex((l) => /^\s*\[/.test(l));
  assert.ok(end > 0, 'a table follows the extensions profile');
  const keys = section.slice(0, end).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split('=')[0].trim());
  // A compiler setting added here would have to be weighed against the unset line and the notes of this tool.
  assert.deepEqual(keys, ['src', 'test', 'out', 'cache_path']);
});

/* ------------------------------------------------------------------ the verify-extension commands */

const gateBoth = base({ extensions: { deployTrustGate: true } });
const words = (command) => command.split(' ');
const valueOf = (command, flag) => words(command)[words(command).indexOf(flag) + 1];

test('every instance a target creates gets a strict verify-extension command with the creation transaction', () => {
  const plan = build(gateBoth).plan;
  const commands = Object.fromEntries(plan.targets.map((t) => [t.target, t.verify.commands]));
  assert.deepEqual(commands.extensions.map((c) => [c.kind, c.contract]), [['solvency-falsifier', 'RegistrySolvencyFalsifier'], ['trust-gate', 'PopperTrustGate']]);
  assert.deepEqual(commands['hunt-pool'].map((c) => c.kind), ['hunt-pool']);
  assert.deepEqual(commands['test-vault'], []);
  assert.deepEqual(only('extensions').verify.commands.map((c) => c.kind), ['solvency-falsifier'], 'no trust gate, no command for it');
  // what the two scripts report deploying is what gets a command
  assert.deepEqual([...read('script/DeployExtensions.s.sol').matchAll(/_report\("([A-Za-z]+)"/g)].map((m) => m[1]).sort(),
    [...commands.extensions, ...commands['hunt-pool']].map((c) => c.contract).sort());
  for (const t of plan.targets) {
    for (const c of t.verify.commands) {
      assert.ok(c.command.startsWith(`node tools/verify-extension.mjs --kind ${c.kind} --address "$`), c.command);
      assert.ok(words(c.command).includes('--strict'));
      assert.equal(valueOf(c.command, '--chain'), '84532');
      assert.equal(valueOf(c.command, '--rpc'), '"$RPC_URL"');
      assert.equal(valueOf(c.command, '--rpc2'), '"$RPC_URL_2"');
      assert.equal(valueOf(c.command, '--deploy-tx'), `${valueOf(c.command, '--address').slice(0, -1)}_DEPLOY_TX"`);
    }
  }
});

test('the registry is the configured one for a hunt pool and a named variable otherwise', () => {
  assert.equal(valueOf(only('hunt-pool').verify.commands[0].command, '--registry'), ADDR);
  assert.equal(valueOf(only('extensions').verify.commands[0].command, '--registry'), '"$REGISTRY"');
});

test('the hunt pool command expects every immutable of HuntPool', () => {
  const immutables = [...read('extensions/HuntPool.sol').matchAll(/^\s*\S+ public immutable ([A-Z_]+);/gm)].map((m) => m[1]).sort();
  assert.equal(immutables.length, 7);
  const command = only('hunt-pool').verify.commands[0].command;
  const expected = [...command.matchAll(/--expect ([A-Z_]+)=(\S+)/g)].map((m) => [m[1], m[2]]);
  // --registry counts as the expectation for REGISTRY
  assert.deepEqual([...expected.map(([n]) => n), 'REGISTRY'].sort(), immutables);
  assert.deepEqual(Object.fromEntries(expected), {
    BOND_ID: '1', BOUNTY_TOKEN: TOKEN, DEADLINE: '1900000000', BOND_VAULT: '"$BOND_VAULT"', COMMIT_MATURITY: '600', REVEAL_WINDOW: '86400',
  });
});

test('every shell variable a verify command expands is explained on one line, and rpcEnvVar cannot take its name', () => {
  for (const t of build(gateBoth).plan.targets) {
    const used = new Set(t.verify.commands.flatMap((c) => [...c.command.matchAll(/\$([A-Z0-9_]+)/g)].map((m) => m[1])));
    used.delete('RPC_URL');
    assert.deepEqual([...used].sort(), t.verify.placeholders.map((p) => p.name).sort(), t.target);
    const text = formatPlan({ chainId: '84532', targets: [t] });
    for (const p of t.verify.placeholders) {
      assert.ok(!p.source.includes('\n'));
      assert.ok(text.includes(`\n  # set ${p.name}: ${p.source}\n`), p.name);
      const r = build(base({ rpcEnvVar: p.name }));
      assert.equal(r.ok, false, p.name);
      assert.ok(r.errors.some((e) => e.startsWith('rpcEnvVar:')), p.name);
    }
  }
});

test('the text plan prints the build and the commands after the broadcast, and the code hash only as an extra', () => {
  const text = formatPlan(build(gateBoth, 'extensions').plan);
  const lines = text.split('\n');
  const at = (s) => lines.findIndex((l) => l.includes(s));
  assert.ok(at('--broadcast --slow') < at('FOUNDRY_PROFILE=extensions forge build'));
  assert.ok(at('FOUNDRY_PROFILE=extensions forge build') < at('node tools/verify-extension.mjs'));
  assert.ok(at('node tools/verify-extension.mjs') < at('cast codehash'));
  assert.match(text, /Extra, and a narrower check: cast codehash/);
  assert.doesNotMatch(text, /Confirm on chain with cast codehash/);
  const vault = formatPlan(build(base(), 'test-vault').plan);
  assert.match(vault, /verify-extension has no kind for the test token or the test vault/);
  assert.doesNotMatch(vault, /node tools\/verify-extension/);
});

test('every printed verify command parses in verify-extension once the variables are filled', async () => {
  const { parseCli } = await import('./verify-extension.mjs');
  const env = {
    RPC_URL: 'http://127.0.0.1:8545', RPC_URL_2: 'http://localhost:8546', REGISTRY: ADDR, BOND_VAULT: TOKEN,
    SOLVENCY_FALSIFIER: ADDR, TRUST_GATE: ADDR, HUNT_POOL: ADDR,
    SOLVENCY_FALSIFIER_DEPLOY_TX: SALT, TRUST_GATE_DEPLOY_TX: SALT, HUNT_POOL_DEPLOY_TX: SALT,
  };
  for (const t of build(gateBoth).plan.targets) {
    for (const { command } of t.verify.commands) {
      const argv = words(command).slice(2).map((w) => w.replace(/"?\$([A-Z0-9_]+)"?/, (_, n) => env[n]));
      assert.ok(argv.every((a) => a !== 'undefined' && !a.includes('$')), command);
      const opts = parseCli(argv);
      assert.equal(opts.strict, true);
      assert.ok(opts.deployTx);
    }
  }
});
