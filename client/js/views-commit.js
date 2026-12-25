// views-commit.js - the "Check existing on-chain commit" panel of the hunt page: reads ONE public commit record with
// registry.getCommit(hunter, commitHash) (eth_call; read-only) and says what can be done with it right now (reveal, resolve),
// printing the matching `cast` commands. Unlike the rest of the page it reads the NEWEST block, because a commit is looked up right
// after it was sent. Pure logic lives in commit-lookup.js. Everything reaches the DOM through dom.js (text nodes only). No transaction,
// no key, no wallet API. The only typed values that reach an RPC are the hunter address and the commit hash (public once the commit is
// sent); proof, salt and proofDigest are never inputs, and one pasted into the hash field by mistake is refused (design D23).
// Licence: MIT.

import { el, chip, setChildren } from './dom.js';
import { formatDuration, formatTimestamp, formatNative, rawUnits } from './format.js';
import { toChecksumAddress } from './address.js';
import { laterOf, revealWindowLeft, settleRaceWarning } from './holdback.js';
import { describeFailure, endpointsDifferText, RegistryReader, uncheckedReads } from './registry.js';
import { Sources, SourceDisagreement } from './sources.js';
import { revealGasLimit } from './claimant.js';
import { buildUnsignedTx } from './tx-export.js';
import { txExportPanel } from './views-tx.js';
import {
  parseLookupInput, evaluateCommit, lookupRows, buildLookupCommands, blockSkewSeconds,
  COMMIT_STATUS_LEVEL, BLOCK_SKEW_WARN_SECONDS,
} from './commit-lookup.js';

export const isDisagreement = (e) => e instanceof SourceDisagreement || !!(e && e.name === 'SourceDisagreement');
const withCommas = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const banner = (level, text) => el('div', { class: 'banner banner-' + level, role: level === 'red' ? 'alert' : 'note', text });
const row = (label, value) => el('div', { class: 'kv' }, el('dt', { text: label }), el('dd', { class: 'mono wrap', text: value }));

async function copyText(text, statusEl) {
  const clip = globalThis.navigator && globalThis.navigator.clipboard;
  if (!clip || typeof clip.writeText !== 'function') {
    statusEl.textContent = 'Clipboard unavailable - select and copy manually.';
    return;
  }
  try {
    await clip.writeText(text);
    statusEl.textContent = 'Copied.';
  } catch (_) {
    statusEl.textContent = 'Copy failed - select and copy manually.';
  }
}

/** A printed command with a Copy button. The command is plain text in a <pre>. */
function commandBlock(command) {
  const status = el('span', { class: 'muted', role: 'status', 'aria-live': 'polite' });
  return el('div', { class: 'commit-cmd' },
    el('pre', { class: 'mono wrap', text: command }),
    el('div', { class: 'actions' }, el('button', { type: 'button', text: 'Copy', on: { click: () => copyText(command, status) } }), status));
}

/**
 * A result area that belongs to the inputs of one form. `begin()` clears it and returns `current()`, which turns false as soon as a newer
 * run started or an input changed, so a slow RPC answer can never replace a newer result. `stale(text)` replaces what is shown by `text`
 * after an edit, so a command for the earlier inputs can not be copied.
 */
export function resultArea(id) {
  const node = el('div', { id, tabindex: -1, role: 'status', 'aria-live': 'polite' });
  let run = 0;
  let live = false; // something is shown, or on its way, for the inputs as they were
  return {
    node,
    begin() {
      const mine = ++run;
      live = true;
      setChildren(node);
      return () => mine === run;
    },
    show: (...children) => setChildren(node, children),
    stale(text) {
      run++;
      if (!live) return;
      live = false;
      setChildren(node, el('p', { class: 'muted', text }));
    },
  };
}

/**
 * An unsigned transaction to import into a wallet or Safe, folded so that the page stays short on a phone. `build` returns it. An export that
 * can not be built says so in its place: it never takes the status or the command next to it away.
 */
export function exportDetails(summary, build) {
  let content;
  try {
    content = txExportPanel(build());
  } catch (e) {
    content = el('p', { class: 'muted', text: 'It could not be built: ' + describeFailure(e) + '. The rest of this result is not affected.' });
  }
  return el('details', {}, el('summary', { text: summary }), content);
}

/** The RPC answers for another chain than the one the page connected to: nothing it says is about this registry. */
export class OtherChain extends Error {}

/**
 * CJ-1: the page is pinned to the block it connected at, and what was sent since then is not in that block. So `read` gets a second set of
 * readers on the same endpoints: Sources.connect pins them to their newest COMMON block and repeats every comparison the page made (header,
 * registry code, constants, last bond), and each read after it is compared as well. The page's own block stays. A plain reader without
 * endpoints to reconnect is used as it is, and `agreement` is then null. The verdict of the page is drawn from its own sources, so a lie
 * found here is recorded there and counts for the whole session.
 * @param {(at: {reader: object, info: object, chainId: bigint, agreement: object|null}) => Promise<T>} read
 */
