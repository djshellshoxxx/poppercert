// popper-bond.test.mjs - CLI behaviour over the fake node: blockers, unsigned plans, Safe files, two-source disagreement,
// terms, redeem, and hostile input. Run: node --test tools/popper-bond.test.mjs. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, USAGE, CORE_READS } from './popper-bond.mjs';
import { prepareCreate, CreateError } from '../client/js/create-tx.js';
import { Sources } from '../client/js/sources.js';
import { RegistryReader } from '../client/js/registry.js';
import { parseTiers } from '../client/js/tiers.js';
import { fakeNode, word, strWord, REG, VAULT, ASSET, VERIFIER, EMPTY } from '../client/test/helpers/fake-node.js';
import { validate } from '../client/js/json-schema.js';
import { encodeCall, selector } from '../client/js/abi.js';
import { hashCode } from '../client/js/registry.js';
import { buildUnsignedTx, safeChecksum } from '../client/js/tx-export.js';
import { toChecksumAddress } from '../client/js/address.js';

const ME = '0x' + '12'.repeat(20);
const CODE = '0x60016000'; // what the fake node answers for eth_getCode
const HASH = hashCode(CODE).hash;
const TIERS = JSON.stringify({ version: 1, registries: [], vaults: [], rpcs: [], verifiers: [{ name: 't', source: 't', audited: false, codehash: HASH, claimKind: 'canary' }] });
const sel = (sig, ...inputs) => selector({ type: 'function', name: sig, inputs: inputs.map((type) => ({ type })) });
const S = {
  balanceOf: sel('balanceOf', 'address'), allowance: sel('allowance', 'address', 'address'), previewDeposit: sel('previewDeposit', 'uint256'),
  convertToAssets: sel('convertToAssets', 'uint256'), previewRedeem: sel('previewRedeem', 'uint256'), maxRedeem: sel('maxRedeem', 'address'),
  asset: sel('asset'), maxDeposit: sel('maxDeposit', 'address'),
};

/** fake node plus the token / vault reads. `v` values: bigint, 'revert', 'fail' (transient). `codes` overrides eth_getCode. */
function node(v = {}, codes = {}, opts = {}) {
  const values = { assetBalance: 5_000_000n, allowance: 5_000_000n, previewDeposit: 1_000_000n, convertToAssets: 1_000_000n, shareBalance: 500n, maxRedeem: 500n, previewRedeem: 480n, maxDeposit: (1n << 256n) - 1n, ...v };
  const rpc = fakeNode({ decimals: word(6), symbol: strWord('mUSD'), ...opts });
  const inner = rpc.fetch;
  const own = (r) => {
    let val;
    if (r.method === 'eth_getCode') {
      const c = codes[r.params[0].toLowerCase()];
      return c === undefined ? null : { jsonrpc: '2.0', id: r.id, result: c };
    }
    if (r.method !== 'eth_call') return null;
    const { to, data } = r.params[0];
    const s = data.slice(0, 10);
    if (to.toLowerCase() === ASSET && s === S.balanceOf) val = values.assetBalance;
    else if (to.toLowerCase() === ASSET && s === S.allowance) val = values.allowance;
    else if (to.toLowerCase() === VAULT && s === S.balanceOf) val = values.shareBalance;
    else if (to.toLowerCase() === VAULT && s === S.asset && values.asset !== undefined) return { jsonrpc: '2.0', id: r.id, result: values.asset };
    else if (to.toLowerCase() === VAULT) val = values[Object.keys(S).find((k) => S[k] === s)];
    if (val === undefined) return null;
    if (val === 'revert') return { jsonrpc: '2.0', id: r.id, error: { code: 3, message: 'execution reverted', data: '0x' } };
    if (val === 'long') return { jsonrpc: '2.0', id: r.id, result: word(1_000_000n) + '00'.repeat(32) };
    if (val === 'fail') return { jsonrpc: '2.0', id: r.id, error: { code: -32000, message: 'upstream timeout' } };
    return { jsonrpc: '2.0', id: r.id, result: word(val) };
  };
  rpc.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const reqs = Array.isArray(body) ? body : [body];
    const out = [];
    for (const r of reqs) out.push(own(r) || (await (await inner(url, { body: JSON.stringify(r) })).json()));
    return new Response(JSON.stringify(Array.isArray(body) ? out : out[0]));
  };
  return rpc;
}

async function run(argv, { nodes = [node()], files } = {}) {
  const out = [];
  const err = [];
  let i = 0;
  const code = await main(argv, {
    writeOut: (l) => out.push(l),
    writeErr: (l) => err.push(l),
    mkClient: () => nodes[Math.min(i++, nodes.length - 1)],
    readTiers: () => TIERS,
    now: () => 1_700_000_000_000,
    ...(files ? { writeNew: (p, d) => { if (files.has(p)) throw Object.assign(new Error('x'), { code: 'EEXIST' }); files.set(p, d); } } : {}),
  });
  const text = out.join('\n');
  let json = null;
  if (argv.includes('--json')) json = JSON.parse(text);
  return { code, out: text, err: err.join('\n'), json };
}

const NET = ['--registry', toChecksumAddress(REG), '--rpc', 'https://a.example'];
const CREATE = (over = {}) => {
  const f = { vault: VAULT, verifier: VERIFIER, 'claim-params': '0x' + '22'.repeat(32), 'spec-hash': '0x' + '33'.repeat(32), 'unbonding-days': '30', 'commit-deposit-wei': '10000000000000000', assets: '1000000', 'min-shares-out': '990000', from: ME, ...over };
  return ['preflight', 'create', ...NET, ...Object.entries(f).flatMap(([k, v]) => (v === null ? [] : ['--' + k, v]))];
};
const TOPUP = (...extra) => ['preflight', 'topup', ...NET, '--from', ME, '--bond', '1', '--assets', '1000', '--min-shares-out', '1', ...extra];
const codes = (r) => r.json.blockers.map((b) => b.code);
// bond #1 of the fake node, with the verifier code pinned to what eth_getCode answers
const bondNode = (v, over = {}) => node({ previewDeposit: 1000n, convertToAssets: 1000n, ...v }, {}, { bondOverrides: { verifierCodehash: HASH, ...over } });

test('clean create: exit 0, one createBond transaction identical to tx-export, no approve', async () => {
  const r = await run([...CREATE(), '--unsigned', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.blockers, []);
  assert.deepEqual(r.json.transactions.map((t) => t.action), ['createBond']);
  const expected = buildUnsignedTx({
    action: 'createBond', chainId: 31337n, registry: REG,
    params: { input: { vault: VAULT, verifier: VERIFIER, claimParams: '0x' + '22'.repeat(32), specHash: '0x' + '33'.repeat(32), unbondingDays: '30', commitDepositWei: '10000000000000000', assets: '1000000', minSharesOut: '990000' } },
  });
  assert.equal(r.json.transactions[0].data, expected.data);
  assert.equal(r.json.facts.verifierKind, 'canary');
});

test('short allowance puts an approve first, for the exact amount, to the vault asset', async () => {
  const r = await run([...CREATE(), '--unsigned', '--json'], { nodes: [node({ allowance: 10n })] });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.transactions.map((t) => t.action), ['approve', 'createBond']);
  assert.equal(r.json.transactions[0].to.toLowerCase(), ASSET);
  assert.equal(r.json.transactions[0].data, encodeCall({ type: 'function', name: 'approve', inputs: [{ type: 'address' }, { type: 'uint256' }] }, [REG, 1_000_000n]));
});

