// views-discover.test.js - the Discover page against the fake node: coverage wording, scan older, disagreement, errors and
// retry, filters, labels, stale scans, and the exports it borrows from modules owned elsewhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderDiscover, stopDiscover, route } from '../js/views-discover.js';
import * as views from '../js/views.js';
import * as tiersModule from '../js/tiers.js';
import * as listControls from '../js/list-controls.js';
import { RegistryReader } from '../js/registry.js';
import { Sources } from '../js/sources.js';
import { fakeNode, word, strWord, REG } from './helpers/fake-node.js';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';

const tokens = { decimals: word(6), symbol: strWord('mUSD') };

async function setup({ count = 3, a = {}, b = null } = {}) {
  const reader = (url, opts) => new RegistryReader(fakeNode({ ...tokens, consts: { bondCount: count }, url, ...opts }), REG);
  const readers = [reader('https://rpc-a.example', a)];
  if (b) readers.push(reader('https://rpc-b.example', b));
  const sources = new Sources(readers);
  const info = await sources.connect();
  const seen = { disagreements: 0 };
  return {
    seen,
    ctx: { reader: sources, info, settings: {}, tiers: tiersModule.EMPTY_TIERS, regAssess: null, onDisagreement: () => seen.disagreements++ },
  };
}

const byId = (page, id) => findAll(page, (n) => n.attrs.id === id)[0];
const button = (page, text) => findAll(page, (n) => n.tag === 'button' && n.text === text)[0];
const rowIds = (page) => findAll(page, (n) => n.tag === 'th' && n.attrs.scope === 'row').map((n) => textOf(n));
const coverage = (page) => textOf(findAll(page, (n) => (n.attrs.class || '').includes('disc-coverage'))[0]);
const settle = () => new Promise((r) => setImmediate(r));
/** Click and wait until the Scan button is usable again (or the page has given up on it). */
async function click(page, text) {
  const done = fire(button(page, text), 'click');
  await done;
  for (let i = 0; i < 2000 && /Scanning/.test(textOf(page)); i++) await settle();
}

test('borrowed exports and the borrowed table shape are still there', async () => {
  assert.equal(typeof views.renderList, 'function');
  assert.equal(typeof views.decorate, 'function');
  assert.equal(typeof tiersModule.claimLoadOpts, 'function');
  assert.equal(typeof listControls.filterAndSortViews, 'function');
  assert.ok(Array.isArray(listControls.STATE_FILTERS));
  await withFakeDom(async () => {
    const { ctx } = await setup();
    const list = views.renderList(ctx, views.decorate(ctx, await ctx.reader.loadBonds([1n])), 1, 1, 1n);
    for (const tag of ['table', 'thead', 'tbody']) assert.equal(findAll(list, (n) => n.tag === tag).length, 1, tag);
  });
});

test('route object and the first (empty) state', async () => {
  assert.deepEqual([route.path, route.name, route.title, route.navLabel, typeof route.render, typeof route.stop], ['/discover', 'discover', 'Discover bonds', 'Discover', 'function', 'function']);
  await withFakeDom(async () => {
    const { ctx } = await setup();
    const page = route.render(ctx);
    const h2 = page.children[0];
    assert.deepEqual([h2.tag, h2.attrs.id, h2.attrs.tabindex], ['h2', 'view-title', '-1']);
    assert.match(textOf(page), /Nothing scanned yet/);
    assert.match(coverage(page), /nothing scanned/i);
    assert.equal(button(page, 'Scan older bonds'), undefined);
    assert.equal(findAll(page, (n) => n.tag === 'table').length, 0);
    assert.match(textOf(page), /not proof that its claim is true/);
  });
});

test('every control has a label and every button has a type and text, after a scan too', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup({ count: 15 });
    const page = renderDiscover(ctx, { cap: 10 });
    await click(page, 'Scan newest bonds');
    const labelled = new Set(findAll(page, (n) => n.tag === 'label').map((n) => n.attrs.for));
    const controls = findAll(page, (n) => n.tag === 'input' || n.tag === 'select');
    assert.equal(controls.length, 8);
    for (const c of controls) assert.ok(c.attrs.id && labelled.has(c.attrs.id), c.attrs.id);
    for (const b of findAll(page, (n) => n.tag === 'button')) assert.ok(b.attrs.type === 'button' && b.text, b.text);
  });
});

