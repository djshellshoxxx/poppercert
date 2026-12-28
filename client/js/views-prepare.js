// views-prepare.js - the #/prepare page: pick a lifecycle action, type its inputs, see whether the registry would accept
// it at the block that was read, optionally simulate it with eth_call, and get the UNSIGNED transaction (views-tx.js txExportPanel). This page
// never signs or sends and never asks for a key: every transaction is signed by the user in their own wallet. Editing any
// field removes the transaction on screen. A field keeps its element for the life of the page, so that app.js inputCarry
// (once it draws this page through routes.js) puts the action, the bond id and the signing address back after "Refresh
// from chain". It only fills fields that are on the page when it is drawn, so the other fields of an action picked from
// the list start empty again (an action that came from ?action= keeps all of its fields). Tick boxes are never carried.
// A topUp with a signing address also gets the preflight of topup-tx.js (a zero minimum is warned about, never refused).
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { el, setChildren } from './dom.js';
import { parseAddress, toChecksumAddress } from './address.js';
import { isHex } from './bytes.js';
import { parseBondId, sanitizeLine } from './format.js';
import { buildUnsignedTx } from './tx-export.js';
import { txExportPanel } from './views-tx.js';
import { describeFailure } from './registry.js';
import { SourceDisagreement } from './sources.js';
import { yieldLoadOpts } from './yield-reads.js';
import { RpcError } from './rpc.js';
import { PREPARE_ACTIONS, legality } from './prepare.js';
import { topUpPreflight } from './topup-tx.js';
import { ADVISORY } from './preflight.js';
import { registryNotice, sourceNotices } from './views-account.js';
import { STATE } from './metrics.js';

const DEFAULT_ACTION = 'settle';
const MAX_INPUT = 200;
const invalidators = new Set();

/** Drop every transaction on screen and discard in-flight answers. The controller calls this on navigation and reconnect. */
export function stopPrepareViews() {
  for (const invalidate of invalidators) invalidate();
  invalidators.clear();
}

const banner = (level, text) => el('p', { class: 'banner banner-' + level, role: level === 'red' ? 'alert' : 'note', text });
const errorText = (e) => sanitizeLine(describeFailure(e), 200);
const isDisagreement = (e) => e instanceof SourceDisagreement || !!(e && e.name === 'SourceDisagreement');

/** `query` is a URLSearchParams or a plain object, depending on who calls; fall back to the address bar. */
function queryReader(query) {
  let q = query;
  if (!q) {
    const hash = (globalThis.location && globalThis.location.hash) || '';
    const at = hash.indexOf('?');
    q = new URLSearchParams(at >= 0 ? hash.slice(at + 1) : '');
  }
  return (key) => {
    const v = typeof q.get === 'function' ? q.get(key) : Object.hasOwn(q, key) ? q[key] : null;
    return typeof v === 'string' ? v.slice(0, MAX_INPUT) : '';
  };
}

/** Read what the legality check needs. Throws on a disagreement; every other failure comes back as `problem`. */
async function readChain(ctx, name, spec, values) {
  const out = { bond: null, extra: {}, problem: null, partial: false };
  if (!spec.needsBond) return out;
  const id = parseBondId(values.bondId);
  out.extra.bondId = id;
  try {
    const opts = name === 'skimYield' || name === 'harvestYield' || name === 'topUp' ? yieldLoadOpts(ctx.info) : {};
    const [view] = await ctx.reader.loadBonds([id], opts);
    if (!view || !view.bond) {
      out.problem = 'the bond could not be read' + (view && view.errors && view.errors.length ? ': ' + sanitizeLine(view.errors[0], 160) : '');
      return out;
    }
    out.bond = view.bond;
    out.view = view;
    out.partial = !!(view.unchecked && view.unchecked.length);
    if (view.slashable) out.extra.yieldInfo = { liveOk: view.slashable.ok, live: view.slashable.assets, ...(view.yieldReads || {}) };
    if (name === 'resolveCommit') {
      if (view.verifierCode && typeof view.verifierCode.hash === 'string') {
        out.extra.verifierBroken = view.verifierCode.hash.toLowerCase() !== String(view.bond.verifierCodehash).toLowerCase();
      }
      out.extra.commit = await ctx.reader.getCommit(parseAddress(values.hunter).address, values.commitHash.toLowerCase());
    }
  } catch (e) {
    if (isDisagreement(e)) throw e;
    out.problem = 'a read failed: ' + errorText(e);
  }
  return out;
}

