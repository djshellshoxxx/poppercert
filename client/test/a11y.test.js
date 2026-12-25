// a11y.test.js - the accessibility contract for the client's view modules, as far as a fake DOM can see it: native controls
// only, no positive tabindex, labelled fields, typed buttons with text, hash links, announced status and error regions, the
// page title convention, and focus not being dropped when a view replaces the control that was just used. It cannot see
// layout, contrast, real focus order, what a disabled button does to focus, or what a screen reader actually says: those
// need a real browser. A gap in a view this file does not own would stay visible as a `todo` test: there is none today. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withFakeDom, textOf, findAll, fire, walk } from './helpers/fake-dom.js';
import { fakeNode, word, strWord, REG, VAULT } from './helpers/fake-node.js';
import { renderAccount } from '../js/views-account.js';
import { renderDeadlines } from '../js/views-deadlines.js';
import { renderDiscover } from '../js/views-discover.js';
import { route as createRoute, stopCreateViews } from '../js/views-create.js';
import { keccak256 } from '../js/keccak.js';
import { bytesToHex, utf8ToBytes } from '../js/bytes.js';
import { route as prepareRoute, stopPrepareViews } from '../js/views-prepare.js';
import { renderExtensions, stopExtensions } from '../js/views-extensions.js';
import { renderVerify, stopVerify } from '../js/views-verify.js';
import { renderExport, stopExport } from '../js/views-export.js';
import { survivalAt } from '../js/certificate.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { REGISTRY as CERT_REGISTRY, makeChain } from './helpers/fake-chain.js';
import { renderTx, renderStatusResult, txExportPanel, stopTxViews } from '../js/views-tx.js';
import { renderClaimBuilder, CLAIM_FORMS } from '../js/views-claim-builder.js';
import { CREDIT_ABI } from '../js/account.js';
import { encode, selector } from '../js/abi.js';
import { RegistryReader } from '../js/registry.js';
import { Sources, SourceDisagreement } from '../js/sources.js';
import { RpcError } from '../js/rpc.js';
import { EMPTY_TIERS } from '../js/tiers.js';
import { el } from '../js/dom.js';

/* ------------------------------------------------------------------ the checker */

