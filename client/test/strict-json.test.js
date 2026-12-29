// strict-json.test.js - tests for client/js/strict-json.js. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasDuplicateJsonKey, MAX_JSON_DEPTH, parseStrictJson, StrictJsonError } from '../js/strict-json.js';

test('parseStrictJson accepts valid objects, arrays, sibling objects with same keys, and string colons', () => {
  const sample = '{"a":"x:y","b":"\\"a\\":1","nested":{"a":1,"c":[{"a":2},{"a":3}]},"empty":{}}';
  assert.deepEqual(parseStrictJson(sample), JSON.parse(sample));
  assert.equal(hasDuplicateJsonKey(sample), false);
  assert.equal(parseStrictJson('42'), 42);
  assert.equal(parseStrictJson('null'), null);
  assert.deepEqual(parseStrictJson('[1,2,3]'), [1, 2, 3]);
});

test('parseStrictJson and hasDuplicateJsonKey reject flat, nested, and unicode-escaped duplicate keys', () => {
  const cases = [
    '{"a":1,"a":2}',
    '{"outer":{"k":1,"k":2}}',
    '[{"k":1},{"k":1,"k":2}]',
    '{"a":1,"\\u0061":2}',
    '{"a" : 1 , "a" : 2}',
  ];
  for (const text of cases) {
    assert.equal(hasDuplicateJsonKey(text), true, text);
    assert.throws(() => parseStrictJson(text), (e) => e instanceof StrictJsonError && e.code === 'DUPLICATE', text);
  }
});

test('parseStrictJson rejects invalid JSON and non-strings with fixed messages', () => {
  const secret = 'TOP_SECRET_VALUE_12345';
  for (const bad of [null, undefined, 123, '', `{${secret}`, '{"a":1,}']) {
    assert.throws(
      () => parseStrictJson(bad),
      (e) => e instanceof StrictJsonError && e.code === 'SYNTAX' && !e.message.includes(secret),
      String(bad),
    );
  }
});

test('parseStrictJson enforces maxDepth', () => {
  const ok = '['.repeat(MAX_JSON_DEPTH) + ']'.repeat(MAX_JSON_DEPTH);
  assert.ok(Array.isArray(parseStrictJson(ok)));
  const tooDeep = '['.repeat(MAX_JSON_DEPTH + 1) + ']'.repeat(MAX_JSON_DEPTH + 1);
  assert.throws(() => parseStrictJson(tooDeep), (e) => e instanceof StrictJsonError && e.code === 'DEPTH');
  assert.throws(() => hasDuplicateJsonKey(tooDeep), (e) => e instanceof StrictJsonError && e.code === 'DEPTH');
});