test('blockers print no transaction data and write no file; --force does, loudly', async () => {
  for (const [nodes, over, code] of [
    [[node({ assetBalance: 1n })], {}, 'InsufficientBalance'],
    [[node({}, { [VERIFIER]: '0x' })], {}, 'NotAContract'],
    [[node({}, { [VERIFIER]: '0xef0100' + '11'.repeat(20) })], {}, 'DelegatedVerifier'],
    [[node()], { kind: 'keyCompromise' }, 'KindMismatch'],
    [[node({ convertToAssets: 900_000n })], {}, 'DepositLossTooHigh'],
    [[node()], { 'unbonding-days': '400' }, 'UnbondingPeriodOutOfRange'],
  ]) {
    const files = new Map();
    const r = await run([...CREATE(over), '--unsigned', '--safe-out', 's.json', '--json'], { nodes, files });
    assert.equal(r.code, 1, code);
    assert.ok(codes(r).includes(code), code + ' in ' + codes(r));
    assert.equal(r.json.transactions, undefined);
    assert.equal(files.size, 0);
    assert.doesNotMatch(r.out, /"data"/);
  }
  const forced = await run([...CREATE(), '--unsigned', '--force'], { nodes: [node({ assetBalance: 1n })] });
  assert.equal(forced.code, 0);
  assert.match(forced.out, /BLOCKER \[InsufficientBalance\]/);
  assert.match(forced.err, /WARNING: --force/);
  assert.match(forced.out, /"data":"0x/);
  assert.match(forced.err, /expected to revert/);
  // the registry ACCEPTS these: the warning must not promise a revert that will not come
  for (const [over, opts] of [[{}, { validate: 'false' }], [{ kind: 'keyCompromise' }, {}]]) {
    const r = await run([...CREATE(over), '--unsigned', '--force'], { nodes: [node({}, {}, opts)] });
    assert.equal(r.code, 0);
    assert.match(r.err, /WARNING: --force/);
    assert.match(r.err, /registry would accept/);
    assert.doesNotMatch(r.err, /expected to revert/);
  }
  // --force cannot make tx-export accept what it cannot encode
  const bad = await run([...CREATE({ 'unbonding-days': '400' }), '--unsigned', '--force', '--json']);
  assert.equal(bad.code, 1);
  assert.match(bad.json.error, /365 days/);
  assert.equal(bad.json.transactions, undefined);
});

test('without --force a blocker exits 1 even with no --unsigned, and never claims success when clean', async () => {
  assert.equal((await run(CREATE(), { nodes: [node({ assetBalance: 1n })] })).code, 1);
  const r = await run(CREATE());
  assert.equal(r.code, 0);
  assert.match(r.out, /not a promise/);
  assert.doesNotMatch(r.out, /will succeed/);
});

test('unreadable reads are "not checked", never a pass of that check', async () => {
  const r = await run([...CREATE(), '--json'], { nodes: [node({ assetBalance: 'fail', previewDeposit: 'revert' })] });
  assert.equal(r.code, 0);
  assert.ok(r.json.facts.notChecked.some((n) => /balance/.test(n)));
  assert.ok(r.json.facts.notChecked.some((n) => /previewDeposit reverted/.test(n)));
});

test('two endpoints that disagree are an error with no transaction data', async () => {
  const two = [...CREATE(), '--rpc2', 'https://b.example', '--unsigned', '--json'];
  const ok = await run(two, { nodes: [node(), node()] });
  assert.equal(ok.code, 0, ok.err);
  assert.equal(ok.json.check.level, 'ok');
  for (const other of [node({ allowance: 1n }), node({ assetBalance: 'revert' }), node({}, { [VERIFIER]: '0x6002' })]) {
    const r = await run(two, { nodes: [node(), other] });
    assert.equal(r.code, 1);
    assert.match(r.json.error, /different answers|wrong or lying/);
    assert.doesNotMatch(r.out, /"data"/);
  }
});

test('a vault view longer than one word fails, as the registry SafeCalls does, and a malformed answer is not a revert', async () => {
  const padded = '0x' + '00'.repeat(12) + ASSET.slice(2) + '00'.repeat(32);
  const r = await run([...CREATE(), '--unsigned', '--json'], { nodes: [node({ asset: padded })] });
  assert.equal(r.code, 1);
  assert.ok(codes(r).includes('VaultCallFailed'));
  assert.equal(r.json.transactions, undefined);
  const value = await run([...CREATE(), '--json'], { nodes: [node({ convertToAssets: 'long' })] });
  assert.ok(value.json.facts.notChecked.some((n) => /entry loss/.test(n)));
  const split = await run([...CREATE(), '--rpc2', 'https://b.example', '--json'], { nodes: [node({ convertToAssets: 'long' }), node({ convertToAssets: 'revert' })] });
  assert.equal(split.code, 1);
  assert.match(split.json.error, /different answers/);
});

test('blockers follow the JSON error shape and leave a line on stderr', async () => {
  for (const r of [
    await run([...CREATE(), '--json'], { nodes: [node({ assetBalance: 1n })] }),
    await run(REDEEM('--json'), { nodes: [node({ maxRedeem: 3n })] }),
  ]) {
    assert.equal(r.code, 1);
    assert.equal(r.json.ok, false);
    assert.match(r.json.error, /1 blocker\(s\): (InsufficientBalance|ExceedsMaxRedeem)/);
    assert.match(r.err, /^Error: 1 blocker/);
  }
});

test('topup: state check, approve plan, gift warning', async () => {
  const ok = await run([...TOPUP('--unsigned'), '--json'], { nodes: [bondNode({ allowance: 0n })] });
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual(ok.json.transactions.map((t) => t.action), ['approve', 'topUp']);
  assert.ok(ok.json.warnings.some((w) => w.code === 'GiftToClaimant'));
  const closed = await run([...TOPUP('--unsigned'), '--json'], { nodes: [bondNode({}, { state: 4n })] });
  assert.equal(closed.code, 1);
  assert.ok(codes(closed).includes('WrongState'));
  assert.equal((await run(TOPUP(), { nodes: [bondNode({}, { state: 0n })] })).code, 1);
});

test('topup: a second endpoint that cannot serve the vault view leaves it "not checked"', async () => {
  const argv = [...TOPUP('--rpc2', 'https://b.example'), '--json'];
  const flaky = node({ previewDeposit: 1000n, convertToAssets: 1000n }, {}, { bondOverrides: { verifierCodehash: HASH }, failCalls: ['slashableAssets'] });
  const r = await run(argv, { nodes: [bondNode(), flaky] });
  assert.equal(r.code, 0, r.err + r.out);
  assert.ok(r.json.facts.notChecked.some((n) => /skim/.test(n)));
  assert.ok(r.json.warnings.some((w) => /one endpoint only|not fully cross-checked|cross-check/.test(w.message)));
});

test('--safe-out writes a checksummed batch, new file only, mode 0600', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-bond-'));
  try {
    const path = join(dir, 'safe.json');
    const r = await run([...CREATE(), '--safe-out', path], { nodes: [node({ allowance: 0n })] });
    assert.equal(r.code, 0, r.err);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const batch = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(batch.transactions.length, 2);
    assert.equal(batch.meta.checksum, safeChecksum(batch));
    assert.doesNotMatch(r.out, /"data"/); // only --unsigned prints
    writeFileSync(path, 'keep me');
    const again = await run([...CREATE(), '--safe-out', path, '--json']);
    assert.equal(again.code, 1);
    assert.match(again.json.error, /never overwritten/);
    assert.equal(readFileSync(path, 'utf8'), 'keep me');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('terms prints the decoded claim, caveat and conditions, ending on "not proof"', async () => {
  const argv = ['terms', '1', ...NET];
  const j = await run([...argv, '--json'], { nodes: [bondNode()] });
  assert.equal(j.code, 0, j.err);
  assert.equal(j.json.kind, 'canary');
  assert.equal(j.json.rows[0][0], 'Canary hash');
  assert.equal(j.json.conditions.at(-1).id, 'not-proof');
  const h = await run(argv, { nodes: [bondNode()] });
  assert.match(h.out, /Canary hash/);
  assert.match(h.out.trim().split('\n').at(-1), /not proof/);
  const unknown = await run([...argv, '--json'], { nodes: [node()] }); // pinned codehash '11..' is not known
  assert.equal(unknown.json.kind, null);
  assert.ok(unknown.json.conditions.some((c) => /Unknown verifier kind/.test(c.text)));
  assert.ok(unknown.json.warnings.some((w) => w.code === 'VerifierChanged'));
  assert.match(unknown.json.conditions[0].text, /cannot be falsified/); // not "slashable now" under a changed verifier
  assert.match(j.json.conditions[0].text, /slashable now/);
  assert.equal((await run(argv, { nodes: [bondNode({}, { state: 0n })] })).code, 1);
});

const REDEEM = (...extra) => ['redeem', '--vault', VAULT, '--owner', ME, '--rpc', 'https://a.example', ...extra];
const redeemFn = { type: 'function', name: 'redeem', inputs: [{ type: 'uint256' }, { type: 'address' }, { type: 'address' }] };

test('redeem: cast command and unsigned tx to the vault, all shares by default', async () => {
  const r = await run(REDEEM('--json'));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.transaction.to.toLowerCase(), VAULT);
  assert.equal(r.json.transaction.data, encodeCall(redeemFn, [500n, ME, ME]));
  assert.equal(r.json.transaction.data.slice(0, 10), '0xba087652');
  assert.equal(r.json.previewAssets, '480');
  assert.match(r.json.cast, /cast send .*"redeem\(uint256,address,address\)" 500 .*--rpc-url https:\/\/rpc\.example\.org --account <keystore> --chain 31337/);
  const some = await run(REDEEM('--shares', '7', '--receiver', VERIFIER, '--json'));
  assert.equal(some.json.transaction.data, encodeCall(redeemFn, [7n, VERIFIER, ME]));
  const human = await run(REDEEM());
  assert.match(human.out, /gate or delay/);
});

test('redeem blockers print no command; unreadable balance is not a pass', async () => {
  for (const [v, extra, code] of [
    [{ shareBalance: 0n }, [], 'NoShares'],
    [{}, ['--shares', '501'], 'InsufficientShares'],
    [{ maxRedeem: 3n }, [], 'ExceedsMaxRedeem'],
    [{ previewRedeem: 0n }, [], 'PreviewZero'],
  ]) {
    const r = await run(REDEEM(...extra, '--json'), { nodes: [node(v)] });
    assert.equal(r.code, 1, code);
    assert.ok(codes(r).includes(code), code);
    assert.equal(r.json.transaction, undefined);
    assert.equal(r.json.cast, undefined);
  }
  assert.match((await run(REDEEM('--json'), { nodes: [node({ shareBalance: 'fail' })] })).json.error, /not checked/);
  assert.match((await run(REDEEM('--json'), { nodes: [node({}, { [VAULT]: '0x' })] })).json.error, /no contract code/);
  const unread = await run(REDEEM('--json'), { nodes: [node({ maxRedeem: 'revert', previewRedeem: 'fail' })] });
  assert.equal(unread.code, 0);
  assert.equal(unread.json.warnings.filter((w) => w.code === 'NotChecked').length, 2);
});

test('an endpoint that cannot pin a block, and heads too far apart, are refused', async () => {
  const unpinned = await run([...CREATE(), '--unsigned', '--json'], { nodes: [node({}, {}, { latestOnly: true })] });
  assert.equal(unpinned.code, 1);
  assert.match(unpinned.json.error, /pinned block/);
  const skew = await run(REDEEM('--rpc2', 'https://b.example', '--json'), { nodes: [node(), node({}, {}, { latest: 18n })] });
  assert.equal(skew.code, 1);
  assert.match(skew.json.error, /chain head by 13 blocks/);
  assert.equal((await run(REDEEM('--rpc2', 'https://b.example', '--json'), { nodes: [node(), node({}, {}, { latest: 17n })] })).code, 0);
});

test('redeem: endpoints that return no block hash are not reported as cross-checked', async () => {
  const nohash = () => node({}, {}, { hashOf: () => null });
  const r = await run(REDEEM('--rpc2', 'https://b.example', '--json'), { nodes: [nohash(), nohash()] });
  assert.equal(r.code, 0, r.err);
  assert.ok(r.json.warnings.some((w) => w.code === 'NotCrossChecked' && /block hash/.test(w.message)));
});

test('redeem: two endpoints must agree', async () => {
  const two = REDEEM('--rpc2', 'https://b.example', '--json');
  assert.equal((await run(two, { nodes: [node(), node()] })).code, 0);
  const r = await run(two, { nodes: [node(), node({ shareBalance: 499n })] });
  assert.equal(r.code, 1);
  assert.match(r.json.error, /different answers/);
  const hash = await run(two, { nodes: [node(), node({}, {}, { hashOf: () => '0x' + 'ff'.repeat(32) })] });
  assert.equal(hash.code, 1);
  const chain = await run(two, { nodes: [node(), node({}, {}, { chainIdHex: '0x1' })] });
  assert.match(chain.json.error, /different chains/);
});

test('hostile input: unknown, key, duplicate and misplaced options, bad values, one host twice', async () => {
  const secret = '0x' + '7a'.repeat(32);
  for (const argv of [
    [...CREATE(), '--private-key', secret],
    [...CREATE(), '--assets', '1'],
    [...REDEEM(), '--force'],
    [...REDEEM(), '--shares', secret],
    CREATE({ assets: secret }),
    CREATE({ vault: secret }),
    CREATE({ 'spec-hash': '0x12' }),
    CREATE({ kind: secret }),
    CREATE({ from: null }),
    [...CREATE(), '--rpc2', 'https://a.example'],
    ['preflight', 'create', secret],
    ['preflight', secret],
    ['terms', secret, ...NET],
    ['terms', ...NET],
    [secret],
    [],
  ]) {
    const r = await run(argv);
    assert.equal(r.code, 2, argv.join(' ').slice(0, 80) + ' -> ' + r.err);
    assert.ok(!r.out.includes(secret) && !r.err.includes(secret), 'argument echoed');
  }
  assert.match((await run([...CREATE(), '--chain', '1', '--json'])).json.error, /31337 but --chain is 1/);
  assert.match((await run([...CREATE(), '--json'], { nodes: [node({}, { [REG]: '0x' })] })).json.error, /no contract code at --registry/);
});

test('--help says what it is not', async () => {
  const r = await run(['--help']);
  assert.equal(r.code, 0);
  assert.equal(r.out, USAGE);
  assert.ok(USAGE.endsWith('In no audit wave: needs an owner decision before real use.'));
  assert.match(USAGE, /open owner question/);
  assert.match(USAGE, /never proof/);
});

test('EMPTY address has no code in the fake node (guard for the helper this relies on)', async () => {
  assert.equal(await node().getCode(EMPTY), '0x');
});

test('a stake above the vault deposit cap blocks create and topup, with the cap in the message and no transaction', async () => {
  const create = await run([...CREATE(), '--unsigned', '--json'], { nodes: [node({ maxDeposit: 999_999n })] });
  const topup = await run([...TOPUP('--unsigned'), '--json'], { nodes: [bondNode({ maxDeposit: 999n })] });
  for (const [r, cap] of [[create, '999999'], [topup, '999']]) {
    assert.equal(r.code, 1);
    assert.deepEqual(codes(r), ['DepositCapExceeded']);
    assert.ok(r.json.blockers[0].message.includes(cap), r.json.blockers[0].message);
    assert.equal(r.json.facts.maxDeposit, cap);
    assert.equal(r.json.transactions, undefined);
  }
  const at = await run([...CREATE(), '--json'], { nodes: [node({ maxDeposit: 1_000_000n })] });
  assert.equal(at.code, 0, at.err);
  assert.deepEqual(at.json.facts.notChecked, []);
});

test('an unreadable deposit cap is "not checked"; two different caps are an error', async () => {
  for (const maxDeposit of ['revert', 'fail']) {
    const r = await run([...CREATE(), '--json'], { nodes: [node({ maxDeposit })] });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.json.facts.maxDeposit, undefined);
    assert.ok(r.json.warnings.some((w) => w.code === 'NotChecked' && /deposit cap/.test(w.message)), maxDeposit);
  }
  const split = await run([...CREATE(), '--rpc2', 'https://b.example', '--unsigned', '--json'], { nodes: [node(), node({ maxDeposit: 7n })] });
  assert.equal(split.code, 1);
  assert.match(split.json.error, /different answers/);
  assert.doesNotMatch(split.out, /"data"/);
});

// readForCreate (the #/create page) and depositReads (this tool) are two gatherers with different error handling, so they
// stay two functions. For the same chain state they must ask the same things and arrive at the same facts.
test('the page and the command line gather the same createBond reads for the same chain state', async () => {
  for (const state of [{}, { allowance: 10n }, { maxDeposit: 999_999n }, { maxDeposit: 'revert' }]) {
    const record = (rpc, into) => {
      const inner = rpc.fetch;
      rpc.fetch = async (url, init) => {
        for (const q of [JSON.parse(init.body)].flat()) {
          const to = q.method === 'eth_call' ? q.params[0].to.toLowerCase() : null;
          if (to === VAULT || to === ASSET || to === VERIFIER) into.add(to + ' ' + q.params[0].data + ' ' + q.params[1]);
        }
        return inner(url, init);
      };
      return rpc;
    };
    const cliCalls = new Set();
    const pageCalls = new Set();
    const cli = await run([...CREATE(), '--json'], { nodes: [record(node(state), cliCalls)] });
    const reader = new Sources([new RegistryReader(record(node(state), pageCalls), REG)]);
    const info = await reader.connect();
    pageCalls.clear();
    const f = { vault: VAULT, verifier: VERIFIER, claimParams: '0x' + '22'.repeat(32), specHash: '0x' + '33'.repeat(32), metadataRef: '', unbondingDays: '30', trancheBps: '0', commitDepositWei: '10000000000000000', assets: '1000000', minSharesOut: '990000' };
    const page = await prepareCreate({ reader, info, registry: REG, tiers: parseTiers(JSON.parse(TIERS)), from: ME, input: f });
    assert.deepEqual([...pageCalls].sort(), [...cliCalls].sort());
    const facts = JSON.parse(JSON.stringify(page.facts, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    assert.deepEqual(facts, cli.json.facts);
    assert.deepEqual(page.blockers.map((b) => b.code), codes(cli));
  }
});

/* ------------------------------------------------------------------ preflight: core reads */

/** `rpc`, but one function answers with exactly `result` (well-formed JSON-RPC, possibly undecodable data). */
function answering(rpc, name, inputs, result) {
  const inner = rpc.fetch;
  const want = sel(name, ...inputs);
  rpc.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const reqs = [].concat(body);
    const out = await Promise.all(reqs.map(async (r) => (r.method === 'eth_call' && r.params[0].data.startsWith(want)
      ? { jsonrpc: '2.0', id: r.id, result } : (await inner(url, { body: JSON.stringify(r) })).json())));
    return new Response(JSON.stringify(Array.isArray(body) ? out : out[0]));
  };
  return rpc;
}
const C = CORE_READS;
/** The fake node compares addresses as sent: the tool asks for code with a checksummed address, the page in lower case. */
const noCode = (...addresses) => ({ codeFails: addresses.flatMap((a) => [a, toChecksumAddress(a)]) });
/** Vault side of a deposit, the same for create and topup: [what fails, (values, options) for the node, core items named]. */
const DEPOSIT_CASES = [
  ['asset unread', {}, { failCalls: ['asset'] }, [C.vaultAsset, C.balance, C.allowance]],
  ['maxDeposit unread', { maxDeposit: 'fail' }, {}, [C.maxDeposit]],
  ['balance unread', { assetBalance: 'fail' }, {}, [C.balance]],
  ['balance reverts', { assetBalance: 'revert' }, {}, [C.balance]],
  ['allowance unread', { allowance: 'fail' }, {}, [C.allowance]],
  ['allowance reverts', { allowance: 'revert' }, {}, [C.allowance]],
  ['previewDeposit unread', { previewDeposit: 'fail' }, {}, [C.previewShares, C.previewValue]],
  ['previewDeposit reverts', { previewDeposit: 'revert' }, {}, [C.previewShares, C.previewValue]],
  ['convertToAssets unread', { convertToAssets: 'fail' }, {}, [C.previewValue]],
  ['convertToAssets undecodable', { convertToAssets: 'long' }, {}, [C.previewValue]],
];
/** Reads the #/create page treats as fatal too, each failing alone. */
const CREATE_CASES = [
  ['vault code unread', {}, noCode(VAULT), [C.vaultCode]],
  ['verifier code unread', {}, noCode(VERIFIER), [C.verifierCode, C.claimValid]],
  ['validateClaim unread', {}, { validate: 'error' }, [C.claimValid]],
  ['MIN_COMMIT_DEPOSIT unread', {}, { failCalls: ['MIN_COMMIT_DEPOSIT'] }, [C.minCommitDeposit]],
  ['MAX_COMMIT_DEPOSIT unread', {}, { failCalls: ['MAX_COMMIT_DEPOSIT'] }, [C.maxCommitDeposit]],
  ['MAX_TRANCHE_BPS unread', {}, { failCalls: ['MAX_TRANCHE_BPS'] }, [C.maxTrancheBps]],
  ['MAX_TRANCHE_BPS reverts', {}, { revertCalls: ['MAX_TRANCHE_BPS'] }, [C.maxTrancheBps]],
  ...DEPOSIT_CASES,
];
const topupNode = (v = {}, opts = {}) => node({ previewDeposit: 1000n, convertToAssets: 1000n, ...v }, {}, { bondOverrides: { verifierCodehash: HASH }, ...opts });
const TOPUP_CASES = [
  ['verifier code unread', {}, noCode(VERIFIER), [C.verifierCode]],
  ['slashableAssets unread', {}, { failCalls: ['slashableAssets'] }, [C.vaultView]],
  ...DEPOSIT_CASES,
];

/** Transaction data: a "data" member, or any calldata of the three actions. */
const TX_DATA = new RegExp(['"data"', '"transactions"', ...['approve(address,uint256)', 'topUp(uint256,uint256,uint256)'].map((s) => {
  const [, name, args] = /^(\w+)\((.*)\)$/.exec(s);
  return sel(name, ...args.split(',')).slice(2);
}), buildUnsignedTx({ action: 'createBond', chainId: 31337n, registry: REG, params: { input: { vault: VAULT, verifier: VERIFIER, claimParams: '0x', specHash: '0x' + '33'.repeat(32), unbondingDays: '30', commitDepositWei: '1', assets: '1', minSharesOut: '1' } } }).data.slice(2, 10)].join('|'), 'i');

/** Every way of asking for transaction data is refused, and nothing the caller typed comes back in the error. */
async function refusesData(argv, mk, unread, label) {
  for (const ask of [['--unsigned'], ['--safe-out', 'hand-typed.json'], ['--unsigned', '--safe-out', 'hand-typed.json'], ['--unsigned', '--safe-out', 'hand-typed.json', '--force']]) {
    for (const json of [[], ['--json']]) {
      const files = new Map();
      const r = await run([...argv, ...ask, ...json], { nodes: mk(), files });
      const at = `${label} ${[...ask, ...json].join(' ')}`;
      assert.equal(r.code, 1, at);
      assert.equal(files.size, 0, at);
      assert.doesNotMatch(r.out, TX_DATA, at);
      assert.match(r.err, /^Error: no transaction data/, at);
      for (const what of unread) assert.ok(r.err.includes(what), `${at}: ${what}`);
      for (const value of argv.filter((a, i) => i > 1 && !a.startsWith('--') && a.length > 1).concat('hand-typed.json')) assert.ok(!r.err.toLowerCase().includes(value.toLowerCase()), `${at}: echoes an argument`);
      if (r.json) {
        assert.equal(r.json.ok, false, at);
        assert.deepEqual(r.json.coreNotRead, unread, at);
        assert.equal(r.json.safeOut, undefined, at);
        assert.equal(r.err, 'Error: ' + r.json.error, at);
      }
    }
  }
}

test('create: each core read failing alone gives no transaction data and exit 1; the plain report still exits 0', async () => {
  for (const [label, v, opts, unread] of CREATE_CASES) {
    const mk = () => [node(v, {}, opts)];
    await refusesData(CREATE(), mk, unread, label);
    const plain = await run([...CREATE(), '--json'], { nodes: mk() });
    assert.equal(plain.code, 0, label);
    assert.equal(plain.json.ok, true, label);
    assert.equal(plain.json.error, undefined, label);
    assert.deepEqual(plain.json.coreNotRead, unread, label);
    const human = await run(CREATE(), { nodes: mk() });
    assert.equal(human.code, 0, label);
    assert.match(human.out, /^Core reads without a usable answer: /m, label);
  }
});

test('create: an undecodable validateClaim answer is a failed core read, a revert is an answer', async () => {
  for (const result of ['0x', word(2), '0x01']) {
    await refusesData(CREATE(), () => [answering(node(), 'validateClaim', ['bytes'], result)], [C.claimValid], 'validateClaim ' + result.length);
  }
  const reverts = await run([...CREATE(), '--unsigned', '--json'], { nodes: [node({}, {}, { validate: 'revert' })] });
  assert.equal(reverts.code, 0, reverts.err);
  assert.equal(reverts.json.coreNotRead, undefined);
  assert.equal(reverts.json.transactions.length, 1);
  assert.ok(reverts.json.facts.notChecked.some((n) => /validateClaim/.test(n)));
  // a vault without maxDeposit is an answer too, here and on the page
  const cap = await run([...CREATE(), '--unsigned', '--json'], { nodes: [node({ maxDeposit: 'revert' })] });
  assert.equal(cap.code, 0, cap.err);
  assert.equal(cap.json.coreNotRead, undefined);
});

test('create: everything but vault.asset() and the registry code unread (the reported case) is not a pass', async () => {
  const mk = () => [node({ assetBalance: 'fail', allowance: 'fail', previewDeposit: 'fail', maxDeposit: 'fail' }, {}, {
    ...noCode(VAULT, VERIFIER), validate: 'error', failCalls: ['MIN_COMMIT_DEPOSIT', 'MAX_COMMIT_DEPOSIT', 'MAX_TRANCHE_BPS'],
  })];
  const all = Object.entries(C).filter(([k]) => !['vaultAsset', 'bond', 'vaultView'].includes(k)).map(([, t]) => t);
  await refusesData(CREATE(), mk, all, 'nearly everything');
});

test('topup: each core read failing alone gives no transaction data and exit 1; the plain report still exits 0', async () => {
  for (const [label, v, opts, unread] of TOPUP_CASES) {
    const mk = () => [topupNode(v, opts)];
    await refusesData(TOPUP(), mk, unread, label);
    const plain = await run(TOPUP('--json'), { nodes: mk() });
    assert.equal(plain.code, 0, label + plain.err);
    assert.equal(plain.json.ok, true, label);
    assert.deepEqual(plain.json.coreNotRead, unread, label);
  }
});

test('topup: a bond that could not be read is an error that names it and not its id', async () => {
  const files = new Map();
  const argv = ['preflight', 'topup', ...NET, '--from', ME, '--bond', '4711', '--assets', '1000', '--unsigned', '--safe-out', 'hand-typed.json', '--json'];
  const r = await run(argv, { nodes: [topupNode({}, { failCalls: ['getBond'] })], files });
  assert.equal(r.code, 1);
  assert.deepEqual(Object.keys(r.json), ['ok', 'error']);
  assert.match(r.err, /the bond could not be read/);
  assert.doesNotMatch(r.err, /4711|hand-typed/);
  assert.doesNotMatch(r.out, TX_DATA);
  assert.equal(files.size, 0);
});

test('two endpoints: a core read that only one of them served is not read', async () => {
  const second = ['--rpc2', 'https://b.example'];
  for (const [label, v, opts, unread] of CREATE_CASES.filter(([l]) => !/reverts|undecodable/.test(l))) {
    await refusesData([...CREATE(), ...second], () => [node(), node(v, {}, opts)], unread, 'second: ' + label);
    await refusesData([...CREATE(), ...second], () => [node(v, {}, opts), node()], unread, 'first: ' + label);
  }
  for (const [name, item] of [['getBond', C.bond], ['slashableAssets', C.vaultView]]) {
    await refusesData([...TOPUP(), ...second], () => [topupNode(), topupNode({}, { failCalls: [name] })], [item], 'topup second: ' + name);
  }
});

test('two endpoints: a bound the first one served only once with another value is not read', async () => {
  // First endpoint: 1 wei while connecting, the real bound afterwards. Second: fails once, so nothing was compared then.
  const once = (rpc, answer) => {
    const inner = rpc.fetch;
    let asked = 0;
    rpc.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      const out = await Promise.all([].concat(body).map(async (r) => (r.method === 'eth_call' && r.params[0].data.startsWith(sel('MIN_COMMIT_DEPOSIT')) && asked++ === 0
        ? { jsonrpc: '2.0', id: r.id, ...answer } : (await inner(url, { body: JSON.stringify(r) })).json())));
      return new Response(JSON.stringify(Array.isArray(body) ? out : out[0]));
    };
    return rpc;
  };
  const fail = { error: { code: -32000, message: 'upstream timeout' } };
  const argv = [...CREATE({ 'commit-deposit-wei': '5' }), '--rpc2', 'https://b.example', '--unsigned', '--json'];
  const r = await run(argv, { nodes: [once(node(), { result: word(1) }), once(node(), fail)] });
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.coreNotRead, [C.minCommitDeposit]);
  assert.doesNotMatch(r.out, TX_DATA);
  // the same value again on both is a full answer
  const same = await run([...CREATE(), ...argv.slice(-4)], { nodes: [node(), once(node(), fail)] });
  assert.equal(same.code, 0, same.err);
  assert.equal(same.json.coreNotRead, undefined);
});

