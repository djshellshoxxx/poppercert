// rpc-url.test.mjs - no tool prints a part of an RPC URL that can hold an API key, whichever endpoint fails and however it fails.
// The redaction itself is in client/js/rpc.js (client/test/rpc.test.js). Run: node --test tools/rpc-url.test.mjs. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selector } from '../client/js/abi.js';
import { RpcClient } from '../client/js/rpc.js';
import { main as cert } from './popper-cert.mjs';
import { main as claim } from './popper-claim.mjs';
import { main as cli } from './popper-cli.mjs';
import { main as pools } from './popper-pools.mjs';
import { main as tx } from './popper-tx.mjs';
import { main as solvency } from './solvency-witness.mjs';
import { main as keeper } from './popper-keeper.mjs';
import { main as watch } from './watch-bonds.mjs';
import { fakeNode, REG, strWord, word as numberWord } from '../client/test/helpers/fake-node.js';

const RPC = 'https://q7w8e9r0t1y2u3i4o5p6.rpc-one.example/v2/FirstSecretKey1?dkey=FirstQueryKey2';
const RPC2 = 'https://z1x2c3v4b5n6m7a8s9d0.rpc-two.example/v2/OtherSecretKey3?dkey=OtherQueryKey4';
const SECRET = /secretk|querykey|dkey|q7w8|z1x2|rpc-(one|two)|%2f/i;
const ADDRESS = '0x' + '11'.repeat(20);
const HASH = '0x' + '33'.repeat(32);
const word = (n) => n.toString(16).padStart(64, '0');

const reply = (init, body) => {
  const req = JSON.parse(init.body);
  const one = (r) => ({ jsonrpc: '2.0', id: r.id, ...body(r) });
  return new Response(JSON.stringify(Array.isArray(req) ? req.map(one) : one(req)));
};
const good = (_u, init) => reply(init, ({ method }) => ({
  result: { eth_chainId: '0x7a69', eth_getCode: '0x6001', eth_getBlockByNumber: { number: '0x10', timestamp: '0x6553f100', hash: HASH } }[method] ?? '0x' + word(1n),
}));
const hex = (s) => '0x' + Buffer.from(s).toString('hex');
/** Ways in which an endpoint fails while it quotes its own URL. */
const FAULTS = {
  message: (u, init) => reply(init, () => ({ error: { code: -32000, message: `no access to ${u}` } })),
  encoded: (u, init) => reply(init, () => ({ error: { code: -32000, message: `no access to ${encodeURIComponent(u)}` } })),
  data: (u, init) => reply(init, () => ({ error: { code: 3, message: 'execution reverted', data: '0x08c379a0' + word(32n) + word(BigInt(u.length)) + hex(u.padEnd(96, '\0')).slice(2) } })),
  dataText: (u, init) => reply(init, () => ({ error: { code: 3, message: 'execution reverted', data: { url: u } } })),
  result: (u, init) => reply(init, () => ({ result: u })),
  http: (u) => new Response(`<h1>${u}</h1>`, { status: 403, statusText: 'Forbidden' }),
  invalidJson: (u) => new Response(u),
  redirect: (u) => { throw new TypeError('unexpected redirect to ' + u); },
  timeout: (u, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error(u)))),
};
/** Works as usual, but the second endpoint fails only after its chain id was read. */
const late = (fault) => (u, init) => (init.body.includes('eth_chainId') ? good(u, init) : fault(u, init));

