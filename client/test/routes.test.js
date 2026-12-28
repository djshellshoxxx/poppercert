// routes.test.js - the extra-route registry: registration rules, matching, the not-found state, aria-current and stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  registerRoute, listExtraRoutes, matchExtraRoute, resolveRoute, renderRouted, renderNotFound, extraNavLinks, addExtraNav, stopExtraRoutes,
  RESERVED, PUBLISH_EXTRA_PAGES,
} from '../js/routes.js';
import { readFileSync } from 'node:fs';
import { route as discoverRoute } from '../js/views-discover.js';
import { route as prepareRoute } from '../js/views-prepare.js';
import { route as createRoute } from '../js/views-create.js';
import { route as extensionsRoute } from '../js/views-extensions.js';
import { route as verifyRoute } from '../js/views-verify.js';
import { route as exportRoute } from '../js/views-export.js';
import { stopAccountViews } from '../js/views-account.js';
import { stopDeadlinesViews } from '../js/views-deadlines.js';
import { el } from '../js/dom.js';
import { EMPTY_TIERS } from '../js/tiers.js';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';

const anchors = (n) => findAll(n, (x) => x.tag === 'a');
const title = (n) => findAll(n, (x) => x.attrs.id === 'view-title')[0];
let stopped = 0;
// taken before the demo pages below are added: these are the pages the client really ships
const REAL = listExtraRoutes();
registerRoute({ path: '/demo', name: 'demo', title: 'Demo page', render: (ctx, m) => el('div', { text: 'demo ' + m.query.get('a') + ' ' + ctx.who }), stop: () => { stopped++; } });
registerRoute({ path: '/demo/:item', name: 'demo-item', title: 'Demo item', render: (_c, m) => el('p', { text: 'item ' + m.params.item }), stop: () => { throw new Error('boom'); } });
registerRoute({ path: '/broken', name: 'broken', title: 'Broken', render: () => { throw new Error('secret 0xdeadbeef'); } });
registerRoute({ path: '/slow', name: 'slow', title: 'Slow', render: async () => el('div') });

/** Only what app.js puts in ctx; every read through this reader fails. */
function brokenCtx() {
  const boom = async () => { throw new Error('endpoint down'); };
  return {
    reader: { active: [{}], agreement: { level: 'ok', text: '' }, loadBonds: boom, getCommit: boom, commitHashOnChain: boom, _agreeCall: boom },
    info: { chainId: 31337n, bondCount: 3n, pinned: true, block: { number: 7n, timestamp: 1000n }, commitMaturity: 60n, revealWindow: 600n, unreadable: [] },
    settings: { chainId: 31337n, registry: '0x' + '11'.repeat(20) },
    tiers: EMPTY_TIERS,
    regAssess: null,
    onDisagreement: () => {},
  };
}
const byId = (n, id) => findAll(n, (x) => x.attrs.id === id)[0];
const settle = () => new Promise((r) => setImmediate(r));

