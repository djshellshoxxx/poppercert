// routes.test.js - the extra-route registry: registration rules, matching, the not-found state, aria-current and stop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  registerRoute, matchExtraRoute, resolveRoute, renderRouted, renderNotFound, extraNavLinks, addExtraNav, stopExtraRoutes, RESERVED,
} from '../js/routes.js';
import { el } from '../js/dom.js';
import { withFakeDom, textOf, findAll } from './helpers/fake-dom.js';

const anchors = (n) => findAll(n, (x) => x.tag === 'a');
const title = (n) => findAll(n, (x) => x.attrs.id === 'view-title')[0];
let stopped = 0;
registerRoute({ path: '/demo', name: 'demo', title: 'Demo page', render: (ctx, m) => el('div', { text: 'demo ' + m.query.get('a') + ' ' + ctx.who }), stop: () => { stopped++; } });
registerRoute({ path: '/demo/:item', name: 'demo-item', title: 'Demo item', render: (_c, m) => el('p', { text: 'item ' + m.params.item }), stop: () => { throw new Error('boom'); } });
registerRoute({ path: '/broken', name: 'broken', title: 'Broken', render: () => { throw new Error('secret 0xdeadbeef'); } });
registerRoute({ path: '/slow', name: 'slow', title: 'Slow', render: async () => el('div') });

test('the two new pages are registered', () => {
  assert.equal(matchExtraRoute('/account').route.name, 'account');
  assert.equal(matchExtraRoute('/deadlines').route.name, 'deadlines');
});

test('registerRoute refuses bad, built-in and duplicate routes', () => {
  const ok = { name: 'n', title: 't', render: () => {} };
  for (const path of ['', '/', 'x', '/bond', '/bond/:id', '/hunt', '/tx', '/claimant', '/certificate', '/:x', '/a b', '/a/', '/A']) {
    assert.throws(() => registerRoute({ ...ok, path }), TypeError, path);
  }
  assert.throws(() => registerRoute({ ...ok, path: '/demo' }), /already registered/);
  assert.throws(() => registerRoute({ ...ok, path: '/other', name: 'demo' }), /already registered/);
  assert.throws(() => registerRoute({ path: '/other', name: 'o', title: 't' }), TypeError);
  assert.ok(RESERVED.includes('certificate'));
});

test('matching is exact, parameters must be non-empty, resolveRoute leaves built-ins and anchors alone', () => {
  assert.equal(matchExtraRoute('/demo/7').params.item, '7');
  for (const p of ['/demo/', '/demo/1/2', '/dem', 'demo', 'x'.repeat(600)]) assert.equal(matchExtraRoute(p), null, p);
  for (const p of ['', '/', 'main', '/bond/', '/hunt/x', '/tx/a/b']) assert.equal(resolveRoute(p, new URLSearchParams()), null, p);
  assert.equal(resolveRoute('/nope', new URLSearchParams()).match, null);
  assert.equal(resolveRoute('/demo', new URLSearchParams()).match.route.name, 'demo');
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
    assert.equal(textOf(renderRouted(resolveRoute('/demo', q), { who: 'me' })), 'demo 1 me');
    assert.equal(textOf(renderRouted(resolveRoute('/demo/9', q), {})), 'item 9');
    for (const p of ['/broken', '/slow']) {
      const page = renderRouted(resolveRoute(p, q), {});
      assert.match(textOf(page), /could not be drawn/);
      assert.doesNotMatch(textOf(page), /deadbeef/);
      assert.ok(title(page));
    }
  });
});

test('nav links: registered pages only without parameters, the current one has aria-current', async () => {
  await withFakeDom(() => {
    const links = extraNavLinks('/demo');
    assert.deepEqual(links.map((a) => a.attrs.href), ['#/account', '#/deadlines', '#/demo', '#/broken', '#/slow']);
    assert.deepEqual(links.filter((a) => a.attrs['aria-current']).map((a) => a.attrs.href), ['#/demo']);
    for (const [hash, want] of [['#/hunt', '#/hunt'], ['', '#/'], ['#/account?account=1', '#/account']]) {
      const home = el('a', { text: 'Bonds' });
      home.setAttribute('href', '#/');
      const hunt = el('a', { text: 'Hunt' });
      hunt.setAttribute('href', '#/hunt');
      const nav = addExtraNav(el('nav', {}, home, ' | ', hunt), hash);
      assert.deepEqual(anchors(nav).filter((a) => a.attrs['aria-current'] === 'page').map((a) => a.attrs.href), [want]);
    }
  });
});

test('stopExtraRoutes calls every stop even when one throws', () => {
  stopped = 0;
  stopExtraRoutes();
  assert.equal(stopped, 1);
});
