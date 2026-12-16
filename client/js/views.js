// views.js - renders the bond list, bond detail and "How to hunt" panels into DOM nodes. All values pass through
// dom.js (text nodes only). `ctx` = {reader, info, settings, tiers, regAssess}. Licence: MIT.

import { el, chip, banners, link } from './dom.js';
import {
  formatUnits, formatAmount, formatCapitalDays, formatDays, formatDuration, formatNative, formatPercent, formatTimestamp, rawUnits,
  shortHex, sanitizeText, parseBondId,
} from './format.js';
import { toChecksumAddress, shortAddress, isAddress, ZERO_ADDRESS } from './address.js';
import { REGISTRY_ABI } from './registry-abi.js';
import { assessBond } from './assess.js';
import { STATE, stateName } from './metrics.js';
import { describeFailure } from './registry.js';
import { commitHashLocal, proofHashOf } from './commit.js';
import { hexToBytes, utf8ToBytes, isHex, isHexN, bytesToHex } from './bytes.js';
import { COMMIT_DOMAIN_HASH } from './commit.js';

export const PAGE_SIZE = 10;

const addr = (a) => (isAddress(a) ? toChecksumAddress(a) : String(a));

/** Amount of the bond's collateral asset with its (sanitised) symbol. */
function amount(view, v) {
  const t = view.token || { decimals: null, symbol: null };
  return formatAmount(v, t.decimals, t.symbol);
}

function verifierCell(view) {
  const a = view.assess;
  if (!view.verifierCode || view.verifierCode.size === 0) return chip('NO CODE', 'red');
  if (!a.verifier.known) return chip('UNAUDITED', 'red');
  return el('span', {}, chip(a.verifier.entry.audited ? 'AUDITED' : 'KNOWN', 'ok'), ' ' + sanitizeText(a.verifier.entry.name, 40));
}

function vaultCell(view) {
  const a = view.assess;
  if (!view.vaultCode || view.vaultCode.size === 0) return chip('NO CODE', 'red');
  if (!a.vault.known) return chip('UNVETTED', 'amber');
  return el('span', {}, chip(a.vault.entry.audited ? 'AUDITED' : 'KNOWN', 'ok'), ' ' + sanitizeText(a.vault.entry.name, 40));
}

function liveCell(view) {
  const b = view.bond;
  if (b.state !== STATE.ACTIVE && b.state !== STATE.UNBONDING) return '-';
  const sl = view.slashable;
  if (!sl || !sl.ok) return chip('UNAVAILABLE', 'amber');
  const bits = [amount(view, sl.assets)];
  if (view.metrics.drawdownBps !== null) bits.push(' ', chip('DRAWDOWN -' + formatPercent(view.metrics.drawdownBps, 10000n) , view.metrics.drawdownBps >= 1000n ? 'red' : 'amber'));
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
        'slashable until ' + formatTimestamp(m.slashableUntil),
      );
    case STATE.FALSIFIED:
      return el('span', {}, chip('BROKEN', 'red'), ' after ' + days);
    case STATE.WITHDRAWN:
      return 'withdrawn after ' + days;
    default:
      return '-';
  }
}

function trancheText(b) {
  const pct = formatPercent(b.trancheBps, 10000n);
  if (b.trancheBps === 0n) return '0%';
  return pct + (b.trancheRecipient.toLowerCase() === ZERO_ADDRESS ? ' (burned)' : ' to ' + shortAddress(b.trancheRecipient));
}

/** Attach metrics and assessment to loaded views. */
export function decorate(ctx, views) {
  for (const v of views) {
    if (!v.bond || v.bond.state === STATE.NONE) continue;
    v.assess = assessBond(ctx.tiers, ctx.info.chainId, v);
  }
  return views;
}

/* ------------------------------------------------------------------ list */

export function renderListSkeleton() {
  return el('p', { role: 'status', text: 'Loading bonds...' });
}

