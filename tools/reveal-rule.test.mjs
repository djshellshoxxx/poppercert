// reveal-rule.test.mjs - one rule for every way to obtain a reveal: tools/lib/reveal-rule.mjs on its own, then popper-cli `hunter reveal` and
// popper-tx `export revealAndFalsify` side by side against the same scripted node. They must refuse the same commits for the same reason,
// write or print nothing when they refuse, and never send the proof, the salt or the digest. No network, no anvil. Licence: MIT.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main as cliMain, USAGE as CLI_USAGE } from './popper-cli.mjs';
import { main as txMain, USAGE as TX_USAGE } from './popper-tx.mjs';
import { judgeReveal, revealModeProblem } from './lib/reveal-rule.mjs';
import { fakeNode, REG, strWord, word } from '../client/test/helpers/fake-node.js';
import { hashCode } from '../client/js/registry.js';
import { toChecksumAddress } from '../client/js/address.js';
import { hexToBytes, utf8ToBytes } from '../client/js/bytes.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { buildCommitBackup, REVEAL_RISK } from '../client/js/commit.js';
import { DEFAULT_COMMIT_MATURITY, DEFAULT_REVEAL_WINDOW } from '../client/js/actions.js';
import { formatTimestamp } from '../client/js/format.js';
import { STATE } from '../client/js/metrics.js';
import { decode } from '../client/js/abi.js';
import { WRITE_ABI } from '../client/js/tx-export.js';

