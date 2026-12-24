// rpc.test.js - JSON-RPC client against a scripted fake fetch: shape validation, limits, batch fallback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { RpcClient, RpcError, validateRpcUrl, parseQuantity } from '../js/rpc.js';

/** Build a fake fetch from a handler (body JSON -> response JSON | Response | throw). */
function fakeFetch(handler, log = []) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    log.push(body);
    const out = await handler(body, init);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}
const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const client = (handler, opts = {}) => new RpcClient('https://rpc.example', { fetch: fakeFetch(handler, opts.log), ...opts });

test('validateRpcUrl', () => {
  assert.ok(validateRpcUrl('https://rpc.example/key'));
  assert.ok(validateRpcUrl('http://localhost:8545'));
  assert.ok(validateRpcUrl('http://127.0.0.1:8545'));
  for (const bad of ['http://rpc.example', 'ftp://x', 'javascript:alert(1)', 'https://u:p@rpc.example', 'not a url', '', 'http://[::1]:8545', 'file:///etc/passwd', 'data:text/plain,hi']) {
    assert.throws(() => validateRpcUrl(bad), RpcError, bad);
  }
});

test('parseQuantity is strict', () => {
  assert.equal(parseQuantity('0x0'), 0n);
  assert.equal(parseQuantity('0x7a69'), 31337n);
  for (const bad of ['0x', '0x00', '0x01', '31337', 31337, null, '0xzz', '0x' + 'f'.repeat(65)]) assert.throws(() => parseQuantity(bad), RpcError, String(bad));
});

test('chainId / latestBlock happy path', async () => {
  const c = client((b) => ok(b.id, b.method === 'eth_chainId' ? '0x7a69' : { number: '0x10', timestamp: '0x6553f100' }));
  assert.equal(await c.chainId(), 31337n);
  const blk = await c.latestBlock();
  assert.equal(blk.number, 16n);
  assert.equal(blk.numberHex, '0x10');
  assert.equal(blk.timestamp, 0x6553f100n);
});

test('rejects id mismatch, missing result, non-object, bad JSON', async () => {
  await assert.rejects(client((b) => ok(b.id + 1, '0x1')).request('eth_chainId', []), { kind: 'shape' });
  await assert.rejects(client((b) => ({ jsonrpc: '2.0', id: b.id })).request('eth_chainId', []), { kind: 'shape' });
  await assert.rejects(client(() => 5).request('eth_chainId', []), { kind: 'shape' });
  await assert.rejects(client(() => new Response('<html>nope</html>')).request('eth_chainId', []), { kind: 'shape' });
  await assert.rejects(client(() => new Response('{}', { status: 502 })).request('eth_chainId', []), { kind: 'http' });
});

test('eth_call validates hex, normalises case, maps reverts', async () => {
  const good = client((b) => ok(b.id, '0xABCD'));
  assert.equal(await good.ethCall('0x' + '11'.repeat(20), '0x'), '0xabcd');
  for (const bad of ['0xabc', 'abcd', '0xzz', 5, null, {}]) {
    await assert.rejects(client((b) => ok(b.id, bad)).ethCall('0x' + '11'.repeat(20), '0x'), { kind: 'shape' }, String(bad));
  }
  const rev = client((b) => ({ jsonrpc: '2.0', id: b.id, error: { code: 3, message: 'execution reverted', data: '0x08c379a0' } }));
  await assert.rejects(rev.ethCall('0x' + '11'.repeat(20), '0x'), (e) => e.kind === 'revert' && e.data === '0x08c379a0');
  const other = client((b) => ({ jsonrpc: '2.0', id: b.id, error: { code: -32000, message: 'header not found' } }));
  await assert.rejects(other.ethCall('0x' + '11'.repeat(20), '0x'), { kind: 'rpc' });
  // M3: tightened revert classification
  const transientRevertWord = client((b) => ({ jsonrpc: '2.0', id: b.id, error: { code: -32000, message: 'reverted to previous head' } }));
  await assert.rejects(transientRevertWord.ethCall('0x' + '11'.repeat(20), '0x'), { kind: 'rpc' });
  const randomData = client((b) => ({ jsonrpc: '2.0', id: b.id, error: { code: -32603, message: 'internal error', data: '0xdeadbeef1234' } }));
  await assert.rejects(randomData.ethCall('0x' + '11'.repeat(20), '0x'), { kind: 'rpc' });
  const explicit32000 = client((b) => ({ jsonrpc: '2.0', id: b.id, error: { code: -32000, message: 'execution reverted: nope' } }));
  await assert.rejects(explicit32000.ethCall('0x' + '11'.repeat(20), '0x'), { kind: 'revert' });
  const vmEx = client((b) => ({ jsonrpc: '2.0', id: b.id, error: { code: -32000, message: 'VM Exception while processing transaction: revert' } }));
  await assert.rejects(vmEx.ethCall('0x' + '11'.repeat(20), '0x'), { kind: 'revert' });
  const validErrStr = '0x08c379a0' + '0'.repeat(62) + '20' + '0'.repeat(64);
  const byErrData = client((b) => ({ jsonrpc: '2.0', id: b.id, error: { code: -32015, message: 'err', data: validErrStr } }));
  await assert.rejects(byErrData.ethCall('0x' + '11'.repeat(20), '0x'), { kind: 'revert' });
  const validPanic = '0x4e487b71' + '0'.repeat(62) + '11';
  const byPanicData = client((b) => ({ jsonrpc: '2.0', id: b.id, error: { code: -32015, message: 'err', data: validPanic } }));
  await assert.rejects(byPanicData.ethCall('0x' + '11'.repeat(20), '0x'), { kind: 'revert' });
});

