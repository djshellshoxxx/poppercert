// views.js - renders the bond list, bond detail and "How to hunt" panels into DOM nodes. All values pass through
// dom.js (text nodes only). `ctx` = {reader, info, settings, tiers, regAssess}. Licence: MIT.

import { el, chip, banners, link } from './dom.js';
import {
  formatUnits, formatDays, formatDuration, formatNative, formatPercent, formatTimestamp, rawUnits,
  shortHex, sanitizeText,
} from './format.js';
import { toChecksumAddress, shortAddress, isAddress } from './address.js';
import { REGISTRY_ABI } from './registry-abi.js';
import { assessBond, severityOf, drawdownLevel } from './assess.js';
import { effectiveRisk } from './tiers.js';
import { STATE, stateName } from './metrics.js';
import { describeFailure } from './registry.js';
import { commitHashLocal, proofHashOf, parseHuntInput } from './commit.js';
import { bytesToHex } from './bytes.js';
import { COMMIT_DOMAIN_HASH } from './commit.js';
import { amountText, capitalDaysText, tierName } from './display.js';
import { claimCaveat } from './claims.js';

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
  ['VERIFIER_CHANGED', 'VERIFIER CHANGED'],
  ['CLAIM_INVALID', 'CLAIM INVALID'],
  ['CLAIM_TARGET_CHANGED', 'CLAIM TARGET CHANGED'],
  ['CLAIM_UNVALIDATED', 'CLAIM UNVALIDATED'],
  ['CLAIM_UNDECODED', 'CLAIM NOT DECODED'],
  ['TOKEN_METADATA', 'TOKEN META'],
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

