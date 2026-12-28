// views-export.test.js - the certificate export page: nothing is read before the button, the block it asks for, what is shown before
// the download, the file itself, single and same-host sources, refusals that offer nothing, stale answers, and the query. The endpoints
// are real RegistryReaders and Sources over a scripted transport and the trie of helpers/fake-chain.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderExport, stopExport, route } from '../js/views-export.js';
import { EXPORT_ERRORS } from '../js/cert-export.js';
import { CLAIM_STATEMENT, STATUS, certificateId, parseCertificate, survivalAt, verifyCertificate } from '../js/certificate.js';
import { RpcClient } from '../js/rpc.js';
import { RegistryReader } from '../js/registry.js';
import { Sources } from '../js/sources.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { encode, selector } from '../js/abi.js';
import { bytesToHex } from '../js/bytes.js';
import { REGISTRY, makeBond, makeChain } from './helpers/fake-chain.js';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';

const chain = makeChain();
const older = makeChain({ number: 90n, timestamp: 1_900n });
const fn = (name) => REGISTRY_ABI.find((i) => i.type === 'function' && i.name === name);
const word = (v) => bytesToHex(encode([{ type: 'uint256' }], [v]));

/** A client over a scripted node that has blocks 90 and 100. `opts` is read on every request, so a test can change its mind. */
function client(url, opts, log) {
  const answer = async (method, params) => {
    if (opts[method]) return opts[method](params);
    if (method === 'eth_chainId') return '0x7a69';
    const tag = method === 'eth_getBlockByNumber' ? params[0] : params.at(-1);
    const at = tag === 'latest' ? chain : [chain, older].find((c) => c.block.number === tag);
    if (method === 'eth_getBlockByNumber') return at?.block ?? null;
    if (method === 'eth_getProof') return at.getProof(params[0], params[1]);
    if (method === 'eth_getCode') return '0x6001';
    const { to, data } = params[0];
    if (to !== REGISTRY) return '0x';
    if (data.startsWith(selector(fn('getBond')))) return bytesToHex(encode(fn('getBond').outputs, [at.bonds[1]]));
    if (data.startsWith(selector(fn('survivalCapitalSeconds')))) return word(survivalAt(at.bonds[1], BigInt(at.block.timestamp)));
    if (data.startsWith(selector(fn('slashableAssets')))) return word(1n) + word(9n).slice(2);
    return word(data.startsWith(selector(fn('isChallenged'))) ? 0n : 1n);
  };
  return new RpcClient(url, {
    fetch: async (_u, init) => {
      const body = JSON.parse(init.body);
      const one = async ({ id, method, params }) => {
        log.push([method, params]);
        try {
          return { jsonrpc: '2.0', id, result: await answer(method, params) };
        } catch (e) {
          return { jsonrpc: '2.0', id, error: { code: -32601, message: e.message } };
        }
      };
      return new Response(JSON.stringify(Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body)));
    },
  });
}

/** The ctx of app.js for one or two endpoints, plus what each was asked after connecting. */
async function connect(nodes = [{}, {}], urls = ['https://rpc-a.example/KEY', 'https://rpc-b.example/KEY']) {
  const logs = nodes.map(() => []);
  const reader = new Sources(nodes.map((opts, i) => new RegistryReader(client(urls[i], opts, logs[i]), REGISTRY)));
  const info = await reader.connect();
  for (const log of logs) log.length = 0;
  const settings = { rpc: urls[0], rpc2: nodes[1] ? urls[1] : '', registry: REGISTRY, chainId: 31337n };
  return { ctx: { reader, info, settings, regAssess: { flags: [] }, onDisagreement() {} }, logs };
}
const byId = (page, id) => findAll(page, (n) => n.attrs.id === id)[0];
const saveButton = (page) => findAll(page, (n) => n.tag === 'button' && n.text === 'Download certificate')[0];
function type(page, id, value) {
  byId(page, id).value = value;
  fire(byId(page, id), 'input');
}
const submit = (page) => fire(findAll(page, (n) => n.tag === 'form')[0], 'submit');
async function exported(ctx, { bond = '1', block = '' } = {}) {
  const page = renderExport(ctx);
  type(page, 'export-bond', bond);
  type(page, 'export-block', block);
  await submit(page);
  return page;
}
/** Nothing to download and nothing stated: a refusal shows its text and that is all. */
function offersNothing(page, text, why) {
  assert.equal(saveButton(page), undefined, why);
  assert.equal(byId(page, 'export-out').children.length, 0, why);
  assert.equal(byId(page, 'export-live').textContent, '', why);
  assert.equal(byId(page, 'export-error').attrs.role, 'alert');
  if (text instanceof RegExp) assert.match(textOf(byId(page, 'export-error')), text, why);
  else assert.equal(textOf(byId(page, 'export-error')), text, why);
}
/** Press the button; returns [file name, contents]. */
async function download(page) {
  const saved = { create: URL.createObjectURL, revoke: URL.revokeObjectURL, make: document.createElement };
  let blob;
  let link;
  URL.createObjectURL = (b) => { blob = b; return 'blob:test'; };
  URL.revokeObjectURL = () => {};
  document.createElement = (tag) => (link = saved.make(tag));
  try {
    fire(saveButton(page), 'click');
  } finally {
    Object.assign(URL, { createObjectURL: saved.create, revokeObjectURL: saved.revoke });
    document.createElement = saved.make;
  }
  return [link.attrs.download, await blob.text()];
}

