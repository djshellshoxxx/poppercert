// routes.js - the registry for extra pages, so a new view is one registerRoute() call here and never another app.js edit.
// Also the "no such page" state and aria-current on the section links. No network, no storage. Licence: MIT.
//
// TO HOLD THE EXTRA PAGES BACK: set PUBLISH_EXTRA_PAGES below to false: no menu link, and their addresses show "No such
// page". The files stay published. CI also runs client/e2e/routes-e2e.mjs, which opens these pages: skip it while held back.
//
// ONE-TIME HOOK for app.js (six lines):
//   1. with the imports:
//        import { resolveRoute, renderRouted, addExtraNav, stopExtraRoutes } from './routes.js';
//   2. parseRoute(), after the built-in matches, just before the list fallback:
//        const x = resolveRoute(path, q); if (x) return x;
//   3. renderRoute(), next to stopTxViews():
//        stopExtraRoutes();
//   4. startConnect(), next to stopTxViews():
//        stopExtraRoutes();
//   5. sectionNav(), wrap the <nav> it returns (not in renderRoute: the certificate page draws its own nav from it too):
//        return addExtraNav(el('nav', ...), location.hash);
//   6. renderRoute(), one more branch before the final list `else`:
//        } else if (route.name === 'extra') { page.append(renderRouted(route, ctx));
// Nothing else is needed for typed input: app.js inputCarry already runs for every route but the transaction page.

import { el, append } from './dom.js';
import { renderAccount, stopAccountViews } from './views-account.js';
import { renderDeadlines, stopDeadlinesViews } from './views-deadlines.js';
import { route as discoverRoute } from './views-discover.js';
import { route as prepareRoute } from './views-prepare.js';
import { route as createRoute } from './views-create.js';
import { route as extensionsRoute } from './views-extensions.js';
import { route as verifyRoute } from './views-verify.js';
import { route as exportRoute } from './views-export.js';

/** Whether the client offers the pages registered here: the publisher's switch, read from nowhere at run time. */
export const PUBLISH_EXTRA_PAGES = true;

/** First path segments app.js owns itself. */
export const RESERVED = Object.freeze(['', 'bond', 'hunt', 'claimant', 'tx', 'certificate']);

