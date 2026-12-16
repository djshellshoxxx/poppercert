// app.js - controller: settings form, connection, hash routing (#/, #/bond/<id>, #/hunt), error display.
// Read-only: the only network traffic is JSON-RPC reads to the user-supplied endpoint plus same-origin tiers.json.
// Licence: MIT.

import { el, setChildren, chip, banners } from './dom.js';
import { RpcClient, RpcError } from './rpc.js';
import { RegistryReader, describeFailure } from './registry.js';
import { loadTiers, EMPTY_TIERS } from './tiers.js';
import { assessRegistry } from './assess.js';
import { validateSettings, paramsFromLocation, loadSaved, save, clearSaved } from './config.js';
import { toChecksumAddress } from './address.js';
import { formatTimestamp, formatDuration, parseBondId, sanitizeText } from './format.js';
import { renderList, renderListSkeleton, renderDetail, renderHunt, decorate, PAGE_SIZE } from './views.js';

const $ = (id) => document.getElementById(id);

const state = {
  settings: null, // {rpc, registry, chainId}
  source: '', // 'url' | 'saved' | 'form'
  reader: null,
  info: null,
  tiers: EMPTY_TIERS,
  tiersError: null,
  regAssess: null,
  seq: 0,
};

/* ------------------------------------------------------------------ settings form */

