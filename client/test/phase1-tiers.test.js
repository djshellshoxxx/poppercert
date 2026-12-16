// phase1-tiers.test.js - the shipped tiers.json: the four Phase-1 verifiers carry the codehash of the forge build, the
// right flags, a claim kind the client can decode; registries / vaults stay empty (no canonical deployment yet).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { parseTiers, classifyVerifier, classifyRegistry, classifyVault, CLAIM_KINDS } from '../js/tiers.js';
import { PHASE1_VERIFIERS, artifactPath, runtimeCodehash } from '../tools/phase1.mjs';
import { phase1Entries, mergeVerifiers, diffVerifiers } from '../tools/verifier-codehashes.mjs';
import { keccak256Hex } from '../js/keccak.js';
import { hexToBytes } from '../js/bytes.js';

const shipped = JSON.parse(readFileSync(new URL('../tiers.json', import.meta.url), 'utf8'));
const built = PHASE1_VERIFIERS.every((v) => existsSync(artifactPath(v.name)));

test('shipped tiers.json parses, lists exactly the four Phase-1 verifiers, and pins nothing else', () => {
  const t = parseTiers(shipped);
  assert.deepEqual(t.warnings, []);
  assert.deepEqual(t.registries, [], 'no canonical registry deployment yet: a deployer pins their own');
  assert.deepEqual(t.vaults, []);
  assert.deepEqual(t.rpcs, []);
  assert.deepEqual(t.verifiers.map((v) => v.name), PHASE1_VERIFIERS.map((v) => v.name));
  assert.equal(new Set(t.verifiers.map((v) => v.codehash)).size, 4, 'four distinct codehashes');
  for (const v of t.verifiers) {
    assert.equal(v.audited, false, v.name + ': nothing here is audited');
    assert.ok(CLAIM_KINDS.includes(v.claimKind));
    assert.ok(v.tier && v.tier.length > 5);
    assert.match(v.codehash, /^0x[0-9a-f]{64}$/);
  }
});

test('flags: the first three are INSIDER-PROVABLE, OnChainInvariant is FLIP-CONTESTABLE (design sections 9 and 10)', () => {
  const t = parseTiers(shipped);
  const by = Object.fromEntries(t.verifiers.map((v) => [v.claimKind, v]));
  for (const k of ['canary', 'keyCompromise', 'signedRelease']) {
    assert.equal(by[k].insiderProvable, true, k);
    assert.equal(by[k].flipContestable, false, k);
  }
  assert.equal(by.onChainInvariant.insiderProvable, false);
  assert.equal(by.onChainInvariant.flipContestable, true);
});

test('classification: a Phase-1 codehash is a KNOWN verifier, a random one is not, registries and vaults are unknown', () => {
  const t = parseTiers(shipped);
  assert.equal(classifyVerifier(t, t.verifiers[0].codehash).known, true);
  assert.equal(classifyVerifier(t, '0x' + '00'.repeat(32)).known, false);
  assert.equal(classifyRegistry(t, { chainId: 31337n, address: '0x' + '11'.repeat(20), codehash: t.verifiers[0].codehash }).known, false);
  assert.equal(classifyVault(t, 31337n, '0x' + '22'.repeat(20)).known, false);
});

test('codehashes equal keccak256(forge deployedBytecode), computed independently', { skip: !built && 'run `forge build` first (out/ is missing)' }, () => {
  const t = parseTiers(shipped);
  for (const v of t.verifiers) {
    const art = JSON.parse(readFileSync(artifactPath(v.name), 'utf8'));
    const code = art.deployedBytecode.object;
    assert.equal(keccak256Hex(hexToBytes(code, 1 << 20)), v.codehash, v.name);
    assert.equal(runtimeCodehash(v.name), v.codehash, v.name);
    assert.ok(!code.includes('__$'), 'no library placeholders: the runtime code is exactly deployedBytecode');
  }
  assert.deepEqual(diffVerifiers(shipped, phase1Entries()), []);
});

test('tools: mergeVerifiers keeps foreign entries and replaces by name; diffVerifiers reports drift', { skip: !built && 'run `forge build` first (out/ is missing)' }, () => {
  const entries = phase1Entries();
  const foreign = { name: 'Other', codehash: '0x' + '99'.repeat(32), source: 's', audited: false };
  const stale = { ...entries[0], codehash: '0x' + '00'.repeat(32) };
  const merged = mergeVerifiers({ version: 1, verifiers: [foreign, stale], vaults: [] }, entries);
  assert.equal(merged.verifiers.length, 5);
  assert.equal(merged.verifiers[0].name, 'Other');
  assert.equal(merged.verifiers[1].codehash, entries[0].codehash);
  assert.deepEqual(merged.vaults, []);
  const problems = diffVerifiers({ verifiers: [stale] }, entries);
  assert.ok(problems.some((p) => /codehash is/.test(p)));
  assert.ok(problems.some((p) => /KeyCompromiseFalsifier: missing/.test(p)));
});
