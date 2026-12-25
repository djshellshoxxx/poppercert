// views-create.js - the #/create page: build the claim, type the bond terms and the sender address, see what the registry
// would refuse, read the terms of the bond, then get UNSIGNED transactions (views-tx.js txExportPanel) and, when an approve
// is needed, one Safe batch for both. This page never signs or sends and never asks for a key: you sign in your own wallet.
// Editing any field removes the transactions on screen. It takes the claim builder from ctx.claimBuilder when app.js hands
// one over, so that "Refresh from chain" keeps the same builder (and a secret generated in it); app.js inputCarry puts the
// typed fields back by id once it draws this page through routes.js. Which kind the last Build was for goes with the builder,
// so a verifier of another kind stays a blocker. The tick box is never carried. Leaving the page clears everything. No field
// takes a secret.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { el, setChildren, downloadJson } from './dom.js';
import { sanitizeLine, rawUnits } from './format.js';
import { renderClaimBuilder } from './views-claim-builder.js';
import { txExportPanel } from './views-tx.js';
import { SourceDisagreement, hostKey } from './sources.js';
import { describeFailure } from './registry.js';
import { ADVISORY } from './preflight.js';
import { prepareCreate, CreateError } from './create-tx.js';
import { registryNotice } from './views-account.js';

/** [input property, label, hint, numeric] */
const FIELDS = Object.freeze([
  ['vault', 'Vault address (ERC-4626, EIP-55)', 'The stake is deposited here.', false],
  ['verifier', 'Verifier address (EIP-55)', 'Decides what falsifies the bond.', false],
  ['claimParams', 'Claim params (0x hex, max 2048 bytes)', 'Filled in by the builder above, or paste your own.', false],
  ['specHash', 'Spec hash (bytes32)', '0x + 64 hex characters: the keccak256 of the exact bytes of your claim text (one added or changed line break changes it). The registry only stores it. This page does not compute it. Save the text to a file and run: node tools/popper-claim-doc.mjs hash --text <file>', false],
  ['metadataRef', 'Metadata reference (optional)', 'Public, event-only string.', false],
  ['assets', 'Stake amount (raw asset units)', 'Smallest units of the vault asset, not whole tokens.', true],
  ['minSharesOut', 'Minimum shares out (raw units)', 'Left empty means 0. Nothing is filled in for you; a suggestion appears after the check.', true],
  ['unbondingDays', 'Unbonding period (days, 14 to 365)', '', true],
  ['trancheBps', 'Burned tranche (basis points, optional)', 'Empty means 0.', true],
  ['commitDepositWei', 'Hunter commit deposit (wei)', 'What a hunter must post to commit a proof.', true],
]);

const EXPLAIN = Object.freeze({
  UnknownVerifier: 'The page cannot say what would falsify this bond. Read the verifier source yourself: a bond that nothing can falsify looks exactly like a strong one.',
  UnvettedVault: 'Nobody listed this vault for you. A broken, paused or dishonest vault can lose or trap the stake. Check its code and owner yourself.',
  MinSharesZero: 'With a minimum of 0 you accept any share price above nothing, so a pushed-up price or a sandwich can cost you a large part of the stake. The registry loss check does not protect you here: it values the shares at the vault price of that same moment.',
});

const invalidators = new Set();
/** Builder element -> {claimParams, kind} of its last Build: app.js may hand the same builder to the next drawing of the page. */
const lastBuilds = new WeakMap();

/** Drop every transaction on screen and discard answers still on the way. The router calls this on navigation and reconnect. */
export function stopCreateViews() {
  for (const invalidate of invalidators) invalidate();
  invalidators.clear();
}

const banner = (level, text) => el('p', { class: 'banner banner-' + level, role: level === 'red' ? 'alert' : 'note', text });
/** One line without a closing full stop, so that another sentence can follow it. */
const clause = (text) => sanitizeLine(text, 300).replace(/\.$/, '');
const isDisagreement = (e) => e instanceof SourceDisagreement || !!(e && e.name === 'SourceDisagreement');

