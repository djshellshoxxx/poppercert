// tiers.test.js - trust-list parsing, matching, and warning assessment (SPEC 5.3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseTiers, loadTiers, classifyRegistry, classifyVerifier, classifyVault, classifyRpc, classifyRpcTrust, TiersError, EMPTY_TIERS, MSG } from '../js/tiers.js';
import { toChecksumAddress } from '../js/address.js';
import { assessRegistry, assessBond } from '../js/assess.js';
import { hashCode } from '../js/registry.js';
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
  // L6: timeout via AbortController
  const hanging = (_u, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted'))));
  const timedOut = await loadTiers('tiers.json', hanging, 25);
  assert.equal(timedOut.tiers, EMPTY_TIERS);
  assert.match(timedOut.error, /timeout/);
  // L6: declared content-length over 1 MB rejected immediately
  const tooBig = await loadTiers('tiers.json', mk(new Response('{}', { headers: { 'content-length': '2000000' } })));
  assert.equal(tooBig.tiers, EMPTY_TIERS);
  assert.match(tooBig.error, /too large/);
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

test('registry tier entries MUST pin chainId and address: unpinned entries are ignored with a visible warning (finding 6)', () => {
  const mk = (extra) => ({ version: 1, registries: [{ name: 'Loose registry', codehash: H1, source: 'https://example.invalid/r', audited: false, ...extra }], verifiers: [], vaults: [] });
  for (const extra of [{}, { chainId: 8453 }, { address: A1 }]) {
    const t = parseTiers(mk(extra));
    assert.equal(t.registries.length, 0, 'ignored: ' + JSON.stringify(extra));
    assert.equal(t.warnings.length, 1);
    assert.match(t.warnings[0], /registry entry "Loose registry" ignored: .* not pinned/);
  }
  assert.match(parseTiers(mk({})).warnings[0], /chainId and address not pinned/);
  assert.match(parseTiers(mk({ chainId: 8453 })).warnings[0], /address not pinned/);
  assert.match(parseTiers(mk({ address: A1 })).warnings[0], /chainId not pinned/);
  // an unpinned entry never classifies as known, even when the codehash is exactly right
  const t = parseTiers(mk({}));
  assert.equal(classifyRegistry(t, { chainId: 8453n, address: A1, codehash: H1 }).known, false);
  const ra = assessRegistry(t, { chainId: 8453n, address: A1, code: code(H1) });
  assert.equal(ra.known, false);
  assert.equal(ra.flags[0].code, 'UNKNOWN_REGISTRY');
  // a pinned entry is fine and produces no warning
  assert.equal(parseTiers(mk({ chainId: 8453, address: A1 })).warnings.length, 0);
  assert.equal(tiers.warnings.length, 0);
  // present-but-malformed pins are still a hard error (fail closed), not a silent skip
  assert.throws(() => parseTiers(mk({ chainId: 8453, address: '0x12' })), TiersError);
  assert.throws(() => parseTiers(mk({ chainId: -1, address: A1 })), TiersError);
});

test('loadTiers surfaces the unpinned-registry warning to the UI and to the console', async () => {
  const body = JSON.stringify({ version: 1, registries: [{ name: 'Loose', codehash: H1, source: 's', audited: false }], verifiers: [], vaults: [] });
  const seen = [];
  const orig = console.warn;
  console.warn = (m) => seen.push(m);
  try {
    const r = await loadTiers('tiers.json', async () => new Response(body));
    assert.equal(r.error, null);
    assert.equal(r.tiers.warnings.length, 1);
    assert.equal(seen.length, 1);
    assert.match(seen[0], /Loose/);
  } finally {
    console.warn = orig;
  }
});

test('tiers: address entries enforce EIP-55 (mixed-case with a bad checksum is a typo or a forgery)', () => {
  const good = toChecksumAddress(A2.replace('bb', 'ab'));
  const base = (a) => ({ version: 1, registries: [], verifiers: [], vaults: [{ name: 'V', chainId: 1, address: a, source: 's', audited: false }] });
  assert.equal(parseTiers(base(good)).vaults[0].address, good.toLowerCase());
  assert.equal(parseTiers(base(good.toLowerCase())).vaults[0].address, good.toLowerCase());
  const flipped = good.slice(0, 5) + (good[5] === good[5].toUpperCase() ? good[5].toLowerCase() : good[5].toUpperCase()) + good.slice(6);
  assert.notEqual(flipped, good);
  if (/[a-f]/i.test(good[5])) assert.throws(() => parseTiers(base(flipped)), TiersError);
});

test('verifier entries: insiderProvable / flipContestable / claimKind / tier are validated; rpcs[] allow-list', () => {
  const v = (extra) => ({ version: 1, registries: [], vaults: [], verifiers: [{ name: 'C', codehash: H2, source: 's', audited: false, ...extra }] });
  const e = parseTiers(v({ insiderProvable: true, flipContestable: false, claimKind: 'canary', tier: 'Phase 1' })).verifiers[0];
  assert.deepEqual([e.insiderProvable, e.flipContestable, e.claimKind, e.tier], [true, false, 'canary', 'Phase 1']);
  const d = parseTiers(v({})).verifiers[0];
  assert.deepEqual([d.insiderProvable, d.flipContestable, d.claimKind, d.tier], [false, false, null, null]);
  for (const bad of [{ insiderProvable: 'yes' }, { flipContestable: 1 }, { claimKind: 'rm -rf' }, { tier: '' }, { tier: 5 }]) assert.throws(() => parseTiers(v(bad)), TiersError, JSON.stringify(bad));
  const rp = (rpcs) => parseTiers({ version: 1, registries: [], verifiers: [], vaults: [], rpcs });
  const t = rp([{ name: 'Base public', origin: 'https://mainnet.base.org', chainId: 8453 }, { name: 'local', origin: 'http://127.0.0.1:8545' }]);
  assert.equal(t.rpcs.length, 2);
  assert.equal(t.rpcs[1].chainId, null);
  for (const bad of [[{ name: 'x', origin: 'https://rpc.example/key' }], [{ name: 'x', origin: 'http://rpc.example' }], [{ name: 'x', origin: 'https://u:p@rpc.example' }], [{ name: 'x', origin: 'nope' }], [{ origin: 'https://rpc.example' }], 'x']) {
    assert.throws(() => rp(bad), TiersError, JSON.stringify(bad));
  }
  // allow-list semantics: empty list restricts nothing; otherwise any other origin is "not listed"
  assert.deepEqual({ ...classifyRpc(parseTiers({ version: 1, registries: [], verifiers: [], vaults: [] }), 'https://anything.example/x', 1n) }, { restricted: false, listed: false, entry: null });
  assert.equal(classifyRpc(t, 'https://mainnet.base.org/some/key?k=1', 8453n).listed, true);
  assert.equal(classifyRpc(t, 'https://mainnet.base.org', 1n).listed, false, 'chain pin on the entry');
  assert.equal(classifyRpc(t, 'https://evil.example', 8453n).listed, false);
  assert.equal(classifyRpc(t, 'https://evil.example', 8453n).restricted, true);
  assert.equal(classifyRpc(t, 'http://127.0.0.1:8545', 31337n).listed, true);
  assert.equal(classifyRpc(t, 'not a url', 1n).listed, false);
});

test('R1: classifyRpcTrust - saved by the user or allow-listed is trusted, a link RPC never is', () => {
  const t = parseTiers({ version: 1, registries: [], verifiers: [], vaults: [], rpcs: [{ name: 'Base public', origin: 'https://mainnet.base.org', chainId: 8453 }] });
  const none = parseTiers({ version: 1, registries: [], verifiers: [], vaults: [] });
  const saved = ['https://node.example/key-1', 'https://other.example/'];
  // allow-listed by origin (path and query do not matter, as before)
  assert.deepEqual(['listed', 'saved', 'trusted'].map((k) => classifyRpcTrust(t, 'https://mainnet.base.org/x?k=1', 8453n, [])[k]), [true, false, true]);
  // saved: the WHOLE normalised URL must be one of the saved ones
  assert.deepEqual(['listed', 'saved', 'trusted'].map((k) => classifyRpcTrust(t, 'https://node.example/key-1', 8453n, saved)[k]), [false, true, true]);
  assert.equal(classifyRpcTrust(none, 'https://other.example', 1n, saved).saved, true, 'a trailing slash is normalised');
  assert.equal(classifyRpcTrust(none, 'https://node.example/key-2', 1n, saved).trusted, false, 'same host, different path: not what the user saved');
  assert.equal(classifyRpcTrust(none, 'https://node.example', 1n, saved).trusted, false);
  // the attack link: attacker hosts, nothing saved, no allow-list
  for (const u of ['https://attacker-a.example', 'https://attacker-b.example']) {
    const c = classifyRpcTrust(none, u, 8453n, []);
    assert.deepEqual([c.saved, c.listed, c.trusted], [false, false, false], u);
  }
  assert.equal(classifyRpcTrust(none, 'https://attacker-a.example', 8453n).trusted, false, 'savedUrls is optional');
  assert.equal(classifyRpcTrust(none, 'not a url', 1n, ['not a url']).trusted, false, 'unparsable URLs are never trusted');
  // the allow-list chain pin still applies
  assert.equal(classifyRpcTrust(t, 'https://mainnet.base.org', 1n, []).trusted, false);
  // classifyRpc itself is unchanged
  assert.deepEqual(classifyRpc(none, 'https://x.example', 1n), { restricted: false, listed: false, entry: null });
});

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
  assert.equal(none.flags[0].level, 'red');
});

