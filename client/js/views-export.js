// views-export.js - the "Export a certificate" page (#/export, query: bond, block): reads one bond at one block from the
// connected endpoints, has cert-export.js build and verify the certificate, shows what the file will state, and only then
// offers it for download. Read-only: nothing is signed or sent, no file is uploaded, and no certificate is stored by the page. A
// changed input drops the certificate on screen. A failed read shows one fixed text and offers nothing.
//
// Registered in routes.js through `route` below. render() includes its own h2#view-title.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { el, setChildren, downloadJson } from './dom.js';
import { CertExportError, exportCertificate } from './cert-export.js';
import { CLAIM_STATEMENT } from './certificate.js';
import { registryNotice, sourceNotices } from './views-account.js';
import { hostKey } from './sources.js';
import { toChecksumAddress } from './address.js';
import { formatTimestamp, parseBondId, sanitizeLine } from './format.js';

const stops = new Set();

/** Stop a read on its way and drop the certificate on screen. The router calls this on navigation and reconnect. */
export function stopExport() {
  for (const stop of stops) stop();
  stops.clear();
}

/** A block number as typed: plain decimal digits, or null. */
const parseBlock = (s) => (typeof s === 'string' && /^(?:0|[1-9][0-9]{0,17})$/.test(s) ? BigInt(s) : null);

const banner = (level, text) => el('p', { class: 'banner banner-' + level, role: level === 'red' ? 'alert' : 'note', text });
const row = (k, v) => el('div', { class: 'kv' }, el('dt', { text: k }), el('dd', { class: 'mono wrap', text: v }));

/** The connected endpoints. Two URLs on one host are one source, so the second is left out and nothing counts as cross-checked. */
function clientsOf(ctx) {
  const clients = ctx.reader.active.map((r) => r.rpc);
  const { rpc, rpc2 } = ctx.settings;
  return clients.length > 1 && rpc2 && hostKey(rpc) === hostKey(rpc2) ? clients.slice(0, 1) : clients;
}

/**
 * @param {object} ctx {reader, info, settings, regAssess} as everywhere in views.js
 * @param {{query?: URLSearchParams}} [opts] `bond` and `block` fill the two fields when they are well-formed; nothing is read by itself
 */
