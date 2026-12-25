// create-tx.test.js - the reads and the unsigned transactions behind #/create, over a real two-reader Sources and fake nodes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeNode, word, REG, VAULT, VERIFIER, ASSET } from './helpers/fake-node.js';
import { prepareCreate, readForCreate, CreateError } from '../js/create-tx.js';
import { WRITE_ABI, safeChecksum, buildUnsignedTx, buildSafeBatch } from '../js/tx-export.js';
import { preflightCreate } from '../js/preflight.js';
import { bondConditions } from '../js/conditions.js';
import { encodeCall } from '../js/abi.js';
import { toChecksumAddress } from '../js/address.js';
import { Sources, SourceDisagreement } from '../js/sources.js';
import { RpcClient, RpcError } from '../js/rpc.js';
import { RegistryReader, hashCode } from '../js/registry.js';
import { EMPTY_TIERS } from '../js/tiers.js';
import { bytesToHex, utf8ToBytes } from '../js/bytes.js';
import { keccak256 } from '../js/keccak.js';

const FROM = '0x' + '01'.repeat(20);
const CODE_HASH = hashCode('0x60016000').hash; // what the fake node serves for the vault and verifier
const INPUT = Object.freeze({
  vault: VAULT, verifier: VERIFIER, claimParams: '0x' + 'ab'.repeat(32), specHash: '0x' + '22'.repeat(32), metadataRef: '',
  unbondingDays: '30', trancheBps: '0', commitDepositWei: String(10n ** 16n), assets: '1000000', minSharesOut: '990000',
});
const sel = (signature) => bytesToHex(keccak256(utf8ToBytes(signature))).slice(0, 10);
const SEL = {
  asset: sel('asset()'), balance: sel('balanceOf(address)'), allowance: sel('allowance(address,address)'),
  previewShares: sel('previewDeposit(uint256)'), previewValue: sel('convertToAssets(uint256)'), maxDeposit: sel('maxDeposit(address)'),
};

/** A fake node that also answers the token and vault reads of createBond. `chain` = values, plus `fail` / `revert` lists. */
function node(url, chain, opts, requests) {
  const rpc = fakeNode({ url, ...opts });
  const real = rpc.request.bind(rpc);
  const values = { balance: 2_000_000n, allowance: 0n, previewShares: 1_000_000n, previewValue: 1_000_000n, maxDeposit: (1n << 256n) - 1n, ...chain };
  rpc.request = async (method, params, extra) => {
    if (method === 'eth_call' || method === 'eth_getCode') requests.push({ method, params });
    if (method === 'eth_call') {
      const s = params[0].data.slice(0, 10);
      const key = Object.keys(SEL).find((k) => SEL[k] === s);
      if (key && values.fail?.includes(key)) throw new RpcError('http', 'upstream timeout');
      if (key && values.revert?.includes(key)) throw new RpcError('revert', 'execution reverted', { data: '0x' });
      if (key && key !== 'asset') return word(values[key]);
    }
    return real(method, params, extra);
  };
  return rpc;
}

async function context({ chain = {}, chain2, node: opts = {}, single = false } = {}) {
  const requests = [];
  const readers = [new RegistryReader(node('https://rpc-a.example', chain, opts, requests), REG)];
  if (!single) readers.push(new RegistryReader(node('https://rpc-b.example', chain2 || chain, opts, requests), REG));
  const reader = new Sources(readers);
  const info = await reader.connect();
  requests.length = 0;
  return { reader, info, settings: { registry: REG, chainId: info.chainId }, tiers: EMPTY_TIERS, requests };
}

const run = (ctx, over = {}) => prepareCreate({
  reader: ctx.reader, info: ctx.info, registry: REG, tiers: ctx.tiers, from: FROM, input: { ...INPUT, ...over }, createdAt: 1000,
});

