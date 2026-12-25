// views-tx.js - the #/tx page (track a transaction by hash) and txExportPanel, the reusable "unsigned transaction" block
// other views can mount. Logic lives in tx-status.js and tx-export.js; everything reaches the DOM through dom.js (text
// nodes only). Read-only: no key, no wallet, no sending. A typed hash is kept in memory only, never stored. Licence: MIT.

import { el, setChildren, chip, downloadJson } from './dom.js';
import { sanitizeLine } from './format.js';
import { describeFailure } from './registry.js';
import { RpcClient } from './rpc.js';
import { hostKey } from './sources.js';
import { checkTransaction, parseTxHash, parseConfirmations, DEFAULT_CONFIRMATIONS, MAX_CONFIRMATIONS } from './tx-status.js';
import { buildSafeBatch } from './tx-export.js';

export const AUTO_REFRESH_MS = 12_000;
export const AUTO_REFRESH_MAX = 50; // about ten minutes, then the user presses Check again

const LEVEL = { succeeded: 'ok', reverted: 'red', disagree: 'red', 'wrong-chain': 'red', reorged: 'red', pending: 'amber', 'not-found': 'amber' };
const stops = new Set();

/** Stop every auto-refresh and discard in-flight answers. The controller calls this on navigation and reconnect. */
export function stopTxViews() {
  for (const stop of stops) stop();
  stops.clear();
}

const row = (k, v) => (v === null || v === undefined || v === '' ? null : el('div', { class: 'kv' }, el('dt', { text: k }), el('dd', { class: 'mono wrap', text: String(v) })));

async function copyText(text, statusEl) {
  const clip = globalThis.navigator && globalThis.navigator.clipboard;
  try {
    if (!clip) throw new Error('no clipboard');
    await clip.writeText(text);
    statusEl.textContent = 'Copied.';
  } catch (_) {
    statusEl.textContent = 'Copy failed: select the text and copy it manually.';
  }
}

/* ------------------------------------------------------------------ status page */

/** DOM for one tx-status.js result. */
export function renderStatusResult(r) {
  const state = r.state === 'succeeded' && (!r.final || r.unconfirmed) ? 'amber' : LEVEL[r.state] || 'info';
  const calls = r.calls.map((c, i) => {
    const title = c.name ? c.name : c.kind === 'delegatecall' ? 'delegatecall (not a registry call)' : 'unrecognised call';
    return el('div', { class: 'tx-call' },
      el('h4', { text: (r.calls.length > 1 ? `Call ${i + 1}: ` : 'Call: ') + title }),
      el('dl', { class: 'summary' }, row('Target', c.to ?? 'contract creation'), row('Value (wei)', c.value), Object.entries(c.args).map(([k, v]) => row(k, v))));
  });
  return el('div', { class: 'tx-result' },
    el('p', { class: 'tx-summary' }, chip(r.state.toUpperCase(), state), ' ', el('strong', { text: r.summary })),
    r.meaning.map((m) => el('p', { class: 'banner banner-info', text: m })),
    r.revertReason ? el('p', { class: 'banner banner-red', role: 'note', text: 'Reason: ' + r.revertReason }) : null,
    r.notes.map((n) => el('p', { class: 'banner banner-amber', role: 'note', text: n })),
    r.next ? el('p', {}, el('strong', { text: 'Next: ' }), r.next) : null,
    el('dl', { class: 'summary' },
      row('Transaction', r.hash), row('Block', r.blockNumber), row('From', r.from), row('To', r.to),
      row('Sent through', r.safe ? `Safe ${r.safe} (${r.via})` : null), row('New bond id', r.bondId),
      row('Endpoints', r.crossChecked ? '2, both answered and agree' : r.endpoints === 1 ? '1 (single source, not cross-checked)' : 'not cross-checked')),
    calls,
  );
}

/**
 * The #/tx page.
 * @param {{settings: {rpc: string, rpc2: string|null, registry: string}, info: {chainId: bigint}}} ctx
 * @param {{hash?: string, clients?: object[], timers?: {set: Function, clear: Function}}} [opts] clients and timers are for tests
 */
