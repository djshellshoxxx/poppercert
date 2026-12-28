// views-prepare.test.js - the #/prepare page over a real two-reader Sources and fake nodes: the exported data, when the
// transaction is withheld, when it is cleared, and the form's labels.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';
import { fakeNode, word, strWord, REG, VAULT, VERIFIER, ASSET } from './helpers/fake-node.js';
import { renderPrepare, route, stopPrepareViews } from '../js/views-prepare.js';
import { PREPARE_ACTIONS } from '../js/prepare.js';
import { WRITE_ABI } from '../js/tx-export.js';
import { encodeCall } from '../js/abi.js';
import { RegistryReader } from '../js/registry.js';
import { Sources } from '../js/sources.js';
import { RpcError } from '../js/rpc.js';
import { inputCarry } from '../js/views.js';
import { toChecksumAddress } from '../js/address.js';

const CLAIMANT = '0x' + '01'.repeat(20);
const OTHER = '0x' + '02'.repeat(20);
const HASH = '0x' + '33'.repeat(32);
const UNBONDING = { 3: { state: 2n, unbondReadyAt: 200n } };

/** asset(), decimals() and symbol(): Sources reads the token with a fixed gas limit, so a gas limit alone no longer marks the simulation. */
const TOKEN_READS = new Set(['0x38d52e0f', '0x313ce567', '0x95d89b41']);

/** `sim(call)` answers the simulation (an eth_call with a gas limit that is not a token read); `calls` records them. */
function node(url, opts = {}, sim = () => '0x', calls = []) {
  const rpc = fakeNode({ url, consts: { bondCount: 3 }, ...opts });
  const request = rpc.request.bind(rpc);
  rpc.request = async (method, params, extra) => {
    if (method === 'eth_call' && params[0].gas && !TOKEN_READS.has(String(params[0].data).slice(0, 10))) {
      calls.push(params[0]);
      return sim(params[0]);
    }
    return request(method, params, extra);
  };
  return rpc;
}

async function context({ opts = {}, sim, sim2, single = false, calls = [] } = {}) {
  const readers = [new RegistryReader(node('https://rpc-a.example', opts, sim, calls), REG)];
  if (!single) readers.push(new RegistryReader(node('https://rpc-b.example', opts, sim2 || sim, calls), REG));
  const reader = new Sources(readers);
  const info = await reader.connect();
  let disagreements = 0;
  return {
    reader, info, settings: { registry: REG, chainId: info.chainId }, calls,
    onDisagreement: () => { disagreements++; }, disagreements: () => disagreements,
  };
}

const byId = (page, id) => findAll(page, (n) => n.attrs.id === id)[0];
const panel = (page) => findAll(page, (n) => n.attrs.class === 'tx-export')[0];
const data = (page) => findAll(page, (n) => /tx-data/.test(n.attrs.class || ''))[0]?.text;
const submit = (page) => fire(findAll(page, (n) => n.tag === 'form')[0], 'submit');
const revert = () => { throw new RpcError('revert', 'execution reverted', { data: '0x' }); };
const type = (page, values) => { for (const [k, v] of Object.entries(values)) byId(page, 'prep-' + k).value = v; };
const open = (ctx, action, bond) => renderPrepare(ctx, { query: new URLSearchParams(bond ? { action, bond } : { action }) });
const tick = (page, id, on = true) => { const b = byId(page, id); b.checked = on; return fire(b, 'change'); };

test('the Sources methods this page calls still exist', () => {
  for (const m of ['loadBonds', 'getCommit', '_agreeCall']) assert.equal(typeof Sources.prototype[m], 'function', m);
});

test('settle on bond 3 from a deep link: exact data, documented gas, Safe batch, both endpoints simulated', async () => {
  await withFakeDom(async () => {
    const ctx = await context({ opts: { bondOverridesById: UNBONDING } });
    const page = renderPrepare(ctx, { query: { action: 'settle', bond: '3' } });
    assert.equal(byId(page, 'prep-bondId').value, '3');
    assert.equal(panel(page), undefined);
    await submit(page);
    assert.equal(data(page), encodeCall(WRITE_ABI.settle, [3n]));
    const t = textOf(page);
    assert.match(t, /Suggested gas limit 3000000/);
    assert.match(t, /Chain id 31337, from your connection/);
    assert.match(t, /Allowed: .*PopperRegistry\.sol:240/);
    assert.match(t, /Simulation did not revert/);
    assert.ok(findAll(page, (n) => n.tag === 'button' && n.text === 'Download Safe batch').length);
    assert.equal(ctx.calls.length, 2);
    assert.equal(ctx.calls[0].data, data(page));
    assert.equal(ctx.calls[0].from, undefined);
  });
});

test('the deep link is read from the address bar when no query is passed', async () => {
  await withFakeDom(async () => {
    globalThis.location = { hash: '#/prepare?action=skimYield&bond=2' };
    try {
      const page = renderPrepare(await context());
      assert.equal(byId(page, 'prep-action').value, 'skimYield');
      assert.equal(byId(page, 'prep-bondId').value, '2');
    } finally {
      delete globalThis.location;
    }
    assert.equal(byId(renderPrepare(await context(), { query: { action: 'constructor' } }), 'prep-action').value, 'settle');
  });
});

