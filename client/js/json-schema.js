// json-schema.js - a validator for a deliberately small subset of JSON Schema, used by docs/schemas. Pure, no I/O.
//
// Subset: type, const, enum, pattern, minLength, maxLength, minItems, maxItems, items, properties, required,
// additionalProperties (boolean or schema), oneOf, anyOf and $ref to "#/$defs/<name>" of the same document.
// $schema, $id, title, description, $defs, examples and $comment are accepted and constrain nothing.
//
// Fail closed: the whole schema is checked before any value is looked at, and anything outside the subset THROWS
// (unknown keyword, remote or other reference, reference cycle, too deep, unanchored pattern), so a schema can never
// claim more than is checked here. Unlike full JSON Schema, a pattern must start with ^ and end with $.
//
// Error messages and paths never contain anything taken from the value (backups hold secrets): paths are made of
// property names written in the schema and array indices, with "*" for a member matched by additionalProperties.
//
// It sees parsed values only, so it cannot notice duplicate JSON keys; parse strictly first. Passing a schema means
// "well formed", never "verified". In no audit wave: needs an owner decision before real use. Licence: MIT.

export const MAX_SCHEMA_DEPTH = 64;
export const MAX_ERRORS = 100;
/** Upper bound on (schema, value) pairs looked at in one call: stops a schema that fans out without end. */
export const MAX_STEPS = 10_000_000;

export class SchemaError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SchemaError';
  }
}

const bad = (message) => {
  throw new SchemaError(message);
};

const TYPES = ['array', 'boolean', 'integer', 'null', 'number', 'object', 'string'];
const ANNOTATIONS = new Set(['$comment', '$defs', '$id', '$schema', 'description', 'examples', 'title']);
const COUNTS = ['maxItems', 'maxLength', 'minItems', 'minLength'];
const CONSTRAINTS = new Set(['$ref', 'additionalProperties', 'anyOf', 'const', 'enum', 'items', 'oneOf', 'pattern', 'properties', 'required', 'type', ...COUNTS]);
const REF = /^#\/\$defs\/([A-Za-z0-9_.-]+)$/;

const isPlainObject = (v) => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/** The JSON type of a value, or null for anything JSON.parse cannot produce. */
function jsonType(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'string' || typeof v === 'boolean') return typeof v;
  if (typeof v === 'number') return Number.isFinite(v) ? 'number' : null;
  return isPlainObject(v) ? 'object' : null;
}

/* ------------------------------------------------------------------ checking the schema itself */

/**
 * Whether the ^ and $ of a pattern (already known to compile) bind the whole of it: no "|" outside a group or class, and
 * the last "$" not escaped. "^a|b$" starts and ends right but would let "zzzb" through.
 */
function anchored(pattern) {
  if (!pattern.startsWith('^') || !pattern.endsWith('$')) return false;
  let groups = 0;
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') {
      if (i === pattern.length - 2) return false;
      i++;
    } else if (inClass) inClass = c !== ']';
    else if (c === '[') inClass = true;
    else if (c === '(') groups++;
    else if (c === ')') groups--;
    else if (c === '|' && groups === 0) return false;
  }
  return true;
}

function checkLiteral(v, depth) {
  if (depth > MAX_SCHEMA_DEPTH) bad('const or enum value is too deep (or cyclic)');
  const type = jsonType(v);
  if (type === null) bad('const or enum value is not JSON');
  if (type === 'array' || type === 'object') for (const x of Object.values(v)) checkLiteral(x, depth + 1);
}

