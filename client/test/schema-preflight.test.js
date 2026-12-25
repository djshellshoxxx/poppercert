// schema-preflight.test.js - the core-read member of docs/schemas/preflight-report.schema.json against what `popper-bond
// preflight --json` really writes. The rest of that schema is exercised in schemas-new.test.js. Offline: a scripted JSON-RPC
// node, no anvil and no build output. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from '../js/json-schema.js';
import { hashCode } from '../js/registry.js';
import { selector } from '../js/abi.js';
import { toChecksumAddress } from '../js/address.js';
import { main, CORE_READS } from '../../tools/popper-bond.mjs';
import { fakeNode, word, strWord, REG, VAULT, VERIFIER } from './helpers/fake-node.js';

const SCHEMA = JSON.parse(readFileSync(new URL('../../docs/schemas/preflight-report.schema.json', import.meta.url), 'utf8'));
const REPORT = SCHEMA.$defs.report;
const passes = (value) => assert.deepEqual(validate(SCHEMA, value).errors, [], JSON.stringify(value));
const refused = (value) => assert.equal(validate(SCHEMA, value).ok, false, JSON.stringify(value));

const sel = (name, ...types) => selector({ type: 'function', name, inputs: types.map((type) => ({ type })) });
const ANSWERS = {
  [sel('balanceOf', 'address')]: 10n ** 30n, [sel('allowance', 'address', 'address')]: 0n, [sel('previewDeposit', 'uint256')]: 1000n,
  [sel('convertToAssets', 'uint256')]: 1000n, [sel('maxDeposit', 'address')]: 10n ** 30n,
};
/** The fake node plus the token and vault reads of a deposit; `opts` are fakeNode's. */
function node(opts = {}) {
  const rpc = fakeNode({ decimals: word(6), symbol: strWord('mUSD'), bondOverrides: { verifierCodehash: hashCode('0x60016000').hash }, ...opts });
  const inner = rpc.fetch;
  rpc.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const out = await Promise.all([].concat(body).map(async (r) => {
      const v = r.method === 'eth_call' ? ANSWERS[r.params[0].data.slice(0, 10)] : undefined;
      return v === undefined ? (await inner(url, { body: JSON.stringify(r) })).json() : { jsonrpc: '2.0', id: r.id, result: word(v) };
    }));
    return new Response(JSON.stringify(Array.isArray(body) ? out : out[0]));
  };
  return rpc;
}

const NET = ['--registry', REG, '--rpc', 'https://a.example', '--from', '0x' + '12'.repeat(20), '--assets', '1000', '--min-shares-out', '990', '--json'];
const CREATE = ['preflight', 'create', ...NET, '--vault', VAULT, '--verifier', VERIFIER, '--claim-params', '0x' + '22'.repeat(32),
  '--spec-hash', '0x' + '33'.repeat(32), '--unbonding-days', '30', '--commit-deposit-wei', '10000000000000000'];
const TOPUP = ['preflight', 'topup', ...NET, '--bond', '1'];

async function report(argv, opts) {
  const out = [];
  const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: () => {}, mkClient: () => node(opts), now: () => 1_700_000_000_000 });
  assert.equal(out.length, 1, 'preflight --json writes one line');
  return { code, json: JSON.parse(out[0]) };
}
const UNREAD = { codeFails: [VERIFIER, toChecksumAddress(VERIFIER)] };

test('coreNotRead is there exactly when a core read has no usable answer, and the real reports pass', async () => {
  for (const argv of [CREATE, TOPUP]) {
    const fine = await report([...argv, '--unsigned']);
    assert.equal(fine.code, 0, JSON.stringify(fine.json));
    assert.equal(Object.hasOwn(fine.json, 'coreNotRead'), false);
    passes(fine.json);

    const plain = await report(argv, UNREAD);
    assert.equal(plain.code, 0);
    assert.equal(plain.json.ok, true);
    assert.ok(plain.json.coreNotRead.includes(CORE_READS.verifierCode));
    passes(plain.json);

    const asked = await report([...argv, '--unsigned'], UNREAD);
    assert.equal(asked.code, 1);
    assert.equal(asked.json.ok, false);
    assert.equal(asked.json.transactions, undefined);
    assert.deepEqual(asked.json.coreNotRead, plain.json.coreNotRead);
    passes(asked.json);
  }
});

test('the schema lists the same core reads as the tool, and refuses anything else in that member', async () => {
  const { json } = await report(CREATE, UNREAD);
  assert.deepEqual(REPORT.properties.coreNotRead.items.enum, Object.values(CORE_READS));
  assert.equal(REPORT.properties.coreNotRead.maxItems, Object.keys(CORE_READS).length);
  assert.ok(!REPORT.required.includes('coreNotRead'));
  passes({ ...json, coreNotRead: Object.values(CORE_READS) });
  for (const bad of [[], ['the weather'], [7], 'the vault code', true, null, {}]) refused({ ...json, coreNotRead: bad });
  refused({ ok: false, error: 'x', coreNotRead: [CORE_READS.vaultCode] }); // the error line has no such member
});

test('the schema says what ok, a missing coreNotRead and force mean', () => {
  assert.match(REPORT.properties.ok.description, /no blocker among the checks that could be made/);
  assert.match(REPORT.properties.ok.description, /not checked.* are not passes/);
  assert.match(REPORT.properties.coreNotRead.description, /Absent when every core read has a usable answer/);
  assert.match(REPORT.properties.forced.description, /never makes up for a core read/);
});
