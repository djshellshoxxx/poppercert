// rehearse-local.test.mjs - argument guards, evidence shape and one end-to-end run of tools/rehearse-local.mjs.
// Run: node --test tools/rehearse-local.test.mjs (the end-to-end test needs anvil, forge, cast and `forge build`; it skips
// without them unless CI_REQUIRE_BUILD=1, where a missing prerequisite fails). Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LABEL, ROW_FIELDS, parseArgs, UsageError, toMarkdown } from './rehearse-local.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TOOL = join(ROOT, 'tools', 'rehearse-local.mjs');
const PATH = [join(homedir(), '.foundry', 'bin'), process.env.PATH || ''].join(delimiter);
const ready = existsSync(join(ROOT, 'out', 'PopperRegistry.sol', 'PopperRegistry.json'))
  && ['anvil', 'forge', 'cast'].every((c) => spawnSync(c, ['--version'], { env: { ...process.env, PATH } }).status === 0);

test('only loopback hosts are accepted and no RPC URL can be passed', () => {
  assert.equal(parseArgs([]).host, '127.0.0.1');
  assert.equal(parseArgs(['--host', 'localhost']).host, 'localhost');
  for (const argv of [['--host', 'sepolia.base.org'], ['--host', '10.0.0.1'], ['--host', '127.0.0.1.example.org'], ['--host', '0.0.0.0'],
    ['--rpc', 'https://sepolia.base.org'], ['--out'], ['--out', 'a', '--out', 'b'], ['extra']]) {
    assert.throws(() => parseArgs(argv), UsageError, argv.join(' '));
  }
});

