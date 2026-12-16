// badge.js - embeddable text badge: "1.2M mUSD bonded - 342 days unbroken - 0 admin keys".
// badge.html?registry=0x..&chain=<id>&rpc=<url>&bond=<id>. The "0 admin keys" claim is shown ONLY when the
// registry's locally hashed runtime code matches a known canonical entry in tiers.json; otherwise the badge
// says "unverified registry". An unknown verifier is also called out, since "bonded" means nothing if the bond
// can never be falsified. Licence: MIT.

import { el, setChildren } from './dom.js';
import { RpcClient } from './rpc.js';
import { RegistryReader, describeFailure } from './registry.js';
import { loadTiers } from './tiers.js';
import { assessRegistry, assessBond } from './assess.js';
import { validateSettings, paramsFromLocation } from './config.js';
import { compactUnits, formatDays, parseBondId, sanitizeText } from './format.js';
import { STATE, stateName } from './metrics.js';

const SEP = ' · ';

/**
 * Pure: compute badge parts and severity from loaded data.
 * @returns {{text: string, level: 'ok'|'warn'|'bad'}}
 */
export function badgeFor({ regAssess, view, bondId }) {
  const parts = [];
  let level = 'ok';
  const b = view.bond;
  if (!b) return { text: 'bond #' + bondId + ' unreadable: ' + sanitizeText(view.errors.join('; '), 80), level: 'bad' };
  if (b.state === STATE.NONE) return { text: 'bond #' + bondId + ' not found', level: 'bad' };
  const dec = view.token.decimals;
  const sym = view.token.symbol ? ' ' + sanitizeText(view.token.symbol, 12) : '';
  if (b.state === STATE.FALSIFIED) return { text: 'bond #' + bondId + ' FALSIFIED', level: 'bad' };
  if (b.state === STATE.WITHDRAWN) return { text: 'bond #' + bondId + ' withdrawn', level: 'warn' };
  const bonded = dec === null ? '? units' : compactUnits(b.principalAssets, dec) + sym;
  parts.push(bonded + ' bonded');
  parts.push(formatDays(view.metrics.daysUnbrokenSeconds).replace(/\.\d+$/, '') + ' days unbroken');
  if (b.state === STATE.UNBONDING) {
    parts.push('UNBONDING');
    level = 'warn';
  }
  parts.push(regAssess.known ? '0 admin keys' : 'unverified registry');
  if (!regAssess.known) level = 'bad';
  const flags = view.assess.flags.map((f) => f.code);
  if (flags.includes('UNAUDITED_VERIFIER') || flags.includes('NO_VERIFIER_CODE') || flags.includes('VERIFIER_CHANGED')) {
    parts.push('UNAUDITED VERIFIER');
    level = 'bad';
  }
  if (flags.includes('DRAWDOWN')) {
    parts.push('DRAWDOWN');
    if (level === 'ok') level = 'warn';
  }
  return { text: parts.join(SEP), level };
}

async function run() {
  const out = document.getElementById('badge');
  const show = (text, level) => {
    setChildren(out, el('span', { class: 'badge badge-' + level, text }));
    document.documentElement.setAttribute('data-ready', '1');
  };
  const params = paramsFromLocation(location);
  const { value, errors } = validateSettings(params);
  if (!value) return show('badge: ' + errors[0], 'bad');
  const bondId = parseBondId(params.bond || '');
  if (bondId === null) return show('badge: missing or invalid bond id', 'bad');
  try {
    const tiers = (await loadTiers('tiers.json')).tiers;
    const reader = new RegistryReader(new RpcClient(value.rpc), value.registry);
    const info = await reader.connect();
    if (info.chainId !== value.chainId) return show('badge: chain mismatch', 'bad');
    const regAssess = assessRegistry(tiers, { chainId: info.chainId, address: value.registry, code: info.registryCode });
    const [view] = await reader.loadBonds([bondId]);
    if (view.bond && view.bond.state !== STATE.NONE) view.assess = assessBond(tiers, info.chainId, view);
    const b = badgeFor({ regAssess, view, bondId });
    show(b.text, b.level);
    out.setAttribute('title', 'state: ' + (view.bond ? stateName(view.bond.state) : '?'));
  } catch (e) {
    show('badge: ' + describeFailure(e), 'bad');
  }
}

if (typeof document !== 'undefined' && document.getElementById('badge')) run();
