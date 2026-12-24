// popper-doctor.test.mjs - every check against a fake checkout and a fake runner, then one real run in this worktree.
// Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GENERATORS, childEnv, forgeVersion, main, readPin, runChild } from './popper-doctor.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '..');
const CLI = join(here, 'popper-doctor.mjs');
const SHA = 'a'.repeat(40);

function fakeRoot(t, { omit = [], extra = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'popper-doctor-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    '.github/workflows/ci.yml': 'env:\n  FOUNDRY_VERSION: v1.5.1\nx: ${{ env.FOUNDRY_VERSION }}\n',
    'package.json': '{"dependencies":{"@o/c":"5.6.1"}}',
    'package-lock.json': '{"packages":{"node_modules/@o/c":{"version":"5.6.1"}}}',
    'node_modules/@o/c/package.json': '{"version":"5.6.1"}',
    'src/lib/A.sol': '',
    'out/A.sol/A.json': '{}',
    'extensions/B.sol': '',
    'out-extensions/B.sol/B.json': '{}',
    ...Object.fromEntries(GENERATORS.map((g) => [g.path, '// --check'])),
    ...extra,
  };
  for (const [path, text] of Object.entries(files)) {
    if (omit.includes(path)) continue;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** A runner that succeeds unless `override(cmd, args)` returns a result. Every call is recorded. */
function fakeRunner(override = () => null) {
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, ...opts });
    const r = override(cmd, args);
    if (r) return { code: 0, stdout: '', error: null, ...r };
    if (cmd === 'forge') return { code: 0, stdout: 'forge Version: 1.5.1-v1.5.1\n', error: null };
    if (cmd === 'git' && args[0] === 'rev-parse') return { code: 0, stdout: SHA + '\n', error: null };
    return { code: 0, stdout: '', error: null };
  };
  return { run, calls };
}

async function doctor(t, { argv = [], root, override, env = { PATH: '/x', HOME: '/h' }, nodeVersion = '22.1.0' } = {}) {
  const out = [];
  const err = [];
  const runner = fakeRunner(override);
  const code = await main([...argv, '--json'], {
    root: root ?? fakeRoot(t), run: runner.run, env, nodeVersion, nodePath: 'NODE', writeOut: (l) => out.push(l), writeErr: (l) => err.push(l),
  });
  const report = JSON.parse(out[0]);
  const by = Object.fromEntries((report.checks ?? []).map((c) => [c.id, c]));
  return { code, report, by, calls: runner.calls, out, err };
}

test('a healthy checkout passes; frozen-sources is SKIPPED without --base', async (t) => {
  const { code, report, by } = await doctor(t);
  assert.equal(code, 0);
  assert.equal(report.ok, true);
  assert.equal(by['frozen-sources'].status, 'SKIPPED');
  for (const c of report.checks) if (c.id !== 'frozen-sources') assert.equal(c.status, 'PASS', c.id);
  assert.match(report.note, /Nothing was installed, built or changed/);
});

test('an old Node fails with the command that fixes it', async (t) => {
  const { code, by } = await doctor(t, { nodeVersion: '20.11.0' });
  assert.equal(code, 1);
  assert.equal(by.node.status, 'FAIL');
  assert.match(by.node.fix, /nvm install 22/);
});

test('a missing forge fails, and what needs forge is SKIPPED, never passed', async (t) => {
  const { code, by, calls } = await doctor(t, { override: (cmd) => (cmd === 'forge' ? { code: null, error: 'missing' } : null) });
  assert.equal(code, 1);
  assert.equal(by.forge.status, 'FAIL');
  assert.match(by.forge.fix, /foundryup --install v1\.5\.1/);
  assert.equal(by['forge-version'].status, 'SKIPPED');
  assert.equal(by['gen-storage-layout'].status, 'SKIPPED');
  assert.ok(!calls.some((c) => c.args.some((a) => a.endsWith('gen-storage-layout.mjs'))));
});

