// cli-contract.test.mjs - one table-driven contract for the operator CLIs: help, unknown options, key flags, JSON errors and
// side-effect-free import. To cover another tool, add a row to TOOLS.
// Run: node --test tools/cli-contract.test.mjs
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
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
  { file: 'target-probe.mjs', usageArgs: [] },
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
