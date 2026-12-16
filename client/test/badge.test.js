// badge.test.js - the badge is a claim on someone else's page, so it must never over-claim (finding 1) and must say
// where its data came from (finding 4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { badgeFor, localBondLink, sourceLine } from '../js/badge.js';
import { STATE } from '../js/metrics.js';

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
