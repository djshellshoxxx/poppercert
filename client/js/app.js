// app.js - controller: settings form, connection, hash routing (#/, #/bond/<id>, #/hunt, #/claimant, #/tx, #/certificate), error display.
// Read-only: the only network traffic is JSON-RPC reads to the user-supplied endpoint(s) plus same-origin tiers.json.
// Licence: MIT.

import { el, setChildren, chip, banners } from './dom.js';
import { RpcClient } from './rpc.js';
import { RegistryReader, describeFailure } from './registry.js';
import { Sources, SourceDisagreement, assessConnection, hostKey } from './sources.js';
import { loadTiers, EMPTY_TIERS, classifyRpcTrust, claimLoadOpts } from './tiers.js';
import { assessRegistry } from './assess.js';
import { yieldLoadOpts } from './yield-reads.js';
import { validateSettings, paramsFromLocation, loadSaved, save, clearSaved, isFramed } from './config.js';
import { installReevaluation, nowSecondsOf, panelSignature, skipToMain, registryReadFlags } from './status.js';
import { toChecksumAddress } from './address.js';
import { formatTimestamp, formatDuration, formatNative, formatPercent, rawUnits, parseBondId, shortHex } from './format.js';
import { BPS } from './metrics.js';
import { redactRpcUrl } from './display.js';
import { renderList, renderListSkeleton, renderDetail, renderHunt, renderClaimant, decorate, inputCarry, PAGE_SIZE } from './views.js';
import { renderTx, stopTxViews } from './views-tx.js';
import { renderCertificate, certConnection, resetCertDraft } from './views-cert.js';
import { resolveRoute, renderRouted, addExtraNav, stopExtraRoutes } from './routes.js';
import { isCompact, settingsOpen, detailsOpen, settingsBrief } from './layout.js';

const $ = (id) => document.getElementById(id);

/**
 * Anti-framing (review 2 DCO-7). A meta CSP can not carry frame-ancestors, so a page that frames this client could line up
 * an invisible "Connect and save" under the user's click and store ITS rpc URLs as "saved by you" (the only thing that lets
 * two RPCs reach GREEN without tiers.json). In a frame the client therefore never saves, never reads saved settings and
 * never styles anything as "saved by you"; it still connects and says why. Open it in its own tab to save.
 */
const FRAMED = isFramed();
const FRAMED_TEXT = 'This page is running inside a frame (another page embeds it). Saving settings is disabled and nothing is marked "saved by you", because an embedding page could make you click "Connect and save" for RPC endpoints of its choosing. Open this client in its own tab to save settings.';

const state = {
  settings: null, // {rpc, rpc2, registry, chainId}
  source: '', // 'url' | 'saved' | 'form'
  sources: null, // Sources (one or two RPC endpoints)
  info: null,
  tiers: EMPTY_TIERS,
  tiersError: null,
  regAssess: null,
  urlErrors: null, // preserved when saved settings auto-connect over invalid URL parameters
  connSeq: 0, // bumped by every (re)connect: invalidates everything in flight
  renderSeq: 0, // bumped at the top of every renderRoute (hashchange included): only the newest render may touch the page
};

/** The user's own open/close choices (undefined = no choice: layout.js decides). Reset on every (re)connect. */
const ui = { settingsOverride: undefined, detailsOverride: undefined };

/** What the user typed, across "Refresh from chain" (views.js inputCarry). Nothing goes to another registry, chain or route. */
const carry = inputCarry();
const scopeOf = (settings) => settings.registry.toLowerCase() + ' ' + settings.chainId;

/* ------------------------------------------------------------------ settings form */

