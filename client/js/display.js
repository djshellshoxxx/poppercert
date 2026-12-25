// display.js - small pure helpers shared by the full client and the badge: RPC URL redaction, amount text that always
// names the asset, and the verifier-tier descriptors. Nothing here touches the DOM. Licence: MIT.

import { isKeyLabel } from './rpc.js';
import { formatUnits, formatCapitalDays, rawUnits, validDecimals, sanitizeText } from './format.js';
import { shortAddress } from './address.js';

/** host[:port] with each label that looks like an API key replaced: some providers put the key there. */
const shownHost = (u) => u.hostname.split('.').map((l, i, all) => (isKeyLabel(l, i, all) ? '[hidden]' : l)).join('.') + (u.port ? ':' + u.port : '');

/**
 * RPC URL for display: scheme, host and port only. Provider URLs routinely carry the API key in the path or query, so
 * those are never shown (a trailing "/..." says something was hidden), nor is a host label that looks like a key. Never throws.
 */
export function redactRpcUrl(url) {
  try {
    const u = new URL(String(url));
    const more = (u.pathname && u.pathname !== '/') || u.search || u.hash;
    return u.protocol + '//' + shownHost(u) + (more ? '/...' : '');
  } catch (_) {
    return '(invalid RPC URL)';
  }
}

/** host[:port] of an RPC URL for one-line displays (badge). */
export function rpcHostLabel(url) {
  try {
    return shownHost(new URL(String(url)));
  } catch (_) {
    return '(invalid RPC URL)';
  }
}

/**
 * Amount of a bond's collateral asset, ALWAYS tied to the asset it is denominated in.
 *  - symbol shown only if it passed the allow-list (token.symbol is already filtered; otherwise the short asset address
 *    stands in for it);
 *  - the asset address is shown next to the amount unless the vault is in tiers.json (a symbol is just a label chosen by
 *    whoever deployed the token; the address is the identity);
 *  - decimals unavailable -> raw units.
 * @param {{asset: string|null, decimals: number|null, symbol: string|null}|undefined} token
 * @param {bigint} value
 * @param {boolean} vaultKnown vault is listed in tiers.json
 */
export function amountText(token, value, vaultKnown) {
  if (typeof value !== 'bigint') return '?';
  const t = token || { asset: null, decimals: null, symbol: null };
  const where = t.asset ? shortAddress(t.asset) : 'unknown asset';
  const label = t.symbol || where;
  const tag = vaultKnown && t.symbol ? '' : t.symbol ? ` [asset ${where}]` : '';
  if (!validDecimals(t.decimals)) return `${rawUnits(value)} raw units of ${where} (decimals unavailable)`;
  return `${formatUnits(value, t.decimals)} ${label}${tag}`;
}

/**
 * Survival capital-days, with the same asset discipline as `amountText`: the unit label is the allow-listed token symbol
 * ("3 USDC-days"), but for a vault that is not in tiers.json the short asset ADDRESS is always appended, because a symbol is
 * only a label chosen by whoever deployed the token and the address is the identity.
 * @param {{asset: string|null, decimals: number|null, symbol: string|null}|undefined} token
 * @param {bigint|null} scs survivalCapitalSeconds (asset-unit-seconds)
 * @param {boolean} vaultKnown vault is listed in tiers.json
 */
export function capitalDaysText(token, scs, vaultKnown) {
  if (typeof scs !== 'bigint') return '?';
  const t = token || { asset: null, decimals: null, symbol: null };
  const unit = t.symbol ? t.symbol + '-days' : 'capital-days';
  const where = t.asset ? shortAddress(t.asset) : 'unknown asset';
  return `${formatCapitalDays(scs, t.decimals)} ${unit}` + (vaultKnown ? '' : ` [asset ${where}]`);
}

/** Raw units and short asset address only: for contexts that must not rely on token metadata at all. */
export function rawAmountText(token, value) {
  if (typeof value !== 'bigint') return '?';
  const where = token && token.asset ? shortAddress(token.asset) : 'unknown asset';
  return `${rawUnits(value)} raw units of ${where}`;
}

/** Name for a tiers.json entry, sanitised (the file is non-authoritative and may be edited by whoever hosts the page). */
export function tierName(entry) {
  return entry ? sanitizeText(entry.name, 60) : '';
}