function buildForm() {
  const inputs = {
    rpc: el('input', { id: 'in-rpc', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: 'https://... or http://localhost:8545' }),
    registry: el('input', { id: 'in-registry', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x... PopperRegistry' }),
    chain: el('input', { id: 'in-chain', type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: 'e.g. 8453' }),
  };
  const errors = el('div', { id: 'form-errors', role: 'alert' });
  const field = (label, input, help) => el('div', { class: 'field' }, el('label', { for: input.getAttribute('id'), text: label }), input, el('small', { class: 'muted', text: help }));
  const form = el('form', { id: 'settings', on: { submit: (e) => { e.preventDefault(); submitForm(inputs, errors); } } },
    field('JSON-RPC URL', inputs.rpc, 'Your own node or a public RPC. This is the only server the page talks to.'),
    field('Registry address', inputs.registry, 'The PopperRegistry deployment to read.'),
    field('Expected chain ID', inputs.chain, 'Decimal or 0x. The RPC must report exactly this chain.'),
    el('div', { class: 'actions' },
      el('button', { type: 'submit', text: 'Connect and save' }),
      el('button', { type: 'button', text: 'Forget saved settings', on: { click: () => { clearSaved(); setChildren(errors, el('p', { class: 'muted', text: 'Saved settings removed.' })); } } }),
    ),
    errors,
  );
  return { form, inputs };
}

function submitForm(inputs, errors) {
  const { value, errors: errs } = validateSettings({ rpc: inputs.rpc.value, registry: inputs.registry.value, chain: inputs.chain.value });
  if (!value) {
    setChildren(errors, el('ul', { class: 'banner banner-red' }, errs.map((e) => el('li', { text: e }))));
    return;
  }
  setChildren(errors);
  try {
    save(value);
  } catch (_) {
    setChildren(errors, el('p', { class: 'muted', text: 'Could not save settings (storage unavailable); continuing without saving.' }));
  }
  startConnect(value, 'form');
}

function fillForm(inputs, v) {
  inputs.rpc.value = v ? v.rpc : '';
  inputs.registry.value = v ? v.registry : '';
  inputs.chain.value = v ? v.chainId.toString() : '';
}

/* ------------------------------------------------------------------ connection */

async function startConnect(settings, source) {
  const seq = ++state.seq;
  state.settings = settings;
  state.source = source;
  state.reader = null;
  state.info = null;
  state.regAssess = null;
  setChildren($('status'), el('p', { role: 'status', text: 'Connecting to ' + hostOf(settings.rpc) + ' ...' }));
  setChildren($('main'));
  try {
    const reader = new RegistryReader(new RpcClient(settings.rpc), settings.registry);
    const info = await reader.connect();
    if (seq !== state.seq) return; // superseded
    state.reader = reader;
    state.info = info;
    state.regAssess = assessRegistry(state.tiers, { chainId: info.chainId, address: settings.registry, code: info.registryCode });
    renderStatus();
    await renderRoute();
  } catch (e) {
    if (seq !== state.seq) return;
    setChildren($('status'), el('div', { class: 'banner banner-red', role: 'alert' }, el('strong', { text: 'Could not connect: ' }), describeFailure(e)));
  }
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch (_) {
    return sanitizeText(url, 60);
  }
}

function chainMismatch() {
  return state.info && state.info.chainId !== state.settings.chainId;
}

function renderStatus() {
  const { settings, info, regAssess } = state;
  const srcNote = { url: 'from the page URL (not saved)', saved: 'from this browser\'s saved settings', form: 'from the form (saved in this browser)' }[state.source];
  const mismatch = chainMismatch();
  const inUse = el('dl', { class: 'inuse' },
    kv('RPC in use', settings.rpc),
    kv('Registry in use', toChecksumAddress(settings.registry)),
    kv('Chain', 'expected ' + settings.chainId + ', RPC reports ' + info.chainId + ' ', mismatch ? chip('MISMATCH', 'red') : chip('OK', 'ok')),
    kv('Chain time', formatTimestamp(info.block.timestamp) + ' (block ' + info.block.number + ')' + wallDrift(info.block.timestamp)),
    kv('Registry code', info.registryCode ? info.registryCode.size + ' bytes, keccak256 ' + info.registryCode.hash : 'unavailable'),
    kv('Bonds', info.bondCount === null ? 'unavailable (' + info.bondCountError + ')' : String(info.bondCount)),
    kv('Settings source', srcNote),
  );
  const flags = [...regAssess.flags];
  if (mismatch) flags.unshift({ level: 'red', code: 'CHAIN_MISMATCH', text: 'CHAIN MISMATCH - the RPC reports chain ' + info.chainId + ' but you expected ' + settings.chainId + '. Nothing is loaded; fix the settings.' });
  if (info.bondCount === null && !regAssess.flags.some((f) => f.code === 'NO_REGISTRY_CODE')) flags.push({ level: 'red', code: 'NOT_A_REGISTRY', text: 'bondCount() failed: this address does not behave like a PopperRegistry.' });
  if (state.tiersError) flags.push({ level: 'amber', code: 'TIERS', text: state.tiersError });
  setChildren($('status'), inUse, ...banners(flags));
}

function wallDrift(chainTs) {
  const drift = BigInt(Math.floor(Date.now() / 1000)) - chainTs;
  const abs = drift < 0n ? -drift : drift;
  return abs > 3600n ? ' - differs from your clock by ' + formatDuration(abs) + ' (all time figures use chain time)' : '';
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
  const p = /^[1-9][0-9]{0,9}$/.test(q.get('page') || '') ? Number(q.get('page')) : 1;
  return { name: 'list', page: p };
}

async function renderRoute() {
  const main = $('main');
  if (!state.reader || chainMismatch()) {
    setChildren(main);
    return;
  }
  const seq = state.seq;
  const route = parseRoute();
  const ctx = { reader: state.reader, info: state.info, settings: state.settings, tiers: state.tiers, regAssess: state.regAssess };
  const nav = el('nav', { 'aria-label': 'Sections' }, navLink('Bonds', '#/'), ' | ', navLink('How to hunt', '#/hunt'));
  try {
    if (route.name === 'hunt') {
      setChildren(main, nav, el('h2', { id: 'view-title', tabindex: -1, text: 'How to hunt' }), renderHunt(ctx));
    } else if (route.name === 'bond') {
      if (route.id === null) {
        setChildren(main, nav, el('p', { class: 'banner banner-amber', text: 'Invalid bond id in the URL.' }));
        return;
      }
      setChildren(main, nav, renderListSkeleton());
      const [view] = decorate(ctx, await state.reader.loadBonds([route.id]));
      if (seq !== state.seq) return;
      setChildren(main, nav, renderDetail(ctx, view));
    } else {
      await renderListView(ctx, nav, route.page, seq);
    }
  } catch (e) {
    if (seq !== state.seq) return;
    setChildren(main, nav, el('div', { class: 'banner banner-red', role: 'alert' }, el('strong', { text: 'Load failed: ' }), describeFailure(e)));
  }
  const t = $('view-title');
  if (t) t.focus();
}

async function renderListView(ctx, nav, page, seq) {
  const main = $('main');
  const count = state.info.bondCount;
  if (count === null) {
    setChildren(main, nav, el('p', { class: 'banner banner-red', text: 'Cannot list bonds: bondCount() is unavailable.' }));
    return;
  }
  setChildren(main, nav, el('h2', { id: 'view-title', tabindex: -1, text: 'Bonds' }));
  if (count === 0n) {
    main.append(el('p', { text: 'This registry has no bonds yet.' }));
    return;
  }
  const size = BigInt(PAGE_SIZE);
  const pages = Number((count + size - 1n) / size > 1_000_000_000n ? 1_000_000_000n : (count + size - 1n) / size);
  const p = Math.min(Math.max(page, 1), pages);
  const first = BigInt(p - 1) * size + 1n; // ids 1..bondCount, ascending
  const last = first + size - 1n > count ? count : first + size - 1n;
  const ids = [];
  for (let i = first; i <= last; i++) ids.push(i);
  main.append(renderListSkeleton());
  const views = decorate(ctx, await state.reader.loadBonds(ids));
  if (seq !== state.seq) return;
  main.lastChild.replaceWith(renderList(ctx, views, p, pages, count));
}

function navLink(text, href) {
  const a = el('a', { text });
  a.setAttribute('href', href);
  return a;
}

/* ------------------------------------------------------------------ boot */

async function main() {
  const { form, inputs } = buildForm();
  setChildren($('settings-host'), form);
  $('refresh').addEventListener('click', () => state.settings && startConnect(state.settings, state.source));
  window.addEventListener('hashchange', () => renderRoute());

  const t = await loadTiers('tiers.json');
  state.tiers = t.tiers;
  state.tiersError = t.error;

  const urlParams = paramsFromLocation(location);
  const fromUrl = urlParams.rpc || urlParams.registry || urlParams.chain ? validateSettings(urlParams) : null;
  const saved = loadSaved();
  document.documentElement.setAttribute('data-ready', '1');
  const boot = $('boot-msg');
  if (boot) boot.remove();
  if (fromUrl && fromUrl.value) {
    fillForm(inputs, fromUrl.value);
    startConnect(fromUrl.value, 'url');
  } else {
    if (fromUrl) setChildren($('status'), el('ul', { class: 'banner banner-red' }, fromUrl.errors.map((e) => el('li', { text: 'URL settings: ' + e }))));
    if (saved) {
      fillForm(inputs, saved);
      startConnect(saved, 'saved');
    } else if (!fromUrl) {
      setChildren($('status'), el('p', { text: 'Enter an RPC URL, a registry address and the chain ID, then connect. Nothing is sent anywhere except JSON-RPC reads to the URL you enter.' }));
    }
  }
}

main().catch((e) => {
  const boot = $('boot-msg');
  if (boot) {
    boot.textContent = 'Startup failed: ' + (e && e.message ? e.message : String(e));
    boot.className = 'banner banner-red';
  }
});
