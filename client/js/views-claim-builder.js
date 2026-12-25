// views-claim-builder.js - the "Build the claim parameters" panel of the claimant page: pick a claim kind, fill typed fields, press
// Build, and the encoded claimParams are handed to the form below. Local only: no request of any kind is made, a manifest file is read
// in the page, and a generated canary secret never enters the document (it leaves only through the download button). The encoding and
// every rule live in claim-build.js and release-manifest.js. Text reaches the page through dom.js text nodes. Licence: MIT.

import { el, setChildren, downloadJson } from './dom.js';
import { bytesToHex } from './bytes.js';
import { buildCanaryBackup, buildClaimParams, ClaimBuildError } from './claim-build.js';
import { claimCaveat, OP_SYMBOLS } from './claims.js';
import { ManifestError, manifestRoot, MAX_MANIFEST_BYTES, parseManifest } from './release-manifest.js';

const HEX32 = '0x + 64 hex characters';
/** Per kind: the option label, the verifier contract, and the fields as [input property of buildClaimParams, label, placeholder, hint]. */
export const CLAIM_FORMS = Object.freeze({
  canary: { label: 'Canary: a secret has not leaked', verifier: 'CanaryPreimageFalsifier', fields: [
    ['canaryHash', 'Canary hash (keccak256 of the secret)', HEX32, 'Paste a hash you made elsewhere, or generate a secret here. Never type a secret into this page.'],
  ] },
  keyCompromise: { label: 'Key compromise: a key never signs a given digest', verifier: 'KeyCompromiseFalsifier', fields: [
    ['key', 'Key address (EIP-55)', '0x... plain account, not a contract wallet', ''],
    ['tag', 'Tag (bytes32)', HEX32, 'Any public value. Use a new random one for every bond.'],
  ] },
  signedRelease: { label: 'Signed release: every signed release matches the manifest', verifier: 'SignedReleaseFalsifier', fields: [
    ['releaseKey', 'Release key address (EIP-55)', '0x... address of the signing key', ''],
    ['manifestRoot', 'Manifest root (bytes32)', HEX32, 'Load the manifest below to compute it, or paste a root you computed yourself.'],
  ] },
  onChainInvariant: { label: 'On-chain invariant: a contract call returns a value within a bound', verifier: 'OnChainInvariantFalsifier', fields: [
    ['target', 'Target contract (EIP-55)', '0x...', ''],
    ['targetCodehash', 'Target codehash (bytes32)', HEX32, 'cast codehash <target> --rpc-url <your endpoint>'],
    ['callData', 'Call data (0x hex, 4 to 512 bytes)', '0x... selector and arguments', 'cast calldata "totalAssets()"'],
    ['op', 'The returned word must be', '', ''],
    ['bound', 'Bound (uint256, raw units)', 'decimal or 0x hex', ''],
  ] },
  registrySolvency: { label: 'Registry solvency: a Popper registry covers its ledgers (extension)', verifier: 'RegistrySolvencyFalsifier', fields: [
    ['registry', 'Registry address (EIP-55)', '0x...', ''],
    ['vault', 'Vault address (EIP-55)', '0x...', 'Enter the zero address for an ETH-only claim.'],
  ] },
});

const random32 = () => globalThis.crypto.getRandomValues(new Uint8Array(32));
const note = (level, text) => el('div', { class: 'banner banner-' + level, role: 'note', text });
const row = (k, v) => el('div', { class: 'kv' }, el('dt', { text: k }), el('dd', { class: 'mono wrap', text: v }));

/**
 * @param {{onBuilt: (claimParams: string, kind: string) => void, onStale?: (s: {claimParams: string, secretLost: boolean}) => void}} p
 *   `onBuilt` gets the 0x hex after every successful Build. `onStale` (optional) says that the claim handed over last is no longer what this
 *   panel shows: a field or the kind changed, or its generated secret was replaced. `secretLost`: that secret is gone without a backup.
 *   It can be called many times for one claim. A page that printed something for that claim takes it back.
 * @returns {HTMLElement} a section with its own form (so it must not be placed inside another form)
 */
