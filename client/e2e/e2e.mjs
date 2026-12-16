// e2e.mjs - end-to-end run of the real client against a local anvil node (TEST ONLY). Not part of `node --test`.
//
//   export PATH=/root/.foundry/bin:$PATH; forge build; node client/e2e/e2e.mjs [screenshot.png]
//
// Starts anvil, seeds it with script/SeedLocal.s.sol, serves temporary copies of client/ (trusted tiers for this
// deployment, the shipped tiers, an unpinned-registry tiers), drives headless Chromium through the UI, and kills every
// process it started. Besides the happy paths it runs the adversarial cases of the review: two independent RPC
// endpoints (green) vs one (amber) vs two that disagree (red), a hostile token symbol, a lying RPC, stale / future
// block times, unvetted vaults, blocked localStorage, a stale-render race, link-prefilled settings that are not saved,
// lowercase / bad-checksum hunter addresses, RPCs that arrive in a link (amber until the user saves them), a wrong block
// number, lying registry constants on the hunt page, the badge's flags, transient per-call RPC errors during the connect-time
// cross-check (amber, not red), the red headline of a red verdict, flag chip levels, and a tiers.json that omits, falsifies or
// drops the Phase-1 risk flags and claim kinds; the hunt panel (the local commit hash equals `cast call commitHashOf` for the
// digest `cast keccak` computes from salt ++ proof, and recording RPC stand-ins prove that the real salt, digest and proof are
// never sent to an RPC); a verdict that ages while the page stays open (clock +2h: STALE DATA from the 15 s timer, from a route
// change and from visibilitychange, each on its own, and "Refresh from chain" restores it); and a framed page (no save, no
// "saved by you"). Time-sensitive "fresh data" checks run BEFORE the chain is warped
// forward (afterwards the chain is days ahead of the wall clock, which is itself checked to be amber). Licence: MIT.

import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { createRequire } from 'node:module';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selector } from '../js/abi.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');
const SHOT = process.argv[2] || '/tmp/claude-0/s/088334262647/scratchpad/client-e2e.png';

const FEE_SINK_SEL = selector(REGISTRY_ABI.find((f) => f.name === 'FEE_SINK'));
const COMMIT_HASH_OF_SEL = selector(REGISTRY_ABI.find((f) => f.name === 'commitHashOf'));
const VALIDATE_SEL = '0x278af8ba'; // validateClaim(bytes)
const GETBOND = REGISTRY_ABI.find((f) => f.name === 'getBond');
const GETBOND_SEL = selector(GETBOND);
const FIELD_COUNT = GETBOND.outputs[0].components.length;
const PRINCIPAL_WORD = 1 + GETBOND.outputs[0].components.findIndex((c) => c.name === 'principalAssets'); // word 0 = tuple offset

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

/* ---------------------------------------------------------------- RPC stand-ins (all forward to anvil) */

/**
 * A JSON-RPC proxy in front of anvil with CORS. `mutate` functions may rewrite each (request, response) pair; `delayMs`
 * delays every answer. With no mutators it is a faithful second endpoint.
 */
function proxy(upstream, port, { delayMs = 0, mutate = [] } = {}) {
  const srv = createServer((req, res) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST' };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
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
          for (const m of mutate) m(r, resp);
          return resp;
        }),
      );
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      res.writeHead(200, { 'content-type': 'application/json', ...cors });
      res.end(JSON.stringify(Array.isArray(reqs) ? out : out[0]));
    });
  });
  srv.listen(port, '127.0.0.1');
  servers.push(srv);
  return `http://127.0.0.1:${port}`;
}

const isCall = (r, dataPrefix) => r.method === 'eth_call' && String(r.params[0].data).startsWith(dataPrefix);
const rpcError = (resp, message) => {
  delete resp.result;
  resp.error = { code: -32000, message };
};

/** symbol() answers with markup, decimals() with garbage. */
const evilToken = (symbolHex) => (r, resp) => {
  if (isCall(r, '0x95d89b41')) resp.result = symbolHex;
  if (isCall(r, '0x313ce567')) resp.result = '0x' + 'ff'.repeat(32);
};
/** getBond answers with a one-bit different principalAssets (everything else, including bondCount, is honest). */
const lyingPrincipal = (r, resp) => {
  if (isCall(r, GETBOND_SEL) && typeof resp.result === 'string') {
    const pos = 2 + PRINCIPAL_WORD * 64 + 62;
    const last = parseInt(resp.result.slice(pos, pos + 2), 16) ^ 1;
    resp.result = resp.result.slice(0, pos) + last.toString(16).padStart(2, '0') + resp.result.slice(pos + 2);
  }
};
/** Like lyingPrincipal, but only for bond `id` (every other bond, including the last one, is honest). */
const lyingBondId = (id) => (r, resp) => {
  if (isCall(r, GETBOND_SEL + id.toString(16).padStart(64, '0'))) lyingPrincipal(r, resp);
};
/** Block timestamps `seconds` earlier than the chain says (a stale node, or a node that serves old blocks). */
const shiftTime = (seconds) => (r, resp) => {
  if (r.method === 'eth_getBlockByNumber' && resp.result && resp.result.timestamp) resp.result.timestamp = '0x' + (BigInt(resp.result.timestamp) - BigInt(seconds)).toString(16);
};
const failCodeOf = (addr) => (r, resp) => {
  if (r.method === 'eth_getCode' && String(r.params[0]).toLowerCase() === addr.toLowerCase()) rpcError(resp, 'upstream timeout');
};
/** R5: answers every request for an explicit block with "number 0x3, no hash, same timestamp". */
const wrongBlockNumber = (r, resp) => {
  if (r.method === 'eth_getBlockByNumber' && r.params[0] !== 'latest' && resp.result) {
    resp.result.number = '0x3';
    delete resp.result.hash;
  }
};
/** R6: FEE_SINK() answers a different address (everything else, including the bonds, is honest). */
const lyingFeeSink = (r, resp) => {
  if (isCall(r, FEE_SINK_SEL) && typeof resp.result === 'string') resp.result = '0x' + '0'.repeat(24) + 'de'.repeat(20);
};
/** R2: the code at `addr` changed (the invariant claim's pinned target codehash no longer matches). */
const changedCodeOf = (addr) => (r, resp) => {
  if (r.method === 'eth_getCode' && String(r.params[0]).toLowerCase() === addr.toLowerCase()) resp.result = '0x6001600101';
};
/** L2: FEE_SINK() fails with a transient node-side error (not a revert, not a different answer). */
const feeSinkFails = (r, resp) => {
  if (isCall(r, FEE_SINK_SEL)) rpcError(resp, 'upstream timeout');
};
/** L2: getBond(id) fails with a transient node-side error for ONE bond id (the last one, which the connect-time cross-check compares). */
const getBondFails = (id) => (r, resp) => {
  if (isCall(r, GETBOND_SEL + id.toString(16).padStart(64, '0'))) rpcError(resp, 'upstream timeout');
};
/** R2: validateClaim(bytes) fails with a transient (non-revert) error. */
const validateFails = (r, resp) => {
  if (isCall(r, VALIDATE_SEL)) rpcError(resp, 'rate limited');
};
/** A node that only serves "latest" (rejects block-pinned reads), like some load-balanced public RPCs. */
const latestOnly = (r, resp) => {
  if ((r.method === 'eth_call' || r.method === 'eth_getCode') && r.params[1] !== 'latest') rpcError(resp, 'header not found');
};

for (const sig of ['uncaughtException', 'unhandledRejection', 'SIGINT', 'SIGTERM']) {
  process.on(sig, (e) => {
    console.error('E2E aborted on', sig, e && e.message ? e.message : '');
    stopAll();
    process.exit(1);
  });
}

const flipOneLetter = (a) => {
  const i = [...a.slice(2)].findIndex((c) => /[a-fA-F]/.test(c)) + 2;
  return a.slice(0, i) + (a[i] === a[i].toUpperCase() ? a[i].toLowerCase() : a[i].toUpperCase()) + a.slice(i + 1);
};

