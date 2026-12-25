// copool-read.test.js - the CoUnderwritingPool read model over a scripted node: every state, every action allowed and refused,
// hostile answers, two endpoints, and the tables compared with the Solidity source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  readCoPool, coPoolPhase, coPoolActions, readAtOneBlock, COPOOL_LIMITS, COPOOL_PHASES, COPOOL_STATES, COPOOL_LAUNCH_TOOL,
} from '../js/copool-read.js';
import { ExtReadError } from '../js/ext-read.js';
import { extFunction } from '../js/ext-tx-export.js';
import { CO_POOL_ABI, EXTENSION_ERRORS } from '../js/extensions-abi.js';
import { MAX_AMOUNT } from '../js/claimant.js';
import { RegistryReader, hashCode } from '../js/registry.js';
import { Sources, SourceDisagreement } from '../js/sources.js';
import { encode, selector } from '../js/abi.js';
import { bytesToHex, hexToBytes } from '../js/bytes.js';
import { keccak256 } from '../js/keccak.js';
import { fakeNode, REG, VAULT, ASSET, VERIFIER, EMPTY, word, strWord } from './helpers/fake-node.js';

const SOL = readFileSync(new URL('../../extensions/CoUnderwritingPool.sol', import.meta.url), 'utf8');
const README = readFileSync(new URL('../../extensions/README.md', import.meta.url), 'utf8');
const [POOL, SPONSOR, UW, OTHER] = ['1f', '51', '52', '53'].map((b) => '0x' + b.repeat(20));
const NOW = 1_000_000n;
const CLAIM = '0x' + 'ab'.repeat(32);
const HASH = (x) => bytesToHex(keccak256(hexToBytes(x)));
const LAUNCH = NOW - 5000n;
const TERM = 10_000n;
const [FAIL, REVERT, SHORT] = [Symbol('node error'), Symbol('revert'), Symbol('wrong length')];

const FUNDING = {
  REGISTRY: REG, VAULT, ASSET, SPONSOR, VERIFIER, CLAIM_PARAMS_HASH: HASH(CLAIM), SPEC_HASH: '0x' + '22'.repeat(32), MIN_FIRST_LOSS: 1000n,
  MAX_UNDERWRITER_ASSETS: 10_000n, MIN_PREMIUM: 100n, FUNDING_DEADLINE: NOW + 5000n, TERM_SECONDS: TERM, TRANCHE_BPS: 500n, UNBONDING_PERIOD: 1_209_600n,
  COMMIT_DEPOSIT_WEI: 10n ** 16n, state: 0n, bondId: 0n, launchedAt: 0n, initialBondShares: 0n, sponsorFirstLoss: 1000n, premiumAssets: 100n,
  totalUnderwritten: 5000n, underwriterSharePool: 0n, sponsorSharePayout: 0n, sponsorClaimed: false, canCancel: false, canFinalize: false,
  underwrites: { [UW]: 3000n, [OTHER]: 0n, [SPONSOR]: 0n }, claimed: {}, previewUnderwriterClaim: {}, previewSponsorClaim: [0n, 0n],
};
const BOND = {
  claimant: POOL, state: 1n, unbondReadyAt: 0n, holdUntil: 0n, trancheBps: 500n, unbondingPeriod: 1_209_600n, commitDepositWei: 10n ** 16n,
  specHash: FUNDING.SPEC_HASH, claimParams: CLAIM, vault: VAULT, asset: ASSET, verifier: VERIFIER, shares: 6000n,
};
const launched = (state, bond = {}, over = {}) => ({ state, bondId: 1n, launchedAt: LAUNCH, initialBondShares: 6000n, bond, ...over });