export function renderExport(ctx, { query } = {}) {
  const pinned = ctx.info.block;
  const notice = registryNotice(ctx);
  let generation = 0; // bumped on every change: an answer that is still on its way is dropped
  let reading = null;

  const wanted = (name, parse) => (parse(query?.get(name) ?? '') === null ? '' : query.get(name));
  const input = (id, value) => el('input', { id, type: 'text', inputmode: 'numeric', autocomplete: 'off', spellcheck: 'false', value, 'aria-describedby': id + '-hint' });
  const bondIn = input('export-bond', wanted('bond', parseBondId));
  const blockIn = input('export-block', wanted('block', parseBlock));
  const live = el('p', { id: 'export-live', role: 'status', 'aria-live': 'polite' });
  const problem = el('div', { id: 'export-error', role: 'alert' });
  const out = el('div', { id: 'export-out' });

  /** Anything that makes the certificate on screen, or a read on its way, obsolete. */
  const drop = () => {
    generation++;
    reading?.abort();
    reading = null;
    live.textContent = '';
    setChildren(problem);
    setChildren(out);
  };
  for (const field of [bondIn, blockIn]) field.addEventListener('input', drop);

  const refuse = (text) => {
    live.textContent = '';
    setChildren(out);
    setChildren(problem, el('p', { class: 'banner banner-red', text }));
  };

  const show = (r) => {
    const s = r.states;
    setChildren(out,
      el('h3', { text: 'What the file will state' }),
      el('dl', {},
        row('Chain id', `${s.chainId} (the file declares it; a block header cannot prove it)`),
        row('Registry', toChecksumAddress(s.registry)),
        row('Bond', `#${s.bondId}, ${s.bondState} at this block`),
        row('Block number', `${s.blockNumber}, ${formatTimestamp(s.blockTimestamp)}`),
        row('Block hash', s.blockHash),
        row('Certificate id', r.id),
        row('Cross-check', r.crossChecked ? 'both RPC endpoints gave this block hash' : 'NOT cross-checked: one source gave this block hash'),
      ),
      el('p', { id: 'export-claim', text: CLAIM_STATEMENT }),
      el('p', { text: 'The certificate is evidence of chain state at that one block. Later blocks can change the bond.' }),
      banner('amber', 'A recent block can still be reorganised, and then nobody can match this certificate to the chain. For a file you want to keep, choose a block that is final on this chain.'),
      banner('amber', 'Whoever checks the file needs the block hash and the registry address from a source they trust, not from you, this page or the file.'),
      sourceNotices(ctx),
      el('div', { class: 'actions' }, el('button', {
        type: 'button',
        text: 'Download certificate',
        on: { click: () => {
          try {
            downloadJson(r.fileName, JSON.parse(r.text)); // parsed from the canonical text, so the members stay sorted, as every reader requires
            live.textContent = 'The browser was asked to save ' + r.fileName + '.';
          } catch (_) {
            live.textContent = 'The file could not be saved.';
          }
        } },
      })),
      el('p', { class: 'muted', text: `Saved as ${r.fileName}, indented. The command line writes the same certificate without the spaces; the certificate id is the same.` }),
    );
    live.textContent = 'Certificate ready. Read what it states, then download it.';
  };

  const submit = async () => {
    drop();
    const { agreement } = ctx.reader;
    if (agreement?.level === 'red') return refuse(sanitizeLine(agreement.text, 300) + ' Nothing is read. Fix the RPC endpoints and connect again.');
    if (notice?.blocked) return refuse(notice.text);
    const bondId = parseBondId(bondIn.value.trim());
    if (bondId === null) return refuse('Bond id: a whole number from 1.');
    const typed = blockIn.value.trim();
    const blockNumber = typed === '' ? pinned.number : parseBlock(typed);
    if (blockNumber === null) return refuse('Block number: digits only, or leave it empty.');

    const mine = generation;
    reading = new AbortController();
    stops.add(drop);
    live.textContent = 'Reading the block and the proofs...';
    try {
      const r = await exportCertificate({
        clients: clientsOf(ctx), registry: ctx.settings.registry, chainId: BigInt(ctx.settings.chainId), bondId, blockNumber,
        blockHash: blockNumber === pinned.number ? pinned.hash : null, signal: reading.signal,
      });
      if (mine === generation) show(r);
    } catch (e) {
      if (mine === generation) refuse(e instanceof CertExportError ? e.message : 'The certificate could not be made. Use the command line: node tools/popper-cert.mjs export.');
    }
    return undefined;
  };

  const field = (label, control, hint) => {
    const id = control.getAttribute('id');
    return el('div', { class: 'field' }, el('label', { for: id, text: label }), control, el('small', { id: id + '-hint', class: 'muted', text: hint }));
  };

  return el('div', { class: 'cert-view export-view' },
    el('h2', { id: 'view-title', tabindex: -1, text: 'Export a certificate' }),
    el('p', { class: 'muted', text: 'Makes the same certificate as node tools/popper-cert.mjs export: what the registry stored about one bond at one block, with the proofs to check it offline. Your RPC endpoints are asked for the block header, the bond and its proofs, and every proof is checked in your browser. Nothing is signed, and the page keeps no copy. In no audit wave: needs an owner decision before real use.' }),
    notice?.node,
    el('form', { class: 'cert-form', 'aria-label': 'Certificate to export', on: { submit: (e) => { e.preventDefault(); return submit(); } } },
      field('Bond id', bondIn, 'A whole number from 1.'),
      field('Block number (optional)', blockIn, `Empty means block ${pinned.number}, the one this page is connected at. Your first RPC endpoint must serve storage proofs for the block; an old block needs an archive node.`),
      el('div', { class: 'actions' }, el('button', { type: 'submit', text: 'Read and check' })),
    ),
    live,
    problem,
    out,
  );
}

/** Route entry for client/js/routes.js. */
export const route = Object.freeze({
  path: '/export',
  name: 'export',
  title: 'Export a certificate',
  navLabel: 'Export',
  render: (ctx, m) => renderExport(ctx, { query: m?.query }),
  stop: stopExport,
});