test('registry assessment: a failed code FETCH (null) says "code unavailable, retry", not "no code" (finding 10)', () => {
  for (const code of [null, undefined]) {
    const r = assessRegistry(tiers, { chainId: 8453n, address: A1, code });
    assert.equal(r.known, false, 'fails closed');
    assert.equal(r.flags.length, 1);
    assert.equal(r.flags[0].code, 'CODE_UNAVAILABLE');
    assert.equal(r.flags[0].level, 'amber');
    assert.match(r.flags[0].text, /^CODE UNAVAILABLE.*retry/);
    assert.ok(!/NO CODE AT/.test(r.flags[0].text));
  }
  const empty = assessRegistry(tiers, { chainId: 8453n, address: A1, code: code(H1, 0) });
  assert.match(empty.flags[0].text, /^NO CODE AT REGISTRY ADDRESS/);
  // same for bond-level code
  const b = assessBond(tiers, 8453n, { bond: bond(), verifierCode: null, vaultCode: undefined, metrics: metrics() });
  assert.deepEqual(b.flags.map((f) => f.code).filter((c) => /CODE/.test(c)), ['VERIFIER_CODE_UNAVAILABLE', 'VAULT_CODE_UNAVAILABLE']);
  assert.ok(b.flags.filter((f) => /CODE/.test(f.code)).every((f) => f.level === 'amber' && /retry/.test(f.text)));
  const e = assessBond(tiers, 8453n, { bond: bond(), verifierCode: code(H2, 0), vaultCode: code(H1, 0), metrics: metrics() });
  assert.ok(['NO_VERIFIER_CODE', 'NO_VAULT_CODE'].every((c) => e.flags.some((f) => f.code === c && f.level === 'red')));
});

