// routes-e2e.mjs - the extra pages of client/js/routes.js in a real headless Chromium against a local anvil node
// (TEST ONLY). A local chain and a browser: no wallet, no public network. Not part of `node --test` by itself;
// tools/browser-routes.e2e.test.mjs runs it once.
//
//   export PATH="$HOME/.foundry/bin:$PATH"; forge build; node client/e2e/routes-e2e.mjs [screenshot.png]
//
// Optional environment variables (the first two as in client/e2e/e2e.mjs):
//   PLAYWRIGHT_MODULE       module specifier or path to playwright (default: 'playwright')
//   CHROME_EXECUTABLE_PATH  path to Chrome / Chromium (falls back to a system Chrome if the default launch fails)
//   E2E_NO_SANDBOX=1        pass --no-sandbox (also used under CI, as root, or when a sandboxed launch fails)
//   POPPER_CLIENT_DIR       the client directory to copy (default: the checkout's client/)
//
// Only a temporary COPY of the client is ever changed. If the copy's app.js does not import ./routes.js yet, the hook
// documented at the top of js/routes.js is applied to the copy; if one of its anchors is gone the run stops and says the
// hook documentation is stale. The free-port, seeding, tiers pinning, endpoint proxy and browser launch patterns come from
// client/e2e/e2e.mjs, which is a script with side effects and so cannot be imported.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { createRequire } from 'node:module';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { foundryTestEnv } from '../../tools/lib/test-env.mjs';
import { isMain } from '../../tools/lib/is-main.mjs';
import { selector, encodeCall, decodeOutputs } from '../js/abi.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { CREDIT_ABI } from '../js/account.js';
import { commitHashLocal, proofDigestOf } from '../js/commit.js';
import { hexToBytes } from '../js/bytes.js';
import { formatTimestamp, formatUnits, rawUnits } from '../js/format.js';
import { STATE, stateName } from '../js/metrics.js';
import { DEFAULT_MAX_SKIM_ELAPSED } from '../js/actions.js';

const HELP = `routes-e2e: drive the pages of client/js/routes.js in headless Chromium against a local anvil node (test only).

  node client/e2e/routes-e2e.mjs [screenshot.png]

A screenshot path gives one PNG per page: <path>-<route>.png. Exit 0 only when every check passed (a line starting with
KNOWN GAP does not fail the run). Needs forge build, anvil, cast, Playwright and a Chromium binary.
Environment: PLAYWRIGHT_MODULE, CHROME_EXECUTABLE_PATH, E2E_NO_SANDBOX=1, POPPER_CLIENT_DIR.
It changes only a temporary copy of the client and sends nothing from the browser.
In no audit wave: needs an owner decision before real use.`;

const MAIN = isMain(import.meta.url);
const args = MAIN ? process.argv.slice(2) : [];
if (args.includes('--help') || args.includes('-h')) {
  console.log(HELP);
  process.exit(0);
}
if (args.length > 1 || args.some((a) => a.startsWith('-') || !a.endsWith('.png'))) {
  console.error('routes-e2e: expected at most one argument, a .png path (see --help)');
  process.exit(2);
}

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');
const CLIENT = resolve(process.env.POPPER_CLIENT_DIR || join(repo, 'client'));
const SHOT = args[0] ? resolve(args[0]) : null;
const ENV = foundryTestEnv();
/** Anvil's default account 0 (the seeded claimant), public knowledge and worthless outside a local node. Setup only. */
const CLAIMANT_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
const SENDING = /^(eth_send|eth_sign|personal_|wallet_)/;
const UNREADABLE = '(unreadable request body)';

/* ---------------------------------------------------------------- checks */

let passes = 0;
let failures = 0;
const gaps = [];
const log = (...a) => console.log(...a);
const check = (cond, name, detail = '') => {
  if (cond) {
    passes++;
    log('PASS ', name);
  } else {
    failures++;
    log('FAIL ', name, detail);
  }
  return !!cond;
};
/**
 * A check that fails today because of a defect in a view, which this package may not edit. It is reported and does not fail
 * the run. When it starts to pass, turn the call into check().
 */
const knownGap = (cond, name, detail = '') => {
  if (cond) return check(true, name + ' (this known gap no longer reproduces: make it a plain check)');
  gaps.push(name);
  log('KNOWN GAP', name, detail);
  return false;
};

/* ---------------------------------------------------------------- processes, servers, cleanup */

const children = [];
const servers = [];
const tmpDirs = [];
let browser = null;

function cleanup() {
  for (const s of servers) {
    try {
      s.closeAllConnections?.();
      s.close();
    } catch (_) {}
  }
  for (const c of children) {
    try {
      c.kill('SIGTERM'); // only processes this script started
    } catch (_) {}
  }
  for (const d of tmpDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch (_) {}
  }
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    console.error('routes-e2e: interrupted');
    try {
      await browser?.close();
    } catch (_) {}
    cleanup();
    process.exit(1);
  });
}

