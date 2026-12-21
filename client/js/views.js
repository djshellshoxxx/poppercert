// views.js - renders the bond list, bond detail and "How to hunt" panels into DOM nodes. All values pass through
// dom.js (text nodes only). `ctx` = {reader, info, settings, tiers, regAssess}. Licence: MIT.

import { el, setChildren, chip, banners, link, downloadJson } from './dom.js';
import {
  formatUnits, formatDays, formatDuration, formatNative, formatPercent, formatTimestamp, rawUnits,
  shortHex, sanitizeText, parseBondId,
} from './format.js';
import { toChecksumAddress, shortAddress, isAddress, parseAddress } from './address.js';
import { REGISTRY_ABI } from './registry-abi.js';
import { assessBond, severityOf, drawdownLevel } from './assess.js';
import { effectiveRisk, effectiveClaimMeta, CLAIM_CLASS_LABELS } from './tiers.js';
import { STATE, stateName, BPS, DEFAULT_SLASH_FEE_BPS, DEFAULT_YIELD_FEE_BPS, computeHunterPayout, unbondingTierNote } from './metrics.js';
import { describeFailure } from './registry.js';
import { SourceDisagreement } from './sources.js';
import {
  commitHashLocal, proofDigestOf, parseHuntInput, crossCheckVector, COMMIT_DOMAIN_HASH,
  buildCommitBackup, parseCommitLookupInput, classifyCommitStatus,
} from './commit.js';
import { bytesToHex, isHex } from './bytes.js';
import { amountText, capitalDaysText, tierName } from './display.js';
import { claimCaveat } from './claims.js';
import { appendTimeline } from './views-timeline.js';
import { STATE_FILTERS, FLAG_FILTERS, LIST_SORTS, filterAndSortViews } from './list-controls.js';
import {
  buildBondActionCommands, validateCreateBondInput, buildCreateBondCommands, buildPullWithdrawCommands,
} from './claimant.js';

export const PAGE_SIZE = 10;

const addr = (a) => (isAddress(a) ? toChecksumAddress(a) : String(a));

/**
 * A chip for an assess flag. Its level is the flag's severity from the one shared table (assess.js severityOf, the same
 * function the badge reads), never a literal in this file, so a flag can not be amber here and red (or info) in the badge.
 * `level` is the flag's own level where it has one (DRAWDOWN is dynamic). Chips that are not flags (state, hunt results,
 * load errors) are built with chip() directly.
 */
const flagChip = (code, text, level) => chip(text, severityOf(code, level));

/** Chips of the bond list's "Flags" column: [flag code, label], in this order, each at the severity of the flag the bond actually carries. */
const LIST_FLAG_CHIPS = [
  ['CHALLENGED', 'CHALLENGED'],
  ['UNBONDING_SOON', 'UNBONDING SOON'],
  ['VERIFIER_CHANGED', 'VERIFIER CHANGED'],
  ['CLAIM_INVALID', 'CLAIM INVALID'],
  ['CLAIM_TARGET_CHANGED', 'CLAIM TARGET CHANGED'],
  ['CLAIM_UNVALIDATED', 'CLAIM UNVALIDATED'],
  ['CLAIM_UNDECODED', 'CLAIM NOT DECODED'],
  ['TOKEN_METADATA', 'TOKEN META'],
  ['PARTIAL_CROSS_CHECK', 'NOT CROSS-CHECKED'],
];

/** Amount of the bond's collateral asset: symbol only if it passed the allow-list, asset address unless the vault is listed. */
function amount(view, v) {
  return amountText(view.token, v, !!(view.assess && view.assess.vault.known));
}

/** Static caveat printed beside every verifier chip: the chip certifies CODE, never the claim. */
function chipCaveat(entry) {
  return entry.audited ? 'verifier code audited; claim semantics NOT verified' : 'verifier code known (not audited); claim semantics NOT verified';
}

/**
 * INSIDER-PROVABLE / FLIP-CONTESTABLE chips of a known verifier: the client's hardcoded risk class of its codehash (js/phase1.js)
 * plus any flags tiers.json adds (it can never remove one; see tiers.js effectiveRisk).
 */
function riskChips(entry) {
  const out = [];
  const risk = entry ? effectiveRisk(entry) : { insiderProvable: false, flipContestable: false };
  if (risk.insiderProvable) out.push(flagChip('INSIDER_PROVABLE', 'INSIDER-PROVABLE'));
  if (risk.flipContestable) out.push(flagChip('FLIP_CONTESTABLE', 'FLIP-CONTESTABLE (spot predicate)'));
  return out.flatMap((c) => [c, ' ']);
}

/** Survival capital-days of a view; for an unvetted vault the short asset address is always appended. */
function capitalDays(view) {
  return capitalDaysText(view.token, view.scs, !!(view.assess && view.assess.vault.known));
}

function codeId(view) {
  const c = view.verifierCode;
  return el('div', { class: 'muted mono wrap', text: 'on-chain ' + shortAddress(view.bond.verifier) + (c ? ' - codehash ' + shortHex(c.hash, 10, 6) : ' - codehash unavailable') });
}

function verifierCell(view) {
  const a = view.assess;
  if (view.verifierCode === null || view.verifierCode === undefined) return el('span', {}, flagChip('VERIFIER_CODE_UNAVAILABLE', 'CODE UNAVAILABLE'), ' retry');
  if (view.verifierCode.size === 0) return flagChip('NO_VERIFIER_CODE', 'NO CODE');
  if (!a.verifier.known) return el('span', {}, flagChip('UNAUDITED_VERIFIER', 'UNAUDITED'), codeId(view));
  const e = a.verifier.entry;
  return el('span', {}, chip(e.audited ? 'AUDITED' : 'KNOWN', 'ok'), ' ' + tierName(e), el('br'), riskChips(e), el('div', { class: 'muted', text: chipCaveat(e) }), codeId(view));
}

function vaultCell(view) {
  const a = view.assess;
  if (view.vaultCode === null || view.vaultCode === undefined) return el('span', {}, flagChip('VAULT_CODE_UNAVAILABLE', 'CODE UNAVAILABLE'), ' retry');
  if (view.vaultCode.size === 0) return flagChip('NO_VAULT_CODE', 'NO CODE');
  if (!a.vault.known) return flagChip('UNVETTED_VAULT', 'UNVETTED');
  return el('span', {}, chip(a.vault.entry.audited ? 'AUDITED' : 'KNOWN', 'ok'), ' ' + tierName(a.vault.entry));
}

function liveCell(view) {
  const b = view.bond;
  if (b.state !== STATE.ACTIVE && b.state !== STATE.UNBONDING) return '-';
  const sl = view.slashable;
  if (!sl || !sl.ok) return flagChip('VAULT_VIEW_FAILED', 'UNAVAILABLE');
  const bits = [amount(view, sl.assets)];
  if (view.metrics.drawdownBps !== null) bits.push(' ', flagChip('DRAWDOWN', 'DRAWDOWN -' + formatPercent(view.metrics.drawdownBps, 10000n), drawdownLevel(view.metrics.drawdownBps)));
  return el('span', {}, bits);
}

function unbrokenCell(view) {
  const m = view.metrics;
  const days = formatDays(m.daysUnbrokenSeconds) + ' d';
  switch (view.bond.state) {
    case STATE.ACTIVE:
      return days;
    case STATE.UNBONDING:
      return el('span', {},
        'frozen ' + days,
        el('br'),
        m.settleReady ? 'unbond complete' : 'unbond ready in ' + formatDuration(m.unbondCountdown),
        el('br'),
        'slashable until ' + formatTimestamp(m.slashableUntil) + ' and until settle() is called',
      );
    case STATE.FALSIFIED:
      return el('span', {}, chip('BROKEN', 'red'), ' after ' + days);
    case STATE.WITHDRAWN:
      return 'withdrawn after ' + days;
    default:
      return '-';
  }
}

/** The tranche is a share of a slash that the registry burns (credited to the dead address); there is no recipient. */
function trancheText(b) {
  if (b.trancheBps === 0n) return '0%';
  return formatPercent(b.trancheBps, 10000n) + ' of a slash, burned';
}

/** Attach metrics and assessment to loaded views. */
export function decorate(ctx, views) {
  const forced = ctx.regAssess && ctx.regAssess.entry ? ctx.regAssess.entry.forcedInclusionSeconds : null;
  const opts = forced ? { forcedInclusionSeconds: forced } : {};
  for (const v of views) {
    if (!v.bond || v.bond.state === STATE.NONE) continue;
    v.assess = assessBond(ctx.tiers, ctx.info.chainId, v, opts);
  }
  return views;
}

