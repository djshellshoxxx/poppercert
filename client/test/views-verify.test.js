// views-verify.test.js - the offline verification report page: the same bytes as popper-verify report, what the person
// types never comes from a file, evidence that cannot be used is never a pass, a failing report has nothing green, a
// changed input drops the verdict, labels and live regions, and nothing is ever requested. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderVerify, stopVerify, route } from '../js/views-verify.js';
import { INPUT_LIMITS } from '../js/cert-evidence.js';
import * as certReport from '../js/cert-report.js';
import { CLAIM_STATEMENT, buildCertificate, canonicalJson, certificateId, certificateSlots, encodeHeader } from '../js/certificate.js';
import { buildAnchor } from '../js/block-anchor.js';
import { buildManifest, manifestId } from '../js/cert-manifest.js';
import { bigintToBytes, bytesToHex, hexToBytes, utf8ToBytes } from '../js/bytes.js';
import { keccak256Hex } from '../js/keccak.js';
import { main } from '../../tools/popper-verify.mjs';
import { REGISTRY, VAULT, makeBond, makeChain } from './helpers/fake-chain.js';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';

const HASH = '0x' + 'ab'.repeat(32);
const word = (v) => bytesToHex(bigintToBytes(v, 32));

const chain = makeChain({ bonds: { 1: makeBond(), 2: makeBond() }, codes: { [REGISTRY]: keccak256Hex(hexToBytes('0x6001')) } });
const certOf = (bondId) => buildCertificate({
  chainId: 31337n, registry: REGISTRY, bondId, block: chain.block, registryProof: chain.getProof(REGISTRY, certificateSlots(bondId, 32).map(word)),
  verifier: makeBond().verifier, verifierProof: chain.getProof(makeBond().verifier), vault: VAULT, vaultProof: chain.getProof(VAULT),
});
const cert = certOf(1n);
const headers = [bytesToHex(encodeHeader(chain.block))];
for (let i = 1; i <= 3; i++) {
  headers.unshift(bytesToHex(encodeHeader({ ...chain.block, parentHash: keccak256Hex(hexToBytes(headers[0])), number: '0x' + (100 + i).toString(16) })));
}
const anchor = buildAnchor({ chainId: 31337n, headers });
const manifest = buildManifest([cert]);
const current = { status: 'SAME_STATE', changed: [], blockNumber: '103', blockHash: anchor.from.hash };
const now = {
  ok: true, currentState: { ...current, ageSeconds: 3 }, current, reason: 'x',
  certificate: { bondId: '1', blockNumber: '100', blockHash: chain.block.hash, certificateId: certificateId(cert) },
  endpoints: 2, warnings: [], trust: 'x', statement: 'x',
};
const TEXT = {
  certificate: canonicalJson(cert), 'registry-code': '0x6001\n', anchor: canonicalJson(anchor), current: JSON.stringify(now), manifest: canonicalJson(manifest),
};
const BY_HASH = { registry: REGISTRY, hash: chain.block.hash };
const BY_ANCHOR = { registry: REGISTRY, hash: anchor.from.hash };
const ID = manifestId(manifest);
const take = (...names) => Object.fromEntries(['certificate', ...names].map((n) => [n, TEXT[n]]));
const corpus = JSON.parse(readFileSync(new URL('./fixtures/certificates-v1.json', import.meta.url), 'utf8')).entries;

/* ------------------------------------------------------------------ driving the page */

