// badge.js - embeddable text badge. badge.html?registry=0x..&chain=<id>&rpc=<url>[&rpc2=<url>]&bond=<id>.
//
// A badge is a claim made on someone else's page, so it is deliberately conservative:
//  * "registry: 0 admin keys (verifier/vault not covered)" appears ONLY when the registry's locally hashed runtime code
//    matches a pinned entry in tiers.json AND the bond's verifier AND vault are both listed there. It says nothing about
//    what the verifier or the vault will do.
//  * an unvetted or misbehaving vault, a vault whose value cannot be read, token metadata problems, an unaudited verifier,
//    an invalid claim, and insider-provable / flip-contestable verifiers are written into the text;
//  * for an unvetted vault no token symbol and no formatted amount is printed, only raw units and the short asset address;
//  * a second line always says where the data came from: short RPC host(s), chain id, registry, block number and age; a
//    single RPC is "single source" (amber), two disagreeing RPCs are red, stale data is amber;
//  * the link goes to the LOCAL client (relative URL), never to a hosted copy.
// Licence: MIT.

import { el, setChildren, localLink } from './dom.js';
import { RpcClient } from './rpc.js';
import { RegistryReader, describeFailure } from './registry.js';
import { Sources, SourceDisagreement, assessConnection, hostKey } from './sources.js';
import { loadTiers, classifyRpc } from './tiers.js';
import { assessRegistry, assessBond } from './assess.js';
import { validateSettings, paramsFromLocation } from './config.js';
import { compactUnits, formatDays, parseBondId, sanitizeText } from './format.js';
import { shortAddress, toChecksumAddress } from './address.js';
import { rawAmountText, rpcHostLabel } from './display.js';
import { STATE, stateName } from './metrics.js';

const SEP = ' · ';
const RANK = { ok: 0, warn: 1, bad: 2 };
const worse = (a, b) => (RANK[b] > RANK[a] ? b : a);

/** Relative link to this client's bond view (never a hosted URL). */
export function localBondLink(settings, bondId) {
  const p = new URLSearchParams();
  p.set('rpc', settings.rpc);
  if (settings.rpc2) p.set('rpc2', settings.rpc2);
  p.set('registry', settings.registry);
  p.set('chain', settings.chainId.toString());
  return 'index.html?' + p.toString() + '#/bond/' + bondId;
}

/**
 * The provenance line: chain, registry, RPC host(s), block and age.
 * @param {{conn: {level: string, age: {text: string}}, hosts: string[], chainId: bigint, registry: string, block: bigint}} s
 */
export function sourceLine(s) {
  const bits = ['chain ' + s.chainId, 'registry ' + shortAddress(toChecksumAddress(s.registry)), 'rpc ' + s.hosts.map((h) => sanitizeText(h, 60)).join(' + '), 'block ' + s.block + ', ' + s.conn.age.text];
  if (s.conn.reasons.some((r) => r.text.startsWith('SINGLE SOURCE'))) bits.push('single source');
  return bits.join(SEP);
}

/**
 * Pure: compute badge text and severity from loaded data.
 * @param {{regAssess: {known: boolean}, view: object, bondId: bigint, source?: object}} p `source` = {conn, hosts, chainId, registry, block}
 * @returns {{text: string, level: 'ok'|'warn'|'bad', detail: string}}
 */
export function badgeFor({ regAssess, view, bondId, source }) {
  const detail = source ? sourceLine(source) : '';
  // Connection verdict: red -> bad, amber (single source, stale, unlisted RPC, ...) -> at least warn.
  const connLevel = !source ? 'warn' : source.conn.level === 'red' ? 'bad' : source.conn.level === 'amber' ? 'warn' : 'ok';
  const done = (text, level) => ({ text, level: worse(level, connLevel), detail });

  const b = view.bond;
  if (!b) return done('bond #' + bondId + ' unreadable: ' + sanitizeText((view.errors || []).join('; '), 80), 'bad');
  if (b.state === STATE.NONE) return done('bond #' + bondId + ' not found', 'bad');
  if (b.state === STATE.FALSIFIED) return done('bond #' + bondId + ' FALSIFIED', 'bad');
  if (b.state === STATE.WITHDRAWN) return done('bond #' + bondId + ' withdrawn', 'warn');

  const a = view.assess;
  const flags = new Set(a.flags.map((f) => f.code));
  const vaultKnown = !!a.vault.known;
  const verifierKnown = !!a.verifier.known;
  const vaultTrouble = ['UNVETTED_VAULT', 'VAULT_VIEW_FAILED', 'TOKEN_METADATA', 'NO_VAULT_CODE', 'VAULT_CODE_UNAVAILABLE'].some((c) => flags.has(c));

  const parts = [];
  let level = 'ok';
  const bump = (l) => {
    level = worse(level, l);
  };

  // Amount: only a vetted vault with sane token metadata gets a formatted amount and a symbol.
  const t = view.token || { asset: null, decimals: null, symbol: null };
  if (vaultKnown && !vaultTrouble && t.decimals !== null && t.decimals !== undefined) {
    parts.push(compactUnits(b.principalAssets, t.decimals) + ' ' + (t.symbol || shortAddress(t.asset)) + ' bonded');
  } else {
    parts.push(rawAmountText(t, b.principalAssets) + ' bonded');
  }
  const days = formatDays(view.metrics.daysUnbrokenSeconds);
  parts.push((days.startsWith('<') ? days : days.replace(/\.\d+$/, '')) + ' days unbroken'); // "<0.1" stays as is
  if (b.state === STATE.UNBONDING) {
    parts.push('UNBONDING');
    bump('warn');
  }

  if (!regAssess.known) {
    parts.push('unverified registry');
    bump('bad');
  }
  if (flags.has('UNAUDITED_VERIFIER') || flags.has('NO_VERIFIER_CODE') || flags.has('VERIFIER_CHANGED')) {
    parts.push('UNAUDITED VERIFIER');
    bump('bad');
  }
  if (flags.has('VERIFIER_CODE_UNAVAILABLE')) {
    parts.push('VERIFIER CODE UNAVAILABLE');
    bump('warn');
  }
  if (flags.has('CLAIM_INVALID')) {
    parts.push('CLAIM PARAMS REJECTED');
    bump('bad');
  }
  if (flags.has('NO_VAULT_CODE')) {
    parts.push('NO VAULT CODE');
    bump('bad');
  }
  if (flags.has('VAULT_CODE_UNAVAILABLE')) {
    parts.push('VAULT CODE UNAVAILABLE');
    bump('warn');
  }
  if (flags.has('UNVETTED_VAULT')) {
    parts.push('UNVETTED VAULT');
    bump('warn');
  }
  if (flags.has('VAULT_VIEW_FAILED')) {
    parts.push('VAULT VALUE UNKNOWN');
    bump('bad');
  }
  if (flags.has('TOKEN_METADATA')) {
    parts.push('TOKEN METADATA PROBLEM');
    bump('warn');
  }
  if (flags.has('DRAWDOWN')) {
    parts.push('DRAWDOWN');
    bump(view.metrics.drawdownBps >= 1000n ? 'bad' : 'warn');
  }
  if (flags.has('INSIDER_PROVABLE')) {
    parts.push('INSIDER-PROVABLE');
    bump('warn');
  }
  if (flags.has('FLIP_CONTESTABLE')) {
    parts.push('FLIP-CONTESTABLE');
    bump('warn');
  }
  // The only positive statement the badge makes, and only when the registry, the verifier AND the vault are all pinned.
  if (regAssess.known && verifierKnown && vaultKnown) parts.push('registry: 0 admin keys (verifier/vault not covered)');

  return done(parts.join(SEP), level);
}

