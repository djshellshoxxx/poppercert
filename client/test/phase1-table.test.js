// phase1-table.test.js - L4: the hardcoded table of the four Phase-1 verifier codehashes (js/phase1.js): it equals the shipped
// tiers.json and the design facts, it is generated and checked by tools/verifier-codehashes.mjs against the forge build, it is
// immutable at run time, and it also decides which claim decoder / validateClaim check applies (so an omitted or lying
// `claimKind` cannot switch the claim flags off).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { PHASE1_BY_CODEHASH } from '../js/phase1.js';
import { phase1Verifier, claimKindForCodehash, parseTiers, EMPTY_TIERS } from '../js/tiers.js';
import { PHASE1_VERIFIERS, artifactPath } from '../tools/phase1.mjs';
import { phase1Entries, phase1Table, renderPhase1Module, diffPhase1Table, PHASE1_MODULE_PATH } from '../tools/verifier-codehashes.mjs';

const shipped = JSON.parse(readFileSync(new URL('../tiers.json', import.meta.url), 'utf8'));
const built = PHASE1_VERIFIERS.every((v) => existsSync(artifactPath(v.name)));
const hashOf = (name) => shipped.verifiers.find((v) => v.name === name).codehash;
// what a fresh forge build gives, reconstructed from the shipped tiers.json (the test below checks the build itself)
const entriesFromShipped = () => PHASE1_VERIFIERS.map((v) => ({
  name: v.name,
  codehash: hashOf(v.name),
  claimKind: v.claimKind,
  claimClass: v.claimClass,
  needsPublicData: v.needsPublicData,
  insiderProvable: v.insiderProvable,
  flipContestable: v.flipContestable,
}));

test('L4: the hardcoded table holds exactly the four shipped Phase-1 codehashes, with the design flags and claim kinds', () => {
  const phase1Names = new Set(PHASE1_VERIFIERS.map((v) => v.name));
  const shippedPhase1 = shipped.verifiers.filter((v) => phase1Names.has(v.name));
  assert.deepEqual(Object.keys(PHASE1_BY_CODEHASH).sort(), shippedPhase1.map((v) => v.codehash).sort(), 'the same four codehashes as the Phase-1 entries in tiers.json');
  const ext = shipped.verifiers.find((v) => v.name === 'RegistrySolvencyFalsifier');
  assert.ok(ext, 'tiers.json lists RegistrySolvencyFalsifier as a non-authoritative extension');
  assert.equal(Object.prototype.hasOwnProperty.call(PHASE1_BY_CODEHASH, ext.codehash), false, 'RegistrySolvencyFalsifier must NOT be hardcoded in js/phase1.js');
  for (const v of PHASE1_VERIFIERS) {
    assert.deepEqual(
      { ...PHASE1_BY_CODEHASH[hashOf(v.name)] },
      { name: v.name, claimKind: v.claimKind, claimClass: v.claimClass, needsPublicData: v.needsPublicData, insiderProvable: v.insiderProvable, flipContestable: v.flipContestable },
      v.name,
    );
  }
  assert.deepEqual(diffPhase1Table(PHASE1_BY_CODEHASH, entriesFromShipped()), []);
  for (const h of Object.keys(PHASE1_BY_CODEHASH)) assert.match(h, /^0x[0-9a-f]{64}$/, 'lower-case 32-byte hex keys: lookups lower-case the computed hash');
});

test('L4: the table cannot be edited at run time', () => {
  assert.ok(Object.isFrozen(PHASE1_BY_CODEHASH));
  for (const e of Object.values(PHASE1_BY_CODEHASH)) assert.ok(Object.isFrozen(e));
  assert.throws(() => {
    'use strict';
    PHASE1_BY_CODEHASH[hashOf('CanaryPreimageFalsifier')].insiderProvable = false;
  }, TypeError);
  assert.throws(() => {
    'use strict';
    PHASE1_BY_CODEHASH['0x' + '00'.repeat(32)] = { name: 'x' };
  }, TypeError);
});

test('L4: the hardcoded table equals a fresh forge build, and the committed js/phase1.js is exactly what the tool generates', { skip: !built && !process.env.CI_REQUIRE_BUILD && 'run `forge build` first (out/ is missing)' }, () => {
  const entries = phase1Entries();
  assert.deepEqual(diffPhase1Table(PHASE1_BY_CODEHASH, entries), []);
  assert.equal(readFileSync(PHASE1_MODULE_PATH, 'utf8'), renderPhase1Module(phase1Table(entries)));
});