test('cast or anvil missing, another forge version and a nightly all fail', async (t) => {
  const anvil = await doctor(t, { override: (cmd) => (cmd === 'anvil' ? { code: null, error: 'timeout' } : null) });
  assert.equal(anvil.by.anvil.status, 'FAIL');
  assert.match(anvil.by.anvil.reason, /timed out/);
  for (const stdout of ['forge Version: 1.6.0-v1.6.0\n', 'forge Version: 1.5.1-nightly\n', 'gibberish']) {
    const r = await doctor(t, { override: (cmd) => (cmd === 'forge' ? { stdout } : null) });
    assert.equal(r.code, 1, stdout);
    assert.equal(r.by['forge-version'].status, 'FAIL', stdout);
  }
});

test('the pin is read from ci.yml, and an absent or doubled pin fails', async (t) => {
  assert.equal(readPin('  FOUNDRY_VERSION: "v2.0.3" # pinned\n'), '2.0.3');
  assert.equal(readPin('  FOUNDRY_VERSION: v1.5.1\n  FOUNDRY_VERSION: v1.5.2\n'), null);
  assert.equal(readPin('  FOUNDRY_VERSION: stable\n'), null);
  assert.equal(forgeVersion('forge 0.2.0 (abc 2024)\n'), '0.2.0');
  const root = fakeRoot(t, { extra: { '.github/workflows/ci.yml': 'env: {}\n' } });
  const { by } = await doctor(t, { root });
  assert.equal(by['forge-version'].status, 'FAIL');
  // and the real file has exactly one readable pin
  assert.match(readPin(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')) ?? '', /^\d+\.\d+\.\d+$/);
});

test('dependencies missing or at another version fail with npm ci', async (t) => {
  for (const opts of [{ omit: ['node_modules/@o/c/package.json'] }, { extra: { 'node_modules/@o/c/package.json': '{"version":"5.0.0"}' } },
    { extra: { 'package-lock.json': 'not json' } }]) {
    const { code, by } = await doctor(t, { root: fakeRoot(t, opts) });
    assert.equal(code, 1);
    assert.equal(by['js-dependencies'].status, 'FAIL');
    assert.match(by['js-dependencies'].fix, /^npm ci /);
  }
});

test('missing artifacts fail, and the generators that need them are SKIPPED', async (t) => {
  const core = await doctor(t, { root: fakeRoot(t, { omit: ['out/A.sol/A.json'] }) });
  assert.equal(core.by.artifacts.status, 'FAIL');
  assert.equal(core.by.artifacts.fix, 'forge build');
  assert.equal(core.by['build-manifest'].status, 'SKIPPED');
  assert.equal(core.by['gen-abi'].status, 'SKIPPED');
  const ext = await doctor(t, { root: fakeRoot(t, { omit: ['out-extensions/B.sol/B.json'] }) });
  assert.equal(ext.by['artifacts-extensions'].fix, 'FOUNDRY_PROFILE=extensions forge build');
  assert.equal(ext.by['gen-extensions-abi'].status, 'SKIPPED');
  assert.equal(ext.by['gen-abi'].status, 'PASS');
});

test('a failing generator check fails with its write command; the manifest is never told to --write', async (t) => {
  const { code, by } = await doctor(t, {
    override: (cmd, args) => (cmd === 'NODE' && /gen-abi\.mjs|build-manifest\.mjs/.test(args[0]) ? { code: 1 } : null),
  });
  assert.equal(code, 1);
  assert.equal(by['gen-abi'].fix, 'node client/tools/gen-abi.mjs');
  assert.ok(!by['build-manifest'].fix.includes('--write'));
});

test('generators are discovered: new ones run, absent ones are SKIPPED, one without --check is not run', async (t) => {
  const root = fakeRoot(t, {
    omit: ['sdk/gen-surface.mjs'],
    extra: { 'client/tools/gen-new.mjs': '// has --check', 'client/tools/gen-blind.mjs': '// writes whatever you pass' },
  });
  const { by, calls } = await doctor(t, { root });
  assert.equal(by['gen-new'].status, 'PASS');
  assert.equal(by['gen-blind'].status, 'SKIPPED');
  assert.equal(by['gen-surface'].status, 'SKIPPED');
  assert.match(by['gen-surface'].reason, /not in this checkout/);
  assert.ok(!calls.some((c) => c.args[0]?.endsWith('gen-blind.mjs')));
});

test('every gen-*.mjs really in client/tools is in the known list or would be discovered', () => {
  const found = readdirSync(join(ROOT, 'client', 'tools')).filter((f) => /^gen-.*\.mjs$/.test(f));
  assert.ok(found.length >= 5);
  for (const f of found) assert.ok(GENERATORS.some((g) => g.path === `client/tools/${f}`), `${f} has no fix command in GENERATORS`);
});

test('children get argument arrays, a timeout and no RPC, key or Foundry variables', async (t) => {
  const env = {
    PATH: '/x', HOME: '/h', RPC_URL: 'https://secret', PRIVATE_KEY: '0xkey', ETH_RPC_URL: 'u', FOUNDRY_PROFILE: 'ci',
    DEPLOYER_ACCOUNT: 'a', GIT_DIR: '/elsewhere', NODE_OPTIONS: '--require=x',
  };
  const root = fakeRoot(t);
  const { calls } = await doctor(t, { argv: ['--base', 'main'], env, root });
  assert.ok(calls.length > 10);
  const allowed = ['PATH', 'HOME', 'LANG', 'NO_COLOR', 'FOUNDRY_OFFLINE', 'GIT_OPTIONAL_LOCKS', 'FOUNDRY_OUT', 'FOUNDRY_CACHE_PATH'];
  for (const c of calls) {
    assert.ok(Array.isArray(c.args));
    assert.ok(c.timeoutMs > 0);
    for (const k of Object.keys(c.env)) assert.ok(allowed.includes(k), k);
  }
  for (const c of calls.filter((x) => x.cmd === 'NODE')) {
    assert.equal(c.args.at(-1), '--check');
    assert.ok(!c.env.FOUNDRY_OUT.startsWith(root), 'forge output must be redirected out of the checkout');
    assert.ok(!existsSync(c.env.FOUNDRY_OUT), 'the temporary copy is removed afterwards');
  }
  assert.equal(childEnv({ HOME: '/h' }).PATH, undefined);
});

test('--base: unchanged passes; changed, untracked, unknown ref and git errors fail', async (t) => {
  const git = (sub, r) => (cmd, args) => (cmd === 'git' && args[0] === sub ? r : null);
  const ok = await doctor(t, { argv: ['--base', 'origin/main'] });
  assert.equal(ok.by['frozen-sources'].status, 'PASS');
  const diffCall = ok.calls.find((c) => c.cmd === 'git' && c.args[0] === 'diff');
  assert.deepEqual(diffCall.args.slice(-6), [SHA, '--', 'src', 'lib', 'foundry.toml', 'remappings.txt']);
  for (const override of [git('diff', { code: 1 }), git('diff', { code: 128 }), git('ls-files', { stdout: 'src/New.sol\n' }),
    git('ls-files', { code: 1 }), git('rev-parse', { code: 1 })]) {
    const r = await doctor(t, { argv: ['--base', 'main'], override });
    assert.equal(r.code, 1);
    assert.equal(r.by['frozen-sources'].status, 'FAIL');
  }
});

test('usage errors exit 2, say nothing about the argument values, and run nothing', async (t) => {
  for (const argv of [['--private-key=0xSECRET'], ['SECRET'], ['--base', '--SECRET'], ['--base', 'a b SECRET'], ['--base', 'x', '--base', 'y']]) {
    const r = await doctor(t, { argv });
    assert.equal(r.code, 2, argv.join(' '));
    assert.equal(r.report.ok, false);
    assert.equal(r.calls.length, 0);
    assert.ok(![...r.out, ...r.err].join('\n').includes('SECRET'));
  }
});

test('the default runner reports missing programs, timeouts and exit codes', async () => {
  const opts = { cwd: ROOT, env: childEnv(process.env), timeoutMs: 10_000 };
  assert.equal((await runChild('popper-no-such-program', [], opts)).error, 'missing');
  assert.equal((await runChild(process.execPath, ['-e', 'process.exit(3)'], opts)).code, 3);
  assert.equal((await runChild(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { ...opts, timeoutMs: 300 })).error, 'timeout');
});

test('a child that outgrows the output buffer is "too large", not "timed out", and still fails the check', async () => {
  const opts = { cwd: ROOT, env: childEnv(process.env), timeoutMs: 60_000 };
  for (const stream of ['stdout', 'stderr']) {
    const r = await runChild(process.execPath, ['-e', `process.${stream}.write('x'.repeat(5_000_000)); setTimeout(() => {}, 30_000)`], opts);
    assert.deepEqual(r, { code: null, stdout: '', error: 'too large' }, stream);
  }
  const out = [];
  const healthy = fakeRunner();
  const code = await main(['--json'], {
    root: ROOT, env: process.env, writeOut: (l) => out.push(l), writeErr: () => {},
    run: (cmd, args, o) => (cmd === 'anvil' ? { code: null, stdout: '', error: 'too large' } : healthy.run(cmd, args, o)),
  });
  const anvil = JSON.parse(out[0]).checks.find((c) => c.id === 'anvil');
  assert.equal(code, 1);
  assert.equal(anvil.status, 'FAIL');
  assert.match(anvil.reason, /too much output/);
  assert.doesNotMatch(anvil.reason, /timed out/);
});

test('the report that the deploy plan\'s verify command writes into the checkout is ignored by git', () => {
  const ignored = (path) => spawnSync('git', ['check-ignore', '--no-index', '-q', path], { cwd: ROOT }).status;
  assert.equal(ignored('deployment-report.json'), 0);
  assert.equal(ignored('docs/schemas/deployment-report.schema.json'), 1);
});

test('--help and the header carry the audit note', () => {
  const r = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.ok(r.stdout.trimEnd().endsWith('In no audit wave: needs an owner decision before real use.'));
});

const built = existsSync(join(ROOT, 'out')) && existsSync(join(ROOT, 'out-extensions'));
test('live: in this worktree every check is PASS or SKIPPED, and nothing in it changes',
  { skip: !built && !process.env.CI_REQUIRE_BUILD && 'no forge build' }, () => {
    const env = { ...process.env, PATH: `${process.env.HOME}/.foundry/bin${delimiter}${process.env.PATH || ''}` };
    const status = () => execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
    const manifest = () => readFileSync(join(ROOT, 'out', 'PopperRegistry.sol', 'PopperRegistry.json'), 'utf8');
    const before = [status(), manifest()];
    const r = spawnSync(process.execPath, [CLI, '--base', 'HEAD', '--json'], { encoding: 'utf8', env, timeout: 600_000 });
    const report = JSON.parse(r.stdout);
    assert.deepEqual(report.checks.filter((c) => c.status === 'FAIL'), []);
    assert.equal(r.status, 0);
    assert.deepEqual([status(), manifest()], before);
  });

/** A real git repository around the fake checkout: git runs for real, everything else is faked. */
function gitRoot(t) {
  const root = fakeRoot(t, { extra: { '.gitignore': 'out/\ncache/\n', 'foundry.toml': '[profile.default]\n', 'remappings.txt': 'a=b\n' } });
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: root });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  return { root, git };
}

