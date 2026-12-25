// rpc.test.js - JSON-RPC client against a scripted fake fetch: shape validation, limits, batch fallback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { decode, encode } from '../js/abi.js';
import { bytesToHex, utf8ToBytes } from '../js/bytes.js';
import { describeFailure, isTransientError } from '../js/registry.js';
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

test('only a method that runs contract code can revert: the same error to any other read is a failed read, never an answer of the chain', async () => {
  const errors = [{ code: 3, message: 'execution reverted' }, { code: 3, message: 'upstream busy', data: '0x' }, { code: -32000, message: 'execution reverted: x' }, { code: -32015, message: 'err', data: '0x4e487b71' + '0'.repeat(62) + '11' }];
  for (const error of errors) {
    const answer = (b) => (Array.isArray(b) ? b.map((r) => ({ jsonrpc: '2.0', id: r.id, error })) : { jsonrpc: '2.0', id: b.id, error });
    const single = (b) => (Array.isArray(b) ? { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'no batches' } } : answer(b));
    for (const read of [(c) => c.chainId(), (c) => c.latestBlock(), (c) => c.getCode('0x' + '11'.repeat(20)), (c) => c.request('eth_getTransactionReceipt', ['0x']), (c) => c.request('eth_getProof', [])]) {
      await assert.rejects(read(client(answer)), (e) => e.kind === 'rpc' && isTransientError(e) && describeFailure(e) === error.message, error.message);
    }
    for (const node of [answer, single]) {
      const rs = await client(node).batch(['eth_getCode', 'eth_call', 'eth_getStorageAt'].map((method) => ({ method, params: [] })));
      assert.deepEqual(rs.map((r) => r.error.kind), ['rpc', 'revert', 'rpc'], error.message);
    }
  }
});

test('RPC error text is sanitised and capped', async () => {
  const c = client((b) => ({ jsonrpc: '2.0', id: b.id, error: { code: -1, message: 'x‮<script>' + 'y'.repeat(1000) } }));
  await assert.rejects(c.request('eth_chainId', []), (e) => !e.message.includes('‮') && e.message.length < 300);
});

/* ------------------------------------------------------------------ an endpoint that quotes its own URL (it can hold an API key) */

