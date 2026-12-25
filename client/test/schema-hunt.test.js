// schema-hunt.test.js - docs/schemas/hunt-list and hunt-inspect against what popper-hunt really writes (scripted fake node).
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from '../js/json-schema.js';
import { main } from '../../tools/popper-hunt.mjs';
import { EFFECT_EVENTS } from '../js/tx-status.js';
import { encode, selector, topic0 } from '../js/abi.js';
import { bytesToHex } from '../js/bytes.js';
import { hashCode } from '../js/registry.js';
import { fakeNode, REG, strWord, word } from './helpers/fake-node.js';

const load = (name) => JSON.parse(readFileSync(new URL(`../../docs/schemas/${name}.schema.json`, import.meta.url), 'utf8'));
const LIST = load('hunt-list');
const INSPECT = load('hunt-inspect');
const valid = (schema, value, label) => assert.deepEqual(validate(schema, value).errors, [], label);
const invalid = (schema, value, label) => assert.equal(validate(schema, value).ok, false, label);

const FALSIFIED = selector({ name: 'isFalsified', inputs: [{ type: 'bytes' }, { type: 'bytes' }] });
const CODE_HASH = hashCode('0x60016000').hash;
const PARAMS = bytesToHex(encode(['address', 'bytes32', 'bytes', 'uint8', 'uint256'].map((type) => ({ type })), ['0x' + 'bb'.repeat(20), CODE_HASH, '0x01e1d114', 3n, 5n]));
const TIERS = JSON.stringify({
  version: 1,
  registries: [],
  vaults: [],
  verifiers: [{ name: 'Fake invariant', codehash: CODE_HASH, source: 'test', audited: false, tier: 'a tier', claimKind: 'onChainInvariant' }],
});

/** The shared fake node, plus one BondMetadata log for bond 1 and isFalsified answering false. */
function node({ logs = true, failCalls = [] } = {}) {
  const client = fakeNode({ failCalls, decimals: word(6), symbol: strWord('mUSD'), consts: { bondCount: 2 }, bondOverridesById: { 1: { verifierCodehash: CODE_HASH, claimParams: PARAMS }, 2: { state: 3n, closedAt: 200n } } });
  const inner = client.fetch;
  client.fetch = async (url, init) => {
    const req = JSON.parse(init.body);
    if (!Array.isArray(req)) {
      const reply = (result) => new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
      if (req.method === 'eth_getLogs') {
        const data = bytesToHex(encode([{ type: 'bytes' }, { type: 'string' }], [PARAMS, 'ipfs://claim']));
        const log = { address: REG, topics: [topic0(EFFECT_EVENTS.BondMetadata), word(1)], data, blockNumber: req.params[0].fromBlock, logIndex: '0x0' };
        return reply(logs ? [log] : []);
      }
      if (req.method === 'eth_call' && req.params[0].data.startsWith(FALSIFIED)) return reply(word(0));
    }
    return inner(url, init);
  };
  return client;
}

async function run(argv, opts) {
  const out = [];
  const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: () => {}, mkClient: () => node(opts), readTiers: () => TIERS, now: () => BigInt(100 + 86400 * 3) });
  return { code, json: JSON.parse(out.join('\n')) };
}
const NET = ['--registry', REG, '--rpc', 'https://rpc-one.example', '--json'];

test('both schemas describe a bond the same way and only use what the validator supports', () => {
  assert.deepEqual(INSPECT.$defs.bond, LIST.$defs.bond);
  for (const s of [LIST, INSPECT]) {
    validate(s, {});
    assert.match(s.description, /Passing this schema means the file is well formed, it is NOT verification/);
    assert.ok(!JSON.stringify(s).includes('\u2014'));
  }
});

test('hunt-list: a filtered list with claimant and vault in every row', async () => {
  const r = await run(['list', ...NET, '--include-closed', '--claimant', '0x' + '01'.repeat(20)]);
  assert.equal(r.code, 0);
  assert.equal(r.json.bonds.length, 2);
  valid(LIST, r.json, 'list');
  for (const member of ['claimant', 'vault']) {
    const bond = { ...r.json.bonds[0] };
    delete bond[member];
    invalid(LIST, { ...r.json, bonds: [bond] }, `a row without ${member}`);
  }
});

test('hunt-list: a bond that is not checked, in a closed record', async () => {
  const r = await run(['list', ...NET, '--include-closed'], { failCalls: ['slashableAssets'] });
  assert.equal(r.code, 0);
  assert.deepEqual([r.json.bonds.length, r.json.notChecked.map((g) => [g.bondId, g.registry.state])], [0, [['1', 'ACTIVE'], ['2', 'FALSIFIED']]]);
  valid(LIST, r.json, 'not checked');
  const [gap] = r.json.notChecked;
  const wrong = { 'an amount': { ...gap, slashableAssets: '5' }, 'another reason': { ...gap, reason: 'fine' }, 'an open registry part': { ...gap, registry: { ...gap.registry, shares: '5' } } };
  for (const [label, g] of Object.entries(wrong)) invalid(LIST, { ...r.json, notChecked: [g] }, label);
  invalid(LIST, { ...r.json, notChecked: [] }, 'left out when it is empty');
});

test('hunt-inspect: with no metadata read, found, not found, and the error line', async () => {
  const plain = await run(['inspect', '1', ...NET]);
  const found = await run(['inspect', '1', ...NET, '--metadata', '--from-block', '2']);
  const missing = await run(['inspect', '1', ...NET, '--metadata', '--from-block', '2'], { logs: false });
  const closed = await run(['inspect', '2', ...NET]);
  assert.equal(plain.json.metadata, null);
  assert.equal(plain.json.predicate, 'holds');
  assert.match(plain.json.predicateReason, /isFalsified answered false/);
  assert.equal(closed.json.predicateReason, null);
  assert.equal(found.json.metadata.status, 'found');
  assert.equal(missing.json.metadata.status, 'not_found');
  for (const [label, r] of Object.entries({ plain, found, missing, closed })) {
    assert.equal(r.code, 0, label);
    valid(INSPECT, r.json, label);
  }
  const error = await run(['inspect', '1', ...NET, '--chain', '1']);
  assert.equal(error.code, 1);
  valid(INSPECT, error.json, 'error line');

  invalid(INSPECT, { ...plain.json, surprise: '1' }, 'extra member');
  invalid(INSPECT, { ...plain.json, claim: { ...plain.json.claim, specHash: '0x12' } }, 'a short specHash');
  invalid(INSPECT, { ...found.json, metadata: { ...found.json.metadata, status: 'none' } }, '"none" is not a status');
  invalid(INSPECT, { ...plain.json, predicateReason: 7 }, 'a reason that is no text');
  const { predicateReason, ...unexplained } = plain.json;
  invalid(INSPECT, unexplained, 'without predicateReason');
  const { metadata, ...without } = plain.json;
  invalid(INSPECT, without, 'without metadata');
});
