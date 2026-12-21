// views-commit.js - the "Check existing on-chain commit" panel of the hunt page: reads ONE public commit record with
// registry.getCommit(hunter, commitHash) (eth_call; read-only) and says what can be done with it right now (reveal, resolve),
// printing the matching `cast` commands. Pure logic lives in commit-lookup.js. Everything reaches the DOM through dom.js
// (text nodes only). No transaction, no key, no wallet API; proof and salt are never inputs and never leave the user's disk.
// Licence: MIT.

import { el, chip } from './dom.js';
import { formatDuration, formatTimestamp, formatNative, rawUnits } from './format.js';
import { describeFailure } from './registry.js';
import { SourceDisagreement } from './sources.js';
import {
  parseLookupInput, evaluateCommit, lookupRows, buildLookupCommands, blockSkewSeconds,
  COMMIT_STATUS_LEVEL, BLOCK_SKEW_WARN_SECONDS, REVEAL_GAS,
} from './commit-lookup.js';

const isDisagreement = (e) => e instanceof SourceDisagreement || !!(e && e.name === 'SourceDisagreement');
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
 * The bond view the classification needs (closedAt, verifier code). Reuses the page's already cross-checked view when it is
 * the right bond and complete; otherwise reads it from the chain. Returns null when it cannot be had (fail closed).
 */
async function bondViewFor(ctx, preset, bondId) {
  const presetComplete = !!(preset.view && preset.view.id === bondId && preset.view.bond && preset.view.verifierCode);
  const presetUnchecked = presetComplete && Array.isArray(preset.view.unchecked)
    && preset.view.unchecked.some((k) => k === 'bond' || k === 'verifierCode');
  if (presetComplete && !presetUnchecked) return preset.view;
  if (typeof ctx.reader.loadBonds === 'function') {
    const [v] = await ctx.reader.loadBonds([bondId]);
    return v || null;
  }
  return presetComplete ? preset.view : null;
}

/**
 * @param {object} ctx {reader, info, settings, ...} as everywhere in views.js
 * @param {object} [preset] {bondId, view} of the page the panel sits on. NOTHING is filled in from it silently: the bond
 *        field starts empty and only an explicit button press copies the page's bond id into it.
 * @returns {HTMLElement} the `.commit-check` section
 */