test('a second endpoint that cannot be used at all leaves one source: the run says so, and so does the help', async () => {
  const dead = node();
  dead.fetch = async () => new Response('x', { status: 500 });
  const r = await run([...CREATE(), '--rpc2', 'https://b.example', '--unsigned', '--json'], { nodes: [node(), dead] });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.check.sources, 1);
  assert.equal(r.json.coreNotRead, undefined);
  assert.ok(r.json.warnings.some((w) => w.code === 'NotCrossChecked' && /continuing with a single source/.test(w.message)));
  assert.match(USAGE.replace(/\s+/g, ' '), /second endpoint that cannot be used at all is dropped: the run goes on with one source, warns NotCrossChecked and shows check.sources 1/);
});

test('--force overrides blockers and never an unread core read; a blocker does not count the reads behind it as unread', async () => {
  // blocker and failed read together: both are named, and --force gives nothing
  const both = () => [node({ assetBalance: 1n, allowance: 'fail' })];
  const r = await run([...CREATE(), '--unsigned', '--json'], { nodes: both() });
  assert.equal(r.code, 1);
  assert.match(r.json.error, /^1 blocker\(s\): InsufficientBalance; no transaction data/);
  const forced = await run([...CREATE(), '--unsigned', '--force', '--json'], { nodes: both() });
  assert.equal(forced.code, 1);
  assert.doesNotMatch(forced.out, TX_DATA);
  assert.match(forced.json.error, /^no transaction data.*--force does not override/);
  assert.doesNotMatch(forced.err, /WARNING: --force/);
  // no code at the vault: what it cannot answer is explained by the blocker, so --force keeps its old meaning
  for (const [nodes, code] of [
    [[node({ previewDeposit: 'revert', maxDeposit: 'revert' }, { [VAULT]: '0x' })], 'NotAContract'],
    [[node({}, { [VERIFIER]: '0x' }, { validate: 'error' })], 'NotAContract'],
    [[node({}, { [VERIFIER]: '0xef0100' + '11'.repeat(20) }, { validate: 'error' })], 'DelegatedVerifier'],
  ]) {
    const f = await run([...CREATE(), '--unsigned', '--force', '--json'], { nodes });
    assert.equal(f.code, 0, code + f.err);
    assert.ok(codes(f).includes(code));
    assert.equal(f.json.coreNotRead, undefined);
    assert.ok(f.json.transactions.length > 0);
  }
});

