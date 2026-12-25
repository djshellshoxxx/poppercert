// views-actions.js - "What can happen now" panel of the bond detail. A thin, read-only shaping layer over actions.js: every
// legality and fee decision comes from analyzeBond / skimOutcome / harvestOutcome (never re-derived here), and the view's
// own already-loaded reads (bond struct, chain time, slashableAssets, and the pinned-block vault reads of yield-reads.js) are the
// only inputs. A vault read (convertToShares, previewWithdraw) that could not be made and cross-checked stays UNKNOWN, never
// guessed. The command text itself lives in the existing CLI drawer; this panel only names the matching drawer entry. An action that is
// legal now is also offered as an unsigned transaction (tx-export.js), folded, for wallets and Safes.
// Text only via dom.js (textContent); static hosting and CSP safe. Licence: MIT.

import { el, chip } from './dom.js';
import { STATE, stateName } from './metrics.js';
import { formatDuration, formatTimestamp, rawUnits } from './format.js';
import { shortAddress, toChecksumAddress } from './address.js';
import { amountText } from './display.js';
import { buildBondActionCommands } from './claimant.js';
import { txFromDueAction } from './tx-export.js';
import { exportDetails } from './views-commit.js';
import {
  ACTION, SIGNATURE, analyzeBond, skimOutcome, harvestOutcome, neededVaultReads, resolveConstants,
} from './actions.js';

export const ACTION_STATUS = Object.freeze({
  READY: 'ready',
  UPCOMING: 'upcoming',
  CLAIMANT_ONLY: 'claimant-only',
  UNKNOWN: 'unknown',
  UNAVAILABLE: 'unavailable',
});

const CHIP = Object.freeze({
  [ACTION_STATUS.READY]: ['READY NOW', 'ok'],
  [ACTION_STATUS.UPCOMING]: ['UPCOMING', 'info'],
  [ACTION_STATUS.CLAIMANT_ONLY]: ['CLAIMANT ONLY', 'info'],
  [ACTION_STATUS.UNKNOWN]: ['UNKNOWN', 'amber'],
  [ACTION_STATUS.UNAVAILABLE]: ['NOT AVAILABLE', 'muted'],
});

/** Display order: what can be done first, then what is coming, then what is unknown or unavailable. */
const PRIORITY = Object.freeze({ ready: 0, 'claimant-only': 1, upcoming: 2, unknown: 3, unavailable: 4 });

const LABEL = Object.freeze({
  [ACTION.SETTLE]: 'Settle the bond (settle)',
  [ACTION.SKIM_YIELD]: 'Skim the protocol yield fee (skimYield)',
  [ACTION.HARVEST_YIELD]: 'Harvest recognised yield (harvestYield)',
  [ACTION.INITIATE_UNBOND]: 'Start unbonding (initiateUnbond)',
});

const CLAIMANT_KEYS = new Set([ACTION.HARVEST_YIELD, ACTION.INITIATE_UNBOND]);

/**
 * Pure: the rows of the panel for a loaded bond view. No DOM, no network.
 * @param {object} view loaded bond view (`id`, `bond`, `slashable`, `token`, `assess`, `metrics.now`, optional `yieldReads`)
 * @param {object} [ctx] `{info, settings}` as in views.js
 * @returns {null | {now: bigint, state: string, open: boolean, rows: object[], missingReads: string[], note: string|null, error: string|null}}
 *   `view.yieldReads` (optional `{feeShares, reservedShares, harvestShares}`, BigInt or null on a failed read) is filled by the bond
 *   detail loader (yield-reads.js) from the pinned block when every endpoint agrees; absent means "could not be read" and the
 *   estimates stay estimates.
 */
