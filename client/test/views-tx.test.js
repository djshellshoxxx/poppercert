// views-tx.test.js - the transaction page (refresh, stop, navigation) and the export panel (secrets stay out of the DOM).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';
import { renderTx, txExportPanel, stopTxViews, AUTO_REFRESH_MAX } from '../js/views-tx.js';
import { buildUnsignedTx } from '../js/tx-export.js';

const REG = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const HASH = '0x' + '11'.repeat(32);
const ctx = { settings: { rpc: 'http://127.0.0.1:1', rpc2: null, registry: REG.toLowerCase(), chainId: 31337n }, info: { chainId: 31337n } };
const unknown = { chainId: async () => 31337n, request: async () => null };
const fakeTimers = () => {
  const pending = new Map();
  let n = 0;
  return { pending, set: (f) => (pending.set(++n, f), n), clear: (t) => pending.delete(t) };
};
const byId = (node, id) => findAll(node, (n) => n.attrs.id === id)[0];
const button = (node, text) => findAll(node, (n) => n.tag === 'button' && n.text === text)[0];
const settled = () => new Promise((r) => setImmediate(r));

test('tx page: bad hash says what to do; a pending lookup refreshes, is bounded, and Stop and navigation cancel it', async () => {
  await withFakeDom(async () => {
    const timers = fakeTimers();
    const page = renderTx(ctx, { clients: [unknown], timers });
    const form = findAll(page, (n) => n.tag === 'form')[0];
    byId(page, 'tx-hash').value = 'nonsense';
    await fire(form, 'submit');
    assert.match(textOf(page), /Paste 0x followed by 64/);
    assert.equal(timers.pending.size, 0);

    byId(page, 'tx-hash').value = HASH;
    await fire(form, 'submit');
    assert.match(textOf(page), /NOT-FOUND/);
    assert.equal(timers.pending.size, 1);
    fire(button(page, 'Stop'), 'click');
    assert.equal(timers.pending.size, 0);
    assert.match(textOf(page), /Stopped/);

    await fire(form, 'submit');
    let fired = 0;
    while (timers.pending.size) {
      const [id, f] = [...timers.pending][0];
      timers.pending.delete(id);
      await f();
      fired++;
    }
    assert.equal(fired, AUTO_REFRESH_MAX);
    assert.match(textOf(page), /press Check to continue/);

    await fire(form, 'submit');
    stopTxViews();
    assert.equal(timers.pending.size, 0);
  });
});

test('tx page: an answer arriving after navigation is discarded; an RPC failure says what to do', async () => {
  await withFakeDom(async () => {
    let release;
    const slow = { chainId: () => new Promise((r) => (release = r)), request: async () => null };
    const timers = fakeTimers();
    const page = renderTx(ctx, { hash: HASH, clients: [slow], timers });
    stopTxViews();
    release(31337n);
    await settled();
    assert.ok(!/NOT-FOUND/.test(textOf(page)));
    assert.equal(timers.pending.size, 0);

    const broken = renderTx(ctx, { hash: HASH, clients: [{ chainId: async () => { throw new Error('boom'); }, request: async () => null }], timers });
    await settled();
    assert.match(textOf(broken), /Could not check: .*press Check again/);
  });
});

test('export panel: data shown for ordinary actions; a reveal puts nothing secret in the DOM until asked and offers no Safe batch', async () => {
  await withFakeDom(async () => {
    const make = (action, params) => buildUnsignedTx({ action, chainId: 31337n, registry: REG, params });
    const settle = txExportPanel(make('settle', { bondId: '1' }));
    assert.match(textOf(settle), /Unsigned transaction: settle/);
    assert.ok(textOf(settle).includes(make('settle', { bondId: '1' }).data));
    assert.ok(button(settle, 'Download Safe batch'));

    const reveal = make('revealAndFalsify', { bondId: '1', proof: '0x' + 'de'.repeat(8), salt: '0x' + 'ef'.repeat(32) });
    const panel = txExportPanel(reveal);
    assert.ok(!/dededede|efefefef/.test(JSON.stringify(panel)));
    assert.match(textOf(panel), /private mempool/);
    fire(button(panel, 'Show secret reveal data'), 'click');
    assert.ok(textOf(panel).includes(reveal.data));
    assert.equal(button(panel, 'Download Safe batch'), undefined);
  });
});

