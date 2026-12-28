// schema-bond-terms.test.js - docs/schemas/bond-terms.schema.json against the validator and against what `popper-bond terms
// --json` really writes. Offline: a scripted JSON-RPC node, no anvil and no build output. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { validate } from '../js/json-schema.js';
import { hashCode } from '../js/registry.js';
import { bondConditions } from '../js/conditions.js';
import { STATE_NAMES } from '../js/metrics.js';
import { CLAIM_KINDS } from '../js/tiers.js';
import { main } from '../../tools/popper-bond.mjs';
import { fakeNode, word, strWord, REG } from './helpers/fake-node.js';

const SCHEMA = JSON.parse(readFileSync(new URL('../../docs/schemas/bond-terms.schema.json', import.meta.url), 'utf8'));
const SOURCE = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const HASH = hashCode('0x60016000').hash; // what the fake node answers for eth_getCode
const tiersFor = (claimKind) => JSON.stringify({ version: 1, registries: [], vaults: [], verifiers: [{ name: 't', source: 't', audited: false, codehash: HASH, claimKind }] });

async function terms({ bond = {}, node = {}, second = null, tiers = tiersFor('canary'), argv = null } = {}) {
  const out = [];
  const nodes = [node, second].filter((n) => n !== null).map((n) => fakeNode({ decimals: word(6), symbol: strWord('mUSD'), bondOverrides: { verifierCodehash: HASH, ...bond }, ...n }));
  let i = 0;
  const rpc = second === null ? ['--rpc', 'https://a.example'] : ['--rpc', 'https://a.example', '--rpc2', 'https://b.example'];
  await main(argv ?? ['terms', '1', '--registry', REG, ...rpc, '--json'], {
    writeOut: (l) => out.push(l),
    writeErr: () => {},
    mkClient: () => nodes[i++],
    readTiers: () => {
      if (tiers === null) throw new Error('unreadable');
      return tiers;
    },
  });
  assert.equal(out.length, 1, 'terms --json writes one line');
  return JSON.parse(out[0]);
}

const passes = (value) => assert.deepEqual(validate(SCHEMA, value).errors, [], JSON.stringify(value));
const refused = (value) => assert.equal(validate(SCHEMA, value).ok, false, JSON.stringify(value));

/** Real output across states, kinds, warnings and one or two endpoints. */
async function realOutputs() {
  return {
    canary: await terms(),
    twoSources: await terms({ second: {} }),
    unknownKind: await terms({ tiers: tiersFor('canary'), bond: { verifierCodehash: '0x' + '11'.repeat(32) } }),
    badClaim: await terms({ bond: { claimParams: '0x12' } }),
    invariant: await terms({ tiers: tiersFor('onChainInvariant') }),
    noTiers: await terms({ tiers: null }),
    codeUnread: await terms({ node: { codeFails: ['0x' + 'dd'.repeat(20)] } }),
    unbonding: await terms({ bond: { state: 2n, unbondReadyAt: 500000n } }),
    falsified: await terms({ bond: { state: 3n, closedAt: 200n } }),
    withdrawn: await terms({ bond: { state: 4n, closedAt: 200n } }),
    laterState: await terms({ bond: { state: 7n } }),
  };
}

test('every real terms --json line passes, and the cases are the ones named', async () => {
  const all = await realOutputs();
  for (const v of Object.values(all)) {
    assert.equal(v.ok, true, JSON.stringify(v));
    passes(v);
  }
  assert.equal(all.canary.kind, 'canary');
  assert.equal(all.canary.rows.length > 0, true);
  assert.equal(all.twoSources.check.sources, 2);
  assert.equal(all.twoSources.check.level, 'ok');
  assert.equal(all.canary.check.level, 'single');
  assert.equal(all.unknownKind.kind, null);
  assert.ok(all.badClaim.conditions.some((c) => c.id === 'claim-undecodable'));
  assert.ok(all.noTiers.warnings.some((w) => w.code === 'NoTiers'));
  assert.ok(all.codeUnread.warnings.some((w) => w.code === 'NotChecked'));
  assert.equal(all.laterState.state, 'UNKNOWN(7)');
});

test('every failure of terms is the error shape, and it passes', async () => {
  const net = ['--registry', REG, '--rpc', 'https://a.example', '--json'];
  const failures = [
    await terms({ bond: { state: 0n } }),
    await terms({ argv: ['terms', 'x', ...net] }),
    await terms({ argv: ['terms', '1', ...net, '--private-key', 'x'] }),
    await terms({ second: { chainIdHex: '0x1' } }),
  ];
  for (const v of failures) {
    assert.equal(v.ok, false);
    passes(v);
  }
});

test('a changed line is rejected', async () => {
  const good = (await realOutputs()).canary;
  for (const key of Object.keys(good)) refused(Object.fromEntries(Object.entries(good).filter(([k]) => k !== key)));
  for (const bad of [
    { ...good, proof: '0x00' },
    { ...good, bondId: 1 },
    { ...good, chainId: 31337 },
    { ...good, command: 'mine' },
    { ...good, state: 'NONE' },
    { ...good, kind: 'other' },
    { ...good, specHash: '0x22' },
    { ...good, claimParams: 'ab' },
    { ...good, rows: [['only a name']] },
    { ...good, check: { ...good.check, level: 'red' } },
    { ...good, check: { ...good.check, extra: 1 } },
    { ...good, conditions: [{ id: 'safe', text: 'x' }] },
    { ...good, conditions: [] },
    { ...good, warnings: [{ code: 'X' }] },
    { ok: false },
    { ok: false, error: 'x', surprise: 1 },
  ]) refused(bad);
});

test('the other subcommands are not covered: their output is rejected', async () => {
  const net = ['--registry', REG, '--rpc', 'https://a.example', '--json'];
  const mine = await terms({ argv: ['mine', '--claimant', '0x' + '01'.repeat(20), ...net] });
  assert.equal(mine.ok, true);
  refused(mine);
});

test('the lists in the schema are the ones in the code', () => {
  const [success] = SCHEMA.oneOf;
  const props = SCHEMA.$defs.terms.properties;
  assert.deepEqual(success, { $ref: '#/$defs/terms' });
  assert.deepEqual(props.kind.anyOf[1].enum, [...CLAIM_KINDS]);
  const states = new RegExp(props.state.pattern, 'u');
  for (const name of STATE_NAMES) assert.equal(states.test(name), name !== 'NONE', name); // terms refuses a bond that does not exist
  const ids = [...SOURCE('client/js/conditions.js').matchAll(/add\('([a-z-]+)'/g)].map((m) => m[1]);
  assert.deepEqual([...SCHEMA.$defs.condition.properties.id.enum].sort(), [...new Set(ids)].sort());
  assert.equal(typeof bondConditions, 'function');
});

test('the schema says what passing means, names the producing files and has no em dash', () => {
  assert.equal(SCHEMA.$id, 'urn:popper:schema:bond-terms');
  assert.ok(SCHEMA.title);
  assert.match(SCHEMA.description, /Passing this schema means the file is well formed, it is NOT verification/);
  assert.match(SCHEMA.description, /preflight, mine and redeem are not covered/);
  assert.match(SCHEMA.description, /no compatibility promise/);
  assert.match(SCHEMA.description, /tools\/popper-bond\.mjs/);
  for (const [, path] of SCHEMA.description.matchAll(/((?:client|tools)\/[A-Za-z0-9_./-]+\.m?js)(?![a-z])/g)) {
    assert.ok(existsSync(new URL(`../../${path}`, import.meta.url)), path);
  }
  assert.ok(!JSON.stringify(SCHEMA).includes('\u2014'));
});
