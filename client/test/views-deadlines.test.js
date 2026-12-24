// views-deadlines.test.js - the deadlines page: table, commit lookup, download, unread and disagreement states.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderDeadlines, stopDeadlinesViews } from '../js/views-deadlines.js';
import { RegistryReader, hashCode } from '../js/registry.js';
import { Sources } from '../js/sources.js';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';
import { fakeNode, REG } from './helpers/fake-node.js';

const HUNTER = '0x' + '12'.repeat(20);
const HASH = '0x' + '77'.repeat(32);
const NOW = 100 + 86400 * 3;
const COMMIT = { bondId: 1n, deposit: 10n ** 16n, committedAt: BigInt(NOW - 700) };
const GOOD = { bondOverrides: { verifierCodehash: hashCode('0x60016000').hash }, commits: { [HASH]: COMMIT } };

async function setup(...nodes) {
  const reader = new Sources((nodes.length ? nodes : [GOOD, GOOD]).map((o, i) => new RegistryReader(fakeNode({ url: `https://rpc-${i}.example`, ...o }), REG)));
  const info = await reader.connect();
  let disagreements = 0;
  return { ctx: { reader, info, settings: { chainId: 31337n, registry: REG }, onDisagreement: () => { disagreements++; } }, disagreements: () => disagreements };
}

const byId = (n, id) => findAll(n, (x) => x.attrs.id === id)[0];
const forms = (n) => findAll(n, (x) => x.tag === 'form');
const download = (n) => findAll(n, (x) => x.tag === 'button' && x.text === 'Download JSON')[0];
const render = (ctx, opts) => renderDeadlines(ctx, { autoLoad: false, ...opts });
async function commitLookup(page, hunter = HUNTER, hash = HASH) {
  byId(page, 'dl-hunter').value = hunter;
  byId(page, 'dl-hash').value = hash;
  await fire(forms(page)[1], 'submit');
}

/** Run a click on the download button and return the JSON it would have saved. */
async function captureDownload(button) {
  const saved = [globalThis.URL.createObjectURL, globalThis.URL.revokeObjectURL];
  let blob = null;
  globalThis.URL.createObjectURL = (b) => { blob = b; return 'blob:x'; };
  globalThis.URL.revokeObjectURL = () => {};
  try {
    fire(button, 'click');
  } finally {
    [globalThis.URL.createObjectURL, globalThis.URL.revokeObjectURL] = saved;
  }
  return JSON.parse(await blob.text());
}

test('title, labels and real buttons; no download before there are rows', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup();
    const page = render(ctx, { bondId: '<bad>' });
    assert.equal(page.children[0].attrs.id, 'view-title');
    assert.equal(page.children[0].attrs.tabindex, '-1');
    assert.equal(byId(page, 'dl-bonds').value, '');
    const labels = findAll(page, (x) => x.tag === 'label').map((l) => l.attrs.for);
    for (const c of findAll(page, (x) => x.tag === 'input')) assert.ok(labels.includes(c.attrs.id), c.attrs.id);
    for (const b of findAll(page, (x) => x.tag === 'button')) assert.equal(b.attrs.type, 'submit');
    assert.equal(download(page), undefined);
    assert.match(textOf(page), /not your clock/);
  });
});

test('bond deadlines are tabled and downloadable; the commit rows join them', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup();
    const page = render(ctx);
    await fire(forms(page)[0], 'submit');
    assert.match(textOf(page), /Showing bonds 1 to 1 of 1/);
    assert.match(textOf(page), /Skim window full .* UTC in /);
    await commitLookup(page);
    assert.match(textOf(page), /REVEALABLE/);
    assert.match(textOf(page), /Commit matures/);
    const doc = await captureDownload(download(page));
    assert.deepEqual(doc.deadlines.map((d) => d.key), ['skim-window', 'matures-at', 'reveal-deadline']);
    assert.equal(doc.crossChecked, true);
    assert.equal(doc.deadlines[1].unix, String(NOW - 100));
  });
});

test('the page loads on its own unless told not to', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup();
    const page = renderDeadlines(ctx, { bondId: '1' });
    for (let i = 0; i < 200 && !download(page); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(download(page));
  });
});

test('bad input and unknown commits are rendered, not thrown', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup();
    const page = render(ctx);
    byId(page, 'dl-bonds').value = '1, x';
    await fire(forms(page)[0], 'submit');
    assert.match(textOf(page), /positive whole numbers/);
    byId(page, 'dl-bonds').value = Array.from({ length: 21 }, (_, i) => i + 1).join(',');
    await fire(forms(page)[0], 'submit');
    assert.equal(download(page), undefined);
    await commitLookup(page, 'nope');
    assert.match(textOf(page), /Hunter address/);
    await commitLookup(page, HUNTER, '0x' + '00'.repeat(32));
    assert.match(textOf(page), /No active on-chain commit/);
    assert.equal(download(page), undefined);
  });
});

