// phase1-tiers.test.js - the shipped tiers.json: the four Phase-1 verifiers carry the codehash of the forge build, the
// right flags, a claim kind the client can decode; registries / vaults stay empty (no canonical deployment yet).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { parseTiers, classifyVerifier, classifyRegistry, classifyVault, CLAIM_KINDS, RISK_DEFAULTS, effectiveRisk } from '../js/tiers.js';
import { assessBond } from '../js/assess.js';
import { STATE } from '../js/metrics.js';
import { PHASE1_VERIFIERS, EXTENSION_VERIFIERS, SHIPPED_VERIFIERS, artifactPath, runtimeCodehash } from '../tools/phase1.mjs';
import { phase1Entries, shippedEntries, mergeVerifiers, diffVerifiers } from '../tools/verifier-codehashes.mjs';
import { keccak256Hex } from '../js/keccak.js';
import { hexToBytes } from '../js/bytes.js';

const shipped = JSON.parse(readFileSync(new URL('../tiers.json', import.meta.url), 'utf8'));
const built = SHIPPED_VERIFIERS.every((v) => existsSync(artifactPath(v.name, undefined, v.outDir || 'out')));
const builtCore = PHASE1_VERIFIERS.every((v) => existsSync(artifactPath(v.name)));

test('shipped tiers.json parses, lists the 4 Phase-1 verifiers plus RegistrySolvencyFalsifier, and pins nothing else', () => {
  const t = parseTiers(shipped);
  assert.deepEqual(t.warnings, []);
  assert.deepEqual(t.registries, [], 'no canonical registry deployment yet: a deployer pins their own');
  assert.deepEqual(t.vaults, []);
  assert.deepEqual(t.rpcs, []);
  assert.deepEqual(t.verifiers.map((v) => v.name), SHIPPED_VERIFIERS.map((v) => v.name));
  assert.equal(new Set(t.verifiers.map((v) => v.codehash)).size, 5, 'five distinct codehashes');
  for (const v of t.verifiers) {
    assert.equal(v.audited, false, v.name + ': nothing here is audited');
    assert.ok(CLAIM_KINDS.includes(v.claimKind));
    assert.ok(v.tier && v.tier.length > 5);
    assert.match(v.codehash, /^0x[0-9a-f]{64}$/);
  }
});

test('flags: the first three are INSIDER-PROVABLE, OnChainInvariant is FLIP-CONTESTABLE, RegistrySolvency is neither (design §9, §10, §11b)', () => {
  const t = parseTiers(shipped);
  const by = Object.fromEntries(t.verifiers.map((v) => [v.claimKind, v]));
  for (const k of ['canary', 'keyCompromise', 'signedRelease']) {
    assert.equal(by[k].insiderProvable, true, k);
    assert.equal(by[k].flipContestable, false, k);
  }
  assert.equal(by.onChainInvariant.insiderProvable, false);
  assert.equal(by.onChainInvariant.flipContestable, true);
  assert.equal(by.registrySolvency.insiderProvable, false);
  assert.equal(by.registrySolvency.flipContestable, false);
  assert.equal(by.registrySolvency.claimClass, 'A');
  assert.equal(by.registrySolvency.needsPublicData, false);
  assert.equal(by.registrySolvency.audited, false);
});

test('classification: a shipped codehash is a KNOWN verifier, a random one is not, registries and vaults are unknown', () => {
  const t = parseTiers(shipped);
  assert.equal(classifyVerifier(t, t.verifiers[0].codehash).known, true);
  assert.equal(classifyVerifier(t, t.verifiers[4].codehash).known, true);
  assert.equal(classifyVerifier(t, '0x' + '00'.repeat(32)).known, false);
  assert.equal(classifyRegistry(t, { chainId: 31337n, address: '0x' + '11'.repeat(20), codehash: t.verifiers[0].codehash }).known, false);
  assert.equal(classifyVault(t, 31337n, '0x' + '22'.repeat(20)).known, false);
});

test('codehashes equal keccak256(forge deployedBytecode), computed independently across out/ and out-extensions/', { skip: !built && !process.env.CI_REQUIRE_BUILD && 'run `forge build` and `FOUNDRY_PROFILE=extensions forge build` first' }, () => {
  const t = parseTiers(shipped);
  const metaByName = Object.fromEntries(SHIPPED_VERIFIERS.map((v) => [v.name, v]));
  for (const v of t.verifiers) {
    const outDir = metaByName[v.name].outDir || 'out';
    const art = JSON.parse(readFileSync(artifactPath(v.name, undefined, outDir), 'utf8'));
    const code = art.deployedBytecode.object;
    assert.equal(keccak256Hex(hexToBytes(code, 1 << 20)), v.codehash, v.name);
    assert.equal(runtimeCodehash(v.name, undefined, outDir), v.codehash, v.name);
    assert.ok(!code.includes('__$'), 'no library placeholders: the runtime code is exactly deployedBytecode');
  }
  assert.deepEqual(diffVerifiers(shipped, shippedEntries()), []);
  assert.equal(EXTENSION_VERIFIERS.length, 1);
});

