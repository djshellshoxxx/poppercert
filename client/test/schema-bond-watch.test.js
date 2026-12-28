// schema-bond-watch.test.js - docs/schemas/bond-watch.schema.json against the validator and against what `popper-bond mine`
// really writes. Offline: a scripted JSON-RPC node, no anvil and no build output. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { validate } from '../js/json-schema.js';
import { BOND_EVENT } from '../js/bond-watch.js';
import { hashCode } from '../js/registry.js';
import { selector } from '../js/abi.js';
import { main } from '../../tools/popper-bond.mjs';
import { fakeNode, word, strWord, REG } from './helpers/fake-node.js';

const SCHEMA = JSON.parse(readFileSync(new URL('../../docs/schemas/bond-watch.schema.json', import.meta.url), 'utf8'));
const CL = '0x' + '01'.repeat(20);
const NOW = 100 + 86400 * 3;
const sel = (name, ...inputs) => selector({ type: 'function', name, inputs: inputs.map((type) => ({ type })) });

function node(chain) {
  const rpc = fakeNode({});
  rpc.fetch = async (url, init) => {
    const inner = fakeNode({
      decimals: word(6), symbol: strWord('mUSD'), latest: chain.latest, failCalls: chain.failCalls,
      bondOverrides: { verifierCodehash: hashCode('0x60016000').hash, ...chain.bond },
    });
    const one = async (r) => {
      const s = r.method === 'eth_call' ? r.params[0].data.slice(0, 10) : null;
      const v = s === sel('shareCredits', 'address', 'address') ? chain.shares : s === sel('ethCredits', 'address') ? chain.eth : null;
      return v === null ? (await inner.fetch(url, { body: JSON.stringify(r) })).json() : { jsonrpc: '2.0', id: r.id, result: word(v) };
    };
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify(Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body)));
  };
  return rpc;
}

async function lines(argv, chain, steps = []) {
  const out = [];
  const stop = new AbortController();
  let i = 0;
  await main(['mine', '--claimant', CL, '--registry', REG, '--rpc', 'https://a.example', '--json', ...argv], {
    writeOut: (l) => out.push(JSON.parse(l)),
    writeErr: () => {},
    mkClient: () => node(chain),
    signal: stop.signal,
    sleep: async () => (i < steps.length ? steps[i++](chain) : stop.abort()),
  });
  return out;
}

const chainOf = () => ({ latest: 5n, bond: {}, shares: 0n, eth: 0n, failCalls: [] });
const step = (bond, over = {}) => (c) => Object.assign(c, { latest: c.latest + 1n, bond }, over);

/** Every line `mine` can write: the list, and each kind of watch line. */
async function realLines() {
  const unbonding = { state: 2n, unbondReadyAt: BigInt(NOW - 5), challengeDeadline: BigInt(NOW + 500) };
  const list = await lines([], Object.assign(chainOf(), { bond: unbonding, shares: 3n }));
  const watch = await lines(['--watch'], chainOf(), [
    step(unbonding, { shares: 3n, eth: 4n }),
    step(unbonding, { failCalls: ['getBond'] }),
    step({ ...unbonding, state: 3n, closedAt: BigInt(NOW) }, { failCalls: [] }),
  ]);
  const usage = await lines(['--interval', '5'], chainOf());
  return [...list, ...watch, ...usage];
}

test('every real line passes, and every kind of line is among them', async () => {
  const all = await realLines();
  for (const l of all) assert.deepEqual(validate(SCHEMA, l).errors, [], JSON.stringify(l));
  assert.deepEqual([...new Set(all.map((l) => l.type ?? (l.ok ? 'list' : 'usage')))].sort(), ['error', 'event', 'list', 'status', 'usage', 'warning']);
  assert.deepEqual([...new Set(all.filter((l) => l.type === 'event').map((l) => l.event))].sort(), Object.values(BOND_EVENT).sort());
});

test('a changed line is rejected', async () => {
  for (const l of await realLines()) {
    for (const bad of [{ ...l, surprise: '1' }, Object.fromEntries(Object.entries(l).slice(1))]) {
      if (l.type === undefined && l.ok === false && !('ok' in bad)) continue;
      assert.equal(validate(SCHEMA, bad).ok, false, JSON.stringify(bad));
    }
  }
  const [list] = await lines([], chainOf());
  assert.equal(validate(SCHEMA, { ...list, bonds: [{ ...list.bonds[0], bondId: 1 }] }).ok, false);
  assert.equal(validate(SCHEMA, { ...list, bonds: [{ ...list.bonds[0], proof: '0x00' }] }).ok, false);
});

test('the schema says what passing means, names the producing files and has no em dash', () => {
  assert.equal(SCHEMA.$id, 'urn:popper:schema:bond-watch');
  assert.match(SCHEMA.description, /Passing this schema means the file is well formed, it is NOT verification/);
  for (const [, path] of SCHEMA.description.matchAll(/((?:client|tools)\/[A-Za-z0-9_./-]+\.m?js)/g)) {
    assert.ok(existsSync(new URL(`../../${path}`, import.meta.url)), path);
  }
  assert.ok(!JSON.stringify(SCHEMA).includes('\u2014'));
});