/** @param {object} ctx {reader, info, settings, tiers, onDisagreement} as everywhere in views.js */
export function renderCreate(ctx) {
  const inputs = {};
  let generation = 0;
  const live = el('p', { id: 'create-live', role: 'status', 'aria-live': 'polite' });
  const out = el('div', { id: 'create-out' });
  const notice = registryNotice(ctx);

  const invalidate = () => {
    generation++;
    setChildren(out);
    live.textContent = '';
  };
  const textInput = (id, numeric) => {
    const input = el('input', { id, type: 'text', autocomplete: 'off', spellcheck: 'false', inputmode: numeric ? 'numeric' : undefined });
    input.addEventListener('input', invalidate);
    input.addEventListener('change', invalidate);
    return input;
  };
  const field = (id, label, input, hint) => {
    if (hint) input.setAttribute('aria-describedby', id + '-hint');
    return el('div', { class: 'field' },
      el('label', { for: id, text: label }), input, hint ? el('span', { id: id + '-hint', class: 'muted', text: hint }) : null);
  };

  const rows = FIELDS.map(([key, label, hint, numeric]) => {
    inputs[key] = textInput('create-' + key, numeric);
    return field('create-' + key, label, inputs[key], hint);
  });
  const from = textInput('create-from', false);

  const builder = (ctx.claimBuilder || renderClaimBuilder)({
    onBuilt: (claimParams, kind) => {
      invalidate();
      lastBuilds.set(builder, { claimParams, kind });
      inputs.claimParams.value = claimParams;
    },
  });

  const stopWith = (level, text) => {
    setChildren(out, banner(level, text));
    live.textContent = text;
  };

  const exportArea = (r) => {
    const box = el('div', { id: 'create-export' });
    const tick = el('input', { id: 'create-read', type: 'checkbox' });
    tick.checked = false;
    const fill = () => {
      if (!tick.checked) return setChildren(box);
      const status = el('p', { class: 'muted', role: 'status', 'aria-live': 'polite' });
      return setChildren(box,
        el('p', { text: `Sign these from ${r.from}, in this order${r.txs.length > 1 ? ': approve first, then createBond once the approve is mined' : ''}. The balance and allowance checks were made for that address.` }),
        r.txs.map((tx) => txExportPanel(tx)),
        r.batch ? el('div', {},
          el('p', { text: 'If the sender is a Safe, one batch holds both calls.' }),
          el('div', { class: 'actions' }, el('button', {
            type: 'button',
            text: 'Download Safe batch (approve + createBond)',
            on: { click: () => {
              try {
                downloadJson('popper-create-bond-safe.json', r.batch);
              } catch (e) {
                status.textContent = sanitizeLine(e.message, 200);
              }
            } },
          })),
          status) : null);
    };
    tick.addEventListener('change', fill);
    return [
      el('h3', { text: 'Terms of the bond you are about to create' }),
      el('p', { class: 'muted', text: 'This is how it behaves once it exists. Read all of it.' }),
      el('ul', { id: 'create-conditions' }, r.conditions.map((c) => el('li', { text: c.text }))),
      el('div', { class: 'tx-auto' }, tick, el('label', { for: 'create-read', text: 'I have read the terms above' })),
      box,
    ];
  };

  const show = (r) => {
    const { rpc, rpc2 } = ctx.settings;
    const notes = [
      el('p', { text: `Chain id ${ctx.info.chainId}, read at block ${r.block.number}. Your transaction lands later and the state can change in between. Nothing was simulated. Checking again reads the same block: reconnect to read a newer one, for example after an approve was mined.` }),
    ];
    if (r.endpoints < 2) notes.push(banner('amber', 'One RPC endpoint only: these reads are not cross-checked.'));
    else if (ctx.reader.agreement?.level !== 'ok') notes.push(banner('amber', sanitizeLine(ctx.reader.agreement?.text || 'The connection could not be fully cross-checked.', 300)));
    if (r.endpoints > 1 && rpc2 && hostKey(rpc) === hostKey(rpc2)) notes.push(banner('amber', 'Both RPC URLs are on the same host: that is one source, so these reads are not cross-checked.'));
    notes.push(r.blockers.map((b) => banner('red', 'Blocker: ' + sanitizeLine(b.message, 300))));
    notes.push(r.warnings.map((w) => banner('amber', 'Warning: ' + (EXPLAIN[w.code] ? clause(w.message) + '. ' + EXPLAIN[w.code] : sanitizeLine(w.message, 300)))));
    if (r.suggestedMinShares !== null) {
      notes.push(el('div', { class: 'actions' },
        el('span', { text: `Suggested minimum shares: ${rawUnits(r.suggestedMinShares)} (the vault preview less a small margin). ` }),
        el('button', { type: 'button', text: 'Use this minimum', on: { click: () => {
          inputs.minSharesOut.value = String(r.suggestedMinShares);
          invalidate();
          inputs.minSharesOut.focus(); // the button just pressed is gone
          live.textContent = 'Minimum shares filled in. Check again.';
        } } })));
    }
    notes.push(el('p', { class: 'muted', text: ADVISORY }));
    setChildren(out, notes, r.txs.length ? exportArea(r) : banner('red', 'No transaction is offered while there is a blocker.'));
    const count = r.warnings.length ? ` ${r.warnings.length} warning(s) below.` : '';
    live.textContent = (r.txs.length ? 'Checked. Read the terms and tick the box to see the unsigned transactions.' : 'Checked. There are blockers, so no transaction is offered. Fix them and check again.') + count;
  };

  const submit = async () => {
    invalidate();
    invalidators.add(invalidate);
    const mine = generation;
    if (ctx.reader.agreement && ctx.reader.agreement.level === 'red') return stopWith('red', sanitizeLine(ctx.reader.agreement.text, 300) + ' Nothing is prepared. Fix the RPC endpoints and connect again.');
    if (notice?.blocked) return stopWith('red', notice.text);
    const wanted = ctx.settings.chainId;
    if (wanted !== null && wanted !== undefined && BigInt(wanted) !== ctx.info.chainId) {
      return stopWith('red', 'The connected chain id is not the one in your settings. Nothing is prepared.');
    }
    const input = Object.fromEntries(FIELDS.map(([key]) => [key, inputs[key].value.trim()]));
    const built = lastBuilds.get(builder); // to catch a verifier of another kind
    if (built && input.claimParams.toLowerCase() === built.claimParams.toLowerCase()) input.kind = built.kind;
    live.textContent = 'Reading the chain...';
    let r;
    try {
      r = await prepareCreate({ reader: ctx.reader, info: ctx.info, registry: ctx.settings.registry, tiers: ctx.tiers, from: from.value, input });
    } catch (e) {
      // The connection is red now whether or not this answer is still wanted: always let the page verdict follow.
      if (isDisagreement(e) && ctx.onDisagreement) ctx.onDisagreement();
      if (mine !== generation) return undefined;
      if (isDisagreement(e)) return stopWith('red', clause(e.message) + '. Nothing is prepared. Fix the RPC endpoints and connect again.');
      if (e instanceof CreateError && e.kind === 'input') return stopWith('amber', clause(e.message) + '. Correct it and press "Check and prepare" again.');
      return stopWith('red', clause(e instanceof CreateError ? e.message : 'Could not prepare: ' + describeFailure(e)) + '. Nothing is prepared. Check your RPC endpoint, press "Refresh from chain" and check again.');
    }
    if (mine !== generation) return undefined;
    show(r);
    return undefined;
  };

  return el('div', { class: 'create-view' },
    el('p', { class: 'muted', text: 'This page builds unsigned transactions. You sign them in your own wallet or Safe; the page cannot sign or send, and it never asks for a private key or a recovery phrase.' }),
    el('p', { class: 'muted', text: 'Before you sign, check the chain id, address, value and call data on the device that signs: this page cannot see what your wallet shows.' }),
    notice?.node,
    el('p', { class: 'muted', text: 'The vault, verifier, claim params, unbonding period, tranche and commit deposit cannot be changed after creation. A bond that has not been falsified is not proof that its claim is true.' }),
    builder,
    el('form', { class: 'tx-form', 'aria-label': 'Bond terms', on: { submit: (e) => { e.preventDefault(); return submit(); } } },
      rows,
      field('create-from', 'Sender address (the account that will sign; sent to your RPC endpoints)', from, 'An address, never a key.'),
      el('div', { class: 'actions' }, el('button', { type: 'submit', text: 'Check and prepare' })),
    ),
    live,
    out,
  );
}

/** Route entry for client/js/routes.js. `render` returns the whole page, its h2#view-title included. */
export const route = Object.freeze({
  path: '/create',
  name: 'create',
  title: 'Create a bond',
  navLabel: 'Create',
  render(ctx) {
    return el('div', { class: 'route-create' }, el('h2', { id: 'view-title', tabindex: -1, text: 'Create a bond' }), renderCreate(ctx));
  },
  stop: stopCreateViews,
});
