// badge.test.js - the badge is a claim on someone else's page, so it must never over-claim (finding 1) and must say
// where its data came from (finding 4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { badgeFor, localBondLink, sourceLine } from '../js/badge.js';
import { STATE } from '../js/metrics.js';
import { FLAGS, assessBond } from '../js/assess.js';
import { parseTiers } from '../js/tiers.js';
import { Sources, assessConnection, RPC_FROM_LINK_TEXT } from '../js/sources.js';
import { RegistryReader } from '../js/registry.js';
import { fakeNode, strWord, REG as FAKE_REG } from './helpers/fake-node.js';

const ASSET = '0x' + 'ab'.repeat(20);
const ZERO_ADMIN = 'registry: 0 admin keys (verifier/vault not covered)';

const view = (o = {}) => ({
  bond: { state: STATE.ACTIVE, principalAssets: 1_234_567n * 10n ** 6n },
  token: { asset: ASSET, decimals: 6, symbol: 'USDC' },
  metrics: { daysUnbrokenSeconds: 86400n * 342n + 5000n, drawdownBps: null },
  assess: { flags: [], verifier: { known: true }, vault: { known: true } },
  ...o,
});
const withFlags = (codes, o = {}) => view({ ...o, assess: { flags: codes.map((c) => ({ code: c })), verifier: { known: true }, vault: { known: !codes.includes('UNVETTED_VAULT') }, ...(o.assess || {}) } });

const conn = (level = 'green', reasons = []) => ({ level, reasons, age: { level: 'ok', text: '4s old' } });
const source = (level = 'green', reasons = []) => ({ conn: conn(level, reasons), hosts: ['rpc-a.example', 'rpc-b.example'], chainId: 31337n, registry: '0x5fbdb2315678afecb367f032d93f642f64180aa3', block: 77n });
const REG = { known: true };

test('known registry + known verifier + known vault, two agreeing fresh RPCs: the full positive badge', () => {
  const b = badgeFor({ regAssess: REG, view: view(), bondId: 1n, source: source() });
  assert.equal(b.text, '1.2M USDC bonded · 342 days unbroken · ' + ZERO_ADMIN);
  assert.equal(b.level, 'ok');
});

test('no source information at all: never green', () => {
  assert.equal(badgeFor({ regAssess: REG, view: view(), bondId: 1n }).level, 'warn');
});

test('finding 1: known registry + known verifier + UNVETTED vault is not "ok", has no symbol or amount, no "0 admin keys"', () => {
  const v = withFlags(['UNVETTED_VAULT'], { token: { asset: ASSET, decimals: 6, symbol: 'USDC' } });
  const b = badgeFor({ regAssess: REG, view: v, bondId: 1n, source: source() });
  assert.notEqual(b.level, 'ok');
  assert.match(b.text, /UNVETTED VAULT/);
  assert.ok(!b.text.includes('0 admin keys'), b.text);
  assert.ok(!b.text.includes('USDC'), 'a token symbol from an unvetted vault is never printed: ' + b.text);
  assert.ok(!/1\.2M|1,234,567/.test(b.text), 'no formatted amount for an unvetted vault: ' + b.text);
  assert.match(b.text, /1234567000000 raw units of 0xabab\.\.\.abab/);
});

test('finding 1: a vault whose value cannot be read says VAULT VALUE UNKNOWN (bad)', () => {
  const b = badgeFor({ regAssess: REG, view: withFlags(['VAULT_VIEW_FAILED']), bondId: 1n, source: source() });
  assert.equal(b.level, 'bad');
  assert.match(b.text, /VAULT VALUE UNKNOWN/);
  assert.ok(!b.text.includes('USDC'));
});

test('finding 1: token metadata problems are reported and the symbol is not printed', () => {
  const b = badgeFor({ regAssess: REG, view: withFlags(['TOKEN_METADATA']), bondId: 1n, source: source() });
  assert.notEqual(b.level, 'ok');
  assert.match(b.text, /TOKEN METADATA PROBLEM/);
  assert.ok(!b.text.includes('USDC'));
  assert.ok(!b.text.includes('0 admin keys') || b.text.includes('(verifier/vault not covered)'));
});

