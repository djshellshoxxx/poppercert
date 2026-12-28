// ext-read.test.js - the HuntPool and HuntCommitEscrow read model over a scripted node (phases, unknown values, hostile
// answers, two endpoints), and once against real contracts on a local anvil.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as extRead from '../js/ext-read.js';
import { readHuntPool, readHuntEscrow, huntPhase, predictHuntEscrow, HUNT_LIMITS, HUNT_PHASES, ExtReadError, ETH_CREDITS_FN } from '../js/ext-read.js';
import { buildExtensionTx, extFunction, HUNT_ESCROW_ABI, HUNT_MAX_AMOUNT, EXTENSION_ACTIONS, RevealNotExportedError } from '../js/ext-tx-export.js';
import { HUNT_POOL_ABI, ERC20_ABI } from '../js/extensions-abi.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { RegistryReader, hashCode } from '../js/registry.js';
import { Sources, SourceDisagreement } from '../js/sources.js';
import { RpcClient, RpcError } from '../js/rpc.js';
import { encode, encodeCall, selector, signature } from '../js/abi.js';
import { bytesToHex } from '../js/bytes.js';
import { proofDigestOf, commitHashLocal } from '../js/commit.js';
import { predictEscrow } from '../../tools/popper-pools.mjs';
import { foundryTestEnv } from '../../tools/lib/test-env.mjs';

const a = (n) => '0x' + n.toString(16).padStart(2, '0').repeat(20);
const [REG, POOL, TOKEN, VAULT, VERIFIER, ME, OTHER] = [0xaa, 0xb1, 0xc1, 0xd1, 0xe1, 0x01, 0x02].map(a);
const ZERO = '0x' + '0'.repeat(40);
const NONCE = '0x' + '77'.repeat(32);
const HASH = '0x' + 'ab'.repeat(32);
const NOW = 1_000_000n;
const CODE = '0x6001';
const DEPOSIT = 10n ** 16n;
const ESCROW = predictHuntEscrow({ pool: POOL, registry: REG, bondId: 3n, owner: ME, nonce: NONCE });

const FNS = [...HUNT_POOL_ABI, ...HUNT_ESCROW_ABI, ...REGISTRY_ABI, ...ERC20_ABI, ETH_CREDITS_FN].filter((i) => i.type === 'function');
const BOND = {
  claimant: OTHER, state: 1n, createdAt: 100n, unbondReadyAt: 0n, unbondingPeriod: 1209600n, holdUntil: 0n, challengeDeadline: 0n, scdCheckpoint: 100n, closedAt: 0n,
  lastSkimAt: 100n, trancheBps: 0n, vault: VAULT, verifier: VERIFIER, asset: TOKEN, commitDepositWei: DEPOSIT, verifierCodehash: hashCode(CODE).hash,
  specHash: '0x' + '22'.repeat(32), shares: 5n, principalAssets: 1_000_000n, baselineAssets: 1_000_000n, scdAccum: 0n, claimParams: '0x',
};

/** What the scripted chain answers, by contract and function name. Override with {'pool.winner': [..], bond: {..}}. */
function world(over = {}) {
  const { bond = {}, code = {}, ...answers } = over;
  return {
    code: { [REG]: CODE, [POOL]: CODE, [TOKEN]: CODE, [VERIFIER]: CODE, [ESCROW]: CODE, ...code },
    answers: {
      [`${REG}.bondCount`]: [3n], [`${REG}.COMMIT_MATURITY`]: [600n], [`${REG}.REVEAL_WINDOW`]: [86400n], [`${REG}.getBond`]: [{ ...BOND, ...bond }],
      [`${REG}.getCommit`]: [{ bondId: 0n, deposit: 0n, committedAt: 0n }], [`${REG}.ethCredits`]: [0n],
      [`${POOL}.REGISTRY`]: [REG], [`${POOL}.BOND_ID`]: [3n], [`${POOL}.BOUNTY_TOKEN`]: [TOKEN], [`${POOL}.DEADLINE`]: [NOW + 5000n], [`${POOL}.BOND_VAULT`]: [VAULT],
      [`${POOL}.winner`]: [ZERO], [`${POOL}.winningEscrow`]: [ZERO], [`${POOL}.bountyClaimed`]: [false], [`${POOL}.holdUntil`]: [0n], [`${POOL}.totalPledged`]: [500n],
      [`${POOL}.poolRegistryShares`]: [0n], [`${POOL}.canRefund`]: [false], [`${POOL}.pledges`]: [200n], [`${POOL}.escrowOf`]: [ZERO], [`${POOL}.predictCommitter`]: [ESCROW],
      [`${POOL}.getPoolCommit`]: [{ owner: ZERO, deposit: 0n, committedAt: 0n, commitHash: '0x' + '00'.repeat(32) }], [`${POOL}.ethCreditOf`]: [0n],
      [`${TOKEN}.balanceOf`]: [500n],
      [`${ESCROW}.REGISTRY`]: [REG], [`${ESCROW}.BOND_ID`]: [3n], [`${ESCROW}.POOL`]: [POOL], [`${ESCROW}.OWNER`]: [ME], [`${ESCROW}.committed`]: [true],
      ...Object.fromEntries(Object.entries(answers).map(([k, v]) => [k.replace(/^pool\./, POOL + '.').replace(/^reg\./, REG + '.').replace(/^esc\./, ESCROW + '.').replace(/^token\./, TOKEN + '.'), v])),
    },
  };
}
const FAIL = Symbol('node error');
const REVERT = Symbol('revert');
const JUNK = Symbol('junk');

