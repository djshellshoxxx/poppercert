// claims.test.js - claimParams decoding for the four Phase-1 verifiers (finding 5), including every malformed shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { toChecksumAddress } from '../js/address.js';
import { decodeClaim, OP_SYMBOLS, claimCaveat, foreignRegistryWarning, MAX_INVARIANT_CALLDATA } from '../js/claims.js';
import { encode } from '../js/abi.js';
import { bytesToHex, utf8ToBytes } from '../js/bytes.js';
import { keccak256Hex } from '../js/keccak.js';

const H = '0x' + 'cd'.repeat(32);
const KEY = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const T = (type) => ({ type });
const enc = (types, vals) => bytesToHex(encode(types.map(T), vals));
const rows = (r) => Object.fromEntries(r.rows);

test('canary: exactly one bytes32', () => {
  const r = decodeClaim('canary', H);
  assert.equal(r.ok, true);
  assert.deepEqual(r.rows, [['Canary hash', H]]);
  for (const bad of ['0x', '0x' + 'cd'.repeat(31), '0x' + 'cd'.repeat(33), 'zz', null, undefined, '0x1']) {
    const x = decodeClaim('canary', bad);
    assert.equal(x.ok, false, String(bad));
    assert.equal(typeof x.error, 'string');
  }
});

test('keyCompromise and signedRelease: address + bytes32 (checksummed output), exactly 64 bytes', () => {
  const cp = enc(['address', 'bytes32'], [KEY.toLowerCase(), H]);
  const k = decodeClaim('keyCompromise', cp);
  assert.deepEqual(rows(k), { Key: KEY, Tag: H });
  const s = decodeClaim('signedRelease', cp);
  assert.deepEqual(rows(s), { 'Release key': KEY, 'Manifest root': H });
  for (const kind of ['keyCompromise', 'signedRelease']) {
    assert.equal(decodeClaim(kind, '0x').ok, false);
    assert.equal(decodeClaim(kind, cp + '00').ok, false);
    assert.equal(decodeClaim(kind, cp.slice(0, -2)).ok, false);
    assert.match(decodeClaim(kind, '0x' + '00'.repeat(63)).error, /exactly 64 bytes/);
  }
});

test('onChainInvariant: decodes target, codehash, selector, op, bound and rejects non-canonical / out-of-range claims', () => {
  const callData = '0x01e1d114' + '00'.repeat(0);
  const types = ['address', 'bytes32', 'bytes', 'uint8', 'uint256'];
  const cp = enc(types, [KEY.toLowerCase(), H, callData, 3n, 1_000_000n * 10n ** 6n]);
  const r = decodeClaim('onChainInvariant', cp);
  assert.equal(r.ok, true);
  const m = rows(r);
  assert.equal(m.Target, KEY);
  assert.equal(m['Target codehash'], H);
  assert.equal(m.Selector, '0x01e1d114');
  assert.equal(m['Call data'], callData);
  assert.equal(m.Op, '>=  (3)');
  assert.equal(m.Bound, '1000000000000');
  assert.match(m.Predicate, />= 1000000000000 must hold/);
  assert.equal(r.target, KEY);
  assert.equal(r.targetCodehash, H);
  assert.equal(r.selector, '0x01e1d114');
  assert.deepEqual(OP_SYMBOLS, ['<', '<=', '>', '>=', '==', '!=']);
  // op out of range
  const badOp = decodeClaim('onChainInvariant', enc(types, [KEY.toLowerCase(), H, callData, 6n, 1n]));
  assert.equal(badOp.ok, false);
  assert.match(badOp.error, /op must be 0\.\.5/);
  // call data shorter than a selector / longer than the cap
  assert.match(decodeClaim('onChainInvariant', enc(types, [KEY.toLowerCase(), H, '0x010203', 0n, 1n])).error, /call data must be 4\.\./);
  assert.match(decodeClaim('onChainInvariant', enc(types, [KEY.toLowerCase(), H, '0x' + '11'.repeat(MAX_INVARIANT_CALLDATA + 1), 0n, 1n])).error, /call data must be/);
  assert.equal(decodeClaim('onChainInvariant', enc(types, [KEY.toLowerCase(), H, '0x' + '11'.repeat(MAX_INVARIANT_CALLDATA), 0n, 1n])).ok, true);
  // non-canonical: dirty padding byte inside the address word
  const dirty = '0x' + 'ff' + cp.slice(4);
  assert.equal(decodeClaim('onChainInvariant', dirty).ok, false);
  // truncated / trailing garbage
  assert.equal(decodeClaim('onChainInvariant', cp.slice(0, -64)).ok, false);
  assert.equal(decodeClaim('onChainInvariant', cp + '00').ok, false);
  assert.equal(decodeClaim('onChainInvariant', '0x').ok, false);
});