test('a read that a blocker makes pointless is not listed as a missing core read', async () => {
  for (const [argv, nodes, code] of [
    [CREATE(), [node({ asset: word(0) })], 'VaultCallFailed'],
    [CREATE(), [node({}, {}, { assetReverts: true })], 'VaultCallFailed'],
    [TOPUP(), [topupNode({}, { assetReverts: true })], 'VaultCallFailed'],
    [CREATE({ assets: String(1n << 128n) }), [node({ previewDeposit: 'revert' })], 'AmountTooLarge'],
    [CREATE({ 'claim-params': '0x' + '22'.repeat(20_000) }), [node({}, {}, { validate: 'error' })], 'ClaimParamsTooLarge'],
  ]) {
    const r = await run([...argv, '--json'], { nodes });
    assert.equal(r.code, 1, code);
    assert.ok(codes(r).includes(code), code + ' in ' + codes(r));
    assert.equal(r.json.coreNotRead, undefined, code);
  }
});

test('all core reads fine: the report has exactly the members it always had', async () => {
  const base = ['ok', 'command', 'chainId', 'check', 'blockers', 'warnings', 'suggestedMinShares', 'facts', 'forced'];
  for (const [argv, mk] of [[CREATE(), () => [node()]], [TOPUP(), () => [topupNode()]]]) {
    assert.deepEqual(Object.keys((await run([...argv, '--json'], { nodes: mk() })).json), base);
    const files = new Map();
    assert.deepEqual(Object.keys((await run([...argv, '--unsigned', '--safe-out', 'x', '--json'], { nodes: mk(), files })).json), [...base, 'transactions', 'safeOut']);
    assert.equal(files.size, 1);
    assert.doesNotMatch((await run(argv, { nodes: mk() })).out, /Core reads/);
  }
});