const FIELDS = [
  ['rpc', 'in-rpc', 'JSON-RPC URL', 'https://... or http://localhost:8545', 'Your own node or a public RPC. Shown on this page without its path or query (those often hold an API key).'],
  ['rpc2', 'in-rpc2', 'Second JSON-RPC URL (independent provider)', 'https://... a different provider', 'Needed for a green verdict: both endpoints are queried at the same block and must agree, and both must be saved by you (press Connect and save) or listed in tiers.json rpcs[]. With one endpoint the page says "single source".'],
  ['registry', 'in-registry', 'Registry address', '0x... PopperRegistry', 'The PopperRegistry deployment to read. Mixed-case addresses must carry a valid EIP-55 checksum.'],
  ['chain', 'in-chain', 'Expected chain ID', 'e.g. 8453', 'Decimal or 0x. The RPC must report exactly this chain.'],
];

function buildForm() {
  const inputs = {};
  const notes = {};
  const errors = el('div', { id: 'form-errors', role: 'alert' });
  const fields = FIELDS.map(([key, id, label, ph, help]) => {
    inputs[key] = el('input', { id, type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: ph, ...(key === 'chain' ? { inputmode: 'numeric' } : {}) });
    notes[key] = el('small', { id: 'note-' + key, class: 'prefill-note', role: 'status' });
    inputs[key].addEventListener('input', () => setChildren(notes[key]));
    return el('div', { class: 'field' }, el('label', { for: id, text: label }), inputs[key], notes[key], el('small', { class: 'muted', text: help }));
  });
  const form = el('form', { id: 'settings', on: { submit: (e) => { e.preventDefault(); submitForm(inputs, notes, errors); } } },
    ...fields,
    el('div', { class: 'actions' },
      el('button', { type: 'submit', text: FRAMED ? 'Connect (not saved: this page is framed)' : 'Connect and save' }),
      el('button', {
        type: 'button',
        text: 'Forget saved settings',
        ...(FRAMED ? { disabled: true } : {}),
        on: {
          click: () => {
            if (FRAMED) return;
            clearSaved();
            setChildren(errors, el('p', { class: 'muted', text: 'Saved settings removed.' }));
          },
        },
      }),
    ),
    errors,
  );
  if (FRAMED) form.prepend(el('div', { id: 'frame-warning', class: 'banner banner-red', role: 'alert', text: FRAMED_TEXT }));
  return { form, inputs, notes };
}

function urlErrorsBanner() {
  if (!state.urlErrors || !state.urlErrors.length) return null;
  return el('ul', { class: 'banner banner-red', role: 'alert' }, state.urlErrors.map((e) => el('li', { text: 'URL settings: ' + e })));
}

function submitForm(inputs, notes, errors) {
  const { value, errors: errs } = validateSettings({ rpc: inputs.rpc.value, rpc2: inputs.rpc2.value, registry: inputs.registry.value, chain: inputs.chain.value });
  if (!value) {
    setChildren(errors, el('ul', { class: 'banner banner-red' }, errs.map((e) => el('li', { text: e }))));
    return;
  }
  state.urlErrors = null;
  setChildren(errors);
  for (const n of Object.values(notes)) setChildren(n);
  if (FRAMED) {
    setChildren(errors, el('p', { class: 'muted', text: 'This page is framed: the settings are used for this visit only and are NOT saved. Connecting anyway.' }));
    startConnect(value, 'framed'); // used, never saved, never "saved by you" (same treatment as settings that arrive in a link)
    return;
  }
  let persisted = false;
  try {
    persisted = save(value).persisted;
  } catch (_) {
    persisted = false;
  }
  if (!persisted) setChildren(errors, el('p', { class: 'muted', text: 'Browser storage is unavailable or blocked, so these settings are kept for this tab only and will not survive a reload. Connecting anyway.' }));
  startConnect(value, 'form');
}

/** Put settings into the form. Values that came from a link are marked "from link, not yet saved" until the user submits. */
function fillForm(inputs, notes, v, fromLink) {
  inputs.rpc.value = v ? v.rpc : '';
  inputs.rpc2.value = v && v.rpc2 ? v.rpc2 : '';
  inputs.registry.value = v ? v.registry : '';
  inputs.chain.value = v ? v.chainId.toString() : '';
  for (const k of Object.keys(inputs)) {
    const filled = v && inputs[k].value !== '';
    setChildren(notes[k], fromLink && filled ? chip('from link, not yet saved', 'amber') : '');
  }
}

