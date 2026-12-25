// views-account.js - the account ledger page: ETH credits and vault share credits the registry holds for a typed address,
// each with an unsigned withdrawal export. Logic lives in account.js; everything reaches the DOM through dom.js (text nodes
// only). Read-only: no key, no wallet, nothing is signed or sent. The typed address is kept in memory only. It also owns
// registryNotice(), what these extra pages say when the registry behind the connection is not one this client can vouch for,
// and sourceNotices(), what the prepare and discover pages say when their reads are not cross-checked.
// Typed fields need nothing here to survive "Refresh from chain": app.js inputCarry takes any field with an id, once it
// draws this page through routes.js (the withdrawal forms are built after a lookup, so what was typed there is lost).
// Licence: MIT.

import { el, setChildren, chip } from './dom.js';
import { formatNative, rawUnits, sanitizeLine } from './format.js';
import { describeFailure } from './registry.js';
import { SourceDisagreement, hostKey } from './sources.js';
import { registryReadFlags } from './status.js';
import { toChecksumAddress } from './address.js';
import { BURN_ADDRESS } from './actions.js';
import { txExportPanel } from './views-tx.js';
import { parseAccountInput, newestIds, vaultsFromViews, mergeVaults, readCredits, buildWithdrawal, SCAN_LIMIT, MAX_QUERIED_VAULTS } from './account.js';

let generation = 0;

/** Discard answers still on the way. The router calls this on navigation and reconnect. */
export function stopAccountViews() {
  generation++;
}

const banner = (level, text) => el('p', { class: 'banner banner-' + level, role: level === 'red' ? 'alert' : 'note', text });
const row = (k, v) => el('div', { class: 'kv' }, el('dt', { text: k }), el('dd', { class: 'mono wrap', text: String(v) }));
const field = (label, input) => el('div', { class: 'field' }, el('label', { for: input.getAttribute('id'), text: label }), input);

/**
 * What a page says about the registry in the settings, judged by the connection (assess.js flags in ctx.regAssess, the
 * code size, and status.js registryReadFlags). `blocked` means there is no registry to talk to: the page must read and
 * prepare nothing. An unknown registry is warned about, not blocked, the same as the rest of the client treats it.
 * @returns {{blocked: boolean, text: string, node: Element} | null} null when there is nothing to say
 */
export function registryNotice(ctx) {
  const info = ctx?.info;
  if (!info) return null;
  const flags = ctx.regAssess?.flags ?? [];
  const has = (code) => flags.some((f) => f.code === code);
  const say = (blocked, level, text) => ({ blocked, text, node: banner(level, text) });
  if (info.registryCode?.size === 0 || has('NO_REGISTRY_CODE') || registryReadFlags(info, ctx.regAssess).some((f) => f.code === 'NOT_A_REGISTRY')) {
    return say(true, 'red', 'There is no PopperRegistry at the address in your settings (no code there, or bondCount() does not answer like one). Nothing is read or prepared. Check the registry address and the chain in the settings and connect again.');
  }
  if (has('UNKNOWN_REGISTRY')) {
    return say(false, 'red', 'The registry in your settings is not one this client pins (unknown address or code), so it may not behave as this page describes. Compare the address and chain with the ones you meant to use before you rely on anything here or sign anything.');
  }
  if (has('CODE_UNAVAILABLE')) {
    return say(false, 'amber', 'The registry code could not be read, so it is not checked against the pinned one. Press "Refresh from chain" to try again.');
  }
  return null;
}

/**
 * The amber banners for reads that are not cross-checked, worded as on the create page. Nothing for a red session: the
 * caller shows the disagreement itself.
 * @returns {Element[]}
 */
export function sourceNotices(ctx) {
  const { agreement, active } = ctx.reader;
  if (agreement?.level === 'red') return [];
  const endpoints = active ? active.length : 1;
  const texts = [];
  if (endpoints < 2) texts.push('One RPC endpoint only: these reads are not cross-checked.');
  else if (agreement?.level !== 'ok') texts.push(sanitizeLine(agreement?.text || 'The connection could not be fully cross-checked.', 300));
  const { rpc, rpc2 } = ctx.settings ?? {};
  if (endpoints > 1 && rpc2 && hostKey(rpc) === hostKey(rpc2)) texts.push('Both RPC URLs are on the same host: that is one source, so these reads are not cross-checked.');
  return texts.map((t) => banner('amber', t));
}

