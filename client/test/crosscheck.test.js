// crosscheck.test.js - L1: the connection headline is the first RED reason (reasons keep one documented order); L2: a transport
// or RPC error during the connect-time cross-check is "could not cross-check" (amber), only answers that DIFFER are red.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RegistryReader } from '../js/registry.js';
import { Sources, assessConnection } from '../js/sources.js';
import * as S from '../js/sources.js';
import { assessRegistry } from '../js/assess.js';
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
