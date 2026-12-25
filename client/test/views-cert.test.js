// views-cert.test.js - the certificate page (trust inputs, verdicts, stale verdicts) and the small app-shell fixes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';
import { renderCertificate, renderVerdict, certConnection, exportCommand, resetCertDraft } from '../js/views-cert.js';
import { MAX_CERTIFICATE_CHARS, canonicalJson, parseCertificate, verifyCertificate } from '../js/certificate.js';
import { panelSignature, skipToMain } from '../js/status.js';
import { toChecksumAddress } from '../js/address.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/certificate-anvil.json', import.meta.url), 'utf8'));
const TEXT = canonicalJson(fixture.certificate);
const NUMBER = BigInt(fixture.certificate.block.number);
const HASH = fixture.blockHash;
const REG = fixture.registry;
const OTHER_HASH = '0x' + '33'.repeat(32);

const offline = certConnection({ connected: false });
const settings = { rpc: 'https://a.example/k', rpc2: 'https://b.example/k', registry: REG, chainId: 31337n };
const connect = (over = {}) => certConnection({ connected: true, blocked: false, settings, source: 'form', rpcTrusted: [true, true], savedRegistry: null, ...over });
const conn = { ...connect(), chainId: 31337n };
const endpoint = (hash = HASH, chainId = 31337n) => ({ chainId: async () => chainId, blockAt: async () => ({ number: NUMBER, hash, timestamp: 0n }) });

const byId = (node, id) => findAll(node, (n) => n.attrs.id === id)[0];
const button = (node, text) => findAll(node, (n) => n.tag === 'button' && n.text === text)[0];
const out = (page) => textOf(byId(page, 'cert-out'));
const live = (page) => textOf(byId(page, 'cert-live'));
const type = (page, id, value) => {
  byId(page, id).value = value;
  fire(byId(page, id), 'input');
};
const check = (page) => fire(findAll(page, (n) => n.tag === 'form')[0], 'submit');
function fill(page, { text = TEXT, registry = REG, hash = HASH } = {}) {
  type(page, 'cert-paste', text);
  type(page, 'cert-registry', registry);
  type(page, 'cert-hash', hash);
}
const page = (c = offline, opts) => (resetCertDraft(), renderCertificate(c, opts));
const PROVEN = /PROVEN: CHAIN STATE.*1\. Proven chain state/s;
const noFacts = (p) => {
  assert.ok(!/1\. Proven chain state|2\. What the protocol|3\. Standing/.test(out(p)), out(p));
  assert.match(out(p), /not proven true/); // verdict.statement, always
  assert.match(out(p), /What this does not prove/);
};

test('valid: typed registry and hash prove the chain state, and the claim is never called true or certified', async () => {
  await withFakeDom(async () => {
    const p = page();
    fill(p);
    await check(p);
    assert.match(out(p), PROVEN);
    assert.match(out(p), /Block hash: typed or pasted by you/);
    assert.match(out(p), /Not falsified so far|Falsified|Withdrawn/);
    assert.match(out(p), /4\. Factual truth/);
    assert.match(out(p), /chainId: 31337 is declared by the file/);
    assert.ok(!/certified|true claim|verified claim/i.test(out(p)));
    assert.equal(findAll(p, (n) => /chip-ok/.test(n.attrs.class || '')).length, 0);
  });
});

test('nothing is taken from the file: empty, forged registry and wrong hash never show facts or echo the file values', async () => {
  await withFakeDom(async () => {
    const p = page();
    type(p, 'cert-paste', TEXT);
    await check(p);
    assert.match(out(p), /NOT PROVEN.*no trusted block hash/s);
    noFacts(p);
    assert.ok(!out(p).toLowerCase().includes(HASH) && !out(p).toLowerCase().includes(REG));
    assert.equal(byId(p, 'cert-hash').value, '');
    assert.equal(byId(p, 'cert-registry').value, '');

    type(p, 'cert-hash', HASH);
    await check(p);
    assert.match(out(p), /NOT PROVEN.*look-alike/s);
    noFacts(p);
    assert.ok(!out(p).toLowerCase().includes(REG));

    type(p, 'cert-registry', '0x' + '12'.repeat(20)); // the file names another contract than the one the reader expects
    await check(p);
    assert.match(out(p), /INVALID.*different registry address/s);
    noFacts(p);

    fill(p, { hash: OTHER_HASH });
    await check(p);
    assert.match(out(p), /INVALID.*not the trusted block hash/s);
    noFacts(p);
  });
});