export function renderList(ctx, views, page, pages, count) {
  const rows = views.map((v) => {
    const idCell = el('th', { scope: 'row' }, el('a', { text: '#' + v.id }));
    idCell.firstChild.setAttribute('href', '#/bond/' + v.id);
    if (!v.bond) return el('tr', {}, idCell, el('td', { colspan: 10 }, chip('ERROR', 'red'), ' ' + v.errors.join('; ')));
    if (v.bond.state === STATE.NONE) return el('tr', {}, idCell, el('td', { colspan: 10, text: 'does not exist (state NONE)' }));
    const b = v.bond;
    const flags = [];
    if (v.challenged) flags.push(chip('CHALLENGED', 'amber'));
    if (v.assess.flags.some((f) => f.code === 'VERIFIER_CHANGED')) flags.push(chip('VERIFIER CHANGED', 'red'));
    if (v.tokenProblem) flags.push(chip('TOKEN META', 'amber'));
    return el('tr', {},
      idCell,
      el('td', {}, chip(stateName(b.state), b.state === STATE.ACTIVE ? 'ok' : b.state === STATE.FALSIFIED ? 'red' : 'info')),
      el('td', { text: amount(v, b.principalAssets) }),
      el('td', {}, liveCell(v)),
      el('td', {}, unbrokenCell(v)),
      el('td', { text: v.scs === null ? '?' : formatCapitalDays(v.scs, v.token.decimals) + ' ' + (v.token.symbol ? sanitizeText(v.token.symbol, 12) + '-days' : 'capital-days') }),
      el('td', { text: formatUnits(b.commitDepositWei, 18, 6) + ' native' }),
      el('td', { text: trancheText(b) }),
      el('td', {}, verifierCell(v)),
      el('td', {}, vaultCell(v)),
      el('td', {}, flags),
    );
  });
  const head = ['Bond', 'State', 'Bonded (principal)', 'Live slashable', 'Days unbroken', 'Survival capital-days', 'Hunter commit deposit', 'Tranche', 'Verifier tier', 'Vault tier', 'Flags'];
  const table = el('table', { class: 'bonds' },
    el('caption', { text: 'Bonds ' + (views.length ? '#' + views[0].id + ' to #' + views[views.length - 1].id : '') + ' of ' + count }),
    el('thead', {}, el('tr', {}, head.map((h) => el('th', { scope: 'col', text: h })))),
    el('tbody', {}, rows),
  );
  return el('div', {}, el('div', { class: 'table-wrap' }, table), pager(page, pages));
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
  holdUntil: 'Withdrawal hold until (D16)',
  challengeDeadline: 'Challenge deadline (latest reveal window)',
  scdCheckpoint: 'SCD checkpoint',
  closedAt: 'Closed at',
  trancheBps: 'Tranche (bps of a slash)',
  vault: 'Vault (ERC-4626)',
  verifier: 'Verifier (IFalsifier)',
  trancheRecipient: 'Tranche recipient',
  commitDepositWei: 'Hunter commit deposit (wei)',
  verifierCodehash: 'Verifier codehash recorded at creation',
  specHash: 'Spec hash',
  shares: 'Vault shares held',
  principalAssets: 'Principal (nominal, asset units)',
  baselineAssets: 'Fee high-water mark (asset units)',
  scdAccum: 'SCD accumulator (asset-unit-seconds)',
  claimParams: 'Claim params (hex, never interpreted)',
};

const TIME_FIELDS = new Set(['createdAt', 'unbondReadyAt', 'holdUntil', 'challengeDeadline', 'scdCheckpoint', 'closedAt']);

