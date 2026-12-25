// views-verify.js - the "Verify a certificate" page: the four-part popper-verification-report/v1 in the browser, from a
// certificate and optional evidence files. It is the same report popper-verify prints, because both go through
// cert-evidence.js. Offline: no connection is used and no file is uploaded. The trusted block hash, the registry address, the
// manifest id and the expected chain id (optional) are what the person typed, never taken from a file or from the page address. A changed input drops the
// report on screen. Everything from a file reaches the DOM as text only.
//
// Registered in routes.js through `route` below. render() includes its own h2#view-title.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { el, setChildren, chip } from './dom.js';
import { INPUT_LIMITS, reportFromFiles, unreadable } from './cert-evidence.js';
import { EVIDENCE_INPUTS, FAILURE_CLASS, classifyFailure } from './cert-report.js';
import { CODE_CHECK_NOTE } from './code-check.js';
import { MANIFEST_STATEMENT } from './cert-manifest.js';
import { parseAddress, toChecksumAddress } from './address.js';
import { isHexN } from './bytes.js';
import { parseChainId } from './config.js';
import { formatTimestamp, sanitizeLine } from './format.js';

const REPORT_FILE = 'popper-verification-report.json';

const stops = new Set();

/** Drop any check in flight; the router calls this when the route changes. */
export function stopVerify() {
  for (const stop of stops) stop();
  stops.clear();
}

/* ------------------------------------------------------------------ the report on screen */

const row = (k, v) => el('div', { class: 'kv' }, el('dt', { text: k }), el('dd', { class: 'mono wrap', text: sanitizeLine(v, 4000) }));
const list = (rows) => el('dl', {}, rows);
const section = (title, ...children) => el('section', { class: 'cert-part' }, el('h3', { text: title }), ...children);
const para = (text) => el('p', { text });
const time = (t) => `${t} (${formatTimestamp(BigInt(t))})`;
const notLookedAt = (r) => r.failure?.class === FAILURE_CLASS.TOOL_ERROR;

/** [chip label, level, sentence]. Never a success colour: a proven block is information, not a verdict on the claim. */
function headline(r) {
  if (notLookedAt(r)) return ['NOT CHECKED', 'red', 'The certificate could not be looked at, so nothing is known about it.'];
  if (r.failure !== null) {
    return r.authenticity.status === 'INVALID'
      ? ['INVALID', 'red', 'The certificate does not check out.']
      : ['NOT OK', 'red', 'Do not accept this report: see the failure below.'];
  }
  if (r.ok) return [`PROVEN: CHAIN STATE at block ${r.historicalState.blockNumber}`, 'info', 'This is about what was stored at that block, never about whether the claim is true.'];
  if (r.status === 'UNKNOWN_REGISTRY') return ['NOT PROVEN', 'amber', 'No expected registry address was given.'];
  return ['NOT PROVEN', 'amber', 'The file is at most consistent with itself: nothing here is anchored to a real chain.'];
}

function authenticity(r) {
  const a = r.authenticity;
  if (notLookedAt(r)) return [para('Not checked. Nothing is known about this certificate.')];
  if (a.status === 'INVALID') return [para('NOT established. Nothing in this file should be relied on.')];
  const out = [para({
    PROVEN: 'The file is proven against the block hash and registry address you gave.',
    UNKNOWN_REGISTRY: 'NOT established. No expected registry address: any contract can store bond-shaped data.',
    UNANCHORED: 'NOT checked. No trusted block hash: the file agrees with itself, which says nothing about any real chain.',
  }[a.status])];
  if (r.registryCode.status === 'MISMATCH') out.push(para('But the registry code check failed. The block hash proof itself did not fail.'));
  // as on the certificate page: a hash or address that only the file vouches for is not shown, so it cannot be typed back as trusted
  const rows = [row('Certificate id', r.certificateId), row('Block', a.provenAgainstTrustedHash ? `${a.block.number} ${a.block.hash}` : a.block.number)];
  if (a.status === 'PROVEN') rows.push(row('Registry', `${toChecksumAddress(a.registry.address)}, code hash ${a.registry.codeHash}`));
  const chainHow = r.chainBinding.status === 'MATCHED' ? 'the id you typed; the file declares it, no certificate can prove it' : 'declared by the file only';
  rows.push(row('Chain id', `${r.chainBinding.chainId} (${chainHow})`));
  if (r.anchor.kind !== 'NONE') {
    rows.push(row('Block hash from', { READER_SUPPLIED: 'you', PARENT_CHAIN: 'the anchor, derived from the newer hash you trust' }[r.anchor.kind] ?? r.anchor.kind));
  }
  return [...out, list(rows)];
}