const freePort = () => new Promise((res, rej) => {
  const s = createNetServer().on('error', rej);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

const listen = (srv) => new Promise((res, rej) => {
  srv.once('error', rej);
  srv.listen(0, '127.0.0.1', () => {
    servers.push(srv);
    res(`http://127.0.0.1:${srv.address().port}`);
  });
});

async function waitFor(fn, what, ms = 20000) {
  const t0 = Date.now();
  for (;;) {
    try {
      if (await fn()) return;
    } catch (_) {}
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for ' + what);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function rpc(url, method, params = []) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(method + ': ' + JSON.stringify(j.error));
  return j.result;
}

const cast = (...a) => execFileSync('cast', a, { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json' };

/** Serve a directory with the page's own Content-Security-Policy (read from its index.html) also sent as a header. */
function staticServer(dir) {
  const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(readFileSync(join(dir, 'index.html'), 'utf8'));
  if (!meta) throw new Error('client/index.html has no Content-Security-Policy meta tag');
  const headers = { 'content-security-policy': meta[1], 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
  return listen(createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (path === '/favicon.ico') return res.writeHead(204, headers).end();
    const file = normalize(join(dir, path === '/' ? 'index.html' : path));
    if (!file.startsWith(dir + sep)) return res.writeHead(404, headers).end();
    let body;
    try {
      body = readFileSync(file);
    } catch (_) {
      return res.writeHead(404, headers).end();
    }
    res.writeHead(200, { ...headers, 'content-type': MIME[extname(file)] || 'application/octet-stream' });
    return res.end(body);
  }));
}

/** The second endpoint: forwards to anvil, records every method, and changes answers only while `tamper` is set. */
function forwarder(upstream) {
  const state = { methods: [], tamper: null, tampered: 0 };
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST' };
  const srv = createServer((req, res) => {
    if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      try {
        const parsed = JSON.parse(body);
        const reqs = Array.isArray(parsed) ? parsed : [parsed];
        const out = await Promise.all(reqs.map(async (r) => {
          state.methods.push(r.method);
          const resp = await (await fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(r) })).json();
          if (state.tamper && state.tamper(r, resp)) state.tampered++;
          return resp;
        }));
        res.writeHead(200, { 'content-type': 'application/json', ...cors });
        res.end(JSON.stringify(Array.isArray(parsed) ? out : out[0]));
      } catch (_) {
        res.writeHead(502, cors).end();
      }
    });
    return undefined;
  });
  return listen(srv).then((url) => ({ url, state }));
}

/* ---------------------------------------------------------------- the route hook, applied to the copy only */

const STALE = 'the route hook documentation at the top of client/js/routes.js is stale: ';
/** The code lines of that comment, as they stand today. */
const HOOK_LINES = [
  "import { resolveRoute, renderRouted, addExtraNav, stopExtraRoutes } from './routes.js';",
  'const x = resolveRoute(path, q); if (x) return x;',
  'stopExtraRoutes();',
  'stopExtraRoutes();',
  "return addExtraNav(el('nav', ...), location.hash);",
  "} else if (route.name === 'extra') { page.append(renderRouted(route, ctx));",
];

function applyHook(dir) {
  const appPath = join(dir, 'js', 'app.js');
  let app = readFileSync(appPath, 'utf8');
  if (/^import\s[^;]*from '\.\/routes\.js';/m.test(app)) {
    log('app.js already wired');
    return;
  }
  const documented = readFileSync(join(dir, 'js', 'routes.js'), 'utf8').split('\n').filter((l) => l.startsWith('//        ')).map((l) => l.slice(2).trim());
  if (documented.join('\n') !== HOOK_LINES.join('\n')) throw new Error(STALE + 'its code lines are not the ones this script knows');
  const swap = (anchor, replacement, what) => {
    if (app.split(anchor).length !== 2) throw new Error(STALE + `app.js no longer has exactly one "${what}" anchor`);
    app = app.replace(anchor, () => replacement);
  };
  const importAnchor = "import { renderTx, stopTxViews } from './views-tx.js';\n";
  swap(importAnchor, importAnchor + HOOK_LINES[0] + '\n', 'views-tx.js import');
  const listAnchor = "  const p = /^[1-9][0-9]{0,9}$/.test(q.get('page') || '')";
  swap(listAnchor, `  ${HOOK_LINES[1]}\n${listAnchor}`, 'parseRoute list fallback');
  const renderStop = '  stopTxViews(); // leaving (or redrawing) the transaction page ends its auto-refresh\n';
  swap(renderStop, renderStop + '  stopExtraRoutes();\n', 'renderRoute stopTxViews()');
  const connectStop = '  stopTxViews();\n  carry.hold(';
  swap(connectStop, '  stopTxViews();\n  stopExtraRoutes();\n  carry.hold(', 'startConnect stopTxViews()');
  const nav = /^ {2}return (el\('nav', \{ 'aria-label': 'Sections'.*\));$/m.exec(app);
  if (!nav) throw new Error(STALE + 'app.js sectionNav() no longer returns the <nav> on one line');
  swap(nav[0], `  return addExtraNav(${nav[1]}, location.hash);`, 'sectionNav return');
  const lastBranch = '    } else {\n      await renderListInto(page, ctx, route.page);';
  swap(lastBranch, `    ${HOOK_LINES[5]}\n${lastBranch}`, 'renderRoute final list branch');
  writeFileSync(appPath, app);
  log('app.js patched in the temporary copy with the hook from routes.js');
}

/* ---------------------------------------------------------------- browser */

function loadChromium() {
  const spec = process.env.PLAYWRIGHT_MODULE || 'playwright';
  try {
    return createRequire(import.meta.url)(spec).chromium;
  } catch (err) {
    throw new Error(`cannot load Playwright module "${spec}": ${err.message}`);
  }
}

async function launchBrowser() {
  const chromium = loadChromium();
  const noSandbox = Boolean(process.env.CI) || process.env.E2E_NO_SANDBOX === '1' || process.getuid?.() === 0;
  const tryLaunch = async (executablePath) => {
    const opts = { headless: true, ...(executablePath ? { executablePath } : {}) };
    if (noSandbox) return chromium.launch({ ...opts, args: ['--no-sandbox'] });
    try {
      return await chromium.launch(opts);
    } catch (_) {
      return chromium.launch({ ...opts, args: ['--no-sandbox'] });
    }
  };
  if (process.env.CHROME_EXECUTABLE_PATH) return tryLaunch(process.env.CHROME_EXECUTABLE_PATH);
  try {
    return await tryLaunch(undefined);
  } catch (first) {
    for (const p of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter((x) => existsSync(x))) {
      try {
        return await tryLaunch(p);
      } catch (_) {}
    }
    throw first;
  }
}

/** Everything the pages did, over the whole run. */
const seen = { methods: [], foreign: [], requests: 0, ethereumReads: 0 };

/** A fresh context and page: nothing saved, every request, error and violation recorded. */
async function openPage(env, hash, viewport = DESKTOP) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1, acceptDownloads: true });
  await context.addInitScript(() => {
    window.__violations = [];
    window.__ethereumReads = 0;
    document.addEventListener('securitypolicyviolation', (e) => window.__violations.push(e.violatedDirective + ' ' + e.blockedURI));
    Object.defineProperty(window, 'ethereum', { configurable: false, get: () => void window.__ethereumReads++ });
  });
  const problems = [];
  let inflight = 0;
  let quietSince = Date.now();
  const rpcOrigins = [env.rpcUrl, env.fwd.url];
  context.on('request', (r) => {
    inflight++;
    seen.requests++;
    const url = r.url();
    const origin = url.startsWith('blob:') ? new URL(url.slice(5)).origin : new URL(url).origin;
    if (origin !== env.base && !rpcOrigins.includes(origin)) seen.foreign.push(url.slice(0, 120));
    if (rpcOrigins.includes(origin) && r.method() === 'POST') {
      try {
        const body = JSON.parse(r.postData());
        for (const call of Array.isArray(body) ? body : [body]) seen.methods.push(String(call.method));
      } catch (_) {
        seen.methods.push(UNREADABLE);
      }
    }
  });
  const done = () => {
    inflight--;
    quietSince = Date.now();
  };
  context.on('requestfinished', done);
  context.on('requestfailed', done);
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' || /Content Security Policy/i.test(m.text())) problems.push('console: ' + m.text());
  });
  page.on('websocket', (w) => seen.foreign.push(w.url()));

  /** No request in flight for a moment, and the page has painted. */
  const settle = async () => {
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await waitFor(() => inflight <= 0 && Date.now() - quietSince > 200, 'the page to go quiet');
  };
  const close = async (label) => {
    const state = await page.evaluate(() => ({ violations: window.__violations, reads: window.__ethereumReads }));
    seen.ethereumReads += state.reads;
    check(problems.length === 0, `${label}: no page error and no console error`, problems.join(' | '));
    check(state.violations.length === 0, `${label}: no securitypolicyviolation`, state.violations.join(' | '));
    await context.close();
  };
  const q = new URLSearchParams({ rpc: env.rpcUrl, rpc2: env.fwd.url, registry: env.seed.registry, chain: '31337' });
  await page.goto(`${env.base}/index.html?${q}${hash}`);
  await page.waitForSelector('#main h2#view-title');
  await settle();
  return { page, settle, close, problems };
}