const FILE_IDS = { certificate: 'verify-cert', 'registry-code': 'verify-code', anchor: 'verify-anchor', manifest: 'verify-manifest', current: 'verify-current' };
const byId = (page, id) => findAll(page, (n) => n.attrs.id === id)[0];
const button = (page, text) => findAll(page, (n) => n.tag === 'button' && n.text === text)[0];
const fileOf = (contents, name = 'x.json', extra = {}) => {
  const bytes = typeof contents === 'string' ? utf8ToBytes(contents) : contents;
  return { name, size: bytes.length, reads: 0, async arrayBuffer() { this.reads++; return bytes.slice().buffer; }, ...extra };
};
function choose(page, name, file) {
  const input = byId(page, FILE_IDS[name]);
  input.files = file ? [file] : [];
  return fire(input, 'change');
}
function type(page, id, value) {
  const input = byId(page, id);
  input.value = value;
  fire(input, 'input');
}
function fill(page, files, typed = {}) {
  for (const [name, contents] of Object.entries(files)) choose(page, name, typeof contents === 'string' || contents instanceof Uint8Array ? fileOf(contents) : contents);
  if (typed.registry !== undefined) type(page, 'verify-registry', typed.registry);
  if (typed.hash !== undefined) type(page, 'verify-hash', typed.hash);
  if (typed.manifestId !== undefined) type(page, 'verify-manifest-id', typed.manifestId);
  if (typed.chain !== undefined) type(page, 'verify-chain', typed.chain);
}
const submit = (page) => fire(findAll(page, (n) => n.tag === 'form')[0], 'submit');

/** Press the download button and return the file it makes, or null when there is no button. */
async function download(page) {
  const b = button(page, 'Download report JSON');
  if (!b) return null;
  const saved = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  let blob;
  URL.createObjectURL = (x) => { blob = x; return 'blob:test'; };
  URL.revokeObjectURL = () => {};
  try {
    fire(b, 'click');
  } finally {
    URL.createObjectURL = saved.create;
    URL.revokeObjectURL = saved.revoke;
  }
  return await blob.text();
}

/** What popper-verify report prints to stdout for the same contents and typed values. */
async function printed(files, typed) {
  const argv = ['report', 'certificate', '--json', '--registry', typed.registry];
  if (files.anchor === undefined) argv.push('--block-hash', typed.hash);
  else argv.push('--trusted-hash', typed.hash);
  if (typed.manifestId) argv.push('--manifest-id', typed.manifestId);
  if (typed.chain) argv.push('--chain', typed.chain);
  for (const name of Object.keys(files)) if (name !== 'certificate') argv.push('--' + name, name);
  let out = '';
  await main(argv, { writeOut: (l) => (out += l + '\n'), writeErr: () => {}, readInput: async (name) => Buffer.from(files[name]).toString('utf8') });
  return out;
}

async function reportOf(files, typed) {
  const page = renderVerify();
  fill(page, files, typed);
  await submit(page);
  const text = await download(page);
  return { page, text, report: text === null ? null : JSON.parse(text) };
}

/** No element may look like a success: no ok / green / verdict-green class anywhere. */
const green = (page) => findAll(page, (n) => /(^|[\s-])(ok|green|success)($|[\s-])/.test(n.attrs.class || ''));

/* ------------------------------------------------------------------ tests */

test('borrowed exports are still there', () => {
  for (const name of ['classifyFailure', 'FAILURE_CLASS', 'EVIDENCE_INPUTS']) assert.ok(certReport[name], name);
  assert.deepEqual(Object.keys(INPUT_LIMITS).sort(), ['anchor', 'certificate', 'current', 'manifest', 'registry-code', 'tiers']);
});

test('route object, heading, the trust wording and an empty start', async () => {
  assert.deepEqual([route.path, route.name, route.title, route.navLabel, typeof route.render, typeof route.stop], ['/verify', 'verify', 'Verify a certificate', 'Verify', 'function', 'function']);
  await withFakeDom(async () => {
    const page = route.render({}, { path: '/verify', params: {}, query: new URLSearchParams() });
    const h2 = page.children[0];
    assert.deepEqual([h2.tag, h2.attrs.id, h2.attrs.tabindex, h2.text], ['h2', 'view-title', '-1', 'Verify a certificate']);
    assert.match(textOf(page), /never whether the claim is true/);
    assert.equal(button(page, 'Download report JSON'), undefined);
    assert.equal(byId(page, 'verify-out').children.length, 0);
  });
});

