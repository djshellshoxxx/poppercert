// generator-args.test.js - the scripts in client/tools that write files into client/ do it only when asked: a typo, --help or an extra
// argument prints the usage, exits 2 and leaves every file alone. They run from a temporary copy with made-up Foundry artifacts.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HUNT_POOL_ABI, CO_POOL_ABI, TRUST_GATE_ABI, ERC20_ABI, EXTENSION_ERRORS, HUNT_COMMIT_ESCROW_CREATION_CODE } from '../js/extensions-abi.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
let work;
before(() => {
  work = mkdtempSync(join(tmpdir(), 'popper-generators-'));
  for (const p of ['client/js', 'client/tools', 'client/tiers.json', 'client/package.json', 'tools/lib']) cpSync(join(ROOT, p), join(work, p), { recursive: true });
  // the artifacts the committed extensions-abi.js would come from
  const artifact = (name, abi, object = '0x00', file = name) => {
    mkdirSync(join(work, 'out-extensions', `${file}.sol`), { recursive: true });
    writeFileSync(join(work, 'out-extensions', `${file}.sol`, `${name}.json`), JSON.stringify({ abi, bytecode: { object } }));
  };
  artifact('HuntPool', [...HUNT_POOL_ABI, ...EXTENSION_ERRORS]);
  artifact('CoUnderwritingPool', CO_POOL_ABI);
  artifact('PopperTrustGate', TRUST_GATE_ABI);
  artifact('IERC20', ERC20_ABI);
  artifact('HuntCommitEscrow', [], HUNT_COMMIT_ESCROW_CREATION_CODE);
});
after(() => rmSync(work, { recursive: true, force: true }));

const run = (script, ...args) => spawnSync(process.execPath, [join(work, 'client', 'tools', script), ...args], { encoding: 'utf8' });
const generated = () => Object.fromEntries([...readdirSync(join(work, 'client', 'js')).map((f) => `js/${f}`), 'tiers.json'].map((f) => [f, readFileSync(join(work, 'client', f), 'utf8')]));
const OUT = () => join(work, 'client', 'js', 'extensions-abi.js');

for (const [script, bad] of [
  ['gen-extensions-abi.mjs', [['--chekc'], ['--write'], ['check'], ['--check=1'], ['--check', '--check'], ['--check', 'x'], ['']]],
  ['gen-storage-layout.mjs', [['--chekc'], ['--check', '--write'], ['']]],
  ['verifier-codehashes.mjs', [['--chekc'], ['--wirte'], ['write'], ['--check', '--write'], ['--write', '--verbose'], ['']]],
]) {
  test(`${script}: --help and -h print the usage on stdout, exit 0 and write nothing`, () => {
    const was = generated();
    for (const flag of ['--help', '-h']) {
      const r = run(script, flag);
      assert.deepEqual([r.status, r.stderr], [0, ''], `${script} ${flag}: ${r.stderr}`);
      assert.match(r.stdout, new RegExp(`^usage: node client/tools/${script.replace('.', '\\.')}`), flag);
      assert.deepEqual(generated(), was, `${script} ${flag} changed a file`);
    }
  });

  test(`${script}: an unknown, misspelled or extra argument prints the usage, exits 2 and writes nothing`, () => {
    const was = generated();
    for (const args of bad) {
      const r = run(script, ...args);
      assert.deepEqual([r.status, r.stdout], [2, ''], `${script} ${args.join(' ')}: ${r.stderr}`);
      assert.match(r.stderr, new RegExp(`^usage: node client/tools/${script.replace('.', '\\.')}`), args.join(' '));
      assert.deepEqual(generated(), was, `${script} ${args.join(' ')} changed a file`);
    }
  });
}

test('gen-extensions-abi.mjs: --check only compares, no argument writes', () => {
  const committed = readFileSync(OUT(), 'utf8');
  assert.equal(run('gen-extensions-abi.mjs', '--check').status, 0);
  writeFileSync(OUT(), committed + '// edited\n');
  const stale = run('gen-extensions-abi.mjs', '--check');
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /stale; run: node client\/tools\/gen-extensions-abi\.mjs/);
  assert.equal(readFileSync(OUT(), 'utf8'), committed + '// edited\n');
  const wrote = run('gen-extensions-abi.mjs');
  assert.equal(wrote.status, 0, wrote.stderr);
  assert.equal(readFileSync(OUT(), 'utf8'), committed);
  rmSync(OUT()); // a missing file is a stale file, and it can be generated again
  assert.equal(run('gen-extensions-abi.mjs', '--check').status, 1);
  assert.equal(run('gen-extensions-abi.mjs').status, 0);
  assert.equal(readFileSync(OUT(), 'utf8'), committed);
});

test('gen-extensions-abi.mjs: a missing artifact is one line on stderr and exit 1, and the old file stays', () => {
  const was = readFileSync(OUT(), 'utf8');
  rmSync(join(work, 'out-extensions', 'HuntPool.sol'), { recursive: true });
  for (const args of [[], ['--check']]) {
    const r = run('gen-extensions-abi.mjs', ...args);
    assert.deepEqual([r.status, r.stdout, r.stderr.trim().split('\n').length], [1, '', 1], r.stderr);
    assert.match(r.stderr, /^error: .*HuntPool/);
  }
  assert.equal(readFileSync(OUT(), 'utf8'), was);
});