test('the page and this tool refuse to build a createBond on the same failed reads', async () => {
  const input = { vault: VAULT, verifier: VERIFIER, claimParams: '0x' + '22'.repeat(32), specHash: '0x' + '33'.repeat(32), metadataRef: '', unbondingDays: '30', trancheBps: '0', commitDepositWei: '10000000000000000', assets: '1000000', minSharesOut: '990000' };
  const page = async (rpc) => {
    const reader = new Sources([new RegistryReader(rpc, REG)]);
    const info = await reader.connect();
    return prepareCreate({ reader, info, registry: REG, tiers: parseTiers(JSON.parse(TIERS)), from: ME, input });
  };
  for (const [label, v, opts] of CREATE_CASES) {
    await assert.rejects(page(node(v, {}, opts)), (e) => e instanceof CreateError && e.kind === 'read', label);
  }
  assert.ok((await page(node({ maxDeposit: 'revert' }))).txs.length > 0); // an answer on both sides
  // The two known differences. The page shows the terms, so it also needs the two fee constants. It counts an undecodable
  // validateClaim answer as a revert ("not checked", shown to a person); here it is a failed read, because a script reads exit 0.
  for (const name of ['YIELD_FEE_BPS', 'SLASH_FEE_BPS']) {
    await assert.rejects(page(node({}, {}, { failCalls: [name] })), CreateError);
    assert.equal((await run([...CREATE(), '--unsigned'], { nodes: [node({}, {}, { failCalls: [name] })] })).code, 0);
  }
  assert.ok((await page(answering(node(), 'validateClaim', ['bytes'], '0x'))).txs.length > 0);
});