test('route object, title, labels, and nothing is read until the button is pressed', async () => {
  assert.deepEqual([route.path, route.name, route.title, route.navLabel, route.stop], ['/export', 'export', 'Export a certificate', 'Export', stopExport]);
  await withFakeDom(async () => {
    const { ctx, logs } = await connect();
    const page = route.render(ctx, { query: new URLSearchParams('bond=1&block=90') });
    const h2 = page.children[0];
    assert.deepEqual([h2.tag, h2.attrs.id, h2.attrs.tabindex], ['h2', 'view-title', '-1']);
    assert.deepEqual([byId(page, 'export-bond').value, byId(page, 'export-block').value], ['1', '90']);
    for (const id of ['export-bond', 'export-block']) {
      assert.equal(findAll(page, (n) => n.tag === 'label' && n.attrs.for === id).length, 1, id);
      assert.ok(byId(page, byId(page, id).attrs['aria-describedby']), id);
    }
    assert.deepEqual([byId(page, 'export-live').attrs.role, byId(page, 'export-live').attrs['aria-live']], ['status', 'polite']);
    assert.match(textOf(page), /Empty means block 100/);
    assert.match(textOf(page), /In no audit wave: needs an owner decision before real use/);
    assert.equal(saveButton(page), undefined);
    assert.deepEqual(logs, [[], []]);
  });
});

test('a query that is not a bond id or a block number fills nothing in', async () => {
  await withFakeDom(async () => {
    const { ctx } = await connect();
    for (const q of ['bond=0&block=-1', 'bond=1e3&block=0x64', 'bond=<b>&block=latest', 'bond=' + '9'.repeat(90) + '&block=' + '9'.repeat(30), 'bond=%201&block=01', '']) {
      const page = renderExport(ctx, { query: new URLSearchParams(q) });
      assert.deepEqual([byId(page, 'export-bond').value, byId(page, 'export-block').value], ['', ''], q);
    }
    assert.equal(byId(renderExport(ctx), 'export-bond').value, '');
  });
});

test('the pinned block by default: what the file will state is on screen before the download, and the file holds up', async () => {
  await withFakeDom(async () => {
    const { ctx, logs } = await connect();
    const page = await exported(ctx);
    const out = textOf(byId(page, 'export-out'));
    for (const part of ['31337', '0xa1a1A1A1', '#1, ACTIVE', '100', chain.block.hash, 'both RPC endpoints gave this block hash']) assert.ok(out.toLowerCase().includes(part.toLowerCase()), part);
    assert.equal(byId(page, 'export-claim').text, CLAIM_STATEMENT);
    assert.match(out, /evidence of chain state at that one block/);
    assert.match(out, /recent block can still be reorganised/);
    assert.match(out, /needs the block hash and the registry address from a source they trust/);
    assert.doesNotMatch(out, /not cross-checked/i);
    assert.match(byId(page, 'export-live').textContent, /Certificate ready/);
    assert.equal(byId(page, 'export-error').children.length, 0);
    // no element looks like a success: a certificate is information
    assert.equal(findAll(page, (n) => /(^|[\s-])(ok|green|success)($|[\s-])/.test(n.attrs.class || '')).length, 0);
    assert.ok(!logs[1].some(([m]) => m === 'eth_getProof'));

    const [name, text] = await download(page);
    assert.equal(name, 'bond-1.json');
    const cert = parseCertificate(text); // refuses unsorted members, so the order survived the download helper
    assert.ok(out.includes(certificateId(cert)));
    assert.equal(verifyCertificate(cert, { trustedBlockHash: chain.block.hash, expectedRegistry: REGISTRY, expectedChainId: 31337n }).status, STATUS.PROVEN);
    assert.doesNotMatch(text, /example|KEY/);
    assert.match(byId(page, 'export-live').textContent, /bond-1\.json/);
  });
});

test('a typed block is read instead of the pinned one', async () => {
  await withFakeDom(async () => {
    const { ctx, logs } = await connect();
    const page = await exported(ctx, { bond: ' 1 ', block: ' 90 ' });
    assert.match(textOf(byId(page, 'export-out')), new RegExp(older.block.hash));
    for (const [method, params] of logs[0]) if (['eth_call', 'eth_getProof'].includes(method)) assert.equal(params.at(-1), '0x5a');
  });
});

test('one endpoint, and two on one host, are both said to be not cross-checked', async () => {
  await withFakeDom(async () => {
    const single = await exported((await connect([{}])).ctx);
    assert.match(textOf(single), /NOT cross-checked: one source/);
    assert.match(textOf(single), /One RPC endpoint only/);
    const { ctx, logs } = await connect([{}, {}], ['https://rpc.example/a', 'https://rpc.example/b']);
    const same = await exported(ctx);
    assert.match(textOf(same), /NOT cross-checked: one source/);
    assert.match(textOf(same), /same host/);
    assert.deepEqual(logs[1], []);
    assert.ok(saveButton(single) && saveButton(same));
  });
});