async function run() {
  const out = document.getElementById('badge');
  const show = (text, level, detail = '', href = null, bondId = null) => {
    setChildren(out, el('span', { class: 'badge badge-' + level, text }), detail ? el('div', { class: 'badge-detail muted', text: detail }) : '', href ? el('div', { class: 'badge-detail' }, localLink('open in this client (bond #' + bondId + ')', href)) : '');
    document.documentElement.setAttribute('data-ready', '1');
  };
  const params = paramsFromLocation(location);
  const { value, errors } = validateSettings(params);
  if (!value) return show('badge: ' + errors[0], 'bad');
  const bondId = parseBondId(params.bond || '');
  if (bondId === null) return show('badge: missing or invalid bond id', 'bad');
  const link = localBondLink(value, bondId);
  const hosts = [rpcHostLabel(value.rpc), ...(value.rpc2 ? [rpcHostLabel(value.rpc2)] : [])];
  try {
    const tiers = (await loadTiers('tiers.json')).tiers;
    const readers = [new RegistryReader(new RpcClient(value.rpc), value.registry)];
    if (value.rpc2) readers.push(new RegistryReader(new RpcClient(value.rpc2), value.registry));
    const sources = new Sources(readers);
    const info = await sources.connect();
    if (info.chainId !== value.chainId) return show('badge: chain mismatch (the RPC reports chain ' + info.chainId + ')', 'bad', 'rpc ' + hosts.join(' + '), link, bondId);
    const regAssess = assessRegistry(tiers, { chainId: info.chainId, address: value.registry, code: info.registryCode });
    const rpcClass = [value.rpc, value.rpc2].filter(Boolean).map((u) => ({ url: rpcHostLabel(u), ...classifyRpc(tiers, u, info.chainId) }));
    const conn = assessConnection({
      info, settings: value, regAssess, rpcClass, nowSeconds: BigInt(Math.floor(Date.now() / 1000)), tiersProblem: tiers.warnings.length > 0,
      sameHost: !!value.rpc2 && hostKey(value.rpc) === hostKey(value.rpc2),
    });
    const source = { conn, hosts, chainId: info.chainId, registry: value.registry, block: info.block.number };
    if (info.agreement.level === 'red') return show('badge: RPC SOURCES DISAGREE - nothing is shown', 'bad', sourceLine(source), link, bondId);
    const kindOf = (h) => {
      const e = tiers.verifiers.find((x) => x.codehash === h);
      return e ? e.claimKind : null;
    };
    const [view] = await sources.loadBonds([bondId], { claimKindOf: kindOf });
    if (view.bond && view.bond.state !== STATE.NONE) view.assess = assessBond(tiers, info.chainId, view);
    const b = badgeFor({ regAssess, view, bondId, source });
    show(b.text, b.level, b.detail, link, bondId);
    out.setAttribute('title', 'state: ' + (view.bond ? stateName(view.bond.state) : '?'));
  } catch (e) {
    // Two endpoints that disagree: say so plainly. Nothing from either of them is shown.
    const text = e instanceof SourceDisagreement ? 'badge: RPC SOURCES DISAGREE - nothing is shown' : 'badge: ' + describeFailure(e);
    show(text, 'bad', 'rpc ' + hosts.join(' + '), link, bondId);
  }
}

if (typeof document !== 'undefined' && document.getElementById('badge')) run();