function historical(r) {
  const h = r.historicalState;
  if (h.status !== 'AVAILABLE') return [para('Not available.')];
  const v = r.verifierIdentity;
  const stake = h.valueAtStake;
  const rows = [
    row('Block', `${h.blockNumber}, ${time(h.blockTimestamp)}`),
    row('Bond', `#${h.bondId} of ${h.bondCount}, ${h.bondState}${h.settleable ? ', can be settled' : ''}`),
    row('Vault', `${toChecksumAddress(h.vault.address)} (${h.vault.codeHash === null ? 'code hash not included in the file' : 'code hash ' + h.vault.codeHash})`),
    row('Value at stake', `${stake.assets} base units of asset ${toChecksumAddress(stake.asset)}. ${stake.note}`),
    stake.status === 'NOTHING_AT_STAKE' ? row('Principal at close', `${stake.principalAtClose} base units`) : null,
    h.challengePending ? row('Challenge', v.liveCodeUnchanged
      ? `a commit was posted, last possible reveal ${time(h.challengeDeadline)}`
      : 'a commit was posted, but no reveal can succeed while the verifier code differs from the code at creation') : null,
    h.bondState === 'UNBONDING' ? row('Unbonding ends', time(h.unbondReadyAt) + (h.settlementHeld ? `, held until ${time(h.holdUntil)}` : '')) : null,
    row('Claimant', toChecksumAddress(h.claimant)),
    row('Spec hash', h.specHash),
    row('Verifier', `${toChecksumAddress(v.address)}, ${v.status}${v.name === null ? '' : ' ' + v.name}`),
    row('Verifier code', `at creation ${v.creationCodeHash}, at this block ${v.liveCodeUnchanged ? 'unchanged' : 'CHANGED to ' + v.liveCodeHash}`),
  ];
  const claim = h.decodedClaim;
  if (claim?.ok) rows.push(...claim.rows.map(([k, x]) => row('Claim: ' + k, x)));
  else if (claim) rows.push(row('Claim parameters', 'could not be decoded: ' + claim.error));
  return [
    h.basis === 'proven' ? null : el('p', { class: 'banner banner-amber', role: 'note', text: 'Not proven. The values below are only as the file claims.' }),
    list(rows),
    para('A bond that has not been falsified is not proof that its claim is true.'),
  ];
}

function currentState(r) {
  const c = r.currentState;
  if (c.status === 'NOT_CHECKED') return [para('Not checked. The bond may have been challenged, falsified or withdrawn since that block.')];
  if (c.status === 'UNKNOWN') return [para('UNKNOWN. It could not be checked.')];
  const changed = c.changed.length === 0 ? '' : ` (changed: ${c.changed.join(', ')})`;
  // the age of a block from the future would read as fresh: the warning says what is wrong instead
  const age = c.ageSeconds === null || c.notes.includes('FUTURE_TIMESTAMP') ? '' : ` That block was ${c.ageSeconds} seconds old when it was checked.`;
  const asked = { 1: ' One endpoint was asked, nothing cross-checked it.', 2: ' Two endpoints were asked and agreed.' }[c.endpoints] ?? '';
  return [
    para(`${c.status} at block ${c.blockNumber}${changed}.${age}${asked} This part trusts the node that was asked; the certificate does not prove it.`),
    c.status === 'IMPOSSIBLE' ? para(`Class ${classifyFailure('CURRENT_IMPOSSIBLE')}.`) : null,
  ];
}