test('the exports this module relies on still exist', () => {
  for (const f of [preflightCreate, bondConditions, buildUnsignedTx, buildSafeBatch, safeChecksum]) assert.equal(typeof f, 'function');
  for (const m of ['_agreeCall']) assert.equal(typeof Sources.prototype[m], 'function', m);
  for (const m of ['ethCall', 'getCode']) assert.equal(typeof RpcClient.prototype[m], 'function', m);
});

test('a short allowance gives approve then createBond and one Safe batch with a valid checksum', async () => {
  const r = await run(await context());
  assert.deepEqual(r.blockers, []);
  assert.deepEqual(r.txs.map((t) => t.action), ['approve', 'createBond']);
  assert.equal(r.txs[0].to, toChecksumAddress(ASSET));
  assert.equal(r.txs[0].data, encodeCall(WRITE_ABI.approve, [toChecksumAddress(REG), 1_000_000n]));
  assert.equal(r.txs[1].to, toChecksumAddress(REG));
  assert.equal(r.batch.transactions.length, 2);
  assert.equal(r.batch.meta.checksum, safeChecksum(r.batch));
  assert.equal(r.batch.meta.createdFromSafeAddress, toChecksumAddress(FROM));
  assert.match(r.conditions.at(-1).text, /not proof that its claim is true/);
  assert.match(r.conditions.find((c) => c.id === 'yield-fee').text, /takes 10(\.0+)?% of recognised/);
  assert.match(r.conditions.find((c) => c.id === 'slash').text, /takes 3(\.0+)?% of the shares.*at most 15(\.0+)?%/);
  assert.equal(r.endpoints, 2);
});

test('the createBond call data carries every typed value in the order of CreateParams', async () => {
  const r = await run(await context(), { metadataRef: 'ipfs://x', trancheBps: '250', minSharesOut: '7' });
  assert.equal(r.txs[1].data.slice(0, 10), '0x3048d495'); // cast sig of src/PopperRegistry.sol createBond
  assert.equal(r.txs[1].data, encodeCall(WRITE_ABI.createBond, [[
    toChecksumAddress(VAULT), toChecksumAddress(VERIFIER), INPUT.claimParams, INPUT.specHash, 'ipfs://x', 30n * 86_400n, 250n, 10n ** 16n, 1_000_000n, 7n,
  ]]));
  assert.equal(r.txs[1].value, '0');
  assert.deepEqual(r.batch.transactions.map((t) => t.data), r.txs.map((t) => t.data));
});

test('validateClaim answering false blocks; a verifier without it is only "not checked"', async () => {
  const no = await run(await context({ node: { validate: 'false' } }));
  assert.deepEqual(no.blockers.map((b) => b.code), ['Unfalsifiable']);
  assert.deepEqual([no.txs, no.batch], [[], null]);
  const none = await run(await context({ node: { validate: 'revert' } }));
  assert.equal(none.txs.length, 2);
  assert.ok(none.warnings.some((w) => w.code === 'NotChecked' && /validateClaim/.test(w.message)));
  await assert.rejects(run(await context({ node: { validate: 'error' } })), (e) => e.kind === 'read' && /validateClaim/.test(e.message));
});

test('a stake above MAX_AMOUNT never yields a transaction, even when the vault preview overflows on it', async () => {
  // validateCreateBondInput (claimant.js) refuses the amount before anything is read; preflight.test.js covers the
  // AmountTooLarge blocker for callers that skip that validation
  const ctx = await context({ chain: { revert: ['previewShares'] } });
  await assert.rejects(run(ctx, { assets: String(1n << 128n) }), (e) => e.kind === 'input' && /MAX_AMOUNT/.test(e.message));
  assert.deepEqual(ctx.requests, [], 'nothing is read for an amount the registry can never hold');
  const top = await run(await context({ chain: { balance: (1n << 128n) - 1n, allowance: (1n << 128n) - 1n } }), { assets: String((1n << 128n) - 1n) });
  assert.ok(!top.blockers.some((b) => b.code === 'AmountTooLarge'), 'the largest amount the registry holds is not refused as too large');
});

