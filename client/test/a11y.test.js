// a11y.test.js - the accessibility contract for the client's view modules, as far as a fake DOM can see it: native controls
// only, no positive tabindex, labelled fields, typed buttons with text, hash links, announced status and error regions, the
// page title convention, and focus not being dropped when a view replaces the control that was just used. It cannot see
// layout, contrast, real focus order, what a disabled button does to focus, or what a screen reader actually says: those
// need a real browser. A gap in a view this file does not own stays visible as a `todo` test. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withFakeDom, textOf, findAll, fire, walk } from './helpers/fake-dom.js';
import { fakeNode, word, strWord, REG, VAULT } from './helpers/fake-node.js';
import { renderAccount } from '../js/views-account.js';
import { renderDeadlines } from '../js/views-deadlines.js';
import { renderDiscover } from '../js/views-discover.js';
import { route as prepareRoute, stopPrepareViews } from '../js/views-prepare.js';
import { renderTx, renderStatusResult, txExportPanel, stopTxViews } from '../js/views-tx.js';
import { renderClaimBuilder, CLAIM_FORMS } from '../js/views-claim-builder.js';
import { CREDIT_ABI } from '../js/account.js';
import { selector } from '../js/abi.js';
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

/* Gaps in views owned elsewhere. Each has its own `todo` test below; `is` must stay narrow enough to hide nothing else. */
const KNOWN = {
  caveat: {
    why: 'views-claim-builder.js: the claim caveat (#cb-caveat, amber) changes with the claim kind and has no role or aria-live',
    is: (v) => ['unannounced-banner', 'silent-update'].includes(v.rule) && v.at.startsWith('p#cb-caveat '),
  },
  revert: {
    why: 'views-tx.js renderStatusResult: the red revert reason banner has no role or aria-live',
    is: (v) => v.rule === 'unannounced-banner' && v.at.startsWith('p# "Reason: '),
  },
};

function check(root, where) {
  const left = violations(root).filter((v) => !Object.values(KNOWN).some((k) => k.is(v)));
  assert.deepEqual(left, [], where);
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

/** Scan, then use the button the page is about to take away. */
async function discoverOlder() {
  const page = renderDiscover(await context({ count: 15 }), { cap: 10 });
  await fire(button(page, 'Scan newest bonds'), 'click');
  return { page, control: button(page, 'Scan older bonds') };
}

async function discoverRetry() {
  const ctx = await context();
  const real = ctx.reader.loadBonds.bind(ctx.reader);
  let failed = false;
  ctx.reader.loadBonds = async (...args) => {
    if (failed) return real(...args);
    failed = true;
    throw new Error('down');
  };
  const page = renderDiscover(ctx);
  await fire(button(page, 'Scan newest bonds'), 'click');
  check(page, 'discover, load failed');
  return { page, control: button(page, 'Retry') };
}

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

/* ------------------------------------------------------------------ known gaps: visible, not silently accepted */

test('known gap: claim caveat is announced', { todo: KNOWN.caveat.why }, async () => {
  await withDom(() => {
    const page = renderClaimBuilder({ onBuilt: () => {} });
    assert.deepEqual(violations(page).filter(KNOWN.caveat.is), [], KNOWN.caveat.why);
  });
});

test('known gap: revert reason is announced', { todo: KNOWN.revert.why }, async () => {
  await withDom(() => {
    assert.deepEqual(violations(renderStatusResult(RESULT)).filter(KNOWN.revert.is), [], KNOWN.revert.why);
  });
});

const OLDER_GAP = 'views-discover.js: "Scan older bonds" is rebuilt when used (and removed after the last pass), with no focus() call';
test('known gap: "Scan older bonds" keeps focus', { todo: OLDER_GAP }, async () => {
  await withDom(async () => {
    const { page, control } = await discoverOlder();
    assert.ok(await keepsFocus(page, control), OLDER_GAP);
  });
});

const RETRY_GAP = 'views-discover.js: "Retry" removes itself, with no focus() call';
test('known gap: discover "Retry" keeps focus', { todo: RETRY_GAP }, async () => {
  await withDom(async () => {
    const { page, control } = await discoverRetry();
    assert.ok(await keepsFocus(page, control), RETRY_GAP);
  });
});

const SECRET_GAP = 'views-tx.js txExportPanel: "Show secret reveal data" replaces itself, with no focus() call';
test('known gap: showing secret data keeps focus', { todo: SECRET_GAP }, async () => {
  await withDom(async () => {
    const panel = secretPanel();
    assert.ok(await keepsFocus(panel, button(panel, 'Show secret reveal data')), SECRET_GAP);
  });
});

test('the states behind the known gaps still meet the rest of the contract', async () => {
  await withDom(async () => {
    for (const make of [discoverOlder, discoverRetry]) {
      const { page, control } = await make();
      await keepsFocus(page, control);
      check(page, 'discover, after ' + control.text);
    }
    const panel = secretPanel();
    check(panel, 'secret panel, hidden');
    await fire(button(panel, 'Show secret reveal data'), 'click');
    check(panel, 'secret panel, shown');
  });
});
