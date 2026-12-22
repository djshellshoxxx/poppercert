// layout.js - pure, DOM-free decisions for the content-first page layout (app.js is the only caller): when the settings form
// folds away, whether the long "connection details" list starts open, and the one-line summary that stays visible when the
// form is folded. Nothing here touches the DOM or the network, and none of it decides anything about TRUST: the verdict and
// every warning banner stay above <main> whatever these functions return. Licence: MIT.

import { redactRpcUrl } from './display.js';

/**
 * The compact layout: phones in portrait (narrow) and phones in landscape (coarse pointer, up to 932 px wide). css/app.css
 * repeats this EXACT string in its `@media` rules (layout.test.js checks that they match), so the stylesheet and the script
 * can never disagree about what "compact" means.
 */
export const COMPACT_QUERY = '(max-width: 640px), (pointer: coarse) and (max-width: 932px)';

/** True when the compact layout applies. `win` is injectable for tests; without matchMedia (old engine, node) it is false. */
export function isCompact(win = globalThis.window) {
  try {
    return !!(win && typeof win.matchMedia === 'function' && win.matchMedia(COMPACT_QUERY).matches);
  } catch (_) {
    return false;
  }
}

/**
 * Should the settings form be open?
 *  - the user's own toggle wins (`override` is a boolean once they pressed the summary);
 *  - never connected, connection failed, or connected but BLOCKED (wrong chain, endpoints disagree: nothing is loaded and the
 *    user has to change the settings): open;
 *  - connected and the data is shown: folded, so the content comes first.
 * @param {{connected: boolean, blocked: boolean, override?: boolean|undefined}} p
 */
export function settingsOpen({ connected, blocked, override }) {
  if (typeof override === 'boolean') return override;
  return !(connected && !blocked);
}

/**
 * Should the "Connection details" list (RPC rows, registry, chain, block, sources, bonds) start open? Open on a wide screen
 * (nothing is lost there), folded on a compact one. The user's own toggle wins. Everything the list says that matters for
 * trust is ALSO in the always-visible verdict and banners, so folding it never hides a warning.
 * @param {{compact: boolean, override?: boolean|undefined}} p
 */
export function detailsOpen({ compact, override }) {
  if (typeof override === 'boolean') return override;
  return !compact;
}

/** Marker text for settings that did not come from the user's own saved/typed input. null when there is nothing to flag. */
export function unsavedMarker(source) {
  if (source === 'url') return 'from link, not yet saved';
  if (source === 'framed') return 'framed page: NOT saved';
  return null;
}

/**
 * The always-visible one-liner of the (possibly folded) settings panel: verdict chip, RPC origins (never path or query: those
 * often hold an API key), the chain, and the "from link, not yet saved" marker while the settings arrived in a link.
 * @param {{verdictLevel: 'green'|'amber'|'red', rpcs: string[], chainId: bigint|number|string, reportedChainId?: bigint|number|string|null, source: string}} p
 * @returns {{chipText: string, chipKind: 'ok'|'amber'|'red', hosts: string[], chain: string, unsaved: string|null}}
 */
export function settingsBrief({ verdictLevel, rpcs, chainId, reportedChainId = null, source }) {
  const level = verdictLevel === 'green' || verdictLevel === 'red' ? verdictLevel : 'amber'; // anything unexpected reads as a caution
  const mismatch = reportedChainId !== null && reportedChainId !== undefined && String(reportedChainId) !== String(chainId);
  return {
    chipText: 'CONNECTION: ' + level.toUpperCase(),
    chipKind: level === 'green' ? 'ok' : level,
    hosts: (rpcs || []).filter(Boolean).map(redactRpcUrl),
    chain: 'chain ' + String(chainId) + (mismatch ? ' (RPC reports ' + String(reportedChainId) + ')' : ''),
    unsaved: unsavedMarker(source),
  };
}
