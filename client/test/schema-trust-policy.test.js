// schema-trust-policy.test.js - docs/schemas/trust-policy.schema.json against the file popper-policy pin really writes, and
// against files that parsePolicyFile refuses. Offline: the scripted fake node. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from '../js/json-schema.js';
import { hashCode } from '../js/registry.js';
import { POLICY_FIELDS } from '../js/trust-gate-read.js';
import { MAX_NOTE_CHARS, parsePolicyFile, POLICY_FILE_FORMAT } from '../js/trust-policy.js';
import { main } from '../../tools/popper-policy.mjs';
import { fakeNode, REG, strWord, word } from './helpers/fake-node.js';

const schema = JSON.parse(readFileSync(new URL('../../docs/schemas/trust-policy.schema.json', import.meta.url), 'utf8'));
const fits = (doc) => validate(schema, doc).ok;
const reads = (doc) => {
  try {
    parsePolicyFile(JSON.stringify(doc));
    return true;
  } catch (e) {
    assert.equal(e.name, 'TrustPolicyError');
    return false;
  }
};

async function pinned() {
  const out = [];
  const node = (url) => fakeNode({ url, decimals: word(6), symbol: strWord('mUSD'), bondOverrides: { verifierCodehash: hashCode('0x60016000').hash } });
  const code = await main(['pin', '--registry', REG, '--bond', '1', '--rpc', 'https://a.example'], { writeOut: (l) => out.push(l), writeErr: () => {}, mkClient: node });
  assert.equal(code, 0);
  return JSON.parse(out.join('\n'));
}

test('the schema has the format, the note limit and the members of the code', () => {
  assert.equal(schema.properties.format.const, POLICY_FILE_FORMAT);
  assert.equal(schema.properties.note.maxLength, MAX_NOTE_CHARS);
  const names = POLICY_FIELDS.map((f) => f.name);
  assert.deepEqual(schema.properties.policy.required, names);
  assert.deepEqual(Object.keys(schema.properties.policy.properties), names);
  for (const { name, type } of POLICY_FIELDS.filter((f) => f.type.startsWith('uint'))) {
    const max = (1n << BigInt(type.slice(4))) - 1n;
    const re = new RegExp(schema.properties.policy.properties[name].pattern);
    assert.deepEqual([re.test(String(max)), re.test(String(max * 10n))], [true, false], name);
  }
});

test('the output of pin fits, and so does a hand-made file without a pin', async () => {
  const doc = await pinned();
  assert.deepEqual(validate(schema, doc).errors, []);
  const byHand = { ...doc, pinnedFrom: null, note: 'our lending desk, 2027' };
  assert.deepEqual([fits(byHand), reads(byHand)], [true, true]);
});

test('files the reader refuses for their shape are refused by the schema too', async () => {
  const doc = await pinned();
  const policy = (over) => ({ ...doc, policy: { ...doc.policy, ...over } });
  const without = (o, k) => Object.fromEntries(Object.entries(o).filter(([n]) => n !== k));
  const cases = [
    { ...doc, format: 'popper-trust-policy/v2' }, { ...doc, extra: 1 }, without(doc, 'note'), without(doc, 'pinnedFrom'), { ...doc, chainId: 31337 }, { ...doc, chainId: '0' }, { ...doc, chainId: '0x1' },
    { ...doc, registry: '0x12' }, { ...doc, note: 7 }, { ...doc, note: 'x'.repeat(MAX_NOTE_CHARS + 1) }, { ...doc, note: 'two\nlines' }, { ...doc, note: '\u202e' }, { ...doc, pinnedFrom: {} },
    { ...doc, pinnedFrom: { ...doc.pinnedFrom, bondId: '0' } }, { ...doc, pinnedFrom: { ...doc.pinnedFrom, x: '1' } }, { ...doc, policy: null }, policy({ x: 1 }), policy({ minPrincipalAssets: 5 }),
    policy({ minPrincipalAssets: '05' }), policy({ minPrincipalAssets: '-1' }), policy({ maxTrancheBps: '100000' }), policy({ requireActive: 'true' }), policy({ expectedClaimHash: '0x' }), policy({ requiredVault: ` ${doc.policy.requiredVault}` }),
    ...POLICY_FIELDS.map((f) => ({ ...doc, policy: without(doc.policy, f.name) })), [], null, 'x',
  ];
  for (const c of cases) assert.deepEqual([fits(c), reads(c)], [false, false], JSON.stringify(c)?.slice(0, 300));
});

test('the note limit counts characters the same way in the schema and in the reader', async () => {
  const doc = await pinned();
  for (const [count, want] of [[MAX_NOTE_CHARS, true], [MAX_NOTE_CHARS + 1, false]]) {
    const c = { ...doc, note: '\u{1F9EA}'.repeat(count) };
    assert.deepEqual([fits(c), reads(c)], [want, want], String(count));
  }
});

test('what only the reader catches: the description says so', async () => {
  const doc = await pinned();
  const loose = [
    { ...doc, policy: { ...doc.policy, maxTrancheBps: '65536' } }, { ...doc, chainId: '99999999999999999999' }, { ...doc, registry: '0x' + '00'.repeat(20) },
    { ...doc, registry: '0x5FbDB2315678afecb367f032d93F642f64180aA3' },
  ];
  for (const c of loose) assert.deepEqual([fits(c), reads(c)], [true, false], JSON.stringify(c).slice(0, 200));
  assert.match(schema.description, /checksums, the exact upper bound of each integer and duplicate JSON keys are only checked by parsePolicyFile/);
});