test('RPC error text is sanitised and capped', async () => {
  const c = client((b) => ({ jsonrpc: '2.0', id: b.id, error: { code: -1, message: 'x‮<script>' + 'y'.repeat(1000) } }));
  await assert.rejects(c.request('eth_chainId', []), (e) => !e.message.includes('‮') && e.message.length < 300);
});

test('response size guard: streamed body and UTF-8 fallback over the limit are cut off', async () => {
  const big = '{"jsonrpc":"2.0","id":1,"result":"0x' + 'ab'.repeat(5000) + '"}';
  const c = client(() => new Response(big), { maxResponseBytes: 1000 });
  await assert.rejects(c.request('eth_getCode', []), { kind: 'size' });
  const declared = client(() => new Response('{}', { headers: { 'content-length': '999999' } }), { maxResponseBytes: 1000 });
  await assert.rejects(declared.request('eth_getCode', []), { kind: 'size' });
  // L10: _readBounded text() fallback measures UTF-8 bytes, not UTF-16 code units
  const multibyte = 'é'.repeat(20); // 20 chars, 40 UTF-8 bytes
  const fallbackClient = new RpcClient('https://rpc.example', {
    maxResponseBytes: 30,
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, body: null, text: async () => multibyte }),
  });
  await assert.rejects(fallbackClient.request('eth_getCode', []), { kind: 'size' });
});

test('timeout via AbortController', async () => {
  const hang = (url, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted'))));
  const c = new RpcClient('https://rpc.example', { fetch: hang, timeoutMs: 30 });
  await assert.rejects(c.request('eth_chainId', []), { kind: 'timeout' });
});

test('network failure is reported without leaking details', async () => {
  const c = new RpcClient('https://rpc.example', { fetch: async () => { throw new TypeError('secret internal detail'); } });
  await assert.rejects(c.request('eth_chainId', []), (e) => e.kind === 'network' && !/secret/.test(e.message));
});

test('batch: out-of-order responses are matched by id; per-item errors isolated', async () => {
  const log = [];
  const c = client(
    (body) => {
      assert.ok(Array.isArray(body));
      const rs = body.map((r, i) => (i === 1 ? { jsonrpc: '2.0', id: r.id, error: { code: 3, message: 'execution reverted', data: '0x' + '11'.repeat(4) } } : ok(r.id, '0x0' + i)));
      return rs.reverse();
    },
    { log },
  );
  const r = await c.ethCallBatch([1, 2, 3].map(() => ({ to: '0x' + '11'.repeat(20), data: '0x' })));
  assert.equal(log.length, 1);
  assert.deepEqual(r.map((x) => x.ok), [true, false, true]);
  assert.equal(r[0].data, '0x00');
  assert.equal(r[2].data, '0x02');
  assert.equal(r[1].error.kind, 'revert');
});

test('batch: missing entry isolated; duplicate ids reject batch and fall back to sequential (L10)', async () => {
  const missing = client((body) => [ok(body[0].id, '0x01')]);
  const rMissing = await missing.ethCallBatch([{ to: '0x' + '11'.repeat(20), data: '0x' }, { to: '0x' + '11'.repeat(20), data: '0x' }]);
  assert.equal(rMissing[0].ok, true);
  assert.equal(rMissing[0].data, '0x01');
  assert.equal(rMissing[1].ok, false);

  const dup = client((body) => (Array.isArray(body) ? [ok(body[0].id, '0x01'), ok(body[0].id, '0x02')] : ok(body.id, '0x03')));
  const rDup = await dup.ethCallBatch([{ to: '0x' + '11'.repeat(20), data: '0x' }, { to: '0x' + '11'.repeat(20), data: '0x' }]);
  assert.equal(dup.batchSupported, false);
  assert.deepEqual(rDup.map((x) => x.data), ['0x03', '0x03']);
});

test('batch: falls back to sequential when the server does not support batching', async () => {
  const log = [];
  const c = client(
    (body) => (Array.isArray(body) ? { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } } : ok(body.id, '0x0a')),
    { log },
  );
  const r = await c.ethCallBatch([1, 2, 3].map(() => ({ to: '0x' + '11'.repeat(20), data: '0x' })));
  assert.deepEqual(r.map((x) => x.data), ['0x0a', '0x0a', '0x0a']);
  assert.equal(c.batchSupported, false);
  assert.equal(log.filter((b) => Array.isArray(b)).length, 1);
  assert.equal(log.filter((b) => !Array.isArray(b)).length, 3);
  await c.ethCallBatch([1, 2].map(() => ({ to: '0x' + '11'.repeat(20), data: '0x' }))); // does not retry batch
  assert.equal(log.filter((b) => Array.isArray(b)).length, 1);
});