/** A real RpcClient over that world. Unknown calls revert. `seen` collects every request body. */
function client(w, { url = 'https://rpc.example', seen = [], timestamp = NOW } = {}) {
  const handle = ({ id, method, params }) => {
    const ok = (result) => ({ jsonrpc: '2.0', id, result });
    const err = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (method === 'eth_chainId') return ok('0x7a69');
    if (method === 'eth_getBlockByNumber') return ok({ number: '0x5', hash: '0x' + '05'.repeat(32), timestamp: '0x' + timestamp.toString(16) });
    if (method === 'eth_getCode') return w.code[params[0]] === FAIL ? err(-32000, 'upstream timeout') : ok(w.code[params[0]] ?? '0x');
    const { to, data } = params[0];
    const f = FNS.find((x) => selector(x) === data.slice(0, 10) && `${to}.${x.name}` in w.answers);
    if (!f) return err(3, 'execution reverted');
    const v = w.answers[`${to}.${f.name}`];
    if (v === FAIL) return err(-32000, 'upstream timeout');
    if (v === REVERT) return err(3, 'execution reverted');
    if (v === JUNK) return ok('0x' + 'ff'.repeat(5));
    return ok(bytesToHex(encode(f.outputs, v)));
  };
  return new RpcClient(url, {
    fetch: async (_u, init) => {
      seen.push(init.body);
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify(Array.isArray(body) ? body.map(handle) : handle(body)));
    },
  });
}
async function reader(w, opts) {
  const r = new RegistryReader(client(w, opts), REG);
  await r.connect();
  return r;
}
const read = async (over, opts = {}, net) => readHuntPool(await reader(world(over), net), POOL, opts);
const can = (m, action) => m.actions.find((x) => x.action === action);
const committed = (at = NOW - 700n) => ({
  'pool.escrowOf': [ESCROW], 'pool.getPoolCommit': [{ owner: ME, deposit: DEPOSIT, committedAt: at, commitHash: HASH }],
  'reg.getCommit': [{ bondId: 3n, deposit: DEPOSIT, committedAt: at }], 'pool.holdUntil': [at + 87_000n],
});
const mine = { account: ME, nonce: NONCE };

test('what this module relies on in read-only files still exists', () => {
  assert.equal(typeof RegistryReader.prototype._many, 'function');
  assert.equal(typeof RegistryReader.prototype.codeInfo, 'function');
  assert.equal(typeof Sources.prototype._red, 'function');
  for (const n of ['REGISTRY', 'BOND_ID', 'BOUNTY_TOKEN', 'DEADLINE', 'BOND_VAULT', 'winner', 'winningEscrow', 'bountyClaimed', 'holdUntil', 'totalPledged', 'poolRegistryShares', 'canRefund', 'pledges', 'escrowOf', 'predictCommitter', 'getPoolCommit', 'ethCreditOf']) {
    assert.equal(extFunction(HUNT_POOL_ABI, n).stateMutability, 'view', n);
  }
});