const PATTERN = /^(?:\/(?:[a-z0-9-]+|:[a-zA-Z]+))+$/;
const routes = [];
const firstSegment = (path) => path.split('/')[1] ?? '';
const bare = (hash) => String(hash).replace(/^#/, '').split('?')[0];

/**
 * Add a page.
 * @param {{path: string, name: string, title: string, navLabel?: string, render: Function, stop?: Function}} route
 *   path: '/name' or '/name/:param' (a path with a parameter gets no nav link). render(ctx, {path, params, query}) returns
 *   a node synchronously, starting with its own h2#view-title (tabindex -1): the registry adds no heading of its own.
 *   navLabel is the nav link text (default: title). stop() runs on navigation and reconnect.
 */
export function registerRoute({ path, name, title, navLabel = title, render, stop = null }) {
  if (typeof path !== 'string' || !PATTERN.test(path)) throw new TypeError('route path must look like /name or /name/:param');
  if (RESERVED.includes(firstSegment(path)) || firstSegment(path).startsWith(':')) throw new TypeError('route path is taken by a built-in page');
  if (typeof name !== 'string' || !name || typeof title !== 'string' || !title || typeof render !== 'function') throw new TypeError('route needs name, title and render');
  if (typeof navLabel !== 'string' || !navLabel) throw new TypeError('route navLabel must be a non-empty string');
  if (routes.some((r) => r.path === path || r.name === name)) throw new TypeError('route already registered');
  routes.push(Object.freeze({ path, name, title, navLabel, render, stop }));
}

/** The registered pages, in nav order (a copy). */
export function listExtraRoutes() {
  return [...routes];
}

/** @returns {{route: object, params: object} | null} */
export function matchExtraRoute(path) {
  if (typeof path !== 'string' || path.length > 512) return null;
  const parts = path.split('/');
  for (const route of routes) {
    const want = route.path.split('/');
    if (want.length !== parts.length) continue;
    const params = {};
    const ok = want.every((w, i) => {
      if (!w.startsWith(':')) return w === parts[i];
      params[w.slice(1)] = parts[i];
      return parts[i] !== '';
    });
    if (ok) return { route, params };
  }
  return null;
}

/**
 * For parseRoute: a registered page, the not-found page, or null (leave it to the built-ins, including the list and
 * plain anchors such as #main). Held back, a registered page is not found, like any unknown address. app.js passes no
 * `published`; tests do.
 */
export function resolveRoute(path, query, published = PUBLISH_EXTRA_PAGES) {
  const match = published ? matchExtraRoute(path) : null;
  if (!match && (!path.startsWith('/') || RESERVED.includes(firstSegment(path)))) return null;
  return { name: 'extra', path, query, match };
}

/** A clear "no such page" state. The path is not repeated: whatever was in the address stays in the address bar only. */
export function renderNotFound(_path) {
  const home = el('a', { text: 'Go to the bond list' });
  home.setAttribute('href', '#/');
  return el('div', { class: 'route-missing' },
    el('h2', { id: 'view-title', tabindex: '-1', text: 'No such page' }),
    el('p', { class: 'banner banner-amber', role: 'alert', text: 'This address does not match any page of this client.' }),
    el('p', {}, home),
  );
}

/** Draw what resolveRoute returned. A page that fails to draw shows an error instead of taking the router down. */
export function renderRouted(route, ctx) {
  if (!route.match) return renderNotFound(route.path);
  const { route: page, params } = route.match;
  try {
    const node = page.render(ctx, { path: route.path, params, query: route.query });
    if (!node || typeof node.then === 'function') throw new TypeError('render must return a node');
    return node;
  } catch (_) {
    return el('div', {},
      el('h2', { id: 'view-title', tabindex: '-1', text: page.title }),
      el('p', { class: 'banner banner-red', role: 'alert', text: 'This page could not be drawn. Press "Refresh from chain" to retry.' }),
    );
  }
}

/** Nav links for the registered pages, the current one marked aria-current="page". */
export function extraNavLinks(currentPath = '') {
  return routes.filter((r) => !r.path.includes(':')).map((r) => {
    const a = el('a', { text: r.navLabel });
    const href = '#' + r.path;
    a.setAttribute('href', href);
    if (r.path === currentPath) a.setAttribute('aria-current', 'page');
    return a;
  });
}

/** Mark the current link in an existing nav and append the extra links to it (none while the pages are held back). */
export function addExtraNav(nav, hash, published = PUBLISH_EXTRA_PAGES) {
  const path = bare(hash) || '/';
  const current = '#' + path;
  for (const a of Array.from(nav.children)) {
    if (typeof a.getAttribute === 'function' && a.getAttribute('href') === current) a.setAttribute('aria-current', 'page');
  }
  for (const a of published ? extraNavLinks(path) : []) append(nav, [' | ', a]);
  return nav;
}

/** Stop every registered page (timers, answers still on the way). */
export function stopExtraRoutes() {
  for (const r of routes) {
    try {
      if (r.stop) r.stop();
    } catch (_) {
      // one page failing to stop must not leave the others running
    }
  }
}

/* ------------------------------------------------------------------ the pages: one entry each */

registerRoute({ path: '/account', name: 'account', title: 'Account ledger', stop: stopAccountViews, render: (ctx, m) => renderAccount(ctx, { account: m.query?.get('account') }) });
registerRoute({ path: '/deadlines', name: 'deadlines', title: 'Deadlines', stop: stopDeadlinesViews, render: (ctx, m) => renderDeadlines(ctx, { bondId: m.query?.get('bond') }) });
registerRoute(discoverRoute);
registerRoute(prepareRoute);
registerRoute(createRoute);
registerRoute(extensionsRoute);
registerRoute(verifyRoute);
registerRoute(exportRoute);