/** How to make each real page read, and what it must then say. A new route without an entry here fails the test below. */
const ERROR_STATES = {
  account: async (page) => {
    byId(page, 'acct-address').value = '0x' + '12'.repeat(20);
    await fire(findAll(page, (n) => n.tag === 'form')[0], 'submit');
    assert.match(textOf(page), /UNKNOWN: the ETH credit could not be read/);
  },
  deadlines: async (page) => {
    await settle(); // this page reads as soon as it is drawn
    assert.match(textOf(page), /Not checked: /);
    assert.match(textOf(page), /Could not read/);
  },
  discover: async (page) => {
    await fire(findAll(page, (n) => n.tag === 'button' && n.text === 'Scan newest bonds')[0], 'click');
    for (let i = 0; i < 100 && /Scanning/.test(textOf(page)); i++) await settle();
    assert.match(textOf(page), /Load failed|Scan failed/);
  },
  prepare: async (page) => {
    byId(page, 'prep-bondId').value = '3';
    await fire(findAll(page, (n) => n.tag === 'form')[0], 'submit');
    assert.match(textOf(page), /Not checked: a read failed/);
  },
  create: async (page) => {
    const fill = { vault: '0x' + '22'.repeat(20), verifier: '0x' + '33'.repeat(20), claimParams: '0x' + 'ab'.repeat(32), specHash: '0x' + '22'.repeat(32), assets: '1000000', unbondingDays: '30', commitDepositWei: '10000000000000000', from: '0x' + '12'.repeat(20) };
    for (const [k, v] of Object.entries(fill)) byId(page, 'create-' + k).value = v;
    await fire(findAll(page, (n) => n.tag === 'form' && n.attrs.class === 'tx-form')[0], 'submit');
    assert.match(textOf(page), /Could not read .*Nothing is prepared\. Check your RPC endpoint/);
    assert.equal(findAll(page, (n) => n.attrs.class === 'tx-export' || n.attrs.id === 'create-conditions').length, 0);
  },
  extensions: async (page) => {
    byId(page, 'ext-address').value = '0x' + '12'.repeat(20);
    await fire(byId(page, 'ext-address'), 'input');
    await fire(findAll(page, (n) => n.tag === 'form')[0], 'submit');
    for (let i = 0; i < 20; i++) await settle();
    assert.match(textOf(page), /Not read\..*No values from the contract are shown\./);
  },
  // offline page: no reader to fail, so its error state is a check asked for with nothing to check
  verify: async (page) => {
    await fire(findAll(page, (n) => n.tag === 'form')[0], 'submit');
    assert.match(textOf(page), /Choose a certificate file or paste its contents first/);
    assert.doesNotMatch(textOf(page), /PROVEN/);
  },
  export: async (page) => {
    byId(page, 'export-bond').value = '3';
    await fire(findAll(page, (n) => n.tag === 'form')[0], 'submit');
    assert.match(textOf(byId(page, 'export-error')), /Nothing was made\. .*node tools\/popper-cert\.mjs export/);
    assert.equal(findAll(page, (n) => n.text === 'Download certificate').length, 0);
  },
};

test('the shipped pages: unique paths and names, a title and a render function each', () => {
  assert.deepEqual(REAL.map((r) => r.path), ['/account', '/deadlines', '/discover', '/prepare', '/create', '/extensions', '/verify', '/export']);
  for (const key of ['path', 'name']) assert.equal(new Set(REAL.map((r) => r[key])).size, REAL.length, key);
  for (const r of REAL) {
    assert.ok(typeof r.title === 'string' && r.title, r.path);
    assert.ok(typeof r.navLabel === 'string' && r.navLabel, r.path);
    assert.equal(typeof r.render, 'function', r.path);
    assert.equal(typeof r.stop, 'function', r.path);
    assert.equal(matchExtraRoute(r.path).route, r);
  }
  // each page is stopped by its own view's stop, not merely by some function
  assert.equal(matchExtraRoute('/account').route.stop, stopAccountViews);
  assert.equal(matchExtraRoute('/deadlines').route.stop, stopDeadlinesViews);
  // the registry uses the views' own route objects, it does not restate them
  for (const own of [discoverRoute, prepareRoute, createRoute, extensionsRoute, verifyRoute, exportRoute]) {
    const got = matchExtraRoute(own.path).route;
    for (const k of ['name', 'title', 'navLabel', 'render', 'stop']) assert.equal(got[k], own[k], own.path + ' ' + k);
  }
});

test('every shipped page draws one title with a minimal ctx, shows its error state when the reader fails, and stops', async () => {
  await withFakeDom(async () => {
    for (const r of REAL) {
      const page = renderRouted(resolveRoute(r.path, new URLSearchParams(), true), brokenCtx());
      assert.doesNotMatch(textOf(page), /could not be drawn/, r.path);
      const titles = findAll(page, (x) => x.attrs.id === 'view-title');
      assert.equal(titles.length, 1, r.path);
      assert.deepEqual([titles[0].tag, titles[0].attrs.tabindex], ['h2', '-1'], r.path);
      assert.ok(ERROR_STATES[r.name], 'no error-state check for ' + r.name);
      await ERROR_STATES[r.name](page);
      stopExtraRoutes();
    }
  });
});

test('every shipped page with no usable ctx at all still draws a titled page, not an exception', async () => {
  await withFakeDom(() => {
    for (const r of REAL) {
      const page = renderRouted(resolveRoute(r.path, new URLSearchParams(), true), {});
      assert.ok(title(page), r.path);
    }
    stopExtraRoutes();
  });
});