/* ------------------------------------------------------------------ list */

export function renderListSkeleton() {
  return el('p', { role: 'status', text: 'Loading bonds...' });
}

function buildBondRow(v) {
  const idCell = el('th', { scope: 'row' }, el('a', { text: '#' + v.id }));
  idCell.firstChild.setAttribute('href', '#/bond/' + v.id);
  if (!v.bond) return el('tr', {}, idCell, el('td', { colspan: 10 }, chip('ERROR', 'red'), ' ' + v.errors.join('; ')));
  if (v.bond.state === STATE.NONE) return el('tr', {}, idCell, el('td', { colspan: 10, text: 'does not exist (state NONE)' }));
  const b = v.bond;
  const flags = LIST_FLAG_CHIPS.flatMap(([code, label]) => {
    const f = v.assess.flags.find((x) => x.code === code);
    return f ? [flagChip(code, label, f.level)] : [];
  });
  return el('tr', {},
    idCell,
    el('td', {}, chip(stateName(b.state), b.state === STATE.ACTIVE ? 'ok' : b.state === STATE.FALSIFIED ? 'red' : 'info')),
    el('td', { text: amount(v, b.principalAssets) }),
    el('td', {}, liveCell(v)),
    el('td', {}, unbrokenCell(v)),
    el('td', { text: capitalDays(v) }),
    el('td', { text: formatUnits(b.commitDepositWei, 18, 6) + ' native' }),
    el('td', { text: trancheText(b) }),
    el('td', {}, verifierCell(v)),
    el('td', {}, vaultCell(v)),
    el('td', {}, flags),
  );
}

function makeSelect(id, options) {
  return el('select', { id }, options.map(([val, label]) => el('option', { value: val, text: label })));
}