test('the help names every core read, says what ok means and that --force does not reach them', () => {
  const help = USAGE.replace(/\s+/g, ' ');
  for (const text of Object.values(C)) assert.ok(help.includes(text), text);
  assert.match(help, /ok means no blocker among the checks that could be made/);
  assert.match(help, /"not checked" are not passes/);
  assert.match(help, /--force overrides blockers only/);
});

/* ------------------------------------------------------------------ mine */

const CL = '0x' + '01'.repeat(20);
const OTHER = '0x' + '09'.repeat(20);
const NOW = 100n + 86400n * 3n; // the fake node's block time
const PERIOD = 1209600n;

/** A chain the test may change between two looks. Bonds not named in `bonds` belong to somebody else. */
const chainOf = (over = {}) => ({ count: 3n, bonds: { 2: {} }, latest: 5n, timestamp: Number(NOW), shares: 0n, eth: 0n, failCalls: [], revertCalls: [], failCredits: false, hang: 0, ...over });

/** A client that answers from whatever the chain says now. `seen` collects every eth_call. `own` overrides `chain` for one endpoint. */
function mineNode(chain, { seen = [], own = {} } = {}) {
  const rpc = fakeNode({});
  rpc.fetch = async (url, init) => {
    const c = { ...chain, ...own };
    if (c.hang) await new Promise((r) => setTimeout(r, c.hang));
    const bonds = Object.fromEntries(Object.entries(c.bonds).map(([id, o]) => [id, { claimant: CL, ...o }]));
    const inner = fakeNode({
      decimals: word(6), symbol: strWord('mUSD'), latest: c.latest, timestamp: c.timestamp, consts: { bondCount: c.count },
      failCalls: c.failCalls, revertCalls: c.revertCalls,
      bondOverrides: { claimant: OTHER, verifierCodehash: HASH }, bondOverridesById: bonds,
    });
    const answer = async (r) => {
      if (r.method === 'eth_call') {
        const { data } = r.params[0];
        seen.push(data);
        const s = data.slice(0, 10);
        if (s === sel('isChallenged', 'uint256') && !c.failCalls.includes('isChallenged')) {
          const o = bonds[String(BigInt('0x' + data.slice(10)))] || {};
          const live = (o.state ?? 1n) === 1n || o.state === 2n;
          return { jsonrpc: '2.0', id: r.id, result: word(live && BigInt(c.timestamp) <= (o.challengeDeadline ?? 0n) ? 1 : 0) };
        }
        const credit = s === sel('shareCredits', 'address', 'address') ? c.shares : s === sel('ethCredits', 'address') ? c.eth : null;
        if (credit !== null) {
          return c.failCredits ? { jsonrpc: '2.0', id: r.id, error: { code: -32000, message: 'upstream timeout' } } : { jsonrpc: '2.0', id: r.id, result: word(credit) };
        }
      }
      return (await inner.fetch(url, { body: JSON.stringify(r) })).json();
    };
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify(Array.isArray(body) ? await Promise.all(body.map(answer)) : await answer(body)));
  };
  return rpc;
}

/** mineNode whose whole transport (`dead`) or verifier code read (`noCode`) can fail. */
function flakyNode(chain, how) {
  const rpc = mineNode(chain);
  const inner = rpc.fetch;
  rpc.fetch = async (url, init) => {
    if (how.dead) throw new TypeError('connection refused');
    const body = JSON.parse(init.body);
    const isCode = (q) => how.noCode && q.method === 'eth_getCode' && q.params[0].toLowerCase() !== REG.toLowerCase();
    const reqs = Array.isArray(body) ? body : [body];
    if (!reqs.some(isCode)) return inner(url, init);
    const out = await Promise.all(reqs.map(async (q) => (isCode(q)
      ? { jsonrpc: '2.0', id: q.id, error: { code: -32000, message: 'upstream timeout' } }
      : (await inner(url, { body: JSON.stringify(q) })).json())));
    return new Response(JSON.stringify(Array.isArray(body) ? out : out[0]));
  };
  return rpc;
}

const MINE = (...extra) => ['mine', '--claimant', CL, ...NET, ...extra];
const callsFor = (seen, sig, id) => seen.filter((d) => d === sel(sig, 'uint256') + word(id).slice(2)).length;

async function runMine(argv, chain, { steps = null, nodes, io = {}, seen } = {}) {
  const out = [];
  const err = [];
  const stop = new AbortController();
  let i = 0;
  let n = 0;
  const made = nodes || [mineNode(chain, { seen })];
  const code = await main(argv, {
    writeOut: (l) => out.push(l),
    writeErr: (l) => err.push(l),
    mkClient: () => made[n++ % made.length],
    signal: stop.signal,
    sleep: async () => {
      const step = steps?.[i++];
      if (step) step(chain);
      else stop.abort();
    },
    ...io,
  });
  const json = argv.includes('--json') ? out.map((l) => JSON.parse(l)) : null;
  return { code, out: out.join('\n'), err: err.join('\n'), json, events: (json || []).filter((l) => l.type === 'event') };
}

test('mine lists only the claimant\'s bonds, and reads vault and token data only for those', async () => {
  const seen = [];
  const r = await runMine(MINE('--json'), chainOf({ bonds: { 1: {}, 3: { state: 2n, unbondReadyAt: NOW + 1000n } } }), { seen });
  assert.equal(r.code, 0, r.err);
  const [list] = r.json;
  assert.deepEqual(list.bonds.map((b) => [b.bondId, b.state]), [['3', 'UNBONDING'], ['1', 'ACTIVE']]);
  assert.equal(list.capped, false);
  assert.equal(list.bonds[0].unbondReadyAt, String(NOW + 1000n));
  assert.equal(list.bonds[0].settleFrom, String(NOW + 1001n));
  assert.equal(list.bonds[0].next.command, null);
  assert.equal(list.bonds[1].liveValue.assets, '900000');
  assert.equal(list.bonds[1].liveValue.symbol, 'mUSD');
  assert.match(list.bonds[1].liveValue.text, /0\.9 mUSD/);
  assert.equal(list.bonds[1].challengeOpen, false);
  assert.match(list.bonds[1].next.command, /^cast send .* "initiateUnbond\(uint256\)" 1 .*--account <keystore>$/);
  assert.match(list.bonds[1].next.text, /IRREVERSIBLE/);
  // bond 2 is somebody else's: the only per-bond read it got is the last-bond check's, never a full load
  assert.equal(callsFor(seen, 'survivalCapitalSeconds', 2), 0);
  assert.equal(callsFor(seen, 'survivalCapitalSeconds', 1), 1);
});