/* ------------------------------------------------------------------ connection */

async function startConnect(settings, source) {
  const conn = ++state.connSeq;
  state.renderSeq++; // anything still rendering for the previous connection is now stale
  stopTxViews();
  stopExtraRoutes();
  carry.hold(scopeOf(settings));
  if (state.settings && scopeOf(state.settings) !== scopeOf(settings)) resetCertDraft();
  state.settings = settings;
  state.source = source;
  state.sources = null;
  state.info = null;
  state.regAssess = null;
  ui.settingsOverride = undefined;
  ui.detailsOverride = undefined;
  setChildren($('settings-brief')); // no stale verdict chip while connecting
  const urlBanner = urlErrorsBanner();
  setChildren($('status'), urlBanner, el('p', { role: 'status', text: 'Connecting to ' + redactRpcUrl(settings.rpc) + (settings.rpc2 ? ' and ' + redactRpcUrl(settings.rpc2) : '') + ' ...' }));
  setChildren($('main'));
  if (parseRoute().name === 'certificate') renderRoute(); // that page works without a connection
  try {
    const readers = [new RegistryReader(new RpcClient(settings.rpc), settings.registry)];
    if (settings.rpc2) readers.push(new RegistryReader(new RpcClient(settings.rpc2), settings.registry));
    const sources = new Sources(readers);
    const info = await sources.connect();
    if (conn !== state.connSeq) return; // superseded
    state.sources = sources;
    state.info = info;
    state.regAssess = assessRegistry(state.tiers, { chainId: info.chainId, address: settings.registry, code: info.registryCode });
    renderStatus();
    await renderRoute();
  } catch (e) {
    if (conn !== state.connSeq) return;
    setChildren($('status'), urlErrorsBanner(), el('div', { class: 'banner banner-red', role: 'alert' }, el('strong', { text: 'Could not connect: ' }), describeFailure(e)));
    applySettingsPanel(); // not connected: the form must be open
    if (parseRoute().name === 'certificate') renderRoute();
  }
}

/**
 * Fold the settings form once a connection succeeded and the data is shown; keep it open when not connected, when the
 * connection failed and when it is blocked (chain mismatch, endpoints disagree). The decision is layout.js settingsOpen;
 * this only applies it. The verdict and the banners live in #status, OUTSIDE this panel, so folding never hides them.
 */
function applySettingsPanel() {
  const panel = $('settings-panel');
  const connected = !!(state.sources && state.info);
  const open = settingsOpen({ connected, blocked: connected && !!blocked(), override: ui.settingsOverride });
  if (panel.open === open) return;
  const hadFocus = panel.contains(document.activeElement);
  panel.open = open;
  if (!open && hadFocus) panel.querySelector('summary').focus(); // focus was on a control that just left the page
}

/** The line that stays visible while the form is folded: verdict chip, RPC origins, chain, "from link, not yet saved". */
function renderSettingsBrief(verdict) {
  const { settings, info, source } = state;
  const b = settingsBrief({ verdictLevel: verdict.level, rpcs: [settings.rpc, settings.rpc2], chainId: settings.chainId, reportedChainId: info.chainId, source });
  setChildren($('settings-brief'),
    chip(b.chipText, b.chipKind), ' ',
    el('span', { class: 'mono wrap', text: b.hosts.join(' + ') }), ' ',
    el('span', { text: b.chain }),
    b.unsaved ? [' ', chip(b.unsaved, 'amber')] : '',
  );
}

function chainMismatch() {
  return state.info && state.info.chainId !== state.settings.chainId;
}

/** Nothing from the chain is shown while the chain is wrong or the two RPC endpoints disagree. */
function blocked() {
  return chainMismatch() || (state.sources && state.sources.agreement.level === 'red');
}

/**
 * RPC URLs the USER saved in this browser. Settings from the form or from storage are the user's own; settings that came in
 * a link count only for URLs that equal what is already saved (a link can never make its own RPCs "saved").
 */