test('no approve when the allowance suffices', async () => {
  const r = await run(await context({ chain: { allowance: 1_000_000n } }));
  assert.deepEqual(r.txs.map((t) => t.action), ['createBond']);
  assert.equal(r.batch, null);
});

test('a short balance is a blocker with no transaction', async () => {
  const r = await run(await context({ chain: { balance: 999_999n } }));
  assert.ok(r.blockers.some((b) => b.code === 'InsufficientBalance'));
  assert.deepEqual([r.txs, r.batch], [[], null]);
});

test('an address with no vault code blocks instead of reading it', async () => {
  const r = await run(await context(), { vault: '0x' + 'ee'.repeat(20) });
  assert.ok(r.blockers.some((b) => b.code === 'NotAContract'));
  assert.deepEqual(r.txs, []);
});

test('vault.asset() reverting is a blocker', async () => {
  const r = await run(await context({ node: { assetReverts: true } }));
  assert.ok(r.blockers.some((b) => b.code === 'VaultCallFailed'));
  assert.deepEqual(r.txs, []);
});

test('the unvetted vault, unknown verifier and zero minShares warnings; a listed verifier kind is recognised', async () => {
  const r = await run(await context(), { minSharesOut: '' });
  const codes = r.warnings.map((w) => w.code);
  for (const c of ['UnknownVerifier', 'UnvettedVault', 'MinSharesZero']) assert.ok(codes.includes(c), c);
  assert.equal(r.suggestedMinShares, 995_000n);
  const known = await context();
  known.tiers = { ...known.tiers, verifiers: [{ codehash: CODE_HASH, claimKind: 'canary' }] };
  const k = await run(known, { claimParams: '0x' + 'ab'.repeat(32), kind: 'keyCompromise' });
  assert.ok(k.blockers.some((b) => b.code === 'KindMismatch'));
});

for (const [name, fail] of [['balanceOf', 'balance'], ['allowance', 'allowance'], ['previewDeposit', 'previewShares'], ['convertToAssets', 'previewValue']]) {
  test(`a failing ${name} read gives no output and names the read`, async () => {
    const ctx = await context({ chain: { fail: [fail] } });
    await assert.rejects(run(ctx), (e) => e instanceof CreateError && e.kind === 'read' && e.message.includes(name));
  });
  test(`a reverting ${name} is also a failed read`, async () => {
    const ctx = await context({ chain: { revert: [fail] } });
    await assert.rejects(run(ctx), (e) => e instanceof CreateError && e.kind === 'read' && e.message.includes(name));
  });
}

test('a failed asset read gives no output', async () => {
  await assert.rejects(run(await context({ chain: { fail: ['asset'] } })), (e) => e.kind === 'read' && /vault\.asset/.test(e.message));
});

test('endpoints that disagree on the balance are an error', async () => {
  const ctx = await context({ chain2: { balance: 5n } });
  await assert.rejects(run(ctx), SourceDisagreement);
  assert.equal(ctx.reader.agreement.level, 'red');
});

test('bad input is refused before anything is read', async () => {
  const ctx = await context();
  for (const [over, from] of [[{ vault: 'nope' }], [{ assets: '1.5' }], [{}, 'x'], [{}, '0x' + '0'.repeat(40)]]) {
    await assert.rejects(
      prepareCreate({ reader: ctx.reader, info: ctx.info, registry: REG, tiers: ctx.tiers, from: from ?? FROM, input: { ...INPUT, ...over } }),
      (e) => e instanceof CreateError && e.kind === 'input',
    );
  }
  assert.equal(ctx.requests.length, 0);
});

test('an unpinned endpoint is refused', async () => {
  const reader = { active: [{ tag: 'latest' }] };
  await assert.rejects(readForCreate(reader, { registry: REG, from: FROM, vault: VAULT, verifier: VERIFIER, claimParams: '0x', assets: 1n }), /pinned block/);
});

