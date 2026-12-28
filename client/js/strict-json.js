// strict-json.js - JSON parsing that rejects duplicate object keys and excessive nesting. Pure JS, zero dependencies,
// browser- and Node-safe. Shared across client/ and tools/ so untrusted files (backups, policies, configs, certificates,
// manifests, evidence) cannot hide one value from a human reader while JSON.parse silently keeps the last duplicate key.
// Licence: MIT.

export const MAX_JSON_DEPTH = 64;

export class StrictJsonError extends Error {
  /** @param {string} message @param {'SYNTAX'|'DUPLICATE'|'DEPTH'} code */
  constructor(message, code) {
    super(message);
    this.name = 'StrictJsonError';
    this.code = code;
  }
}

/**
 * Scan a piece of valid JSON text for duplicate keys within any object and excessive nesting depth.
 * Must only be called on text that already passed JSON.parse.
 * @param {string} text
 * @param {number} maxDepth
 * @returns {boolean} true if any object contains a repeated key
 */
function scanDuplicateOrDeep(text, maxDepth) {
  const stack = [];
  const token = /"(?:[^"\\]|\\.)*"|[{}[\]]/g;
  const colon = /\s*:/y;
  for (let m = token.exec(text); m; m = token.exec(text)) {
    const t = m[0];
    if (t === '{' || t === '[') {
      stack.push(t === '{' ? new Set() : null);
      if (stack.length > maxDepth) throw new StrictJsonError('JSON is nested too deeply', 'DEPTH');
    } else if (t === '}' || t === ']') {
      stack.pop();
    } else {
      colon.lastIndex = token.lastIndex;
      if (!colon.test(text)) continue;
      const key = JSON.parse(t);
      const keys = stack[stack.length - 1];
      if (keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

/**
 * Return true if valid JSON text contains a repeated key in any object. Throws StrictJsonError on invalid JSON or excessive nesting.
 * @param {string} text
 * @param {{maxDepth?: number}} [opts]
 * @returns {boolean}
 */
export function hasDuplicateJsonKey(text, { maxDepth = MAX_JSON_DEPTH } = {}) {
  if (typeof text !== 'string') throw new StrictJsonError('not valid JSON', 'SYNTAX');
  try {
    JSON.parse(text);
  } catch (_) {
    throw new StrictJsonError('not valid JSON', 'SYNTAX');
  }
  return scanDuplicateOrDeep(text, maxDepth);
}

/**
 * Parse JSON text while rejecting duplicate keys in any object and nesting deeper than maxDepth.
 * Error messages are fixed text so untrusted input is never echoed back.
 * @param {string} text
 * @param {{maxDepth?: number}} [opts]
 */
export function parseStrictJson(text, { maxDepth = MAX_JSON_DEPTH } = {}) {
  if (typeof text !== 'string') throw new StrictJsonError('not valid JSON', 'SYNTAX');
  let value;
  try {
    value = JSON.parse(text);
  } catch (_) {
    throw new StrictJsonError('not valid JSON', 'SYNTAX');
  }
  if (scanDuplicateOrDeep(text, maxDepth)) {
    throw new StrictJsonError('duplicate JSON key', 'DUPLICATE');
  }
  return value;
}
