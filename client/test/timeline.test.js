// timeline.test.js - focused functional tests of the bond lifecycle / challenge-window timeline: timeline.js (pure phase
// derivation, exact BigInt, the unbondReadyAt `commitChallenge <` vs `settle <=` boundary) and views-timeline.js (the
// rendered ordered list, wired into the bond detail). Contract timing reference: src/PopperRegistry.sol (read-only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STATE, computeMetrics } from '../js/metrics.js';
import { formatTimestamp } from '../js/format.js';
import { deriveTimeline, STEP_STATUS } from '../js/timeline.js';
import { renderTimeline, appendTimeline } from '../js/views-timeline.js';
import { renderDetail, decorate } from '../js/views.js';
import { RegistryReader, hashCode } from '../js/registry.js';
import { parseTiers } from '../js/tiers.js';
import { fakeNode, word, strWord, REG, VAULT } from './helpers/fake-node.js';
import { withFakeDom, textOf, findAll, walk } from './helpers/fake-dom.js';

const DAY = 86400n;
const REVEAL = DAY; // REVEAL_WINDOW (24 h)
const MATURITY = 600n; // COMMIT_MATURITY (10 min)
const OPTS = { revealWindow: REVEAL, commitMaturity: MATURITY };

const mk = (o = {}) => ({
  claimant: '0x' + '01'.repeat(20), state: STATE.ACTIVE, createdAt: 1000n, unbondReadyAt: 0n, unbondingPeriod: 14n * DAY, holdUntil: 0n,
  challengeDeadline: 0n, closedAt: 0n, principalAssets: 1_000_000n, ...o,
});
const unbonding = (o = {}) => mk({ state: STATE.UNBONDING, unbondReadyAt: 1_000_000n, unbondingPeriod: 14n * DAY, ...o });
const byKey = (tl) => Object.fromEntries(tl.steps.map((s) => [s.key, s]));
const statuses = (tl) => tl.steps.map((s) => s.status);
const KEYS = ['created', 'unbond-initiated', 'timelock', 'challenge', 'settle-ready', 'final'];

test('ACTIVE bond: six ordered phases, created is active, the rest are pending, exact days-unbroken countdown', () => {
  const tl = deriveTimeline(mk(), 1000n + 3n * DAY + 90n, OPTS);
  assert.deepEqual(tl.steps.map((s) => s.key), KEYS);
  assert.deepEqual(statuses(tl), ['active', 'pending', 'pending', 'pending', 'pending', 'pending']);
  const s = byKey(tl);
  assert.equal(s.created.timestamp, 1000n);
  assert.equal(s.created.time, formatTimestamp(1000n));
  assert.equal(s.created.countdown, 'live for 3d 00h 01m');
  assert.equal(tl.state, 'ACTIVE');
  assert.equal(tl.settleFrom, null);
  assert.equal(tl.settleReady, false);
  assert.equal(tl.challenged, false);
  assert.ok(Object.values(STEP_STATUS).includes(s.final.status));
});

test('UNBONDING before the timelock: initiated done (start = unbondReadyAt - period), timelock active with exact countdown', () => {
  const T = 5_000_000n;
  const bond = mk({ state: STATE.UNBONDING, unbondReadyAt: T, unbondingPeriod: 14n * DAY });
  const now = T - 2n * 3600n - 5n * 60n;
  const tl = deriveTimeline(bond, now, OPTS);
  const s = byKey(tl);
  assert.deepEqual(statuses(tl), ['done', 'done', 'active', 'pending', 'pending', 'pending']);
  assert.equal(s['unbond-initiated'].timestamp, T - 14n * DAY);
  assert.equal(s.timelock.timestamp, T);
  assert.equal(s.timelock.countdown, 'ends in 2h 05m');
  assert.equal(s['settle-ready'].timestamp, T + 1n);
  assert.equal(s['settle-ready'].countdown, 'callable in 2h 05m');
  assert.equal(tl.commitExtendsHold, true);
  assert.equal(tl.boundarySecond, false);
  assert.match(s.challenge.notes.join(' '), /new commit now extends the hold/);
});