/** The tranche is a share of a slash that the registry burns (credited to the dead address); there is no recipient. */
function trancheText(b) {
  if (b.trancheBps === 0n) return '0%';
  return formatPercent(b.trancheBps, 10000n) + ' of a slash, burned';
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
  add('State', chip(m.state, b.state === STATE.ACTIVE ? 'ok' : b.state === STATE.FALSIFIED ? 'red' : 'info'), view.challenged ? ' ' : '', view.challenged ? flagChip('CHALLENGED', 'CHALLENGED') : '');
  add('Bonded (principal)', amount(view, b.principalAssets), view.assess.vault.known ? '' : el('div', { class: 'muted', text: 'Principal is booked at the vault\'s own convertToAssets(shares received); a vault that misreports can inflate it. This vault is not in tiers.json.' }));
  add('Live slashable value', liveCell(view));
  add('Days unbroken', unbrokenCell(view), el('div', { class: 'muted', text: m.unbrokenLabel }));
  add('Survival capital-days', capitalDays(view), el('div', { class: 'muted', text: 'raw survivalCapitalSeconds: ' + (view.scs === null ? '?' : rawUnits(view.scs)) }));
  add('Hunter commit deposit', formatNative(b.commitDepositWei), el('div', { class: 'muted', text: 'exactly this value must be sent with a commit; a deposit that is forfeited is burned' }));
  add('Tranche', trancheText(b));
  add('Verifier tier', verifierCell(view));
  add('Vault', addr(b.vault), el('br'), vaultCell(view), el('div', { class: 'muted', text: view.vaultCode ? 'local codehash: ' + view.vaultCode.hash + ' (' + view.vaultCode.size + ' bytes)' : 'no code info' }));
  const tk = view.token;
  add('Collateral asset', addr(tk.asset || b.asset), el('div', { class: 'muted', text: 'decimals: ' + (tk.decimals ?? 'unavailable') + ', symbol: ' + (tk.symbol ? tk.symbol : tk.symbolRaw !== null && tk.symbolRaw !== undefined ? 'REJECTED (escaped: ' + sanitizeText(tk.symbolRaw, 40, { ascii: true }) + ')' : 'unavailable') }));
  if (view.stateHash) add('Bond-state hash', shortHex(view.stateHash, 18, 8), el('div', { class: 'muted', text: view.sources > 1 ? 'identical on ' + view.sources + ' independent RPC endpoints' : 'one RPC endpoint only (single source)' }));
  root.append(el('dl', { class: 'summary' }, kv));
  root.append(verifierSection(ctx, view));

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

/** Gas the registry needs for a reveal (it must be able to give the verifier its full 300k cap). */
const REVEAL_GAS = 500000;

/** "How to hunt" panel: computes the commit hash locally and cross-checks it with the registry. Read-only. */
export function renderHunt(ctx, preset = {}) {
  const f = {
    bond: el('input', { id: 'h-bond', type: 'text', inputmode: 'numeric', autocomplete: 'off', value: preset.bondId ? String(preset.bondId) : '' }),
    hunter: el('input', { id: 'h-hunter', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x... your hunting address (checksummed)' }),
    proof: el('textarea', { id: 'h-proof', rows: 3, spellcheck: 'false', placeholder: 'the proof exactly as the verifier expects it' }),
    fmt: el('select', { id: 'h-fmt' }, el('option', { value: 'utf8', text: 'proof is UTF-8 text' }), el('option', { value: 'hex', text: 'proof is 0x hex bytes' })),
    salt: el('input', { id: 'h-salt', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x + 64 hex chars (keep secret)' }),
  };
  const out = el('div', { id: 'h-out', role: 'status', 'aria-live': 'polite' });

  const compute = async (crossCheck) => {
    out.replaceChildren();
    const parsed = parseHuntInput({ bond: f.bond.value, hunter: f.hunter.value, salt: f.salt.value, proof: f.proof.value, fmt: f.fmt.value });
    if (!parsed.ok) {
      out.append(el('div', { class: 'banner banner-amber', role: 'alert', text: parsed.error }));
      return;
    }
    const p = parsed.value;
    try {
      const proofHash = proofHashOf(p.proof);
      const local = commitHashLocal({ chainId: ctx.settings.chainId, registry: ctx.settings.registry, bondId: p.bondId, hunter: p.hunter, proofHash, salt: p.salt });
      // The hunter address is bound into the hash. Echo its checksummed form FIRST and say loudly if the input carried no checksum.
      const lines = [
        el('div', { class: 'hunter-echo' },
          el('strong', { text: 'Hunter address (checksummed): ' }), el('code', { text: p.hunterChecksum }), ' ',
          p.unchecksummed ? chip('NO CHECKSUM - compare every character with your wallet', 'amber') : chip('CHECKSUM OK', 'ok')),
      ];
      if (p.unchecksummed) lines.push(el('div', { class: 'banner banner-amber', role: 'alert', text: 'The address you typed is all one case, so a typo cannot be detected. The commit hash below is bound to exactly this address; if it is not the address that signs the commit transaction, the commit is unrevealable and its deposit is lost.' }));
      lines.push(
        el('div', {}, el('strong', { text: 'keccak256(proof): ' }), el('code', { text: proofHash })),
        el('div', {}, el('strong', { text: 'commitHash (computed here): ' }), el('code', { text: local })),
      );
      if (crossCheck) {
        try {
          const onChain = await ctx.reader.commitHashOnChain(p.bondId, p.hunter, proofHash, p.salt);
          lines.push(onChain === local ? el('div', {}, chip('MATCH', 'ok'), ' registry.commitHashOf returned the same hash.') : el('div', {}, chip('MISMATCH', 'red'), ' registry returned ' + onChain + '. Do NOT commit; the RPC, registry address or chain id is wrong.'));
        } catch (e) {
          lines.push(el('div', {}, chip('CHECK FAILED', 'amber'), ' ' + describeFailure(e)));
        }
      }
      const reg = toChecksumAddress(ctx.settings.registry);
      const dep = preset.deposit !== undefined ? ' --value ' + preset.deposit + ' (wei: exactly the bond\'s commitDepositWei)' : ' --value <exactly the bond\'s commitDepositWei>';
      lines.push(
        el('p', { class: 'muted', text: 'Step 1 - commit (with your own wallet or cast; this page never sends transactions):' }),
        el('pre', { class: 'mono', text: 'cast send ' + reg + ' "commitChallenge(uint256,bytes32)" ' + p.bondId + ' ' + local + dep + ' --rpc-url <rpc> --private-key <your key>' }),
        el('p', { class: 'muted', text: 'Step 2 - wait at least ' + (ctx.info.commitMaturity !== null ? formatDuration(ctx.info.commitMaturity) : 'the commit maturity') + ', then reveal within ' + (ctx.info.revealWindow !== null ? formatDuration(ctx.info.revealWindow) : 'the reveal window') + ' (the reveal needs at least 400,000 gas, so set the gas limit explicitly):' }),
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
