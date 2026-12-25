// schema-anchor.test.js - docs/schemas/anchor-report.schema.json against what popper-anchor collect --json and verify --json
// really print. Offline: headers made by the fake chain, scripted JSON-RPC answers, no build output. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from '../js/json-schema.js';
import { ANCHOR_FORMAT } from '../js/block-anchor.js';
import { encodeHeader } from '../js/certificate.js';
import { keccak256Hex } from '../js/keccak.js';
import { RpcClient } from '../js/rpc.js';
import { main } from '../../tools/popper-anchor.mjs';
import { makeChain } from './helpers/fake-chain.js';

const schema = JSON.parse(readFileSync(new URL('../../docs/schemas/anchor-report.schema.json', import.meta.url), 'utf8'));
const errors = (doc) => validate(schema, doc).errors;
const fits = (doc) => validate(schema, doc).ok;

const blocks = new Map([[100n, makeChain({}).block]]);
for (let n = 101n; n <= 103n; n++) {
  const b = { ...blocks.get(100n), number: '0x' + n.toString(16), parentHash: blocks.get(n - 1n).hash };
  blocks.set(n, { ...b, hash: keccak256Hex(encodeHeader(b)), transactions: [], size: '0x1' });
}
const node = ({ chainId = '0x1', lie = (b) => b } = {}) => (url) => new RpcClient(url, {
  fetch: async (_u, init) => {
    const answer = ({ id, method, params }) => ({ jsonrpc: '2.0', id, result: method === 'eth_chainId' ? chainId : lie(structuredClone(blocks.get(BigInt(params[0])) ?? null)) });
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)));
  },
});

async function run(argv, io = {}) {
  const out = [];
  const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: () => {}, exists: () => false, writeNewFile: () => {}, ...io });
  assert.equal(out.length, 1);
  return { code, doc: JSON.parse(out[0]) };
}
const COLLECT = ['collect', '--rpc', 'https://a.example.org', '--from-block', '103', '--to-block', '100', '--out', 'a.json', '--json'];

async function anchorFile() {
  let file = null;
  const r = await run(COLLECT, { mkClient: node(), writeNewFile: (_p, text) => (file = text) });
  assert.equal(r.code, 0);
  return { file, report: r.doc };
}
const verify = (file, hash, extra = []) => run(['verify', 'a.json', '--trusted-hash', hash, ...extra, '--json'], { readInput: async () => file });

test('collect and verify fit, with one source and with two', async () => {
  const { file, report } = await anchorFile();
  assert.deepEqual(errors(report), []);
  assert.equal(report.format, ANCHOR_FORMAT);
  assert.equal(schema.$defs.collected.properties.format.const, ANCHOR_FORMAT);
  const two = await run([...COLLECT, '--rpc2', 'https://b.example.net'], { mkClient: node() });
  assert.deepEqual([two.code, two.doc.sources, errors(two.doc)], [0, 2, []]);
  const ok = await verify(file, blocks.get(103n).hash);
  assert.deepEqual([ok.code, ok.doc.anchor.depth, errors(ok.doc)], [0, 3, []]);
});

test('every failure line fits, with a code where the tool names one', async () => {
  const { file } = await anchorFile();
  const cases = [
    ['wrong trusted hash', verify(file, '0x' + '00'.repeat(32)), 1, 'HASH'],
    ['not an anchor', verify('{', blocks.get(103n).hash), 1, undefined],
    ['usage', run(['verify', '--json']), 2, null],
    ['unknown option', run(['verify', '--private-key', 'x', '--json']), 2, null],
    ['existing --out', run(COLLECT, { exists: () => true }), 1, 'FILE'],
    ['missing block', run(COLLECT, { mkClient: node({ lie: () => null }) }), 1, 'BLOCK'],
    ['edited header', run(COLLECT, { mkClient: node({ lie: (b) => ({ ...b, gasUsed: '0x1' }) }) }), 1, 'HEADER'],
    ['chain ids', run([...COLLECT, '--rpc2', 'https://b.example.net'], { mkClient: (u) => node({ chainId: u.includes('b.example') ? '0x2' : '0x1' })(u) }), 1, 'DISAGREEMENT'],
    ['dead node', run(COLLECT, { mkClient: (u) => new RpcClient(u, { fetch: async () => { throw new TypeError('down'); } }) }), 1, null],
  ];
  for (const [name, pending, exit, code] of cases) {
    const r = await pending;
    assert.deepEqual([r.code, r.doc.ok, errors(r.doc)], [exit, false, []], name);
    if (code === null) assert.equal(r.doc.code, undefined, name);
    else if (code !== undefined) assert.equal(r.doc.code, code, name);
    else assert.match(r.doc.code, /^[A-Z_]+$/, name);
  }
});

test('damaged reports are refused, and so is the anchor file itself', async () => {
  const { file, report } = await anchorFile();
  const { doc } = await verify(file, blocks.get(103n).hash);
  for (const bad of [
    { ...doc, extra: 1 }, { ...doc, ok: false }, { ...doc, blockHash: '0xAB' }, { ...doc, anchor: { ...doc.anchor, kind: 'HISTORY_CONTRACT' } },
    { ...doc, anchor: { ...doc.anchor, depth: '3' } }, { ...report, sources: 0 }, { ...report, headers: '4' }, { ...report, to: { number: '1' } },
    { ok: false }, { ok: false, error: 'x', code: 'lower case' }, { ok: true }, JSON.parse(file),
  ]) assert.equal(fits(bad), false, JSON.stringify(bad).slice(0, 100));
});