/** The states a genuine pool can be in, as overrides of FUNDING. */
const WORLDS = {
  funding: {},
  expired: { FUNDING_DEADLINE: NOW - 1n, canCancel: true },
  bonded: launched(1n),
  termOver: launched(1n, {}, { launchedAt: NOW - TERM }),
  falsified: launched(1n, { state: 3n, shares: 0n }, { canFinalize: true }),
  unbonding: launched(2n, { state: 2n, unbondReadyAt: NOW + 50n, holdUntil: NOW + 70n }),
  settleable: launched(2n, { state: 2n, unbondReadyAt: NOW - 1n }, { canFinalize: true }),
  withdrawn: launched(3n, { state: 4n, shares: 0n }, { underwriterSharePool: 5000n, sponsorSharePayout: 999n, previewUnderwriterClaim: { [UW]: [3000n, 60n] }, previewSponsorClaim: [999n, 0n] }),
  slashed: launched(4n, { state: 3n, shares: 0n }, { previewUnderwriterClaim: { [UW]: [0n, 60n] } }),
  canceled: { state: 5n, FUNDING_DEADLINE: NOW - 1n, previewUnderwriterClaim: { [UW]: [0n, 3000n] }, previewSponsorClaim: [0n, 1100n] },
};

/** fake-node.js for the registry, with a pool in front of it. */
function node({ bond = {}, ...over } = {}, { url = 'https://a.example', ...opts } = {}) {
  const pool = { ...FUNDING, ...over };
  const client = fakeNode({ decimals: word(6), symbol: strWord('mUSD'), timestamp: NOW, url, bondOverrides: { ...BOND, ...bond }, ...opts });
  const inner = client.fetch;
  const personal = { underwrites: 0n, claimed: false, previewUnderwriterClaim: [0n, 0n] };
  client.fetch = async (u, init) => {
    const body = JSON.parse(init.body);
    const answers = await (await inner(u, init)).json();
    const patch = (req, res) => {
      if (req.method !== 'eth_call' || req.params[0].to !== POOL) return res;
      const { data } = req.params[0];
      const fn = CO_POOL_ABI.find((f) => f.type === 'function' && selector(f) === data.slice(0, 10));
      let v = pool[fn.name];
      if (fn.name in personal && typeof v !== 'symbol') v = v['0x' + data.slice(34, 74)] ?? personal[fn.name];
      const error = (code, message) => ({ jsonrpc: '2.0', id: req.id, error: { code, message, data: '0x' } });
      if (v === FAIL) return error(-32000, 'upstream timeout');
      if (v === REVERT) return error(3, 'execution reverted');
      return { jsonrpc: '2.0', id: req.id, result: v === SHORT ? '0x' + '00'.repeat(31) : bytesToHex(encode(fn.outputs, fn.outputs.length === 1 ? [v] : v)) };
    };
    return new Response(JSON.stringify(Array.isArray(body) ? body.map((q) => patch(q, answers.find((x) => x.id === q.id))) : patch(body, answers)));
  };
  return client;
}
async function connected(...clients) {
  const s = new Sources(clients.map((c) => new RegistryReader(c, REG)));
  await s.connect();
  return s;
}
const read = async (over, account = null, address = POOL) => readCoPool(await connected(node(over)), address, { account });
const act = (m, name) => m.actions.find((x) => x.action === 'co.' + name);
const code = (c) => (e) => e instanceof ExtReadError && e.code === c;

test('what this module relies on in read-only files still exists', () => {
  assert.equal(typeof RegistryReader.prototype._many, 'function');
  assert.equal(typeof RegistryReader.prototype.codeInfo, 'function');
  assert.equal(typeof Sources.prototype._agreeCall, 'function');
  for (const n of Object.keys(FUNDING)) assert.equal(extFunction(CO_POOL_ABI, n).stateMutability, 'view', n);
  assert.equal(typeof ExtReadError, 'function');
});

test('the state names are the PoolState enum of the source, and MAX_AMOUNT is the same', () => {
  const body = /enum PoolState \{([^}]*)\}/.exec(SOL)[1];
  assert.deepEqual(COPOOL_STATES, body.split(',').map((s) => s.trim()));
  assert.match(SOL, /constant MAX_AMOUNT = type\(uint128\)\.max;/);
  assert.equal(MAX_AMOUNT, (1n << 128n) - 1n);
});