test('malformed, oversized and bad option input is refused with one line', async () => {
  await withFakeDom(async () => {
    const p = page();
    for (const [text, want] of [['{', /not valid JSON/], ['', /choose a certificate file/], [TEXT.replace('{', '{"a":"1",'), /./]]) {
      fill(p, { text });
      await check(p);
      assert.match(live(p) + out(p), want);
      assert.ok(!/PROVEN: CHAIN/.test(out(p)));
    }
    fill(p, { registry: '0x12' });
    await check(p);
    assert.match(live(p), /Expected registry address/);
    fill(p, { hash: '0x12' });
    await check(p);
    assert.match(live(p), /Trusted block hash/);
    assert.equal(out(p), '');

    type(p, 'cert-paste', 'x'.repeat(MAX_CERTIFICATE_CHARS + 1));
    assert.match(live(p), /Refused/);
    assert.equal(byId(p, 'cert-paste').value, '');
    let read = false;
    byId(p, 'cert-file').files = [{ size: MAX_CERTIFICATE_CHARS + 1, name: 'big.json', text: async () => ((read = true), TEXT) }];
    await fire(byId(p, 'cert-file'), 'change');
    assert.match(live(p), /Refused/);
    assert.equal(read, false);
  });
});

test('a verdict disappears as soon as any input changes', async () => {
  await withFakeDom(async () => {
    const p = page(conn, { clients: [endpoint(), endpoint()] });
    const changes = [
      () => type(p, 'cert-registry', '0x' + '12'.repeat(20)),
      () => type(p, 'cert-hash', OTHER_HASH),
      () => type(p, 'cert-paste', TEXT + ' '),
      () => fire(button(p, 'Use the connected registry'), 'click'),
      () => fire(button(p, 'Read the hash from both endpoints'), 'click'),
      () => ((byId(p, 'cert-file').files = []), fire(byId(p, 'cert-file'), 'change')),
    ];
    for (const change of changes) {
      fill(p);
      await check(p);
      assert.match(out(p), PROVEN);
      await change();
      assert.equal(out(p), '');
    }
  });
});

test('file input: the chosen file is what gets checked, and a redraw keeps typed values but no verdict', async () => {
  await withFakeDom(async () => {
    const p = page();
    let release;
    byId(p, 'cert-file').files = [{ size: TEXT.length, name: 'bond\u202e10.json', text: () => new Promise((r) => (release = () => r(TEXT))) }];
    fire(byId(p, 'cert-file'), 'change');
    type(p, 'cert-registry', REG);
    type(p, 'cert-hash', HASH);
    const pending = check(p); // pressed before the file is read
    release();
    await pending;
    assert.match(out(p), PROVEN);
    assert.ok(!textOf(p).includes('\u202e'));
    const again = renderCertificate(offline);
    assert.equal(out(again), '');
    assert.equal(byId(again, 'cert-hash').value, HASH);
    await check(again);
    assert.match(out(again), PROVEN);
  });
});

