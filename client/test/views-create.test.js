// views-create.test.js - the #/create page on the fake DOM: blockers and warnings, the terms before any export, the tick,
// the two panels and the Safe file, clearing on edit, labels and button types.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';
import { fakeNode, word, REG, VAULT, VERIFIER } from './helpers/fake-node.js';
import { renderCreate, route, stopCreateViews } from '../js/views-create.js';
import { safeChecksum } from '../js/tx-export.js';
import { Sources } from '../js/sources.js';
import { RegistryReader, hashCode } from '../js/registry.js';
import { RpcError } from '../js/rpc.js';
import { EMPTY_TIERS } from '../js/tiers.js';
import { inputCarry } from '../js/views.js';
import { renderClaimBuilder } from '../js/views-claim-builder.js';
import { bytesToHex, utf8ToBytes } from '../js/bytes.js';
import { keccak256 } from '../js/keccak.js';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FROM = '0x' + '01'.repeat(20);
const CODE_HASH = hashCode('0x60016000').hash; // what the fake node serves for the vault and verifier
const INPUT = Object.freeze({
  vault: VAULT, verifier: VERIFIER, claimParams: '0x' + 'ab'.repeat(32), specHash: '0x' + '22'.repeat(32), metadataRef: '',
  unbondingDays: '30', trancheBps: '0', commitDepositWei: String(10n ** 16n), assets: '1000000', minSharesOut: '990000',
});
const sel = (signature) => bytesToHex(keccak256(utf8ToBytes(signature))).slice(0, 10);
const SEL = {
  asset: sel('asset()'), balance: sel('balanceOf(address)'), allowance: sel('allowance(address,address)'),
  previewShares: sel('previewDeposit(uint256)'), previewValue: sel('convertToAssets(uint256)'),
};

/** A fake node that also answers the token and vault reads of createBond. `chain` = values, plus `fail` / `revert` lists. */
function node(url, chain, opts, requests) {
  const rpc = fakeNode({ url, ...opts });
  const real = rpc.request.bind(rpc);
  const values = { balance: 2_000_000n, allowance: 0n, previewShares: 1_000_000n, previewValue: 1_000_000n, ...chain };
  rpc.request = async (method, params, extra) => {
    if (method === 'eth_call' || method === 'eth_getCode') requests.push({ method, params });
    if (method === 'eth_call') {
      const s = params[0].data.slice(0, 10);
      const key = Object.keys(SEL).find((k) => SEL[k] === s);
      if (key && values.fail?.includes(key)) throw new RpcError('http', 'upstream timeout');
      if (key && values.revert?.includes(key)) throw new RpcError('revert', 'execution reverted', { data: '0x' });
      if (key && key !== 'asset') return word(values[key]);
    }
    return real(method, params, extra);
  };
  return rpc;
}

async function context({ chain = {}, chain2, node: opts = {}, single = false } = {}) {
  const requests = [];
  const readers = [new RegistryReader(node('https://rpc-a.example', chain, opts, requests), REG)];
  if (!single) readers.push(new RegistryReader(node('https://rpc-b.example', chain2 || chain, opts, requests), REG));
  const reader = new Sources(readers);
  const info = await reader.connect();
  requests.length = 0;
  return { reader, info, settings: { registry: REG, chainId: info.chainId }, tiers: EMPTY_TIERS, requests };
}

const byId = (page, id) => findAll(page, (n) => n.attrs.id === id)[0];
const panels = (page) => findAll(page, (n) => n.attrs.class === 'tx-export');
const button = (page, text) => findAll(page, (n) => n.tag === 'button' && n.text === text)[0];
const banners = (page, level) => findAll(page, (n) => n.attrs.class === 'banner banner-' + level).map(textOf);
const form = (page) => findAll(page, (n) => n.tag === 'form' && n.attrs.class === 'tx-form')[0];
const submit = (page) => fire(form(page), 'submit');
const fill = (page, over = {}) => {
  for (const [k, v] of Object.entries({ ...INPUT, ...over })) byId(page, 'create-' + k).value = v;
  byId(page, 'create-from').value = over.from ?? FROM;
};
const tick = (page, on = true) => { const b = byId(page, 'create-read'); b.checked = on; fire(b, 'change'); };

