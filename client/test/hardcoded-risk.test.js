// hardcoded-risk.test.js - L4: the risk class of the four Phase-1 verifiers is keyed on their CODEHASH, which is hardcoded in
// the client (js/phase1.js). tiers.json is hosted next to the page and therefore non-authoritative: whatever it says (flags
// missing, flags false, a missing or lying `claimKind`, or no entry at all) can ADD information but never remove a flag.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseTiers, effectiveRisk, CLAIM_KINDS } from '../js/tiers.js';
import { assessBond } from '../js/assess.js';
import { STATE } from '../js/metrics.js';
import { PHASE1_VERIFIERS } from '../tools/phase1.mjs';

const shipped = JSON.parse(readFileSync(new URL('../tiers.json', import.meta.url), 'utf8'));
const hashOf = (name) => shipped.verifiers.find((v) => v.name === name).codehash;
const VAULT = '0x' + 'bb'.repeat(20);

/** The facts that must hold whatever tiers.json says: [insiderProvable, flipContestable] of each Phase-1 verifier (design 9 / 10). */
const WANT = Object.fromEntries(PHASE1_VERIFIERS.map((v) => [v.name, [v.insiderProvable, v.flipContestable]]));

const tiersOf = (entry) => parseTiers({ version: 1, registries: [], vaults: [], verifiers: entry ? [entry] : [] });
const baseEntry = (v) => ({ name: v.name, codehash: hashOf(v.name), source: 's', audited: false });
const flagsOf = (tiers, hash) => {
  const bond = { state: STATE.ACTIVE, verifierCodehash: hash, vault: VAULT };
  const a = assessBond(tiers, 31337n, { bond, verifierCode: { hash, size: 9 }, vaultCode: { hash: '0x' + '88'.repeat(32), size: 9 }, metrics: { liveKnown: true, drawdownBps: null } });
  return a.flags.map((f) => f.code);
};

/** How a hostile or careless host can edit a Phase-1 entry of tiers.json (it can set anything, so these are only examples). */
const TAMPERING = [
  ['both flags omitted, no claimKind', () => ({})],
  ['both flags false, no claimKind', () => ({ insiderProvable: false, flipContestable: false })],
  ['claimKind omitted, flags omitted', () => ({ tier: 'x' })],
  ...CLAIM_KINDS.map((k) => [`flags false, lying claimKind "${k}"`, () => ({ insiderProvable: false, flipContestable: false, claimKind: k })]),
  ...CLAIM_KINDS.map((k) => [`flags omitted, lying claimKind "${k}"`, () => ({ claimKind: k })]),
];

test('L4: a Phase-1 entry with missing flags, false flags, or a missing / lying claimKind keeps its hardcoded risk flags (and only those)', () => {
  assert.equal(PHASE1_VERIFIERS.length, 4);
  for (const v of PHASE1_VERIFIERS) {
    const [insider, flip] = WANT[v.name];
    for (const [label, tamper] of TAMPERING) {
      const where = `${v.name}: ${label}`;
      const entry = { ...baseEntry(v), ...tamper() };
      const parsed = tiersOf(entry).verifiers[0];
      assert.deepEqual([parsed.insiderProvable, parsed.flipContestable], [insider, flip], where + ' (parseTiers)');
      assert.deepEqual(effectiveRisk(entry), { insiderProvable: insider, flipContestable: flip }, where + ' (effectiveRisk on the raw entry)');
      const codes = flagsOf(tiersOf(entry), entry.codehash);
      assert.equal(codes.includes('INSIDER_PROVABLE'), insider, where + ': ' + codes);
      assert.equal(codes.includes('FLIP_CONTESTABLE'), flip, where + ': a lying claimKind adds nothing either: ' + codes);
    }
  }
});

test('L4: a tiers.json that does not list a Phase-1 verifier at all loses no risk flag (UNAUDITED VERIFIER is added, nothing is removed)', () => {
  for (const v of PHASE1_VERIFIERS) {
    const [insider, flip] = WANT[v.name];
    const codes = flagsOf(tiersOf(null), hashOf(v.name));
    assert.ok(codes.includes('UNAUDITED_VERIFIER'), v.name + ': ' + codes);
    assert.equal(codes.includes('INSIDER_PROVABLE'), insider, v.name + ': ' + codes);
    assert.equal(codes.includes('FLIP_CONTESTABLE'), flip, v.name + ': ' + codes);
  }
  // a verifier nobody has heard of gets no invented class
  assert.deepEqual(flagsOf(tiersOf(null), '0x' + '12'.repeat(32)).filter((c) => c !== 'UNVETTED_VAULT'), ['UNAUDITED_VERIFIER']);
});

test('L4: tiers.json can still ADD flags: an explicit true on the other class, or a claimKind default for a verifier of its own', () => {
  const canary = PHASE1_VERIFIERS.find((v) => v.claimKind === 'canary');
  const added = tiersOf({ ...baseEntry(canary), flipContestable: true }).verifiers[0];
  assert.deepEqual([added.insiderProvable, added.flipContestable], [true, true], 'hardcoded insider-provable + added flip-contestable');
  assert.deepEqual(flagsOf(tiersOf({ ...baseEntry(canary), flipContestable: true }), hashOf(canary.name)).filter((c) => /PROVABLE|CONTESTABLE/.test(c)), ['INSIDER_PROVABLE', 'FLIP_CONTESTABLE']);
  // a verifier that is NOT one of the four hardcoded codehashes (a fork) keeps the claimKind-keyed default, also only ever additive
  const fork = { name: 'Fork', codehash: '0x' + '77'.repeat(32), source: 's', audited: false, claimKind: 'onChainInvariant' };
  assert.deepEqual(flagsOf(tiersOf(fork), fork.codehash).filter((c) => /PROVABLE|CONTESTABLE/.test(c)), ['FLIP_CONTESTABLE']);
  assert.deepEqual(flagsOf(tiersOf({ ...fork, claimKind: undefined, insiderProvable: true }), fork.codehash).filter((c) => /PROVABLE|CONTESTABLE/.test(c)), ['INSIDER_PROVABLE']);
  assert.deepEqual(flagsOf(tiersOf({ ...fork, claimKind: undefined }), fork.codehash).filter((c) => /PROVABLE|CONTESTABLE/.test(c)), [], 'no claimKind, no flags, not a Phase-1 codehash: nothing to add');
});

test('L4: the codehash is matched case-insensitively and a look-alike codehash is not a Phase-1 verifier', () => {
  const v = PHASE1_VERIFIERS[0];
  const h = hashOf(v.name);
  assert.deepEqual(effectiveRisk({ codehash: h.toUpperCase().replace('0X', '0x') }), { insiderProvable: true, flipContestable: false });
  const flipped = h.slice(0, -1) + (h.endsWith('0') ? '1' : '0');
  assert.deepEqual(effectiveRisk({ codehash: flipped }), { insiderProvable: false, flipContestable: false });
  for (const bad of [undefined, null, 5, {}, 'constructor', '__proto__', 'toString']) assert.deepEqual(effectiveRisk({ codehash: bad }), { insiderProvable: false, flipContestable: false }, String(bad));
});