test('boundary at unbondReadyAt: settle() reverts at now == T, opens at T+1; commitChallenge extends the hold only for now < T', () => {
  const T = 1_000_000n;
  const bond = unbonding({ unbondReadyAt: T, unbondingPeriod: 10n * DAY });
  for (const dt of [-3n, -2n, -1n, 0n, 1n, 2n, 3n]) {
    const now = T + dt;
    const tl = deriveTimeline(bond, now, OPTS);
    const s = byKey(tl);
    // exactly the contract predicates: settle reverts iff now <= unbondReadyAt || now <= holdUntil; commit extends iff now < unbondReadyAt
    const settleCallable = !(now <= T || now <= bond.holdUntil);
    assert.equal(tl.settleReady, settleCallable, `settleReady @${dt}`);
    assert.equal(tl.settleReady, computeMetrics(bond, now, false, 0n).settleReady, `matches metrics @${dt}`);
    assert.equal(tl.commitExtendsHold, now < T, `commitExtendsHold @${dt}`);
    assert.equal(tl.boundarySecond, now === T, `boundarySecond @${dt}`);
    assert.equal(s.timelock.status, now <= T ? 'active' : 'done', `timelock @${dt}`);
    assert.equal(s['settle-ready'].status, settleCallable ? 'active' : 'pending', `settle step @${dt}`);
    assert.equal(s['settle-ready'].timestamp, T + 1n);
  }
  const at = byKey(deriveTimeline(bond, T, OPTS));
  assert.match(at.timelock.countdown, /this second.*settle\(\) still reverts/);
  assert.match(at.challenge.notes.join(' '), /exactly unbondReadyAt.*does NOT extend the hold.*opens one second later/);
  const after = byKey(deriveTimeline(bond, T + 1n, OPTS));
  assert.equal(after['settle-ready'].countdown, 'callable now');
  assert.match(after.challenge.notes.join(' '), /no longer extend the hold/);
});

test('hold extension: holdUntil past unbondReadyAt delays settle() to holdUntil + 1 (strict), not to the timelock', () => {
  const T = 1_000_000n;
  const H = T + 20n * 3600n;
  const bond = unbonding({ unbondReadyAt: T, unbondingPeriod: 10n * DAY, holdUntil: H, challengeDeadline: H });
  const mid = deriveTimeline(bond, T + 3600n, OPTS); // timelock over, hold still in force
  assert.equal(mid.holdExtended, true);
  assert.equal(mid.holdActive, true);
  assert.equal(mid.settleReady, false);
  assert.equal(mid.settleFrom, H + 1n);
  const s = byKey(mid);
  assert.equal(s.timelock.status, 'done');
  assert.equal(s['settle-ready'].status, 'pending');
  assert.equal(s['settle-ready'].timestamp, H + 1n);
  assert.equal(s['settle-ready'].countdown, 'callable in 19h 00m');
  assert.match(s['settle-ready'].notes.join(' '), /challenge hold is in force/);
  assert.match(s.challenge.notes.join(' '), /Settlement is held until/);
  // H itself is still held; H + 1 is the first callable second
  assert.equal(deriveTimeline(bond, H, OPTS).settleReady, false);
  assert.equal(deriveTimeline(bond, H + 1n, OPTS).settleReady, true);
  // holdUntil BEFORE the timelock never matters: settle waits for unbondReadyAt
  const early = deriveTimeline(unbonding({ unbondReadyAt: T, unbondingPeriod: 10n * DAY, holdUntil: T - 500n }), T - 100n, OPTS);
  assert.equal(early.holdExtended, false);
  assert.equal(early.settleFrom, T + 1n);
});