test('endpoints: the hash is filled only when both agree on the expected chain, and the verdict says so', async () => {
  await withFakeDom(async () => {
    const press = async (clients) => {
      const p = page(conn, { clients });
      type(p, 'cert-paste', TEXT);
      await fire(button(p, 'Read the hash from both endpoints'), 'click');
      return p;
    };
    for (const [clients, want] of [
      [[endpoint(), endpoint(OTHER_HASH)], /different hashes/],
      [[endpoint(), endpoint(HASH, 1n)], /on chain 1/],
      [[endpoint(), { chainId: async () => 31337n, blockAt: async () => { throw new Error('no such block'); } }], /no such block/],
    ]) {
      const p = await press(clients);
      assert.match(live(p), want);
      assert.equal(byId(p, 'cert-hash').value, '');
    }
    const p = await press([endpoint(), endpoint()]);
    assert.equal(byId(p, 'cert-hash').value, HASH);
    fire(button(p, 'Use the connected registry'), 'click');
    await check(p);
    assert.match(out(p), PROVEN);
    assert.match(out(p), /read from both configured endpoints \(.*a\.example.*b\.example.*only as good as those two endpoints/s);
    assert.match(out(p), /the one in your connection settings/);
    assert.ok(!out(p).includes('/k'), 'no RPC path on screen');
  });
});

test('standing: a pending challenge is never worded as unchallenged', async () => {
  await withFakeDom(async () => {
    const verdict = verifyCertificate(parseCertificate(TEXT), { expectedRegistry: REG, trustedBlockHash: HASH });
    const standing = (state, challengePending) => textOf(renderVerdict(
      { ...verdict, protocolState: { ...verdict.protocolState, state, challengePending } },
      { registryFrom: 'typed', hashFrom: 'typed', hosts: [], registry: REG, hash: HASH },
    )).split('3. Standing of the claim')[1].split('4. Factual truth')[0];
    for (const state of ['ACTIVE', 'UNBONDING']) {
      assert.match(standing(state, true), /Under challenge: a commit was pending.*no counterexample so far/s);
      assert.ok(!/unchallenged|not falsified/i.test(standing(state, true)));
      assert.match(standing(state, false), /Not falsified so far/);
    }
  });
});

test('a closed bond: the page says that its principal is history and that nothing is at stake, in the words of popper-cert', async () => {
  await withFakeDom(async () => {
    const verdict = verifyCertificate(parseCertificate(TEXT), { expectedRegistry: REG, trustedBlockHash: HASH });
    const shown = (state) => textOf(renderVerdict(
      { ...verdict, protocolState: { ...verdict.protocolState, state, challengePending: false } },
      { registryFrom: 'typed', hashFrom: 'typed', hosts: [], registry: REG, hash: HASH },
    ));
    for (const state of ['FALSIFIED', 'WITHDRAWN']) {
      assert.match(shown(state), /principalAssets \d+, staked until the bond closed; nothing is at stake any more/, state);
      assert.match(shown(state).split('3. Standing of the claim')[1], /Nothing is at stake on the claim any more/, state);
    }
    for (const state of ['ACTIVE', 'UNBONDING']) assert.doesNotMatch(shown(state), /at stake/, state);
  });
});

const delayed = () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const client = { chainId: async () => 31337n, blockAt: async () => (await gate, { number: NUMBER, hash: HASH, timestamp: 0n }) };
  return { clients: [client, client], release };
};

test('a pending hash read survives registry input and Check, and drops any verdict made before it arrived', async () => {
  await withFakeDom(async () => {
    for (const act of [
      (p) => fire(button(p, 'Use the connected registry'), 'click'),
      (p) => type(p, 'cert-registry', REG),
      (p) => check(p),
    ]) {
      const { clients, release } = delayed();
      const p = page(conn, { clients });
      type(p, 'cert-paste', TEXT);
      const pending = fire(button(p, 'Read the hash from both endpoints'), 'click');
      await new Promise(setImmediate); // the request is in flight
      await act(p);
      release();
      await pending;
      assert.equal(byId(p, 'cert-hash').value, HASH);
      assert.match(live(p), /Both endpoints agree/);
      assert.equal(out(p), '');
    }
  });
});

test('a late endpoint answer is dropped after the hash or the certificate changes', async () => {
  await withFakeDom(async () => {
    for (const [id, value] of [['cert-hash', OTHER_HASH], ['cert-paste', TEXT + ' ']]) {
      const { clients, release } = delayed();
      const p = page(conn, { clients });
      type(p, 'cert-paste', TEXT);
      const pending = fire(button(p, 'Read the hash from both endpoints'), 'click');
      await new Promise(setImmediate); // the request is in flight
      type(p, id, value);
      release();
      await pending;
      assert.equal(byId(p, 'cert-hash').value, id === 'cert-hash' ? OTHER_HASH : '');
      assert.equal(live(p), '');
    }
  });
});

test('an endpoint that returns another block number is refused', async () => {
  await withFakeDom(async () => {
    const other = { chainId: async () => 31337n, blockAt: async () => ({ number: NUMBER + 1n, hash: HASH, timestamp: 0n }) };
    const p = page(conn, { clients: [other, other] });
    type(p, 'cert-paste', TEXT);
    await fire(button(p, 'Read the hash from both endpoints'), 'click');
    assert.match(live(p), /did not return that block/);
    assert.equal(byId(p, 'cert-hash').value, '');
  });
});

test('two file reads finishing out of order: only the last chosen file is used', async () => {
  await withFakeDom(async () => {
    const p = page();
    const releases = [];
    const choose = (name, text) => {
      byId(p, 'cert-file').files = [{ size: text.length, name, text: () => new Promise((r) => releases.push(() => r(text))) }];
      return fire(byId(p, 'cert-file'), 'change');
    };
    const first = choose('old.json', '{');
    const second = choose('new.json', TEXT);
    releases[1]();
    await second;
    releases[0]();
    await first;
    type(p, 'cert-registry', REG);
    type(p, 'cert-hash', HASH);
    await check(p);
    assert.match(out(p), PROVEN);
    assert.match(textOf(p), /Using the file new\.json/);
  });
});