const COMMANDS = [
  ['popper-cert export', cert, ['export', '1', '--registry', ADDRESS]],
  ['popper-claim', claim, ['claim', 'canary', '--hash', HASH, '--verifier', ADDRESS]],
  ['popper-cli status', cli, ['status', '1', '--registry', ADDRESS]],
  ['popper-cli sweep', cli, ['claimant', 'sweep', '--registry', ADDRESS, '--vault', ADDRESS]],
  ['popper-cli sweep --force', cli, ['claimant', 'sweep', '--registry', ADDRESS, '--vault', ADDRESS, '--force']],
  ['popper-pools', pools, ['hunt', 'status', '--pool', ADDRESS]],
  ['popper-pools --force', pools, ['hunt', 'status', '--pool', ADDRESS, '--force']],
  ['popper-tx', tx, ['status', HASH, '--registry', ADDRESS, '--chain', '31337']],
  ['solvency-witness', (args, io) => solvency(args, { fetch: io.fetch, stdout: io.writeOut, stderr: io.writeErr }), ['--registry', ADDRESS, '--eth', '--from-block', '0']],
];

test('whichever endpoint fails and however it fails, no tool prints its URL', async () => {
  for (const [name, main, args] of COMMANDS) {
    let marked = 0;
    for (const [kind, fault] of Object.entries(FAULTS)) {
      if (name === 'solvency-witness' && kind === 'timeout') continue; // its 30 seconds are fixed; the text is that of RpcClient, as for the others
      for (const [first, second] of [[fault, null], [fault, good], [good, fault], [good, late(fault)], [fault, fault]]) {
        for (const json of name === 'popper-pools' || name === 'popper-cert export' ? [[]] : [[], ['--json']]) {
          let text = '';
          const add = (s) => void (text += s + '\n');
          const fetch = async (url, init) => (url === RPC ? first : second)(url, init);
          const mkClient = (u) => new RpcClient(u, { fetch, timeoutMs: 15 });
          const code = await main([...args, '--rpc', RPC, ...(second ? ['--rpc2', RPC2] : []), ...json], { writeOut: add, writeRaw: add, writeErr: add, mkClient, fetch, readInput: async () => '{}' });
          assert.notEqual(code, 2, `${name}: ${text}`);
          assert.doesNotMatch(text, SECRET, `${name}, ${kind}`);
          if (text.includes('[URL hidden]')) marked++;
        }
      }
    }
    assert.ok(marked > 5, `${name}: the endpoints were asked and their errors were printed (${marked})`);
  }
});

const KEEPER_READS = Object.fromEntries([['MAX_SKIM_ELAPSED', 7_776_000n], ['MAX_YIELD_BPS_PER_YEAR', 10_000n]].map(([name, v]) => [selector({ name, inputs: [] }), '0x' + word(v)]));

test('a run in which both endpoints work does not name them either: some providers put the key into the host name', async () => {
  const mkClient = (u) => {
    const node = fakeNode({ url: u, decimals: numberWord(6), symbol: strWord('USD'), timestamp: Math.floor(Date.now() / 1000) });
    const { fetch } = node;
    node.fetch = async (url, init) => {
      const lacks = (r) => (r.method === 'eth_getLogs' ? [] : KEEPER_READS[r.params[0]?.data] ?? null); // of the fake node
      const one = async (r) => (lacks(r) ? { jsonrpc: '2.0', id: r.id, result: lacks(r) } : (await fetch(url, { body: JSON.stringify(r) })).json());
      const reqs = JSON.parse(init.body);
      return new Response(JSON.stringify(Array.isArray(reqs) ? await Promise.all(reqs.map(one)) : await one(reqs)));
    };
    return node;
  };
  for (const [name, main, args] of [
    ['popper-cli status', cli, ['status', '1', '--registry', REG]],
    ['popper-keeper', keeper, ['--once', '--registry', REG]],
    ['watch-bonds', watch, ['--once', '--from-block', '0', '--registry', REG]],
  ]) {
    for (const json of [[], ['--json']]) {
      let text = '';
      const add = (s) => void (text += s + '\n');
      const code = await main([...args, '--rpc', RPC, '--rpc2', RPC2, ...json], { writeOut: add, writeErr: add, mkClient });
      assert.equal(code, 0, `${name}: ${text}`);
      assert.ok(text.length > 200, name);
      assert.doesNotMatch(text, SECRET, name);
    }
  }
});
