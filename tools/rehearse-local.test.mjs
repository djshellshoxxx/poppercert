// rehearse-local.test.mjs - argument guards, evidence shape and one end-to-end run of tools/rehearse-local.mjs.
// Run: node --test tools/rehearse-local.test.mjs (the end-to-end test needs anvil, forge, cast and `forge build`; it skips
// without them unless CI_REQUIRE_BUILD=1, where a missing prerequisite fails). Licence: MIT.

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, join, sep } from 'node:path';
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

test('an unknown argument is never echoed: it may be a pasted secret', () => {
  const secret = 'ab'.repeat(32);
  for (const argv of [[secret], ['0x' + secret], ['--0x' + secret], ['--' + secret], ['--rpc=https://node.example/' + secret], ['-' + secret], ['a\nb']]) {
    assert.throws(() => parseArgs(argv), (e) => e instanceof UsageError && !e.message.includes('abab') && !/node\.example|\n/.test(e.message), argv[0]);
  }
  assert.throws(() => parseArgs(['--rpc', 'https://node.example']), /unknown argument: --rpc$/, 'the name of a flag is not a secret');
  const r = spawnSync(process.execPath, [TOOL, secret], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unexpected argument/);
  assert.ok(!(r.stdout + r.stderr).includes('abab'));
});

test('CLI exits 2 on a non-loopback host before starting anything', () => {
  const r = spawnSync(process.execPath, [TOOL, '--host', 'sepolia.base.org'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /loopback/);
  assert.equal(r.stdout, '');
});

/** First cell of every row of the runbook Step 7 table, however the row is spaced; the header and the separator are not rows. */
function step7Fields(runbook) {
  const start = runbook.indexOf('\n## Step 7');
  assert.ok(start >= 0, 'the runbook has no Step 7');
  const rows = runbook.slice(start + 1).split(/\n## /)[0].split('\n').filter((l) => l.trimStart().startsWith('|'));
  assert.match(rows[1] ?? '', /^\|[\s:|-]+\|\s*$/, 'Step 7 has no table');
  return rows.slice(2).map((l) => l.split('|')[1].replaceAll('`', '').trim());
}

test('evidence fields are the runbook Step 7 table, and the markdown is labelled', () => {
  const runbook = readFileSync(join(ROOT, 'docs', 'base-sepolia-runbook.md'), 'utf8');
  assert.deepEqual([...ROW_FIELDS], step7Fields(runbook));
  assert.ok(ROW_FIELDS.some((f) => f.startsWith('Source verification')));
  // drift is caught in both directions: a row added, dropped or renamed in the runbook alone
  const last = '| Local pinned client';
  for (const changed of [runbook.replace(last, `|New row|x|\n${last}`), runbook.replace(/\n\| Chain ID \|[^\n]*/, ''), runbook.replace('| Chain ID |', '| Chain id |')]) {
    assert.notEqual(changed, runbook);
    assert.notDeepEqual([...ROW_FIELDS], step7Fields(changed));
  }
  const md = toMarkdown({ label: LABEL, ok: true, failure: null, rows: [{ field: 'a|b', value: 'c' }], steps: [], runbookNotes: [] });
  assert.ok(md.startsWith(`# ${LABEL}`));
  assert.ok(md.includes('| a\\|b | c |'));
});

const SKIP = !ready && !process.env.CI_REQUIRE_BUILD && 'needs anvil, forge, cast and `forge build`';

/**
 * A private copy of the checkout, made once for this file: tracked and new files as they are now, and the forge output. The runs below use its
 * tool, so whatever a run writes into "the checkout" lands here, while other tests may use the real one at the same time (every
 * `forge script --broadcast` writes broadcast/ and cache/ there). One commit is history enough: the src/ tree hash depends on the content alone.
 */
const copies = [];
after(() => copies.forEach((root) => rmSync(root, { recursive: true, force: true })));
function checkout() {
  if (copies.length > 0) return copies[0];
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'popper-rehearse-checkout-')));
  copies.push(root);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 26 });
  const files = git(ROOT, 'ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean);
  // of the forge caches only the compiler index: next to it lie the run records of other tests
  const built = ['out', 'out-extensions', 'cache/solidity-files-cache.json', 'cache-extensions/solidity-files-cache.json', 'node_modules/@openzeppelin'];
  for (const part of new Set([...files, ...built])) {
    if (!existsSync(join(ROOT, part))) continue; // deleted in the working tree, or not built
    cpSync(join(ROOT, part), join(root, part), { recursive: true, verbatimSymlinks: true, filter: (p) => basename(p) !== '.git' });
  }
  git(root, 'init', '--quiet');
  git(root, 'add', '--all');
  const who = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false'];
  git(root, ...who, 'commit', '--quiet', '--no-verify', '-m', 'copy');
  return root;
}
const privateTool = () => join(checkout(), 'tools', 'rehearse-local.mjs');