test('editing a value that a button filled in relabels it as typed', async () => {
  await withFakeDom(async () => {
    const p = page(conn, { clients: [endpoint(), endpoint()] });
    type(p, 'cert-paste', TEXT);
    await fire(button(p, 'Read the hash from both endpoints'), 'click');
    fire(button(p, 'Use the connected registry'), 'click');
    type(p, 'cert-hash', HASH);
    type(p, 'cert-registry', REG);
    await check(p);
    assert.match(out(p), /Block hash: typed or pasted by you/);
    assert.match(out(p), /Registry address: typed or pasted by you/);
  });
});

test('the connected registry is only accepted for a certificate of the connected chain', async () => {
  await withFakeDom(async () => {
    const p = page({ ...conn, chainId: 1n });
    type(p, 'cert-paste', TEXT);
    type(p, 'cert-hash', HASH);
    fire(button(p, 'Use the connected registry'), 'click');
    await check(p);
    assert.match(out(p), /INVALID.*declares chain id 31337, expected 1/s);
    noFacts(p);
    type(p, 'cert-registry', REG); // typed by the reader: the connection has no say
    await check(p);
    assert.match(out(p), PROVEN);
  });
});

test('what a connection may vouch for: link settings, single or same-host and blocked connections offer nothing', () => {
  assert.ok(connect().endpoints && connect().registry);
  const link = connect({ source: 'url', rpcTrusted: [false, false] });
  assert.equal(link.endpoints, null);
  assert.equal(link.registry, null);
  assert.ok(connect({ source: 'url', rpcTrusted: [true, true], savedRegistry: toChecksumAddress(REG) }).registry);
  assert.equal(connect({ rpcTrusted: [true, false] }).endpoints, null);
  assert.equal(connect({ settings: { ...settings, rpc2: null }, rpcTrusted: [true] }).endpoints, null);
  assert.equal(connect({ settings: { ...settings, rpc2: 'https://a.example/other' } }).endpoints, null);
  for (const c of [offline, connect({ blocked: true })]) assert.ok(!c.endpoints && !c.registry && c.endpointsWhy);
});

test('export command: read-only, placeholders for URLs, only validated values interpolated', async () => {
  await withFakeDom(async () => {
    assert.equal(exportCommand(3n, REG, 31337n), `node tools/popper-cert.mjs export 3 --registry ${toChecksumAddress(REG)} --rpc <rpc-url> --rpc2 <second-rpc-url> --chain 31337 --out bond-3.json`);
    const p = page(conn);
    type(p, 'cert-bond', '1; rm -rf /');
    const pre = findAll(p, (n) => n.tag === 'pre')[0];
    assert.match(pre.text, /export <bondId> /);
    assert.ok(!pre.text.includes('rm -rf') && !pre.text.includes('a.example'));
  });
});

test('shell: skip link keeps the route, navigation leaves an unchanged status alone, compact search control does not stretch', () => {
  let prevented = false;
  let focused = false;
  skipToMain({ preventDefault: () => (prevented = true) }, { focus: () => (focused = true) });
  assert.ok(prevented && focused);
  const verdict = { level: 'amber', age: { level: 'ok', text: '1 s' }, reasons: [{ level: 'amber', code: 'A', text: 'x' }] };
  const agreement = { level: 'ok', code: 'AGREE' };
  assert.equal(panelSignature(verdict, agreement), panelSignature({ ...verdict, age: { level: 'ok', text: '9 s' } }, { ...agreement }));
  assert.notEqual(panelSignature(verdict, agreement), panelSignature(verdict, { level: 'amber', code: 'PARTIAL_CHECK' }));
  const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(app, /a\.skip'\)\.addEventListener\('click', \(e\) => skipToMain/);
  assert.match(app, /if \(panelChanged\(verdict\)\) renderStatus\(\);\s*else patchAge\(verdict\);\s*\}\s*if \(parseRoute\(\)/, 'navigation redraws only a changed panel');
  const css = readFileSync(new URL('../css/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.list-ctrl, \.list-ctrl-grow \{ flex: none;/);
  assert.match(css, /button:disabled, button:disabled:hover \{[^}]*var\(--muted\)[^}]*not-allowed/);
});