const LABEL_KEY = 'a1b2c3d4e5f6a7b8c9d0';
/** Endpoints with a key in the path, in the query, in the host name, in a short and in a hyphenated form, and what must never be shown. */
const KEYED = [
  ['https://rpc.example/v2/PathSecretKey123', ['pathsecretkey123', 'secretke']],
  ['https://rpc.example/base/rpc?network=base-sepolia&dkey=QuerySecretKey9', ['querysecretkey9', 'secretke']],
  [`https://${LABEL_KEY}.rpc.example/`, [LABEL_KEY, 'c3d4e5f6']],
  ['https://rpc.example/v1/k3y7', ['k3y7']],
  ['https://rpc.example/1a2b3c4d-5e6f-7a8b-9c0d-112233445566/', ['1a2b3c4d', '5e6f', '112233445566']],
  ['https://rpc.example/v3/caf%C3%A9-geheim77', ['geheim77', 'caf%c3%a9', 'caf\\u{e9}']],
];
/** Every way in which a node, a proxy or a JSON library may write a URL into a text. */
const QUOTED = [
  (u) => u, (u) => `(${u})`, (u) => `"${u}",`, (u) => u.toUpperCase(), (u) => encodeURIComponent(u), (u) => encodeURIComponent(encodeURIComponent(u)),
  (u) => u.replaceAll('/', '\\/'), (u) => u.replaceAll('&', '&amp;'), (u) => u.slice(u.indexOf('://') + 3), (u) => new URL(u).pathname + new URL(u).search,
  (u) => [...u].map((c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join(''),
];
const refuse = (url, error) => new RpcClient(url, { fetch: fakeFetch((b) => ({ jsonrpc: '2.0', id: b.id, error })) });
const errorOf = async (c) => {
  try {
    await c.ethCall('0x' + '11'.repeat(20), '0x');
  } catch (e) {
    return e;
  }
  return assert.fail('the endpoint answered with an error');
};
/** All that a caller can show of an error: its text, its fields, the described form and the decoded revert reason. */
const shown = (e) => [String(e), JSON.stringify(e), describeFailure(e), e.data && Buffer.from(e.data.slice(2), 'hex').toString('utf8'), e.data].join('\n').toLowerCase();
const revertData = (text) => '0x08c379a0' + bytesToHex(encode([{ type: 'string' }], [text])).slice(2);

test('a node error that quotes the RPC URL is shown without it, however it is written', async () => {
  for (const [url, secrets] of KEYED) {
    for (const quoted of QUOTED.map((quote) => quote(url)).filter((q) => q !== '/')) { // a bare "/" is the path of a URL without one
      const text = `denied for ${quoted} by policy`;
      for (const error of [{ code: -32000, message: text }, { code: 3, message: 'execution reverted: ' + text }, { code: 3, message: 'execution reverted', data: revertData(text) }]) {
        const e = await errorOf(refuse(url, error));
        for (const s of secrets) assert.ok(!shown(e).includes(s), `${s} in ${shown(e)}`);
        if (error.data) assert.equal(describeFailure(e), 'Error: "revert data hidden: it repeats the RPC URL"');
        else assert.match(e.message, /denied for \[URL hidden\] by policy$/, text);
        assert.equal(e.kind, error.code === 3 ? 'revert' : 'rpc');
        assert.equal(e.code, error.code);
      }
    }
  }
});

test('the key alone, cut short, broken up or in raw revert data is not shown either', async () => {
  const url = 'https://rpc.example/v2/PathSecretKey123';
  const say = async (message, data) => shown(await errorOf(refuse(url, { code: -32000, message, data })));
  assert.match(await say('invalid key: PathSecretKey123.'), /invalid key: \[url hidden\]/);
  assert.match(await say('no such project PathSecr...'), /no such project \[url hidden\]/);
  assert.match(await say('x'.repeat(300) + ' /v2/PathSecretKey123'), /^rpcerror: x+/);
  for (const text of ['key PathSe\ncretKey123', 'key Path Secret Key 123', 'key PathS\u200becretKey123', 'x'.repeat(190) + ' PathSecretKey123']) {
    assert.doesNotMatch((await say(text)).replace(/[^a-z0-9]/g, ''), /pathse|secretk|etkey123/, text);
  }
  // data that is no Error(string): the bytes and, for a key that is hex, the hex text
  assert.doesNotMatch(await say('execution reverted', bytesToHex(utf8ToBytes('abcd' + url))), /secretkey/);
  const hexKey = 'https://rpc.example/deadbeefcafe0123';
  assert.doesNotMatch(shown(await errorOf(refuse(hexKey, { code: 3, message: 'execution reverted', data: '0xdeadbeefcafe0123' }))), /deadbeef/);
  // data that is a text or an object is not kept at all
  for (const data of [url, encodeURIComponent(url), { url }, [url]]) assert.equal((await errorOf(refuse(url, { code: 3, message: 'execution reverted', data }))).data, null);
});

test('another URL in a node error is hidden too: behind a local proxy or a fork it is the upstream endpoint', async () => {
  for (const upstream of ['https://up.example/v3/UpstreamKey99', 'wss://up.example/UpstreamKey99', encodeURIComponent('https://up.example/v3/UpstreamKey99')]) {
    const e = await errorOf(refuse('http://127.0.0.1:8545', { code: -32603, message: `error sending request for url (${upstream}): timed out` }));
    assert.equal(e.message, 'error sending request for url [URL hidden] timed out');
  }
});

test('a node error that does not quote the URL stays as it is, also when it shares common words with it', async () => {
  for (const text of ['header not found', 'missing trie node 9a1b2c3d4e5f (path 0f)', 'max fee per gas less than block base fee: address 0x00', 'query returned more than 10000 results', 'rate limit of the rpc network reached',
    'chain 8453 is not enabled for this api key', 'execution reverted: v2 vault is paused', 'path /v3/ not found', 'state is pruned / not available', 'gas required exceeds allowance (550000000)']) {
    for (const url of ['https://base-sepolia.g.provider.example/v2/PathSecretKey123', 'https://rpc.example/8453/base/rpc?network=base-sepolia&dkey=QuerySecretKey9', 'http://127.0.0.1:8545', 'https://node/rpc']) {
      assert.equal((await errorOf(refuse(url, { code: -32000, message: text }))).message, text, url);
    }
  }
  const data = revertData('Pausable: paused');
  const e = await errorOf(refuse(KEYED[0][0], { code: 3, message: 'execution reverted', data }));
  assert.equal(e.data, data, 'revert data is not touched');
  assert.equal(decode([{ type: 'string' }], '0x' + e.data.slice(10))[0], 'Pausable: paused');
});

test('names of networks, of parts of a path and of parameters are kept in node errors when the URL holds them too, and a key next to them is not', async () => {
  const key = 'AbCdEfGhIjKlMnOpQrStUvWx';
  const urls = ['https://rpc.example/base_sepolia/KEY', 'https://rpc.example/rpc?network=base-sepolia&access_token=KEY', 'https://rpc.example/ethereum/execution/KEY', 'https://rpc.example/basesepolia/arbitrum-mainnet/KEY', 'https://blockchain1.com/KEY'];
  for (const url of urls.map((u) => u.replace('KEY', key))) {
    for (const text of ['base sepolia is not supported on this plan', 'block range is too large for network base-sepolia', 'ethereum node is syncing', 'arbitrum mainnet: header not found', 'invalid access token', 'blockchain is still syncing']) {
      assert.equal((await errorOf(refuse(url, { code: -32000, message: text }))).message, text, url);
      assert.equal((await errorOf(refuse(url, { code: -32000, message: `${text} (${key})` }))).message, `${text} [URL hidden]`);
    }
    for (const quoted of [url, url.slice(8), new URL(url).pathname + new URL(url).search]) {
      assert.equal((await errorOf(refuse(url, { code: -32000, message: `no access to ${quoted} today` }))).message, 'no access to [URL hidden] today');
    }
  }
  // a key that is glued to such words, and one that is all letters
  for (const secret of ['ethereum-mainnet-zyxwvutsrq', 'mainnetzyxwvutsrq', 'zyxwvutsrqponmlk']) {
    const e = await errorOf(refuse('https://rpc.example/' + secret, { code: -32000, message: 'unknown project ' + secret }));
    assert.equal(e.message, 'unknown project [URL hidden]');
  }
});

test('hiding the URL never changes what an error means: a revert stays a revert', async () => {
  const words = ['execution reverted', 'execution reverted: paused', 'VM Exception while processing transaction: revert'];
  for (const url of ['https://node.example/ethereum/execution', 'https://node.example/executionreverted/VMException', 'https://rpc.example/v2/PathSecretKey123']) {
    for (const text of [...words, ...words.map((w) => `${url}:${w}`), ...words.map((w) => `[${url}]${w}`)]) {
      const e = await errorOf(refuse(url, { code: -32000, message: text }));
      assert.deepEqual([e.kind, isTransientError(e), describeFailure(e)], ['revert', false, 'reverted without reason'], text);
      assert.doesNotMatch(shown(e), /secretkey|node\.example/);
    }
    for (const text of ['header not found', `${url}: header not found`]) assert.equal((await errorOf(refuse(url, { code: -32000, message: text }))).kind, 'rpc');
  }
});

test('no other way to fail quotes the URL: HTTP error body, redirect, invalid JSON, wrong shape, oversize, network error, timeout, batch', async () => {
  const url = 'https://rpc.example/v2/PathSecretKey123?token=QuerySecretKey9';
  const body = `<h1>403</h1> ${url}`;
  const fail = {
    http: () => new Response(body, { status: 403, statusText: 'no ' + url.slice(8) }),
    redirect: () => { throw new TypeError('unexpected redirect to ' + url); },
    json: () => new Response(body),
    shape: () => ({ url }),
    error: (b) => ({ jsonrpc: '2.0', id: b.id, error: url }),
    id: () => ({ jsonrpc: '2.0', id: url, result: url }),
    result: (b) => ({ jsonrpc: '2.0', id: b.id, result: url }),
    size: () => new Response(url.repeat(100)),
    timeout: (_b, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('timeout ' + url)))),
  };
  for (const [name, handler] of Object.entries(fail)) {
    const c = () => new RpcClient(url, { fetch: fakeFetch(handler), timeoutMs: 30, maxResponseBytes: 1000 });
    for (const call of [() => c().ethCall('0x' + '11'.repeat(20), '0x'), () => c().chainId(), () => c().latestBlock()]) {
      await assert.rejects(call(), (e) => e instanceof RpcError && !/secretkey|rpc\.example/i.test(shown(e)), name);
    }
  }
  const batch = new RpcClient(url, { fetch: fakeFetch((b) => [].concat(b).map((r) => ({ jsonrpc: '2.0', id: r.id, error: { code: 1, message: 'bad ' + url } }))) });
  const rs = await batch.ethCallBatch([1, 2].map(() => ({ to: '0x' + '11'.repeat(20), data: '0x' })));
  assert.deepEqual(rs.map((r) => r.error.message), ['bad [URL hidden]', 'bad [URL hidden]']);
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