test('mine in text: unit, open challenge, unbond-ready time, next step with a placeholder command, never a reveal', async () => {
  const chain = chainOf({
    bonds: { 2: { state: 2n, unbondReadyAt: NOW - 10n, challengeDeadline: NOW + 500n }, 3: { state: 4n, closedAt: 200n, unbondReadyAt: 150n } },
    shares: 77n,
  });
  const r = await runMine(MINE(), chain);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /#2 UNBONDING  live value: 0\.9 mUSD/);
  assert.match(r.out, /challenge open: yes, latest window closes /);
  assert.match(r.out, /settle\(\) can be called now/);
  assert.match(r.out, /\$ cast send .* "settle\(uint256\)" 2 .*--account <keystore>/);
  assert.match(r.out, /#3 WITHDRAWN/);
  assert.match(r.out, /"withdrawShares\(address,address,uint256\)" .* 77 .*--account <keystore>/);
  assert.match(r.out, /not falsified is not proof|not been falsified is never proof/);
  assert.doesNotMatch(r.out, /revealAndFalsify|--private-key/);
});

test('mine says bonds may be missing when the scan is cut by its cap', async () => {
  const chain = chainOf({ count: 250n, bonds: { 1: {}, 249: {} } });
  const r = await runMine(MINE('--json'), chain);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json[0].capped, true);
  assert.deepEqual(r.json[0].scanned, { from: '51', to: '250' });
  assert.deepEqual(r.json[0].bonds.map((b) => b.bondId), ['249']);
  assert.match(r.json[0].warnings.find((w) => w.code === 'ScanCut').message, /below #51 may be missing/);
  const text = await runMine(MINE(), chain);
  assert.match(text.out, /INCOMPLETE: .*may be missing/);
});

test('mine with no bonds says so, and an unreadable credit is "not checked"', async () => {
  const none = await runMine(MINE(), chainOf({ bonds: {} }));
  assert.equal(none.code, 0);
  assert.match(none.out, /No bond of this claimant among all 3 bonds/);
  const r = await runMine(MINE('--json'), chainOf({ failCredits: true }));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json[0].ethCredit, null);
  assert.equal(r.json[0].shareCredits[0].shares, null);
});

test('mine --watch reports every transition once', async () => {
  const bond = (o) => (c) => { c.bonds = { 2: o }; c.latest += 1n; };
  const open = { challengeDeadline: NOW + 87000n };
  const unbonding = { ...open, state: 2n, unbondReadyAt: NOW + PERIOD };
  const later = (c) => { c.timestamp = Number(NOW + PERIOD + 1n); c.latest += 1n; };
  const r = await runMine(MINE('--watch', '--json'), chainOf(), {
    steps: [
      bond(open), bond(open), // the same challenge window is not reported twice
      bond({ challengeDeadline: NOW + 87500n }), // a further commit inside the window is not news
      bond(unbonding), bond(unbonding),
      later, later,
      (c) => { c.shares = 5n; c.eth = 9n; c.latest += 1n; }, (c) => { c.latest += 1n; },
      bond({ ...unbonding, state: 3n, closedAt: NOW + PERIOD + 1n }), bond({ ...unbonding, state: 3n, closedAt: NOW + PERIOD + 1n }),
    ],
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json[0].type, 'status');
  assert.deepEqual(r.json[0].watching, ['2']);
  assert.deepEqual(r.events.map((e) => [e.event, e.bondId]), [
    ['CHALLENGED', '2'], ['UNBONDING', '2'], ['SETTLE_READY', '2'], ['CREDIT_WAITING', '2'], ['CREDIT_WAITING', null], ['FALSIFIED', '2'],
  ]);
  const by = (name) => r.events.find((e) => e.event === name);
  assert.match(by('SETTLE_READY').command, /"settle\(uint256\)" 2 /);
  assert.match(by('CREDIT_WAITING').command, /"withdrawShares\(address,address,uint256\)"/);
  assert.equal(r.events[4].wei, '9');
  assert.match(r.events[4].command, /"withdrawEth\(address,uint256\)"/);
  assert.equal(by('CHALLENGED').atStart, false);
  assert.doesNotMatch(r.out, /revealAndFalsify/);
});

test('mine --watch: a new window after the last one closed is a new CHALLENGED, and the first look reports what already is', async () => {
  const at = (deadline, time) => (c) => { c.bonds = { 2: { challengeDeadline: deadline } }; c.timestamp = Number(time); c.latest += 1n; };
  const chain = chainOf({ bonds: { 2: { challengeDeadline: NOW + 87000n } } });
  const second = NOW + 100_000n;
  const r = await runMine(MINE('--watch', '--json'), chain, { steps: [at(NOW + 87000n, NOW + 90000n), at(second + 87000n, second + 10n)] });
  assert.deepEqual(r.events.map((e) => [e.event, e.atStart]), [['CHALLENGED', true], ['CHALLENGED', false]]);
});

test('mine --watch in text prints the list once and then the events', async () => {
  const r = await runMine(MINE('--watch', '--interval', '5'), chainOf(), {
    steps: [(c) => { c.bonds = { 2: { state: 2n, unbondReadyAt: NOW + PERIOD } }; c.latest += 1n; }],
  });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.split('#2 ACTIVE').length, 2);
  assert.match(r.out, /Watching every 5 s/);
  assert.match(r.out, /\[block 6\] UNBONDING bond #2: unbonding started/);
});

test('mine --watch keeps a bond it has found after it falls out of the scan window', async () => {
  const chain = chainOf({ count: 200n, bonds: { 1: {} } });
  const r = await runMine(MINE('--watch', '--json'), chain, {
    steps: [(c) => { c.count = 210n; c.bonds = { 1: { state: 3n, closedAt: 200n } }; c.latest += 1n; }],
  });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.events.map((e) => [e.event, e.bondId]), [['FALSIFIED', '1']]);
  assert.ok(r.json.some((l) => l.type === 'warning' && l.code === 'ScanCut'));
});

test('mine --watch: a failed read is an error line and exit 1 at the end, and nothing is lost by it', async () => {
  const r = await runMine(MINE('--watch', '--json'), chainOf(), {
    steps: [
      (c) => { c.failCalls = ['getBond']; c.latest += 1n; },
      (c) => { c.failCalls = []; c.failCredits = true; c.latest += 1n; },
      (c) => { c.failCredits = false; c.bonds = { 2: { state: 2n, unbondReadyAt: NOW + PERIOD } }; c.latest += 1n; },
    ],
  });
  assert.equal(r.code, 1);
  const errors = r.json.filter((l) => l.type === 'error');
  assert.equal(errors.length, 2);
  assert.match(errors[1].error, /not checked: .*ETH credit.*share credit/);
  assert.deepEqual(r.events.map((e) => e.event), ['UNBONDING']);
  assert.match(r.err, /Error: /);
});

test('mine --watch ends at once when the first look fails, and refuses an older block later', async () => {
  const dead = await runMine(MINE('--watch', '--json'), chainOf({ failCalls: ['getBond'] }), { steps: [() => assert.fail('must not sleep')] });
  assert.equal(dead.code, 1);
  assert.equal(dead.json.at(-1).type, 'error');
  const back = await runMine(MINE('--watch', '--json'), chainOf(), { steps: [(c) => { c.latest = 4n; c.bonds = { 2: { state: 3n } }; }] });
  assert.equal(back.code, 1);
  assert.match(back.json.at(-1).error, /older than block 5/);
  assert.deepEqual(back.events, []);
});

test('mine --watch: a bond that is NOT CHECKED is said once until it clears, fires nothing by itself and hides nothing', async () => {
  const fail = (on) => (c) => { c.failCalls = on ? ['slashableAssets'] : []; c.latest += 1n; };
  const steps = [
    fail(true), fail(true), fail(false), fail(true),
    (c) => { c.bonds = { 2: { state: 2n, unbondReadyAt: NOW + PERIOD } }; c.latest += 1n; }, // still failing: the event is registry storage
    fail(false), fail(false),
  ];
  const r = await runMine(MINE('--watch', '--json'), chainOf(), { steps });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, '');
  assert.deepEqual(r.json.map((l) => l.event ?? l.type).filter((t) => t !== 'warning'), ['status', 'notChecked', 'notChecked', 'UNBONDING']);
  const gap = r.json.find((l) => l.type === 'notChecked');
  assert.deepEqual([gap.bondId, gap.read, gap.reason, gap.registry.state], ['2', 'slashableAssets', 'failed', 'ACTIVE']);

  const text = await runMine(MINE('--watch'), chainOf({ failCalls: ['slashableAssets'] }), { steps: [fail(true)] });
  assert.equal(text.out.split('NOT CHECKED bond=2 slashableAssets() failed: ').length, 2);
  assert.match(text.out, /#2 ACTIVE {2}live value: not checked/);
});

