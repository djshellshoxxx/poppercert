// json-schema.test.js - every keyword of the supported subset, everything that must throw, and hostile values.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validate, SchemaError, MAX_ERRORS, MAX_SCHEMA_DEPTH } from '../js/json-schema.js';

const ok = (schema, value) => assert.deepEqual(validate(schema, value), { ok: true, errors: [] }, JSON.stringify(schema));
const fails = (schema, value, keyword, path = '') => {
  const r = validate(schema, value);
  assert.equal(r.ok, false, JSON.stringify(schema));
  assert.ok(r.errors.some((e) => e.keyword === keyword && e.path === path), `${keyword} at "${path}": ${JSON.stringify(r.errors)}`);
  return r;
};
const throws = (schema, re = /./) => assert.throws(() => validate(schema, null), (e) => e instanceof SchemaError && re.test(e.message));

test('type, including integer and lists of types', () => {
  for (const [type, good, wrong] of [
    ['object', {}, []], ['array', [], {}], ['string', '', 0], ['number', 1.5, '1'], ['integer', 2, 2.5], ['boolean', false, 0], ['null', null, 0],
  ]) {
    ok({ type }, good);
    fails({ type }, wrong, 'type');
  }
  ok({ type: ['string', 'null'] }, null);
  fails({ type: ['string', 'null'] }, 1, 'type');
});

test('values JSON cannot hold are never accepted', () => {
  for (const v of [undefined, 1n, NaN, Infinity, () => 1, Symbol('x'), new Uint8Array(1), new Map(), new Date()]) fails({}, v, 'type');
  fails({ items: {} }, new Array(1), 'type', '/0'); // a hole
});

test('const and enum compare deeply', () => {
  ok({ const: { a: [1, null] } }, { a: [1, null] });
  fails({ const: { a: [1, null] } }, { a: [1, null], b: 1 }, 'const');
  fails({ const: 'x' }, 'y', 'const');
  ok({ enum: [1, 'two', [3]] }, [3]);
  fails({ enum: [1, 'two', [3]] }, [4], 'enum');
  fails({ const: {} }, [], 'const');
});

test('pattern, minLength, maxLength (code points)', () => {
  ok({ pattern: '^a+$' }, 'aaa');
  fails({ pattern: '^a+$' }, 'aaab', 'pattern');
  ok({ pattern: '^a+$' }, 5); // string keywords ignore other types
  fails({ pattern: '^a$' }, 'a\n', 'pattern');
  ok({ minLength: 2, maxLength: 2 }, '\u{1F600}\u{1F600}');
  fails({ minLength: 2 }, '\u{1F600}', 'minLength');
  fails({ maxLength: 1 }, 'ab', 'maxLength');
  // an over-long string is not handed to the pattern
  assert.deepEqual(validate({ maxLength: 4, pattern: '^z$' }, 'a'.repeat(1_000_000)).errors.map((e) => e.keyword), ['maxLength']);
});

test('items, minItems, maxItems', () => {
  ok({ items: { type: 'string' }, minItems: 1, maxItems: 2 }, ['a', 'b']);
  fails({ items: { type: 'string' } }, ['a', 1], 'type', '/1');
  fails({ minItems: 1 }, [], 'minItems');
  fails({ maxItems: 1 }, [1, 2], 'maxItems');
});

test('properties, required, additionalProperties (boolean and schema)', () => {
  const s = { type: 'object', required: ['a'], properties: { a: { type: 'string' } }, additionalProperties: false };
  ok(s, { a: 'x' });
  fails(s, {}, 'required');
  fails(s, { a: 1 }, 'type', '/a');
  fails(s, { a: 'x', b: 1 }, 'additionalProperties');
  ok({ properties: { a: {} } }, { b: 1 });
  ok({ additionalProperties: true }, { b: 1 });
  ok({ additionalProperties: { type: 'integer' } }, { x: 1 });
  fails({ additionalProperties: { type: 'integer' } }, { x: 'no' }, 'type', '/*');
  fails({ properties: { 'a/b~c': { type: 'null' } } }, { 'a/b~c': 1 }, 'type', '/a~1b~0c');
});

test('oneOf and anyOf, with the errors of the closest shape', () => {
  const s = { oneOf: [{ type: 'string' }, { type: 'object', required: ['n'], properties: { n: { type: 'integer' } } }] };
  ok(s, 'x');
  ok(s, { n: 1 });
  const r = fails(s, { n: 'x' }, 'oneOf');
  assert.ok(r.errors.some((e) => e.path === '/n'));
  fails({ oneOf: [{ type: 'number' }, { type: 'integer' }] }, 1, 'oneOf');
  ok({ anyOf: [{ type: 'number' }, { type: 'integer' }] }, 1);
  fails({ anyOf: [{ type: 'number' }, { type: 'null' }] }, 'x', 'anyOf');
});

test('$ref into $defs, next to sibling keywords', () => {
  const s = { $defs: { word: { type: 'string', pattern: '^[a-z]+$' } }, items: { $ref: '#/$defs/word', maxLength: 2 } };
  ok(s, ['ab']);
  fails(s, ['A'], 'pattern', '/0');
  fails(s, ['abc'], 'maxLength', '/0');
});

test('annotations constrain nothing', () => {
  ok({ $schema: 'x', $id: 'urn:x', title: 't', description: 'd', $comment: 'c', examples: [1], $defs: {} }, { anything: 1 });
});

