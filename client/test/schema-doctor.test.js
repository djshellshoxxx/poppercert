// schema-doctor.test.js - docs/schemas/doctor-report.schema.json against what popper-doctor --json really prints over a
// stand-in checkout with a scripted command runner: nothing outside a temp directory is read, no forge needed. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { validate } from '../js/json-schema.js';
import { GENERATORS, main } from '../../tools/popper-doctor.mjs';

const schema = JSON.parse(readFileSync(new URL('../../docs/schemas/doctor-report.schema.json', import.meta.url), 'utf8'));
const errors = (doc) => validate(schema, doc).errors;
const fits = (doc) => validate(schema, doc).ok;

function fakeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'popper-schema-doctor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    '.github/workflows/ci.yml': 'env:\n  FOUNDRY_VERSION: v1.5.1\n',
    'package.json': '{"dependencies":{}}',
    'package-lock.json': '{"packages":{}}',
    'src/A.sol': '', 'out/A.sol/A.json': '{}', 'extensions/B.sol': '', 'out-extensions/B.sol/B.json': '{}',
    ...Object.fromEntries(GENERATORS.map((g) => [g.path, '// --check'])),
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const healthy = async (cmd, args) => ({ code: 0, error: null, stdout: cmd === 'forge' ? 'forge Version: 1.5.1-v1.5.1\n' : args[0] === 'rev-parse' ? 'a'.repeat(40) + '\n' : '' });

async function doctor(t, { argv = [], run = healthy } = {}) {
  const out = [];
  const code = await main([...argv, '--json'], { root: fakeRoot(t), run, env: {}, nodeVersion: '22.1.0', nodePath: 'node', writeOut: (l) => out.push(l), writeErr: () => {} });
  assert.equal(out.length, 1);
  return { code, doc: JSON.parse(out[0]) };
}

test('a passing report fits, with and without --base', async (t) => {
  for (const argv of [[], ['--base', 'main']]) {
    const r = await doctor(t, { argv });
    assert.deepEqual([r.code, r.doc.ok, errors(r.doc)], [0, true, []], argv.join(' '));
  }
});

test('a failing report, a usage error and a broken run fit', async (t) => {
  const noForge = await doctor(t, { run: async (cmd, args) => (cmd === 'forge' ? { code: null, stdout: '', error: 'missing' } : healthy(cmd, args)) });
  assert.deepEqual([noForge.code, errors(noForge.doc)], [1, []]);
  assert.deepEqual([...new Set(noForge.doc.checks.map((c) => c.status))].sort(), ['FAIL', 'PASS', 'SKIPPED']);
  const usage = await doctor(t, { argv: ['--private-key', '0x1'] });
  assert.deepEqual([usage.code, usage.doc.ok, errors(usage.doc)], [2, false, []]);
  const broken = await doctor(t, { run: async () => { throw new Error('boom'); } });
  assert.deepEqual([broken.code, broken.doc.ok, errors(broken.doc)], [1, false, []]);
});

test('damaged reports are refused', async (t) => {
  const { doc } = await doctor(t);
  const first = (over) => ({ ...doc, checks: [{ ...doc.checks[0], ...over }] });
  for (const bad of [
    first({ status: 'OK' }), first({ status: 'FAIL', fix: 'x' }), first({ fix: 'x' }), first({ extra: 1 }),
    first({ status: 'FAIL', fix: null }), { ...doc, checks: [] }, { ...doc, ok: 'yes' }, { ...doc, extra: 1 },
    { ok: true, checks: doc.checks }, { ok: false }, { ok: true, error: 'x' },
  ]) assert.equal(fits(bad), false, JSON.stringify(bad).slice(0, 100));
});
