// schema-track.test.js - docs/schemas/track-record.schema.json against what popper-track wait --json really prints for a call
// that its event confirms, for one that no event confirms, and for a transaction that was not returned or belongs elsewhere. Offline: scripted JSON-RPC answers, no anvil, no build output.
// Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from '../js/json-schema.js';
import { buildUnsignedTx } from '../js/tx-export.js';
import { EFFECT_EVENTS } from '../js/tx-status.js';
import { topic0 } from '../js/abi.js';
import { main, SCHEMA } from '../../tools/popper-track.mjs';

const schema = JSON.parse(readFileSync(new URL('../../docs/schemas/track-record.schema.json', import.meta.url), 'utf8'));
const REG = '0x5fbdb2315678afecb367f032d93f642f64180aa3';
const ME = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const TOKEN = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc';
const HASH = '0x' + '11'.repeat(32);
const BLOCK = '0x' + 'bb'.repeat(32);
const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
const log = (name, topics, address = REG) => ({ address, topics: [topic0(EFFECT_EVENTS[name]), ...topics.map(word)], data: '0x' });

/** popper-track over a node that has no answer, then the transaction pending, then mined with `logs`. */
async function track(action, params, logs, body = (tx) => tx) {
  const t = buildUnsignedTx({ action, chainId: 31337n, registry: REG, params });
  const to = t.to.toLowerCase();
  const tx = { hash: HASH, from: ME, to, value: '0x' + BigInt(t.value).toString(16), gas: '0x2dc6c0', input: t.data, chainId: '0x7a69' };
  const receipt = { transactionHash: HASH, status: '0x1', blockNumber: '0x64', blockHash: BLOCK, from: ME, to, gasUsed: '0x5208', logs };
  let poll = 0;
  let ms = 0;
  const client = {
    chainId: async () => {
      if (poll === 0) throw new Error('could not reach the RPC');
      return 31337n;
    },
    request: async (method, p) => {
      if (method === 'eth_getTransactionReceipt') return poll < 2 ? null : receipt;
      if (method === 'eth_getTransactionByHash') return body(tx);
      return p[0] === 'latest' ? { number: '0x200' } : { hash: BLOCK };
    },
  };
  const out = [];
  const args = ['wait', HASH, '--registry', REG, '--rpc', 'http://127.0.0.1:1', '--chain', '31337', '--poll-ms', '1000', '--timeout-s', '10', '--json'];
  const code = await main(args, { writeOut: (l) => out.push(l), writeErr: () => {}, mkClient: () => client, now: () => ms, sleep: async (n) => { ms += n; poll++; } });
  return { code, lines: out.map((l) => JSON.parse(l)) };
}

const CASES = [
  ['settle', { bondId: '4' }, log('BondWithdrawn', [4])],
  ['approve', { token: TOKEN, amount: '5' }, log('Approval', [ME, REG], TOKEN)],
  ['createBond', { input: { vault: TOKEN, verifier: ME, specHash: HASH, unbondingDays: '30', commitDepositWei: '1', assets: '9' } }, log('BondCreated', [12, ME, TOKEN])],
  ['skimYield', { bondId: '4' }, log('YieldSkimmed', [4])],
];

test('every line of a confirmed and of an unconfirmed call fits the schema', async () => {
  assert.equal(schema.$defs.resultLine.properties.schema.const, SCHEMA);
  for (const [action, params, event] of CASES) {
    for (const [logs, exit] of [[[event], 0], [[], 1]]) {
      const r = await track(action, params, logs);
      assert.equal(r.code, exit, action);
      assert.deepEqual(r.lines.map((l) => l.state), ['not-checked', 'pending', 'final', 'final']);
      for (const l of r.lines) assert.deepEqual(validate(schema, l).errors, [], `${action} ${l.event}`);
      const last = r.lines.at(-1);
      assert.deepEqual([last.ok, last.exit, last.status.unconfirmed, last.status.meaning.length], [exit === 0, exit, exit === 1, exit === 0 ? 1 : 0]);
      assert.equal(last.status.bondId, action === 'createBond' && exit === 0 ? '12' : null);
    }
  }
});

test('a transaction that was not returned, or is reported for another chain, fits the schema with its reason', async () => {
  const [action, params, event] = CASES[0];
  for (const [body, reason] of [[() => null, 'transaction-not-returned'], [(tx) => ({ ...tx, chainId: '0x1' }), 'chain-mismatch']]) {
    const r = await track(action, params, [event], body);
    for (const l of r.lines) assert.deepEqual(validate(schema, l).errors, [], `${reason} ${l.event}`);
    const last = r.lines.at(-1);
    assert.deepEqual([r.code, last.state, last.status.unconfirmed, last.status.unconfirmedReason], [1, 'final', true, reason]);
    assert.equal(validate(schema, { ...last, status: { ...last.status, unconfirmedReason: 'because' } }).ok, false);
    const { unconfirmedReason, ...older } = last.status;
    assert.equal(validate(schema, { ...last, status: older }).ok, true, `a record from before the member was added (${unconfirmedReason})`);
  }
});

test('the error line fits, and damaged lines do not', async () => {
  const out = [];
  assert.equal(await main(['wait', '--json'], { writeOut: (l) => out.push(l), writeErr: () => {} }), 2);
  assert.deepEqual(validate(schema, JSON.parse(out[0])).errors, []);
  const { lines } = await track(...CASES[0].slice(0, 2), []);
  const last = lines.at(-1);
  const damaged = [
    { ...last, schema: 'popper-track/v2' }, { ...last, exit: 3 }, { ...last, extra: 1 }, { ...last, status: { ...last.status, unconfirmed: 'yes' } },
    { ...last, status: { ...last.status, state: 'mined' } }, Object.fromEntries(Object.entries(last).filter(([k]) => k !== 'exit')),
  ];
  for (const l of damaged) assert.equal(validate(schema, l).ok, false, JSON.stringify(l).slice(0, 80));
});