/** One withdrawal form. Editing a field throws away the panel built from the old values. */
function withdrawForm(ctx, { kind, n, credit, vault, account }) {
  const toIn = el('input', { id: `acct-to-${n}`, type: 'text', autocomplete: 'off', spellcheck: 'false', value: account });
  const amountIn = el('input', { id: `acct-amount-${n}`, type: 'text', inputmode: 'numeric', autocomplete: 'off', value: String(credit) });
  const panel = el('div', {});
  const status = el('p', { role: 'status', 'aria-live': 'polite' });
  const clear = () => {
    setChildren(panel);
    status.textContent = '';
  };
  toIn.addEventListener('input', clear);
  amountIn.addEventListener('input', clear);
  const name = kind === 'eth' ? 'withdrawEth' : 'withdrawShares';
  const build = () => {
    clear();
    try {
      const want = ctx.settings.chainId;
      if (want !== null && want !== undefined && BigInt(want) !== ctx.info.chainId) throw new Error('The connected chain id does not match the settings; reconnect first.');
      const tx = buildWithdrawal({ kind, chainId: ctx.info.chainId, registry: toChecksumAddress(ctx.settings.registry), credit, vault, to: toIn.value, amount: amountIn.value });
      setChildren(panel, txExportPanel(tx));
      status.textContent = 'Unsigned transaction built. It must be signed by ' + account + '.';
    } catch (e) {
      status.textContent = 'Not built: ' + sanitizeLine(e.message, 200);
    }
  };
  return el('div', {},
    el('form', { on: { submit: (e) => { e.preventDefault(); build(); } } },
      field('Recipient address', toIn),
      field(kind === 'eth' ? 'Amount in wei' : 'Amount in vault share base units', amountIn),
      el('div', { class: 'actions' }, el('button', { type: 'submit', text: `Build unsigned ${name}` })),
    ),
    status,
    panel,
  );
}

function ledger(ctx, value, credits) {
  const account = value.checksum;
  const burn = value.account === BURN_ADDRESS;
  const sink = typeof ctx.info.feeSink === 'string' && value.account === ctx.info.feeSink.toLowerCase();
  let n = 0;
  const form = (kind, amount, vault) => (!burn && amount > 0n ? withdrawForm(ctx, { kind, n: ++n, credit: amount, vault, account }) : null);
  const eth = credits.eth;
  const ethForm = eth.amount === null ? null : form('eth', eth.amount); // built first: field ids follow page order
  const shares = credits.shares.map((s) => {
    const vault = toChecksumAddress(s.vault);
    const known = s.amount !== null;
    if (known && s.amount === 0n) return null;
    return el('section', { 'aria-label': 'Share credit in vault ' + vault },
      el('h4', { text: 'Vault ' + vault }),
      known
        ? el('dl', { class: 'summary' }, row('Share credit (vault share base units)', rawUnits(s.amount)))
        : banner('amber', 'UNKNOWN: this share credit could not be read (' + sanitizeLine(s.error, 160) + '). It is not zero, just not checked.'),
      known ? form('shares', s.amount, s.vault) : null,
    );
  });
  const zero = credits.shares.filter((s) => s.amount === 0n).length;
  return [
    el('p', {}, el('strong', { text: 'Account: ' }), el('code', { class: 'wrap', text: account }), ' ',
      value.unchecksummed ? chip('NO CHECKSUM - compare every character with your source', 'amber') : chip('CHECKSUM OK', 'ok')),
    burn ? banner('amber', 'This is the burn address. Nobody holds its key, so these credits can never be withdrawn.') : null,
    sink ? banner('info', 'This is the fee sink. Anyone can also push its share credits out with sweepFees.') : null,
    el('h3', { text: 'ETH credit' }),
    el('p', { class: 'muted', text: 'Native currency from commit deposits and refunds that the registry owes this address.' }),
    eth.amount === null
      ? banner('amber', 'UNKNOWN: the ETH credit could not be read (' + sanitizeLine(eth.error, 160) + '). It is not zero, just not checked.')
      : el('dl', { class: 'summary' }, row('ETH credit', `${formatNative(eth.amount)} (raw ${rawUnits(eth.amount)} wei)`)),
    ethForm,
    el('h3', { text: 'Vault share credits' }),
    el('p', { class: 'muted', text: 'Shares of an ERC-4626 vault, not the underlying asset. Redeeming them for the asset is a separate call to the vault, outside this registry, and may give back more or less than went in.' }),
    credits.shares.length === 0 ? el('p', { text: 'No vault was queried, so share credits were not checked. Type a vault address above.' }) : null,
    shares,
    zero ? el('p', { class: 'muted', text: `${zero} of ${credits.shares.length} queried vaults show a zero share credit for this account.` }) : null,
  ];
}

/**
 * The account page. Starts with the h2#view-title.
 * @param {object} ctx {reader (Sources), info, settings: {registry, chainId}, onDisagreement}
 * @param {{account?: string|null}} [opts] account: prefilled only, nothing is read until the button is pressed
 */
