// views-account.test.js - the account page: labelled controls, the ledger, unsigned export, UNKNOWN and disagreement states.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderAccount, stopAccountViews, registryNotice } from '../js/views-account.js';
import { txExportPanel } from '../js/views-tx.js';
import { BURN_ADDRESS } from '../js/actions.js';
import { toChecksumAddress } from '../js/address.js';
import { SourceDisagreement } from '../js/sources.js';
import { CREDIT_ABI } from '../js/account.js';
import { selector } from '../js/abi.js';
import { RegistryReader } from '../js/registry.js';
import { Sources } from '../js/sources.js';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';
import { fakeNode, word, REG, VAULT } from './helpers/fake-node.js';

const ACCOUNT = '0x' + '12'.repeat(20);

async function setup(answers, { nodeOpts = [], settingsChain = 31337n } = {}) {
  const asked = [];
  const readers = answers.map((table, i) => {
    const rpc = fakeNode({ url: `https://rpc-${i}.example`, ...(nodeOpts[i] || {}) });
    const real = rpc.ethCall.bind(rpc);
    rpc.ethCall = async (to, data, tag) => {
      const s = data.slice(0, 10);
      const key = s === selector(CREDIT_ABI.ethCredits) ? 'eth' : s === selector(CREDIT_ABI.shareCredits) ? '0x' + data.slice(34, 74) : null;
      if (key === null) return real(to, data, tag);
      asked.push(key);
      const v = table[key] ?? 0n;
      if (v instanceof Error) throw v;
      return word(v);
    };
    return new RegistryReader(rpc, REG);
  });
  const reader = new Sources(readers);
  const info = await reader.connect();
  let disagreements = 0;
  const ctx = { reader, info, settings: { chainId: settingsChain, registry: REG }, onDisagreement: () => { disagreements++; } };
  return { ctx, asked, disagreements: () => disagreements };
}

const forms = (n) => findAll(n, (x) => x.tag === 'form');
const byId = (n, id) => findAll(n, (x) => x.attrs.id === id)[0];
const buttons = (n) => findAll(n, (x) => x.tag === 'button').map((b) => b.text);
async function lookup(page, account = ACCOUNT, vaults = '') {
  byId(page, 'acct-address').value = account;
  byId(page, 'acct-vaults').value = vaults;
  await fire(forms(page)[0], 'submit');
}

function assertAccessible(page) {
  const labels = findAll(page, (x) => x.tag === 'label').map((l) => l.attrs.for);
  for (const c of findAll(page, (x) => ['input', 'textarea', 'select'].includes(x.tag))) assert.ok(labels.includes(c.attrs.id), 'label for ' + c.attrs.id);
  for (const b of findAll(page, (x) => x.tag === 'button')) assert.ok(b.attrs.type && b.text);
}

test('the page starts with the title and labelled controls, and reads nothing until asked', async () => {
  await withFakeDom(async () => {
    const { ctx, asked } = await setup([{}, {}]);
    const page = renderAccount(ctx, { account: ACCOUNT });
    assert.equal(page.children[0].tag, 'h2');
    assert.equal(page.children[0].attrs.id, 'view-title');
    assert.equal(page.children[0].attrs.tabindex, '-1');
    assert.equal(byId(page, 'acct-address').value, ACCOUNT);
    assert.equal(asked.length, 0);
    assertAccessible(page);
    assert.equal(typeof txExportPanel, 'function');
  });
});

test('credits from bonds in view are shown and export an unsigned withdrawal', async () => {
  await withFakeDom(async () => {
    const table = { eth: 10n ** 18n, [VAULT]: 42n };
    const { ctx } = await setup([table, table]);
    const page = renderAccount(ctx);
    await lookup(page);
    const text = textOf(page);
    assert.match(text, /bonds 1 to 1 of 1/);
    assert.match(text, /ledger entry inside the registry until it is withdrawn/);
    assert.match(text, /not the underlying asset/);
    assert.match(text, /raw 1000000000000000000 wei/);
    assert.match(text, /Share credit \(vault share base units\) 42/);
    assert.doesNotMatch(text, /Single source/);
    assertAccessible(page);
    assert.deepEqual(buttons(page), ['Show credits', 'Build unsigned withdrawEth', 'Build unsigned withdrawShares']);
    fire(forms(page)[2], 'submit');
    assert.match(textOf(page), /Unsigned transaction: withdrawShares/);
    assert.match(textOf(page), /signed by 0x/);
    assert.ok(buttons(page).includes('Download Safe batch'));
    // editing a field throws the built panel away
    fire(byId(page, 'acct-amount-2'), 'input');
    assert.doesNotMatch(textOf(page), /Unsigned transaction:/);
    byId(page, 'acct-amount-2').value = '43';
    fire(forms(page)[2], 'submit');
    assert.match(textOf(page), /Not built: Amount is larger than the credit/);
    assert.doesNotMatch(textOf(page), /Unsigned transaction:/);
  });
});