test('mine --json fits its schema, with and without a bond that was not checked', async () => {
  const load = (name) => JSON.parse(readFileSync(new URL(`../docs/schemas/${name}.schema.json`, import.meta.url), 'utf8'));
  const schema = load('bond-watch');
  const honest = await runMine(MINE('--json'), chainOf());
  assert.deepEqual(validate(schema, honest.json[0]).errors, [], 'without a gap the output is what the schema describes');
  assert.ok(!('notChecked' in honest.json[0]));
  // the record is the one of the hunter listing: the two schemas must not drift apart
  const record = load('hunt-list').$defs.bondNotChecked;
  assert.deepEqual(schema.$defs.bondNotChecked, record);
  const { description: _, ...line } = schema.$defs.notCheckedLine;
  const { description: __, ...expected } = { ...record, required: ['type', ...record.required], properties: { type: { const: 'notChecked' }, ...record.properties } };
  assert.deepEqual(line, expected);
  // each answer a bond creator controls: the value of the stake, the asset of the vault, the token's decimals
  for (const failed of ['slashableAssets', 'asset', 'decimals']) {
    const chain = () => chainOf({ failCalls: [failed] });
    const gaps = [...(await runMine(MINE('--json'), chain())).json, ...(await runMine(MINE('--watch', '--json'), chain())).json];
    assert.ok(gaps.some((l) => Array.isArray(l.notChecked)) && gaps.some((l) => l.type === 'notChecked'), `${failed}: the run produced neither place, so nothing was checked`);
    for (const l of gaps) assert.deepEqual(validate(schema, l).errors, [], `${failed}: ${JSON.stringify(l).slice(0, 80)}`);
  }
});

test('mine --watch: a round has a deadline, and an abort ends a round that hangs', async () => {
  const slow = await runMine(MINE('--watch', '--json'), chainOf(), {
    steps: [(c) => { c.hang = 300; }],
    io: { roundDeadlineMs: 150 },
  });
  assert.equal(slow.code, 1);
  assert.match(slow.json.at(-1).error, /did not finish within 150 ms/);
  const stop = new AbortController();
  // the second round hangs far longer than the test may take: only the abort can end it
  const r = await runMine(MINE('--watch', '--json'), chainOf(), { steps: [(c) => { c.hang = 300; setTimeout(() => stop.abort(), 30); }], io: { signal: stop.signal } });
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.map((l) => l.type), ['status', 'warning']);
});

test('mine: two endpoints that disagree is an error, one-shot and watching', async () => {
  const chain = chainOf();
  const two = () => [mineNode(chain), mineNode(chain, { own: { bonds: {} } })];
  const argv = MINE('--rpc2', 'https://b.example', '--json');
  const once = await runMine(argv, chain, { nodes: two() });
  assert.equal(once.code, 1);
  assert.equal(once.json[0].ok, false);
  assert.match(once.json[0].error, /different|disagree/i);
  assert.equal(once.json[0].bonds, undefined);
  const watch = await runMine([...argv, '--watch'], chain, { nodes: two() });
  assert.equal(watch.code, 1);
  assert.match(watch.json[0].error, /different|disagree/i);
  const credit = await runMine(argv, chain, { nodes: [mineNode(chain), mineNode(chain, { own: { shares: 3n } })] });
  assert.equal(credit.code, 1);
  assert.match(credit.json[0].error, /credit/);
});

test('mine usage errors do not echo the value', async () => {
  for (const extra of [['--interval', '5'], ['--watch', '--interval', '0'], ['--watch', '--interval', '3601'], ['--watch', '--interval', '1.5'], ['--private-key', 'sekrit'], ['--claimant', CL], ['sekrit'], ['--unsigned']]) {
    const r = await runMine(MINE(...extra), chainOf());
    assert.equal(r.code, 2, extra.join(' '));
    assert.doesNotMatch(r.err + r.out, /sekrit/);
  }
  assert.equal((await runMine(['mine', ...NET], chainOf())).code, 2);
  assert.equal((await runMine(['mine', '--claimant', '0x' + 'Ab'.repeat(20), ...NET], chainOf())).code, 2);
});

test('mine --watch stopped before the first look finished says that nothing was checked, exit 1', async () => {
  const stop = new AbortController();
  const chain = chainOf({ hang: 300 });
  setTimeout(() => stop.abort(), 30);
  const r = await runMine(MINE('--watch', '--json'), chain, { io: { signal: stop.signal } });
  assert.equal(r.code, 1);
  assert.match(r.json.at(-1).error, /nothing was checked/);
});

test('mine --watch: a commit and its reveal between two looks never reads as a window that closed in the future', async () => {
  const r = await runMine(MINE('--watch', '--json'), chainOf(), {
    steps: [(c) => { c.bonds = { 2: { state: 3n, closedAt: NOW, challengeDeadline: NOW + 85000n } }; c.latest += 1n; }],
  });
  assert.deepEqual(r.events.map((e) => e.event), ['CHALLENGED', 'FALSIFIED']);
  assert.doesNotMatch(r.events[0].message, /window closed/);
  assert.match(r.events[0].message, /bond closed before its window ended/);
});

test('mine --watch in text prints a warning once, and again when the condition comes back', async () => {
  const single = await runMine(MINE('--watch'), chainOf(), { steps: [(c) => { c.latest += 1n; }] });
  assert.equal(single.out.split('[NotCrossChecked]').length, 2, single.out);

  const chain = chainOf();
  const second = { dead: false };
  const set = (dead) => (c) => { second.dead = dead; c.latest += 1n; };
  const two = await runMine(MINE('--rpc2', 'https://b.example', '--watch', '--json'), chain, {
    nodes: [mineNode(chain), flakyNode(chain, second)],
    steps: [set(true), set(true), set(false), set(true)],
  });
  assert.equal(two.json.filter((l) => l.code === 'NotCrossChecked').length, 2, two.out);
});

test('mine says so when the verifier code or a credit could not be read, and names the bond', async () => {
  const chain = chainOf();
  const r = await runMine(MINE('--json'), chain, { nodes: [flakyNode(chain, { noCode: true })] });
  assert.equal(r.code, 0, r.err);
  assert.match(r.json[0].warnings.map((w) => w.message).join('\n'), /not checked: whether the verifier code of bond #2 still matches/);
  const credits = await runMine(MINE('--json'), chainOf({ failCredits: true }));
  assert.match(credits.json[0].warnings.map((w) => w.message).join('\n'), /not checked: your ETH credit, your share credit in vault 0x\w+ could not be read/);
});

test('mine never drops a bond silently: a failed second read, or a watched bond that is gone, is an error', async () => {
  const chain = chainOf();
  const rpc = mineNode(chain);
  const inner = rpc.fetch;
  let reads = 0;
  rpc.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (!Array.isArray(body)) return inner(url, init);
    const out = await (await inner(url, init)).json();
    return new Response(JSON.stringify(out.map((o, i) => (body[i].params[0].data === sel('getBond', 'uint256') + word(2).slice(2) && ++reads === 2
      ? { jsonrpc: '2.0', id: o.id, error: { code: -32000, message: 'upstream timeout' } } : o))));
  };
  const r = await runMine(MINE('--json'), chain, { nodes: [rpc] });
  assert.equal(r.code, 1);
  assert.equal(reads, 2);
  assert.match(r.json[0].error, /bond #2 could not be read/);

  const gone = await runMine(MINE('--watch', '--json'), chainOf(), { steps: [(c) => { c.bonds = {}; c.latest += 1n; }] });
  assert.equal(gone.code, 1);
  assert.match(gone.json.at(-1).error, /bond #2 was seen before and is not there/);
});

test('the topup usage names every network option the parser accepts', () => {
  const lines = USAGE.split('\n');
  const at = lines.findIndex((l) => l.includes('preflight topup'));
  const topup = lines.slice(at, at + 2).join(' ');
  for (const flag of ['--rpc2', '--chain']) assert.ok(topup.includes(`[${flag} <`), flag);
});
