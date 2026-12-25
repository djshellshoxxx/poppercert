// crosscheck.test.js - L1: the connection headline is the first RED reason (reasons keep one documented order); L2: a transport
// or RPC error during the connect-time cross-check is "could not cross-check" (amber), only answers that DIFFER are red.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RegistryReader } from '../js/registry.js';
import { Sources, assessConnection } from '../js/sources.js';
import * as S from '../js/sources.js';
import { assessRegistry, assessBond } from '../js/assess.js';
import { parseTiers } from '../js/tiers.js';
import { fakeNode, word, strWord, REG, VAULT, VERIFIER } from './helpers/fake-node.js';

const tokens = { decimals: word(6), symbol: strWord('mUSD') };
const reader = (opts = {}) => new RegistryReader(fakeNode({ ...tokens, ...opts }), REG);
const NOW = 100n + 86400n * 3n; // the fake chain's block time
const SAVED2 = [{ url: 'a', restricted: false, listed: false, saved: true }, { url: 'b', restricted: false, listed: false, saved: true }];

/* ------------------------------------------------------------------ L1: the headline is the first RED reason */

test('L1: red verdict: the headline is the first RED reason, not an amber one that is listed above it', async () => {
  // The first endpoint's registry-code fetch fails (amber "CODE UNAVAILABLE", listed early) and the second endpoint lies about
  // FEE_SINK (red "SOURCES DISAGREE", listed later). Position 0 of `reasons` is the amber one; the headline used to be that.
  const tiers = parseTiers({ version: 1, registries: [], verifiers: [], vaults: [] });
  const s = new Sources([reader({ url: 'https://rpc-a.example', codeFails: [REG] }), reader({ url: 'https://rpc-b.example', consts: { feeSink: 8 } })]);
  const info = await s.connect();
  assert.equal(info.registryCode, null);
  assert.equal(info.agreement.level, 'red');
  const regAssess = assessRegistry(tiers, { chainId: 31337n, address: REG, code: info.registryCode });
  const v = assessConnection({ info, settings: { chainId: 31337n, rpc2: 'https://rpc-b.example' }, regAssess, rpcClass: SAVED2, nowSeconds: NOW + 1n });
  assert.equal(v.level, 'red');
  assert.deepEqual([v.reasons[0].code, v.reasons[0].level], ['CODE_UNAVAILABLE', 'amber'], 'the amber reason really is listed first');
  assert.deepEqual(v.reasons.map((r) => r.code), ['CODE_UNAVAILABLE', 'SOURCES_DISAGREE'], 'reasons keep their documented order');
  assert.match(v.headline, /^RPC SOURCES DISAGREE: .*feeSink/);
  assert.equal(v.headline, v.reasons.find((r) => r.level === 'red').text);
  assert.notEqual(v.headline, v.reasons[0].text);
});

test('L1: headline: first red reason when red (several reds: the first one), the first reason when amber, null when green', async () => {
  const red = (text) => ({ level: 'red', text });
  const amber = (text) => ({ level: 'amber', text });
  assert.equal(S.connectionHeadline('red', [amber('a1'), red('r1'), amber('a2'), red('r2')]), 'r1');
  assert.equal(S.connectionHeadline('red', [red('r1'), amber('a1')]), 'r1');
  assert.equal(S.connectionHeadline('amber', [amber('a1'), amber('a2')]), 'a1');
  assert.equal(S.connectionHeadline('green', []), null);
  // through the real verdict: chain mismatch (red, first) + registry unavailable (amber) + single source (amber)
  const s = new Sources([reader({ url: 'https://rpc-a.example' })]);
  const info = await s.connect();
  const base = { info, settings: { chainId: 31337n }, regAssess: { known: true }, rpcClass: [SAVED2[0]], nowSeconds: NOW + 1n };
  const single = assessConnection(base);
  assert.equal(single.level, 'amber');
  assert.equal(single.headline, single.reasons[0].text);
  assert.match(single.headline, /^SINGLE SOURCE/);
  const mismatch = assessConnection({ ...base, settings: { chainId: 1n }, regAssess: { known: false, flags: [{ code: 'CODE_UNAVAILABLE' }] } });
  assert.equal(mismatch.level, 'red');
  assert.match(mismatch.headline, /^CHAIN MISMATCH/);
  const green = assessConnection({ ...base, info: { ...info, agreement: { level: 'ok', text: '' } } });
  assert.equal(green.level, 'green');
  assert.equal(green.headline, null);
});

