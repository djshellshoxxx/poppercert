// cli-contract.test.mjs - one table-driven contract for the operator CLIs: help, unknown options, key flags, JSON errors and
// side-effect-free import. To cover another tool, add a row to TOOLS.
// The last part needs no row: it lists every command-line entry point from the directories and starts each through a
// symlink, where a wrong entry guard shows as a silent exit 0. Those runs happen in a throwaway copy of the repository,
// without Foundry on PATH, so a generator that writes on any argument cannot touch the checkout.
// Run: node --test tools/cli-contract.test.mjs
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const REGISTRY = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const DEAD_RPC = 'http://127.0.0.1:9';

/**
 * file: the tool. usageArgs: a second usage mistake besides unknown options (incomplete command line).
 * failure: arguments that fail at run time (exit 1) without any live service, when the tool has such an error.
 */
const TOOLS = [
  { file: 'popper-keeper.mjs', usageArgs: ['--once'], failure: ['--rpc', DEAD_RPC, '--registry', REGISTRY, '--once'] },
  { file: 'deploy-plan.mjs', usageArgs: [], failure: ['--config', resolve(here, '../deploy/base-sepolia.example.json')] },
  { file: 'deploy-plan-extensions.mjs', usageArgs: [], failure: ['--config', resolve(here, '../deploy/extensions.example.json')] },
  { file: 'target-probe.mjs', usageArgs: [] },
  { file: 'popper-policy.mjs', usageArgs: ['pin'], failure: ['pin', '--registry', REGISTRY, '--bond', '1', '--rpc', DEAD_RPC] },
  // the two tools a deployment is judged by: a value typed after a wrong option must never come back in their output
  { file: 'verify-deployment.mjs', usageArgs: [] },
  { file: '../client/tools/pin-registry.mjs', usageArgs: [] },
];

const SECRET = '0x' + 'c0ffee5ec2e7'.repeat(5) + 'abcd';
const run = (file, args) => spawnSync(process.execPath, [resolve(here, file), ...args], { encoding: 'utf8', timeout: 30_000 });
const leaks = (r) => /c0ffee5ec2e7/i.test(r.stdout + r.stderr);

/** Under --json the whole of stdout is one JSON line with ok false. */
function assertJsonError(r) {
  const lines = r.stdout.split('\n').filter((l) => l !== '');
  assert.equal(lines.length, 1, `expected one stdout line, got: ${r.stdout}`);
  const rec = JSON.parse(lines[0]);
  assert.equal(rec.ok, false);
  assert.equal(typeof rec.error, 'string');
  assert.ok(rec.error.length > 0);
}

for (const { file, usageArgs, failure } of TOOLS) {
  test(`${file}: --help and -h exit 0 and print usage on stdout`, () => {
    for (const flag of ['--help', '-h']) {
      const r = run(file, [flag]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /usage/i);
      assert.equal(r.stderr, '');
    }
  });

  test(`${file}: unknown options, positionals and key flags exit 2 and never echo the value`, () => {
    const cases = [
      [`--nonsense=${SECRET}`], ['--nonsense', SECRET], [SECRET], [`--${SECRET}`],
      ['--private-key', SECRET], [`--private-key=${SECRET}`], ['--mnemonic', SECRET],
    ];
    for (const args of cases) {
      for (const json of [[], ['--json']]) {
        const r = run(file, [...args, ...json]);
        const label = `${args[0].slice(0, 20)} ${json.join('')}`;
        assert.equal(r.status, 2, label + r.stderr);
        assert.equal(leaks(r), false, label);
        if (json.length) assertJsonError(r);
        else assert.equal(r.stdout, '', label);
      }
    }
  });

  test(`${file}: an incomplete command line exits 2, with one JSON line under --json`, () => {
    const r = run(file, [...usageArgs, '--json']);
    assert.equal(r.status, 2, r.stderr);
    assertJsonError(r);
  });

  if (failure) {
    test(`${file}: a run-time failure exits 1, with one JSON line under --json`, () => {
      const r = run(file, [...failure, '--json']);
      assert.equal(r.status, 1, r.stderr);
      assertJsonError(r);
    });
  }

  test(`${file}: importing has no side effect (no output, no exit, no network)`, () => {
    const script = [
      "import net from 'node:net';",
      "const touched = () => { process.stdout.write('NETWORK'); throw new Error('network'); };",
      'globalThis.fetch = touched; net.Socket.prototype.connect = touched;',
      `await import(${JSON.stringify(pathToFileURL(resolve(here, file)).href)});`,
      "process.on('beforeExit', () => { process.stdout.write('IMPORTED'); process.exit(process.exitCode || 0); });",
    ].join('\n');
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'IMPORTED');
    assert.equal(r.stderr, '');
  });
}

/* ------------------------------------------------- every entry point, started through a symlink */

const root = resolve(here, '..');
const mjs = (dir) => readdirSync(join(root, dir)).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs')).map((f) => `${dir}/${f}`);
const ENTRY_POINTS = [...mjs('tools'), ...mjs('client/tools'), 'sdk/gen-surface.mjs', ...mjs('examples')].sort();
const UNKNOWN_OPTION = '--no-such-option-popper';

