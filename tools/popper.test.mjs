// popper.test.mjs - the front door: what it lists, that starting a tool through it is the same as starting the tool, what it
// refuses, and that it never says anything about the arguments it passes on. No network, no forge build. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIENT_TOOLS, listTools } from './gen-cli-docs.mjs';
import { TABLE_HEADER, USAGE, loadTable, main, resolveName, toolList } from './popper.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const DISPATCHER = join(here, 'popper.mjs');
const SECRET = '0xc0ffee5ec2e7c0ffee5ec2e7c0ffee5ec2e7c0ffee5ec2e7c0ffee5ec2e7abcd';
const REGISTRY = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const WAVE_NOTE = 'In no audit wave: needs an owner decision before real use.';

const node = (args, opts = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000, ...opts });
const door = (args, opts) => node([DISPATCHER, ...args], opts);
const clientCommands = CLIENT_TOOLS.filter((r) => r[2] !== 'not a command').map((r) => r[0]);
const expectedFiles = [...listTools(root).map((f) => `tools/${f}`), ...clientCommands.map((f) => `client/tools/${f}`)].sort();

/** A throwaway checkout: the real dispatcher next to fake tools, so signals and odd children can be tried. */
function fixture(t, tools) {
  const dir = mkdtempSync(join(tmpdir(), 'popper-door-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'tools', 'lib'), { recursive: true });
  for (const f of ['popper.mjs', 'gen-cli-docs.mjs', 'lib/is-main.mjs']) copyFileSync(join(here, f), join(dir, 'tools', f));
  const rows = Object.entries(tools).map(([name, source]) => {
    writeFileSync(join(dir, 'tools', `${name}.mjs`), source);
    return `| \`${name}.mjs\` | developer | a fake | offline | no | none |`;
  });
  writeFileSync(join(dir, 'tools', 'README.md'), [TABLE_HEADER, '|---|---|---|---|---|---|', ...rows, ''].join('\n'));
  return { dir, door: join(dir, 'tools', 'popper.mjs') };
}

/* ---------------------------------------------------------------- the list */

test('list --json covers exactly the tools cli.md lists plus the client/tools commands', () => {
  const r = door(['list', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.equal(r.stdout.trim().split('\n').length, 1);
  const report = JSON.parse(r.stdout);
  assert.equal(report.ok, true);
  assert.deepEqual(report.tools.map((x) => x.file).sort(), expectedFiles);
  for (const row of report.tools) {
    assert.deepEqual(Object.keys(row), ['name', 'file', 'audience', 'summary', 'node', 'writes', 'wave']);
    assert.match(row.audience, /^(claimant|hunter|certificate reader|pool user|deployer or operator|developer)$/);
    for (const k of ['summary', 'node', 'writes']) assert.ok(row[k].length > 0, `${row.name} ${k}`);
    if (row.file.startsWith('client/')) assert.equal(row.wave, null);
    else assert.match(row.wave, /^(1|2|none)$/);
  }
  const by = Object.fromEntries(report.tools.map((x) => [x.name, x]));
  assert.equal(by['popper-hunt'].audience, 'hunter');
  assert.equal(by['popper-verify'].audience, 'certificate reader');
  assert.equal(by['popper-pools'].audience, 'pool user');
  assert.equal(by['deploy-plan'].audience, 'deployer or operator');
  assert.equal(by['verify-deployment'].wave, '1');
  assert.equal(by.popper.wave, 'none');
});

test('the summaries are the cells of tools/README.md, not a second copy', () => {
  const readme = readFileSync(join(here, 'README.md'), 'utf8');
  for (const row of toolList().filter((x) => x.file.startsWith('tools/'))) {
    const line = readme.split('\n').find((l) => l.startsWith(`| \`${row.name}.mjs\` |`));
    assert.ok(line.replaceAll('`', '').includes(`| ${row.summary} | ${row.node} | ${row.writes} | ${row.wave} |`), row.name);
  }
});

test('writes of a client/tools row names files, not the flags it takes', () => {
  const by = Object.fromEntries(toolList().map((x) => [x.name, x]));
  assert.equal(by['pin-registry'].writes, 'no file');
  assert.equal(by['gen-abi'].writes, 'client/js/registry-abi.js when run with no flag');
  for (const row of toolList().filter((x) => x.file.startsWith('client/'))) {
    assert.match(row.writes, /^no file$|(client|docs)\/|the fixture/, `${row.name}: ${row.writes}`);
  }
});

test('no argument and list print the same grouped text, one line per tool', () => {
  const bare = door([]);
  const list = door(['list']);
  assert.equal(bare.status, 0, bare.stderr);
  assert.equal(bare.stdout, list.stdout);
  const lines = bare.stdout.split('\n');
  const groups = lines.filter((l) => /^[a-z][a-z ]*$/.test(l));
  assert.deepEqual(groups, ['claimant', 'hunter', 'certificate reader', 'pool user', 'deployer or operator', 'developer']);
  for (const row of toolList()) assert.equal(lines.filter((l) => l.startsWith(`  ${row.name} `)).length, 1, row.name);
  assert.match(bare.stdout, /never proof that its claim is true/);
  const hunter = bare.stdout.split('\n\nhunter\n')[1].split('\n\n')[0];
  assert.match(hunter, /see also: .*popper-cli/, 'a tool two groups use is named under the second one too');
});

/* ---------------------------------------------------------------- dispatch */

const SAME = [
  ['a passing run', 'popper-tx', ['export', 'settle', '--bond', '1', '--registry', REGISTRY, '--chain', '84532', '--json'], 0],
  ['a usage error', 'popper-tx', ['export', '--no-such-option'], 2],
  ['a run-time failure', 'popper-tx', ['export', 'settle', '--bond', '0', '--registry', REGISTRY, '--chain', '84532', '--json'], 1],
  ['a client tool usage error', 'gen-abi', ['--no-such-option'], 2],
];

for (const [label, name, args, code] of SAME) {
  test(`${label}: same stdout, stderr and exit code as starting ${name} directly`, () => {
    const file = toolList().find((x) => x.name === name).file;
    const direct = node([join(root, file), ...args], { cwd: tmpdir() });
    const through = door([name, ...args], { cwd: tmpdir() });
    assert.equal(direct.status, code, direct.stderr);
    assert.equal(through.status, direct.status);
    assert.equal(through.stdout, direct.stdout);
    assert.equal(through.stderr, direct.stderr);
  });
}

test('arguments, stdin and the working directory reach the child untouched', (t) => {
  const f = fixture(t, {
    'popper-echo': "import { readFileSync } from 'node:fs';\nprocess.stdout.write(JSON.stringify([process.argv.slice(2), readFileSync(0, 'utf8'), process.cwd()]));\n",
  });
  const args = ['--json', '-h', '--', 'a b', '$(id)', ';rm', '', '../x', '--help'];
  const r = node([f.door, 'echo', ...args], { input: 'from stdin', cwd: f.dir });
  assert.equal(r.status, 0, r.stderr);
  const [got, stdin, cwd] = JSON.parse(r.stdout);
  assert.deepEqual(got, args);
  assert.equal(stdin, 'from stdin');
  assert.ok(cwd.endsWith(f.dir.split('/').pop()));
});

test('popper-cli and cli are the same tool, and help runs it with --help', () => {
  const table = loadTable();
  assert.equal(resolveName(table, 'cli'), resolveName(table, 'popper-cli'));
  const direct = node([join(here, 'popper-cli.mjs'), '--help']);
  for (const name of ['cli', 'popper-cli']) {
    const r = door(['help', name]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, direct.stdout);
  }
});

test('help for a client/tools command prints its row and runs nothing', () => {
  const calls = [];
  const out = [];
  return main(['help', 'capture-fixture'], { writeOut: (l) => out.push(l), writeErr: () => {}, spawn: (...a) => calls.push(a) }).then((code) => {
    assert.equal(code, 0);
    assert.deepEqual(calls, []);
    assert.match(out.join('\n'), /any run rewrites the fixture/);
    assert.match(out.join('\n'), /not run/);
  });
});

test('the child is started with node and an argument array, never a shell', async () => {
  const calls = [];
  const fake = (...a) => {
    calls.push(a);
    return { once: (ev, fn) => ev === 'exit' && setImmediate(fn, 7, null), kill: () => {} };
  };
  assert.equal(await main(['cli', 'x; y'], { spawn: fake, writeOut: () => {}, writeErr: () => {} }), 7);
  assert.deepEqual(calls, [[process.execPath, [join(here, 'popper-cli.mjs'), 'x; y'], { stdio: 'inherit' }]]);
});

test('a tool that cannot be started exits 1 without repeating the arguments', async () => {
  const err = [];
  const io = (spawnFn) => ({ spawn: spawnFn, writeOut: () => {}, writeErr: (l) => err.push(l) });
  const throws = () => {
    throw new Error(`spawn failed ${SECRET}`);
  };
  const emits = () => ({ once: (ev, fn) => ev === 'error' && setImmediate(fn, new Error(SECRET)), kill: () => {} });
  assert.equal(await main(['cli', SECRET], io(throws)), 1);
  assert.equal(await main(['cli', SECRET], io(emits)), 1);
  assert.ok(err.length === 2 && !err.join('\n').includes('c0ffee'), err.join('\n'));
});

/* ---------------------------------------------------------------- refusals */

test('unknown names, paths and traversal are refused with a fixed message', () => {
  const bad = [
    SECRET, `--${SECRET}`, '--no-such-option-popper', '--json', '--private-key', 'nope', 'popper-cli.mjs', './popper-cli', '../tools/popper-cli',
    'tools/popper-cli.mjs', join(here, 'popper-cli.mjs'), '/bin/sh', '..', '.', 'lib/is-main', 'lib', 'gen-cli-docs', 'phase1', 'popper-popper-cli',
    'constructor', '__proto__', 'CLI', 'cli ', '',
  ];
  const first = door(['nope']).stderr;
  assert.match(first, /popper-cli/);
  for (const name of bad) {
    for (const args of [[name], ['help', name], [name, SECRET]]) {
      // `help` alone followed by a help flag is the usage text, everything else here must be refused
      const r = door(args);
      assert.equal(r.status, 2, `${args.join(' ').slice(0, 40)}: ${r.stdout}`);
      assert.equal(r.stdout, '');
      assert.equal(r.stderr, first, args.join(' ').slice(0, 40));
      assert.ok(!r.stderr.includes('c0ffee'));
    }
  }
});

test('extra arguments to list, help and --help are usage errors that echo nothing', () => {
  for (const args of [['list', SECRET], ['list', '--json', '--json'], ['list', '--json', SECRET], ['help', 'cli', SECRET], ['--help', SECRET], ['-h', 'x']]) {
    const r = door(args);
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout.includes('c0ffee') || r.stderr.includes('c0ffee'), false);
  }
  const json = door(['list', '--json', SECRET]);
  assert.equal(JSON.parse(json.stdout).ok, false);
});

test('an argument that looks like a secret never shows up in what the dispatcher itself prints', (t) => {
  const f = fixture(t, { 'popper-quiet': 'process.exitCode = 1;\n' });
  const r = node([f.door, 'quiet', SECRET, `--salt=${SECRET}`]);
  assert.equal(r.status, 1);
  assert.equal(r.stdout + r.stderr, '');
});

/* ---------------------------------------------------------------- usage, table, signals, symlink */

test('--help, -h and help print the usage, which ends with the audit note', () => {
  for (const args of [['--help'], ['-h'], ['help'], ['help', '--help'], ['list', '--help']]) {
    const r = door(args);
    assert.equal(r.status, 0, args.join(' '));
    assert.equal(r.stdout, USAGE + '\n');
    assert.equal(r.stderr, '');
  }
  assert.ok(USAGE.endsWith(WAVE_NOTE));
  assert.ok(readFileSync(DISPATCHER, 'utf8').includes(WAVE_NOTE));
});

test('a broken table fails closed with exit 1', (t) => {
  const f = fixture(t, { 'popper-a': '' });
  const readme = join(f.dir, 'tools', 'README.md');
  const good = readFileSync(readme, 'utf8');
  const row = '| `popper-a.mjs` | developer | a fake | offline | no | none |';
  const cases = [
    'no table here\n',
    good.replace(row, row + '\n' + row),
    good.replace(row, row.replace('| none |', '| 9 |')),
    good.replace(row, row.replace('popper-a.mjs', '../x.mjs')),
    good.replace(row, row.replace('developer', 'astronaut')),
    good.replace(row, '| `popper-a.mjs` | developer | a fake |'),
    good.replace(row, row.replace('a fake', 'a \x1b[31m fake')),
  ];
  for (const text of cases) {
    writeFileSync(readme, text);
    for (const args of [['list'], ['a']]) {
      const r = node([f.door, ...args]);
      assert.equal(r.status, 1, text.slice(-60));
      assert.match(r.stderr, /tools\/README\.md/);
    }
    const j = node([f.door, 'list', '--json']);
    assert.equal(JSON.parse(j.stdout).ok, false);
  }
  rmSync(readme);
  assert.equal(node([f.door, 'list']).status, 1);
});

test('a child killed by a signal gives 128 plus the signal number', (t) => {
  const f = fixture(t, { 'popper-die': "process.kill(process.pid, 'SIGTERM');\nsetTimeout(() => {}, 10_000);\n" });
  const r = node([f.door, 'die']);
  assert.equal(r.status, 128 + constants.signals.SIGTERM);
});

test('SIGTERM sent to the dispatcher is passed to the tool', async (t) => {
  const f = fixture(t, { 'popper-wait': "process.stdout.write('up\\n');\nsetTimeout(() => {}, 30_000);\n" });
  const child = spawn(process.execPath, [f.door, 'wait'], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => child.kill('SIGKILL'));
  // the tool's stdout is the same pipe, so 'close' only comes once the tool itself is gone too
  const closed = new Promise((done) => child.once('close', (code, signal) => done({ code, signal })));
  await new Promise((done) => child.stdout.once('data', done));
  child.kill('SIGTERM');
  assert.deepEqual(await closed, { code: 128 + constants.signals.SIGTERM, signal: null });
});

test('SIGINT to the whole group, as Ctrl-C does, leaves the dispatcher waiting for the tool to finish', async (t) => {
  const f = fixture(t, {
    'popper-tidy': "const keep = setTimeout(() => {}, 30_000);\nprocess.on('SIGINT', () => setTimeout(() => clearTimeout(keep), 200));\nprocess.stdout.write('up\\n');\n",
  });
  const child = spawn(process.execPath, [f.door, 'tidy'], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  t.after(() => child.kill('SIGKILL'));
  const closed = new Promise((done) => child.once('close', (code, signal) => done({ code, signal })));
  await new Promise((done) => child.stdout.once('data', done));
  process.kill(-child.pid, 'SIGINT');
  assert.deepEqual(await closed, { code: 0, signal: null });
});

test('started through a symlink it still lists and dispatches', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-door-link-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, 'popper');
  symlinkSync(DISPATCHER, link);
  assert.equal(node([link, 'list', '--json']).stdout, door(['list', '--json']).stdout);
  const r = node([link, 'help', 'cli']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /popper-cli/);
});