test('every immutable and stored value the source declares public is read', async () => {
  const m = await read(WORLDS.bonded, UW);
  const immutables = [...SOL.matchAll(/ public immutable (\w+);/g)].map((x) => x[1]);
  assert.equal(immutables.length, 15);
  for (const n of immutables) assert.equal(m[n], { ...FUNDING, ...WORLDS.bonded }[n], n);
  for (const n of ['bondId', 'launchedAt', 'initialBondShares', 'sponsorFirstLoss', 'premiumAssets', 'totalUnderwritten', 'underwriterSharePool', 'sponsorSharePayout', 'sponsorClaimed', 'canCancel', 'canFinalize']) {
    assert.equal(m[n], { ...FUNDING, ...WORLDS.bonded }[n], n);
  }
  assert.deepEqual([m.block, m.now, m.pinned, m.registry], [5n, NOW, true, REG]);
});

test('every state: name, phase and what the sponsor, an underwriter and a stranger may do', async () => {
  // [state, phase, sponsor, underwriter, nobody in particular]; a name listed with "?" is null (unknown), the rest is refused.
  const table = {
    funding: ['FUNDING', 'FUNDING', 'fundSponsor underwrite launchBond?', 'underwrite withdrawUnderwriting'],
    expired: ['FUNDING', 'EXPIRED', 'cancelFunding', 'withdrawUnderwriting cancelFunding'],
    bonded: ['BONDED', 'BONDED', 'initiateUnbond', ''],
    termOver: ['BONDED', 'TERM_OVER', 'initiateUnbond', 'initiateUnbond'],
    falsified: ['BONDED', 'FINALIZABLE', 'finalize', 'finalize'],
    unbonding: ['UNBONDING', 'UNBONDING', '', ''],
    settleable: ['UNBONDING', 'FINALIZABLE', 'finalize', 'finalize'],
    withdrawn: ['SETTLED_WITHDRAWN', 'SETTLED_WITHDRAWN', 'claimSponsor', 'claimUnderwriter'],
    slashed: ['SETTLED_FALSIFIED', 'SETTLED_FALSIFIED', 'claimSponsor', 'claimUnderwriter'],
    canceled: ['CANCELED', 'CANCELED', 'claimSponsor', 'claimUnderwriter'],
  };
  assert.deepEqual(Object.keys(table), Object.keys(WORLDS));
  assert.deepEqual([...new Set(Object.values(table).map((r) => r[0]))].sort(), [...COPOOL_STATES].sort());
  for (const [name, [state, phase, sponsor, underwriter]] of Object.entries(table)) {
    for (const [account, want] of [[SPONSOR, sponsor], [UW, underwriter]]) {
      const m = await read(WORLDS[name], account);
      assert.deepEqual([m.state, m.phase.phase, m.contradictions], [state, phase, []], name);
      const got = m.actions.filter((a) => a.allowed !== false).map((a) => a.action.slice(3) + (a.allowed === null ? '?' : '')).join(' ');
      assert.equal(got, want, `${name} as ${account === SPONSOR ? 'sponsor' : 'underwriter'}`);
      assert.ok(m.actions.every((a) => a.allowed === true || a.reason.length > 5), name);
    }
  }
});