export function renderClaimBuilder({ onBuilt, onStale = () => {} }) {
  const kindSelect = el('select', { id: 'cb-kind' }, Object.entries(CLAIM_FORMS).map(([value, f]) => el('option', { value, text: f.label })));
  const caveat = el('p', { id: 'cb-caveat', class: 'banner banner-amber', role: 'status', 'aria-live': 'polite' });
  const fieldsBox = el('div', { id: 'cb-fields' });
  const status = el('p', { id: 'cb-status', role: 'status', 'aria-live': 'polite' });
  const result = el('div', { id: 'cb-result' });
  const backupNotice = el('div', {}); // always part of the result, see showBackupNotice
  let fields = {}; // input property -> {input, error}
  let session = 0; // a manifest that finishes loading after the kind changed, or after a newer file, must not fill anything
  const generated = new Map(); // canary hash -> was its secret downloaded? (only the hash: the bytes stay in the download button)
  let offered = null; // hash of the secret whose download button is on the page now; any earlier secret is gone
  let filled = null; // the claimParams handed over by the last successful Build
  let loadedRoot = null; // root of the manifest file loaded last

  const setError = (name, message) => {
    const f = fields[name];
    f.input.setAttribute('aria-invalid', message ? 'true' : 'false');
    setChildren(f.error, message ? el('div', { class: 'banner banner-amber', text: message }) : null);
  };
  const clearErrors = () => Object.keys(fields).forEach((n) => setError(n, ''));

  const field = (name, label, input, hint) => {
    const id = 'cb-' + name;
    const error = el('div', { id: id + '-error', role: 'alert' });
    input.setAttribute('aria-describedby', (hint ? id + '-hint ' : '') + id + '-error');
    fields[name] = { input, error };
    return el('div', { class: 'field' },
      el('label', { for: id, text: label }), input,
      hint ? el('span', { id: id + '-hint', class: 'muted', text: hint }) : null, error);
  };
  const textField = (name, label, placeholder, hint) => field(name, label, name === 'op'
    ? el('select', { id: 'cb-op' }, OP_SYMBOLS.map((s, i) => el('option', { value: String(i), text: s })))
    : el('input', { id: 'cb-' + name, type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder }), hint);

  /** True if the claim handed over last is the hash of a secret made here that is gone for good. */
  const secretLost = () => generated.get(filled) === false && filled !== offered;
  /** The Claim params field may hold the hash of a secret without a backup: say so for as long as that was the last build. */
  const showBackupNotice = () => setChildren(backupNotice, generated.get(filled) !== false ? null : note('red', secretLost()
    ? `The secret behind the canary hash ${filled} was discarded without a backup. Do not bond that hash: nobody can ever show that it leaked. Build another claim.`
    : 'You have not downloaded the secret backup yet. Without it nobody can ever show that the canary leaked, you included.'));
  const showResult = (...nodes) => {
    showBackupNotice();
    setChildren(result, backupNotice, nodes);
  };

  const canaryExtras = () => {
    const box = el('div', {});
    const generate = () => {
      const bytes = random32();
      const backup = buildCanaryBackup(bytes);
      offered = backup.canaryHash;
      generated.set(offered, false);
      fields.canaryHash.input.value = offered;
      setError('canaryHash', '');
      stale();
      setChildren(box,
        note('red', 'Keep this private: whoever learns the secret can take the whole bond. It is not shown here and not stored; it is gone '
          + 'when you leave this page or change the claim kind. Download it now and keep it offline.'),
        el('div', { class: 'actions' }, el('button', {
          type: 'button', text: 'Download secret backup (JSON)',
          on: { click: () => {
            downloadJson('popper-canary-secret-' + backup.canaryHash.slice(2, 10) + '.json', backup);
            generated.set(backup.canaryHash, true);
            showBackupNotice();
            status.textContent = 'Secret backup downloaded. Check that the file is really there before you bond the hash.';
          } },
        })));
      status.textContent = 'A new 32-byte secret was generated in this page and its hash filled in.'
        + (secretLost() ? ' The earlier one was discarded without a backup.' : '');
    };
    return [el('div', { class: 'actions' }, el('button', { type: 'button', text: 'Generate a secret locally', on: { click: generate } })), box];
  };

  const tagExtras = () => el('div', { class: 'actions' }, el('button', {
    type: 'button', text: 'Fill a random tag', on: { click: () => { fields.tag.input.value = bytesToHex(random32()); setError('tag', ''); stale(); } },
  }));

  const manifestExtras = () => {
    const input = el('input', { id: 'cb-manifest', type: 'file' });
    const load = async () => {
      const file = input.files && input.files[0];
      if (!file) return;
      const mine = ++session;
      setError('manifest', '');
      try {
        if (file.size > MAX_MANIFEST_BYTES) throw new ManifestError('SIZE', `manifest is larger than ${MAX_MANIFEST_BYTES} bytes`);
        const m = parseManifest(await file.text());
        if (mine !== session) return;
        loadedRoot = manifestRoot(m);
        fields.manifestRoot.input.value = loadedRoot;
        setError('manifestRoot', '');
        stale();
        status.textContent = `Manifest read in this page: ${m.entries.length} entries, root filled in. Publish the manifest, or nobody can prove a deviation.`;
      } catch (e) {
        if (mine !== session) return;
        loadedRoot = null;
        fields.manifestRoot.input.value = ''; // never leave the root of an earlier file next to a file that was refused
        setError('manifest', e instanceof ManifestError ? e.message : 'the file could not be read');
        status.textContent = 'Manifest not loaded: the manifest root field was cleared.';
        stale();
      }
    };
    input.addEventListener('change', load);
    return field('manifest', 'Release manifest file (popper-release-manifest/v1 JSON)', input, 'Read locally, never uploaded.');
  };
  const EXTRAS = { canary: canaryExtras, keyCompromise: tagExtras, signedRelease: manifestExtras };

  /** The claim params below may no longer be what these fields say: tell the person instead of leaving a silent mismatch. */
  const stale = () => {
    showResult(filled === null ? null
      : note('amber', 'The fields changed after the last build: the Claim params field below still holds the earlier claim. Press Build again.'));
    if (filled !== null) onStale({ claimParams: filled, secretLost: secretLost() });
  };

  const showKind = () => {
    session++;
    fields = {};
    offered = null;
    loadedRoot = null;
    const kind = kindSelect.value;
    caveat.textContent = claimCaveat(kind);
    setChildren(fieldsBox, CLAIM_FORMS[kind].fields.map((f) => textField(...f)), EXTRAS[kind] ? EXTRAS[kind]() : null);
    status.textContent = secretLost() ? 'The generated secret was discarded without a backup.' : '';
    stale();
  };

  const build = () => {
    clearErrors();
    const kind = kindSelect.value;
    const input = Object.fromEntries(CLAIM_FORMS[kind].fields.map(([n]) => [n, fields[n].input.value]));
    let r;
    try {
      r = buildClaimParams(kind, input);
      if (loadedRoot !== null && String(input.manifestRoot).trim().toLowerCase() !== loadedRoot) {
        throw new ClaimBuildError('manifestRoot', 'this is not the root of the manifest you loaded; load it again, or choose the claim kind again to start over');
      }
    } catch (e) {
      const known = e instanceof ClaimBuildError && fields[e.field];
      if (known) {
        setError(e.field, e.message);
        fields[e.field].input.focus();
      }
      const why = known ? 'fix the marked field.' : (e && e.message ? e.message : 'unexpected error') + '.';
      status.textContent = `Not built: ${why} The Claim params field below was not changed.`;
      showResult();
      return;
    }
    filled = r.claimParams;
    onBuilt(filled, kind);
    status.textContent = `Built: ${(r.claimParams.length - 2) / 2} bytes of claimParams were filled in below. Compare the decoded claim with what you mean.`;
    showResult(
      el('dl', { class: 'summary' }, r.rows.map(([k, v]) => row(k, v))),
      note('amber', `The Verifier address field below must point to the ${CLAIM_FORMS[kind].verifier} contract: `
        + 'another verifier may accept the same bytes as a different claim.'),
      r.signing ? note('red', `Never sign this digest with the key: ${r.signing.digest}. ${r.signing.note}`) : null,
      generated.has(filled) ? null : r.warnings.map((w) => note('amber', w)));
  };

  kindSelect.value = 'canary';
  kindSelect.addEventListener('change', showKind);
  showKind();
  return el('section', { class: 'claimant-section', 'aria-labelledby': 'cb-title' },
    el('h4', { id: 'cb-title', text: 'Build the claim parameters' }),
    el('p', { class: 'muted', text: 'Encodes what you claim for one of the known verifiers and fills the Claim params field below. Everything happens in this page; nothing is sent anywhere. Skip this if you already have the encoded bytes.' }),
    el('form', { on: { submit: (e) => { e.preventDefault(); build(); }, input: () => { if (filled !== null) stale(); } } },
      el('div', { class: 'field' }, el('label', { for: 'cb-kind', text: 'Claim kind' }), kindSelect),
      caveat,
      fieldsBox,
      el('div', { class: 'actions' }, el('button', { type: 'submit', text: 'Build' })),
    ),
    status,
    result,
  );
}
