import { bondCount, loadBond, capitalDays, daysUnbroken, liveCodehash } from './registry.js';
import { getBlockTimestamp, chainId } from './rpc.js';
import { tierForVerifier, tierForVault } from './tiers.js';
import { formatUnits, shortAddr, formatTime, parseHash } from './format.js';

const $ = (id) => document.getElementById(id);
const LS = { rpc: 'popper.rpc', registry: 'popper.registry', decimals: 'popper.decimals' };
let tiers = { verifiers: [], vaults: [] };

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else e.setAttribute(k, v);
  }
  for (const k of kids) e.append(k);
  return e;
}

function setStatus(msg, isErr = false) {
  const s = $('status');
  s.textContent = msg;
  s.className = isErr ? 'err' : '';
}

function badge(text, cls) {
  return el('span', { class: 'badge ' + cls }, text);
}

function row(label, value) {
  const v = typeof value === 'string' ? document.createTextNode(value) : value;
  return el('tr', {}, el('th', {}, label), el('td', {}, v));
}

async function renderBond(url, registry, id, decimals, now) {
  const b = await loadBond(url, registry, id);
  const live = await liveCodehash(url, b.verifier);
  const vt = tierForVerifier(tiers, b.verifierCodehash);
  const vaultTier = tierForVault(tiers, b.vault);
  const codeMismatch = live !== b.verifierCodehash;

  const card = el('section', { class: 'bond', id: `bond-${id}` });
  card.append(el('h2', {}, `Bond #${id} `, badge(b.stateName, 'state-' + b.stateName.toLowerCase())));
  if (b.isChallenged) card.append(badge('CHALLENGED', 'warn'));
  if (b.state === 2) card.append(badge(`UNBONDING until ${formatTime(b.unbondReadyAt)}`, 'warn'));
  if (vt.tier === 0) card.append(el('p', { class: 'danger' }, vt.note));
  if (codeMismatch) card.append(el('p', { class: 'danger' }, 'VERIFIER CODE CHANGED SINCE CREATION: bond cannot be falsified'));
  if (vaultTier.tier === 0) card.append(el('p', { class: 'caution' }, vaultTier.note));

  const t = el('table', {});
  t.append(
    row('Bonded principal', `${formatUnits(b.principalAssets, decimals)} (nominal)`),
    row('Live slashable value', b.slashable.ok ? formatUnits(b.slashable.assets, decimals) : 'vault view failed'),
    row('Survival Capital-Days', formatUnits(capitalDays(b.survivalCapitalSeconds, decimals), 0, 0)),
    row('Days unbroken', String(daysUnbroken(b, now))),
    row('Claimant', shortAddr(b.claimant)),
    row('Verifier', `${vt.name} (${shortAddr(b.verifier)})`),
    row('Verifier codehash', b.verifierCodehash),
    row('Vault', `${vaultTier.name} (${shortAddr(b.vault)})`),
    row('Hunter commit deposit', `${formatUnits(b.commitDepositWei, 18, 6)} ETH`),
    row('Unbonding period', `${b.unbondingPeriod / 86400} days`),
    row('Slash tranche', `${b.trancheBps / 100}% ${b.trancheRecipient === '0x' + '0'.repeat(40) ? '(burned)' : '-> ' + shortAddr(b.trancheRecipient)}`),
    row('Spec hash', b.specHash),
    row('Created', formatTime(b.createdAt)),
    row('Admin keys', '0 (none exist in the registry)'),
  );
  card.append(t);
  return card;
}

async function refresh() {
  const url = $('rpc').value.trim();
  const registry = $('registry').value.trim();
  const decimals = Number($('decimals').value);
  const out = $('out');
  out.replaceChildren();
  try {
    if (!/^https?:\/\//.test(url)) throw new Error('Enter an RPC URL (you supply it; nothing is hosted).');
    if (!/^0x[0-9a-fA-F]{40}$/.test(registry)) throw new Error('Enter the registry address.');
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error('Decimals must be 0..36.');
    localStorage.setItem(LS.rpc, url);
    localStorage.setItem(LS.registry, registry);
    localStorage.setItem(LS.decimals, String(decimals));

    setStatus('Reading chain...');
    const [cid, now, count] = await Promise.all([chainId(url), getBlockTimestamp(url), bondCount(url, registry)]);
    const { bond } = parseHash(location.hash);
    const ids = bond ? [bond] : Array.from({ length: Math.min(count, 50) }, (_, i) => count - i);
    setStatus(`chain ${cid} | ${count} bond(s)${bond ? ` | showing #${bond}` : ''}`);
    for (const id of ids) out.append(await renderBond(url, registry, id, decimals, now));
    if (!ids.length) out.append(el('p', {}, 'No bonds yet.'));
  } catch (e) {
    setStatus(e.message, true);
  }
}

async function init() {
  try {
    tiers = await (await fetch('./data/tiers.json')).json();
  } catch {
    /* tier file missing: everything renders as unverified, which is the safe default */
  }
  $('rpc').value = localStorage.getItem(LS.rpc) ?? '';
  $('registry').value = localStorage.getItem(LS.registry) ?? '';
  $('decimals').value = localStorage.getItem(LS.decimals) ?? '6';
  $('controls').addEventListener('submit', (e) => {
    e.preventDefault();
    refresh();
  });
  $('go').addEventListener('click', refresh);
  window.addEventListener('hashchange', refresh);
  if ($('rpc').value && $('registry').value) refresh();
}

init();