test('nothing is requested and the context is never touched; a query fills no trusted value', async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = () => assert.fail('a request was made');
  const touched = [];
  const ctx = new Proxy({}, { get: (_t, k) => { touched.push(k); throw new Error('ctx touched'); } });
  const query = { registry: REGISTRY, hash: chain.block.hash, manifestId: ID, chain: '31337', expectedChainId: '31337' };
  try {
    await withFakeDom(async () => {
      for (const q of [query, new URLSearchParams(query)]) {
        const page = route.render(ctx, { path: '/verify', params: {}, query: q });
        for (const id of ['verify-registry', 'verify-hash', 'verify-manifest-id', 'verify-chain']) assert.equal(byId(page, id).value, '', id);
        fill(page, take('registry-code', 'anchor', 'current', 'manifest'), { ...BY_ANCHOR, manifestId: ID });
        await submit(page);
        assert.ok(await download(page));
      }
      route.stop();
    });
  } finally {
    globalThis.fetch = saved;
  }
  assert.deepEqual(touched, []);
  const src = readFileSync(new URL('../js/views-verify.js', import.meta.url), 'utf8');
  assert.ok(!/rpc\.js|sources\.js|registry\.js|ctx\.reader|RpcClient/.test(src));
});

test('the downloaded report is byte for byte what popper-verify report --json prints, over the certificate corpus', async () => {
  await withFakeDom(async () => {
    for (const e of corpus) {
      const files = { certificate: e.text };
      for (const typed of [{ registry: e.registry, hash: e.blockHash }, { registry: e.registry, hash: HASH }]) {
        const { page, text, report } = await reportOf(files, typed);
        assert.equal(text, await printed(files, typed), e.name);
        assert.equal(report.status, typed.hash === HASH ? 'INVALID' : 'PROVEN', e.name);
        assert.deepEqual(green(page), [], e.name);
      }
    }
  });
});

test('the same bytes with every kind of evidence, and the four parts are on the page', async () => {
  await withFakeDom(async () => {
    const cases = [
      [take('current', 'manifest'), { ...BY_HASH, manifestId: ID }],
      [take('anchor', 'current', 'manifest'), { ...BY_ANCHOR, manifestId: ID }],
      [take('registry-code'), BY_HASH],
      [take('manifest'), { ...BY_HASH, manifestId: HASH }],
      [take('current', 'manifest', 'registry-code'), { ...BY_HASH, hash: HASH, manifestId: ID }],
    ];
    for (const [i, [files, typed]] of cases.entries()) {
      const { page, text, report } = await reportOf(files, typed);
      assert.equal(text, await printed(files, typed), `case ${i}`);
      const shown = textOf(byId(page, 'verify-out'));
      for (const part of ['1. Certificate authenticity', '2. Historical bond state', '3. Current bond state', '4. Truth of the claim']) assert.ok(shown.includes(part), `case ${i}: ${part}`);
      assert.ok(shown.includes('Not established by this certificate.'), `case ${i}`);
      assert.ok(shown.includes(CLAIM_STATEMENT), `case ${i}`);
      if (report.failure) assert.ok(shown.includes(report.failure.class) && shown.includes(report.failure.code), `case ${i}`);
    }
    const good = await reportOf(take(), BY_HASH);
    assert.match(textOf(good.page), /PROVEN: CHAIN STATE at block 100/);
    assert.match(textOf(good.page), /Not checked\. The bond may have been challenged, falsified or withdrawn/);
    assert.deepEqual(green(good.page), []);
  });
});