const dir = mkdtempSync(join(tmpdir(), 'reveal-rule-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let seq = 0;
const fresh = (name) => join(dir, `${seq++}-${name}`);

const REGISTRY = toChecksumAddress(REG);
const HUNTER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const OTHER = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const NOW = 1_700_000_000n;
const VERIFIER_CODEHASH = hashCode('0x60016000').hash; // the code the fake node serves
const RPC1 = 'https://rpc-one.example';
const RPC2 = 'https://rpc-two.example';
const PROOF = utf8ToBytes('correct horse battery staple');
const SALT = '0x' + 'c5'.repeat(32);
const BACKUP = buildCommitBackup({ chainId: 31337n, registry: REG, bondId: 1n, hunter: HUNTER, proof: PROOF, salt: SALT });
const backupFile = join(dir, 'backup.json');
writeFileSync(backupFile, JSON.stringify(BACKUP));
const CANARY_TIERS = JSON.stringify({ version: 1, registries: [], vaults: [], verifiers: [{ name: 'CanaryPreimageFalsifier', codehash: VERIFIER_CODEHASH, audited: false, tier: 'test', source: 'test', insiderProvable: true, flipContestable: false, claimKind: 'canary', claimClass: 'A', needsPublicData: false }] });

const commitAt = (t, bondId = 1n) => ({ [BACKUP.commitHash]: { bondId, deposit: 10n ** 16n, committedAt: t } });
const READY = commitAt(NOW - 700n);

/** Both tools run against the same node options; every request body goes to `log`. */
function harness({ one = {}, two = null, log = [], now = NOW, tiers = false }) {
  const node = (url, opts) => {
    const c = fakeNode({ url, decimals: word(6), timestamp: NOW, ...opts, bondOverrides: { verifierCodehash: VERIFIER_CODEHASH, claimParams: keccak256Hex(PROOF), ...opts.bondOverrides } });
    const inner = c.fetch;
    c.fetch = (u, init) => {
      log.push(init.body.toLowerCase());
      return opts.down ? Promise.reject(new Error('down')) : inner(u, init);
    };
    return c;
  };
  const out = [];
  const err = [];
  return {
    out, err,
    io: {
      writeOut: (l) => out.push(l),
      writeErr: (l) => err.push(l),
      now: () => Number(now) * 1000,
      mkClient: (u) => (u.startsWith(RPC1) ? node(RPC1, one) : node(RPC2, two ?? one)),
      ...(tiers ? { readFile: (p, enc) => (p.endsWith('tiers.json') ? CANARY_TIERS : readFileSync(p, enc)) } : {}),
    },
  };
}

async function viaCli(setup, extra) {
  const h = harness(setup);
  const code = await cliMain(['hunter', 'reveal', '--backup', backupFile, ...extra], h.io);
  return { code, text: [...h.out, ...h.err].join('\n'), handed: h.out.some((l) => l.includes('cast send')) };
}
async function viaTx(setup, extra) {
  const h = harness(setup);
  const file = fresh('reveal.json');
  const code = await txMain(['export', 'revealAndFalsify', '--registry', REGISTRY, '--chain', '31337', '--backup', backupFile, '--out', file, ...extra], h.io);
  const doc = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  return { code, text: [...h.out, ...h.err].join('\n'), handed: doc !== null, doc };
}
const TOOLS = { 'popper-cli hunter reveal': viaCli, 'popper-tx export revealAndFalsify': viaTx };
const clean = (r, name) => {
  for (const secret of [BACKUP.proofHex, SALT, BACKUP.proofDigest]) assert.ok(!r.text.toLowerCase().includes(secret.slice(2)), `${name}: a secret is on stdout or stderr`);
};

/* ------------------------------------------------------------------ the rule on its own */

const base = {
  commit: { bondId: 1n, deposit: 1n, committedAt: NOW - 700n }, bondId: 1n, bond: { state: STATE.ACTIVE, closedAt: 0n }, verifier: 'ok',
  commitMaturity: 600n, revealWindow: 86_400n, block: { number: 5n, timestamp: NOW }, wallClock: NOW, endpoints: { asked: 1, answered: 1 },
};
const codes = (over) => judgeReveal({ ...base, ...over }).problems.map((p) => p.code);

test('judgeReveal: nothing against a revealable commit from its maturity until the last second before the deadline', () => {
  assert.deepEqual(codes({}), []);
  const at = (committedAt) => ({ commit: { ...base.commit, committedAt } });
  assert.deepEqual(codes(at(NOW - 600n)), []);
  assert.deepEqual(codes(at(NOW - 86_999n)), []);
  assert.deepEqual(codes(at(NOW - 87_000n)), ['WINDOW_OVER'], 'legal in the newest block, but the reveal is mined after it');
  assert.deepEqual(codes(at(NOW - 599n)), ['NOT_LEGAL']);
  assert.deepEqual(codes(at(NOW - 87_001n)), ['NOT_LEGAL']);
});

test('judgeReveal: the deadline is judged by the later of the newest block and the clock, and a short rest of the window is said', () => {
  const at = (left, over = {}) => judgeReveal({ ...base, commit: { ...base.commit, committedAt: NOW - 87_000n + left }, ...over }); // `left` seconds by the block
  for (const [left, late] of [[5n, 5n], [5n, 205n], [299n, 300n]]) {
    const r = at(left, { wallClock: NOW + late });
    assert.deepEqual(r.problems.map((p) => p.code), ['WINDOW_OVER'], `${left} s left at a block that is ${late} s old`);
    assert.match(r.problems[0].message, /this computer's clock.*still publishes the proof.*commit .*again/);
  }
  assert.deepEqual(at(5n, { wallClock: NOW + 4n }).problems, []);
  assert.deepEqual(at(5n, { wallClock: NOW - 200n }).problems, [], 'a slow clock does not end the window');
  assert.deepEqual(at(0n, { wallClock: NOW - 200n }).problems.map((p) => p.code), ['WINDOW_OVER'], 'nor does it extend it');
  assert.match(at(599n).warnings.join(), /only 9m 59s left/);
  assert.match(at(700n, { wallClock: NOW + 200n }).warnings.join(), /only 8m 20s left/, 'counted from the clock when the block lags');
  assert.deepEqual(at(600n).warnings, []);
});

test('judgeReveal: what is not known is refused, not assumed', () => {
  assert.deepEqual(codes({ commit: null }), ['NOT_LEGAL']);
  assert.deepEqual(codes({ commit: { ...base.commit, bondId: 2n } }), ['NOT_LEGAL'], 'the registry looks the commit up under its own bond');
  assert.deepEqual(codes({ bond: null }), ['UNREAD']);
  assert.deepEqual(codes({ bond: { state: STATE.NONE, closedAt: 0n } }), ['UNREAD']);
  assert.deepEqual(codes({ verifier: 'unknown' }), ['UNREAD']);
  assert.deepEqual(codes({ verifier: 'changed' }), ['NOT_LEGAL']);
  assert.deepEqual(codes({ bond: { state: STATE.FALSIFIED, closedAt: NOW - 10n } }), ['NOT_LEGAL']);
  assert.deepEqual(codes({ wallClock: NOW + 300n }), []);
  assert.deepEqual(codes({ wallClock: NOW + 301n }), ['STALE_BLOCK']);
  assert.deepEqual(codes({ endpoints: { asked: 2, answered: 2 } }), []);
  assert.deepEqual(codes({ endpoints: { asked: 2, answered: 1 } }), ['NOT_CROSS_CHECKED']);
  assert.match(judgeReveal({ ...base, wallClock: NOW - 301n }).warnings.join(), /ahead of this computer's clock/);
});

/** An UNBONDING bond whose settlement opens after `lastSafe` (the later of unbondReadyAt and holdUntil). */
const unbonding = (unbondReadyAt, holdUntil = 0n) => ({ state: STATE.UNBONDING, closedAt: 0n, unbondReadyAt, holdUntil });
const warned = (over) => judgeReveal({ ...base, ...over }).warnings.join('\n');
const DEADLINE = NOW - 700n + 87_000n; // of base.commit

test('judgeReveal: warns exactly when settle() can land before the reveal, which the registry allows once now > unbondReadyAt and now > holdUntil', () => {
  assert.equal(warned({}), '', 'ACTIVE: settle is not possible');
  for (const [name, bond, re] of [
    ['open since one second', unbonding(NOW - 1n), /SETTLE CAN LAND FIRST/],
    ['open once the holdback of an earlier commit ended', unbonding(NOW - 1000n, NOW - 1n), /SETTLE CAN LAND FIRST/],
    ['the last second of the timelock', unbonding(NOW), /NOT HOLD SETTLEMENT/],
    ['the last second of the holdback', unbonding(NOW - 1000n, NOW), /NOT HOLD SETTLEMENT/],
    ['open before the deadline', unbonding(NOW - 1000n, DEADLINE - 1n), /NOT HOLD SETTLEMENT/],
  ]) {
    const w = warned({ bond });
    assert.match(w, re, name);
    assert.match(w, /reverts.*publishes the proof and the salt/, name);
    assert.deepEqual(codes({ bond }), [], `${name}: a warning, because waiting only makes it worse`);
  }
  assert.equal(warned({ bond: unbonding(NOW - 1000n, DEADLINE) }), '', 'holdUntil reaches the deadline: this commit holds settlement');
  assert.equal(warned({ bond: unbonding(DEADLINE) }), '');
  assert.match(warned({ bond: { state: STATE.UNBONDING, closedAt: 0n } }), /not known whether settle\(\) can land first/, 'an unread field is said, not assumed');
});

test('judgeReveal: a maturing commit is refused with the settle race in the reason, and never with advice to reveal at once', () => {
  const early = (bond, over = {}) => {
    const r = judgeReveal({ ...base, commit: { ...base.commit, committedAt: NOW - 100n }, bond, ...over });
    assert.deepEqual([r.problems.map((p) => p.code), r.warnings], [['NOT_LEGAL'], []]);
    assert.doesNotMatch(r.problems[0].message, /at once/);
    return r.problems[0].message;
  };
  const matures = formatTimestamp(NOW + 500n);
  for (const over of [{}, { wallClock: NOW + 290n }]) assert.ok(early(unbonding(NOW - 1n), over).includes(`Do not reveal before ${matures}`));
  assert.ok(early(unbonding(NOW - 1n), { commit: { ...base.commit, committedAt: NOW - 590n }, wallClock: NOW + 200n }).includes('Do not reveal before'), 'the clock is past maturity, the chain is not');
  assert.match(early(unbonding(NOW + 50n)), /commit MATURING.*NOT HOLD SETTLEMENT.*before it matures/);
  assert.doesNotMatch(early(base.bond), /SETTLE/);
});

test('judgeReveal: a settle race and a short window are both said; a window that is over is refused without advice to reveal at once', () => {
  const late = (left, over = {}) => judgeReveal({ ...base, commit: { ...base.commit, committedAt: NOW - 87_000n + left }, bond: unbonding(NOW - 1n), ...over });
  assert.match(late(45n).warnings.join('\n'), /SETTLE CAN LAND FIRST[^]*only 45s left/);
  const over = late(45n, { wallClock: NOW + 45n });
  assert.deepEqual([over.problems.map((p) => p.code), over.warnings], [['WINDOW_OVER'], []]);
});

test('revealModeProblem: exactly one of --rpc and --offline', () => {
  assert.equal(revealModeProblem({ rpc: 'x' }, 'c'), null);
  assert.equal(revealModeProblem({ offline: true }, 'c'), null);
  assert.match(revealModeProblem({}, 'c'), /^c needs --rpc <url>.*--offline/);
  assert.match(revealModeProblem({ rpc: 'x', offline: true }, 'c'), /cannot be combined/);
});

/* ------------------------------------------------------------------ both tools, same chain, same answer */

const stamp = (t) => new RegExp(formatTimestamp(t).replace(/[()+]/g, '\\$&'));
const CASES = [
  ['maturing: says when it matures', { one: { commits: commitAt(NOW - 100n) } }, [/commit MATURING/, stamp(NOW + 500n)]],
  ['maturing while anyone can settle: do not reveal yet', { one: { commits: commitAt(NOW - 100n), bondOverrides: { state: STATE.UNBONDING, unbondReadyAt: NOW - 800n, holdUntil: 0n } } }, [/commit MATURING.*SETTLE CAN LAND FIRST.*Do not reveal before/]],
  ['window closed: says when', { one: { commits: commitAt(NOW - 90_000n) } }, [/commit FORFEITABLE/, stamp(NOW - 3_000n), /50m 00s ago/]],
  ['window closed by the clock while the newest block lags', { one: { commits: commitAt(NOW - 86_995n) }, now: NOW + 205n }, [/reveal window closed.*3m 20s ago.*this computer's clock/, stamp(NOW + 5n), /3m 25s old/]],
  ['the newest block is the last one of the window', { one: { commits: commitAt(NOW - 87_000n) } }, [/reveal window closes.*now/, stamp(NOW)]],
  ['never committed', { one: {} }, [/commit NOT_FOUND/]],
  ['committed on another bond', { one: { commits: commitAt(NOW - 700n, 2n) } }, [/commit NOT_FOUND/]],
  ['bond closed inside the window', { one: { commits: READY, bondOverrides: { state: STATE.FALSIFIED, closedAt: NOW - 10n } } }, [/commit REFUNDABLE.*closed inside/]],
  ['verifier code changed', { one: { commits: READY, bondOverrides: { verifierCodehash: '0x' + '99'.repeat(32) } } }, [/commit REFUNDABLE.*verifier code changed/]],
  ['bond unreadable', { one: { commits: READY, failCalls: ['getBond'] } }, [/bond #1 could not be read/]],
  ['verifier code unreadable', { one: { commits: READY, codeFails: ['0x' + 'dd'.repeat(20)] } }, [/verifier code could not be read/]],
  ['stale endpoint', { one: { commits: READY }, now: NOW + 3_600n }, [/newest block.*1h 00m old/]],
  ['proof that cannot falsify', { one: { commits: READY, bondOverrides: { claimParams: '0x' + '77'.repeat(32) } }, tiers: true }, [/fails the local check.*publish it/]],
];

for (const [name, tool] of Object.entries(TOOLS)) {
  test(`${name}: refuses (exit 1, nothing handed over) whatever is not a revealable commit; --force only turns that into a warning`, async () => {
    for (const [label, setup, says] of CASES) {
      const no = await tool(setup, ['--rpc', RPC1]);
      assert.equal(no.code, 1, `${label}: ${no.text}`);
      assert.equal(no.handed, false, label);
      for (const re of says) assert.match(no.text, re, label);
      assert.match(no.text, /use --force/, label);
      const forced = await tool(setup, ['--rpc', RPC1, '--force']);
      assert.equal(forced.code, 0, `${label} --force: ${forced.text}`);
      assert.equal(forced.handed, true, label);
      for (const re of says) assert.match(forced.text, re, `${label} --force`);
      assert.match(forced.text, /because of --force/, label);
      if (forced.doc) assert.ok(forced.doc.warnings.some((w) => says[0].test(w) && /because of --force/.test(w)), `${label}: the file carries the warning`);
      clean(no, label);
      if (tool === viaTx) clean(forced, label);
    }
  });

  test(`${name}: hands over a revealable commit and says what was checked`, async () => {
    const log = [];
    const yes = await tool({ one: { commits: READY }, log, tiers: true }, ['--rpc', RPC1]);
    assert.equal(yes.code, 0, yes.text);
    assert.equal(yes.handed, true);
    assert.match(yes.text, /REVEALABLE/);
    assert.match(yes.text, stamp(NOW - 100n + 86_400n), 'the deadline');
    assert.match(yes.text, /single RPC source: not cross-checked/);
    const wire = log.join('\n');
    assert.ok(wire.includes(BACKUP.commitHash.slice(2)), 'the commit was looked up by its hash, which is already on chain');
    for (const secret of [BACKUP.proofHex, SALT, BACKUP.proofDigest]) assert.ok(!wire.includes(secret.slice(2)), 'the proof, the salt and the digest never reach the RPC');

    const two = await tool({ one: { commits: READY } }, ['--rpc', RPC1, '--rpc2', RPC2]);
    assert.equal(two.code, 0, two.text);
    assert.doesNotMatch(two.text, /not cross-checked/);
  });

  test(`${name}: a settlement that can land first is a warning, in the output and in the file`, async () => {
    for (const [label, setup, says] of [
      ['settle possible now', { commits: READY, bondOverrides: { state: STATE.UNBONDING, unbondReadyAt: NOW - 800n, holdUntil: 0n } }, /SETTLE CAN LAND FIRST/],
      ['settle possible before the deadline', { commits: READY, bondOverrides: { state: STATE.UNBONDING, unbondReadyAt: NOW - 800n, holdUntil: NOW + 5_000n } }, /NOT HOLD SETTLEMENT/],
    ]) {
      const r = await tool({ one: setup }, ['--rpc', RPC1]);
      assert.equal(r.code, 0, `${label}: ${r.text}`);
      assert.equal(r.handed, true, label);
      assert.match(r.text, says, label);
      if (r.doc) assert.ok(r.doc.warnings.some((w) => says.test(w)), `${label}: the file carries the warning`);
    }
    const covered = await tool({ one: { commits: READY, bondOverrides: { state: STATE.UNBONDING, unbondReadyAt: NOW - 100n, holdUntil: NOW - 700n + 87_000n } } }, ['--rpc', RPC1]);
    assert.doesNotMatch(covered.text, /SETTLE/);
  });

  test(`${name}: says when only minutes of the window are left`, async () => {
    const r = await tool({ one: { commits: commitAt(NOW - 86_700n) }, now: NOW + 60n }, ['--rpc', RPC1]);
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /only 4m 00s left/);
    if (r.doc) assert.ok(r.doc.warnings.some((w) => /only 4m 00s left/.test(w)));
  });

  test(`${name}: --rpc2 is a real cross-check: a lie or an outage of either endpoint refuses`, async () => {
    const lie = await tool({ one: { commits: READY }, two: { commits: commitAt(NOW - 100n) } }, ['--rpc', RPC1, '--rpc2', RPC2, '--force']);
    assert.equal(lie.code, 1, lie.text);
    assert.equal(lie.handed, false, '--force does not override a disagreement');
    assert.match(lie.text, /different commit records/);
    const down = await tool({ one: { commits: READY }, two: { down: true } }, ['--rpc', RPC1, '--rpc2', RPC2]);
    assert.equal(down.code, 1, down.text);
    assert.equal(down.handed, false);
    assert.match(down.text, /second endpoint.*drop --rpc2/);
    // the first endpoint alone would decide when the commit matures and when its window closes
    for (const fn of ['COMMIT_MATURITY', 'REVEAL_WINDOW', 'getBond', 'getCommit']) {
      const r = await tool({ one: { commits: READY }, two: { commits: READY, failCalls: [fn] } }, ['--rpc', RPC1, '--rpc2', RPC2]);
      assert.equal(r.code, 1, `${fn}: ${r.text}`);
      assert.equal(r.handed, false, fn);
      if (fn !== 'getCommit') assert.match(r.text, /not cross-checked.*use --force/, fn);
    }
    const code = await tool({ one: { commits: READY }, two: { commits: READY, codeFails: [REG] } }, ['--rpc', RPC1, '--rpc2', RPC2]);
    assert.equal(code.code, 1, code.text);
    // the vault of a bond is chosen by its claimant: a read of it that the rule does not use must not stand in the way of a reveal
    assert.equal((await tool({ one: { commits: READY }, two: { commits: READY, failCalls: ['slashableAssets'] } }, ['--rpc', RPC1, '--rpc2', RPC2])).code, 0);
    assert.equal((await tool({ one: { down: true } }, ['--rpc', RPC1])).code, 1);
    assert.equal((await tool({ one: { commits: READY, chainIdHex: '0x1' } }, ['--rpc', RPC1, '--force'])).code, 1, 'the wrong chain cannot be forced');
    assert.equal((await tool({ one: { commits: READY, registryCode: '0x' } }, ['--rpc', RPC1, '--force'])).code, 1, 'no registry cannot be forced');
  });

  test(`${name}: without --rpc only an explicit --offline works, and the output says that nothing was checked`, async () => {
    const bare = await tool({}, []);
    assert.equal(bare.code, 2);
    assert.equal(bare.handed, false);
    assert.match(bare.text, /--rpc <url>.*--offline/);
    assert.equal((await tool({}, ['--force'])).code, 2, '--force does not replace --offline');
    assert.equal((await tool({}, ['--offline', '--rpc', RPC1])).code, 2);
    assert.equal((await tool({}, ['--offline', '--rpc2', RPC2])).code, 2);
    const off = await tool({}, ['--offline']);
    assert.equal(off.code, 0, off.text);
    assert.equal(off.handed, true);
    assert.match(off.text, /NOT CHECKED \(--offline\)/);
    if (off.doc) assert.ok(off.doc.warnings.some((w) => /NOT CHECKED \(--offline\)/.test(w)));
  });
}

test('maturity, window and "a failed reveal is still public" are said in both --help texts, the printed text and the exported file', async () => {
  assert.equal(DEFAULT_COMMIT_MATURITY, 600n);
  assert.equal(DEFAULT_REVEAL_WINDOW, 24n * 3600n);
  for (const re of [/600 s/, /24 h/, /reverts.*still publishes the proof and the salt/]) assert.match(REVEAL_RISK, re);
  const flat = (s) => s.replace(/\s+/g, ' ');
  assert.ok(flat(TX_USAGE).includes(REVEAL_RISK));
  assert.ok(flat(CLI_USAGE).includes(REVEAL_RISK));
  const tx = await viaTx({ one: { commits: READY } }, ['--rpc', RPC1]);
  assert.ok(tx.doc.warnings.includes(REVEAL_RISK));
  assert.ok(tx.text.includes(REVEAL_RISK));
  assert.ok((await viaCli({ one: { commits: READY } }, ['--rpc', RPC1])).text.includes(REVEAL_RISK));
});

test('a bond whose token answers the endpoints differently can still be revealed: both tools name the difference', async () => {
  const token = { commits: READY, symbol: strWord('AAA') };
  for (const [name, via] of Object.entries(TOOLS)) {
    const r = await via({ one: token, two: { ...token, decimals: word(18) } }, ['--rpc', RPC1, '--rpc2', RPC2, '--json']);
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /THE TWO RPC ENDPOINTS DIFFER ABOUT THIS BOND: token not shown/, name);
    assert.match(r.text, /"disputed":\["token"\]/, name);
    if (r.doc) assert.ok(r.doc.warnings.some((w) => w.includes('ENDPOINTS DIFFER')), 'the file says it too');
    clean(r, name);
  }
});

/* ------------------------------------------------------------------ popper-tx export only */

test('popper-tx export: the file holds the committed bytes and the exact gas limit; --json says what was checked', async () => {
  const r = await viaTx({ one: { commits: READY } }, ['--rpc', RPC1, '--json']);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(decode(WRITE_ABI.revealAndFalsify.inputs, '0x' + r.doc.data.slice(10)), [1n, BACKUP.proofHex, SALT]);
  assert.equal(r.doc.gas, '500000', 'the claim of the bond is known, so the limit is not the worst case');
  const body = JSON.parse(r.text.split('\n').find((l) => l.startsWith('{')));
  assert.equal(body.ok, true);
  assert.equal(body.secret, true);
  assert.deepEqual([body.checked.status, body.checked.sources, body.checked.deadline], ['REVEALABLE', 1, String(NOW - 100n + 86_400n)]);
  const off = await viaTx({}, ['--offline', '--json']);
  assert.equal(JSON.parse(off.text.split('\n').find((l) => l.startsWith('{'))).checked, null);
  assert.equal(off.doc.gas, '642000');
});

test('popper-tx export: --registry, --chain and --bond must match the backup, and the checking flags belong to a reveal only', async () => {
  const run = async (args) => {
    const h = harness({ one: { commits: READY } });
    const file = fresh('x.json');
    const code = await txMain(['export', ...args, '--out', file], h.io);
    assert.equal(existsSync(file), code === 0, args.join(' '));
    return { code, err: h.err.join('\n') };
  };
  const reveal = (registry, chain, ...rest) => run(['revealAndFalsify', '--registry', registry, '--chain', chain, '--backup', backupFile, ...rest]);
  assert.equal((await reveal(REGISTRY, '31337', '--offline', '--bond', '1')).code, 0);
  for (const [why, ...args] of [
    [/another registry or chain/, REGISTRY, '1', '--offline'], [/another registry or chain/, OTHER, '31337', '--offline'],
    [/--backup is for bond #1, not --bond 2/, REGISTRY, '31337', '--offline', '--bond', '2'], [/not --bond 2/, REGISTRY, '31337', '--rpc', RPC1, '--force', '--bond', '2'],
  ]) {
    const r = await reveal(...args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.err, why);
  }
  assert.equal((await reveal(REGISTRY, '31337', '--offline', '--bond', 'x')).code, 2);
  const settle = ['settle', '--registry', REGISTRY, '--chain', '31337', '--bond', '1'];
  for (const extra of [['--offline'], ['--force'], ['--rpc', RPC1]]) assert.equal((await run([...settle, ...extra])).code, 2, extra[0]);
  assert.equal((await reveal(REGISTRY, '31337', '--rpc', RPC1, '--rpc2', RPC1 + '/other')).code, 2, 'one host is one source');
});

test('the salt and the proof are what the backup commits to', () => {
  assert.equal(BACKUP.proofDigest, keccak256Hex(new Uint8Array([...hexToBytes(SALT), ...PROOF])));
});