test('L1: the reasons keep ONE stable order (S.CONNECTION_REASON_ORDER), whichever of them are present', async () => {
  const s = new Sources([reader({ url: 'https://rpc-a.example' })]);
  const info = await s.connect();
  const everything = {
    info: { ...info, pinned: false, agreement: { level: 'red', text: 'x' } },
    settings: { chainId: 1n, rpc2: 'https://rpc-b.example' },
    regAssess: { known: false, flags: [{ code: 'UNKNOWN_REGISTRY' }] },
    rpcClass: [{ url: 'a', restricted: true, listed: false, saved: false }, { url: 'b', restricted: true, listed: false, saved: false }],
    nowSeconds: NOW + 10_000n,
    tiersProblem: true,
    sameHost: true,
  };
  const all = assessConnection(everything);
  const codes = all.reasons.map((r) => r.code);
  assert.deepEqual(codes, ['CHAIN_MISMATCH', 'UNKNOWN_REGISTRY', 'SOURCES_DISAGREE', 'RPC_FROM_LINK', 'SAME_HOST', 'RPC_NOT_LISTED', 'RPC_NOT_LISTED', 'NOT_PINNED', 'DATA_AGE', 'TIERS_PROBLEM']);
  for (const [ag, regAssess] of [
    [{ level: 'amber', code: 'PARTIAL_CHECK', text: 'x' }, { known: false, flags: [{ code: 'CODE_UNAVAILABLE' }] }],
    [{ level: 'amber', code: 'SECOND_RPC_FAILED', text: 'x' }, { known: false, flags: [{ code: 'NO_REGISTRY_CODE' }] }],
    [{ level: 'single' }, { known: false, flags: [{ code: 'UNKNOWN_REGISTRY' }] }],
    [{ level: 'ok', text: '' }, { known: true }],
  ]) {
    const v = assessConnection({ ...everything, info: { ...everything.info, agreement: ag }, regAssess });
    const at = v.reasons.map((r) => S.CONNECTION_REASON_ORDER.indexOf(r.code));
    assert.ok(at.every((i) => i >= 0), 'every reason code is documented: ' + v.reasons.map((r) => r.code));
    assert.deepEqual(at, [...at].sort((x, y) => x - y), 'reasons are in the documented order: ' + v.reasons.map((r) => r.code));
  }
  assert.equal(new Set(S.CONNECTION_REASON_ORDER).size, S.CONNECTION_REASON_ORDER.length);
});

/* ------------------------------------------------------------------ L2: an error is not a lie */

const COMPARE_BASE = { id: 3n, bond: { shares: 5n }, scs: 7n, slashable: { ok: true, assets: 9n }, challenged: false, errors: [], transient: [], verifierCode: { hash: '0x' + '1'.repeat(64), size: 4 }, vaultCode: { hash: '0x' + '2'.repeat(64), size: 4 }, token: { asset: '0xaa', vaultAsset: '0xaa', decimals: 6, symbolRaw: 'X', problem: null } };