export function renderAccount(ctx, opts = {}) {
  const accountIn = el('input', { id: 'acct-address', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x + 40 hex characters' });
  // Never cut a longer value down: its first 42 characters would read as a valid, different address.
  accountIn.value = typeof opts.account === 'string' && opts.account.length <= 42 ? opts.account : '';
  const vaultsIn = el('textarea', { id: 'acct-vaults', rows: '3', autocomplete: 'off', spellcheck: 'false', placeholder: 'optional: more vault addresses' });
  const live = el('p', { id: 'acct-live', role: 'status', 'aria-live': 'polite' });
  const out = el('div', { id: 'acct-out' });
  const notice = registryNotice(ctx);

  const run = async () => {
    const mine = ++generation;
    setChildren(out);
    if (notice?.blocked) {
      live.textContent = notice.text;
      return;
    }
    const parsed = parseAccountInput({ account: accountIn.value, vaults: vaultsIn.value });
    if (!parsed.ok) {
      live.textContent = parsed.error + '. Correct it and press "Show credits" again.';
      return;
    }
    const v = parsed.value;
    live.textContent = 'Reading...';
    try {
      const count = ctx.info.bondCount;
      const ids = newestIds(count);
      let found = [];
      let coverage;
      if (count === null || count === undefined) coverage = 'No bonds were scanned (bondCount could not be read), so only typed vaults are checked.';
      else if (ids.length === 0) coverage = 'This registry has no bonds, so only typed vaults are checked.';
      else {
        try {
          const views = await ctx.reader.loadBonds(ids);
          if (mine !== generation) return;
          found = vaultsFromViews(views);
          const missed = views.filter((x) => !x.bond).length;
          coverage = `Vaults come from bonds ${ids[0]} to ${ids[ids.length - 1]} of ${count} (newest ${SCAN_LIMIT} at most) plus the ones you typed.`
            + (missed ? ` ${missed} of those bonds could not be read, so a vault may be missing.` : '');
        } catch (e) {
          if (e instanceof SourceDisagreement) throw e;
          coverage = 'The bond scan failed (' + sanitizeLine(describeFailure(e), 160) + '), so only typed vaults are checked.';
        }
      }
      const { vaults, dropped } = mergeVaults(v.vaults, found);
      const credits = await readCredits(ctx.reader, { account: v.account, vaults });
      if (mine !== generation) return;
      // another read may have turned the session red after these reads had passed the check
      const { agreement } = ctx.reader;
      if (agreement.level === 'red') throw new SourceDisagreement(agreement.text, agreement);
      const two = ctx.reader.active.length > 1;
      const unknown = credits.eth.amount === null || credits.shares.some((s) => s.amount === null);
      setChildren(out,
        el('p', { class: 'muted', text: coverage + (dropped ? ` ${dropped} vaults were left out (limit ${MAX_QUERIED_VAULTS}).` : '') }),
        el('p', { class: 'muted', text: `Read at ${ctx.info.pinned === false ? 'the latest block (an endpoint could not serve a pinned one)' : 'block ' + ctx.info.block.number}; it does not update by itself.` }),
        two ? null : banner('amber', 'Single source: only one RPC endpoint answered, so nothing here is cross-checked.'),
        el('p', { text: 'A credit is a ledger entry inside the registry until it is withdrawn. Only the credited account can withdraw it.' }),
        unknown ? banner('amber', 'Some credits could not be read from the node. Check your RPC endpoint and press "Show credits" again, or "Refresh from chain".') : null,
        ledger(ctx, v, credits),
      );
      live.textContent = unknown ? 'Done, but some credits could not be read. They are shown as UNKNOWN.' : 'Done.';
    } catch (e) {
      // The endpoints disagreeing is a fact about the session: report it even when this answer is no longer wanted.
      if (e instanceof SourceDisagreement && typeof ctx.onDisagreement === 'function') ctx.onDisagreement();
      if (mine !== generation) return;
      setChildren(out);
      if (e instanceof SourceDisagreement) {
        setChildren(out, el('div', { class: 'banner banner-red', role: 'alert' }, chip('RPC DISAGREE', 'red'), ' ' + describeFailure(e),
          ' Fix the RPC endpoints in the settings and connect again.'));
        live.textContent = 'Nothing is shown: the two RPC endpoints disagree.';
      } else {
        live.textContent = 'Could not read: ' + sanitizeLine(describeFailure(e), 200) + '. Nothing is shown. Check your RPC endpoint and press "Show credits" again.';
      }
    }
  };

  return el('div', { class: 'account-view' },
    el('h2', { id: 'view-title', tabindex: '-1', text: 'Account ledger' }),
    el('p', { class: 'muted', text: 'Shows what the registry has credited to one address. It only reads: nothing is signed or sent. The address is sent to your RPC endpoints as part of the reads.' }),
    el('p', { class: 'muted', text: 'A withdrawal is offered as an unsigned export. Check the chain id, address, value and call data on the device that signs it: this page cannot see what your wallet shows.' }),
    notice?.node,
    el('form', { class: 'account-form', on: { submit: (e) => { e.preventDefault(); return run(); } } },
      field('Account address', accountIn),
      field('Extra vault addresses (optional, one per line)', vaultsIn),
      el('div', { class: 'actions' }, el('button', { type: 'submit', text: 'Show credits' })),
    ),
    live,
    out,
  );
}