test('bond assessment: insider-provable / flip-contestable flags come from the verifier entry; claim validation flags', () => {
  const t = parseTiers({ version: 1, registries: [], vaults: [], verifiers: [
    { name: 'Canary', codehash: H2, source: 's', audited: false, insiderProvable: true, claimKind: 'canary' },
    { name: 'Inv', codehash: H1, source: 's', audited: false, flipContestable: true, claimKind: 'onChainInvariant' },
  ] });
  const a = assessBond(t, 8453n, { bond: bond(), verifierCode: code(H2), vaultCode: code(H1), metrics: metrics() });
  assert.ok(a.flags.some((f) => f.code === 'INSIDER_PROVABLE' && f.level === 'amber'));
  assert.ok(!a.flags.some((f) => f.code === 'FLIP_CONTESTABLE'));
  const f = assessBond(t, 8453n, { bond: bond({ verifierCodehash: H1 }), verifierCode: code(H1), vaultCode: code(H2), metrics: metrics() });
  assert.ok(f.flags.some((x) => x.code === 'FLIP_CONTESTABLE' && /CURRENT block/.test(x.text)));
  const bad = assessBond(t, 8453n, { bond: bond(), verifierCode: code(H2), vaultCode: code(H1), metrics: metrics(), claim: { kind: 'canary', validated: false, decoded: { ok: false, error: 'x' }, targetCodeMatches: false } });
  for (const c of ['CLAIM_INVALID', 'CLAIM_UNDECODED', 'CLAIM_TARGET_CHANGED']) assert.ok(bad.flags.some((x) => x.code === c), c);
  const unk = assessBond(t, 8453n, { bond: bond(), verifierCode: code(H2), vaultCode: code(H1), metrics: metrics(), claim: { kind: 'canary', validated: null, validateError: 'rate limited', decoded: { ok: true, rows: [] } } });
  assert.ok(unk.flags.some((x) => x.code === 'CLAIM_UNVALIDATED' && x.level === 'amber'));
});

test('bond assessment: a vault with EIP-7702 delegated code is amber and named, listed or not; no other vault code is', () => {
  const at = '0x' + '22'.repeat(20);
  const vaultFlags = (vaultCode) => assessBond(tiers, 8453n, { bond: bond(), verifierCode: code(H2), vaultCode, metrics: metrics() }).flags.filter((f) => /VAULT/.test(f.code));
  const delegated = vaultFlags(hashCode('0xef0100' + '22'.repeat(20)));
  assert.deepEqual(delegated.map((f) => [f.code, f.level]), [['VAULT_DELEGATED', 'amber']], 'the vault is listed: listed by address, so the list says nothing about this code');
  assert.equal(delegated[0].text, `VAULT CODE IS DELEGATED (EIP-7702): the vault is an account that runs the code of ${at}, and the holder of its key can change that at any time. The registry does not refuse such a vault.`);
  for (const plain of ['0xef0101' + '22'.repeat(20), '0xef0100' + '22'.repeat(21), '0x60016000']) assert.deepEqual(vaultFlags(hashCode(plain)), [], plain);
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
  const r = assessBond(tiers, 8453n, { bond: bond(), verifierCode: code(H2, 0), vaultCode: code(H1, 0), metrics: metrics({ liveKnown: false }), challenged: true });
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