test('open pool: raw values, limits, and what an account can do', async () => {
  const m = await read({}, mine);
  assert.deepEqual([m.phase.phase, m.phase.nextAt, m.unknown, m.contradictions], ['OPEN', NOW + 5001n, [], []]);
  assert.deepEqual([m.totalPledged, m.pledged, m.BOND_ID, m.maxFurtherPledge, m.verifierIntact], [500n, 200n, 3n, HUNT_MAX_AMOUNT - 500n, true]);
  assert.deepEqual(m.actions.filter((x) => x.allowed === true).map((x) => x.action), ['hunt.pledge', 'hunt.commit']);
  assert.ok(m.actions.every((x) => x.allowed === true || x.reason));
  assert.equal(can(m, 'hunt.commit').params.depositWei, DEPOSIT);
  assert.equal(m.limits, HUNT_LIMITS);
  assert.ok(HUNT_LIMITS.some((l) => /not falsified so far/.test(l)) && HUNT_LIMITS.some((l) => /NOT verified/.test(l)));
  assert.equal(m.agreement.crossChecked, false);
});

test('without an account nothing personal is claimed: allowed is null, not false', async () => {
  const m = await read();
  assert.equal(m.pledged, null);
  assert.equal(m.commit, null);
  for (const x of ['hunt.reveal', 'hunt.resolve', 'hunt.withdrawEth', 'hunt.claimBounty', 'hunt.refund']) assert.equal(can(m, x).allowed === true, false, x);
  assert.equal(can(m, 'hunt.reveal').allowed, null);
  assert.equal(can(m, 'hunt.pledge').allowed, true);
});

test('the reveal is a hint only: not exportable, it points at the pools tool, and the builder refuses it', async () => {
  for (const m of [await read(), await read(committed(), mine)]) {
    const reveal = can(m, 'hunt.reveal');
    assert.deepEqual([reveal.exportable, reveal.params, reveal.command], [false, {}, extRead.HUNT_REVEAL_COMMAND]);
    assert.match(reveal.command, /^node tools\/popper-pools\.mjs hunt reveal --backup /);
    for (const a of m.actions) {
      if (a !== reveal) assert.deepEqual([a.exportable, a.command, EXTENSION_ACTIONS.includes(a.action)], [undefined, undefined, true], a.action);
    }
    assert.equal(EXTENSION_ACTIONS.includes(reveal.action), false);
    assert.throws(() => buildExtensionTx({ action: reveal.action, chainId: 31337n, contract: POOL, params: reveal.params, known: m.known }), RevealNotExportedError);
  }
});

test('huntPhase follows the strict and inclusive bounds of the contract', () => {
  const m = { winner: ZERO, DEADLINE: 1000n, holdUntil: 2000n, bond: { state: 1n }, verifierIntact: true };
  const at = (now, over = {}) => huntPhase({ ...m, ...over }, now);
  assert.equal(at(1000n).phase, 'OPEN');
  assert.equal(at(1001n).phase, 'HOLD');
  assert.equal(at(2000n).phase, 'HOLD');
  assert.deepEqual([at(2001n).phase, at(2001n).refundable], ['REFUND', true]);
  assert.equal(at(1001n, { holdUntil: 0n }).phase, 'REFUND');
  assert.equal(at(5n, { bond: { state: 2n } }).phase, 'OPEN');
  for (const state of [3n, 4n]) assert.deepEqual([at(5n, { bond: { state } }).phase, at(5n, { bond: { state } }).refundable], ['REFUND', true]);
  assert.deepEqual([at(5n, { verifierIntact: false }).phase, at(5n, { verifierIntact: false }).entryOpen], ['HOLD', false]);
  assert.equal(at(5n, { verifierIntact: false, holdUntil: 0n }).phase, 'REFUND');
  assert.equal(at(5n, { winner: ME }).phase, 'WON');
  assert.equal(at(5n, { bond: { state: 0n } }).phase, 'INCONSISTENT');
  for (const k of ['winner', 'DEADLINE', 'holdUntil', 'bond', 'verifierIntact']) {
    const p = at(5n, { [k]: null });
    assert.deepEqual([p.phase, p.refundable, p.entryOpen], ['UNKNOWN', null, null], k);
  }
  assert.equal(at(undefined).phase, 'UNKNOWN');
  assert.deepEqual(Object.keys(HUNT_PHASES).sort(), ['HOLD', 'INCONSISTENT', 'OPEN', 'REFUND', 'UNKNOWN', 'WON']);
});