test('pasting gives the same report as the file; paste and file replace each other', async () => {
  await withFakeDom(async () => {
    const page = renderVerify();
    choose(page, 'certificate', fileOf('{}'));
    byId(page, 'verify-cert').value = 'C:\\fakepath\\x.json'; // as a browser sets it
    type(page, 'verify-paste', TEXT.certificate);
    assert.equal(byId(page, 'verify-cert').value, '');
    byId(page, 'verify-cert').files = [];
    type(page, 'verify-registry', REGISTRY);
    type(page, 'verify-hash', chain.block.hash);
    await submit(page);
    assert.equal(await download(page), await printed(take(), BY_HASH));
    choose(page, 'certificate', fileOf(TEXT.certificate));
    assert.equal(byId(page, 'verify-paste').value, '');
  });
});

test('evidence that cannot be used is an evidence error with its class, never a pass', async () => {
  await withFakeDom(async () => {
    const names = ['registry-code', 'anchor', 'current', 'manifest'];
    const bad = [
      ['empty', () => ''],
      ['broken JSON', () => '{'],
      ['wrong shape', () => 'null'],
      ['too large', (name) => fileOf('x', 'x.json', { size: INPUT_LIMITS[name] + 1 })],
      ['unreadable', () => fileOf('x', 'x.json', { arrayBuffer: async () => { throw Object.assign(new Error('secretpath'), { name: 'NotReadableError' }); } })],
    ];
    for (const name of names) {
      for (const [what, make] of bad) {
        const made = make(name);
        const typed = { ...(name === 'anchor' ? BY_ANCHOR : BY_HASH), ...(name === 'manifest' ? { manifestId: ID } : {}) };
        const { page, report } = await reportOf({ ...take(), [name]: made }, typed);
        const where = `${name}: ${what}`;
        assert.equal(report.ok, false, where);
        assert.equal(report.status, 'INVALID', where);
        const problem = report.evidenceProblems.find((p) => p.input === name);
        assert.equal(certReport.classifyFailure(problem.code), 'EVIDENCE_INVALID', where);
        assert.match(textOf(page), /EVIDENCE_INVALID/, where);
        assert.ok(!textOf(page).includes('PROVEN: CHAIN STATE'), where);
        assert.ok(!textOf(page).includes('secretpath'), where);
        assert.deepEqual(green(page), [], where);
        if (what === 'unreadable') assert.match(problem.message, /cannot be read \(NotReadableError\)/, where);
        if (what === 'too large') assert.equal(made.reads, 0, where);
      }
    }
  });
});

test('a certificate that fails shows no proven state and nothing green', async () => {
  await withFakeDom(async () => {
    for (const [what, files, typed] of [
      ['garbage', { certificate: 'secretvalue' }, BY_HASH],
      ['too large', { certificate: fileOf('x', 'x.json', { size: INPUT_LIMITS.certificate + 1 }) }, BY_HASH],
      ['another block', take('current'), { ...BY_HASH, hash: HASH }],
      ['another registry', take(), { ...BY_HASH, registry: VAULT }],
    ]) {
      const { page, report } = await reportOf(files, typed);
      assert.equal(report.ok, false, what);
      const shown = textOf(byId(page, 'verify-out'));
      assert.ok(shown.includes('INVALID') && shown.includes(report.failure.class), what);
      assert.ok(!/PROVEN: CHAIN STATE|is proven against/.test(shown), what);
      assert.ok(!shown.includes('secretvalue'), what);
      assert.deepEqual(green(page), [], what);
      assert.ok(findAll(page, (n) => n.attrs.role === 'alert').length >= 1, what);
    }
  });
});