async function frozen(t, root) {
  const out = [];
  const fake = fakeRunner();
  await main(['--base', 'HEAD', '--json'], {
    root, env: process.env, nodeVersion: '22.1.0', nodePath: 'NODE', writeOut: (l) => out.push(l), writeErr: () => {},
    run: (cmd, args, opts) => (cmd === 'git' ? runChild(cmd, args, opts) : fake.run(cmd, args, opts)),
  });
  return JSON.parse(out[0]).checks.find((c) => c.id === 'frozen-sources');
}

test('--base with real git: a source file hidden by .gitignore under a frozen path is not "unchanged"', async (t) => {
  const { root } = gitRoot(t);
  assert.equal((await frozen(t, root)).status, 'PASS');
  mkdirSync(join(root, 'src', 'out'), { recursive: true });
  writeFileSync(join(root, 'src', 'out', 'Extra.sol'), 'contract Extra {}');
  const c = await frozen(t, root);
  assert.equal(c.status, 'FAIL');
  assert.match(c.fix, /--ignored/);
});

test('--base with real git: an edit hidden by assume-unchanged or skip-worktree is not "unchanged"', async (t) => {
  for (const flag of ['--assume-unchanged', '--skip-worktree']) {
    const { root, git } = gitRoot(t);
    git('update-index', flag, 'remappings.txt');
    writeFileSync(join(root, 'remappings.txt'), 'a=elsewhere\n');
    assert.equal((await frozen(t, root)).status, 'FAIL', flag);
  }
});