/** Run `fn` and return what it handed to the browser as a download. */
async function downloads(fn) {
  const made = [];
  const { createObjectURL, revokeObjectURL } = URL;
  URL.createObjectURL = (blob) => { made.push(blob); return 'blob:x'; };
  URL.revokeObjectURL = () => {};
  try {
    fn();
  } finally {
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
  }
  return Promise.all(made.map(async (b) => JSON.parse(await b.text())));
}

const withPage = (opts, fn) => withFakeDom(async () => {
  const ctx = await context(opts);
  const page = renderCreate(ctx);
  await fn(page, ctx);
});

test('nothing to export before the tick; the terms come first and end on "not proof"', () => withPage({}, async (page) => {
  fill(page);
  await submit(page);
  const items = findAll(byId(page, 'create-conditions'), (n) => n.tag === 'li').map((n) => n.text);
  assert.equal(items.at(-1), 'A bond that has not been falsified is not proof that its claim is true.');
  assert.equal(panels(page).length, 0);
  assert.equal(button(page, 'Download Safe batch (approve + createBond)'), undefined);
  tick(page);
  assert.equal(panels(page).length, 2);
  const titles = panels(page).map((p) => p.attrs['aria-label']);
  assert.deepEqual(titles, ['Unsigned transaction: approve', 'Unsigned transaction: createBond']);
  const order = [...findAll(page, (n) => n.attrs.id === 'create-conditions' || n.attrs.class === 'tx-export')].map((n) => n.tag);
  assert.equal(order[0], 'ul');
  assert.match(textOf(page), new RegExp('Sign these from ' + FROM));
  const [batch] = await downloads(() => fire(button(page, 'Download Safe batch (approve + createBond)'), 'click'));
  assert.equal(batch.transactions.length, 2);
  assert.equal(batch.meta.checksum, safeChecksum(batch));
  tick(page, false);
  assert.equal(panels(page).length, 0);
}));

test('no approve panel and no combined batch when the allowance suffices', () => withPage({ chain: { allowance: 10n ** 9n } }, async (page) => {
  fill(page);
  await submit(page);
  tick(page);
  assert.deepEqual(panels(page).map((p) => p.attrs['aria-label']), ['Unsigned transaction: createBond']);
  assert.equal(button(page, 'Download Safe batch (approve + createBond)'), undefined);
}));

test('a short balance is a red blocker with no export and no tick', () => withPage({ chain: { balance: 1n } }, async (page) => {
  fill(page);
  await submit(page);
  assert.ok(banners(page, 'red').some((t) => /Blocker: the sender holds 1 raw asset units/.test(t)));
  assert.equal(byId(page, 'create-read'), undefined);
  assert.equal(panels(page).length, 0);
}));

test('warnings are amber with plain explanations', () => withPage({}, async (page) => {
  fill(page, { minSharesOut: '' });
  await submit(page);
  const amber = banners(page, 'amber').join(' | ');
  assert.match(amber, /codehash is not one this client knows.*nothing can falsify/);
  assert.match(amber, /not on the client list of known vaults.*can lose or trap the stake/);
  assert.match(amber, /minShares is 0.*accept any share price/);
  assert.doesNotMatch(amber, /[a-z]\.\. /);
}));

// The registry values the shares with the vault itself right after the deposit (_deposit, src/PopperRegistry.sol), so a pushed-up
// price passes its loss check: half the shares, same "value", nothing blocks. The page must not call that check a limit on the loss.
test('a zero minimum is not described as capped by the registry loss check', () => withPage({ chain: { previewShares: 500_000n } }, async (page) => {
  fill(page, { minSharesOut: '' });
  await submit(page);
  assert.deepEqual(banners(page, 'red'), []);
  const amber = banners(page, 'amber').join(' | ');
  assert.doesNotMatch(amber, /up to the registry loss bound/);
  assert.match(amber, /does not protect you/);
}));