function fieldValue(view, name, v) {
  const b = view.bond;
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
  add('State', chip(m.state, b.state === STATE.ACTIVE ? 'ok' : b.state === STATE.FALSIFIED ? 'red' : 'info'), view.challenged ? ' ' : '', view.challenged ? chip('CHALLENGED', 'amber') : '');
  add('Bonded (principal)', amount(view, b.principalAssets));
  add('Live slashable value', liveCell(view));
  add('Days unbroken', unbrokenCell(view), el('div', { class: 'muted', text: m.unbrokenLabel }));
  add('Survival capital-days', view.scs === null ? '?' : formatCapitalDays(view.scs, view.token.decimals) + (view.token.symbol ? ' ' + sanitizeText(view.token.symbol, 12) + '-days' : ''), el('div', { class: 'muted', text: 'raw survivalCapitalSeconds: ' + (view.scs === null ? '?' : rawUnits(view.scs)) }));
  add('Hunter commit deposit', formatNative(b.commitDepositWei));
  add('Tranche', trancheText(b));
  add('Verifier tier', verifierCell(view), el('div', { class: 'muted', text: 'local codehash: ' + (view.verifierCode ? view.verifierCode.hash : 'unavailable') + (view.verifierCode ? ' (' + view.verifierCode.size + ' bytes)' : '') }));
  add('Vault tier', vaultCell(view), el('div', { class: 'muted', text: view.vaultCode ? 'local codehash: ' + view.vaultCode.hash + ' (' + view.vaultCode.size + ' bytes)' : 'no code info' }));
  add('Collateral asset', view.token.asset ? addr(view.token.asset) : 'unknown', el('div', { class: 'muted', text: 'decimals: ' + (view.token.decimals ?? 'unavailable') + ', symbol: ' + (view.token.symbol ? sanitizeText(view.token.symbol, 24) : 'unavailable') }));
  root.append(el('dl', { class: 'summary' }, kv));

  const comps = REGISTRY_ABI.find((i) => i.name === 'getBond').outputs[0].components;
  const rows = comps.map((c) => el('tr', {}, el('th', { scope: 'row', text: FIELD_LABELS[c.name] || c.name }), el('td', { class: 'mono wrap', text: fieldValue(view, c.name, b[c.name]) })));
  root.append(
    el('h3', { text: 'Every Bond field (as returned by getBond)' }),
    el('div', { class: 'table-wrap' }, el('table', { class: 'fields' }, el('caption', { text: 'Bond struct' }), el('tbody', {}, rows))),
  );
  if (view.errors.length) root.append(el('p', { class: 'muted', text: 'Partial read errors: ' + view.errors.join('; ') }));
  root.append(renderHunt(ctx, { bondId: view.id, deposit: b.commitDepositWei }));
  return root;
}

/* ------------------------------------------------------------------ hunt */