/** Path, mode, time and content of everything below `root`. Only the index of git is left out: `git status` may refresh it. */
function snapshot(root) {
  return readdirSync(root, { recursive: true }).filter((p) => p !== join('.git', 'index')).sort().map((p) => {
    const st = lstatSync(join(root, p));
    // the time of a folder changes with the index file in it, so a folder is judged by what it holds
    if (!st.isFile()) return `${p} ${st.mode}`;
    return `${p} ${st.mode} ${st.mtimeMs} ${createHash('sha256').update(readFileSync(join(root, p))).digest('hex')}`;
  });
}

/** What cast 1.5.1 occasionally writes to stdout after a `send --json` receipt that is fine. */
const CAST_NOISE = 'ERROR alloy_provider::blocks: failed to fetch block number=14 err=error sending request for url (http://127.0.0.1:1/)';

/** A fake HOME whose Foundry binaries log "name pid cwd" and then run the real ones (or `fail` instead). */
function shimHome(work, fail = [], noisy = false) {
  const home = join(work, 'home');
  const log = join(work, 'calls.log');
  mkdirSync(join(home, '.foundry', 'bin'), { recursive: true });
  for (const name of ['anvil', 'forge', 'cast']) {
    const real = PATH.split(delimiter).map((d) => join(d, name)).find((p) => existsSync(p));
    let run = fail.includes(name) ? 'exit 1' : `HOME='${homedir()}' exec '${real}' "$@"`;
    if (noisy && name === 'cast') run = `HOME='${homedir()}' '${real}' "$@"\nrc=$?\n[ "$1" = send ] && echo '${CAST_NOISE}'\nexit $rc`;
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
    const r = spawnSync(process.execPath, [privateTool(), '--json'], { encoding: 'utf8', env: { ...process.env, PATH, HOME: home, TMPDIR: work }, timeout: 60_000 });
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
    const child = spawn(process.execPath, [privateTool()], { env: { ...process.env, PATH, HOME: home, TMPDIR: tmp }, stdio: ['ignore', 'ignore', 'pipe'] });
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
    const root = checkout();
    const before = snapshot(root);
    assert.ok(before.length > 100 && !existsSync(join(root, 'broadcast')), 'the private copy is complete and holds no record yet');
    const out = join(work, 'evidence');
    const shim = shimHome(work, [], true); // every `cast send` also prints the stray log line
    // Hostile caller environment: none of it may reach the child tools.
    const env = { ...process.env, PATH, HOME: shim.home, TMPDIR: work, DEPLOY_SALT: 'junk', EXPECTED_CHAIN_ID: '1', FEE_SINK: 'junk', ETH_RPC_URL: 'https://rpc.example.org' };
    const r = spawnSync(process.execPath, [privateTool(), '--out', out, '--json'], { cwd: root, encoding: 'utf8', env, timeout: 600_000, maxBuffer: 1 << 24 });
    assert.equal(r.status, 0, r.stderr);
    // Foundry loads .env from its working directory, so none of its programs may run inside the checkout.
    const inCheckout = shim.calls().filter((c) => [root, ROOT].some((r) => (c.cwd + sep).startsWith(join(r, sep))));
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
    // a local chain has nothing to verify sources against: recorded as such, never as a pass
    assert.match(value('Source verification'), /^NOT APPLICABLE/);
    assert.doesNotMatch(value('Source verification'), /pass|success|\bok\b/i);
    assert.match(value('tools/watch-bonds.mjs'), /follow mode.*UNBONDING_SOON.*bond #3/i);
    // the order of the runbook: both test vaults first, the extension verifier in Step 5a, the watcher before the Bond #3 it must see
    const at = (re) => evidence.steps.findIndex((s) => re.test(s));
    const order = [at(/^Test vaults/), at(/^Step 2/), at(/^Step 3/), at(/^Step 5a.*DeployExtensions/), at(/watcher started/), at(/Bonds #2 and #3/), at(/^Step 6a/)];
    assert.ok(order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1])), evidence.steps.join('\n'));
    assert.deepEqual(JSON.parse(readFileSync(join(out, 'rehearsal.json'), 'utf8')), evidence);
    assert.ok(readFileSync(join(out, 'rehearsal.md'), 'utf8').includes(LABEL));
    assert.deepEqual(readdirSync(work).sort(), ['calls.log', 'evidence', 'home'], 'temporary project and client copy are removed');
    assert.deepEqual(snapshot(root), before, 'the rehearsal writes nothing into the checkout: no broadcast record, no cache, no other file');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

/** The bash block of the runbook that holds `needle`. */
function block(needle) {
  const runbook = readFileSync(join(ROOT, 'docs', 'base-sepolia-runbook.md'), 'utf8');
  const found = [...runbook.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map((m) => m[1]).filter((b) => b.includes(needle));
  assert.equal(found.length, 1, needle);
  return found[0];
}

/** Pastes a runbook block into one bash shell whose programs are stubbed by `stubs`, then runs `after` in the same shell. */
function paste(script, stubs, env = {}, after = 'echo SHELL_ALIVE') {
  const work = mkdtempSync(join(tmpdir(), 'popper-rehearse-test-'));
  try {
    return spawnSync('bash', ['--norc', '--noprofile'], { input: `${stubs}\n${script}\n${after}\n`, cwd: work, encoding: 'utf8',
      env: { PATH: process.env.PATH, TMPDIR: work, ...env }, timeout: 20_000 }).stdout;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test('runbook Step 5a reports the verifier codehash itself and sends nothing in the same block', () => {
  const script = block('cast codehash "${SOLVENCY_VERIFIER');
  assert.doesNotMatch(script, /cast send|forge verify-contract/);
  // jq stands for both lookups: the deployed address and the hash client/tiers.json pins
  const stubs = 'jq() { case "$*" in *registrySolvency*) printf %s "$PINNED";; *) echo 0xV;; esac; }\ncast() { printf %s "$DEPLOYED"; }';
  const run = (PINNED, DEPLOYED) => paste(script, stubs, { PINNED, DEPLOYED, RPC_URL: 'a', RPC_URL_2: 'b' });
  assert.deepEqual(run('0x1', '0x1').match(/codehash ok/g)?.length, 2);
  const wrong = run('0x1', '0x2');
  assert.equal(wrong.match(/CODEHASH MISMATCH.*STOP/g)?.length, 2);
  assert.doesNotMatch(wrong, /codehash ok/);
  // two failed lookups must not compare equal
  for (const [pinned, deployed] of [['', ''], ['', '0x1'], ['0x1', '']]) assert.doesNotMatch(run(pinned, deployed), /codehash ok/);
});

test('runbook Steps 1 and 3 stop at a failed check without closing the shell', () => {
  const step1 = block('forge clean');
  const src = /test "\$\(git rev-parse HEAD:src\)" = ([0-9a-f]{40})/.exec(step1)[1];
  const stubs1 = `git() { case "$*" in "rev-parse HEAD:src") echo ${src};; rev-parse*) echo head;; esac; }\n`
    + 'forge() { [ "$1" != "$FAIL" ]; }\nnpm() { :; }\nnode() { echo NODE_RAN; }\njq() { :; }\nsha256sum() { :; }';
  assert.match(paste(step1, stubs1, { FAIL: 'none' }), /STEP 1 OK\nSHELL_ALIVE/);
  const failed1 = paste(step1, stubs1, { FAIL: 'clean' });
  assert.match(failed1, /STEP 1 FAILED, stop\nSHELL_ALIVE/);
  assert.doesNotMatch(failed1, /NODE_RAN|STEP 1 OK/);

  const step3 = block('verify-deployment.mjs');
  const stubs3 = 'git() { echo head; }\nnode() { return "$NODE_RC"; }\njq() { return "$JQ_RC"; }';
  const after = 'ls "$EVIDENCE"; echo SHELL_ALIVE';
  // the block runs under `set -u`, so every variable it reads must exist
  const vars = Object.fromEntries([...step3.matchAll(/\$\{?([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]).filter((n) => n !== 'EVIDENCE').map((n) => [n, 'x']));
  assert.match(paste(step3, stubs3, { ...vars, NODE_RC: '0', JQ_RC: '0' }, after), /STRICT VERIFICATION OK\nSHA256SUMS\ncommit.txt\ndeployment.json\nSHELL_ALIVE/);
  for (const [NODE_RC, JQ_RC] of [['1', '0'], ['0', '1']]) {
    const out = paste(step3, stubs3, { ...vars, NODE_RC, JQ_RC }, after);
    assert.match(out, /^Private evidence directory \S+\nSTRICT VERIFICATION FAILED, stop\ncommit.txt\nreport.partial\nSHELL_ALIVE/);
  }
});
