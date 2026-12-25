// commit-lookup.test.js - focused functional tests of the hunt panel's commit-status lookup: input parsing (EIP-55), the
// exact reveal / resolve rules at the contract's boundary seconds, the described rows, the printed `cast` commands, and the
// rendered panel under a fake DOM (no auto-fill, read-only RPC arguments, fail closed).
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  REVEAL_GAS, BLOCK_SKEW_WARN_SECONDS, parseLookupInput, evaluateCommit, lookupRows, buildLookupCommands, blockSkewSeconds,
} from '../js/commit-lookup.js';
import { renderCommitLookup } from '../js/views-commit.js';
import { renderHunt, REVEAL_GAS as VIEWS_REVEAL_GAS } from '../js/views.js';
import { toChecksumAddress } from '../js/address.js';
import { RegistryReader } from '../js/registry.js';
import { Sources } from '../js/sources.js';
import { liveClients, REG as NODE_REG } from './helpers/fake-node.js';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';

const REG = '0x5fbdb2315678afecb367f032d93f642f64180aa3';
const HUNTER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const HASH = '0x' + '77'.repeat(32);
const H1 = '0x' + '11'.repeat(32);
const H2 = '0x' + '22'.repeat(32);
const MATURITY = 600n;
const WINDOW = 86400n;
const COMMITTED = 10_000n;
const MATURES = COMMITTED + MATURITY;
const DEADLINE = MATURES + WINDOW;
const rec = { bondId: 5n, deposit: 10n ** 16n, committedAt: COMMITTED };
const open = { state: 1n, closedAt: 0n };
const ev = (o = {}) => evaluateCommit({ commit: rec, bond: open, bondId: null, commitMaturity: MATURITY, revealWindow: WINDOW, verifierChanged: false, nowSeconds: MATURES, ...o });

test('parseLookupInput: bond id optional, hunter EIP-55 enforced, commit hash must be bytes32', () => {
  const ok = parseLookupInput({ bond: '', hunter: HUNTER, commitHash: HASH });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.bondId, null);
  assert.equal(ok.value.hunterChecksum, HUNTER);
  assert.equal(ok.value.unchecksummed, false);
  assert.equal(parseLookupInput({ bond: ' 12 ', hunter: HUNTER, commitHash: HASH.toUpperCase().replace('0X', '0x') }).value.bondId, 12n);
  assert.equal(parseLookupInput({ hunter: HUNTER.toLowerCase(), commitHash: HASH }).value.unchecksummed, true);
  for (const bond of ['0', '-1', 'x', '1.5', '0x3']) assert.match(parseLookupInput({ bond, hunter: HUNTER, commitHash: HASH }).error, /^Bond id/);
  const bad = parseLookupInput({ hunter: HUNTER.replace('C51812dc', 'c51812dc'), commitHash: HASH });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /bad EIP-55 checksum/);
  assert.ok(!bad.error.includes(HUNTER), 'no corrected address is echoed');
  assert.match(parseLookupInput({ hunter: '0x12', commitHash: HASH }).error, /Hunter address/);
  assert.match(parseLookupInput({ hunter: HUNTER, commitHash: '0x' + '77'.repeat(31) }).error, /Commit hash/);
  assert.match(parseLookupInput({ hunter: HUNTER, commitHash: 'the proof text' }).error, /Commit hash/);
});

test('evaluateCommit: reveal window boundaries match revealAndFalsify (inclusive on both ends)', () => {
  const before = ev({ nowSeconds: MATURES - 1n });
  assert.equal(before.status, 'MATURING');
  assert.equal(before.canReveal, false);
  assert.equal(before.canResolve, false);
  assert.equal(before.opensIn, 1n);
  assert.match(before.revealNote, /CommitNotMature/);
  assert.match(before.resolveNote, /CommitStillLive/);

  const first = ev({ nowSeconds: MATURES });
  assert.equal(first.status, 'REVEALABLE');
  assert.equal(first.canReveal, true);
  assert.equal(first.canResolve, false);
  assert.equal(first.closesIn, WINDOW);

  const last = ev({ nowSeconds: DEADLINE });
  assert.equal(last.status, 'REVEALABLE', 'now == deadline is still revealable');
  assert.equal(last.canReveal, true);
  assert.equal(last.canResolve, false, 'resolveCommit needs now > deadline');

  const after = ev({ nowSeconds: DEADLINE + 1n });
  assert.equal(after.status, 'FORFEITABLE');
  assert.equal(after.canReveal, false);
  assert.equal(after.canResolve, true);
  assert.equal(after.resolveOutcome, 'forfeit');
  assert.equal(after.closedAgo, 1n);
  assert.match(after.revealNote, /RevealWindowClosed/);
});

