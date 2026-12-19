// badge-embed.test.js - SPEC §7 copyable verification badge embed snippet (views.js buildBadgeEmbed + renderDetail).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildBadgeEmbed, renderDetail, decorate } from '../js/views.js';
import { toChecksumAddress } from '../js/address.js';
import { parseTiers } from '../js/tiers.js';
import { RegistryReader } from '../js/registry.js';
import { STATE } from '../js/metrics.js';
import { fakeNode, strWord, word, REG } from './helpers/fake-node.js';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';

const REG_LOWER = REG.toLowerCase();
const REG_CHECK = toChecksumAddress(REG);
const SECRET_RPC1 = 'https://eth-mainnet.g.alchemy.com/v2/SUPER_SECRET_KEY_12345';
const SECRET_RPC2 = 'https://rpc.private.invalid/?apiKey=SECOND_SECRET_TOKEN';

const TIERS = parseTiers({ version: 1, registries: [], verifiers: [], vaults: [] });

async function loadedBondView(bondId = 7n) {
  const r = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD') }), REG);
  await r.connect();
  const [v] = await r.loadBonds([bondId]);
  return v;
}

function makeCtx(overrides = {}) {
  return {
    reader: null,
    info: { chainId: 31337n, commitMaturity: 600n, revealWindow: 86400n },
    settings: {
      chainId: 31337n,
      registry: REG_LOWER,
      rpc: SECRET_RPC1,
      rpc2: SECRET_RPC2,
    },
    tiers: TIERS,
    regAssess: { known: true, flags: [] },
    ...overrides,
  };
}

async function withClipboard(clipboard, fn) {
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origNav = globalThis.navigator;
  const fakeNav = clipboard === undefined ? {} : { clipboard };
  Object.defineProperty(globalThis, 'navigator', { value: fakeNav, configurable: true, writable: true });
  try {
    return await fn();
  } finally {
    if (desc) Object.defineProperty(globalThis, 'navigator', desc);
    else if (origNav === undefined) delete globalThis.navigator;
  }
}

test('buildBadgeEmbed returns exact relative path, iframe, and markdown link with checksummed registry and placeholder RPCs', () => {
  const out = buildBadgeEmbed({ registry: REG_LOWER, chainId: 31337n, bondId: 42n });
  const expectedPath =
    'badge.html?registry=' + REG_CHECK
    + '&chain=31337'
    + '&bond=42'
    + '&rpc=https%3A%2F%2Frpc.example.org'
    + '&rpc2=https%3A%2F%2Frpc.example.net';
  const expectedExplorerPath =
    'index.html?registry=' + REG_CHECK
    + '&chain=31337'
    + '&rpc=https%3A%2F%2Frpc.example.org'
    + '&rpc2=https%3A%2F%2Frpc.example.net'
    + '#/bond/42';
  const expectedIframe =
    `<iframe src="<your-static-mirror>/${expectedPath}" title="Popper bond #42 badge" width="640" height="96" loading="lazy" referrerpolicy="no-referrer" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"></iframe>`;
  const expectedMarkdown =
    `[Verify Popper bond #42](<your-static-mirror>/${expectedPath}) · [View in explorer](<your-static-mirror>/${expectedExplorerPath})`;

  assert.equal(out.path, expectedPath);
  assert.equal(out.iframe, expectedIframe);
  assert.equal(out.markdown, expectedMarkdown);
  assert.ok(!out.markdown.includes('!['), 'markdown uses honest links instead of broken <img> for HTML badge');
});

test('buildBadgeEmbed accepts decimal string and positive safe integer ids, and rejects invalid inputs', () => {
  const fromStr = buildBadgeEmbed({ registry: REG_CHECK, chainId: '1', bondId: '3' });
  const fromNum = buildBadgeEmbed({ registry: REG_CHECK, chainId: 1, bondId: 3 });
  assert.deepEqual(fromStr, fromNum);

  // Bad mixed-case EIP-55 checksum must throw TypeError instead of silently re-checksumming
  const flipped = REG_CHECK.slice(0, 2) + (REG_CHECK[2] === REG_CHECK[2].toUpperCase() ? REG_CHECK[2].toLowerCase() : REG_CHECK[2].toUpperCase()) + REG_CHECK.slice(3);
  assert.notEqual(flipped, REG_CHECK);
  assert.throws(() => buildBadgeEmbed({ registry: flipped, chainId: 1n, bondId: 1n }), TypeError);

  // Boundary checks on bigint caps: chainId < 2^64, bondId <= 77 digits
  assert.doesNotThrow(() => buildBadgeEmbed({ registry: REG_CHECK, chainId: (1n << 64n) - 1n, bondId: 10n ** 77n - 1n }));
  assert.throws(() => buildBadgeEmbed({ registry: REG_CHECK, chainId: 1n << 64n, bondId: 1n }), RangeError);
  assert.throws(() => buildBadgeEmbed({ registry: REG_CHECK, chainId: 1n, bondId: 10n ** 77n }), RangeError);

  for (const bad of ['', 'not-an-address', '0x1234', null, undefined, 42]) {
    assert.throws(() => buildBadgeEmbed({ registry: bad, chainId: 1n, bondId: 1n }), TypeError);
  }
  for (const bad of [0, 0n, -1n, '0', 'abc', null, undefined, 1.5]) {
    assert.throws(() => buildBadgeEmbed({ registry: REG_CHECK, chainId: bad, bondId: 1n }), RangeError);
    assert.throws(() => buildBadgeEmbed({ registry: REG_CHECK, chainId: 1n, bondId: bad }), RangeError);
  }
});