/** "How to hunt" panel: computes the commit hash locally and cross-checks it with the registry. Read-only. */
export function renderHunt(ctx, preset = {}) {
  const f = {
    bond: el('input', { id: 'h-bond', type: 'text', inputmode: 'numeric', autocomplete: 'off', value: preset.bondId ? String(preset.bondId) : '' }),
    hunter: el('input', { id: 'h-hunter', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x... your hunting address' }),
    proof: el('textarea', { id: 'h-proof', rows: 3, spellcheck: 'false', placeholder: 'the proof exactly as the verifier expects it' }),
    fmt: el('select', { id: 'h-fmt' }, el('option', { value: 'utf8', text: 'proof is UTF-8 text' }), el('option', { value: 'hex', text: 'proof is 0x hex bytes' })),
    salt: el('input', { id: 'h-salt', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x + 64 hex chars (keep secret)' }),
  };
  const out = el('div', { id: 'h-out', role: 'status', 'aria-live': 'polite' });

  const parse = () => {
    const bondId = parseBondId(f.bond.value.trim());
    if (bondId === null) throw new Error('Bond id must be a positive integer');
    const hunter = f.hunter.value.trim().toLowerCase();
    if (!isAddress(hunter)) throw new Error('Hunter must be a 0x address');
    const salt = f.salt.value.trim().toLowerCase();
    if (!isHexN(salt, 32)) throw new Error('Salt must be 32 bytes of hex (0x + 64 chars)');
    let proof;
    if (f.fmt.value === 'hex') {
      const h = f.proof.value.trim();
      if (!isHex(h)) throw new Error('Proof hex must be 0x followed by an even number of hex digits');
      proof = hexToBytes(h);
    } else proof = utf8ToBytes(f.proof.value);
    return { bondId, hunter, salt, proof };
  };

  const compute = async (crossCheck) => {
    out.replaceChildren();
    try {
      const p = parse();
      const proofHash = proofHashOf(p.proof);
      const local = commitHashLocal({ chainId: ctx.settings.chainId, registry: ctx.settings.registry, bondId: p.bondId, hunter: p.hunter, proofHash, salt: p.salt });
      const lines = [
        el('div', {}, el('strong', { text: 'keccak256(proof): ' }), el('code', { text: proofHash })),
        el('div', {}, el('strong', { text: 'commitHash (computed here): ' }), el('code', { text: local })),
      ];
      if (crossCheck) {
        try {
          const onChain = await ctx.reader.commitHashOnChain(p.bondId, p.hunter, proofHash, p.salt);
          lines.push(onChain === local ? el('div', {}, chip('MATCH', 'ok'), ' registry.commitHashOf returned the same hash.') : el('div', {}, chip('MISMATCH', 'red'), ' registry returned ' + onChain + '. Do NOT commit; the RPC, registry address or chain id is wrong.'));
        } catch (e) {
          lines.push(el('div', {}, chip('CHECK FAILED', 'amber'), ' ' + describeFailure(e)));
        }
      }
      const dep = preset.deposit !== undefined ? ' --value ' + preset.deposit + ' (wei, the bond\'s commitDepositWei)' : ' --value <the bond\'s commitDepositWei>';
      lines.push(
        el('p', { class: 'muted', text: 'Step 1 - commit (with your own wallet or cast; this page never sends transactions):' }),
        el('pre', { class: 'mono', text: 'cast send ' + ctx.settings.registry + ' "commitChallenge(uint256,bytes32)" ' + p.bondId + ' ' + local + dep + ' --rpc-url <rpc> --private-key <your key>' }),
        el('p', { class: 'muted', text: 'Step 2 - wait at least ' + (ctx.info.commitMaturity !== null ? formatDuration(ctx.info.commitMaturity) : 'the commit maturity') + ', then reveal within ' + (ctx.info.revealWindow !== null ? formatDuration(ctx.info.revealWindow) : 'the reveal window') + ':' }),
        el('pre', { class: 'mono', text: 'cast send ' + ctx.settings.registry + ' "revealAndFalsify(uint256,bytes,bytes32)" ' + p.bondId + ' ' + bytesToHex(p.proof) + ' ' + p.salt + ' --rpc-url <rpc> --private-key <your key>' }),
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

  const field = (label, input) => el('div', { class: 'field' }, el('label', { for: input.getAttribute('id'), text: label }), input);
  return el('section', { class: 'hunt', 'aria-labelledby': 'hunt-title' },
    el('h3', { id: 'hunt-title', text: 'How to hunt' }),
    el('p', { text: 'A hunter proves a bond false in two steps so that a mempool observer cannot steal the proof. Step 1 commits a hash that is bound to your address, the bond, this registry and this chain. Step 2 reveals the proof after the maturity delay. This panel computes the commitment locally with the same formula as the contract and cross-checks it against the registry. It never sends a transaction.' }),
    el('p', { class: 'mono muted', text: 'commitHash = keccak256(abi.encode(keccak256("POPPER/Commit/v1") [' + shortHex(COMMIT_DOMAIN_HASH, 10, 6) + '], chainid, registry, bondId, hunter, keccak256(proof), salt))' }),
    el('form', { class: 'hunt-form', on: { submit: (e) => { e.preventDefault(); compute(false); } } },
      field('Bond id', f.bond), field('Hunter address', f.hunter), field('Proof', f.proof), field('Proof format', f.fmt), field('Salt (bytes32)', f.salt),
      el('div', { class: 'actions' },
        el('button', { type: 'button', text: 'Generate random salt', on: { click: randomSalt } }),
        el('button', { type: 'submit', text: 'Compute commit hash' }),
        el('button', { type: 'button', text: 'Compute and cross-check with registry', on: { click: () => compute(true) } }),
      ),
    ),
    out,
  );
}

/** Link to the tiers' source URL when it is a safe URL (placeholder text otherwise). */
export function sourceLink(entry) {
  return entry ? link(entry.name, entry.source) : null;
}