test('L4: diffPhase1Table (what --check runs) reports a stale codehash, a changed flag or claim kind, a missing and an extra entry', () => {
  const entries = entriesFromShipped();
  const table = () => JSON.parse(JSON.stringify(PHASE1_BY_CODEHASH));
  assert.deepEqual(diffPhase1Table(table(), entries), []);
  const stale = table();
  const [first] = Object.keys(stale);
  const { name: staleName } = stale[first];
  stale['0x' + 'ee'.repeat(32)] = stale[first];
  delete stale[first];
  const p = diffPhase1Table(stale, entries);
  // The removed entry's name and codehash prefix are read from the table, so a verifier rebuild never breaks this test.
  assert.ok(p.some((x) => x.startsWith(staleName + ': codehash ' + first.slice(0, 6)) && /is not in the hardcoded table/.test(x)), p.join('\n'));
  assert.ok(p.some((x) => /hardcoded codehash 0xeeee.* is not a Phase-1 verifier codehash of the forge build/.test(x)), p.join('\n'));
  const flag = table();
  flag[hashOf('KeyCompromiseFalsifier')].insiderProvable = false;
  assert.match(diffPhase1Table(flag, entries).join('\n'), /KeyCompromiseFalsifier: hardcoded insiderProvable is false, a fresh build gives true/);
  const kind = table();
  kind[hashOf('SignedReleaseFalsifier')].claimKind = 'canary';
  assert.match(diffPhase1Table(kind, entries).join('\n'), /SignedReleaseFalsifier: hardcoded claimKind is "canary", a fresh build gives "signedRelease"/);
  const extra = table();
  extra['0x' + '12'.repeat(32)] = { name: 'Extra', claimKind: 'canary', insiderProvable: true, flipContestable: false };
  assert.match(diffPhase1Table(extra, entries).join('\n'), /Extra: hardcoded codehash 0x1212/);
  const missing = table();
  delete missing[hashOf('OnChainInvariantFalsifier')];
  assert.match(diffPhase1Table(missing, entries).join('\n'), /OnChainInvariantFalsifier: codehash .* is not in the hardcoded table/);
});

test('L4: renderPhase1Module generates a module that evaluates to the same frozen table', async () => {
  const src = renderPhase1Module(phase1Table(entriesFromShipped()));
  assert.match(src, /GENERATED by tools\/verifier-codehashes\.mjs --write/);
  const mod = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));
  assert.deepEqual(JSON.parse(JSON.stringify(mod.PHASE1_BY_CODEHASH)), JSON.parse(JSON.stringify(PHASE1_BY_CODEHASH)));
  assert.ok(Object.isFrozen(mod.PHASE1_BY_CODEHASH));
  assert.equal(src, readFileSync(PHASE1_MODULE_PATH, 'utf8'), 'the committed file is exactly the generated text');
});

test('L4: phase1Verifier looks a codehash up case-insensitively and never matches an Object.prototype name', () => {
  const h = hashOf('OnChainInvariantFalsifier');
  assert.equal(phase1Verifier(h).name, 'OnChainInvariantFalsifier');
  assert.equal(phase1Verifier(h.toUpperCase().replace('0X', '0x')).claimKind, 'onChainInvariant');
  for (const bad of ['0x' + '00'.repeat(32), 'constructor', '__proto__', 'toString', '', null, undefined, 7]) assert.equal(phase1Verifier(bad), null, String(bad));
});

test('L4: claimKindForCodehash: a Phase-1 verifier is decoded by its hardcoded kind whatever tiers.json says, and even when it lists nothing', () => {
  const tiersWith = (verifiers) => parseTiers({ version: 1, registries: [], vaults: [], verifiers });
  const entry = (v, extra = {}) => ({ name: v.name, codehash: hashOf(v.name), source: 's', audited: false, ...extra });
  for (const v of PHASE1_VERIFIERS) {
    const h = hashOf(v.name);
    assert.equal(claimKindForCodehash(tiersWith([entry(v)]), h), v.claimKind, v.name + ': claimKind omitted');
    assert.equal(claimKindForCodehash(tiersWith([entry(v, { claimKind: v.claimKind === 'canary' ? 'signedRelease' : 'canary' })]), h), v.claimKind, v.name + ': lying claimKind');
    assert.equal(claimKindForCodehash(EMPTY_TIERS, h), v.claimKind, v.name + ': not listed at all');
    assert.equal(claimKindForCodehash(tiersWith([entry(v)]), h.toUpperCase().replace('0X', '0x')), v.claimKind, v.name + ': upper-case hash');
  }
  // a verifier of the operator's own: its claimKind from tiers.json, or null
  const own = '0x' + '55'.repeat(32);
  const t = tiersWith([{ name: 'Fork', codehash: own, source: 's', audited: false, claimKind: 'keyCompromise' }, { name: 'Other', codehash: '0x' + '56'.repeat(32), source: 's', audited: false }]);
  assert.equal(claimKindForCodehash(t, own), 'keyCompromise');
  assert.equal(claimKindForCodehash(t, '0x' + '56'.repeat(32)), null);
  assert.equal(claimKindForCodehash(t, '0x' + '57'.repeat(32)), null);
});
