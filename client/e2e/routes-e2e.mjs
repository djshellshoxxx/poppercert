// routes-e2e.mjs - the extra pages of client/js/routes.js in a real headless Chromium against a local anvil node
// (TEST ONLY). A local chain and a browser: no wallet, no public network. Not part of `node --test` by itself;
// tools/browser-routes.e2e.test.mjs runs it once.
//
//   export PATH="$HOME/.foundry/bin:$PATH"; forge build; FOUNDRY_PROFILE=extensions forge build
//   node client/e2e/routes-e2e.mjs [screenshot.png]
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

import { spawn, spawnSync, execFileSync } from 'node:child_process';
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
import { formatDuration, formatTimestamp, formatUnits, rawUnits } from '../js/format.js';
import { STATE, stateName } from '../js/metrics.js';
import { DEFAULT_MAX_SKIM_ELAPSED } from '../js/actions.js';
import { toChecksumAddress, ZERO_ADDRESS } from '../js/address.js';
import { predictHuntEscrow } from '../js/ext-read.js';
import { buildExtensionTx, HUNT_MAX_AMOUNT } from '../js/ext-tx-export.js';
import { HUNT_POOL_ABI, TRUST_GATE_ABI } from '../js/extensions-abi.js';
import { claimCaveat, decodeClaim } from '../js/claims.js';
import { CLAIM_CLASS_LABELS } from '../js/tiers.js';