/* ---------------------------------------------------------------- keyboard */

const focusLost = (page) => page.evaluate(() => !document.activeElement || document.activeElement === document.body);
const isFocused = (page, sel) => page.evaluate((s) => document.activeElement === document.querySelector(s), sel);

/** Press Tab until `sel` has the focus, the way a keyboard user gets there. */
async function tabTo(view, sel) {
  for (let i = 0; i < 150; i++) {
    if (await isFocused(view.page, sel)) return;
    await view.page.keyboard.press('Tab');
  }
  throw new Error('Tab never reaches ' + sel);
}

async function typeInto(view, sel, text) {
  await tabTo(view, sel);
  await view.page.keyboard.press('Control+A');
  await view.page.keyboard.insertText(text);
}

/** Choose a value of a closed <select> with the arrow keys. */
async function chooseByKeys(view, sel, value) {
  await tabTo(view, sel);
  const now = () => view.page.$eval(sel, (e) => ({ value: e.value, index: e.selectedIndex }));
  const want = await view.page.$eval(sel, (e, v) => [...e.options].findIndex((o) => o.value === v), value);
  if (want < 0) throw new Error(`${sel} has no option ${value}`);
  for (let i = 0; i < 40; i++) {
    const at = await now();
    if (at.value === value) return;
    await view.page.keyboard.press(at.index < want ? 'ArrowDown' : 'ArrowUp');
  }
  throw new Error(`the arrow keys never reach ${value} in ${sel}`);
}

/** Tab to a control, press Enter or Space, wait, and require that the focus did not fall to the body. */
async function act(view, sel, key, label) {
  await tabTo(view, sel);
  await view.page.keyboard.press(key);
  await view.settle();
  check(!(await focusLost(view.page)), `${label}: focus stays on the page after ${key}`);
}

/** Mark the Tab stops of #main in document order and say what they are. A radio group is one stop. */
const markControls = (page) => page.evaluate(() => {
  const all = [...document.querySelectorAll('#main :is(a[href], button, input, select, textarea, summary, [tabindex])')];
  const shown = all.filter((e) => e.getAttribute('tabindex') !== '-1' && !e.disabled && e.getClientRects().length && e.checkVisibility({ visibilityProperty: true }));
  const usable = shown.filter((e) => {
    if (e.type !== 'radio' || !e.name) return true;
    const group = shown.filter((o) => o.type === 'radio' && o.name === e.name && o.form === e.form);
    return e === (group.find((o) => o.checked) || group[0]);
  });
  usable.forEach((e, i) => e.setAttribute('data-kb', String(i)));
  return usable.map((e) => ({ tag: e.tagName.toLowerCase(), type: e.getAttribute('type') || '', name: e.id || (e.textContent || '').trim().slice(0, 40), tabindex: Number(e.getAttribute('tabindex') || 0) }));
});

/** Tab from the top of #main must visit every control once, in document order. */
async function tabOrder(view, label) {
  const controls = await markControls(view.page);
  await view.page.evaluate(() => document.querySelector('#main').focus());
  const visited = [];
  for (let i = 0; i < controls.length; i++) {
    await view.page.keyboard.press('Tab');
    visited.push(await view.page.evaluate(() => document.activeElement?.getAttribute('data-kb') ?? '-'));
  }
  const want = controls.map((_, i) => String(i));
  check(visited.join() === want.join() && controls.every((c) => c.tabindex <= 0),
    `${label}: Tab reaches all ${controls.length} controls in document order`, `visited ${visited.join()} of ${controls.map((c) => c.name).join(', ')}`);
  return controls;
}

/**
 * Every button, tick box, radio group and summary answers its key (an arrow for a radio group, else
 * Enter or Space), and the focus is not lost.
 */
