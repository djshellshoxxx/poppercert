// e2e.mjs - end-to-end run of the real client against a local anvil node (TEST ONLY). Not part of `node --test`.
//
//   export PATH=/root/.foundry/bin:$PATH; forge build; node client/e2e/e2e.mjs [screenshot.png]
//
// Starts anvil, seeds it with script/SeedLocal.s.sol, warps time over JSON-RPC (anvil_increaseTime), serves a
// temporary copy of client/ with a tiers.json built for the seeded deployment, drives headless Chromium through
// the UI (including a hostile RPC that tries markup injection), and kills every process it started. Licence: MIT.

import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { createRequire } from 'node:module';
import { cpSync, mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');
const SHOT = process.argv[2] || '/tmp/claude-0/s/088334262647/scratchpad/client-e2e.png';

const children = [];
const servers = [];
let failures = 0;
const log = (...a) => console.log(...a);
const check = (cond, name, detail = '') => {
  if (cond) log('PASS ', name);
  else {
    failures++;
    log('FAIL ', name, detail);
  }
};

function freePort() {
  return new Promise((res, rej) => {
    const s = createNetServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
    s.on('error', rej);
  });
}

async function rpc(url, method, params = []) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(method + ': ' + JSON.stringify(j.error));
  return j.result;
}

const cast = (...args) => execFileSync('cast', args, { encoding: 'utf8', env: process.env }).trim();

function stopAll() {
  for (const s of servers) {
    try {
      s.close();
    } catch (_) {}
  }
  for (const c of children) {
    try {
      process.kill(c.pid, 'SIGTERM');
    } catch (_) {}
  }
}

function serveDir(dir, port) {
  const p = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1', '--directory', dir], { stdio: 'ignore' });
  children.push(p);
  return p;
}

async function waitFor(fn, what, ms = 20000) {
  const t0 = Date.now();
  for (;;) {
    try {
      if (await fn()) return;
    } catch (_) {}
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for ' + what);
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** A hostile RPC: proxies to anvil but answers symbol() with markup and decimals() with garbage. */
function hostileProxy(upstream, port, symbolHex) {
  const srv = createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST' });
      res.end();
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const reqs = JSON.parse(body);
      const out = await Promise.all(
        (Array.isArray(reqs) ? reqs : [reqs]).map(async (r) => {
          const resp = await (await fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(r) })).json();
          const data = r.method === 'eth_call' ? r.params[0].data : '';
          if (data === '0x95d89b41') resp.result = symbolHex;
          if (data === '0x313ce567') resp.result = '0x' + 'ff'.repeat(32);
          return resp;
        }),
      );
      res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' });
      res.end(JSON.stringify(Array.isArray(reqs) ? out : out[0]));
    });
  });
  srv.listen(port, '127.0.0.1');
  servers.push(srv);
}

for (const sig of ['uncaughtException', 'unhandledRejection', 'SIGINT', 'SIGTERM']) {
  process.on(sig, (e) => {
    console.error('E2E aborted on', sig, e && e.message ? e.message : '');
    stopAll();
    process.exit(1);
  });
}