test('typed nonsense is refused before anything is asked, and is not repeated', async () => {
  await withFakeDom(async () => {
    const { ctx, logs } = await connect();
    for (const bond of ['', '0', '-1', '1.5', '0x1', 'secret']) offersNothing(await exported(ctx, { bond }), 'Bond id: a whole number from 1.', bond);
    for (const block of ['latest', '-1', '0x64', '1e2', '9'.repeat(19)]) offersNothing(await exported(ctx, { block }), 'Block number: digits only, or leave it empty.', block);
    offersNothing(await exported(ctx, { bond: '9'.repeat(78) }), 'Bond id: a whole number from 1.');
    assert.deepEqual(logs, [[], []]);
  });
});

test('an endpoint without proofs, a missing block, a moved block and a disagreement offer nothing, and say where to go', async () => {
  await withFakeDom(async () => {
    const noProofs = { eth_getProof: () => { throw new Error('no such method at https://rpc-a.example/KEY'); } };
    offersNothing(await exported((await connect([noProofs])).ctx), EXPORT_ERRORS.NO_PROOFS);
    offersNothing(await exported((await connect()).ctx, { block: '101' }), EXPORT_ERRORS.BLOCK_MISSING);

    const moved = makeChain({ timestamp: 2_001n }).block;
    const [a, b] = [{}, {}];
    const { ctx } = await connect([a, b]);
    a.eth_getBlockByNumber = b.eth_getBlockByNumber = () => moved;
    offersNothing(await exported(ctx), EXPORT_ERRORS.BLOCK_CHANGED);
    delete a.eth_getBlockByNumber;
    offersNothing(await exported(ctx), EXPORT_ERRORS.BLOCK_DISAGREE);
    assert.match(EXPORT_ERRORS.BLOCK_DISAGREE, /node tools\/popper-cert\.mjs export/);
  });
});

test('a red session, or no registry at the address, reads nothing', async () => {
  await withFakeDom(async () => {
    const { ctx, logs } = await connect();
    offersNothing(await exported({ ...ctx, info: { ...ctx.info, registryCode: { size: 0 } } }), /There is no PopperRegistry at the address/);
    ctx.reader.agreement = { level: 'red', text: 'They disagree.' };
    offersNothing(await exported(ctx), /They disagree\. Nothing is read/);
    assert.deepEqual(logs, [[], []]);
  });
});

test('an unknown registry is announced, and a failure after a success leaves no old certificate', async () => {
  await withFakeDom(async () => {
    const a = {};
    const { ctx } = await connect([a]);
    ctx.regAssess = { flags: [{ code: 'UNKNOWN_REGISTRY', level: 'red', text: 'x' }] };
    const page = await exported(ctx);
    assert.match(textOf(page), /not one this client pins/);
    assert.ok(saveButton(page));
    a.eth_getProof = () => null;
    await submit(page);
    offersNothing(page, EXPORT_ERRORS.NO_PROOFS);
  });
});

test('editing a field or leaving the page drops the certificate, and an answer still on its way', async () => {
  await withFakeDom(async () => {
    for (const leave of [(page) => type(page, 'export-block', '90'), (page) => type(page, 'export-bond', '2'), () => route.stop()]) {
      const a = {};
      const { ctx } = await connect([a]);
      const page = await exported(ctx);
      assert.ok(saveButton(page));
      leave(page);
      assert.equal(byId(page, 'export-out').children.length, 0);

      let release;
      const reached = new Promise((asked) => {
        a.eth_getBlockByNumber = () => new Promise((answer) => { release = () => answer(chain.block); asked(); });
      });
      type(page, 'export-bond', '1');
      type(page, 'export-block', '');
      const pending = submit(page);
      assert.match(byId(page, 'export-live').textContent, /Reading/);
      await reached;
      leave(page);
      release();
      await pending;
      assert.equal(byId(page, 'export-out').children.length, 0);
      assert.equal(byId(page, 'export-error').children.length, 0, 'a stopped read is no error');
      assert.equal(byId(page, 'export-live').textContent, '');
    }
  });
});

test('a browser that cannot save says so, and the wording comes from its owner', async () => {
  await withFakeDom(async () => {
    const page = await exported((await connect([{}])).ctx);
    const saved = URL.createObjectURL;
    URL.createObjectURL = () => { throw new Error('blocked'); };
    try {
      fire(saveButton(page), 'click');
    } finally {
      URL.createObjectURL = saved;
    }
    assert.equal(byId(page, 'export-live').textContent, 'The file could not be saved.');
  });
  const source = readFileSync(new URL('../js/views-export.js', import.meta.url), 'utf8');
  assert.ok(!source.includes('not falsified so far'), 'CLAIM_STATEMENT is imported, not copied');
  assert.doesNotMatch(source, /\.request\s*\(|localStorage|sessionStorage|history\./);
});