test('a commit: maturing, revealable, resolvable, and its ETH credit', async () => {
  const young = await read(committed(NOW - 599n), mine);
  assert.deepEqual([young.commit.status.status, can(young, 'hunt.reveal').allowed, can(young, 'hunt.resolve').allowed], ['MATURING', false, false]);
  const ready = await read(committed(NOW - 600n), mine);
  assert.deepEqual([ready.commit.status.status, can(ready, 'hunt.reveal').allowed, can(ready, 'hunt.commit').allowed], ['REVEALABLE', true, false]);
  assert.equal(ready.known.escrow.toLowerCase(), ESCROW);
  const lapsed = await read({ ...committed(NOW - 87_001n), 'pool.DEADLINE': [NOW - 87_000n], 'pool.canRefund': [true] }, mine);
  assert.deepEqual([lapsed.commit.status.status, can(lapsed, 'hunt.resolve').allowed, can(lapsed, 'hunt.refund').allowed], ['FORFEITABLE', true, true]);
  const paid = await read({ ...committed(), 'reg.getCommit': [{ bondId: 0n, deposit: 0n, committedAt: 0n }], 'pool.ethCreditOf': [DEPOSIT] }, mine);
  assert.deepEqual([can(paid, 'hunt.withdrawEth').allowed, can(paid, 'hunt.withdrawEth').params.amount, can(paid, 'hunt.reveal').allowed], [true, DEPOSIT, false]);
  const none = await read({}, mine);
  assert.deepEqual(['reveal', 'resolve', 'withdrawEth'].map((x) => can(none, 'hunt.' + x).allowed), [false, false, false]);
});

test('a won pool: only the winner can claim, nobody is refunded', async () => {
  const won = { ...committed(), bond: { state: 3n, closedAt: NOW }, 'pool.winner': [ME], 'pool.winningEscrow': [ESCROW], 'pool.poolRegistryShares': [5n], 'reg.getCommit': [{ bondId: 0n, deposit: 0n, committedAt: 0n }] };
  const m = await read(won, mine);
  assert.equal(m.phase.phase, 'WON');
  assert.deepEqual(['claimBounty', 'claimShares', 'refund', 'pledge', 'reveal'].map((x) => can(m, 'hunt.' + x).allowed), [true, true, false, false, false]);
  const other = await read(won, { account: OTHER });
  assert.deepEqual(['claimBounty', 'claimShares', 'refund'].map((x) => can(other, 'hunt.' + x).allowed), [false, false, false]);
  const claimed = await read({ ...won, 'pool.bountyClaimed': [true], 'pool.totalPledged': [0n] }, mine);
  assert.equal(can(claimed, 'hunt.claimBounty').allowed, false);
});

test('an unreadable answer is unknown, never zero, and blocks what depends on it', async () => {
  const cases = [
    ['pool.totalPledged', 'totalPledged', 'hunt.pledge'], ['pool.pledges', 'pledged', 'hunt.refund'], ['pool.winner', 'winner', 'hunt.pledge'],
    ['pool.holdUntil', 'holdUntil', 'hunt.pledge'], ['pool.escrowOf', null, 'hunt.commit'], ['reg.getBond', 'bond', 'hunt.pledge'], ['pool.REGISTRY', 'REGISTRY', 'hunt.pledge'],
    ['reg.COMMIT_MATURITY', 'commitMaturity', 'hunt.reveal'],
  ];
  for (const [call, field, action] of cases) {
    const m = await read({ [call]: FAIL }, mine);
    if (field) assert.equal(m[field], null, call);
    assert.ok(m.unknown.length > 0, call);
    assert.ok(m.warnings.some((w) => /Unknown, not zero/.test(w)), call);
    assert.notEqual(can(m, action).allowed, true, call);
  }
  const refundable = { 'pool.DEADLINE': [NOW - 1n], 'pool.canRefund': [true] };
  assert.equal(can(await read(refundable, mine), 'hunt.refund').allowed, true);
  for (const call of ['pool.pledges', 'pool.canRefund', 'pool.REGISTRY']) assert.equal(can(await read({ ...refundable, [call]: FAIL }, mine), 'hunt.refund').allowed, null, call);
  const junk = await read({ 'token.balanceOf': JUNK, 'pool.pledges': JUNK }, mine);
  assert.deepEqual([junk.poolTokenBalance, junk.pledged], [null, null]);
  const noCode = await read({ code: { [VERIFIER]: FAIL } }, mine);
  assert.deepEqual([noCode.verifierIntact, noCode.phase.phase], [null, 'UNKNOWN']);
});

