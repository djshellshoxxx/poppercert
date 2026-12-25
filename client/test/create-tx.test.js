// create-tx.test.js - the reads and the unsigned transactions behind #/create, over a real two-reader Sources and fake nodes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeNode, word, REG, VAULT, VERIFIER, ASSET } from './helpers/fake-node.js';
import { prepareCreate, readForCreate, readForDeposit, CreateError } from '../js/create-tx.js';
import { WRITE_ABI, safeChecksum, buildUnsignedTx, buildSafeBatch } from '../js/tx-export.js';
import { preflightCreate } from '../js/preflight.js';
import { bondConditions } from '../js/conditions.js';
import { encodeCall, decodeOutputs, AbiError } from '../js/abi.js';
import { REGISTRY_ABI, VAULT_ABI, VERIFIER_ABI } from '../js/registry-abi.js';
import { describeFailure } from '../js/registry.js';
import { isDelegationDesignator, MAX_AMOUNT } from '../js/preflight.js';
import { isHex } from '../js/bytes.js';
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

/* ---- readForCreate against its earlier form */

// A frozen copy of readForCreate as it was before the reads were shared with readForDeposit. TEST ONLY: it is the oracle.
const fnView = (name, inputs, type) => ({ type: 'function', name, inputs: inputs.map((t, i) => ({ name: 'a' + i, type: t })), outputs: [{ name: '', type }], stateMutability: 'view' });
const abiFn = (abi, name) => abi.find((f) => f.type === 'function' && f.name === name);
async function readForCreateBefore(reader, { registry, from, vault, verifier, claimParams, assets }) {
  const read = async (label, ask, allowRevert = false) => {
    try {
      return await reader._agreeCall(ask, 'CREATE_DISAGREE', `The two RPC endpoints disagree on ${label}.`);
    } catch (e) {
      if (e instanceof SourceDisagreement || e?.name === 'SourceDisagreement') throw e;
      const answered = (e instanceof RpcError && e.kind === 'revert') || e instanceof AbiError;
      if (answered && allowRevert) return 'revert';
      throw new CreateError('read', `Could not read ${label}: ${describeFailure(e)}`, label);
    }
  };
  const call = (to, fn, args) => async (r) => decodeOutputs(fn, await r.rpc.ethCall(to, encodeCall(fn, args), r.tag))[0];
  const wordCall = (to, fn, args) => async (r) => {
    const data = await r.rpc.ethCall(to, encodeCall(fn, args), r.tag);
    if (data.length !== 2 + 64) throw new AbiError('SIZE', 'the answer is not exactly one word');
    return decodeOutputs(fn, data)[0];
  };
  const code = (address) => async (r) => {
    const hex = await r.rpc.getCode(address, r.tag);
    if (!isHex(hex)) throw new RpcError('shape', 'code is not hex');
    return hex.toLowerCase();
  };
  const constants = {};
  for (const [key, name] of [['minCommitDeposit', 'MIN_COMMIT_DEPOSIT'], ['maxCommitDeposit', 'MAX_COMMIT_DEPOSIT'], ['maxTrancheBps', 'MAX_TRANCHE_BPS'], ['yieldFeeBps', 'YIELD_FEE_BPS'], ['slashFeeBps', 'SLASH_FEE_BPS']]) {
    constants[key] = await read(`the registry ${name}`, call(registry, abiFn(REGISTRY_ABI, name), []));
  }
  const reads = { vaultCode: await read('the code at the vault address', code(vault)), verifierCode: await read('the code at the verifier address', code(verifier)) };
  if (reads.vaultCode !== '0x') {
    reads.vaultAsset = await read('the vault asset (vault.asset())', wordCall(vault, abiFn(VAULT_ABI, 'asset'), []), true);
    reads.maxDeposit = await read('the vault deposit cap (maxDeposit)', call(vault, fnView('maxDeposit', ['address'], 'uint256'), [registry]), true);
    if (reads.vaultAsset !== 'revert' && BigInt(reads.vaultAsset) !== 0n) {
      const token = reads.vaultAsset;
      reads.balance = await read('the sender asset balance (balanceOf)', call(token, fnView('balanceOf', ['address'], 'uint256'), [from]));
      reads.allowance = await read('the sender allowance (allowance)', call(token, fnView('allowance', ['address', 'address'], 'uint256'), [from, registry]));
      if (assets <= MAX_AMOUNT) {
        reads.previewShares = await read('the vault preview (previewDeposit)', call(vault, fnView('previewDeposit', ['uint256'], 'uint256'), [assets]));
        reads.previewValue = await read('the vault share value (convertToAssets)', wordCall(vault, fnView('convertToAssets', ['uint256'], 'uint256'), [reads.previewShares]));
      }
    }
  }
  if (reads.verifierCode !== '0x' && !isDelegationDesignator(reads.verifierCode)) {
    reads.claimValid = await read('validateClaim on the verifier', call(verifier, abiFn(VERIFIER_ABI, 'validateClaim'), [claimParams]), true);
  }
  return { reads, constants };
}