/**
 * Real gaps found by running the checks below, per file and half ('help' or 'unknown'). They are reported as todo. An
 * entry whose check starts passing fails the test until it is removed from here.
 */
const UNGUARDED = 'entry guard compares argv[1] unresolved: through a symlink it does nothing and exits 0';
const UNPARSED = 'does not parse its arguments: any argument starts the capture (anvil, then forge)';
const KNOWN = {
  'client/tools/capture-fixture.mjs': { help: UNPARSED, unknown: UNPARSED },
  'client/tools/gen-extensions-abi.mjs': {
    help: 'no --help: any argument other than --check rewrites client/js/extensions-abi.js',
    unknown: 'does not refuse unknown arguments: it rewrites client/js/extensions-abi.js',
  },
  'client/tools/gen-storage-layout.mjs': { help: 'no --help: it prints the usage line as an error, exit 2' },
  'client/tools/phase1.mjs': { help: 'a library module in a tools directory: it has no command line', unknown: 'a library module in a tools directory: it has no command line' },
  'client/tools/verifier-codehashes.mjs': { help: UNGUARDED + ' (--check too); run directly it has no --help', unknown: UNGUARDED + '; run directly it accepts unknown arguments' },
  ...Object.fromEntries(['popper-cert', 'popper-claim', 'popper-cli', 'popper-pools', 'popper-tx', 'rehearse-local', 'solvency-witness', 'watch-bonds']
    .map((name) => [`tools/${name}.mjs`, { help: UNGUARDED, unknown: UNGUARDED }])),
};

/** path below `dir` -> size and modification time, so that any create, delete or rewrite shows. */
function snapshot(dir, prefix = '', out = new Map()) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = lstatSync(path);
    if (st.isDirectory()) snapshot(path, `${prefix}${name}/`, out);
    else out.set(prefix + name, `${st.size} ${st.mtimeMs}`);
  }
  return out;
}

function changedFiles(before, after) {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((n) => before.get(n) !== after.get(n)).sort();
}

const gitStatus = () => spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: root, encoding: 'utf8' });

test('every command-line entry point, started through a symlink: help works, an unknown option is refused, nothing is written', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'popper-entry-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const copy = join(temp, 'repo');
  const cwd = join(temp, 'cwd');
  const links = join(temp, 'links');
  for (const d of [copy, cwd, links]) mkdirSync(d);
  for (const part of ['tools', 'client', 'sdk', 'examples', 'deploy', 'docs', 'out', 'out-extensions']) {
    if (existsSync(join(root, part))) cpSync(join(root, part), join(copy, part), { recursive: true });
  }
  // one link per directory (a symlinked parent) and one per file
  const dirs = [...new Set(ENTRY_POINTS.map(dirname))];
  for (const [i, dir] of dirs.entries()) symlinkSync(join(copy, dir), join(links, `dir${i}`), 'dir');
  const linked = (file, i) => {
    const flat = join(links, `${i}-${file.split('/').pop()}`);
    symlinkSync(join(copy, file), flat);
    return [flat, join(links, `dir${dirs.indexOf(dirname(file))}`, file.split('/').pop())];
  };

  const env = { PATH: dirname(process.execPath), HOME: cwd };
  const statusBefore = gitStatus();
  let files = snapshot(temp);

  /** null when the half holds through both links, otherwise what went wrong. */
  const problem = (paths, half) => {
    for (const path of paths) {
      const r = spawnSync(process.execPath, [path, half === 'help' ? '--help' : UNKNOWN_OPTION], { cwd, env, encoding: 'utf8', timeout: 60_000 });
      const after = snapshot(temp);
      const changed = changedFiles(files, after);
      files = after;
      if (changed.length) return `wrote or changed ${changed.join(', ')}`;
      if (half === 'help') {
        if (r.status !== 0) return `--help exit ${r.status}, not 0`;
        if (!/usage|node (tools|client|sdk|examples)\//i.test(r.stdout)) return `--help exit 0 with ${r.stdout.length} bytes of stdout and no usage text`;
      } else {
        if (r.status !== 2) return `unknown option exit ${r.status}, not 2`;
        if (!r.stderr.trim()) return 'unknown option exit 2 with an empty stderr';
      }
    }
    return null;
  };

  for (const [i, file] of ENTRY_POINTS.entries()) {
    const paths = linked(file, i);
    files = snapshot(temp);
    for (const half of ['help', 'unknown']) {
      await t.test(`${file}: ${half === 'help' ? '--help through a symlink' : 'unknown option through a symlink'}`, (s) => {
        const found = problem(paths, half);
        const known = KNOWN[file]?.[half];
        if (!known) return assert.equal(found, null);
        assert.notEqual(found, null, `${file} now passes the ${half} check: remove it from KNOWN`);
        s.todo(`${known} (${found})`);
      });
    }
  }

  await t.test('the KNOWN table names only entry points that exist', () => {
    for (const file of Object.keys(KNOWN)) assert.ok(ENTRY_POINTS.includes(file), file);
  });
  await t.test('git status of the repository is the same before and after', (s) => {
    if (statusBefore.status !== 0) return s.skip('not a git checkout');
    assert.equal(gitStatus().stdout, statusBefore.stdout);
  });
});
