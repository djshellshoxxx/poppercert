// claim-builder-view.test.js - the claim builder panel (views-claim-builder.js) and its hook in the claimant form, under a fake DOM:
// Build fills c-claim, errors are tied to their field, nothing reaches the network, and a generated secret never enters the document.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderClaimant } from '../js/views.js';
import { CLAIM_FORMS, renderClaimBuilder } from '../js/views-claim-builder.js';
import { buildClaimParams, parseCanaryBackup } from '../js/claim-build.js';
import { claimCaveat } from '../js/claims.js';
import { keccak256Hex } from '../js/keccak.js';
import { manifestRoot, MANIFEST_SCHEMA } from '../js/release-manifest.js';
import { CLAIM_KINDS, parseTiers } from '../js/tiers.js';
import { withFakeDom, textOf, findAll, fire, walk } from './helpers/fake-dom.js';

const KEY = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const h = (b) => '0x' + b.repeat(32);
const MANIFEST = { schema: MANIFEST_SCHEMA, hashAlgorithm: 'sha256', entries: [{ name: 'app', version: '1', hash: h('a1') }, { name: 'app', version: '2', hash: h('b2') }] };
const VALUES = {
  canary: { canaryHash: h('ab') },
  keyCompromise: { key: KEY, tag: h('7a') },
  signedRelease: { releaseKey: KEY, manifestRoot: h('cc') },
  onChainInvariant: { target: KEY, targetCodehash: h('cd'), callData: '0x01e1d114', op: '3', bound: '1000' },
  registrySolvency: { registry: KEY, vault: '0x' + '00'.repeat(20) },
};

/** Render the claimant page with a network that throws, and helpers to drive the panel. */
function withPanel(fn) {
  return withFakeDom(async () => {
    const savedFetch = globalThis.fetch;
    globalThis.fetch = () => assert.fail('the claim builder must not use the network');
    try {
      const root = renderClaimant({ info: {}, settings: { registry: KEY } });
      const id = (x) => findAll(root, (n) => n.attrs.id === x)[0];
      await fn({
        root,
        id,
        claim: () => id('c-claim').value,
        status: () => textOf(id('cb-status')),
        button: (label) => findAll(root, (n) => n.tag === 'button' && n.text === label)[0],
        choose: (kind) => { id('cb-kind').value = kind; fire(id('cb-kind'), 'change'); },
        fill: (values) => { for (const [k, v] of Object.entries(values)) id('cb-' + k).value = v; },
        build: () => fire(findAll(root, (n) => n.tag === 'form' && findAll(n, (x) => x === id('cb-kind')).length > 0)[0], 'submit'),
        generateCommands: () => fire(findAll(root, (n) => n.tag === 'form' && findAll(n, (x) => x === id('c-claim')).length > 0)[0], 'submit'),
      });
    } finally {
      globalThis.fetch = savedFetch;
    }
  });
}

test('every kind: its caveat is shown, Build fills c-claim with the encoding, and the decoded claim is listed', () => withPanel((p) => {
  assert.deepEqual(Object.keys(CLAIM_FORMS), [...CLAIM_KINDS]);
  for (const kind of CLAIM_KINDS) {
    p.choose(kind);
    assert.equal(textOf(p.id('cb-caveat')), claimCaveat(kind).replace(/\s+/g, ' ').trim());
    p.fill(VALUES[kind]);
    p.build();
    const expected = buildClaimParams(kind, VALUES[kind]);
    assert.equal(p.claim(), expected.claimParams, kind);
    assert.match(p.status(), /^Built: \d+ bytes/);
    for (const [k] of expected.rows) assert.ok(textOf(p.id('cb-result')).includes(k), `${kind}: ${k}`);
  }
}));