test('finding 1: missing / unreadable vault code', () => {
  const a = badgeFor({ regAssess: REG, view: withFlags(['NO_VAULT_CODE']), bondId: 1n, source: source() });
  assert.equal(a.level, 'bad');
  assert.match(a.text, /NO VAULT CODE/);
  const b = badgeFor({ regAssess: REG, view: withFlags(['VAULT_CODE_UNAVAILABLE']), bondId: 1n, source: source() });
  assert.equal(b.level, 'warn');
  assert.match(b.text, /VAULT CODE UNAVAILABLE/);
  assert.ok(!b.text.includes('USDC'));
});

test('finding 1: "0 admin keys" only when registry, verifier AND vault are all known; and always with the caveat', () => {
  const noVerifier = view({ assess: { flags: [{ code: 'UNAUDITED_VERIFIER' }], verifier: { known: false }, vault: { known: true } } });
  const b = badgeFor({ regAssess: REG, view: noVerifier, bondId: 1n, source: source() });
  assert.ok(!b.text.includes('0 admin keys'));
  assert.match(b.text, /UNAUDITED VERIFIER/);
  assert.equal(b.level, 'bad');
  const unknownReg = badgeFor({ regAssess: { known: false }, view: view(), bondId: 1n, source: source() });
  assert.ok(!unknownReg.text.includes('0 admin keys'));
  assert.match(unknownReg.text, /unverified registry/);
  assert.equal(unknownReg.level, 'bad');
  const full = badgeFor({ regAssess: REG, view: view(), bondId: 1n, source: source() });
  assert.ok(full.text.endsWith(ZERO_ADMIN));
  assert.ok(!/(^|[^:] )0 admin keys$/.test(full.text), 'never the bare old wording');
});

test('unaudited verifier and drawdown are surfaced', () => {
  const v = withFlags(['UNAUDITED_VERIFIER', 'DRAWDOWN'], { assess: { verifier: { known: false } }, metrics: { daysUnbrokenSeconds: 0n, drawdownBps: 2500n } });
  const b = badgeFor({ regAssess: REG, view: v, bondId: 1n, source: source() });
  assert.ok(b.text.includes('UNAUDITED VERIFIER'));
  assert.ok(b.text.includes('DRAWDOWN'));
  assert.equal(b.level, 'bad');
});

test('Phase-1 verifier honesty: insider-provable, flip-contestable and a rejected claim are all in the text', () => {
  const i = badgeFor({ regAssess: REG, view: withFlags(['INSIDER_PROVABLE']), bondId: 7n, source: source() });
  assert.match(i.text, /INSIDER-PROVABLE/);
  assert.equal(i.level, 'warn');
  const f = badgeFor({ regAssess: REG, view: withFlags(['FLIP_CONTESTABLE']), bondId: 10n, source: source() });
  assert.match(f.text, /FLIP-CONTESTABLE/);
  assert.equal(f.level, 'warn');
  const c = badgeFor({ regAssess: REG, view: withFlags(['CLAIM_INVALID']), bondId: 7n, source: source() });
  assert.match(c.text, /CLAIM PARAMS REJECTED/);
  assert.equal(c.level, 'bad');
});

test('finding 4: a single RPC is at least amber, a disagreement is red, both are in the text line', () => {
  const single = source('amber', [{ level: 'amber', text: 'SINGLE SOURCE: only one RPC endpoint' }]);
  single.hosts = ['rpc-a.example'];
  const a = badgeFor({ regAssess: REG, view: view(), bondId: 1n, source: single });
  assert.equal(a.level, 'warn');
  assert.match(a.detail, /single source/);
  assert.match(a.detail, /rpc rpc-a\.example(?! \+)/);
  const red = badgeFor({ regAssess: REG, view: view(), bondId: 1n, source: source('red', [{ level: 'red', text: 'RPC SOURCES DISAGREE: x' }]) });
  assert.equal(red.level, 'bad');
});

test('finding 4: the source line names chain, registry, rpc host(s), block and age', () => {
  const d = sourceLine(source());
  assert.match(d, /chain 31337/);
  assert.match(d, /registry 0x5FbD\.\.\.0aa3/);
  assert.match(d, /rpc rpc-a\.example \+ rpc-b\.example/);
  assert.match(d, /block 77, 4s old/);
  const stale = source('amber', [{ level: 'amber', text: 'DATA AGE: 20m old: STALE DATA' }]);
  stale.conn.age = { level: 'amber', text: '20m 00s old: STALE DATA (older than 5m 00s); refresh before relying on it' };
  const b = badgeFor({ regAssess: REG, view: view(), bondId: 1n, source: stale });
  assert.equal(b.level, 'warn');
  assert.match(b.detail, /STALE DATA/);
  // a hostile host label is sanitised
  const hostile = source();
  hostile.hosts = ['evil‮.example'];
  assert.ok(!sourceLine(hostile).includes('‮'));
});