const HELP = `routes-e2e: drive the pages of client/js/routes.js in headless Chromium against a local anvil node (test only).

  node client/e2e/routes-e2e.mjs [screenshot.png]

A screenshot path gives one PNG per page: <path>-<route>.png. Exit 0 only when every check passed (a line starting with
KNOWN GAP does not fail the run). Needs forge build, FOUNDRY_PROFILE=extensions forge build, anvil, cast,
Playwright and a Chromium binary.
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
  await view.page.keyboard.press('Delete'); // inserting '' alone would leave the old text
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

/** The one reveal text the extensions page prints (views-extensions.js REVEAL_COMMAND_NAME). */
const REVEAL_NAME = 'node tools/popper-pools.mjs hunt reveal --backup <backup.json>';

/** Every endpoint call the pages made since `from` (an index into seen.methods) only reads. */
const READ_METHODS = new Set(['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call']);
const readOnly = (name, from, extra = []) => {
  const allowed = extra.length ? new Set([...READ_METHODS, ...extra]) : READ_METHODS;
  const other = [...new Set(seen.methods.slice(from).filter((m) => !allowed.has(m)))];
  check(other.length === 0, `${name}: the data checks used read methods only`, other.join(' '));
};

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

/** The registry comes from the settings in lower case; the pages checksum it before building, so no export may warn about it. */
const registryWarning = async (view, sel, route) => check(!/Registry has no EIP-55 checksum/.test(await text(view, sel)),
  `${route}: the export does not warn about the checksum of the connected registry`);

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

  async extensions(env, view) {
    const { seed, ext } = env;
    const sum = (a) => toChecksumAddress(a);
    /** One value as `cast call` prints it at `block`; numbers carry a "[1e6]" hint that is dropped. */
    const at = (block, to, signature, ...a) => cast('call', to, signature, ...a, '--block', block, '--rpc-url', env.rpcUrl).split(' ')[0];
    const bondAt = (block, id) => decodeOutputs(fnOf('getBond'), cast('call', seed.registry, 'getBond(uint256)', String(id), '--block', block, '--rpc-url', env.rpcUrl))[0];
    const units = (v, unit) => `${rawUnits(BigInt(v))} ${unit}`;
    const [A, B, S, W] = ['asset base units', 'bounty token base units', 'vault share base units', 'wei'];
    const who = (a) => (a.toLowerCase() === ZERO_ADDRESS ? 'none (zero address)' : sum(a));
    const methodsFrom = seen.methods.length;

    const go = '.extensions-view form button[type="submit"]';
    /** "section / label" of every row compared since the last read. */
    const compared = new Set();
    /** Choose the kind, type the address (account, and the nonce or claim parameters), press Read, wait for an answer. */
    const look = async (v, kind, address, account = '', { nonce = '', claim = '' } = {}) => {
      compared.clear();
      await chooseByKeys(v, '#ext-kind', kind);
      await typeInto(v, '#ext-address', address);
      await typeInto(v, '#ext-account', account);
      if (kind === 'hunt-pool' || kind === 'hunt-escrow') await typeInto(v, '#ext-nonce', nonce);
      if (kind === 'co-pool') await typeInto(v, '#ext-claim', claim);
      await act(v, go, 'Enter', `extensions "Read contract" (${kind})`);
      await waitText(v, '.extensions-view', /Read finished\.|Not read\.|Code does not match\.|Bound to another registry\.|SOURCES DISAGREE/, `the ${kind} read`);
    };
    const rowsOf = async (section) => Object.fromEntries(await view.page.$$eval(`.extensions-view section[aria-label="${section}"] .kv`,
      (es) => es.map((e) => [e.querySelector('dt').textContent, (e.querySelector('dd > span') ?? e.querySelector('dd')).textContent])));
    const blockShown = async () => /Read at block (\d+),/.exec(await text(view, '.extensions-view'))?.[1];
    const same = async (section, want, label) => {
      const got = await rowsOf(section);
      for (const k of Object.keys(want)) compared.add(`${section} / ${k}`);
      const wrong = Object.entries(want).filter(([k, v]) => got[k] !== v).map(([k, v]) => `${k}: page ${got[k]} node ${v}`);
      check(wrong.length === 0, `extensions ${label}: ${Object.keys(want).length} values in "${section}" equal cast call at the same block`, wrong.join('; '));
    };
    /** No row of the contract may be left without a comparison. `prose` are the rows checked by their first word, or explained. */
    const complete = async (label, prose) => {
      const left = [];
      for (const section of ['Bound to (what the contract says)', 'What the bond claims', 'State and phase', 'Amounts', 'Deadlines', 'This commit']) {
        for (const k of Object.keys(await rowsOf(section))) if (!compared.has(`${section} / ${k}`) && !prose.includes(k)) left.push(`${section} / ${k}`);
      }
      check(left.length === 0, `extensions ${label}: no value is shown that was not compared`, left.join('; '));
    };
    /** The code check: what the page says, and the registry it found in the code against the getter as cast reads it. */
    const codeMatches = async (label, contract, registryOf) => {
      const got = await rowsOf('Code check');
      check(got['Runtime code'] === `matches the unaudited build of ${contract} that this client was generated from`, `extensions ${label}: the page says that the code matches the unaudited build`, JSON.stringify(got));
      check(got['Registry stored in the code'] === (registryOf ? `${sum(registryOf)}, the connected one` : 'none: this contract stores no registry'),
        `extensions ${label}: the registry found in the code is ${registryOf ? 'the one cast call gives' : 'none'}`, got['Registry stored in the code']);
    };
    /** Every action has a command, and each command names this contract; hunt.reveal has only its fixed name. */
    const commandsName = async (label, count, start, address) => {
      const printed = await actions();
      check(printed.length === count && printed.every((a) => a.name === 'hunt.reveal' ? a.command === REVEAL_NAME : a.command.startsWith(start) && a.command.split(' ').includes(sum(address))),
        `extensions ${label}: a command for each of the ${count} actions, each naming this contract`, printed.map((a) => a.command).join(' | '));
    };
    const actions = () => view.page.$$eval('.extensions-view li[data-action]', (es) => es.map((e) => ({
      name: e.dataset.action,
      allowed: /^yes/.test([...e.querySelectorAll('.kv')].find((k) => k.querySelector('dt').textContent === 'Allowed now')?.querySelector('dd').textContent || ''),
      command: e.querySelector('pre')?.textContent ?? '',
    })));
    const allowed = async () => (await actions()).filter((a) => a.allowed).map((a) => a.name).join();
    /** The only reveal text the page may carry is the fixed name of the pools command, without anything from the chain. */
    const noReveal = async (label) => {
      const lines = await view.page.$$eval('.extensions-view pre', (es) => es.map((e) => e.textContent));
      const reveal = lines.filter((l) => /reveal/i.test(l));
      const all = await text(view, '.extensions-view');
      check(reveal.every((l) => l === REVEAL_NAME) && !/revealAndFalsify|cast send|cast calldata/.test(all), `extensions ${label}: no reveal command is printed (at most its name, with a placeholder)`, reveal.join(' | '));
    };
    /** Run a command of the page through popper-pools against this chain, then cast calldata on the cast line it prints. */
    const calldataOf = (command, fill, fnName) => {
      let line = command.replace(' --rpc https://rpc.example.org', ` --rpc ${env.rpcUrl}`);
      for (const [k, v] of Object.entries(fill)) line = line.replace(k, v);
      const [node, script, ...argv] = line.replace(/'/g, '').split(' ');
      if (node !== 'node' || script !== 'tools/popper-pools.mjs') throw new Error('not a popper-pools command: ' + command);
      const out = execFileSync(process.execPath, [join(repo, script), ...argv], { cwd: repo, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      const hit = new RegExp(`cast send (0x[0-9a-fA-F]{40}) "(${fnName}\\([^"]*\\))"(.*?) --gas-limit`).exec(out);
      if (!hit) throw new Error(`popper-pools printed no ${fnName} call`);
      return { to: hit[1], data: cast('calldata', hit[2], ...hit[3].trim().split(' ').filter(Boolean)) };
    };
    const compareCalldata = async (name, fill, fnName, built) => {
      const command = (await actions()).find((a) => a.name === name)?.command || '';
      const got = calldataOf(command, fill, fnName);
      check(got.data === built.data && got.to.toLowerCase() === built.to.toLowerCase(), `extensions: the ${name} command of the page and the ext-tx-export.js builder give the same calldata`, `${got.data} != ${built.data}`);
    };

    const claimText = () => text(view, '.extensions-view section[aria-label="What the bond claims"]');
    const claimTable = () => view.page.$$eval('.extensions-view section[aria-label="What the bond claims"] table tbody tr', (es) => es.map((e) => [e.querySelector('th').textContent, e.querySelector('td').textContent]));
    const claimLinks = () => view.page.$$eval('.extensions-view section[aria-label="What the bond claims"] a', (es) => es.map((e) => e.getAttribute('href')));
    const redLines = (section) => view.page.$$eval(`.extensions-view section[aria-label="${section}"] .banner-red[role="alert"]`, (es) => es.map((e) => e.textContent).join(' '));
    const unreadable = (claimParams) => ({ 'Claim parameters length': `${(claimParams.length - 2) / 2} bytes`, 'keccak256 of the claim parameters': cast('keccak', claimParams) });
    /** A verifier that is in neither table: its hash, length and keccak, and nothing decoded. */
    const unknownClaim = async (label, claimParams, hashRows) => {
      await same('What the bond claims', { ...hashRows, ...unreadable(claimParams) }, label);
      check(/unknown to this client/.test(await claimText()) && (await claimTable()).length === 0, `extensions ${label}: the verifier is unknown to the page and nothing is decoded`, await claimText());
    };
    /** A canary claim: the rows of decodeClaim over the claim parameters that cast read, the class and the caveat. */
    const canaryClaim = async (label, claimParams, hashRows) => {
      await same('What the bond claims', { ...hashRows, 'Claim kind': 'canary', 'Claim class': CLAIM_CLASS_LABELS.A, 'Risk class': 'INSIDER-PROVABLE' }, label);
      const table = await claimTable();
      check(JSON.stringify(table) === JSON.stringify(decodeClaim('canary', claimParams).rows) && (await claimText()).includes(claimCaveat('canary')),
        `extensions ${label}: the decoded claim equals decodeClaim over the claim parameters of cast, with its caveat`, JSON.stringify(table));
    };
    /** The commit rows of the page against cast calls on the pool and the registry at the block the page read. */
    const commitMatches = async (label, pool, committer, nonce, { escrowAt = null } = {}) => {
      const block = await blockShown();
      const [escrowOf, predicted] = ['escrowOf', 'predictCommitter'].map((f) => at(block, pool, `${f}(address,bytes32)(address)`, committer, nonce));
      const credit = at(block, pool, 'ethCreditOf(address,bytes32)(uint256)', committer, nonce);
      const local = predictHuntEscrow({ pool: pool.toLowerCase(), registry: seed.registry.toLowerCase(), bondId: BigInt(at(block, pool, 'BOND_ID()(uint256)')), owner: committer.toLowerCase(), nonce });
      const exists = escrowOf.toLowerCase() !== ZERO_ADDRESS;
      const agree = predicted.toLowerCase() === local && (!exists || escrowOf.toLowerCase() === local) && (!escrowAt || escrowAt.toLowerCase() === local);
      const got = await rowsOf('This commit');
      const want = {
        'Commit nonce': nonce, [escrowAt ? 'Committer (the OWNER of the escrow)' : 'Committer']: sum(committer),
        'This commit': exists ? 'a commit was made under this nonce' : 'no commit under this nonce',
        'Escrow address from escrowOf()': who(escrowOf), 'Escrow address from predictCommitter()': sum(predicted), 'Escrow address computed by this client': sum(local),
        'Address check': !agree ? 'they do NOT agree' : exists ? 'the three agree' : 'predictCommitter() and the computed address agree; escrowOf() is empty',
        'ETH credit for this commit': units(credit, W),
      };
      if (exists) {
        const data = encodeCall(HUNT_POOL_ABI.find((f) => f.name === 'getPoolCommit'), [committer, nonce]);
        const record = decodeOutputs(HUNT_POOL_ABI.find((f) => f.name === 'getPoolCommit'), cast('call', pool, data, '--block', block, '--rpc-url', env.rpcUrl))[0];
        const onRegistry = decodeOutputs(fnOf('getCommit'), cast('call', seed.registry, encodeCall(fnOf('getCommit'), [escrowOf, record.commitHash]), '--block', block, '--rpc-url', env.rpcUrl))[0];
        const [maturity, window_] = ['COMMIT_MATURITY', 'REVEAL_WINDOW'].map((n) => BigInt(at(block, seed.registry, `${n}()(uint40)`)));
        const now = BigInt((await rpc(env.rpcUrl, 'eth_getBlockByNumber', ['0x' + BigInt(block).toString(16), false])).timestamp);
        const opens = BigInt(onRegistry.committedAt) + maturity;
        const word = now < opens ? 'MATURING' : now <= opens + window_ ? 'REVEALABLE' : 'FORFEITABLE';
        want['Pool record'] = record.owner.toLowerCase() === committer.toLowerCase() ? 'the pool has a record of this commit' : 'the pool has no record of it';
        check(got['Registry commit state']?.startsWith(`${word}: `), `extensions ${label}: the commit state follows the registry's commit`, got['Registry commit state']);
        check(got['Reveal window opens']?.startsWith(formatTimestamp(opens) + ' (') && got['Reveal window closes']?.startsWith(formatTimestamp(opens + window_) + ' ('),
          `extensions ${label}: the reveal window opens and closes at the times of the registry's commit`, `${got['Reveal window opens']} / ${got['Reveal window closes']}`);
        for (const k of ['Registry commit state', 'Reveal window opens', 'Reveal window closes']) compared.add(`This commit / ${k}`);
      }
      await same('This commit', want, label);
      return { agree, exists };
    };

    /* the hunt pool, with a pledge of the claimant */
    await look(view, 'hunt-pool', ext.huntPool, seed.claimant);
    let block = await blockShown();
    const hunt = (sig, ...a) => at(block, ext.huntPool, sig, ...a);
    await codeMatches('hunt pool', 'HuntPool', hunt('REGISTRY()(address)'));
    const token = hunt('BOUNTY_TOKEN()(address)');
    const bondId = hunt('BOND_ID()(uint256)');
    const bond = bondAt(block, bondId);
    const pledged = hunt('totalPledged()(uint256)');
    await same('Bound to (what the contract says)', {
      Registry: sum(hunt('REGISTRY()(address)')), Bond: `#${bondId}`, Vault: sum(hunt('BOND_VAULT()(address)')), 'Bond asset': sum(bond.asset),
      'Bounty token': sum(token), Verifier: sum(bond.verifier), Winner: who(hunt('winner()(address)')), 'Winning escrow': who(hunt('winningEscrow()(address)')),
    }, 'hunt pool');
    const now = BigInt(JSON.parse(cast('block', block, '--json', '--rpc-url', env.rpcUrl)).timestamp);
    const deadline = BigInt(hunt('DEADLINE()(uint40)'));
    const holdUntil = BigInt(hunt('holdUntil()(uint40)'));
    check(hunt('winner()(address)') === ZERO_ADDRESS && now <= deadline && bond.state === STATE.ACTIVE, 'extensions hunt pool: cast says it is open');
    const state = await rowsOf('State and phase');
    check(state.Phase?.startsWith('OPEN:') && state['Bond state'] === stateName(bond.state) && state['Bounty claimed'] === (hunt('bountyClaimed()(bool)') === 'true' ? 'yes' : 'no'),
      'extensions hunt pool: phase OPEN, bond state and bounty claim as cast says', JSON.stringify(state));
    await same('Amounts', {
      'Bounty pledged in total': units(pledged, B), 'Your pledge': units(hunt('pledges(address)(uint256)', seed.claimant), B),
      'Pool token balance': units(at(block, token, 'balanceOf(address)(uint256)', ext.huntPool), B), 'Your token balance': units(at(block, token, 'balanceOf(address)(uint256)', seed.claimant), B),
      'Registry shares held by the pool': units(hunt('poolRegistryShares()(uint256)'), S), 'Bond principal': units(bond.principalAssets, A), 'Bond shares': units(bond.shares, S),
      'Commit deposit': units(bond.commitDepositWei, W), 'Room for more pledges': units(HUNT_MAX_AMOUNT - BigInt(pledged), B),
    }, 'hunt pool');
    const registry = (sig) => BigInt(at(block, seed.registry, sig));
    await same('Deadlines', { 'Commit maturity': formatDuration(registry('COMMIT_MATURITY()(uint40)')), 'Reveal window': formatDuration(registry('REVEAL_WINDOW()(uint40)')) }, 'hunt pool');
    const code = cast('keccak', cast('code', bond.verifier, '--block', block, '--rpc-url', env.rpcUrl));
    check(state['Verifier code'] === (code === bond.verifierCodehash ? 'the same as when the bond was made' : 'changed since the bond was made'),
      'extensions hunt pool: the verifier code line follows cast code', state['Verifier code']);
    await unknownClaim('hunt pool', bond.claimParams, { 'Verifier codehash stored in the bond': bond.verifierCodehash });
    check((await claimLinks()).join() === `#/bond/${bondId}`, 'extensions hunt pool: the claim links to the bond page');
    const times = await rowsOf('Deadlines');
    check(times['Last block time for a pledge or commit (DEADLINE)']?.startsWith(formatTimestamp(deadline) + ' (') && times['Pledges held until (holdUntil)']?.startsWith(formatTimestamp(holdUntil) + ' ('),
      'extensions hunt pool: DEADLINE and holdUntil equal cast call', JSON.stringify(times));
    check((await allowed()) === 'hunt.pledge,hunt.commit', 'extensions hunt pool: open pool allows pledge and commit, and no more', await allowed());
    // in the OPEN phase the next change is one second after DEADLINE, the last second that still takes a pledge
    check(times['Next phase change']?.startsWith(formatTimestamp(deadline + 1n) + ' ('), 'extensions hunt pool: the next phase change is one second after DEADLINE', times['Next phase change']);
    await complete('hunt pool', ['Phase', 'Because', 'Bond state', 'Bounty claimed', 'Verifier code', 'Last block time for a pledge or commit (DEADLINE)', 'Pledges held until (holdUntil)', 'Next phase change']);
    await commandsName('hunt pool', 8, 'node tools/popper-pools.mjs hunt ', ext.huntPool);
    await noReveal('hunt pool');
    await compareCalldata('hunt.pledge', { '<amount>': '5' }, 'pledge', buildExtensionTx({ action: 'hunt.pledge', chainId: 31337n, contract: ext.huntPool, params: { amount: '5' } }));

    /* the same pool with the hunter's account and commit nonce, and with a nonce under which there is no commit */
    await look(view, 'hunt-pool', ext.huntPool, seed.hunter, { nonce: ext.nonce });
    const made = await commitMatches('hunt pool commit', ext.huntPool, seed.hunter, ext.nonce);
    check(made.agree && made.exists, 'extensions hunt pool commit: cast has the commit and the three addresses agree');
    const nonced = (await actions()).filter((a) => a.name === 'hunt.resolve' || a.name === 'hunt.withdrawEth');
    check(nonced.length === 2 && nonced.every((a) => !a.allowed && a.command.split(' ').includes(ext.nonce)), 'extensions hunt pool commit: resolve and withdraw-eth carry the typed nonce and are not allowed yet', JSON.stringify(nonced));
    await noReveal('hunt pool commit');
    const otherNonce = '0x' + '7c'.repeat(32);
    await look(view, 'hunt-pool', ext.huntPool, seed.hunter, { nonce: otherNonce });
    const none = await commitMatches('hunt pool wrong nonce', ext.huntPool, seed.hunter, otherNonce);
    check(none.agree && !none.exists && (await redLines('This commit')) === '', 'extensions hunt pool wrong nonce: no commit, and that is not an error');

    /* a hunt pool on a bond with a verifier this client knows */
    await look(view, 'hunt-pool', ext.canaryPool);
    block = await blockShown();
    const canaryBond = bondAt(block, 7);
    await canaryClaim('canary hunt pool', canaryBond.claimParams, { 'Verifier codehash stored in the bond': canaryBond.verifierCodehash });
    check((await claimLinks()).join() === '#/bond/7', 'extensions canary hunt pool: the claim links to the bond page');

    /* its commit escrow */
    await look(view, 'hunt-escrow', ext.escrow, seed.hunter);
    block = await blockShown();
    const esc = (sig) => at(block, ext.escrow, sig);
    await codeMatches('escrow', 'HuntCommitEscrow', esc('REGISTRY()(address)'));
    await same('Bound to (what the contract says)', {
      Registry: sum(esc('REGISTRY()(address)')), Bond: `#${esc('BOND_ID()(uint256)')}`, Pool: sum(esc('POOL()(address)')), Owner: sum(esc('OWNER()(address)')),
    }, 'escrow');
    await same('State and phase', { Committed: esc('committed()(bool)') === 'true' ? 'yes' : 'no' }, 'escrow');
    await same('Amounts', { 'ETH credit at the registry': units(at(block, seed.registry, 'ethCredits(address)(uint256)', ext.escrow), W) }, 'escrow');
    check((await rowsOf('State and phase')).Phase?.startsWith('NO_CREDIT:') && (await actions()).map((a) => `${a.name} ${a.allowed}`).join() === 'escrow.withdrawEth false',
      'extensions escrow: committed, no ETH credit, nothing to withdraw');
    await same('Bound to (what the contract says)', { 'Vault and asset': 'not reported by an escrow' }, 'escrow');
    await complete('escrow', ['Phase', 'Because', 'Address check against a commit nonce']);
    await commandsName('escrow', 1, 'node tools/popper-ext-tx.mjs export escrow.withdrawEth ', ext.escrow);
    await noReveal('escrow');
    await look(view, 'hunt-escrow', ext.escrow, seed.hunter, { nonce: ext.nonce });
    const checked = await commitMatches('escrow commit', ext.huntPool, seed.hunter, ext.nonce, { escrowAt: ext.escrow });
    check(checked.agree && checked.exists && (await rowsOf('State and phase'))['Address check against a commit nonce'] === 'matches', 'extensions escrow commit: the escrow follows from pool, owner and nonce');
    const verifyLine = (await view.page.$$eval('.extensions-view pre', (es) => es.map((e) => e.textContent)))[0];
    check(verifyLine.includes(` --owner ${sum(seed.hunter)} --nonce ${ext.nonce} `), 'extensions escrow commit: the verify command has the typed owner and nonce', verifyLine);

    /* the co-underwriting pool: funded by the sponsor, with one underwriter, not launched */
    await look(view, 'co-pool', ext.coPool, seed.claimant);
    block = await blockShown();
    const co = (sig, ...a) => at(block, ext.coPool, sig, ...a);
    await codeMatches('co-pool', 'CoUnderwritingPool', co('REGISTRY()(address)'));
    await same('Bound to (what the contract says)', {
      Registry: sum(co('REGISTRY()(address)')), Vault: sum(co('VAULT()(address)')), Asset: sum(co('ASSET()(address)')), Bond: 'none (never launched)',
      Sponsor: sum(co('SPONSOR()(address)')), Verifier: sum(co('VERIFIER()(address)')),
    }, 'co-pool');
    await same('State and phase', { State: ['FUNDING', 'BONDED', 'UNBONDING', 'SETTLED_WITHDRAWN', 'SETTLED_FALSIFIED', 'CANCELED'][Number(co('state()(uint8)'))] }, 'co-pool');
    check((await rowsOf('State and phase')).Phase?.startsWith('FUNDING:'), 'extensions co-pool: phase FUNDING');
    await same('Amounts', {
      'Sponsor first loss': units(co('sponsorFirstLoss()(uint256)'), A), 'Minimum first loss': units(co('MIN_FIRST_LOSS()(uint256)'), A),
      Premium: units(co('premiumAssets()(uint256)'), A), 'Minimum premium': units(co('MIN_PREMIUM()(uint256)'), A),
      'Underwritten in total': units(co('totalUnderwritten()(uint256)'), A), 'Underwriting cap': units(co('MAX_UNDERWRITER_ASSETS()(uint256)'), A),
      'Commit deposit': units(co('COMMIT_DEPOSIT_WEI()(uint96)'), W), 'Burned tranche': `${co('TRANCHE_BPS()(uint16)')} basis points`,
      'Your stake': units(co('underwrites(address)(uint256)', seed.claimant), A), 'Shares at launch': units(co('initialBondShares()(uint256)'), S),
      'Underwriter share pool': units(co('underwriterSharePool()(uint256)'), S), 'Sponsor share payout': units(co('sponsorSharePayout()(uint256)'), S),
    }, 'co-pool');
    // `cast call` prints a tuple on one line each
    const claim = (sig, ...a) => {
      const [shares, assets] = cast('call', ext.coPool, sig, ...a, '--block', block, '--rpc-url', env.rpcUrl).split('\n').map((l) => l.split(' ')[0]);
      return `${units(shares, S)} and ${units(assets, A)}`;
    };
    await same('Amounts', { 'Your claim as underwriter': claim('previewUnderwriterClaim(address)(uint256,uint256)', seed.claimant), 'Your claim as sponsor': claim('previewSponsorClaim()(uint256,uint256)') }, 'co-pool');
    await same('Deadlines', { Term: formatDuration(BigInt(co('TERM_SECONDS()(uint40)'))), 'Unbonding period': formatDuration(BigInt(co('UNBONDING_PERIOD()(uint40)'))) }, 'co-pool');
    await same('Deadlines', { earliestUnbond: 'not fixed yet', termEnd: 'not fixed yet', settleAfter: 'not fixed yet' }, 'co-pool');
    const funding = (await rowsOf('Deadlines')).fundingDeadline;
    check(funding?.startsWith(formatTimestamp(BigInt(co('FUNDING_DEADLINE()(uint40)'))) + ' ('), 'extensions co-pool: the funding deadline equals cast call', funding);
    const hashes = { CLAIM_PARAMS_HASH: co('CLAIM_PARAMS_HASH()(bytes32)'), SPEC_HASH: co('SPEC_HASH()(bytes32)') };
    await same('What the bond claims', { ...hashes, 'Verifier codehash (computed here)': cast('keccak', cast('code', co('VERIFIER()(address)'), '--block', block, '--rpc-url', env.rpcUrl)) }, 'co-pool');
    check(/The claim is UNKNOWN/.test(await claimText()) && (await claimText()).includes('node tools/verify-extension.mjs --kind co-underwriting'), 'extensions co-pool: without the parameters the claim is unknown and the command is named', await claimText());
    await complete('co-pool', ['Phase', 'Because', 'fundingDeadline']);
    await commandsName('co-pool', 9, 'node tools/popper-', ext.coPool);
    check((await allowed()) === 'co.fundSponsor,co.underwrite,co.withdrawUnderwriting', 'extensions co-pool: fund, underwrite and withdraw are open', await allowed());
    await noReveal('co-pool');
    await compareCalldata('co.underwrite', { '<amount>': '5' }, 'underwrite', buildExtensionTx({ action: 'co.underwrite', chainId: 31337n, contract: ext.coPool, params: { assets: '5' } }));

    /* a co-underwriting pool for a canary claim, before its launch: the parameters typed wrong, then right */
    const canaryParams = bondAt(await blockShown(), 7).claimParams;
    for (const [what, typed] of [['wrong', '0x' + '00'.repeat(31) + '01'], ['right', canaryParams]]) {
      await look(view, 'co-pool', ext.canaryCoPool, '', { claim: typed });
      block = await blockShown();
      const verifier = at(block, ext.canaryCoPool, 'VERIFIER()(address)');
      const rows = { CLAIM_PARAMS_HASH: at(block, ext.canaryCoPool, 'CLAIM_PARAMS_HASH()(bytes32)'), SPEC_HASH: at(block, ext.canaryCoPool, 'SPEC_HASH()(bytes32)'),
        'Verifier codehash (computed here)': cast('keccak', cast('code', verifier, '--block', block, '--rpc-url', env.rpcUrl)) };
      check(cast('keccak', typed) === rows.CLAIM_PARAMS_HASH ? what === 'right' : what === 'wrong', `extensions canary co-pool: cast says the ${what} parameters are ${what}`);
      if (what === 'right') await canaryClaim('canary co-pool before launch', typed, rows);
      else {
        await same('What the bond claims', { ...rows, 'Claim kind': 'canary', 'Claim class': CLAIM_CLASS_LABELS.A, 'Risk class': 'INSIDER-PROVABLE' }, 'canary co-pool wrong parameters');
        check(/The claim is UNKNOWN: the claim parameters you typed do not hash to CLAIM_PARAMS_HASH/.test(await claimText()) && (await claimTable()).length === 0 && !(await claimText()).includes(typed.slice(2)),
          'extensions canary co-pool: wrong parameters leave the claim unknown and nothing is decoded', await claimText());
      }
    }

    /* the trust gate: every check off passes, a minimum unbonding period no bond has fails */
    const evaluate = TRUST_GATE_ABI.find((f) => f.name === 'evaluate');
    const policy = Object.fromEntries(evaluate.inputs[2].components.map((c) => [c.name, c.name === 'maxTrancheBps' ? 10000n
      : c.type === 'bool' ? false : c.type === 'address' ? ZERO_ADDRESS : c.type === 'bytes32' ? '0x' + '00'.repeat(32) : 0n]));
    // the bit of each name from the contract itself, in bit order as the page lists them
    const constants = JSON.parse(readFileSync(join(repo, 'out-extensions', 'PopperTrustGate.sol', 'PopperTrustGate.json'), 'utf8')).abi.map((f) => f.name).filter((n) => /^FAIL_/.test(n));
    const failBit = Object.fromEntries(constants.map((n) => [n, BigInt(cast('call', ext.gate, `${n}()(uint256)`, '--rpc-url', env.rpcUrl).split(' ')[0])]));
    const failNames = constants.sort((a, b) => (failBit[a] < failBit[b] ? -1 : 1));
    for (const minUnbonding of [0n, 31_536_000n]) {
      await chooseByKeys(view, '#ext-kind', 'trust-gate');
      await typeInto(view, '#ext-bond', '1');
      await typeInto(view, '#ext-p-minUnbondingPeriod', String(minUnbonding));
      await look(view, 'trust-gate', ext.gate);
      block = await blockShown();
      const data = encodeCall(evaluate, [seed.registry, 1n, { ...policy, minUnbondingPeriod: minUnbonding }]);
      const answer = cast('call', ext.gate, data, '--block', block, '--rpc-url', env.rpcUrl);
      const [ok, mask] = decodeOutputs(evaluate, answer);
      const verdict = await text(view, '.extensions-view section[aria-label="Verdict"]');
      const names = await view.page.$$eval('.extensions-view section[aria-label="Verdict"] li', (es) => es.map((e) => e.textContent));
      check(ok === (minUnbonding === 0n) && verdict.includes(ok ? 'PASS:' : 'FAIL:') && names.join() === failNames.filter((n) => mask & failBit[n]).join(),
        `extensions trust gate: ${ok ? 'PASS' : 'FAIL'} with the names of the failed checks of cast call`, `ok ${ok} mask ${mask}, page ${names.join()}`);
      await codeMatches('trust gate', 'PopperTrustGate', null);
      await same('Bound to', { 'Registry asked about (the connected one)': sum(seed.registry), Bond: '#1' }, 'trust gate');
    }

    /* Refused before anything is shown: contracts that are not extension builds, a look-alike that answers every getter like the
       real pool (its runtime with one byte more), and a real pool of another registry. */
    check(['REGISTRY()(address)', 'BOND_ID()(uint256)', 'BOUNTY_TOKEN()(address)', 'DEADLINE()(uint40)'].every((sig) => hunt(sig) === at(block, ext.lookAlike, sig)), 'extensions look-alike: it gives the answers of the real pool to cast call');
    const NO_MATCH = /^Code does not match\. The code at this address is not the build of \w+ that this client was generated from: .*It may be another version of that contract, or another contract\. No values from the contract are shown\. No command for a next step is printed\.$/;
    const OTHER_REGISTRY = /^Bound to another registry\. .*No values from the contract are shown\. No command for a next step is printed\.$/;
    for (const [kind, address, what, expected] of [['hunt-pool', ext.lookAlike, 'a pool with one byte more', NO_MATCH], ['hunt-pool', seed.vaultA, 'the vault', NO_MATCH],
      ['hunt-pool', seed.registry, 'the registry', NO_MATCH], ['hunt-pool', ext.coPool, 'the co-underwriting pool', NO_MATCH], ['hunt-escrow', seed.vaultA, 'the vault', NO_MATCH],
      ['co-pool', seed.registry, 'the registry', NO_MATCH], ['trust-gate', seed.vaultA, 'the vault', NO_MATCH], ['co-pool', ext.otherPool, 'a pool of another registry', OTHER_REGISTRY]]) {
      await look(view, kind, address);
      const shown = await view.page.$$('.extensions-view section, .extensions-view dl, .extensions-view li[data-action]');
      const alerts = await view.page.$$eval('.extensions-view .banner-red[role="alert"]', (es) => es.map((e) => e.textContent).join(' '));
      const lines = await view.page.$$eval('.extensions-view pre', (es) => es.map((e) => e.textContent));
      check(shown.length === 0 && expected.test(alerts) && lines.length === 1 && lines[0].startsWith('node tools/verify-extension.mjs '),
        `extensions refused: ${what} as ${kind} gives a red alert, no values and no commands`, `${shown.length} parts, ${lines.length} lines, ${alerts}`);
      if (expected === OTHER_REGISTRY) {
        const own = cast('call', address, 'REGISTRY()(address)', '--rpc-url', env.rpcUrl);
        check(own.toLowerCase() !== seed.registry.toLowerCase() && alerts.includes(sum(own)) && alerts.includes(sum(seed.registry)), 'extensions refused: the alert names the registry in the code and the connected one', alerts);
      }
    }
    await look(view, 'hunt-pool', ext.huntPool, seed.claimant); // leave an answer on screen for the layout checks
    readOnly('extensions', methodsFrom);

    await hostile(env, {
      name: 'extensions',
      startHash: '#/extensions',
      tamper: flip(selector({ name: 'totalPledged', inputs: [] }), 0),
      values: [units(pledged, B), units(BigInt(pledged) ^ 1n, B), sum(token)],
      drive: async (v) => look(v, 'hunt-pool', ext.huntPool, seed.claimant),
    });
  },

  async verify(env, view) {
    const { seed } = env;
    const methodsFrom = seen.methods.length;
    const block = cast('block-number', '--rpc-url', env.rpcUrl);
    const hash = cast('block', block, '-f', 'hash', '--rpc-url', env.rpcUrl);
    const cert = join(env.tmp, 'certificate.json');
    execFileSync(process.execPath, [join(repo, 'tools', 'popper-cert.mjs'), 'export', '2', '--registry', seed.registry, '--rpc', env.rpcUrl, '--block', block, '--out', cert],
      { cwd: repo, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    const cli = (trusted) => {
      const r = spawnSync(process.execPath, [join(repo, 'tools', 'popper-verify.mjs'), 'report', cert, '--registry', seed.registry, '--block-hash', trusted, '--json'], { cwd: repo, env: ENV });
      return { status: r.status, bytes: r.stdout, report: JSON.parse(r.stdout) };
    };
    const run = async (trusted, label) => {
      await typeInto(view, '#verify-registry', seed.registry);
      await typeInto(view, '#verify-hash', trusted);
      const before = seen.methods.length;
      await act(view, '.verify-view form button[type="submit"]', 'Enter', `verify "Check certificate" (${label})`);
      await waitText(view, '#verify-live', /^Report ready/, 'the verification report');
      check(seen.methods.length === before, `verify ${label}: checking the certificate asks no endpoint`, seen.methods.slice(before).join());
      const [save] = await mark(view, 'button', 'Download report JSON', `vr-${label.replace(/ /g, '')}`);
      await tabTo(view, save);
      const [file] = await Promise.all([view.page.waitForEvent('download'), view.page.keyboard.press('Enter')]);
      const want = cli(trusted);
      check(readFileSync(await file.path()).equals(want.bytes), `verify ${label}: the downloaded JSON equals popper-verify report --json, byte for byte`);
      const parts = await view.page.$$eval('#verify-out section.cert-part', (es) => es.map((e) => ({
        title: e.querySelector('h3').textContent, text: e.textContent,
        rows: Object.fromEntries([...e.querySelectorAll('.kv')].map((k) => [k.querySelector('dt').textContent, k.querySelector('dd').textContent])),
      })));
      return { ...want, parts, headline: await text(view, '#verify-out .cert-headline') };
    };
    await view.page.setInputFiles('#verify-cert', cert);

    const good = await run(hash, 'trusted hash');
    const r = good.report;
    const h = r.historicalState;
    const [one, two, three, four] = good.parts;
    check(good.status === 0 && r.ok === true && good.headline.includes(`PROVEN: CHAIN STATE at block ${block}`), 'verify: the certificate is proven against the typed hash, as popper-verify says', good.headline);
    check(good.parts.slice(0, 4).map((p) => p.title).join('|') === '1. Certificate authenticity|2. Historical bond state|3. Current bond state|4. Truth of the claim', 'verify: the four parts, in order');
    check(one?.rows['Certificate id'] === r.certificateId && one.rows.Block === `${block} ${hash}` && one.rows.Registry === `${toChecksumAddress(seed.registry)}, code hash ${r.authenticity.registry.codeHash}`,
      'verify part 1: certificate id, block and registry of the report', JSON.stringify(one?.rows));
    const bond = await nodeBond(env, 2n);
    check(two?.rows.Bond === `#2 of ${h.bondCount}, ${stateName(bond.state)}` && two.rows.Claimant === toChecksumAddress(bond.claimant) && two.rows['Spec hash'] === bond.specHash
      && two.rows.Vault.startsWith(toChecksumAddress(bond.vault) + ' ') && two.rows['Value at stake'].startsWith(`${h.valueAtStake.assets} base units of asset ${toChecksumAddress(bond.asset)}.`)
      && two.rows.Verifier.startsWith(`${toChecksumAddress(bond.verifier)}, ${r.verifierIdentity.status}`), 'verify part 2: the bond as the report and the node have it', JSON.stringify(two?.rows));
    check(r.currentState.status === 'NOT_CHECKED' && three?.text.includes('Not checked.'), 'verify part 3: the current state is not checked');
    check(four?.text.includes('Not established by this certificate.') && four.text.includes(r.claim.statement), 'verify part 4: the truth of the claim is not established');

    const wrongHash = hash.slice(0, -1) + (hash.endsWith('0') ? '1' : '0');
    const bad = await run(wrongHash, 'wrong hash');
    check(bad.status === 1 && bad.report.ok === false && !/PROVEN: CHAIN STATE/.test(bad.headline) && /INVALID|NOT PROVEN|NOT OK/.test(bad.headline),
      'verify: with a wrong typed block hash the certificate is not shown as proven', bad.headline);
    check(!bad.parts[0]?.text.includes('The file is proven') && bad.parts[1]?.rows.Claimant === undefined, 'verify: and no bond state is shown as proven', bad.parts[0]?.text);
    const verifyBanners = await view.page.$$eval('#main .banner', (es) => es.map((e) => e.textContent));
    check(!verifyBanners.some((b) => b.includes('This view shows chain data as of block')), 'verify: offline page shows no chain-data-as-of-block warning banner', verifyBanners.join(' | '));
    readOnly('verify', methodsFrom);
  },

  async export(env, view) {
    const { seed } = env;
    const methodsFrom = seen.methods.length;
    const block = cast('block-number', '--rpc-url', env.rpcUrl);
    const hash = cast('block', block, '-f', 'hash', '--rpc-url', env.rpcUrl);
    await typeInto(view, '#export-bond', '2');
    await typeInto(view, '#export-block', block);
    await act(view, '.export-view form button[type="submit"]', 'Enter', 'export "Build certificate"');
    await waitText(view, '#export-live', /^Certificate ready/, 'the exported certificate');
    const summary = await view.page.$$eval('#export-out .kv', (ks) => Object.fromEntries(ks.map((k) => [k.querySelector('dt').textContent, k.querySelector('dd').textContent])));
    check(summary.Registry === toChecksumAddress(seed.registry) && summary['Block hash'] === hash && /^#2, /.test(summary.Bond || ''),
      'export: shows proven bond #2 summary matching pinned registry and block hash', JSON.stringify(summary));
    check(summary['Cross-check'] === 'both RPC endpoints gave this block hash', 'export: cross-check confirms both RPC endpoints agreed', summary['Cross-check']);
    const [dl] = await mark(view, 'button', 'Download certificate', 'exp-dl');
    const certObj = await download(view, dl, 'Enter');
    check(certObj?.format === 'popper-certificate/v1' && String(certObj.bondId) === '2' && String(certObj.block?.number) === block,
      'export: downloaded certificate JSON matches format, bondId 2, and block number');
    const saved = join(env.tmp, 'browser-exported-cert.json');
    writeFileSync(saved, JSON.stringify(certObj) + '\n');
    const ver = spawnSync(process.execPath, [join(repo, 'tools', 'popper-verify.mjs'), 'report', saved, '--registry', seed.registry, '--block-hash', hash, '--json'], { cwd: repo, env: ENV, encoding: 'utf8' });
    const parsed = ver.status === 0 ? JSON.parse(ver.stdout) : null;
    check(ver.status === 0 && parsed?.ok === true && parsed.certificateId === summary['Certificate id'],
      'export: browser-exported certificate verifies PROVEN offline with popper-verify report and matching certificateId', ver.stderr || ver.stdout);
    readOnly('export', methodsFrom, ['eth_getProof']);
  },
};

/* ---------------------------------------------------------------- the extension contracts, deployed once for #/extensions */

/**
 * Deploy a hunt pool (bond 3, one pledge, one commit), a funded co-underwriting pool, a hunt pool and an unfunded
 * co-underwriting pool for the canary claim of bond 7, and a trust gate. Also two that the page has to
 * refuse: a look-alike of the hunt pool, and a co-underwriting pool of a second registry (a hunt pool would need a bond there, a
 * co-underwriting pool only reads the bounds of its registry). Setup only.
 */
async function deployExtensions(rpcUrl, seed, send) {
  const artifact = (name) => join(repo, 'out-extensions', `${name}.sol`, `${name}.json`);
  if (!existsSync(artifact('HuntPool'))) throw new Error('no extension build: run FOUNDRY_PROFILE=extensions forge build');
  const createCode = (name, code) => {
    const receipt = JSON.parse(cast('send', '--rpc-url', rpcUrl, '--private-key', CLAIMANT_KEY, '--json', '--create', code));
    if (receipt.status !== '0x1') throw new Error('deploy failed: ' + name);
    return receipt.contractAddress;
  };
  const createFrom = (path, signature, ...a) => createCode(path, JSON.parse(readFileSync(path, 'utf8')).bytecode.object + (signature ? cast('abi-encode', signature, ...a).slice(2) : ''));
  const create = (name, ...a) => createFrom(artifact(name), ...a);
  const now = Number((await rpc(rpcUrl, 'eth_getBlockByNumber', ['latest', false])).timestamp);
  const bond = decodeOutputs(fnOf('getBond'), cast('call', seed.registry, 'getBond(uint256)', '3', '--rpc-url', rpcUrl))[0];
  const huntPool = create('HuntPool', 'f(address,uint256,address,uint40)', seed.registry, '3', seed.asset, String(now + 30 * 86400));
  const spec = '0x' + '5c'.repeat(32);
  const coPoolOf = (registry, verifier = seed.honestVerifier, claimParams = spec) => create('CoUnderwritingPool', 'f((address,address,address,address,bytes32,bytes32,uint256,uint256,uint256,uint40,uint40,uint16,uint40,uint96))',
    `(${registry},${seed.vaultA},${seed.claimant},${verifier},${cast('keccak', claimParams)},${spec},1000000000,10000000000,100000000,${now + 7 * 86400},${30 * 86400},500,${14 * 86400},${bond.commitDepositWei})`);
  const coPool = coPoolOf(seed.registry);
  // bond 7 of the seed has the Phase-1 canary verifier: a claim that the client can decode
  const canary = decodeOutputs(fnOf('getBond'), cast('call', seed.registry, 'getBond(uint256)', '7', '--rpc-url', rpcUrl))[0];
  const canaryPool = create('HuntPool', 'f(address,uint256,address,uint40)', seed.registry, '7', seed.asset, String(now + 30 * 86400));
  const canaryCoPool = coPoolOf(seed.registry, canary.verifier, canary.claimParams);
  const gate = create('PopperTrustGate', null);
  const constant = (sig) => cast('call', seed.registry, sig, '--rpc-url', rpcUrl).split(' ')[0];
  const otherRegistry = createFrom(join(repo, 'out', 'PopperRegistry.sol', 'PopperRegistry.json'), 'f(address,uint256,uint256)',
    constant('FEE_SINK()(address)'), constant('MIN_COMMIT_DEPOSIT()(uint256)'), constant('MAX_COMMIT_DEPOSIT()(uint256)'));
  const otherPool = coPoolOf(otherRegistry);
  // init code that returns the bytes after it: the runtime of the real pool, immutables included, and one byte more
  const copied = cast('code', huntPool, '--rpc-url', rpcUrl).slice(2) + '00';
  const lookAlike = createCode('look-alike', '0x61' + (copied.length / 2).toString(16).padStart(4, '0') + '80600a3d393df3' + copied);

  send(seed.asset, 'mint(address,uint256)', seed.claimant, '10000000000');
  send(seed.asset, 'approve(address,uint256)', huntPool, '250000000');
  send(huntPool, 'pledge(uint256)', '250000000');
  send(seed.asset, 'approve(address,uint256)', coPool, '1830000000');
  // above both minimums, so that a page that shows a minimum for a deposit is noticed
  send(coPool, 'fundSponsor(uint256,uint256)', '1200000000', '130000000');
  send(coPool, 'underwrite(uint256)', '500000000');

  const nonce = '0x' + '6b'.repeat(32);
  const salt = '0x' + '5a'.repeat(32);
  const escrow = predictHuntEscrow({ pool: huntPool.toLowerCase(), registry: seed.registry.toLowerCase(), bondId: 3n, owner: seed.hunter.toLowerCase(), nonce });
  const commitHash = commitHashLocal({ chainId: 31337n, registry: seed.registry, bondId: 3n, hunter: escrow, proofDigest: proofDigestOf(Buffer.from(seed.falsifyProof), salt), salt });
  cast('send', huntPool, 'commitChallenge(bytes32,bytes32)', nonce, commitHash, '--value', String(bond.commitDepositWei), '--gas-limit', '3000000', '--private-key', seed.hunterKey, '--rpc-url', rpcUrl);
  if (cast('code', escrow, '--rpc-url', rpcUrl) === '0x') throw new Error('the commit did not create the escrow');
  return { huntPool, coPool, gate, escrow, nonce, canaryPool, canaryCoPool, lookAlike, otherPool };
}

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
  // Also setup: the contracts the extensions page looks at, deployed once.
  const ext = routes.some((r) => r.name === 'extensions') ? await deployExtensions(rpcUrl, seed, send) : null;
  if (ext) log('deployed: hunt pool, commit escrow, co-underwriting pool, two pools for a canary claim, trust gate, a look-alike and a pool of another registry');
  const env = { rpcUrl, seed, ext, tmp, base: await staticServer(dir), fwd: await forwarder(rpcUrl) };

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