test('the trusted values come from the person only; a file is never used to fill them', async () => {
  await withFakeDom(async () => {
    const page = renderVerify();
    fill(page, take('anchor', 'manifest'));
    await submit(page);
    for (const id of ['verify-registry', 'verify-hash', 'verify-manifest-id', 'verify-chain']) assert.equal(byId(page, id).value, '', id);
    // an anchor and a manifest without the typed value that goes with them make no report at all
    assert.equal(button(page, 'Download report JSON'), undefined);
    assert.match(textOf(page), /hash you trust/);
    type(page, 'verify-hash', anchor.from.hash);
    await submit(page);
    assert.equal(button(page, 'Download report JSON'), undefined);
    assert.match(textOf(page), /manifest id/);
    // with nothing typed the file proves nothing, and its own hash and registry are not shown to be copied back
    const bare = await reportOf(take(), {});
    assert.deepEqual([bare.report.ok, bare.report.status], [false, 'UNANCHORED']);
    const shown = textOf(byId(bare.page, 'verify-out'));
    assert.match(shown, /NOT PROVEN/);
    assert.match(shown, /as the file claims/);
    assert.ok(!shown.includes(chain.block.hash) && !shown.toLowerCase().includes(REGISTRY));
  });
});

test('a certificate file that cannot be read is NOT CHECKED, never called invalid', async () => {
  await withFakeDom(async () => {
    const file = fileOf('x', 'x.json', { arrayBuffer: async () => { throw Object.assign(new Error('secretpath'), { name: 'NotReadableError' }); } });
    const { page, report } = await reportOf({ certificate: file }, BY_HASH);
    assert.deepEqual([report.ok, report.failure.class, report.failure.code], [false, 'TOOL_ERROR', 'FILE']);
    const shown = textOf(byId(page, 'verify-out'));
    assert.match(shown, /^NOT CHECKED/);
    assert.ok(!/INVALID|PROVEN|secretpath/.test(shown));
    assert.deepEqual(green(page), []);
  });
});

test('a manifest with another id does not show its own id, which could be typed back as the expected one', async () => {
  await withFakeDom(async () => {
    const { page, report } = await reportOf(take('manifest'), { ...BY_HASH, manifestId: HASH });
    assert.deepEqual([report.manifest.status, report.manifest.manifestId], ['NOT_AUTHENTIC', ID]);
    const shown = textOf(byId(page, 'verify-out'));
    assert.match(shown, /NOT_AUTHENTIC \[MANIFEST_ID\], the file does not have the manifest id you typed\./);
    assert.ok(!shown.includes(ID));
    // the id that was typed and holds is shown
    const listed = await reportOf(take('manifest'), { ...BY_HASH, manifestId: ID });
    assert.ok(textOf(byId(listed.page, 'verify-out')).includes(`LISTED, manifest id ${ID}`));
  });
});

test('every coloured banner of a report is announced', async () => {
  await withFakeDom(async () => {
    for (const [what, files, typed, count] of [
      ['nothing typed', take(), {}, 1],
      ['no registry', take(), { hash: chain.block.hash }, 1],
      ['invalid', take(), { ...BY_HASH, hash: HASH }, 1],
      ['bad evidence', { ...take(), anchor: '{' }, BY_ANCHOR, 2],
    ]) {
      const { page } = await reportOf(files, typed);
      const banners = findAll(byId(page, 'verify-out'), (n) => /\bbanner-(red|amber)\b/.test(n.attrs.class || ''));
      assert.equal(banners.length, count, what);
      for (const b of banners) assert.ok(b.attrs.role, `${what}: ${textOf(b)}`);
    }
  });
});

test('badly formed typed values, half pairs and a missing certificate make no report and are not echoed', async () => {
  await withFakeDom(async () => {
    for (const [files, typed, want] of [
      [{}, BY_HASH, /certificate file or paste/],
      [take(), { ...BY_HASH, registry: 'secretvalue' }, /registry address/i],
      [take(), { ...BY_HASH, hash: 'secretvalue' }, /block hash/i],
      [take('manifest'), { ...BY_HASH, manifestId: 'secretvalue' }, /manifest id/i],
      [take(), { ...BY_HASH, manifestId: ID }, /manifest file/i],
    ]) {
      const { page, report } = await reportOf(files, typed);
      assert.equal(report, null);
      const alert = findAll(page, (n) => n.attrs.id === 'verify-error')[0];
      assert.match(textOf(alert), want);
      assert.ok(!textOf(page).includes('secretvalue'));
    }
  });
});