export function renderCommitLookup(ctx, preset = {}) {
  const inputs = {
    bond: el('input', { id: 'hc-bond', type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: 'optional: bond id to cross-check' }),
    hunter: el('input', { id: 'hc-hunter', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x... hunter address (checksummed)' }),
    hash: el('input', { id: 'hc-hash', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x + 64 hex chars (commitHash only; never proof or salt)' }),
  };
  const out = el('div', { id: 'hc-out', role: 'status', 'aria-live': 'polite' });
  const field = (label, input) => el('div', { class: 'field' }, el('label', { for: input.getAttribute('id'), text: label }), input);

  const check = async () => {
    out.replaceChildren();
    const parsed = parseLookupInput({ bond: inputs.bond.value, hunter: inputs.hunter.value, commitHash: inputs.hash.value });
    if (!parsed.ok) {
      out.append(el('div', { class: 'banner banner-amber', role: 'alert', text: parsed.error }));
      return;
    }
    const lk = parsed.value;
    if (!ctx.reader || typeof ctx.reader.getCommit !== 'function') {
      out.append(el('div', { class: 'banner banner-amber', role: 'alert', text: 'No active RPC reader available.' }));
      return;
    }
    if (ctx.info.commitMaturity == null || ctx.info.revealWindow == null) {
      out.append(el('div', { class: 'banner banner-amber', role: 'alert', text: 'COMMIT_MATURITY or REVEAL_WINDOW could not be read from the registry; reconnect and retry.' }));
      return;
    }
    try {
      const commit = await ctx.reader.getCommit(lk.hunter, lk.commitHash);
      const hunterEcho = el('div', { class: 'hunter-echo' },
        el('strong', { text: 'Hunter address (checksummed): ' }), el('code', { class: 'wrap', text: lk.hunterChecksum }), ' ',
        lk.unchecksummed ? chip('NO CHECKSUM - compare every character with your wallet', 'amber') : chip('CHECKSUM OK', 'ok'));
      const blockTime = ctx.info.block && typeof ctx.info.block.timestamp === 'bigint' ? ctx.info.block.timestamp : null;
      const wallNow = BigInt(Math.floor(Date.now() / 1000));
      const nowSeconds = blockTime !== null ? blockTime : wallNow;

      let view = null;
      if (commit && commit.committedAt > 0n) {
        view = await bondViewFor(ctx, preset, commit.bondId);
        // Fail closed: without the bond state AND the verifier code, closedInWindow / verifierChanged are unknown, so no phase is claimed.
        if (!view || !view.bond || !view.verifierCode) {
          out.append(
            hunterEcho,
            banner('amber', 'Cannot verify commit status: bond state or verifier code could not be read (transient RPC error); retry before acting.'),
            el('dl', { class: 'summary' },
              row('Bond', '#' + commit.bondId),
              row('Deposit', formatNative(commit.deposit) + ' (raw ' + rawUnits(commit.deposit) + ' wei)'),
              row('Committed at', formatTimestamp(commit.committedAt) + ' (raw ' + commit.committedAt + ')')),
          );
          return;
        }
      }
      const bond = view ? view.bond : null;
      const verifierChanged = !!(bond && view.verifierCode && view.verifierCode.hash !== String(bond.verifierCodehash).toLowerCase());
      const ev = evaluateCommit({
        commit, bond, bondId: lk.bondId, commitMaturity: ctx.info.commitMaturity, revealWindow: ctx.info.revealWindow, verifierChanged, nowSeconds,
      });

      const lines = [hunterEcho];
      const uncheckedCritical = view && Array.isArray(view.unchecked) ? view.unchecked.filter((k) => k === 'bond' || k === 'verifierCode') : [];
      if (uncheckedCritical.length > 0) {
        lines.push(el('div', {
          class: 'banner banner-amber',
          role: 'alert',
          text: `NOT FULLY CROSS-CHECKED: ${uncheckedCritical.join(', ')} could not be read from one of the two RPC endpoints (transient RPC error), so this commit status was not cross-checked across both endpoints; retry before acting.`,
        }));
      }
      lines.push(el('div', {}, el('strong', { text: 'Commit status: ' }), chip(ev.status, COMMIT_STATUS_LEVEL[ev.status] || 'info'), ' ' + ev.summary));
      if (ev.bondMismatch) {
        lines.push(el('div', { class: 'banner banner-red', role: 'alert', text: 'BOND MISMATCH: this record belongs to bond #' + ev.bondId + ', not the bond #' + ev.typedBondId + ' you entered. No command is printed; check the bond id.' }));
      }
      const skew = blockTime !== null ? blockSkewSeconds(blockTime, wallNow) : null;
      if (ev.exists && skew !== null && skew > BLOCK_SKEW_WARN_SECONDS) {
        lines.push(banner('amber', 'This status is evaluated at block time ' + formatTimestamp(blockTime) + ', which is ' + formatDuration(skew) + ' behind your clock. The chain may already be in a later phase: reconnect to refresh before acting.'));
      }
      if (ev.exists) lines.push(el('dl', { class: 'summary' }, lookupRows(ev).map(([k, v]) => row(k, v))));
      const cmds = buildLookupCommands({ registry: ctx.settings.registry, evaluation: ev, hunter: lk.hunter, commitHash: lk.commitHash });
      if (cmds.reveal) {
        lines.push(
          el('p', { class: 'muted', text: 'Reveal (hunter only; the reveal publishes your proof, so send it through a private relay or private mempool where one is available). The command reads the proof and salt from the commitment backup JSON this page offered you; set the gas limit explicitly to ' + withCommas(REVEAL_GAS) + ' and sign with your own foundry keystore:' }),
          commandBlock(cmds.reveal),
        );
      }
      if (cmds.resolve) {
        lines.push(
          el('p', { class: 'muted', text: 'Resolve this commit (anyone may call resolveCommit; this page never sends transactions):' }),
          commandBlock(cmds.resolve),
        );
      }
      if (cmds.reveal || cmds.resolve) lines.push(el('p', { class: 'muted', text: 'Replace <keystore> with the name of your foundry keystore (cast wallet import) and the placeholder RPC URL with your own endpoint. This page holds no key and signs nothing.' }));
      out.append(...lines);
    } catch (e) {
      if (isDisagreement(e)) {
        if (typeof ctx.onDisagreement === 'function') ctx.onDisagreement();
        out.append(el('div', { class: 'banner banner-red', role: 'alert' }, chip('RPC DISAGREE', 'red'), ' ' + describeFailure(e)));
      } else {
        out.append(el('div', { class: 'banner banner-amber', role: 'alert' }, chip('CHECK FAILED', 'amber'), ' ' + describeFailure(e)));
      }
    }
  };

  const presetBond = preset.bondId !== undefined && preset.bondId !== null && preset.bondId !== '' ? String(preset.bondId) : null;
  return el('div', { class: 'commit-check' },
    el('h4', { text: 'Check existing on-chain commit' }),
    el('p', { class: 'muted', text: 'Reads only the public commit record via getCommit(hunter, commitHash) and shows whether a reveal or a resolve is possible right now. Never enter your proof or salt here.' }),
    el('form', { class: 'commit-check-form', on: { submit: (e) => { e.preventDefault(); return check(); } } },
      field('Bond id (optional cross-check)', inputs.bond),
      presetBond ? el('div', { class: 'actions' }, el('button', { type: 'button', text: 'Use bond #' + presetBond + ' from this page', on: { click: () => { inputs.bond.value = presetBond; } } })) : null,
      field('Hunter address', inputs.hunter),
      field('Commit hash (bytes32)', inputs.hash),
      el('div', { class: 'actions' }, el('button', { type: 'submit', text: 'Check commit status' })),
    ),
    out,
  );
}