function savedRpcUrls() {
  if (FRAMED) return []; // nothing is "saved by you" inside a frame
  const { settings, source } = state;
  if (source === 'form' || source === 'saved') return [settings.rpc, settings.rpc2].filter(Boolean);
  const saved = loadSaved();
  return saved ? [saved.rpc, saved.rpc2].filter(Boolean) : [];
}

function rpcClassOf(u) {
  return { url: redactRpcUrl(u), ...classifyRpcTrust(state.tiers, u, state.info.chainId, savedRpcUrls()) };
}

function connectionVerdict() {
  const { settings, info, regAssess, tiers, sources } = state;
  const rpcs = [settings.rpc, settings.rpc2].filter(Boolean);
  return assessConnection({
    info: { ...info, agreement: sources.agreement },
    settings,
    regAssess,
    rpcClass: rpcs.map(rpcClassOf),
    nowSeconds: nowSecondsOf(Date.now()),
    tiersProblem: !!state.tiersError || tiers.warnings.length > 0,
    sameHost: !!settings.rpc2 && hostKey(settings.rpc) === hostKey(settings.rpc2),
  });
}

/** Signature of the panel last drawn (status.js panelSignature); a periodic re-check re-renders only when it changes. */
let drawnSignature = null;

/**
 * Draw the status panel. PURE over `state` and `Date.now()`: it can be called any time and always shows the verdict and the
 * age of the pinned block as of NOW (review 2 DCO-2: it used to run once at connect, so GREEN / FRESH stayed on screen over
 * data of any age).
 */