test('the page says that checking again reads the same block', () => withPage({}, async (page) => {
  fill(page);
  await submit(page);
  assert.match(textOf(page), /Checking again reads the same block: reconnect/);
}));

test('two URLs on one host are not presented as a cross-check', () => withPage({}, async (page, ctx) => {
  fill(page);
  await submit(page);
  assert.doesNotMatch(banners(page, 'amber').join(' '), /same host/);
  Object.assign(ctx.settings, { rpc: 'https://rpc.example/a', rpc2: 'https://rpc.example/b' });
  await submit(page);
  assert.match(banners(page, 'amber').join(' '), /same host.*not cross-checked/);
}));

test('the suggested minimum is filled only when pressed, and pressing it clears the result', () => withPage({}, async (page) => {
  fill(page, { minSharesOut: '' });
  await submit(page);
  assert.equal(byId(page, 'create-minSharesOut').value, '');
  fire(button(page, 'Use this minimum'), 'click');
  assert.equal(byId(page, 'create-minSharesOut').value, '995000');
  assert.equal(byId(page, 'create-conditions'), undefined);
}));

test('a failed asset read says which read failed and offers nothing', () => withPage({ chain: { fail: ['asset'] } }, async (page) => {
  fill(page);
  await submit(page);
  assert.match(banners(page, 'red').join(' '), /Could not read the vault asset.*timeout\. Nothing is prepared/);
  assert.equal(byId(page, 'create-conditions'), undefined);
  assert.equal(panels(page).length, 0);
}));

test('a disagreement calls onDisagreement and shows nothing', () => withPage({ chain2: { balance: 7n } }, async (page, ctx) => {
  let called = 0;
  ctx.onDisagreement = () => { called++; };
  fill(page);
  await submit(page);
  assert.equal(called, 1);
  assert.equal(panels(page).length, 0);
  assert.match(textOf(page), /disagree/);
}));

test('a disagreement is reported even when a field was edited while the reads were on their way', () => withPage({ chain2: { balance: 7n } }, async (page, ctx) => {
  let called = 0;
  ctx.onDisagreement = () => { called++; };
  fill(page);
  const pending = submit(page);
  fire(byId(page, 'create-assets'), 'input');
  await pending;
  assert.equal(ctx.reader.agreement.level, 'red');
  assert.equal(called, 1); // or the connection verdict on the page stays green
  assert.equal(banners(page, 'red').length, 0);
}));

test('one endpoint only is said out loud', () => withPage({ single: true }, async (page) => {
  fill(page);
  await submit(page);
  assert.match(banners(page, 'amber').join(' '), /not cross-checked/);
}));

test('a chain id other than the one in the settings is refused', () => withPage({}, async (page, ctx) => {
  ctx.settings.chainId = 1n;
  fill(page);
  await submit(page);
  assert.equal(ctx.requests.length, 0);
  assert.match(textOf(page), /chain id is not the one in your settings/);
}));

test('editing a field removes the transactions, and so does stop()', () => withPage({}, async (page) => {
  fill(page);
  await submit(page);
  tick(page);
  fire(byId(page, 'create-assets'), 'input');
  assert.equal(panels(page).length, 0);
  await submit(page);
  tick(page);
  stopCreateViews();
  assert.equal(panels(page).length, 0);
}));

test('an answer that arrives after stop() is dropped', () => withPage({}, async (page) => {
  fill(page);
  const pending = submit(page);
  stopCreateViews();
  await pending;
  assert.equal(byId(page, 'create-conditions'), undefined);
}));