/** Check every subschema once and compile every pattern once. @returns {Map<string, RegExp>} */
function compile(root) {
  const patterns = new Map();
  const heights = new Map(); // finished subschema -> levels below it
  const open = new Set(); // subschemas on the current path: meeting one again is a cycle

  const walk = (node, depth) => {
    if (!isPlainObject(node)) bad('a schema must be an object');
    if (open.has(node)) bad('reference cycle in the schema');
    if (depth > MAX_SCHEMA_DEPTH) bad(`schema is deeper than ${MAX_SCHEMA_DEPTH} levels`);
    const known = heights.get(node);
    if (known !== undefined) {
      if (depth + known > MAX_SCHEMA_DEPTH) bad(`schema is deeper than ${MAX_SCHEMA_DEPTH} levels`);
      return known;
    }
    open.add(node);
    let height = 0;
    const child = (sub) => {
      height = Math.max(height, 1 + walk(sub, depth + 1));
    };
    for (const key of Object.keys(node)) {
      if (!ANNOTATIONS.has(key) && !CONSTRAINTS.has(key)) bad(`unsupported keyword "${key.slice(0, 40)}"`);
      const v = node[key];
      if ((key === '$id' || key === '$schema') && node !== root) bad(`${key} is only allowed at the top of the document`);
      if (COUNTS.includes(key) && !(Number.isSafeInteger(v) && v >= 0)) bad(`${key} must be a non-negative integer`);
      switch (key) {
        case 'type': {
          const list = Array.isArray(v) ? v : [v];
          if (list.length === 0 || !list.every((t) => TYPES.includes(t))) bad('type must name JSON types');
          break;
        }
        case 'const':
          checkLiteral(v, 0);
          break;
        case 'enum':
          if (!Array.isArray(v) || v.length === 0) bad('enum must be a non-empty array');
          checkLiteral(v, 0);
          break;
        case 'pattern': {
          if (typeof v !== 'string') bad('pattern must be a string anchored with ^ and $');
          if (!patterns.has(v)) {
            try {
              patterns.set(v, new RegExp(v, 'u'));
            } catch (_) {
              bad('pattern is not a valid regular expression');
            }
          }
          if (!anchored(v)) bad('pattern must be anchored with ^ and $ as a whole (put alternatives in a group)');
          break;
        }
        case 'required':
          if (!Array.isArray(v) || !v.every((n) => typeof n === 'string') || new Set(v).size !== v.length) bad('required must be a list of distinct names');
          break;
        case 'items':
          child(v);
          break;
        case 'additionalProperties':
          if (typeof v !== 'boolean') child(v);
          break;
        case 'properties':
        case '$defs':
          if (!isPlainObject(v)) bad(`${key} must be an object`);
          for (const sub of Object.values(v)) child(sub);
          break;
        case 'oneOf':
        case 'anyOf':
          if (!Array.isArray(v) || v.length === 0) bad(`${key} must be a non-empty array`);
          for (const sub of v) child(sub);
          break;
        case '$ref': {
          const m = typeof v === 'string' ? REF.exec(v) : null;
          if (m === null) bad('only references of the form #/$defs/<name> are supported');
          if (!isPlainObject(root.$defs) || !Object.hasOwn(root.$defs, m[1])) bad('reference to a definition that does not exist');
          child(root.$defs[m[1]]);
          break;
        }
        default:
          break;
      }
    }
    open.delete(node);
    heights.set(node, height);
    return height;
  };

  walk(root, 0);
  return patterns;
}

/* ------------------------------------------------------------------ checking a value */

/** Equality of JSON values. `b` comes from the schema, so it bounds the recursion. */
function same(a, b) {
  const type = jsonType(b);
  if (jsonType(a) !== type) return false;
  if (type === 'array') return a.length === b.length && b.every((x, i) => same(a[i], x));
  if (type === 'object') {
    const keys = Object.keys(b);
    return Object.keys(a).length === keys.length && keys.every((k) => Object.hasOwn(a, k) && same(a[k], b[k]));
  }
  return a === b;
}