function renderStatus() {
  const { settings, info, regAssess, sources, tiers } = state;
  const verdict = connectionVerdict();
  drawnSignature = panelSignature(verdict, sources.agreement);
  const srcNote = {
    url: 'from the page URL (a link): used for this visit, NOT saved. Check the RPC and registry below before trusting anything.',
    saved: 'from this browser\'s saved settings',
    form: 'from the form',
    framed: 'from the form of a framed page: used for this visit, NOT saved',
  }[state.source];
  const mismatch = chainMismatch();
  const ag = sources.agreement;
  const rpcRows = [settings.rpc, settings.rpc2].filter(Boolean).map((u, i) => {
    const c = rpcClassOf(u);
    const tag = c.restricted ? (c.listed ? chip('LISTED in tiers.json', 'ok') : chip('NOT in tiers.json rpcs[] allow-list', 'amber')) : '';
    const origin = c.saved ? chip('SAVED by you', 'ok') : c.listed ? '' : chip('FROM LINK: not saved, not in tiers.json rpcs[]', 'amber');
    return kv(i === 0 ? 'RPC in use' : 'Second RPC in use', redactRpcUrl(u), ' ', origin, ' ', tag);
  });
  const age = verdict.age;
  const inUse = el('dl', { class: 'inuse' },
    ...rpcRows,
    kv('Registry in use', toChecksumAddress(settings.registry)),
    kv('Chain', 'expected ' + settings.chainId + ', RPC reports ' + info.chainId + ' ', mismatch ? chip('MISMATCH', 'red') : chip('OK', 'ok')),
    kv('Data as of', 'block ' + info.block.number + (info.block.hash ? ' (' + shortHex(info.block.hash, 10, 6) + ')' : '') + ', ' + formatTimestamp(info.block.timestamp) + ', age: ', el('span', { id: 'age-text', text: age.text }), ' ', age.level === 'ok' ? chip('FRESH', 'ok') : chip('CHECK AGE', 'amber'), info.pinned ? '' : ' ', info.pinned ? '' : chip('NOT PINNED TO A BLOCK', 'amber')),
    kv('Sources', ag.level === 'ok' ? chip('2 RPC ENDPOINTS AGREE', 'ok') : ag.level === 'red' ? chip('DISAGREE', 'red') : ag.code === 'PARTIAL_CHECK' ? chip('NOT FULLY CROSS-CHECKED', 'amber') : chip('SINGLE SOURCE', 'amber'), ' ' + (ag.text || ''), info.stateHash ? ' registry state hash ' + shortHex(info.stateHash, 10, 6) : ''),
    kv('Registry code', info.registryCode ? info.registryCode.size + ' bytes, keccak256 ' + info.registryCode.hash : 'unavailable (the RPC did not return the code; retry)'),
    kv('Bonds', info.bondCount === null ? 'unavailable (' + info.bondCountError + ')' : String(info.bondCount)),
    kv('Settings source', srcNote),
  );
  const flags = [...regAssess.flags];
  if (state.urlErrors && state.urlErrors.length) {
    for (const e of state.urlErrors) flags.unshift({ level: 'red', code: 'URL_SETTINGS', text: 'URL settings: ' + e });
  }
  if (mismatch) flags.unshift({ level: 'red', code: 'CHAIN_MISMATCH', text: 'CHAIN MISMATCH - the RPC reports chain ' + info.chainId + ' but you expected ' + settings.chainId + '. Nothing is loaded; fix the settings.' });
  flags.push(...registryReadFlags(info, regAssess)); // 'not a registry' (red) only for an ANSWER; a network / RPC error is amber "retry"
  if (FRAMED) flags.push({ level: 'amber', code: 'FRAMED', text: FRAMED_TEXT });
  if (state.tiersError) flags.push({ level: 'amber', code: 'TIERS', text: state.tiersError });
  for (const w of tiers.warnings) flags.push({ level: 'amber', code: 'TIERS_WARNING', text: w });
  for (const r of verdict.reasons) if (!flags.some((f) => f.text === r.text)) flags.push({ level: r.level, code: 'CONN', text: r.text });
  const headline = verdict.level === 'green'
    ? '2 independent RPC endpoints, saved by you or allow-listed, agree on headers, registry code and registry constants (bond data is checked per bond when opened); the registry is pinned and recognised; the data is fresh'
    : verdict.headline; // the first RED reason when red (never an amber one listed above it), else the first reason
  // The long list is folded on a compact screen (the verdict, the banners and the settings line above carry what matters);
  // the user's own toggle is remembered across the re-draws this panel gets (every route change, every verdict change).
  const detailsPanel = el('details', { class: 'conn-details', open: detailsOpen({ compact: isCompact(), override: ui.detailsOverride }) },
    el('summary', { text: 'Connection details: RPCs, registry, block, sources', on: { click: () => { ui.detailsOverride = !detailsPanel.open; } } }),
    inUse,
  );
  const paramRows = [];
  const addParam = (k, val) => {
    if (val !== null && val !== undefined) paramRows.push(kv(k, val));
  };
  addParam('FEE_SINK', typeof info.feeSink === 'string' && info.feeSink ? toChecksumAddress(info.feeSink) : null);
  addParam('MIN_COMMIT_DEPOSIT', typeof info.minCommitDeposit === 'bigint' ? formatNative(info.minCommitDeposit) + ' (' + rawUnits(info.minCommitDeposit) + ' wei)' : null);
  addParam('MAX_COMMIT_DEPOSIT', typeof info.maxCommitDeposit === 'bigint' ? formatNative(info.maxCommitDeposit) + ' (' + rawUnits(info.maxCommitDeposit) + ' wei)' : null);
  addParam('SLASH_FEE_BPS', typeof info.slashFeeBps === 'bigint' ? formatPercent(info.slashFeeBps, BPS) + ' (' + rawUnits(info.slashFeeBps) + ' bps)' : null);
  addParam('YIELD_FEE_BPS', typeof info.yieldFeeBps === 'bigint' ? formatPercent(info.yieldFeeBps, BPS) + ' (' + rawUnits(info.yieldFeeBps) + ' bps)' : null);
  addParam('MAX_TRANCHE_BPS', typeof info.maxTrancheBps === 'bigint' ? formatPercent(info.maxTrancheBps, BPS) + ' (' + rawUnits(info.maxTrancheBps) + ' bps)' : null);
  addParam('COMMIT_MATURITY', typeof info.commitMaturity === 'bigint' ? formatDuration(info.commitMaturity) + ' (' + rawUnits(info.commitMaturity) + ' s)' : null);
  addParam('REVEAL_WINDOW', typeof info.revealWindow === 'bigint' ? formatDuration(info.revealWindow) + ' (' + rawUnits(info.revealWindow) + ' s)' : null);
  const paramsPanel = paramRows.length
    ? el('details', { class: 'reg-params' },
        el('summary', { text: 'Verified registry parameters' }),
        el('dl', { class: 'summary' }, paramRows),
      )
    : null;
  setChildren($('status'),
    el('p', { class: 'verdict verdict-' + verdict.level, role: 'status' }, chip('CONNECTION: ' + verdict.level.toUpperCase(), verdict.level === 'green' ? 'ok' : verdict.level === 'red' ? 'red' : 'amber'), ' ' + headline),
    detailsPanel,
    paramsPanel,
    ...banners(flags),
  );
  renderSettingsBrief(verdict);
  applySettingsPanel();
}