test('a built claim fills the field and states its kind; the builder is mounted once', () => withFakeDom(async () => {
  const ctx = await context();
  ctx.tiers = { ...EMPTY_TIERS, verifiers: [{ codehash: CODE_HASH, claimKind: 'keyCompromise' }] };
  const page = renderCreate(ctx);
  assert.equal(findAll(page, (n) => n.attrs.id === 'cb-kind').length, 1);
  fill(page);
  byId(page, 'cb-canaryHash').value = '0x' + '44'.repeat(32);
  fire(findAll(page, (n) => n.tag === 'form' && n !== form(page))[0], 'submit');
  assert.equal(byId(page, 'create-claimParams').value, '0x' + '44'.repeat(32));
  await submit(page);
  assert.match(banners(page, 'red').join(' '), /you stated kind canary, but the verifier code is a keyCompromise verifier/);
}));

test('every input is labelled, buttons have a type, and the page asks for no key', () => withFakeDom(async () => {
  const page = route.render(await context());
  assert.equal(route.path, '/create');
  assert.equal(route.title, 'Create a bond');
  assert.equal(byId(page, 'view-title').tag, 'h2');
  const labels = new Set(findAll(page, (n) => n.tag === 'label').map((n) => n.attrs.for));
  for (const n of findAll(page, (x) => x.tag === 'input' || x.tag === 'select')) assert.ok(labels.has(n.attrs.id), n.attrs.id);
  for (const b of findAll(page, (n) => n.tag === 'button')) assert.ok(['button', 'submit'].includes(b.attrs.type), b.text);
  assert.ok(!findAll(page, (n) => n.attrs.type === 'password').length);
  assert.match(textOf(page), /never asks for a private key/);
  assert.match(textOf(page), /You sign them in your own wallet/);
}));

const liveText = (page) => byId(page, 'create-live').text;

test('no registry at the address: nothing is read or prepared', () => withPage({}, async (_page, ctx) => {
  const page = renderCreate({ ...ctx, info: { ...ctx.info, registryCode: { size: 0, hash: '0x' } } });
  fill(page);
  await submit(page);
  assert.equal(ctx.requests.length, 0);
  assert.match(textOf(byId(page, 'create-out')), /There is no PopperRegistry/);
  assert.equal(panels(page).length, 0);
}));

test('bad input, an unreadable node and a disagreement each say what to do next', async () => {
  await withPage({}, async (page) => {
    fill(page, { assets: 'lots' });
    await submit(page);
    assert.match(liveText(page), /Correct it and press "Check and prepare" again\./);
  });
  await withPage({ chain: { fail: ['balance'] } }, async (page) => {
    fill(page);
    await submit(page);
    assert.match(liveText(page), /Nothing is prepared\. Check your RPC endpoint/);
  });
  await withPage({ chain2: { balance: 7n } }, async (page) => {
    fill(page);
    await submit(page);
    assert.match(liveText(page), /Fix the RPC endpoints and connect again\./);
    await submit(page);
    assert.match(liveText(page), /Fix the RPC endpoints and connect again\./);
  });
});

test('warnings are counted in the announcement; hints and the signing-device check are on the page', () => withPage({}, async (page) => {
  fill(page, { minSharesOut: '' });
  await submit(page);
  assert.match(liveText(page), /Checked\. .* \d+ warning\(s\) below\./);
  assert.equal(byId(page, 'create-assets').attrs['aria-describedby'], 'create-assets-hint');
  assert.ok(byId(page, 'create-assets-hint'));
  assert.match(textOf(page), /check the chain id, address, value and call data on the device that signs/);
}));

test('the builder comes from ctx.claimBuilder when there is one', () => withPage({}, async (_page, ctx) => {
  let made = null;
  const page = renderCreate({ ...ctx, claimBuilder: (p) => (made = renderClaimBuilder(p)) });
  assert.ok(made);
  assert.equal(findAll(page, (n) => n === made).length, 1);
}));