test('when the bond cannot be read the status is not claimed, only the record times', async () => {
  await withFakeDom(async () => {
    const node = { ...GOOD, failCalls: [] };
    const { ctx } = await setup(node);
    node.failCalls.push('getBond');
    const page = render(ctx);
    await commitLookup(page);
    assert.match(textOf(page), /Status not checked/);
    assert.match(textOf(page), /Single source/);
    assert.doesNotMatch(textOf(page), /REVEALABLE/);
    await fire(forms(page)[0], 'submit');
    assert.match(textOf(page), /Bond #1: could not be read, not checked/);
    assert.equal((await captureDownload(download(page))).crossChecked, false);
  });
});

test('a disagreement wipes the page and removes the download', async () => {
  await withFakeDom(async () => {
    const other = { ...GOOD, commits: { [HASH]: { ...COMMIT, committedAt: COMMIT.committedAt - 1n } } };
    const { ctx, disagreements } = await setup(GOOD, other);
    const page = render(ctx);
    await fire(forms(page)[0], 'submit');
    assert.ok(download(page));
    await commitLookup(page);
    assert.match(textOf(page), /RPC DISAGREE/);
    assert.doesNotMatch(textOf(page), /Skim window/);
    assert.equal(download(page), undefined);
    assert.equal(disagreements(), 1);
  });
});

test('stopDeadlinesViews drops an answer still on the way', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup();
    const page = render(ctx);
    const pending = fire(forms(page)[0], 'submit');
    stopDeadlinesViews();
    await pending;
    assert.doesNotMatch(textOf(page), /Skim window/);
  });
});

test('a bond that could not be read is not reported as having no deadlines', async () => {
  await withFakeDom(async () => {
    const node = { ...GOOD, failCalls: [] };
    const { ctx } = await setup(node);
    node.failCalls.push('getBond');
    const page = render(ctx, { bondId: '1' });
    await fire(forms(page)[0], 'submit');
    assert.doesNotMatch(textOf(page), /No open deadlines/);
    assert.match(textOf(page), /could not be read/);
  });
});

test('a session that turned RED while a lookup was in flight wipes the page', async () => {
  await withFakeDom(async () => {
    const { ctx, disagreements } = await setup();
    const page = render(ctx);
    await fire(forms(page)[0], 'submit');
    assert.ok(download(page));
    const real = ctx.reader.loadBonds.bind(ctx.reader);
    ctx.reader.loadBonds = async (...args) => {
      const v = await real(...args);
      ctx.reader._red('BOND_DISAGREE', 'another read found a disagreement');
      return v;
    };
    await commitLookup(page);
    assert.match(textOf(page), /RPC DISAGREE/);
    assert.doesNotMatch(textOf(page), /Skim window|Commit matures/);
    assert.equal(download(page), undefined);
    assert.equal(disagreements(), 1);
    // and the bond form, whose reads had already passed the check, shows nothing either
    await fire(forms(page)[0], 'submit');
    assert.doesNotMatch(textOf(page), /Skim window/);
  });
});

test('an invalid ?bond= is reported, not silently replaced by the newest bonds', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup();
    const page = renderDeadlines(ctx, { bondId: 'abc' });
    await new Promise((r) => setImmediate(r));
    assert.match(textOf(page), /Invalid bond id/);
    assert.doesNotMatch(textOf(page), /Skim window|Showing bonds/);
  });
});

test('a changed verifier shows as refundable, and no row promises a reveal', async () => {
  await withFakeDom(async () => {
    const node = { ...GOOD, bondOverrides: { verifierCodehash: '0x' + '5a'.repeat(32) } };
    const { ctx } = await setup(node, node);
    const page = render(ctx);
    await commitLookup(page);
    assert.match(textOf(page), /REFUNDABLE/);
    assert.match(textOf(page), /no longer accepted/);
    assert.doesNotMatch(textOf(page), /REVEALABLE|second a reveal is accepted/);
  });
});

test('without the verifier code the status is not claimed and the export says not cross-checked', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup();
    const real = ctx.reader.loadBonds.bind(ctx.reader);
    ctx.reader.loadBonds = async (ids) => (await real(ids)).map((v) => ({ ...v, verifierCode: null, unchecked: ['verifierCode'] }));
    const page = render(ctx);
    await commitLookup(page);
    assert.match(textOf(page), /Status not checked/);
    assert.doesNotMatch(textOf(page), /REVEALABLE|REFUNDABLE/);
    assert.equal((await captureDownload(download(page))).crossChecked, false);
  });
});