const SECTION = {
  'registry-code': ['Registry code', 'registryCode'], anchor: ['Block anchor', 'anchor'], current: ['Current state file', 'currentState'], manifest: ['Manifest', 'manifest'],
};

/** What one piece of optional evidence came to, as one line. */
function evidenceLine(r, input) {
  const problem = r.evidenceProblems.find((p) => p.input === input);
  if (problem) {
    const cls = problem.code === null ? '' : ` Class ${classifyFailure(problem.code)}, code ${problem.code}.`;
    return `${problem.status.replace('_', ' ')}. ${problem.message}.${cls}`;
  }
  const x = r[SECTION[input][1]];
  if (input === 'anchor' ? x.fromHash === undefined : x.status === 'NOT_CHECKED') return 'not given';
  if (input === 'registry-code') {
    if (x.status === 'MISMATCH') {
      return `MISMATCH [${x.code}]. The supplied code is not the frozen PopperRegistry build with the code hash in the certificate. Class ${classifyFailure('REGISTRY_CODE')}.`;
    }
    const i = x.immutables;
    const values = i === null ? '' : ` with feeSink ${toChecksumAddress(i.feeSink)}, minCommitDeposit ${i.minCommitDeposit} wei, maxCommitDeposit ${i.maxCommitDeposit} wei`;
    return `MATCH, matches the local unaudited build of PopperRegistry${values}. ${CODE_CHECK_NOTE}`;
  }
  if (input === 'anchor') return `${x.kind} from block ${x.fromNumber} ${x.fromHash}, ${x.depth} blocks back. As good as your trust in that newer hash, and in that block being final.`;
  if (input === 'current') return `${x.status}, see part 3. It rests on the node that was asked.`;
  const cls = x.status === 'LISTED' ? '' : ` Class ${classifyFailure(x.status === 'NOT_LISTED' ? 'MANIFEST_NOT_LISTED' : 'MANIFEST_NOT_AUTHENTIC')}.`;
  // the id of a file that is not the expected one is not shown either, so it cannot be typed back as the expected one
  const id = x.status === 'NOT_AUTHENTIC' ? 'the file does not have the manifest id you typed' : `manifest id ${x.manifestId}`;
  return `${x.status}${x.code === null ? '' : ` [${x.code}]`}, ${id}. ${MANIFEST_STATEMENT}${cls}`;
}

/** The report in the order popper-verify prints it: authenticity, historical state, current state, truth of the claim. */
function renderReport(r) {
  const [label, level, text] = headline(r);
  const f = r.failure;
  return [
    el('p', { class: 'cert-headline' }, chip(label, level), ' ', el('strong', { text })),
    f === null ? null : el('p', { class: 'banner banner-red', role: 'alert', text: `Failure class ${f.class}, code ${f.code}: ${sanitizeLine(f.message, 300)}` }),
    section('1. Certificate authenticity', ...authenticity(r)),
    section('2. Historical bond state', ...historical(r)),
    section('3. Current bond state', ...currentState(r)),
    section('4. Truth of the claim', el('p', {}, el('strong', { text: 'Not established by this certificate.' })), para(r.claim.statement)),
    section('Optional evidence', list(EVIDENCE_INPUTS.map((input) => row(SECTION[input][0], evidenceLine(r, input))))),
    r.warnings.length === 0 ? null : section('Warnings', el('ul', {}, r.warnings.map((w) => el('li', { class: 'wrap', text: sanitizeLine(w, 500) })))),
  ];
}

/**
 * The same bytes as `popper-verify report --json` writes to stdout. Not downloadJson of dom.js: that one indents, and the
 * file is meant to be compared with the command line's.
 */