test('a commit needs a checked escrow address, a pledge needs a known bounty token', async () => {
  for (const answer of [FAIL, REVERT]) {
    const m = await read({ 'pool.predictCommitter': answer }, mine);
    assert.deepEqual([m.commit.predicted, can(m, 'hunt.commit').allowed, can(m, 'hunt.pledge').allowed], [null, null, true]);
    assert.match(can(m, 'hunt.commit').reason, /escrow address/);
  }
  const m = await read({ 'pool.BOUNTY_TOKEN': FAIL }, mine);
  assert.deepEqual([m.BOUNTY_TOKEN, can(m, 'hunt.pledge').allowed], [null, null]);
});

test('a winner looking at another of its commits still can not send the bounty to the winning escrow', async () => {
  const winningEscrow = predictHuntEscrow({ pool: POOL, registry: REG, bondId: 3n, owner: ME, nonce: HASH });
  const m = await read({ ...committed(), bond: { state: 3n, closedAt: NOW }, 'pool.winner': [ME], 'pool.winningEscrow': [winningEscrow] }, mine);
  assert.deepEqual([m.phase.phase, can(m, 'hunt.claimBounty').allowed, m.commit.escrow], ['WON', true, ESCROW]);
  for (const to of [winningEscrow, ESCROW]) {
    assert.throws(() => buildExtensionTx({ action: 'hunt.claimBounty', chainId: 31337n, contract: POOL, params: { to }, known: m.known }), /escrow/);
  }
});

test('wrong contracts are refused', async () => {
  const code = (c) => (e) => e instanceof ExtReadError && e.code === c;
  await assert.rejects(read({ code: { [POOL]: '0x' } }), code('NO_CODE'));
  await assert.rejects(read({ 'pool.REGISTRY': [OTHER] }), code('WRONG_REGISTRY'));
  await assert.rejects(read({ 'pool.DEADLINE': REVERT }), code('WRONG_CONTRACT'));
  await assert.rejects(read({ 'pool.winner': JUNK }), code('WRONG_CONTRACT'));
});

test('contradicting answers make the pool INCONSISTENT and nothing is allowed', async () => {
  const cases = {
    canRefund: { 'pool.canRefund': [true] }, vault: { 'pool.BOND_VAULT': [OTHER] }, bond: { bond: { state: 0n } }, hold: { 'pool.holdUntil': [NOW + 5000n + 87_001n] },
    winner: { 'pool.winner': [ME], 'pool.winningEscrow': [ESCROW] }, half: { 'pool.winner': [ME] }, claimed: { 'pool.bountyClaimed': [true] }, total: { 'pool.totalPledged': [1n << 200n] },
    create2: { 'pool.predictCommitter': [OTHER] }, escrow: { ...committed(), 'pool.escrowOf': [OTHER] },
    owner: { ...committed(), 'pool.getPoolCommit': [{ owner: OTHER, deposit: 0n, committedAt: 0n, commitHash: HASH }] },
  };
  for (const [name, over] of Object.entries(cases)) {
    const m = await read(over, mine);
    assert.equal(m.phase.phase, 'INCONSISTENT', name);
    assert.ok(m.contradictions.length > 0, name);
    assert.ok(m.actions.every((x) => x.allowed === false), name);
  }
});

test('changed verifier code: no entry; a short token balance is warned about', async () => {
  const m = await read({ code: { [VERIFIER]: '0x6002' }, 'pool.canRefund': [true], 'token.balanceOf': [499n] }, mine);
  assert.deepEqual([m.verifierIntact, m.phase.phase, can(m, 'hunt.commit').allowed], [false, 'REFUND', false]);
  assert.ok(m.warnings.some((w) => /fewer bounty tokens than it owes/.test(w)));
});

test('input is validated, and errors do not repeat it', async () => {
  const r = await reader(world());
  const bad = [['x'], [ZERO], [undefined], [POOL, { account: 'secretvalue' }], [POOL, { account: ME, nonce: '0x12' }], [POOL, { nonce: NONCE }], ['0x' + 'Ab'.repeat(20)]];
  for (const args of bad) await assert.rejects(readHuntPool(r, ...args), (e) => e instanceof ExtReadError && e.code === 'INPUT' && !/secretvalue/.test(e.message));
  await assert.rejects(readHuntEscrow(r, 'x'), ExtReadError);
  await assert.rejects(readHuntPool(new RegistryReader(client(world()), REG), POOL), (e) => e.code === 'NOT_CONNECTED');
  await assert.rejects(readHuntPool({}, POOL), TypeError);
  await assert.rejects(readHuntPool(null, POOL), TypeError);
});