const QUERY = Object.freeze({ registry: REG, from: FROM, vault: VAULT, verifier: VERIFIER, claimParams: INPUT.claimParams, assets: 1_000_000n });

/** Every chain state the create tests above use, as [name, context options, query overrides, answer mangler]. */
const DIFF_CASES = [
  ['clean', {}],
  ['single endpoint', { single: true }],
  ['allowance enough', { chain: { allowance: 1_000_000n } }],
  ['short balance', { chain: { balance: 999_999n } }],
  ['validateClaim false', { node: { validate: 'false' } }],
  ['validateClaim reverts', { node: { validate: 'revert' } }],
  ['validateClaim error', { node: { validate: 'error' } }],
  ['no vault code', {}, { vault: '0x' + 'ee'.repeat(20) }],
  ['no verifier code', {}, { verifier: '0x' + 'ee'.repeat(20) }],
  ['asset reverts', { node: { assetReverts: true } }],
  ['asset zero', { node: { vaultAsset: '0x' + '0'.repeat(40) } }],
  ['amount above MAX_AMOUNT', { chain: { revert: ['previewShares'] } }, { assets: 1n << 128n }],
  ...['asset', 'balance', 'allowance', 'previewShares', 'previewValue', 'maxDeposit'].flatMap((k) => [
    [`${k} fails`, { chain: { fail: [k] } }],
    [`${k} reverts`, { chain: { revert: [k] } }],
  ]),
  ['balance differs', { chain2: { balance: 5n } }],
  ['maxDeposit differs', { chain2: { maxDeposit: 5n } }],
  ['long asset answer', {}, {}, ['asset', [0, 1]]],
  ['long convertToAssets answer', {}, {}, ['previewValue', [0, 1]]],
  ['one long asset answer', {}, {}, ['asset', [1]]],
  ['delegated verifier', {}, {}, null, '0xef0100' + '11'.repeat(20)],
];

test('readForCreate gives what it gave before the reads were shared: same results, same errors, same calls', async () => {
  for (const [name, opts, over = {}, long, verifierCode] of DIFF_CASES) {
    const outcome = async (fn) => {
      const ctx = long ? await longAnswers(long[0], long[1]) : await context(opts);
      if (verifierCode) {
        for (const { rpc } of ctx.reader.active) {
          const real = rpc.request;
          rpc.request = async (method, params, extra) => {
            const answer = await real(method, params, extra);
            return method === 'eth_getCode' && params[0] === VERIFIER ? verifierCode : answer;
          };
        }
      }
      let got;
      try {
        got = { ok: await fn(ctx.reader, { ...QUERY, ...over }) };
      } catch (e) {
        got = { error: [e.name, e.message, e.kind ?? null, e.read ?? null] };
      }
      return { ...got, level: ctx.reader.agreement.level, calls: ctx.requests.map((q) => JSON.stringify(q)) };
    };
    assert.deepEqual(await outcome(readForCreate), await outcome(readForCreateBefore), name);
  }
});