test('the action list has exactly the agreed names, in the shape of huntActions', async () => {
  const m = await read({}, UW);
  assert.deepEqual(m.actions.map((a) => a.action), [
    'co.fundSponsor', 'co.underwrite', 'co.withdrawUnderwriting', 'co.cancelFunding', 'co.launchBond', 'co.initiateUnbond', 'co.finalize', 'co.claimUnderwriter', 'co.claimSponsor',
  ]);
  for (const a of m.actions) {
    assert.deepEqual(Object.keys(a), ['action', 'who', 'allowed', 'reason', 'params']);
    extFunction(CO_POOL_ABI, a.action.slice(3));
  }
  assert.deepEqual(act(m, 'underwrite').params, { max: 5000n });
  assert.deepEqual(act(m, 'withdrawUnderwriting').params, { assets: 3000n });
  const short = act(await read({ sponsorFirstLoss: 400n, premiumAssets: 0n }, SPONSOR), 'fundSponsor').params;
  assert.deepEqual([short.missingFirstLoss, short.missingPremium, short.maxFirstLoss], [600n, 100n, MAX_AMOUNT - 5400n]);
});

test('each action is refused for the reason the contract would give', async () => {
  const cases = [
    ['fundSponsor', {}, UW, /NotSponsor/], ['fundSponsor', WORLDS.expired, SPONSOR, /DeadlinePassed/], ['fundSponsor', WORLDS.bonded, SPONSOR, /WrongState/],
    ['underwrite', WORLDS.expired, UW, /DeadlinePassed/], ['underwrite', { totalUnderwritten: 10_000n }, UW, /CapExceeded/], ['underwrite', WORLDS.canceled, UW, /WrongState/],
    ['withdrawUnderwriting', {}, OTHER, /InsufficientStake/], ['withdrawUnderwriting', WORLDS.bonded, UW, /WrongState/],
    ['cancelFunding', {}, UW, /FundingActive/], ['cancelFunding', WORLDS.canceled, UW, /WrongState/],
    ['launchBond', {}, UW, /NotSponsor/], ['launchBond', { sponsorFirstLoss: 999n }, SPONSOR, /InsufficientFirstLoss/], ['launchBond', { premiumAssets: 99n }, SPONSOR, /InsufficientPremium/],
    ['launchBond', WORLDS.expired, SPONSOR, /DeadlinePassed/], ['launchBond', WORLDS.unbonding, SPONSOR, /WrongState/],
    ['initiateUnbond', WORLDS.bonded, UW, /UnauthorizedOrTermActive/], ['initiateUnbond', WORLDS.falsified, SPONSOR, /no longer ACTIVE/], ['initiateUnbond', {}, SPONSOR, /WrongState/],
    ['finalize', WORLDS.bonded, UW, /NotFinalizable/], ['finalize', WORLDS.unbonding, UW, /NotFinalizable/], ['finalize', WORLDS.withdrawn, UW, /WrongState/],
    ['claimUnderwriter', WORLDS.withdrawn, OTHER, /NothingToClaim/], ['claimUnderwriter', { ...WORLDS.withdrawn, claimed: { [UW]: true }, previewUnderwriterClaim: {} }, UW, /AlreadyClaimed/],
    ['claimUnderwriter', WORLDS.settleable, UW, /WrongState/], ['claimSponsor', WORLDS.withdrawn, UW, /NotSponsor/], ['claimSponsor', WORLDS.settleable, SPONSOR, /WrongState/],
    ['claimSponsor', { ...WORLDS.canceled, sponsorClaimed: true, previewSponsorClaim: [0n, 0n] }, SPONSOR, /AlreadyClaimed/],
  ];
  for (const [name, world, account, why] of cases) {
    const a = act(await read(world, account), name);
    assert.equal(a.allowed, false, name);
    assert.match(a.reason, why, name);
    for (const e of a.reason.match(/\((\w+)\)/g) ?? []) assert.match(SOL, new RegExp(`error ${e.slice(1, -1)}\\(`), e);
  }
});

test('a launch is never "allowed": what it still depends on is named', async () => {
  const a = act(await read({}, SPONSOR), 'launchBond');
  assert.equal(a.allowed, null);
  assert.match(a.reason, /not read here: whether the vault takes the whole amount/);
  assert.ok(a.reason.includes(COPOOL_LAUNCH_TOOL));
  assert.deepEqual(a.params, { verifier: VERIFIER, specHash: FUNDING.SPEC_HASH });
});

