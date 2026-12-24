// views-cert.js - the #/certificate page: check a bond certificate file (certificate.js) entirely in the browser.
//
// Trust rule: the trusted block hash and the expected registry address come from the user, or from the connected endpoints
// after both gave the same answer. NEVER from the certificate. The file only says which block number to ask about. A verdict
// is dropped as soon as any input changes. Everything from the file is untrusted and reaches the DOM as text only. The file
// is not uploaded; the only traffic is eth_chainId and eth_getBlockByNumber on the configured endpoints. Licence: MIT.

import { el, setChildren, chip } from './dom.js';
import {
  STATUS, MAX_CERTIFICATE_CHARS, CertificateError, parseCertificate, verifyCertificate,
} from './certificate.js';
import { BOND_LAYOUT, BOND_STATES } from './storage-layout.js';
import { RpcClient } from './rpc.js';
import { describeFailure } from './registry.js';
import { hostKey } from './sources.js';
import { redactRpcUrl } from './display.js';
import { parseAddress, toChecksumAddress } from './address.js';
import { isHexN } from './bytes.js';
import { formatTimestamp, parseBondId, sanitizeLine } from './format.js';

/**
 * What the current connection may vouch for. A link can choose both the registry and two endpoints that agree on anything,
 * so only settings the user saved (or endpoints listed in tiers.json) count.
 * @param {{connected: boolean, blocked: boolean, settings: object|null, source: string, rpcTrusted: boolean[],
 *   savedRegistry: string|null}} p rpcTrusted: per configured endpoint, saved by the user or listed in tiers.json
 */
export function certConnection({ connected, blocked, settings, source, rpcTrusted, savedRegistry }) {
  const none = (why) => ({ endpoints: null, endpointsWhy: why, registry: null, registryWhy: why });
  if (!connected) return none('Not connected. Fill in the connection settings, or type the values yourself.');
  if (blocked) return none('The connection is blocked (wrong chain, or the endpoints disagree).');
  const urls = [settings.rpc, settings.rpc2].filter(Boolean);
  const own = source === 'form' || source === 'saved' || (!!savedRegistry && savedRegistry.toLowerCase() === settings.registry.toLowerCase());
  let why = null;
  if (urls.length < 2 || hostKey(urls[0]) === hostKey(urls[1])) why = 'Needs two configured endpoints on different hosts: one endpoint cannot be cross-checked.';
  else if (rpcTrusted.length !== urls.length || !rpcTrusted.every(Boolean)) why = 'These endpoints are not saved by you or listed in tiers.json (a link can choose them). Press Connect and save to use them.';
  return {
    endpoints: why ? null : { urls, chainId: settings.chainId },
    endpointsWhy: why,
    registry: own ? settings.registry : null,
    registryWhy: own ? null : 'The connected registry address came with a link and is not the one you saved. Press Connect and save if you meant it.',
  };
}

/** Block number the file asks about, as BigInt, or a thrown CertificateError. Used only to choose what to ask the endpoints. */
function fileBlockNumber(cert) {
  const n = cert?.block?.number;
  if (typeof n !== 'string' || !/^(?:0|[1-9][0-9]{0,19})$/.test(n) || BigInt(n) >> 64n !== 0n) throw new CertificateError('SCHEMA', 'the certificate has no usable block number');
  return BigInt(n);
}

/** The hash of block `number` according to two endpoints. Throws unless both answer, on the expected chain, with one hash. */
export async function agreedBlockHash(clients, number, chainId) {
  if (clients.length !== 2) throw new Error('two endpoints are needed');
  const [a, b] = await Promise.all(clients.map(async (c) => ({ chainId: await c.chainId(), block: await c.blockAt('0x' + number.toString(16)) })));
  for (const x of [a, b]) {
    if (x.chainId !== chainId) throw new Error(`refused: an endpoint is on chain ${x.chainId}, not ${chainId}`);
    if (x.block.number !== number || x.block.hash === null) throw new Error('refused: an endpoint did not return that block with a hash');
  }
  if (a.block.hash !== b.block.hash) throw new Error(`refused: the two endpoints give different hashes for block ${number}. Nothing was filled in.`);
  return a.block.hash;
}