test('unknown kind and garbage never throw', () => {
  assert.equal(decodeClaim('nope', H).ok, false);
  assert.equal(decodeClaim(undefined, H).ok, false);
  assert.equal(decodeClaim('canary', 12345).ok, false);
  assert.equal(decodeClaim('onChainInvariant', '0x' + 'ff'.repeat(300)).ok, false);
  for (const k of ['canary', 'keyCompromise', 'signedRelease', 'onChainInvariant']) assert.ok(claimCaveat(k).length > 20);
  assert.equal(claimCaveat('zzz'), '');
});

test('decoding agrees with the claimParams captured from a real anvil seed run', () => {
  const fx = JSON.parse(readFileSync(new URL('./fixtures/getbond-anvil.json', import.meta.url), 'utf8'));
  const kinds = { 7: 'canary', 8: 'keyCompromise', 9: 'signedRelease', 10: 'onChainInvariant' };
  for (const [id, kind] of Object.entries(kinds)) {
    const r = decodeClaim(kind, fx.claims[id].claimParams);
    assert.equal(r.ok, true, `bond ${id}: ${r.error}`);
  }
  const inv = rows(decodeClaim('onChainInvariant', fx.claims[10].claimParams));
  assert.equal(inv.Op, '>=  (3)');
  assert.equal(inv.Bound, (1_000_000n * 10n ** 6n).toString());
  // The seed script derives these from fixed strings; the client's own keccak must reproduce them.
  const h = (str) => keccak256Hex(utf8ToBytes(str));
  assert.equal(h('seed-local canary secret'), rows(decodeClaim('canary', fx.claims[7].claimParams))['Canary hash']);
  assert.equal(h('seed-local key tag'), rows(decodeClaim('keyCompromise', fx.claims[8].claimParams)).Tag);
  assert.equal(h('seed-local release manifest root'), rows(decodeClaim('signedRelease', fx.claims[9].claimParams))['Manifest root']);
  assert.match(inv['Target codehash'], /^0x[0-9a-f]{64}$/);
});