test('without an account the personal fields are null and personal actions are unknown, not refused', async () => {
  const m = await read(WORLDS.withdrawn);
  assert.deepEqual([m.underwrites, m.claimed, m.previewUnderwriterClaim, m.previewSponsorClaim], [null, null, null, null]);
  assert.deepEqual([act(m, 'claimUnderwriter').allowed, act(m, 'claimSponsor').allowed], [null, null]);
  const bonded = await read(WORLDS.bonded);
  assert.equal(act(bonded, 'initiateUnbond').allowed, null);
  assert.equal(act(await read(WORLDS.termOver), 'initiateUnbond').allowed, true);
  assert.equal(act(await read(), 'underwrite').allowed, true);
});

test('previews: the underwriter\'s own, and the sponsor\'s only for the sponsor', async () => {
  const uw = await read(WORLDS.withdrawn, UW);
  assert.deepEqual([uw.underwrites, uw.claimed, uw.previewUnderwriterClaim, uw.previewSponsorClaim], [3000n, false, { sharesOut: 3000n, assetOut: 60n }, null]);
  const sp = await read(WORLDS.withdrawn, SPONSOR);
  assert.deepEqual(sp.previewSponsorClaim, { sharesOut: 999n, assetOut: 0n });
  // Sponsor-only bond: the premium goes back to the sponsor.
  const alone = { totalUnderwritten: 0n, underwrites: {}, previewUnderwriterClaim: {} };
  assert.deepEqual((await read({ ...WORLDS.slashed, ...alone, previewSponsorClaim: [0n, 100n] }, SPONSOR)).contradictions, []);
});

test('coPoolPhase follows the strict and inclusive bounds of the contract', () => {
  const f = { state: 'FUNDING', FUNDING_DEADLINE: 1000n };
  assert.deepEqual([coPoolPhase(f, 1000n).phase, coPoolPhase(f, 1000n).nextAt, coPoolPhase(f, 1001n).phase], ['FUNDING', 1001n, 'EXPIRED']);
  const b = { state: 'BONDED', launchedAt: 100n, TERM_SECONDS: 50n, bond: { state: 1n } };
  assert.deepEqual([coPoolPhase(b, 149n).phase, coPoolPhase(b, 149n).nextAt, coPoolPhase(b, 150n).phase], ['BONDED', 150n, 'TERM_OVER']);
  for (const times of [[10n, 20n], [20n, 10n]]) {
    const u = { state: 'UNBONDING', bond: { state: 2n, unbondReadyAt: times[0], holdUntil: times[1] } };
    assert.deepEqual([coPoolPhase(u, 20n).phase, coPoolPhase(u, 20n).nextAt, coPoolPhase(u, 21n).phase], ['UNBONDING', 21n, 'FINALIZABLE']);
  }
  assert.equal(coPoolPhase({ ...b, bond: { state: 0n } }, 5n).phase, 'INCONSISTENT');
  for (const [m, now] of [[{}, 5n], [undefined, 5n], [f, undefined], [{ state: 'FUNDING' }, 5n], [{ ...b, bond: null }, 5n], [{ ...b, launchedAt: null }, 5n], [{ state: 'UNBONDING', bond: { state: 2n } }, 5n], [{ state: 'LAUNCHED' }, 5n]]) {
    assert.equal(coPoolPhase(m, now).phase, 'UNKNOWN');
  }
  for (const s of COPOOL_STATES.slice(3)) assert.equal(coPoolPhase({ state: s }, 5n).phase, s);
});

test('coPoolActions on a model with nothing in it: everything is unknown, nothing is allowed', () => {
  for (const a of coPoolActions({})) assert.equal(a.allowed, null, a.action);
  const partial = coPoolActions({ state: 'BONDED', now: 5n, account: UW, SPONSOR });
  for (const n of ['co.initiateUnbond', 'co.finalize']) assert.equal(partial.find((a) => a.action === n).allowed, null, n);
  assert.deepEqual(Object.keys(COPOOL_PHASES).filter((k) => COPOOL_STATES.includes(k)).length, 6);
});

