// topup-tx.test.js - the top-up preflight reads over a real two-reader Sources and fake nodes: the suggested minimum, the
// warnings, and that a failed or disputed read never produces a suggestion.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeNode, word, strWord, REG, ASSET } from './helpers/fake-node.js';
import { topUpPreflight } from '../js/topup-tx.js';
import { RegistryReader, hashCode } from '../js/registry.js';
import { Sources, SourceDisagreement } from '../js/sources.js';
import { RpcError } from '../js/rpc.js';

const CLAIMANT = '0x' + '01'.repeat(20);
const OTHER = '0x' + '02'.repeat(20);
const SEL = { balanceOf: '0x70a08231', allowance: '0xdd62ed3e', previewDeposit: '0xef8b30f7', convertToAssets: '0x07a2d13a', maxDeposit: '0x402d267d' };

/** The fake node plus the token and vault views a deposit needs. `answers` values: bigint, or a function that throws. */
function node(url, answers = {}) {
  const a = { balanceOf: 10n ** 9n, allowance: 10n ** 9n, previewDeposit: 1000n, convertToAssets: 1000n, maxDeposit: 10n ** 12n, ...answers };
  const rpc = fakeNode({ url, decimals: word(6), symbol: strWord('mUSD'), bondOverrides: { verifierCodehash: hashCode('0x60016000').hash } });
  const request = rpc.request.bind(rpc);
  rpc.request = async (method, params, extra) => {
    const name = method === 'eth_call' && Object.keys(SEL).find((k) => params[0].data.startsWith(SEL[k]));
    if (!name) return request(method, params, extra);
    return typeof a[name] === 'function' ? a[name]() : word(a[name]);
  };
  return rpc;
}

async function setup(one = {}, two = one) {
  const reader = new Sources([new RegistryReader(node('https://rpc-a.example', one), REG), new RegistryReader(node('https://rpc-b.example', two), REG)]);
  await reader.connect();
  const [view] = await reader.loadBonds([1n]);
  return { reader, view };
}

const run = async (one, req = {}, two) => {
  const { reader, view } = await setup(one, two);
  return topUpPreflight({ reader, registry: REG, from: CLAIMANT, view, assets: '1000', ...req });
};
const codes = (list) => list.map((x) => x.code);
const down = () => { throw new RpcError('timeout', 'request timed out'); };

test('a clean top-up suggests previewDeposit minus 50 bps and says what a blank or zero minimum means', async () => {
  for (const minShares of [undefined, '', '0']) {
    const r = await run({}, { minShares });
    assert.deepEqual(r.blockers, []);
    assert.equal(r.suggestedMinShares, 995n);
    assert.ok(codes(r.warnings).includes('MinSharesZero'), String(minShares));
    assert.equal(r.problem, null);
    assert.equal(r.allowanceShort, null);
    assert.deepEqual(r.notChecked, []);
  }
  assert.ok(!codes((await run({}, { minShares: '900' })).warnings).includes('MinSharesZero'));
});

test('each thing that would stop or surprise a top-up is named', async () => {
  const short = await run({ allowance: 5n });
  assert.ok(codes(short.warnings).includes('ApproveNeeded'));
  assert.deepEqual(short.allowanceShort, { token: ASSET, allowance: 5n, amount: 1000n });
  assert.ok(codes((await run({ balanceOf: 1n })).blockers).includes('InsufficientBalance'));
  assert.ok(codes((await run({ maxDeposit: 1n })).blockers).includes('DepositCapExceeded'));
  assert.ok(codes((await run({}, { minShares: '1001' })).blockers).includes('SlippageExceeded'));
  assert.ok(codes((await run({ convertToAssets: 100n })).blockers).includes('DepositLossTooHigh'));
  assert.ok(codes((await run({}, { from: OTHER })).warnings).includes('GiftToClaimant'));
});

test('a read that fails is "not checked", keeps the zero warning and never gives a suggestion', async () => {
  for (const name of Object.keys(SEL)) {
    const r = await run({ [name]: down });
    assert.equal(r.suggestedMinShares, null, name);
    assert.match(r.problem, /^Could not read .*request timed out/, name);
    assert.ok(r.notChecked.length, name);
    assert.ok(codes(r.warnings).includes('NotChecked'), name);
    assert.ok(codes(r.warnings).includes('MinSharesZero'), name);
    assert.equal(r.allowanceShort, null, name);
  }
});

test('endpoints that differ throw, so there is no suggestion', async () => {
  await assert.rejects(run({}, {}, { previewDeposit: 999n }), SourceDisagreement);
});

test('a bond view without a checked vault value leaves the skim as not checked', async () => {
  const { reader, view } = await setup();
  const r = await topUpPreflight({ reader, registry: REG, from: CLAIMANT, view: { ...view, unchecked: ['slashable'] }, assets: '1000' });
  assert.ok(r.notChecked.some((s) => /yield skim/.test(s)));
});

test('the bond state, the skim, the pinned asset and the pinned verifier all come from the bond view', async () => {
  const { reader, view } = await setup();
  const check = (over) => topUpPreflight({ reader, registry: REG, from: CLAIMANT, view: { ...view, ...over }, assets: '1000', minShares: '900' });
  const clean = await check({});
  assert.deepEqual([clean.blockers, clean.warnings], [[], []]);
  assert.deepEqual(codes((await check({ slashable: { ok: false, assets: 0n } })).blockers), ['VaultCallFailed']);
  assert.deepEqual(codes((await check({ bond: { ...view.bond, state: 2n } })).blockers), ['WrongState']);
  assert.deepEqual(codes((await check({ bond: { ...view.bond, asset: OTHER } })).blockers), ['AssetMismatch']);
  assert.deepEqual(codes((await check({ bond: { ...view.bond, verifierCodehash: '0x' + '11'.repeat(32) } })).warnings), ['VerifierChanged']);
});