test('a proof, salt or digest has no way in: commitHashFor is never called', async () => {
  const seen = [];
  await read(committed(), mine, { seen });
  const sel = selector(extFunction(HUNT_POOL_ABI, 'commitHashFor'));
  assert.ok(seen.length > 0 && !seen.join().includes(sel));
  assert.ok(!Object.keys(extRead).some((k) => /proof|salt/i.test(k)));
});

async function two(wa, wb) {
  const s = new Sources([new RegistryReader(client(wa, { url: 'https://a.example' }), REG), new RegistryReader(client(wb, { url: 'https://b.example' }), REG)]);
  await s.connect();
  return s;
}

test('two endpoints: agreement, a lie turns the session red, a failed read is only "not cross-checked"', async () => {
  const both = await readHuntPool(await two(world(), world()), POOL, mine);
  assert.deepEqual(both.agreement, { sources: 2, unchecked: [], crossChecked: true, note: null });
  for (const [x, y] of [[{}, { 'pool.totalPledged': [501n] }], [{ 'pool.pledges': REVERT }, {}], [{}, committed()]]) {
    const s = await two(world(x), world(y));
    await assert.rejects(readHuntPool(s, POOL, mine), SourceDisagreement);
    assert.equal(s.agreement.level, 'red');
    await assert.rejects(readHuntPool(s, POOL, mine), SourceDisagreement, 'stays red');
  }
  const part = await two(world(), world({ 'pool.totalPledged': FAIL }));
  const m = await readHuntPool(part, POOL, mine);
  assert.deepEqual([m.totalPledged, m.agreement.unchecked, m.agreement.crossChecked], [500n, ['totalPledged'], false]);
  assert.ok(m.warnings.some((w) => /Not cross-checked/.test(w)));
  assert.notEqual(part.agreement.level, 'red');
  const dead = await two(world(), world());
  dead.active[1]._many = async () => { throw new RpcError('timeout', 'slow'); };
  assert.equal((await readHuntPool(dead, POOL, mine)).agreement.crossChecked, false);
  dead.active[0]._many = dead.active[1]._many;
  await assert.rejects(readHuntPool(dead, POOL, mine), RpcError);
});

test('two endpoints that only partly agree at connect (amber) are not a full cross-check, for a pool and an escrow', async () => {
  // The second endpoint can not serve the registry code: connect stays amber although every cell read here agrees.
  const s = await two(world(), world({ code: { [REG]: FAIL } }));
  assert.deepEqual([s.agreement.level, s.agreement.code, s.active.length], ['amber', 'PARTIAL_CHECK', 2]);
  for (const m of [await readHuntPool(s, POOL, mine), await readHuntEscrow(s, ESCROW)]) {
    assert.equal(m.agreement.crossChecked, false, m.kind);
    assert.deepEqual([m.agreement.sources, m.agreement.unchecked], [2, []], m.kind);
    assert.equal(m.agreement.note, `Only partly cross-checked: ${s.agreement.text}.`, m.kind);
  }
});

test('the cross-check note says why: none when both agree fully, one endpoint, or a cell only one endpoint answered', async () => {
  const full = await readHuntPool(await two(world(), world()), POOL, mine);
  assert.equal(full.agreement.note, null);
  const one = await read({}, mine);
  assert.equal(one.agreement.note, 'Not cross-checked: only one RPC endpoint vouches for these values.');
  const part = await readHuntPool(await two(world(), world({ 'pool.totalPledged': FAIL })), POOL, mine);
  assert.equal(part.agreement.note, 'Only partly cross-checked: not every value could be read from both endpoints.');
});