async function main() {
  // 1. anvil
  const aPort = await freePort();
  const rpcUrl = `http://127.0.0.1:${aPort}`;
  const anvil = spawn('anvil', ['--port', String(aPort), '--silent'], { stdio: 'ignore' });
  children.push(anvil);
  await waitFor(() => rpc(rpcUrl, 'eth_chainId'), 'anvil');
  log('anvil pid', anvil.pid, 'on', rpcUrl);
  const mine = () => rpc(rpcUrl, 'evm_mine');

  // 2. seed
  const out = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', rpcUrl, '--broadcast'], { cwd: repo, encoding: 'utf8', env: process.env, maxBuffer: 1 << 26 });
  const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(out)[1]);
  log('seeded:', seed.registry, 'bonds', seed.bondCount);
  check(Number(seed.bondCount) === 11, 'seed created 11 bonds', String(seed.bondCount));
  const stateOf = async (id) => parseInt((await rpc(rpcUrl, 'eth_call', [{ to: seed.registry, data: GETBOND_SEL + id.toString(16).padStart(64, '0') }, 'latest'])).slice(2 + 2 * 64 + 62, 2 + 3 * 64), 16);

  // 3. second endpoints and adversarial stand-ins (all in front of the same anvil)
  const P = {};
  for (const n of ['honest2', 'lying', 'evil', 'slow', 'noCode', 'latestOnly', 'shiftA', 'shiftB', 'wrongBlock', 'feeSink', 'targetChanged', 'validateFails', 'lying3', 'feeSinkFails', 'lastBondFails', 'spyA', 'spyB']) P[n] = await freePort();
  const rpc2Secret = `http://127.0.0.1:${P.honest2}/secret-key-123?apikey=hunter2`;
  proxy(rpcUrl, P.honest2);
  const evilText = '<img src=x onerror=window.__pwned=1><script>window.__pwned=2</script>';
  const evilHex = '0x' + Buffer.concat([Buffer.from('20'.padStart(64, '0'), 'hex'), Buffer.from(evilText.length.toString(16).padStart(64, '0'), 'hex'), Buffer.from(evilText), Buffer.alloc((32 - (evilText.length % 32)) % 32)]).toString('hex');
  const evilUrl = proxy(rpcUrl, P.evil, { mutate: [evilToken(evilHex)] });
  const lyingUrl = proxy(rpcUrl, P.lying, { mutate: [lyingPrincipal] });
  const lying3Url = proxy(rpcUrl, P.lying3, { mutate: [lyingBondId(3)] });
  const slowUrl = proxy(rpcUrl, P.slow, { delayMs: 500 });
  const noCodeUrl = proxy(rpcUrl, P.noCode, { mutate: [failCodeOf(seed.registry)] });
  const latestUrl = proxy(rpcUrl, P.latestOnly, { mutate: [latestOnly] });
  const wrongBlockUrl = proxy(rpcUrl, P.wrongBlock, { mutate: [wrongBlockNumber] });
  const feeSinkUrl = proxy(rpcUrl, P.feeSink, { mutate: [lyingFeeSink] });
  const targetChangedUrl = proxy(rpcUrl, P.targetChanged, { mutate: [changedCodeOf(seed.vaultA)] });
  const validateFailsUrl = proxy(rpcUrl, P.validateFails, { mutate: [validateFails] });
  const feeSinkFailsUrl = proxy(rpcUrl, P.feeSinkFails, { mutate: [feeSinkFails] });
  const lastBondFailsUrl = proxy(rpcUrl, P.lastBondFails, { mutate: [getBondFails(11)] });

  // 4. client copies: trusted tiers for this deployment (shipped Phase-1 verifiers + the pins this deployment needs),
  //    the shipped tiers.json as is, and a tiers.json whose registry entry is NOT pinned.
  const tmp = mkdtempSync(join(tmpdir(), 'popper-e2e-'));
  const dirs = { trusted: join(tmp, 'trusted'), shipped: join(tmp, 'shipped'), unpinned: join(tmp, 'unpinned'), norpcs: join(tmp, 'norpcs'), noflags: join(tmp, 'noflags'), nophase1: join(tmp, 'nophase1') };
  for (const d of Object.values(dirs)) cpSync(join(repo, 'client'), d, { recursive: true, filter: (s) => !/\/(test|e2e|tools)(\/|$)/.test(s) });
  const hashOf = (a) => cast('keccak', cast('code', a, '--rpc-url', rpcUrl));
  const shippedTiers = JSON.parse(readFileSync(join(repo, 'client', 'tiers.json'), 'utf8'));
  const regCodehash = hashOf(seed.registry);
  writeFileSync(join(dirs.trusted, 'tiers.json'), JSON.stringify({
    ...shippedTiers,
    registries: [{ name: 'PopperRegistry (local e2e)', codehash: regCodehash, chainId: 31337, address: seed.registry, source: 'local e2e', audited: false }],
    verifiers: [...shippedTiers.verifiers, { name: 'HashPreimageFalsifier (mock)', codehash: hashOf(seed.honestVerifier), source: 'test/mocks/MockFalsifiers.sol', audited: false }],
    vaults: [{ name: 'MockVault A', chainId: 31337, address: seed.vaultA, source: 'test/mocks/MockVault.sol', audited: false }],
    rpcs: [{ name: 'local anvil', origin: rpcUrl, chainId: 31337 }, { name: 'second local endpoint', origin: `http://127.0.0.1:${P.honest2}`, chainId: 31337 }],
  }));
  // R1: the registry is pinned but rpcs[] is empty: RPCs that arrive in a link are neither saved nor allow-listed.
  const trustedTiers = JSON.parse(readFileSync(join(dirs.trusted, 'tiers.json'), 'utf8'));
  writeFileSync(join(dirs.norpcs, 'tiers.json'), JSON.stringify({ ...trustedTiers, rpcs: [] }));
  // R8 / L4: a tiers.json whose Phase-1 verifier entries say nothing about risk flags and claim kinds, or explicitly say false and
  // LIE about the claim kind (the four codehashes are hardcoded in the client, so none of this can remove a chip or a decoder).
  writeFileSync(join(dirs.noflags, 'tiers.json'), JSON.stringify({
    ...trustedTiers,
    verifiers: trustedTiers.verifiers.map((v, i) => {
      const { insiderProvable, flipContestable, claimKind, ...rest } = v;
      return i % 2 === 0 ? rest : { ...rest, insiderProvable: false, flipContestable: false, claimKind: claimKind === 'onChainInvariant' ? 'signedRelease' : 'canary' };
    }),
  }));
  // L4: a tiers.json that does not list the four Phase-1 verifiers at all (only the mock verifier of this deployment).
  writeFileSync(join(dirs.nophase1, 'tiers.json'), JSON.stringify({ ...trustedTiers, verifiers: trustedTiers.verifiers.filter((v) => !shippedTiers.verifiers.some((x) => x.codehash === v.codehash)) }));
  writeFileSync(join(dirs.unpinned, 'tiers.json'), JSON.stringify({
    ...shippedTiers,
    registries: [{ name: 'PopperRegistry (UNPINNED)', codehash: regCodehash, source: 'local e2e', audited: false }],
  }));
  const ports = {};
  for (const k of Object.keys(dirs)) {
    ports[k] = await freePort();
    serveDir(dirs[k], ports[k]);
    await waitFor(async () => (await fetch(`http://127.0.0.1:${ports[k]}/index.html`)).ok, k + ' http server');
  }
  const base = `http://127.0.0.1:${ports.trusted}`;
  const q = (opts = {}) => {
    const p = new URLSearchParams();
    p.set('rpc', opts.rpc ?? rpcUrl);
    if (opts.rpc2) p.set('rpc2', opts.rpc2);
    p.set('registry', opts.registry ?? seed.registry);
    p.set('chain', opts.chain ?? '31337');
    if (opts.bond) p.set('bond', String(opts.bond));
    return '?' + p.toString();
  };
  const two = { rpc2: rpc2Secret };

  // 5. browser
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1500, height: 1050 }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    const problems = [];
    const consoleWarnings = [];
    page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
    page.on('console', (m) => {
      if (m.type() === 'error' || /Content Security Policy/i.test(m.text())) problems.push('console: ' + m.text());
      if (m.type() === 'warning') consoleWarnings.push(m.text());
    });
    const text = async (sel = 'body') => (await page.locator(sel).innerText()).replace(/\s+/g, ' ');
    const loadList = async (url, rows = 10) => {
      await page.goto(url);
      await page.waitForFunction((n) => document.querySelectorAll('table.bonds tbody tr').length === n, rows, { timeout: 25000 });
    };
    const loadDetail = async (url) => {
      await page.goto(url);
      await page.waitForSelector('section.verifier', { timeout: 25000 });
      return text();
    };
    const verdictText = async () => text('.verdict');
    const badge = async (host, bond, opts = {}) => {
      await page.goto(`http://127.0.0.1:${host}/badge.html${q({ ...opts, bond })}`);
      await page.waitForFunction(() => document.documentElement.hasAttribute('data-ready'), null, { timeout: 25000 });
      return { t: await text('#badge'), cls: await page.locator('#badge .badge').first().getAttribute('class') };
    };
    let b;

    // ---- 5a. fresh data (the chain has not been warped yet) ---------------------------------------------------
    await mine();
    await loadList(`${base}/index.html${q(two)}`);
    let t = await text();
    check(/CONNECTION: GREEN/.test(await verdictText()), 'two agreeing RPC endpoints, pinned registry, fresh data: CONNECTION GREEN', await verdictText());
    check(/2 RPC ENDPOINTS AGREE/.test(t), 'sources row: 2 endpoints agree');
    check(/Data as of block \d+/.test(t) && /FRESH/.test(t) && /age: \d+s old/.test(t), 'data age shown with block number, FRESH', t.match(/Data as of[^]{0,160}/)?.[0]);
    check(!t.includes('UNKNOWN REGISTRY BYTECODE') && /Known registry "PopperRegistry \(local e2e\)"/.test(t), 'known registry: no red banner, note shown');
    check(t.includes(rpcUrl) && t.includes(`http://127.0.0.1:${P.honest2}/...`) && t.includes('31337'), 'RPC hosts and chain shown prominently');
    check(!t.includes('secret-key-123') && !t.includes('apikey') && !t.includes('hunter2'), 'RPC URL path and query are redacted everywhere on the page');
    check((await page.locator('.prefill-note').allInnerTexts()).filter((x) => /from link, not yet saved/.test(x)).length === 4, 'values taken from the link are marked "from link, not yet saved" (4 fields)');
    check((await page.evaluate(() => localStorage.getItem('popper-client/v1/settings'))) === null, 'link values are NOT silently saved to localStorage');
    check(/Settings source from the page URL \(a link\): used for this visit, NOT saved/.test(t), 'status says the settings came from a link and are not saved');
    check(/NOT in tiers.json rpcs\[\] allow-list/.test(t) === false, 'both RPCs are on the rpcs[] allow-list: no allow-list warning');
    check(/LISTED in tiers.json/.test(t) && !/FROM LINK: not saved/.test(t) && !/RPCs come from the link/.test(t), 'R1: allow-listed link RPCs are trusted (no "from link" caveat)');
    check(/headers, registry code and registry constants agree, and so does the last bond \(#11\); bond data is checked per bond when opened/.test(t), 'R6: the status says what was compared (headers, registry code, registry constants, last bond; bond data per bond)', t.match(/Sources[^]{0,260}/)?.[0]);
    check(/CONNECTION: GREEN 2 independent RPC endpoints, saved by you or allow-listed, agree on headers, registry code and registry constants/.test(await verdictText()), 'R6: the green headline names what was compared', await verdictText());

    const rows = await page.locator('table.bonds tbody tr').allInnerTexts();
    check(rows.length === 10, 'page 1 lists 10 of 11 bonds', String(rows.length));
    check(/Page 1 of 2/.test(t), 'pager says page 1 of 2');
    check(/KNOWN/.test(rows[0]) && !/UNAUDITED/.test(rows[0]) && /1,000,000 mUSD/.test(rows[0]), 'bond 1: known verifier, vault A, amount normalised by 6 decimals', rows[0]);
    check(/UNAUDITED/.test(rows[4]), 'bond 5 (theater verifier) flagged UNAUDITED', rows[4]);
    check(/DRAWDOWN -20%/.test(rows[5]) && /UNVETTED/.test(rows[5]), 'bond 6: drawdown and UNVETTED vault', rows[5]);
    check(/\[asset 0x[0-9A-Za-z]{4}\.\.\.[0-9A-Za-z]{4}\]/.test(rows[5]), 'bond 6 (unvetted vault): the asset address is printed next to the amount', rows[5]);
    check(!/\[asset/.test(rows[0]), 'bond 1 (vault in tiers.json): no extra asset tag');
    const capCell = async (n) => (await page.locator('table.bonds tbody tr').nth(n).locator('td').nth(4).innerText()).replace(/\s+/g, ' ');
    check(/-days \[asset 0x[0-9A-Za-z]{4}\.\.\.[0-9A-Za-z]{4}\]$/.test(await capCell(5)), 'R7: bond 6 (unvetted vault): the survival capital-days cell carries the asset address', await capCell(5));
    check(/-days$/.test(await capCell(0)) && !/\[asset/.test(await capCell(0)), 'R7: bond 1 (vetted vault): capital-days without the extra tag', await capCell(0));
    for (const [i, kind] of [[6, 'INSIDER-PROVABLE'], [7, 'INSIDER-PROVABLE'], [8, 'INSIDER-PROVABLE'], [9, 'FLIP-CONTESTABLE']]) {
      check(rows[i].includes(kind) && /claim semantics NOT verified/.test(rows[i]) && /on-chain 0x/.test(rows[i]) && /codehash 0x/.test(rows[i]), `bond ${i + 1}: ${kind} chip, claim-semantics caveat, on-chain address + codehash`, rows[i]);
    }
    check(/KNOWN/.test(rows[6]) && !/AUDITED /.test(rows[6].replace('NOT audited', '')), 'Phase-1 verifiers are KNOWN (never AUDITED)', rows[6]);
    check(rows.slice(0, 10).every((r) => !/CLAIM INVALID/.test(r)), 'no claim is rejected by its verifier (validateClaim true for bonds 7-10)');
    // L3: chip classes come from the shared severity table (assess.js FLAGS): red / amber / info exactly as the table says
    const chipLevels = async (label) => page.locator('table.bonds .chip', { hasText: label }).evaluateAll((els) => els.map((e) => [...e.classList].find((c) => /^chip-/.test(c))));
    check((await chipLevels('DRAWDOWN -20%')).every((c) => c === 'chip-red') && (await chipLevels('DRAWDOWN -20%')).length > 0, 'L3: DRAWDOWN -20% chip is red (table: amber, red from 10%)', JSON.stringify(await chipLevels('DRAWDOWN -20%')));
    check((await chipLevels('UNVETTED')).length > 0 && (await chipLevels('UNVETTED')).every((c) => c === 'chip-amber'), 'L3: UNVETTED chip is amber', JSON.stringify(await chipLevels('UNVETTED')));
    check((await chipLevels('UNAUDITED')).length > 0 && (await chipLevels('UNAUDITED')).every((c) => c === 'chip-red'), 'L3: UNAUDITED chip is red', JSON.stringify(await chipLevels('UNAUDITED')));
    check((await chipLevels('INSIDER-PROVABLE')).length > 0 && (await chipLevels('INSIDER-PROVABLE')).every((c) => c === 'chip-amber'), 'L3: INSIDER-PROVABLE chip is amber', JSON.stringify(await chipLevels('INSIDER-PROVABLE')));

    await page.goto(`${base}/index.html${q(two)}#/?page=2`);
    await page.waitForFunction(() => document.querySelectorAll('table.bonds tbody tr').length === 1, null, { timeout: 25000 });
    t = await text();
    check(/Bonds #11 to #11 of 11/.test(t) && /UNVETTED/.test(t), 'page 2 lists bond 11 (canary verifier in the unvetted vault)');

    // single endpoint: amber
    await loadList(`${base}/index.html${q()}`);
    t = await text();
    check(/CONNECTION: AMBER/.test(await verdictText()) && /SINGLE SOURCE/.test(t), 'one RPC endpoint: CONNECTION AMBER "single source"', await verdictText());
    check(/one RPC endpoint only|SINGLE SOURCE/.test(t), 'single source is spelled out');

    // ---- 5a2. R1: RPCs from a link are amber until the user saves them (or tiers.json lists them) ----------------------
    {
      await mine();
      const nb = `http://127.0.0.1:${ports.norpcs}`; // registry pinned, rpcs[] EMPTY
      await loadList(`${nb}/index.html${q(two)}`);
      t = await text();
      const vt = await verdictText();
      check(/CONNECTION: AMBER/.test(vt) && /RPCs come from the link: not verified by you; save them or add them to tiers.json rpcs\[\] to trust/.test(vt), 'R1: two agreeing RPCs from the LINK on a pinned registry: AMBER, headline says they come from the link', vt);
      check(/2 RPC ENDPOINTS AGREE/.test(t) && (await page.locator('.prefill-note').allInnerTexts()).filter((x) => /from link, not yet saved/.test(x)).length === 4, 'R1: the endpoints do agree (so only their origin caps the verdict) and the form still marks them "from link"');
      check((await page.locator('.inuse .chip-amber').allInnerTexts()).filter((x) => /FROM LINK: not saved, not in tiers.json rpcs\[\]/.test(x)).length === 2, 'R1: both RPC rows are marked "FROM LINK: not saved"');
      check((await page.evaluate(() => localStorage.getItem('popper-client/v1/settings'))) === null, 'R1: the link RPCs were NOT auto-saved');
      b = await badge(ports.norpcs, 1, two);
      check(/RPC from link/.test(b.t) && /rpc from link, not verified by you/.test(b.t) && /badge-warn/.test(b.cls) && !/0 admin keys/.test(b.t), 'R1: the badge for link RPCs is amber "RPC from link", no positive sentence', b.t + ' | ' + b.cls);
      check((await page.evaluate(() => localStorage.getItem('popper-client/v1/settings'))) === null, 'R1: the badge page never saves its RPCs either');
      // save them: now they are the user's own and the very same view is GREEN
      await loadList(`${nb}/index.html${q(two)}`);
      await page.getByRole('button', { name: 'Connect and save' }).click();
      await page.waitForFunction(() => /CONNECTION: GREEN/.test(document.querySelector('.verdict')?.innerText || ''), null, { timeout: 25000 });
      check(/SAVED by you/.test(await text('.inuse')) && !/RPCs come from the link/.test(await text()), 'R1: after "Connect and save" the same two RPCs are GREEN ("SAVED by you")', await verdictText());
      b = await badge(ports.norpcs, 1, two);
      check(/badge-ok/.test(b.cls) && /registry: 0 admin keys/.test(b.t) && !/from link/.test(b.t), 'R1: the badge for RPCs the viewer saved: positive again', b.t + ' | ' + b.cls);
      // a link that brings DIFFERENT RPCs is back to amber even though other settings are saved
      await loadList(`${nb}/index.html${q({ rpc: rpcUrl, rpc2: `http://127.0.0.1:${P.slow}` })}`);
      check(/CONNECTION: AMBER/.test(await verdictText()) && /RPCs come from the link/.test(await verdictText()), 'R1: saved settings do not vouch for other RPCs that arrive in a link', await verdictText());
      await page.evaluate(() => localStorage.clear());
    }

    // ---- 5b. detail views of the Phase-1 bonds -----------------------------------------------------------------
    t = await loadDetail(`${base}/index.html${q(two)}#/bond/7`);
    const nFields = await page.locator('table.fields').last().locator('tbody tr').count();
    check(nFields === FIELD_COUNT && FIELD_COUNT === 22, `detail: all ${FIELD_COUNT} Bond fields listed`, String(nFields));
    check(/Claim params \(raw hex\)/.test(t) && /Last yield skim at/.test(t) && /Asset pinned at creation/.test(t), 'detail: new fields (lastSkimAt, asset) and the claimParams label');
    check(!/trancheRecipient|Tranche recipient/.test(t), 'detail: no trancheRecipient anywhere');
    check(/Tranche \d+(\.\d+)?% of a slash, burned/.test(t) || /0%/.test(t), 'detail: tranche is described as burned');
    check(/INSIDER-PROVABLE/.test(t) && !/FLIP-CONTESTABLE/.test(t), 'bond 7: INSIDER-PROVABLE chip, no flip chip');
    check(/verifier code known \(not audited\); claim semantics NOT verified/.test(t), 'bond 7: static "claim semantics NOT verified" caveat beside the verifier chip');
    check(t.includes('Verifier address (on chain)') && t.includes(seed.canaryVerifier) && /Verifier codehash \(computed here\) 0x[0-9a-f]{64}/.test(t), 'bond 7: on-chain verifier address and locally computed codehash shown');
    check(/Tier label \(tiers.json, NOT authoritative\)/.test(t), 'bond 7: tier label is marked NOT authoritative');
    check(/validateClaim\(claimParams\) on the verifier: VALID/.test(t) && t.includes('Canary hash') && t.includes(seed.canaryHash), 'bond 7: validateClaim VALID and the decoded canary hash matches the seed', t.match(/Decoded claim[^]{0,200}/)?.[0]);
    check(/Bond-state hash/.test(t) && /identical on 2 independent RPC endpoints/.test(t), 'detail: bond-state hash identical on 2 RPC endpoints');
    t = await loadDetail(`${base}/index.html${q(two)}#/bond/8`);
    check(t.includes('Key ' + seed.keyAddress) && t.includes('Tag ' + seed.keyTag) && /validateClaim\(claimParams\) on the verifier: VALID/.test(t), 'bond 8 (KeyCompromise): key and tag decoded, validateClaim VALID');
    t = await loadDetail(`${base}/index.html${q(two)}#/bond/9`);
    check(t.includes('Release key ' + seed.releaseKey) && t.includes('Manifest root ' + seed.releaseRoot) && /VALID/.test(t), 'bond 9 (SignedRelease): release key and manifest root decoded');
    t = await loadDetail(`${base}/index.html${q(two)}#/bond/10`);
    check(/FLIP-CONTESTABLE \(spot predicate\)/.test(t) && !/INSIDER-PROVABLE/.test(t), 'bond 10: FLIP-CONTESTABLE (spot predicate) chip, not insider-provable');
    check(t.includes('Target ' + seed.vaultA) && t.includes('Target codehash ' + seed.invariantCodehash) && /Selector 0x01e1d114/.test(t) && /Op >= \(3\)/.test(t) && /Bound 1000000000000/.test(t), 'bond 10: target, codehash, selector, op and bound decoded', t.match(/Decoded claim[^]{0,400}/)?.[0]);
    check(/Target code today: MATCHES the pinned codehash/.test(t) && /VALID/.test(t), 'bond 10: target code matches and validateClaim VALID');
    check(/current-block spot predicate/.test(t), 'bond 10: the spot-predicate caveat is printed');

    // unvetted vaults: bonds 6 and 11
    t = await loadDetail(`${base}/index.html${q(two)}#/bond/11`);
    check(/UNVETTED VAULT/.test(t) && /Principal is booked at the vault's own convertToAssets/.test(t) && /\[asset 0x/.test(t), 'bond 11 detail: UNVETTED VAULT, principal caveat, asset address beside the amount');
    t = await loadDetail(`${base}/index.html${q(two)}#/bond/5`);
    check(/UNAUDITED VERIFIER - MAY BE UNFALSIFIABLE/.test(t), 'bond 5 detail: UNAUDITED VERIFIER banner');

    // ---- 5c. badges --------------------------------------------------------------------------------------------
    await mine();
    b = await badge(ports.trusted, 1, two);
    check(/^1M mUSD bonded · (<0\.1|0) days unbroken · registry: 0 admin keys \(verifier\/vault not covered\)/.test(b.t) && /badge-ok/.test(b.cls), 'badge bond 1 (2 RPCs, known registry+verifier+vault, fresh): positive wording with the coverage caveat, green', b.t + ' | ' + b.cls);
    check(/chain 31337/.test(b.t) && /registry 0x5FbD\.\.\.0aa3/.test(b.t) && /rpc 127\.0\.0\.1:\d+ \+ 127\.0\.0\.1:\d+/.test(b.t) && /block \d+, \d+s old/.test(b.t), 'badge: chain, registry, both rpc hosts, block and age', b.t);
    check(!b.t.includes('secret-key-123') && !b.t.includes('apikey'), 'badge: RPC path / query not shown');
    const href = await page.locator('#badge a').first().getAttribute('href');
    check(/^index\.html\?/.test(href) && !/^[a-z]+:|^\/\//i.test(href) && /#\/bond\/1$/.test(href), 'badge link is a relative link into the LOCAL client', href);
    b = await badge(ports.trusted, 1);
    check(/single source/.test(b.t) && /badge-warn/.test(b.cls) && !/0 admin keys/.test(b.t), 'badge with ONE rpc: amber, "single source", and no positive sentence', b.t + ' | ' + b.cls);
    b = await badge(ports.shipped, 1, two);
    check(!b.t.includes('0 admin keys') && /unverified registry/.test(b.t) && /badge-bad/.test(b.cls), 'badge, unknown registry: unverified, red, no "0 admin keys"', b.t);
    b = await badge(ports.trusted, 5, two);
    check(/UNAUDITED VERIFIER/.test(b.t) && !b.t.includes('0 admin keys') && /badge-bad/.test(b.cls), 'badge bond 5: theater verifier called out', b.t);
    for (const bond of [6, 11]) {
      b = await badge(ports.trusted, bond, two);
      check(/UNVETTED VAULT/.test(b.t) && !/badge-ok/.test(b.cls) && !b.t.includes('0 admin keys') && !b.t.includes('mUSD') && /raw units of 0x/.test(b.t), `badge bond ${bond}: UNVETTED VAULT, not green, no symbol, no "0 admin keys", raw units + asset address`, b.t + ' | ' + b.cls);
    }
    b = await badge(ports.trusted, 7, two);
    check(/INSIDER-PROVABLE/.test(b.t) && !/badge-ok/.test(b.cls), 'badge bond 7: INSIDER-PROVABLE, not green', b.t);
    b = await badge(ports.trusted, 10, two);
    check(/FLIP-CONTESTABLE/.test(b.t) && !/badge-ok/.test(b.cls), 'badge bond 10: FLIP-CONTESTABLE, not green', b.t);
    // R7: a vetted vault whose token misbehaves: the problem is written into the badge and no positive sentence stands next to it
    b = await badge(ports.trusted, 1, { rpc: evilUrl });
    check(/TOKEN METADATA PROBLEM/.test(b.t) && !/0 admin keys/.test(b.t) && !/badge-ok/.test(b.cls) && !b.t.includes('mUSD'), 'R7: badge bond 1 with a hostile token: TOKEN METADATA PROBLEM, no "0 admin keys", no symbol', b.t + ' | ' + b.cls);
    // R2: flags the badge used to ignore
    b = await badge(ports.trusted, 10, { rpc: targetChangedUrl });
    check(/CLAIM TARGET CHANGED \(bond can no longer be falsified\)/.test(b.t) && /badge-bad/.test(b.cls) && !/0 admin keys/.test(b.t), 'R2: badge bond 10 whose invariant target changed: red, with explicit text', b.t + ' | ' + b.cls);
    b = await badge(ports.trusted, 7, { rpc: validateFailsUrl });
    check(/CLAIM NOT VALIDATED/.test(b.t) && /badge-warn/.test(b.cls) && !/0 admin keys/.test(b.t), 'R2: badge bond 7 whose validateClaim could not be read: amber, with explicit text', b.t + ' | ' + b.cls);
    t = await loadDetail(`${base}/index.html${q({ rpc: targetChangedUrl })}#/bond/10`);
    check(/The invariant target no longer has the codehash pinned in the claim/.test(t) && /DIFFERS from the pinned codehash/.test(t), 'R2: the full client shows the same flag for bond 10 (red banner)', t.match(/invariant target[^]{0,80}/)?.[0]);
    check((await page.locator('.banner-red').allInnerTexts()).some((x) => /invariant target no longer has the codehash/.test(x)), 'R2: ... as a red DANGER banner');
    // R8: tiers.json that says nothing (or false) about the risk flags: the chips still appear
    await loadList(`http://127.0.0.1:${ports.noflags}/index.html${q(two)}`);
    const nfRows = await page.locator('table.bonds tbody tr').allInnerTexts();
    check([6, 7, 8].every((i) => nfRows[i].includes('INSIDER-PROVABLE') && !nfRows[i].includes('FLIP-CONTESTABLE')) && nfRows[9].includes('FLIP-CONTESTABLE') && !nfRows[9].includes('INSIDER-PROVABLE'), 'R8: Phase-1 verifier entries without (or with false) risk flags still show INSIDER-PROVABLE / FLIP-CONTESTABLE', nfRows.slice(6, 10).join(' || ').slice(0, 300));
    b = await badge(ports.noflags, 7, two);
    check(/INSIDER-PROVABLE/.test(b.t) && !/badge-ok/.test(b.cls), 'R8: the badge too', b.t);
    // L4: ... and the claim of each Phase-1 bond is still decoded and validated although tiers.json omits (or lies about) its claimKind
    t = await loadDetail(`http://127.0.0.1:${ports.noflags}/index.html${q(two)}#/bond/7`);
    check(/validateClaim\(claimParams\) on the verifier: VALID/.test(t) && t.includes('Canary hash') && t.includes(seed.canaryHash), 'L4: bond 7, tiers.json without claimKind: claim decoded as a canary and validated', t.match(/Decoded claim[^]{0,200}/)?.[0]);
    t = await loadDetail(`http://127.0.0.1:${ports.noflags}/index.html${q(two)}#/bond/8`);
    check(t.includes('Key ' + seed.keyAddress) && t.includes('Tag ' + seed.keyTag) && /INSIDER-PROVABLE/.test(t) && !/FLIP-CONTESTABLE/.test(t), 'L4: bond 8, tiers.json claims it is a canary with no flags: still decoded as a key-compromise claim, still INSIDER-PROVABLE only', t.match(/Decoded claim[^]{0,200}/)?.[0]);
    t = await loadDetail(`http://127.0.0.1:${ports.noflags}/index.html${q(two)}#/bond/10`);
    check(t.includes('Target code today') && /MATCHES the pinned codehash/.test(t) && /FLIP-CONTESTABLE/.test(t) && !/INSIDER-PROVABLE/.test(t), 'L4: bond 10, tiers.json says signedRelease with no flags: invariant claim still decoded and checked, still FLIP-CONTESTABLE only', t.match(/Decoded claim[^]{0,200}/)?.[0]);
    // L4: a tiers.json that lists none of the Phase-1 verifiers: UNAUDITED (red), but the risk flag and the claim check stay
    t = await loadDetail(`http://127.0.0.1:${ports.nophase1}/index.html${q(two)}#/bond/7`);
    check(/UNAUDITED VERIFIER - MAY BE UNFALSIFIABLE/.test(t) && /INSIDER-PROVABLE: the holder of the key or secret/.test(t) && /validateClaim\(claimParams\) on the verifier: VALID/.test(t), 'L4: bond 7 with the Phase-1 entries removed from tiers.json: UNAUDITED VERIFIER, INSIDER-PROVABLE banner and the claim check remain', t.slice(0, 400));
    b = await badge(ports.nophase1, 7, two);
    check(/UNAUDITED VERIFIER/.test(b.t) && /INSIDER-PROVABLE/.test(b.t) && /badge-bad/.test(b.cls) && !/0 admin keys/.test(b.t), 'L4: the badge for it: UNAUDITED VERIFIER and INSIDER-PROVABLE, red', b.t + ' | ' + b.cls);
    b = await badge(ports.trusted, 1, { rpc: lyingUrl, rpc2: rpc2Secret });
    check(/DISAGREE/.test(b.t) && /badge-bad/.test(b.cls) && !b.t.includes('0 admin keys'), 'badge: a lying RPC against an honest one is RED and shows nothing', b.t);

    // ---- 5d. adversarial RPCs ---------------------------------------------------------------------------------
    await page.goto(`${base}/index.html${q({ rpc: lyingUrl, rpc2: rpc2Secret })}`);
    await page.waitForSelector('.banner-red', { timeout: 25000 });
    await page.waitForFunction(() => /different data for the last bond/.test(document.body.innerText), null, { timeout: 25000 });
    t = await text();
    check((await page.locator('table.bonds').count()) === 0 && /different data for the last bond \(#11\)/.test(t), 'lying RPC (changed principal) vs honest RPC: red at CONNECT time (last bond), no bond data shown', t.slice(0, 300));
    check(/CONNECTION: RED/.test(await verdictText()), 'verdict is RED when the endpoints disagree', await verdictText());

    // a lie about a bond that is NOT the last one is caught when that bond is opened (per-bond state hash)
    await page.goto(`${base}/index.html${q({ rpc: lying3Url, rpc2: rpc2Secret })}`);
    await page.waitForFunction(() => /different data for bond #3/.test(document.body.innerText), null, { timeout: 25000 });
    t = await text();
    check((await page.locator('table.bonds').count()) === 0 && /CONNECTION: RED/.test(await verdictText()), 'lying about bond #3 only: connect is fine, the list load turns it RED and shows nothing', t.slice(0, 200));

    // R6: on #/hunt no bond page is ever loaded; the registry-level lies must already be red at connect time
    await page.goto(`${base}/index.html${q({ rpc: lyingUrl, rpc2: rpc2Secret })}#/hunt`);
    await page.waitForFunction(() => /different data for the last bond/.test(document.body.innerText), null, { timeout: 25000 });
    check(/CONNECTION: RED/.test(await verdictText()) && (await page.locator('#h-bond').count()) === 0, 'R6: #/hunt with a lying last bond: RED at connect, the hunt form is not offered', await verdictText());
    await page.goto(`${base}/index.html${q({ rpc: rpcUrl, rpc2: feeSinkUrl })}#/hunt`);
    await page.waitForFunction(() => /different data for block/.test(document.body.innerText), null, { timeout: 25000 });
    t = await text();
    check(/CONNECTION: RED/.test(await verdictText()) && /feeSink/.test(t) && (await page.locator('#h-bond').count()) === 0, 'R6: #/hunt with a lying FEE_SINK: RED at connect, naming feeSink', t.slice(0, 260));

    // R5: an endpoint that answers a request for block N with block 3 and no hash is never green
    await page.goto(`${base}/index.html${q({ rpc: rpcUrl, rpc2: wrongBlockUrl })}`);
    await page.waitForFunction(() => /answered a request for block \d+ with block 3/.test(document.body.innerText), null, { timeout: 25000 });
    check(/CONNECTION: RED/.test(await verdictText()) && (await page.locator('table.bonds').count()) === 0, 'R5: "number 0x3, no hash" for a pinned block: RED, nothing shown', await verdictText());
    b = await badge(ports.trusted, 1, { rpc: rpcUrl, rpc2: wrongBlockUrl });
    check(/DISAGREE/.test(b.t) && /badge-bad/.test(b.cls), 'R5: the badge is red for it too', b.t);

    await page.goto(`${base}/index.html${q({ rpc: evilUrl })}#/bond/1`);
    await page.waitForSelector('section.verifier', { timeout: 25000 });
    t = await text();
    check((await page.evaluate(() => window.__pwned)) === undefined, 'hostile symbol(): no script executed');
    check((await page.locator('#main img, #main script').count()) === 0, 'hostile symbol(): no injected elements');
    check(/symbol: REJECTED \(escaped: /.test(t) , 'hostile symbol: rejected, only an inert escaped excerpt is shown (as text, never as elements)', t.match(/symbol:[^]{0,120}/)?.[0]);
    check(/decimals: unavailable/.test(t) && /raw units of 0x/.test(t), 'hostile decimals: raw units with the asset address, never a formatted amount', t.match(/Bonded[^]{0,160}/)?.[0]);
    check(/NOT in tiers.json rpcs\[\] allow-list/.test(t) && /CONNECTION: AMBER/.test(await verdictText()), 'an RPC outside the rpcs[] allow-list is amber');

    await page.goto(`${base}/index.html${q({ rpc: noCodeUrl })}`);
    await page.waitForSelector('.banner', { timeout: 25000 });
    await page.waitForFunction(() => /CODE UNAVAILABLE/.test(document.body.innerText), null, { timeout: 25000 });
    t = await text();
    check(/CODE UNAVAILABLE/.test(t) && /retry/.test(t) && !/NO CODE AT REGISTRY ADDRESS/.test(t) && !/UNKNOWN REGISTRY BYTECODE/.test(t), 'code fetch failure is "CODE UNAVAILABLE, retry", not "no code" / "unknown registry"', t.slice(0, 300));
    check(/CONNECTION: AMBER CODE UNAVAILABLE/.test(await verdictText()) && !/not recognised/.test(await verdictText()), 'R3: the headline is AMBER "CODE UNAVAILABLE ... retry" (not a red "registry not recognised")', await verdictText());
    check((await page.locator('.banner-red').count()) === 0, 'R3: no red DANGER banner for a transient code fetch failure', await page.locator('.banner-red').allInnerTexts().then((x) => x.join(' | ')));
    b = await badge(ports.trusted, 1, { rpc: noCodeUrl });
    check(/REGISTRY CODE UNAVAILABLE, retry/.test(b.t) && /badge-warn/.test(b.cls) && !/unverified registry/.test(b.t), 'R3: the badge is amber "registry code unavailable, retry"', b.t + ' | ' + b.cls);

    // L1: an amber "CODE UNAVAILABLE" is listed before the red "SOURCES DISAGREE" (first endpoint cannot fetch the registry code,
    // second endpoint lies about FEE_SINK): the headline must be the RED reason, and the amber one stays in the banner list.
    await page.goto(`${base}/index.html${q({ rpc: noCodeUrl, rpc2: feeSinkUrl })}`);
    await page.waitForFunction(() => /different data for block/.test(document.body.innerText), null, { timeout: 25000 });
    t = await text();
    check(/^CONNECTION: RED RPC SOURCES DISAGREE: .*feeSink/.test(await verdictText()), 'L1: red verdict: the headline is the RED "RPC SOURCES DISAGREE", not the amber "CODE UNAVAILABLE" listed above it', await verdictText());
    check(!/^CONNECTION: RED CODE UNAVAILABLE/.test(await verdictText()) && /CODE UNAVAILABLE/.test(t), 'L1: the amber reason is still listed as a banner', t.slice(0, 300));

    // L2: a transient per-call RPC error on ONE endpoint during the connect-time cross-check is amber "not cross-checked", not red
    await page.goto(`${base}/index.html${q({ rpc: rpcUrl, rpc2: feeSinkFailsUrl })}#/hunt`);
    await page.waitForFunction(() => /could not be read from the second endpoint/.test(document.body.innerText), null, { timeout: 25000 });
    t = await text();
    check(/^CONNECTION: AMBER NOT FULLY CROSS-CHECKED: .*feeSink could not be read from the second endpoint \(network or RPC error\), so it was not cross-checked; retry/.test(await verdictText()), 'L2: FEE_SINK failing on one endpoint: AMBER "not fully cross-checked", not a red disagreement', await verdictText());
    check((await page.locator('.banner-red').count()) === 0 && (await page.locator('#h-bond').count()) === 1, 'L2: no red banner, the hunt form is offered (nothing is withheld on an amber verdict)', t.slice(0, 260));
    await page.goto(`${base}/index.html${q({ rpc: rpcUrl, rpc2: lastBondFailsUrl })}`);
    await page.waitForFunction(() => /could not be fully cross-checked/.test(document.body.innerText), null, { timeout: 25000 });
    await page.waitForFunction(() => document.querySelectorAll('table.bonds tbody tr').length === 10, null, { timeout: 25000 });
    check(/^CONNECTION: AMBER NOT FULLY CROSS-CHECKED: .*the last bond \(#11\) could not be fully cross-checked: bond.* could not be read from the second endpoint/.test(await verdictText()) && (await page.locator('.banner-red').count()) === 0, 'L2: getBond(#11) failing on one endpoint: AMBER "could not be fully cross-checked", bonds are still listed', await verdictText());
    check(!/different data for the last bond/.test(await text()), 'L2: and not reported as "different data for the last bond"');

    await page.goto(`${base}/index.html${q({ rpc: latestUrl })}`);
    await page.waitForFunction(() => /NOT PINNED TO A BLOCK/.test(document.body.innerText), null, { timeout: 25000 });
    check(/CONNECTION: AMBER/.test(await verdictText()), 'an RPC that cannot serve block-pinned reads: "not pinned to a block", amber', await verdictText());

    // ---- 5e. unknown / unpinned registry, chain mismatch, file:// -------------------------------------------------
    await loadList(`http://127.0.0.1:${ports.shipped}/index.html${q(two)}`);
    t = await text();
    check(/UNKNOWN REGISTRY BYTECODE - NOT THE CANONICAL IMMUTABLE DEPLOYMENT/.test(t) && /CONNECTION: RED/.test(await verdictText()), 'shipped tiers (no registry pinned): red unknown-registry banner and RED connection');
    const shippedRows = await page.locator('table.bonds tbody tr').allInnerTexts();
    check(!/UNAUDITED/.test(shippedRows[6]) && /UNAUDITED/.test(shippedRows[0]), 'shipped tiers: the Phase-1 verifiers are recognised (bond 7), the mock verifier is not (bond 1)', shippedRows[0] + ' || ' + shippedRows[6]);
    consoleWarnings.length = 0;
    await loadList(`http://127.0.0.1:${ports.unpinned}/index.html${q(two)}`);
    t = await text();
    check(/UNKNOWN REGISTRY BYTECODE/.test(t) && /registry entry "PopperRegistry \(UNPINNED\)" ignored/.test(t) && /not pinned/.test(t), 'tiers registry entry without chainId/address is ignored with a visible warning; the registry shows as unknown', t.match(/ignored[^]{0,160}/)?.[0]);
    check(consoleWarnings.some((w) => /ignored: chainId and address not pinned/.test(w)), 'the unpinned-entry warning is also written to the console', consoleWarnings.join(' | '));
    await page.goto(`${base}/index.html${q({ chain: '1' })}`);
    await page.waitForSelector('.banner-red', { timeout: 25000 });
    t = await text();
    check(/CHAIN MISMATCH/.test(t) && (await page.locator('table.bonds').count()) === 0, 'chain mismatch: warned and nothing loaded');
    await page.goto('file://' + join(repo, 'client', 'index.html'));
    await page.waitForTimeout(500);
    t = await text('#boot-msg');
    check(/file:\/\//.test(t), 'file://: clear message shown', t.slice(0, 160));

    // ---- 5f. hunt panel -----------------------------------------------------------------------------------------
    // Both endpoints are recording stand-ins in front of anvil: every request body they receive is kept (lower-cased), to prove
    // below that the real proof, salt and digest never reach an RPC, not even through the registry cross-check.
    const sentToRpc = [];
    const spy = (r) => sentToRpc.push(JSON.stringify(r).toLowerCase());
    const spyA = proxy(rpcUrl, P.spyA, { mutate: [spy] });
    const spyB = proxy(rpcUrl, P.spyB, { mutate: [spy] });
    const proofHex = '0x' + Buffer.from(seed.falsifyProof).toString('hex');
    const saltBare = seed.falsifySalt.replace(/^0x/, '');
    const digest = cast('keccak', '0x' + saltBare + proofHex.slice(2)); // proofDigest = keccak256(salt ++ proof), by cast
    await page.goto(`${base}/index.html${q({ rpc: spyA, rpc2: spyB })}#/hunt`);
    await page.waitForSelector('#h-bond', { timeout: 25000 });
    await page.fill('#h-bond', String(seed.falsifyBond));
    await page.fill('#h-proof', seed.falsifyProof);
    await page.fill('#h-salt', seed.falsifySalt);
    await page.fill('#h-hunter', seed.hunter.toLowerCase());
    await page.getByRole('button', { name: 'Compute commit hash' }).click();
    await page.waitForSelector('#h-out .hunter-echo', { timeout: 10000 });
    t = await text('#h-out');
    check(t.includes(seed.hunter) && /NO CHECKSUM/.test(t) && /all one case/.test(t), 'hunt: a lowercase hunter address is warned about and the CHECKSUMMED address is echoed first', t.slice(0, 260));
    await page.fill('#h-hunter', flipOneLetter(seed.hunter));
    await page.getByRole('button', { name: 'Compute commit hash' }).click();
    await page.waitForSelector('#h-out .banner-amber', { timeout: 10000 });
    t = await text('#h-out');
    check(/bad EIP-55 checksum/.test(t) && !t.includes('cast send'), 'hunt: a mixed-case address with a bad checksum is rejected and no command is printed', t.slice(0, 200));
    check(!t.includes(seed.hunter) && !/0x[0-9a-fA-F]{8,}/.test(t), 'R4: the rejection does not print a corrected (copyable) address', t.slice(0, 200));
    await page.fill('#h-hunter', seed.hunter);
    await page.getByRole('button', { name: 'Compute and cross-check with registry' }).click();
    await page.waitForSelector('#h-out .chip', { timeout: 25000 });
    await page.waitForFunction(() => /MATCH|MISMATCH|CHECK FAILED/.test(document.querySelector('#h-out').innerText), null, { timeout: 25000 });
    t = await text('#h-out');
    const want = cast('call', seed.registry, 'commitHashOf(uint256,address,bytes32,bytes32)(bytes32)', String(seed.falsifyBond), seed.hunter, digest, seed.falsifySalt, '--rpc-url', rpcUrl);
    check(t.includes(want) && t.includes(digest) && /CHECKSUM OK/.test(t), 'hunt: the commit hash and proofDigest shown by the page equal `cast call commitHashOf` for the digest `cast keccak` computes from salt ++ proof', t.slice(0, 220));
    check(t.includes('MATCH') && !t.includes('MISMATCH') && /throwaway test vector/.test(t), 'hunt: the registry cross-check says MATCH, for a throwaway vector', t.slice(0, 400));
    check(/proofDigest = keccak256\(salt \+\+ proof\)/.test(t) && /Computed locally in this page\. The proof and the salt were not sent to any RPC/.test(t), 'C1: the hunt panel labels the digest and says it was computed locally', t.slice(0, 300));
    check(t.includes(`cast send ${seed.registry} "commitChallenge(uint256,bytes32)"`) && /--gas-limit 500000/.test(t), 'hunt: cast commands use the checksummed registry and an explicit reveal gas limit');
    check(/Set the gas limit explicitly to 500,000/.test(t) && /315,000/.test(t) && /465,000/.test(t) && !/400,000/.test(t), 'C2: the reveal gas text says 500,000 (about 315,000 left at the verifier, about 465,000 in total)', t.slice(-500));
    t = await text('#main');
    check(!/mempool observer cannot steal/i.test(t) && /ordering authority/.test(t) && /private relay or private mempool/.test(t), 'C1: the old "mempool observer cannot steal the proof" claim is gone; the ordering-authority limit is stated', t.slice(0, 300));
    const everySent = sentToRpc.join('\n');
    check(sentToRpc.length > 10 && sentToRpc.some((x) => x.includes(COMMIT_HASH_OF_SEL.slice(2))), 'C1: the recording endpoints did see the cross-check (a commitHashOf call), so the spy works', `${sentToRpc.length} requests`);
    check([saltBare, digest.slice(2), proofHex.slice(2), want.slice(2)].every((n) => !everySent.includes(n.toLowerCase())), 'C1: the real salt, proofDigest, proof and commit hash were never sent to either RPC');

    // ---- 5g. link values are only saved when the user submits -------------------------------------------------
    await page.goto(`${base}/index.html${q(two)}`);
    await page.waitForSelector('table.bonds', { timeout: 25000 });
    check((await page.evaluate(() => localStorage.getItem('popper-client/v1/settings'))) === null, 'before submit: nothing saved');
    await page.getByRole('button', { name: 'Connect and save' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.prefill-note .chip').length === 0, null, { timeout: 10000 });
    check((await page.evaluate(() => localStorage.getItem('popper-client/v1/settings'))) !== null && (await page.locator('.prefill-note .chip').count()) === 0, 'after "Connect and save": saved, and the "from link" marks are gone');
    await page.evaluate(() => localStorage.clear());

    // ---- 5h. blocked localStorage (SecurityError) does not break startup ---------------------------------------
    const ctx2 = await browser.newContext({ viewport: { width: 1200, height: 900 } });
    await ctx2.addInitScript(() => {
      Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new DOMException('The operation is insecure.', 'SecurityError'); } });
    });
    const p2 = await ctx2.newPage();
    const errors2 = [];
    p2.on('pageerror', (e) => errors2.push(e.message));
    await p2.goto(`${base}/index.html`);
    await p2.waitForSelector('#in-rpc', { timeout: 15000 });
    check((await p2.locator('#boot-msg').count()) === 0 && errors2.length === 0, 'blocked localStorage: the page still starts (no startup failure, no page error)', errors2.join('|'));
    await p2.fill('#in-rpc', rpcUrl);
    await p2.fill('#in-registry', seed.registry);
    await p2.fill('#in-chain', '31337');
    await p2.getByRole('button', { name: 'Connect and save' }).click();
    await p2.waitForSelector('table.bonds tbody tr', { timeout: 25000 });
    check(/Browser storage is unavailable or blocked/.test((await p2.locator('#form-errors').innerText()).replace(/\s+/g, ' ')), 'blocked localStorage: says the settings are kept for this tab only', await p2.locator('#form-errors').innerText());
    check(errors2.length === 0, 'blocked localStorage: no page errors while connecting', errors2.join('|'));
    await ctx2.close();

    // ---- 5i. stale-render race: a slow render of route A must not overwrite route B -------------------------
    await loadList(`${base}/index.html${q({ rpc: slowUrl })}`);
    await page.evaluate(() => {
      location.hash = '#/bond/7';
      setTimeout(() => (location.hash = '#/hunt'), 60);
    });
    await page.waitForTimeout(6000);
    t = await text('#main');
    check((await page.locator('#view-title').innerText()) === 'How to hunt' && !/Bond #7/.test(t), 'rapid navigation: the slow bond-7 render does not overwrite the later "How to hunt" route', t.slice(0, 120));

    // ---- 6. time travel: let the hunter commit mature, falsify bond 3, then pass the 14-day unbond and settle bond 4
    await rpc(rpcUrl, 'anvil_increaseTime', [11 * 60]);
    await mine();
    cast('send', seed.registry, 'revealAndFalsify(uint256,bytes,bytes32)', String(seed.falsifyBond), proofHex, seed.falsifySalt, '--gas-limit', '500000', '--private-key', seed.hunterKey, '--rpc-url', rpcUrl);
    await rpc(rpcUrl, 'anvil_increaseTime', [15 * 86400]);
    await mine();
    cast('send', seed.registry, 'settle(uint256)', String(seed.settleBond), '--gas-limit', '3000000', '--private-key', seed.hunterKey, '--rpc-url', rpcUrl);
    const states = [];
    for (let i = 1; i <= 6; i++) states.push(await stateOf(i));
    log('raw bond states after warps (bonds 1-6):', states.join(','));

    // ---- 7. after the warps ------------------------------------------------------------------------------------
    await loadList(`${base}/index.html${q(two)}`);
    t = await text();
    check(['ACTIVE', 'UNBONDING', 'FALSIFIED', 'WITHDRAWN'].every((s) => t.includes(s)), 'all four lifecycle states present');
    check(/DRAWDOWN -20%/.test(t), 'drawdown flag on bond 6');
    check(/unbond ready in 7[45]d/.test(t), 'UNBONDING countdown (bond 2)', t.match(/unbond ready in [^ ]+ ?[^ ]*/g)?.join('|'));
    check(/slashable until .{1,40}? and until settle\(\) is called/.test(t) && /BROKEN/.test(t), 'slashable-until shown with "and until settle() is called"; falsified bond shows BROKEN', t.match(/slashable until.{0,80}/)?.[0]);
    const rows2 = await page.locator('table.bonds tbody tr').allInnerTexts();
    check(/15(\.\d)? d/.test(rows2[0]), 'bond 1 days unbroken ~15', rows2[0]);
    check(!/DRAWDOWN/.test(rows2[1]) && !/DRAWDOWN/.test(rows2[4]), 'rounding dust (1 unit) is not flagged as drawdown', rows2[1] + ' || ' + rows2[4]);
    const v = await verdictText();
    check(/CONNECTION: AMBER/.test(v) && /AHEAD of your clock/.test(await text()), 'chain time ~15 days ahead of the wall clock: AMBER, "AHEAD of your clock"', v);
    await page.screenshot({ path: SHOT, fullPage: true });
    log('screenshot', SHOT);

    // stale data: two honest endpoints that both serve a block 30 minutes older than their chain says
    const latestTs = BigInt((await rpc(rpcUrl, 'eth_getBlockByNumber', ['latest', false])).timestamp);
    const shift = Number(latestTs - BigInt(Math.floor(Date.now() / 1000))) + 1800;
    const staleA = proxy(rpcUrl, P.shiftA, { mutate: [shiftTime(shift)] });
    const staleB = proxy(rpcUrl, P.shiftB, { mutate: [shiftTime(shift)] });
    await page.goto(`${base}/index.html${q({ rpc: staleA, rpc2: staleB })}`);
    await page.waitForFunction(() => /Data as of/.test(document.body.innerText), null, { timeout: 25000 });
    t = await text();
    check(/STALE DATA/.test(t) && /CHECK AGE/.test(t) && /CONNECTION: AMBER/.test(await verdictText()), 'data older than 5 minutes: "STALE DATA", amber', t.match(/Data as of[^]{0,200}/)?.[0]);
    b = await badge(ports.trusted, 1, { rpc: staleA, rpc2: staleB });
    check(/STALE DATA/.test(b.t) && /badge-warn/.test(b.cls), 'badge with stale data: amber with the age in the text', b.t);

    // ---- 7b. DCO-2: the verdict ages while the page stays open ---------------------------------------------------
    // The page's clock is moved with an init script (Date.now() + a skew that the test can change) so that the chain head is 5 s
    // old at load: GREEN and FRESH. Then the clock jumps +2 h WITHOUT any reload. Each trigger is tested on its own: the 15 s timer
    // (timers running), a route change (timers frozen) and `visibilitychange` (timers frozen). Chain time is moved +2 h as well
    // before each "Refresh from chain", so the refreshed head is fresh again.
    await mine();
    const headTs = Number(BigInt((await rpc(rpcUrl, 'eth_getBlockByNumber', ['latest', false])).timestamp));
    const skew0 = headTs * 1000 + 5000 - Date.now();
    const ctx3 = await browser.newContext({ viewport: { width: 1300, height: 900 } });
    await ctx3.addInitScript((s0) => {
      const realNow = Date.now.bind(Date);
      window.__skew = s0;
      Date.now = () => realNow() + window.__skew;
      window.__frozen = false;
      window.__intervals = [];
      const realSetInterval = window.setInterval.bind(window);
      window.setInterval = (fn, ms, ...rest) => {
        window.__intervals.push(ms);
        return realSetInterval((...a) => {
          if (!window.__frozen && typeof fn === 'function') fn(...a);
        }, ms, ...rest);
      };
    }, skew0);
    const p3 = await ctx3.newPage();
    const errors3 = [];
    p3.on('pageerror', (e) => errors3.push(e.message));
    const norm = (x) => x.replace(/\s+/g, ' ');
    const verdict3 = async () => norm(await p3.locator('.verdict').innerText());
    const body3 = async () => norm(await p3.locator('body').innerText());
    const blockOf = async () => /Data as of block (\d+)/.exec(await body3())?.[1];
    const greenNow = () => p3.waitForFunction(() => /CONNECTION: GREEN/.test(document.querySelector('.verdict')?.innerText || ''), null, { timeout: 25000 });
    const staleNow = (ms = 25000) => p3.waitForFunction(() => /CONNECTION: AMBER/.test(document.querySelector('.verdict')?.innerText || '') && /STALE DATA/.test(document.body.innerText), null, { timeout: ms });
    const refreshFromChain = async (prevBlock) => {
      await rpc(rpcUrl, 'anvil_increaseTime', [7200]);
      await mine();
      await p3.click('#refresh');
      await p3.waitForFunction((b) => {
        const m = /Data as of block (\d+)/.exec(document.body.innerText.replace(/\s+/g, ' '));
        return m && m[1] !== b && /CONNECTION: GREEN/.test(document.querySelector('.verdict')?.innerText || '');
      }, prevBlock, { timeout: 25000 });
    };

    await p3.goto(`${base}/index.html${q(two)}`);
    await greenNow();
    let blk = await blockOf();
    check(/CONNECTION: GREEN/.test(await verdict3()) && /FRESH/.test(await body3()), 'DCO-2: with the clock at the chain head, the connection is GREEN and the data FRESH', await verdict3());
    check((await p3.evaluate(() => window.__intervals)).includes(15000), 'DCO-2: the page installed a 15 s re-evaluation interval', String(await p3.evaluate(() => window.__intervals)));
    await p3.evaluate(() => {
      window.__samePage = 'same-page';
    });
    // (i) the 15 s timer
    await p3.evaluate(() => {
      window.__skew += 7200000;
    });
    await staleNow();
    check(/CONNECTION: AMBER/.test(await verdict3()) && /STALE DATA/.test(await body3()), 'DCO-2 (timer): +2 h on the clock turns the banner amber STALE DATA by itself', await verdict3());
    check((await p3.evaluate(() => window.__samePage)) === 'same-page' && (await blockOf()) === blk, 'DCO-2 (timer): without a reload and still pinned to the same block', `${await blockOf()} vs ${blk}`);
    await refreshFromChain(blk);
    blk = await blockOf();
    check(/CONNECTION: GREEN/.test(await verdict3()) && /FRESH/.test(await body3()), 'DCO-2 (timer): "Refresh from chain" restores GREEN and FRESH', await verdict3());

    // (ii) a route change, timers frozen
    await p3.evaluate(() => {
      window.__frozen = true;
      window.__skew += 7200000;
    });
    await p3.waitForTimeout(400);
    check(/CONNECTION: GREEN/.test(await verdict3()), 'DCO-2 (control): with the timers frozen and no trigger, nothing is re-evaluated (still GREEN on a stale clock)', await verdict3());
    await p3.evaluate(() => {
      location.hash = '#/bond/1';
    });
    await staleNow(10000);
    await p3.waitForSelector('section.verifier', { timeout: 25000 });
    t = norm(await p3.locator('#main').innerText());
    check(/CONNECTION: AMBER/.test(await verdict3()) && /STALE DATA/.test(await body3()), 'DCO-2 (route change): navigating re-evaluates, the banner turns amber STALE DATA', await verdict3());
    check(new RegExp(`WARNING: This view shows chain data as of block ${blk} .{1,160}?It does not update by itself`).test(t) && (await blockOf()) === blk, 'DCO-2: the bond detail carries a warning naming the pinned block and says it does not update by itself, and the data stays pinned to that block', t.slice(0, 260));
    await refreshFromChain(blk);
    blk = await blockOf();
    await p3.waitForFunction(() => !/does not update by itself/.test(document.querySelector('#main')?.innerText || '') && /Bond #1/.test(document.querySelector('#main')?.innerText || ''), null, { timeout: 25000 });
    t = norm(await p3.locator('#main').innerText());
    check(/CONNECTION: GREEN/.test(await verdict3()) && !/does not update by itself/.test(t) && /Bond #1/.test(t), 'DCO-2 (route change): "Refresh from chain" restores GREEN, the warning is gone and the same bond page is shown', await verdict3());

    // (iii) visibilitychange, timers still frozen
    await p3.evaluate(() => {
      window.__skew += 7200000;
    });
    await p3.waitForTimeout(400);
    check(/CONNECTION: GREEN/.test(await verdict3()) && (await p3.evaluate(() => document.hidden)) === false, 'DCO-2 (control): frozen timers, a stale clock and the tab visible: still GREEN until something triggers a check', await verdict3());
    await p3.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await staleNow(10000);
    check(/CONNECTION: AMBER/.test(await verdict3()) && /STALE DATA/.test(await body3()), 'DCO-2 (visibilitychange): the tab becoming visible re-evaluates, the banner turns amber STALE DATA', await verdict3());
    await refreshFromChain(blk);
    check(/CONNECTION: GREEN/.test(await verdict3()), 'DCO-2 (visibilitychange): "Refresh from chain" restores GREEN', await verdict3());
    check(errors3.length === 0, 'DCO-2: no page errors while the verdict ages and is refreshed', errors3.join('|'));
    await ctx3.close();

    // ---- 7c. DCO-7: a framed page saves nothing and marks nothing as "saved by you" -------------------------------
    const ctx4 = await browser.newContext({ viewport: { width: 1300, height: 1000 } });
    const p4 = await ctx4.newPage();
    const errors4 = [];
    p4.on('pageerror', (e) => errors4.push(e.message));
    // The embedding page is served from a second loopback origin (a different port is a different origin): Chromium refuses to let
    // a page on a non-loopback host (even a faked one) embed a loopback page ("local network access checks").
    const framerPort = await freePort();
    const framer = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>framer</title><iframe id="f" src="${base}/index.html${q(two)}" width="1250" height="950"></iframe>`);
    });
    framer.listen(framerPort, '127.0.0.1');
    servers.push(framer);
    await p4.goto(`http://127.0.0.1:${framerPort}/`);
    const frameEl = await p4.waitForSelector('#f');
    const fr = await frameEl.contentFrame();
    await fr.waitForSelector('#frame-warning', { timeout: 25000 });
    const frameText = async () => norm(await fr.locator('body').innerText());
    t = await frameText();
    check(/running inside a frame/.test(t) && /Saving settings is disabled/.test(t), 'DCO-7: a framed page shows the FRAMED warning and says saving is disabled', t.slice(0, 200));
    check(/Connect \(not saved: this page is framed\)/.test(norm(await fr.locator('#settings button[type=submit]').innerText())), 'DCO-7: the submit button says "not saved: this page is framed"');
    await fr.locator('#settings button[type=submit]').click();
    await fr.waitForSelector('table.bonds tbody tr', { timeout: 25000 });
    t = await frameText();
    check((await fr.evaluate(() => localStorage.getItem('popper-client/v1/settings'))) === null, 'DCO-7: submitting inside a frame saves nothing to localStorage');
    check(!/SAVED by you/.test(t) && /from the form of a framed page: used for this visit, NOT saved/.test(t) && /running inside a frame/.test(t), 'DCO-7: no "SAVED by you" styling inside a frame; the settings source says "framed page ... NOT saved"', t.match(/Settings source.{0,100}/)?.[0]);
    // saved settings that exist in the (framed) storage are not read or trusted either
    await fr.evaluate((x) => localStorage.setItem('popper-client/v1/settings', JSON.stringify(x)), { rpc: rpcUrl, rpc2: rpc2Secret, registry: seed.registry, chain: '31337' });
    await fr.goto(`${base}/index.html`);
    await fr.waitForSelector('#frame-warning', { timeout: 25000 });
    await p4.waitForTimeout(800);
    t = await frameText();
    check((await fr.evaluate(() => localStorage.getItem('popper-client/v1/settings'))) !== null, 'DCO-7 (control): the saved settings really are in the frame storage');
    check(!/SAVED by you/.test(t) && !/from this browser's saved settings/.test(t) && (await fr.locator('table.bonds').count()) === 0 && (await fr.inputValue('#in-rpc')) === '', 'DCO-7: a framed page does not read saved settings (no auto-connect, empty form, nothing marked saved)', t.slice(0, 200));
    check(errors4.length === 0, 'DCO-7: no page errors in the framed run', errors4.join('|'));
    await ctx4.close();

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