async function activateAll(view, controls, label) {
  await view.page.evaluate(() => {
    window.__clicked = [];
    document.addEventListener('click', (e) => window.__clicked.push(e.target.getAttribute?.('data-kb')), true);
  });
  let buttons = 0;
  for (const [i, c] of controls.entries()) {
    const radio = c.tag === 'input' && c.type === 'radio';
    const box = c.tag === 'input' && (c.type === 'checkbox' || radio);
    if (!(box || c.tag === 'button' || c.tag === 'summary')) continue;
    const sel = `[data-kb="${i}"]`;
    if (!(await view.page.$(sel))) {
      log(`note: ${label}: "${c.name}" was redrawn away before it could be pressed`);
      continue;
    }
    // Space for tick boxes; buttons take both in turn.
    const key = radio ? 'ArrowDown' : box || buttons++ % 2 ? 'Space' : 'Enter';
    const before = box ? await view.page.$eval(sel, (e) => e.checked) : null;
    await act(view, sel, key, `${label} "${c.name}"`);
    const worked = box
      ? await view.page.$eval(sel, (e, b) => e.checked !== b, before)
      : await view.page.evaluate((n) => window.__clicked.includes(n), String(i));
    check(worked, `${label}: ${key} activates "${c.name}"`);
    if (box) await view.page.keyboard.press(radio ? 'ArrowUp' : 'Space'); // put it back
  }
}

async function noOverflow(view, label) {
  const before = view.page.viewportSize();
  await view.page.setViewportSize(PHONE);
  await view.settle();
  const r = await view.page.evaluate(() => {
    const width = document.scrollingElement.scrollWidth;
    const wide = [...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > window.innerWidth + 1 && !e.closest('.table-wrap'));
    return { width, first: wide.slice(0, 3).map((e) => e.tagName.toLowerCase() + (e.id ? '#' + e.id : e.className ? '.' + e.className : '')) };
  });
  check(r.width <= PHONE.width, `${label}: no horizontal overflow at 390x844`, `scrollWidth ${r.width}, wide: ${r.first.join(', ')}`);
  await view.page.setViewportSize(before);
}

/* ---------------------------------------------------------------- what the node says */

const fnOf = (name) => REGISTRY_ABI.find((f) => f.name === name);
const nodeCall = async (env, fn, a, to = env.seed.registry) => decodeOutputs(fn, await rpc(env.rpcUrl, 'eth_call', [{ to, data: encodeCall(fn, a) }, 'latest']))[0];
const nodeBond = (env, id) => nodeCall(env, fnOf('getBond'), [BigInt(id)]);

/** A tamper function: flip the lowest bit of word `word` in the answer to calls whose data starts with `prefix`. */
const flip = (prefix, word) => (r, resp) => {
  if (r.method !== 'eth_call' || !String(r.params[0].data).startsWith(prefix) || typeof resp.result !== 'string') return false;
  const pos = 2 + word * 64 + 63;
  resp.result = resp.result.slice(0, pos) + (parseInt(resp.result[pos], 16) ^ 1).toString(16) + resp.result.slice(pos + 1);
  return true;
};
/** getBond answers one tuple; word 0 is its offset. */
const bondWord = (field) => 1 + fnOf('getBond').outputs[0].components.findIndex((c) => c.name === field);
const bondPrefix = (id) => selector(fnOf('getBond')) + id.toString(16).padStart(64, '0');

const text = (view, sel) => view.page.$eval(sel, (e) => e.textContent);
const waitText = (view, sel, re, what) => view.page.waitForFunction(([s, src]) => new RegExp(src).test(document.querySelector(s)?.textContent || ''), [sel, re.source], { timeout: 20000 })
  .catch(() => { throw new Error('timeout waiting for ' + what); });

async function download(view, sel, key = 'Enter') {
  await tabTo(view, sel);
  const [d] = await Promise.all([view.page.waitForEvent('download'), view.page.keyboard.press(key)]);
  return JSON.parse(readFileSync(await d.path(), 'utf8'));
}

/** Give the nth element matching `sel` in #main an id-like mark, so tabTo can aim at it. */
async function mark(view, sel, textIs, name) {
  const found = await view.page.evaluate(([s, t, n]) => {
    const hits = [...document.querySelectorAll('#main ' + s)].filter((e) => !t || e.textContent === t);
    hits.forEach((e, i) => e.setAttribute('data-mark', n + i));
    return hits.length;
  }, [sel, textIs, name]);
  return Array.from({ length: found }, (_, i) => `[data-mark="${name}${i}"]`);
}

