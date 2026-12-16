// badge.test.js - badge text rules: "0 admin keys" only for a known registry; unknown verifier is called out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { badgeFor } from '../js/badge.js';
import { STATE } from '../js/metrics.js';

const view = (o = {}) => ({
  bond: { state: STATE.ACTIVE, principalAssets: 1_234_567n * 10n ** 6n },
  token: { decimals: 6, symbol: 'USDC' },
  metrics: { daysUnbrokenSeconds: 86400n * 342n + 5000n, drawdownBps: null },
  assess: { flags: [] },
  ...o,
});

test('known registry: full badge with "0 admin keys"', () => {
  const b = badgeFor({ regAssess: { known: true }, view: view(), bondId: 1n });
  assert.equal(b.text, '1.2M USDC bonded · 342 days unbroken · 0 admin keys');
  assert.equal(b.level, 'ok');
});

test('unknown registry: never claims 0 admin keys', () => {
  const b = badgeFor({ regAssess: { known: false }, view: view(), bondId: 1n });
  assert.ok(!b.text.includes('0 admin keys'));
  assert.ok(b.text.includes('unverified registry'));
  assert.equal(b.level, 'bad');
});

test('unaudited verifier and drawdown are surfaced', () => {
  const v = view({ assess: { flags: [{ code: 'UNAUDITED_VERIFIER' }, { code: 'DRAWDOWN' }] } });
  const b = badgeFor({ regAssess: { known: true }, view: v, bondId: 1n });
  assert.ok(b.text.includes('UNAUDITED VERIFIER'));
  assert.ok(b.text.includes('DRAWDOWN'));
  assert.equal(b.level, 'bad');
});

test('non-active states and missing bonds', () => {
  assert.match(badgeFor({ regAssess: { known: true }, view: view({ bond: { state: STATE.FALSIFIED } }), bondId: 3n }).text, /FALSIFIED/);
  assert.match(badgeFor({ regAssess: { known: true }, view: view({ bond: { state: STATE.WITHDRAWN } }), bondId: 3n }).text, /withdrawn/);
  assert.match(badgeFor({ regAssess: { known: true }, view: view({ bond: { state: STATE.NONE } }), bondId: 9n }).text, /not found/);
  assert.match(badgeFor({ regAssess: { known: true }, view: { bond: null, errors: ['x'] }, bondId: 9n }).text, /unreadable/);
  const ub = badgeFor({ regAssess: { known: true }, view: view({ bond: { state: STATE.UNBONDING, principalAssets: 5n * 10n ** 6n } }), bondId: 1n });
  assert.ok(ub.text.includes('UNBONDING'));
  assert.equal(ub.level, 'warn');
});

test('hostile symbol is sanitised; unknown decimals do not format', () => {
  const b = badgeFor({ regAssess: { known: true }, view: view({ token: { decimals: null, symbol: 'A‮B' } }), bondId: 1n });
  assert.ok(b.text.startsWith('? units bonded'));
  const b2 = badgeFor({ regAssess: { known: true }, view: view({ token: { decimals: 6, symbol: 'A‮B' } }), bondId: 1n });
  assert.ok(!b2.text.includes('‮'));
});