test('challenge reveal window: maturing, open, last second (inclusive), then closed; uses REVEAL_WINDOW and the registry isChallenged', () => {
  const committedAt = 700_000n;
  const D = committedAt + MATURITY + REVEAL; // challengeDeadline of the latest commit
  const matures = committedAt + MATURITY;
  const bond = mk({ challengeDeadline: D });
  const at = (now, opts = { ...OPTS, challenged: now <= D }) => byKey(deriveTimeline(bond, now, opts)).challenge;

  let c = at(committedAt + 60n);
  assert.equal(c.status, 'active');
  assert.equal(c.timestamp, D);
  assert.match(c.countdown, /^latest commit matures: reveal opens in 9m 00s, closes in 1d 00h 09m$/);
  assert.match(c.notes.join(' '), /Latest commit placed at .*it matures at/);
  assert.ok(c.notes.join(' ').includes(formatTimestamp(committedAt)));

  c = at(matures); // reveal valid from `matures` (revert only when now < matures)
  assert.match(c.countdown, /^reveal window open, closes in 1d 00h 00m$/);
  c = at(D - 1n);
  assert.match(c.countdown, /closes in 1s$/);
  c = at(D); // inclusive: a reveal at exactly the deadline is still valid and isChallenged is still true
  assert.match(c.countdown, /last second of the reveal window/);
  assert.equal(at(D).status, 'active');
  c = at(D + 1n);
  assert.equal(c.status, 'done');
  assert.match(c.countdown, /^last challenge window closed 1s ago$/);
  // no commit at all
  assert.equal(byKey(deriveTimeline(mk(), 5000n, OPTS)).challenge.status, 'pending');
  assert.equal(byKey(deriveTimeline(mk(), 5000n, OPTS)).challenge.countdown, 'no challenge commit on record');
});

test('challenged is taken from isChallenged when given, derived from challengeDeadline when not; REVEAL_WINDOW unknown degrades', () => {
  const bond = mk({ challengeDeadline: 900_000n });
  assert.equal(deriveTimeline(bond, 800_000n, {}).challenged, true);
  assert.equal(deriveTimeline(bond, 900_001n, {}).challenged, false);
  assert.equal(deriveTimeline(bond, 800_000n, { challenged: false }).challenged, false);
  assert.equal(deriveTimeline(bond, 800_000n, { challenged: null }).challenged, true);
  const c = byKey(deriveTimeline(bond, 800_000n, { revealWindow: null, commitMaturity: null })).challenge;
  assert.match(c.countdown, /^latest reveal window closes in 1d 03h 46m$/);
  assert.doesNotMatch(c.notes.join(' '), /Latest commit placed/);
});

test('settle callable while a late challenge window is open (commit at or after unbondReadyAt does not extend the hold)', () => {
  const T = 1_000_000n;
  const D = T + 10n * 3600n; // a commit landed just after the timelock
  const bond = unbonding({ unbondReadyAt: T, unbondingPeriod: 10n * DAY, challengeDeadline: D }); // holdUntil stays 0
  const tl = deriveTimeline(bond, T + 3600n, { ...OPTS, challenged: true });
  const s = byKey(tl);
  assert.equal(tl.challenged, true);
  assert.equal(tl.holdExtended, false);
  assert.equal(s.challenge.status, 'active');
  assert.equal(s['settle-ready'].status, 'active');
  assert.match(s.challenge.notes.join(' '), /settle\(\) is already callable although a window is open.*commit deposit is refunded/);
});

