// status.test.js - the connection status panel is re-evaluated as time passes (review 2 DCO-2), and a registry whose
// bondCount() could not be read is told apart from one that is not a registry (leftover d).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RECHECK_MS, nowSecondsOf, verdictSignature, installReevaluation, registryReadFlags } from '../js/status.js';
import { Sources, assessConnection, STALE_SECONDS } from '../js/sources.js';
import { RegistryReader } from '../js/registry.js';
import { assessRegistry } from '../js/assess.js';
import { parseTiers } from '../js/tiers.js';
import { fakeNode, word, strWord, REG } from './helpers/fake-node.js';

const reader = (opts = {}) => new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD'), ...opts }), REG);
const CHAIN_NOW = 100n + 86400n * 3n; // the fake chain's block time
const SAVED2 = [{ url: 'a', restricted: false, listed: false, saved: true }, { url: 'b', restricted: false, listed: false, saved: true }];

/* ------------------------------------------------------------------ DCO-2: the verdict is a function of the clock */

test('DCO-2: the SAME connection result is GREEN/FRESH now and AMBER/STALE two hours later (only the clock moved)', async () => {
  const s = new Sources([reader({ url: 'https://rpc-a.example' }), reader({ url: 'https://rpc-b.example' })]);
  const info = await s.connect();
  const verdictAt = (nowMs) => assessConnection({ info, settings: { chainId: 31337n, rpc2: 'https://rpc-b.example' }, regAssess: { known: true }, rpcClass: SAVED2, nowSeconds: nowSecondsOf(nowMs) });
  const t0 = Number(CHAIN_NOW + 3n) * 1000; // 3 s after the block
  const fresh = verdictAt(t0);
  assert.equal(fresh.level, 'green');
  assert.equal(fresh.age.level, 'ok');
  // a minute and four minutes later: still within the five-minute freshness window
  assert.equal(verdictAt(t0 + 60_000).level, 'green');
  assert.equal(verdictAt(t0 + 4 * 60_000).level, 'green');
  // six minutes later and two hours later: STALE, amber, and the headline says so
  for (const later of [6 * 60_000, 2 * 3600_000]) {
    const v = verdictAt(t0 + later);
    assert.equal(v.level, 'amber', `+${later / 1000}s`);
    assert.equal(v.age.level, 'amber');
    assert.match(v.age.text, /STALE DATA/);
    assert.ok(v.reasons.some((r) => r.code === 'DATA_AGE'));
    assert.match(v.headline, /^DATA AGE: .*STALE DATA/);
  }
  // the freshness threshold is exactly STALE_SECONDS (strictly greater than)
  assert.equal(verdictAt(Number(CHAIN_NOW + STALE_SECONDS) * 1000).level, 'green');
  assert.equal(verdictAt(Number(CHAIN_NOW + STALE_SECONDS + 1n) * 1000).level, 'amber');
});

test('DCO-2: nowSecondsOf floors milliseconds to whole seconds (BigInt)', () => {
  assert.equal(nowSecondsOf(0), 0n);
  assert.equal(nowSecondsOf(1999), 1n);
  assert.equal(nowSecondsOf(2000), 2n);
  assert.equal(typeof nowSecondsOf(5), 'bigint');
});

test('DCO-2: the verdict signature changes when what is SHOWN changes, not when only the running age figure does', () => {
  const v = (level, ageLevel, reasons, ageText) => ({ level, age: { level: ageLevel, text: ageText }, reasons });
  const fresh = v('green', 'ok', [], '3s old');
  const fresh2 = v('green', 'ok', [], '4m 10s old');
  assert.equal(verdictSignature(fresh), verdictSignature(fresh2), 'age ticking inside the fresh window: no redraw');
  const stale = v('amber', 'amber', [{ level: 'amber', code: 'DATA_AGE', text: 'DATA AGE: 5m 03s old: STALE DATA' }], '5m 03s old: STALE DATA');
  assert.notEqual(verdictSignature(fresh), verdictSignature(stale), 'turning stale redraws');
  const staleLater = v('amber', 'amber', [{ level: 'amber', code: 'DATA_AGE', text: 'DATA AGE: 2h 00m old: STALE DATA' }], '2h old: STALE DATA');
  assert.equal(verdictSignature(stale), verdictSignature(staleLater), 'text of the age reason is not part of the signature');
  const red = v('red', 'amber', [{ level: 'red', code: 'SOURCES_DISAGREE', text: 'x' }], 'x');
  assert.notEqual(verdictSignature(stale), verdictSignature(red));
  assert.notEqual(verdictSignature(v('amber', 'ok', [{ level: 'amber', code: 'SINGLE_SOURCE', text: 'a' }], '1s')), verdictSignature(v('amber', 'ok', [{ level: 'amber', code: 'PARTIAL_CHECK', text: 'a' }], '1s')));
});

function fakeTimers() {
  const t = { fns: [], cleared: [], intervals: [] };
  t.setInterval = (fn, ms) => {
    t.fns.push(fn);
    t.intervals.push(ms);
    return t.fns.length;
  };
  t.clearInterval = (id) => t.cleared.push(id);
  return t;
}
function fakeDoc(hidden = false) {
  const d = { hidden, handlers: {} };
  d.addEventListener = (ev, fn) => (d.handlers[ev] = fn);
  d.removeEventListener = (ev, fn) => {
    if (d.handlers[ev] === fn) delete d.handlers[ev];
  };
  return d;
}