function saveReport(report) {
  const href = URL.createObjectURL(new Blob([JSON.stringify(report) + '\n'], { type: 'application/json' }));
  const a = el('a', {});
  a.setAttribute('href', href);
  a.setAttribute('download', REPORT_FILE);
  if (document.body && typeof document.body.appendChild === 'function') document.body.appendChild(a);
  if (typeof a.click === 'function') a.click();
  if (typeof a.remove === 'function') a.remove();
  const t = setTimeout(() => URL.revokeObjectURL(href), 60_000);
  if (t && typeof t.unref === 'function') t.unref();
}

/* ------------------------------------------------------------------ page */

/** A message about what was typed or not chosen. Fixed text: nothing that was typed is echoed. */
class InputError extends Error {}
const refuse = (message) => {
  throw new InputError(message);
};

/** Bytes of a chosen file as cert-evidence.js takes them. One that is over its limit is not read at all. */
async function readInput(name, file) {
  if (!(file.size <= INPUT_LIMITS[name])) return unreadable('SIZE');
  try {
    return new Uint8Array(await file.arrayBuffer());
  } catch (e) {
    return unreadable(e?.name);
  }
}

/** The page. It takes no connection and no query: a link must not be able to fill in what the reader trusts. */
export function renderVerify() {
  let generation = 0; // bumped on every input change: a check still reading files is dropped

  const fileInput = (id) => el('input', { id, type: 'file' });
  const textInput = (id, placeholder) => el('input', { id, type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder });
  const inputs = {
    certificate: fileInput('verify-cert'),
    'registry-code': fileInput('verify-code'),
    anchor: fileInput('verify-anchor'),
    manifest: fileInput('verify-manifest'),
    current: fileInput('verify-current'),
  };
  const paste = el('textarea', { id: 'verify-paste', rows: '6', spellcheck: 'false', autocomplete: 'off', placeholder: '{"block":...} (contents of the certificate file)' });
  const registryIn = textInput('verify-registry', '0x + 40 hex characters');
  const hashIn = textInput('verify-hash', '0x + 64 hex characters');
  const idIn = textInput('verify-manifest-id', '0x + 64 hex characters');
  const chainIn = textInput('verify-chain', 'for example 1');
  const live = el('p', { id: 'verify-live', role: 'status', 'aria-live': 'polite' });
  const problem = el('div', { id: 'verify-error', role: 'alert' });
  const out = el('div', { id: 'verify-out', class: 'cert-verdict' });

  /** Any change makes a shown report (and a check in flight) obsolete. */
  const changed = () => {
    generation++;
    live.textContent = '';
    setChildren(problem);
    setChildren(out);
  };
  for (const [name, input] of Object.entries(inputs)) {
    input.addEventListener('change', () => {
      changed();
      if (name === 'certificate') paste.value = '';
    });
  }
  paste.addEventListener('input', () => {
    changed();
    inputs.certificate.value = '';
  });
  for (const input of [registryIn, hashIn, idIn, chainIn]) input.addEventListener('input', changed);

  const chosen = (name) => (inputs[name].files && inputs[name].files[0]) || null;

  /** What the person typed, checked, plus the files that were chosen. Throws InputError. */
  function collect() {
    const files = Object.fromEntries(Object.keys(inputs).map((name) => [name, chosen(name)]).filter(([, file]) => file !== null));
    if (!files.certificate && !paste.value.trim()) refuse('Choose a certificate file or paste its contents first.');
    const typed = {};
    const registry = registryIn.value.trim();
    const hash = hashIn.value.trim();
    const id = idIn.value.trim();
    const chain = chainIn.value.trim();
    if (registry) {
      const p = parseAddress(registry);
      if (!p.ok) refuse('Expected registry address: ' + p.error);
      typed.expectedRegistry = p.address;
    }
    if (hash && !isHexN(hash, 32)) refuse('Trusted block hash: 0x followed by 64 hex characters.');
    if (id && !isHexN(id, 32)) refuse('Manifest id: 0x followed by 64 hex characters.');
    if (files.anchor && !hash) refuse('With an anchor file, type the hash you trust for the newer block it starts at. It is never taken from the file.');
    if (files.manifest && !id) refuse('With a manifest, type the manifest id you expect. It is never taken from the file.');
    if (id && !files.manifest) refuse('A manifest id was typed, but no manifest file was chosen.');
    if (hash) typed[files.anchor ? 'anchorTrustedHash' : 'trustedBlockHash'] = hash;
    if (id) typed.manifestId = id;
    if (chain) {
      typed.expectedChainId = parseChainId(chain);
      if (typed.expectedChainId === null) refuse('Expected chain id: a positive whole number below 2^64 (decimal or 0x hex).');
    }
    return { files, typed };
  }

  const stop = () => {
    generation++;
    live.textContent = '';
  };

  const check = async () => {
    changed();
    const mine = generation;
    stops.add(stop);
    try {
      const { files, typed } = collect();
      const pasted = paste.value;
      live.textContent = 'Reading the files...';
      const contents = {};
      for (const [name, file] of Object.entries(files)) contents[name] = await readInput(name, file);
      if (mine !== generation) return;
      contents.certificate ??= pasted;
      const report = reportFromFiles(contents, typed);
      setChildren(out,
        renderReport(report),
        el('div', { class: 'actions' }, el('button', { type: 'button', text: 'Download report JSON', on: { click: () => saveReport(report) } })),
      );
      live.textContent = 'Report ready: ' + headline(report)[0] + '.';
    } catch (e) {
      if (mine !== generation) return;
      live.textContent = '';
      setChildren(out);
      setChildren(problem, el('p', { class: 'banner banner-red', text: e instanceof InputError ? e.message : 'Could not make a report from these inputs.' }));
    }
  };

  const field = (label, input, hint) => el('div', { class: 'field' },
    el('label', { for: input.getAttribute('id'), text: label }), input, hint ? el('small', { class: 'muted', text: hint }) : null);

  return el('div', { class: 'cert-view verify-view' },
    el('h2', { id: 'view-title', tabindex: -1, text: 'Verify a certificate' }),
    el('p', { class: 'muted', text: 'The same report as node tools/popper-verify.mjs report, made in your browser. No connection is used and no file is uploaded. It shows what a registry stored at one block, never whether the claim is true. In no audit wave: needs an owner decision before real use.' }),
    el('form', { class: 'cert-form', on: { submit: (e) => { e.preventDefault(); return check(); } } },
      field('Certificate file', inputs.certificate),
      field('Or paste the certificate', paste),
      el('p', { text: 'Type the next values yourself. Get them from somewhere other than the certificate, the other files or whoever sent them: they decide what the result means.' }),
      field('Expected registry address', registryIn),
      field('Trusted block hash', hashIn, 'Without an anchor file: the hash of the block the certificate is for. With one: the hash of the newer block the anchor starts at.'),
      field('Expected chain id', chainIn, 'Optional. The chain you expect the certificate to be about, decimal or 0x hex. It is compared with the id the file declares.'),
      el('p', { text: 'Optional evidence. Each file fills one part of the report, and is only held against a certificate that is proven.' }),
      field('Registry code file', inputs['registry-code'], 'Output of cast code for the registry at the certificate block.'),
      field('Block anchor file', inputs.anchor, 'From tools/popper-anchor.mjs collect.'),
      field('Current state file', inputs.current, 'From tools/popper-verify-current.mjs --json for this certificate. You trust the node it asked.'),
      field('Manifest file', inputs.manifest, 'From tools/popper-cert-manifest.mjs build.'),
      field('Expected manifest id (with a manifest file)', idIn),
      el('div', { class: 'actions' }, el('button', { type: 'submit', text: 'Check certificate' })),
    ),
    live,
    problem,
    out,
  );
}

export const route = Object.freeze({
  path: '/verify',
  name: 'verify',
  title: 'Verify a certificate',
  navLabel: 'Verify',
  render: () => renderVerify(),
  stop: stopVerify,
});