const NATIVE = new Set(['button', 'a', 'input', 'select', 'textarea']);
const FIELDS = new Set(['input', 'select', 'textarea']);
/** Roles whose content is announced when it changes; only these cover the elements inside them. */
const LIVE_ROLES = ['alert', 'status', 'log'];
const POINTER_OR_KEY = ['click', 'dblclick', 'keydown', 'keyup', 'keypress', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend'];

/** @returns {{rule: string, at: string}[]} everything under `root` that breaks the contract. */
function violations(root) {
  const nodes = findAll(root, () => true);
  const ids = new Map();
  for (const n of nodes) if (n.attrs.id) ids.set(n.attrs.id, (ids.get(n.attrs.id) || 0) + 1);
  const labelFor = new Set(nodes.filter((n) => n.tag === 'label' && textOf(n)).map((n) => n.attrs.for));
  const found = [];
  const bad = (rule, n) => found.push({ rule, at: `${n.tag}#${n.attrs.id || ''} "${textOf(n).slice(0, 60)}"` });
  for (const [id, count] of ids) if (count > 1) found.push({ rule: 'duplicate-id', at: id });

  const visit = (n, announced) => {
    if (!n.tag) return;
    const live = announced || !!n.attrs.role || !!n.attrs['aria-live'];
    const coversChildren = announced || LIVE_ROLES.includes(n.attrs.role) || !!n.attrs['aria-live'];
    if (n.rewritten && !live) bad('silent-update', n);
    const events = Object.keys(n.listeners);
    if (!NATIVE.has(n.tag) && events.some((e) => POINTER_OR_KEY.includes(e))) bad('handler-on-non-control', n);
    if (events.includes('submit') && n.tag !== 'form') bad('submit-outside-form', n);
    if (!NATIVE.has(n.tag) && ['button', 'link'].includes(n.attrs.role)) bad('fake-control-role', n);
    if (n.attrs.tabindex !== undefined && !['0', '-1'].includes(n.attrs.tabindex)) bad('positive-tabindex', n);
    if (FIELDS.has(n.tag) && !(n.attrs.id && labelFor.has(n.attrs.id))) bad('unlabelled-field', n);
    if (n.tag === 'button' && !(['button', 'submit', 'reset'].includes(n.attrs.type) && textOf(n))) bad('button-type-or-text', n);
    if (n.tag === 'a' && !(textOf(n) && /^#\//.test(n.attrs.href || ''))) bad('link-text-or-href', n);
    if (/\bbanner-(red|amber)\b/.test(n.attrs.class || '') && !live) bad('unannounced-banner', n);
    if (/-(live|status)$/.test(n.attrs.id || '') && !(n.attrs.role || n.attrs['aria-live'])) bad('silent-status', n);
    if (n.tag === 'label' && n.attrs.for && !ids.has(n.attrs.for)) bad('label-for-nothing', n);
    for (const key of ['aria-describedby', 'aria-labelledby']) {
      for (const ref of (n.attrs[key] || '').split(/\s+/).filter(Boolean)) if (!ids.has(ref)) bad('dangling-' + key, n);
    }
    for (const c of n.children) visit(c, coversChildren);
  };
  visit(root, false);
  return found;
}

/* Three gaps in views owned elsewhere were excepted here until those views closed them. They keep a test each, below. */
const CAVEAT = (v) => ['unannounced-banner', 'silent-update'].includes(v.rule) && v.at.startsWith('p#cb-caveat ');
const REVERT_REASON = (v) => v.rule === 'unannounced-banner' && v.at.startsWith('p# "Reason: ');

function check(root, where) {
  assert.deepEqual(violations(root), [], where);
}

/** A page starts with exactly one h2#view-title, tabindex -1. */
function checkTitle(page, where) {
  const titles = findAll(page, (n) => n.attrs.id === 'view-title');
  assert.equal(titles.length, 1, where);
  const first = findAll(page, (n) => /^h[1-6]$/.test(n.tag))[0];
  assert.equal(first, titles[0], where + ': the title is the first heading');
  assert.deepEqual([first.tag, first.attrs.tabindex], ['h2', '-1'], where);
}

/* ------------------------------------------------------------------ focus */

let focused = [];
/** Set `rewritten` on a node whose text changes after it was put into a parent: that is a status region. */
function watchText(node) {
  const attach = (kids) => kids.forEach((k) => { if (k && k.tag) k.attached = true; });
  for (const name of ['appendChild', 'append', 'prepend', 'replaceChildren']) {
    const real = node[name].bind(node);
    node[name] = (...kids) => {
      attach(kids);
      return real(...kids);
    };
  }
  Object.defineProperty(node, 'textContent', {
    get: () => node.text,
    set: (v) => {
      if (node.attached && String(v) !== '' && String(v) !== node.text) node.rewritten = true;
      node.text = String(v);
    },
  });
}

/** The fake DOM, with focus() calls and later text changes recorded. */
function withDom(fn) {
  return withFakeDom(async () => {
    const make = document.createElement;
    document.createElement = (tag) => {
      const node = make(tag);
      node.focus = () => focused.push(node);
      watchText(node);
      return node;
    };
    await fn();
  });
}
const contains = (root, node) => [...walk(root)].includes(node);
const settle = () => new Promise((r) => setImmediate(r));
/** Use a control; true if it is still on the page afterwards, or focus was moved to something that is. */
async function keepsFocus(page, control, target = control, event = 'click') {
  assert.ok(control && contains(page, control), 'the control is on the page before it is used');
  focused = [];
  await fire(target, event);
  for (let i = 0; i < 200 && /Scanning/.test(textOf(page)); i++) await settle();
  return contains(page, control) || focused.some((n) => contains(page, n));
}

const byId = (n, id) => findAll(n, (x) => x.attrs.id === id)[0];
const button = (n, text) => findAll(n, (x) => x.tag === 'button' && x.text === text)[0];
const forms = (n) => findAll(n, (x) => x.tag === 'form');

/** Submit the n-th form the way a keyboard user does: its submit button must survive. */
async function submit(page, n, where) {
  const form = forms(page)[n];
  const go = findAll(form, (x) => x.tag === 'button' && x.attrs.type === 'submit')[0];
  assert.ok(await keepsFocus(page, go, form, 'submit'), where + ': focus kept after submit');
  check(page, where);
}

/* ------------------------------------------------------------------ contexts */

const tokens = { decimals: word(6), symbol: strWord('mUSD') };
/** Bond 3 is unbonding, so the deadlines page has a row to show and something to download. */
const UNBONDING = { 3: { state: 2n, unbondReadyAt: 200n } };

/** A ctx over a real Sources and two fake nodes. `sim` answers the prepare page's simulation; credits are `credit`. */
async function context({ count = 3, sim = () => '0x', credit = 5n, nodeA = {}, nodeB = {} } = {}) {
  const reader = (url, extra) => {
    const rpc = fakeNode({ ...tokens, consts: { bondCount: count }, url, ...extra });
    const request = rpc.request.bind(rpc);
    rpc.request = async (method, params, more) => (method === 'eth_call' && params[0].gas ? sim() : request(method, params, more));
    const ethCall = rpc.ethCall.bind(rpc);
    const credits = [selector(CREDIT_ABI.ethCredits), selector(CREDIT_ABI.shareCredits)];
    rpc.ethCall = async (to, data, tag) => (credits.includes(data.slice(0, 10)) ? word(credit) : ethCall(to, data, tag));
    return new RegistryReader(rpc, REG);
  };
  const sources = new Sources([reader('https://rpc-a.example', nodeA), reader('https://rpc-b.example', nodeB)]);
  const info = await sources.connect();
  return { reader: sources, info, settings: { chainId: info.chainId, registry: REG }, tiers: EMPTY_TIERS, regAssess: null, onDisagreement: () => {} };
}

const failWith = (ctx, error) => {
  const boom = async () => { throw error; };
  Object.assign(ctx.reader, { loadBonds: boom, getCommit: boom, _agreeCall: boom });
};
const disagreement = () => new SourceDisagreement('The two RPC endpoints disagree.', { level: 'red', text: 'The two RPC endpoints disagree.' });

/* ------------------------------------------------------------------ the checker itself */

test('the checker reports each kind of broken markup', async () => {
  await withDom(() => {
    const root = el('div', {},
      el('div', { on: { click: () => {} }, role: 'button', tabindex: '1' }),
      el('input', { id: 'x' }),
      el('label', { for: 'gone', text: 'Gone' }),
      el('button', { text: 'No type' }),
      el('a', { text: 'Nowhere' }),
      el('p', { class: 'banner banner-red', text: 'quiet error' }),
      el('p', { id: 'y-live', 'aria-describedby': 'nope' }),
      el('p', { id: 'x' }),
    );
    const rules = new Set(violations(root).map((v) => v.rule));
    for (const rule of ['handler-on-non-control', 'fake-control-role', 'positive-tabindex', 'unlabelled-field', 'label-for-nothing',
      'button-type-or-text', 'link-text-or-href', 'unannounced-banner', 'silent-status', 'dangling-aria-describedby', 'duplicate-id']) {
      assert.ok(rules.has(rule), rule);
    }
    // a status whose text changes later, with no id to give it away
    const status = el('p', { text: 'before' });
    const box = el('div', {}, status);
    assert.deepEqual(violations(box), []);
    status.textContent = 'after';
    assert.deepEqual(violations(box).map((v) => v.rule), ['silent-update']);
    // a role that is not a live one says nothing about what is inside it
    const quiet = el('div', { role: 'search' }, el('p', { class: 'banner banner-red', text: 'quiet error' }));
    assert.deepEqual(violations(quiet).map((v) => v.rule), ['unannounced-banner']);
    assert.deepEqual(violations(el('div', { role: 'alert' }, el('p', { class: 'banner banner-red', text: 'loud' }))), []);
  });
});

/* ------------------------------------------------------------------ the views */

test('account: empty, ledger, withdrawal export, unreadable and disagreement states', async () => {
  await withDom(async () => {
    const ctx = await context();
    const page = renderAccount(ctx, {});
    checkTitle(page, 'account');
    check(page, 'account, empty');
    await submit(page, 0, 'account, nothing typed');
    byId(page, 'acct-address').value = '0x' + '12'.repeat(20);
    byId(page, 'acct-vaults').value = VAULT;
    await submit(page, 0, 'account, ledger');
    assert.ok(forms(page).length >= 3, 'withdrawal forms are on the page');
    await submit(page, 1, 'account, ETH export');
    await submit(page, 2, 'account, share export');
    assert.ok(findAll(page, (n) => n.attrs.class === 'tx-export').length >= 2);

    failWith(ctx, new Error('down'));
    await submit(page, 0, 'account, unreadable');
    assert.match(textOf(page), /UNKNOWN/);
    failWith(ctx, disagreement());
    await submit(page, 0, 'account, disagreement');
    assert.match(textOf(page), /RPC DISAGREE/);
  });
});

test('deadlines: bond table, commit lookup, download, unreadable and disagreement states', async () => {
  await withDom(async () => {
    const ctx = await context({ nodeA: { bondOverridesById: UNBONDING }, nodeB: { bondOverridesById: UNBONDING } });
    const page = renderDeadlines(ctx, { autoLoad: false });
    checkTitle(page, 'deadlines');
    check(page, 'deadlines, empty');
    await submit(page, 0, 'deadlines, bonds');
    byId(page, 'dl-hunter').value = '0x' + '02'.repeat(20);
    byId(page, 'dl-hash').value = '0x' + '33'.repeat(32);
    await submit(page, 1, 'deadlines, commit');
    const save = button(page, 'Download JSON');
    assert.ok(await keepsFocus(page, save), 'deadlines: download keeps focus');
    byId(page, 'dl-hunter').value = 'nonsense';
    await submit(page, 1, 'deadlines, bad input');
    byId(page, 'dl-bonds').value = 'x';
    await submit(page, 0, 'deadlines, bad ids');
    byId(page, 'dl-bonds').value = '1';
    failWith(ctx, new Error('down'));
    await submit(page, 0, 'deadlines, unreadable');
    failWith(ctx, disagreement());
    await submit(page, 0, 'deadlines, disagreement');
    assert.match(textOf(page), /RPC DISAGREE/);
    check(renderDeadlines(ctx, { bondId: 'abc' }), 'deadlines, bad id in the address');
  });
});

test('discover: empty, results, filtered, no match and disagreement states', async () => {
  await withDom(async () => {
    const ctx = await context({ count: 15 });
    const page = renderDiscover(ctx, { cap: 10 });
    checkTitle(page, 'discover');
    check(page, 'discover, empty');
    const scan = button(page, 'Scan newest bonds');
    assert.ok(await keepsFocus(page, scan), 'discover: scan keeps focus');
    assert.ok(button(page, 'Scan older bonds'));
    check(page, 'discover, results');
    assert.ok(await keepsFocus(page, button(page, 'Clear filters')), 'discover: clear keeps focus');
    byId(page, 'disc-claimant').value = 'nonsense';
    fire(byId(page, 'disc-claimant'), 'input');
    check(page, 'discover, bad filter');
    ctx.reader.agreement = { level: 'red', text: 'The two RPC endpoints disagree.' };
    const red = renderDiscover(ctx);
    assert.match(textOf(red), /RPC SOURCES DISAGREE/);
    check(red, 'discover, disagreement');
  });
});

const heading = (page) => byId(page, 'disc-results-title');
const statusText = (page) => findAll(page, (n) => n.attrs.role === 'status' && /Scan/.test(n.text)).map((n) => n.text).join(' ');

test('discover: "Scan older bonds" keeps focus, and hands it to the results heading when it goes away', async () => {
  await withDom(async () => {
    const page = renderDiscover(await context({ count: 25 }), { cap: 10 });
    await fire(button(page, 'Scan newest bonds'), 'click');
    const older = button(page, 'Scan older bonds');
    assert.ok(await keepsFocus(page, older));
    assert.equal(button(page, 'Scan older bonds'), older, 'the same button, not a rebuilt one');
    assert.equal(older.disabled, undefined, 'never disabled: that drops focus');
    assert.match(statusText(page), /Scan finished: 20 bond\(s\) read\./);
    focused = [];
    await fire(older, 'click');
    assert.equal(button(page, 'Scan older bonds'), undefined);
    assert.deepEqual(focused, [heading(page)]);
    assert.deepEqual([heading(page).tag, heading(page).attrs.tabindex], ['h3', '-1']);
    assert.match(statusText(page), /Scan finished: 25 bond\(s\) read\./);
    check(page, 'discover, all scanned');
  });
});

test('discover: "Retry" hands the focus to the results heading, after a failure and after a second one', async () => {
  await withDom(async () => {
    const ctx = await context();
    const real = ctx.reader.loadBonds.bind(ctx.reader);
    let failures = 2;
    ctx.reader.loadBonds = async (...args) => {
      if (failures-- > 0) throw new Error('down');
      return real(...args);
    };
    const page = renderDiscover(ctx);
    await fire(button(page, 'Scan newest bonds'), 'click');
    check(page, 'discover, load failed');
    for (const round of ['fails again', 'works']) {
      const retry = button(page, 'Retry');
      focused = [];
      await fire(retry, 'click');
      assert.deepEqual(focused, [heading(page)], round);
      check(page, 'discover, retry ' + round);
    }
    assert.match(statusText(page), /Scan finished/);
  });
});

test('discover: a disagreement that switches the scan button off moves focus to the heading', async () => {
  await withDom(async () => {
    const ctx = await context();
    failWith(ctx, disagreement());
    const page = renderDiscover(ctx);
    focused = [];
    await fire(button(page, 'Scan newest bonds'), 'click');
    assert.deepEqual(focused, [heading(page)]);
    check(page, 'discover, disagreement during a scan');
  });
});

test('discover: a scan that ends while the person is in another field leaves the focus there', async () => {
  await withDom(async () => {
    const page = renderDiscover(await context({ count: 15 }), { cap: 10 });
    await fire(button(page, 'Scan newest bonds'), 'click');
    const older = button(page, 'Scan older bonds');
    document.activeElement = byId(page, 'disc-query');
    focused = [];
    await fire(older, 'click');
    assert.equal(button(page, 'Scan older bonds'), undefined, 'all scanned');
    assert.deepEqual(focused, []);
  });
});

const CREATE_INPUT = Object.freeze({
  vault: VAULT, verifier: VAULT, claimParams: '0x' + 'ab'.repeat(32), specHash: '0x' + '22'.repeat(32), assets: '1000000',
  unbondingDays: '30', commitDepositWei: String(10n ** 16n), from: '0x' + '01'.repeat(20),
});

/** The two-source context plus the token and vault reads of createBond. */
async function createContext() {
  const ctx = await context();
  for (const r of ctx.reader.active) {
    const ethCall = r.rpc.ethCall.bind(r.rpc);
    const answers = { 'balanceOf(address)': 2_000_000n, 'allowance(address,address)': 0n, 'previewDeposit(uint256)': 1_000_000n, 'convertToAssets(uint256)': 1_000_000n };
    const bySelector = Object.fromEntries(Object.entries(answers).map(([sig, v]) => [bytesToHex(keccak256(utf8ToBytes(sig))).slice(0, 10), v]));
    r.rpc.ethCall = async (to, data, tag) => (data.slice(0, 10) in bySelector ? word(bySelector[data.slice(0, 10)]) : ethCall(to, data, tag));
  }
  return ctx;
}

test('create: empty, bad input, checked, ticked, filled minimum, unreadable and disagreement states', async () => {
  await withDom(async () => {
    const ctx = await createContext();
    const page = createRoute.render(ctx);
    checkTitle(page, 'create');
    const terms = () => forms(page).findIndex((f) => f.attrs.class === 'tx-form');
    // the claim builder brings the sibling's caveat gap; check() leaves exactly that one out
    check(page, 'create, empty');
    await submit(page, terms(), 'create, nothing typed');
    for (const [k, v] of Object.entries(CREATE_INPUT)) byId(page, 'create-' + k).value = v;
    await submit(page, terms(), 'create, checked');
    const tick = byId(page, 'create-read');
    assert.ok(tick, textOf(byId(page, 'create-out')));
    tick.checked = true;
    assert.ok(await keepsFocus(page, tick, tick, 'change'), 'create: the tick keeps focus');
    check(page, 'create, unsigned transactions');
    const use = button(page, 'Use this minimum');
    focused = [];
    await fire(use, 'click');
    assert.deepEqual(focused, [byId(page, 'create-minSharesOut')], 'the button is gone, so focus goes to the field it filled');
    check(page, 'create, minimum filled');
    failWith(ctx, new Error('down'));
    await submit(page, terms(), 'create, unreadable');
    assert.match(textOf(page), /Nothing is prepared/);
    failWith(ctx, disagreement());
    await submit(page, terms(), 'create, disagreement');
    assert.match(textOf(page), /disagree/);
    stopCreateViews();
  });
});

test('a registry that is not the pinned one is announced on all five pages', async () => {
  await withDom(async () => {
    const ctx = await context();
    ctx.regAssess = { flags: [{ code: 'UNKNOWN_REGISTRY', level: 'red', text: 'x' }] };
    const pages = {
      account: renderAccount(ctx), deadlines: renderDeadlines(ctx, { autoLoad: false }), discover: renderDiscover(ctx),
      prepare: prepareRoute.render(ctx, { query: new URLSearchParams() }), create: createRoute.render(ctx),
    };
    for (const [name, page] of Object.entries(pages)) {
      const alerts = findAll(page, (n) => n.attrs.role === 'alert' && /not one this client pins/.test(n.text));
      assert.equal(alerts.length, 1, name);
      check(page, name + ', unknown registry');
    }
  });
});

test('prepare: every action, a result, a blocked result with its override, and bad input', async () => {
  await withDom(async () => {
    let revert = false;
    const ctx = await context({
      sim: () => {
        if (revert) throw new RpcError('revert', 'execution reverted', { data: '0x' });
        return '0x';
      },
    });
    const page = prepareRoute.render(ctx, { query: new URLSearchParams() });
    checkTitle(page, 'prepare');
    check(page, 'prepare, empty');
    const select = byId(page, 'prep-action');
    for (const option of findAll(select, (n) => n.tag === 'option')) {
      select.value = option.attrs.value;
      assert.ok(await keepsFocus(page, select, select, 'change'), 'prepare: the action list keeps focus');
      check(page, 'prepare, ' + option.attrs.value);
    }
    await submit(page, 0, 'prepare, missing input');

    select.value = 'sweepFees';
    fire(select, 'change');
    byId(page, 'prep-vault').value = VAULT;
    await submit(page, 0, 'prepare, result');
    assert.ok(findAll(page, (n) => n.attrs.class === 'tx-export').length);

    revert = true;
    await submit(page, 0, 'prepare, expected to revert');
    const anyway = byId(page, 'prep-anyway');
    anyway.checked = true;
    assert.ok(await keepsFocus(page, anyway, anyway, 'change'), 'prepare: the override keeps focus');
    check(page, 'prepare, shown anyway');
    stopPrepareViews();
  });
});

const RESULT = {
  state: 'reverted', final: true, unconfirmed: false, summary: 'The transaction reverted.', meaning: ['Nothing changed.'],
  revertReason: 'BadState', notes: ['One note.'], next: 'Check the bond.', hash: '0x' + '11'.repeat(32), blockNumber: 5n,
  from: REG, to: REG, safe: null, via: null, bondId: null, endpoints: 2, crossChecked: true,
  calls: [{ name: 'settle', kind: 'call', to: REG, value: '0', args: { bondId: '1' } }],
};

test('transaction status page, its result block and the export panel', async () => {
  await withDom(async () => {
    const ctx = await context();
    ctx.settings.rpc = 'http://127.0.0.1:1';
    ctx.settings.rpc2 = null;
    const none = { chainId: async () => 31337n, request: async () => null };
    const page = renderTx(ctx, { clients: [none], timers: { set: () => 1, clear: () => {} } });
    check(page, 'tx, empty');
    byId(page, 'tx-hash').value = 'nonsense';
    await submit(page, 0, 'tx, bad hash');
    byId(page, 'tx-hash').value = RESULT.hash;
    await submit(page, 0, 'tx, not found');
    assert.ok(await keepsFocus(page, button(page, 'Stop')), 'tx: Stop keeps focus');
    const auto = byId(page, 'tx-auto');
    auto.checked = false;
    assert.ok(await keepsFocus(page, auto, auto, 'change'), 'tx: the refresh box keeps focus');
    stopTxViews();

    check(renderStatusResult(RESULT), 'tx, result');
    const panel = txExportPanel({ action: 'settle', description: 'Settle.', warnings: ['Careful.'], secret: false, chainId: '31337', to: REG, value: '0', data: '0x00', gas: '1' });
    check(panel, 'export panel');
    assert.ok(await keepsFocus(panel, button(panel, 'Copy call data')), 'export: copy keeps focus');
    check(panel, 'export panel, after a failed copy');
    for (const p of [page, panel]) assert.equal(byId(p, 'view-title'), undefined, 'panels add no second page title');
  });
});

/** A made-up secret entry, never a real transaction: only the panel's hide-until-asked behaviour is under test. */
const secretPanel = () => txExportPanel({ action: 'example', description: 'Hidden until asked.', warnings: ['Secret.'], secret: true, chainId: '31337', to: REG, value: '0', data: '0x00', gas: '1' });

test('claim builder: every kind, build errors move focus to the field, secret generation and a bad file', async () => {
  await withDom(async () => {
    const page = renderClaimBuilder({ onBuilt: () => {} });
    const kind = byId(page, 'cb-kind');
    for (const name of Object.keys(CLAIM_FORMS)) {
      kind.value = name;
      assert.ok(await keepsFocus(page, kind, kind, 'change'), 'claim builder: the kind list keeps focus');
      check(page, 'claim builder, ' + name);
      await submit(page, 0, `claim builder, ${name}, empty build`);
      const invalid = findAll(page, (n) => n.attrs['aria-invalid'] === 'true');
      assert.ok(invalid.length && focused.includes(invalid[0]), name + ': focus moves to the marked field');
    }
    kind.value = 'canary';
    fire(kind, 'change');
    assert.ok(await keepsFocus(page, button(page, 'Generate a secret locally')), 'generate keeps focus');
    check(page, 'claim builder, secret generated');
    assert.ok(await keepsFocus(page, button(page, 'Download secret backup (JSON)')), 'download keeps focus');
    await submit(page, 0, 'claim builder, built');

    kind.value = 'keyCompromise';
    fire(kind, 'change');
    assert.ok(await keepsFocus(page, button(page, 'Fill a random tag')), 'random tag keeps focus');

    kind.value = 'signedRelease';
    fire(kind, 'change');
    const file = byId(page, 'cb-manifest');
    file.files = [{ size: 2, text: async () => '{}' }];
    assert.ok(await keepsFocus(page, file, file, 'change'), 'the file input keeps focus');
    check(page, 'claim builder, bad manifest');
  });
});

/* ------------------------------------------------------------------ three gaps that were known and are closed */

test('the claim caveat is announced', async () => {
  await withDom(() => {
    const page = renderClaimBuilder({ onBuilt: () => {} });
    assert.ok(findAll(page, (n) => n.attrs.id === 'cb-caveat').length, 'the caveat is gone: this test checks nothing');
    assert.deepEqual(violations(page).filter(CAVEAT), [], 'views-claim-builder.js: the claim caveat changes with the claim kind and must be a live region');
  });
});

test('the revert reason is announced', async () => {
  await withDom(() => {
    const result = renderStatusResult(RESULT);
    assert.match(textOf(result), /Reason: /, 'no revert reason is drawn: this test checks nothing');
    assert.deepEqual(violations(result).filter(REVERT_REASON), [], 'views-tx.js renderStatusResult: the revert reason banner needs a role or aria-live');
  });
});

test('showing secret data keeps focus', async () => {
  await withDom(async () => {
    const panel = secretPanel();
    assert.ok(await keepsFocus(panel, button(panel, 'Show secret reveal data')), 'views-tx.js txExportPanel: "Show secret reveal data" replaces itself and must move focus');
  });
});

test('the secret panel meets the contract hidden and shown', async () => {
  await withDom(async () => {
    const panel = secretPanel();
    check(panel, 'secret panel, hidden');
    await fire(button(panel, 'Show secret reveal data'), 'click');
    check(panel, 'secret panel, shown');
  });
});

test('extensions and verify: the empty page, a read that failed and a check with nothing to check', async () => {
  await withDom(async () => {
    const ctx = await context();
    const ext = renderExtensions(ctx, { query: new URLSearchParams() });
    checkTitle(ext, 'extensions');
    check(ext, 'extensions, empty');
    failWith(ctx, new Error('boom'));
    byId(ext, 'ext-address').value = '0x' + '12'.repeat(20);
    await fire(byId(ext, 'ext-address'), 'input');
    await submit(ext, 0, 'extensions, read failed');
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    assert.match(textOf(ext), /Not read\./);
    check(ext, 'extensions, after the failed read');
    stopExtensions();

    const ver = renderVerify(); // offline page: no ctx
    checkTitle(ver, 'verify');
    check(ver, 'verify, empty');
    await submit(ver, 0, 'verify, nothing to check');
    assert.match(textOf(ver), /Choose a certificate file or paste its contents first/);
    stopVerify();
  });
});

test('export: empty, bad input, a certificate, the download, no proofs and endpoints that disagree', async () => {
  await withDom(async () => {
    const chain = makeChain();
    const fn = (name) => REGISTRY_ABI.find((i) => i.type === 'function' && i.name === name);
    let proofs = true;
    const request = async (method, params) => {
      if (method === 'eth_chainId') return '0x7a69';
      if (method === 'eth_getBlockByNumber') return chain.block;
      if (method === 'eth_getProof') return proofs ? chain.getProof(params[0], params[1]) : null;
      if (params[0].data.startsWith(selector(fn('getBond')))) return bytesToHex(encode(fn('getBond').outputs, [chain.bonds[1]]));
      return word(survivalAt(chain.bonds[1], BigInt(chain.block.timestamp)));
    };
    const agreement = { level: 'single', text: '' };
    const ctx = {
      reader: { active: [{ rpc: { request } }], agreement },
      info: { chainId: 31337n, bondCount: 1n, block: { number: 100n, hash: chain.block.hash, timestamp: 2000n }, registryCode: { size: 5 }, unreadable: [] },
      settings: { rpc: 'https://rpc-a.example', rpc2: '', chainId: 31337n, registry: CERT_REGISTRY },
    };
    const page = renderExport(ctx, { query: new URLSearchParams() });
    checkTitle(page, 'export');
    check(page, 'export, empty');
    await submit(page, 0, 'export, nothing typed');
    assert.match(textOf(page), /Bond id: a whole number from 1/);

    byId(page, 'export-bond').value = '1';
    await fire(byId(page, 'export-bond'), 'input');
    await submit(page, 0, 'export, a certificate');
    for (let i = 0; i < 50 && !button(page, 'Download certificate'); i++) await settle();
    assert.match(textOf(page), /What the file will state/);
    assert.ok(await keepsFocus(page, button(page, 'Download certificate')), 'export: focus kept after the download');
    check(page, 'export, after the download');

    proofs = false;
    await submit(page, 0, 'export, no proofs');
    for (let i = 0; i < 50 && !/gave no storage proofs/.test(textOf(page)); i++) await settle();
    assert.match(textOf(page), /gave no storage proofs/);
    assert.equal(button(page, 'Download certificate'), undefined);
    check(page, 'export, no proofs');

    agreement.level = 'red';
    agreement.text = 'The two RPC endpoints disagree.';
    await submit(page, 0, 'export, endpoints disagree');
    assert.match(textOf(page), /disagree/);
    assert.equal(button(page, 'Download certificate'), undefined);
    stopExport();
  });
});
