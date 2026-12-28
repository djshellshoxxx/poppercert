// discover.js - bounded, registry-wide bond discovery: read bonds newest first through the same loader as the list page,
// then filter and sort them. No DOM and no network code of its own (the reads go through the Sources / RegistryReader
// that is passed in). No logs, no indexer: whatever was not scanned is unknown, and the result says how far it got.
// A bond that has not been falsified is never proof that its claim is true. Licence: MIT.

import { filterAndSortViews, FLAG_FILTERS, LIST_SORTS } from './list-controls.js';
import { claimKindForCodehash } from './tiers.js';
import { parseAddress } from './address.js';

/** Most bonds one scan pass reads. Whether a bounded client-side scan is acceptable at all is still an owner question. */
export const DEFAULT_SCAN_CAP = 200;
/** Bonds per loader call, the same as a page of the bond list. */
export const SCAN_CHUNK = 10;

const bounded = (value, limit, name) => {
  if (!Number.isInteger(value) || value < 1) throw new RangeError(name + ' must be a positive integer');
  return Math.min(value, limit);
};

/**
 * Read up to `max` bonds going down from id `from` (default: the newest).
 * @returns {Promise<{views: object[], scannedFrom: bigint|null, scannedTo: bigint|null, total: bigint, complete: boolean}|null>}
 *   `views` are newest first; `scannedFrom` is the lowest id read and `scannedTo` the highest; `complete` only if the pass
 *   covered every id from `total` down to 1. null when `isStale()` said the caller no longer wants the answer.
 *   Any failure (a SourceDisagreement included) is thrown and nothing from the pass is returned.
 */
export async function scanBonds(sources, bondCount, { from, chunk = SCAN_CHUNK, max = DEFAULT_SCAN_CAP, isStale = () => false, loadOpts = {} } = {}) {
  if (typeof bondCount !== 'bigint' || bondCount < 0n) throw new Error('the bond count is unknown, so there is nothing to scan yet');
  const size = BigInt(bounded(chunk, SCAN_CHUNK, 'chunk'));
  const cap = BigInt(bounded(max, DEFAULT_SCAN_CAP, 'max'));
  if (bondCount === 0n) return { views: [], scannedFrom: null, scannedTo: null, total: 0n, complete: true };
  const top = from === undefined ? bondCount : from;
  if (typeof top !== 'bigint' || top < 1n || top > bondCount) throw new RangeError('scan start is outside the registry');
  const bottom = top > cap ? top - cap + 1n : 1n;
  const views = [];
  for (let hi = top; hi >= bottom; hi -= size) {
    if (isStale()) return null;
    const ids = [];
    for (let id = hi; id >= bottom && id > hi - size; id--) ids.push(id);
    const got = await sources.loadBonds(ids, loadOpts);
    if (isStale()) return null;
    if (!Array.isArray(got) || got.length !== ids.length || got.some((v, i) => !v || v.id !== ids[i])) {
      throw new Error('the loader did not return the bonds that were asked for');
    }
    views.push(...got);
  }
  return { views, scannedFrom: bottom, scannedTo: top, total: bondCount, complete: bottom === 1n && top === bondCount };
}

/** Join a result with the pass directly below it. Refuses a gap, an overlap or a different registry count. */
export function mergeScans(newer, older) {
  if (newer.total !== older.total || newer.scannedFrom === null || older.scannedTo !== newer.scannedFrom - 1n) {
    throw new Error('the two scan passes do not join up');
  }
  return {
    views: newer.views.concat(older.views),
    scannedFrom: older.scannedFrom,
    scannedTo: newer.scannedTo,
    total: newer.total,
    complete: older.scannedFrom === 1n && newer.scannedTo === newer.total,
  };
}

/* ------------------------------------------------------------------ filters and sorting */

/** Claim kinds the client knows about, plus any that tiers.json lists, plus the three "no kind" answers. */
export function verifierKindOptions(tiers) {
  const kinds = new Set(['canary', 'keyCompromise', 'signedRelease', 'onChainInvariant', 'registrySolvency']);
  for (const e of (tiers && tiers.verifiers) || []) if (typeof e.claimKind === 'string' && e.claimKind) kinds.add(e.claimKind);
  return [
    ['all', 'All verifier kinds'],
    ...[...kinds].map((k) => [k, k.slice(0, 40)]),
    ['unlisted', 'No known verifier kind'],
    ['nocode', 'No code at verifier'],
    ['unreadable', 'Verifier code unreadable'],
  ];
}

/** Kind of the verifier behind a loaded view, from the code hash computed here. null when the bond itself is unknown. */
export function verifierKindOf(view, tiers) {
  if (!view || !view.bond || view.bond.state === 0n) return null;
  const code = view.verifierCode;
  if (!code) return 'unreadable';
  if (code.size === 0) return 'nocode';
  return claimKindForCodehash(tiers, code.hash) || 'unlisted';
}

const EXTRA_FLAGS = Object.freeze({ insider: 'INSIDER_PROVABLE', flip: 'FLIP_CONTESTABLE', 'claim-invalid': 'CLAIM_INVALID' });

export const DISCOVER_FLAG_FILTERS = Object.freeze([
  ...FLAG_FILTERS,
  ['insider', 'Insider-provable'],
  ['flip', 'Flip-contestable'],
  ['claim-invalid', 'Claim rejected by verifier'],
]);

/** The list page's sorts, newest first as the default. */
export const DISCOVER_SORTS = Object.freeze([
  LIST_SORTS.find(([v]) => v === 'id-desc'),
  ...LIST_SORTS.filter(([v]) => v !== 'id-desc'),
]);

const ADDRESS_FIELDS = Object.freeze(['claimant', 'verifier', 'vault']);

/** True if some read of this view failed, so a filter may wrongly leave it out. */
export function isIncomplete(view) {
  return !view.bond || (view.transient || []).length > 0 || (view.unchecked || []).length > 0 || (view.errors || []).length > 0;
}

/**
 * Filter and sort decorated views. Address filters are exact (EIP-55 enforced by parseAddress); a filter that does not
 * parse shows nothing at all rather than being ignored.
 * @returns {{views: object[], errors: string[]}}
 */
export function filterBonds(views, opts = {}) {
  const errors = [];
  const wanted = [];
  for (const field of ADDRESS_FIELDS) {
    const raw = String(opts[field] || '').trim();
    if (!raw) continue;
    const parsed = parseAddress(raw);
    if (parsed.ok) wanted.push([field, parsed.address]);
    else errors.push(field + ' filter ' + parsed.error);
  }
  if (errors.length) return { views: [], errors };

  const kind = opts.verifierKind || 'all';
  const extra = Object.prototype.hasOwnProperty.call(EXTRA_FLAGS, opts.flag) ? EXTRA_FLAGS[opts.flag] : null;
  const kept = views.filter((v) => {
    if (wanted.some(([field, address]) => !v.bond || String(v.bond[field]).toLowerCase() !== address)) return false;
    if (kind !== 'all' && verifierKindOf(v, opts.tiers) !== kind) return false;
    if (extra && !(v.assess && v.assess.flags.some((f) => f.code === extra))) return false;
    return true;
  });
  return {
    views: filterAndSortViews(kept, { query: opts.query, state: opts.state, flag: extra ? 'all' : opts.flag, sort: opts.sort || 'id-desc' }),
    errors,
  };
}
