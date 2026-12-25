// topup-tx.test.js - the top-up preflight reads over a real two-reader Sources and fake nodes: the suggested minimum, the
// warnings, and that a failed or disputed read never produces a suggestion.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeNode, word, strWord, REG, ASSET } from './helpers/fake-node.js';
import { topUpPreflight } from '../js/topup-tx.js';
import { readForCreate, CreateError } from '../js/create-tx.js';
import { preflightTopUp } from '../js/preflight.js';
import { RegistryReader, hashCode } from '../js/registry.js';
import { Sources, SourceDisagreement } from '../js/sources.js';
import { RpcError } from '../js/rpc.js';

const CLAIMANT = '0x' + '01'.repeat(20);
const OTHER = '0x' + '02'.repeat(20);
const SEL = { balanceOf: '0x70a08231', allowance: '0xdd62ed3e', previewDeposit: '0xef8b30f7', convertToAssets: '0x07a2d13a', maxDeposit: '0x402d267d' };

/** The fake node plus the token and vault views a deposit needs. `answers` values: bigint, or a function that throws. */
function node(url, answers = {}, opts = {}, seen = []) {
  const a = { balanceOf: 10n ** 9n, allowance: 10n ** 9n, previewDeposit: 1000n, convertToAssets: 1000n, maxDeposit: 10n ** 12n, ...answers };
  const rpc = fakeNode({ url, decimals: word(6), symbol: strWord('mUSD'), bondOverrides: { verifierCodehash: hashCode('0x60016000').hash }, ...opts });
  const request = rpc.request.bind(rpc);
  rpc.request = async (method, params, extra) => {
    seen.push(method === 'eth_call' ? params[0].data.slice(0, 10) : method);
    const name = method === 'eth_call' && Object.keys(SEL).find((k) => params[0].data.startsWith(SEL[k]));
    if (!name) return request(method, params, extra);
    return typeof a[name] === 'function' ? a[name]() : word(a[name]);
  };
  return rpc;
}

async function connect(one = {}, two = one, opts = {}, opts2 = opts, seen = []) {
  const reader = new Sources([new RegistryReader(node('https://rpc-a.example', one, opts, seen), REG), new RegistryReader(node('https://rpc-b.example', two, opts2, seen), REG)]);
  await reader.connect();
  return reader;
}
async function setup(...args) {
  const reader = await connect(...args);
  const [view] = await reader.loadBonds([1n]);
  return { reader, view };
}