test('coverage is right at the cap; scan older extends it to the oldest bond', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup({ count: 240 });
    const page = renderDiscover(ctx);
    await click(page, 'Scan newest bonds');
    assert.match(coverage(page), /scanned bond ids 41 to 240 of 240 at block 5\. 40 older bond\(s\) not scanned/);
    assert.equal(rowIds(page).length, 200);
    assert.equal(rowIds(page)[0], '#240');
    await click(page, 'Scan older bonds');
    assert.match(coverage(page), /scanned bond ids 1 to 240 of 240 at block 5\.$/);
    assert.equal(rowIds(page).length, 240);
    assert.equal(button(page, 'Scan older bonds'), undefined);
  });
});

test('rows keep the risk flags, link to the bond and never read as verified', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup({ count: 3, a: { bondOverridesById: { 2: { state: 3n, closedAt: 200n }, 1: { state: 4n, closedAt: 200n, unbondReadyAt: 1209900n } } } });
    const page = renderDiscover(ctx);
    await click(page, 'Scan newest bonds');
    const text = textOf(page);
    assert.match(text, /not falsified so far/);
    assert.match(text, /closed without being falsified/);
    assert.match(text, /UNAUDITED/);
    assert.match(text, /UNVETTED/);
    assert.ok(!/\bverified\b(?! registry)|\btrue claim\b/i.test(text.replace(/NOT verified/g, '')));
    const links = findAll(page, (n) => n.tag === 'a').map((n) => n.attrs.href);
    assert.deepEqual(links, ['#/bond/3', '#/bond/2', '#/bond/1']);
    const head = findAll(page, (n) => n.tag === 'th' && n.attrs.scope === 'col');
    assert.equal(head.length, 12);
  });
});

test('filters and sort redraw the scanned rows; a bad address shows nothing; clear restores', async () => {
  await withFakeDom(async () => {
    const other = '0x' + '09'.repeat(20);
    const { ctx } = await setup({ count: 3, a: { bondOverridesById: { 2: { claimant: other, state: 3n, closedAt: 200n } } } });
    const page = renderDiscover(ctx);
    await click(page, 'Scan newest bonds');
    const set = (id, value, ev) => { byId(page, id).value = value; fire(byId(page, id), ev); };

    set('disc-state', 'falsified', 'change');
    assert.deepEqual(rowIds(page), ['#2']);
    set('disc-state', 'all', 'change');
    set('disc-claimant', other, 'input');
    assert.deepEqual(rowIds(page), ['#2']);
    set('disc-claimant', '0x1234', 'input');
    assert.deepEqual(rowIds(page), []);
    assert.match(textOf(page), /claimant filter must be a 0x address/);
    set('disc-claimant', '', 'input');
    set('disc-verifier', other, 'input');
    assert.match(textOf(page), /No scanned bond matches these filters/);
    set('disc-verifier', '', 'input');
    set('disc-vault', other, 'input');
    assert.match(textOf(page), /Showing 0 of 3/);
    set('disc-vault', '', 'input');
    set('disc-kind', 'unlisted', 'change');
    assert.equal(rowIds(page).length, 3);
    set('disc-kind', 'canary', 'change');
    assert.equal(rowIds(page).length, 0);
    set('disc-flag', 'challenged', 'change');
    set('disc-query', '#3', 'input');
    fire(button(page, 'Clear filters'), 'click');
    assert.deepEqual(rowIds(page), ['#3', '#2', '#1']);
    set('disc-sort', 'id-asc', 'change');
    assert.deepEqual(rowIds(page), ['#1', '#2', '#3']);
  });
});

test('disagreement: nothing is shown, the reason is given, and scanning is off', async () => {
  await withFakeDom(async () => {
    // the last bond agrees (so connect passes), bond 2 does not
    const { ctx, seen } = await setup({ count: 25, a: {}, b: { bondOverridesById: { 2: { principalAssets: 7n } } } });
    assert.equal(ctx.info.agreement.level, 'ok');
    const page = renderDiscover(ctx);
    await click(page, 'Scan newest bonds');
    assert.equal(rowIds(page).length, 0);
    assert.match(textOf(page), /RPC SOURCES DISAGREE: .*bond #2/);
    assert.match(coverage(page), /nothing scanned/i);
    assert.equal(button(page, 'Scan newest bonds').disabled, true);
    assert.equal(seen.disagreements, 1);
    // a page opened afterwards on the same red session starts in that state
    const again = renderDiscover(ctx);
    assert.match(textOf(again), /RPC SOURCES DISAGREE/);
    assert.equal(button(again, 'Scan newest bonds').disabled, true);
  });
});

test('disagreement during scan older throws away the earlier pass too', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup({ count: 15, a: {}, b: { bondOverridesById: { 2: { principalAssets: 7n } } } });
    const page = renderDiscover(ctx, { cap: 10 });
    await click(page, 'Scan newest bonds');
    assert.equal(rowIds(page).length, 10);
    await click(page, 'Scan older bonds');
    assert.equal(rowIds(page).length, 0);
    assert.equal(button(page, 'Scan older bonds'), undefined);
    assert.match(textOf(page), /RPC SOURCES DISAGREE/);
  });
});