test('batch: chunked by maxBatch; oversized batch response rejected', async () => {
  const log = [];
  const c = client((body) => (Array.isArray(body) ? body.map((r) => ok(r.id, '0x01')) : ok(body.id, '0x01')), { log, maxBatch: 2 });
  const r = await c.ethCallBatch(Array.from({ length: 5 }, () => ({ to: '0x' + '11'.repeat(20), data: '0x' })));
  assert.equal(r.length, 5);
  assert.equal(log.length, 3);
  const evil = client((body) => (Array.isArray(body) ? [...body.map((r) => ok(r.id, '0x01')), ok(999, '0x01')] : ok(body.id, '0x01')));
  const r2 = await evil.ethCallBatch([1, 2].map(() => ({ to: '0x' + '11'.repeat(20), data: '0x' })));
  assert.equal(r2.every((x) => x.ok), true); // fell back to sequential, answers still valid
});

test('latestBlock rejects hostile shapes', async () => {
  for (const bad of [null, 'x', { number: '0x1' }, { number: '1', timestamp: '0x1' }, { number: '0x1', timestamp: '0x01' }]) {
    await assert.rejects(client((b) => ok(b.id, bad)).latestBlock(), { kind: 'shape' }, JSON.stringify(bad));
  }
});

test('per-call maxResponseBytes overrides the client limit for that request only', async () => {
  const body = 'ab'.repeat(5000);
  const c = client((b) => ok(b.id, '0x' + body), { maxResponseBytes: 1000 });
  assert.equal(await c.request('eth_getLogs', [{}], { maxResponseBytes: 20_000 }), '0x' + body);
  await assert.rejects(c.request('eth_getLogs', [{}]), { kind: 'size' });
  await assert.rejects(client((b) => ok(b.id, '0x' + body)).request('eth_getLogs', [{}], { maxResponseBytes: 100 }), { kind: 'size' });
});

const stalled = () => ({ ok: true, status: 200, headers: { get: () => null }, body: { getReader: () => ({ read: () => new Promise(() => {}), cancel: async () => {} }) } });

test('timeout fires while the body is streaming even if the abort does not reject read()', async () => {
  const c = new RpcClient('https://rpc.example', { fetch: async () => stalled(), timeoutMs: 30 });
  await assert.rejects(c.request('eth_getLogs', [{}]), { kind: 'timeout' });
});

test('timeout fires on a dripping HTTP body after a garbage collection', async () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc');
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    const drip = setInterval(() => res.write(' '), 50);
    res.on('close', () => clearInterval(drip));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const kick = setTimeout(gc, 100);
  let guard;
  try {
    const c = new RpcClient(`http://127.0.0.1:${server.address().port}`, { timeoutMs: 400 });
    const hung = new Promise((_, rej) => (guard = setTimeout(() => rej(new Error('still hanging')), 4_000)));
    await assert.rejects(Promise.race([c.request('eth_getLogs', [{}]), hung]), { kind: 'timeout' });
  } finally {
    clearTimeout(kick);
    clearTimeout(guard);
    server.closeAllConnections();
    server.close();
  }
});

test('request signal cancels a call in flight', async () => {
  const c = new RpcClient('https://rpc.example', { fetch: async () => stalled(), timeoutMs: 60_000 });
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 20);
  await assert.rejects(c.request('eth_getLogs', [{}], { signal: ctl.signal }), { kind: 'aborted' });
  await assert.rejects(c.request('eth_getLogs', [{}], { signal: AbortSignal.abort() }), { kind: 'aborted' });
});