test('evaluateCommit: closed bond or changed verifier code is refundable and blocks reveal', () => {
  const closed = ev({ nowSeconds: MATURES + 10n, bond: { state: 4n, closedAt: MATURES + 5n } });
  assert.equal(closed.status, 'REFUNDABLE');
  assert.equal(closed.canReveal, false);
  assert.equal(closed.canResolve, true);
  assert.equal(closed.resolveOutcome, 'refund');
  assert.match(closed.revealNote, /NotSlashable or VerifierCodeChanged/);
  // closed exactly at the deadline still refunds; one second later it does not (the window was already lost)
  assert.equal(ev({ nowSeconds: DEADLINE + 50n, bond: { state: 4n, closedAt: DEADLINE } }).status, 'REFUNDABLE');
  assert.equal(ev({ nowSeconds: DEADLINE + 50n, bond: { state: 4n, closedAt: DEADLINE + 1n } }).status, 'FORFEITABLE');
  // verifier code changed even while still maturing
  const v = ev({ nowSeconds: COMMITTED + 1n, verifierChanged: true });
  assert.equal(v.status, 'REFUNDABLE');
  assert.equal(v.canResolve, true);
  assert.equal(v.canReveal, false);
});

test('evaluateCommit: no record, and a bond id that does not match the record', () => {
  const none = ev({ commit: { bondId: 0n, deposit: 0n, committedAt: 0n } });
  assert.equal(none.status, 'NOT_FOUND');
  assert.equal(none.exists, false);
  assert.equal(none.canReveal, false);
  assert.equal(none.canResolve, false);
  assert.deepEqual(lookupRows(none), [['Record', 'none found']]);
  assert.equal(ev({ commit: null }).status, 'NOT_FOUND');

  const mismatch = ev({ bondId: 6n, nowSeconds: DEADLINE + 1n });
  assert.equal(mismatch.status, 'FORFEITABLE');
  assert.equal(mismatch.bondMismatch, true);
  assert.equal(mismatch.canResolve, false, 'resolveCommit reverts NoSuchCommit for another bond');
  assert.equal(mismatch.canReveal, false);
  const match = ev({ bondId: 5n, nowSeconds: DEADLINE + 1n });
  assert.equal(match.bondMismatch, false);
  assert.equal(match.canResolve, true);
});