/**
 * Re-evaluate the panel as of now (timer, tab visible again). Redraws only when what the verdict SHOWS changed; otherwise only
 * the running age figure is patched, so the live region is not re-announced every few seconds.
 */
function reevaluateStatus() {
  if (!state.sources || !state.info) return;
  const verdict = connectionVerdict();
  if (panelChanged(verdict)) renderStatus();
  else patchAge(verdict);
}

function panelChanged(verdict) {
  return panelSignature(verdict, state.sources.agreement) !== drawnSignature;
}

function patchAge(verdict) {
  const t = $('age-text');
  if (t && t.textContent !== verdict.age.text) t.textContent = verdict.age.text;
}

function kv(k, ...v) {
  return el('div', { class: 'kv' }, el('dt', { text: k }), el('dd', { class: 'mono wrap' }, v));
}

/* ------------------------------------------------------------------ routing */

function parseRoute() {
  const raw = location.hash.replace(/^#/, '');
  const qi = raw.indexOf('?');
  const path = qi >= 0 ? raw.slice(0, qi) : raw;
  const q = new URLSearchParams(qi >= 0 ? raw.slice(qi + 1) : '');
  const bond = /^\/bond\/([^/]+)$/.exec(path);
  if (bond) return { name: 'bond', id: parseBondId(bond[1]) };
  if (path === '/hunt') return { name: 'hunt' };
  if (path === '/claimant') return { name: 'claimant' };
  if (path === '/certificate') return { name: 'certificate' };
  const tx = /^\/tx(?:\/([^/]*))?$/.exec(path);
  if (tx) return { name: 'tx', hash: (tx[1] || '').slice(0, 80) }; // the page validates it and says what is wrong
  const extra = resolveRoute(path, q); // pages registered in routes.js, and the "no such page" state
  if (extra) return extra;
  const p = /^[1-9][0-9]{0,9}$/.test(q.get('page') || '') ? Number(q.get('page')) : 1;
  return { name: 'list', page: p };
}

function loadOpts() {
  return claimLoadOpts(state.tiers);
}

/**
 * Render the current route. A per-render token is taken at the top (hashchange, refresh and reconnect all pass through
 * here) and compared after EVERY await, so a slow earlier render can never overwrite a newer one. Content is built in a
 * detached node and swapped in once, so the page never shows a half-built mixture of two routes.
 */
async function renderRoute() {
  const main = $('main');
  const token = ++state.renderSeq;
  const conn = state.connSeq;
  const stale = () => token !== state.renderSeq || conn !== state.connSeq;
  stopTxViews(); // leaving (or redrawing) the transaction page ends its auto-refresh
  stopExtraRoutes(); // the same for every page registered in routes.js
  // the verdict and the age are as of NOW (DCO-2); the live region is redrawn only if it says something new (CJ-8)
  if (state.sources && state.info) {
    const verdict = connectionVerdict();
    if (panelChanged(verdict)) renderStatus();
    else patchAge(verdict);
  }
  if (parseRoute().name === 'certificate') {
    // checks a file the user brought, so it needs no connection; the connection only offers values to compare against
    setChildren(main, sectionNav(), el('div', { class: 'route' }, el('h2', { id: 'view-title', tabindex: -1, text: 'Check a bond certificate' }), renderCertificate(certContext())));
    $('view-title')?.focus();
    return;
  }
  if (!state.sources || blocked()) {
    setChildren(main);
    return;
  }
  const route = parseRoute();
  // the transaction page keeps its own state (views-tx.js)
  const place = route.name === 'tx' ? null : [scopeOf(state.settings), location.hash];
  const builder = place ? carry.open(...place) : undefined;
  const ctx = {
    claimBuilder: builder,
    reader: state.sources,
    info: state.info,
    settings: state.settings,
    tiers: state.tiers,
    regAssess: state.regAssess,
    onDisagreement: () => {
      if (conn === state.connSeq) renderStatus();
    },
  };
  const nav = sectionNav();
  const page = el('div', { class: 'route' }); // detached until complete
  setChildren(main, nav, renderListSkeleton()); // synchronous, before any await
  try {
    if (route.name === 'hunt') {
      page.append(el('h2', { id: 'view-title', tabindex: -1, text: 'How to hunt' }), renderHunt(ctx));
    } else if (route.name === 'claimant') {
      page.append(el('h2', { id: 'view-title', tabindex: -1, text: 'Claimant CLI (read-only)' }), renderClaimant(ctx));
    } else if (route.name === 'tx') {
      page.append(el('h2', { id: 'view-title', tabindex: -1, text: 'Transaction status' }), renderTx(ctx, { hash: route.hash }));
    } else if (route.name === 'bond') {
      if (route.id === null) page.append(el('p', { class: 'banner banner-amber', text: 'Invalid bond id in the URL.' }));
      else {
        const [view] = decorate(ctx, await state.sources.loadBonds([route.id], { ...loadOpts(), ...yieldLoadOpts(state.info) }));
        if (stale()) return;
        page.append(renderDetail(ctx, view));
      }
    } else if (route.name === 'extra') {
      page.append(renderRouted(route, ctx));
    } else {
      await renderListInto(page, ctx, route.page);
      if (stale()) return;
    }
  } catch (e) {
    if (stale()) return;
    if (e instanceof SourceDisagreement) renderStatus();
    page.replaceChildren(el('div', { class: 'banner banner-red', role: 'alert' }, el('strong', { text: 'Load failed: ' }), describeFailure(e)));
  }
  if (stale()) return;
  // This view reads the block pinned at connect (never "latest"): say so, and say it loudly once that block is no longer fresh.
  const age = connectionVerdict().age;
  const offlineRoute = route.name === 'tx' || (route.name === 'extra' && route.match?.route?.name === 'verify');
  if (age.level !== 'ok' && !offlineRoute) page.prepend(el('div', { class: 'banner banner-amber', role: 'note' }, el('strong', { text: 'WARNING: ' }), `This view shows chain data as of block ${state.info.block.number} (${age.text}). It does not update by itself: press "Refresh from chain" before relying on it.`));
  if (place) carry.shown(...place, page, builder);
  setChildren(main, nav, page);
  const t = $('view-title');
  if (t) t.focus();
}

async function renderListInto(page, ctx, pageNo) {
  const count = state.info.bondCount;
  if (count === null) {
    const transient = (state.info.unreadable || []).includes('bondCount');
    page.append(el('p', { class: 'banner ' + (transient ? 'banner-amber' : 'banner-red'), text: transient ? 'Cannot list bonds yet: bondCount() could not be read (network or RPC error). Press "Refresh from chain" to retry.' : 'Cannot list bonds: bondCount() is unavailable.' }));
    return;
  }
  page.append(el('h2', { id: 'view-title', tabindex: -1, text: 'Bonds' }));
  if (count === 0n) {
    page.append(el('p', { text: 'This registry has no bonds yet.' }));
    return;
  }
  const size = BigInt(PAGE_SIZE);
  const pages = Number((count + size - 1n) / size > 1_000_000_000n ? 1_000_000_000n : (count + size - 1n) / size);
  const p = Math.min(Math.max(pageNo, 1), pages);
  const first = BigInt(p - 1) * size + 1n; // ids 1..bondCount, ascending
  const last = first + size - 1n > count ? count : first + size - 1n;
  const ids = [];
  for (let i = first; i <= last; i++) ids.push(i);
  const views = decorate(ctx, await state.sources.loadBonds(ids, loadOpts()));
  page.append(renderList(ctx, views, p, pages, count));
}

function sectionNav() {
  const nav = el('nav', { 'aria-label': 'Sections', class: 'section-nav' }, navLink('Bonds', '#/'), ' | ', navLink('Claimant CLI', '#/claimant'), ' | ', navLink('How to hunt', '#/hunt'), ' | ', navLink('Transaction status', '#/tx'), ' | ', navLink('Check a certificate', '#/certificate'));
  return addExtraNav(nav, location.hash); // links for the pages registered in routes.js; marks the current one
}

/** What the certificate page may take from the connection (views-cert.js certConnection decides). */
function certContext() {
  const connected = !!(state.sources && state.info);
  const urls = connected ? [state.settings.rpc, state.settings.rpc2].filter(Boolean) : [];
  const conn = certConnection({
    connected,
    blocked: connected && !!blocked(),
    settings: state.settings,
    source: state.source,
    rpcTrusted: urls.map((u) => { const c = rpcClassOf(u); return !!(c.saved || c.listed); }),
    savedRegistry: connected && !FRAMED ? loadSaved()?.registry ?? null : null,
  });
  return { ...conn, chainId: connected ? state.settings.chainId : null };
}

function navLink(text, href) {
  const a = el('a', { text });
  a.setAttribute('href', href);
  return a;
}

/* ------------------------------------------------------------------ boot */

async function main() {
  const { form, inputs, notes } = buildForm();
  setChildren($('settings-host'), form);
  $('settings-panel').querySelector('summary').addEventListener('click', () => { ui.settingsOverride = !$('settings-panel').open; });
  $('refresh').addEventListener('click', () => state.settings && startConnect(state.settings, state.source));
  window.addEventListener('hashchange', () => { carry.clear(); resetCertDraft(); renderRoute(); });
  document.querySelector('a.skip').addEventListener('click', (e) => skipToMain(e, $('main')));

  const t = await loadTiers('tiers.json');
  state.tiers = t.tiers;
  state.tiersError = t.error;

  const urlParams = paramsFromLocation(location);
  const fromUrl = urlParams.rpc || urlParams.rpc2 || urlParams.registry || urlParams.chain ? validateSettings(urlParams) : null;
  const saved = FRAMED ? null : loadSaved(); // never trust (or auto-connect from) stored settings inside a frame
  document.documentElement.setAttribute('data-ready', '1');
  installReevaluation({ reevaluate: reevaluateStatus });
  const boot = $('boot-msg');
  if (boot) boot.remove();
  if (fromUrl && fromUrl.value) {
    state.urlErrors = null;
    fillForm(inputs, notes, fromUrl.value, true);
    startConnect(fromUrl.value, 'url');
  } else {
    state.urlErrors = fromUrl ? fromUrl.errors : null;
    if (fromUrl) setChildren($('status'), urlErrorsBanner());
    if (saved) {
      fillForm(inputs, notes, saved, false);
      startConnect(saved, 'saved');
    } else if (!fromUrl) {
      setChildren($('status'), el('p', { text: 'Enter an RPC URL (and, for a green verdict, a second independent one), a registry address and the chain ID, then connect. Nothing is sent anywhere except JSON-RPC reads to the URLs you enter.' }));
    }
    if (!saved && parseRoute().name === 'certificate') renderRoute();
  }
}

main().catch((e) => {
  const boot = $('boot-msg');
  if (boot) {
    boot.textContent = 'Startup failed: ' + describeFailure(e);
    boot.className = 'banner banner-red';
  }
});