/* ------------------------------------------------------------------ verdict */

const row = (k, v) => el('div', { class: 'kv' }, el('dt', { text: k }), el('dd', { class: 'mono wrap', text: sanitizeLine(String(v), 4200) }));
const list = (rows) => el('dl', { class: 'summary' }, rows);
const section = (title, ...body) => el('section', { class: 'cert-part' }, el('h3', { text: title }), ...body);

const TIMES = new Set(['createdAt', 'unbondReadyAt', 'holdUntil', 'challengeDeadline', 'scdCheckpoint', 'closedAt', 'lastSkimAt']);
function bondValue(m, v) {
  if (m.name === 'state') return BOND_STATES[Number(v)];
  if (m.kind === 'address') return toChecksumAddress(v);
  if (TIMES.has(m.name)) return formatTimestamp(v);
  return v;
}

const STANDING = {
  ACTIVE: 'Not falsified so far: the registry had accepted no counterexample as of this block.',
  UNBONDING: 'Not falsified so far: the registry had accepted no counterexample as of this block. The claimant has started to withdraw.',
  FALSIFIED: 'Falsified: the verifier accepted a counterexample and the registry closed the bond.',
  WITHDRAWN: 'Withdrawn: the claimant closed the bond without an accepted counterexample. Nobody is staking anything on the claim any more.',
};

function trustLines(used) {
  const hash = used.hash === null
    ? 'Block hash: none given.'
    : used.hashFrom === 'endpoints'
      ? `Block hash: read from both configured endpoints (${used.hosts.join(' and ')}), which agreed. This is only as good as those two endpoints.`
      : 'Block hash: typed or pasted by you. Strong if it comes from your own node or a hash you already knew; worthless if you took it from the certificate or its sender.';
  const registry = used.registry === null
    ? 'Registry address: none given.'
    : used.registryFrom === 'connected'
      ? 'Registry address: the one in your connection settings.'
      : 'Registry address: typed or pasted by you. It means something only if you got it independently of the certificate.';
  return [el('p', { text: hash }), el('p', { text: registry })];
}

const HEADLINE = {
  [STATUS.PROVEN]: ['PROVEN: CHAIN STATE', 'info', 'The stored state below is proven for the block hash and registry address you relied on. This says nothing about whether the claim is true.'],
  [STATUS.UNKNOWN_REGISTRY]: ['NOT PROVEN', 'amber', 'The proofs are consistent with the block hash, but no registry address was given, so this could be any look-alike contract.'],
  [STATUS.UNANCHORED]: ['NOT PROVEN', 'amber', 'The file is consistent with itself, but no trusted block hash was given, so it could describe an invented chain.'],
  [STATUS.INVALID]: ['INVALID', 'red', 'The certificate does not check out.'],
};

/** A live commit outranks the bond state: the registry's isChallenged calls such a bond challenged. */
function standing(p) {
  if (!p.challengePending) return STANDING[p.state] || p.state;
  return 'Under challenge: a commit was pending at this block. The registry had accepted no counterexample so far.'
    + (p.state === 'UNBONDING' ? ' The claimant has started to withdraw.' : '');
}