test('the actions keep the inclusive bounds of the contract, and MAX_AMOUNT limits a stake as well as the cap does', async () => {
  const at = (deadline) => read({ FUNDING_DEADLINE: deadline, canCancel: deadline < NOW }, SPONSOR);
  const [last, past] = [await at(NOW), await at(NOW - 1n)];
  assert.deepEqual(['fundSponsor', 'underwrite', 'launchBond', 'cancelFunding'].map((n) => act(last, n).allowed), [true, true, null, false]);
  assert.deepEqual(['fundSponsor', 'underwrite', 'launchBond', 'cancelFunding'].map((n) => act(past, n).allowed), [false, false, false, true]);
  assert.equal(act(await read({ sponsorFirstLoss: MAX_AMOUNT - 5007n }, UW), 'underwrite').params.max, 7n);
  const full = act(await read({ sponsorFirstLoss: MAX_AMOUNT - 5000n }, UW), 'underwrite');
  assert.equal(full.allowed, false);
  assert.match(full.reason, /AmountTooLarge/);
  assert.doesNotMatch(full.reason, /CapExceeded/);
});

test('an unknown bond is named as unknown: finalize does not claim that the contract would refuse', () => {
  const a = coPoolActions({ state: 'BONDED', now: 5n }).find((x) => x.action === 'co.finalize');
  assert.equal(a.allowed, null);
  assert.match(a.reason, /unknown/);
  assert.doesNotMatch(a.reason, /can not be settled yet|NotFinalizable/);
});

test('deadlines are data: unit, chain time, null while the chain has not fixed them', async () => {
  const by = (m) => Object.fromEntries(m.deadlines.map((d) => [d.name, d.value]));
  assert.deepEqual(by(await read()), { fundingDeadline: NOW + 5000n, earliestUnbond: null, termEnd: null, settleAfter: null });
  assert.deepEqual(by(await read(WORLDS.bonded)), { fundingDeadline: NOW + 5000n, earliestUnbond: LAUNCH, termEnd: LAUNCH + TERM, settleAfter: null });
  const m = await read(WORLDS.unbonding);
  assert.equal(by(m).settleAfter, NOW + 70n);
  for (const d of m.deadlines) assert.deepEqual([d.unit, d.chainTimestamp, d.rule.length > 20], ['seconds since 1970-01-01 UTC', true, true]);
  assert.ok((await read({ FUNDING_DEADLINE: NOW + 599n })).warnings.some((w) => /deadline is close/.test(w)));
});

test('every limit cites something that exists, and the numbers in it are those of the contract', () => {
  const abi = new Set([...CO_POOL_ABI, ...EXTENSION_ERRORS].map((i) => i.name));
  const states = new Set(COPOOL_STATES);
  assert.equal(new Set(COPOOL_LIMITS.map((l) => l.id)).size, COPOOL_LIMITS.length);
  for (const l of COPOOL_LIMITS) {
    assert.ok(l.cites.length > 0 && l.text.length > 40, l.id);
    let hard = 0;
    for (const c of l.cites) {
      const declared = abi.has(c) || new RegExp(`(?:function|error|constant|immutable) ${c}\\b`).test(SOL);
      assert.ok(declared || states.has(c), `${l.id} cites ${c}`);
      if (declared) hard++;
    }
    assert.ok(hard > 0, `${l.id} cites no function, constant or error`);
  }
  const text = (id) => COPOOL_LIMITS.find((l) => l.id === id).text;
  assert.match(SOL, /MAX_FUNDING_PERIOD = 180 days;/);
  assert.match(text('funding-ceiling'), /180 days/);
  assert.match(text('falsified'), /lose all of their stake/);
  assert.match(README, /co-underwriters lose 100% of their principal and still claim 100% of `premiumAssets`/);
  assert.match(README, /the first-loss tranche covers that fee and nothing else/);
  assert.match(text('launch-can-fail'), /joins and leaves/);
  assert.match(text('not-audited'), /not audited/);
  assert.match(text('truth'), /never proof/);
});