test('a failed scan says so, offers retry, and never says there are no bonds', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup({ count: 3 });
    const real = ctx.reader.loadBonds.bind(ctx.reader);
    let fail = true;
    ctx.reader.loadBonds = (...args) => (fail ? Promise.reject(new Error('upstream timeout')) : real(...args));
    const page = renderDiscover(ctx);
    await click(page, 'Scan newest bonds');
    assert.match(textOf(page), /Load failed: upstream timeout/);
    assert.ok(!/no bonds|Showing 0/i.test(textOf(page)));
    assert.match(coverage(page), /nothing scanned/i);
    fail = false;
    await click(page, 'Retry');
    assert.equal(rowIds(page).length, 3);
    assert.ok(!/Load failed/.test(textOf(page)));
  });
});

test('a failed scan older keeps the earlier range and retries the older one', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup({ count: 15 });
    const real = ctx.reader.loadBonds.bind(ctx.reader);
    const page = renderDiscover(ctx, { cap: 10 });
    await click(page, 'Scan newest bonds');
    ctx.reader.loadBonds = () => Promise.reject(new Error('upstream timeout'));
    await click(page, 'Scan older bonds');
    assert.match(coverage(page), /ids 6 to 15 of 15/);
    assert.equal(rowIds(page).length, 10);
    ctx.reader.loadBonds = real;
    await click(page, 'Retry');
    assert.match(coverage(page), /ids 1 to 15 of 15/);
  });
});

test('unreadable bonds are called unknown, not zero', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup({ count: 2, a: { failCalls: ['getBond'] } });
    const page = renderDiscover(ctx);
    await click(page, 'Scan newest bonds');
    assert.match(textOf(page), /2 scanned bond\(s\) could not be fully read/);
    assert.match(textOf(page), /ERROR/);
    assert.match(textOf(page), /unknown/);
    byId(page, 'disc-state').value = 'active';
    fire(byId(page, 'disc-state'), 'change');
    assert.match(textOf(page), /2 scanned bond\(s\) could not be fully read/);
  });
});

test('empty registry and unreadable bond count are different states', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup({ count: 0 });
    const page = renderDiscover(ctx);
    await click(page, 'Scan newest bonds');
    assert.match(textOf(page), /This registry has no bonds yet/);
    const unknown = renderDiscover({ ...ctx, info: { ...ctx.info, bondCount: null, unreadable: ['bondCount'] } });
    assert.match(textOf(unknown), /bond count could not be read/);
    assert.equal(button(unknown, 'Scan newest bonds').disabled, true);
    assert.ok(!/no bonds/i.test(textOf(unknown)));
  });
});

test('stop() drops a scan in flight: a late answer changes nothing', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup({ count: 3 });
    const real = ctx.reader.loadBonds.bind(ctx.reader);
    let release;
    const gate = new Promise((r) => (release = r));
    let calls = 0;
    ctx.reader.loadBonds = async (...args) => {
      calls++;
      await gate;
      return real(...args);
    };
    const page = renderDiscover(ctx);
    const done = fire(button(page, 'Scan newest bonds'), 'click');
    fire(button(page, 'Scan newest bonds'), 'click'); // a second press while busy does nothing
    assert.equal(button(page, 'Scan newest bonds').attrs['aria-disabled'], 'true');
    stopDiscover();
    const after = textOf(page);
    release();
    await done;
    await settle();
    assert.equal(calls, 1);
    assert.equal(textOf(page), after);
    assert.equal(rowIds(page).length, 0);
    assert.match(after, /Scan stopped/);
  });
});

test('coverage does not claim a block when the reads are not pinned to one', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup({ count: 3 });
    const page = renderDiscover({ ...ctx, info: { ...ctx.info, pinned: false } });
    assert.match(coverage(page), /not pinned to a block/);
    await click(page, 'Scan newest bonds');
    assert.match(coverage(page), /ids 1 to 3 of 3, not pinned to a block/);
    assert.ok(!/at block/.test(coverage(page)));
  });
});

