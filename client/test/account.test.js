// account.test.js - account ledger logic: strict input, bounded scan, two-source credit reads, unsigned withdrawals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  parseAccountInput, newestIds, vaultsFromViews, mergeVaults, readCredits, buildWithdrawal, CREDIT_ABI, MAX_TYPED_VAULTS, SCAN_LIMIT,
} from '../js/account.js';
import { selector, encodeCall } from '../js/abi.js';
import { RegistryReader } from '../js/registry.js';
import { Sources, SourceDisagreement } from '../js/sources.js';
import { WRITE_ABI } from '../js/tx-export.js';
import { fakeNode, word, REG, VAULT } from './helpers/fake-node.js';

const ACCOUNT = '0x' + '12'.repeat(20);
const V2 = '0x' + '34'.repeat(20);

/** A connected Sources whose endpoints answer the credit getters from `answers[i]` = {eth, [vault]: amount | Error}. */
export async function creditSources(answers, nodeOpts = []) {
  const readers = answers.map((table, i) => {
    const rpc = fakeNode({ url: `https://rpc-${i}.example`, ...(nodeOpts[i] || {}) });
    const real = rpc.ethCall.bind(rpc);
    rpc.ethCall = async (to, data, tag) => {
      const s = data.slice(0, 10);
      let key = null;
      if (s === selector(CREDIT_ABI.ethCredits)) key = 'eth';
      else if (s === selector(CREDIT_ABI.shareCredits)) key = '0x' + data.slice(34, 74);
      if (key === null) return real(to, data, tag);
      const v = table[key] ?? 0n;
      if (v instanceof Error) throw v;
      return typeof v === 'string' ? v : word(v);
    };
    return new RegistryReader(rpc, REG);
  });
  const sources = new Sources(readers);
  await sources.connect();
  return sources;
}

test('the local ABI matches the registry selectors and the sources method it relies on exists', () => {
  assert.equal(selector(CREDIT_ABI.shareCredits), '0xe139622f');
  assert.equal(selector(CREDIT_ABI.ethCredits), '0x387552eb');
  assert.equal(typeof Sources.prototype._agreeCall, 'function');
});

const artifact = fileURLToPath(new URL('../../out/PopperRegistry.sol/PopperRegistry.json', import.meta.url));
test('the local ABI is in the compiled artifact', { skip: !existsSync(artifact) && !process.env.CI_REQUIRE_BUILD && 'no forge build' }, () => {
  const ids = JSON.parse(readFileSync(artifact, 'utf8')).methodIdentifiers;
  assert.equal('0x' + ids['shareCredits(address,address)'], selector(CREDIT_ABI.shareCredits));
  assert.equal('0x' + ids['ethCredits(address)'], selector(CREDIT_ABI.ethCredits));
});

test('parseAccountInput is strict and never echoes what was typed', () => {
  const ok = parseAccountInput({ account: ACCOUNT, vaults: `${VAULT},\n ${V2} ${VAULT}` });
  assert.deepEqual(ok.value.vaults, [VAULT, V2]);
  assert.equal(ok.value.account, ACCOUNT);
  const secret = '0x' + '9f'.repeat(32);
  const tooMany = Array.from({ length: MAX_TYPED_VAULTS + 1 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0')).join(' ');
  const bad = [
    { account: secret }, { account: '' }, { account: '0x' + '00'.repeat(20) }, {},
    { account: ACCOUNT, vaults: secret }, { account: ACCOUNT, vaults: '0x' + '00'.repeat(20) },
    { account: ACCOUNT, vaults: tooMany }, { account: ACCOUNT, vaults: 'a '.repeat(3000) },
    { account: '0x52908400098527886E0F7030069857D2E4169Ee7' }, // broken checksum
  ];
  for (const input of bad) {
    const r = parseAccountInput(input);
    assert.equal(r.ok, false, JSON.stringify(input).slice(0, 80));
    assert.doesNotMatch(r.error, /9f9f|Ee7/);
  }
});

test('the vault scan is bounded and ignores bonds that do not exist', () => {
  assert.deepEqual(newestIds(0n), []);
  assert.deepEqual(newestIds(null), []);
  assert.deepEqual(newestIds(3n), [1n, 2n, 3n]);
  const ids = newestIds(1000n);
  assert.equal(ids.length, SCAN_LIMIT);
  assert.equal(ids.at(-1), 1000n);
  assert.deepEqual(vaultsFromViews([{ bond: { state: 1n, vault: VAULT } }, { bond: { state: 0n, vault: V2 } }, { bond: null }, { bond: { state: 3n, vault: VAULT } }]), [VAULT]);
  assert.deepEqual(mergeVaults([V2], [VAULT, V2], 1), { vaults: [V2], dropped: 1 });
});

test('readCredits returns what both endpoints agree on', async () => {
  const table = { eth: 5n, [VAULT]: 7n };
  const s = await creditSources([table, table]);
  const c = await readCredits(s, { account: ACCOUNT, vaults: [VAULT, V2] });
  assert.equal(c.eth.amount, 5n);
  assert.deepEqual(c.shares.map((x) => x.amount), [7n, 0n]);
});

test('a failed or malformed read is UNKNOWN (null), never 0', async () => {
  const table = { eth: new Error('down'), [VAULT]: '0x' };
  const s = await creditSources([table, table]);
  const c = await readCredits(s, { account: ACCOUNT, vaults: [VAULT] });
  assert.equal(c.eth.amount, null);
  assert.equal(c.shares[0].amount, null);
  assert.ok(c.eth.error);
});

test('different answers throw SourceDisagreement and nothing is returned', async () => {
  for (const [a, b] of [[{ eth: 1n }, { eth: 2n }], [{ eth: 1n }, { eth: '0x' }], [{ [VAULT]: 1n }, {}]]) {
    const s = await creditSources([a, b]);
    await assert.rejects(readCredits(s, { account: ACCOUNT, vaults: [VAULT] }), SourceDisagreement);
    assert.equal(s.agreement.level, 'red');
  }
});

test('buildWithdrawal builds unsigned calls bounded by the credit read', () => {
  const base = { chainId: 31337n, registry: REG, to: ACCOUNT, credit: 10n };
  const eth = buildWithdrawal({ ...base, kind: 'eth', amount: '10' });
  assert.equal(eth.data, encodeCall(WRITE_ABI.withdrawEth, [ACCOUNT, 10n]));
  assert.equal(eth.value, '0');
  const shares = buildWithdrawal({ ...base, kind: 'shares', vault: VAULT, amount: ' 4 ' });
  assert.equal(shares.data, encodeCall(WRITE_ABI.withdrawShares, [VAULT, ACCOUNT, 4n]));
  assert.equal(shares.to.toLowerCase(), REG);
  for (const amount of ['11', '0', '-1', '1.5', '0x1', '', undefined]) {
    assert.throws(() => buildWithdrawal({ ...base, kind: 'eth', amount }), { name: 'TxError' }, String(amount));
  }
  assert.throws(() => buildWithdrawal({ ...base, kind: 'eth', amount: '1', to: 'nope' }), { name: 'TxError' });
  assert.throws(() => buildWithdrawal({ ...base, kind: 'other', amount: '1' }), { name: 'TxError' });
  assert.throws(() => buildWithdrawal({ ...base, kind: 'eth', amount: '1', credit: null }), { name: 'TxError' });
});