export async function atNewestBlock(ctx, read) {
  const page = ctx.reader;
  const own = !Array.isArray(page.configured);
  if (!own && page.agreement.level === 'red') throw new SourceDisagreement(page.agreement.text, page.agreement);
  const reader = own ? page : new Sources(page.configured.map((r) => new RegistryReader(r.rpc, r.registry)), { maxSkew: page.maxSkew });
  try {
    const info = own ? ctx.info : await reader.connect();
    if (!own && reader.agreement.level === 'red') throw new SourceDisagreement(reader.agreement.text, reader.agreement);
    const chainId = info.chainId ?? ctx.settings.chainId;
    if (chainId !== (ctx.info.chainId ?? ctx.settings.chainId)) {
      throw new OtherChain(`The RPC now reports chain ${chainId}, not the chain this page connected to. Nothing is shown: check the RPC settings and connect again.`);
    }
    return await read({ reader, info, chainId, agreement: own ? null : reader.agreement });
  } catch (e) {
    if (isDisagreement(e) && !own && reader.agreement.level === 'red') page.agreement = reader.agreement;
    throw e;
  }
}

/** This computer's time in seconds. */
export const wallClock = () => BigInt(Math.floor(Date.now() / 1000));

/** How far the block behind `info` is behind this clock in seconds (negative: ahead), or null when it has no usable time. */
export const blockAge = (info) => (info && info.block ? blockSkewSeconds(info.block.timestamp, wallClock()) : null);

/** "block N (time, age)": state read from the chain is always shown with how new it is. */
export function blockText(info) {
  const skew = blockAge(info);
  const age = skew < 0n ? formatDuration(-skew) + ' ahead of your clock' : formatDuration(skew) + ' old';
  return `${info.pinned === false ? 'about ' : ''}block ${info.block.number} (${formatTimestamp(info.block.timestamp)}, ${age})`;
}

/**
 * @param {object} ctx {reader, info, settings, ...} as everywhere in views.js
 * @param {object} [preset] {bondId} of the page the panel sits on. NOTHING is filled in from it silently: the bond
 *        field starts empty and only an explicit button press copies the page's bond id into it.
 *        `local` (from the hunt form on the same page, never sent): `secretName(hex)` names a value that must not reach an RPC, or null;
 *        `commitment()` is the commitment that form computed last ({bondId, hunter, commitHash, proof, salt}), or null.
 * @returns {HTMLElement} the `.commit-check` section
 */