test('the balance and allowance are asked of the asset for the sender, the share value of the vault for the previewed shares', async () => {
  const ctx = await context({ chain: { previewShares: 995_000n }, single: true });
  await run(ctx);
  const arg = (v) => word(BigInt(v)).slice(2);
  const calls = ctx.requests.filter((q) => q.method === 'eth_call').map((q) => [q.params[0].to.toLowerCase(), q.params[0].data]);
  for (const expected of [
    [ASSET, SEL.balance + arg(FROM)],
    [ASSET, SEL.allowance + arg(FROM) + arg(REG)],
    [VAULT, SEL.previewShares + arg(1_000_000)],
    [VAULT, SEL.previewValue + arg(995_000)],
    [VAULT, SEL.maxDeposit + arg(REG)],
  ]) assert.ok(calls.some((c) => c[0] === expected[0] && c[1] === expected[1]), expected[1]);
});

test('every read is tagged with the pinned block', async () => {
  const ctx = await context();
  await run(ctx);
  assert.ok(ctx.requests.length > 0);
  for (const q of ctx.requests) assert.equal(q.params[1], ctx.info.block.numberHex, q.method);
});

test('the vault deposit cap is read for the registry and blocks above it, with no transaction', async () => {
  const r = await run(await context({ chain: { maxDeposit: 999_999n } }));
  assert.deepEqual(r.blockers.map((b) => b.code), ['DepositCapExceeded']);
  assert.match(r.blockers[0].message, /999999/);
  assert.deepEqual([r.txs, r.batch], [[], null]);
  assert.equal((await run(await context({ chain: { maxDeposit: 1_000_000n } }))).txs.length, 2);
});

test('a reverting maxDeposit is "not checked"; a failed or disagreeing one gives no output', async () => {
  const r = await run(await context({ chain: { revert: ['maxDeposit'] } }));
  assert.equal(r.txs.length, 2);
  assert.ok(r.warnings.some((w) => w.code === 'NotChecked' && /deposit cap/.test(w.message)));
  await assert.rejects(run(await context({ chain: { fail: ['maxDeposit'] } })), (e) => e instanceof CreateError && e.kind === 'read' && /maxDeposit/.test(e.message));
  await assert.rejects(run(await context({ chain2: { maxDeposit: 5n } })), SourceDisagreement);
});

// The registry reads asset() and convertToAssets() with SafeCalls.staticWord: anything but exactly 32 bytes is
// VaultCallFailed, so a longer answer must never yield a transaction.
/** Both endpoints append one extra word to the answers of the named view. */
async function longAnswers(key, only = [0, 1]) {
  const selector = key === 'asset' ? SEL.asset : SEL.previewValue;
  const ctx = await context();
  only.forEach((i) => {
    const rpc = ctx.reader.active[i].rpc;
    const real = rpc.request;
    rpc.request = async (method, params, extra) => {
      const answer = await real(method, params, extra);
      return method === 'eth_call' && params[0].data.startsWith(selector) ? answer + '00'.repeat(32) : answer;
    };
  });
  return ctx;
}

test('a vault.asset() answer longer than one word is a blocker with no transaction', async () => {
  const r = await run(await longAnswers('asset'));
  assert.ok(r.blockers.some((b) => b.code === 'VaultCallFailed'));
  assert.deepEqual([r.txs, r.batch], [[], null]);
});

test('a convertToAssets() answer longer than one word gives no output and names the read', async () => {
  await assert.rejects(run(await longAnswers('previewValue')),
    (e) => e instanceof CreateError && e.kind === 'read' && /convertToAssets/.test(e.message) && /malformed return data/.test(e.message));
});

test('only one endpoint giving a long answer is a disagreement', async () => {
  for (const key of ['asset', 'previewValue']) await assert.rejects(run(await longAnswers(key, [1])), SourceDisagreement, key);
});