/** DOM for one verifyCertificate verdict. `used` says which inputs were relied on and where they came from. */
export function renderVerdict(verdict, used) {
  const [label, level, text] = HEADLINE[verdict.status] || HEADLINE[STATUS.INVALID];
  const out = [
    el('p', { class: 'cert-headline' }, chip(label, level), ' ', el('strong', { text })),
    verdict.failure ? el('p', { class: 'banner banner-red', role: 'alert', text: 'Reason: ' + sanitizeLine(`${verdict.failure.code}: ${verdict.failure.message}`, 240) }) : null,
    el('p', { class: 'banner banner-info', text: verdict.statement }),
    section('What you relied on', ...trustLines(used)),
  ];
  const f = verdict.verified === true ? verdict.proven : null;
  if (f) {
    const p = verdict.protocolState;
    out.push(
      section('1. Proven chain state',
        list([
          row('Block', `${f.block.number} (${formatTimestamp(f.block.timestamp)})`),
          row('Block hash', f.block.hash),
          row('State root', f.block.stateRoot),
          row('Registry', toChecksumAddress(f.registry.address)),
          row('Registry code hash', f.registry.codeHash),
          row('Bond', `#${f.bondId} of ${f.bondCount}`),
          ...BOND_LAYOUT.members.map((m) => row(m.name, bondValue(m, f.bond[m.name]))),
          row('Survival capital-seconds', f.survivalCapitalSeconds),
          row('Verifier code hash at this block', f.verifier.codeHash),
          f.vault ? row('Vault code hash at this block', f.vault.codeHash) : null,
        ])),
      section('2. What the protocol accepted, by the registry rules at that block',
        list([
          row('Bond state', p.state),
          row('Challenge pending', p.challengePending ? 'yes, until ' + formatTimestamp(p.challengeDeadline) : 'no'),
          row('Settlement held', p.settlementHeld ? 'yes, until ' + formatTimestamp(p.holdUntil) : 'no'),
          row('Settleable', p.settleable ? 'yes' : 'no'),
          row('Verifier code unchanged since creation', p.verifierCodeUnchanged ? 'yes' : 'NO: the bond can no longer be falsified, so surviving means nothing'),
        ])),
      section('3. Standing of the claim', el('p', { text: standing(p) })),
    );
  } else {
    out.push(el('p', { text: 'No facts from the file are shown, because nothing was proven.' }));
  }
  out.push(
    section('4. Factual truth', el('p', { text: 'Not something a certificate, the registry or this page can establish.' })),
    section('What this does not prove', verdict.unproven.length
      ? el('ul', {}, verdict.unproven.map((u) => el('li', {}, el('strong', { text: u.what + ': ' }),
        // never echo the file's own block hash or registry address here: it would be one copy and paste from being "trusted"
        u.what === 'chainId' ? `${u.value} is ${u.why}` : u.why)))
      : el('p', { text: 'Nothing in this file was proven.' })),
    verdict.certificateId ? list([row('Certificate id (keccak256 of the file)', verdict.certificateId)]) : null,
  );
  return el('div', { class: 'cert-verdict' }, out);
}

/* ------------------------------------------------------------------ page */

// Survives a redraw of the page (reconnect, refresh; app.js resets it on a route, registry or chain change); only what the user typed or chose, never a verdict or a connected value.
const draft = { text: '', file: '', registry: '', hash: '', bond: '' };
export function resetCertDraft() {
  Object.assign(draft, { text: '', file: '', registry: '', hash: '', bond: '' });
}

/** The export command for a bond id. Only a validated id, address and chain id are interpolated; URLs are placeholders. */
export function exportCommand(bondId, registry, chainId) {
  const id = bondId === null ? '<bondId>' : String(bondId);
  return [
    `node tools/popper-cert.mjs export ${id}`,
    `--registry ${registry ? toChecksumAddress(registry) : '<registry-address>'}`,
    '--rpc <rpc-url> --rpc2 <second-rpc-url>',
    chainId ? `--chain ${chainId}` : null,
    `--out bond-${bondId === null ? '<bondId>' : id}.json`,
  ].filter(Boolean).join(' ');
}

/**
 * The #/certificate page. Works with no connection.
 * @param {ReturnType<typeof certConnection> & {chainId?: bigint|null}} conn
 * @param {{clients?: object[]}} [opts] clients are for tests
 */