test('zero credits offer no export; a typed vault is queried too', async () => {
  await withFakeDom(async () => {
    const { ctx, asked } = await setup([{}]);
    const page = renderAccount(ctx);
    const extra = '0x' + '34'.repeat(20);
    await lookup(page, ACCOUNT, extra);
    assert.ok(asked.includes(extra) && asked.includes(VAULT));
    assert.match(textOf(page), /2 of 2 queried vaults show a zero share credit/);
    assert.match(textOf(page), /Single source/);
    assert.deepEqual(buttons(page), ['Show credits']);
  });
});

test('an unreadable credit is UNKNOWN with no export', async () => {
  await withFakeDom(async () => {
    const table = { eth: new Error('down'), [VAULT]: new Error('down') };
    const { ctx } = await setup([table, table]);
    const page = renderAccount(ctx);
    await lookup(page);
    assert.match(textOf(page), /UNKNOWN: the ETH credit/);
    assert.match(textOf(page), /UNKNOWN: this share credit/);
    assert.deepEqual(buttons(page), ['Show credits']);
  });
});

test('a disagreement shows nothing and says why', async () => {
  await withFakeDom(async () => {
    const { ctx, disagreements } = await setup([{ eth: 1n }, { eth: 2n }]);
    const page = renderAccount(ctx);
    await lookup(page);
    assert.match(textOf(page), /RPC DISAGREE/);
    assert.doesNotMatch(textOf(page), /ETH credit \d|raw 1 wei/);
    assert.equal(disagreements(), 1);
    assert.deepEqual(buttons(page), ['Show credits']);
  });
});

test('the burn address gets no export, a wrong chain id builds nothing, bad input reads nothing', async () => {
  await withFakeDom(async () => {
    const table = { eth: 3n };
    const burn = await setup([table]);
    let page = renderAccount(burn.ctx);
    await lookup(page, BURN_ADDRESS);
    assert.match(textOf(page), /can never be withdrawn/);
    assert.deepEqual(buttons(page), ['Show credits']);

    const wrong = await setup([table], { settingsChain: 1n });
    page = renderAccount(wrong.ctx);
    await lookup(page);
    fire(forms(page)[1], 'submit');
    assert.match(textOf(page), /chain id does not match/);
    assert.doesNotMatch(textOf(page), /Unsigned transaction:/);

    const before = wrong.asked.length;
    await lookup(page, 'junk');
    assert.match(textOf(page), /Account address must be/);
    assert.equal(wrong.asked.length, before);
  });
});

test('stopAccountViews drops an answer still on the way', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup([{ eth: 3n }]);
    const page = renderAccount(ctx);
    byId(page, 'acct-address').value = ACCOUNT;
    const pending = fire(forms(page)[0], 'submit');
    stopAccountViews();
    await pending;
    assert.doesNotMatch(textOf(page), /ETH credit/);
  });
});

test('an over-long ?account= value is not cut down into a different, valid-looking address', async () => {
  await withFakeDom(async () => {
    const { ctx, asked } = await setup([{}]);
    const page = renderAccount(ctx, { account: '0x' + '12'.repeat(32) });
    assert.equal(byId(page, 'acct-address').value, '');
    await fire(forms(page)[0], 'submit');
    assert.equal(asked.length, 0);
    assert.equal(byId(renderAccount(ctx, { account: ACCOUNT }), 'acct-address').value, ACCOUNT);
  });
});

test('a session that turned RED while the reads were in flight shows nothing', async () => {
  await withFakeDom(async () => {
    const { ctx, disagreements } = await setup([{ eth: 3n }, { eth: 3n }]);
    const real = ctx.reader._agreeCall.bind(ctx.reader);
    ctx.reader._agreeCall = async (...args) => {
      const v = await real(...args);
      ctx.reader._red('BOND_DISAGREE', 'another read found a disagreement');
      return v;
    };
    const page = renderAccount(ctx);
    // no vault is queried here, so the ETH read is the only one and no later read can notice the red session
    ctx.info.bondCount = 0n;
    await lookup(page);
    assert.match(textOf(page), /RPC DISAGREE/);
    assert.doesNotMatch(textOf(page), /raw 3 wei/);
    assert.equal(disagreements(), 1);
    assert.deepEqual(buttons(page), ['Show credits']);
  });
});

test('reads that could not be pinned to a block are not labelled with one', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup([{}]);
    ctx.info.pinned = false;
    const page = renderAccount(ctx);
    await lookup(page);
    assert.match(textOf(page), /Read at the latest block/);
    assert.doesNotMatch(textOf(page), /Read at block \d/);
  });
});

test('stopAccountViews during the credit reads drops the answer', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup([{ eth: 3n }]);
    ctx.info.bondCount = 0n; // no bond scan, so only the check after the credit reads can drop it
    const page = renderAccount(ctx);
    byId(page, 'acct-address').value = ACCOUNT;
    const pending = fire(forms(page)[0], 'submit');
    stopAccountViews();
    await pending;
    assert.doesNotMatch(textOf(page), /ETH credit/);
  });
});