export function renderList(ctx, views, page, pages, count) {
  const totalOnPage = views.length;
  const tbody = el('tbody', {}, views.map(buildBondRow));
  const countNote = el('p', { class: 'muted list-count', role: 'status', 'aria-live': 'polite', text: 'Showing ' + totalOnPage + ' of ' + totalOnPage + ' bonds on this page' });
  const jumpMsg = el('div', { class: 'list-jump-msg', role: 'alert' });

  const searchInput = el('input', { id: 'f-search', type: 'search', autocomplete: 'off', spellcheck: 'false', placeholder: '#id, address, specHash, tier, symbol' });
  const stateSelect = makeSelect('f-state', STATE_FILTERS);
  const flagSelect = makeSelect('f-flag', FLAG_FILTERS);
  const sortSelect = makeSelect('f-sort', LIST_SORTS);
  const jumpInput = el('input', { id: 'f-jump', type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: 'e.g. 1' });

  const applyControls = () => {
    const filtered = filterAndSortViews(views, {
      query: searchInput.value || '',
      state: stateSelect.value || 'all',
      flag: flagSelect.value || 'all',
      sort: sortSelect.value || 'id-asc',
    });
    if (filtered.length === 0) {
      setChildren(tbody, el('tr', {}, el('td', { colspan: 11, class: 'muted', text: 'No bonds on this page match the current search or filters.' })));
    } else {
      setChildren(tbody, filtered.map(buildBondRow));
    }
    countNote.textContent = 'Showing ' + filtered.length + ' of ' + totalOnPage + ' bonds on this page';
  };

  const doJump = () => {
    setChildren(jumpMsg);
    const raw = (jumpInput.value || '').trim().replace(/^#/, '');
    const id = parseBondId(raw);
    if (id === null) {
      setChildren(jumpMsg, el('div', { class: 'banner banner-amber', text: 'Enter a positive integer bond ID (e.g. 1 or #1).' }));
      return;
    }
    if (globalThis.location) globalThis.location.hash = '#/bond/' + id.toString();
  };

  searchInput.addEventListener('input', applyControls);
  stateSelect.addEventListener('change', applyControls);
  flagSelect.addEventListener('change', applyControls);
  sortSelect.addEventListener('change', applyControls);

  const clearBtn = el('button', {
    type: 'button',
    text: 'Clear filters',
    on: {
      click: () => {
        searchInput.value = '';
        stateSelect.value = 'all';
        flagSelect.value = 'all';
        sortSelect.value = 'id-asc';
        setChildren(jumpMsg);
        applyControls();
      },
    },
  });

  const controls = el('div', { class: 'list-controls', role: 'search', 'aria-label': 'Filter and sort bonds on this page' },
    el('div', { class: 'list-ctrl list-ctrl-grow' }, el('label', { for: 'f-search', text: 'Search page' }), searchInput),
    el('div', { class: 'list-ctrl' }, el('label', { for: 'f-state', text: 'State' }), stateSelect),
    el('div', { class: 'list-ctrl' }, el('label', { for: 'f-flag', text: 'Flags' }), flagSelect),
    el('div', { class: 'list-ctrl' }, el('label', { for: 'f-sort', text: 'Sort (exact BigInt)' }), sortSelect),
    el('div', { class: 'list-ctrl' }, clearBtn),
    el('form', { class: 'list-ctrl', on: { submit: (e) => { e.preventDefault(); doJump(); } } },
      el('label', { for: 'f-jump', text: 'Jump to bond #' }),
      el('div', { class: 'list-ctrl-inline' }, jumpInput, el('button', { type: 'submit', text: 'Go' })),
    ),
    countNote,
    jumpMsg,
  );

  const head = ['Bond', 'State', 'Bonded (principal)', 'Live slashable', 'Days unbroken', 'Survival capital-days', 'Hunter commit deposit', 'Tranche', 'Verifier tier', 'Vault tier', 'Flags'];
  const table = el('table', { class: 'bonds' },
    el('caption', { text: 'Bonds ' + (views.length ? '#' + views[0].id + ' to #' + views[views.length - 1].id : '') + ' of ' + count }),
    el('thead', {}, el('tr', {}, head.map((h) => el('th', { scope: 'col', text: h })))),
    tbody,
  );
  return el('div', {}, controls, el('div', { class: 'table-wrap' }, table), pager(page, pages));
}

function pager(page, pages) {
  const nav = el('nav', { 'aria-label': 'Pagination', class: 'pager' });
  const mk = (text, target, enabled) => {
    if (!enabled) return el('span', { class: 'pager-off', text });
    const a = el('a', { text });
    a.setAttribute('href', '#/?page=' + target);
    return a;
  };
  nav.append(mk('Previous', page - 1, page > 1), el('span', { text: ' Page ' + page + ' of ' + pages + ' ' }), mk('Next', page + 1, page < pages));
  return nav;
}

/* ------------------------------------------------------------------ detail */

const FIELD_LABELS = {
  claimant: 'Claimant (owns the bond)',
  state: 'State',
  createdAt: 'Created at',
  unbondReadyAt: 'Unbond ready at',
  unbondingPeriod: 'Unbonding period',
  holdUntil: 'Withdrawal hold until (settle needs now > this and now > unbond ready at)',
  challengeDeadline: 'Challenge deadline (latest reveal window)',
  scdCheckpoint: 'SCD checkpoint',
  closedAt: 'Closed at',
  lastSkimAt: 'Last yield skim at',
  trancheBps: 'Tranche (bps of a slash, burned)',
  vault: 'Vault (ERC-4626)',
  verifier: 'Verifier (IFalsifier)',
  asset: 'Asset pinned at creation (vault.asset())',
  commitDepositWei: 'Hunter commit deposit (wei; forfeited deposits are burned)',
  verifierCodehash: 'Verifier codehash recorded at creation',
  specHash: 'Spec hash (displayed only; bonds are never grouped by it)',
  shares: 'Vault shares held',
  principalAssets: 'Principal (booked at realised vault value, asset units)',
  baselineAssets: 'Fee high-water mark (asset units)',
  scdAccum: 'SCD accumulator (asset-unit-seconds)',
  claimParams: 'Claim params (raw hex)',
};

const TIME_FIELDS = new Set(['createdAt', 'unbondReadyAt', 'holdUntil', 'challengeDeadline', 'scdCheckpoint', 'closedAt', 'lastSkimAt']);

function fieldValue(view, name, v) {
  if (name === 'state') return stateName(v) + '  (raw ' + v + ')';
  if (TIME_FIELDS.has(name)) return formatTimestamp(v) + '  (raw ' + v + ')';
  if (name === 'unbondingPeriod') return formatDuration(v) + '  (raw ' + v + ' s)';
  if (name === 'trancheBps') return formatPercent(v, 10000n) + '  (raw ' + v + ' bps)';
  if (name === 'commitDepositWei') return formatNative(v) + '  (raw ' + rawUnits(v) + ' wei)';
  if (name === 'principalAssets' || name === 'baselineAssets') return amount(view, v) + '  (raw ' + rawUnits(v) + ')';
  if (name === 'shares' || name === 'scdAccum') return rawUnits(v);
  if (name === 'claimParams') return v.length === 2 ? '(empty)' : v.length + ' hex chars (' + (v.length - 2) / 2 + ' bytes): ' + v;
  if (typeof v === 'string' && isAddress(v)) return addr(v);
  return typeof v === 'bigint' ? rawUnits(v) : String(v);
}

/** Verifier block: on-chain identity first, tier label second (it comes from a non-authoritative file). */
function verifierSection(ctx, view) {
  const b = view.bond;
  const a = view.assess;
  const code = view.verifierCode;
  const sec = el('section', { class: 'verifier', 'aria-label': 'Verifier' });
  sec.append(el('h3', { text: 'Verifier and claim' }));
  const rows = [];
  const add = (k, ...v) => rows.push(el('div', { class: 'kv' }, el('dt', { text: k }), el('dd', { class: 'mono wrap' }, v)));
  add('Verifier address (on chain)', addr(b.verifier));
  add('Verifier codehash (computed here)', code ? code.hash + ' (' + code.size + ' bytes)' : 'unavailable (the RPC did not return the code; retry)');
  add('Verifier codehash stored in the bond', b.verifierCodehash);
  if (a.verifier.known) {
    const e = a.verifier.entry;
    add('Tier label (tiers.json, NOT authoritative)', chip(e.audited ? 'AUDITED' : 'KNOWN', 'ok'), ' ' + tierName(e) + (e.tier ? ' - ' + sanitizeText(e.tier, 120) : ''), el('div', { class: 'muted', text: chipCaveat(e) }), el('div', { class: 'muted', text: 'Check the address and codehash above against the verifier source; this label is only as good as the tiers.json that came with this page.' }));
    const risks = riskChips(e);
    if (risks.length) add('Risk class', risks);
  } else {
    add('Tier label', code && code.size > 0 ? flagChip('UNAUDITED_VERIFIER', 'UNAUDITED') : flagChip(code ? 'NO_VERIFIER_CODE' : 'VERIFIER_CODE_UNAVAILABLE', 'NO CODE / UNAVAILABLE'));
  }
  const meta = code && code.size > 0 ? effectiveClaimMeta({ ...(a.verifier.entry || {}), codehash: code.hash }) : { claimClass: null, needsPublicData: false };
  if (meta.claimClass) {
    const clsLabel = Object.prototype.hasOwnProperty.call(CLAIM_CLASS_LABELS, meta.claimClass)
      ? CLAIM_CLASS_LABELS[meta.claimClass]
      : 'Class ' + sanitizeText(String(meta.claimClass), 20);
    add('Claim class', clsLabel);
  } else if (code && code.size > 0) {
    add('Claim class', 'unclassified (not listed in tiers.json)');
  }
  if (meta.needsPublicData) {
    add('Public data needed', 'Yes (needsPublicData): hunters require the published off-chain data referenced at the bond\'s creation-event uri (for SignedRelease, the release manifest for Merkle siblings); this client never reads logs or follows that uri automatically.');
  } else if (meta.claimClass) {
    add('Public data needed', 'No (self-contained on-chain claimParams)');
  }
  sec.append(el('dl', { class: 'summary' }, rows));
  if (view.claim) sec.append(claimBlock(view.claim));
  return sec;
}

function claimBlock(claim) {
  const out = el('div', { class: 'claim' });
  out.append(el('h4', { text: 'Claim parameters (decoded by this client for display; the verifier is the authority)' }));
  const v = claim.validated;
  out.append(el('p', {},
    el('strong', { text: 'validateClaim(claimParams) on the verifier: ' }),
    v === true ? chip('VALID', 'ok') : v === false ? flagChip('CLAIM_INVALID', 'REJECTED') : flagChip('CLAIM_UNVALIDATED', 'UNKNOWN'),
    claim.validateError ? ' ' + claim.validateError : '',
  ));
  if (claim.decoded && claim.decoded.ok) {
    out.append(el('table', { class: 'fields' }, el('caption', { text: 'Decoded claim (' + claim.kind + ')' }), el('tbody', {}, claim.decoded.rows.map(([k, val]) => el('tr', {}, el('th', { scope: 'row', text: k }), el('td', { class: 'mono wrap', text: val }))))));
    const caveat = claimCaveat(claim.kind);
    if (caveat) out.append(el('p', { class: 'muted', text: caveat }));
    if (claim.targetCodeMatches !== null && claim.targetCodeMatches !== undefined) {
      out.append(el('p', {}, el('strong', { text: 'Target code today: ' }), claim.targetCodeMatches ? chip('MATCHES the pinned codehash', 'ok') : flagChip('CLAIM_TARGET_CHANGED', 'DIFFERS from the pinned codehash')));
    }
  } else {
    out.append(el('p', {}, flagChip('CLAIM_UNDECODED', 'NOT DECODED'), ' ' + (claim.decoded ? claim.decoded.error : 'no decoder')));
  }
  return out;
}

export function renderDetail(ctx, view) {
  const root = el('div', { class: 'detail' });
  if (!view.bond) {
    root.append(el('p', {}, chip('ERROR', 'red'), ' ' + view.errors.join('; ')));
    return root;
  }
  const b = view.bond;
  if (b.state === STATE.NONE) {
    root.append(el('p', { text: 'Bond #' + view.id + ' does not exist (state NONE).' }));
    return root;
  }
  const m = view.metrics;
  root.append(el('h2', { id: 'view-title', tabindex: -1, text: 'Bond #' + view.id }));
  root.append(...banners(view.assess.flags));

  const kv = [];
  const add = (k, ...v) => kv.push(el('div', { class: 'kv' }, el('dt', { text: k }), el('dd', {}, v)));
  const unbondSoon = view.assess.flags.find((f) => f.code === 'UNBONDING_SOON');
  add(
    'State',
    chip(m.state, b.state === STATE.ACTIVE ? 'ok' : b.state === STATE.FALSIFIED ? 'red' : 'info'),
    view.challenged ? ' ' : '',
    view.challenged ? flagChip('CHALLENGED', 'CHALLENGED') : '',
    unbondSoon ? ' ' : '',
    unbondSoon ? flagChip('UNBONDING_SOON', 'UNBONDING SOON', unbondSoon.level) : '',
  );
  add('Bonded (principal)', amount(view, b.principalAssets), view.assess.vault.known ? '' : el('div', { class: 'muted', text: 'Principal is booked at the vault\'s own convertToAssets(shares received); a vault that misreports can inflate it. This vault is not in tiers.json.' }));
  add('Live slashable value', liveCell(view));
  if ((b.state === STATE.ACTIVE || b.state === STATE.UNBONDING) && view.slashable && view.slashable.ok) {
    const slashFeeBps = ctx.info && ctx.info.slashFeeBps !== undefined ? ctx.info.slashFeeBps : DEFAULT_SLASH_FEE_BPS;
    if (slashFeeBps === null) {
      add('Hunter net payout now', 'unavailable (SLASH_FEE_BPS could not be read from the registry)');
    } else if (typeof slashFeeBps !== 'bigint' || typeof b.trancheBps !== 'bigint' || slashFeeBps < 0n || b.trancheBps < 0n || slashFeeBps + b.trancheBps > BPS) {
      add('Hunter net payout now', el('span', { class: 'banner banner-amber', text: 'unavailable (invalid fee/tranche bps)' }));
    } else {
      const p = computeHunterPayout(view.slashable.assets, slashFeeBps, b.trancheBps);
      const breakdown = `Hunter net share: ${formatPercent(p.hunterBps, BPS)} (${formatPercent(slashFeeBps, BPS)} sink fee: ${amount(view, p.fee)}, ${formatPercent(b.trancheBps, BPS)} burned tranche: ${amount(view, p.tranche)})`;
      const baseShareBps = BPS - slashFeeBps;
      let tradeoff = null;
      if (p.depthMultiplierBps === null) {
        tradeoff = '0% hunter share (fee + tranche = 100%): a slash leaves no net payout for a hunter.';
      } else if (b.trancheBps > 0n) {
        const extraDepthBps = p.depthMultiplierBps > BPS ? p.depthMultiplierBps - BPS : 0n;
        tradeoff = `Deterrence trade-off: the ${formatPercent(b.trancheBps, BPS)} burned tranche raises self-slash cost, but lowers hunter net share from ${formatPercent(baseShareBps, BPS)} to ${formatPercent(p.hunterBps, BPS)} and raises required bond depth by +${formatPercent(extraDepthBps, BPS)} to offer hunters the same net payout.`;
      }
      add(
        'Hunter net payout now',
        amount(view, p.hunter) + ' (before gas and vault exit haircut)',
        el('div', { class: 'muted', text: breakdown }),
        tradeoff ? el('div', { class: 'muted', text: tradeoff }) : '',
      );
    }
  }
  add('Days unbroken', unbrokenCell(view), el('div', { class: 'muted', text: m.unbrokenLabel }));
  const tier = unbondingTierNote(b.unbondingPeriod);
  add('Unbonding period', formatDuration(b.unbondingPeriod), el('div', { class: 'muted', text: tier.note }));
  add('Survival capital-days', capitalDays(view), el('div', { class: 'muted', text: 'raw survivalCapitalSeconds: ' + (view.scs === null ? '?' : rawUnits(view.scs)) }));
  const yieldFeeBps = ctx.info && typeof ctx.info.yieldFeeBps === 'bigint' ? ctx.info.yieldFeeBps : DEFAULT_YIELD_FEE_BPS;
  const slashFeeLabelBps = ctx.info && typeof ctx.info.slashFeeBps === 'bigint' ? ctx.info.slashFeeBps : DEFAULT_SLASH_FEE_BPS;
  const yieldLines = [
    el('div', { class: 'muted', text: `Protocol fees: ${formatPercent(yieldFeeBps, BPS)} of recognized yield (to FEE_SINK), ${formatPercent(slashFeeLabelBps, BPS)} on slash.` }),
  ];
  if ((b.state === STATE.ACTIVE || b.state === STATE.UNBONDING) && view.slashable && view.slashable.ok) {
    const liveVal = view.slashable.assets;
    const vsPrincipal = liveVal >= b.principalAssets ? '+' + amount(view, liveVal - b.principalAssets) : '-' + amount(view, b.principalAssets - liveVal);
    const vsBaseline = liveVal >= b.baselineAssets ? '+' + amount(view, liveVal - b.baselineAssets) : '-' + amount(view, b.baselineAssets - liveVal);
    yieldLines.push(el('div', { class: 'muted', text: `Unrealized change vs principal: ${vsPrincipal}; vs high-water mark: ${vsBaseline}.` }));
  }
  yieldLines.push(el('div', { class: 'muted', text: `Last yield skim: ${formatTimestamp(b.lastSkimAt)} (high-water mark: ${amount(view, b.baselineAssets)}).` }));
  add('Yield & protocol fees', yieldLines);
  add('Hunter commit deposit', formatNative(b.commitDepositWei), el('div', { class: 'muted', text: 'exactly this value must be sent with a commit; a deposit that is forfeited is burned' }));
  add('Tranche', trancheText(b));
  add('Verifier tier', verifierCell(view));
  add('Vault', addr(b.vault), el('br'), vaultCell(view), el('div', { class: 'muted', text: view.vaultCode ? 'local codehash: ' + view.vaultCode.hash + ' (' + view.vaultCode.size + ' bytes)' : 'no code info' }));
  const tk = view.token;
  add('Collateral asset', addr(tk.asset || b.asset), el('div', { class: 'muted', text: 'decimals: ' + (tk.decimals ?? 'unavailable') + ', symbol: ' + (tk.symbol ? tk.symbol : tk.symbolRaw !== null && tk.symbolRaw !== undefined ? 'REJECTED (escaped: ' + sanitizeText(tk.symbolRaw, 40, { ascii: true }) + ')' : 'unavailable') }));
  if (view.stateHash) {
    const partial = view.sources > 1 && Array.isArray(view.unchecked) && view.unchecked.length > 0;
    add('Bond-state hash', shortHex(view.stateHash, 18, 8), el('div', { class: 'muted', text: partial ? 'identical on ' + view.sources + ' RPC endpoints for every part both could read; NOT compared: ' + view.unchecked.join(', ') + ' (retry by opening the bond again)' : view.sources > 1 ? 'identical on ' + view.sources + ' independent RPC endpoints' : 'one RPC endpoint only (single source)' }));
  }
  root.append(el('dl', { class: 'summary' }, kv));
  appendTimeline(root, view, ctx);
  root.append(verifierSection(ctx, view));

  const comps = REGISTRY_ABI.find((i) => i.name === 'getBond').outputs[0].components;
  const rows = comps.map((c) => el('tr', {}, el('th', { scope: 'row', text: FIELD_LABELS[c.name] || c.name }), el('td', { class: 'mono wrap', text: fieldValue(view, c.name, b[c.name]) })));
  root.append(
    el('h3', { text: 'Every Bond field (as returned by getBond)' }),
    el('div', { class: 'table-wrap' }, el('table', { class: 'fields' }, el('caption', { text: 'Bond struct' }), el('tbody', {}, rows))),
  );
  if (view.errors.length) root.append(el('p', { class: 'muted', text: 'Partial read errors: ' + view.errors.join('; ') }));
  root.append(renderClaimantActions(ctx, view));
  root.append(renderBadgeEmbed(ctx, view.id));
  root.append(renderHunt(ctx, { bondId: view.id, deposit: b.commitDepositWei, verifier: b.verifier, claimParams: b.claimParams, view }));
  return root;
}

/* ------------------------------------------------------------------ badge embed (SPEC §7) */

const BADGE_PLACEHOLDER_RPC = 'https://rpc.example.org';
const BADGE_PLACEHOLDER_RPC2 = 'https://rpc.example.net';
const BADGE_MIRROR_PLACEHOLDER = '<your-static-mirror>';

function normalizePositiveUint(val, label, max = null) {
  let n;
  if (typeof val === 'bigint') {
    if (val <= 0n) throw new RangeError('invalid ' + label);
    n = val;
  } else if (typeof val === 'number') {
    if (!Number.isSafeInteger(val) || val <= 0) throw new RangeError('invalid ' + label);
    n = BigInt(val);
  } else if (typeof val === 'string' && /^[1-9][0-9]{0,76}$/.test(val)) {
    n = BigInt(val);
  } else {
    throw new RangeError('invalid ' + label);
  }
  if (n.toString().length > 77) throw new RangeError('invalid ' + label);
  if (max !== null && n >= max) throw new RangeError('invalid ' + label);
  return n.toString();
}

/**
 * Pure: build portable, secret-free SPEC §7 verification badge embed snippets for a bond.
 * Never embeds active/saved RPC URLs (which may carry API keys in path or query); always uses
 * placeholder public endpoints (https://rpc.example.org and https://rpc.example.net) and a
 * `<your-static-mirror>` origin placeholder. Throws TypeError for a non-address or bad-checksum
 * registry and RangeError for an invalid chainId or bondId.
 */
export function buildBadgeEmbed({ registry, chainId, bondId }) {
  const pa = parseAddress(registry);
  if (!pa.ok) throw new TypeError(pa.error);
  const reg = pa.checksum;
  const chain = normalizePositiveUint(chainId, 'chain id', 1n << 64n);
  const id = normalizePositiveUint(bondId, 'bond id');
  const p = new URLSearchParams();
  p.set('registry', reg);
  p.set('chain', chain);
  p.set('bond', id);
  p.set('rpc', BADGE_PLACEHOLDER_RPC);
  p.set('rpc2', BADGE_PLACEHOLDER_RPC2);
  const path = 'badge.html?' + p.toString();
  const ep = new URLSearchParams();
  ep.set('registry', reg);
  ep.set('chain', chain);
  ep.set('rpc', BADGE_PLACEHOLDER_RPC);
  ep.set('rpc2', BADGE_PLACEHOLDER_RPC2);
  const explorerPath = 'index.html?' + ep.toString() + '#/bond/' + id;
  const badgeUrl = BADGE_MIRROR_PLACEHOLDER + '/' + path;
  const explorerUrl = BADGE_MIRROR_PLACEHOLDER + '/' + explorerPath;
  const iframe = `<iframe src="${badgeUrl}" title="Popper bond #${id} badge" width="640" height="96" loading="lazy" referrerpolicy="no-referrer" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"></iframe>`;
  const markdown = `[Verify Popper bond #${id}](${badgeUrl}) · [View in explorer](${explorerUrl})`;
  return { path, iframe, markdown };
}

async function copySnippet(text, statusEl) {
  const clip = globalThis.navigator && globalThis.navigator.clipboard;
  if (!clip || typeof clip.writeText !== 'function') {
    statusEl.textContent = 'Clipboard unavailable — select and copy manually.';
    return;
  }
  try {
    await clip.writeText(text);
    statusEl.textContent = 'Copied.';
  } catch (_) {
    statusEl.textContent = 'Copy failed — select and copy manually.';
  }
}

function renderBadgeEmbed(ctx, bondId) {
  const details = el('details', { class: 'badge-embed' }, el('summary', { text: 'Embed verification badge' }));
  const registry = ctx && ctx.settings ? ctx.settings.registry : null;
  const chainId = ctx && ctx.info && ctx.info.chainId !== undefined ? ctx.info.chainId : ctx && ctx.settings ? ctx.settings.chainId : null;
  let embed;
  try {
    embed = buildBadgeEmbed({ registry, chainId, bondId });
  } catch (e) {
    details.append(el('p', { class: 'muted', text: 'Badge embed snippet unavailable (' + (e && e.message ? e.message : 'invalid parameters') + ').' }));
    return details;
  }
  const block = (label, snippet) => {
    const status = el('span', { class: 'muted badge-copy-status', role: 'status', 'aria-live': 'polite' });
    return el('div', { class: 'badge-embed-item' },
      el('div', { class: 'badge-embed-label', text: label }),
      el('pre', { class: 'mono wrap', text: snippet }),
      el('div', { class: 'actions' },
        el('button', { type: 'button', text: 'Copy', on: { click: () => copySnippet(snippet, status) } }),
        status,
      ),
    );
  };
  details.append(
    el('p', { class: 'muted', text: 'Your active RPC URLs are intentionally NOT included here (they may contain API keys). Replace the placeholder public RPC URLs (https://rpc.example.org and https://rpc.example.net) with two independent public endpoints, and replace <your-static-mirror> with your own static mirror origin (GitHub Pages, IPFS, or Tor .onion).' }),
    el('p', { class: 'muted', text: 'GitHub READMEs do not render interactive HTML/SVG from badge.html inside <img>: use the HTML <iframe> embed on web pages or release pages, and use the Markdown links in READMEs. sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" isolates the badge in an opaque origin while keeping "open in this client" links working (GitHub Pages serves tiers.json with Access-Control-Allow-Origin: *); mirrors without CORS headers may need allow-same-origin only on a separate origin that holds no sensitive saved browser state.' }),
    block('Relative badge path', embed.path),
    block('HTML iframe embed (web / release pages)', embed.iframe),
    block('Markdown links (README.md)', embed.markdown),
  );
  return details;
}

/* ------------------------------------------------------------------ hunt */

/**
 * Gas limit printed with the reveal command. The registry needs about 315,000 gas left at the verifier call (300k * 64/63 +
 * 10k) and a verifier that burns its whole 300,000 cap needs about 465,000 in total, so 500,000 (review 2 C2). The text of the
 * panel is built from this constant, so it can never disagree with the printed command.
 */
export const REVEAL_GAS = 500000;
const withCommas = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

const COMMIT_STATUS_LEVEL = Object.freeze({
  NOT_FOUND: 'info',
  MATURING: 'info',
  REVEALABLE: 'ok',
  REFUNDABLE: 'amber',
  FORFEITABLE: 'red',
});

/** The honest statement of what the commit scheme stops and what it does not (design D8, D23; threat model T5, T12, T13; A11). Plain text only. */
export const HUNT_PROTECTION_TEXT = Object.freeze({
  steps: 'A hunter proves a bond false in two steps. Step 1 commits a hash that is bound to your address, the bond, this registry and this chain, and is blinded by a secret salt. Step 2 reveals the proof after the maturity delay. This panel computes the commitment locally with the same formula as the contract and cross-checks it against the registry. It never sends a transaction.',
  stops: 'What it stops: address binding stops copied commitments (a commit hash made for another address can never be revealed by you or by anyone else for you). The blinded digest keccak256(salt ++ proof) stops pre-commits by anyone who lacks the proof: it cannot be computed without the proof, which matters because for a canary claim keccak256(proof) is the public claimParams word.',
  doesNot: 'What it does not stop: an ordering authority (block builder, sequencer, any node that sees your reveal before it is included) can withhold your reveal for the whole maturity delay, commit its own digest and reveal first, which delays or takes your hunt. Reveal through a private relay or private mempool where one is available, and reveal promptly once the maturity delay has passed. A state-only verifier (OnChainInvariant: the proof is ignored, so there is no secret to blind) can be raced by any mature commit.',
  forcedInclusion: 'Forced inclusion (L2 rollups, A11): L1 forced inclusion is safe for commits (hash only) — use it if the sequencer delays your commit, and commit well before unbondReadyAt because a commit delayed past unbondReadyAt gets no holdback under D16. L1 forced inclusion is unsafe for reveals (exposes proof in calldata for the full delay, giving an ordering authority time to commit and reveal first); use it for a reveal only as a last resort. Contract-wallet sender aliasing on forced paths is unverified.',
  local: 'Privacy of this page: the digest and the commit hash are computed locally in this page. Your proof and your salt are never sent to an RPC or anywhere else, not even by the cross-check (it uses a throwaway test vector, see below). The proof first becomes public when you send the reveal transaction in step 2.',
});

/** "How to hunt" panel: computes the commit hash locally and cross-checks it with the registry. Read-only. */
export function renderHunt(ctx, preset = {}) {
  const f = {
    bond: el('input', { id: 'h-bond', type: 'text', inputmode: 'numeric', autocomplete: 'off', value: preset.bondId ? String(preset.bondId) : '' }),
    hunter: el('input', { id: 'h-hunter', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x... your hunting address (checksummed)' }),
    proof: el('textarea', { id: 'h-proof', rows: 3, autocomplete: 'off', spellcheck: 'false', placeholder: 'the proof exactly as the verifier expects it' }),
    fmt: el('select', { id: 'h-fmt' }, el('option', { value: 'utf8', text: 'proof is UTF-8 text' }), el('option', { value: 'hex', text: 'proof is 0x hex bytes' })),
    salt: el('input', { id: 'h-salt', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x + 64 hex chars (keep secret)' }),
  };
  const out = el('div', { id: 'h-out', role: 'status', 'aria-live': 'polite' });
  const reg = toChecksumAddress(ctx.settings.registry);
  const isDisagreement = (e) => e instanceof SourceDisagreement || !!(e && e.name === 'SourceDisagreement');

  const compute = async (crossCheck) => {
    out.replaceChildren();
    const parsed = parseHuntInput({ bond: f.bond.value, hunter: f.hunter.value, salt: f.salt.value, proof: f.proof.value, fmt: f.fmt.value });
    if (!parsed.ok) {
      out.append(el('div', { class: 'banner banner-amber', role: 'alert', text: parsed.error }));
      return;
    }
    const p = parsed.value;
    try {
      // Everything up to here is local: the digest needs the proof, so it is computed in this page and the proof goes nowhere.
      const proofDigest = proofDigestOf(p.proof, p.salt);
      const local = commitHashLocal({ chainId: ctx.settings.chainId, registry: ctx.settings.registry, bondId: p.bondId, hunter: p.hunter, proofDigest, salt: p.salt });
      const backup = buildCommitBackup({ chainId: ctx.settings.chainId, registry: ctx.settings.registry, bondId: p.bondId, hunter: p.hunter, proof: p.proof, salt: p.salt, proofDigest, commitHash: local });
      const backupName = 'popper-commit-bond-' + p.bondId + '-' + local.slice(2, 10) + '.json';
      // The hunter address is bound into the hash. Echo its checksummed form FIRST and say loudly if the input carried no checksum.
      const lines = [
        el('div', { class: 'hunter-echo' },
          el('strong', { text: 'Hunter address (checksummed): ' }), el('code', { text: p.hunterChecksum }), ' ',
          p.unchecksummed ? chip('NO CHECKSUM - compare every character with your wallet', 'amber') : chip('CHECKSUM OK', 'ok')),
      ];
      if (p.unchecksummed) lines.push(el('div', { class: 'banner banner-amber', role: 'alert', text: 'The address you typed is all one case, so a typo cannot be detected. The commit hash below is bound to exactly this address; if it is not the address that signs the commit transaction, the commit is unrevealable and its deposit is lost.' }));
      lines.push(
        el('div', {}, el('strong', { text: 'proofDigest = keccak256(salt ++ proof): ' }), el('code', { text: proofDigest })),
        el('div', {}, el('strong', { text: 'commitHash (computed here): ' }), el('code', { text: local })),
        el('p', { class: 'muted', text: 'Computed locally in this page. The proof and the salt were not sent to any RPC.' }),
        el('div', { class: 'actions' },
          el('button', { type: 'button', text: 'Download commitment backup (JSON)', on: { click: () => downloadJson(backupName, backup) } }),
        ),
        el('p', { class: 'muted', text: 'Local Blob download only (zero network traffic). Keep the backup file secret until reveal: it contains your proof and salt.' }),
      );
      if (crossCheck) {
        try {
          // The registry is asked about a THROWAWAY vector (random salt, random proof; same chain, registry, bond and hunter):
          // the real salt and digest would let whoever reads the RPC log pre-commit under its own address and race the reveal.
          const t = crossCheckVector();
          const tDigest = proofDigestOf(t.proof, t.salt);
          const tLocal = commitHashLocal({ chainId: ctx.settings.chainId, registry: ctx.settings.registry, bondId: p.bondId, hunter: p.hunter, proofDigest: tDigest, salt: t.salt });
          const onChain = await ctx.reader.commitHashOnChain(p.bondId, p.hunter, tDigest, t.salt);
          lines.push(onChain === tLocal
            ? el('div', {}, chip('MATCH', 'ok'), ' registry.commitHashOf returned the same hash as this page for a throwaway test vector (random salt and random proof, same chain, registry, bond and hunter), so the formula, registry address and chain id agree. Your real proof, salt and digest were not sent to the RPC.')
            : el('div', {}, chip('MISMATCH', 'red'), ' the registry returned ' + onChain + ' for a throwaway test vector where this page computed ' + tLocal + '. Do NOT commit; the RPC, registry address or chain id is wrong.'));
        } catch (e) {
          if (isDisagreement(e)) {
            if (typeof ctx.onDisagreement === 'function') ctx.onDisagreement();
            lines.push(el('div', { class: 'banner banner-red', role: 'alert' }, chip('RPC DISAGREE', 'red'), ' ' + describeFailure(e) + ' Do NOT commit; your RPC endpoints disagree.'));
          } else {
            lines.push(el('div', {}, chip('CHECK FAILED', 'amber'), ' ' + describeFailure(e)));
          }
        }
      }
      let presetBondId = null;
      if (preset.bondId !== undefined && preset.bondId !== null && preset.bondId !== '') {
        try { presetBondId = BigInt(preset.bondId); } catch (_) { presetBondId = null; }
      }
      const dep = preset.deposit !== undefined && presetBondId !== null && p.bondId === presetBondId
        ? ' --value ' + preset.deposit + ' (wei: exactly the bond\'s commitDepositWei)'
        : ' --value <exactly the bond\'s commitDepositWei>';
      lines.push(
        el('p', { class: 'muted', text: 'Step 1 - commit (with your own wallet or cast; this page never sends transactions):' }),
        el('pre', { class: 'mono', text: 'cast send ' + reg + ' "commitChallenge(uint256,bytes32)" ' + p.bondId + ' ' + local + dep + ' --rpc-url <rpc> --private-key <your key>' }),
        el('p', { class: 'muted', text: 'Step 2 - wait at least ' + (ctx.info.commitMaturity !== null ? formatDuration(ctx.info.commitMaturity) : 'the commit maturity') + ', then reveal promptly and within ' + (ctx.info.revealWindow !== null ? formatDuration(ctx.info.revealWindow) : 'the reveal window') + ', through a private relay or private mempool where one is available (the reveal publishes the proof). Set the gas limit explicitly to ' + withCommas(REVEAL_GAS) + ': the registry needs about 315,000 gas left at the verifier call, and a verifier that uses its whole 300,000 gas cap needs about 465,000 in total, so an automatic estimate can fall short and the reveal then fails with no state change:' }),
        el('pre', { class: 'mono', text: 'cast send ' + reg + ' "revealAndFalsify(uint256,bytes,bytes32)" ' + p.bondId + ' ' + bytesToHex(p.proof) + ' ' + p.salt + ' --gas-limit ' + REVEAL_GAS + ' --rpc-url <rpc> --private-key <your key>' }),
      );
      out.append(...lines);
    } catch (e) {
      out.append(el('div', { class: 'banner banner-amber', role: 'alert', text: e.message }));
    }
  };

  const randomSalt = () => {
    const b = new Uint8Array(32);
    globalThis.crypto.getRandomValues(b);
    f.salt.value = bytesToHex(b);
  };

  // SPEC 8.2: Live getCommit(hunter, commitHash) status lookup + resolveCommit helper. Never accepts proof or salt.
  const cInputs = {
    hunter: el('input', { id: 'hc-hunter', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x... hunter address (checksummed)' }),
    hash: el('input', { id: 'hc-hash', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x + 64 hex chars (commitHash only; never proof or salt)' }),
  };
  const cOut = el('div', { id: 'hc-out', role: 'status', 'aria-live': 'polite' });

  const checkCommit = async () => {
    cOut.replaceChildren();
    const parsed = parseCommitLookupInput({ hunter: cInputs.hunter.value, commitHash: cInputs.hash.value });
    if (!parsed.ok) {
      cOut.append(el('div', { class: 'banner banner-amber', role: 'alert', text: parsed.error }));
      return;
    }
    const lk = parsed.value;
    if (!ctx.reader || typeof ctx.reader.getCommit !== 'function') {
      cOut.append(el('div', { class: 'banner banner-amber', role: 'alert', text: 'No active RPC reader available.' }));
      return;
    }
    if (ctx.info.commitMaturity == null || ctx.info.revealWindow == null) {
      cOut.append(el('div', { class: 'banner banner-amber', role: 'alert', text: 'COMMIT_MATURITY or REVEAL_WINDOW could not be read from the registry; reconnect and retry.' }));
      return;
    }
    try {
      const commit = await ctx.reader.getCommit(lk.hunter, lk.commitHash);
      const hunterEcho = el('div', { class: 'hunter-echo' },
        el('strong', { text: 'Hunter address (checksummed): ' }), el('code', { text: lk.hunterChecksum }), ' ',
        lk.unchecksummed ? chip('NO CHECKSUM - compare every character with your wallet', 'amber') : chip('CHECKSUM OK', 'ok'));
      const nowSeconds = ctx.info.block && typeof ctx.info.block.timestamp === 'bigint'
        ? ctx.info.block.timestamp
        : BigInt(Math.floor(Date.now() / 1000));

      let loadedView = null;
      if (commit && commit.committedAt > 0n) {
        // Only reuse preset.view when BOTH bond state and verifierCode are present (and cross-checked); otherwise reload from chain (H4).
        const presetComplete = !!(preset.view && preset.view.id === commit.bondId && preset.view.bond && preset.view.verifierCode);
        const presetUnchecked = presetComplete && Array.isArray(preset.view.unchecked)
          && preset.view.unchecked.some((k) => k === 'bond' || k === 'verifierCode');
        if (presetComplete && !presetUnchecked) {
          loadedView = preset.view;
        } else if (typeof ctx.reader.loadBonds === 'function') {
          const [v] = await ctx.reader.loadBonds([commit.bondId]);
          loadedView = v || null;
        } else if (presetComplete) {
          loadedView = preset.view;
        }
        const bond = loadedView && loadedView.bond ? loadedView.bond : null;
        const verifierCode = loadedView && loadedView.verifierCode ? loadedView.verifierCode : null;
        // Fail closed (H4): without both bond state and verifierCode we cannot know closedInWindow or verifierChanged,
        // so refuse to classify as MATURING / REVEALABLE / FORFEITABLE.
        if (!bond || !verifierCode) {
          const rawKv = [
            el('div', { class: 'kv' }, el('dt', { text: 'Bond' }), el('dd', { class: 'mono', text: '#' + commit.bondId })),
            el('div', { class: 'kv' }, el('dt', { text: 'Deposit' }), el('dd', { class: 'mono', text: formatNative(commit.deposit) + ' (raw ' + rawUnits(commit.deposit) + ' wei)' })),
            el('div', { class: 'kv' }, el('dt', { text: 'Committed at' }), el('dd', { class: 'mono', text: formatTimestamp(commit.committedAt) + ' (raw ' + commit.committedAt + ')' })),
          ];
          cOut.append(
            hunterEcho,
            el('div', { class: 'banner banner-amber', role: 'alert', text: 'Cannot verify commit status: bond state or verifier code could not be read (transient RPC error); retry before acting.' }),
            el('dl', { class: 'summary' }, rawKv),
          );
          return;
        }
      }

      const bond = loadedView ? loadedView.bond : null;
      const verifierChanged = !!(bond && loadedView.verifierCode && loadedView.verifierCode.hash !== String(bond.verifierCodehash).toLowerCase());
      const res = classifyCommitStatus({
        commit,
        bond,
        commitMaturity: ctx.info.commitMaturity,
        revealWindow: ctx.info.revealWindow,
        verifierChanged,
        nowSeconds,
      });
      const lines = [hunterEcho];
      const uncheckedCritical = loadedView && Array.isArray(loadedView.unchecked)
        ? loadedView.unchecked.filter((k) => k === 'bond' || k === 'verifierCode')
        : [];
      if (uncheckedCritical.length > 0) {
        lines.push(el('div', {
          class: 'banner banner-amber',
          role: 'alert',
          text: `NOT FULLY CROSS-CHECKED: ${uncheckedCritical.join(', ')} could not be read from one of the two RPC endpoints (transient RPC error), so this commit status was not cross-checked across both endpoints; retry before acting.`,
        }));
      }
      lines.push(el('div', {}, el('strong', { text: 'Commit status: ' }), chip(res.status, COMMIT_STATUS_LEVEL[res.status] || 'info'), ' ' + res.summary));
      if (res.status !== 'NOT_FOUND') {
        const kv = [
          el('div', { class: 'kv' }, el('dt', { text: 'Bond' }), el('dd', { class: 'mono', text: '#' + commit.bondId })),
          el('div', { class: 'kv' }, el('dt', { text: 'Deposit' }), el('dd', { class: 'mono', text: formatNative(commit.deposit) + ' (raw ' + rawUnits(commit.deposit) + ' wei)' })),
          el('div', { class: 'kv' }, el('dt', { text: 'Committed at' }), el('dd', { class: 'mono', text: formatTimestamp(commit.committedAt) + ' (raw ' + commit.committedAt + ')' })),
          el('div', { class: 'kv' }, el('dt', { text: 'Matures at' }), el('dd', { class: 'mono', text: formatTimestamp(res.maturesAt) + ' (raw ' + res.maturesAt + ')' })),
          el('div', { class: 'kv' }, el('dt', { text: 'Reveal deadline (inclusive)' }), el('dd', { class: 'mono', text: formatTimestamp(res.deadline) + ' (raw ' + res.deadline + ')' })),
          el('div', { class: 'kv' }, el('dt', { text: 'Evaluated at block time' }), el('dd', { class: 'mono', text: formatTimestamp(nowSeconds) + ' (raw ' + nowSeconds + ')' })),
        ];
        lines.push(el('dl', { class: 'summary' }, kv));
      }
      if (res.canResolve) {
        lines.push(
          el('p', { class: 'muted', text: 'Resolve this commit (anyone may call resolveCommit; this page never sends transactions):' }),
          el('pre', { class: 'mono', text: 'cast send ' + reg + ' "resolveCommit(uint256,address,bytes32)" ' + commit.bondId + ' ' + lk.hunterChecksum + ' ' + lk.commitHash + ' --rpc-url <rpc> --private-key <your key>' }),
        );
      }
      cOut.append(...lines);
    } catch (e) {
      if (isDisagreement(e)) {
        if (typeof ctx.onDisagreement === 'function') ctx.onDisagreement();
        cOut.append(el('div', { class: 'banner banner-red', role: 'alert' }, chip('RPC DISAGREE', 'red'), ' ' + describeFailure(e)));
      } else {
        cOut.append(el('div', { class: 'banner banner-amber', role: 'alert' }, chip('CHECK FAILED', 'amber'), ' ' + describeFailure(e)));
      }
    }
  };

  const forcedSec = ctx.regAssess && ctx.regAssess.entry ? ctx.regAssess.entry.forcedInclusionSeconds : null;
  const verAddr = preset.verifier && isAddress(preset.verifier) ? toChecksumAddress(preset.verifier) : '<verifier>';
  const claimHex = typeof preset.claimParams === 'string' && isHex(preset.claimParams) ? preset.claimParams : '<claimParamsHex>';
  const probeCmd = 'cast call ' + verAddr + ' "isFalsified(bytes,bytes)(bool)" ' + claimHex + ' <dummyProofHex> --from ' + reg + ' --rpc-url http://127.0.0.1:8545';

  const field = (label, input) => el('div', { class: 'field' }, el('label', { for: input.getAttribute('id'), text: label }), input);
  return el('section', { class: 'hunt', 'aria-labelledby': 'hunt-title' },
    el('h3', { id: 'hunt-title', text: 'How to hunt' }),
    el('p', { text: HUNT_PROTECTION_TEXT.steps }),
    el('p', { class: 'mono muted', text: 'commitHash = keccak256(abi.encode(keccak256("POPPER/Commit/v1") [' + shortHex(COMMIT_DOMAIN_HASH, 10, 6) + '], chainid, registry, bondId, hunter, proofDigest, salt)),  proofDigest = keccak256(salt ++ proof)  (the 32 salt bytes first, then the raw proof bytes)' }),
    el('p', { class: 'hunt-stops', text: HUNT_PROTECTION_TEXT.stops }),
    el('p', { class: 'hunt-doesnot banner banner-amber', text: HUNT_PROTECTION_TEXT.doesNot }),
    el('p', { class: 'hunt-forced muted', text: HUNT_PROTECTION_TEXT.forcedInclusion }),
    forcedSec ? el('p', { class: 'muted', text: 'Pinned registry forced-inclusion delay: ' + formatDuration(forcedSec) + ' (reveal window: ' + (ctx.info.revealWindow !== null ? formatDuration(ctx.info.revealWindow) : '?') + ').' }) : '',
    el('p', { class: 'hunt-local', text: HUNT_PROTECTION_TEXT.local }),
    el('form', { class: 'hunt-form', on: { submit: (e) => { e.preventDefault(); compute(false); } } },
      field('Bond id', f.bond), field('Hunter address', f.hunter), field('Proof', f.proof), field('Proof format', f.fmt), field('Salt (bytes32)', f.salt),
      el('div', { class: 'actions' },
        el('button', { type: 'button', text: 'Generate random salt', on: { click: randomSalt } }),
        el('button', { type: 'submit', text: 'Compute commit hash' }),
        el('button', { type: 'button', text: 'Compute and cross-check with registry', on: { click: () => compute(true) } }),
      ),
    ),
    out,
    el('div', { class: 'commit-check' },
      el('h4', { text: 'Check existing on-chain commit' }),
      el('p', { class: 'muted', text: 'Reads only public on-chain commit records via getCommit(hunter, commitHash). Never enter your proof or salt here.' }),
      el('form', { class: 'commit-check-form', on: { submit: (e) => { e.preventDefault(); return checkCommit(); } } },
        field('Hunter address', cInputs.hunter),
        field('Commit hash (bytes32)', cInputs.hash),
        el('div', { class: 'actions' }, el('button', { type: 'submit', text: 'Check commit status' })),
      ),
      cOut,
    ),
    el('div', { class: 'verifier-probe' },
      el('h4', { text: 'Custom / unaudited verifier diagnostic (read-only)' }),
      el('p', { class: 'muted', text: 'Run against a local fork with a dummy proof only — never send a real proof to a third-party RPC. Passing --from <registry> checks whether the verifier behaves cleanly when invoked by the registry, but this probe is necessary-not-sufficient (a hostile verifier can still branch on block state, gas, or specific proof bytes).' }),
      el('pre', { class: 'mono', text: probeCmd }),
    ),
  );
}

/* ------------------------------------------------------------------ claimant CLI (read-only) */

function cmdBlock(title, note, command) {
  const status = el('span', { class: 'muted badge-copy-status', role: 'status', 'aria-live': 'polite' });
  return el('div', { class: 'claimant-cmd-item' },
    el('div', { class: 'claimant-cmd-title', text: title }),
    note ? el('p', { class: 'muted', text: note }) : null,
    el('pre', { class: 'mono wrap', text: command }),
    el('div', { class: 'actions' },
      el('button', { type: 'button', text: 'Copy', on: { click: () => copySnippet(command, status) } }),
      status,
    ),
  );
}

function renderClaimantActions(ctx, view) {
  const details = el('details', { class: 'claimant-actions' }, el('summary', { text: 'Claimant & keeper CLI commands (read-only)' }));
  const cmds = buildBondActionCommands({
    registry: ctx && ctx.settings ? ctx.settings.registry : '',
    bondId: view.id,
    bond: view.bond,
    settleReady: Boolean(view.metrics && view.metrics.settleReady),
  });
  if (!cmds.length) {
    details.append(el('p', { class: 'muted', text: 'No claimant or keeper actions apply to this bond state.' }));
    return details;
  }
  details.append(
    el('p', { class: 'muted', text: 'Read-only cast command generator. Replace https://rpc.example.org and <keystore> locally. This client never signs or sends transactions.' }),
    ...cmds.map((c) => cmdBlock(c.title, c.note, c.command)),
  );
  return details;
}

/** Read-only #/claimant view: createBond command builder + pull-withdrawal commands. */
export function renderClaimant(ctx) {
  const info = (ctx && ctx.info) || {};
  const bounds = {
    minCommitDeposit: typeof info.minCommitDeposit === 'bigint' ? info.minCommitDeposit : null,
    maxCommitDeposit: typeof info.maxCommitDeposit === 'bigint' ? info.maxCommitDeposit : null,
    maxTrancheBps: typeof info.maxTrancheBps === 'bigint' ? info.maxTrancheBps : null,
  };
  const inputs = {
    vault: el('input', { id: 'c-vault', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x... vetted ERC-4626 vault' }),
    verifier: el('input', { id: 'c-verifier', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x... IFalsifier verifier' }),
    claimParams: el('textarea', { id: 'c-claim', rows: 2, autocomplete: 'off', spellcheck: 'false', placeholder: '0x... ABI-encoded claimParams (max 2048 bytes)' }),
    specHash: el('input', { id: 'c-spec', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x + 64 hex chars (bytes32)' }),
    metadataRef: el('input', { id: 'c-meta', type: 'text', autocomplete: 'off', placeholder: 'optional reference string (e.g. ipfs://...)' }),
    unbondingDays: el('input', { id: 'c-unbond', type: 'text', inputmode: 'numeric', autocomplete: 'off', value: '30' }),
    trancheBps: el('input', { id: 'c-tranche', type: 'text', inputmode: 'numeric', autocomplete: 'off', value: '0' }),
    commitDepositWei: el('input', {
      id: 'c-deposit',
      type: 'text',
      inputmode: 'numeric',
      autocomplete: 'off',
      value: bounds.minCommitDeposit !== null ? bounds.minCommitDeposit.toString() : '',
      placeholder: 'wei (within MIN/MAX_COMMIT_DEPOSIT)',
    }),
    assets: el('input', { id: 'c-assets', type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: 'collateral asset raw integer units' }),
    minSharesOut: el('input', { id: 'c-minshares', type: 'text', inputmode: 'numeric', autocomplete: 'off', value: '0' }),
  };
  const out = el('div', { id: 'c-out', role: 'status', 'aria-live': 'polite' });
  const field = (label, input) => el('div', { class: 'field' }, el('label', { for: input.getAttribute('id'), text: label }), input);

  const generate = () => {
    setChildren(out);
    const parsed = validateCreateBondInput({
      vault: inputs.vault.value,
      verifier: inputs.verifier.value,
      claimParams: inputs.claimParams.value,
      specHash: inputs.specHash.value,
      metadataRef: inputs.metadataRef.value,
      unbondingDays: inputs.unbondingDays.value,
      trancheBps: inputs.trancheBps.value,
      commitDepositWei: inputs.commitDepositWei.value,
      assets: inputs.assets.value,
      minSharesOut: inputs.minSharesOut.value,
    }, bounds);
    if (!parsed.ok) {
      setChildren(out, el('div', { class: 'banner banner-amber', role: 'alert', text: parsed.error }));
      return;
    }
    let cmds;
    try {
      cmds = buildCreateBondCommands({ registry: ctx.settings.registry, validated: parsed.value });
    } catch (e) {
      setChildren(out, el('div', { class: 'banner banner-amber', role: 'alert', text: e.message }));
      return;
    }
    const items = [];
    for (const w of parsed.warnings) items.push(el('div', { class: 'banner banner-amber', role: 'note', text: w }));
    items.push(
      el('p', { class: 'muted', text: cmds.note }),
      cmdBlock('Approve exact collateral amount', 'Reads vault.asset() and approves PopperRegistry.', cmds.approveCmd),
      cmdBlock('Create bond', 'Uses explicit --gas-limit 3000000 so SafeCalls receives its full vault-view gas floor.', cmds.createCmd),
    );
    setChildren(out, ...items);
  };

  const pull = buildPullWithdrawCommands({ registry: ctx && ctx.settings ? ctx.settings.registry : '', vault: '' });
  const boundsLine = [
    bounds.minCommitDeposit !== null ? 'MIN_COMMIT_DEPOSIT=' + rawUnits(bounds.minCommitDeposit) + ' wei' : null,
    bounds.maxCommitDeposit !== null ? 'MAX_COMMIT_DEPOSIT=' + rawUnits(bounds.maxCommitDeposit) + ' wei' : null,
    bounds.maxTrancheBps !== null ? 'MAX_TRANCHE_BPS=' + rawUnits(bounds.maxTrancheBps) : null,
  ].filter(Boolean).join(', ');

  return el('section', { class: 'claimant-section', 'aria-labelledby': 'claimant-title' },
    el('h3', { id: 'claimant-title', text: 'Create a bond (read-only cast CLI builder)' }),
    el('p', { text: 'Build copyable Foundry cast commands locally in your browser. This page never signs, never connects a wallet, and never broadcasts transactions.' }),
    boundsLine ? el('p', { class: 'muted mono', text: 'Active registry bounds: ' + boundsLine }) : null,
    el('p', { class: 'banner banner-amber', role: 'note', text: 'Immutable risk disclosure: once deployed, a bond\'s vault, verifier, claimParams, unbondingPeriod, trancheBps, and commitDepositWei cannot be changed. Always verify verifier bytecode and run a dry-run simulation first.' }),
    el('form', { class: 'claimant-form', on: { submit: (e) => { e.preventDefault(); generate(); } } },
      field('Vault address (ERC-4626, EIP-55)', inputs.vault),
      field('Verifier address (IFalsifier, EIP-55)', inputs.verifier),
      field('Claim params (hex bytes, max 2048 B)', inputs.claimParams),
      field('Spec hash (bytes32 hex)', inputs.specHash),
      field('Metadata reference (event-only string, optional)', inputs.metadataRef),
      field('Unbonding period (days, >= 14)', inputs.unbondingDays),
      field('Burned tranche (bps, <= MAX_TRANCHE_BPS)', inputs.trancheBps),
      field('Hunter commit deposit (wei)', inputs.commitDepositWei),
      field('Collateral assets (raw integer units)', inputs.assets),
      field('Minimum shares out (slippage floor)', inputs.minSharesOut),
      el('div', { class: 'actions' }, el('button', { type: 'submit', text: 'Generate cast commands' })),
    ),
    out,
    el('div', { class: 'claimant-section' },
      el('h3', { text: 'Pull withdrawals & fee sweeps' }),
      el('p', { class: 'muted', text: 'All settlements, slashes, refunds, and yield skims record ledger credits only. Pull your funds explicitly with cast:' }),
      cmdBlock('Withdraw credited vault shares', 'Pulls shares from shareCredits[vault][account].', pull.withdrawShares),
      cmdBlock('Withdraw refunded ETH', 'Pulls ETH from ethCredits[account].', pull.withdrawEth),
      cmdBlock('Sweep protocol fees (permissionless)', 'Pushes accumulated fee shares for a vault to the immutable FEE_SINK.', pull.sweepFees),
    ),
  );
}

/** Link to the tiers' source URL when it is a safe URL (placeholder text otherwise). */
export function sourceLink(entry) {
  return entry ? link(entry.name, entry.source) : null;
}