test('escrow: credit, owner, derivation from the nonce, wrong and unreadable contracts', async () => {
  const esc = async (over, opts) => readHuntEscrow(await reader(world(over)), ESCROW, opts);
  const paid = await esc({ 'reg.ethCredits': [DEPOSIT] }, mine);
  assert.deepEqual([paid.phase.phase, paid.derivation, paid.ethCredit, paid.actions[0].allowed, paid.actions[0].params.amount], ['CREDIT', 'matches', DEPOSIT, true, DEPOSIT]);
  assert.equal((await esc({ 'reg.ethCredits': [DEPOSIT] }, { account: OTHER })).actions[0].allowed, false);
  assert.equal((await esc({ 'reg.ethCredits': [DEPOSIT] })).actions[0].allowed, null);
  const empty = await esc({}, { account: ME });
  assert.deepEqual([empty.phase.phase, empty.derivation, empty.actions[0].allowed], ['NO_CREDIT', 'not checked', false]);
  assert.equal((await esc({ 'esc.committed': [false] })).phase.phase, 'UNUSED');
  const forged = await esc({ 'esc.POOL': [OTHER], 'reg.ethCredits': [DEPOSIT] }, mine);
  assert.deepEqual([forged.derivation, forged.phase.phase, forged.actions[0].allowed], ['mismatch', 'INCONSISTENT', false]);
  for (const k of ['reg.ethCredits', 'esc.REGISTRY', 'esc.OWNER']) {
    const u = await esc({ 'reg.ethCredits': [DEPOSIT], [k]: FAIL }, { account: ME });
    assert.equal(u.actions[0].allowed, null, k);
    assert.equal(u.unknown.length, 1, k);
  }
  await assert.rejects(esc({ 'esc.REGISTRY': [OTHER] }), (e) => e.code === 'WRONG_REGISTRY');
  await assert.rejects(esc({ 'esc.OWNER': REVERT }), (e) => e.code === 'WRONG_CONTRACT');
  await assert.rejects(esc({ code: { [ESCROW]: '0x' } }), (e) => e.code === 'NO_CODE');
  const s = await two(world(), world({ 'reg.ethCredits': [1n] }));
  await assert.rejects(readHuntEscrow(s, ESCROW), SourceDisagreement);
});

test('the local CREATE2 address is the one popper-pools computes', () => {
  assert.equal(predictHuntEscrow({ pool: POOL, registry: REG, bondId: 3n, owner: ME, nonce: NONCE }), predictEscrow({ pool: POOL, registry: REG, bondId: 3n, owner: ME, nonce: NONCE }).toLowerCase());
});

/* ------------------------------------------------------------------ against real contracts */

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENV = foundryTestEnv();
const poolArtifact = join(root, 'out-extensions', 'HuntPool.sol', 'HuntPool.json');
const registryArtifact = join(root, 'out', 'PopperRegistry.sol', 'PopperRegistry.json');
const foundry = spawnSync('anvil', ['--version'], { env: ENV }).status === 0;
const ready = foundry && existsSync(poolArtifact) && existsSync(registryArtifact);
const PK_FUNDER = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // anvil public account 0
const PK_HUNTER = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'; // anvil public account 1

test('ethCredits matches the compiled registry', { skip: !existsSync(registryArtifact) && !process.env.CI_REQUIRE_BUILD && 'run forge build first' }, () => {
  const item = JSON.parse(readFileSync(registryArtifact, 'utf8')).abi.find((i) => i.name === 'ethCredits');
  assert.deepEqual([signature(item), item.outputs[0].type, item.stateMutability], [signature(ETH_CREDITS_FN), 'uint256', 'view']);
});