export function renderCommitLookup(ctx, preset = {}) {
  const inputs = {
    bond: el('input', { id: 'hc-bond', type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: 'optional: bond id to cross-check' }),
    hunter: el('input', { id: 'hc-hunter', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x... hunter address (checksummed)' }),
    hash: el('input', { id: 'hc-hash', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x + 64 hex chars (commitHash only; never proof or salt)' }),
  };
  const area = resultArea('hc-out');
  const edited = () => area.stale('The fields changed: check again.');
  const field = (label, input) => el('div', { class: 'field' }, el('label', { for: input.getAttribute('id'), text: label }), input);

  const check = async () => {
    const current = area.begin();
    const refuse = (text, level = 'amber') => area.show(el('div', { class: 'banner banner-' + level, role: 'alert', text }));
    const parsed = parseLookupInput({ bond: inputs.bond.value, hunter: inputs.hunter.value, commitHash: inputs.hash.value });
    if (!parsed.ok) return refuse(parsed.error);
    const lk = parsed.value;
    const secret = preset.local ? preset.local.secretName(lk.commitHash) : null;
    if (secret) return refuse(`That is your ${secret}, not the commit hash. Nothing was sent. Enter the commitHash that the form above computed.`, 'red');
    if (!ctx.reader || typeof ctx.reader.getCommit !== 'function') return refuse('No active RPC reader available.');
    try {
      area.show(el('p', { class: 'muted', text: 'Reading the newest block...' }));
      return await atNewestBlock(ctx, async ({ reader, info, chainId, agreement }) => {
        if (!current()) return undefined;
        if (info.commitMaturity == null || info.revealWindow == null) {
          return refuse('COMMIT_MATURITY or REVEAL_WINDOW could not be read from the registry; reconnect and retry.');
        }
        const commit = await reader.getCommit(lk.hunter, lk.commitHash);
        const view = commit && commit.committedAt > 0n && current() ? (await reader.loadBonds([commit.bondId]))[0] : null;
        if (!current()) return undefined;
        return area.show(resultLines({ ctx, preset, lk, info, chainId, agreement, commit, view }));
      });
    } catch (e) {
      if (isDisagreement(e) && typeof ctx.onDisagreement === 'function') ctx.onDisagreement();
      if (!current()) return undefined;
      if (isDisagreement(e)) return area.show(el('div', { class: 'banner banner-red', role: 'alert' }, chip('RPC DISAGREE', 'red'), ' ' + describeFailure(e)));
      if (e instanceof OtherChain) return refuse(e.message, 'red');
      return area.show(el('div', { class: 'banner banner-amber', role: 'alert' }, chip('CHECK FAILED', 'amber'), ' ' + describeFailure(e)));
    }
  };

  const presetBond = preset.bondId !== undefined && preset.bondId !== null && preset.bondId !== '' ? String(preset.bondId) : null;
  return el('div', { class: 'commit-check' },
    el('h4', { text: 'Check existing on-chain commit' }),
    el('p', { class: 'muted', text: 'Reads only the public commit record via getCommit(hunter, commitHash) at the newest block, and shows whether a reveal or a resolve is possible right now. The commit hash is public once your commit is sent. Never enter your proof or salt here.' }),
    el('form', { class: 'commit-check-form', on: { submit: (e) => { e.preventDefault(); return check(); }, input: edited, change: edited } },
      field('Bond id (optional cross-check)', inputs.bond),
      presetBond ? el('div', { class: 'actions' }, el('button', { type: 'button', text: 'Use bond #' + presetBond + ' from this page', on: { click: () => { inputs.bond.value = presetBond; edited(); } } })) : null,
      field('Hunter address', inputs.hunter),
      field('Commit hash (bytes32)', inputs.hash),
      el('div', { class: 'actions' }, el('button', { type: 'submit', text: 'Check commit status' })),
    ),
    area.node,
  );
}

/** Follows endpointsDifferText where a hunter decides. The commands stay: whoever made the bond could else hide them at will. */
export const PAYOUT_UNKNOWN = ' What a reveal would pay is unknown.';

/** Everything shown for one answered lookup. `agreement` is null for a plain reader. */
function resultLines({ ctx, preset, lk, info, chainId, agreement, commit, view }) {
  const lines = [el('div', { class: 'hunter-echo' },
    el('strong', { text: 'Hunter address (checksummed): ' }), el('code', { class: 'wrap', text: lk.hunterChecksum }), ' ',
    lk.unchecksummed ? chip('NO CHECKSUM - compare every character with your wallet', 'amber') : chip('CHECKSUM OK', 'ok'))];
  if (agreement && agreement.level === 'amber') lines.push(banner('amber', 'NOT FULLY CROSS-CHECKED: ' + agreement.text + '.'));

  const exists = !!commit && commit.committedAt > 0n;
  // First of all, so that no answer below can go without it.
  const age = blockAge(info);
  if (age !== null) {
    lines.push(el('p', { class: 'muted', text: 'As of ' + blockText(info) + (info.sources === 2 ? '; the same on both RPC endpoints.' : info.sources === 1 ? '; one RPC endpoint, not cross-checked.' : '.')
      + (exists ? '' : ' A commit mined after that block is not visible yet: wait for the receipt of your transaction, then check again. Do not commit again before that.') }));
    if (age > BLOCK_SKEW_WARN_SECONDS) {
      lines.push(banner('amber', 'The newest block this RPC serves is ' + formatDuration(age) + ' behind your clock, so the chain may already be in a later phase. The endpoint may be lagging: compare with another one before acting.'));
    }
  }
  const differ = endpointsDifferText(view);
  if (differ) lines.push(banner('red', differ + PAYOUT_UNKNOWN));
  // Fail closed: without the bond state AND the verifier code, closedInWindow / verifierChanged are unknown, so no phase is claimed.
  if (exists && (!view || !view.bond || !view.verifierCode)) {
    lines.push(
      banner('amber', 'Cannot verify commit status: bond state or verifier code could not be read (transient RPC error); retry before acting.'),
      el('dl', { class: 'summary' },
        row('Bond', '#' + commit.bondId),
        row('Deposit', formatNative(commit.deposit) + ' (raw ' + rawUnits(commit.deposit) + ' wei)'),
        row('Committed at', formatTimestamp(commit.committedAt) + ' (raw ' + commit.committedAt + ')')),
    );
    return lines;
  }
  const bond = exists ? view.bond : null;
  const ev = evaluateCommit({
    commit, bond, bondId: lk.bondId, commitMaturity: info.commitMaturity, revealWindow: info.revealWindow,
    verifierChanged: !!bond && view.verifierCode.hash !== String(bond.verifierCodehash).toLowerCase(),
    nowSeconds: age !== null ? info.block.timestamp : wallClock(),
  });

  const uncheckedCritical = exists ? uncheckedReads(agreement, view).map((k) => (k === 'registry constants' ? k + ' (named above)' : k)) : [];
  if (uncheckedCritical.length > 0) {
    lines.push(el('div', {
      class: 'banner banner-amber',
      role: 'alert',
      text: `NOT FULLY CROSS-CHECKED: ${uncheckedCritical.join(', ')} could not be read from one of the two RPC endpoints (transient RPC error), so this commit status was not cross-checked across both endpoints; retry before acting.`,
    }));
  }
  // The end of the window is judged by the later of the block and this clock, with the rule and the words of the tools
  // (tools/lib/reveal-rule.mjs). Said before the status, which is the one at the block.
  const clock = wallClock();
  const live = !ev.bondMismatch && (ev.status === 'MATURING' || ev.status === 'REVEALABLE');
  const { over, short } = live && ev.status === 'REVEALABLE' ? revealWindowLeft({ deadline: ev.deadline, block: age === null ? null : info.block, wallClock: clock }) : { over: null, short: null };
  const race = live && !over ? settleRaceWarning({ bond, status: ev.status, maturesAt: ev.maturesAt, deadline: ev.deadline, now: age === null ? clock : laterOf(info.block.timestamp, clock) }) : null;
  if (over) lines.push(banner('red', `TOO LATE: ${over}.`));
  lines.push(el('div', {}, el('strong', { text: 'Commit status: ' }), chip(ev.status, COMMIT_STATUS_LEVEL[ev.status] || 'info'), ' ' + ev.summary));
  if (ev.bondMismatch) {
    lines.push(el('div', { class: 'banner banner-red', role: 'alert', text: 'BOND MISMATCH: this record belongs to bond #' + ev.bondId + ', not the bond #' + ev.typedBondId + ' you entered. No command is printed; check the bond id.' }));
  }
  if (ev.exists) lines.push(el('dl', { class: 'summary' }, lookupRows(ev).map(([k, v]) => row(k, v))));

  // The commitment the hunt form on this page computed, when it is exactly this record: then the proof length is known here.
  const own = preset.local ? preset.local.commitment() : null;
  const mine = own && ev.exists && own.commitHash === lk.commitHash && own.hunter === lk.hunter && own.bondId === ev.bondId ? own : null;
  const claimParams = bond && bond.claimParams !== undefined ? bond.claimParams : null;
  const proof = mine ? mine.proof : null;
  const cmds = buildLookupCommands({ registry: ctx.settings.registry, evaluation: ev, hunter: lk.hunter, commitHash: lk.commitHash, chainId, claimParams, proof });
  const registry = toChecksumAddress(ctx.settings.registry);
  for (const w of [race, short]) if (w) lines.push(banner('amber', w + '.'));
  if (cmds.reveal && !over) {
    lines.push(
      el('p', { class: 'muted', text: 'Reveal (hunter only; the reveal publishes your proof, so send it through a private relay or private mempool where one is available). The command reads the proof and salt from the commitment backup JSON this page offered you; set the gas limit explicitly to ' + withCommas(revealGasLimit({ proof, claimParams })) + ' and sign with your own foundry keystore:' }),
      commandBlock(cmds.reveal),
    );
    if (mine) {
      lines.push(exportDetails('Unsigned reveal transaction (contains your proof and salt)',
        () => buildUnsignedTx({ action: 'revealAndFalsify', chainId, registry, params: { bondId: ev.bondId, proof, salt: mine.salt, claimParams } })));
    } else {
      lines.push(el('p', { class: 'muted', text: 'This limit covers a proof of up to 1 KiB. For a larger one let the tool compute it from your backup file: node tools/popper-cli.mjs hunter reveal --backup <file> --rpc <url>. '
        + `For an unsigned transaction: node tools/popper-tx.mjs export revealAndFalsify --registry ${registry} --chain ${chainId} --backup <file> --out <new file> --rpc <url>` }));
    }
  }
  if (cmds.resolve) {
    lines.push(
      el('p', { class: 'muted', text: 'Resolve this commit (anyone may call resolveCommit; this page never sends transactions):' }),
      commandBlock(cmds.resolve),
      exportDetails('Unsigned resolve transaction', () => buildUnsignedTx({ action: 'resolveCommit', chainId, registry, params: { bondId: ev.bondId, hunter: lk.hunterChecksum, commitHash: lk.commitHash } })),
    );
  }
  if ((cmds.reveal && !over) || cmds.resolve) lines.push(el('p', { class: 'muted', text: 'Replace <keystore> with the name of your foundry keystore (cast wallet import) and the placeholder RPC URL with your own endpoint. This page holds no key and signs nothing.' }));
  return lines;
}