const sameTx = (a, b) => !!a && !!b && a.to.toLowerCase() === b.to.toLowerCase() && a.data.toLowerCase() === b.data.toLowerCase() && String(a.value) === String(b.value);
const tool = (env, script, a) => JSON.parse(execFileSync(process.execPath, [join(repo, 'tools', script), ...a, '--json'], { cwd: repo, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
const cliExport = (env, action, a) => tool(env, 'popper-tx.mjs', ['export', action, '--registry', env.seed.registry, '--chain', '31337', ...a]);

/** How the client words two endpoints that do not agree (sources.js and the pages). */
const DISAGREES = /disagree|return(ed)? different/i;

/**
 * The second endpoint changes one answer after the page connected honestly: the page must show a red disagreement and none
 * of `values` (what either side would have shown).
 */
async function hostile(env, { name, startHash, tamper, drive, values }) {
  const view = await openPage(env, startHash);
  env.fwd.state.tamper = tamper;
  env.fwd.state.tampered = 0;
  try {
    await drive(view);
    await view.settle();
    check(env.fwd.state.tampered > 0, `${name} hostile: the second endpoint did change an answer`);
    const main = await text(view, '#main');
    const red = await view.page.$$eval('#main .banner-red', (es) => es.map((e) => e.textContent).join(' '));
    check(DISAGREES.test(red), `${name} hostile: the disagreement is shown as an error`, main.slice(0, 300));
    const leaked = values.filter((v) => main.includes(v));
    check(leaked.length === 0 && (await view.page.$$('#main pre.tx-data')).length === 0, `${name} hostile: no data from either side`, leaked.join(', '));
    check(/CONNECTION: RED/.test(await text(view, '#status')), `${name} hostile: the connection verdict turns red`);
    check(!(await focusLost(view.page)), `${name} hostile: focus stays on the page`);
  } finally {
    env.fwd.state.tamper = null;
  }
  await view.close(`${name} hostile`);
}

/* ---------------------------------------------------------------- per-route data checks, by route name */

/**
 * validateSettings lower-cases the registry, and views-account.js / views-prepare.js hand it to the transaction builder as
 * it is, so every export there warns that the registry has no checksum, whatever the user typed. Flip to check() once fixed.
 */
const registryWarning = async (view, sel, route) => knownGap(!/Registry has no EIP-55 checksum/.test(await text(view, sel)),
  `${route}: the export does not warn about the checksum of the connected registry`, 'shows "Registry has no EIP-55 checksum"');

const DATA = {
  async account(env, view) {
    const { seed } = env;
    const account = seed.claimant; // the setup harvested bond 1
    const share = await nodeCall(env, CREDIT_ABI.shareCredits, [seed.vaultA, account]);
    const eth = await nodeCall(env, CREDIT_ABI.ethCredits, [account]);
    check(share > 0n, 'account: the claimant has a share credit to look at', String(share));
    await typeInto(view, '#acct-address', account);
    await act(view, '.account-form button[type="submit"]', 'Enter', 'account "Show credits"');
    await waitText(view, '#acct-live', /^Done/, 'the account ledger');
    const rows = await view.page.$$eval('#acct-out .kv', (es) => es.map((e) => [e.querySelector('dt').textContent, e.querySelector('dd').textContent]));
    const shares = rows.filter(([k]) => k.startsWith('Share credit')).map(([, v]) => v);
    check(shares.length === 1 && shares[0] === rawUnits(share), 'account: the share credit is the one the node returns', `${shares} != ${share}`);
    const ethRow = rows.find(([k]) => k === 'ETH credit')?.[1] || '';
    check(ethRow.includes(`raw ${rawUnits(eth)} wei`), 'account: the ETH credit is the one the node returns', ethRow);
    const [build] = await mark(view, 'button', 'Build unsigned withdrawShares', 'wd');
    await act(view, build, 'Space', 'account "Build unsigned withdrawShares"');
    await registryWarning(view, '#acct-out', 'account');
    const [json] = await mark(view, 'button', 'Download JSON', 'wj');
    const got = await download(view, json);
    check(sameTx(got, cliExport(env, 'withdrawShares', ['--vault', seed.vaultA, '--to', account, '--amount', String(share)])),
      'account: the withdrawal export equals popper-tx export', JSON.stringify(got));
    await hostile(env, {
      name: 'account',
      startHash: '#/account',
      tamper: flip(selector(CREDIT_ABI.shareCredits), 0),
      values: [rawUnits(share), rawUnits(share ^ 1n)],
      drive: async (v) => {
        await typeInto(v, '#acct-address', account);
        await act(v, '.account-form button[type="submit"]', 'Enter', 'account hostile');
        await waitText(v, '#acct-live', /Nothing is shown|^Done/, 'the hostile account answer');
      },
    });
  },

  async deadlines(env, view) {
    const { seed } = env;
    await waitText(view, '#dl-live', /^Done/, 'the deadlines');
    const want = new Map();
    const live = new Set();
    for (let id = 1n; id <= BigInt(seed.bondCount); id++) {
      const b = await nodeBond(env, id);
      if (b.state !== STATE.ACTIVE && b.state !== STATE.UNBONDING) continue;
      live.add(String(id));
      const put = (label, at) => want.set(`#${id} ${label}`, formatTimestamp(at));
      put('Skim window full', b.lastSkimAt + DEFAULT_MAX_SKIM_ELAPSED);
      if (b.unbondReadyAt > 0n) put('Unbond timelock ends', b.unbondReadyAt);
      if (b.holdUntil > 0n) put('Challenge hold until', b.holdUntil);
      if (b.challengeDeadline > 0n) put('Challenge deadline', b.challengeDeadline);
      if (b.state === STATE.UNBONDING) put('settle() first callable', (b.unbondReadyAt > b.holdUntil ? b.unbondReadyAt : b.holdUntil) + 1n);
    }
    const tableRows = () => view.page.$$eval('#dl-bond-out tbody tr', (es) => es.map((tr) => [...tr.children].map((c) => c.textContent)));
    const got = new Map((await tableRows()).map((r) => [`${r[0]} ${r[1]}`, r[2]]));
    const wrong = [...want].filter(([k, v]) => got.get(k) !== v).map(([k, v]) => `${k}: page ${got.get(k)} node ${v}`);
    check(want.size > live.size && wrong.length === 0, `deadlines: ${want.size} deadline times match the node`, wrong.slice(0, 4).join('; '));
    check(got.size === want.size, 'deadlines: no row the node gives no reason for', `${got.size} rows, expected ${want.size}`);

    // The seeded hunter commit on bond 3 (the hash is computed here; proof and salt are never typed into the page).
    const proofHex = '0x' + Buffer.from(seed.falsifyProof).toString('hex');
    const hash = commitHashLocal({ chainId: 31337n, registry: seed.registry, bondId: 3n, hunter: seed.hunter, proofDigest: proofDigestOf(hexToBytes(proofHex), seed.falsifySalt), salt: seed.falsifySalt });
    const commit = await nodeCall(env, fnOf('getCommit'), [seed.hunter, hash]);
    const maturity = await nodeCall(env, fnOf('COMMIT_MATURITY'), []);
    const window_ = await nodeCall(env, fnOf('REVEAL_WINDOW'), []);
    check(commit.committedAt > 0n, 'deadlines: the seeded commit is found on the node');
    await typeInto(view, '#dl-hunter', seed.hunter);
    await typeInto(view, '#dl-hash', hash);
    await act(view, '.deadlines-commit button[type="submit"]', 'Enter', 'deadlines "Show commit deadlines"');
    await waitText(view, '#dl-commit-out', /Reveal deadline/, 'the commit deadlines');
    const commitRows = await view.page.$$eval('#dl-commit-out tbody tr', (es) => es.map((tr) => [...tr.children].map((c) => c.textContent)));
    check(commitRows.length === 2 && commitRows[0][2] === formatTimestamp(commit.committedAt + maturity) && commitRows[1][2] === formatTimestamp(commit.committedAt + maturity + window_),
      'deadlines: the commit times match the node', JSON.stringify(commitRows));
    const [save] = await mark(view, 'button', 'Download JSON', 'dl');
    const doc = await download(view, save, 'Space');
    const unix = (doc.deadlines || []).filter((d) => d.scope === 'bond' && d.key === 'unbond-ready').map((d) => d.bondId + ':' + d.unix);
    const b2 = await nodeBond(env, 2n);
    check(doc.crossChecked === true && unix.includes('2:' + b2.unbondReadyAt), 'deadlines: the download holds the same deadlines, marked cross-checked', unix.join());

    await hostile(env, {
      name: 'deadlines',
      startHash: '#/tx', // a page that reads no bond, so the changed answer is first seen by the deadlines page
      tamper: flip(bondPrefix(2n), bondWord('unbondReadyAt')),
      values: [formatTimestamp(b2.unbondReadyAt), formatTimestamp(b2.unbondReadyAt ^ 1n)],
      drive: async (v) => {
        const [link] = await mark(v, 'a', 'Deadlines', 'nav');
        await tabTo(v, link);
        await v.page.keyboard.press('Enter');
        await waitText(v, '#main', /Nothing is shown|Done/, 'the hostile deadlines answer');
      },
    });
  },

  async discover(env, view) {
    const { seed } = env;
    const scan = '.discover > .actions button';
    await act(view, scan, 'Enter', 'discover "Scan newest bonds"');
    await waitText(view, '.discover', /Scan finished/, 'the scan');
    const tableRows = () => view.page.$$eval('.discover table.bonds tbody tr', (es) => es.map((tr) => [...tr.children].map((c) => c.textContent)));
    const bonds = new Map();
    for (let id = 1n; id <= BigInt(seed.bondCount); id++) bonds.set(`#${id}`, await nodeBond(env, id));
    const rows = await tableRows();
    check(rows.length === bonds.size, `discover: all ${bonds.size} seeded bonds are listed`, String(rows.length));
    const wrong = rows.filter((r) => {
      const b = bonds.get(r[0]);
      const record = b && { [STATE.ACTIVE]: 'not falsified so far', [STATE.UNBONDING]: 'not falsified so far', [STATE.FALSIFIED]: 'falsified', [STATE.WITHDRAWN]: 'closed without being falsified' }[b.state];
      return !b || r[1] !== stateName(b.state) || !r[2].startsWith(formatUnits(b.principalAssets, 6) + ' ') || !r[6].startsWith(formatUnits(b.commitDepositWei, 18, 6) + ' ') || r.at(-1) !== record;
    });
    check(wrong.length === 0, 'discover: state, principal, commit deposit and record match the node', JSON.stringify(wrong.slice(0, 2)));
    check(/scanned bond ids 1 to 11 of 11/.test(await text(view, '.disc-coverage')), 'discover: the coverage line says what was scanned');
    await chooseByKeys(view, '#disc-state', 'unbonding');
    const unbonding = [...bonds].filter(([, b]) => b.state === STATE.UNBONDING).map(([k]) => k).sort();
    check((await tableRows()).map((r) => r[0]).sort().join() === unbonding.join(), 'discover: the state filter (arrow keys) keeps the UNBONDING bonds', unbonding.join());
    const [clear] = await mark(view, 'button', 'Clear filters', 'clear');
    await act(view, clear, 'Space', 'discover "Clear filters"');
    check((await tableRows()).length === bonds.size, 'discover: clearing the filters brings every bond back');

    const b3 = bonds.get('#3');
    await hostile(env, {
      name: 'discover',
      startHash: '#/discover',
      tamper: flip(bondPrefix(3n), bondWord('principalAssets')),
      values: [formatUnits(b3.principalAssets, 6) + ' mUSD', formatUnits(b3.principalAssets ^ 1n, 6) + ' mUSD', formatUnits(bonds.get('#1').principalAssets, 6) + ' mUSD'],
      drive: async (v) => {
        await act(v, scan, 'Enter', 'discover hostile');
        await waitText(v, '.discover', /disagree|different|Scan finished/i, 'the hostile scan');
      },
    });
  },

  async prepare(env, view) {
    const { seed } = env;
    const fill = async (v, action) => {
      await chooseByKeys(v, '#prep-action', action);
      await typeInto(v, '#prep-bondId', action === 'settle' ? '4' : '1');
      await typeInto(v, '#prep-signer', seed.claimant);
    };
    const go = '.prepare-view button[type="submit"]';
    await fill(view, 'initiateUnbond');
    await act(view, '#prep-confirm', 'Space', 'prepare confirm box');
    await act(view, go, 'Enter', 'prepare "Prepare"');
    await waitText(view, '#prep-live', /ready below|No transaction/, 'the prepared transaction');
    check(/Simulation did not revert/.test(await text(view, '#prep-out')), 'prepare: the simulation ran against the node');
    const want = cliExport(env, 'initiateUnbond', ['--bond', '1']);
    check((await text(view, '#prep-out pre.tx-data')) === want.data, 'prepare: the call data on screen equals popper-tx export');
    await registryWarning(view, '#prep-out', 'prepare');
    const [json] = await mark(view, 'button', 'Download JSON', 'pj');
    const got = await download(view, json);
    check(sameTx(got, want), 'prepare: to, data and value equal popper-tx export', JSON.stringify(got));

    await fill(view, 'settle'); // bond 4 is UNBONDING but the chain was not warped: settle must revert today
    await act(view, go, 'Enter', 'prepare settle');
    await waitText(view, '#prep-live', /ready below|No transaction/, 'the refused settle');
    check((await view.page.$$('#prep-out pre.tx-data')).length === 0, 'prepare: no transaction for a settle that would revert');
    await act(view, '#prep-anyway', 'Space', 'prepare "Show anyway"');
    check((await text(view, '#prep-out pre.tx-data')) === cliExport(env, 'settle', ['--bond', '4']).data, 'prepare: "Show anyway" gives the same settle call as popper-tx');

    const b1 = await nodeBond(env, 1n);
    await hostile(env, {
      name: 'prepare',
      startHash: '#/prepare',
      tamper: flip(bondPrefix(1n), bondWord('principalAssets')),
      values: [want.data, String(b1.principalAssets), String(b1.principalAssets ^ 1n)],
      drive: async (v) => {
        await fill(v, 'initiateUnbond');
        await act(v, '#prep-confirm', 'Space', 'prepare hostile confirm');
        await act(v, go, 'Enter', 'prepare hostile');
        await waitText(v, '#prep-live', /disagree|different|ready below|No transaction/i, 'the hostile preparation');
      },
    });
  },

  async create(env, view) {
    const { seed } = env;
    const specHash = '0x' + '5a'.repeat(32);
    const terms = { vault: seed.vaultA, verifier: seed.canaryVerifier, specHash, assets: '1000000000', unbondingDays: '30', commitDepositWei: '10000000000000000', minSharesOut: '1' };
    // The hunter holds mock tokens but never approved the registry, so the page must offer approve, then createBond.
    const from = seed.hunter;
    const go = '.create-view form.tx-form button[type="submit"]';
    const fill = async (v) => {
      await typeInto(v, '#cb-canaryHash', seed.canaryHash);
      await act(v, '.claimant-section form button[type="submit"]', 'Enter', 'create "Build"');
      check((await v.page.$eval('#create-claimParams', (e) => e.value)) === seed.canaryHash, 'create: Build fills the claim params');
      for (const [key, value] of Object.entries(terms)) await typeInto(v, '#create-' + key, value);
      await typeInto(v, '#create-from', from);
    };
    await fill(view);
    await act(view, go, 'Enter', 'create "Check and prepare"');
    await waitText(view, '#create-live', /^Checked/, 'the create check');
    // The page never prints the balance, so the hostile run below looks for the parts that only a finished check draws.
    const answer = ['Suggested minimum shares', 'Terms of the bond you are about to create'];
    const honest = await text(view, '#create-out');
    check(answer.every((t) => honest.includes(t)), 'create: an honest check shows the suggested minimum and the terms');
    check((await view.page.$$('#create-out pre.tx-data')).length === 0, 'create: no transaction before the terms are ticked');
    await act(view, '#create-read', 'Space', 'create terms box');
    const cli = tool(env, 'popper-bond.mjs', ['preflight', 'create', '--registry', seed.registry, '--rpc', env.rpcUrl, '--from', from,
      '--vault', terms.vault, '--verifier', terms.verifier, '--claim-params', seed.canaryHash, '--spec-hash', specHash,
      '--unbonding-days', terms.unbondingDays, '--commit-deposit-wei', terms.commitDepositWei, '--assets', terms.assets,
      '--min-shares-out', terms.minSharesOut, '--unsigned']);
    const downloads = await mark(view, 'button', 'Download JSON', 'cj');
    check(downloads.length === 2 && cli.transactions?.length === 2, 'create: approve and createBond, as popper-bond preflight says', `${downloads.length} / ${cli.transactions?.length}`);
    for (const [i, sel] of downloads.entries()) {
      const got = await download(view, sel);
      check(sameTx(got, cli.transactions?.[i]), `create: transaction ${i + 1} equals popper-bond preflight create`, JSON.stringify(got).slice(0, 200));
    }
    const [batchButton] = await mark(view, 'button', 'Download Safe batch (approve + createBond)', 'cs');
    const batch = await download(view, batchButton, 'Space');
    check(batch.transactions?.length === 2 && batch.transactions.every((t, i) => sameTx(t, cli.transactions[i])), 'create: the Safe batch holds the same two calls');

    await hostile(env, {
      name: 'create',
      startHash: '#/create',
      tamper: flip('0x70a08231', 0), // balanceOf(address)
      values: [...answer, cli.transactions[1].data],
      drive: async (v) => {
        await fill(v);
        await act(v, go, 'Enter', 'create hostile');
        await waitText(v, '#create-out', /disagree|different|approve|createBond|blocker/i, 'the hostile create check');
      },
    });
  },
};

/* ---------------------------------------------------------------- run */

async function main() {
  const tmp = mkdtempSync(join(tmpdir(), 'popper-routes-e2e-'));
  tmpDirs.push(tmp);
  const dir = join(tmp, 'client');
  // Follow links: a copied link would lead the writes below back into the directory it points at.
  if (!existsSync(CLIENT)) throw new Error('the client directory to copy does not exist (POPPER_CLIENT_DIR)');
  const from = realpathSync(CLIENT);
  cpSync(from, dir, { recursive: true, dereference: true, filter: (s) => !/^(test|e2e|tools)([\\/]|$)/.test(relative(from, s)) });
  applyHook(dir);
  // The pages under test are whatever the copy registers, so a page added later is covered without an edit here.
  const { listExtraRoutes } = await import(pathToFileURL(join(dir, 'js', 'routes.js')).href);
  const routes = listExtraRoutes().filter((r) => !r.path.includes(':'));
  for (const r of listExtraRoutes()) if (r.path.includes(':')) log(`not opened: ${r.path} (its path needs a parameter)`);
  check(routes.length > 0, 'routes.js registers pages: ' + routes.map((r) => r.path).join(' '));

  browser = await launchBrowser();

  const port = await freePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  execFileSync('anvil', ['--version'], { env: ENV, stdio: 'ignore' }); // a missing binary fails here, where cleanup still runs
  children.push(spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore', env: ENV }));
  await waitFor(() => rpc(rpcUrl, 'eth_chainId'), 'anvil');
  const out = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', rpcUrl, '--broadcast'], { cwd: repo, encoding: 'utf8', env: ENV, maxBuffer: 1 << 26 });
  const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(out)[1]);
  log('seeded', seed.bondCount, 'bonds');
  // Setup, before the baseline below (sent by cast straight to anvil, never by a page): mock tokens for the hunter (the
  // create page's approve path), and a harvest so that one account has a share credit to show.
  const send = (to, signature, ...a) => cast('send', to, signature, ...a, '--gas-limit', '3000000', '--private-key', CLAIMANT_KEY, '--rpc-url', rpcUrl);
  send(seed.asset, 'mint(address,uint256)', seed.hunter, '5000000000');
  send(seed.vaultA, 'simulateYield(uint256)', '50000000000');
  // The registry recognises yield at a capped rate per elapsed second, so let an hour of chain time pass first.
  await rpc(rpcUrl, 'evm_increaseTime', [3600]);
  await rpc(rpcUrl, 'evm_mine');
  send(seed.registry, 'harvestYield(uint256)', '1');

  const hashOf = (a) => cast('keccak', cast('code', a, '--rpc-url', rpcUrl));
  const tiers = JSON.parse(readFileSync(join(dir, 'tiers.json'), 'utf8'));
  writeFileSync(join(dir, 'tiers.json'), JSON.stringify({
    ...tiers,
    registries: [{ name: 'PopperRegistry (local e2e)', codehash: hashOf(seed.registry), chainId: 31337, address: seed.registry, source: 'local e2e', audited: false }],
    vaults: [{ name: 'MockVault A', chainId: 31337, address: seed.vaultA, source: 'test/mocks/MockVault.sol', audited: false }],
  }));
  const env = { rpcUrl, seed, base: await staticServer(dir), fwd: await forwarder(rpcUrl) };

  const blockBefore = await rpc(rpcUrl, 'eth_blockNumber');
  const nonces = async () => Promise.all([seed.claimant, seed.hunter].map((a) => rpc(rpcUrl, 'eth_getTransactionCount', [a, 'pending'])));
  const noncesBefore = String(await nonces());

  for (const route of routes) {
    log(`--- ${route.path}`);
    try {
      // 1. Loaded on a phone-sized screen: draws, is keyboard usable, does not scroll sideways.
      const phone = await openPage(env, '#' + route.path, PHONE);
      check((await text(phone, '#main h2#view-title')) === route.title && !(await phone.page.$('.route-missing')), `${route.name}: draws its title, not "No such page"`);
      check((await phone.page.$$('#main h2#view-title')).length === 1 && !(await focusLost(phone.page)), `${route.name}: one view title, and the focus is on the page`);
      check((await phone.page.$eval(`#main nav a[href="#${route.path}"]`, (a) => a.getAttribute('aria-current'))) === 'page', `${route.name}: its nav link is marked current`);
      await noOverflow(phone, `${route.name} (empty)`);
      await phone.close(`${route.name} on a phone`);

      // 2. Keyboard only, on the desktop layout.
      const keys = await openPage(env, '#' + route.path);
      const controls = await tabOrder(keys, route.name);
      await activateAll(keys, controls, route.name);
      const [link] = await mark(keys, 'nav a', route.navLabel, 'self');
      await act(keys, link, 'Enter', `${route.name} nav link`);
      await keys.close(`${route.name} keyboard`);

      // 3. Real data.
      const view = await openPage(env, '#' + route.path);
      if (Object.hasOwn(DATA, route.name)) await DATA[route.name](env, view);
      else log(`no data check for ${route.name}`);
      await tabOrder(view, `${route.name} (with data)`); // the controls that only appear with an answer
      await noOverflow(view, `${route.name} (with data)`);
      if (SHOT) {
        const file = SHOT.replace(/\.png$/, `-${route.name}.png`);
        await view.page.screenshot({ path: file, fullPage: true });
        log('screenshot', file);
      }
      await view.close(route.name);
    } catch (e) {
      check(false, `${route.name}: the run of this page finished`, String(e?.message || e).split('\n')[0]);
      for (const c of browser.contexts()) await c.close();
      env.fwd.state.tamper = null;
    }
  }

  // The trap does fire when something reads window.ethereum (otherwise the zero below would mean nothing).
  const probe = await openPage(env, '#/tx');
  check(seen.ethereumReads === 0, 'no page read window.ethereum', String(seen.ethereumReads));
  check((await probe.page.evaluate(() => (void window.ethereum, window.__ethereumReads))) === 1, 'the window.ethereum trap works');
  await probe.page.evaluate(() => (window.__ethereumReads = 0));
  await probe.close('probe');

  check(seen.requests > 0 && seen.foreign.length === 0, `every one of ${seen.requests} requests went to the static server or the two endpoints`, seen.foreign.slice(0, 5).join(' '));
  check(!seen.methods.includes(UNREADABLE), 'every request to an endpoint was readable JSON-RPC, so the method list is complete');
  const sent = seen.methods.filter((m) => SENDING.test(m));
  const sentForwarded = env.fwd.state.methods.filter((m) => SENDING.test(m));
  log('methods the pages used:', [...new Set(seen.methods)].sort().join(' '));
  check(seen.methods.length > 0 && env.fwd.state.methods.length > 0, `recorded ${seen.methods.length} calls from the pages, ${env.fwd.state.methods.length} through the forwarder`);
  check(sent.length === 0 && sentForwarded.length === 0, 'nothing is sent: no eth_sendRawTransaction or eth_sendTransaction on either endpoint', `${sent.length} / ${sentForwarded.length}`);
  check((await rpc(rpcUrl, 'eth_blockNumber')) === blockBefore && String(await nonces()) === noncesBefore, 'nothing is sent: block number and sender nonces are unchanged');
}

if (MAIN) {
  try {
    await main();
  } catch (e) {
    failures++;
    console.error('FAIL ', String(e?.message || e));
  } finally {
    try {
      await browser?.close();
    } catch (_) {}
    cleanup();
  }
  log(failures === 0 ? `routes-e2e: ALL PASSED (${passes} passed, ${gaps.length} known gap(s))` : `routes-e2e: ${failures} FAILURE(S) (${passes} passed, ${gaps.length} known gap(s))`);
  process.exitCode = failures ? 1 : 0;
}
