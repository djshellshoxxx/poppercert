// views-deadlines.js - the deadlines page: one table of absolute deadlines for the bonds in view and for a looked-up commit,
// with a JSON download. Logic lives in deadlines.js; everything reaches the DOM through dom.js (text nodes only). Read-only:
// no key, no wallet, nothing is signed or sent, and no proof or salt is ever an input. Typed fields need nothing here to
// survive "Refresh from chain": app.js inputCarry takes any field with an id, once it draws this page through routes.js
// (a restored field does not reload the table by itself: the button does).
// Licence: MIT.

import { el, setChildren, chip, downloadJson } from './dom.js';
import { parseBondId, sanitizeLine, formatTimestamp } from './format.js';
import { describeFailure } from './registry.js';
import { SourceDisagreement, hostKey } from './sources.js';
import { parseCommitLookupInput } from './commit.js';
import { newestIds } from './account.js';
import { registryNotice } from './views-account.js';
import { STATE } from './metrics.js';
import { bondDeadlines, commitDeadlines, describeDeadline, buildDeadlinesExport, MAX_DEADLINE_BONDS } from './deadlines.js';

let generation = 0;

/** Discard answers still on the way. The router calls this on navigation and reconnect. */
export function stopDeadlinesViews() {
  generation++;
}

const banner = (level, text) => el('p', { class: 'banner banner-' + level, role: level === 'red' ? 'alert' : 'note', text });
const field = (label, input) => el('div', { class: 'field' }, el('label', { for: input.getAttribute('id'), text: label }), input);

/** Up to MAX_DEADLINE_BONDS ids from "1, 2 3". Empty text gives []; anything else invalid gives null. */
function parseIds(text) {
  const parts = String(text).split(/[\s,]+/).filter(Boolean);
  if (parts.length > MAX_DEADLINE_BONDS) return null;
  const ids = parts.map((p) => parseBondId(p));
  return ids.includes(null) ? null : [...new Set(ids)];
}