test('any changed input removes the verdict, and so does stop', async () => {
  await withFakeDom(async () => {
    const page = renderVerify();
    fill(page, take(), BY_HASH);
    const changes = [
      ...Object.keys(FILE_IDS).map((name) => () => choose(page, name, fileOf(TEXT[name]))),
      () => type(page, 'verify-paste', 'x'),
      () => type(page, 'verify-registry', REGISTRY),
      () => type(page, 'verify-hash', chain.block.hash),
      () => type(page, 'verify-manifest-id', ''),
      () => type(page, 'verify-chain', '31337'),
    ];
    for (const [i, change] of changes.entries()) {
      for (const name of Object.keys(FILE_IDS)) choose(page, name, name === 'certificate' ? fileOf(TEXT.certificate) : null);
      type(page, 'verify-manifest-id', '');
      type(page, 'verify-chain', '');
      type(page, 'verify-hash', chain.block.hash);
      await submit(page);
      assert.ok(button(page, 'Download report JSON'), `case ${i}: a verdict first`);
      change();
      assert.equal(byId(page, 'verify-out').children.length, 0, `case ${i}`);
      assert.equal(textOf(byId(page, 'verify-live')), '', `case ${i}`);
    }
  });
});

test('a check still reading files is dropped by an input change or by stop', async () => {
  await withFakeDom(async () => {
    for (const interrupt of [(page) => type(page, 'verify-hash', HASH), () => stopVerify()]) {
      const page = renderVerify();
      let release;
      const slow = fileOf(TEXT.certificate, 'slow.json', { arrayBuffer: () => new Promise((r) => (release = r)) });
      fill(page, { certificate: slow }, BY_HASH);
      const done = submit(page);
      interrupt(page);
      release(utf8ToBytes(TEXT.certificate).buffer);
      await done;
      assert.equal(byId(page, 'verify-out').children.length, 0);
      assert.equal(textOf(byId(page, 'verify-live')), '');
    }
  });
});

test('every input has a label, every button a type, status and errors are announced', async () => {
  await withFakeDom(async () => {
    const { page } = await reportOf(take(), BY_HASH);
    const labelled = new Set(findAll(page, (n) => n.tag === 'label').map((n) => n.attrs.for));
    const controls = findAll(page, (n) => n.tag === 'input' || n.tag === 'textarea' || n.tag === 'select');
    assert.equal(controls.length, 10);
    for (const c of controls) assert.ok(c.attrs.id && labelled.has(c.attrs.id), c.attrs.id);
    const buttons = findAll(page, (n) => n.tag === 'button');
    assert.equal(buttons.length, 2);
    for (const b of buttons) assert.ok((b.attrs.type === 'button' || b.attrs.type === 'submit') && b.text, b.text);
    assert.deepEqual([byId(page, 'verify-live').attrs.role, byId(page, 'verify-live').attrs['aria-live']], ['status', 'polite']);
    assert.equal(byId(page, 'verify-error').attrs.role, 'alert');
    assert.match(textOf(byId(page, 'verify-live')), /Report ready/);
  });
});

test('words the project never uses about itself are not on the page', async () => {
  await withFakeDom(async () => {
    const { page } = await reportOf(take('registry-code'), BY_HASH);
    assert.ok(!/\b(is audited|risk-free|production-ready)\b/i.test(textOf(page)));
    assert.match(textOf(page), /In no audit wave/);
  });
});