export function shapeActions(view, ctx = {}) {
  if (!view || !view.bond || !view.metrics || typeof view.metrics.now !== 'bigint') return null;
  const bond = view.bond;
  if (bond.state === STATE.NONE) return null;
  const now = view.metrics.now;
  const state = stateName(bond.state);
  const out = { now, state, open: false, rows: [], missingReads: [], note: null, error: null };
  const open = bond.state === STATE.ACTIVE || bond.state === STATE.UNBONDING;
  if (!open) {
    out.note = `Bond is ${state}: no lifecycle action remains on the bond itself. Credited vault shares and ETH are pulled by their holders (withdrawShares, withdrawEth), protocol fee shares are swept to FEE_SINK (sweepFees), and unresolved hunter commits are settled from the commit lookup in the hunt panel.`;
    return out;
  }
  out.open = true;

  const info = (ctx && ctx.info) || {};
  const settings = (ctx && ctx.settings) || {};
  const constants = {
    registry: settings.registry,
    chainId: info.chainId,
    feeSink: info.feeSink,
    yieldFeeBps: info.yieldFeeBps,
    commitMaturity: info.commitMaturity,
    revealWindow: info.revealWindow,
  };
  const c = resolveConstants(constants);
  const feeUnknown = info.yieldFeeBps === null; // the registry read of YIELD_FEE_BPS failed: no fee can be computed
  const sl = view.slashable;
  const reads = view.yieldReads && typeof view.yieldReads === 'object' ? view.yieldReads : {};
  const yieldInfo = sl && typeof sl.ok === 'boolean' ? { liveOk: sl.ok, live: sl.assets, ...reads } : undefined;
  const known = !!(view.assess && view.assess.vault && view.assess.vault.known);
  const fmt = (v) => amountText(view.token, v, known);

  let analysis;
  try {
    analysis = analyzeBond({ bond, bondId: view.id, nowSec: now, constants, yieldInfo, includeClaimant: true });
  } catch (e) {
    out.error = 'Actions unavailable: ' + (e instanceof TypeError ? e.message : 'bond data could not be read');
    return out;
  }
  const act = (k) => analysis.actions.find((a) => a.action === k);
  const upc = (k) => analysis.upcoming.find((a) => a.action === k);
  const blk = (k) => analysis.blocked.find((a) => a.action === k);

  // Title of the matching entry in the existing CLI drawer (matched by the function signature); never the command itself.
  let cmds = [];
  try {
    cmds = buildBondActionCommands({ registry: settings.registry, bondId: view.id, bond, settleReady: !!view.metrics.settleReady, chainId: info.chainId ?? settings.chainId ?? null });
  } catch (_) {
    cmds = [];
  }
  const cliTitle = (k) => {
    const hit = cmds.find((x) => typeof x.command === 'string' && x.command.includes('"' + SIGNATURE[k] + '"'));
    return hit ? hit.title : null;
  };
  const claimant = analysis.actions.find((a) => a.signer);
  const claimantNote = claimant ? ' (' + shortAddress(claimant.signer) + ')' : '';

  const txArgs = (a) => (a ? { action: a.action, args: a.args } : null); // what txFromDueAction needs, without the command text
  const row = (key, status, reason, when = null) => out.rows.push({
    key, label: LABEL[key], status, chip: CHIP[status][0], level: CHIP[status][1],
    who: CLAIMANT_KEYS.has(key) ? 'claimant only' + claimantNote : 'anyone', reason, when, cli: cliTitle(key),
    due: status === ACTION_STATUS.READY || status === ACTION_STATUS.CLAIMANT_ONLY ? txArgs(act(key)) : null,
  });
  const countdown = (at) => 'in ' + formatDuration(at - now) + ' (at ' + formatTimestamp(at) + ')';

  /* settle ---------------------------------------------------------------- */
  if (bond.state === STATE.UNBONDING) {
    const s = act(ACTION.SETTLE);
    const u = upc(ACTION.SETTLE);
    if (s) {
      const window = bond.challengeDeadline > now ? ` A reveal window is still open until ${formatTimestamp(bond.challengeDeadline)}; settling closes the bond.` : '';
      row(ACTION.SETTLE, ACTION_STATUS.READY, `Unbonding finished and no hold remains; credits ${rawUnits(bond.shares)} vault shares to the claimant.${window}`);
    } else if (u) {
      row(ACTION.SETTLE, ACTION_STATUS.UPCOMING, bond.holdUntil > bond.unbondReadyAt ? 'Callable once now > holdUntil (a commit challenge extended the hold).' : 'Callable once now > unbondReadyAt.', countdown(u.atSec));
    }
  } else {
    row(ACTION.SETTLE, ACTION_STATUS.UNAVAILABLE, 'Needs an UNBONDING bond; the claimant starts that with initiateUnbond.');
  }

  /* skimYield ------------------------------------------------------------- */
  const differs = (view.disputed ?? []).includes('slashable');
  const noLive = differs ? 'The two RPC endpoints differ about the live vault value (slashableAssets)' : 'The live vault value (slashableAssets) could not be read';
  const sk = skimOutcome({ bond, now, constants: c, yieldInfo });
  const due = act(ACTION.SKIM_YIELD);
  const later = upc(ACTION.SKIM_YIELD);
  const skimBlocked = blk(ACTION.SKIM_YIELD);
  if (feeUnknown) {
    row(ACTION.SKIM_YIELD, ACTION_STATUS.UNKNOWN, 'YIELD_FEE_BPS could not be read from the registry, so the fee cannot be computed.');
  } else if (due) {
    const d = due.details;
    const urgency = d.urgency === 'overdue' ? ' Overdue: the 90-day clamp is already limiting what one call can recognise.' : d.urgency === 'soon' ? ' Due soon: close to the 90-day clamp.' : '';
    row(ACTION.SKIM_YIELD, ACTION_STATUS.READY,
      `Fee ${fmt(d.feeAssets)} on ${fmt(d.recognised)} recognised yield${d.capped ? ' (rate-capped)' : ''}; last skim ${formatDuration(d.elapsed)} ago.${urgency}` +
      (due.exact ? ` Credits ${rawUnits(d.feeShares)} shares to FEE_SINK.` : ' Estimate: the vault share rounding of the fee could not be read and cross-checked.'));
  } else if (later) {
    row(ACTION.SKIM_YIELD, ACTION_STATUS.UPCOMING, `Fee accrues but is below the keeper policy (skim at most every ${formatDuration(c.skimMinIntervalSeconds)}); last skim ${formatDuration(sk.math ? sk.math.elapsed : 0n)} ago.`, countdown(later.atSec));
  } else if (skimBlocked) {
    row(ACTION.SKIM_YIELD, ACTION_STATUS.UNAVAILABLE, skimBlocked.reason + '.');
  } else if (sk.status === 'unknown') {
    row(ACTION.SKIM_YIELD, ACTION_STATUS.UNKNOWN, noLive + ', so yield is unknown.');
  } else if (sk.status === 'noop') {
    row(ACTION.SKIM_YIELD, ACTION_STATUS.UNAVAILABLE, sk.why.charAt(0).toUpperCase() + sk.why.slice(1) + '.');
  } else {
    row(ACTION.SKIM_YIELD, ACTION_STATUS.UNAVAILABLE, 'settle() runs the final skim, so a separate skim is not needed.');
  }

  /* harvestYield (claimant, ACTIVE only) ---------------------------------- */
  if (bond.state !== STATE.ACTIVE) {
    row(ACTION.HARVEST_YIELD, ACTION_STATUS.UNAVAILABLE, 'Needs an ACTIVE bond; after settle() the claimant pulls shares with withdrawShares.');
  } else if (feeUnknown) {
    row(ACTION.HARVEST_YIELD, ACTION_STATUS.UNKNOWN, 'YIELD_FEE_BPS could not be read from the registry, so recognised yield cannot be computed.');
  } else {
    const h = harvestOutcome({ bond, now, constants: c, yieldInfo });
    const ok = act(ACTION.HARVEST_YIELD);
    if (ok) {
      row(ACTION.HARVEST_YIELD, ACTION_STATUS.CLAIMANT_ONLY, `Recognised yield ${fmt(ok.details.recognisedAssets)}; moves ${rawUnits(ok.details.harvestShares)} shares to the claimant's share credit.`);
    } else if (h.status === 'blocked') {
      row(ACTION.HARVEST_YIELD, ACTION_STATUS.UNAVAILABLE, h.why + '.');
    } else if (h.status === 'nothing') {
      row(ACTION.HARVEST_YIELD, ACTION_STATUS.UNAVAILABLE, h.why.charAt(0).toUpperCase() + h.why.slice(1) + '.');
    } else {
      row(ACTION.HARVEST_YIELD, ACTION_STATUS.UNKNOWN, differs ? noLive + ', so the harvestable shares are unknown.' : 'Harvestable shares need vault reads (previewWithdraw, convertToShares) that could not be read and cross-checked.');
    }
  }

  /* initiateUnbond (claimant, ACTIVE only, irreversible) ------------------- */
  const iu = act(ACTION.INITIATE_UNBOND);
  if (iu) {
    row(ACTION.INITIATE_UNBOND, ACTION_STATUS.CLAIMANT_ONLY, `Irreversible: starts the ${formatDuration(bond.unbondingPeriod)} unbonding clock; the bond stays slashable until settle().`);
  } else {
    row(ACTION.INITIATE_UNBOND, ACTION_STATUS.UNAVAILABLE, 'Already unbonding.');
  }

  out.rows = out.rows.map((r, i) => [r, i]).sort((a, b) => PRIORITY[a[0].status] - PRIORITY[b[0].status] || a[1] - b[1]).map((x) => x[0]);
  if (yieldInfo) {
    const need = neededVaultReads({ bond, now, constants: c, yieldInfo, wantHarvest: true });
    out.missingReads = [...new Set(need.map((r) => r.method))];
  }
  return out;
}