const BLOCK = '0x' + 'bb'.repeat(32);
/** An endpoint that reports a mined, successful transaction until `state.fail` is set. */
function mined(state = {}) {
  const from = '0x' + '22'.repeat(20);
  return {
    chainId: async () => {
      if (state.fail) throw new Error('net');
      return 31337n;
    },
    request: async (m, p) => {
      if (m === 'eth_getTransactionReceipt') return { transactionHash: p[0], status: '0x1', blockNumber: '0x64', blockHash: BLOCK, from, to: REG, gasUsed: '0x1', logs: [] };
      if (m === 'eth_getTransactionByHash') return { hash: p[0], from, to: REG, value: '0x0', gas: '0x2dc6c0', input: '0x' };
      return p[0] === 'latest' ? { number: '0x' + (state.head ?? 101).toString(16) } : { hash: BLOCK };
    },
  };
}
const OTHER = '0x' + '33'.repeat(32);
async function fireTimer(timers) {
  const [id, f] = [...timers.pending][0];
  timers.pending.delete(id);
  await f();
}

test('tx page: a failed check never leaves another hash on screen, marks a kept result and keeps retrying', async () => {
  await withFakeDom(async () => {
    const state = {};
    const timers = fakeTimers();
    const page = renderTx(ctx, { clients: [mined(state)], timers });
    const form = findAll(page, (n) => n.tag === 'form')[0];
    const out = () => textOf(byId(page, 'tx-out'));
    byId(page, 'tx-hash').value = HASH;
    await fire(form, 'submit');
    assert.match(out(), /SUCCEEDED/);

    state.fail = true;
    await fireTimer(timers);
    assert.match(out(), /Last known result, not refreshed.*SUCCEEDED/s);
    assert.equal(timers.pending.size, 1);
    let fired = 1;
    for (; timers.pending.size; fired++) await fireTimer(timers);
    assert.equal(fired, AUTO_REFRESH_MAX);

    byId(page, 'tx-hash').value = OTHER;
    await fire(form, 'submit');
    assert.equal(out(), '');
    assert.match(textOf(byId(page, 'tx-live')), /Could not check/);
    stopTxViews();
  });
});

test('tx page: the timer keeps the submitted hash, and unticking auto-refresh cancels it at once', async () => {
  await withFakeDom(async () => {
    const timers = fakeTimers();
    const page = renderTx(ctx, { clients: [mined()], timers });
    const form = findAll(page, (n) => n.tag === 'form')[0];
    byId(page, 'tx-hash').value = HASH;
    await fire(form, 'submit');
    byId(page, 'tx-hash').value = '0x12';
    await fireTimer(timers);
    assert.ok(textOf(byId(page, 'tx-out')).includes(HASH));
    assert.equal(timers.pending.size, 1);
    byId(page, 'tx-auto').checked = false;
    await fire(byId(page, 'tx-auto'), 'change');
    assert.equal(timers.pending.size, 0);
    assert.match(textOf(byId(page, 'tx-live')), /refresh is off/);
    stopTxViews();
  });
});

test('tx page: two RPC URLs on one host are one source', async () => {
  await withFakeDom(async () => {
    const same = { ...ctx, settings: { ...ctx.settings, rpc: 'https://a.example/k1', rpc2: 'https://a.example/k2' } };
    const client = mined({ head: 200 });
    const page = renderTx(same, { hash: HASH, clients: [client, client], timers: fakeTimers() });
    await settled();
    assert.ok(!/2, both answered/.test(textOf(page)));
    assert.match(textOf(page), /same host/);
    stopTxViews();
  });
});