test('accessibility: one label per control, status and error regions, no form inside a form', () => withPanel((p) => {
  for (const kind of CLAIM_KINDS) {
    p.choose(kind);
    const box = p.id('cb-kind');
    const controls = [box, ...findAll(p.id('cb-fields'), (n) => ['input', 'select'].includes(n.tag))];
    for (const c of controls) assert.equal(findAll(p.root, (n) => n.tag === 'label' && n.attrs.for === c.attrs.id).length, 1, c.attrs.id);
    for (const c of controls.slice(1)) for (const ref of c.attrs['aria-describedby'].split(' ')) assert.ok(p.id(ref), ref);
  }
  assert.equal(p.id('cb-status').attrs.role, 'status');
  // the caveat changes with the kind, away from the focus: it is announced by itself, and the status line does not repeat it
  const caveat = p.id('cb-caveat');
  assert.deepEqual([caveat.attrs.role, caveat.attrs['aria-live']], ['status', 'polite']);
  for (const kind of CLAIM_KINDS) {
    p.choose(kind);
    assert.equal(p.id('cb-caveat'), caveat, 'the same element: a live region that is replaced is not announced');
    assert.equal(textOf(caveat), claimCaveat(kind).replace(/\s+/g, ' ').trim());
    assert.equal(p.status(), '');
  }
  for (const f of findAll(p.root, (n) => n.tag === 'form')) assert.equal(findAll(f, (n) => n.tag === 'form').length, 1);
  const ids = [...walk(p.root)].map((n) => n.attrs && n.attrs.id).filter(Boolean);
  assert.equal(new Set(ids).size, ids.length, 'ids are unique on the page');
}));

test('a refused input marks its own field and leaves c-claim alone; a later edit says that c-claim is stale', () => withPanel((p) => {
  p.choose('keyCompromise');
  p.fill(VALUES.keyCompromise);
  p.build();
  const before = p.claim();
  p.fill({ tag: '0x12' });
  p.build();
  assert.equal(p.id('cb-tag').attrs['aria-invalid'], 'true');
  assert.match(textOf(p.id('cb-tag-error')), /32 bytes of hex/);
  assert.equal(p.id('cb-key').attrs['aria-invalid'], 'false');
  assert.match(p.status(), /Not built.*was not changed/);
  assert.equal(p.claim(), before);
  p.choose('canary');
  assert.match(textOf(p.id('cb-result')), /still holds the earlier claim/);
}));

test('Build removes the createBond commands of the earlier claim, so they cannot be copied for the wrong bond', () => withPanel((p) => {
  const out = () => textOf(p.id('c-out'));
  p.choose('canary');
  p.fill(VALUES.canary);
  p.build();
  assert.equal(out(), '', 'nothing was generated yet, so nothing is announced');
  for (const [k, v] of Object.entries({ vault: KEY, verifier: KEY, spec: h('11'), deposit: '10000000000000000', assets: '1000' })) p.id('c-' + k).value = v;
  p.generateCommands();
  const old = p.claim();
  assert.ok(out().includes(old.slice(2)), 'the commands carry the first claim');
  p.fill({ canaryHash: 'nonsense' });
  p.build();
  assert.ok(out().includes(old.slice(2)), 'a refused Build changes nothing below');
  p.choose('keyCompromise');
  assert.ok(!out().includes(old.slice(2)), 'another kind of claim: they are no longer what the panel shows');
  assert.match(out(), /commands were removed: you changed the claim fields/);
  p.generateCommands();
  assert.ok(out().includes(old.slice(2)), 'c-claim still holds the earlier claim, and they can be generated for it on purpose');
  p.fill(VALUES.keyCompromise);
  p.build();
  assert.ok(!out().includes(old.slice(2)), 'commands for the earlier claim are still on screen');
  assert.equal(findAll(p.id('c-out'), (n) => n.tag === 'button').length, 0);
  assert.match(out(), /generate the commands again/i);
  p.generateCommands();
  assert.ok(out().includes(p.claim().slice(2)));
}));

test('every kind: Build names the verifier contract that the claim is for', () => withPanel((p) => {
  const names = Object.fromEntries(parseTiers(JSON.parse(readFileSync(new URL('../tiers.json', import.meta.url), 'utf8'))).verifiers.map((v) => [v.claimKind, v.name]));
  for (const kind of CLAIM_KINDS) {
    p.choose(kind);
    p.fill(VALUES[kind]);
    p.build();
    assert.ok(names[kind], kind);
    assert.ok(textOf(p.id('cb-result')).includes(`Verifier address field below must point to the ${names[kind]} contract`), kind);
  }
}));