const alerts = (page) => findAll(page, (n) => n.attrs.role === 'alert').map(textOf).join(' ');
const liveText = (page) => byId(page, 'acct-live').text;

test('registryNotice: blocked without a registry, a warning for an unknown or unreadable one, silent otherwise', async () => {
  await withFakeDom(async () => {
    const info = { bondCount: 1n, registryCode: { size: 5, hash: '0x00' }, unreadable: [] };
    const ask = (over, codes = []) => registryNotice({ info: { ...info, ...over }, regAssess: { flags: codes.map((code) => ({ code })) } });
    assert.equal(ask({}), null);
    assert.equal(registryNotice({}), null);
    assert.equal(registryNotice(undefined), null);
    for (const n of [ask({ registryCode: { size: 0 } }), ask({}, ['NO_REGISTRY_CODE']), ask({ bondCount: null })]) {
      assert.equal(n.blocked, true);
      assert.equal(n.node.attrs.role, 'alert');
      assert.match(n.text, /Check the registry address/);
    }
    const unknown = ask({}, ['UNKNOWN_REGISTRY']);
    assert.deepEqual([unknown.blocked, unknown.node.attrs.role], [false, 'alert']);
    assert.match(unknown.text, /Compare the address and chain/);
    // a count that could not be read says nothing about the address
    assert.equal(ask({ bondCount: null, unreadable: ['bondCount'] }), null);
    assert.equal(ask({}, ['CODE_UNAVAILABLE']).blocked, false);
  });
});

test('no registry at the address: nothing is read and the page says what to do', async () => {
  await withFakeDom(async () => {
    const { ctx, asked } = await setup([{}]);
    ctx.info.registryCode = { size: 0, hash: '0x' };
    const page = renderAccount(ctx);
    await lookup(page);
    assert.equal(asked.length, 0);
    assert.match(alerts(page), /There is no PopperRegistry/);
    assert.match(liveText(page), /connect again/);
    assert.equal(byId(page, 'acct-out').children.length, 0);
  });
});

test('unreadable credits, a failed lookup and bad input each say what to do next', async () => {
  await withFakeDom(async () => {
    const down = new Error('down');
    const { ctx } = await setup([{ eth: down, [VAULT]: down }]);
    const page = renderAccount(ctx);
    await lookup(page);
    assert.match(liveText(page), /could not be read\. They are shown as UNKNOWN/);
    assert.match(textOf(page), /Check your RPC endpoint and press "Show credits" again/);
    ctx.reader.active = null; // any unexpected failure
    await lookup(page);
    assert.match(liveText(page), /^Could not read: .*Nothing is shown\. Check your RPC endpoint/);
    assert.equal(byId(page, 'acct-out').children.length, 0);
    await lookup(page, 'junk');
    assert.match(liveText(page), /press "Show credits" again/);
  });
});

test('the page says the export is unsigned and must be checked on the signing device', async () => {
  await withFakeDom(async () => {
    const { ctx } = await setup([{}]);
    const text = textOf(renderAccount(ctx));
    assert.match(text, /nothing is signed or sent/);
    assert.match(text, /on the device that signs it/);
  });
});

test('checksummed typed input gets no checksum warning; a lower-case recipient still does', async () => {
  await withFakeDom(async () => {
    const registry = '0x' + 'ab'.repeat(20);
    const to = '0x' + 'cd'.repeat(20);
    const { ctx } = await setup([{ eth: 5n }, { eth: 5n }]);
    const page = renderAccount({ ...ctx, settings: { ...ctx.settings, registry } }); // lower case, as validateSettings stores it
    await lookup(page);
    const build = async (recipient) => {
      byId(page, 'acct-to-1').value = recipient;
      fire(byId(page, 'acct-to-1'), 'input');
      await fire(forms(page)[1], 'submit');
      return textOf(page);
    };
    const clean = await build(toChecksumAddress(to));
    assert.match(clean, /Unsigned transaction built/);
    assert.doesNotMatch(clean, /no EIP-55 checksum/);
    const lower = await build(to);
    assert.match(lower, /no EIP-55 checksum/);
    assert.doesNotMatch(lower, /Registry has no EIP-55 checksum/);
  });
});

test('a disagreement found by a superseded lookup still reaches the status panel, and draws nothing', async () => {
  for (const part of ['loadBonds', 'credits']) {
    await withFakeDom(async () => {
      const { ctx, disagreements } = await setup([{}, {}]);
      let release;
      const fail = () => new Promise((_, reject) => { release = () => reject(new SourceDisagreement('the endpoints differ')); });
      if (part === 'loadBonds') ctx.reader.loadBonds = fail;
      else ctx.reader._agreeCall = fail;
      const page = renderAccount(ctx);
      const pending = lookup(page);
      while (!release) await new Promise((r) => setImmediate(r));
      stopAccountViews();
      release();
      await pending;
      assert.equal(disagreements(), 1, part);
      assert.equal(textOf(byId(page, 'acct-out')), '', part);
      assert.equal(byId(page, 'acct-live').text, 'Reading...', part);
    });
  }
});