test('the query of the address reaches the prepare page', async () => {
  await withFakeDom(() => {
    const page = renderRouted(resolveRoute('/prepare', new URLSearchParams('action=skimYield&bond=2'), true), brokenCtx());
    assert.equal(byId(page, 'prep-action').value, 'skimYield');
    assert.equal(byId(page, 'prep-bondId').value, '2');
  });
});

test('registerRoute refuses bad, built-in and duplicate routes', () => {
  const ok = { name: 'n', title: 't', render: () => {} };
  for (const path of ['', '/', 'x', '/bond', '/bond/:id', '/hunt', '/tx', '/claimant', '/certificate', '/:x', '/a b', '/a/', '/A']) {
    assert.throws(() => registerRoute({ ...ok, path }), TypeError, path);
  }
  assert.throws(() => registerRoute({ ...ok, path: '/demo' }), /already registered/);
  assert.throws(() => registerRoute({ ...ok, path: '/other', name: 'demo' }), /already registered/);
  assert.throws(() => registerRoute({ path: '/other', name: 'o', title: 't' }), TypeError);
  for (const navLabel of ['', 7]) assert.throws(() => registerRoute({ ...ok, path: '/other', name: 'o', navLabel }), /navLabel/);
  assert.ok(RESERVED.includes('certificate'));
});

test('matching is exact, parameters must be non-empty, resolveRoute leaves built-ins and anchors alone', () => {
  assert.equal(matchExtraRoute('/demo/7').params.item, '7');
  for (const p of ['/demo/', '/demo/1/2', '/dem', 'demo', 'x'.repeat(600)]) assert.equal(matchExtraRoute(p), null, p);
  for (const p of ['', '/', 'main', '/bond/', '/hunt/x', '/tx/a/b']) assert.equal(resolveRoute(p, new URLSearchParams(), true), null, p);
  assert.equal(resolveRoute('/nope', new URLSearchParams()).match, null);
  assert.equal(resolveRoute('/demo', new URLSearchParams(), true).match.route.name, 'demo');
});

test('an unknown page says so, links home and does not repeat the address', async () => {
  await withFakeDom(() => {
    const page = renderRouted(resolveRoute('/nope-0xsecret', new URLSearchParams()), {});
    assert.equal(title(page).attrs.tabindex, '-1');
    assert.match(textOf(page), /No such page/);
    assert.doesNotMatch(textOf(page), /secret/);
    assert.equal(anchors(page)[0].attrs.href, '#/');
    assert.match(textOf(renderNotFound('/x')), /No such page/);
  });
});

test('a registered page renders with its params and query; a failing or async one shows a fixed error', async () => {
  await withFakeDom(() => {
    const q = new URLSearchParams('a=1');
    assert.equal(textOf(renderRouted(resolveRoute('/demo', q, true), { who: 'me' })), 'demo 1 me');
    assert.equal(textOf(renderRouted(resolveRoute('/demo/9', q, true), {})), 'item 9');
    for (const p of ['/broken', '/slow']) {
      const page = renderRouted(resolveRoute(p, q, true), {});
      assert.match(textOf(page), /could not be drawn/);
      assert.doesNotMatch(textOf(page), /deadbeef/);
      assert.ok(title(page));
    }
  });
});

test('nav links: registered pages only without parameters, the current one has aria-current', async () => {
  await withFakeDom(() => {
    const links = extraNavLinks('/demo');
    assert.deepEqual(links.map((a) => a.attrs.href), ['#/account', '#/deadlines', '#/discover', '#/prepare', '#/create', '#/extensions', '#/verify', '#/export', '#/demo', '#/broken', '#/slow']);
    // a page's own short label wins in the nav; without one the title is used
    assert.deepEqual(links.slice(0, 9).map((a) => textOf(a)), ['Account ledger', 'Deadlines', 'Discover', 'Prepare', 'Create', 'Extensions', 'Verify', 'Export', 'Demo page']);
    assert.deepEqual(links.filter((a) => a.attrs['aria-current']).map((a) => a.attrs.href), ['#/demo']);
    for (const [hash, want] of [['#/hunt', '#/hunt'], ['', '#/'], ['#/account?account=1', '#/account']]) {
      const home = el('a', { text: 'Bonds' });
      home.setAttribute('href', '#/');
      const hunt = el('a', { text: 'Hunt' });
      hunt.setAttribute('href', '#/hunt');
      const nav = addExtraNav(el('nav', {}, home, ' | ', hunt), hash, true);
      assert.deepEqual(anchors(nav).filter((a) => a.attrs['aria-current'] === 'page').map((a) => a.attrs.href), [want]);
    }
  });
});