test('inputCarry (views.js) keeps the typed terms and the same builder, with its generated secret, across a refresh', () => withFakeDom(async () => {
  const make = document.createElement;
  document.createElement = (tag) => {
    const node = make(tag);
    node.dispatchEvent = (e) => { fire(node, e.type); return true; };
    return node;
  };
  const ctx = await context();
  const carry = inputCarry();
  const redraw = () => {
    carry.hold('scope');
    const claimBuilder = carry.open('scope', '#/create');
    const page = route.render({ ...ctx, claimBuilder });
    carry.shown('scope', '#/create', page, claimBuilder);
    return page;
  };
  const old = redraw();
  fire(button(old, 'Generate a secret locally'), 'click');
  const hash = byId(old, 'cb-canaryHash').value;
  fill(old);
  await submit(old);
  tick(old);
  const page = redraw();
  assert.notEqual(page, old);
  for (const [k, v] of Object.entries(INPUT)) assert.equal(byId(page, 'create-' + k).value, v, k);
  assert.equal(byId(page, 'create-from').value, FROM);
  assert.equal(byId(page, 'cb-canaryHash').value, hash);
  assert.ok(button(page, 'Download secret backup (JSON)'), 'the secret is still there to be saved');
  assert.equal(byId(page, 'create-conditions'), undefined, 'no result is carried');
  stopCreateViews();
}));

test('after a refresh the page still knows which kind the last Build was for, so a verifier of another kind stays a blocker', () => withFakeDom(async () => {
  const ctx = await context();
  ctx.tiers = { ...EMPTY_TIERS, verifiers: [{ codehash: CODE_HASH, claimKind: 'keyCompromise' }] };
  const carry = inputCarry();
  const redraw = () => {
    carry.hold('scope');
    const builder = carry.open('scope', '#/create');
    const page = route.render({ ...ctx, claimBuilder: builder });
    carry.shown('scope', '#/create', page, builder);
    return page;
  };
  const buildCanary = async (page) => {
    const kind = byId(page, 'cb-kind');
    kind.value = 'canary';
    fire(kind, 'change');
    byId(page, 'cb-canaryHash').value = '0x' + 'cd'.repeat(32);
    await fire(findAll(page, (n) => n.tag === 'form' && n !== form(page))[0], 'submit');
  };
  let page = redraw();
  fill(page);
  await buildCanary(page);
  assert.match(byId(page, 'create-claimParams').value, /^0x(cd)+$/);
  const mismatch = /Blocker: you stated kind canary, but the verifier code is a keyCompromise verifier/;
  await submit(page);
  assert.match(textOf(byId(page, 'create-out')), mismatch);
  page = redraw();
  await submit(page);
  assert.match(textOf(byId(page, 'create-out')), mismatch);
  assert.equal(panels(page).length, 0);
  // a new builder (navigation, another registry) knows nothing of the old one
  carry.clear();
  page = redraw();
  fill(page, { claimParams: '0x' + 'cd'.repeat(32) });
  await submit(page);
  assert.doesNotMatch(textOf(byId(page, 'create-out')), mismatch);
  stopCreateViews();
}));

test('the spec hash hint says what the value is, and the command it names gives that value', () => withPage({}, async (page) => {
  assert.equal(byId(page, 'create-specHash').attrs['aria-describedby'], 'create-specHash-hint');
  const hint = textOf(byId(page, 'create-specHash-hint'));
  assert.match(hint, /0x \+ 64 hex characters/);
  assert.match(hint, /keccak256 of the exact bytes of your claim text/);
  assert.match(hint, /This page does not compute it/);
  const command = /node (tools\/popper-claim-doc\.mjs) hash --text <file>$/.exec(hint);
  assert.ok(command, hint);
  const dir = mkdtempSync(join(tmpdir(), 'popper-spec-'));
  try {
    const file = join(dir, 'claim.txt');
    const bytes = utf8ToBytes('A claim, \u00e9 included.\r\n');
    writeFileSync(file, bytes);
    const tool = fileURLToPath(new URL('../../' + command[1], import.meta.url));
    const run = spawnSync(process.execPath, [tool, 'hash', '--text', file], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(run.stdout.includes('specHash: ' + bytesToHex(keccak256(bytes))), run.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // the convention is an open owner question: the page must not become a second place that computes it
  const view = readFileSync(new URL('../js/views-create.js', import.meta.url), 'utf8');
  assert.doesNotMatch(view, /keccak\.js/);
}));