test('non-active states and missing bonds', () => {
  const S = source();
  assert.match(badgeFor({ regAssess: REG, view: view({ bond: { state: STATE.FALSIFIED } }), bondId: 3n, source: S }).text, /FALSIFIED/);
  assert.match(badgeFor({ regAssess: REG, view: view({ bond: { state: STATE.WITHDRAWN } }), bondId: 3n, source: S }).text, /withdrawn/);
  assert.match(badgeFor({ regAssess: REG, view: view({ bond: { state: STATE.NONE } }), bondId: 9n, source: S }).text, /not found/);
  assert.match(badgeFor({ regAssess: REG, view: { bond: null, errors: ['x'] }, bondId: 9n, source: S }).text, /unreadable/);
  const ub = badgeFor({ regAssess: REG, view: view({ bond: { state: STATE.UNBONDING, principalAssets: 5n * 10n ** 6n } }), bondId: 1n, source: S });
  assert.ok(ub.text.includes('UNBONDING'));
  assert.equal(ub.level, 'warn');
});

test('hostile symbol and unknown decimals never format', () => {
  const b = badgeFor({ regAssess: REG, view: view({ token: { asset: ASSET, decimals: null, symbol: null } }), bondId: 1n, source: source() });
  assert.ok(b.text.startsWith('1234567000000 raw units of 0xabab...abab bonded'), b.text);
  // a symbol that slipped through (should be impossible: registry.js filters) is still not printed for a non-allowed vault
  const b2 = badgeFor({ regAssess: REG, view: withFlags(['UNVETTED_VAULT'], { token: { asset: ASSET, decimals: 6, symbol: 'A‮B' } }), bondId: 1n, source: source() });
  assert.ok(!b2.text.includes('‮'));
  // a revert string with newlines in the unreadable-bond path is flattened
  const b3 = badgeFor({ regAssess: REG, view: { bond: null, errors: ['bad\nREAD‮ this'] }, bondId: 9n, source: source() });
  assert.ok(!/[\n‮]/.test(b3.text), JSON.stringify(b3.text));
});