test('DCO-2: installReevaluation re-evaluates on a 15 s interval and when the tab becomes visible again, and can be disposed', () => {
  assert.equal(RECHECK_MS, 15000);
  const timers = fakeTimers();
  const doc = fakeDoc(false);
  let n = 0;
  const dispose = installReevaluation({ reevaluate: () => n++, timers, doc });
  assert.deepEqual(timers.intervals, [15000], 'setInterval(15 s)');
  timers.fns[0]();
  assert.equal(n, 1, 'the interval re-evaluates');
  assert.equal(typeof doc.handlers.visibilitychange, 'function');
  doc.hidden = true;
  doc.handlers.visibilitychange();
  assert.equal(n, 1, 'hidden tab: nothing to do');
  doc.hidden = false;
  doc.handlers.visibilitychange();
  assert.equal(n, 2, 'visible again: re-evaluate immediately');
  dispose();
  assert.deepEqual(timers.cleared, [1]);
  assert.equal(doc.handlers.visibilitychange, undefined);
});

test('DCO-2: app.js wires it: interval + visibilitychange, a re-evaluation at the start of every renderRoute, and renderStatus reads Date.now()', () => {
  const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(app, /installReevaluation\(\{ reevaluate: reevaluateStatus \}\)/);
  const route = app.slice(app.indexOf('async function renderRoute()'));
  const head = route.slice(0, route.indexOf('const route = parseRoute()'));
  assert.match(head, /renderStatus\(\)/, 'renderRoute re-evaluates the status before anything else');
  assert.ok(head.indexOf('renderStatus()') < head.indexOf('if (!state.sources || blocked())'));
  assert.match(app, /nowSeconds: nowSecondsOf\(Date\.now\(\)\)/);
  // the data a route reads stays the block pinned at connect: re-evaluating never re-pins (no connect() in the re-check path)
  const re = app.slice(app.indexOf('function reevaluateStatus()'), app.indexOf('function kv('));
  assert.ok(!/connect\(|startConnect/.test(re), re);
});

/* ------------------------------------------------------------------ leftover d: bondCount() transient vs not a registry */

test('leftover d: a transient bondCount() failure is AMBER "retry", never the red "not a registry"', async () => {
  const tiers = parseTiers({ version: 1, registries: [], verifiers: [], vaults: [] });
  const info = await new Sources([reader({ url: 'https://rpc-a.example', failCalls: ['bondCount'] })]).connect();
  assert.equal(info.bondCount, null);
  assert.deepEqual(info.unreadable, ['bondCount']);
  const regAssess = assessRegistry(tiers, { chainId: 31337n, address: REG, code: info.registryCode });
  const flags = registryReadFlags(info, regAssess);
  assert.equal(flags.length, 1);
  assert.equal(flags[0].level, 'amber');
  assert.equal(flags[0].code, 'BOND_COUNT_UNAVAILABLE');
  assert.match(flags[0].text, /could not be read/);
  assert.match(flags[0].text, /retry/);
  assert.match(flags[0].text, /says nothing about the address/);
  assert.ok(!flags.some((f) => f.level === 'red' || f.code === 'NOT_A_REGISTRY'));
});

test('leftover d: a REVERT or an undecodable reply of bondCount() is an ANSWER: red "not a registry"', async () => {
  const tiers = parseTiers({ version: 1, registries: [], verifiers: [], vaults: [] });
  const revert = await new Sources([reader({ url: 'https://rpc-a.example', revertCalls: ['bondCount'] })]).connect();
  assert.equal(revert.bondCount, null);
  assert.deepEqual(revert.unreadable, []);
  const f1 = registryReadFlags(revert, assessRegistry(tiers, { chainId: 31337n, address: REG, code: revert.registryCode }));
  assert.deepEqual(f1.map((f) => [f.level, f.code]), [['red', 'NOT_A_REGISTRY']]);
  // a reply that is not a uint256 (the address is some other contract): decoding fails, which is not transient either
  const bad = { bondCount: null, bondCountError: 'malformed return data (LENGTH)', unreadable: [] };
  assert.deepEqual(registryReadFlags(bad, { flags: [] }).map((f) => f.code), ['NOT_A_REGISTRY']);
});

test('leftover d: nothing is added when the count was read, or when a code-level flag already explains the failure', () => {
  assert.deepEqual(registryReadFlags({ bondCount: 3n, unreadable: [] }, { flags: [] }), []);
  assert.deepEqual(registryReadFlags({ bondCount: 0n, unreadable: [] }, { flags: [] }), [], 'zero bonds is a perfectly good registry');
  for (const code of ['NO_REGISTRY_CODE', 'CODE_UNAVAILABLE']) {
    assert.deepEqual(registryReadFlags({ bondCount: null, unreadable: [] }, { flags: [{ code }] }), [], code);
    assert.deepEqual(registryReadFlags({ bondCount: null, unreadable: ['bondCount'] }, { flags: [{ code }] }), [], code);
  }
});

test('leftover d: app.js uses it, and the bond-list banner for an unreadable count is amber when transient', () => {
  const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(app, /registryReadFlags\(info, regAssess\)/);
  assert.ok(!/'NOT_A_REGISTRY'/.test(app), 'the red code is raised only by status.js, for an answer');
  assert.match(app, /transient \? 'banner-amber' : 'banner-red'/);
});