test('review 2 V5/V6/V2: the claim-design caveats are printed (claimCaveat output)', () => {
  const canary = claimCaveat('canary');
  assert.ok(canary.includes('The preimage must be 1..1024 bytes; a longer secret can never be proven (hash a large file first and bond a hash-of-secret within 1024 bytes).'), canary);
  assert.ok(canary.includes('The commit digest keeps a thief without the secret from pre-committing.'), canary);
  assert.match(canary, /high-entropy/, 'the earlier entropy caveat stays');
  const release = claimCaveat('signedRelease');
  assert.match(release, /one leaf per \(nameHash, versionHash\)/);
  assert.match(release, /distinct nameHash per artifact and platform/);
  assert.match(release, /Publish the manifest at the bond's uri/);
  assert.match(release, /Whoever holds the release key/, 'the insider caveat stays');
  const inv = claimCaveat('onChainInvariant');
  assert.ok(inv.includes('includes the claimant if it controls the target (owner-set gauge, upgradeable proxy, multisig oracle): then it is insider-provable in practice (~10 min self-slash).'), inv);
  assert.match(inv, /current-block spot predicate/, 'the flip caveat stays');
  assert.match(claimCaveat('keyCompromise'), /chain-independent/);
});

test('review 2 V2: the FLIP-CONTESTABLE flag text says the claimant may control the target, but onChainInvariant is NOT hardcoded insider-provable', async () => {
  const { assessBond } = await import('../js/assess.js');
  const { phase1Verifier, effectiveRisk } = await import('../js/tiers.js');
  const { PHASE1_BY_CODEHASH } = await import('../js/phase1.js');
  const inv = Object.entries(PHASE1_BY_CODEHASH).find(([, v]) => v.claimKind === 'onChainInvariant');
  assert.ok(inv, 'the Phase-1 table has the invariant verifier');
  assert.equal(phase1Verifier(inv[0]).insiderProvable, false, 'the client cannot know who controls the target: not hardcoded true');
  assert.deepEqual(effectiveRisk({ codehash: inv[0] }), { insiderProvable: false, flipContestable: true });
  const { parseTiers } = await import('../js/tiers.js');
  const tiers = parseTiers({ version: 1, registries: [], verifiers: [], vaults: [] });
  const a = assessBond(tiers, 31337n, {
    bond: { state: 1n, verifierCodehash: inv[0], vault: '0x' + 'bb'.repeat(20) },
    verifierCode: { hash: inv[0], size: 9 }, vaultCode: { hash: '0x' + '88'.repeat(32), size: 9 },
    metrics: { liveKnown: true, drawdownBps: null },
  });
  const flip = a.flags.find((f) => f.code === 'FLIP_CONTESTABLE');
  assert.ok(flip);
  assert.match(flip.text, /includes the claimant if it controls the target \(owner-set gauge, upgradeable proxy, multisig oracle\)/);
  assert.match(flip.text, /insider-provable in practice \(~10 min self-slash\)/);
  assert.ok(!a.flags.some((f) => f.code === 'INSIDER_PROVABLE'), 'no INSIDER_PROVABLE flag is raised for the invariant verifier');
});

test('registrySolvency: decodes share+ETH and ETH-only claims, rejects zero registry / wrong length / dirty padding', () => {
  const ZERO = '0x0000000000000000000000000000000000000000';
  const VAULT = '0xDc64a140Aa3E981100a9becA4E685f962f0cF6C9';

  const bothCp = enc(['address', 'address'], [KEY.toLowerCase(), VAULT.toLowerCase()]);
  const both = decodeClaim('registrySolvency', bothCp);
  assert.equal(both.ok, true);
  assert.equal(both.registry, KEY);
  assert.equal(both.vault, VAULT);
  assert.equal(both.ethOnly, false);
  const bothRows = rows(both);
  assert.equal(bothRows.Registry, KEY);
  assert.equal(bothRows.Vault, VAULT);
  assert.match(bothRows.Mode, /Share \+ ETH solvency/);

  const ethCp = enc(['address', 'address'], [KEY.toLowerCase(), ZERO]);
  const eth = decodeClaim('registrySolvency', ethCp);
  assert.equal(eth.ok, true);
  assert.equal(eth.registry, KEY);
  assert.equal(eth.vault, ZERO);
  assert.equal(eth.ethOnly, true);
  const ethRows = rows(eth);
  assert.equal(ethRows.Registry, KEY);
  assert.match(ethRows.Vault, /ETH-only solvency/);
  assert.match(ethRows.Mode, /ETH-only solvency/);

  // Zero registry rejected
  const zeroReg = decodeClaim('registrySolvency', enc(['address', 'address'], [ZERO, VAULT.toLowerCase()]));
  assert.equal(zeroReg.ok, false);
  assert.match(zeroReg.error, /non-zero/);

  // Wrong lengths
  for (const bad of ['0x', '0x' + '00'.repeat(32), '0x' + '00'.repeat(63), bothCp + '00', '0x' + '11'.repeat(96), null, 'zz']) {
    assert.equal(decodeClaim('registrySolvency', bad).ok, false, String(bad));
  }

  // Dirty upper-12-byte padding in registry or vault word
  assert.equal(decodeClaim('registrySolvency', '0x' + 'ff' + bothCp.slice(4)).ok, false);
  assert.equal(decodeClaim('registrySolvency', bothCp.slice(0, 66) + '01' + bothCp.slice(68)).ok, false);

  // Caveat notes all documented §11b residuals without forbidden wording
  const caveat = claimCaveat('registrySolvency');
  assert.match(caveat, /VERIFIER_GAS \(300,000\)/);
  assert.match(caveat, /COMMIT_MATURITY/);
  assert.match(caveat, /commitDepositWei/);
  assert.match(caveat, /rebase/);
  assert.doesNotMatch(caveat, /\b(verified|tested|safe up to)\b/i);
});

test('registrySolvency: dogfood bond renders cleanly with shipped tiers.json and stays non-authoritative', async () => {
  const { parseTiers, claimLoadOpts } = await import('../js/tiers.js');
  const { RegistryReader, hashCode } = await import('../js/registry.js');
  const { renderDetail, decorate } = await import('../js/views.js');
  const { fakeNode, strWord, word, REG, VAULT } = await import('./helpers/fake-node.js');
  const { withFakeDom, textOf } = await import('./helpers/fake-dom.js');
  const { PHASE1_BY_CODEHASH } = await import('../js/phase1.js');

  const shipped = JSON.parse(readFileSync(new URL('../tiers.json', import.meta.url), 'utf8'));
  const ext = shipped.verifiers.find((v) => v.name === 'RegistrySolvencyFalsifier');
  assert.ok(ext, 'RegistrySolvencyFalsifier entry present in shipped tiers.json');
  assert.equal(ext.audited, false);
  assert.equal(Object.prototype.hasOwnProperty.call(PHASE1_BY_CODEHASH, ext.codehash), false, 'not hardcoded in phase1.js');

  const dummyCode = '0x60016000';
  const dummyHash = hashCode(dummyCode).hash;
  const customTiers = parseTiers({
    ...shipped,
    verifiers: shipped.verifiers.map((v) => (v.name === 'RegistrySolvencyFalsifier' ? { ...v, codehash: dummyHash } : v)),
  });
  const withoutExt = parseTiers({
    ...shipped,
    verifiers: shipped.verifiers.filter((v) => v.name !== 'RegistrySolvencyFalsifier'),
  });
  const cp = enc(['address', 'address'], [REG.toLowerCase(), VAULT.toLowerCase()]);

  await withFakeDom(async () => {
    const rd = new RegistryReader(fakeNode({
      decimals: word(6),
      symbol: strWord('mUSD'),
      bondOverrides: { verifierCodehash: dummyHash, claimParams: cp },
      validateClaim: true,
    }), REG);
    const info = await rd.connect();
    const [vKnown] = await rd.loadBonds([1n], claimLoadOpts(customTiers));
    const ctxKnown = { reader: rd, info, settings: { chainId: 31337n, registry: REG }, tiers: customTiers, regAssess: { known: true, entry: null, flags: [] } };
    decorate(ctxKnown, [vKnown]);

    assert.equal(vKnown.assess.verifier.known, true);
    assert.ok(!vKnown.assess.flags.some((f) => f.code === 'UNAUDITED_VERIFIER'));
    assert.ok(!vKnown.assess.flags.some((f) => f.code === 'INSIDER_PROVABLE'));
    assert.ok(!vKnown.assess.flags.some((f) => f.code === 'FLIP_CONTESTABLE'));
    assert.ok(vKnown.assess.flags.some((f) => f.code === 'VERIFIER_AUDIT_PENDING'));
    assert.equal(vKnown.claim.validated, true);
    assert.equal(vKnown.claim.decoded.ok, true);
    assert.equal(vKnown.claim.decoded.target, undefined, 'must not trigger OnChainInvariant target codehash check');
    assert.equal(vKnown.claim.targetCodeMatches, null);

    const htmlText = textOf(renderDetail(ctxKnown, vKnown));
    assert.match(htmlText, /KNOWN/);
    assert.doesNotMatch(htmlText, /UNAUDITED VERIFIER/);
    assert.match(htmlText, /Class A/);
    assert.match(htmlText, /Share \+ ETH solvency/);
    assert.match(htmlText, /VALID/);

    // Non-authoritative guarantee: removing it from tiers.json drops classification & decoder.
    const rd2 = new RegistryReader(fakeNode({
      decimals: word(6),
      symbol: strWord('mUSD'),
      bondOverrides: { verifierCodehash: dummyHash, claimParams: cp },
      validateClaim: true,
    }), REG);
    const info2 = await rd2.connect();
    const [vUnknown] = await rd2.loadBonds([1n], claimLoadOpts(withoutExt));
    const ctxUnknown = { reader: rd2, info: info2, settings: { chainId: 31337n, registry: REG }, tiers: withoutExt, regAssess: { known: true, entry: null, flags: [] } };
    decorate(ctxUnknown, [vUnknown]);

    assert.equal(vUnknown.assess.verifier.known, false);
    assert.ok(vUnknown.assess.flags.some((f) => f.code === 'UNAUDITED_VERIFIER'));
    assert.equal(vUnknown.claim, undefined);
  });
});

test('decodeClaim refuses what validateClaim refuses for a reason visible in the bytes, and still shows the decoded fields', () => {
  const ZERO = '0x' + '00'.repeat(20);
  const ZERO32 = '0x' + '00'.repeat(32);
  const inv = ['address', 'bytes32', 'bytes', 'uint8', 'uint256'];
  const k = KEY.toLowerCase();
  const cases = [
    ['canary', ZERO32, /canary hash is zero/, { 'Canary hash': ZERO32 }],
    ['canary', keccak256Hex(new Uint8Array(0)), /hash of an empty preimage/, { 'Canary hash': keccak256Hex(new Uint8Array(0)) }],
    ['keyCompromise', enc(['address', 'bytes32'], [ZERO, H]), /key is the zero address/, { Key: ZERO, Tag: H }],
    ['signedRelease', enc(['address', 'bytes32'], [ZERO, H]), /release key is the zero address/, { 'Release key': ZERO, 'Manifest root': H }],
    ['signedRelease', enc(['address', 'bytes32'], [k, ZERO32]), /manifest root is zero/, { 'Release key': KEY, 'Manifest root': ZERO32 }],
    ['onChainInvariant', enc(inv, [ZERO, H, '0x01e1d114', 3n, 1n]), /target is the zero address/, { Target: ZERO, Bound: '1' }],
    ['onChainInvariant', enc(inv, [k, ZERO32, '0x01e1d114', 3n, 1n]), /target codehash is zero/, { Target: KEY, 'Target codehash': ZERO32 }],
    ['onChainInvariant', enc(inv, [k, H, '0x01e1d114', 6n, 1n]), /op must be 0\.\.5/, { Target: KEY, Op: '6 (not an operator)' }],
    ['onChainInvariant', enc(inv, [k, H, '0x0102', 0n, 1n]), /call data must be 4\.\./, { 'Call data': '0x0102' }],
    ['registrySolvency', enc(['address', 'address'], [ZERO, k]), /registry is the zero address.*non-zero/, { Registry: ZERO, Vault: KEY }],
  ];
  for (const [kind, claimParams, why, shown] of cases) {
    const r = decodeClaim(kind, claimParams);
    assert.equal(r.ok, false, `${kind} ${why}`);
    assert.equal(r.kind, kind);
    assert.match(r.error, why);
    const got = rows(r);
    for (const [label, value] of Object.entries(shown)) assert.equal(got[label], value, `${kind} ${label}`);
    assert.ok(!('Predicate' in got) || !/undefined/.test(got.Predicate));
  }
  // a claim whose bytes do not decode at all has nothing to show
  assert.equal(decodeClaim('canary', '0x12').rows, undefined);
  // the tag of a key claim and the vault of a solvency claim may be zero
  assert.equal(decodeClaim('keyCompromise', enc(['address', 'bytes32'], [k, ZERO32])).ok, true);
  assert.equal(decodeClaim('registrySolvency', enc(['address', 'address'], [k, ZERO])).ok, true);
});

test('SOLV-4: a solvency claim about another registry is named, and the caveat says that the witness is public', () => {
  const VAULT = '0xDc64a140Aa3E981100a9becA4E685f962f0cF6C9';
  const d = decodeClaim('registrySolvency', enc(['address', 'address'], [KEY.toLowerCase(), VAULT.toLowerCase()]));
  assert.equal(foreignRegistryWarning(d, KEY), null);
  assert.equal(foreignRegistryWarning(d, KEY.toLowerCase()), null, 'the letter case of the setting does not matter');
  assert.match(foreignRegistryWarning(d, VAULT), new RegExp('names registry ' + KEY + ', not the registry this page reads \\(' + VAULT + '\\)'));
  assert.equal(foreignRegistryWarning(decodeClaim('canary', H), VAULT), null);
  assert.equal(foreignRegistryWarning(null, VAULT), null);
  const caveat = claimCaveat('registrySolvency');
  assert.match(caveat, /public chain state/);
  assert.match(caveat, /anyone with a matured commit can race the hunter/);
  assert.match(caveat, /accepts any contract as the registry/);
});

test('SOLV-4 and refused claims on the page: amber chip for a foreign registry, red reason next to the decoded fields', async () => {
  const { renderDetail, decorate } = await import('../js/views.js');
  const { RegistryReader } = await import('../js/registry.js');
  const { parseTiers } = await import('../js/tiers.js');
  const { fakeNode, strWord, word, REG } = await import('./helpers/fake-node.js');
  const { withFakeDom, textOf, findAll } = await import('./helpers/fake-dom.js');
  const tiers = parseTiers({ version: 1, registries: [], verifiers: [], vaults: [] });
  const render = async (kind, claimParams, validated) => {
    const rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD') }), REG);
    const info = await rd.connect();
    const [v] = await rd.loadBonds([1n]);
    v.claim = { kind, validated, validateError: null, decoded: decodeClaim(kind, claimParams), targetCodeMatches: null };
    const ctx = { reader: rd, info, settings: { chainId: 31337n, registry: REG }, tiers, regAssess: { known: true, entry: null, flags: [] } };
    decorate(ctx, [v]);
    const block = findAll(renderDetail(ctx, v), (n) => n.attrs.class === 'claim')[0];
    return { text: textOf(block), chips: findAll(block, (n) => /^chip /.test(n.attrs.class || '')).map((n) => [n.text, n.attrs.class]) };
  };
  await withFakeDom(async () => {
    const pair = (reg) => enc(['address', 'address'], [reg.toLowerCase(), '0x' + '00'.repeat(20)]);
    const own = await render('registrySolvency', pair(REG), true);
    assert.ok(!own.chips.some(([t]) => t === 'OTHER REGISTRY'));
    const other = await render('registrySolvency', pair(KEY), true);
    assert.deepEqual(other.chips.find(([t]) => t === 'OTHER REGISTRY'), ['OTHER REGISTRY', 'chip chip-amber']);
    assert.match(other.text, /names registry 0x5FbDB2315678afecb367f032d93F642f64180aa3/);
    assert.match(other.text, /ETH-only solvency/, 'the decoded claim stays visible');

    const refused = await render('keyCompromise', enc(['address', 'bytes32'], ['0x' + '00'.repeat(20), H]), false);
    assert.match(refused.text, /the key is the zero address/);
    assert.ok(refused.text.includes(H), 'the decoded tag is still shown');
    assert.ok(refused.chips.some(([t, c]) => t === 'REFUSED CLAIM' && c === 'chip chip-red'));
    assert.ok(!refused.chips.some(([t]) => t === 'NOT DECODED'));
    const garbage = await render('keyCompromise', '0x12', false);
    assert.ok(garbage.chips.some(([t]) => t === 'NOT DECODED'));
  });
});

test('a foreign registry and a refused claim are assessment flags, and the detail page has one banner for the registry', async () => {
  const { assessBond } = await import('../js/assess.js');
  const { renderDetail, decorate } = await import('../js/views.js');
  const { RegistryReader } = await import('../js/registry.js');
  const { parseTiers } = await import('../js/tiers.js');
  const { fakeNode, strWord, word, REG } = await import('./helpers/fake-node.js');
  const { withFakeDom, textOf, findAll } = await import('./helpers/fake-dom.js');
  const tiers = parseTiers({ version: 1, registries: [], verifiers: [], vaults: [] });
  const rd = new RegistryReader(fakeNode({ decimals: word(6), symbol: strWord('mUSD') }), REG);
  const info = await rd.connect();
  const [v] = await rd.loadBonds([1n]);
  const decoded = decodeClaim('registrySolvency', enc(['address', 'address'], [KEY.toLowerCase(), '0x' + '00'.repeat(20)]));
  v.claim = { kind: 'registrySolvency', validated: true, validateError: null, decoded, targetCodeMatches: null };
  const ctx = { reader: rd, info, settings: { chainId: 31337n, registry: REG }, tiers, regAssess: { known: true, entry: null, flags: [] } };
  decorate(ctx, [v]);
  const found = v.assess.flags.find((f) => f.code === 'CLAIM_OTHER_REGISTRY');
  assert.equal(found.level, 'amber');
  assert.equal(found.text, foreignRegistryWarning(decoded, REG));
  await withFakeDom(async () => {
    const page = renderDetail(ctx, v);
    assert.equal(textOf(page).split(found.text).length, 2, 'said in full exactly once');
    assert.equal(findAll(page, (n) => /^banner /.test(n.attrs.class || '') && textOf(n).includes('names registry')).length, 1);
    const link = findAll(page, (n) => n.tag === 'a' && n.attrs.href === '#/certificate');
    assert.equal(link.length, 1);
    assert.match(textOf(page), new RegExp('node tools/popper-cert\\.mjs export 1 --registry ' + toChecksumAddress(REG) + ' --rpc <rpc-url> --rpc2 <second-rpc-url> --chain 31337 --out bond-1\\.json'));
  });
  const refused = decodeClaim('keyCompromise', enc(['address', 'bytes32'], ['0x' + '00'.repeat(20), H]));
  const text = assessBond(tiers, 31337n, { ...v, claim: { kind: 'keyCompromise', validated: false, decoded: refused, targetCodeMatches: null } }, { registry: REG })
    .flags.find((f) => f.code === 'CLAIM_UNDECODED').text;
  assert.match(text, /the key is the zero address: the verifier refuses this claim/);
  assert.doesNotMatch(text, /could not be decoded/);
});
