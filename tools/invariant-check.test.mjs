// invariant-check.test.mjs - checkInvariant against the scripted fake node.
// Run: node --test tools/invariant-check.test.mjs
// Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkInvariant } from './lib/invariant-check.mjs';
import { RegistryReader, hashCode } from '../client/js/registry.js';
import { Sources, SourceDisagreement } from '../client/js/sources.js';
import { claimKindForCodehash, EMPTY_TIERS } from '../client/js/tiers.js';
import { fakeNode, REG, VERIFIER, EMPTY, word } from '../client/test/helpers/fake-node.js';
import { selector, encode } from '../client/js/abi.js';
import { bytesToHex } from '../client/js/bytes.js';

const SEL = selector({ name: 'isFalsified', inputs: [{ type: 'bytes' }, { type: 'bytes' }] });
const CODE_HASH = hashCode('0x60016000').hash; // what the fake node serves for every contract but the registry
const TARGET = '0x' + 'bb'.repeat(20);
const params = (target = TARGET, hash = CODE_HASH) => bytesToHex(encode(
  ['address', 'bytes32', 'bytes', 'uint8', 'uint256'].map((type) => ({ type })), [target, hash, '0x01e1d114', 3n, 5n],
));
const BOND = Object.freeze({ state: 1n, verifier: VERIFIER, verifierCodehash: CODE_HASH, claimParams: params() });
const TIERS = { verifiers: [{ codehash: CODE_HASH, claimKind: 'onChainInvariant' }], registries: [], vaults: [] };

/** fake node that answers isFalsified with `predicate` ('true' | 'false' | 'revert' | 'error' | 'junk'). */
function client(predicate = 'false', opts = {}, log = []) {
  const c = fakeNode(opts);
  const inner = c.fetch;
  c.fetch = async (url, init) => {
    const req = JSON.parse(init.body);
    log.push(...[req].flat());
    if (!Array.isArray(req) && req.method === 'eth_call' && req.params[0].data.startsWith(SEL)) {
      const body = predicate === 'revert' || predicate === 'error'
        ? { error: { code: predicate === 'revert' ? 3 : -32000, message: predicate === 'revert' ? 'execution reverted' : 'rate limited' } }
        : { result: word(predicate === 'junk' ? 7 : predicate === 'true' ? 1 : 0) };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, ...body }));
    }
    return inner(url, init);
  };
  return c;
}
const reader = (...a) => new RegistryReader(client(...a), REG);
const asked = (log) => log.filter((r) => r.method === 'eth_call' && r.params[0].data.startsWith(SEL));
const check = (r, bond = BOND, tiers = TIERS) => checkInvariant(r, REG, bond, { tiers });

test('violated, holds and not_checked, from one call with an empty proof', async () => {
  for (const [predicate, state] of Object.entries({ true: 'violated', false: 'holds', revert: 'not_checked', error: 'not_checked', junk: 'not_checked' })) {
    const log = [];
    const r = await check(reader(predicate, {}, log));
    assert.equal(r.state, state, predicate);
    assert.ok(r.reason.length > 0);
    assert.doesNotMatch(r.reason, /succeed|will (?:pass|work)/i);
    assert.equal(asked(log).length, 1);
  }
});

test('isFalsified is not asked unless every guard passes', async () => {
  const cases = [
    ['closed bond', { ...BOND, state: 3n }, {}, TIERS],
    ['other claim kind', BOND, {}, { ...TIERS, verifiers: [{ codehash: CODE_HASH, claimKind: 'canary' }] }],
    ['unlisted verifier, built-in list only', BOND, {}, undefined],
    ['verifier code changed', { ...BOND, verifier: EMPTY }, {}, TIERS],
    ['verifier code unreadable', BOND, { codeFails: [VERIFIER] }, TIERS],
    ['validateClaim false', BOND, { validate: 'false' }, TIERS],
    ['validateClaim reverts', BOND, { validate: 'revert' }, TIERS],
    ['claim does not decode', { ...BOND, claimParams: '0x' + 'ab'.repeat(32) }, {}, TIERS],
    ['target codehash differs', { ...BOND, claimParams: params(TARGET, '0x' + '12'.repeat(32)) }, {}, TIERS],
    ['target code unreadable', BOND, { codeFails: [TARGET] }, TIERS],
  ];
  for (const [name, bond, opts, tiers] of cases) {
    const log = [];
    const r = await checkInvariant(reader('true', opts, log), REG, bond, tiers ? { tiers } : undefined);
    assert.equal(r.state, 'not_checked', name);
    assert.equal(asked(log).length, 0, name);
  }
  assert.equal((await checkInvariant(reader('true'), VERIFIER, BOND, { tiers: TIERS })).state, 'not_checked', 'another registry');
});

test('two endpoints: agreement is used, a disagreement throws, one unreadable answer is not_checked', async () => {
  const two = async (a, b) => {
    const s = new Sources([new RegistryReader(a, REG), new RegistryReader(Object.assign(b, { url: 'https://other.example' }), REG)]);
    await s.connect();
    assert.equal(s.active.length, 2);
    return s;
  };
  assert.equal((await check(await two(client('true'), client('true')))).state, 'violated');
  await assert.rejects(async () => check(await two(client('true'), client('false'))), SourceDisagreement);
  await assert.rejects(async () => check(await two(client('false'), client('false', { validate: 'false' }))), SourceDisagreement);
  assert.equal((await check(await two(client('true'), client('error')))).state, 'not_checked');
  // code that differs between the endpoints: the verifier's, then the target's
  const otherCode = (address) => {
    const c = client('true');
    const inner = c.fetch;
    c.fetch = async (url, init) => {
      const q = JSON.parse(init.body);
      return q.method === 'eth_getCode' && q.params[0] === address.toLowerCase()
        ? new Response(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: '0x6001' })) : inner(url, init);
    };
    return c;
  };
  for (const [address, what] of [[VERIFIER, /different verifier code/], [TARGET, /different target code/]]) {
    const s = new Sources([new RegistryReader(client('true'), REG), new RegistryReader(otherCode(address), REG)]);
    await assert.rejects(() => check(s), (e) => e instanceof SourceDisagreement && what.test(e.message));
  }
});

test('a red session is refused before anything is asked', async () => {
  const log = [];
  const s = new Sources([reader('true', {}, log)]);
  await s.connect();
  s._red('BOND_DISAGREE', 'the endpoints disagree about bond #1');
  const before = log.length;
  await assert.rejects(() => check(s), (e) => e instanceof SourceDisagreement && /bond #1/.test(e.message));
  assert.equal(log.length, before);
});

test('holds never hides that a failing target call also answers false', async () => {
  const r = await check(reader('false'));
  assert.equal(r.state, 'holds');
  assert.match(r.reason, /or the call to the target failed/);
});

test('the built-in trust list names the shipped OnChainInvariant verifier, so three arguments are enough for it', async () => {
  const { PHASE1_BY_CODEHASH } = await import('../client/js/phase1.js');
  const shipped = Object.keys(PHASE1_BY_CODEHASH).filter((h) => claimKindForCodehash(EMPTY_TIERS, h) === 'onChainInvariant');
  assert.equal(shipped.length, 1);
});