test('renderDetail includes collapsed <details class="badge-embed"> before hunt panel and never leaks active RPC URLs or API keys', async () => {
  await withFakeDom(async () => {
    const v = await loadedBondView(7n);
    const ctx = makeCtx();
    decorate(ctx, [v]);
    const root = renderDetail(ctx, v);

    const embedIdx = root.children.findIndex((c) => c.tag === 'details' && c.attrs.class === 'badge-embed');
    const huntIdx = root.children.findIndex((c) => c.tag === 'section' && c.attrs.class === 'hunt');
    assert.ok(embedIdx >= 0, 'details.badge-embed is rendered');
    assert.ok(huntIdx > embedIdx, 'details.badge-embed appears right before renderHunt');

    const details = root.children[embedIdx];
    assert.equal(details.getAttribute('open'), null, 'collapsed by default');
    const summary = findAll(details, (n) => n.tag === 'summary')[0];
    assert.equal(summary.text, 'Embed verification badge');

    const fullText = textOf(root);
    assert.ok(!fullText.includes(SECRET_RPC1), 'secret RPC 1 never leaked');
    assert.ok(!fullText.includes(SECRET_RPC2), 'secret RPC 2 never leaked');
    assert.ok(!fullText.includes('SUPER_SECRET_KEY_12345'), 'API key 1 never leaked');
    assert.ok(!fullText.includes('SECOND_SECRET_TOKEN'), 'API key 2 never leaked');
    assert.ok(!fullText.includes('alchemy.com'), 'active RPC host never leaked');

    const expected = buildBadgeEmbed({ registry: REG_LOWER, chainId: 31337n, bondId: 7n });
    const pres = findAll(details, (n) => n.tag === 'pre').map((n) => n.text);
    assert.deepEqual(pres, [expected.path, expected.iframe, expected.markdown]);
    assert.match(textOf(details), /<your-static-mirror>/);
    assert.match(textOf(details), /https:\/\/rpc\.example\.org/);
    assert.match(textOf(details), /https:\/\/rpc\.example\.net/);
    assert.match(textOf(details), /GitHub Pages, IPFS, or Tor \.onion/);
  });
});

test('renderDetail omits badge embed for missing (NONE) or errored bonds', async () => {
  await withFakeDom(async () => {
    const ctx = makeCtx();
    const errRoot = renderDetail(ctx, { id: 1n, bond: null, errors: ['boom'] });
    assert.equal(findAll(errRoot, (n) => n.tag === 'details' && n.attrs.class === 'badge-embed').length, 0);

    const noneRoot = renderDetail(ctx, { id: 2n, bond: { state: STATE.NONE }, errors: [] });
    assert.equal(findAll(noneRoot, (n) => n.tag === 'details' && n.attrs.class === 'badge-embed').length, 0);
  });
});

test('renderDetail handles invalid badge embed params gracefully without rendering broken snippets', async () => {
  await withFakeDom(async () => {
    const v = await loadedBondView(1n);
    const ctx = makeCtx({ info: { chainId: 0n, commitMaturity: 600n, revealWindow: 86400n } });
    decorate(ctx, [v]);
    const root = renderDetail(ctx, v);
    const details = findAll(root, (n) => n.tag === 'details' && n.attrs.class === 'badge-embed')[0];
    assert.ok(details, 'details still rendered');
    assert.equal(details.getAttribute('open'), null, 'remains collapsed');
    assert.equal(findAll(details, (n) => n.tag === 'pre').length, 0, 'no broken snippet rendered');
    assert.match(textOf(details), /unavailable/i);
  });
});

test('copy buttons copy snippets via clipboard API and degrade gracefully when unavailable or rejected', async () => {
  await withFakeDom(async () => {
    const v = await loadedBondView(7n);
    const ctx = makeCtx();
    decorate(ctx, [v]);
    const root = renderDetail(ctx, v);
    const details = findAll(root, (n) => n.tag === 'details' && n.attrs.class === 'badge-embed')[0];
    const buttons = findAll(details, (n) => n.tag === 'button');
    const statuses = findAll(details, (n) => n.attrs.class && n.attrs.class.includes('badge-copy-status'));
    const expected = buildBadgeEmbed({ registry: REG_LOWER, chainId: 31337n, bondId: 7n });
    assert.equal(buttons.length, 3);
    assert.equal(statuses.length, 3);

    const copied = [];
    await withClipboard({ writeText: async (t) => { copied.push(t); } }, async () => {
      await fire(buttons[0], 'click');
      await fire(buttons[1], 'click');
      await fire(buttons[2], 'click');
    });
    assert.deepEqual(copied, [expected.path, expected.iframe, expected.markdown]);
    assert.deepEqual(statuses.map((s) => s.text), ['Copied.', 'Copied.', 'Copied.']);

    await withClipboard(undefined, async () => {
      await fire(buttons[0], 'click');
    });
    assert.match(statuses[0].text, /Clipboard unavailable/);

    await withClipboard({ writeText: async () => { throw new Error('denied'); } }, async () => {
      await fire(buttons[1], 'click');
    });
    assert.match(statuses[1].text, /Copy failed/);
  });
});