test('badge link goes to the LOCAL client with a relative URL, never a hosted copy', () => {
  const l = localBondLink({ rpc: 'https://rpc-a.example', rpc2: 'https://rpc-b.example', registry: '0x5FbDB2315678afecb367f032d93F642f64180aa3', chainId: 31337n }, 4n);
  assert.match(l, /^index\.html\?/);
  assert.ok(!/^[a-z]+:|^\/\//i.test(l));
  assert.match(l, /#\/bond\/4$/);
  const params = new URLSearchParams(l.slice(l.indexOf('?') + 1, l.indexOf('#')));
  assert.equal(params.get('rpc2'), 'https://rpc-b.example');
  assert.equal(params.get('chain'), '31337');
  assert.ok(!localBondLink({ rpc: 'https://a.example', registry: '0x' + '1'.repeat(40), chainId: 1n }, 1n).includes('rpc2'));
});

test('a brand-new bond reads "<0.1 days unbroken", not a broken "<0"', () => {
  const b = badgeFor({ regAssess: REG, view: view({ metrics: { daysUnbrokenSeconds: 5000n, drawdownBps: null } }), bondId: 1n, source: source() });
  assert.match(b.text, /bonded · <0\.1 days unbroken · /);
  assert.match(badgeFor({ regAssess: REG, view: view({ metrics: { daysUnbrokenSeconds: 86400n * 12n + 40000n, drawdownBps: null } }), bondId: 1n, source: source() }).text, /· 12 days unbroken ·/);
});

/* ------------------------------------------------------------------ R7: no positive sentence next to a warning */

test('R7: "0 admin keys" is never printed next to TOKEN METADATA PROBLEM / VAULT VALUE UNKNOWN / DRAWDOWN (or any warn/bad flag)', () => {
  // registry, verifier AND vault all known: the sentence WAS printed here before
  const cases = [
    ['TOKEN_METADATA', /TOKEN METADATA PROBLEM/],
    ['VAULT_VIEW_FAILED', /VAULT VALUE UNKNOWN/],
    ['VAULT_DELEGATED', /VAULT CODE IS DELEGATED/],
    ['DRAWDOWN', /DRAWDOWN/],
    ['INSIDER_PROVABLE', /INSIDER-PROVABLE/],
    ['FLIP_CONTESTABLE', /FLIP-CONTESTABLE/],
    ['CLAIM_UNVALIDATED', /CLAIM NOT VALIDATED/],
  ];
  for (const [code, re] of cases) {
    const v = view({ assess: { flags: [{ code }], verifier: { known: true }, vault: { known: true } }, metrics: { daysUnbrokenSeconds: 86400n * 3n, drawdownBps: code === 'DRAWDOWN' ? 500n : null } });
    const b = badgeFor({ regAssess: REG, view: v, bondId: 1n, source: source() });
    assert.match(b.text, re, code);
    assert.ok(!b.text.includes('0 admin keys'), code + ': ' + b.text);
    assert.notEqual(b.level, 'ok', code);
  }
  // info flags (audit pending, challenged) are not warnings: the sentence stays
  const info = view({ assess: { flags: [{ code: 'VERIFIER_AUDIT_PENDING' }, { code: 'VAULT_AUDIT_PENDING' }, { code: 'CHALLENGED' }], verifier: { known: true }, vault: { known: true } } });
  const b = badgeFor({ regAssess: { known: true, flags: [{ code: 'REGISTRY_UNAUDITED' }] }, view: info, bondId: 1n, source: source() });
  assert.ok(b.text.includes(ZERO_ADMIN), b.text);
  assert.match(b.text, /CHALLENGED/);
  assert.equal(b.level, 'ok');
});

test('R7: the sentence also needs a green connection (single source / link RPCs / stale data never get it)', () => {
  for (const s of [source('amber', [{ level: 'amber', text: 'SINGLE SOURCE: only one RPC endpoint' }]), source('red', [{ level: 'red', text: 'x' }]), undefined]) {
    const b = badgeFor({ regAssess: REG, view: view(), bondId: 1n, source: s });
    assert.ok(!b.text.includes('0 admin keys'), b.text);
    assert.notEqual(b.level, 'ok');
  }
});

/* ------------------------------------------------------------------ R2: one severity table for the client and the badge */

test('R2: CLAIM_TARGET_CHANGED / CLAIM_UNDECODED / CLAIM_UNVALIDATED are no longer invisible to the badge', () => {
  const t = badgeFor({ regAssess: REG, view: withFlags(['CLAIM_TARGET_CHANGED']), bondId: 10n, source: source() });
  assert.equal(t.level, 'bad');
  assert.match(t.text, /CLAIM TARGET CHANGED \(bond can no longer be falsified\)/);
  const d = badgeFor({ regAssess: REG, view: withFlags(['CLAIM_UNDECODED']), bondId: 10n, source: source() });
  assert.equal(d.level, 'warn');
  assert.match(d.text, /CLAIM NOT DECODED/);
  const u = badgeFor({ regAssess: REG, view: withFlags(['CLAIM_UNVALIDATED']), bondId: 10n, source: source() });
  assert.equal(u.level, 'warn');
  assert.match(u.text, /CLAIM NOT VALIDATED/);
  for (const b of [t, d, u]) assert.ok(!b.text.includes('0 admin keys'), b.text);
});

const REGISTRY_CODES = new Set(['UNKNOWN_REGISTRY', 'NO_REGISTRY_CODE', 'CODE_UNAVAILABLE', 'REGISTRY_UNAUDITED']);
const BADGE_LEVEL = { red: 'bad', amber: 'warn', info: 'ok' };

test('R2: EVERY flag in the assess module is reflected by the badge, at the severity the full client gives it', () => {
  const codes = Object.keys(FLAGS);
  assert.ok(codes.length >= 20, 'the table is not empty: ' + codes.length);
  for (const code of codes) {
    const meta = FLAGS[code];
    assert.ok(['red', 'amber', 'info'].includes(meta.level), code);
    if (meta.badge === null) assert.equal(meta.level, 'info', code + ': only an info flag may be silent in the badge');
    else assert.ok(typeof meta.badge === 'string' && meta.badge.length > 3, code);
    // with the flag carrying its own level (as assessBond / assessRegistry produce it), and with only a code (table default)
    for (const f of [{ code, level: meta.level, text: 'x' }, { code, text: 'x' }]) {
      const reg = REGISTRY_CODES.has(code);
      const regAssess = reg ? { known: code === 'REGISTRY_UNAUDITED', flags: [f] } : { known: true, flags: [] };
      const v = reg ? view() : view({ assess: { flags: [f], verifier: { known: true }, vault: { known: true } } });
      const b = badgeFor({ regAssess, view: v, bondId: 1n, source: source() });
      const label = code + (f.level ? ' (flag level)' : ' (table level)');
      assert.equal(b.level, BADGE_LEVEL[meta.level], label + ': ' + b.text);
      if (meta.badge) assert.ok(b.text.includes(meta.badge), label + ' must be written into the badge text: ' + b.text);
      if (meta.level !== 'info') {
        assert.notEqual(b.text, badgeFor({ regAssess: REG, view: view(), bondId: 1n, source: source() }).text, label + ' changed nothing');
        assert.ok(!b.text.includes('0 admin keys'), label + ': ' + b.text);
      }
    }
  }
});

test('R2: a flag code the table does not know is never invisible, and the severity follows the flag', () => {
  const b = badgeFor({ regAssess: REG, view: view({ assess: { flags: [{ code: 'BRAND_NEW', level: 'red' }], verifier: { known: true }, vault: { known: true } } }), bondId: 1n, source: source() });
  assert.equal(b.level, 'bad');
  assert.match(b.text, /UNRECOGNISED FLAG BRAND_NEW/);
  const w = badgeFor({ regAssess: REG, view: view({ assess: { flags: [{ code: 'ANOTHER' }], verifier: { known: true }, vault: { known: true } } }), bondId: 1n, source: source() });
  assert.equal(w.level, 'warn');
  const proto = badgeFor({ regAssess: REG, view: view({ assess: { flags: [{ code: 'constructor' }], verifier: { known: true }, vault: { known: true } } }), bondId: 1n, source: source() });
  assert.match(proto.text, /UNRECOGNISED FLAG constructor/, 'Object.prototype names are not table entries');
});

test('R2: the table is complete: every flag assess.js can raise is in it and every table entry is raised somewhere', () => {
  const src = readFileSync(new URL('../js/assess.js', import.meta.url), 'utf8');
  const raised = new Set([...src.matchAll(/\bflag\('([A-Z_]+)'/g)].map((m) => m[1]));
  assert.deepEqual([...raised].filter((c) => !FLAGS[c]), [], 'raised but not in the table');
  assert.deepEqual(Object.keys(FLAGS).filter((c) => !raised.has(c)), [], 'in the table but never raised');
  assert.ok(!/\bcode: '[A-Z_]+'/.test(src), 'flags are built only through flag(), which checks the table; no hand-written { code: ... } literals');
});

test('R2: flags produced by the REAL assessBond (claim target changed, undecoded, unvalidated) drive the badge', () => {
  const H = '0x' + '77'.repeat(32);
  const V = '0x' + 'bb'.repeat(20);
  const tiers = parseTiers({
    version: 1, registries: [], vaults: [{ name: 'V', chainId: 31337, address: V, source: 's', audited: false }],
    verifiers: [{ name: 'Inv', codehash: H, source: 's', audited: false, claimKind: 'onChainInvariant' }],
  });
  const bond = { state: STATE.ACTIVE, verifierCodehash: H, vault: V, principalAssets: 5n * 10n ** 6n };
  const base = { bond, verifierCode: { hash: H, size: 9 }, vaultCode: { hash: '0x' + '88'.repeat(32), size: 9 }, metrics: { liveKnown: true, drawdownBps: null, daysUnbrokenSeconds: 86400n }, token: { asset: ASSET, decimals: 6, symbol: 'USDC' } };
  const run = (claim) => {
    const v = { ...base, claim };
    v.assess = assessBond(tiers, 31337n, v);
    return { v, b: badgeFor({ regAssess: REG, view: v, bondId: 10n, source: source() }) };
  };
  const changed = run({ kind: 'onChainInvariant', validated: true, validateError: null, decoded: { ok: true, rows: [] }, targetCodeMatches: false });
  assert.ok(changed.v.assess.flags.some((f) => f.code === 'CLAIM_TARGET_CHANGED' && f.level === 'red'));
  assert.equal(changed.b.level, 'bad');
  assert.match(changed.b.text, /CLAIM TARGET CHANGED/);
  const undecoded = run({ kind: 'onChainInvariant', validated: true, validateError: null, decoded: { ok: false, error: 'short' }, targetCodeMatches: null });
  assert.equal(undecoded.b.level, 'warn');
  assert.match(undecoded.b.text, /CLAIM NOT DECODED/);
  const unvalidated = run({ kind: 'onChainInvariant', validated: null, validateError: 'rate limited', decoded: { ok: true, rows: [] }, targetCodeMatches: true });
  assert.equal(unvalidated.b.level, 'warn');
  assert.match(unvalidated.b.text, /CLAIM NOT VALIDATED/);
  // no flag the real assessor raises is weaker in the badge than in the client
  for (const { v, b } of [changed, undecoded, unvalidated]) {
    const worst = v.assess.flags.reduce((w, f) => (f.level === 'red' ? 'bad' : f.level === 'amber' && w !== 'bad' ? 'warn' : w), 'ok');
    assert.equal(b.level, worst);
  }
});

test('R2: a drawdown of 10% or more is bad, below that warn (the flag carries the dynamic level)', () => {
  const mk = (level, bps) => badgeFor({ regAssess: REG, view: view({ assess: { flags: [{ code: 'DRAWDOWN', level }], verifier: { known: true }, vault: { known: true } }, metrics: { daysUnbrokenSeconds: 86400n, drawdownBps: bps } }), bondId: 1n, source: source() });
  assert.equal(mk('red', 1500n).level, 'bad');
  assert.equal(mk('amber', 500n).level, 'warn');
});

test('R2/R3: registry flags: code unavailable is amber "retry", no code at the registry and unknown registries are red', () => {
  const unavailable = badgeFor({ regAssess: { known: false, flags: [{ code: 'CODE_UNAVAILABLE', level: 'amber' }] }, view: view(), bondId: 1n, source: source('amber', []) });
  assert.equal(unavailable.level, 'warn');
  assert.match(unavailable.text, /REGISTRY CODE UNAVAILABLE, retry/);
  assert.doesNotMatch(unavailable.text, /unverified registry/);
  const none = badgeFor({ regAssess: { known: false, flags: [{ code: 'NO_REGISTRY_CODE', level: 'red' }] }, view: view(), bondId: 1n, source: source() });
  assert.equal(none.level, 'bad');
  assert.match(none.text, /NO CODE AT REGISTRY/);
});

/* ------------------------------------------------------------------ R1: RPCs from the link */

// A COMPLETE fabricated node (symbol() included): a node that answers symbol() with a response that has no result is a
// failed read, and a failed read on either endpoint is "could not cross-check" (amber), never an "agreement".
const fakeReader = (url) => new RegistryReader(fakeNode({ decimals: '0x' + (6).toString(16).padStart(64, '0'), symbol: strWord('mUSD'), url }), FAKE_REG);

test('R1: a badge driven by RPCs from the link is at most amber "RPC from link"; saved RPCs get the positive badge', async () => {
  // the attack link: two attacker hosts return identical fabricated data for a pinned registry
  const sources = new Sources([fakeReader('https://attacker-a.example'), fakeReader('https://attacker-b.example')]);
  const info = await sources.connect();
  assert.equal(info.agreement.level, 'ok');
  const now = 100n + 86400n * 3n + 4n;
  const conn = (rpcClass) => assessConnection({ info, settings: { chainId: 31337n, rpc2: 'https://attacker-b.example' }, regAssess: { known: true }, rpcClass, nowSeconds: now });
  const mkSource = (c) => ({ conn: c, hosts: ['attacker-a.example', 'attacker-b.example'], chainId: 31337n, registry: FAKE_REG, block: info.block.number });
  const link = conn([{ url: 'a', restricted: false, listed: false, saved: false }, { url: 'b', restricted: false, listed: false, saved: false }]);
  assert.equal(link.reasons[0].text, RPC_FROM_LINK_TEXT);
  const fromLink = badgeFor({ regAssess: REG, view: view(), bondId: 1n, source: mkSource(link) });
  assert.equal(fromLink.level, 'warn', 'never green');
  assert.match(fromLink.text, /RPC from link/);
  assert.match(fromLink.detail, /rpc from link, not verified by you/);
  assert.ok(!fromLink.text.includes('0 admin keys'), fromLink.text);
  // the same data from endpoints the viewer saved (or tiers.json lists): the full positive badge
  const saved = badgeFor({ regAssess: REG, view: view(), bondId: 1n, source: mkSource(conn([{ url: 'a', restricted: false, listed: false, saved: true }, { url: 'b', restricted: true, listed: true, saved: false }])) });
  assert.equal(saved.level, 'ok');
  assert.ok(saved.text.endsWith(ZERO_ADMIN), saved.text);
  assert.doesNotMatch(saved.text + saved.detail, /from link/);
  // even a withdrawn / unreadable bond keeps the amber cap from the link
  for (const st of [STATE.WITHDRAWN, STATE.FALSIFIED, STATE.NONE]) {
    const o = badgeFor({ regAssess: REG, view: view({ bond: { state: st } }), bondId: 1n, source: mkSource(link) });
    assert.match(o.text, /RPC from link$/, o.text);
    assert.notEqual(o.level, 'ok');
  }
  assert.equal(badgeFor({ regAssess: REG, view: view({ bond: { state: STATE.WITHDRAWN } }), bondId: 1n, source: mkSource(link) }).level, 'warn');
  assert.match(badgeFor({ regAssess: REG, view: { bond: null, errors: ['x'] }, bondId: 1n, source: mkSource(link) }).text, /unreadable: x · RPC from link$/);
});

/* ------------------------------------------------------------------ leftover b: the badge loads bonds WITH the claim checks */

import { loadBadgeView } from '../js/badge.js';
import { claimLoadOpts, claimKindForCodehash } from '../js/tiers.js';
import { hashCode } from '../js/registry.js';
import { VERIFIER as FAKE_VERIFIER, VAULT as FAKE_VAULT } from './helpers/fake-node.js';

const FAKE_VERIFIER_HASH = hashCode('0x60016000').hash; // what the fake node returns for any non-registry address
const claimTiers = (kind) => parseTiers({
  version: 1, registries: [],
  vaults: [{ name: 'V', chainId: 31337, address: FAKE_VAULT, source: 's', audited: false }],
  verifiers: [{ name: 'Fake canary verifier', codehash: FAKE_VERIFIER_HASH, source: 's', audited: false, ...(kind ? { claimKind: kind } : {}) }],
});
const claimSources = (validate) => new Sources([
  new RegistryReader(fakeNode({ decimals: '0x' + (6).toString(16).padStart(64, '0'), symbol: strWord('mUSD'), url: 'https://rpc-a.example', validate, bondOverrides: { verifierCodehash: FAKE_VERIFIER_HASH, principalAssets: 900_000n } }), FAKE_REG),
  new RegistryReader(fakeNode({ decimals: '0x' + (6).toString(16).padStart(64, '0'), symbol: strWord('mUSD'), url: 'https://rpc-b.example', validate, bondOverrides: { verifierCodehash: FAKE_VERIFIER_HASH, principalAssets: 900_000n } }), FAKE_REG),
]);
const connected = async (validate) => {
  const s = claimSources(validate);
  await s.connect();
  return s;
};
const goodSource = { conn: { level: 'green', reasons: [], age: { level: 'ok', text: '1s old' } }, hosts: ['a', 'b'], chainId: 31337n, registry: FAKE_REG, block: 5n };

test('leftover b: claimLoadOpts gives the claim kind of the hardcoded Phase-1 table first, tiers.json second, else null (one place builds the options)', async () => {
  const { PHASE1_BY_CODEHASH } = await import('../js/phase1.js');
  const [h, rec] = Object.entries(PHASE1_BY_CODEHASH)[0];
  assert.equal(claimLoadOpts(claimTiers(null)).claimKindOf(h), rec.claimKind, 'a Phase-1 verifier: hardcoded kind even when tiers.json lists nothing about it');
  assert.equal(claimLoadOpts(claimTiers('canary')).claimKindOf(FAKE_VERIFIER_HASH), 'canary');
  assert.equal(claimLoadOpts(claimTiers(null)).claimKindOf(FAKE_VERIFIER_HASH), null);
  assert.equal(claimKindForCodehash(claimTiers('canary'), FAKE_VERIFIER_HASH), 'canary');
});

test('leftover b: loadBadgeView passes claimKindOf to loadBonds: a rejected claim reaches the badge as CLAIM PARAMS REJECTED (red)', async () => {
  const tiers = claimTiers('canary');
  const sources = await connected('false'); // the verifier's own validateClaim says "malformed"
  assert.equal(sources.agreement.level, 'ok');
  const view = await loadBadgeView(sources, tiers, 31337n, 1n);
  assert.ok(view.claim, 'the bond carries a claim check (without claimKindOf there is none)');
  assert.equal(view.claim.kind, 'canary');
  assert.equal(view.claim.validated, false);
  assert.ok(view.assess.flags.some((f) => f.code === 'CLAIM_INVALID' && f.level === 'red'));
  const b = badgeFor({ regAssess: { known: true }, view, bondId: 1n, source: goodSource });
  assert.equal(b.level, 'bad');
  assert.match(b.text, /CLAIM PARAMS REJECTED/);
  assert.ok(!b.text.includes(ZERO_ADMIN), b.text);
});

test('leftover b: ... an unreadable validateClaim is CLAIM NOT VALIDATED (amber) and a valid claim adds no claim flag', async () => {
  const tiers = claimTiers('canary');
  const bad = await loadBadgeView(await connected('error'), tiers, 31337n, 1n);
  assert.equal(bad.claim.validated, null);
  const b = badgeFor({ regAssess: { known: true }, view: bad, bondId: 1n, source: goodSource });
  assert.match(b.text, /CLAIM NOT VALIDATED/);
  assert.notEqual(b.level, 'ok');
  const good = await loadBadgeView(await connected('true'), tiers, 31337n, 1n);
  assert.equal(good.claim.validated, true);
  assert.ok(!good.assess.flags.some((f) => /^CLAIM_/.test(f.code)));
});

test('leftover b: a verifier with no claim kind anywhere gets no claim check (nothing to decode); the badge source passes claimLoadOpts', async () => {
  const none = await loadBadgeView(await connected('false'), claimTiers(null), 31337n, 1n);
  assert.equal(none.claim, undefined);
  const src = readFileSync(new URL('../js/badge.js', import.meta.url), 'utf8');
  assert.match(src, /sources\.loadBonds\(\[bondId\], claimLoadOpts\(tiers\)\)/);
  assert.match(src, /await loadBadgeView\(sources, tiers, info\.chainId, bondId\)/, 'run() goes through loadBadgeView, not a private loadBonds call');
  const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(app, /return claimLoadOpts\(state\.tiers\)/);
});

test('L4: badge.js captures tiers load error, sets tiersProblem, and surfaces sanitized error in sourceLine', () => {
  const s = { ...source('amber', [{ level: 'amber', code: 'TIERS_PROBLEM', text: 'trust list problem' }]), tiersError: 'Could not load tiers.json (HTTP 404)\nFAKE\u202e' };
  const line = sourceLine(s);
  assert.match(line, /Could not load tiers\.json \(HTTP 404\)/);
  assert.ok(!line.includes('\n') && !line.includes('\u202e'), line);
  const src = readFileSync(new URL('../js/badge.js', import.meta.url), 'utf8');
  assert.match(src, /const \{ tiers, error: tiersError \} = await loadTiers\('tiers\.json'\)/);
  assert.match(src, /tiersProblem: !!tiersError \|\| tiers\.warnings\.length > 0/);
});

test('loadBadgeView passes the registry: a claim naming another registry reaches the badge as CLAIM NAMES ANOTHER REGISTRY (amber)', async () => {
  const { decodeClaim } = await import('../js/claims.js');
  const loaded = await (await connected('true')).loadBonds([1n], claimLoadOpts(claimTiers('canary')));
  const word = (b) => '00'.repeat(12) + b.repeat(20);
  loaded[0].claim = { kind: 'registrySolvency', validated: true, validateError: null, decoded: decodeClaim('registrySolvency', '0x' + word('11') + word('22')), targetCodeMatches: null };
  const sources = { loadBonds: async () => loaded, registry: FAKE_REG, registryCode: null };
  const v = await loadBadgeView(sources, claimTiers('canary'), 31337n, 1n);
  const b = badgeFor({ regAssess: { known: true }, view: v, bondId: 1n, source: goodSource });
  assert.match(b.text, /CLAIM NAMES ANOTHER REGISTRY/);
  assert.equal(b.level, 'warn');
});

test('CLAIM_UNDECODED covers a refused claim too: its badge does not say only "not decoded"', () => {
  assert.match(badgeFor({ regAssess: REG, view: withFlags(['CLAIM_UNDECODED']), bondId: 10n, source: source() }).text, /CLAIM NOT DECODED OR REFUSED/);
});