/** String length in code points, as JSON Schema counts it, without walking a string that is clearly over the limit. */
function lengthOf(s, limit) {
  if (s.length > 2 * limit) return s.length;
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** How far a failed branch is from fitting: a wrong constant (the usual type tag) first, then errors on the value itself. */
function distance(errors, path) {
  return [errors.filter((e) => e.keyword === 'const').length, errors.filter((e) => e.path === path).length, errors.length];
}

const closer = (a, b) => {
  const i = a.findIndex((n, j) => n !== b[j]);
  return i !== -1 && a[i] < b[i];
};

const pointer = (path, segment) => `${path}/${String(segment).replace(/~/g, '~0').replace(/\//g, '~1')}`;

/**
 * Validate a parsed JSON value. Errors come in a fixed order (keyword order below, arrays by index, object members by
 * sorted name) and stop at MAX_ERRORS. When no oneOf / anyOf branch matches, the errors of the closest branch (fewest
 * wrong constants, then fewest errors on the value itself, then fewest in total, first on a tie) are reported too.
 * @param {object} schema
 * @param {unknown} value
 * @returns {{ok: boolean, errors: Array<{path: string, keyword: string, message: string}>}}
 * @throws {SchemaError} when the schema uses anything outside the subset
 */
export function validate(schema, value) {
  const patterns = compile(schema);
  let steps = 0;

  const check = (node, v, path, errors) => {
    if (++steps > MAX_STEPS) bad('validation needs too many steps');
    const report = (keyword, message, at = path) => {
      if (errors.length < MAX_ERRORS) errors.push({ path: at, keyword, message });
    };
    const has = (k) => Object.hasOwn(node, k);
    const actual = jsonType(v);
    if (actual === null) return report('type', 'is not a JSON value');

    if (has('type')) {
      const list = Array.isArray(node.type) ? node.type : [node.type];
      const fits = list.includes(actual) || (list.includes('integer') && Number.isInteger(v));
      if (!fits) return report('type', `must be of type ${list.join(' or ')}`);
    }
    if (has('$ref')) check(schema.$defs[REF.exec(node.$ref)[1]], v, path, errors);
    if (has('const') && !same(v, node.const)) report('const', 'is not the required constant');
    if (has('enum') && !node.enum.some((x) => same(v, x))) report('enum', 'is not one of the allowed values');

    if (actual === 'string') {
      const max = has('maxLength') ? node.maxLength : Infinity;
      const tooLong = lengthOf(v, max) > max;
      if (tooLong) report('maxLength', `must be at most ${max} characters`);
      if (has('minLength') && lengthOf(v, node.minLength) < node.minLength) report('minLength', `must be at least ${node.minLength} characters`);
      if (has('pattern') && !tooLong && !patterns.get(node.pattern).test(v)) report('pattern', `does not match ${node.pattern}`);
    } else if (actual === 'array') {
      const tooMany = has('maxItems') && v.length > node.maxItems;
      if (tooMany) report('maxItems', `must have at most ${node.maxItems} items`);
      if (has('minItems') && v.length < node.minItems) report('minItems', `must have at least ${node.minItems} items`);
      if (has('items') && !tooMany) {
        for (let i = 0; i < v.length && errors.length < MAX_ERRORS; i++) check(node.items, v[i], pointer(path, i), errors);
      }
    } else if (actual === 'object') {
      const properties = has('properties') ? node.properties : {};
      for (const name of has('required') ? node.required : []) {
        if (!Object.hasOwn(v, name)) report('required', `is missing the required member "${name}"`);
      }
      const extra = has('additionalProperties') ? node.additionalProperties : true;
      for (const name of Object.keys(v).sort()) {
        if (errors.length >= MAX_ERRORS) break;
        if (Object.hasOwn(properties, name)) check(properties[name], v[name], pointer(path, name), errors);
        else if (extra === false) report('additionalProperties', 'has a member that the schema does not allow (name withheld)');
        else if (extra !== true) check(extra, v[name], pointer(path, '*'), errors);
      }
    }

    for (const keyword of ['oneOf', 'anyOf']) {
      if (!has(keyword)) continue;
      let matches = 0;
      let closest = null;
      for (const branch of node[keyword]) {
        const found = [];
        check(branch, v, path, found);
        if (found.length === 0) matches++;
        else if (closest === null || closer(distance(found, path), distance(closest, path))) closest = found;
        if (matches > 0 && keyword === 'anyOf') break;
      }
      if (matches === 0) {
        report(keyword, 'matches none of the allowed shapes');
        for (const e of closest) report(e.keyword, e.message, e.path);
      } else if (keyword === 'oneOf' && matches > 1) {
        report('oneOf', 'matches more than one of the shapes that exclude each other');
      }
    }
  };

  const errors = [];
  check(schema, value, '', errors);
  return { ok: errors.length === 0, errors };
}