test('every action exports encodeCall of its WRITE_ABI entry with the typed values', async () => {
  const cases = {
    approve: [{ token: ASSET, amount: '55' }, [REG, 55n]],
    topUp: [{ bondId: '1', assets: '77', minSharesOut: '3' }, [1n, 77n, 3n]],
    harvestYield: [{ bondId: '1' }, [1n]],
    skimYield: [{ bondId: '1' }, [1n]],
    initiateUnbond: [{ bondId: '1' }, [1n]],
    settle: [{ bondId: '3' }, [3n]],
    withdrawShares: [{ vault: VAULT, to: OTHER, amount: '9' }, [VAULT, OTHER, 9n]],
    withdrawEth: [{ to: OTHER, amount: '10' }, [OTHER, 10n]],
    sweepFees: [{ vault: VAULT }, [VAULT]],
    resolveCommit: [{ bondId: '1', hunter: OTHER, commitHash: HASH }, [1n, OTHER, HASH]],
  };
  assert.deepEqual(Object.keys(cases).sort(), Object.keys(PREPARE_ACTIONS).sort());
  await withFakeDom(async () => {
    const ctx = await context({ opts: { bondOverridesById: UNBONDING, commits: { [HASH]: { bondId: 1n, deposit: 1n, committedAt: 100n } } } });
    for (const [action, [values, args]] of Object.entries(cases)) {
      const page = open(ctx, action);
      type(page, values);
      if (PREPARE_ACTIONS[action].confirm) tick(page, 'prep-confirm');
      await submit(page);
      if (action === 'harvestYield') tick(page, 'prep-anyway'); // the fake vault has no yield; every other panel must show unasked
      assert.equal(data(page), encodeCall(WRITE_ABI[action], args), action);
    }
  });
});

test('a simulated revert withholds the transaction until "show anyway"; unticking removes it again', async () => {
  await withFakeDom(async () => {
    const page = open(await context({ opts: { bondOverridesById: UNBONDING }, sim: revert }), 'settle', '3');
    await submit(page);
    assert.equal(panel(page), undefined);
    assert.match(textOf(page), /Simulation reverted/);
    assert.ok(!textOf(page).includes(encodeCall(WRITE_ABI.settle, [3n])));
    tick(page, 'prep-anyway');
    assert.ok(panel(page));
    tick(page, 'prep-anyway', false);
    assert.equal(panel(page), undefined);
  });
});

test('a static "would revert" also withholds it, with no simulation needed', async () => {
  await withFakeDom(async () => {
    const page = open(await context(), 'settle', '1'); // ACTIVE
    tick(page, 'prep-simulate', false);
    await submit(page);
    assert.equal(panel(page), undefined);
    assert.match(textOf(page), /Would revert at the block that was read, because settle needs an UNBONDING bond/);
    assert.match(textOf(page), /Not simulated: simulation is switched off/);
  });
});

test('a transport error is an amber "not simulated", not a pass', async () => {
  await withFakeDom(async () => {
    const down = () => { throw new RpcError('timeout', 'request timed out'); };
    const page = open(await context({ opts: { bondOverridesById: UNBONDING }, sim: down }), 'settle', '3');
    await submit(page);
    const t = textOf(page);
    assert.match(t, /Not simulated: request timed out/);
    assert.doesNotMatch(t, /did not revert/);
    assert.ok(panel(page));
  });
});

test('a revert from one endpoint still withholds when the other endpoint fails', async () => {
  await withFakeDom(async () => {
    const down = () => { throw new RpcError('timeout', 'request timed out'); };
    for (const [sim, sim2] of [[revert, down], [down, revert]]) {
      const ctx = await context({ opts: { bondOverridesById: UNBONDING }, sim, sim2 });
      const page = open(ctx, 'settle', '3');
      await submit(page);
      assert.equal(panel(page), undefined);
      assert.match(textOf(page), /Simulation reverted: .*other endpoint did not answer/);
      assert.equal(ctx.disagreements(), 0);
    }
  });
});

test('resolveCommit tells a burn from a refund by the verifier code the chain has now', async () => {
  await withFakeDom(async () => {
    const commits = { [HASH]: { bondId: 1n, deposit: 1n, committedAt: 100n } }; // its reveal window is over
    const [view] = await (await context()).reader.loadBonds([1n]);
    for (const [bondOverrides, expected] of [[{ verifierCodehash: view.verifierCode.hash }, /the deposit is burned/], [{ verifierCodehash: '0x' + '99'.repeat(32) }, /refunded to the hunter \(verifier code changed\)/]]) {
      const page = open(await context({ opts: { commits, bondOverrides } }), 'resolveCommit', '1');
      type(page, { hunter: OTHER, commitHash: HASH });
      await submit(page);
      assert.match(textOf(page), expected);
    }
  });
});

