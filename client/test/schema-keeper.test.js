// schema-keeper.test.js - docs/schemas/keeper-record.schema.json against what popper-keeper --json really prints when one
// bond's vault gives answers that can not be used. (The other record types are covered in schemas.test.js.) Offline:
// scripted JSON-RPC answers, no anvil, no build output. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from '../js/json-schema.js';
import { RpcClient } from '../js/rpc.js';
import { decode, encode, selector } from '../js/abi.js';
import { bytesToHex } from '../js/bytes.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { KEEPER_ABI, main } from '../../tools/popper-keeper.mjs';
import { NOT_CHECKED } from '../../tools/lib/isolated-reads.mjs';

const schema = JSON.parse(readFileSync(new URL('../../docs/schemas/keeper-record.schema.json', import.meta.url), 'utf8'));
const addr = (b) => '0x' + b.repeat(20);
const [REG, SINK, ME, VERIFIER, ASSET] = ['aa', '33', '22', '55', '66'].map(addr);
const VAULTS = [addr('11'), addr('12')];
const DAY = 86_400n;
const NOW = 1_800_000_000n;
const FNS = new Map([...REGISTRY_ABI.filter((f) => f.type === 'function'), ...Object.values(KEEPER_ABI)].map((f) => [selector(f), f]));
const bond = (vault) => ({
  claimant: ME, state: 1n, createdAt: NOW - 200n * DAY, unbondReadyAt: 0n, unbondingPeriod: 30n * DAY, holdUntil: 0n, challengeDeadline: 0n,
  scdCheckpoint: NOW - 200n * DAY, closedAt: 0n, lastSkimAt: NOW - 30n * DAY, trancheBps: 500n, vault, verifier: VERIFIER, asset: ASSET,
  commitDepositWei: 1n, verifierCodehash: '0x' + '22'.repeat(32), specHash: '0x' + '22'.repeat(32), shares: 10n ** 9n, principalAssets: 9n * 10n ** 8n,
  baselineAssets: 10n ** 9n, scdAccum: 0n, claimParams: '0x',
});
const WORDS = {
  bondCount: 2n, FEE_SINK: SINK, SLASH_FEE_BPS: 300n, YIELD_FEE_BPS: 1000n, MAX_TRANCHE_BPS: 1500n, COMMIT_MATURITY: 600n, REVEAL_WINDOW: DAY,
  MAX_SKIM_ELAPSED: 90n * DAY, MAX_YIELD_BPS_PER_YEAR: 10_000n, shareCredits: 0n, ethCredits: 0n, convertToShares: 1000n, previewWithdraw: 5n,
};

/** Two bonds on two vaults. `twist(name, args, to)` may replace the answer of one call. */
function client(url, twist) {
  const answer = ({ id, method, params }) => {
    const ok = (result) => ({ jsonrpc: '2.0', id, result });
    if (method === 'eth_chainId') return ok('0x1');
    if (method === 'eth_getBlockByNumber') return ok({ number: '0x9', timestamp: '0x' + NOW.toString(16), hash: '0x' + 'dd'.repeat(32) });
    if (method === 'eth_getCode') return ok('0x6001');
    const { to, data } = params[0];
    const f = FNS.get(data.slice(0, 10));
    const args = f.inputs.length ? decode(f.inputs, '0x' + data.slice(10)) : [];
    const t = twist && twist(f.name, args, to);
    if (t) return { jsonrpc: '2.0', id, ...t };
    const value = f.name === 'getBond' ? [bond(VAULTS[Number(args[0]) - 1])] : f.name === 'slashableAssets' ? [true, 11n * 10n ** 8n] : [WORDS[f.name]];
    return ok(bytesToHex(encode(f.outputs, value)));
  };
  return new RpcClient(url, {
    fetch: async (_u, init) => {
      const q = JSON.parse(init.body);
      return new Response(JSON.stringify(Array.isArray(q) ? q.map(answer) : answer(q)));
    },
  });
}
async function keeper(twistA, twistB) {
  const out = [];
  const argv = ['--rpc', 'https://a.example.com', '--rpc2', 'https://b.example.org', '--registry', REG, '--once', '--json', '--unsigned', '--include-optional', '--accounts', ME];
  const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: () => {}, mkClient: (u) => client(u, u.includes('b.example') ? twistB : twistA) });
  assert.equal(code, 0, out.join('\n'));
  return out.map((l) => JSON.parse(l));
}
const fits = (r) => assert.deepEqual(validate(schema, r).errors, [], JSON.stringify(r).slice(0, 200));

const HITS = {
  slashableAssets: (n, args) => n === 'slashableAssets' && args[0] === 2n,
  convertToShares: (n, _, to) => n === 'convertToShares' && to === VAULTS[1],
  previewWithdraw: (n, _, to) => n === 'previewWithdraw' && to === VAULTS[1],
};

test('every line fits, with and without a bond that could not be checked, for every read and every reason', async () => {
  const branch = schema.oneOf.find((b) => b.properties?.type?.const === 'notChecked').properties;
  assert.deepEqual([...branch.read.enum].sort(), Object.keys(HITS).sort());
  assert.deepEqual(branch.reason.enum, Object.keys(NOT_CHECKED));
  const clean = await keeper();
  clean.forEach(fits);
  assert.equal(clean.at(-1).notChecked, 0);
  assert.ok(!clean.some((r) => r.type === 'notChecked'));
  const bad = { error: { code: -32000, message: 'out of gas' } };
  for (const [read, hit] of Object.entries(HITS)) {
    const on = (t) => (...a) => (hit(...a) ? t : null);
    for (const [reason, a, b] of [['failed', null, on(bad)], ['undecodable', on({ result: '0x01' }), on({ result: '0x01' })], ['disputed', null, on({ result: '0x' + '00'.repeat(32) })]]) {
      const recs = await keeper(a, b);
      recs.forEach(fits);
      const gaps = recs.filter((r) => r.type === 'notChecked');
      assert.deepEqual(gaps.map((g) => [g.bondId, g.read, g.reason]), [['2', read, reason]]);
      assert.equal(recs.at(-1).notChecked, 1);
    }
  }
});

test('damaged notChecked and summary lines do not fit', async () => {
  const recs = await keeper(null, (...a) => (HITS.slashableAssets(...a) ? { result: '0x' } : null));
  const gap = recs.find((r) => r.type === 'notChecked');
  const { notChecked, ...summary } = recs.at(-1);
  const without = (k) => Object.fromEntries(Object.entries(gap).filter(([x]) => x !== k));
  for (const r of [
    { ...gap, reason: 'reverted' }, { ...gap, read: 'symbol' }, { ...gap, actions: [] }, { ...gap, actions: ['settle'] }, { ...gap, bondId: 2 }, { ...gap, value: '1' },
    ...Object.keys(gap).map(without), summary,
  ]) assert.equal(validate(schema, r).ok, false, JSON.stringify(r));
});