/**
 * eth_call of the exact transaction, required to agree on every active endpoint. A revert is a real answer: one endpoint
 * reporting it is enough to withhold, even when the other endpoint failed and nothing could be compared.
 */
async function simulate(ctx, tx, from) {
  const call = { to: tx.to, data: tx.data, value: '0x' + BigInt(tx.value).toString(16), gas: '0x' + BigInt(tx.gas).toString(16) };
  if (from) call.from = from;
  let revertSeen = null;
  const ask = async (r) => {
    try {
      const answer = await r.rpc.request('eth_call', [call, r.tag]);
      if (!isHex(answer)) throw new RpcError('shape', 'eth_call result is not hex');
      return answer.toLowerCase();
    } catch (e) {
      if (e instanceof RpcError && e.kind === 'revert') revertSeen = e;
      throw e;
    }
  };
  try {
    const result = await ctx.reader._agreeCall(
      ask,
      'SIMULATION_DISAGREE',
      'The two RPC endpoints disagree on what this transaction would do.',
    );
    return { outcome: 'passed', result };
  } catch (e) {
    if (isDisagreement(e)) throw e;
    if (e instanceof RpcError && e.kind === 'revert') return { outcome: 'reverted', reason: errorText(e) };
    if (revertSeen) return { outcome: 'reverted', reason: errorText(revertSeen) + ' (from one endpoint; the other endpoint did not answer)' };
    return { outcome: 'none', reason: errorText(e) };
  }
}

/**
 * The page body.
 * @param {object} ctx {reader, info, settings, onDisagreement} as everywhere in views.js
 * @param {{match?: object, query?: URLSearchParams|object}} [opts]
 */