test('L2: compareViews: same -> nothing; different answers -> differing; a transport/RPC error -> unavailable (never differing)', () => {
  assert.deepEqual(S.compareViews(COMPARE_BASE, { ...COMPARE_BASE }), { differing: [], unavailable: [] });
  assert.deepEqual(S.compareViews(COMPARE_BASE, { ...COMPARE_BASE, scs: 8n }), { differing: ['scs'], unavailable: [] });
  assert.deepEqual(S.compareViews(COMPARE_BASE, { ...COMPARE_BASE, bond: null, errors: ['getBond: execution reverted'] }), { differing: ['bond'], unavailable: [] }, 'a revert is an answer');
  // the same read failing with a transport error on one side: not comparable
  assert.deepEqual(S.compareViews(COMPARE_BASE, { ...COMPARE_BASE, scs: null, errors: ['x'], transient: ['survivalCapitalSeconds'] }), { differing: [], unavailable: ['scs'] });
  assert.deepEqual(S.compareViews({ ...COMPARE_BASE, vaultCode: null, transient: ['vaultCode'] }, COMPARE_BASE), { differing: [], unavailable: ['vaultCode'] });
  // an unavailable part never hides a difference in a part that WAS compared
  assert.deepEqual(S.compareViews(COMPARE_BASE, { ...COMPARE_BASE, scs: null, transient: ['survivalCapitalSeconds'], challenged: true }), { differing: ['challenged'], unavailable: ['scs'] });
  // getBond failed: everything that hangs off the bond is unknown too (it is not "different")
  const noBond = { ...COMPARE_BASE, bond: null, verifierCode: undefined, vaultCode: undefined, token: undefined, transient: ['getBond'] };
  assert.deepEqual(S.compareViews(COMPARE_BASE, noBond), { differing: [], unavailable: ['bond', 'verifierCode', 'vaultCode', 'token'] });
  // a claim check needs the verifier code
  const withClaim = { ...COMPARE_BASE, claim: { kind: 'canary', validated: true, targetCodeMatches: null } };
  assert.deepEqual(S.compareViews(withClaim, { ...COMPARE_BASE, verifierCode: null, transient: ['verifierCode'] }), { differing: [], unavailable: ['verifierCode', 'claim'] });
  assert.deepEqual(S.compareViews(withClaim, { ...withClaim, claim: { ...withClaim.claim, validated: null }, transient: ['claim'] }), { differing: [], unavailable: ['claim'] });
  assert.deepEqual(S.compareViews(withClaim, { ...withClaim, claim: { ...withClaim.claim, validated: false } }), { differing: ['claim'], unavailable: [] });
});

test('L2: a transient RPC error on a registry constant of ONE endpoint is amber "not cross-checked", never a red disagreement', async () => {
  for (const [name, key] of [['FEE_SINK', 'feeSink'], ['MIN_COMMIT_DEPOSIT', 'minCommitDeposit'], ['MAX_COMMIT_DEPOSIT', 'maxCommitDeposit'], ['COMMIT_MATURITY', 'commitMaturity'], ['REVEAL_WINDOW', 'revealWindow']]) {
    for (const second of [true, false]) {
      const bad = { failCalls: [name] };
      const s = new Sources(second ? [reader({ url: 'https://rpc-a.example' }), reader({ url: 'https://rpc-b.example', ...bad })] : [reader({ url: 'https://rpc-a.example', ...bad }), reader({ url: 'https://rpc-b.example' })]);
      const info = await s.connect();
      const label = `${name} failing on the ${second ? 'second' : 'first'} endpoint`;
      assert.equal(info.agreement.level, 'amber', label + ': ' + info.agreement.text);
      assert.equal(info.agreement.code, 'PARTIAL_CHECK', label);
      assert.deepEqual(info.agreement.caveats, ['CONSTANTS_UNAVAILABLE'], label);
      assert.match(info.agreement.text, new RegExp(`${key} could not be read from the ${second ? 'second' : 'first'} endpoint \\(network or RPC error\\), so it was not cross-checked; retry`), label);
      assert.notEqual(info.stateHash, null, label + ': not red, so a state hash exists');
      const v = assessConnection({ info, settings: { chainId: 31337n, rpc2: 'https://rpc-b.example' }, regAssess: { known: true }, rpcClass: SAVED2, nowSeconds: NOW + 1n });
      assert.equal(v.level, 'amber', label);
      assert.match(v.headline, /^NOT FULLY CROSS-CHECKED: /, label);
      assert.ok(!v.reasons.some((r) => r.level === 'red'), label);
      assert.equal((await s.loadBonds([1n]))[0].sources, 2, label + ': both endpoints stay in use, nothing is withheld');
    }
  }
});

test('L2: a REVERT on one endpoint against a value on the other is a successful-but-different answer: still RED', async () => {
  const s = new Sources([reader({ url: 'https://rpc-a.example' }), reader({ url: 'https://rpc-b.example', revertCalls: ['FEE_SINK'] })]);
  const info = await s.connect();
  assert.equal(info.agreement.level, 'red');
  assert.equal(info.agreement.code, 'STATE_DISAGREE');
  assert.match(info.agreement.text, /feeSink/);
  // and two different VALUES likewise (as before)
  const t = await new Sources([reader({ url: 'https://rpc-a.example' }), reader({ url: 'https://rpc-b.example', consts: { feeSink: 8 } })]).connect();
  assert.equal(t.agreement.code, 'STATE_DISAGREE');
});