test('lookupRows: deposit, commit time, deadline and both actions are described', () => {
  const rows = new Map(lookupRows(ev({ nowSeconds: MATURES + 60n, bond: { state: 1n, closedAt: 0n } })));
  assert.match(rows.get('Record'), /exists/);
  assert.match(rows.get('Bond'), /^#5 \(ACTIVE\)$/);
  assert.match(rows.get('Deposit'), /0\.01 \(native token\) \(raw 10000000000000000 wei\)/);
  assert.match(rows.get('Committed at'), /1970-01-01 02:46:40 UTC \(raw 10000\)/);
  assert.match(rows.get('Reveal deadline (inclusive)'), /\(raw 97000\)/);
  assert.match(rows.get('Evaluated at block time'), /\(raw 10660\)/);
  assert.match(rows.get('Reveal (hunter)'), /^Possible now: 23h 59m left/);
  assert.match(rows.get('Resolve (anyone can call)'), /CommitStillLive/);
  assert.ok(![...rows.values()].some((v) => /undefined|NaN|\[object/.test(v)));
});

test('buildLookupCommands: reveal only while revealable, resolve only while resolvable, never a key', () => {
  const cmds = (o, more = { claimParams: H1 }) => buildLookupCommands({ registry: REG, evaluation: ev(o), hunter: HUNTER.toLowerCase(), commitHash: HASH, ...more });
  const live = cmds({ nowSeconds: MATURES });
  assert.equal(live.resolve, null);
  assert.ok(live.reveal.startsWith('cast send ' + toChecksumAddress(REG) + ' "revealAndFalsify(uint256,bytes,bytes32)" 5 '));
  assert.match(live.reveal, /--gas-limit 500000 /);
  assert.equal(REVEAL_GAS, 500000);
  assert.match(live.reveal, /--account <keystore> --rpc-url https:\/\/rpc\.example\.org$/);
  assert.match(live.reveal, /"\$\(jq -r \.proofHex <path\/to\/your-commit-backup\.json>\)" "\$\(jq -r \.salt <path\/to\/your-commit-backup\.json>\)"/);

  // the limit follows the claim and the proof; what is not known is taken at its worst (longest claim)
  assert.match(cmds({ nowSeconds: MATURES }, {}).reveal, /--gas-limit 642000 /);
  assert.match(cmds({ nowSeconds: MATURES }, { claimParams: '0x' + 'ab'.repeat(1024) }).reveal, /--gas-limit 570000 /);
  assert.match(cmds({ nowSeconds: MATURES }, { claimParams: H1, proof: new Uint8Array(12_288).fill(1) }).reveal, /--gas-limit 709000 /);
  // CLI-2: the connected chain id is pinned on every send
  assert.ok(cmds({ nowSeconds: MATURES }, { claimParams: H1, chainId: 8453n }).reveal.endsWith(live.reveal.slice(-60) + ' --chain 8453'));
  assert.ok(cmds({ nowSeconds: DEADLINE + 1n }, { chainId: 8453n }).resolve.endsWith(' --rpc-url https://rpc.example.org --chain 8453'));

  const maturing = cmds({ nowSeconds: MATURES - 1n });
  assert.deepEqual(maturing, { reveal: null, resolve: null });

  const forfeit = cmds({ nowSeconds: DEADLINE + 1n });
  assert.equal(forfeit.reveal, null);
  assert.equal(forfeit.resolve, 'cast send ' + toChecksumAddress(REG) + ' "resolveCommit(uint256,address,bytes32)" 5 ' + HUNTER + ' ' + HASH + ' --account <keystore> --rpc-url https://rpc.example.org');

  for (const c of [live.reveal, forfeit.resolve]) {
    assert.ok(!/--private-key|--mnemonic|--ledger|--interactive/.test(c), 'no key material flag');
    assert.ok(!/0x[0-9a-fA-F]{200}/.test(c), 'no proof bytes inlined');
  }
  assert.deepEqual(cmds({ nowSeconds: DEADLINE + 1n, bondId: 9n }), { reveal: null, resolve: null }, 'bond mismatch prints nothing');
  assert.deepEqual(buildLookupCommands({ registry: REG, evaluation: ev({ commit: null }), hunter: HUNTER, commitHash: HASH }), { reveal: null, resolve: null });
  assert.throws(() => buildLookupCommands({ registry: 'nope', evaluation: ev(), hunter: HUNTER, commitHash: HASH }), TypeError);
  assert.throws(() => buildLookupCommands({ registry: REG, evaluation: ev(), hunter: HUNTER + '; rm -rf', commitHash: HASH }), TypeError);
  assert.throws(() => buildLookupCommands({ registry: REG, evaluation: ev(), hunter: HUNTER, commitHash: HASH + '00' }), TypeError);
});

test('blockSkewSeconds: positive when the block is older than the wall clock', () => {
  assert.equal(blockSkewSeconds(1000n, 1700n), 700n);
  assert.ok(blockSkewSeconds(1000n, 1000n + BLOCK_SKEW_WARN_SECONDS) <= BLOCK_SKEW_WARN_SECONDS);
  assert.equal(blockSkewSeconds(null, 5n), null);
  assert.equal(blockSkewSeconds(5n, 5), null);
});

test('REVEAL_GAS has one definition: views.js re-exports commit-lookup.js', () => {
  assert.equal(VIEWS_REVEAL_GAS, REVEAL_GAS);
});

/* ------------------------------------------------------------------ rendered panel */

function panel({ now, closedAt = 0n, verifierHash = H1, record = rec, preset = {}, loadBonds, getCommit, extraInfo = {} } = {}) {
  const calls = [];
  const reader = {
    getCommit: getCommit || (async (hunter, commitHash) => { calls.push({ m: 'getCommit', hunter, commitHash }); return record; }),
    loadBonds: loadBonds || (async ([id]) => { calls.push({ m: 'loadBonds', id }); return [{ id, bond: { state: closedAt ? 4n : 1n, closedAt, verifierCodehash: H1, claimParams: H1 }, verifierCode: { hash: verifierHash, size: 10 } }]; }),
  };
  const ctx = { reader, settings: { chainId: 31337n, registry: REG }, info: { commitMaturity: MATURITY, revealWindow: WINDOW, block: { number: 42n, timestamp: now }, ...extraInfo } };
  const root = renderCommitLookup(ctx, preset);
  const byId = (id) => findAll(root, (n) => n.attrs.id === id)[0];
  const run = async (fields = {}) => {
    byId('hc-bond').value = fields.bond ?? '';
    byId('hc-hunter').value = fields.hunter ?? HUNTER;
    byId('hc-hash').value = fields.hash ?? HASH;
    await fire(findAll(root, (n) => n.attrs.class === 'commit-check-form')[0], 'submit');
    return textOf(byId('hc-out'));
  };
  return { root, byId, run, calls };
}

test('panel: inputs are empty (never auto-filled from the page or URL); only an explicit button copies the bond id', async () => {
  await withFakeDom(async () => {
    const p = panel({ now: MATURES, preset: { bondId: 5n } });
    assert.equal(p.byId('hc-bond').value, '');
    assert.equal(p.byId('hc-hunter').value, '');
    assert.equal(p.byId('hc-hash').value, '');
    const btn = findAll(p.root, (n) => n.tag === 'button' && /^Use bond #5/.test(n.text))[0];
    assert.ok(btn, 'explicit button offered');
    btn.listeners.click[0]();
    assert.equal(p.byId('hc-bond').value, '5');
    assert.equal(findAll(panel({ now: MATURES }).root, (n) => n.tag === 'button' && /^Use bond/.test(n.text)).length, 0, 'no button without a page bond');
    // exactly bond / hunter / hash inputs: no proof, no salt
    const ids = findAll(p.root, (n) => n.tag === 'input' || n.tag === 'textarea').map((n) => n.attrs.id);
    assert.deepEqual(ids, ['hc-bond', 'hc-hunter', 'hc-hash']);
  });
});

/** Run `fn` while the clock of this computer shows `seconds`. */
async function atClock(seconds, fn) {
  mock.timers.enable({ apis: ['Date'], now: Number(seconds) * 1000 });
  try {
    return await fn();
  } finally {
    mock.timers.reset();
  }
}

test('panel: REVEALABLE shows deposit, times, reveal command (gas 500,000, keystore, proof from a file) and no resolve', async () => {
  await withFakeDom(async () => {
    const p = panel({ now: MATURES + 120n });
    const t = await atClock(MATURES + 121n, () => p.run({ bond: '5' }));
    assert.doesNotMatch(t, /SETTLE|SETTLEMENT|left in the reveal window|behind your clock/, 'an ACTIVE bond and a full window: nothing to warn about');
    assert.match(t, /Commit status: REVEALABLE/);
    assert.match(t, /Deposit 0\.01 \(native token\)/);
    assert.match(t, /Reveal deadline \(inclusive\)/);
    assert.match(t, /Possible now: 23h 58m left/);
    assert.match(t, /revealAndFalsify\(uint256,bytes,bytes32\)" 5 "\$\(jq -r \.proofHex <path\/to\/your-commit-backup\.json>\)"/);
    assert.match(t, /--gas-limit 500000 --account <keystore>/);
    assert.match(t, /set the gas limit explicitly to 500,000/);
    assert.ok(!/resolveCommit\(uint256/.test(t), 'no resolve command while the commit is live');
    assert.ok(!/--private-key/.test(t));
    // the only RPC arguments are the hunter and the commit hash (and the bond id read back from the record)
    assert.deepEqual(p.calls[0], { m: 'getCommit', hunter: HUNTER.toLowerCase(), commitHash: HASH });
    assert.deepEqual(p.calls[1], { m: 'loadBonds', id: 5n });
  });
});

test('panel: a settle() that can land before the reveal and a window about to close are warned about, in the words of the tools', async () => {
  await withFakeDom(async () => {
    const show = async (now, unbondReadyAt, holdUntil, clock = now) => {
      const p = panel({ now, loadBonds: async () => [{ id: 5n, bond: { state: 2n, closedAt: 0n, unbondReadyAt, holdUntil, verifierCodehash: H1, claimParams: H1 }, verifierCode: { hash: H1, size: 10 } }] });
      const t = await atClock(clock, () => p.run());
      return { p, t, banners: (level) => findAll(p.byId('hc-out'), (n) => (n.attrs.class || '') === 'banner banner-' + level).map((n) => textOf(n)) };
    };
    // committed one second before unbondReadyAt: the registry held settlement open until the deadline
    const held = await show(MATURES + 5n, COMMITTED + 1n, DEADLINE);
    assert.deepEqual([held.banners('amber'), held.banners('red')], [[], []]);
    assert.match(held.t, /cast send .*revealAndFalsify/);
    // committed at unbondReadyAt: not held
    const open_ = await show(MATURES + 5n, COMMITTED, 0n);
    assert.match(open_.banners('amber').join(), /SETTLE CAN LAND FIRST: .*still publishes the proof and the salt/);
    assert.match(open_.t, /cast send .*revealAndFalsify/, 'waiting cannot help, so the command stays');
    const maturing = await show(COMMITTED + 5n, COMMITTED, COMMITTED + 300n);
    assert.match(maturing.t, /MATURING/);
    assert.match(maturing.banners('amber').join(), /THIS COMMIT DOES NOT HOLD SETTLEMENT OPEN: .*before it matures/);
    // settlement is open already and the commit still matures, also when this clock is ahead of the chain: a reveal now would revert CommitNotMature
    for (const [now, clock] of [[COMMITTED + 5n, COMMITTED + 5n], [MATURES - 1n, MATURES - 1n], [MATURES - 1n, MATURES + 200n]]) {
      const early = await show(now, COMMITTED - 3600n, 0n, clock);
      assert.match(early.t, /Commit status: MATURING/);
      assert.match(early.banners('amber').join(), /SETTLE CAN LAND FIRST: .*Do not reveal before 1970-01-01 02:56:40 UTC/);
      assert.doesNotMatch(early.t, /reveal at once|cast send/, `block ${now}, clock ${clock}`);
    }
    assert.match(open_.t, /reveal at once/, 'only a commit that the registry accepts now');
  });
});

test('panel: the end of the reveal window is judged by the later of the block and this clock, as in judgeReveal: at it no command and no export', async () => {
  await withFakeDom(async () => {
    const mine = { bondId: 5n, hunter: HUNTER.toLowerCase(), commitHash: HASH, proof: new Uint8Array(3), salt: H2 };
    const show = async (block, clock) => {
      const p = panel({ now: block, preset: { local: { secretName: () => null, commitment: () => mine } } });
      const t = await atClock(clock, () => p.run());
      const banners = (level) => findAll(p.byId('hc-out'), (n) => (n.attrs.class || '') === 'banner banner-' + level).map((n) => textOf(n)).join();
      return { t, amber: banners('amber'), red: banners('red') };
    };
    for (const [block, clock, by] of [
      [DEADLINE - 100n, DEADLINE, /by this computer's clock/], [DEADLINE - 100n, DEADLINE + 50n, /by this computer's clock/], [DEADLINE, DEADLINE - 100n, /by the newest block of the endpoint \(42\)/],
    ]) {
      const r = await show(block, clock);
      assert.match(r.t, /REVEALABLE/, 'the registry would accept it in the block that was read');
      assert.match(r.red, by);
      assert.match(r.red, /a reveal sent now reverts and still publishes the proof/);
      assert.doesNotMatch(r.t, /cast send|Unsigned/, `block ${block}, clock ${clock}`);
      assert.ok(r.t.indexOf('TOO LATE') < r.t.indexOf('Commit status:'), 'before the status, which speaks of the block');
    }
    for (const [block, clock] of [[DEADLINE - 1n, DEADLINE - 100n], [DEADLINE - 599n, DEADLINE - 599n], [DEADLINE - 700n, DEADLINE - 599n]]) {
      const r = await show(block, clock);
      assert.match(r.amber, /only .* left in the reveal window/);
      assert.match(r.t, /cast send .*revealAndFalsify.*Unsigned reveal transaction/);
      assert.doesNotMatch(r.t, /TOO LATE/);
    }
    assert.doesNotMatch((await show(DEADLINE - 700n, DEADLINE - 600n)).t, /left in the reveal window/);
  });
});

test('panel: the popper-tx command it names is complete and names a check, because export refuses a reveal without one', async () => {
  await withFakeDom(async () => {
    const t = await atClock(MATURES + 5n, () => panel({ now: MATURES + 5n }).run());
    assert.ok(t.includes(`node tools/popper-tx.mjs export revealAndFalsify --registry ${toChecksumAddress(REG)} --chain 31337 --backup <file> --out <new file> --rpc <url>`), t);
    assert.match(t, /node tools\/popper-cli\.mjs hunter reveal --backup <file> --rpc <url>/);
  });
});

test('panel: FORFEITABLE and REFUNDABLE print the resolve command; MATURING prints none', async () => {
  await withFakeDom(async () => {
    const resolveRe = new RegExp('cast send ' + toChecksumAddress(REG) + ' "resolveCommit\\(uint256,address,bytes32\\)" 5 ' + HUNTER + ' ' + HASH + ' --account <keystore>');
    const forfeit = await panel({ now: DEADLINE + 1n }).run();
    assert.match(forfeit, /FORFEITABLE/);
    assert.match(forfeit, resolveRe);
    assert.ok(!/revealAndFalsify\(uint256/.test(forfeit));
    const refund = await panel({ now: MATURES + 10n, closedAt: MATURES + 5n }).run();
    assert.match(refund, /REFUNDABLE/);
    assert.match(refund, resolveRe);
    const changed = await panel({ now: COMMITTED + 1n, verifierHash: H2 }).run();
    assert.match(changed, /REFUNDABLE/);
    assert.match(changed, /verifier code changed/);
    const maturing = await panel({ now: MATURES - 1n }).run();
    assert.match(maturing, /MATURING/);
    assert.match(maturing, /Not yet: opens at/);
    assert.ok(!/cast send/.test(maturing));
  });
});

test('panel: no record, wrong bond id, unreadable bond state, bad inputs and a stale block all fail safe', async () => {
  await withFakeDom(async () => {
    const none = await panel({ now: MATURES, record: { bondId: 0n, deposit: 0n, committedAt: 0n } }).run();
    assert.match(none, /NOT_FOUND/);
    assert.ok(!/cast send/.test(none));

    const wrong = await panel({ now: DEADLINE + 1n }).run({ bond: '6' });
    assert.match(wrong, /BOND MISMATCH: this record belongs to bond #5, not the bond #6/);
    assert.ok(!/cast send/.test(wrong));

    // fail closed: the bond state / verifier code is unavailable, so no phase and no command is claimed
    const blind = await panel({ now: DEADLINE + 1n, loadBonds: async () => [{ id: 5n, bond: null, verifierCode: null }] }).run();
    assert.match(blind, /Cannot verify commit status/);
    assert.ok(!/FORFEITABLE|REVEALABLE|cast send/.test(blind));
    // ... but the block and its age are named, as in every other answer
    for (const view of [{ bond: null, verifierCode: null }, { bond: { state: 1n, closedAt: 0n, verifierCodehash: H1 }, verifierCode: null }]) {
      const t = await panel({ now: BigInt(NOW), loadBonds: async () => [{ id: 5n, ...view }], extraInfo: { sources: 1 } }).run();
      assert.match(t, /Cannot verify commit status/);
      assert.match(t, /As of block 42 \(2027-01-15 08:00:00 UTC, [^)]+\); one RPC endpoint, not cross-checked\./);
    }
    assert.match(blind, /As of block 42 .*behind your clock/);

    const badHunter = await panel({ now: MATURES }).run({ hunter: HUNTER.replace('C51812dc', 'c51812dc') });
    assert.match(badHunter, /bad EIP-55 checksum/);
    const badBond = await panel({ now: MATURES }).run({ bond: 'abc' });
    assert.match(badBond, /Bond id must be a positive integer/);

    // the pinned block is far behind the wall clock (this fixture is in 1970): warn that the phase may have moved on
    const stale = await panel({ now: MATURES }).run();
    assert.match(stale, /behind your clock/);

    const noWindow = await panel({ now: MATURES, extraInfo: { revealWindow: null } }).run();
    assert.match(noWindow, /REVEAL_WINDOW could not be read/);
  });
});

test('panel: RPC failure and endpoint disagreement are surfaced, hostile text is only ever text', async () => {
  await withFakeDom(async () => {
    const failed = await panel({ now: MATURES, getCommit: async () => { throw new Error('boom\n<img src=x onerror=alert(1)>'); } }).run();
    assert.match(failed, /CHECK FAILED/);
    const dis = Object.assign(new Error('two RPC endpoints returned different commit records'), { name: 'SourceDisagreement' });
    let flagged = false;
    const root = renderCommitLookup({ reader: { getCommit: async () => { throw dis; } }, settings: { chainId: 31337n, registry: REG }, info: { commitMaturity: MATURITY, revealWindow: WINDOW }, onDisagreement: () => { flagged = true; } });
    findAll(root, (n) => n.attrs.id === 'hc-hunter')[0].value = HUNTER;
    findAll(root, (n) => n.attrs.id === 'hc-hash')[0].value = HASH;
    await fire(findAll(root, (n) => n.attrs.class === 'commit-check-form')[0], 'submit');
    const out = findAll(root, (n) => n.attrs.id === 'hc-out')[0];
    assert.match(textOf(out), /RPC DISAGREE/);
    assert.ok(flagged);
    assert.ok(findAll(out, (n) => (n.attrs.class || '').includes('banner-red')).length >= 1);
  });
});

test('hunt page integration: renderHunt embeds the lookup panel exactly once', async () => {
  await withFakeDom(async () => {
    const ctx = { reader: {}, settings: { chainId: 31337n, registry: REG }, info: { commitMaturity: MATURITY, revealWindow: WINDOW } };
    const root = renderHunt(ctx, { bondId: 5n });
    assert.equal(findAll(root, (n) => n.attrs.class === 'commit-check').length, 1);
    assert.equal(findAll(root, (n) => n.attrs.id === 'hc-bond').length, 1);
  });
});

test('source: views-commit.js and commit-lookup.js stay textContent-only and never hold a key, signer or wallet call', () => {
  for (const f of ['commit-lookup.js', 'views-commit.js']) {
    const src = readFileSync(new URL('../js/' + f, import.meta.url), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|\.style\b|setAttribute\('style'/.test(src), f + ': no HTML sink, eval or inline style');
    assert.ok(!/ethereum|window\.|eth_sendTransaction|eth_sendRawTransaction|eth_sign|personal_sign|--private-key/.test(src), f + ': no wallet, signing or send');
    assert.ok(!/fetch\(|XMLHttpRequest|WebSocket|sendBeacon/.test(src), f + ': makes no network call of its own');
  }
});

/* ------------------------------------------------------------------ CJ-1: the lookup reads the newest block, not the pinned one */

const NOW = 1_800_000_000;

/** The lookup on real readers and fake nodes: a test moves `chain` ({latest, timestamp, commits}) on after the page connected. */
async function livePanel({ chain, nodes = [{}], preset = {} }) {
  const sent = [];
  const sources = new Sources(liveClients(chain, nodes, sent).map((client) => new RegistryReader(client, NODE_REG)));
  const info = await sources.connect();
  let disagreements = 0;
  const ctx = { reader: sources, info, settings: { chainId: 31337n, registry: NODE_REG }, onDisagreement: () => { disagreements++; } };
  const root = renderCommitLookup(ctx, preset);
  const byId = (id) => findAll(root, (n) => n.attrs.id === id)[0];
  const run = async (hash = HASH, hunter = HUNTER) => {
    byId('hc-hunter').value = hunter;
    byId('hc-hash').value = hash;
    await fire(findAll(root, (n) => n.attrs.class === 'commit-check-form')[0], 'submit');
    return textOf(byId('hc-out'));
  };
  return { root, byId, run, ctx, sent, disagreements: () => disagreements };
}
const chainAt = (over = {}) => ({ latest: 5n, timestamp: Math.floor(Date.now() / 1000), commits: {}, ...over });
const commitAt = (t, bondId = 1n) => ({ [HASH]: { bondId, deposit: 10n ** 16n, committedAt: BigInt(t) } });

test('CJ-1: a commit mined after the page connected is found, on one endpoint and on two, and the block and its age are named', async () => {
  await withFakeDom(async () => {
    for (const nodes of [[{}], [{}, {}]]) {
      const chain = chainAt();
      const p = await livePanel({ chain, nodes });
      const before = await p.run();
      assert.match(before, /NOT_FOUND/);
      assert.match(before, /As of block 5 \(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC, \d+s old\)/, 'the block and its age, also when nothing was found');
      assert.match(before, /A commit mined after that block is not visible yet/);
      assert.match(before, /Do not commit again/);
      // the hunter sends the commit; the page is still the one that connected at block 5
      chain.latest = 9n;
      chain.commits = commitAt(chain.timestamp - 60);
      const after = await p.run();
      assert.match(after, /MATURING/);
      assert.match(after, /As of block 9 /);
      assert.match(after, nodes.length === 2 ? /the same on both RPC endpoints/ : /one RPC endpoint, not cross-checked/);
      assert.equal(p.ctx.reader.block.number, 5n, 'the rest of the page stays pinned');
      // the phase follows the chain, not the connect time
      chain.latest = 10n;
      chain.commits = commitAt(chain.timestamp - 700);
      assert.match(await p.run(), /REVEALABLE/);
      assert.equal(p.disagreements(), 0);
    }
  });
});

test('a commit against a bond whose vault or token tells each endpoint something else: said in red, and the reveal command stays', async () => {
  await withFakeDom(async () => {
    const chain = chainAt();
    chain.commits = commitAt(chain.timestamp - 700);
    for (const [part, second] of [['slashable', { consts: { live: 2 } }], ['token', { decimals: '0x' + '12'.padStart(64, '0') }], [null, {}]]) {
      const p = await livePanel({ chain, nodes: [{}, second] });
      const t = await p.run();
      const red = findAll(p.byId('hc-out'), (n) => n.attrs.class === 'banner banner-red').map(textOf);
      if (part) assert.ok(red.length === 1 && red[0].startsWith(`THE TWO RPC ENDPOINTS DIFFER ABOUT THIS BOND: ${part} not shown.`) && red[0].endsWith('What a reveal would pay is unknown.'), t);
      else assert.deepEqual(red, []);
      assert.match(t, /REVEALABLE/);
      assert.match(t, /revealAndFalsify/);
    }
  });
});

test('CJ-1: two endpoints are read at one common block, and a different record turns the whole session red', async () => {
  await withFakeDom(async () => {
    const chain = chainAt();
    chain.latest = 9n;
    chain.commits = commitAt(chain.timestamp - 60);
    // the second endpoint is two blocks behind: both are asked at ITS head
    const lagging = await livePanel({ chain, nodes: [{}, { latest: 7n }] });
    assert.match(await lagging.run(), /As of block 7 /);
    const getCommit = lagging.sent.filter((b) => b.includes(HASH.slice(2)));
    assert.equal(getCommit.length, 2);
    for (const b of getCommit) assert.ok(b.includes('"0x7"'), 'asked at the common block');

    const split = await livePanel({ chain, nodes: [{}, { commits: commitAt(1) }] });
    assert.equal(split.ctx.reader.agreement.level, 'ok');
    const t = await split.run();
    assert.match(t, /RPC DISAGREE/);
    assert.match(t, /different commit records/);
    assert.equal(split.disagreements(), 1);
    assert.equal(split.ctx.reader.agreement.level, 'red', 'the verdict of the page reads the agreement of its own sources');
  });
});

test('CJ-1: a second endpoint that fails is named, another chain is refused, and no command is printed for it', async () => {
  await withFakeDom(async () => {
    const chain = chainAt({ commits: commitAt(Math.floor(Date.now() / 1000) - 700) });
    const second = {};
    const p = await livePanel({ chain, nodes: [{}, second] });
    second.latestOnly = true; // it stops serving pinned reads after the page connected
    const t = await p.run();
    assert.match(t, /REVEALABLE/);
    assert.match(t, /NOT FULLY CROSS-CHECKED/);
    assert.doesNotMatch(t, /the same on both RPC endpoints/);

    const q = await livePanel({ chain });
    chain.chainIdHex = '0x1';
    const other = await q.run();
    assert.match(other, /now reports chain 1/);
    assert.doesNotMatch(other, /REVEALABLE|cast send/);
  });
});

test('a read behind the status that only one endpoint answered is named next to it, as popper-cli counts it; other gaps are not', async () => {
  await withFakeDom(async () => {
    const chain = chainAt({ commits: commitAt(Math.floor(Date.now() / 1000) - 700) });
    const alerts = async (second) => {
      const p = await livePanel({ chain, nodes: [{}, second] });
      const t = await p.run();
      assert.match(t, /REVEALABLE/);
      return findAll(p.byId('hc-out'), (n) => n.attrs.role === 'alert').map((n) => textOf(n)).join();
    };
    for (const [second, named] of [
      [{ failCalls: ['COMMIT_MATURITY'] }, 'registry constants (named above)'], [{ failCalls: ['REVEAL_WINDOW'] }, 'registry constants (named above)'],
      [{ codeFails: [NODE_REG] }, 'registry code'], [{ failCalls: ['getBond'] }, 'bond, verifierCode'],
    ]) {
      assert.ok((await alerts(second)).includes(`NOT FULLY CROSS-CHECKED: ${named} could not be read from one of the two RPC endpoints`), JSON.stringify(second));
    }
    assert.equal(await alerts({ failCalls: ['slashableAssets'] }), '', 'the claimant chooses the vault: it does not decide when to reveal');
    assert.equal(await alerts({}), '');
  });
});

test('CJ-1: the lookup sends the hunter and the commit hash only; a pasted salt, proof or proofDigest is refused before any request (D23)', async () => {
  await withFakeDom(async () => {
    const secrets = { ['0x' + '5a'.repeat(32)]: 'salt', ['0x' + '5b'.repeat(32)]: 'proofDigest' };
    const p = await livePanel({ chain: chainAt(), preset: { local: { secretName: (v) => secrets[v] || null, commitment: () => null } } });
    const connected = p.sent.length;
    for (const [value, name] of Object.entries(secrets)) {
      const t = await p.run('0x' + value.slice(2).toUpperCase());
      assert.match(t, new RegExp('That is your ' + name + ', not the commit hash'));
      assert.match(t, /Nothing was sent/);
      assert.ok(!t.toLowerCase().includes(value.slice(2)), 'and it is not echoed');
    }
    assert.equal(p.sent.length, connected, 'no request was made');
    await p.run();
    assert.ok(p.sent.length > connected);
    assert.ok(p.sent.join().includes(HASH.slice(2)) && !Object.keys(secrets).some((v) => p.sent.join().includes(v.slice(2))));
  });
});

test('CJ-7: a slow answer never replaces the result of a later check, and editing the fields clears the shown result', async () => {
  await withFakeDom(async () => {
    const waiting = [];
    const p = panel({ now: BigInt(NOW), getCommit: (hunter, commitHash) => new Promise((resolve) => waiting.push({ commitHash, resolve })) });
    const form = findAll(p.root, (n) => n.attrs.class === 'commit-check-form')[0];
    const submit = (hash) => {
      p.byId('hc-hunter').value = HUNTER;
      p.byId('hc-hash').value = hash;
      return fire(form, 'submit');
    };
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const first = submit(HASH);
    await tick();
    const second = submit('0x' + '99'.repeat(32));
    await tick();
    assert.deepEqual(waiting.map((w) => w.commitHash), [HASH, '0x' + '99'.repeat(32)]);
    waiting[1].resolve({ bondId: 0n, deposit: 0n, committedAt: 0n });
    await second;
    waiting[0].resolve({ bondId: 5n, deposit: 1n, committedAt: BigInt(NOW - 700) });
    await first;
    assert.match(textOf(p.byId('hc-out')), /NOT_FOUND/);
    assert.doesNotMatch(textOf(p.byId('hc-out')), /REVEALABLE/);
    fire(form, 'input');
    assert.doesNotMatch(textOf(p.byId('hc-out')), /NOT_FOUND/);
    assert.match(textOf(p.byId('hc-out')), /check again/);
    // an answer that arrives after an edit is dropped too
    const third = submit(HASH);
    await tick();
    fire(form, 'input');
    waiting[2].resolve({ bondId: 5n, deposit: 1n, committedAt: BigInt(NOW - 700) });
    await third;
    assert.doesNotMatch(textOf(p.byId('hc-out')), /REVEALABLE/);
  });
});

test('an export that cannot be built never hides the commit status and the command next to it', async () => {
  await withFakeDom(async () => {
    const own = { bondId: 1n, hunter: HUNTER.toLowerCase(), commitHash: HASH, proof: new Uint8Array(65_537).fill(0xa7), salt: '0x' + '5a'.repeat(32) };
    const p = await livePanel({ chain: chainAt({ commits: commitAt(Math.floor(Date.now() / 1000) - 700) }), preset: { local: { secretName: () => null, commitment: () => own } } });
    const t = await p.run();
    assert.match(t, /Commit status: REVEALABLE/);
    assert.match(t, /cast send .*revealAndFalsify/);
    assert.match(t, /could not be built: Proof must be .* at most 65536 bytes/);
    assert.doesNotMatch(t, /CHECK FAILED/);
  });
});

test('the reveal is exported from the lookup only for a matured commit that this page computed itself, and shows nothing secret until asked', async () => {
  await withFakeDom(async () => {
    const proof = new Uint8Array(1500).fill(0xa7);
    const salt = '0x' + '5a'.repeat(32);
    const mine = { bondId: 1n, hunter: HUNTER.toLowerCase(), commitHash: HASH, proof, salt };
    const now = Math.floor(Date.now() / 1000);
    const show = async (commitment, age) => {
      const p = await livePanel({ chain: chainAt({ commits: commitAt(now - age) }), preset: { local: { secretName: () => null, commitment: () => commitment } } });
      return { t: await p.run(), out: p.byId('hc-out') };
    };
    const { t, out } = await show(mine, 700);
    assert.match(t, /Unsigned transaction: revealAndFalsify/);
    assert.ok(!t.includes('a7a7a7a7') && !t.includes('5a5a5a5a'), 'neither the proof nor the salt is in the page');
    assert.match(t, /--gas-limit 5\d\d000 --account <keystore> --rpc-url https:\/\/rpc\.example\.org --chain 31337/);
    assert.doesNotMatch(t, /--gas-limit 500000 /, 'the known proof length is part of the limit');
    const reveal = findAll(out, (n) => n.tag === 'button' && n.text === 'Show secret reveal data')[0];
    reveal.listeners.click[0]();
    assert.ok(textOf(out).includes('a7a7a7a7'));

    for (const [name, commitment, age] of [
      ['not matured', mine, 60],
      ['window over', mine, 600 + 86400 + 60],
      ['no commitment on this page', null, 700],
      ['another hash', { ...mine, commitHash: '0x' + '11'.repeat(32) }, 700],
      ['another bond', { ...mine, bondId: 2n }, 700],
      ['another hunter', { ...mine, hunter: '0x' + '01'.repeat(20) }, 700],
    ]) {
      assert.doesNotMatch((await show(commitment, age)).t, /Unsigned transaction: revealAndFalsify/, name);
    }
  });
});