test('a generated secret that is discarded without a backup: the page keeps saying so while its hash is the claim below', () => withPanel((p) => {
  const result = () => textOf(p.id('cb-result'));
  const LOST = /discarded without a backup/;
  const generate = () => { p.choose('canary'); fire(p.button('Generate a secret locally'), 'click'); return p.id('cb-canaryHash').value; };
  const first = generate();
  p.choose('keyCompromise');
  assert.doesNotMatch(result(), LOST, 'a hash that was never handed over needs no warning');

  const hash = generate();
  p.build();
  p.fill({ canaryHash: h('ab') });
  fire(findAll(p.root, (n) => n.tag === 'form' && findAll(n, (x) => x === p.id('cb-kind')).length > 0)[0], 'input');
  assert.match(result(), /not downloaded the secret backup/, 'an edit does not hide it while the download is still offered');
  p.choose('keyCompromise');
  assert.equal(p.claim(), hash);
  assert.match(result(), LOST);
  assert.match(p.status(), /discarded/, 'it is announced');
  p.build(); // empty fields: refused, the claim below is unchanged
  assert.match(result(), LOST);
  p.choose('canary');
  p.fill({ canaryHash: hash });
  p.build();
  assert.match(result(), LOST, 'pasting the hash back does not bring the secret back');
  p.fill(VALUES.canary);
  p.build();
  assert.doesNotMatch(result(), LOST, 'another claim replaced it');

  const second = generate();
  p.build();
  generate();
  assert.equal(p.claim(), second);
  assert.match(result(), LOST, 'a second Generate discards the first secret');
  assert.match(p.status(), /generated.*earlier one was discarded/);
  p.build();
  assert.doesNotMatch(result(), LOST);
  fire(p.button('Download secret backup (JSON)'), 'click');
  p.choose('registrySolvency');
  assert.doesNotMatch(result(), /backup/, 'a downloaded secret is not lost');
  assert.notEqual(first, hash);
}));

test('the claimant page withdraws its commands as soon as the claim they carry is not the one in the panel any more', () => withPanel((p) => {
  const out = () => textOf(p.id('c-out'));
  const builderForm = () => findAll(p.root, (n) => n.tag === 'form' && findAll(n, (x) => x === p.id('cb-kind')).length > 0)[0];
  const secret = () => { fire(p.button('Generate a secret locally'), 'click'); return p.id('cb-canaryHash').value; };
  for (const [k, v] of Object.entries({ vault: KEY, verifier: KEY, spec: h('11'), deposit: '10000000000000000', assets: '1000' })) p.id('c-' + k).value = v;
  /** Build what the panel shows and print the commands for it. */
  const print = () => {
    p.build();
    p.generateCommands();
    assert.ok(out().includes(p.claim().slice(2)), 'the commands carry the claim');
    return p.claim();
  };
  const gone = (claim, why) => {
    assert.ok(!out().includes(claim.slice(2)), 'the commands for the earlier claim are still on screen');
    assert.equal(findAll(p.id('c-out'), (n) => n.tag === 'pre' || n.tag === 'button').length, 0);
    assert.match(out(), why);
  };
  const LOST = /secret behind their claim was discarded without a backup.*Build another claim/;
  const EDITED = /you changed the claim fields after the last Build/;

  p.choose('canary');
  secret();
  let claim = print();
  secret();
  gone(claim, LOST); // a second secret replaced the first one, which was never downloaded
  claim = print();
  p.choose('keyCompromise');
  gone(claim, LOST); // the kind changed: the secret went with it
  p.choose('canary');
  secret();
  claim = print();
  fire(p.button('Download secret backup (JSON)'), 'click');
  assert.ok(out().includes(claim.slice(2)), 'a download changes nothing');
  secret();
  gone(claim, EDITED); // the first secret is safe in a file, but it is not the claim in the panel
  p.fill(VALUES.canary);
  claim = print();
  fire(builderForm(), 'input');
  gone(claim, EDITED);

  // commands for a claim that was typed in below, past the panel, stay
  p.id('c-claim').value = '0x1234';
  p.generateCommands();
  secret();
  assert.match(out(), /createBond.*1234/);
}));