test('terminal states: WITHDRAWN settled, FALSIFIED slashed (from ACTIVE and from UNBONDING), phases never reached are skipped', () => {
  const T = 1_000_000n;
  const w = deriveTimeline(unbonding({ state: STATE.WITHDRAWN, unbondReadyAt: T, unbondingPeriod: 10n * DAY, closedAt: T + 7200n }), T + DAY, OPTS);
  assert.deepEqual(statuses(w), ['done', 'done', 'done', 'skipped', 'done', 'done']);
  assert.equal(byKey(w).final.label, 'Settled (WITHDRAWN)');
  assert.equal(byKey(w).final.timestamp, T + 7200n);
  assert.equal(byKey(w).final.countdown, '22h 00m ago');
  assert.equal(w.challenged, false);

  const wc = deriveTimeline(unbonding({ state: STATE.WITHDRAWN, unbondReadyAt: T, unbondingPeriod: 10n * DAY, holdUntil: T + 100n, challengeDeadline: T + 100n, closedAt: T + 200n }), T + DAY, OPTS);
  assert.equal(byKey(wc).challenge.status, 'done');
  assert.match(byKey(wc).challenge.countdown, /bond settled unslashed/);

  const fa = deriveTimeline(mk({ state: STATE.FALSIFIED, closedAt: 50_000n }), 60_000n, OPTS);
  assert.deepEqual(statuses(fa), ['done', 'skipped', 'skipped', 'done', 'skipped', 'done']);
  assert.equal(byKey(fa).final.label, 'Slashed (FALSIFIED)');
  assert.equal(byKey(fa).final.timestamp, 50_000n);
  assert.equal(byKey(fa).final.countdown, '2h 46m ago');
  assert.match(byKey(fa).challenge.countdown, /^valid reveal slashed the bond 2h 46m ago$/);

  const fu = deriveTimeline(unbonding({ state: STATE.FALSIFIED, unbondReadyAt: T, unbondingPeriod: 10n * DAY, closedAt: T - 10n }), T + 5n, OPTS);
  assert.deepEqual(statuses(fu), ['done', 'done', 'skipped', 'done', 'skipped', 'done']);
  assert.match(byKey(fu).timelock.countdown, /slashed before the timelock ended/);
  const fl = deriveTimeline(unbonding({ state: STATE.FALSIFIED, unbondReadyAt: T, unbondingPeriod: 10n * DAY, closedAt: T + 10n }), T + 20n, OPTS);
  assert.equal(byKey(fl).timelock.status, 'done'); // slashed after the timelock passed but before settle() was called
});

test('NONE / unknown state has no phases; bad inputs are rejected, never trusted', () => {
  assert.deepEqual(deriveTimeline(mk({ state: STATE.NONE }), 10n, OPTS).steps, []);
  assert.deepEqual(deriveTimeline(mk({ state: 9n }), 10n, OPTS).steps, []);
  assert.throws(() => deriveTimeline(mk(), 10, OPTS), TypeError);
  assert.throws(() => deriveTimeline(mk(), -1n, OPTS), TypeError);
  assert.throws(() => deriveTimeline(null, 10n, OPTS), TypeError);
  assert.throws(() => deriveTimeline({ ...mk(), holdUntil: 5 }, 10n, OPTS), TypeError);
  assert.throws(() => deriveTimeline({ state: STATE.ACTIVE }, 10n, OPTS), TypeError);
  // a huge hostile timestamp still renders exactly, with no precision loss and no throw
  const huge = deriveTimeline(unbonding({ unbondReadyAt: 2n ** 40n - 1n, unbondingPeriod: 1n }), 5n, OPTS);
  assert.equal(byKey(huge).timelock.timestamp, 2n ** 40n - 1n);
});

/* ------------------------------------------------------------------ rendering */

const viewOf = (bond, now, challenged = false) => ({ id: 1n, bond, challenged, metrics: computeMetrics(bond, now, false, 0n) });