test('only the newest commit lookup writes its answer; a half-checked bond table is not called cross-checked', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup();
    const page = render(ctx);
    byId(page, 'dl-hunter').value = HUNTER;
    byId(page, 'dl-hash').value = HASH;
    const older = fire(forms(page)[1], 'submit');
    byId(page, 'dl-hash').value = '0x' + '88'.repeat(32);
    const newer = fire(forms(page)[1], 'submit');
    await Promise.all([older, newer]);
    assert.match(textOf(page), /No active on-chain commit/);
    assert.doesNotMatch(textOf(page), /Commit matures/);

    const real = ctx.reader.loadBonds.bind(ctx.reader);
    ctx.reader.loadBonds = async (ids) => (await real(ids)).map((v) => ({ ...v, unchecked: ['bond'] }));
    await fire(forms(page)[0], 'submit');
    assert.match(textOf(page), /Bond #1: not cross-checked/);
    assert.equal((await captureDownload(download(page))).crossChecked, false);
  });
});

const live = (page) => byId(page, 'dl-live').text;

test('a bond that does not exist is said so, with no table and no download', async () => {
  await withFakeDom(async () => {
    const node = { ...GOOD, bondOverridesById: { 9: { state: 0n } } };
    const { ctx } = await setup(node, node);
    const page = render(ctx, { bondId: '9' });
    await fire(forms(page)[0], 'submit');
    assert.match(textOf(page), /No such bond: #9 does not exist in this registry, which has 1 bond\(s\)\. Check the id/);
    assert.match(live(page), /No such bond/);
    assert.equal(findAll(page, (n) => n.tag === 'table').length, 0);
    assert.equal(download(page), undefined);
    assert.doesNotMatch(textOf(page), /No open deadlines/);
  });
});

test('an unreachable node: both forms say what happened and what to press, and announce it', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup();
    const boom = async () => { throw new Error('endpoint down'); };
    Object.assign(ctx.reader, { loadBonds: boom, getCommit: boom });
    const page = render(ctx);
    await fire(forms(page)[0], 'submit');
    assert.match(textOf(page), /Not checked: endpoint down\. Check your RPC endpoint and press "Show bond deadlines" again/);
    await commitLookup(page);
    assert.match(textOf(page), /press "Show commit deadlines" again/);
    assert.equal(live(page), 'Could not read.');
    assert.equal(findAll(page, (n) => n.tag === 'table').length, 0);
  });
});

test('every outcome reaches the live region, a missing commit included', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup();
    const page = render(ctx);
    await commitLookup(page, HUNTER, '0x' + '00'.repeat(32));
    assert.match(live(page), /No active on-chain commit/);
    assert.match(textOf(page), /Check the hunter address and the commit hash/);
    ctx.info.bondCount = 0n;
    byId(page, 'dl-bonds').value = '';
    await fire(forms(page)[0], 'submit');
    assert.match(live(page), /no bonds yet/);
  });
});

test('no registry at the address: neither form reads anything', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup();
    let reads = 0;
    const count = async () => { reads++; return []; };
    Object.assign(ctx.reader, { loadBonds: count, getCommit: count });
    ctx.info.registryCode = { size: 0, hash: '0x' };
    const page = renderDeadlines(ctx);
    await fire(forms(page)[0], 'submit');
    await commitLookup(page);
    assert.equal(reads, 0);
    assert.match(textOf(page), /There is no PopperRegistry/);
    assert.match(live(page), /connect again/);
  });
});

test('the download button is one element, so an answer arriving does not take the focus off it; tables are labelled', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup();
    const page = render(ctx);
    await fire(forms(page)[0], 'submit');
    const first = download(page);
    await commitLookup(page);
    assert.equal(download(page), first);
    const regions = findAll(page, (n) => n.attrs.class === 'table-wrap');
    assert.deepEqual(regions.map((n) => [n.attrs.tabindex, n.attrs.role, n.attrs['aria-label']]),
      [['0', 'region', 'Bond deadlines'], ['0', 'region', 'Commit deadlines']]);
    assert.ok(regions.every((r) => findAll(r, (n) => n.tag === 'th' && n.attrs.scope === 'col').length === 5));
    assert.match(textOf(page), /sends no transaction.*only not falsified so far/);
  });
});

test('bad commit input while a lookup is running does not leave "Reading the commit..." announced for good', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup();
    let release;
    ctx.reader.getCommit = () => new Promise((r) => { release = r; });
    const page = render(ctx);
    const first = commitLookup(page);
    assert.match(live(page), /Reading the commit/);
    await commitLookup(page, 'junk');
    release(null);
    await first;
    assert.doesNotMatch(live(page), /Reading/);
    assert.match(live(page), /Nothing was looked up/);
  });
});

test('two URLs on one host are one source: the page says so and the download does not claim a cross-check', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup();
    Object.assign(ctx.settings, { rpc: 'https://rpc.example/a', rpc2: 'https://rpc.example/b' });
    const page = render(ctx);
    assert.match(textOf(page), /same host: that is one source, so nothing here is cross-checked/);
    await fire(forms(page)[0], 'submit');
    assert.equal((await captureDownload(download(page))).crossChecked, false);
    ctx.settings.rpc2 = 'https://other.example/b';
    const good = render(ctx);
    assert.doesNotMatch(textOf(good), /same host/);
    await fire(forms(good)[0], 'submit');
    assert.equal((await captureDownload(download(good))).crossChecked, true);
  });
});
