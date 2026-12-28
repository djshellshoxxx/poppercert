// docs-threat-model.test.js - docs/threat-model.md: the threat ids, the scope sentence, and section 3a (operator tools) against
// the tools it names. Every tool file named there exists and every option is in that tool's --help. A few of the mitigations the
// section promises are run, offline. Lives in client/test so that it also runs for pull requests that only touch documentation.
// Needs no forge build. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main as popperCli } from '../../tools/popper-cli.mjs';
import { RpcClient } from '../js/rpc.js';
import { fakeNode, REG } from './helpers/fake-node.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DOC = readFileSync(join(ROOT, 'docs/threat-model.md'), 'utf8');

const start = DOC.indexOf('\n## 3a. ');
const end = DOC.indexOf('\n## 4. ');
const SECTION = DOC.slice(start, end);
const ENTRIES = SECTION.split(/\n(?=### OT)/).slice(1);

const toolPath = (name) => [`tools/${name}`, `tools/lib/${name}`].find((p) => existsSync(join(ROOT, p)));
const toolsIn = (text) => [...new Set([...text.matchAll(/(?<![\w-])([a-z][a-z0-9-]*\.mjs)\b/g)].map((m) => m[1]))];
const optionsIn = (text) => [...new Set([...text.matchAll(/(?<![\w-])--[a-z][a-z0-9-]*/g)].map((m) => m[0]))];
const helpCache = new Map();
const helpOf = (name) => {
  if (!helpCache.has(name)) helpCache.set(name, execFileSync(process.execPath, [join(ROOT, toolPath(name)), '--help'], { encoding: 'utf8' }));
  return helpCache.get(name);
};

test('the core threats T1 to T18 are each still there once', () => {
  const ids = [...DOC.matchAll(/^\| (T\d+) \|/gm)].map((m) => m[1]);
  assert.deepEqual(ids, Array.from({ length: 18 }, (_, i) => `T${i + 1}`));
});

test('the scope sentence covers the operator tools', () => {
  assert.doesNotMatch(DOC, /cover the core: `src\/` and `client\/`\./);
  assert.match(DOC, /The sections above cover the core \(`src\/` and `client\/`\) and, in section 3a, the operator tools/);
});

test('section 3a sits after the core threats and every entry has the three parts', () => {
  assert.ok(start > DOC.indexOf('| T18 |') && end > start, 'section 3a not found between the threat table and section 4');
  assert.deepEqual(ENTRIES.map((e) => /^### (OT\d+)\./.exec(e)?.[1]), ['OT1', 'OT2', 'OT3', 'OT4', 'OT5', 'OT6', 'OT7']);
  for (const entry of ENTRIES) {
    for (const part of ['**What can go wrong:**', '**Today:**', '**What remains:**']) assert.ok(entry.includes(part), `${entry.slice(0, 8)} lacks ${part}`);
    assert.ok(toolsIn(entry).length > 0, `${entry.slice(0, 8)} names no tool`);
  }
});

test('every tool file section 3a names exists', () => {
  for (const name of toolsIn(SECTION)) assert.ok(toolPath(name), `${name} is not in tools/`);
});

test('every option section 3a names is in the --help of a tool named in the same entry', () => {
  for (const entry of ENTRIES) {
    const tools = toolsIn(entry);
    for (const option of optionsIn(entry)) {
      const known = tools.some((name) => new RegExp(`(?<![\\w-])${option}(?![\\w-])`).test(helpOf(name)));
      assert.ok(known, `${entry.slice(0, 8)}: ${option} is in no --help of ${tools.join(', ')}`);
    }
  }
});

test('section 3a claims no audit and no safety', () => {
  assert.doesNotMatch(SECTION, /risk-free|production-ready|\bis safe\b|\b(is|are|been) audited\b/i);
  assert.match(SECTION, /human audit/);
});

/* ---- mitigations the section states, run offline ---- */

const REGISTRY = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const run = (cwd, tool, ...args) => spawnSync(process.execPath, [join(ROOT, 'tools', tool), ...args], { cwd, encoding: 'utf8' });

test('OT1: secret files are mode 0600, never overwritten, and an open one is warned about', { skip: process.platform === 'win32' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-ot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const args = ['claim', 'canary', '--generate-secret', 's.json'];
  assert.equal(run(dir, 'popper-claim.mjs', ...args).status, 0);
  assert.equal(statSync(join(dir, 's.json')).mode & 0o777, 0o600);
  const before = readFileSync(join(dir, 's.json'), 'utf8');
  assert.equal(run(dir, 'popper-claim.mjs', ...args).status, 1);
  assert.equal(readFileSync(join(dir, 's.json'), 'utf8'), before);
  const claim = run(dir, 'popper-claim.mjs', 'claim', 'canary', '--secret-file', 's.json', '--secret-format', 'json', '--json');
  chmodSync(join(dir, 's.json'), 0o644);
  const backup = run(dir, 'popper-backup.mjs', 'verify', '--backup', 's.json', '--claim-params', JSON.parse(claim.stdout).claimParams);
  assert.equal(backup.status, 0);
  assert.match(backup.stdout + backup.stderr, /open to group or others/);
});

test('OT2, OT3 and OT6: the refusals the section names', () => {
  const reveal = run(ROOT, 'popper-cli.mjs', 'hunter', 'reveal', '--backup', 'absent.json');
  assert.equal(reveal.status, 2);
  assert.match(reveal.stderr, /--offline/);
  const oneHost = run(ROOT, 'popper-cli.mjs', 'status', '1', '--registry', REGISTRY, '--rpc', 'https://a.example.invalid/x', '--rpc2', 'https://a.example.invalid/y');
  assert.equal(oneHost.status, 2);
  assert.match(oneHost.stderr, /shares a host/);
  const safe = run(ROOT, 'popper-ext-tx.mjs', 'export', 'hunt.commit', '--contract', REGISTRY, '--chain', '31337',
    '--commit-nonce', `0x${'1'.repeat(64)}`, '--commit-hash', `0x${'2'.repeat(64)}`, '--deposit-wei', '1', '--safe');
  assert.notEqual(safe.status, 0);
  assert.match(safe.stderr, /no --safe export/);
});

/* ---- what the section says remains, checked together with its text */

const entry = (id) => ENTRIES.find((e) => e.startsWith(`### ${id}.`)).replace(/\s+/g, ' ');

test('the audit waves in the introduction match the table in tools/README.md', () => {
  const rows = [...readFileSync(join(ROOT, 'tools/README.md'), 'utf8').matchAll(/^\| `([a-z-]+\.mjs)` \|.*\| (\w+) \|$/gm)];
  const wave = new Map(rows.map((m) => [m[1], m[2]]));
  const intro = SECTION.slice(0, SECTION.indexOf('\n### OT1.')).replace(/\s+/g, ' ');
  const named = toolsIn(SECTION).filter((name) => wave.get(name) === '1');
  assert.deepEqual(named, ['verify-deployment.mjs']);
  assert.match(intro, /`verify-deployment\.mjs` is listed for audit wave 1, some others for wave 2, and the rest are in no audit wave/);
});

test('OT2: hunter commit without --rpc does not check the proof, and the section says so', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-ot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'proof'), 'not a proof of anything');
  const r = run(dir, 'popper-cli.mjs', 'hunter', 'commit', '--registry', REGISTRY, '--bond', '1', '--hunter', REGISTRY, '--proof-file', 'proof',
    '--chain', '31337', '--deposit-wei', '1', '--out', 'b.json');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout + r.stderr, /claim and proof was not checked/);
  assert.match(entry('OT2'), /`popper-cli\.mjs hunter commit` with `--rpc` checks the proof locally/);
  assert.match(entry('OT2'), /Without `--rpc`, `popper-cli\.mjs hunter commit` does not check the proof/);
});