export function renderCertificate(conn, opts = {}) {
  let generation = 0; // bumped on every input change: an older endpoint answer or check is dropped
  let certGen = 0; // bumped when the certificate itself changes: an older file read is dropped (pressing a button does not count)
  let hashGen = 0; // bumped by a hash edit or a new hash read: with certGen, what makes a pending endpoint answer obsolete
  let text = draft.text;
  let fileName = draft.file;
  let reading = Promise.resolve();
  const used = { hashFrom: 'typed', registryFrom: 'typed', hosts: [] };

  const fileIn = el('input', { id: 'cert-file', type: 'file' });
  const paste = el('textarea', { id: 'cert-paste', rows: '6', spellcheck: 'false', autocomplete: 'off', placeholder: '{"block":...} (contents of the certificate file)' });
  const registryIn = el('input', { id: 'cert-registry', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x + 40 hex characters' });
  const hashIn = el('input', { id: 'cert-hash', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: '0x + 64 hex characters' });
  const source = el('p', { class: 'muted', id: 'cert-source' });
  const live = el('p', { id: 'cert-live', role: 'status', 'aria-live': 'polite' });
  const out = el('div', { id: 'cert-out' });
  if (!fileName) paste.value = text;
  else source.textContent = 'Using the file ' + sanitizeLine(fileName, 80) + '.';
  registryIn.value = draft.registry;
  hashIn.value = draft.hash;

  /** Any change makes a shown verdict (and anything in flight) obsolete. */
  const changed = () => {
    generation++;
    setChildren(out);
    live.textContent = '';
  };
  const setText = (value, name) => {
    text = value;
    fileName = name;
    draft.text = value;
    draft.file = name;
    source.textContent = name ? 'Using the file ' + sanitizeLine(name, 80) + '.' : '';
  };
  const tooBig = () => {
    live.textContent = `Refused: larger than ${MAX_CERTIFICATE_CHARS} bytes, which no certificate is.`;
  };

  paste.addEventListener('input', () => {
    changed();
    certGen++;
    fileIn.value = '';
    if (paste.value.length > MAX_CERTIFICATE_CHARS) {
      paste.value = '';
      setText('', '');
      tooBig();
    } else setText(paste.value, '');
  });
  fileIn.addEventListener('change', () => {
    changed();
    const mine = ++certGen;
    paste.value = '';
    setText('', '');
    const file = fileIn.files && fileIn.files[0];
    if (!file) return undefined;
    if (!(file.size <= MAX_CERTIFICATE_CHARS)) return tooBig();
    reading = file.text().then(
      (value) => {
        if (mine === certGen) setText(value, file.name || 'chosen');
      },
      () => {
        if (mine === certGen) live.textContent = 'Could not read that file.';
      },
    );
    return reading;
  });
  registryIn.addEventListener('input', () => {
    changed();
    used.registryFrom = 'typed';
    draft.registry = registryIn.value;
  });
  hashIn.addEventListener('input', () => {
    changed();
    used.hashFrom = 'typed';
    hashGen++;
    draft.hash = hashIn.value;
  });

  const parsed = () => {
    if (!text.trim()) throw new CertificateError('INPUT', 'choose a certificate file or paste its contents first');
    return parseCertificate(text);
  };
  const say = (e) => {
    live.textContent = sanitizeLine(e instanceof CertificateError ? e.message : describeFailure(e), 240);
  };

  const useRegistry = () => {
    changed();
    registryIn.value = toChecksumAddress(conn.registry);
    used.registryFrom = 'connected';
    draft.registry = '';
  };
  const readHash = async () => {
    changed();
    hashIn.value = '';
    draft.hash = '';
    const mine = ++hashGen;
    const cert = certGen;
    const stale = () => mine !== hashGen || cert !== certGen; // the registry box and Check do not cancel the read
    await reading;
    if (stale()) return;
    try {
      const number = fileBlockNumber(parsed());
      live.textContent = `Reading block ${number} from both endpoints...`;
      const clients = opts.clients || conn.endpoints.urls.map((u) => new RpcClient(u));
      const hash = await agreedBlockHash(clients, number, conn.endpoints.chainId);
      if (stale()) return;
      changed(); // a verdict made while the read was pending did not use this hash
      hashIn.value = hash;
      used.hashFrom = 'endpoints';
      used.hosts = conn.endpoints.urls.map(redactRpcUrl);
      live.textContent = `Both endpoints agree on the hash of block ${number}. Press Check certificate.`;
    } catch (e) {
      if (!stale()) say(e);
    }
  };

  const check = async () => {
    changed();
    const mine = generation;
    await reading;
    if (mine !== generation) return;
    try {
      const cert = parsed();
      const options = {};
      const registry = registryIn.value.trim();
      const hash = hashIn.value.trim();
      if (registry) {
        const p = parseAddress(registry);
        if (!p.ok) throw new CertificateError('OPTIONS', 'Expected registry address: ' + p.error);
        options.expectedRegistry = p.address;
      }
      if (hash) {
        if (!isHexN(hash, 32)) throw new CertificateError('OPTIONS', 'Trusted block hash: 0x followed by 64 hex characters.');
        options.trustedBlockHash = hash.toLowerCase();
        if (used.hashFrom === 'endpoints') options.expectedChainId = conn.endpoints.chainId;
      }
      // the registry saved for this connection is a contract on this chain, so the file must declare the same one
      if (registry && used.registryFrom === 'connected') options.expectedChainId = conn.chainId;
      const verdict = verifyCertificate(cert, options);
      setChildren(out, renderVerdict(verdict, { ...used, registry: options.expectedRegistry ?? null, hash: options.trustedBlockHash ?? null }));
      live.textContent = 'Result: ' + (verdict.verified ? 'chain state proven.' : verdict.status === STATUS.INVALID ? 'invalid.' : 'not proven.');
    } catch (e) {
      say(e);
    }
  };

  const bondIn = el('input', { id: 'cert-bond', type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: 'bond id' });
  const command = el('pre', { class: 'mono wrap', tabindex: '0', 'aria-label': 'Export command', text: exportCommand(parseBondId(draft.bond.trim()), conn.registry, conn.chainId) });
  bondIn.value = draft.bond;
  bondIn.addEventListener('input', () => {
    draft.bond = bondIn.value;
    command.textContent = exportCommand(parseBondId(bondIn.value.trim()), conn.registry, conn.chainId);
  });

  const field = (label, input, ...extra) => el('div', { class: 'field' }, el('label', { for: input.getAttribute('id'), text: label }), input, ...extra);
  const useBtn = el('button', { type: 'button', text: 'Use the connected registry', disabled: !conn.registry, on: { click: useRegistry } });
  const readBtn = el('button', { type: 'button', text: 'Read the hash from both endpoints', disabled: !conn.endpoints, on: { click: readHash } });

  return el('div', { class: 'cert-view' },
    el('p', { class: 'muted', text: 'Check a bond certificate made by tools/popper-cert.mjs. The check runs in your browser and the file is not uploaded. It shows what a registry stored at one block, never whether the claim is true.' }),
    el('form', { class: 'cert-form', on: { submit: (e) => { e.preventDefault(); return check(); } } },
      field('Certificate file', fileIn),
      field('Or paste the certificate', paste, source),
      el('p', { text: 'The next two values decide what the result means. Get them from somewhere other than the certificate or the person who sent it.' }),
      field('Expected registry address', registryIn, conn.registry ? null : el('small', { class: 'muted', text: conn.registryWhy })),
      el('div', { class: 'actions' }, useBtn),
      field('Trusted block hash (of the block the certificate is for)', hashIn,
        el('small', { class: 'muted', text: conn.endpoints ? 'Strongest: from your own node. Reading it from two public endpoints is only as good as those endpoints.' : conn.endpointsWhy })),
      el('div', { class: 'actions' }, readBtn),
      el('div', { class: 'actions' }, el('button', { type: 'submit', text: 'Check certificate' })),
    ),
    live,
    out,
    section('Export a certificate',
      el('p', { class: 'muted', text: 'Run this in the repository. It only reads: no key, no signature, no transaction. The endpoint must serve eth_getProof for the block.' }),
      field('Bond id', bondIn),
      command),
  );
}