test('stopExtraRoutes calls every stop even when one throws', () => {
  stopped = 0;
  stopExtraRoutes();
  assert.equal(stopped, 1);
});

/* ---------------------------------------------------------------- the holdback switch */

test('held back: a registered page resolves exactly like a path that was never registered', async () => {
  await withFakeDom(() => {
    const q = () => new URLSearchParams('published=true&PUBLISH_EXTRA_PAGES=1'); // nothing in the address switches it
    const never = resolveRoute('/never-registered', q(), false);
    assert.equal(never.match, null);
    for (const path of [...REAL.map((r) => r.path), '/demo', '/demo/9']) {
      assert.deepEqual(resolveRoute(path, q(), false), { ...never, path }, path);
      const page = renderRouted(resolveRoute(path, q(), false), brokenCtx());
      assert.equal(textOf(page), textOf(renderNotFound('/never-registered')), path);
    }
    // what app.js owns stays with app.js: null, as in the published state
    for (const p of ['', '/', 'main', '/bond/1', '/hunt', '/tx', '/claimant', '/certificate']) assert.equal(resolveRoute(p, q(), false), null, p);
  });
});

test('held back: no extra menu link, the built-in links are still marked, and stopping stays harmless', async () => {
  await withFakeDom(() => {
    for (const [hash, want] of [['#/hunt', ['#/hunt']], ['#/account', []], ['', ['#/']]]) {
      const home = el('a', { text: 'Bonds' });
      home.setAttribute('href', '#/');
      const hunt = el('a', { text: 'Hunt' });
      hunt.setAttribute('href', '#/hunt');
      const nav = addExtraNav(el('nav', {}, home, ' | ', hunt), hash, false);
      assert.deepEqual(anchors(nav).map((a) => a.attrs.href), ['#/', '#/hunt'], hash);
      assert.equal(textOf(nav), 'Bonds | Hunt');
      assert.deepEqual(anchors(nav).filter((a) => a.attrs['aria-current'] === 'page').map((a) => a.attrs.href), want);
    }
    assert.doesNotThrow(() => stopExtraRoutes());
  });
});

test('the switch is one constant, app.js gets it by default, and nothing at run time can change it', async () => {
  assert.equal(typeof PUBLISH_EXTRA_PAGES, 'boolean');
  await withFakeDom(() => {
    // app.js passes no third argument, so it gets whatever the constant says
    const q = new URLSearchParams();
    assert.deepEqual(resolveRoute('/account', q), resolveRoute('/account', q, PUBLISH_EXTRA_PAGES));
    assert.equal(anchors(addExtraNav(el('nav', {}), '')).length, anchors(addExtraNav(el('nav', {}), '', PUBLISH_EXTRA_PAGES)).length);
  });
  const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.ok(app.includes('resolveRoute(path, q);'), 'app.js passes resolveRoute something new');
  assert.ok(app.includes('addExtraNav(nav, location.hash)'), 'app.js passes addExtraNav something new');
  const source = readFileSync(new URL('../js/routes.js', import.meta.url), 'utf8');
  assert.match(source, /^export const PUBLISH_EXTRA_PAGES = (true|false);$/m);
  // Compared with the text: while the constant is true, a default of plain `true` behaves the same and would only show
  // up as a dead switch on the day the pages are held back.
  for (const fn of ['resolveRoute(path, query', 'addExtraNav(nav, hash']) {
    assert.ok(source.includes(`export function ${fn}, published = PUBLISH_EXTRA_PAGES) {`), `${fn}: the default is not the constant`);
  }
  const code = source.split('\n').filter((l) => !['//', '/*', '*'].some((c) => l.trimStart().startsWith(c))).join('\n'); // the header quotes app.js
  assert.doesNotMatch(code, /URLSearchParams|location\.|loadSaved|config\.js/);
});