test('the claim builder works without onStale, and calls it for nothing but a claim that was handed over', () => withFakeDom(async () => {
  const run = (callbacks) => {
    const panel = renderClaimBuilder(callbacks);
    const id = (x) => findAll(panel, (n) => n.attrs.id === x)[0];
    const kind = (k) => { id('cb-kind').value = k; fire(id('cb-kind'), 'change'); };
    kind('canary');
    id('cb-canaryHash').value = h('ab');
    kind('canary');
    id('cb-canaryHash').value = h('ab');
    fire(findAll(panel, (n) => n.tag === 'form')[0], 'submit');
    kind('keyCompromise');
  };
  const [built, stale] = [[], []];
  run({ onBuilt: (c) => built.push(c) });
  run({ onBuilt: (c) => built.push(c), onStale: (s) => stale.push(s) });
  assert.deepEqual(built, [h('ab'), h('ab')]);
  assert.deepEqual(stale, [{ claimParams: h('ab'), secretLost: false }]);
}));

test('a generated canary secret: only its hash enters the page, the warning is shown, and the backup restores the secret', async () => {
  const blobs = [];
  const saved = URL.createObjectURL;
  URL.createObjectURL = (b) => { blobs.push(b); return 'blob:x'; };
  try {
    await withPanel(async (p) => {
      p.choose('canary');
      fire(p.button('Generate a secret locally'), 'click');
      const hash = p.id('cb-canaryHash').value;
      assert.match(hash, /^0x[0-9a-f]{64}$/);
      assert.match(textOf(p.id('cb-fields')), /whoever learns the secret can take the whole bond/);
      p.build();
      assert.equal(p.claim(), hash);
      assert.match(textOf(p.id('cb-result')), /not downloaded the secret backup/);
      fire(p.button('Download secret backup (JSON)'), 'click');
      assert.doesNotMatch(textOf(p.id('cb-result')), /not downloaded/, 'the notice goes away with the download itself');
      p.build();
      assert.doesNotMatch(textOf(p.id('cb-result')), /not downloaded|Only the hash is checked/);
      const secret = parseCanaryBackup(await blobs[0].text());
      assert.equal(secret.length, 32);
      assert.equal(keccak256Hex(secret), hash);
      const hex = Buffer.from(secret).toString('hex');
      for (const n of walk(p.root)) assert.ok(!JSON.stringify([n.attrs, n.text, n.data, n._value]).includes(hex), 'the secret is in the document');
    });
  } finally {
    URL.createObjectURL = saved;
  }
});

test('manifest file: read locally, fills the root; a bad or oversized file clears it and says why; a mismatching root is refused', () => withPanel(async (p) => {
  const load = (text, size = text.length) => { p.id('cb-manifest').files = [{ size, text: async () => text }]; return fire(p.id('cb-manifest'), 'change'); };
  p.choose('signedRelease');
  await load(JSON.stringify(MANIFEST));
  assert.equal(p.id('cb-manifestRoot').value, manifestRoot(MANIFEST));
  assert.match(p.status(), /2 entries/);
  p.fill({ releaseKey: KEY });
  p.build();
  assert.equal(p.claim(), buildClaimParams('signedRelease', { releaseKey: KEY, manifestRoot: manifestRoot(MANIFEST) }).claimParams);
  p.fill({ manifestRoot: h('cc') });
  p.build();
  assert.match(textOf(p.id('cb-manifestRoot-error')), /not the root of the manifest you loaded/);
  await load(JSON.stringify({ ...MANIFEST, entries: [MANIFEST.entries[0], MANIFEST.entries[0]] }));
  assert.match(textOf(p.id('cb-manifest-error')), /listed twice/);
  assert.match(p.status(), /Manifest not loaded/, 'the success text of the earlier file must not stay');
  assert.doesNotMatch(p.status(), /root filled in/);
  assert.equal(p.id('cb-manifestRoot').value, '');
  await load('{}', 3 * 1024 * 1024);
  assert.match(textOf(p.id('cb-manifest-error')), /larger than/);
  // a slow file that finishes after a newer one must not win
  let finish;
  p.id('cb-manifest').files = [{ size: 2, text: () => new Promise((r) => { finish = r; }) }];
  const slow = fire(p.id('cb-manifest'), 'change');
  await load(JSON.stringify(MANIFEST));
  finish(JSON.stringify({ ...MANIFEST, entries: [MANIFEST.entries[0]] }));
  await slow;
  assert.equal(p.id('cb-manifestRoot').value, manifestRoot(MANIFEST));
}));
