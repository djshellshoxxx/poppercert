// storage-layout.test.js - the generated storage layout matches the compiler, the ABI and the client's own state names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REGISTRY_SLOTS, BOND_LAYOUT, COMMIT_LAYOUT, BOND_STATES } from '../js/storage-layout.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { STATE_NAMES } from '../js/metrics.js';

const env = { ...process.env, PATH: `${process.env.PATH}:${process.env.HOME}/.foundry/bin` };
const hasForge = spawnSync('forge', ['--version'], { env }).status === 0;
const GEN = fileURLToPath(new URL('../tools/gen-storage-layout.mjs', import.meta.url));

test('storage-layout.js is up to date with forge inspect', { skip: !hasForge && !process.env.CI_REQUIRE_BUILD && 'needs forge' }, () => {
  const r = spawnSync(process.execPath, [GEN, '--check'], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /up to date/);
});

test('the generator refuses unknown arguments', () => {
  for (const args of [['--bogus'], ['--check', '--write']]) assert.equal(spawnSync(process.execPath, [GEN, ...args], { env }).status, 2);
});

test('struct members, order and widths agree with the ABI; no overlap inside a word', () => {
  const outputs = (fn) => REGISTRY_ABI.find((i) => i.name === fn).outputs[0].components;
  for (const [layout, fn] of [[BOND_LAYOUT, 'getBond'], [COMMIT_LAYOUT, 'getCommit']]) {
    assert.deepEqual(layout.members.map((m) => m.name), outputs(fn).map((c) => c.name));
    layout.members.forEach((m, i) => {
      const type = outputs(fn)[i].type;
      if (m.kind === 'uint') assert.equal(type, 'uint' + 8 * m.bytes, m.name);
      else assert.equal(type, { address: 'address', enum: 'uint8', bytes32: 'bytes32', bytes: 'bytes' }[m.kind], m.name);
      const prev = layout.members[i - 1];
      if (prev && prev.slot === m.slot) assert.equal(m.offset, prev.offset + prev.bytes, m.name);
      else assert.deepEqual([m.slot, m.offset], [prev ? prev.slot + 1 : 0, 0], m.name);
    });
    assert.equal(layout.members.at(-1).slot + 1, layout.words);
  }
  assert.deepEqual([...BOND_STATES], [...STATE_NAMES]);
  assert.equal(REGISTRY_SLOTS._bonds, 1);
});