/** Pointer to the drawer entry; the command text is never repeated here. */
function cliLine(r) {
  return r.cli ? el('div', { class: 'act-cli muted', text: 'CLI command: "' + r.cli + '" in the commands drawer below.' }) : null;
}

/** The unsigned transaction of a row whose action is legal now, or null. */
function rowExport(r, { registry, chainId }) {
  if (!r.due || !registry || chainId === null) return null;
  return exportDetails('Unsigned transaction', () => txFromDueAction(r.due, { registry: toChecksumAddress(registry), chainId }));
}

function renderRow(r, target) {
  return el(
    'li',
    { class: 'act-row act-row-' + r.status, 'data-action': r.key },
    el('div', { class: 'act-head' }, chip(r.chip, r.level), ' ', el('strong', { text: r.label }), ' ', el('span', { class: 'act-who muted', text: r.who })),
    r.when ? el('div', { class: 'act-when mono wrap', text: r.when }) : null,
    el('div', { class: 'act-reason', text: r.reason }),
    cliLine(r),
    rowExport(r, target),
  );
}

/** Open the existing claimant CLI drawer of this bond detail (no new commands, no navigation). */
function openDrawer(btn) {
  const scope = typeof btn.closest === 'function' ? btn.closest('.detail') : null;
  const drawer = scope && typeof scope.querySelector === 'function' ? scope.querySelector('details.claimant-actions') : null;
  if (!drawer) return;
  drawer.open = true;
  if (typeof drawer.scrollIntoView === 'function') drawer.scrollIntoView({ block: 'start' });
}

