// views-discover.js - the "Discover bonds" page: scan the registry newest first (bounded), filter and sort what was
// read, and always say how much was covered. Read-only; a failed read is shown as unknown, never as zero or as
// "no bonds". `ctx` = {reader, info, tiers, regAssess, onDisagreement}. Licence: MIT.
//
// `route` below is what routes.js registers. render() includes its own h2#view-title. While a scan runs its buttons are
// aria-disabled rather than disabled, and a button that has to go away hands the focus to the results heading. Typed
// filters need nothing here to survive "Refresh from chain": app.js inputCarry takes any field with an id (the scan
// itself is not kept).

import { el, setChildren } from './dom.js';
import { renderList, decorate } from './views.js';
import { STATE_FILTERS } from './list-controls.js';
import { STATE } from './metrics.js';
import { claimLoadOpts } from './tiers.js';
import { describeFailure } from './registry.js';
import { SourceDisagreement } from './sources.js';
import { sanitizeLine } from './format.js';
import { registryNotice, sourceNotices } from './views-account.js';
import {
  scanBonds, mergeScans, filterBonds, isIncomplete, verifierKindOptions, DISCOVER_FLAG_FILTERS, DISCOVER_SORTS,
  DEFAULT_SCAN_CAP,
} from './discover.js';

const stops = new Set();

/** Drop any scan in flight; the router calls this when the route changes. */
export function stopDiscover() {
  for (const stop of stops) stop();
  stops.clear();
}

const tagOf = (n) => String(n.tagName || n.tag || '').toLowerCase();
const kids = (n) => Array.from(n.children || []);

function findTag(node, tag) {
  if (tagOf(node) === tag) return node;
  for (const c of kids(node)) {
    const hit = findTag(c, tag);
    if (hit) return hit;
  }
  return null;
}

/** What the bond's own state says about falsification. Never worded as if the claim had been checked. */
function survivalText(view) {
  if (!view.bond) return 'unknown';
  switch (view.bond.state) {
    case STATE.ACTIVE:
    case STATE.UNBONDING:
      return 'not falsified so far';
    case STATE.WITHDRAWN:
      return 'closed without being falsified';
    case STATE.FALSIFIED:
      return 'falsified';
    default:
      return 'unknown';
  }
}

/**
 * The list page's own header and rows (flags, chips and '#/bond/N' links included), taken from renderList so there is
 * one row renderer. Throws if that table ever changes shape, so this page fails loudly instead of showing less.
 */