test('L2: a transient RPC error on any read of the LAST bond on one endpoint is amber "could not cross-check", never LAST_BOND_DISAGREE', async () => {
  const cases = [
    ['getBond', { failCalls: ['getBond'] }, /bond.*could not be read/],
    ['survivalCapitalSeconds', { failCalls: ['survivalCapitalSeconds'] }, /scs could not be read/],
    ['slashableAssets', { failCalls: ['slashableAssets'] }, /slashable could not be read/],
    ['isChallenged', { failCalls: ['isChallenged'] }, /challenged could not be read/],
    ['verifier code fetch', { codeFails: [VERIFIER] }, /verifierCode could not be read/],
    ['vault code fetch', { codeFails: [VAULT] }, /vaultCode could not be read/],
    ['vault.asset()', { failCalls: ['asset'] }, /token could not be read/],
    ['token decimals()', { failCalls: ['decimals'] }, /token could not be read/],
    ['token symbol()', { failCalls: ['symbol'] }, /token could not be read/],
  ];
  for (const [label, bad, re] of cases) {
    for (const second of [true, false]) {
      const mk = (url, o = {}) => reader({ url, consts: { bondCount: 2 }, ...o });
      const s = new Sources(second ? [mk('https://rpc-a.example'), mk('https://rpc-b.example', bad)] : [mk('https://rpc-a.example', bad), mk('https://rpc-b.example')]);
      const info = await s.connect();
      const l = `${label} on the ${second ? 'second' : 'first'} endpoint`;
      assert.equal(info.agreement.level, 'amber', l + ': ' + info.agreement.text);
      assert.equal(info.agreement.code, 'PARTIAL_CHECK', l);
      assert.deepEqual(info.agreement.caveats, ['LAST_BOND_UNAVAILABLE'], l);
      assert.match(info.agreement.text, /the last bond \(#2\) could not be fully cross-checked/, l);
      assert.match(info.agreement.text, re, l);
      assert.match(info.agreement.text, new RegExp(`from the ${second ? 'second' : 'first'} endpoint \\(network or RPC error\\); retry`), l);
      assert.equal(info.lastBond, null, l + ': the last bond is not claimed as compared');
      assert.doesNotMatch(info.agreement.text, /and so does the last bond/, l);
      const v = assessConnection({ info, settings: { chainId: 31337n, rpc2: 'https://rpc-b.example' }, regAssess: { known: true }, rpcClass: SAVED2, nowSeconds: NOW + 1n });
      assert.equal(v.level, 'amber', l);
      assert.match(v.headline, /^NOT FULLY CROSS-CHECKED: /, l);
    }
  }
});

test('L2: ... and a revert of the same read on one endpoint, or a different value, is RED (LAST_BOND_DISAGREE)', async () => {
  const mk = (url, o = {}) => reader({ url, consts: { bondCount: 2 }, ...o });
  for (const [label, bad] of [
    ['getBond reverts', { revertCalls: ['getBond'] }],
    ['isChallenged reverts', { revertCalls: ['isChallenged'] }],
    ['a different principal', { bondOverridesById: { 2: { principalAssets: 1n } } }],
  ]) {
    const info = await new Sources([mk('https://rpc-a.example'), mk('https://rpc-b.example', bad)]).connect();
    assert.equal(info.agreement.level, 'red', label);
    assert.equal(info.agreement.code, 'LAST_BOND_DISAGREE', label);
    assert.match(info.agreement.text, /last bond \(#2\)/, label);
    assert.equal(info.stateHash, null, label);
  }
});

test('L2: a part that could not be read never hides a real difference in a part that was compared', async () => {
  const mk = (url, o = {}) => reader({ url, consts: { bondCount: 2 }, ...o });
  const info = await new Sources([mk('https://rpc-a.example'), mk('https://rpc-b.example', { failCalls: ['isChallenged'], bondOverridesById: { 2: { principalAssets: 1n } } })]).connect();
  assert.equal(info.agreement.level, 'red');
  assert.equal(info.agreement.code, 'LAST_BOND_DISAGREE');
  assert.match(info.agreement.text, /\bbond\b.* differ/);
  // a failing constant on one endpoint and a lying one on the other: the lie is still found
  const c = await new Sources([mk('https://rpc-a.example', { failCalls: ['MIN_COMMIT_DEPOSIT'] }), mk('https://rpc-b.example', { consts: { bondCount: 2, feeSink: 8 } })]).connect();
  assert.equal(c.agreement.code, 'STATE_DISAGREE');
  assert.match(c.agreement.text, /feeSink/);
  assert.doesNotMatch(c.agreement.text, /minCommitDeposit/);
});

test('L2: a registry whose reads fail on BOTH endpoints is not reported as "agreeing" on them either (amber)', async () => {
  const s = new Sources([reader({ url: 'https://rpc-a.example', failCalls: ['FEE_SINK'] }), reader({ url: 'https://rpc-b.example', failCalls: ['FEE_SINK'] })]);
  const info = await s.connect();
  assert.equal(info.agreement.level, 'amber');
  assert.match(info.agreement.text, /feeSink could not be read from either endpoint/);
});

/* ------------------------------------------------------------------ leftover a: BOTH endpoints fail the same read of the last bond */

test('leftover a: BOTH endpoints failing the SAME read of the last bond stays amber PARTIAL_CHECK (nothing was compared, nothing is claimed)', async () => {
  const cases = [
    ['getBond', { failCalls: ['getBond'] }, /bond.*could not be read from either endpoint/],
    ['survivalCapitalSeconds', { failCalls: ['survivalCapitalSeconds'] }, /scs could not be read from either endpoint/],
    ['slashableAssets', { failCalls: ['slashableAssets'] }, /slashable could not be read from either endpoint/],
    ['isChallenged', { failCalls: ['isChallenged'] }, /challenged could not be read from either endpoint/],
    ['verifier code fetch', { codeFails: [VERIFIER] }, /verifierCode could not be read from either endpoint/],
    ['vault code fetch', { codeFails: [VAULT] }, /vaultCode could not be read from either endpoint/],
    ['token decimals()', { failCalls: ['decimals'] }, /token could not be read from either endpoint/],
  ];
  for (const [label, bad, re] of cases) {
    const mk = (url) => reader({ url, consts: { bondCount: 2 }, ...bad });
    const s = new Sources([mk('https://rpc-a.example'), mk('https://rpc-b.example')]);
    const info = await s.connect();
    assert.equal(info.agreement.level, 'amber', label + ': ' + info.agreement.text);
    assert.equal(info.agreement.code, 'PARTIAL_CHECK', label);
    assert.deepEqual(info.agreement.caveats, ['LAST_BOND_UNAVAILABLE'], label);
    assert.match(info.agreement.text, re, label);
    assert.equal(info.lastBond, null, label + ': the last bond is not claimed as compared');
    assert.doesNotMatch(info.agreement.text, /and so does the last bond/, label);
    assert.notEqual(info.stateHash, null, label + ': not red');
    const v = assessConnection({ info, settings: { chainId: 31337n, rpc2: 'https://rpc-b.example' }, regAssess: { known: true }, rpcClass: SAVED2, nowSeconds: NOW + 1n });
    assert.equal(v.level, 'amber', label);
    assert.ok(!v.reasons.some((r) => r.level === 'red'), label);
    assert.match(v.headline, /^NOT FULLY CROSS-CHECKED: /, label);
  }
});

/* ------------------------------------------------------------------ leftover c: per-bond transient errors are amber and retried */

/**
 * Two readers over a 3-bond registry. The endpoint selected by `flaky` ('a' | 'b') gets live `failCalls` / `codeFails` arrays that the
 * test fills AFTER connect(): a hiccup while the user browses, not at connect time.
 */
function pair(flaky, extra = {}) {
  const knobs = { failCalls: [], codeFails: [], revertCalls: [] };
  const plain = (url) => reader({ url, consts: { bondCount: 3 }, ...extra });
  const bad = (url) => reader({ url, consts: { bondCount: 3 }, ...extra, ...knobs });
  return { knobs, readers: flaky === 'a' ? [bad('https://rpc-a.example'), plain('https://rpc-b.example')] : [plain('https://rpc-a.example'), bad('https://rpc-b.example')] };
}

/** Make an endpoint's reader forget what it cached at connect (as if this bond used a verifier, vault and token it had not read yet). */
function forget(rd) {
  rd._codes.clear();
  rd._tokens.clear();
}

test('leftover c: a transient error on one read of a bond (NOT the last one) on ONE endpoint is amber "not cross-checked", never a red BOND_DISAGREE', async () => {
  const cases = [
    ['getBond', { failCalls: ['getBond'] }, ['bond', 'verifierCode', 'vaultCode', 'token']],
    ['survivalCapitalSeconds', { failCalls: ['survivalCapitalSeconds'] }, ['scs']],
    ['slashableAssets', { failCalls: ['slashableAssets'] }, ['slashable']],
    ['isChallenged', { failCalls: ['isChallenged'] }, ['challenged']],
    ['verifier code', { codeFails: [VERIFIER] }, ['verifierCode']],
    ['vault code', { codeFails: [VAULT] }, ['vaultCode']],
    ['token symbol()', { failCalls: ['symbol'] }, ['token']],
  ];
  for (const [label, bad, parts] of cases) {
    for (const flaky of ['a', 'b']) {
      const { knobs, readers } = pair(flaky);
      const s = new Sources(readers);
      const info = await s.connect();
      assert.equal(info.agreement.level, 'ok', label);
      forget(readers[flaky === 'a' ? 0 : 1]);
      for (const [k, v] of Object.entries(bad)) knobs[k].push(...v);
      const views = await s.loadBonds([1n]);
      const l = `${label} on endpoint ${flaky}`;
      assert.equal(s.agreement.level, 'ok', l + ': the session is NOT turned red');
      assert.notEqual(s.agreement.code, 'BOND_DISAGREE', l);
      for (const p of parts) assert.ok(views[0].unchecked.includes(p), `${l}: ${p} is listed as not compared: ${views[0].unchecked}`);
      assert.equal(views[0].sources, 2, l);
      assert.match(views[0].stateHash, /^0x[0-9a-f]{64}$/, l);
    }
  }
});

test('leftover c: ... the failure is RETRIED, not cached: the next load of the same bond is fully compared again', async () => {
  for (const [label, bad] of [
    ['verifier code', { codeFails: [VERIFIER] }],
    ['vault code', { codeFails: [VAULT] }],
    ['token symbol()', { failCalls: ['symbol'] }],
    ['vault.asset()', { failCalls: ['asset'] }],
    ['getBond', { failCalls: ['getBond'] }],
  ]) {
    const { knobs, readers } = pair('b');
    const s = new Sources(readers);
    await s.connect();
    forget(readers[1]);
    for (const [k, v] of Object.entries(bad)) knobs[k].push(...v);
    const [first] = await s.loadBonds([1n]);
    assert.ok(first.unchecked.length > 0, label + ': partial while the node is failing');
    // the node recovers: the very next load is complete and fully compared, with no reconnect
    for (const k of Object.keys(knobs)) knobs[k].length = 0;
    const [second] = await s.loadBonds([1n]);
    assert.deepEqual(second.unchecked, [], label + ': retried and compared');
    assert.equal(second.sources, 2);
    assert.equal(s.agreement.level, 'ok', label);
  }
});

test('leftover c: a connect-time transient failure of a code or token read is not cached by the reader (every later load retries it)', async () => {
  const knobs = { failCalls: ['symbol'], codeFails: [VERIFIER, VAULT] };
  const rd = reader({ url: 'https://rpc-a.example', consts: { bondCount: 3 }, ...knobs });
  await rd.connect();
  const [v1] = await rd.loadBonds([1n]);
  assert.equal(v1.verifierCode, null, 'code unavailable while failing');
  assert.equal(v1.vaultCode, null);
  assert.equal(v1.token.transient, true);
  assert.ok(v1.transient.includes('verifierCode') && v1.transient.includes('vaultCode') && v1.transient.includes('token'));
  knobs.failCalls.length = 0;
  knobs.codeFails.length = 0;
  const [v2] = await rd.loadBonds([1n]);
  assert.ok(v2.verifierCode && v2.verifierCode.size > 0, 'the verifier code is read again');
  assert.ok(v2.vaultCode && v2.vaultCode.size > 0);
  assert.equal(v2.token.symbol, 'mUSD');
  assert.equal(v2.token.transient, false);
  assert.deepEqual(v2.transient, []);
  // and ANSWERS are still cached: a successful read is not repeated (code at a pinned block can not change)
  const calls = [];
  const rd2 = new RegistryReader({ batch: async (reqs) => { calls.push(reqs.length); return reqs.map(() => ({ ok: true, result: '0x6001' })); } }, REG);
  await rd2.codesFor(['0x' + '01'.repeat(20), '0x' + '02'.repeat(20)]);
  await rd2.codesFor(['0x' + '01'.repeat(20)]);
  assert.deepEqual(calls, [2], 'the second call is served from the cache');
});

test('leftover c: a REAL disagreement stays red and is never softened by the same logic (an answer that differs; a revert against a value)', async () => {
  const mk = (b) => new Sources([reader({ url: 'https://rpc-a.example', consts: { bondCount: 3 } }), reader({ url: 'https://rpc-b.example', consts: { bondCount: 3 }, ...b })]);
  // a different ANSWER for bond #1 (not the last bond): fine at connect, RED the moment the bond is opened, for the rest of the session
  const s = mk({ bondOverridesById: { 1: { principalAssets: 9_999_999n } } });
  assert.equal((await s.connect()).agreement.level, 'ok');
  await assert.rejects(s.loadBonds([1n]), S.SourceDisagreement);
  assert.equal(s.agreement.level, 'red');
  assert.equal(s.agreement.code, 'BOND_DISAGREE');
  assert.match(s.agreement.text, /different data for bond #1/);
  assert.match(s.agreement.text, /\bbond\b.* differ/);
  await assert.rejects(s.loadBonds([2n]), S.SourceDisagreement, 'stays red for the whole session: not even an honest bond is shown');
  // a REVERT on one side against a value on the other is an answer too: red as soon as the bond is compared (here: the last bond, at connect)
  for (const calls of [['getBond'], ['isChallenged'], ['slashableAssets']]) {
    const r = mk({ revertCalls: calls });
    const info = await r.connect();
    assert.equal(info.agreement.level, 'red', calls.join());
    assert.equal(info.agreement.code, 'LAST_BOND_DISAGREE', calls.join());
    await assert.rejects(r.loadBonds([1n]), S.SourceDisagreement, calls.join());
  }
  // and a revert on one side for a bond opened later is red per bond, not "unavailable"
  const knobs = { revertCalls: [] };
  const late = new Sources([reader({ url: 'https://rpc-a.example', consts: { bondCount: 3 } }), reader({ url: 'https://rpc-b.example', consts: { bondCount: 3 }, ...knobs })]);
  await late.connect();
  knobs.revertCalls.push('isChallenged');
  await assert.rejects(late.loadBonds([1n]), S.SourceDisagreement);
  assert.equal(late.agreement.code, 'BOND_DISAGREE');
});

test('leftover c: a part that could not be read never hides a real difference in a part that was compared (per bond)', async () => {
  const knobs = { failCalls: [] };
  const a = reader({ url: 'https://rpc-a.example', consts: { bondCount: 3 } });
  const b = reader({ url: 'https://rpc-b.example', consts: { bondCount: 3 }, ...knobs, bondOverridesById: { 1: { principalAssets: 9_999_999n } } });
  const s = new Sources([a, b]);
  await s.connect();
  knobs.failCalls.push('isChallenged'); // unreadable on b, while the bond struct differs
  await assert.rejects(s.loadBonds([1n]), S.SourceDisagreement);
  assert.equal(s.agreement.code, 'BOND_DISAGREE');
  assert.match(s.agreement.text, /\bbond\b.* differ/);
});

test('leftover c: a second endpoint whose whole batch fails (transport error) leaves the primary served, amber and unchecked; a primary failure still throws', async () => {
  const { RpcError } = await import('../js/rpc.js');
  const a = reader({ url: 'https://rpc-a.example', consts: { bondCount: 3 } });
  const b = reader({ url: 'https://rpc-b.example', consts: { bondCount: 3 } });
  const s = new Sources([a, b]);
  await s.connect();
  const realB = b.loadBonds.bind(b);
  b.loadBonds = async () => { throw new RpcError('network', 'offline'); };
  const [v] = await s.loadBonds([1n]);
  assert.equal(s.agreement.level, 'ok', 'a transport failure on one endpoint is not a lie');
  for (const p of ['bond', 'scs', 'slashable', 'challenged', 'verifierCode', 'vaultCode', 'token']) assert.ok(v.unchecked.includes(p), p);
  b.loadBonds = realB;
  const [again] = await s.loadBonds([1n]);
  assert.deepEqual(again.unchecked, [], 'retried on the next load');
  a.loadBonds = async () => { throw new RpcError('network', 'offline'); };
  await assert.rejects(s.loadBonds([1n]), /offline/);
  // a programming error on the second endpoint is not swallowed as "transient"
  a.loadBonds = Object.getPrototypeOf(a).loadBonds.bind(a);
  b.loadBonds = async () => { throw new TypeError('bug'); };
  await assert.rejects(s.loadBonds([1n]), TypeError);
});

test('leftover c: a view with unchecked parts raises PARTIAL_CROSS_CHECK (amber): detail banner, list chip and badge, never green', async () => {
  const { assessBond, FLAGS } = await import('../js/assess.js');
  const { badgeFor } = await import('../js/badge.js');
  assert.equal(FLAGS.PARTIAL_CROSS_CHECK.level, 'amber');
  const { hashCode } = await import('../js/registry.js');
  const tiers = parseTiers({
    version: 1, registries: [], vaults: [{ name: 'V', chainId: 31337, address: VAULT, source: 's', audited: false }],
    verifiers: [{ name: 'Fake', codehash: hashCode('0x60016000').hash, source: 's', audited: false }],
  });
  // a bond with nothing else wrong: the verifier is the one it pinned and the vault is worth its principal
  const { knobs, readers } = pair('b', { bondOverrides: { verifierCodehash: hashCode('0x60016000').hash, principalAssets: 900_000n } });
  const s = new Sources(readers);
  await s.connect();
  knobs.failCalls.push('survivalCapitalSeconds');
  const [view] = await s.loadBonds([1n]);
  view.assess = assessBond(tiers, 31337n, view);
  const f = view.assess.flags.find((x) => x.code === 'PARTIAL_CROSS_CHECK');
  assert.ok(f, JSON.stringify(view.assess.flags.map((x) => x.code)));
  assert.equal(f.level, 'amber');
  assert.match(f.text, /scs of this bond could not be read from one of the two RPC endpoints/);
  assert.match(f.text, /open the bond again to retry/);
  const conn = { level: 'green', reasons: [], age: { level: 'ok', text: '1s old' } };
  const b = badgeFor({ regAssess: { known: true }, view, bondId: 1n, source: { conn, hosts: ['a', 'b'], chainId: 31337n, registry: REG, block: 5n } });
  assert.equal(b.level, 'warn');
  assert.match(b.text, /NOT FULLY CROSS-CHECKED/);
  assert.ok(!b.text.includes('0 admin keys'), b.text);
  // fully compared: no flag
  knobs.failCalls.length = 0;
  const [ok] = await s.loadBonds([1n]);
  ok.assess = assessBond(tiers, 31337n, ok);
  assert.ok(!ok.assess.flags.some((x) => x.code === 'PARTIAL_CROSS_CHECK'));
});

test('a part that the endpoints answered differently is a red flag of the bond with its own text, not "could not be read"', () => {
  const tiers = parseTiers({ version: 1, registries: [], verifiers: [], vaults: [] });
  const bond = { state: 1n, vault: VAULT, verifierCodehash: '0x' + '11'.repeat(32) };
  const flags = (extra) => assessBond(tiers, 31337n, { bond, verifierCode: null, vaultCode: null, metrics: { liveKnown: false, drawdownBps: null }, ...extra }).flags;
  const of = (list, code) => list.find((f) => f.code === code);
  const both = flags({ unchecked: ['slashable', 'claim'], disputed: ['slashable'] });
  assert.equal(of(both, 'ENDPOINTS_DIFFER').level, 'red');
  assert.match(of(both, 'ENDPOINTS_DIFFER').text, /slashable not shown/);
  assert.match(of(both, 'VAULT_VIEW_FAILED').text, /the two RPC endpoints report different values/);
  assert.match(of(both, 'PARTIAL_CROSS_CHECK').text, /^NOT FULLY CROSS-CHECKED: claim of this bond/);
  assert.equal(of(flags({ unchecked: ['token'], disputed: ['token'] }), 'PARTIAL_CROSS_CHECK'), undefined);
  assert.equal(of(flags({ unchecked: ['token'] }), 'ENDPOINTS_DIFFER'), undefined);
  assert.match(of(flags({}), 'VAULT_VIEW_FAILED').text, /the vault reverted on convertToAssets/);
});