test('two endpoints: agreement is cross-checked; any difference is red and nothing is returned', async () => {
  const both = (a, b, opts = {}) => connected(node(a), node(b, { url: 'https://b.example', ...opts }));
  const m = await readCoPool(await both(WORLDS.bonded, WORLDS.bonded), POOL, { account: UW });
  assert.deepEqual([m.agreement, m.warnings], [{ sources: 2, unchecked: [], crossChecked: true, note: null }, []]);
  const partly = await readCoPool(await both({}, {}, { decimals: undefined }), POOL);
  assert.equal(partly.agreement.crossChecked, false);
  assert.match(partly.warnings.join(), /Only partly cross-checked/);
  const lies = [
    [{}, { totalUnderwritten: 5001n }], [{}, { underwrites: { [UW]: 1n } }], [{}, WORLDS.canceled], [{ state: REVERT }, {}], [{}, { SPONSOR: SHORT }], [{ state: REVERT }, { state: SHORT }],
  ];
  for (const [a, b] of lies) {
    const s = await both(a, b);
    await assert.rejects(readCoPool(s, POOL, { account: UW }), SourceDisagreement);
    assert.equal(s.agreement.level, 'red');
    await assert.rejects(readCoPool(s, POOL), SourceDisagreement, 'stays red');
  }
});

test('a read that fails on either endpoint is an error, never a default, and does not call anyone a liar', async () => {
  for (const key of ['state', 'totalUnderwritten', 'canFinalize', 'underwrites', 'previewUnderwriterClaim']) {
    await assert.rejects(read({ [key]: FAIL }, UW), code('NOT_READ'), key);
    const s = await connected(node(), node({ [key]: FAIL }, { url: 'https://b.example' }));
    await assert.rejects(readCoPool(s, POOL, { account: UW }), code('NOT_READ'), key);
    assert.notEqual(s.agreement.level, 'red');
  }
  await assert.rejects(read({ ...WORLDS.withdrawn, previewSponsorClaim: FAIL }, SPONSOR), code('NOT_READ'));
  const failing = [];
  const s = await connected(node(WORLDS.bonded, { failCalls: failing }));
  failing.push('getBond');
  await assert.rejects(readCoPool(s, POOL), code('NOT_READ'));
  await assert.rejects(readCoPool(await connected(node({}, { codeFails: [POOL] })), POOL), code('NOT_READ'));
});

test('one endpoint is said to be one endpoint, also when the second one dropped out', async () => {
  const one = await read();
  assert.deepEqual([one.agreement.sources, one.agreement.crossChecked], [1, false]);
  assert.ok(one.warnings.some((w) => /only one RPC endpoint/.test(w)));
  const dead = node({}, { url: 'https://b.example' });
  dead.fetch = async () => { throw new Error('down'); };
  const m = await readCoPool(await connected(node(), dead), POOL);
  assert.equal(m.agreement.crossChecked, false);
});

test('wrong contracts and lying answers are refused', async () => {
  await assert.rejects(read({}, null, EMPTY), code('NO_CODE'));
  await assert.rejects(read({ REGISTRY: OTHER }), code('WRONG_REGISTRY'));
  await assert.rejects(read({ state: 6n }), code('WRONG_CONTRACT'));
  await assert.rejects(read({ state: 255n }), code('WRONG_CONTRACT'));
  for (const key of ['VAULT', 'state', 'sponsorClaimed', 'TRANCHE_BPS']) {
    await assert.rejects(read({ [key]: SHORT }), code('WRONG_CONTRACT'), key);
    await assert.rejects(read({ [key]: REVERT }), code('WRONG_CONTRACT'), key);
  }
});

