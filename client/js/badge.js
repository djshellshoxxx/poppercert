// badge.js - embeddable text badge. badge.html?registry=0x..&chain=<id>&rpc=<url>[&rpc2=<url>]&bond=<id>.
//
// A badge is a claim made on someone else's page, so it is deliberately conservative:
//  * "registry: 0 admin keys (verifier/vault not covered)" appears ONLY when the registry's locally hashed runtime code
//    matches a pinned entry in tiers.json AND the bond's verifier AND vault are both listed there AND no warning or error
//    flag of any kind is present AND the connection itself is green. It says nothing about what the verifier or the vault
//    will do;
//  * the badge never has a severity table of its own: every flag the full client can raise (assess.js FLAGS) is written into
//    the text with the SAME severity the full client gives it (red -> bad, amber -> warn), so a flag can never be red in the
//    client and invisible here. This includes CLAIM_TARGET_CHANGED, CLAIM_UNDECODED and CLAIM_UNVALIDATED;
//  * RPCs that arrive in the badge URL are chosen by whoever wrote the link: unless they are saved by the viewer or
//    allow-listed in tiers.json rpcs[] the badge is at most amber and says "RPC from link";
//  * for an unvetted vault no token symbol and no formatted amount is printed, only raw units and the short asset address;
//  * a second line always says where the data came from: short RPC host(s), chain id, registry, block number and age; a
//    single RPC is "single source" (amber), two disagreeing RPCs are red, stale data is amber;
//  * the link goes to the LOCAL client (relative URL), never to a hosted copy.
// Licence: MIT.

import { el, setChildren, localLink } from './dom.js';
import { RpcClient } from './rpc.js';
import { RegistryReader, describeFailure } from './registry.js';
import { Sources, SourceDisagreement, assessConnection, hostKey } from './sources.js';
import { loadTiers, classifyRpcTrust, claimLoadOpts, classifyRegistry } from './tiers.js';
import { assessRegistry, assessBond, FLAGS, BADGE_LEVEL, severityOf, drawdownLevel } from './assess.js';
import { validateSettings, paramsFromLocation, loadSaved } from './config.js';
import { compactUnits, formatDays, parseBondId, sanitizeText } from './format.js';
import { shortAddress, toChecksumAddress } from './address.js';
import { rawAmountText, rpcHostLabel } from './display.js';
import { STATE, stateName } from './metrics.js';
import { nowSecondsOf } from './status.js';

const SEP = ' · ';
const RANK = { ok: 0, warn: 1, bad: 2 };
const worse = (a, b) => (RANK[b] > RANK[a] ? b : a);
const ZERO_ADMIN = 'registry: 0 admin keys (verifier/vault not covered)';

/** Is this connection reason "the RPCs came from the link"? (reasons carry a code; the text is a fallback) */
const isLinkReason = (r) => r.code === 'RPC_FROM_LINK' || /^RPCs come from the link/.test(r.text || '');

/**
 * Badge level of one assess flag: its severity from the shared table (assess.js severityOf: the flag's own `level` if it has
 * one, else the table's; the full client's chips read the very same function) mapped to the badge's words (BADGE_LEVEL).
 * A bare DRAWDOWN code is dynamic: red from 10% (assess.js drawdownLevel).
 */