test('expected chain id: typed and equal shows the match, and the report is the one the command line prints', async () => {
  await withFakeDom(async () => {
    for (const typedChain of ['31337', ' 0x7a69 ']) {
      const typed = { ...BY_HASH, chain: typedChain };
      const { page, text, report } = await reportOf(take(), typed);
      assert.deepEqual([report.ok, report.chainBinding.status, report.chainBinding.chainId], [true, 'MATCHED', '31337'], typedChain);
      assert.equal(text, await printed(take(), { ...typed, chain: typedChain.trim() }), typedChain);
      const shown = textOf(byId(page, 'verify-out'));
      assert.ok(shown.includes('31337 (the id you typed; the file declares it, no certificate can prove it)'), shown);
      assert.ok(!shown.includes('declared by the file only') && !shown.includes('only declared by the file'));
    }
    // with every kind of evidence too, where the manifest check gets the expected id as well
    const all = take('registry-code', 'anchor', 'current', 'manifest');
    for (const typedChain of ['31337', '1']) {
      const typed = { ...BY_ANCHOR, manifestId: ID, chain: typedChain };
      assert.equal((await reportOf(all, typed)).text, await printed(all, typed), typedChain);
    }
    // without a registry or a hash the comparison is still made and shown, and nothing becomes proven by it
    const bare = await reportOf(take(), { chain: '31337' });
    assert.deepEqual([bare.report.ok, bare.report.status, bare.report.chainBinding.status], [false, 'UNANCHORED', 'MATCHED']);
    assert.match(textOf(bare.page), /NOT PROVEN/);
  });
});

test('expected chain id: another id fails the report with the chain failure class', async () => {
  await withFakeDom(async () => {
    const { page, report, text } = await reportOf(take(), { ...BY_HASH, chain: '1' });
    assert.deepEqual([report.ok, report.failure.code, report.failure.class], [false, 'CHAIN', certReport.classifyFailure('CHAIN')]);
    assert.equal(text, await printed(take(), { ...BY_HASH, chain: '1' }));
    const shown = textOf(byId(page, 'verify-out'));
    assert.ok(shown.includes('INVALID') && shown.includes(`Failure class ${report.failure.class}, code CHAIN`), shown);
    assert.ok(!/PROVEN: CHAIN STATE|is proven against/.test(shown));
    assert.deepEqual(green(page), []);
  });
});

test('expected chain id: left empty nothing changes, and no file or address fills it', async () => {
  await withFakeDom(async () => {
    const without = await reportOf(take(), BY_HASH);
    const blank = await reportOf(take(), { ...BY_HASH, chain: '   ' });
    assert.equal(blank.text, without.text);
    assert.equal(blank.text, await printed(take(), BY_HASH));
    assert.deepEqual([blank.report.ok, blank.report.chainBinding.status], [true, 'DECLARED']);
    assert.match(textOf(blank.page), /31337 \(declared by the file only\)/);
    const saved = globalThis.location;
    globalThis.location = { hash: '#/verify?chain=1', search: '?chain=1' };
    try {
      const page = renderVerify();
      fill(page, take('registry-code', 'anchor', 'current', 'manifest'), { ...BY_ANCHOR, manifestId: ID });
      await submit(page);
      assert.equal(byId(page, 'verify-chain').value, '');
    } finally {
      globalThis.location = saved;
    }
  });
});

test('expected chain id: anything that is not a positive chain id is refused with a fixed text and never echoed', async () => {
  await withFakeDom(async () => {
    const texts = new Set();
    for (const bad of ['secretvalue', '-31337', '0', '0x0', '3.14', '1e5', '31337 1', '9'.repeat(400), '18446744073709551616', '<img src=x>']) {
      const { page, report } = await reportOf(take(), { ...BY_HASH, chain: bad });
      assert.equal(report, null, bad.slice(0, 20));
      assert.equal(byId(page, 'verify-out').children.length, 0);
      const alert = textOf(findAll(page, (n) => n.attrs.id === 'verify-error')[0]);
      texts.add(alert);
      if (bad.length > 3) assert.ok(!textOf(page).includes(bad), 'echoed');
    }
    assert.deepEqual([...texts], ['Expected chain id: a positive whole number below 2^64 (decimal or 0x hex).']);
  });
});