test('OT3: with a dead second endpoint popper-cli goes on with one source, and the section says so', async () => {
  const dead = new RpcClient('https://two.example', { fetch: async () => { throw new Error('offline'); } });
  const out = [];
  const code = await popperCli(['status', '1', '--registry', REG, '--rpc', 'https://one.example', '--rpc2', 'https://two.example'], {
    writeOut: (l) => out.push(l), writeErr: (l) => out.push(l), mkClient: (u) => (u.includes('two') ? dead : fakeNode({})),
  });
  assert.equal(code, 0);
  assert.match(out.join('\n'), /continuing with a single source/);
  assert.match(entry('OT3'), /If the second endpoint is down, .*`popper-cli\.mjs`.* go on with one source/);
});

test('OT4: popper-claim, popper-backup and popper-pools reject a repeated JSON key, and the section says so', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-ot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(run(dir, 'popper-claim.mjs', 'claim', 'canary', '--generate-secret', 's.json').status, 0);
  const claimOk = run(dir, 'popper-claim.mjs', 'claim', 'canary', '--secret-file', 's.json', '--secret-format', 'json', '--json');
  assert.equal(claimOk.status, 0, claimOk.stderr);
  writeFileSync(join(dir, 'd.json'), readFileSync(join(dir, 's.json'), 'utf8').replace('{', '{"secretHex":"0x00",'));
  const claimDup = run(dir, 'popper-claim.mjs', 'claim', 'canary', '--secret-file', 'd.json', '--secret-format', 'json', '--json');
  assert.equal(claimDup.status, 1);
  assert.match(claimDup.stdout + claimDup.stderr, /duplicate/);
  const strict = run(dir, 'popper-backup.mjs', 'verify', '--backup', 'd.json', '--claim-params', JSON.parse(claimOk.stdout).claimParams);
  assert.equal(strict.status, 1);
  assert.match(strict.stderr, /duplicate/);
  writeFileSync(join(dir, 'policy.json'), '{"requireActive":true,"requireActive":false}');
  const policyDup = run(dir, 'popper-pools.mjs', 'gate', 'check', '--gate', REGISTRY, '--registry', REGISTRY, '--bond', '1', '--policy', 'policy.json', '--rpc', 'http://127.0.0.1:1');
  assert.equal(policyDup.status, 1);
  assert.match(policyDup.stderr, /duplicate/);
  assert.match(entry('OT4'), /Today:\*\*.*`popper-claim\.mjs`, `popper-cli\.mjs`, `popper-tx\.mjs` and `popper-pools\.mjs`.*reject repeated JSON keys/);
});