async function main() {
  // 1. anvil
  const aPort = await freePort();
  const rpcUrl = `http://127.0.0.1:${aPort}`;
  const anvil = spawn('anvil', ['--port', String(aPort), '--silent'], { stdio: 'ignore' });
  children.push(anvil);
  await waitFor(() => rpc(rpcUrl, 'eth_chainId'), 'anvil');
  log('anvil pid', anvil.pid, 'on', rpcUrl);

  // 2. seed
  const out = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', rpcUrl, '--broadcast'], { cwd: repo, encoding: 'utf8', env: process.env, maxBuffer: 1 << 26 });
  const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(out)[1]);
  log('seeded:', seed.registry, 'bonds', seed.bondCount);

  // 3. time travel: let the hunter commit mature, falsify bond 3, then pass the 14-day unbond and settle bond 4
  await rpc(rpcUrl, 'anvil_increaseTime', [11 * 60]);
  await rpc(rpcUrl, 'evm_mine');
  const proofHex = '0x' + Buffer.from(seed.falsifyProof).toString('hex');
  cast('send', seed.registry, 'revealAndFalsify(uint256,bytes,bytes32)', String(seed.falsifyBond), proofHex, seed.falsifySalt, '--private-key', seed.hunterKey, '--rpc-url', rpcUrl);
  await rpc(rpcUrl, 'anvil_increaseTime', [15 * 86400]);
  await rpc(rpcUrl, 'evm_mine');
  cast('send', seed.registry, 'settle(uint256)', String(seed.settleBond), '--private-key', seed.hunterKey, '--rpc-url', rpcUrl);
  log('state after warps:', [1, 2, 3, 4, 5, 6].map((i) => cast('call', seed.registry, 'getBond(uint256)((address,uint8,uint40,uint40,uint40,uint40,uint40,uint40,uint40,uint16,address,address,address,uint96,bytes32,bytes32,uint256,uint256,uint256,uint256,bytes))', String(i), '--rpc-url', rpcUrl).split(', ')[1]).join(','));

  // 4. client copies: one with tiers for this deployment, one with the shipped (empty) tiers
  const tmp = mkdtempSync(join(tmpdir(), 'popper-e2e-'));
  const trusted = join(tmp, 'trusted');
  const shipped = join(tmp, 'shipped');
  for (const d of [trusted, shipped]) cpSync(join(repo, 'client'), d, { recursive: true, filter: (s) => !/\/(test|e2e)(\/|$)/.test(s) });
  const hashOf = (a) => cast('keccak', cast('code', a, '--rpc-url', rpcUrl));
  writeFileSync(join(trusted, 'tiers.json'), JSON.stringify({
    version: 1,
    registries: [{ name: 'PopperRegistry (local e2e)', codehash: hashOf(seed.registry), chainId: 31337, address: seed.registry, source: 'https://example.invalid/local', audited: false }],
    verifiers: [{ name: 'HashPreimageFalsifier (mock)', codehash: hashOf(seed.honestVerifier), source: 'https://example.invalid/mock', audited: false }],
    vaults: [{ name: 'MockVault A', chainId: 31337, address: seed.vaultA, source: 'https://example.invalid/vault', audited: false }],
  }));
  const tPort = await freePort();
  const sPort = await freePort();
  serveDir(trusted, tPort);
  serveDir(shipped, sPort);
  await waitFor(async () => (await fetch(`http://127.0.0.1:${tPort}/index.html`)).ok, 'trusted http server');
  await waitFor(async () => (await fetch(`http://127.0.0.1:${sPort}/index.html`)).ok, 'shipped http server');

  const q = (extra = '') => `?rpc=${encodeURIComponent(rpcUrl)}&registry=${seed.registry}&chain=31337${extra}`;
  const base = `http://127.0.0.1:${tPort}`;

  // 5. browser
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1500, height: 1050 }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    const problems = [];
    page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
    page.on('console', (m) => {
      if (m.type() === 'error' || /Content Security Policy/i.test(m.text())) problems.push('console: ' + m.text());
    });
    const text = async (sel = 'body') => (await page.locator(sel).innerText()).replace(/\s+/g, ' ');

    // 5a. list view with trusted tiers
    await page.goto(`${base}/index.html${q()}`);
    await page.waitForSelector('table.bonds tbody tr', { timeout: 20000 });
    await page.waitForFunction(() => document.querySelectorAll('table.bonds tbody tr').length === 6, null, { timeout: 20000 });
    let t = await text();
    check(!t.includes('UNKNOWN REGISTRY BYTECODE'), 'known registry: no red banner');
    check(/Known registry "PopperRegistry \(local e2e\)"/.test(t), 'known registry note shown');
    check(t.includes(rpcUrl) && t.includes('31337'), 'RPC and chain shown prominently');
    check(['ACTIVE', 'UNBONDING', 'FALSIFIED', 'WITHDRAWN'].every((s) => t.includes(s)), 'all four lifecycle states present');
    check(/DRAWDOWN -20%/.test(t), 'drawdown flag on bond 6');
    check(/unbond ready in 74d/.test(t) || /unbond ready in 75d/.test(t), 'UNBONDING countdown (bond 2)', t.match(/unbond ready in [^ ]+ ?[^ ]*/g)?.join('|'));
    check(/slashable until/.test(t), 'slashable-until shown');
    check(/BROKEN/.test(t), 'falsified bond shows BROKEN');
    const rows = await page.locator('table.bonds tbody tr').allInnerTexts();
    check(/UNAUDITED/.test(rows[4]), 'bond 5 (theater verifier) flagged UNAUDITED', rows[4]);
    check(!/DRAWDOWN/.test(rows[1]) && !/DRAWDOWN/.test(rows[4]), 'rounding dust (1 unit) is not flagged as drawdown', rows[1] + ' || ' + rows[4]);
    check(/UNVETTED/.test(rows[5]), 'bond 6 (second vault) flagged UNVETTED', rows[5]);
    check(/KNOWN/.test(rows[0]) && !/UNAUDITED/.test(rows[0]), 'bond 1 verifier KNOWN', rows[0]);
    check(/1,000,000 mUSD/.test(rows[0]) && /1,?05\d,\d{3}/.test(rows[0]) === false || /1,000,000 mUSD/.test(rows[0]), 'bond 1 amount normalised by 6 decimals');
    check(/15\.\d d/.test(rows[0]) || /15\.0 d/.test(rows[0]) || /15 d/.test(rows[0]), 'bond 1 days unbroken ~15', rows[0]);
    await page.screenshot({ path: SHOT, fullPage: true });
    log('screenshot', SHOT);

    // 5b. detail view
    await page.goto(`${base}/index.html${q('#/bond/6')}`);
    await page.waitForSelector('table.fields', { timeout: 20000 });
    t = await text();
    check(/DRAWDOWN: live slashable value is 20% below nominal principal/.test(t), 'detail: drawdown banner');
    check(/UNVETTED VAULT/.test(t), 'detail: UNVETTED VAULT banner');
    check(/Claim params \(hex, never interpreted\)/.test(t) && /0x6cb76255ec266af6/.test(t), 'detail: claimParams as hex');
    check((await page.locator('table.fields tbody tr').count()) === 21, 'detail: all 21 Bond fields listed', String(await page.locator('table.fields tbody tr').count()));
    await page.goto(`${base}/index.html${q('#/bond/5')}`);
    await page.waitForSelector('table.fields', { timeout: 20000 });
    t = await text();
    check(/UNAUDITED VERIFIER - MAY BE UNFALSIFIABLE/.test(t), 'detail: UNAUDITED VERIFIER banner (bond 5)');

    // 5c. How to hunt: local hash and on-chain cross-check
    await page.goto(`${base}/index.html${q('#/hunt')}`);
    await page.waitForSelector('#h-bond', { timeout: 20000 });
    await page.fill('#h-bond', String(seed.falsifyBond));
    await page.fill('#h-hunter', seed.hunter);
    await page.fill('#h-proof', seed.falsifyProof);
    await page.fill('#h-salt', seed.falsifySalt);
    await page.getByRole('button', { name: 'Compute and cross-check with registry' }).click();
    await page.waitForSelector('#h-out .chip', { timeout: 20000 });
    t = await text('#h-out');
    const want = cast('call', seed.registry, 'commitHashOf(uint256,address,bytes32,bytes32)(bytes32)', String(seed.falsifyBond), seed.hunter, cast('keccak', seed.falsifyProof), seed.falsifySalt, '--rpc-url', rpcUrl);
    check(t.includes(want) && t.includes('MATCH') && !t.includes('MISMATCH'), 'hunt panel: local commit hash == registry.commitHashOf', t.slice(0, 200));

    // 5d. unknown registry (shipped, empty tiers) and chain mismatch
    await page.goto(`http://127.0.0.1:${sPort}/index.html${q()}`);
    await page.waitForSelector('table.bonds tbody tr', { timeout: 20000 });
    t = await text();
    check(/UNKNOWN REGISTRY BYTECODE - NOT THE CANONICAL IMMUTABLE DEPLOYMENT/.test(t), 'unknown registry: red banner');
    check((await page.locator('.banner-red').count()) >= 1, 'red banner element present');
    await page.goto(`${base}/index.html?rpc=${encodeURIComponent(rpcUrl)}&registry=${seed.registry}&chain=1`);
    await page.waitForSelector('.banner-red', { timeout: 20000 });
    t = await text();
    check(/CHAIN MISMATCH/.test(t) && (await page.locator('table.bonds').count()) === 0, 'chain mismatch: warned and nothing loaded');

    // 5e. badges
    const badge = async (host, bond) => {
      await page.goto(`http://127.0.0.1:${host}/badge.html${q('&bond=' + bond)}`);
      await page.waitForFunction(() => document.documentElement.hasAttribute('data-ready'), null, { timeout: 20000 });
      return text('#badge');
    };
    t = await badge(tPort, 1);
    check(/^1M mUSD bonded · 1[45](\.\d)? days unbroken · 0 admin keys$/.test(t) || /1M mUSD bonded · 1[45] days unbroken · 0 admin keys/.test(t), 'badge: known registry says 0 admin keys', t);
    t = await badge(sPort, 1);
    check(!t.includes('0 admin keys') && /unverified registry/.test(t), 'badge: unknown registry says unverified', t);
    t = await badge(tPort, 5);
    check(/UNAUDITED VERIFIER/.test(t), 'badge: theater verifier called out', t);

    // 5f. hostile RPC: markup in symbol(), garbage decimals
    const hPort = await freePort();
    const evil = '<img src=x onerror=window.__pwned=1><script>window.__pwned=2</script>';
    const evilWord = '0x' + (await import('node:buffer')).Buffer.concat([Buffer.from('20'.padStart(64, '0'), 'hex'), Buffer.from(evil.length.toString(16).padStart(64, '0'), 'hex'), Buffer.from(evil).subarray(0), Buffer.alloc((32 - (evil.length % 32)) % 32)]).toString('hex');
    hostileProxy(rpcUrl, hPort, evilWord);
    await page.goto(`${base}/index.html?rpc=${encodeURIComponent('http://127.0.0.1:' + hPort)}&registry=${seed.registry}&chain=31337`);
    await page.waitForSelector('table.bonds tbody tr', { timeout: 20000 });
    check((await page.evaluate(() => window.__pwned)) === undefined, 'hostile symbol(): no script executed');
    check((await page.locator('table.bonds img, #main img, #main script').count()) === 0, 'hostile symbol(): no injected elements');
    t = await text('table.bonds');
    check(/raw units/.test(t) || /decimals/.test(t) || t.includes('TOKEN META'), 'hostile decimals: shown as raw units / flagged', t.slice(0, 200));

    // 5g. file:// degrades with a message
    await page.goto('file://' + join(repo, 'client', 'index.html'));
    await page.waitForTimeout(500);
    t = await text('#boot-msg');
    check(/file:\/\//.test(t), 'file://: clear message shown', t.slice(0, 160));

    const relevant = problems.filter((p) => !/Failed to load resource/.test(p) && !/file:\/\//.test(p) && !/CORS|origin 'null'/i.test(p));
    check(relevant.length === 0, 'no page errors / CSP violations on http pages', relevant.join(' | '));
    if (relevant.length) log(relevant);
  } finally {
    await browser.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

main()
  .catch((e) => {
    failures++;
    console.error('E2E ERROR', e);
  })
  .finally(() => {
    stopAll();
    log(failures === 0 ? 'E2E: ALL PASSED' : `E2E: ${failures} FAILURE(S)`);
    setTimeout(() => process.exit(failures ? 1 : 0), 300);
  });