test('a bond count that failed with an answer is not blamed on the network', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup({ count: 3 });
    const info = { ...ctx.info, bondCount: null };
    const reverted = textOf(renderDiscover({ ...ctx, info: { ...info, unreadable: [] } }));
    assert.match(reverted, /Cannot scan: bondCount\(\) is unavailable/);
    assert.ok(!/network|no bonds/i.test(reverted));
    const transient = textOf(renderDiscover({ ...ctx, info: { ...info, unreadable: ['bondCount'] } }));
    assert.match(transient, /network or RPC error/);
  });
});

test('after a disagreement, using the filters does not bring the earlier pass back', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup({ count: 15, a: {}, b: { bondOverridesById: { 2: { principalAssets: 7n } } } });
    const page = renderDiscover(ctx, { cap: 10 });
    await click(page, 'Scan newest bonds');
    await click(page, 'Scan older bonds');
    fire(byId(page, 'disc-query'), 'input');
    fire(button(page, 'Clear filters'), 'click');
    assert.equal(rowIds(page).length, 0);
    assert.match(coverage(page), /nothing scanned/i);
  });
});

test('a disagreement that arrives after stop() still reaches the status panel, and shows nothing', async () => {
  await withFakeDom(async () => {
    const { ctx, seen } = await setup({ count: 15, a: {}, b: { bondOverridesById: { 2: { principalAssets: 7n } } } });
    const real = ctx.reader.loadBonds.bind(ctx.reader);
    let release;
    const gate = new Promise((r) => (release = r));
    ctx.reader.loadBonds = async () => {
      await gate;
      return real([2n]);
    };
    const page = renderDiscover(ctx);
    const done = fire(button(page, 'Scan newest bonds'), 'click');
    stopDiscover();
    const after = textOf(page);
    release();
    await done;
    assert.equal(seen.disagreements, 1);
    assert.equal(textOf(page), after);
  });
});

test('no registry at the address: the scan is off and the page says what to do', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup({ count: 3 });
    const page = renderDiscover({ ...ctx, info: { ...ctx.info, registryCode: { size: 0, hash: '0x' } } });
    assert.equal(button(page, 'Scan newest bonds').disabled, true);
    assert.match(textOf(page), /There is no PopperRegistry .*connect again/);
    assert.match(textOf(page), /Cannot scan: there is no registry/);
  });
});

test('a failed load says what to do next, and the page says it sends nothing', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup({ count: 3 });
    ctx.reader.loadBonds = () => Promise.reject(new Error('upstream timeout'));
    const page = renderDiscover(ctx);
    assert.match(textOf(page), /sends no transaction/);
    await click(page, 'Scan newest bonds');
    assert.match(textOf(page), /check the RPC endpoint in the settings and connect again/);
    assert.equal(findAll(page, (n) => n.tag === 'table').length, 0);
  });
});

test('one endpoint, one host or an agreement that is not ok is said by the coverage line, matches or not', async () => {
  const banners = (page) => findAll(page, (n) => (n.attrs.class || '').includes('disc-sources')).map(textOf).join(' ');
  const single = /One RPC endpoint only: these reads are not cross-checked\./;
  await withFakeDom(async () => {
    const one = await setup();
    const page = renderDiscover(one.ctx);
    await click(page, 'Scan newest bonds');
    assert.match(banners(page), single);
    byId(page, 'disc-query').value = 'no such bond';
    fire(byId(page, 'disc-query'), 'input');
    assert.match(textOf(page), /No scanned bond matches/);
    assert.match(banners(page), single);

    const two = await setup({ b: {} });
    const both = renderDiscover(two.ctx);
    await click(both, 'Scan newest bonds');
    assert.equal(banners(both), '');

    const same = renderDiscover({ ...two.ctx, settings: { rpc: 'https://one.example/a', rpc2: 'https://one.example/b' } });
    await click(same, 'Scan newest bonds');
    assert.match(banners(same), /Both RPC URLs are on the same host/);

    two.ctx.reader.agreement = { level: 'amber', code: 'PARTIAL_CHECK', text: 'some values could not be compared' };
    await click(both, 'Scan newest bonds');
    assert.match(banners(both), /some values could not be compared/);
  });
});

test('a scan that ends in a session another read turned red shows none of its bonds', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup({ b: {} });
    const load = ctx.reader.loadBonds.bind(ctx.reader);
    ctx.reader.loadBonds = async (...args) => {
      const views = await load(...args);
      ctx.reader._red('BOND_DISAGREE', 'the endpoints differ');
      return views;
    };
    const page = renderDiscover(ctx);
    await click(page, 'Scan newest bonds');
    assert.equal(findAll(page, (n) => n.tag === 'table').length, 0);
    assert.match(textOf(page), /RPC SOURCES DISAGREE/);
  });
});
