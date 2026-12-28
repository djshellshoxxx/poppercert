// schema-deadlines.test.js - docs/schemas/deadlines-export.schema.json against the validator and against what
// buildDeadlinesExport really writes, the optional coverage members included. Offline: no node and no build output.
// Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from '../js/json-schema.js';
import { bondDeadlines, buildDeadlinesExport } from '../js/deadlines.js';
import { STATE } from '../js/metrics.js';
import { REG } from './helpers/fake-node.js';

const SCHEMA = JSON.parse(readFileSync(new URL('../../docs/schemas/deadlines-export.schema.json', import.meta.url), 'utf8'));
const ok = (doc) => validate(SCHEMA, doc).ok;

const bond = {
  state: STATE.ACTIVE, createdAt: 100n, unbondReadyAt: 0n, unbondingPeriod: 1_209_600n, holdUntil: 0n,
  challengeDeadline: 0n, closedAt: 0n, lastSkimAt: 100n,
};
const build = (extra = {}) => JSON.parse(JSON.stringify(buildDeadlinesExport({
  chainId: 31337n, registry: REG, block: { number: 9n, timestamp: 200n }, crossChecked: false,
  rows: bondDeadlines({ bondId: 1n, bond, now: 200n }).rows, ...extra,
})));

test('a file without the coverage members is still valid and has none of them', () => {
  const doc = build();
  assert.ok(ok(doc));
  for (const key of ['covered', 'notChecked', 'noRows']) assert.equal(key in doc, false, key);
});

test('covered, notChecked and noRows: built from ids, and valid', () => {
  const doc = build({ covered: [1n, 3n], notChecked: [2n] });
  assert.deepEqual([doc.covered, doc.noRows], [['1', '3'], ['3']]);
  assert.deepEqual(doc.notChecked, [{ bondId: '2', reason: SCHEMA.properties.notChecked.items.properties.reason.enum[0] }]);
  assert.equal(doc.schema, 'popper-deadlines/v1');
  assert.ok(ok(doc), JSON.stringify(validate(SCHEMA, doc)));
});

test('a commit row does not hide that its bond has no open deadline of its own', () => {
  const row = { scope: 'commit', bondId: '3', key: 'reveal-deadline', label: 'Reveal deadline', at: 300n, note: 'n' };
  assert.deepEqual(build({ rows: [row], covered: [3n], notChecked: [] }).noRows, ['3']);
});

test('hostile or malformed coverage members are refused', () => {
  const doc = build({ covered: [1n], notChecked: [2n] });
  const [entry] = doc.notChecked;
  for (const bad of [
    { covered: ['0'] }, { covered: [1] }, { covered: '1' }, { noRows: ['01'] }, { notChecked: ['2'] },
    { notChecked: [{ bondId: '2' }] }, { notChecked: [{ ...entry, reason: 'anything else' }] },
    { notChecked: [{ ...entry, extra: 1 }] }, { notChecked: [{ ...entry, bondId: 2 }] }, { unread: [] },
  ]) assert.equal(ok({ ...doc, ...bad }), false, JSON.stringify(bad));
});

test('the schema says the new members are optional', () => {
  for (const key of ['covered', 'notChecked', 'noRows']) {
    assert.ok(SCHEMA.properties[key], key);
    assert.equal(SCHEMA.required.includes(key), false, key);
  }
});
