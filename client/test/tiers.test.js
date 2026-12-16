// tiers.test.js - trust-list parsing, matching, and warning assessment (SPEC 5.3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseTiers, loadTiers, classifyRegistry, classifyVerifier, classifyVault, TiersError, EMPTY_TIERS, MSG } from '../js/tiers.js';
import { assessRegistry, assessBond } from '../js/assess.js';
import { STATE } from '../js/metrics.js';

const H1 = '0x' + '11'.repeat(32);
const H2 = '0x' + '22'.repeat(32);
const A1 = '0x' + 'aa'.repeat(20);
const A2 = '0x' + 'bb'.repeat(20);

const tiers = parseTiers({
  version: 1,
  registries: [{ name: 'Registry v1', codehash: H1.toUpperCase().replace('0X', '0x'), source: 'https://example.invalid/registry', audited: false, chainId: 8453, address: A1 }],
  verifiers: [{ name: 'Canary', codehash: H2, source: 'https://example.invalid/canary', audited: false }],
  vaults: [{ name: 'Vault X', chainId: 8453, address: A2.toUpperCase().replace('0X', '0x'), source: 'https://example.invalid/vault', audited: true }],
});

test('shipped tiers.json is valid', () => {
  const t = parseTiers(JSON.parse(readFileSync(new URL('../tiers.json', import.meta.url), 'utf8')));
  assert.equal(t.version, 1);
  assert.ok(Array.isArray(t.registries) && Array.isArray(t.verifiers) && Array.isArray(t.vaults));
});

test('parse normalises case and rejects malformed entries', () => {
  assert.equal(tiers.registries[0].codehash, H1);
  assert.equal(tiers.registries[0].chainId, 8453n);
  assert.equal(tiers.vaults[0].address, A2);
  const bad = [
    null, [], { version: 2 }, { version: 1, registries: 'x', verifiers: [], vaults: [] },
    { version: 1, registries: [{ name: 'x', codehash: '0x12', source: 's', audited: false }], verifiers: [], vaults: [] },
    { version: 1, registries: [], verifiers: [{ name: 'x', codehash: H1, source: 's' }], vaults: [] },
    { version: 1, registries: [], verifiers: [], vaults: [{ name: 'x', address: A1, source: 's', audited: false }] },
    { version: 1, registries: [], verifiers: [], vaults: [{ name: 'x', chainId: -1, address: A1, source: 's', audited: false }] },
    { version: 1, registries: [], verifiers: [], vaults: [{ name: 'x', chainId: 1, address: '0x12', source: 's', audited: false }] },
    { version: 1, registries: [1], verifiers: [], vaults: [] },
  ];
  for (const b of bad) assert.throws(() => parseTiers(b), TiersError, JSON.stringify(b));
});

test('loadTiers fails closed on bad JSON / HTTP error', async () => {
  const mk = (res) => async () => res;
  let r = await loadTiers('tiers.json', mk(new Response('{not json', { status: 200 })));
  assert.equal(r.tiers, EMPTY_TIERS);
  assert.match(r.error, /everything will be shown as UNKNOWN/);
  r = await loadTiers('tiers.json', mk(new Response('', { status: 404 })));
  assert.ok(r.error);
  r = await loadTiers('tiers.json', async () => { throw new Error('offline'); });
  assert.ok(r.error);
  r = await loadTiers('tiers.json', mk(new Response(JSON.stringify({ version: 1, registries: [], verifiers: [], vaults: [] }))));
  assert.equal(r.error, null);
});

test('registry matching honours codehash, chain and address pins', () => {
  assert.equal(classifyRegistry(tiers, { chainId: 8453n, address: A1, codehash: H1 }).known, true);
  assert.equal(classifyRegistry(tiers, { chainId: 8453n, address: A1.toUpperCase().replace('0X', '0x'), codehash: H1.toUpperCase().replace('0X', '0x') }).known, true);
  assert.equal(classifyRegistry(tiers, { chainId: 1n, address: A1, codehash: H1 }).known, false, 'wrong chain');
  assert.equal(classifyRegistry(tiers, { chainId: 8453n, address: A2, codehash: H1 }).known, false, 'wrong address');
  assert.equal(classifyRegistry(tiers, { chainId: 8453n, address: A1, codehash: H2 }).known, false, 'wrong code');
  assert.equal(classifyRegistry(EMPTY_TIERS, { chainId: 8453n, address: A1, codehash: H1 }).known, false);
});