test('CLI exits 2 on a non-loopback host before starting anything', () => {
  const r = spawnSync(process.execPath, [TOOL, '--host', 'sepolia.base.org'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /loopback/);
  assert.equal(r.stdout, '');
});

test('evidence fields are the runbook Step 7 table, and the markdown is labelled', () => {
  const runbook = readFileSync(join(ROOT, 'docs', 'base-sepolia-runbook.md'), 'utf8');
  const table = runbook.slice(runbook.indexOf('## Step 7')).split('\n').filter((l) => l.startsWith('| '));
  const fields = table.slice(1).map((l) => l.split('|')[1].replaceAll('`', '').trim());
  assert.deepEqual([...ROW_FIELDS], fields);
  const md = toMarkdown({ label: LABEL, ok: true, failure: null, rows: [{ field: 'a|b', value: 'c' }], steps: [], runbookNotes: [] });
  assert.ok(md.startsWith(`# ${LABEL}`));
  assert.ok(md.includes('| a\\|b | c |'));
});

const SKIP = !ready && !process.env.CI_REQUIRE_BUILD && 'needs anvil, forge, cast and `forge build`';

/** A fake HOME whose Foundry binaries log "name pid cwd" and then run the real ones (or `fail` instead). */
function shimHome(work, fail = []) {
  const home = join(work, 'home');
  const log = join(work, 'calls.log');
  mkdirSync(join(home, '.foundry', 'bin'), { recursive: true });
  for (const name of ['anvil', 'forge', 'cast']) {
    const real = PATH.split(delimiter).map((d) => join(d, name)).find((p) => existsSync(p));
    const run = fail.includes(name) ? 'exit 1' : `HOME='${homedir()}' exec '${real}' "$@"`;
    writeFileSync(join(home, '.foundry', 'bin', name), `#!/bin/sh\necho "${name} $$ $PWD" >> '${log}'\n${run}\n`);
    chmodSync(join(home, '.foundry', 'bin', name), 0o755);
  }
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map((l) => {
    const [n, pid, ...cwd] = l.split(' ');
    return { name: n, pid: Number(pid), cwd: cwd.join(' ') };
  });
  return { home, calls };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
};

test('an unusable --out is refused with exit 2 before anything starts, and no record is touched', () => {
  const work = mkdtempSync(join(tmpdir(), 'popper-rehearse-test-'));
  try {
    writeFileSync(join(work, 'file'), 'x');
    for (const name of ['rehearsal.json', 'rehearsal.md']) {
      mkdirSync(join(work, name + '.d'));
      writeFileSync(join(work, name + '.d', name), 'earlier');
    }
    for (const out of ['file', 'rehearsal.json.d', 'rehearsal.md.d']) {
      const r = spawnSync(process.execPath, [TOOL, '--out', join(work, out)], { encoding: 'utf8', timeout: 20_000 });
      assert.equal(r.status, 2, out + ': ' + r.stderr);
      assert.match(r.stderr, /--out/);
      assert.doesNotMatch(r.stderr, /Step 1/);
    }
    assert.deepEqual(readdirSync(join(work, 'rehearsal.md.d')), ['rehearsal.md']);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('a failed run claims nothing that did not run', { skip: SKIP }, () => {
  const work = mkdtempSync(join(tmpdir(), 'popper-rehearse-test-'));
  try {
    const { home } = shimHome(work, ['forge']);
    const r = spawnSync(process.execPath, [TOOL, '--json'], { encoding: 'utf8', env: { ...process.env, PATH, HOME: home, TMPDIR: work }, timeout: 60_000 });
    assert.equal(r.status, 1, r.stderr);
    const evidence = JSON.parse(r.stdout);
    assert.equal(evidence.ok, false);
    assert.deepEqual(evidence.steps, []);
    assert.deepEqual(evidence.runbookNotes, []);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('SIGHUP kills anvil and removes the temporary files', { skip: SKIP }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'popper-rehearse-test-'));
  try {
    const { home, calls } = shimHome(work);
    const tmp = join(work, 'tmp');
    mkdirSync(tmp);
    const child = spawn(process.execPath, [TOOL], { env: { ...process.env, PATH, HOME: home, TMPDIR: tmp }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let sent = false;
    child.stderr.on('data', (d) => {
      stderr += d;
      if (!sent && stderr.includes('Step 2')) sent = child.kill('SIGHUP');
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    const [code, signal] = await new Promise((res) => child.on('close', (...a) => res(a)));
    clearTimeout(timer);
    assert.ok(sent, stderr);
    const anvil = calls().find((c) => c.name === 'anvil').pid;
    for (let i = 0; i < 50 && alive(anvil); i++) await new Promise((r) => setTimeout(r, 100));
    const orphaned = alive(anvil);
    if (orphaned) process.kill(anvil, 'SIGKILL');
    assert.equal(orphaned, false, 'anvil is still running');
    assert.deepEqual([code, signal], [1, null]);
    assert.deepEqual(readdirSync(tmp), []);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('end to end on a throwaway anvil', { skip: SKIP }, () => {
  assert.ok(ready, 'CI_REQUIRE_BUILD is set but anvil/forge/cast or out/ is missing');
  const work = mkdtempSync(join(tmpdir(), 'popper-rehearse-test-'));
  try {
    const records = () => (existsSync(join(ROOT, 'broadcast')) ? readdirSync(join(ROOT, 'broadcast'), { recursive: true }).sort() : []);
    const before = records();
    const out = join(work, 'evidence');
    const shim = shimHome(work);
    // Hostile caller environment: none of it may reach the child tools.
    const env = { ...process.env, PATH, HOME: shim.home, TMPDIR: work, DEPLOY_SALT: 'junk', EXPECTED_CHAIN_ID: '1', FEE_SINK: 'junk', ETH_RPC_URL: 'https://rpc.example.org' };
    const r = spawnSync(process.execPath, [TOOL, '--out', out, '--json'], { encoding: 'utf8', env, timeout: 600_000, maxBuffer: 1 << 24 });
    assert.equal(r.status, 0, r.stderr);
    // Foundry loads .env from its working directory, so none of its programs may run inside the checkout.
    const inCheckout = shim.calls().filter((c) => (c.cwd + sep).startsWith(join(ROOT, sep)));
    assert.deepEqual(inCheckout, [], 'anvil, forge or cast ran inside the checkout');
    assert.ok(['anvil', 'forge', 'cast'].every((n) => shim.calls().some((c) => c.name === n)), 'the shims were not used');
    const evidence = JSON.parse(r.stdout);
    assert.equal(evidence.label, LABEL);
    assert.equal(evidence.ok, true);
    assert.deepEqual(evidence.rows.map((x) => x.field), [...ROW_FIELDS]);
    const value = (prefix) => evidence.rows.find((x) => x.field.startsWith(prefix)).value;
    assert.ok(!evidence.rows.some((x) => x.value === 'NOT REACHED'));
    assert.equal(value('Deploy mode'), 'CREATE');
    assert.match(value('Dry-run Bond #2 revealAndFalsify'), /\/ 500,000$/);
    assert.match(value('Local pinned client'), /ACTIVE, FALSIFIED, WITHDRAWN/);
    assert.match(value('OP Stack'), /^NOT PERFORMED/);
    assert.deepEqual(JSON.parse(readFileSync(join(out, 'rehearsal.json'), 'utf8')), evidence);
    assert.ok(readFileSync(join(out, 'rehearsal.md'), 'utf8').includes(LABEL));
    assert.deepEqual(readdirSync(work).sort(), ['calls.log', 'evidence', 'home'], 'temporary project and client copy are removed');
    assert.deepEqual(records(), before, 'no broadcast record lands in the checkout');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
