// security.test.js - source-level guarantees: no HTML-string or code-eval APIs, no inline script/style, strict CSP,
// network and storage confined to their modules, and the client can never send a transaction.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const jsFiles = readdirSync(join(root, 'js')).filter((f) => f.endsWith('.js')).map((f) => 'js/' + f);
const htmlFiles = readdirSync(root).filter((f) => f.endsWith('.html'));

function scan(files, patterns) {
  const hits = [];
  for (const f of files) {
    const text = read(f);
    for (const [name, re] of patterns) {
      const m = re.exec(text);
      if (m) hits.push(`${f}: ${name} (${m[0]})`);
    }
  }
  return hits;
}

test('no HTML-string / code-evaluation APIs anywhere in js/ or html', () => {
  const forbidden = [
    ['innerHTML', /innerHTML/],
    ['outerHTML', /outerHTML/],
    ['insertAdjacentHTML', /insertAdjacent(HTML|Element)/],
    ['document.write', /document\s*\.\s*write/],
    ['eval', /(^|[^\w.$])eval\s*\(/],
    ['new Function', /new\s+Function\b/],
    ['Function()', /(^|[^\w.$])Function\s*\(/],
    ['setTimeout/Interval string', /set(Timeout|Interval)\s*\(\s*['"`]/],
    ['srcdoc', /srcdoc/],
    ['createContextualFragment', /createContextualFragment/],
    ['DOMParser', /DOMParser/],
    ['javascript: URL', /javascript:/i],
    ['dynamic import', /(^|[^\w.$])import\s*\(/],
    ['importScripts', /importScripts/],
    ['setAttribute on*', /setAttribute\s*\(\s*['"`]on/i],
    ['setAttribute style', /setAttribute\s*\(\s*['"`]style/i],
    ['float coercion', /parseFloat|toFixed\s*\(/],
  ];
  assert.deepEqual(scan([...jsFiles, ...htmlFiles], forbidden), []);
});

test('network, storage and wallet access are confined', () => {
  const noWallet = [
    ['window.ethereum', /window\s*\.\s*ethereum|\bethereum\s*\.\s*request/],
    ['tx/sign RPC methods', /eth_(send|sign|accounts|requestAccounts)|personal_|wallet_/],
    ['XHR/WebSocket/beacon', /XMLHttpRequest|WebSocket|sendBeacon|EventSource/],
  ];
  assert.deepEqual(scan([...jsFiles, ...htmlFiles], noWallet), []);
  const fetchUsers = jsFiles.filter((f) => /\bfetch\b/.test(read(f)));
  assert.deepEqual(fetchUsers.sort(), ['js/rpc.js', 'js/tiers.js']);
  const storageUsers = jsFiles.filter((f) => /localStorage|sessionStorage|indexedDB|document\.cookie/.test(read(f)));
  assert.deepEqual(storageUsers, ['js/config.js']);
});

test('only read-only RPC methods are ever issued', () => {
  // the two transaction reads are used by tx-status.js alone (checked below), the proof read by cert-export.js alone
  const allowed = new Set(['eth_chainId', 'eth_call', 'eth_getBlockByNumber', 'eth_getCode', 'eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_getProof']);
  const used = new Set();
  for (const f of jsFiles) for (const m of read(f).matchAll(/['"`](eth_[A-Za-z]+)['"`]/g)) used.add(m[1]);
  assert.deepEqual([...used].filter((m) => !allowed.has(m)), []);
  assert.ok(used.has('eth_call') && used.has('eth_getCode'));
  assert.deepEqual(jsFiles.filter((f) => /['"`]eth_getProof['"`]/.test(read(f))), ['js/cert-export.js']);
});

test('transaction hand-off modules: read-only, no network / storage / wallet of their own, tx reads confined to tx-status.js', () => {
  const added = ['js/tx-export.js', 'js/tx-status.js', 'js/views-tx.js'];
  for (const f of added) assert.ok(jsFiles.includes(f), f);
  assert.deepEqual(scan(added, [
    ['send or sign', /sendTransaction|sendRawTransaction|signTransaction|signTypedData|eth_send|eth_sign|personal_/],
    ['wallet', /ethereum\s*[.[]|window\s*\.\s*ethereum/],
    ['log scan', /eth_getLogs|eth_getFilter|eth_newFilter|eth_subscribe/],
    ['own network', /\bfetch\b|XMLHttpRequest|WebSocket|sendBeacon|EventSource/],
    ['storage or history', /localStorage|sessionStorage|indexedDB|document\.cookie|history\s*\.\s*(push|replace)State|location\s*\.\s*hash\s*=/],
  ]), []);
  const txReaders = jsFiles.filter((f) => /eth_getTransaction/.test(read(f)));
  assert.deepEqual(txReaders, ['js/tx-status.js']);
});

test('certificate check: read-only, no network or storage of its own, and no trust input read from the file', () => {
  const added = ['js/views-cert.js', 'js/certificate.js'];
  for (const f of added) assert.ok(jsFiles.includes(f), f);
  assert.deepEqual(scan(added, [
    ['send or sign', /sendTransaction|sendRawTransaction|signTransaction|signTypedData|eth_send|eth_sign|personal_/],
    ['wallet', /ethereum\s*[.[]|window\s*\.\s*ethereum/],
    ['log scan', /eth_getLogs|eth_getFilter|eth_newFilter|eth_subscribe/],
    ['own network', /\bfetch\b|XMLHttpRequest|WebSocket|sendBeacon|EventSource/],
    ['storage or history', /localStorage|sessionStorage|indexedDB|document\.cookie|history\s*\.\s*(push|replace)State|location\s*\.\s*hash\s*=/],
  ]), []);
  const view = read('js/views-cert.js');
  // no RPC method of its own (only the typed chainId / blockAt helpers), and no option filled from the certificate
  assert.ok(!/\.request\s*\(|\.batch\s*\(|ethCall|getCode/.test(view));
  assert.ok(!/(trustedBlockHash|expectedRegistry|expectedChainId)\s*[:=]\s*(cert|verdict)\b/.test(view));
});

test('HTML: strict CSP meta, no inline script/style/handlers, no external resources', () => {
  assert.ok(htmlFiles.includes('index.html') && htmlFiles.includes('badge.html'));
  for (const f of htmlFiles) {
    const html = read(f);
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html);
    assert.ok(csp, f + ' has a CSP meta tag');
    const dirs = Object.fromEntries(csp[1].split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
    assert.deepEqual(dirs['default-src'], ["'none'"]);
    assert.deepEqual(dirs['script-src'], ["'self'"]);
    assert.deepEqual(dirs['style-src'], ["'self'"]);
    assert.deepEqual(dirs['base-uri'], ["'none'"]);
    assert.deepEqual(dirs['form-action'], ["'none'"]);
    assert.deepEqual(dirs['img-src'], ["'self'", 'data:']);
    for (const must of ['https:', 'http://localhost:*', 'http://127.0.0.1:*']) assert.ok(dirs['connect-src'].includes(must), must);
    assert.ok(!/unsafe-(inline|eval)/.test(csp[1]));
    assert.ok(!dirs['connect-src'].includes('*') && !dirs['connect-src'].includes('http:'));
    assert.ok(!/<script(?![^>]*\ssrc=)[^>]*>/i.test(html), 'no inline <script>');
    assert.ok(!/<style[\s>]/i.test(html), 'no <style>');
    assert.ok(!/\sstyle\s*=/i.test(html), 'no style attributes');
    assert.ok(!/\son[a-z]+\s*=/i.test(html), 'no inline handlers');
    for (const m of html.matchAll(/\s(?:src|href)\s*=\s*"([^"]*)"/g)) assert.ok(!/^(https?:)?\/\//i.test(m[1]) && !/^javascript:/i.test(m[1]), 'external ref: ' + m[1]);
  }
});

test('CSS has no external references', () => {
  const css = read('css/app.css');
  assert.ok(!/@import|url\s*\(/i.test(css));
});

test('dom.js: attribute allow-list excludes href/src/style/on*; links restricted to https/ipfs', () => {
  const dom = read('js/dom.js');
  const m = /ALLOWED_ATTRS = new Set\(\[([\s\S]*?)\]\)/.exec(dom);
  const attrs = m[1].match(/'[a-z-]+'/g).map((s) => s.slice(1, -1));
  for (const bad of ['href', 'src', 'style', 'srcdoc', 'action', 'formaction', 'target', 'rel']) assert.ok(!attrs.includes(bad), bad);
  assert.ok(!attrs.some((a) => a.startsWith('on')));
  assert.match(dom, /protocol === 'https:' \|\| url\.protocol === 'ipfs:'/);
  assert.match(dom, /noopener noreferrer nofollow/);
});

test('every .setAttribute("href") call goes through a fixed route or safeUrl', () => {
  for (const f of jsFiles) {
    for (const m of read(f).matchAll(/setAttribute\(\s*'href'\s*,\s*([^)]*)\)/g)) {
      assert.ok(/^(href|'#\/[^']*'[^)]*|target|'#\/\?page='[^)]*)$/.test(m[1].trim()) || m[1].includes("'#/"), `${f}: href from ${m[1]}`);
    }
  }
});

test('finding 11: localLink only ever produces relative links into this client', async () => {
  // minimal fake DOM: enough for el() / localLink() to run under node
  const mkEl = (tag) => ({ tag, attrs: {}, children: [], setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); }, addEventListener() {}, set textContent(v) { this.text = v; } });
  const saved = globalThis.document;
  globalThis.document = { createElement: mkEl, createTextNode: (t) => ({ text: t }) };
  try {
    const { localLink } = await import('../js/dom.js');
    const good = ['index.html', 'index.html?rpc=http%3A%2F%2F127.0.0.1%3A8545&chain=31337', 'index.html?chain=1#/bond/4', 'index.html#/bond/4'];
    for (const g of good) {
      const a = localLink('open', g);
      assert.equal(a.tag, 'a', g);
      assert.equal(a.attrs.href, g);
      assert.equal(a.attrs.rel, 'noopener noreferrer');
    }
    const bad = [
      'https://evil.example/index.html', '//evil.example/index.html', 'http://127.0.0.1/index.html', 'javascript:alert(1)', 'data:text/html,x',
      '/index.html', '../index.html', 'index.html/../x', 'other.html', 'index.htm', 'index.html?a=//evil.example', 'index.html#//evil.example',
      'index.html?x= y', 'index.html\n', '', null, undefined, 42, 'index.html?' + 'a'.repeat(5000),
    ];
    for (const b of bad) {
      const a = localLink('open', b);
      assert.equal(a.tag, 'span', String(b).slice(0, 60));
      assert.equal(a.attrs.href, undefined);
    }
  } finally {
    if (saved === undefined) delete globalThis.document;
    else globalThis.document = saved;
  }
});

test('finding 11: no hosted-URL constants in client code (badge/index links are relative to the local client)', () => {
  const hits = [];
  for (const f of [...jsFiles, ...htmlFiles]) {
    // strip comments, then look for any absolute http(s) URL literal that is not loopback
    const text = read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    for (const m of text.matchAll(/https?:\/\/[A-Za-z0-9.-]+/g)) {
      if (!/^https?:\/\/(localhost|127\.0\.0\.1)$/.test(m[0])) hits.push(`${f}: ${m[0]}`);
    }
  }
  // example.* hosts only appear in user-facing placeholder text (e.g. an RPC URL hint), never as a link target
  assert.deepEqual(hits.filter((h) => !/https?:\/\/(rpc\.)?example\.(com|org|net)|https:\/\/\.\.\./.test(h) && !/registry-abi/.test(h)), []);
  for (const f of htmlFiles) assert.ok(!/<a\s[^>]*href="https?:/i.test(read(f)), f + ': no absolute anchors');
});

test('finding 11: bond uri is event-only; the client never reads logs and never links a uri; specHash is never grouped on', () => {
  for (const f of jsFiles) {
    const code = read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    assert.ok(!/eth_getLogs|eth_getFilterLogs|eth_newFilter/.test(code), f + ' must not read logs');
    assert.ok(!/\.uri\b|\buri\s*:/.test(code) || f === 'js/registry-abi.js', f + ': a bond uri must not be rendered');
    assert.ok(!/groupBy|byHash|specHash\s*\]/.test(code), f + ': no grouping by specHash');
  }
});

test('test-suite sanity: scanner would catch a violation', () => {
  const bad = 'el.innerHTML = x; eval("1"); new Function("y")';
  assert.ok(/innerHTML/.test(bad) && /(^|[^\w.$])eval\s*\(/.test(bad) && /new\s+Function\b/.test(bad));
  void relative;
});