function bondTable(ctx, views) {
  const table = findTag(renderList(ctx, views, 1, 1, ctx.info.bondCount), 'table');
  const head = table && findTag(table, 'thead');
  const body = table && findTag(table, 'tbody');
  const headRow = head && findTag(head, 'tr');
  const rows = body ? kids(body).filter((r) => tagOf(r) === 'tr') : [];
  if (!headRow || rows.length !== views.length) throw new Error('the bond table could not be built');
  headRow.appendChild(el('th', { scope: 'col', text: 'Falsification record' }));
  rows.forEach((row, i) => row.appendChild(el('td', { text: survivalText(views[i]) })));
  return el('div', { class: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': 'Scanned bonds' },
    el('table', { class: 'bonds' },
      el('caption', { text: 'Matching bonds from the scanned range' }),
      el('thead', {}, headRow),
      el('tbody', {}, rows),
    ),
  );
}

const select = (id, options) => el('select', { id }, options.map(([value, text]) => el('option', { value, text })));
const textInput = (id, placeholder) => el('input', { id, type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder });
const control = (label, input, cls = 'list-ctrl') => el('div', { class: cls }, el('label', { for: input.getAttribute('id'), text: label }), input);
const button = (text, click) => el('button', { type: 'button', text, on: { click } });

/**
 * @param {object} ctx view context
 * @param {{cap?: number}} [opts] cap: bonds per scan pass (never more than DEFAULT_SCAN_CAP)
 */
export function renderDiscover(ctx, opts = {}) {
  const cap = Math.min(opts.cap ?? DEFAULT_SCAN_CAP, DEFAULT_SCAN_CAP);
  const total = typeof ctx.info.bondCount === 'bigint' ? ctx.info.bondCount : null;
  // an endpoint that could not serve block-pinned reads answers from "latest": do not claim a block then
  const at = ctx.info.pinned === false ? ', not pinned to a block' : ` at block ${ctx.info.block ? ctx.info.block.number : 'unknown'}`;

  let generation = 0;
  let busy = false;
  let result = null; // the last joined scan; only ever holds passes that succeeded

  const status = el('p', { role: 'status', 'aria-live': 'polite', text: 'Nothing scanned yet. Press Scan newest bonds.' });
  const coverage = el('p', { class: 'muted disc-coverage', role: 'status', 'aria-live': 'polite' });
  const sources = el('div', { class: 'disc-sources' });
  const problem = el('div', {});
  const out = el('div', {});
  const olderSlot = el('div', { class: 'actions' });
  const heading = el('h3', { id: 'disc-results-title', tabindex: '-1', text: 'Scan results' });
  const notice = registryNotice(ctx);
  let olderShown = false;

  const query = el('input', { id: 'disc-query', type: 'search', autocomplete: 'off', spellcheck: 'false', placeholder: '#id, address, specHash, tier, symbol' });
  const stateSel = select('disc-state', STATE_FILTERS);
  const kindSel = select('disc-kind', verifierKindOptions(ctx.tiers));
  const flagSel = select('disc-flag', DISCOVER_FLAG_FILTERS);
  const sortSel = select('disc-sort', DISCOVER_SORTS);
  const claimant = textInput('disc-claimant', '0x address, exact');
  const verifier = textInput('disc-verifier', '0x address, exact');
  const vault = textInput('disc-vault', '0x address, exact');

  const drawCoverage = () => {
    setChildren(sources, sourceNotices(ctx));
    const of = total === null ? 'an unknown number' : String(total);
    if (!result) {
      coverage.textContent = `Coverage: nothing scanned. Registry count${at}: ${of}.`;
    } else if (result.total === 0n) {
      coverage.textContent = `Coverage: the registry count${at} is 0, so there was nothing to scan.`;
    } else {
      const left = result.scannedFrom - 1n;
      coverage.textContent = `Coverage: scanned bond ids ${result.scannedFrom} to ${result.scannedTo} of ${result.total}${at}.`
        + (result.complete ? '' : ` ${left} older bond(s) not scanned; the filters cannot see them.`);
    }
  };

  const drawResults = () => {
    if (!result) return setChildren(out);
    if (result.total === 0n) return setChildren(out, el('p', { text: 'This registry has no bonds yet.' }));
    const { views, errors } = filterBonds(result.views, {
      query: query.value || '',
      state: stateSel.value || 'all',
      verifierKind: kindSel.value || 'all',
      flag: flagSel.value || 'all',
      sort: sortSel.value || 'id-desc',
      claimant: claimant.value || '',
      verifier: verifier.value || '',
      vault: vault.value || '',
      tiers: ctx.tiers,
    });
    if (errors.length) {
      return setChildren(out, errors.map((e) => el('p', { class: 'banner banner-amber', role: 'alert', text: sanitizeLine(e, 200) + '. Nothing is shown until it is fixed or cleared.' })));
    }
    const unread = result.views.filter(isIncomplete).length;
    return setChildren(out,
      unread
        ? el('p', { class: 'banner banner-amber', role: 'note', text: `${unread} scanned bond(s) could not be fully read or cross-checked. Their missing values are unknown, and a filter may leave them out.` })
        : null,
      el('p', { class: 'muted list-count', text: `Showing ${views.length} of ${result.views.length} scanned bonds` }),
      views.length
        ? bondTable(ctx, views)
        : el('p', { class: 'muted', text: 'No scanned bond matches these filters.' }),
    );
  };

  const redraw = () => {
    try {
      drawResults();
    } catch (e) {
      setChildren(out, el('p', { class: 'banner banner-red', role: 'alert', text: 'Could not show the results: ' + describeFailure(e) }));
    }
  };

  /** True if the focus is nowhere, or on a button this page is about to disable or remove. */
  const focusAtRisk = () => {
    const a = document.activeElement;
    return !a || a === document.body || a === scanBtn || a === olderBtn;
  };

  const hideOlder = () => {
    olderShown = false;
    setChildren(olderSlot);
  };

  const drawOlder = () => {
    if (!result || result.complete || result.total === 0n) return hideOlder();
    // the same button for as long as it is wanted: a rebuilt one would not have the focus
    if (!olderShown) setChildren(olderSlot, olderBtn);
    olderShown = true;
    return undefined;
  };

  const setBusy = (value) => {
    busy = value;
    // not `disabled`: that drops the focus of the person who just pressed the button. run() ignores a press while busy.
    for (const b of [scanBtn, olderBtn]) b.setAttribute('aria-disabled', value ? 'true' : 'false');
    drawOlder();
  };

  const stop = () => {
    generation++;
    if (!busy) return;
    setBusy(false);
    status.textContent = 'Scan stopped.';
  };

  /** A disagreement turns the session red: throw away everything, earlier passes included. */
  const disagree = (e) => {
    const rescue = focusAtRisk();
    result = null;
    scanBtn.disabled = true;
    setChildren(out);
    hideOlder();
    drawCoverage();
    status.textContent = 'Scan stopped: the RPC sources disagree.';
    setChildren(problem, el('div', { class: 'banner banner-red', role: 'alert' },
      el('strong', { text: 'RPC SOURCES DISAGREE: ' }), sanitizeLine(e.message, 500) + ' Nothing from this scan is shown. Fix the RPC endpoints and reconnect.'));
    if (rescue) heading.focus();
  };

  async function run(older) {
    if (busy || (older && (!result || result.complete))) return;
    const mine = ++generation;
    const isStale = () => mine !== generation;
    stops.add(stop);
    setChildren(problem);
    if (!older) {
      result = null;
      setChildren(out);
      drawCoverage();
    }
    setBusy(true);
    status.textContent = older ? 'Scanning older bonds...' : 'Scanning the newest bonds...';
    try {
      const pass = await scanBonds(ctx.reader, ctx.info.bondCount, {
        from: older ? result.scannedFrom - 1n : undefined,
        max: cap,
        isStale,
        loadOpts: claimLoadOpts(ctx.tiers),
      });
      if (pass === null || isStale()) return;
      // A read of an earlier page may have turned the session red after this pass had been checked.
      const { agreement } = ctx.reader;
      if (agreement?.level === 'red') throw new SourceDisagreement(agreement.text, agreement);
      decorate(ctx, pass.views);
      result = older ? mergeScans(result, pass) : pass;
      status.textContent = `Scan finished: ${result.views.length} bond(s) read.`;
      drawCoverage();
      redraw();
      const rescue = older && result.complete && focusAtRisk(); // asked before the button goes away
      setBusy(false);
      if (rescue) heading.focus();
    } catch (e) {
      if (isStale()) {
        // nothing from a dropped scan is drawn, but a red session must still reach the status panel
        if (e instanceof SourceDisagreement && typeof ctx.onDisagreement === 'function') ctx.onDisagreement();
        return;
      }
      setBusy(false);
      if (e instanceof SourceDisagreement) {
        disagree(e);
        if (typeof ctx.onDisagreement === 'function') ctx.onDisagreement();
        return;
      }
      status.textContent = older ? 'Scanning older bonds failed; the range below is unchanged.' : 'Scan failed. Which bonds exist is not known from this page yet.';
      setChildren(problem, el('div', { class: 'banner banner-red', role: 'alert' },
        el('strong', { text: 'Load failed: ' }), describeFailure(e), '. If it keeps failing, check the RPC endpoint in the settings and connect again. ',
        button('Retry', () => {
          heading.focus(); // this button is about to be removed
          return run(older);
        })));
    }
  }

  const scanBtn = button('Scan newest bonds', () => run(false));
  const olderBtn = button('Scan older bonds', () => run(true));

  for (const input of [query, claimant, verifier, vault]) input.addEventListener('input', redraw);
  for (const sel of [stateSel, kindSel, flagSel, sortSel]) sel.addEventListener('change', redraw);
  const clearBtn = button('Clear filters', () => {
    for (const input of [query, claimant, verifier, vault]) input.value = '';
    for (const sel of [stateSel, kindSel, flagSel]) sel.value = 'all';
    sortSel.value = 'id-desc';
    redraw();
  });

  const node = el('div', { class: 'discover' },
    el('h2', { id: 'view-title', tabindex: -1, text: 'Discover bonds' }),
    el('p', { class: 'muted', text: `Reads bonds newest first, up to ${cap} per pass, straight from your RPC. This page only reads and sends no transaction. A bond that has not been falsified so far is not proof that its claim is true.` }),
    notice?.node,
    el('div', { class: 'actions' }, scanBtn),
    el('div', { class: 'list-controls', role: 'search', 'aria-label': 'Filter and sort scanned bonds' },
      control('Search scanned bonds', query, 'list-ctrl list-ctrl-grow'),
      control('State', stateSel),
      control('Verifier kind', kindSel),
      control('Flags', flagSel),
      control('Sort', sortSel),
      control('Claimant address', claimant, 'list-ctrl list-ctrl-grow'),
      control('Verifier address', verifier, 'list-ctrl list-ctrl-grow'),
      control('Vault address', vault, 'list-ctrl list-ctrl-grow'),
      el('div', { class: 'list-ctrl' }, clearBtn),
    ),
    status,
    coverage,
    sources,
    problem,
    heading,
    out,
    olderSlot,
  );

  drawCoverage();
  if (ctx.reader.agreement && ctx.reader.agreement.level === 'red') {
    disagree(new SourceDisagreement(ctx.reader.agreement.text, ctx.reader.agreement));
  } else if (total === null) {
    scanBtn.disabled = true;
    status.textContent = (ctx.info.unreadable || []).includes('bondCount')
      ? 'Cannot scan yet: the bond count could not be read (network or RPC error). Press "Refresh from chain" to retry.'
      : 'Cannot scan: bondCount() is unavailable.';
  } else if (notice?.blocked) {
    scanBtn.disabled = true;
    status.textContent = 'Cannot scan: there is no registry to read at this address.';
  }
  return node;
}

export const route = Object.freeze({
  path: '/discover',
  name: 'discover',
  title: 'Discover bonds',
  navLabel: 'Discover',
  render: (ctx) => renderDiscover(ctx),
  stop: stopDiscover,
});