test('answers that contradict each other or the registry make the pool INCONSISTENT and nothing is allowed', async () => {
  const cases = {
    canCancel: { canCancel: true }, canFinalize: { ...WORLDS.bonded, canFinalize: true }, cap: { totalUnderwritten: 10_001n }, stake: { underwrites: { [UW]: 5001n } },
    early: { sponsorClaimed: true }, paid: { claimed: { [UW]: true } }, shares: { underwriterSharePool: 1n }, ghost: { bondId: 1n }, noShares: { ...WORLDS.bonded, initialBondShares: 0n },
    late: { ...WORLDS.bonded, launchedAt: NOW + 1n }, minimum: { ...WORLDS.bonded, sponsorFirstLoss: 1n }, claimant: launched(1n, { claimant: OTHER }), vault: launched(1n, { vault: OTHER }),
    claim: launched(1n, { claimParams: '0x01' }), hugeClaim: launched(1n, { claimParams: '0x' + 'ab'.repeat(70_000) }),
    spec: launched(1n, { specHash: '0x' + '23'.repeat(32) }), deposit: launched(1n, { commitDepositWei: 1n }), tranche: launched(1n, { trancheBps: 1n }), afterDeadline: { ...WORLDS.bonded, FUNDING_DEADLINE: LAUNCH - 1n },
    none: launched(1n, { state: 0n }), settled: launched(3n, { state: 1n }), other: launched(2n, { state: 1n }),
    preview: { ...WORLDS.withdrawn, previewUnderwriterClaim: { [UW]: [3000n, 61n] } }, total: { sponsorFirstLoss: 1n << 200n },
  };
  for (const [name, world] of Object.entries(cases)) {
    const m = await read(world, UW);
    assert.equal(m.phase.phase, 'INCONSISTENT', name);
    assert.ok(m.contradictions.length > 0, name);
    assert.ok(m.actions.every((a) => a.allowed === false), name);
  }
  assert.equal((await read({ ...WORLDS.withdrawn, previewSponsorClaim: [1000n, 0n] }, SPONSOR)).phase.phase, 'INCONSISTENT');
});

test('input is validated without repeating it; the source must be connected and pinned', async () => {
  const s = await connected(node());
  for (const [pool, account] of [['secretvalue'], ['0x' + '00'.repeat(20)], [undefined], [POOL, 'secretvalue'], [POOL, 7], ['0x' + 'Ab'.repeat(20)]]) {
    await assert.rejects(readCoPool(s, pool, { account }), (e) => code('INPUT')(e) && !/secretvalue/.test(e.message));
  }
  await assert.rejects(readCoPool(new RegistryReader(node(), REG), POOL), code('NOT_CONNECTED'));
  await assert.rejects(readCoPool({}, POOL), TypeError);
  await assert.rejects(readAtOneBlock(null, async () => 1, 'x'), TypeError);
  await assert.rejects(readCoPool(await connected(node({}, { latestOnly: true })), POOL), code('NOT_PINNED'));
  const lone = new RegistryReader(node(), REG);
  await lone.connect();
  assert.equal((await readCoPool(lone, POOL)).state, 'FUNDING');
});

test('the verifier code is read in the same block: its hash before a launch, and whether it is unchanged after one', async () => {
  const hash = hashCode('0x60016000').hash;
  const before = await read(WORLDS.funding);
  assert.deepEqual([before.verifierCode, before.verifierIntact], [{ hash, size: 4 }, null]);
  const kept = await read({ ...WORLDS.bonded, bond: { verifierCodehash: hash } });
  assert.deepEqual([kept.verifierCode.hash, kept.verifierIntact], [hash, true]);
  const changed = await read({ ...WORLDS.bonded, bond: { verifierCodehash: '0x' + '99'.repeat(32) } });
  assert.equal(changed.verifierIntact, false);
  await assert.rejects(readCoPool(await connected(node({}, { codeFails: [VERIFIER] })), POOL), code('NOT_READ'));
});