test('a simulation answer that is not hex is "not simulated", never a pass; hex case is not a disagreement', async () => {
  await withFakeDom(async () => {
    for (const bad of [null, {}, 'ok', '0x1', 1]) {
      const page = open(await context({ opts: { bondOverridesById: UNBONDING }, single: true, sim: () => bad }), 'settle', '3');
      await submit(page);
      assert.match(textOf(page), /Not simulated: eth_call result is not hex/, JSON.stringify(bad));
      assert.doesNotMatch(textOf(page), /did not revert/);
    }
    const page = open(await context({ opts: { bondOverridesById: UNBONDING }, sim: () => '0xAB', sim2: () => '0xab' }), 'settle', '3');
    await submit(page);
    assert.match(textOf(page), /Simulation did not revert/);
  });
});

test('an approve whose simulation returns false is flagged', async () => {
  await withFakeDom(async () => {
    const word = (n) => '0x' + String(n).padStart(64, '0');
    for (const [answer, flagged] of [[word(0), true], [word(1), false]]) {
      const page = open(await context({ sim: () => answer }), 'approve');
      type(page, { token: ASSET, amount: '5', signer: OTHER });
      await submit(page);
      assert.equal(/token returned false/.test(textOf(page)), flagged);
    }
  });
});

test('an amount is not carried into an action with another unit; the bond id and addresses are', async () => {
  await withFakeDom(async () => {
    const page = open(await context(), 'withdrawShares', '3');
    type(page, { vault: VAULT, to: OTHER, amount: '1000' });
    byId(page, 'prep-action').value = 'withdrawEth';
    fire(byId(page, 'prep-action'), 'change');
    assert.equal(byId(page, 'prep-amount').value, '');
    assert.equal(byId(page, 'prep-to').value, OTHER);
    byId(page, 'prep-action').value = 'settle';
    fire(byId(page, 'prep-action'), 'change');
    assert.equal(byId(page, 'prep-bondId').value, '3');
  });
});

test('"show anyway" does not promise that sending changes nothing', async () => {
  await withFakeDom(async () => {
    const page = open(await context(), 'initiateUnbond', '1');
    byId(page, 'prep-signer').value = OTHER; // not the claimant: reverts for OTHER, irreversible if the claimant signs it
    tick(page, 'prep-confirm');
    await submit(page);
    tick(page, 'prep-anyway');
    assert.ok(panel(page));
    assert.doesNotMatch(textOf(page), /cost gas and change nothing/);
    assert.match(textOf(page), /can still take effect if another account signs it or the state changes/);
  });
});

