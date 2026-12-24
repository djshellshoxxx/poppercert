// popper-bond.test.mjs - CLI behaviour over the fake node: blockers, unsigned plans, Safe files, two-source disagreement,
// terms, redeem, and hostile input. Run: node --test tools/popper-bond.test.mjs. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, USAGE } from './popper-bond.mjs';
import { prepareCreate } from '../client/js/create-tx.js';
import { Sources } from '../client/js/sources.js';
import { RegistryReader } from '../client/js/registry.js';
import { parseTiers } from '../client/js/tiers.js';
import { fakeNode, word, strWord, REG, VAULT, ASSET, VERIFIER, EMPTY } from '../client/test/helpers/fake-node.js';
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
