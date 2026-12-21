// list-controls.js - pure client-side bond discovery (search, state/flag filtering, BigInt sorting).
// No DOM, no network, no Number/float coercion. Substring search on specHash only (never groups by specHash).
// Licence: MIT.

import { STATE } from './metrics.js';

export const STATE_FILTERS = Object.freeze([
  ['all', 'All states'],
  ['active', 'ACTIVE'],
  ['unbonding', 'UNBONDING'],
  ['falsified', 'FALSIFIED'],
  ['withdrawn', 'WITHDRAWN'],
]);

export const FLAG_FILTERS = Object.freeze([
  ['all', 'All flags'],
  ['challenged', 'Challenged'],
  ['unbonding-soon', 'Unbonding soon'],
  ['flagged', 'Any red / amber flag'],
]);

export const LIST_SORTS = Object.freeze([
  ['id-asc', 'Bond ID (low → high)'],
  ['id-desc', 'Bond ID (high → low)'],
  ['principal-desc', 'Principal (high → low)'],
  ['principal-asc', 'Principal (low → high)'],
  ['live-desc', 'Live slashable (high → low)'],
  ['live-asc', 'Live slashable (low → high)'],
  ['scs-desc', 'Survival capital-seconds (high → low)'],
  ['scs-asc', 'Survival capital-seconds (low → high)'],
  ['days-desc', 'Days unbroken (high → low)'],
  ['days-asc', 'Days unbroken (low → high)'],
]);

const STATE_FILTER_MAP = Object.freeze({
  active: STATE.ACTIVE,
  unbonding: STATE.UNBONDING,
  falsified: STATE.FALSIFIED,
  withdrawn: STATE.WITHDRAWN,
});

function hasFlag(view, code) {
  return Boolean(view && view.assess && Array.isArray(view.assess.flags) && view.assess.flags.some((f) => f && f.code === code));
}

function hasWarningFlag(view) {
  return Boolean(
    view &&
      view.assess &&
      Array.isArray(view.assess.flags) &&
      view.assess.flags.some((f) => f && (f.level === 'red' || f.level === 'amber')),
  );
}

function matchesState(view, stateFilter) {
  if (!stateFilter || stateFilter === 'all') return true;
  const want = STATE_FILTER_MAP[stateFilter];
  if (want === undefined) return true;
  return Boolean(view && view.bond && view.bond.state === want);
}

function matchesFlag(view, flagFilter) {
  if (!flagFilter || flagFilter === 'all') return true;
  if (flagFilter === 'challenged') return Boolean(view && (view.challenged || hasFlag(view, 'CHALLENGED')));
  if (flagFilter === 'unbonding-soon') return hasFlag(view, 'UNBONDING_SOON');
  if (flagFilter === 'flagged') return hasWarningFlag(view);
  return true;
}

function matchesQuery(view, rawQuery) {
  const q = typeof rawQuery === 'string' ? rawQuery.trim().toLowerCase() : '';
  if (!q) return true;
  if (!view) return false;
  const fields = [];
  if (view.id !== undefined && view.id !== null) {
    fields.push(String(view.id));
    fields.push('#' + String(view.id));
  }
  const b = view.bond;
  if (b) {
    if (b.claimant) fields.push(String(b.claimant));
    if (b.verifier) fields.push(String(b.verifier));
    if (b.vault) fields.push(String(b.vault));
    if (b.asset) fields.push(String(b.asset));
    if (b.specHash) fields.push(String(b.specHash));
  }
  const a = view.assess;
  if (a) {
    if (a.verifier && a.verifier.entry && a.verifier.entry.name) fields.push(String(a.verifier.entry.name));
    if (a.vault && a.vault.entry && a.vault.entry.name) fields.push(String(a.vault.entry.name));
  }
  if (view.token && view.token.symbol) fields.push(String(view.token.symbol));
  if (view.token && view.token.asset) fields.push(String(view.token.asset));
  return fields.some((s) => s.toLowerCase().includes(q));
}

function toBigIntOrNull(x) {
  return typeof x === 'bigint' ? x : null;
}

function sortKey(view, sortId) {
  if (!view) return null;
  const b = view.bond;
  switch (sortId) {
    case 'id-asc':
    case 'id-desc':
      return toBigIntOrNull(view.id);
    case 'principal-desc':
    case 'principal-asc':
      return b && b.state !== STATE.NONE ? toBigIntOrNull(b.principalAssets) : null;
    case 'live-desc':
    case 'live-asc':
      if (!b || (b.state !== STATE.ACTIVE && b.state !== STATE.UNBONDING)) return null;
      return view.slashable && view.slashable.ok ? toBigIntOrNull(view.slashable.assets) : null;
    case 'scs-desc':
    case 'scs-asc':
      return b && b.state !== STATE.NONE ? toBigIntOrNull(view.scs) : null;
    case 'days-desc':
    case 'days-asc':
      return b && b.state !== STATE.NONE && view.metrics ? toBigIntOrNull(view.metrics.daysUnbrokenSeconds) : null;
    default:
      return toBigIntOrNull(view.id);
  }
}

function compareBigInt(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Filter and sort an array of loaded bond views using exact BigInt comparisons.
 * Null/unavailable sort keys always sort last regardless of direction; ties break by bond id ascending.
 * Does not mutate the input array.
 */
export function filterAndSortViews(views, opts = {}) {
  const list = Array.isArray(views) ? views : [];
  const query = opts.query || '';
  const state = opts.state || 'all';
  const flag = opts.flag || 'all';
  const sort = opts.sort || 'id-asc';
  const desc = sort.endsWith('-desc');

  const filtered = list.filter((v) => matchesState(v, state) && matchesFlag(v, flag) && matchesQuery(v, query));

  return filtered.slice().sort((a, b) => {
    const ka = sortKey(a, sort);
    const kb = sortKey(b, sort);
    if (ka === null && kb === null) {
      return compareBigInt(toBigIntOrNull(a && a.id) ?? 0n, toBigIntOrNull(b && b.id) ?? 0n);
    }
    if (ka === null) return 1;
    if (kb === null) return -1;
    const cmp = compareBigInt(ka, kb);
    if (cmp !== 0) return desc ? -cmp : cmp;
    return compareBigInt(toBigIntOrNull(a && a.id) ?? 0n, toBigIntOrNull(b && b.id) ?? 0n);
  });
}