const run = async (one, req = {}, two) => {
  const { view } = await setup();
  const reader = await connect(one, two);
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

test('a read that fails is "not checked", keeps the zero warning, and only a read previewDeposit gives a suggestion', async () => {
  for (const name of Object.keys(SEL)) {
    const r = await run({ [name]: down });
    assert.equal(r.suggestedMinShares, name === 'previewDeposit' ? null : 995n, name);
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

/* ---- each read on its own */

const revertAll = () => { throw new RpcError('revert', 'execution reverted', { data: '0x' }); };
/** Every read a top-up depends on: how to make it fail, the problem it gives and what preflight then calls not checked. */
const READS = {
  asset: { opts: { failCalls: ['asset'] }, problem: /vault asset \(vault\.asset\(\)\)/, lost: [/vault asset/, /asset balance/, /allowance/] },
  balanceOf: { answers: { balanceOf: down }, problem: /balanceOf/, lost: [/asset balance/] },
  allowance: { answers: { allowance: down }, problem: /sender allowance/, lost: [/allowance/] },
  maxDeposit: { answers: { maxDeposit: down }, problem: /maxDeposit/, lost: [/deposit cap/] },
  previewDeposit: { answers: { previewDeposit: down }, problem: /previewDeposit/, lost: [/shares you would receive/, /entry loss/] },
  convertToAssets: { answers: { convertToAssets: down }, problem: /convertToAssets/, lost: [/entry loss/] },
  verifierCode: { opts: { codeFails: true }, problem: /code at the verifier/, lost: [/verifier code/] },
};
const merge = (names) => [
  Object.assign({}, ...names.map((n) => READS[n].answers)),
  { failCalls: names.flatMap((n) => READS[n].opts?.failCalls ?? []), codeFails: names.some((n) => READS[n].opts?.codeFails) },
];
async function check(answers, opts, req = {}) {
  // The bond view comes from healthy nodes; only the preflight reads meet the failing ones.
  const { view } = await setup();
  return topUpPreflight({ reader: await connect(answers, answers, opts), registry: REG, from: CLAIMANT, view, assets: '1000', ...req });
}
const names = Object.keys(READS);
const PAIRS = names.flatMap((a, i) => names.slice(i + 1).map((b) => [a, b]));

test('one read or two failing: exactly those (and what hangs on them) are not checked, the rest is still said', async () => {
  for (const failed of [...names.map((n) => [n]), ...PAIRS]) {
    const [answers, opts] = merge(failed);
    const r = await check(answers, opts, { from: OTHER });
    const label = failed.join('+');
    const lost = failed.flatMap((n) => READS[n].lost);
    for (const re of lost) assert.ok(r.notChecked.some((s) => re.test(s)), `${label}: ${re}`);
    for (const s of r.notChecked) assert.ok(lost.some((re) => re.test(s)), `${label}: unexpected ${s}`);
    // balanceOf and allowance hang on asset(), convertToAssets on previewDeposit: not asked when that one failed.
    const asked = failed.filter((n) => !(failed.includes('asset') && (n === 'balanceOf' || n === 'allowance')) && !(failed.includes('previewDeposit') && n === 'convertToAssets'));
    for (const n of asked) assert.ok(r.problems.some((p) => READS[n].problem.test(p)), `${label}: ${n}`);
    assert.equal(r.problems.length, asked.length, label);
    assert.match(r.problem, /request timed out|upstream timeout/, label);
    assert.ok(codes(r.warnings).includes('GiftToClaimant'), label);
    assert.equal(r.suggestedMinShares, failed.includes('previewDeposit') ? null : 995n, label);
    assert.deepEqual(r.blockers, [], label);
  }
});

test('what was read blocks or warns although another read failed', async () => {
  const short = await check({ allowance: 5n, maxDeposit: down }, {});
  assert.ok(codes(short.warnings).includes('ApproveNeeded'));
  assert.deepEqual(short.allowanceShort, { token: ASSET, allowance: 5n, amount: 1000n });
  assert.ok(codes((await check({ balanceOf: 1n, allowance: down }, {})).blockers).includes('InsufficientBalance'));
  assert.ok(codes((await check({ maxDeposit: 1n, balanceOf: down }, {})).blockers).includes('DepositCapExceeded'));
  assert.ok(codes((await check({ previewDeposit: 0n, maxDeposit: down }, {})).blockers).includes('SlippageExceeded'));
  assert.ok(codes((await check({ convertToAssets: 100n }, { failCalls: ['asset'] })).blockers).includes('DepositLossTooHigh'));
});

test('a refusal is told apart from a read that failed', async () => {
  const preview = await check({ previewDeposit: revertAll }, {});
  assert.ok(preview.notChecked.some((s) => /vault\.previewDeposit reverted/.test(s)), preview.notChecked.join());
  const value = await check({ convertToAssets: revertAll }, {});
  assert.ok(value.notChecked.some((s) => /vault\.convertToAssets reverted; the registry would revert/.test(s)), value.notChecked.join());
  // asset() and maxDeposit() refusing is an answer that preflight.js names, not a read to try again.
  const asset = await check({}, { assetReverts: true });
  assert.deepEqual([codes(asset.blockers), asset.problems], [['VaultCallFailed'], []]);
  const cap = await check({ maxDeposit: revertAll }, {});
  assert.deepEqual(cap.problems, []);
  assert.ok(cap.notChecked.some((s) => /vault\.maxDeposit reverted/.test(s)));
  assert.match((await check({ previewDeposit: down }, {})).notChecked.join(), /\(vault\.previewDeposit\)/);
});

test('an unread allowance is never taken as enough', async () => {
  for (const allowance of [down, revertAll]) {
    const r = await check({ allowance }, {});
    assert.ok(r.notChecked.some((s) => /allowance/.test(s)));
    assert.ok(r.warnings.some((w) => w.code === 'NotChecked' && /allowance/.test(w.message)));
    assert.match(r.problem, /sender allowance/);
    assert.equal(r.allowanceShort, null);
  }
});

test('an unread previewDeposit gives no suggestion, one endpoint failing it included', async () => {
  for (const previewDeposit of [down, revertAll]) assert.equal((await check({ previewDeposit }, {})).suggestedMinShares, null);
  const { reader, view } = await setup({}, { previewDeposit: down });
  const r = await topUpPreflight({ reader, registry: REG, from: CLAIMANT, view, assets: '1000' });
  assert.equal(r.suggestedMinShares, null);
  assert.match(r.problem, /previewDeposit/);
});

test('registry constants and validateClaim are not asked: their failing or differing changes nothing', async () => {
  const constants = ['MIN_COMMIT_DEPOSIT', 'MAX_COMMIT_DEPOSIT', 'MAX_TRANCHE_BPS', 'YIELD_FEE_BPS', 'SLASH_FEE_BPS'];
  const { reader, view } = await setup();
  const clean = await topUpPreflight({ reader, registry: REG, from: CLAIMANT, view, assets: '1000' });
  for (const [opts, opts2] of [[{ failCalls: constants }], [{ validate: 'error' }], [{ failCalls: constants }, {}], [{ validate: 'false' }, { validate: 'true' }]]) {
    const seen = [];
    const bad = await connect({}, {}, opts, opts2 ?? opts, seen);
    seen.length = 0;
    const r = await topUpPreflight({ reader: bad, registry: REG, from: CLAIMANT, view, assets: '1000' });
    assert.deepEqual(r, clean);
    assert.equal(bad.agreement.level === 'red', false);
    assert.equal(seen.length, 14, 'seven reads from each of two endpoints');
  }
});

test('a difference on any read a top-up uses still throws', async () => {
  for (const two of [{ balanceOf: 1n }, { allowance: 1n }, { maxDeposit: 1n }, { previewDeposit: 999n }, { convertToAssets: 999n }, { allowance: revertAll }]) {
    await assert.rejects(run({}, {}, two), SourceDisagreement);
  }
  const reader = await connect({}, {}, {}, { vaultAsset: OTHER });
  const { view } = await setup();
  await assert.rejects(topUpPreflight({ reader, registry: REG, from: CLAIMANT, view, assets: '1000' }), SourceDisagreement);
});

/* ---- the matrix: nothing is said less than when the preflight used every createBond read */

/** The preflight as it was: all of readForCreate or nothing. */
async function before(reader, view, assets) {
  let reads = {};
  try {
    ({ reads } = await readForCreate(reader, {
      registry: REG, from: CLAIMANT, vault: view.bond.vault.toLowerCase(), verifier: view.bond.verifier.toLowerCase(), claimParams: view.bond.claimParams, assets: BigInt(assets),
    }));
  } catch (e) {
    if (!(e instanceof CreateError)) throw e;
  }
  return preflightTopUp({ bond: view.bond, assets, minShares: 0n, reads: { ...reads, from: CLAIMANT, vaultViewOk: true } });
}

test('matrix: every read ok, bad, failed or reverted, alone and in pairs, never says less than before', async () => {
  const BAD = { balanceOf: 1n, allowance: 5n, maxDeposit: 1n, previewDeposit: 0n, convertToAssets: 1n };
  const states = [];
  for (const [name, bad] of Object.entries(BAD)) for (const v of [bad, down, revertAll]) states.push({ [name]: v });
  states.push({ asset: 'fail' }, { asset: 'revert' }, { verifierCode: 'fail' });
  const cases = [{}, ...states, ...states.flatMap((a, i) => states.slice(i + 1).filter((b) => Object.keys(b)[0] !== Object.keys(a)[0]).map((b) => ({ ...a, ...b })))];
  const { view } = await setup();
  let more = 0;
  for (const c of cases) {
    const { asset, verifierCode, ...answers } = c;
    const opts = { failCalls: asset === 'fail' ? ['asset'] : [], assetReverts: asset === 'revert', codeFails: verifierCode === 'fail' };
    const old = await before(await connect(answers, answers, opts), view, '1000');
    const now = await topUpPreflight({ reader: await connect(answers, answers, opts), registry: REG, from: CLAIMANT, view, assets: '1000' });
    const label = JSON.stringify(Object.keys(c)) + ' ' + Object.values(c).map((v) => (typeof v === 'function' ? v.name || 'fn' : String(v)));
    const said = (r) => [...r.blockers, ...r.warnings.filter((w) => w.code !== 'NotChecked')].map((x) => x.code + ': ' + x.message.replace(/; consider \d+ \(preview minus 50 bps\)/, ''));
    for (const s of said(old)) assert.ok(said(now).includes(s), `${label}: lost ${s}`);
    if (old.suggestedMinShares !== null) assert.equal(now.suggestedMinShares, old.suggestedMinShares, label);
    const item = (s) => s.replace(/ \(.*\)$/, ''); // the parenthesis says why, not what
    for (const s of now.notChecked) assert.ok(old.facts.notChecked.map(item).includes(item(s)), `${label}: newly not checked ${s}`);
    if (now.notChecked.length < old.facts.notChecked.length) more++;
  }
  assert.ok(cases.length > 100 && more > 50, `${cases.length} cases, ${more} say more`);
});
