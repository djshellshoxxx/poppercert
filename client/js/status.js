// status.js - pure, DOM-free pieces of the connection status panel, so they can be tested under node (app.js is the only
// caller): when the verdict / data age is re-evaluated, what changed, and which registry-read banners a connect result
// deserves. Licence: MIT.

/** How often the status panel re-evaluates the connection verdict and the age of the data (milliseconds). */
export const RECHECK_MS = 15000;

/** Whole seconds of a millisecond clock as BigInt (the unit of block timestamps). */
export function nowSecondsOf(nowMs) {
  return BigInt(Math.floor(nowMs / 1000));
}

/**
 * What a verdict SHOWS apart from the running age figure: the level, the level of the age and the reasons (by code, else by
 * text) with their severity. Two verdicts with the same signature need no re-render, only the age number may be patched in
 * place: re-rendering a live region every few seconds would make a screen reader read the whole status again each time.
 * @param {{level: string, age: {level: string}, reasons: Array<{level: string, code?: string, text: string}>}} verdict
 */
export function verdictSignature(verdict) {
  return [verdict.level, verdict.age.level, ...verdict.reasons.map((r) => (r.code || r.text) + ':' + r.level)].join('|');
}

/**
 * Everything the status panel says that can change while connected: the verdict (verdictSignature) and the state of the
 * cross-check. The panel is redrawn only when this changes, so navigating does not make a screen reader read it again.
 */
export function panelSignature(verdict, agreement) {
  return [verdictSignature(verdict), agreement?.level, agreement?.code].join('|');
}

/**
 * "Skip to content": move focus to <main> without touching the URL. The hash is the router's, so following href="#main"
 * would leave the current view and discard everything typed into it.
 */
export function skipToMain(event, main) {
  event.preventDefault();
  main.focus();
}

/**
 * Install the triggers that re-evaluate the status panel while the page stays open: an interval and `visibilitychange`
 * (when the tab becomes visible again). A page left open for an hour must not keep saying FRESH: the verdict is a function
 * of the pinned block's timestamp and the clock, and the clock moves. Everything is injectable so a test can drive it.
 * @param {{reevaluate: () => void, intervalMs?: number, timers?: {setInterval: Function, clearInterval: Function},
 *          doc?: {hidden: boolean, addEventListener: Function, removeEventListener: Function}|null}} p
 * @returns {() => void} disposer
 */
export function installReevaluation({ reevaluate, intervalMs = RECHECK_MS, timers = globalThis, doc = globalThis.document }) {
  const id = timers.setInterval(() => reevaluate(), intervalMs);
  const onVisible = () => {
    if (!doc.hidden) reevaluate();
  };
  if (doc) doc.addEventListener('visibilitychange', onVisible);
  return () => {
    timers.clearInterval(id);
    if (doc) doc.removeEventListener('visibilitychange', onVisible);
  };
}

/**
 * Banners for a registry whose `bondCount()` could not be read. Two different situations, two different words:
 *  - a transport or RPC error (timeout, "rate limited", HTTP error; `info.unreadable` names it) says nothing about the
 *    address: AMBER, retry;
 *  - a revert or a reply that does not decode is the node's ANSWER: this address does not behave like a PopperRegistry: RED.
 * Nothing is raised when the count was read, or when a code-level flag (no code, code unavailable) already explains it.
 * @param {{bondCount: bigint|null, bondCountError?: string|null, unreadable?: string[]}} info
 * @param {{flags?: Array<{code: string}>}} regAssess
 * @returns {Array<{level: 'red'|'amber', code: string, text: string}>}
 */
export function registryReadFlags(info, regAssess) {
  if (info.bondCount !== null && info.bondCount !== undefined) return [];
  const explained = ((regAssess && regAssess.flags) || []).some((f) => f.code === 'NO_REGISTRY_CODE' || f.code === 'CODE_UNAVAILABLE');
  if (explained) return [];
  if ((info.unreadable || []).includes('bondCount')) {
    return [{ level: 'amber', code: 'BOND_COUNT_UNAVAILABLE', text: `bondCount() could not be read (${info.bondCountError || 'network or RPC error'}): this is a network or RPC error and says nothing about the address; retry. No bond list is shown until it loads.` }];
  }
  return [{ level: 'red', code: 'NOT_A_REGISTRY', text: 'bondCount() failed: this address does not behave like a PopperRegistry.' }];
}