test('renderTimeline: an <ol> of six <li>, status as text, no inline style, nothing but textContent', async () => {
  await withFakeDom(() => {
    const T = 1_000_000n;
    const bond = unbonding({ unbondReadyAt: T, unbondingPeriod: 10n * DAY, holdUntil: T + 3600n, challengeDeadline: T + 3600n });
    const sec = renderTimeline(viewOf(bond, T - 60n, true), { info: OPTS });
    assert.equal(sec.tag, 'section');
    const ol = findAll(sec, (n) => n.tag === 'ol');
    assert.equal(ol.length, 1);
    const lis = findAll(ol[0], (n) => n.tag === 'li' && n.attrs['data-step']);
    assert.deepEqual(lis.map((n) => n.attrs['data-step']), KEYS);
    assert.deepEqual(lis.map((n) => n.attrs.class.split(' ')[1]), ['tl-step-done', 'tl-step-done', 'tl-step-active', 'tl-step-active', 'tl-step-pending', 'tl-step-pending']);
    const text = textOf(sec);
    assert.match(text, /Lifecycle and challenge timeline/);
    assert.match(text, /DONE Bond created/);
    assert.match(text, /ACTIVE Unbond timelock ends .*ends in 1m 00s/);
    assert.match(text, /PENDING settle\(\) callable by anyone .*callable in 1h 01m/);
    assert.match(text, /Chain time /);
    for (const n of walk(sec)) {
      if (!n.attrs) continue;
      assert.equal(n.attrs.style, undefined, 'no inline style');
      assert.ok(!Object.keys(n.attrs).some((k) => /^on/i.test(k)), 'no inline handlers');
      assert.notEqual(n.tag, 'script');
    }
  });
});

test('renderTimeline: null without a bond, chain time or a live/closed state; a malformed bond shows an unavailable note', async () => {
  await withFakeDom(() => {
    assert.equal(renderTimeline(null), null);
    assert.equal(renderTimeline({ bond: mk(), metrics: {} }), null);
    assert.equal(renderTimeline(viewOf(mk({ state: STATE.NONE }), 10n), { info: OPTS }), null);
    const bad = renderTimeline({ bond: { ...mk(), holdUntil: 'x' }, metrics: { now: 10n }, challenged: null }, { info: OPTS });
    assert.match(textOf(bad), /Timeline unavailable: bond\.holdUntil must be a BigInt/);
    const root = { children: [], append(c) { this.children.push(c); } };
    appendTimeline(root, { bond: mk(), metrics: {} }, {});
    assert.equal(root.children.length, 0);
    appendTimeline(root, viewOf(mk(), 5000n), { info: OPTS });
    assert.equal(root.children.length, 1);
  });
});

test('bond detail: the timeline appears between the summary and the verifier section, fed by the registry REVEAL_WINDOW / isChallenged reads', async () => {
  await withFakeDom(async () => {
    const codeHash = hashCode('0x60016000').hash;
    const tiers = parseTiers({
      version: 1, registries: [],
      verifiers: [{ name: 'V', codehash: codeHash, source: 's', audited: false, claimKind: 'canary', claimClass: 'A', needsPublicData: false }],
      vaults: [{ name: 'Vault', chainId: 31337, address: VAULT, source: 's', audited: false }],
    });
    const now = 100n + 86400n * 3n; // the fake chain's block time
    const T = now + 7200n;
    const rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD'), bondOverrides: { state: 2n, verifierCodehash: codeHash, unbondReadyAt: T, unbondingPeriod: DAY } }), REG);
    const info = await rd.connect();
    const [v] = await rd.loadBonds([1n]);
    const ctx = { reader: rd, info, settings: { chainId: 31337n, registry: REG }, tiers, regAssess: { known: true, entry: null, flags: [] } };
    decorate(ctx, [v]);
    const root = renderDetail(ctx, v);
    const text = textOf(root);
    assert.match(text, /Lifecycle and challenge timeline/);
    assert.match(text, /ACTIVE Unbond timelock ends .*ends in 2h 00m/);
    assert.match(text, /PENDING settle\(\) callable by anyone .*callable in 2h 00m/);
    const titles = findAll(root, (n) => n.tag === 'h3').map((n) => n.text);
    assert.ok(titles.indexOf('Lifecycle and challenge timeline') >= 0);
    assert.ok(titles.indexOf('Lifecycle and challenge timeline') < titles.indexOf('Every Bond field (as returned by getBond)'));
    assert.match(textOf(findAll(root, (n) => n.tag === 'li' && n.attrs['data-step'] === 'unbond-initiated')[0]), new RegExp(formatTimestamp(T - DAY)));
  });
});