test('endpoints that disagree on the simulation or on the bond show nothing', async () => {
  await withFakeDom(async () => {
    const ctx = await context({ opts: { bondOverridesById: UNBONDING }, sim: () => '0x', sim2: revert });
    const page = open(ctx, 'settle', '3');
    await submit(page);
    assert.equal(panel(page), undefined);
    assert.match(textOf(page), /disagree/);
    assert.equal(ctx.disagreements(), 1);
    await submit(page); // the session stays red
    assert.equal(panel(page), undefined);

    const lying = await context({ opts: { bondOverridesById: UNBONDING } });
    const b = lying.reader.configured[1];
    const load = b.loadBonds.bind(b);
    b.loadBonds = async (ids, o) => (await load(ids, o)).map((v) => ({ ...v, bond: { ...v.bond, shares: 6n } }));
    const bondPage = open(lying, 'settle', '1');
    await submit(bondPage);
    assert.equal(panel(bondPage), undefined);
    assert.match(textOf(bondPage), /different data for bond #1/);
  });
});

test('claimant actions are simulated as the claimant; signer actions need a typed address', async () => {
  await withFakeDom(async () => {
    const ctx = await context({ single: true });
    const page = open(ctx, 'initiateUnbond', '1');
    await submit(page);
    assert.equal(panel(page), undefined);
    assert.match(textOf(page), /Tick the box first/);
    assert.equal(ctx.calls.length, 0);
    tick(page, 'prep-confirm');
    await submit(page);
    assert.equal(ctx.calls.at(-1).from, CLAIMANT);
    assert.match(textOf(page), /One endpoint only/);

    const eth = open(ctx, 'withdrawEth');
    type(eth, { to: OTHER, amount: '1' });
    const before = ctx.calls.length;
    await submit(eth);
    assert.equal(ctx.calls.length, before);
    assert.match(textOf(eth), /Not simulated: the result depends on the signing account/);
    byId(eth, 'prep-signer').value = OTHER;
    await submit(eth);
    assert.equal(ctx.calls.at(-1).from.toLowerCase(), OTHER);
  });
});

test('editing any field, ticking off or switching action clears the panel; navigation does too', async () => {
  await withFakeDom(async () => {
    const page = open(await context({ opts: { bondOverridesById: UNBONDING } }), 'settle', '3');
    for (const [id, ev] of [['prep-bondId', 'input'], ['prep-signer', 'input'], ['prep-simulate', 'change'], ['prep-action', 'change']]) {
      byId(page, 'prep-action').value = 'settle';
      await submit(page);
      assert.ok(panel(page), id);
      fire(byId(page, id), ev);
      assert.equal(panel(page), undefined, id);
    }
    await submit(page);
    route.stop();
    assert.equal(panel(page), undefined);
  });
});

test('an answer arriving after an edit is discarded', async () => {
  await withFakeDom(async () => {
    let release;
    const ctx = await context({ opts: { bondOverridesById: UNBONDING }, single: true, sim: () => new Promise((r) => { release = r; }) });
    const page = open(ctx, 'settle', '3');
    const pending = submit(page);
    while (!release) await new Promise((r) => setImmediate(r));
    fire(byId(page, 'prep-bondId'), 'input');
    release('0x');
    await pending;
    assert.equal(panel(page), undefined);
    stopPrepareViews();
  });
});

test('hostile input is refused before anything is read, and is not echoed', async () => {
  await withFakeDom(async () => {
    const ctx = await context();
    const secret = '0x' + 'f'.repeat(64);
    const bad = [['settle', { bondId: '0' }], ['settle', { bondId: '03' }], ['settle', { bondId: secret }], ['sweepFees', { vault: secret }],
      ['withdrawEth', { to: OTHER, amount: '1e18' }], ['resolveCommit', { bondId: '1', hunter: OTHER, commitHash: '0x12' }], ['settle', {}]];
    for (const [action, values] of bad) {
      const page = open(ctx, action);
      type(page, values);
      await submit(page);
      assert.equal(panel(page), undefined, action);
      assert.ok(!textOf(page).includes(secret), action);
    }
    const page = open(ctx, 'settle', '3');
    byId(page, 'prep-signer').value = secret;
    await submit(page);
    assert.match(textOf(page), /Signing account: must be a 0x address/);
    assert.ok(!textOf(page).includes(secret));
    assert.equal(ctx.calls.length, 0);

    const other = open({ ...ctx, settings: { registry: REG, chainId: 1n } }, 'settle', '3');
    await submit(other);
    assert.match(textOf(other), /chain id is not the one in your settings/);
  });
});

test('a bond that cannot be read is "not checked", never allowed', async () => {
  await withFakeDom(async () => {
    const ctx = await context({ single: true, sim: () => { throw new RpcError('network', 'offline'); } });
    ctx.reader.loadBonds = async () => { throw new RpcError('network', 'offline'); };
    const page = open(ctx, 'settle', '3');
    await submit(page);
    assert.match(textOf(page), /Not checked: a read failed: offline/);
    assert.doesNotMatch(textOf(page), /Allowed:/);
  });
});

test('labels, button types, the view title and the honest wording', async () => {
  await withFakeDom(async () => {
    assert.deepEqual({ path: route.path, name: route.name, title: route.title, navLabel: route.navLabel }, { path: '/prepare', name: 'prepare', title: 'Prepare a transaction', navLabel: 'Prepare' });
    const ctx = await context();
    const node = route.render(ctx, { query: { action: 'initiateUnbond' } });
    const h2 = findAll(node, (n) => n.tag === 'h2')[0];
    assert.deepEqual([h2.attrs.id, h2.attrs.tabindex, h2.text], ['view-title', '-1', 'Prepare a transaction']);
    for (const action of Object.keys(PREPARE_ACTIONS)) {
      const page = open(ctx, action);
      const labelled = new Set(findAll(page, (n) => n.tag === 'label').map((n) => n.attrs.for));
      for (const f of findAll(page, (n) => n.tag === 'input' || n.tag === 'select')) assert.ok(labelled.has(f.attrs.id), action + ' ' + f.attrs.id);
      for (const b of findAll(page, (n) => n.tag === 'button')) assert.ok(['button', 'submit'].includes(b.attrs.type) && b.text, action);
    }
    const t = textOf(node);
    assert.match(t, /sign it in your own wallet/i);
    assert.match(t, /never asks for a private key/);
    assert.match(t, /not been falsified is not proof/);
    assert.equal(byId(node, 'prep-live').attrs['aria-live'], 'polite');
    assert.ok(VERIFIER); // fake-node bond verifier, read by resolveCommit
  });
});

const alerts = (page) => findAll(page, (n) => n.attrs.role === 'alert').map(textOf).join(' ');
const liveText = (page) => byId(page, 'prep-live').text;

test('a bond that does not exist gets no transaction, not even behind "show anyway"', async () => {
  await withFakeDom(async () => {
    for (const action of ['settle', 'topUp']) {
      const page = open(await context({ opts: { bondOverridesById: { 9: { state: 0n } } } }), action, '9');
      if (action === 'topUp') type(page, { assets: '1' });
      await submit(page);
      assert.match(alerts(page), /Bond #9 does not exist in this registry, which has 3 bond\(s\)\. No transaction is prepared\. Check the id/);
      assert.equal(panel(page), undefined);
      assert.equal(byId(page, 'prep-anyway'), undefined);
      assert.match(liveText(page), /does not exist/);
    }
  });
});

test('no registry at the address: nothing is read or built; an unknown one is warned about', async () => {
  await withFakeDom(async () => {
    const ctx = await context({ opts: { bondOverridesById: UNBONDING } });
    const empty = open({ ...ctx, info: { ...ctx.info, registryCode: { size: 0, hash: '0x' } } }, 'settle', '3');
    await submit(empty);
    assert.equal(panel(empty), undefined);
    assert.equal(ctx.calls.length, 0);
    assert.match(textOf(byId(empty, 'prep-out')), /There is no PopperRegistry/);
    const unknown = open({ ...ctx, regAssess: { flags: [{ code: 'UNKNOWN_REGISTRY' }] } }, 'settle', '3');
    await submit(unknown);
    assert.ok(panel(unknown));
    assert.match(alerts(unknown), /not one this client pins/);
  });
});

test('unreachable node, disagreement and bad input each say what to do next', async () => {
  await withFakeDom(async () => {
    const down = () => { throw new RpcError('network', 'offline'); };
    const ctx = await context({ single: true, sim: down });
    ctx.reader.loadBonds = async () => down();
    const page = open(ctx, 'settle', '3');
    await submit(page);
    assert.match(textOf(page), /Check your RPC endpoint and press Prepare again before you sign/);
    assert.match(liveText(page), /Not everything was checked/);

    byId(page, 'prep-bondId').value = 'x';
    await submit(page);
    assert.match(liveText(page), /Correct that field and press Prepare again\./);

    const lying = await context({ opts: { bondOverridesById: UNBONDING }, sim: () => '0x', sim2: revert });
    const red = open(lying, 'settle', '3');
    await submit(red);
    assert.match(liveText(red), /Nothing is prepared\. Fix the RPC endpoints and connect again\./);
    await submit(red);
    assert.match(liveText(red), /Fix the RPC endpoints and connect again\./);
  });
});

test('the export is to be checked on the signing device', async () => {
  await withFakeDom(async () => {
    assert.match(textOf(open(await context(), 'settle')), /check the chain id, address, value and call data on the device that signs/);
  });
});

/** The fake DOM has no dispatchEvent; inputCarry uses it to tell a page its fields were filled. */
function events() {
  const make = document.createElement;
  document.createElement = (tag) => {
    const node = make(tag);
    node.dispatchEvent = (e) => { fire(node, e.type); return true; };
    return node;
  };
}

function redraw(carry, render) {
  carry.hold('scope');
  const builder = carry.open('scope', '#/prepare');
  const page = render();
  carry.shown('scope', '#/prepare', page, builder);
  return page;
}

test('inputCarry (views.js) puts the action, bond id and signer back after a refresh, with no result or tick', async () => {
  await withFakeDom(async () => {
    events();
    const ctx = await context();
    const carry = inputCarry();
    const render = () => renderPrepare(ctx, { query: new URLSearchParams() });
    const old = redraw(carry, render);
    byId(old, 'prep-action').value = 'initiateUnbond';
    fire(byId(old, 'prep-action'), 'change');
    type(old, { bondId: '2', signer: OTHER });
    tick(old, 'prep-confirm');
    await submit(old);
    const page = redraw(carry, render);
    assert.notEqual(page, old);
    assert.equal(byId(page, 'prep-action').value, 'initiateUnbond');
    assert.equal(byId(page, 'prep-bondId').value, '2');
    assert.equal(byId(page, 'prep-signer').value, OTHER);
    assert.equal(byId(page, 'prep-confirm').checked, false);
    assert.equal(panel(page), undefined);
  });
});

test('a field keeps its element across actions, so a value restored into it is the one on screen', async () => {
  await withFakeDom(async () => {
    const page = open(await context(), 'settle', '3');
    const bond = byId(page, 'prep-bondId');
    for (const action of ['sweepFees', 'topUp']) {
      byId(page, 'prep-action').value = action;
      fire(byId(page, 'prep-action'), 'change');
    }
    assert.equal(byId(page, 'prep-bondId'), bond);
    assert.equal(bond.value, '3');
    assert.equal(bond.listeners.input.length, 1);
  });
});

const SINGLE = /One RPC endpoint only: these reads are not cross-checked\./;
const SAME_HOST = /Both RPC URLs are on the same host: that is one source/;
const mixed = (a) => toChecksumAddress(a);
const notes = (page) => findAll(page, (n) => n.attrs.role === 'note' || n.attrs.role === 'alert').map(textOf).join(' | ');

test('checksummed typed input gets no checksum warning anywhere; a lower-case recipient still does', async () => {
  await withFakeDom(async () => {
    const registry = '0x' + 'ab'.repeat(20);
    const to = '0x' + 'cd'.repeat(20);
    const ctx = await context();
    // the settings hold what validateSettings stores: lower case
    const run = async (recipient) => {
      const page = open({ ...ctx, settings: { ...ctx.settings, registry } }, 'withdrawEth');
      type(page, { to: recipient, amount: '1' });
      await submit(page);
      assert.ok(panel(page));
      return textOf(page);
    };
    const clean = await run(mixed(to));
    assert.doesNotMatch(clean, /no EIP-55 checksum/);
    assert.ok(clean.includes(mixed(registry)));
    const lower = await run(to);
    assert.match(lower, /no EIP-55 checksum/);
    assert.doesNotMatch(lower, /Registry has no EIP-55 checksum/);
  });
});

test('one endpoint, one host or an agreement that is not ok is said next to the verdict', async () => {
  await withFakeDom(async () => {
    const run = async (ctx) => {
      const page = open(ctx, 'settle', '3');
      await submit(page);
      assert.ok(panel(page));
      return notes(page);
    };
    const opts = { bondOverridesById: UNBONDING, decimals: word(6), symbol: strWord('mUSD') }; // a readable token: agreement ok
    assert.match(await run(await context({ opts, single: true })), SINGLE);
    const two = await run(await context({ opts }));
    assert.doesNotMatch(two, /cross-checked/);
    const ctx = await context({ opts });
    const same = await run({ ...ctx, settings: { ...ctx.settings, rpc: 'https://one.example/a', rpc2: 'https://one.example/b' } });
    assert.match(same, SAME_HOST);
    assert.doesNotMatch(await run({ ...ctx, settings: { ...ctx.settings, rpc: 'https://rpc-a.example', rpc2: 'https://rpc-b.example' } }), SAME_HOST);
    ctx.reader.agreement = { level: 'amber', code: 'PARTIAL_CHECK', text: 'some values could not be compared' };
    assert.match(await run(ctx), /some values could not be compared/);
  });
});

test('a "would revert" is a statement about the block that was read, and names the control that reads a newer one', async () => {
  await withFakeDom(async () => {
    const page = open(await context({ opts: { bondOverridesById: { 3: { state: 2n, unbondReadyAt: 10n ** 9n } } } }), 'settle', '3');
    await submit(page);
    const t = textOf(page);
    assert.match(t, /Would revert at the block that was read, because settle needs chain time/);
    assert.doesNotMatch(t, /revert now/);
    assert.match(t, /Checking again reads the same block: press "Refresh from chain" to read a newer one\./);
  });
});

test('unpinned reads are not described as reads of one block', async () => {
  await withFakeDom(async () => {
    const ctx = await context({ opts: { bondOverridesById: UNBONDING } });
    const page = open({ ...ctx, info: { ...ctx.info, pinned: false } }, 'settle', '3');
    await submit(page);
    const t = textOf(page);
    assert.doesNotMatch(t, /reads the same block|Checked against block/);
    assert.match(t, /used the latest block, while times are compared with block 5;.*"Refresh from chain"/);
  });
});

test('a disagreement found by a superseded read still reaches the status panel, and draws nothing', async () => {
  await withFakeDom(async () => {
    let release;
    const ctx = await context({ opts: { bondOverridesById: UNBONDING }, sim: () => '0x', sim2: () => new Promise((r) => { release = r; }) });
    const page = open(ctx, 'settle', '3');
    const pending = submit(page);
    while (!release) await new Promise((r) => setImmediate(r));
    fire(byId(page, 'prep-bondId'), 'input');
    release('0x01');
    await pending;
    assert.equal(ctx.reader.agreement.level, 'red');
    assert.equal(ctx.disagreements(), 1);
    assert.equal(textOf(byId(page, 'prep-out')), '');
    assert.equal(byId(page, 'prep-live').text, '');
  });
});

test('a session that an older read turned red while this one ran prepares nothing', async () => {
  await withFakeDom(async () => {
    const { reader, ...rest } = await context({ opts: { bondOverridesById: UNBONDING } });
    const ctx = { ...rest, reader };
    const load = reader.loadBonds.bind(reader);
    reader.loadBonds = async (...args) => {
      const views = await load(...args);
      reader._red('BOND_DISAGREE', 'the endpoints differ on bond #2'); // what the superseded read of another bond does
      return views;
    };
    const page = open(ctx, 'settle', '3');
    tick(page, 'prep-simulate', false);
    await submit(page);
    assert.equal(panel(page), undefined);
    assert.match(textOf(page), /the endpoints differ on bond #2 Nothing is prepared/);
  });
});

/* ---- top-up preflight */

const TOPUP_SEL = { balanceOf: '0x70a08231', allowance: '0xdd62ed3e', previewDeposit: '0xef8b30f7', convertToAssets: '0x07a2d13a', maxDeposit: '0x402d267d' };

/** context() whose nodes also answer the token and vault views of a deposit. A function value is called (to throw). */
async function topUpContext(answers = {}, answers2 = answers, nodeOpts = {}) {
  const make = (url, over) => {
    const a = { balanceOf: 10n ** 9n, allowance: 10n ** 9n, previewDeposit: 1000n, convertToAssets: 1000n, maxDeposit: 10n ** 12n, ...over };
    const rpc = node(url, { decimals: word(6), symbol: strWord('mUSD'), ...nodeOpts });
    const request = rpc.request.bind(rpc);
    rpc.request = async (method, params, extra) => {
      const name = method === 'eth_call' && !params[0].gas && Object.keys(TOPUP_SEL).find((k) => params[0].data.startsWith(TOPUP_SEL[k]));
      if (!name) return request(method, params, extra);
      return typeof a[name] === 'function' ? a[name]() : word(a[name]);
    };
    return new RegistryReader(rpc, REG);
  };
  const reader = new Sources([make('https://rpc-a.example', answers), make('https://rpc-b.example', answers2)]);
  const info = await reader.connect();
  let disagreements = 0;
  return { reader, info, settings: { registry: REG, chainId: info.chainId }, onDisagreement: () => { disagreements++; }, disagreements: () => disagreements };
}

const section = (page) => findAll(page, (n) => n.attrs.class === 'topup-preflight')[0];
const useButton = (page) => findAll(page, (n) => n.tag === 'button' && /suggested minimum/i.test(n.text || ''))[0];
const topUp = async (answers, values = {}, answers2, nodeOpts) => {
  const ctx = await topUpContext(answers, answers2, nodeOpts);
  const page = open(ctx, 'topUp', '1');
  type(page, { assets: '1000', signer: CLAIMANT, ...values });
  await submit(page);
  return { page, ctx };
};

test('topUp with a signing address: a blank or zero minimum is a warning, not a refusal, and nothing is filled in', async () => {
  await withFakeDom(async () => {
    for (const minSharesOut of ['', '0']) {
      const { page } = await topUp({}, { minSharesOut });
      assert.match(textOf(section(page)), /Warning: minShares is 0, so any share amount above 0 is accepted; consider 995 /);
      assert.equal(data(page), encodeCall(WRITE_ABI.topUp, [1n, 1000n, 0n]));
      assert.equal(byId(page, 'prep-minSharesOut').value, minSharesOut);
      assert.match(liveText(page), /Top-up preflight: 0 blocker\(s\)/);
    }
    const { page } = await topUp({}, { minSharesOut: '900' });
    assert.doesNotMatch(textOf(section(page)), /minShares is 0/);
  });
});

test('the suggested minimum is filled in only when its button is pressed, and the old transaction goes', async () => {
  await withFakeDom(async () => {
    const { page } = await topUp({});
    const button = useButton(page);
    assert.equal(button.attrs.type, 'button');
    assert.equal(button.text, 'Use the suggested minimum: 995 shares');
    assert.equal(byId(page, 'prep-minSharesOut').value, '');
    fire(button, 'click');
    assert.equal(byId(page, 'prep-minSharesOut').value, '995');
    assert.equal(panel(page), undefined);
    assert.equal(section(page), undefined);
    assert.match(liveText(page), /set to 995.*Press Prepare again/);
    await submit(page);
    assert.equal(data(page), encodeCall(WRITE_ABI.topUp, [1n, 1000n, 995n]));
    assert.equal(useButton(page), undefined, 'no button for a value already typed');
  });
});

test('blockers withhold the transaction until "show anyway", and are announced as text', async () => {
  await withFakeDom(async () => {
    const { page } = await topUp({ balanceOf: 1n });
    assert.match(alerts(page), /Blocker: the sender holds 1 raw asset units/);
    assert.equal(panel(page), undefined);
    assert.match(liveText(page), /1 blocker\(s\)/);
    tick(page, 'prep-anyway');
    assert.ok(panel(page));
  });
});

test('a short allowance is said and points at the existing approve action; no approve is built here', async () => {
  await withFakeDom(async () => {
    const { page } = await topUp({ allowance: 5n });
    const t = textOf(section(page));
    assert.match(t, /Warning: the allowance to the registry is 5, short of 1000/);
    assert.ok(t.includes(`token ${toChecksumAddress(ASSET)}, amount 1000. Then pick the action "approve (vault asset token)" above`), t);
    assert.equal(findAll(page, (n) => n.tag === 'button' && /approve/i.test(n.text || '')).length, 0);
  });
});

test('a failed preflight read says "not checked" and offers no suggestion', async () => {
  await withFakeDom(async () => {
    const down = () => { throw new RpcError('timeout', 'request timed out'); };
    const { page } = await topUp({ previewDeposit: down });
    assert.match(textOf(section(page)), /Not checked: Could not read the vault preview.*request timed out/);
    assert.equal(useButton(page), undefined);
    assert.ok(panel(page));
    assert.match(liveText(page), /Not everything was checked/);
  });
});

test('one failed preflight read leaves what the others said on screen', async () => {
  await withFakeDom(async () => {
    const down = () => { throw new RpcError('timeout', 'request timed out'); };
    const { page } = await topUp({ allowance: 5n, balanceOf: 1n, maxDeposit: down });
    const t = textOf(section(page));
    assert.match(t, /Blocker: the sender holds 1 raw asset units/);
    assert.match(t, /Warning: the allowance to the registry is 5, short of 1000/);
    assert.ok(t.includes(`token ${toChecksumAddress(ASSET)}, amount 1000.`), t);
    assert.match(t, /Not checked: Could not read the vault deposit cap \(maxDeposit\): request timed out\./);
    assert.ok(useButton(page), 'previewDeposit was answered by both endpoints');
    assert.equal(byId(page, 'prep-minSharesOut').value, '');
    assert.equal(panel(page), undefined);
    assert.match(liveText(page), /1 blocker\(s\)/);
  });
});

test('two failed preflight reads are each named; an unread previewDeposit offers no minimum', async () => {
  await withFakeDom(async () => {
    const down = () => { throw new RpcError('timeout', 'request timed out'); };
    const { page } = await topUp({ allowance: down, previewDeposit: down });
    const t = textOf(section(page));
    assert.match(t, /Not checked: Could not read the sender allowance/);
    assert.match(t, /Not checked: Could not read the vault preview \(previewDeposit\)/);
    assert.match(t, /Warning: not checked: the sender allowance to the registry/);
    assert.match(t, /Warning: minShares is 0/);
    assert.equal(useButton(page), undefined);
    assert.match(liveText(page), /Not everything was checked/);
  });
});

test('a failing validateClaim or registry constant does not reach the preflight', async () => {
  await withFakeDom(async () => {
    for (const nodeOpts of [{ validate: 'error' }, { failCalls: ['MIN_COMMIT_DEPOSIT', 'MAX_COMMIT_DEPOSIT', 'SLASH_FEE_BPS'] }]) {
      const { page } = await topUp({ allowance: 5n }, {}, undefined, nodeOpts);
      const t = textOf(section(page));
      assert.doesNotMatch(t, /Not checked|not checked/, JSON.stringify(nodeOpts));
      assert.match(t, /short of 1000/);
      assert.ok(useButton(page));
    }
  });
});

test('the line above the preflight does not say that only the simulation checks allowance and balance', async () => {
  await withFakeDom(async () => {
    for (const signer of [CLAIMANT, '']) {
      const { page } = await topUp({}, { signer });
      assert.doesNotMatch(textOf(page), /only checked by the simulation/);
      assert.match(textOf(page), /the preflight on this page checks them when a signing address is given/);
    }
  });
});

test('endpoints that differ on a preflight read: nothing is prepared and nothing suggested', async () => {
  await withFakeDom(async () => {
    const { page, ctx } = await topUp({}, {}, { previewDeposit: 999n });
    assert.match(alerts(page), /disagree on the vault preview.*Nothing is prepared/);
    assert.equal(useButton(page), undefined);
    assert.equal(panel(page), undefined);
    assert.equal(ctx.disagreements(), 1);
  });
});

test('without a signing address the preflight is said not to have run', async () => {
  await withFakeDom(async () => {
    const { page } = await topUp({}, { signer: '' });
    assert.match(textOf(page), /No top-up preflight: it needs the signing account address\. Your minimum is 0 or blank/);
    assert.equal(section(page), undefined);
    assert.equal(useButton(page), undefined);
  });
});

test('a blocker that only the preflight found is not called an expected revert when the simulation passed', async () => {
  await withFakeDom(async () => {
    const { page } = await topUp({ maxDeposit: 1n });
    assert.match(textOf(page), /Simulation did not revert/);
    assert.equal(panel(page), undefined);
    assert.doesNotMatch(textOf(page), /expected to revert/);
    assert.match(textOf(page), /Show anyway \(the top-up preflight found a blocker\)/);
    assert.match(liveText(page), /No transaction shown: the top-up preflight found a blocker\./);
    tick(page, 'prep-anyway');
    assert.ok(panel(page));
    assert.doesNotMatch(textOf(page), /expected to revert/);
    assert.match(alerts(page), /although the top-up preflight found a blocker/);

    const { page: off } = await topUp({ maxDeposit: 1n }, {}, { maxDeposit: 1n });
    tick(off, 'prep-simulate', false);
    await submit(off);
    assert.doesNotMatch(textOf(off), /expected to revert/);
  });
});

test('a bond that could not be read: the preflight is said not to have run and a zero minimum is still warned about', async () => {
  await withFakeDom(async () => {
    const ctx = await topUpContext();
    ctx.reader.loadBonds = async () => { throw new RpcError('timeout', 'request timed out'); };
    const page = open(ctx, 'topUp', '1');
    type(page, { assets: '1000', signer: CLAIMANT });
    await submit(page);
    assert.match(textOf(page), /No top-up preflight: the bond could not be read\. Your minimum is 0 or blank/);
    assert.equal(useButton(page), undefined);
    type(page, { minSharesOut: '900' });
    await submit(page);
    assert.match(textOf(page), /No top-up preflight: the bond could not be read\./);
    assert.doesNotMatch(textOf(page), /Your minimum is 0/);
  });
});

test('the foot of the page claims nothing false about commit and reveal', async () => {
  await withFakeDom(async () => {
    const t = textOf(open(await context(), 'settle'));
    assert.doesNotMatch(t, /stay with the command line/);
    assert.match(t, /This page does not prepare a commit or a reveal\./);
    assert.match(t, /tools\/popper-cli\.mjs hunter commit/);
    assert.match(t, /tools\/popper-cli\.mjs hunter reveal/);
  });
});
