// schema-ext-tx.test.js - docs/schemas/ext-unsigned-tx.schema.json against what popper-ext-tx export --json really prints for
// every action of client/js/ext-tx-export.js, for an --out file and for its refusals. Offline, no build output. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from '../js/json-schema.js';
import { EXTENSION_ACTIONS, EXTENSION_FIELDS } from '../js/ext-tx-export.js';
import { main } from '../../tools/popper-ext-tx.mjs';

const read = (name) => JSON.parse(readFileSync(new URL(`../../docs/schemas/${name}.schema.json`, import.meta.url), 'utf8'));
const schema = JSON.parse(readFileSync(new URL('../../docs/schemas/ext-unsigned-tx.schema.json', import.meta.url), 'utf8'));
const errors = (doc) => validate(schema, doc).errors;
const fits = (doc) => validate(schema, doc).ok;

const addr = (b) => '0x' + b.repeat(20);
const VALUES = {
  token: addr('33'), amount: '5', commitNonce: '0x' + '01'.repeat(32), commitHash: '0x' + '02'.repeat(32), depositWei: '1000',
  committer: addr('44'), to: addr('55'), firstLoss: '7', premium: '3', assets: '9', verifier: addr('66'), claimParams: '0x',
  specHash: '0x' + '03'.repeat(32), uri: 'ipfs://x', minShares: '1', minUnderwritten: '1',
};
const flag = (f) => '--' + f.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
const argsOf = (action) => ['export', action, '--contract', addr('11'), '--chain', '31337', ...EXTENSION_FIELDS[action].flatMap((f) => {
  assert.ok(Object.hasOwn(VALUES, f), `this test has no value for the new field ${f}`);
  return [flag(f), VALUES[f]];
}), '--json'];

async function run(argv, io = {}) {
  const out = [];
  const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: () => {}, ...io });
  assert.equal(out.length, 1);
  return { code, doc: JSON.parse(out[0]) };
}

test('the action list of the schema is the one of the code', () => {
  assert.deepEqual(schema.$defs.action.enum, [...EXTENSION_ACTIONS]);
});

test('the transaction of every action fits, and unsigned-tx.schema.json still refuses it', async () => {
  for (const action of EXTENSION_ACTIONS) {
    const r = await run(argsOf(action));
    assert.equal(r.code, 0, `${action}: ${r.doc.error}`);
    assert.equal(r.doc.action, action);
    assert.deepEqual(errors(r.doc), [], action);
    assert.equal(validate(read('unsigned-tx'), r.doc).ok, false, action);
  }
});

test('the line for an --out file, the saved file and every refusal fit', async () => {
  let saved;
  const written = await run([...argsOf('co.finalize'), '--out', 'tx.json'], { writeNew: (_p, text) => (saved = text) });
  assert.deepEqual([written.code, errors(written.doc), errors(JSON.parse(saved))], [0, [], []]);
  const refusals = [
    [['export', 'hunt.reveal', '--json'], 2],
    [['export', 'nope', '--json'], 2],
    [['export', 'co.finalize', '--private-key', '0x1', '--json'], 2],
    [['export', 'co.finalize', '--contract', addr('00'), '--chain', '1', '--json'], 1],
    [[...argsOf('co.finalize'), '--out', 'tx.json'], 1, { writeNew: () => { throw Object.assign(new Error('x'), { code: 'EEXIST' }); } }],
  ];
  for (const [argv, code, io] of refusals) {
    const r = await run(argv, io);
    assert.deepEqual([r.code, r.doc.ok, errors(r.doc)], [code, false, []], argv.join(' '));
  }
});

test('damaged objects are refused, and a Safe batch is not this shape', async () => {
  const { doc } = await run(argsOf('hunt.pledge'));
  const without = (name) => Object.fromEntries(Object.entries(doc).filter(([k]) => k !== name));
  for (const bad of [
    { ...doc, secret: true }, { ...doc, action: 'revealAndFalsify' }, { ...doc, action: 'createBond' }, { ...doc, extra: 1 },
    { ...doc, chainId: '0' }, { ...doc, value: 1 }, { ...doc, data: '0x' }, { ...doc, to: '0x12' }, { ...doc, warnings: [] },
    without('data'), without('warnings'), { ok: false }, { ok: false, error: 'x', code: 'X' },
    { ok: true, action: 'co.finalize', out: 'f', secret: true },
  ]) assert.equal(fits(bad), false, JSON.stringify(bad).slice(0, 100));
  const safe = await run([...argsOf('co.finalize').slice(0, -1), '--safe']);
  assert.equal(fits(safe.doc), false);
  assert.equal(validate(read('safe-batch'), safe.doc).ok, true);
});