/* ---- the deposit-only read */

const DEPOSIT_KEYS = ['vaultAsset', 'maxDeposit', 'balance', 'allowance', 'previewShares', 'previewValue', 'verifierCode'];

test('readForDeposit asks only what a top-up depends on, at the pinned block, and agrees with readForCreate', async () => {
  const ctx = await context();
  const { reads, outcomes } = await readForDeposit(ctx.reader, QUERY);
  assert.deepEqual(Object.keys(reads).sort(), [...DEPOSIT_KEYS].sort());
  for (const k of DEPOSIT_KEYS) assert.deepEqual(outcomes[k], { status: 'answered' }, k);
  assert.equal(ctx.requests.length, DEPOSIT_KEYS.length * 2);
  for (const q of ctx.requests) {
    assert.equal(q.params[1], ctx.info.block.numberHex);
    const to = q.method === 'eth_call' ? q.params[0].to.toLowerCase() : q.params[0].toLowerCase();
    assert.notEqual(to, REG, 'no registry constant');
    if (to === VERIFIER) assert.equal(q.method, 'eth_getCode', 'no validateClaim');
    if (to === VAULT) assert.equal(q.method, 'eth_call', 'no vault code');
  }
  const full = await readForCreate((await context()).reader, QUERY);
  for (const k of DEPOSIT_KEYS) assert.deepEqual(reads[k], full.reads[k], k);
});

test('readForDeposit judges each read on its own: reverted, failed, undecodable', async () => {
  const reverted = await readForDeposit((await context({ chain: { revert: ['balance'] } })).reader, QUERY);
  assert.equal(reverted.outcomes.balance.status, 'reverted');
  assert.match(reverted.outcomes.balance.problem, /^Could not read the sender asset balance/);
  assert.ok(!('balance' in reverted.reads), 'a refused balance read is no balance');
  assert.equal(reverted.outcomes.allowance.status, 'answered');
  const failed = await readForDeposit((await context({ chain: { fail: ['maxDeposit', 'allowance'] } })).reader, QUERY);
  assert.deepEqual(['maxDeposit', 'allowance'].map((k) => failed.outcomes[k].status), ['failed', 'failed']);
  assert.ok(!('maxDeposit' in failed.reads) && !('allowance' in failed.reads));
  assert.equal(failed.reads.balance, 2_000_000n);
  const odd = await readForDeposit((await longAnswers('previewValue')).reader, QUERY);
  assert.equal(odd.outcomes.previewValue.status, 'undecodable');
  assert.ok(!('previewValue' in odd.reads));
});

test('readForDeposit: a read that depends on one without a usable answer is not asked', async () => {
  const noAsset = await readForDeposit((await context({ chain: { fail: ['asset'] } })).reader, QUERY);
  assert.ok(!('balance' in noAsset.outcomes) && !('allowance' in noAsset.outcomes));
  assert.equal(noAsset.reads.previewShares, 1_000_000n);
  const bad = await readForDeposit((await context({ node: { assetReverts: true } })).reader, QUERY);
  assert.equal(bad.reads.vaultAsset, 'revert');
  assert.ok(!('previewShares' in bad.outcomes));
  const noPreview = await readForDeposit((await context({ chain: { fail: ['previewShares'] } })).reader, QUERY);
  assert.ok(!('previewValue' in noPreview.outcomes));
});

test('readForDeposit throws when the endpoints differ, and refuses an unpinned endpoint', async () => {
  for (const chain2 of [{ balance: 5n }, { maxDeposit: 5n }, { previewShares: 5n }, { allowance: 5n }]) {
    const ctx = await context({ chain2 });
    await assert.rejects(readForDeposit(ctx.reader, QUERY), SourceDisagreement);
    assert.equal(ctx.reader.agreement.level, 'red');
  }
  await assert.rejects(readForDeposit({ active: [{ tag: 'latest' }] }, QUERY), /pinned block/);
});