test('anything outside the subset throws, even in a branch the value never reaches', () => {
  for (const k of ['minimum', 'maximum', 'format', 'patternProperties', 'allOf', 'not', 'if', 'uniqueItems', 'contains', 'prefixItems', 'dependentRequired', 'unevaluatedProperties', '$anchor', '$dynamicRef', 'definitions', 'nullable', 'toString', 'constructor']) {
    throws({ [k]: 1 }, /unsupported keyword/);
    throws({ properties: { never: { [k]: 1 } } }, /unsupported keyword/);
    throws({ $defs: { unused: { [k]: 1 } } }, /unsupported keyword/);
    throws({ anyOf: [{}, { [k]: 1 }] }, /unsupported keyword/);
  }
  throws(JSON.parse('{"__proto__": {}}'), /unsupported keyword/);
});

test('malformed keyword values throw', () => {
  for (const s of [
    null, [], true, 'x', { type: 'float' }, { type: [] }, { enum: [] }, { enum: 'a' }, { const: 1n }, { pattern: 'abc' }, { pattern: '^(' + '$' }, { pattern: 1 },
    { minLength: -1 }, { maxItems: 1.5 }, { required: 'a' }, { required: ['a', 'a'] }, { items: true }, { items: [{}] }, { properties: [] },
    { additionalProperties: 1 }, { oneOf: [] }, { anyOf: {} }, { $defs: [] }, { items: { $id: 'urn:inner' } },
  ]) throws(s);
});

test('a pattern that only looks anchored throws', () => {
  for (const pattern of ['^a|b$', '^(a)|(b)$', '^a\\$', '^a\\\\\\$', '^[)]|b$', '^\\(|b$']) throws({ pattern }, /anchored/);
  for (const pattern of ['^(a|b)$', '^(?:a|(?:b|c))$', '^[|]$', '^a\\|b$', '^a\\\\$', '^[\\]|]$']) validate({ pattern }, 'a');
});

test('remote, unknown and cyclic references throw', () => {
  for (const $ref of ['https://example.com/s.json', 'other.json#/$defs/a', '#', '#/properties/a', '#/$defs/a/b', '#/$defs/missing', 7]) {
    throws({ $defs: { a: {} }, $ref });
  }
  throws({ $defs: { a: {} }, $ref: '#/$defs/constructor' }, /does not exist/);
  throws({ $defs: { a: { $ref: '#/$defs/a' } } }, /cycle/);
  throws({ $defs: { a: { items: { $ref: '#/$defs/b' } }, b: { properties: { x: { $ref: '#/$defs/a' } } } } }, /cycle/);
  const self = {};
  self.items = self;
  throws(self, /cycle/);
  const loop = [];
  loop.push(loop);
  throws({ const: loop }, /deep/);
});

test('depth limit, directly and through a chain of references', () => {
  const nest = (n) => (n === 0 ? {} : { items: nest(n - 1) });
  ok(nest(MAX_SCHEMA_DEPTH), []);
  throws(nest(MAX_SCHEMA_DEPTH + 1), /deeper/);
  const $defs = {};
  for (let i = 0; i < 100; i++) $defs['d' + i] = i === 99 ? {} : { $ref: '#/$defs/d' + (i + 1) };
  throws({ $defs, $ref: '#/$defs/d0' }, /deeper/);
  // the same chain met first from its far end is still measured in full
  const back = {};
  for (let i = 99; i >= 0; i--) back['d' + i] = i === 99 ? {} : { $ref: '#/$defs/d' + (i + 1) };
  throws({ $defs: back }, /deeper/);
});

test('hostile values: deep nesting, huge arrays, prototype keys', () => {
  let deep = [];
  for (let i = 0; i < 200_000; i++) deep = [deep];
  fails({ items: { items: { type: 'string' } } }, deep, 'type', '/0/0');
  ok({ type: 'array' }, deep);

  const r = validate({ items: { type: 'string' } }, new Array(500_000).fill(1));
  assert.equal(r.errors.length, MAX_ERRORS);

  const closed = { type: 'object', properties: { a: {} }, additionalProperties: false };
  for (const text of ['{"__proto__": 1}', '{"constructor": 1}', '{"toString": 1}', '{"hasOwnProperty": 1}']) fails(closed, JSON.parse(text), 'additionalProperties');
  fails({ required: ['constructor'] }, {}, 'required');
  fails({ required: ['__proto__'] }, {}, 'required');
  ok({ required: ['__proto__'] }, JSON.parse('{"__proto__": 1}'));
  fails({ additionalProperties: { type: 'string' } }, JSON.parse('{"__proto__": 1}'), 'type', '/*');
  assert.equal(Object.prototype.polluted, undefined);
});

test('errors are in a fixed order and never carry anything from the value', () => {
  const s = { properties: { b: { pattern: '^x$' }, a: { type: 'integer' } }, required: ['z'], additionalProperties: false };
  const secret = '0x' + 'ab'.repeat(32);
  const r1 = validate(s, { b: secret, [secret]: secret, a: secret });
  const r2 = validate(s, { a: secret, b: secret, [secret]: secret });
  assert.deepEqual(r1, r2);
  assert.deepEqual(r1.errors.map((e) => e.keyword), ['required', 'additionalProperties', 'type', 'pattern']);
  assert.ok(!JSON.stringify(r1).includes('abab'));
});

test('a schema that fans out stops with an error, not a hang', () => {
  const $defs = { d20: { type: 'string' } };
  for (let i = 19; i >= 0; i--) $defs['d' + i] = { oneOf: [{ $ref: '#/$defs/d' + (i + 1) }, { $ref: '#/$defs/d' + (i + 1) }, { $ref: '#/$defs/d' + (i + 1) }] };
  assert.throws(() => validate({ $defs, $ref: '#/$defs/d0' }, 1), (e) => e instanceof SchemaError && /steps/.test(e.message));
});