export function renderTx(ctx, opts = {}) {
  const timers = opts.timers || { set: (f, ms) => setTimeout(f, ms), clear: (t) => clearTimeout(t) };
  const { rpc, rpc2 } = ctx.settings;
  const sameHost = !!rpc2 && hostKey(rpc) === hostKey(rpc2); // one operator: not a cross-check
  const clients = (opts.clients || [rpc, rpc2].filter(Boolean).map((u) => new RpcClient(u))).slice(0, sameHost ? 1 : 2);
  const hashIn = el('input', { id: 'tx-hash', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x + 64 hex characters' });
  hashIn.value = opts.hash || '';
  const confIn = el('input', { id: 'tx-conf', type: 'text', inputmode: 'numeric', autocomplete: 'off', value: String(DEFAULT_CONFIRMATIONS) });
  const auto = el('input', { id: 'tx-auto', type: 'checkbox', checked: true });
  auto.checked = true;
  // Only the one-line progress text is a live region: the result is not re-read in full on every refresh.
  const live = el('p', { id: 'tx-live', role: 'status', 'aria-live': 'polite' });
  const out = el('div', { id: 'tx-out' });

  let generation = 0;
  let timer = null;
  let rounds = 0;
  let previous = null; // last result, only ever for the hash in `shown`
  let shown = null; // hash of the result on screen
  let job = null; // what was submitted: the timer never re-reads the fields

  const cancelTimer = () => {
    if (timer !== null) timers.clear(timer);
    timer = null;
  };
  const stop = () => {
    generation++;
    cancelTimer();
  };
  const stopBtn = el('button', {
    type: 'button',
    text: 'Stop',
    on: { click: () => { stop(); live.textContent = 'Stopped. No more automatic refreshes; press Check to look again.'; } },
  });
  auto.addEventListener('change', () => {
    if (auto.checked) live.textContent = 'Automatic refresh is on: press Check to start it.';
    else {
      cancelTimer();
      live.textContent = 'Automatic refresh is off. Press Check to look again.';
    }
  });

  const forget = () => {
    setChildren(out);
    previous = null;
    shown = null;
  };

  /** Schedule another round if allowed; returns the sentence that says which. */
  const again = () => {
    if (!auto.checked) return ' Automatic refresh is off.';
    if (rounds >= AUTO_REFRESH_MAX) return ' Automatic refresh ended; press Check to continue.';
    rounds++;
    timer = timers.set(run, AUTO_REFRESH_MS);
    return ` Refreshing every ${AUTO_REFRESH_MS / 1000} seconds; press Stop to cancel.`;
  };

  const run = async () => {
    stop();
    stops.add(stop);
    const mine = generation;
    const { hash, target } = job;
    live.textContent = 'Checking...';
    let next = '';
    try {
      const r = await checkTransaction({ clients, hash, registry: ctx.settings.registry, chainId: ctx.settings.chainId ?? ctx.info.chainId, confirmations: target, previous });
      if (mine !== generation) return;
      previous = r;
      shown = hash;
      setChildren(out, renderStatusResult(r),
        sameHost ? el('p', { class: 'banner banner-amber', role: 'note', text: 'The second RPC URL is on the same host as the first, so it is not used as a cross-check.' }) : null);
      next = r.summary + (r.revertReason ? ` Reason: ${r.revertReason.replace(/\.$/, '')}.` : ''); // the banner in `out` is not announced
      next += r.final || r.state === 'wrong-chain' ? ' Final: not refreshing.' : again();
    } catch (e) {
      if (mine !== generation) return;
      next = 'Could not check: ' + sanitizeLine(describeFailure(e), 200) + ' Check the RPC connection, then press Check again.';
      if (shown === hash) {
        setChildren(out, el('p', { class: 'banner banner-amber', role: 'note', text: 'Last known result, not refreshed: the latest check failed.' }), renderStatusResult(previous));
      }
      next += again();
    }
    live.textContent = next;
  };

  const start = () => {
    stop();
    rounds = 0;
    job = null;
    const hash = parseTxHash(hashIn.value);
    if (!hash) {
      forget();
      live.textContent = 'Not a transaction hash. Paste 0x followed by 64 hex characters (your wallet shows it after sending).';
      return undefined;
    }
    if (shown !== null && shown !== hash) forget();
    const target = parseConfirmations(confIn.value);
    if (target === null) {
      live.textContent = `Confirmations must be a positive integer (at most ${MAX_CONFIRMATIONS}).`;
      return undefined;
    }
    job = { hash, target };
    return run();
  };
  const field = (label, input) => el('div', { class: 'field' }, el('label', { for: input.getAttribute('id'), text: label }), input);
  const node = el('div', { class: 'tx-view' },
    el('p', { class: 'muted', text: 'Paste the hash of a transaction you sent with your own wallet or Safe. This page only reads; it cannot send, speed up or cancel. A hash in the page address stays in your browser history.' }),
    el('form', { class: 'tx-form', on: { submit: (e) => { e.preventDefault(); return start(); } } },
      field('Transaction hash', hashIn),
      field(`Confirmations to wait for (max ${MAX_CONFIRMATIONS})`, confIn),
      el('div', { class: 'tx-auto' }, auto, el('label', { for: 'tx-auto', text: 'Refresh automatically until final' })),
      el('div', { class: 'actions' }, el('button', { type: 'submit', text: 'Check' }), stopBtn),
    ),
    live,
    out,
  );
  if (opts.hash) start();
  return node;
}

/* ------------------------------------------------------------------ export panel */

function download(label, name, build, status) {
  return el('button', {
    type: 'button',
    text: label,
    on: {
      click: () => {
        try {
          downloadJson(name, build());
        } catch (e) {
          status.textContent = sanitizeLine(e.message, 200);
        }
      },
    },
  });
}

function exportBody(tx) {
  const status = el('p', { class: 'muted', role: 'status', 'aria-live': 'polite' });
  const json = { chainId: tx.chainId, to: tx.to, value: tx.value, data: tx.data, gas: tx.gas, description: tx.description };
  return el('div', {},
    el('dl', { class: 'summary' }, row('Chain id', tx.chainId), row('To', tx.to), row('Value (wei)', tx.value), row('Suggested gas limit', tx.gas)),
    el('p', { class: 'muted', text: 'Call data' }),
    el('pre', { class: 'mono wrap tx-data', tabindex: '0', 'aria-label': 'Call data', text: tx.data }),
    el('div', { class: 'actions' },
      el('button', { type: 'button', text: 'Copy call data', on: { click: () => copyText(tx.data, status) } }),
      download(tx.secret ? 'Download JSON (contains proof and salt)' : 'Download JSON', `popper-${tx.action}.json`, () => json, status),
      tx.secret ? null : download('Download Safe batch', `popper-${tx.action}-safe.json`, () => buildSafeBatch([tx]), status),
    ),
    tx.secret ? null : el('p', { class: 'muted', text: 'Safe: import the batch in the Transaction Builder app. It carries no gas limit, so set the execution gas high enough in the signing wallet. The Safe is the sender the registry sees.' }),
    el('p', { class: 'muted', text: 'After sending, track the hash on the Transaction status page.' }),
    status,
  );
}

/**
 * Reusable block for one unsigned transaction (a buildUnsignedTx result). Secret ones (a reveal) put nothing secret into
 * the page until the user asks.
 */
export function txExportPanel(actionTx) {
  let body;
  if (actionTx.secret) {
    // The pressed button leaves the page: the focus moves to what it opened, and that is the announcement. The panel can stand in a live
    // region (the commit lookup), which must not read the data out as well.
    body = el('div', { role: 'group', 'aria-label': 'Secret reveal data', tabindex: -1, 'aria-live': 'off' });
    const show = el('button', { type: 'button', text: 'Show secret reveal data', on: { click: () => {
      setChildren(body, exportBody(actionTx));
      body.focus();
    } } });
    setChildren(body, el('div', { class: 'actions' }, show));
  } else {
    body = exportBody(actionTx);
  }
  const link = el('a', { text: 'Transaction status' });
  link.setAttribute('href', '#/tx');
  return el('section', { class: 'tx-export', 'aria-label': 'Unsigned transaction: ' + actionTx.action },
    el('h4', { text: 'Unsigned transaction: ' + actionTx.action }),
    el('p', { text: actionTx.description }),
    actionTx.warnings.map((w) => el('p', { class: 'banner ' + (actionTx.secret ? 'banner-red' : 'banner-amber'), role: actionTx.secret ? 'alert' : 'note', text: w })),
    body,
    el('p', {}, link),
  );
}