test('live: the exported transactions work and the model follows the pool from pledge to win', { skip: !ready && !process.env.CI_REQUIRE_BUILD && 'needs Foundry and both builds' }, async () => {
  const port = await new Promise((res, rej) => {
    const s = createServer().on('error', rej);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV });
  try {
    const rpc = new RpcClient(url);
    for (const end = Date.now() + 30_000; ;) {
      try { await rpc.chainId(); break; } catch (e) {
        if (Date.now() > end) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const cast = (cmd, ...args) => execFileSync('cast', [cmd, '--rpc-url', url, ...args], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const seedOut = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', url, '--broadcast'], { cwd: root, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(seedOut)[1]);
    const [funder, hunter] = [seed.claimant.toLowerCase(), seed.hunter.toLowerCase()];
    const token = cast('call', seed.vaultA, 'asset()(address)');
    const bondId = 3n; // its proof is "the black swan"
    const send = (tx, pk) => {
      const r = JSON.parse(cast('send', tx.to, tx.data, '--value', tx.value, '--gas-limit', tx.gas, '--private-key', pk, '--json'));
      assert.equal(r.status, '0x1', tx.action);
    };
    const ctor = bytesToHex(encode(['address', 'uint256', 'address', 'uint40'].map((type) => ({ type })), [seed.registry, bondId, token, (await rpc.latestBlock()).timestamp + 86_400n]));
    const created = JSON.parse(cast('send', '--private-key', PK_FUNDER, '--json', '--create', JSON.parse(readFileSync(poolArtifact, 'utf8')).bytecode.object + ctor.slice(2)));
    const pool = created.contractAddress;
    const at = async (account, nonce = null) => {
      const s = new Sources([new RegistryReader(new RpcClient(url), seed.registry), new RegistryReader(new RpcClient(url), seed.registry)]);
      await s.connect();
      return readHuntPool(s, pool, { account, nonce });
    };
    const make = (m, action, params) => buildExtensionTx({ action, chainId: 31337n, contract: pool, params, known: m.known });
    const allowed = (m, action) => can(m, 'hunt.' + action).allowed;

    let m = await at(funder);
    assert.deepEqual([m.phase.phase, m.unknown, m.contradictions, allowed(m, 'pledge')], ['OPEN', [], [], true]);
    send(make(m, 'hunt.approve', { token, amount: '1000' }), PK_FUNDER);
    send(make(m, 'hunt.pledge', { amount: '1000' }), PK_FUNDER);

    const proof = new TextEncoder().encode('the black swan');
    const [salt, nonce] = ['0x' + '5a'.repeat(32), '0x' + '6b'.repeat(32)];
    m = await at(hunter, nonce);
    assert.deepEqual([m.totalPledged, allowed(m, 'commit'), m.commit.expected], [1000n, true, m.commit.predicted]);
    const commitHash = commitHashLocal({ chainId: 31337n, registry: seed.registry, bondId, hunter: m.commit.expected, proofDigest: proofDigestOf(proof, salt), salt });
    send(make(m, 'hunt.commit', { commitNonce: nonce, commitHash, depositWei: can(m, 'hunt.commit').params.depositWei }), PK_HUNTER);
    m = await at(hunter, nonce);
    assert.deepEqual([m.phase.phase, m.commit.status.status, allowed(m, 'reveal'), allowed(m, 'commit')], ['OPEN', 'MATURING', false, false]);
    assert.equal((await rpc.getCode(m.commit.expected)).length > 2, true, 'the escrow is at the locally computed address');

    await rpc.request('evm_increaseTime', [700]);
    await rpc.request('evm_mine', []);
    m = await at(hunter, nonce);
    assert.deepEqual([m.commit.status.status, allowed(m, 'reveal')], ['REVEALABLE', true]);
    // Product code never builds a reveal (pools tool only); a test may encode one for a local anvil.
    const reveal = encodeCall(extFunction(HUNT_POOL_ABI, 'revealAndFalsify'), [nonce, bytesToHex(proof), salt]);
    send({ action: 'test reveal', to: pool, data: reveal, value: '0', gas: String(1_000_000 + 50 * proof.length) }, PK_HUNTER);

    m = await at(hunter, nonce);
    assert.deepEqual([m.phase.phase, m.contradictions, m.winner, allowed(m, 'claimBounty'), allowed(m, 'claimShares'), allowed(m, 'withdrawEth'), allowed(m, 'refund')], ['WON', [], hunter, true, true, true, false]);
    const escrow = m.commit.escrow;
    const s = new RegistryReader(new RpcClient(url), seed.registry);
    await s.connect();
    const e = await readHuntEscrow(s, escrow, { account: hunter, nonce });
    assert.deepEqual([e.phase.phase, e.derivation, e.actions[0].allowed], ['CREDIT', 'matches', true]);
    const to = '0x00000000000000000000000000000000000beef1';
    send(make(m, 'hunt.claimBounty', { to }), PK_HUNTER);
    send(make(m, 'hunt.claimShares', { to, amount: m.poolRegistryShares }), PK_HUNTER);
    send(make(m, 'hunt.withdrawEth', { commitNonce: nonce, to, amount: '1' }), PK_HUNTER);
    send(buildExtensionTx({ action: 'escrow.withdrawEth', chainId: 31337n, contract: escrow, params: { to, amount: e.ethCredit - 1n }, known: e.known }), PK_HUNTER);
    assert.equal(BigInt(cast('balance', to)), e.ethCredit);
    m = await at(hunter, nonce);
    assert.deepEqual([m.phase.phase, m.contradictions, m.poolRegistryShares, m.bountyClaimed, m.actions.filter((x) => x.allowed === true).length], ['WON', [], 0n, true, 0]);
  } finally {
    anvil.kill('SIGTERM');
  }
});
