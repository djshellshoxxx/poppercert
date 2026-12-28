// deadlines.test.js - absolute deadlines derived from the existing timeline / commit helpers, inclusive boundaries, export.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bondDeadlines, commitDeadlines, describeDeadline, buildDeadlinesExport, EXPORT_SCHEMA } from '../js/deadlines.js';
import { deriveTimeline } from '../js/timeline.js';
import { classifyCommitStatus } from '../js/commit.js';
import { settleStatus } from '../js/actions.js';

const bond = (over = {}) => ({
  state: 1n, createdAt: 100n, unbondReadyAt: 0n, unbondingPeriod: 1_209_600n, holdUntil: 0n, challengeDeadline: 0n, closedAt: 0n,
  lastSkimAt: 100n, shares: 5n, principalAssets: 1n, baselineAssets: 1n, ...over,
});
const keys = (d) => d.rows.map((r) => r.key);
const at = (d, key) => d.rows.find((r) => r.key === key).at;

test('the helpers it relies on are still there', () => {
  for (const f of [deriveTimeline, classifyCommitStatus, settleStatus]) assert.equal(typeof f, 'function');
});

test('an active bond has no unbond dates, only the skim window and a note', () => {
  const d = bondDeadlines({ bondId: 3n, bond: bond(), now: 200n });
  assert.deepEqual(keys(d), ['skim-window']);
  assert.equal(at(d, 'skim-window'), 100n + 90n * 86400n);
  assert.match(d.notes[0], /Unbonding has not started/);
});

test('an unbonding bond lists unbond, hold, settle and challenge times that match the settle helper', () => {
  const b = bond({ state: 2n, unbondReadyAt: 5000n, holdUntil: 9000n, challengeDeadline: 9000n });
  const d = bondDeadlines({ bondId: 4n, bond: b, now: 4000n });
  assert.deepEqual(keys(d), ['unbond-ready', 'hold-until', 'settle-from', 'challenge-deadline', 'skim-window']);
  assert.equal(at(d, 'unbond-ready'), 5000n);
  assert.equal(at(d, 'hold-until'), 9000n);
  assert.equal(at(d, 'settle-from'), settleStatus(b, 4000n).readyAt);
  assert.equal(at(d, 'settle-from'), 9001n);
  assert.equal(at(d, 'challenge-deadline'), 9000n);
});

test('closed and missing bonds have no deadlines', () => {
  for (const state of [3n, 4n]) assert.deepEqual(bondDeadlines({ bondId: 1n, bond: bond({ state, closedAt: 500n }), now: 600n }).rows, []);
  assert.match(bondDeadlines({ bondId: 1n, bond: bond({ state: 0n }), now: 1n }).notes[0], /does not exist/);
  assert.throws(() => bondDeadlines({ bondId: 1n, bond: { ...bond(), createdAt: undefined }, now: 1n }), TypeError);
});

test('commit boundaries are both inclusive, as classifyCommitStatus has them', () => {
  const commit = { bondId: 2n, deposit: 1n, committedAt: 1000n };
  const run = (now, extra = {}) => commitDeadlines({ commit, commitMaturity: 600n, revealWindow: 86400n, now, ...extra });
  assert.deepEqual(run(1000n).rows.map((r) => r.at), [1600n, 88000n]);
  assert.equal(run(1599n).status, 'MATURING');
  assert.equal(run(1600n).status, 'REVEALABLE');
  assert.equal(run(88000n).status, 'REVEALABLE');
  assert.equal(run(88001n).status, 'FORFEITABLE');
  assert.equal(run(1700n, { bond: { closedAt: 1650n } }).status, 'REFUNDABLE');
  assert.equal(run(1700n, { verifierChanged: true }).status, 'REFUNDABLE');
  assert.deepEqual(commitDeadlines({ commit: null, commitMaturity: 600n, revealWindow: 86400n, now: 1n }).rows, []);
});

test('describeDeadline gives UTC and time remaining, past and present included', () => {
  assert.deepEqual([describeDeadline(90_000n, 0n).remaining, describeDeadline(5n, 5n).remaining, describeDeadline(0n, 90n).remaining], ['in 1d 01h 00m', 'this second', '1m 30s ago']);
  assert.equal(describeDeadline(86400n, 0n).iso, '1970-01-02T00:00:00.000Z');
  assert.equal(describeDeadline(86400n, 0n).utc, '1970-01-02 00:00:00 UTC');
  assert.equal(describeDeadline(1n << 60n, 0n).iso, null);
});

test('the export is JSON-safe, dated to the block and honest', () => {
  const d = bondDeadlines({ bondId: 3n, bond: bond(), now: 200n });
  const doc = buildDeadlinesExport({ chainId: 31337n, registry: '0x' + 'aa'.repeat(20), block: { number: 5n, timestamp: 200n }, crossChecked: false, rows: d.rows });
  const back = JSON.parse(JSON.stringify(doc));
  assert.equal(back.schema, EXPORT_SCHEMA);
  assert.equal(back.asOfTime, '200');
  assert.equal(back.crossChecked, false);
  assert.equal(back.deadlines[0].unix, String(100 + 90 * 86400));
  assert.match(back.note, /not proof that its claim is true/);
});

test('commit row notes never promise a reveal that the registry would refuse', () => {
  const commit = { bondId: 2n, deposit: 1n, committedAt: 1000n };
  for (const extra of [{ bond: { closedAt: 1650n } }, { verifierChanged: true }]) {
    const d = commitDeadlines({ commit, commitMaturity: 600n, revealWindow: 86400n, now: 1700n, ...extra });
    assert.equal(d.status, 'REFUNDABLE');
    for (const r of d.rows) {
      assert.match(r.note, /no longer accepted/);
      assert.doesNotMatch(r.note, /second a reveal is accepted/);
    }
  }
  const open = commitDeadlines({ commit, commitMaturity: 600n, revealWindow: 86400n, now: 1700n });
  for (const r of open.rows) assert.match(r.note, /Inclusive.*while the bond is open/);
});
