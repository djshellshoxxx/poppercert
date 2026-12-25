// isolated-reads.test.mjs - tools/lib/isolated-reads.mjs: one verdict per call, bounded extra requests, transport errors throw.
// Run: node --test tools/isolated-reads.test.mjs. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isolatedReads, MAX_RETRIES, NOT_CHECKED } from './lib/isolated-reads.mjs';
import { RpcClient, RpcError } from '../client/js/rpc.js';

const FN = { type: 'function', name: 'value', stateMutability: 'view', inputs: [{ name: 'x', type: 'uint256' }], outputs: [{ name: '', type: 'uint256' }] };
const TO = '0x' + '11'.repeat(20);
const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
const revert = { error: { code: 3, message: 'execution reverted', data: '0x' } };
const nodeError = { error: { code: -32000, message: 'SECRET from the node' } };
const calls = (...xs) => xs.map((x) => ({ to: TO, fn: FN, args: [BigInt(x)] }));

/** A real RpcClient; `answer(x, alone)` gives the JSON-RPC result or error for the argument x. `log` takes the batch sizes. */
function client(answer, log = []) {
  return new RpcClient('https://rpc.example.com', {
    fetch: async (_u, init) => {
      const q = JSON.parse(init.body);
      const list = [].concat(q);
      log.push(list.length);
      const out = list.map((r) => {
        assert.equal(r.method, 'eth_call');
        assert.equal(r.params[1], '0x5');
        const a = answer(Number(BigInt('0x' + r.params[0].data.slice(10))), !Array.isArray(q));
        return { jsonrpc: '2.0', id: r.id, ...(typeof a === 'string' ? { result: a } : a) };
      });
      return new Response(JSON.stringify(Array.isArray(q) ? out : out[0]));
    },
  });
}
const status = async (clients, list, opts) => (await isolatedReads(clients, list, '0x5', opts)).map((r) => r.status);

test('every call gets its own verdict, in input order', async () => {
  const a = client((x) => ({ 1: word(7), 2: revert, 3: nodeError, 4: '0x01', 5: word(5), 6: word(6), 7: '0x' })[x]);
  const b = client((x) => ({ 1: word(7), 2: revert, 3: word(3), 4: '0x01', 5: word(55), 6: revert, 7: '0x' })[x]);
  const rs = await isolatedReads([a, b], calls(1, 2, 3, 4, 5, 6, 7), '0x5');
  assert.deepEqual(rs.map((r) => r.status), ['ok', 'reverted', 'failed', 'undecodable', 'disputed', 'disputed', 'undecodable']);
  assert.deepEqual(rs[0].value, [7n]);
  assert.equal(typeof rs[1].error, 'string');
  for (const r of rs.slice(2)) assert.deepEqual(Object.keys(r), ['status'], 'no value and no foreign text on a call that was not checked');
  assert.deepEqual(Object.keys(NOT_CHECKED), ['failed', 'undecodable', 'disputed']);
});

test('an error that spilled over from a neighbour in the batch is healed by one request of its own', async () => {
  const log = [];
  const c = client((x, alone) => (x === 2 ? nodeError : alone || x === 1 ? word(x) : nodeError), log);
  assert.deepEqual(await status([c], calls(1, 2, 3)), ['ok', 'failed', 'ok']);
  assert.deepEqual(log, [3, 1, 1]);
  // a revert that only shows when asked alone is an answer too
  assert.deepEqual(await status([client((x, alone) => (x === 1 ? word(1) : alone ? revert : nodeError))], calls(1, 2)), ['ok', 'reverted']);
});

test('the extra requests are bounded: one per failed call, at most maxRetries per endpoint, none for a lone call', async () => {
  const log = [];
  const xs = Array.from({ length: 25 }, (_, i) => i);
  assert.deepEqual(new Set(await status([client(() => nodeError, log)], calls(...xs), { maxRetries: 4 })), new Set(['failed']));
  assert.deepEqual(log, [25, 1, 1, 1, 1]);
  const lone = [];
  assert.deepEqual(await status([client(() => nodeError, lone)], calls(1)), ['failed']);
  assert.deepEqual(lone, [1]);
  assert.ok(Number.isInteger(MAX_RETRIES) && MAX_RETRIES <= 50);
  const quiet = [];
  await status([client((x) => (x === 1 ? revert : '0x'), quiet)], calls(1, 2));
  assert.deepEqual(quiet, [2], 'a revert and junk are answers and are not asked again');
});

test('a transport failure throws, in the batch and in the extra request', async () => {
  const broken = (kind, message) => ({ ethCallBatch: async () => [{ ok: true, data: word(1) }, { ok: false, error: new RpcError(kind, message) }] });
  for (const kind of ['http', 'shape', 'timeout', 'network', 'size']) await assert.rejects(isolatedReads([broken(kind, 'x')], calls(1, 2), '0x5'), { kind });
  for (const kind of ['http', 'timeout', 'size', 'shape']) {
    const c = { ...broken('rpc', 'node error'), ethCall: async () => { throw new RpcError(kind, 'x'); } };
    await assert.rejects(isolatedReads([client((x) => word(x)), c], calls(1, 2), '0x5'), { kind });
  }
  const bug = { ethCallBatch: async () => { throw new TypeError('bug'); } };
  await assert.rejects(isolatedReads([bug], calls(1), '0x5'), TypeError);
});

test('no calls, no request; no clients is a mistake of the caller', async () => {
  assert.deepEqual(await isolatedReads([{}], [], '0x5'), []);
  await assert.rejects(isolatedReads([], calls(1), '0x5'), TypeError);
});

test('it knows nothing about keepers', () => {
  const src = readFileSync(new URL('./lib/isolated-reads.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /keeper|skim|harvest/i);
  assert.deepEqual([...src.matchAll(/from '([^']+)'/g)].map((m) => m[1]).sort(), ['../../client/js/abi.js', '../../client/js/registry.js', '../../client/js/rpc.js']);
});