test('verifier / vault matching', () => {
  assert.equal(classifyVerifier(tiers, H2).known, true);
  assert.equal(classifyVerifier(tiers, H1).known, false);
  assert.equal(classifyVault(tiers, 8453n, A2).known, true);
  assert.equal(classifyVault(tiers, 8453, A2).known, true);
  assert.equal(classifyVault(tiers, 1n, A2).known, false);
  assert.equal(classifyVault(tiers, 8453n, A1).known, false);
});

const code = (hash, size = 100) => ({ hash, size });
const bond = (o = {}) => ({ state: STATE.ACTIVE, vault: A2, verifier: A1, verifierCodehash: H2, ...o });
const metrics = (o = {}) => ({ liveKnown: true, drawdownBps: null, ...o });

test('registry assessment: exact banner texts', () => {
  const unknown = assessRegistry(tiers, { chainId: 8453n, address: A1, code: code(H2) });
  assert.equal(unknown.known, false);
  assert.equal(unknown.flags[0].level, 'red');
  assert.equal(unknown.flags[0].text, 'UNKNOWN REGISTRY BYTECODE - NOT THE CANONICAL IMMUTABLE DEPLOYMENT');
  const known = assessRegistry(tiers, { chainId: 8453n, address: A1, code: code(H1) });
  assert.equal(known.known, true);
  assert.ok(known.flags.every((f) => f.level === 'info'));
  const none = assessRegistry(tiers, { chainId: 8453n, address: A1, code: code(H1, 0) });
  assert.equal(none.known, false);
  assert.equal(none.flags[0].code, 'NO_REGISTRY_CODE');
  assert.equal(assessRegistry(tiers, { chainId: 8453n, address: A1, code: null }).known, false);
});

test('bond assessment: verifier / vault tiers and exact texts', () => {
  const ok = assessBond(tiers, 8453n, { bond: bond(), verifierCode: code(H2), vaultCode: code(H1), metrics: metrics() });
  assert.deepEqual(ok.flags.map((f) => f.level), ['info']); // known verifier, audit pending; vault known + audited
  assert.equal(ok.verifier.known, true);

  const bad = assessBond(tiers, 8453n, { bond: bond({ vault: A1, verifierCodehash: H1 }), verifierCode: code(H1), vaultCode: code(H2), metrics: metrics() });
  const texts = bad.flags.map((f) => f.text);
  assert.ok(texts.includes('UNAUDITED VERIFIER - MAY BE UNFALSIFIABLE'));
  assert.ok(texts.includes('UNVETTED VAULT'));
  assert.equal(bad.flags.find((f) => f.code === 'UNAUDITED_VERIFIER').level, 'red');
  assert.equal(bad.flags.find((f) => f.code === 'UNVETTED_VAULT').level, 'amber');
});

test('bond assessment: stored verifier codehash differs from current code', () => {
  const r = assessBond(tiers, 8453n, { bond: bond({ verifierCodehash: H1 }), verifierCode: code(H2), vaultCode: code(H1), metrics: metrics() });
  const f = r.flags.find((x) => x.code === 'VERIFIER_CHANGED');
  assert.ok(f);
  assert.equal(f.level, 'red');
  assert.ok(f.text.startsWith(MSG.VERIFIER_CHANGED));
});

test('bond assessment: missing code, vault view failure, drawdown, challenge', () => {
  const r = assessBond(tiers, 8453n, { bond: bond(), verifierCode: code(H2, 0), vaultCode: null, metrics: metrics({ liveKnown: false }), challenged: true });
  const codes = r.flags.map((f) => f.code);
  for (const c of ['NO_VERIFIER_CODE', 'NO_VAULT_CODE', 'VAULT_VIEW_FAILED', 'CHALLENGED']) assert.ok(codes.includes(c), c);
  const d = assessBond(tiers, 8453n, { bond: bond(), verifierCode: code(H2), vaultCode: code(H1), metrics: metrics({ drawdownBps: 2000n }) });
  const f = d.flags.find((x) => x.code === 'DRAWDOWN');
  assert.equal(f.level, 'red');
  assert.match(f.text, /20% below nominal principal/);
  const small = assessBond(tiers, 8453n, { bond: bond(), verifierCode: code(H2), vaultCode: code(H1), metrics: metrics({ drawdownBps: 50n }) });
  assert.equal(small.flags.find((x) => x.code === 'DRAWDOWN').level, 'amber');
  // closed bonds do not complain about vault views
  const closed = assessBond(tiers, 8453n, { bond: bond({ state: STATE.FALSIFIED }), verifierCode: code(H2), vaultCode: code(H1), metrics: metrics({ liveKnown: false }) });
  assert.ok(!closed.flags.some((x) => x.code === 'VAULT_VIEW_FAILED'));
});