/**
 * The panel for a loaded bond view, or null when there is nothing to show (no bond, state NONE, or no chain time).
 * @param {object} view loaded bond view
 * @param {object} [ctx] `{info, settings}`
 */
export function renderActions(view, ctx = {}) {
  const p = shapeActions(view, ctx);
  if (!p) return null;
  const head = [
    el('h3', { id: 'next-actions-title', text: 'What can happen now' }),
    el('p', { class: 'muted', text: 'Chain time ' + formatTimestamp(p.now) + ' (latest block, not your clock). Read-only: this page never signs or sends; run the matching CLI command, or sign the unsigned transaction, yourself.' }),
  ];
  if (p.error) return el('section', { class: 'next-actions', 'aria-labelledby': 'next-actions-title' }, head, el('p', { class: 'muted', text: p.error }));
  if (!p.open) return el('section', { class: 'next-actions', 'aria-labelledby': 'next-actions-title' }, head, el('p', { text: p.note }));
  const target = {
    registry: ctx.settings ? ctx.settings.registry : null,
    chainId: (ctx.info ? ctx.info.chainId : null) ?? (ctx.settings ? ctx.settings.chainId : null) ?? null,
  };
  const btn = el('button', { type: 'button', text: 'Show CLI commands', on: { click: () => openDrawer(btn) } });
  return el(
    'section',
    { class: 'next-actions', 'aria-labelledby': 'next-actions-title' },
    head,
    el('ul', { class: 'act-list', 'aria-label': 'Actions for this bond' }, p.rows.map((r) => renderRow(r, target))),
    p.missingReads.length
      ? el('p', { class: 'muted', text: 'Could not be read and cross-checked: vault ' + p.missingReads.join(', ') + '. Fee-share rounding and harvestable shares stay estimates or unknown until they are read.' })
      : null,
    el('div', { class: 'actions' }, btn),
  );
}

/** Append the panel to `root` (no-op when there is nothing to show). */
export function appendActions(root, view, ctx) {
  const section = renderActions(view, ctx);
  if (section) root.append(section);
}