test('tools: mergeVerifiers keeps foreign entries and replaces by name; diffVerifiers reports drift', { skip: !builtCore && !process.env.CI_REQUIRE_BUILD && 'run `forge build` first (out/ is missing)' }, () => {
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

/* ------------------------------------------------------------------ R8: risk flags are hardcoded per claimKind; tiers.json only ADDS */

const entryOf = (claimKind, flags = {}) => ({ name: 'V', codehash: '0x' + '77'.repeat(32), source: 's', audited: false, ...(claimKind ? { claimKind } : {}), ...flags });
const parsed = (e) => parseTiers({ version: 1, registries: [], vaults: [], verifiers: [e] }).verifiers[0];

test('R8: a Phase-1 verifier entry with the flags MISSING still carries its hardcoded risk class', () => {
  for (const k of ['canary', 'keyCompromise', 'signedRelease']) {
    const e = parsed(entryOf(k));
    assert.deepEqual([e.insiderProvable, e.flipContestable], [true, false], k);
  }
  const inv = parsed(entryOf('onChainInvariant'));
  assert.deepEqual([inv.insiderProvable, inv.flipContestable], [false, true]);
  // no claimKind, no flags: nothing is invented
  const plain = parsed(entryOf(null));
  assert.deepEqual([plain.insiderProvable, plain.flipContestable], [false, false]);
  assert.deepEqual(Object.keys(RISK_DEFAULTS).sort(), [...CLAIM_KINDS].sort(), 'every claim kind has a hardcoded default');
});

test('R8: tiers.json can only ADD flags: an explicit false never removes a hardcoded one', () => {
  const c = parsed(entryOf('canary', { insiderProvable: false, flipContestable: false }));
  assert.deepEqual([c.insiderProvable, c.flipContestable], [true, false]);
  const i = parsed(entryOf('onChainInvariant', { insiderProvable: false, flipContestable: false }));
  assert.deepEqual([i.insiderProvable, i.flipContestable], [false, true]);
  // adding works in both directions
  const both = parsed(entryOf('canary', { flipContestable: true }));
  assert.deepEqual([both.insiderProvable, both.flipContestable], [true, true]);
  const added = parsed(entryOf(null, { insiderProvable: true }));
  assert.deepEqual([added.insiderProvable, added.flipContestable], [true, false]);
  // the defaults themselves cannot be edited at run time
  assert.throws(() => {
    'use strict';
    RISK_DEFAULTS.canary.insiderProvable = false;
  }, TypeError);
});

test('R8: effectiveRisk and assessBond do not depend on the entry having gone through parseTiers', () => {
  assert.deepEqual(effectiveRisk({ claimKind: 'keyCompromise' }), { insiderProvable: true, flipContestable: false });
  assert.deepEqual(effectiveRisk({ claimKind: 'onChainInvariant', insiderProvable: false }), { insiderProvable: false, flipContestable: true });
  assert.deepEqual(effectiveRisk({ claimKind: 'bogus' }), { insiderProvable: false, flipContestable: false });
  assert.deepEqual(effectiveRisk({ claimKind: 'constructor' }), { insiderProvable: false, flipContestable: false }, 'prototype names are not claim kinds');
  assert.deepEqual(effectiveRisk(null), { insiderProvable: false, flipContestable: false });
  const H = '0x' + '77'.repeat(32);
  const raw = { version: 1, registries: [], vaults: [], rpcs: [], warnings: [], verifiers: [{ name: 'V', codehash: H, source: 's', audited: false, claimKind: 'canary', insiderProvable: false, flipContestable: false }] };
  const bond = { state: STATE.ACTIVE, verifierCodehash: H, vault: '0x' + 'bb'.repeat(20) };
  const a = assessBond(raw, 1n, { bond, verifierCode: { hash: H, size: 9 }, vaultCode: { hash: '0x' + '88'.repeat(32), size: 9 }, metrics: { liveKnown: true, drawdownBps: null } });
  assert.ok(a.flags.some((f) => f.code === 'INSIDER_PROVABLE'), 'the flag is raised although the file said false');
});