function table(rows, now, label) {
  const head = el('tr', {}, ['Bond', 'Deadline', 'UTC time', 'Time remaining', 'What it means'].map((t) => el('th', { scope: 'col', text: t })));
  const body = rows.map((r) => {
    const d = describeDeadline(r.at, now);
    return el('tr', {},
      el('th', { scope: 'row', text: '#' + r.bondId }),
      el('td', { text: r.label }),
      el('td', { class: 'mono', text: d.utc }),
      el('td', { text: d.remaining }),
      el('td', { text: r.note }));
  });
  return el('div', { class: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': label },
    el('table', {}, el('thead', {}, head), el('tbody', {}, body)));
}

/**
 * The deadlines page. Starts with the h2#view-title.
 * @param {object} ctx {reader (Sources), info, settings: {registry, chainId}, onDisagreement}
 * @param {{bondId?: string|null, autoLoad?: boolean}} [opts] bondId prefills (and limits to) one bond
 */
export function renderDeadlines(ctx, opts = {}) {
  const idsIn = el('input', { id: 'dl-bonds', type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: `empty: the newest ${MAX_DEADLINE_BONDS} bonds` });
  idsIn.value = typeof opts.bondId === 'string' && parseBondId(opts.bondId) !== null ? opts.bondId : '';
  const hunterIn = el('input', { id: 'dl-hunter', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x... hunter address' });
  const hashIn = el('input', { id: 'dl-hash', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x + 64 hex (commit hash only, never proof or salt)' });
  const live = el('p', { id: 'dl-live', role: 'status', 'aria-live': 'polite' });
  const bondOut = el('div', { id: 'dl-bond-out' });
  const commitOut = el('div', { id: 'dl-commit-out' });
  const exportOut = el('div', { id: 'dl-export' });
  const notice = registryNotice(ctx);
  const refused = (target) => {
    if (!notice?.blocked) return false;
    setChildren(target);
    live.textContent = notice.text;
    return true;
  };

  // What the download holds: the rows on screen, and which bond ids the bond lookup did and did not read.
  let bondRows = [];
  let bondReport = null; // {covered, notChecked}; null without a bond lookup
  let commitRows = [];
  let checked = { bonds: true, commit: true };
  // Only the newest submit of each form may write its answer.
  const seq = { bonds: 0, commit: 0 };
  const begin = (part) => {
    const mine = ++seq[part];
    const at = generation;
    return () => mine !== seq[part] || at !== generation;
  };

  // Two URLs on one host are one source (sources.js hostKey).
  const { rpc, rpc2 } = ctx.settings;
  const sameHost = !!rpc2 && hostKey(rpc) === hostKey(rpc2);
  const two = () => ctx.reader.active.length > 1 && !sameHost;
  // Another read may have turned the session red after this one had passed the check.
  const assertAgreed = () => {
    const { agreement } = ctx.reader;
    if (agreement.level === 'red') throw new SourceDisagreement(agreement.text, agreement);
  };
  // One button for the life of the page: rebuilding it on every answer would drop the focus of someone standing on it.
  const save = el('button', {
    type: 'button',
    text: 'Download JSON',
    on: {
      click: () => {
        try {
          assertAgreed(); // a superseded read can turn the session red while rows are on screen
          const rows = [...bondRows, ...commitRows];
          const crossChecked = two() && (!bondReport || checked.bonds) && (!commitRows.length || checked.commit);
          downloadJson('popper-deadlines.json', buildDeadlinesExport({ chainId: ctx.info.chainId, registry: ctx.settings.registry, block: ctx.info.block, crossChecked, rows, ...bondReport }));
        } catch (e) {
          live.textContent = 'Download failed: ' + sanitizeLine(e.message, 200);
        }
      },
    },
  });
  const saveBox = el('div', { class: 'actions' }, save);
  let offered = false;
  const refreshExport = () => {
    const wanted = bondRows.length + commitRows.length > 0;
    if (wanted === offered) return;
    offered = wanted;
    setChildren(exportOut, wanted ? saveBox : null);
  };

  /** The endpoints disagreeing is a fact about the session: reported even when the answer is no longer wanted. */
  const report = (e) => {
    if (e instanceof SourceDisagreement && typeof ctx.onDisagreement === 'function') ctx.onDisagreement();
  };

  /** A disagreement wipes everything on the page; any other failure only the part that asked. */
  const fail = (e, target) => {
    if (e instanceof SourceDisagreement) {
      seq.bonds++;
      seq.commit++;
      bondRows = [];
      bondReport = null;
      commitRows = [];
      setChildren(bondOut);
      setChildren(commitOut);
      setChildren(target, el('div', { class: 'banner banner-red', role: 'alert' }, chip('RPC DISAGREE', 'red'), ' ' + describeFailure(e),
        ' Nothing is shown. Fix the RPC endpoints in the settings and connect again.'));
      live.textContent = 'Nothing is shown: the two RPC endpoints disagree.';
    } else {
      const button = target === bondOut ? 'Show bond deadlines' : 'Show commit deadlines';
      setChildren(target, banner('amber', 'Not checked: ' + sanitizeLine(describeFailure(e), 200) + `. Check your RPC endpoint and press "${button}" again, or "Refresh from chain".`));
      live.textContent = 'Could not read.';
    }
    refreshExport();
  };

  const loadBonds = async () => {
    const stale = begin('bonds');
    bondRows = [];
    bondReport = null;
    setChildren(bondOut);
    refreshExport();
    if (refused(bondOut)) return;
    let ids = parseIds(idsIn.value);
    if (ids === null) {
      live.textContent = `Bond ids must be positive whole numbers, at most ${MAX_DEADLINE_BONDS} of them.`;
      return;
    }
    const count = ctx.info.bondCount;
    let coverage = '';
    if (!ids.length) {
      if (count === null || count === undefined) {
        setChildren(bondOut, banner('amber', 'Not checked: bondCount could not be read. Type a bond id instead.'));
        live.textContent = 'Could not read.';
        return;
      }
      ids = newestIds(count, MAX_DEADLINE_BONDS);
      if (!ids.length) {
        setChildren(bondOut, el('p', { text: 'This registry has no bonds yet.' }));
        live.textContent = 'This registry has no bonds yet.';
        return;
      }
      coverage = `Showing bonds ${ids[0]} to ${ids[ids.length - 1]} of ${count}.`;
    }
    live.textContent = 'Reading bonds...';
    try {
      const views = await ctx.reader.loadBonds(ids);
      if (stale()) return;
      assertAgreed();
      const unread = (v) => !v.bond;
      const partial = (v) => Array.isArray(v.unchecked) && (v.unchecked.includes('bond') || v.unchecked.includes('isChallenged'));
      bondReport = { covered: views.filter((v) => !unread(v)).map((v) => v.id), notChecked: views.filter(unread).map((v) => v.id) };
      checked.bonds = !views.some((v) => unread(v) || partial(v));
      if (views.length && views.every((v) => v.bond && v.bond.state === STATE.NONE)) {
        const which = views.map((v) => '#' + v.id).join(', ');
        const text = `No such bond: ${which} ${views.length > 1 ? 'do' : 'does'} not exist in this registry`
          + (count === null || count === undefined ? '' : `, which has ${count} bond(s)`)
          + '. Check the id and the registry address, or empty the field to see the newest bonds.';
        setChildren(bondOut, banner('amber', text));
        live.textContent = text;
        return;
      }
      const notes = [];
      for (const v of views) {
        if (unread(v)) {
          notes.push(`Bond #${v.id}: could not be read, not checked.`);
          continue;
        }
        if (partial(v)) {
          notes.push(`Bond #${v.id}: not cross-checked, one endpoint could not be read.`);
        }
        const d = bondDeadlines({ bondId: v.id, bond: v.bond, now: ctx.info.block.timestamp, challenged: v.challenged, revealWindow: ctx.info.revealWindow, commitMaturity: ctx.info.commitMaturity });
        bondRows.push(...d.rows);
        notes.push(...d.notes.map((n) => `Bond #${v.id}: ${n}`));
      }
      setChildren(bondOut,
        coverage ? el('p', { class: 'muted', text: coverage }) : null,
        bondRows.length
          ? table(bondRows, ctx.info.block.timestamp, 'Bond deadlines')
          : views.some((v) => !v.bond)
            ? banner('amber', 'Not checked: some of these bonds could not be read, so there may be open deadlines that are not shown.')
            : el('p', { text: 'No open deadlines for these bonds.' }),
        notes.length ? el('ul', {}, notes.map((n) => el('li', { text: n }))) : null,
      );
      live.textContent = views.some((v) => !v.bond) ? 'Done, but some bonds could not be read: they are not checked.' : 'Done.';
      refreshExport();
    } catch (e) {
      report(e);
      if (stale()) return;
      fail(e, bondOut);
      if (!(e instanceof SourceDisagreement)) {
        // nothing that was asked for was read; a download made possible by a commit lookup has to say so
        bondRows = [];
        bondReport = { covered: [], notChecked: ids };
        checked.bonds = false;
        refreshExport();
      }
    }
  };

  const lookupCommit = async () => {
    const stale = begin('commit');
    commitRows = [];
    setChildren(commitOut);
    refreshExport();
    if (refused(commitOut)) return;
    const parsed = parseCommitLookupInput({ hunter: hunterIn.value, commitHash: hashIn.value });
    if (!parsed.ok) {
      setChildren(commitOut, el('p', { class: 'banner banner-amber', role: 'alert', text: parsed.error }));
      live.textContent = 'Nothing was looked up.'; // an earlier lookup that this one replaced will not report any more
      return;
    }
    const { commitMaturity, revealWindow } = ctx.info;
    if (commitMaturity === null || commitMaturity === undefined || revealWindow === null || revealWindow === undefined) {
      setChildren(commitOut, banner('amber', 'Not checked: COMMIT_MATURITY or REVEAL_WINDOW could not be read from the registry. Reconnect and retry.'));
      live.textContent = 'Could not read.';
      return;
    }
    live.textContent = 'Reading the commit...';
    try {
      const commit = await ctx.reader.getCommit(parsed.value.hunter, parsed.value.commitHash);
      if (stale()) return;
      assertAgreed();
      const now = ctx.info.block.timestamp;
      if (!commit || commit.committedAt === 0n) {
        const { summary } = commitDeadlines({ commit: null, commitMaturity, revealWindow, now });
        setChildren(commitOut, el('p', { text: summary + ' Check the hunter address and the commit hash.' }));
        live.textContent = summary;
        return;
      }
      // Without the bond and its verifier code the phase is unknown; the two times come from the record alone and still hold.
      let view = null;
      try {
        [view] = await ctx.reader.loadBonds([commit.bondId]);
      } catch (e) {
        if (e instanceof SourceDisagreement) throw e;
      }
      if (stale()) return;
      assertAgreed();
      const usable = !!(view && view.bond && view.verifierCode
        && !(view.unchecked || []).some((k) => k === 'bond' || k === 'verifierCode'));
      const d = commitDeadlines({
        commit, commitMaturity, revealWindow, now,
        bond: usable ? view.bond : null,
        verifierChanged: usable && view.verifierCode.hash !== String(view.bond.verifierCodehash).toLowerCase(),
      });
      commitRows = d.rows;
      checked.commit = usable;
      setChildren(commitOut,
        usable
          ? el('p', {}, el('strong', { text: 'Commit status: ' }), chip(d.status), ' ' + d.summary)
          : banner('amber', 'Status not checked: the bond or its verifier code could not be read. The times below come from the commit record only.'),
        table(commitRows, now, 'Commit deadlines'),
      );
      live.textContent = 'Done.';
      refreshExport();
    } catch (e) {
      report(e);
      if (!stale()) fail(e, commitOut);
    }
  };

  const form = (name, run, ...children) => el('form', { class: name, on: { submit: (e) => { e.preventDefault(); return run(); } } }, children);
  const node = el('div', { class: 'deadlines-view' },
    el('h2', { id: 'view-title', tabindex: '-1', text: 'Deadlines' }),
    el('p', { class: 'muted', text: `Times are UTC and compared with the time of block ${ctx.info.block.number} (${formatTimestamp(ctx.info.block.timestamp)}), not your clock. The page does not update by itself and sends no reminders. It only reads and sends no transaction. A bond with deadlines still open is only not falsified so far.` }),
    notice?.node,
    two() ? null : banner('amber', ctx.reader.active.length > 1
      ? 'Both RPC URLs are on the same host: that is one source, so nothing here is cross-checked.'
      : 'Single source: only one RPC endpoint answered, so nothing here is cross-checked.'),
    el('h3', { text: 'Bonds' }),
    form('deadlines-bonds', loadBonds,
      field('Bond ids (comma separated)', idsIn),
      el('div', { class: 'actions' }, el('button', { type: 'submit', text: 'Show bond deadlines' }))),
    bondOut,
    el('h3', { text: 'One commit' }),
    form('deadlines-commit', lookupCommit,
      field('Hunter address', hunterIn),
      field('Commit hash (bytes32)', hashIn),
      el('div', { class: 'actions' }, el('button', { type: 'submit', text: 'Show commit deadlines' }))),
    commitOut,
    live,
    exportOut,
  );
  if (typeof opts.bondId === 'string' && parseBondId(opts.bondId) === null) {
    setChildren(bondOut, banner('amber', 'Invalid bond id in the address. Type a bond id, or leave the field empty for the newest bonds.'));
  } else if (opts.autoLoad !== false) loadBonds();
  return node;
}