export function renderPrepare(ctx, opts = {}) {
  const query = queryReader(opts.query);
  const wanted = query('action');
  const select = el('select', { id: 'prep-action' }, Object.entries(PREPARE_ACTIONS).map(([k, a]) => el('option', { value: k, text: a.title })));
  select.value = Object.hasOwn(PREPARE_ACTIONS, wanted) ? wanted : DEFAULT_ACTION;

  // One element per field key. What was typed survives a change of action, except amounts: the same field is token units,
  // vault shares or wei depending on the action.
  const made = new Map();
  let inputs = new Map();
  let confirmBox = null;
  let generation = 0;

  const about = el('div', { id: 'prep-about' });
  const fields = el('div', { id: 'prep-fields' });
  const live = el('p', { id: 'prep-live', role: 'status', 'aria-live': 'polite' });
  const out = el('div', { id: 'prep-out' });
  const notice = registryNotice(ctx);

  const invalidate = () => {
    generation++;
    setChildren(out);
    live.textContent = '';
  };
  const watch = (node) => {
    node.addEventListener('input', invalidate);
    node.addEventListener('change', invalidate);
    return node;
  };

  const signer = watch(el('input', { id: 'prep-signer', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x address, never a key' }));
  const simBox = watch(el('input', { id: 'prep-simulate', type: 'checkbox', checked: true }));
  simBox.checked = true;

  const showFields = () => {
    const spec = PREPARE_ACTIONS[select.value];
    if (inputs.has('amount')) inputs.get('amount').value = '';
    inputs = new Map();
    const rows = spec.fields.map((f) => {
      let input = made.get(f.key);
      if (!input) {
        input = watch(el('input', {
          id: 'prep-' + f.key,
          type: 'text',
          autocomplete: 'off',
          spellcheck: 'false',
          inputmode: f.type === 'uint' || f.type === 'bondId' ? 'numeric' : undefined,
          required: !f.optional,
        }));
        input.value = f.key === 'bondId' ? query('bond') : '';
        made.set(f.key, input);
      }
      inputs.set(f.key, input);
      return el('div', { class: 'field' }, el('label', { for: 'prep-' + f.key, text: f.label }), input);
    });
    confirmBox = null;
    if (spec.confirm) {
      confirmBox = watch(el('input', { id: 'prep-confirm', type: 'checkbox' }));
      confirmBox.checked = false;
      rows.push(el('div', { class: 'tx-auto' }, confirmBox, el('label', { for: 'prep-confirm', text: spec.confirm })));
    }
    setChildren(fields, rows);
    setChildren(about,
      el('p', { text: spec.summary }),
      el('dl', { class: 'summary' },
        el('div', { class: 'kv' }, el('dt', { text: 'Who may call it' }), el('dd', { text: spec.who })),
        el('div', { class: 'kv' }, el('dt', { text: 'Cannot be undone' }), el('dd', { text: spec.irreversible }))));
  };
  select.addEventListener('change', () => {
    invalidate();
    showFields();
  });
  showFields();

  const stopWith = (level, text) => {
    setChildren(out, banner(level, text));
    live.textContent = text;
  };

  const submit = async () => {
    invalidate();
    invalidators.add(invalidate);
    const mine = generation;
    const name = select.value;
    const spec = PREPARE_ACTIONS[name];
    if (ctx.reader.agreement && ctx.reader.agreement.level === 'red') return stopWith('red', sanitizeLine(ctx.reader.agreement.text, 300) + ' Nothing is prepared. Fix the RPC endpoints and connect again.');
    if (notice?.blocked) return stopWith('red', notice.text);
    const chainId = ctx.info.chainId;
    if (ctx.settings.chainId !== null && ctx.settings.chainId !== undefined && BigInt(ctx.settings.chainId) !== chainId) {
      return stopWith('red', 'The connected chain id is not the one in your settings. Nothing is prepared.');
    }

    // Validate everything locally before anything is read.
    const values = {};
    for (const [key, input] of inputs) {
      const v = input.value.trim();
      if (v !== '') values[key] = v;
    }
    let tx;
    let from = null;
    try {
      tx = buildUnsignedTx({ action: name, chainId, registry: toChecksumAddress(ctx.settings.registry), params: values });
      const typedSigner = signer.value.trim();
      if (typedSigner) {
        const a = parseAddress(typedSigner);
        if (!a.ok) return stopWith('amber', 'Signing account: ' + a.error + '. Correct it or leave it empty, then press Prepare again.');
        from = a.checksum;
      }
    } catch (e) {
      return stopWith('amber', sanitizeLine(e.message, 200).replace(/\.$/, '') + '. Correct that field and press Prepare again.');
    }
    if (confirmBox && !confirmBox.checked) return stopWith('amber', 'Tick the box first: this action cannot be undone.');

    live.textContent = 'Reading the chain...';
    let read;
    let line;
    let sim = null;
    let pre = null;
    try {
      read = await readChain(ctx, name, spec, values);
      if (mine !== generation) return undefined;
      const now = ctx.info.block.timestamp;
      line = legality(name, read.bond, now, ctx.info, { ...read.extra, signer: from });
      if (name === 'topUp' && from && read.bond && read.bond.state !== STATE.NONE) {
        pre = await topUpPreflight({ reader: ctx.reader, registry: ctx.settings.registry, from, view: read.view, assets: values.assets, minShares: values.minSharesOut });
        if (mine !== generation) return undefined;
      }
      if (simBox.checked) {
        const sender = from || (spec.sender === 'claimant' && read.bond ? read.bond.claimant : null);
        if (!sender && spec.sender !== 'anyone') {
          sim = { outcome: 'none', reason: spec.sender === 'claimant' ? 'the bond claimant is unknown' : 'the result depends on the signing account; type its address to simulate' };
        } else {
          sim = await simulate(ctx, tx, sender);
          sim.from = sender;
        }
      }
      // An older read may have turned the session red after these reads had passed the check.
      const { agreement } = ctx.reader;
      if (agreement?.level === 'red') throw new SourceDisagreement(agreement.text, agreement);
    } catch (e) {
      // The endpoints disagreeing is a fact about the session: report it even when this answer is no longer wanted.
      if (isDisagreement(e) && ctx.onDisagreement) ctx.onDisagreement();
      if (mine !== generation) return undefined;
      if (isDisagreement(e)) {
        return stopWith('red', sanitizeLine(e.message, 300) + ' Nothing is prepared. Fix the RPC endpoints and connect again.');
      }
      return stopWith('red', 'Could not prepare: ' + errorText(e) + '. Check your RPC endpoint and press Prepare again.');
    }
    if (mine !== generation) return undefined;
    // Nothing to offer for a bond that was never created, not even behind "show anyway".
    if (read.bond && read.bond.state === STATE.NONE) {
      const count = ctx.info.bondCount;
      return stopWith('red', `Bond #${read.extra.bondId} does not exist in this registry`
        + (count === null || count === undefined ? '' : `, which has ${count} bond(s)`)
        + '. No transaction is prepared. Check the id on the bond list and the registry address, then press Prepare again.');
    }
    show(tx, values, read, line, sim, pre);
    return undefined;
  };

  // A suggestion is only ever filled in by this button.
  const useMinimum = (shares) => {
    const input = inputs.get('minSharesOut');
    input.value = String(shares);
    invalidate();
    input.focus?.();
    live.textContent = `Minimum shares set to ${shares}. Press Prepare again.`;
  };

  const preflightNotes = (pre, values) => {
    const rows = [el('h3', { id: 'prep-preflight-title', text: 'Top-up preflight' })];
    for (const p of pre.problems) rows.push(banner('amber', 'Not checked: ' + sanitizeLine(p, 300) + '. Press Prepare again before you sign.'));
    for (const b of pre.blockers) rows.push(banner('red', 'Blocker: ' + sanitizeLine(b.message, 300)));
    for (const w of pre.warnings) rows.push(banner('amber', 'Warning: ' + sanitizeLine(w.message, 300)));
    if (pre.allowanceShort) {
      const { token, amount } = pre.allowanceShort;
      rows.push(el('p', { text: `To approve, copy these first, because changing the action clears this list: token ${toChecksumAddress(token)}, amount ${amount}. Then pick the action "${PREPARE_ACTIONS.approve.title}" above, and come back to topUp afterwards.` }));
    }
    const s = pre.suggestedMinShares;
    if (s !== null && (values.minSharesOut === undefined || BigInt(values.minSharesOut) !== s)) {
      rows.push(el('div', { class: 'actions' }, el('button', { type: 'button', text: `Use the suggested minimum: ${s} shares`, on: { click: () => useMinimum(s) } })));
    }
    rows.push(el('p', { class: 'muted', text: ADVISORY }));
    return el('div', { class: 'topup-preflight', role: 'group', 'aria-labelledby': 'prep-preflight-title' }, rows);
  };

  const show = (tx, values, read, line, sim, pre) => {
    const endpoints = ctx.reader.active ? ctx.reader.active.length : 1;
    const notes = [];
    const later = 'your transaction lands later and the state can change in between.';
    notes.push(el('p', { text: `Chain id ${tx.chainId}, from your connection. ` + (ctx.info.pinned === false
      ? `An endpoint could not serve a pinned block, so the reads used the latest block, while times are compared with block ${ctx.info.block.number}; ${later} Press "Refresh from chain" to compare with a newer time.`
      : `Checked against block ${ctx.info.block.number}; ${later} Checking again reads the same block: press "Refresh from chain" to read a newer one.`) }));
    notes.push(sourceNotices(ctx));
    if (read.problem) notes.push(banner('amber', 'Not checked: ' + read.problem + '. Check your RPC endpoint and press Prepare again before you sign.'));
    if (read.partial) notes.push(banner('amber', 'Part of this bond could not be cross-checked with the second endpoint.'));
    notes.push(banner(line.status === 'revert' ? 'red' : line.status === 'unknown' ? 'amber' : 'info', line.text + (line.source ? ` [${line.source}]` : '')));
    if (!sim) {
      notes.push(banner('amber', 'Not simulated: simulation is switched off.'));
    } else if (sim.outcome === 'none') {
      notes.push(banner('amber', 'Not simulated: ' + sim.reason + '.'));
    } else if (sim.outcome === 'reverted') {
      notes.push(banner('red', 'Simulation reverted: ' + sim.reason + (sim.from ? ` (as ${sim.from})` : '')));
    } else {
      notes.push(banner('info', `Simulation did not revert${sim.from ? ` (as ${sim.from})` : ''}. That is not a promise the transaction will succeed.`
        + (endpoints < 2 ? ' One endpoint only, not cross-checked.' : '')));
      if (tx.action === 'approve' && /^0x0{64}$/.test(sim.result)) notes.push(banner('amber', 'The token returned false: it did not accept this approval, even though the call does not revert.'));
      if (tx.action === 'approve' && sim.result === '0x') notes.push(banner('amber', 'The token returned no data. Some real tokens do that, but so does an address with no code: check the token address.'));
    }

    if (pre) {
      notes.push(preflightNotes(pre, values));
    } else if (tx.action === 'topUp') {
      const zero = values.minSharesOut === undefined || BigInt(values.minSharesOut) === 0n;
      notes.push(banner('amber', `No top-up preflight: ${read.bond ? 'it needs the signing account address' : 'the bond could not be read'}.`
        + (zero ? ' Your minimum is 0 or blank, so any share amount above 0 is accepted.' : '')));
    }
    const summary = pre ? ` Top-up preflight: ${pre.blockers.length} blocker(s), ${pre.warnings.length} warning(s).` : '';

    const panel = el('div', {});
    const reverts = line.status === 'revert' || (sim && sim.outcome === 'reverted');
    const blocked = reverts || !!pre?.blockers.length;
    // A preflight blocker can rest on a vault preview, so on its own it is not called an expected revert.
    const why = reverts ? 'it is expected to revert' : 'the top-up preflight found a blocker';
    if (!blocked) {
      setChildren(panel, txExportPanel(tx));
      setChildren(out, notes, panel);
      const unchecked = read.problem || read.partial || !sim || sim.outcome === 'none' || !!pre?.notChecked.length;
      live.textContent = 'Unsigned transaction ready below. ' + (unchecked ? 'Not everything was checked, see the notes. ' : '') + 'Sign it in your own wallet.' + summary;
      return;
    }
    const anyway = el('input', { id: 'prep-anyway', type: 'checkbox' });
    anyway.checked = false;
    anyway.addEventListener('change', () => {
      if (anyway.checked) setChildren(panel, banner('red', `You asked for this although ${why}. If it reverts, it costs gas and changes nothing. It can still take effect if another account signs it or the state changes first.`), txExportPanel(tx));
      else setChildren(panel);
    });
    setChildren(out, notes, el('div', { class: 'tx-auto' }, anyway, el('label', { for: 'prep-anyway', text: `Show anyway (${why})` })), panel);
    live.textContent = `No transaction shown: ${why}.` + summary;
  };

  return el('div', { class: 'prepare-view' },
    el('p', { class: 'muted', text: 'This page builds an unsigned transaction. You sign it in your own wallet or Safe; the page cannot sign or send, and it never asks for a private key or a recovery phrase.' }),
    el('p', { class: 'muted', text: 'Before you sign, check the chain id, address, value and call data on the device that signs: this page cannot see what your wallet shows.' }),
    notice?.node,
    el('p', { class: 'muted', text: 'Creating a bond is not on this page: it has its own page, Create. This page does not prepare a commit or a reveal. The command line does both: tools/popper-cli.mjs hunter commit and tools/popper-cli.mjs hunter reveal. A bond that has not been falsified is not proof that its claim is true.' }),
    el('form', { class: 'tx-form', on: { submit: (e) => { e.preventDefault(); return submit(); } } },
      el('div', { class: 'field' }, el('label', { for: 'prep-action', text: 'Action' }), select),
      about,
      fields,
      el('div', { class: 'field' }, el('label', { for: 'prep-signer', text: 'Signing account address (optional, used for the check and the simulation; it is sent to your RPC endpoints)' }), signer),
      el('div', { class: 'tx-auto' }, simBox, el('label', { for: 'prep-simulate', text: 'Simulate first (a read-only call)' })),
      el('div', { class: 'actions' }, el('button', { type: 'submit', text: 'Prepare' })),
    ),
    live,
    out,
  );
}

/** Route entry for client/js/routes.js. `render` returns the whole page, its h2#view-title included. */
export const route = Object.freeze({
  path: '/prepare',
  name: 'prepare',
  title: 'Prepare a transaction',
  navLabel: 'Prepare',
  render(ctx, opts = {}) {
    return el('div', { class: 'route-prepare' }, el('h2', { id: 'view-title', tabindex: -1, text: 'Prepare a transaction' }), renderPrepare(ctx, opts));
  },
  stop: stopPrepareViews,
});
