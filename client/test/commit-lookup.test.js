// commit-lookup.test.js - focused functional tests of the hunt panel's commit-status lookup: input parsing (EIP-55), the
// exact reveal / resolve rules at the contract's boundary seconds, the described rows, the printed `cast` commands, and the
// rendered panel under a fake DOM (no auto-fill, read-only RPC arguments, fail closed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  REVEAL_GAS, BLOCK_SKEW_WARN_SECONDS, parseLookupInput, evaluateCommit, lookupRows, buildLookupCommands, blockSkewSeconds,
} from '../js/commit-lookup.js';
import { renderCommitLookup } from '../js/views-commit.js';
import { renderHunt, REVEAL_GAS as VIEWS_REVEAL_GAS } from '../js/views.js';
import { toChecksumAddress } from '../js/address.js';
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
  const cmds = (o) => buildLookupCommands({ registry: REG, evaluation: ev(o), hunter: HUNTER.toLowerCase(), commitHash: HASH });
  const live = cmds({ nowSeconds: MATURES });
  assert.equal(live.resolve, null);
  assert.ok(live.reveal.startsWith('cast send ' + toChecksumAddress(REG) + ' "revealAndFalsify(uint256,bytes,bytes32)" 5 '));
  assert.match(live.reveal, /--gas-limit 500000 /);
  assert.equal(REVEAL_GAS, 500000);
  assert.match(live.reveal, /--account <keystore> --rpc-url https:\/\/rpc\.example\.org$/);
  assert.match(live.reveal, /"\$\(jq -r \.proofHex <path\/to\/your-commit-backup\.json>\)" "\$\(jq -r \.salt <path\/to\/your-commit-backup\.json>\)"/);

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
    loadBonds: loadBonds || (async ([id]) => { calls.push({ m: 'loadBonds', id }); return [{ id, bond: { state: closedAt ? 4n : 1n, closedAt, verifierCodehash: H1 }, verifierCode: { hash: verifierHash, size: 10 } }]; }),
  };
  const ctx = { reader, settings: { chainId: 31337n, registry: REG }, info: { commitMaturity: MATURITY, revealWindow: WINDOW, block: { timestamp: now }, ...extraInfo } };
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

test('panel: REVEALABLE shows deposit, times, reveal command (gas 500,000, keystore, proof from a file) and no resolve', async () => {
  await withFakeDom(async () => {
    const p = panel({ now: MATURES + 120n });
    const t = await p.run({ bond: '5' });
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