function flagLevel(f, view) {
  const dynamic = !f.level && f.code === 'DRAWDOWN' && view.metrics && typeof view.metrics.drawdownBps === 'bigint' ? drawdownLevel(view.metrics.drawdownBps) : undefined;
  return BADGE_LEVEL[severityOf(f.code, f.level || dynamic)];
}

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
  if (s.conn.reasons.some(isLinkReason)) bits.push('rpc from link, not verified by you');
  if (s.tiersError) bits.push(sanitizeText(s.tiersError, 120));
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
  // RPCs that came from the link are not verified by the viewer: at most amber, and it says so in every outcome.
  const fromLink = !!source && source.conn.reasons.some(isLinkReason);
  const linkTag = fromLink ? SEP + 'RPC from link' : '';

  const b = view.bond;
  if (!b) return done('bond #' + bondId + ' unreadable: ' + sanitizeText((view.errors || []).join('; '), 80) + linkTag, 'bad');
  if (b.state === STATE.NONE) return done('bond #' + bondId + ' not found' + linkTag, 'bad');
  if (b.state === STATE.FALSIFIED) return done('bond #' + bondId + ' FALSIFIED' + linkTag, 'bad');
  if (b.state === STATE.WITHDRAWN) return done('bond #' + bondId + ' withdrawn' + linkTag, 'warn');

  const a = view.assess;
  // Registry flags and bond flags alike, keyed by code (the severity table in assess.js decides what each one means).
  const all = [...(regAssess.flags || []), ...a.flags];
  const byCode = new Map(all.map((f) => [f.code, f]));
  const vaultKnown = !!a.vault.known;
  const verifierKnown = !!a.verifier.known;
  const vaultTrouble = ['UNVETTED_VAULT', 'VAULT_VIEW_FAILED', 'TOKEN_METADATA', 'NO_VAULT_CODE', 'VAULT_CODE_UNAVAILABLE', 'VAULT_DELEGATED']
    .some((c) => byCode.has(c));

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

  if (fromLink) {
    parts.push('RPC from link');
    bump('warn');
  }

  // A registry that is not known but raised no flag of its own (a caller that only passes `known`) is still unverified.
  if (!regAssess.known && !byCode.has('UNKNOWN_REGISTRY') && !byCode.has('NO_REGISTRY_CODE') && !byCode.has('CODE_UNAVAILABLE')) {
    parts.push(FLAGS.UNKNOWN_REGISTRY.badge);
    bump('bad');
  }
  // Every flag, in the severity table's order, with the table's wording and the flag's own severity. info flags only ever
  // add their words (never change the level); a flag whose wording is null is silent by declaration (info only).
  for (const code of Object.keys(FLAGS)) {
    const f = byCode.get(code);
    if (!f) continue;
    if (FLAGS[code].badge) parts.push(FLAGS[code].badge);
    bump(flagLevel(f, view));
  }
  // A flag this build does not know about must never be invisible.
  for (const f of all) {
    if (Object.prototype.hasOwnProperty.call(FLAGS, f.code)) continue;
    parts.push('UNRECOGNISED FLAG ' + sanitizeText(String(f.code), 30));
    bump(worse('warn', flagLevel(f, view)));
  }

  // The only positive statement the badge makes: the registry, the verifier AND the vault are all pinned, NO warning or
  // error flag of any kind is present, and the connection itself is green.
  const anyProblem = all.some((f) => flagLevel(f, view) !== 'ok');
  if (regAssess.known && verifierKnown && vaultKnown && !anyProblem && connLevel === 'ok') parts.push(ZERO_ADMIN);

  return done(parts.join(SEP), level);
}

/**
 * Load one bond for the badge: from every endpoint (two must agree), WITH the claim checks (claimParams decoded and sent to the
 * verifier's validateClaim, kind from the hardcoded Phase-1 table or tiers.json), then assessed. Without the claim options the
 * badge would never see CLAIM PARAMS REJECTED / CLAIM TARGET CHANGED / CLAIM NOT VALIDATED. Exported so a test can drive it.
 */
export async function loadBadgeView(sources, tiers, chainId, bondId) {
  const [view] = await sources.loadBonds([bondId], claimLoadOpts(tiers));
  if (view.bond && view.bond.state !== STATE.NONE) {
    const regCode = sources.registryCode;
    const regEntry = regCode && regCode.size > 0 ? classifyRegistry(tiers, { chainId, address: sources.registry, codehash: regCode.hash }).entry : null;
    const opts = regEntry && regEntry.forcedInclusionSeconds ? { forcedInclusionSeconds: regEntry.forcedInclusionSeconds } : {};
    view.assess = assessBond(tiers, chainId, view, { ...opts, registry: sources.registry });
  }
  return view;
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
    const { tiers, error: tiersError } = await loadTiers('tiers.json');
    const readers = [new RegistryReader(new RpcClient(value.rpc), value.registry)];
    if (value.rpc2) readers.push(new RegistryReader(new RpcClient(value.rpc2), value.registry));
    const sources = new Sources(readers);
    const info = await sources.connect();
    if (info.chainId !== value.chainId) return show('badge: chain mismatch (the RPC reports chain ' + info.chainId + ')', 'bad', 'rpc ' + hosts.join(' + '), link, bondId);
    const regAssess = assessRegistry(tiers, { chainId: info.chainId, address: value.registry, code: info.registryCode });
    // URL RPCs are "from the link" unless the viewer saved them locally or tiers.json rpcs[] lists them. They are never saved here.
    const saved = loadSaved();
    const savedUrls = saved ? [saved.rpc, saved.rpc2].filter(Boolean) : [];
    const rpcClass = [value.rpc, value.rpc2].filter(Boolean).map((u) => ({ url: rpcHostLabel(u), ...classifyRpcTrust(tiers, u, info.chainId, savedUrls) }));
    const conn = assessConnection({
      info, settings: value, regAssess, rpcClass, nowSeconds: nowSecondsOf(Date.now()), tiersProblem: !!tiersError || tiers.warnings.length > 0,
      sameHost: !!value.rpc2 && hostKey(value.rpc) === hostKey(value.rpc2),
    });
    const source = { conn, hosts, chainId: info.chainId, registry: value.registry, block: info.block.number, ...(tiersError ? { tiersError } : {}) };
    if (info.agreement.level === 'red') return show('badge: RPC SOURCES DISAGREE - nothing is shown', 'bad', sourceLine(source), link, bondId);
    const view = await loadBadgeView(sources, tiers, info.chainId, bondId);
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
