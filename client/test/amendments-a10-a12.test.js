// amendments-a10-a12.test.js - unit and fake-DOM tests for research amendments A10, A11, A12 and SPEC 8.2:
//  * A10: SLASH_FEE_BPS / YIELD_FEE_BPS / MAX_TRANCHE_BPS reads + cross-check, computeHunterPayout exact _slash floor
//         rounding, bond-detail hunter net payout + deterrence trade-off display, no "verified"/"tested"/"safe up to" claims.
//  * A11: forcedInclusionSeconds tiers schema, unbondingProximity + UNBONDING_SOON flag parity across full client & badge,
//         forced-inclusion guidance in Hunt panel.
//  * A12: claimClass (A-D) & needsPublicData tiers schema + Phase-1 hardcoding + verifierSection display + unbonding tier note.
//  * SPEC 8.2: buildCommitBackup, classifyCommitStatus (all 5 states + exact contract boundaries), RegistryReader & Sources
//         getCommit two-endpoint cross-check + disagreement rejection, Hunt panel backup download, check-commit + resolveCommit
//         helper, custom-verifier diagnostic command, and secret non-leakage proofs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  STATE, BPS, DEFAULT_SLASH_FEE_BPS, DEFAULT_YIELD_FEE_BPS, DEFAULT_MAX_TRANCHE_BPS,
  DEFAULT_UNBOND_WARN_SECONDS, FORCED_INCLUSION_MARGIN_SECONDS, UNBONDING_LONG_TIER_SECONDS,
  computeMetrics, computeHunterPayout, unbondWarnThreshold, unbondingProximity, unbondingTierNote,
} from '../js/metrics.js';
import { parseTiers, TiersError, CLAIM_CLASSES, CLAIM_CLASS_LABELS, effectiveClaimMeta } from '../js/tiers.js';
import { assessBond, assessRegistry, FLAGS } from '../js/assess.js';
import { badgeFor, loadBadgeView } from '../js/badge.js';
import { RegistryReader, hashCode } from '../js/registry.js';
import { RpcError } from '../js/rpc.js';
import { AbiError } from '../js/abi.js';
import { Sources, SourceDisagreement, infoDigest, hostKey } from '../js/sources.js';
import {
  COMMIT_BACKUP_WARNING, buildCommitBackup, parseCommitLookupInput, classifyCommitStatus,
  proofDigestOf, commitHashLocal,
} from '../js/commit.js';
import { renderList, renderDetail, renderHunt, decorate, HUNT_PROTECTION_TEXT } from '../js/views.js';
import { downloadJson } from '../js/dom.js';
import { utf8ToBytes, bytesToHex } from '../js/bytes.js';
import { toChecksumAddress } from '../js/address.js';
import { fakeNode, word, strWord, REG, VAULT, VERIFIER, ASSET } from './helpers/fake-node.js';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';

const H1 = '0x' + '11'.repeat(32);
const H2 = '0x' + '22'.repeat(32);
const HUNTER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const SALT = '0x82a6dbd1516d4933d956e63722d1b1223c2fe8b8578a952deac84211056d69ce';
const PROOF = 'secret black swan preimage';
const tokens = { decimals: word(6), symbol: strWord('mUSD') };
const reader = (opts = {}) => new RegistryReader(fakeNode({ ...tokens, ...opts }), REG);
const shipped = JSON.parse(readFileSync(new URL('../tiers.json', import.meta.url), 'utf8'));
const shippedHash = (name) => shipped.verifiers.find((v) => v.name === name).codehash;

/* ------------------------------------------------------------------ A10: registry fee constants & cross-check */

test('A10: RegistryReader.connect reads SLASH_FEE_BPS, YIELD_FEE_BPS, MAX_TRANCHE_BPS; Sources cross-checks them', async () => {
  const rd = reader();
  const info = await rd.connect();
  assert.equal(info.slashFeeBps, 300n);
  assert.equal(info.yieldFeeBps, 1000n);
  assert.equal(info.maxTrancheBps, 1500n);

  // infoDigest changes when any of the 3 constants changes, and stays stable when omitted (backwards-compat)
  const d0 = infoDigest(info);
  assert.notEqual(infoDigest({ ...info, slashFeeBps: 301n }), d0);
  assert.notEqual(infoDigest({ ...info, yieldFeeBps: 1001n }), d0);
  assert.notEqual(infoDigest({ ...info, maxTrancheBps: 1501n }), d0);
  const { slashFeeBps, yieldFeeBps, maxTrancheBps, ...legacy } = info;
  void slashFeeBps; void yieldFeeBps; void maxTrancheBps;
  assert.equal(infoDigest(legacy), infoDigest({ ...legacy, slashFeeBps: null, yieldFeeBps: null, maxTrancheBps: null }));

  // Two endpoints disagreeing on any of the 3 constants -> RED STATE_DISAGREE
  for (const [optKey, fieldName] of [['slashFeeBps', 'slashFeeBps'], ['yieldFeeBps', 'yieldFeeBps'], ['maxTrancheBps', 'maxTrancheBps']]) {
    const s = new Sources([reader({ url: 'https://rpc-a.example' }), reader({ url: 'https://rpc-b.example', consts: { [optKey]: 999 } })]);
    const r = await s.connect();
    assert.equal(r.agreement.level, 'red', optKey);
    assert.equal(r.agreement.code, 'STATE_DISAGREE', optKey);
    assert.match(r.agreement.text, new RegExp(fieldName), optKey);
  }

  // Transient failure on one endpoint -> AMBER PARTIAL_CHECK (not red)
  for (const [fnName, fieldName] of [['SLASH_FEE_BPS', 'slashFeeBps'], ['YIELD_FEE_BPS', 'yieldFeeBps'], ['MAX_TRANCHE_BPS', 'maxTrancheBps']]) {
    const s = new Sources([reader({ url: 'https://rpc-a.example' }), reader({ url: 'https://rpc-b.example', failCalls: [fnName] })]);
    const r = await s.connect();
    assert.equal(r.agreement.level, 'amber', fnName);
    assert.equal(r.agreement.code, 'PARTIAL_CHECK', fnName);
    assert.deepEqual(r.agreement.caveats, ['CONSTANTS_UNAVAILABLE']);
    assert.match(r.agreement.text, new RegExp(fieldName));
  }
});

/* ------------------------------------------------------------------ A10: computeHunterPayout exact _slash floor arithmetic */

test('A10: computeHunterPayout mirrors PopperRegistry._slash exact floor arithmetic and rounding dust favors hunter', () => {
  assert.equal(BPS, 10000n);
  assert.equal(DEFAULT_SLASH_FEE_BPS, 300n);
  assert.equal(DEFAULT_YIELD_FEE_BPS, 1000n);
  assert.equal(DEFAULT_MAX_TRANCHE_BPS, 1500n);

  // 0% tranche: 97% hunter, 3% fee, 1.00x depth multiplier
  const zeroTranche = computeHunterPayout(1_000_000n, 300n, 0n);
  assert.deepEqual(zeroTranche, { fee: 30_000n, tranche: 0n, hunter: 970_000n, hunterBps: 9700n, depthMultiplierBps: 10000n });

  // 15% cap tranche: 82% hunter, 3% fee, 15% burned, depthMultiplier = 9700*10000/8200 = 11829n (+18.29%)
  const maxTranche = computeHunterPayout(1_000_000n, 300n, 1500n);
  assert.deepEqual(maxTranche, { fee: 30_000n, tranche: 150_000n, hunter: 820_000n, hunterBps: 8200n, depthMultiplierBps: 11829n });

  // Small / odd / huge values: exact floor division + conservation (fee + tranche + hunter === live)
  for (const live of [0n, 1n, 2n, 33n, 34n, 99n, 100n, 9999n, 10001n, 10n ** 30n + 7n]) {
    for (const tranche of [0n, 1n, 500n, 1500n]) {
      const r = computeHunterPayout(live, 300n, tranche);
      const wantFee = (live * 300n) / 10000n;
      const wantTranche = (live * tranche) / 10000n;
      assert.equal(r.fee, wantFee, `fee(${live}, ${tranche})`);
      assert.equal(r.tranche, wantTranche, `tranche(${live}, ${tranche})`);
      assert.equal(r.hunter, live - wantFee - wantTranche, `hunter(${live}, ${tranche})`);
      assert.equal(r.fee + r.tranche + r.hunter, live, 'exact conservation');
    }
  }
  // 1 wei: fee=0, tranche=0, hunter=1 (rounding dust favors hunter)
  assert.deepEqual(computeHunterPayout(1n, 300n, 1500n), { fee: 0n, tranche: 0n, hunter: 1n, hunterBps: 8200n, depthMultiplierBps: 11829n });
  // 33 wei at 300/500 bps: fee = 0, tranche = 1, hunter = 32
  assert.deepEqual(computeHunterPayout(33n, 300n, 500n), { fee: 0n, tranche: 1n, hunter: 32n, hunterBps: 9200n, depthMultiplierBps: 10543n });

  // Validation
  assert.throws(() => computeHunterPayout(-1n), TypeError);
  assert.throws(() => computeHunterPayout(100), TypeError);
  assert.throws(() => computeHunterPayout(100n, 10001n, 0n), RangeError);
  assert.throws(() => computeHunterPayout(100n, 9000n, 1500n), RangeError);
});

test('A10: bond detail renders Hunter net payout now, breakdown, deterrence trade-off, and no forbidden wording', async () => {
  await withFakeDom(async () => {
    const codeHash = hashCode('0x60016000').hash;
    const tiers = parseTiers({
      version: 1,
      registries: [],
      verifiers: [{ name: 'V', codehash: codeHash, source: 's', audited: false, claimKind: 'canary', claimClass: 'A', needsPublicData: false }],
      vaults: [{ name: 'Vault', chainId: 31337, address: VAULT, source: 's', audited: false }],
    });
    const run = async (bondOverrides, infoOverride = {}) => {
      const rd = reader({ bondOverrides: { verifierCodehash: codeHash, ...bondOverrides } });
      const info = { ...(await rd.connect()), ...infoOverride };
      const [v] = await rd.loadBonds([1n]);
      const ctx = { reader: rd, info, settings: { chainId: 31337n, registry: REG }, tiers, regAssess: { known: true, entry: null, flags: [] } };
      decorate(ctx, [v]);
      return textOf(renderDetail(ctx, v));
    };

    // With 15% tranche on 900,000 live (0.9 mUSD): hunter = 0.738 mUSD (82%), fee = 0.027 (3%), tranche = 0.135 (15%), +18.29% depth
    const withTranche = await run({ trancheBps: 1500n });
    assert.match(withTranche, /Hunter net payout now 0\.738 mUSD \(before gas and vault exit haircut\)/);
    assert.match(withTranche, /Hunter net share: 82% \(3% sink fee: 0\.027 mUSD, 15% burned tranche: 0\.135 mUSD\)/);
    assert.match(withTranche, /Deterrence trade-off:.*15% burned tranche.*lowers hunter net share from 97% to 82%.*\+18\.29%/);
    assert.doesNotMatch(withTranche, /\btested\b|\bsafe up to\b/i);

    // With 0% tranche: no deterrence trade-off note
    const noTranche = await run({ trancheBps: 0n });
    assert.match(noTranche, /Hunter net payout now 0\.873 mUSD \(before gas and vault exit haircut\)/);
    assert.match(noTranche, /Hunter net share: 97% \(3% sink fee: 0\.027 mUSD, 0% burned tranche: 0 mUSD\)/);
    assert.doesNotMatch(noTranche, /Deterrence trade-off/);

    // Mocked info without slashFeeBps falls back to 300n; explicit null says unavailable
    const fallback = await run({ trancheBps: 0n }, { slashFeeBps: undefined });
    assert.match(fallback, /Hunter net payout now 0\.873 mUSD/);
    const unreadable = await run({ trancheBps: 0n }, { slashFeeBps: null });
    assert.match(unreadable, /Hunter net payout now unavailable \(SLASH_FEE_BPS could not be read/);

    // Terminal state (FALSIFIED): does not show Hunter net payout now
    const closed = await run({ state: STATE.FALSIFIED, closedAt: 1000n });
    assert.doesNotMatch(closed, /Hunter net payout now/);
  });
});

/* ------------------------------------------------------------------ A11: forcedInclusionSeconds & UNBONDING_SOON */

test('A11: parseTiers validates optional forcedInclusionSeconds on registries[]', () => {
  const mk = (extra) => ({
    version: 1,
    registries: [{ name: 'Base', codehash: H1, chainId: 8453, address: REG, source: 's', audited: false, ...extra }],
    verifiers: [],
    vaults: [],
  });
  assert.equal(parseTiers(mk({})).registries[0].forcedInclusionSeconds, null);
  assert.equal(parseTiers(mk({ forcedInclusionSeconds: 43200 })).registries[0].forcedInclusionSeconds, 43200n);
  for (const bad of [0, -1, 1.5, '43200', null, true, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseTiers(mk({ forcedInclusionSeconds: bad })), TiersError, String(bad));
  }
});

test('A11: unbondWarnThreshold and unbondingProximity exact boundaries', () => {
  assert.equal(DEFAULT_UNBOND_WARN_SECONDS, 86400n);
  assert.equal(FORCED_INCLUSION_MARGIN_SECONDS, 3600n);
  assert.equal(unbondWarnThreshold(null), 86400n);
  assert.equal(unbondWarnThreshold(undefined), 86400n);
  assert.equal(unbondWarnThreshold(43200n), 46800n); // OP Stack 12h + 1h
  assert.equal(unbondWarnThreshold(86400n), 90000n); // Arbitrum 24h + 1h

  const active = { state: STATE.ACTIVE, unbondReadyAt: 0n, holdUntil: 0n };
  assert.deepEqual(unbondingProximity(active, 1000n), { soon: false, remainingSeconds: 0n, thresholdSeconds: 86400n });

  const ub = { state: STATE.UNBONDING, unbondReadyAt: 200_000n, holdUntil: 0n };
  // 1s outside threshold -> false
  assert.deepEqual(unbondingProximity(ub, 200_000n - 86401n), { soon: false, remainingSeconds: 86401n, thresholdSeconds: 86400n });
  // Exactly at threshold -> true
  assert.deepEqual(unbondingProximity(ub, 200_000n - 86400n), { soon: true, remainingSeconds: 86400n, thresholdSeconds: 86400n });
  // At exact unbondReadyAt (settleReady still false because settle needs strict `>`) -> true
  assert.deepEqual(unbondingProximity(ub, 200_000n), { soon: true, remainingSeconds: 0n, thresholdSeconds: 86400n });
  // 1s past unbondReadyAt with no holdback -> settleReady is true -> soon: false
  assert.deepEqual(unbondingProximity(ub, 200_001n), { soon: false, remainingSeconds: 0n, thresholdSeconds: 86400n });
  // Past unbondReadyAt while still held by holdUntil -> settleReady is false -> soon: true
  const held = { state: STATE.UNBONDING, unbondReadyAt: 200_000n, holdUntil: 205_000n };
  assert.deepEqual(unbondingProximity(held, 200_001n), { soon: true, remainingSeconds: 0n, thresholdSeconds: 86400n });
  assert.deepEqual(unbondingProximity(held, 205_000n), { soon: true, remainingSeconds: 0n, thresholdSeconds: 86400n });
  assert.deepEqual(unbondingProximity(held, 205_001n), { soon: false, remainingSeconds: 0n, thresholdSeconds: 86400n });
  // Custom threshold (13h = 46800s)
  assert.equal(unbondingProximity(ub, 200_000n - 46801n, 46800n).soon, false);
  assert.equal(unbondingProximity(ub, 200_000n - 46800n, 46800n).soon, true);
});

test('A11: UNBONDING_SOON flag parity across assessBond, renderList, renderDetail, and loadBadgeView/badgeFor', async () => {
  assert.deepEqual(FLAGS.UNBONDING_SOON, { level: 'amber', badge: 'UNBONDING SOON' });
  const regCodeHash = hashCode('0x6001600101').hash;
  const verCodeHash = hashCode('0x60016000').hash;
  // Pin registry with forcedInclusionSeconds = 43200 (12h -> threshold 13h = 46800s)
  const tiers = parseTiers({
    version: 1,
    registries: [{ name: 'Base Reg', codehash: regCodeHash, chainId: 31337, address: REG, source: 's', audited: false, forcedInclusionSeconds: 43200 }],
    verifiers: [{ name: 'Plain', codehash: verCodeHash, source: 's', audited: false }],
    vaults: [{ name: 'V', chainId: 31337, address: VAULT, source: 's', audited: false }],
  });

  const now = 100n + 86400n * 3n; // fakeNode default block timestamp
  const mkSources = (remaining) => new Sources([
    reader({ url: 'https://a.example', bondOverrides: { state: STATE.UNBONDING, unbondReadyAt: now + remaining, holdUntil: 0n, verifierCodehash: verCodeHash, principalAssets: 900_000n } }),
    reader({ url: 'https://b.example', bondOverrides: { state: STATE.UNBONDING, unbondReadyAt: now + remaining, holdUntil: 0n, verifierCodehash: verCodeHash, principalAssets: 900_000n } }),
  ]);

  // 14h remaining: outside 13h custom threshold (even though inside default 24h!) -> NO UNBONDING_SOON
  const sFar = mkSources(14n * 3600n);
  await sFar.connect();
  const vFar = await loadBadgeView(sFar, tiers, 31337n, 1n);
  assert.ok(!vFar.assess.flags.some((f) => f.code === 'UNBONDING_SOON'), 'uses pinned forcedInclusionSeconds + 1h = 13h');

  // 12h remaining: inside 13h custom threshold -> UNBONDING_SOON raised in both full client AND badge
  const sSoon = mkSources(12n * 3600n);
  const infoSoon = await sSoon.connect();
  const regAssess = assessRegistry(tiers, { chainId: 31337n, address: REG, code: infoSoon.registryCode });
  const vSoon = await loadBadgeView(sSoon, tiers, 31337n, 1n);
  const flag = vSoon.assess.flags.find((f) => f.code === 'UNBONDING_SOON');
  assert.ok(flag);
  assert.equal(flag.level, 'amber');
  assert.match(flag.text, /D16/);
  assert.match(flag.text, /settle\(\)/);

  const goodSource = { conn: { level: 'green', reasons: [], age: { level: 'ok', text: '1s old' } }, hosts: ['a', 'b'], chainId: 31337n, registry: REG, block: 5n };
  const b = badgeFor({ regAssess, view: vSoon, bondId: 1n, source: goodSource });
  assert.equal(b.level, 'warn');
  assert.match(b.text, /UNBONDING SOON/);
  assert.ok(!b.text.includes('0 admin keys'));

  // Full client list & detail views render the amber chip and warning banner
  await withFakeDom(async () => {
    const ctx = { reader: sSoon, info: infoSoon, settings: { chainId: 31337n, registry: REG }, tiers, regAssess };
    const [v] = decorate(ctx, await sSoon.loadBonds([1n]));
    const listText = textOf(renderList(ctx, [v], 1, 1, 1));
    const detailText = textOf(renderDetail(ctx, v));
    assert.match(listText, /UNBONDING SOON/);
    assert.match(detailText, /UNBONDING SOON/);
    assert.match(detailText, /NO holdback under D16/);
  });

  // Settle-ready (now > unbondReadyAt): UNBONDING_SOON is NOT raised
  const sReady = mkSources(-1n);
  await sReady.connect();
  const vReady = await loadBadgeView(sReady, tiers, 31337n, 1n);
  assert.equal(vReady.metrics.settleReady, true);
  assert.ok(!vReady.assess.flags.some((f) => f.code === 'UNBONDING_SOON'));
});

/* ------------------------------------------------------------------ A12: claimClass, needsPublicData, unbonding tier */

test('A12: tiers.json schema validates claimClass (A-D) and needsPublicData; Phase-1 defaults are hardcoded', () => {
  assert.deepEqual([...CLAIM_CLASSES], ['A', 'B', 'C', 'D']);
  for (const c of CLAIM_CLASSES) assert.ok(CLAIM_CLASS_LABELS[c].startsWith('Class ' + c));

  const mk = (extra) => ({
    version: 1, registries: [], vaults: [],
    verifiers: [{ name: 'Custom', codehash: H2, source: 's', audited: false, ...extra }],
  });
  assert.deepEqual([parseTiers(mk({})).verifiers[0].claimClass, parseTiers(mk({})).verifiers[0].needsPublicData], [null, false]);
  for (const c of CLAIM_CLASSES) {
    const e = parseTiers(mk({ claimClass: c, needsPublicData: true })).verifiers[0];
    assert.equal(e.claimClass, c);
    assert.equal(e.needsPublicData, true);
  }
  for (const bad of [{ claimClass: 'E' }, { claimClass: 'a' }, { claimClass: '' }, { claimClass: 1 }, { needsPublicData: 'yes' }, { needsPublicData: 1 }]) {
    assert.throws(() => parseTiers(mk(bad)), TiersError, JSON.stringify(bad));
  }

  // Shipped tiers.json: all 4 Phase-1 are Class A; only SignedReleaseFalsifier has needsPublicData: true
  const parsed = parseTiers(shipped);
  for (const v of parsed.verifiers) {
    assert.equal(v.claimClass, 'A', v.name);
    assert.equal(v.needsPublicData, v.name === 'SignedReleaseFalsifier', v.name);
  }

  // Hardcoded Phase-1 protection: tampered tiers.json cannot strip claimClass or SignedReleaseFalsifier.needsPublicData
  const srHash = shippedHash('SignedReleaseFalsifier');
  const tampered = parseTiers({
    version: 1, registries: [], vaults: [],
    verifiers: [{ name: 'SignedReleaseFalsifier', codehash: srHash, source: 's', audited: false, needsPublicData: false }],
  }).verifiers[0];
  assert.equal(tampered.claimClass, 'A');
  assert.equal(tampered.needsPublicData, true);
  assert.deepEqual(effectiveClaimMeta({ codehash: srHash }), { claimClass: 'A', needsPublicData: true });
});

test('A12: unbondingTierNote boundary at 30 days and verifierSection / renderDetail display', async () => {
  assert.equal(UNBONDING_LONG_TIER_SECONDS, 30n * 86400n);
  assert.equal(unbondingTierNote(14n * 86400n).tier, 'short');
  assert.equal(unbondingTierNote(30n * 86400n - 1n).tier, 'short');
  assert.equal(unbondingTierNote(30n * 86400n).tier, 'standard');
  assert.equal(unbondingTierNote(90n * 86400n).tier, 'standard');

  await withFakeDom(async () => {
    const srHash = shippedHash('SignedReleaseFalsifier');
    const canHash = shippedHash('CanaryPreimageFalsifier');
    const tiers = parseTiers(shipped);
    const renderWith = async (vHash, unbondingPeriod) => {
      const rd = reader({ bondOverrides: { verifierCodehash: vHash, unbondingPeriod } });
      const info = await rd.connect();
      const [v] = await rd.loadBonds([1n]);
      v.verifierCode = { hash: vHash, size: 100 };
      const ctx = { reader: rd, info, settings: { chainId: 31337n, registry: REG }, tiers, regAssess: { known: true, entry: null, flags: [] } };
      decorate(ctx, [v]);
      return textOf(renderDetail(ctx, v));
    };

    const srText = await renderWith(srHash, 14n * 86400n);
    assert.match(srText, /Claim class Class A \(digital deterministic, self-contained\)/);
    assert.match(srText, /Public data needed Yes \(needsPublicData\)/);
    assert.match(srText, /Short unbonding tier \(< 30 days\)/);

    const canText = await renderWith(canHash, 30n * 86400n);
    assert.match(canText, /Claim class Class A \(digital deterministic, self-contained\)/);
    assert.match(canText, /Public data needed No \(self-contained on-chain claimParams\)/);
    assert.match(canText, /Extended unbonding tier \(>= 30 days\)/);
  });
});

/* ------------------------------------------------------------------ SPEC 8.2: buildCommitBackup & classifyCommitStatus */

test('SPEC 8.2: buildCommitBackup returns deterministic JSON-serialisable backup with exact warning', () => {
  const proof = utf8ToBytes(PROOF);
  const proofDigest = proofDigestOf(proof, SALT);
  const commitHash = commitHashLocal({ chainId: 8453n, registry: REG, bondId: 42n, hunter: HUNTER, proofDigest, salt: SALT });
  const a = buildCommitBackup({ chainId: 8453n, registry: REG, bondId: 42n, hunter: HUNTER, proof, salt: SALT, proofDigest, commitHash });
  const b = buildCommitBackup({ chainId: 8453n, registry: REG, bondId: 42n, hunter: HUNTER, proof, salt: SALT });
  assert.deepEqual(a, b, 'deterministic even when digest/commitHash omitted');
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(a.warning, 'KEEP SECRET UNTIL REVEAL - never upload or send to an RPC');
  assert.equal(a.warning, COMMIT_BACKUP_WARNING);
  assert.equal(a.chainId, '8453');
  assert.equal(a.bondId, '42');
  assert.equal(a.registry, toChecksumAddress(REG));
  assert.equal(a.hunter, HUNTER);
  assert.equal(a.proofHex, bytesToHex(proof));
  assert.equal(a.salt, SALT);
  assert.equal(a.proofDigest, proofDigest);
  assert.equal(a.commitHash, commitHash);
  assert.throws(() => buildCommitBackup({ chainId: 1n, registry: REG, bondId: 1n, hunter: HUNTER, proof: 'not bytes', salt: SALT }), TypeError);
  assert.throws(() => buildCommitBackup({ chainId: 1n, registry: '0x12', bondId: 1n, hunter: HUNTER, proof, salt: SALT }), TypeError);
});

test('SPEC 8.2: classifyCommitStatus covers all 5 states and exact PopperRegistry boundary seconds', () => {
  const commitMaturity = 600n;
  const revealWindow = 86400n;
  const committedAt = 10_000n;
  const maturesAt = committedAt + commitMaturity; // 10,600
  const deadline = maturesAt + revealWindow;      // 97,000
  const commit = { bondId: 3n, deposit: 10n ** 16n, committedAt };
  const openBond = { closedAt: 0n };

  // 1. NOT_FOUND
  for (const c of [null, { bondId: 0n, deposit: 0n, committedAt: 0n }]) {
    const r = classifyCommitStatus({ commit: c, bond: openBond, commitMaturity, revealWindow, verifierChanged: false, nowSeconds: 50_000n });
    assert.equal(r.status, 'NOT_FOUND');
    assert.equal(r.maturesAt, null);
    assert.equal(r.deadline, null);
    assert.equal(r.canResolve, false);
  }

  // 2. MATURING (now < maturesAt, strict)
  for (const now of [committedAt, maturesAt - 1n]) {
    const r = classifyCommitStatus({ commit, bond: openBond, commitMaturity, revealWindow, verifierChanged: false, nowSeconds: now });
    assert.equal(r.status, 'MATURING', 'now=' + now);
    assert.equal(r.maturesAt, maturesAt);
    assert.equal(r.deadline, deadline);
    assert.equal(r.canResolve, false);
  }

  // 3. REVEALABLE (maturesAt <= now <= deadline, BOTH endpoints inclusive!)
  for (const now of [maturesAt, maturesAt + 1000n, deadline]) {
    const r = classifyCommitStatus({ commit, bond: openBond, commitMaturity, revealWindow, verifierChanged: false, nowSeconds: now });
    assert.equal(r.status, 'REVEALABLE', 'now=' + now);
    assert.equal(r.canResolve, false);
  }

  // 4. FORFEITABLE (now > deadline, strict `>`, and bond did not close inside window)
  const forfeited = classifyCommitStatus({ commit, bond: openBond, commitMaturity, revealWindow, verifierChanged: false, nowSeconds: deadline + 1n });
  assert.equal(forfeited.status, 'FORFEITABLE');
  assert.equal(forfeited.canResolve, true);

  // Bond closed AFTER deadline (closedAt == deadline + 1): NOT closedInWindow -> FORFEITABLE!
  const closedLate = classifyCommitStatus({ commit, bond: { closedAt: deadline + 1n }, commitMaturity, revealWindow, verifierChanged: false, nowSeconds: deadline + 10n });
  assert.equal(closedLate.status, 'FORFEITABLE');
  assert.equal(closedLate.canResolve, true);

  // 5. REFUNDABLE: closedAt != 0 && closedAt <= deadline (inclusive at exact deadline, regardless of now!)
  for (const [closedAt, now] of [[committedAt + 10n, maturesAt - 1n], [deadline, deadline], [deadline, deadline + 1000n]]) {
    const r = classifyCommitStatus({ commit, bond: { closedAt }, commitMaturity, revealWindow, verifierChanged: false, nowSeconds: now });
    assert.equal(r.status, 'REFUNDABLE', `closedAt=${closedAt}, now=${now}`);
    assert.equal(r.canResolve, true);
  }

  // 5b. REFUNDABLE: verifierChanged === true (even if bond is still open and regardless of maturing/expired!)
  for (const now of [committedAt + 1n, maturesAt + 1n, deadline + 100n]) {
    const r = classifyCommitStatus({ commit, bond: openBond, commitMaturity, revealWindow, verifierChanged: true, nowSeconds: now });
    assert.equal(r.status, 'REFUNDABLE', 'verifierChanged at now=' + now);
    assert.equal(r.canResolve, true);
  }
});

/* ------------------------------------------------------------------ SPEC 8.2: getCommit two-endpoint cross-check */

test('SPEC 8.2: RegistryReader & Sources getCommit cross-check and reject disagreement with SourceDisagreement', async () => {
  const hash = '0x' + '55'.repeat(32);
  const key = HUNTER.toLowerCase() + ':' + hash;
  const recA = { bondId: 3n, deposit: 10n ** 16n, committedAt: 1000n };
  const recB = { bondId: 3n, deposit: 10n ** 16n, committedAt: 1001n };

  // Two agreeing endpoints
  const ok = new Sources([
    reader({ url: 'https://rpc-a.example', commits: { [key]: recA } }),
    reader({ url: 'https://rpc-b.example', commits: { [key]: recA } }),
  ]);
  await ok.connect();
  assert.deepEqual(await ok.getCommit(HUNTER.toLowerCase(), hash), recA);

  // Unknown commit returns zeros cleanly
  assert.deepEqual(await ok.getCommit(HUNTER.toLowerCase(), '0x' + '66'.repeat(32)), { bondId: 0n, deposit: 0n, committedAt: 0n });

  // Two disagreeing endpoints -> SourceDisagreement + session turns RED
  const bad = new Sources([
    reader({ url: 'https://rpc-a.example', commits: { [key]: recA } }),
    reader({ url: 'https://rpc-b.example', commits: { [key]: recB } }),
  ]);
  await bad.connect();
  await assert.rejects(bad.getCommit(HUNTER.toLowerCase(), hash), SourceDisagreement);
  assert.equal(bad.agreement.level, 'red');
  assert.equal(bad.agreement.code, 'COMMIT_RECORD_DISAGREE');
  // Stays red on subsequent calls
  await assert.rejects(bad.getCommit(HUNTER.toLowerCase(), hash), SourceDisagreement);
});

/* ------------------------------------------------------------------ SPEC 8.2 & A11: Hunt panel UX & secret non-leakage */

test('A11 & SPEC 8.2: Hunt panel backup download, getCommit lookup + resolveCommit, verifier probe, forced-inclusion guidance, and zero secret leakage', async () => {
  const proofBytes = utf8ToBytes(PROOF);
  const realDigest = proofDigestOf(proofBytes, SALT);
  const realCommit = commitHashLocal({ chainId: 31337n, registry: REG, bondId: 3n, hunter: HUNTER.toLowerCase(), proofDigest: realDigest, salt: SALT });
  const rpcLog = [];
  const rec = { bondId: 3n, deposit: 10n ** 16n, committedAt: 10_000n };

  const spyReader = {
    commitHashOnChain: async (bondId, hunter, digest, salt) => {
      rpcLog.push({ method: 'commitHashOf', bondId: bondId.toString(), hunter, digest, salt });
      return commitHashLocal({ chainId: 31337n, registry: REG, bondId, hunter, proofDigest: digest, salt });
    },
    getCommit: async (hunter, commitHash) => {
      rpcLog.push({ method: 'getCommit', hunter, commitHash });
      return commitHash === realCommit ? rec : { bondId: 0n, deposit: 0n, committedAt: 0n };
    },
    loadBonds: async ([id]) => {
      rpcLog.push({ method: 'loadBonds', id: id.toString() });
      return [{ id, bond: { closedAt: 0n, verifierCodehash: H1 }, verifierCode: { hash: H1, size: 10 } }];
    },
  };

  await withFakeDom(async () => {
    // Spy Blob / URL.createObjectURL to inspect local JSON backup download
    let downloadedBlob = null;
    let revokedUrl = null;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = (blob) => { downloadedBlob = blob; return 'blob:test-local'; };
    URL.revokeObjectURL = (u) => { revokedUrl = u; };
    try {
      const ctx = {
        reader: spyReader,
        settings: { chainId: 31337n, registry: REG },
        info: { commitMaturity: 600n, revealWindow: 86400n, block: { timestamp: 10_000n + 600n + 86400n + 5n } }, // past deadline -> FORFEITABLE
        regAssess: { known: true, entry: { forcedInclusionSeconds: 43200n }, flags: [] },
      };
      const root = renderHunt(ctx, { bondId: 3n, deposit: 10n ** 16n, verifier: VERIFIER, claimParams: '0x' + 'aa'.repeat(32) });
      const byId = (id) => findAll(root, (n) => n.attrs.id === id)[0];
      const rootText = textOf(root);

      // A11 forced-inclusion guidance + pinned forcedInclusionSeconds shown
      assert.match(HUNT_PROTECTION_TEXT.forcedInclusion, /L1 forced inclusion is safe for commits/);
      assert.match(HUNT_PROTECTION_TEXT.forcedInclusion, /unsafe for reveals/);
      assert.match(HUNT_PROTECTION_TEXT.forcedInclusion, /Contract-wallet sender aliasing on forced paths is unverified/);
      assert.ok(rootText.includes(HUNT_PROTECTION_TEXT.forcedInclusion));
      assert.match(rootText, /Pinned registry forced-inclusion delay: 12h 00m/);

      // Custom verifier probe command + warnings
      assert.match(rootText, new RegExp('cast call ' + toChecksumAddress(VERIFIER) + ' "isFalsified\\(bytes,bytes\\)\\(bool\\)" 0x' + 'aa'.repeat(32) + ' <dummyProofHex> --from ' + toChecksumAddress(REG)));
      assert.match(rootText, /local fork.*dummy proof/);
      assert.match(rootText, /never send a real proof to a third-party RPC/);
      assert.match(rootText, /necessary-not-sufficient/);

      // Check-commit sub-section has ONLY bond id, hunter and commitHash inputs (no proof/salt inputs!)
      const checkForm = findAll(root, (n) => n.attrs.class === 'commit-check-form')[0];
      const checkInputs = findAll(checkForm, (n) => n.tag === 'input' || n.tag === 'textarea');
      assert.deepEqual(checkInputs.map((i) => i.attrs.id), ['hc-bond', 'hc-hunter', 'hc-hash']);

      // Compute + cross-check + download backup
      byId('h-bond').value = '3';
      byId('h-hunter').value = HUNTER;
      byId('h-proof').value = PROOF;
      byId('h-salt').value = SALT;
      const crossBtn = findAll(root, (n) => n.tag === 'button' && n.text === 'Compute and cross-check with registry')[0];
      await crossBtn.listeners.click[0]();

      // Click Download commitment backup (JSON): zero extra RPC calls, valid JSON backup
      const callsBeforeDownload = rpcLog.length;
      const dlBtn = findAll(root, (n) => n.tag === 'button' && n.text === 'Download commitment backup (JSON)')[0];
      assert.ok(dlBtn, 'Download commitment backup (JSON) button exists');
      dlBtn.listeners.click[0]();
      assert.equal(rpcLog.length, callsBeforeDownload, 'downloading backup makes zero network/RPC calls');
      assert.ok(downloadedBlob instanceof Blob);
      const parsedBackup = JSON.parse(await downloadedBlob.text());
      assert.equal(parsedBackup.warning, COMMIT_BACKUP_WARNING);
      assert.equal(parsedBackup.proofHex, bytesToHex(proofBytes));
      assert.equal(parsedBackup.salt, SALT);
      assert.equal(parsedBackup.proofDigest, realDigest);
      assert.equal(parsedBackup.commitHash, realCommit);
      void revokedUrl;

      // Check existing on-chain commit (FORFEITABLE -> shows resolveCommit cast command)
      byId('hc-hunter').value = HUNTER;
      byId('hc-hash').value = realCommit;
      await fire(checkForm, 'submit');
      const hcText = textOf(byId('hc-out'));
      assert.match(hcText, /FORFEITABLE/);
      assert.match(hcText, new RegExp('cast send ' + toChecksumAddress(REG) + ' "resolveCommit\\(uint256,address,bytes32\\)" 3 ' + HUNTER + ' ' + realCommit));

      // Check unknown commit -> NOT_FOUND, no resolveCommit command
      byId('hc-hash').value = '0x' + '99'.repeat(32);
      await fire(checkForm, 'submit');
      const nfText = textOf(byId('hc-out'));
      assert.match(nfText, /NOT_FOUND/);
      assert.doesNotMatch(nfText, /resolveCommit/);

      // Bad checksum on lookup hunter -> rejected without printing corrected address
      const badLookup = parseCommitLookupInput({ hunter: HUNTER.replace('C518', 'c518'), commitHash: realCommit });
      assert.equal(badLookup.ok, false);
      assert.ok(!badLookup.error.includes(HUNTER));

      // SECURITY PROOF: real proof, real salt, and real proofDigest NEVER appeared in ANY RPC call!
      const serializedLog = JSON.stringify(rpcLog).toLowerCase();
      assert.ok(!serializedLog.includes(bytesToHex(proofBytes).slice(2)), 'real proof never sent to RPC');
      assert.ok(!serializedLog.includes(SALT.slice(2)), 'real salt never sent to RPC');
      assert.ok(!serializedLog.includes(realDigest.slice(2)), 'real proofDigest never sent to RPC');
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});

test('SPEC 8.2: Check-commit surfaces SourceDisagreement as a red error banner', async () => {
  const hash = '0x' + '55'.repeat(32);
  const key = HUNTER.toLowerCase() + ':' + hash;
  const s = new Sources([
    reader({ url: 'https://a.example', commits: { [key]: { bondId: 1n, deposit: 10n ** 16n, committedAt: 1000n } } }),
    reader({ url: 'https://b.example', commits: { [key]: { bondId: 1n, deposit: 10n ** 16n, committedAt: 2000n } } }),
  ]);
  const info = await s.connect();
  await withFakeDom(async () => {
    const root = renderHunt({ reader: s, info, settings: { chainId: 31337n, registry: REG }, regAssess: { known: true, entry: null, flags: [] } });
    const byId = (id) => findAll(root, (n) => n.attrs.id === id)[0];
    byId('hc-hunter').value = HUNTER;
    byId('hc-hash').value = hash;
    const checkForm = findAll(root, (n) => n.attrs.class === 'commit-check-form')[0];
    await fire(checkForm, 'submit');
    const out = byId('hc-out');
    assert.match(textOf(out), /two RPC endpoints returned different commit records/);
    assert.ok(findAll(out, (n) => (n.attrs.class || '').includes('banner-red')).length >= 1, 'disagreement shown as red banner');
  });
});

test('SPEC 8.2: Check-commit UI renders MATURING, REVEALABLE, and REFUNDABLE phases accurately', async () => {
  const hash = '0x' + '77'.repeat(32);
  const committedAt = 10_000n;
  const maturesAt = committedAt + 600n;
  const runPhase = async ({ now, closedAt = 0n, verifierHash = H1 }) => {
    const spyReader = {
      getCommit: async () => ({ bondId: 5n, deposit: 10n ** 16n, committedAt }),
      loadBonds: async () => [{ id: 5n, bond: { closedAt, verifierCodehash: H1 }, verifierCode: { hash: verifierHash, size: 10 } }],
    };
    let text = '';
    await withFakeDom(async () => {
      const root = renderHunt({
        reader: spyReader,
        settings: { chainId: 31337n, registry: REG },
        info: { commitMaturity: 600n, revealWindow: 86400n, block: { timestamp: now } },
        regAssess: { known: true, entry: null, flags: [] },
      });
      const byId = (id) => findAll(root, (n) => n.attrs.id === id)[0];
      byId('hc-hunter').value = HUNTER;
      byId('hc-hash').value = hash;
      await fire(findAll(root, (n) => n.attrs.class === 'commit-check-form')[0], 'submit');
      text = textOf(byId('hc-out'));
    });
    return text;
  };

  const maturing = await runPhase({ now: maturesAt - 1n });
  assert.match(maturing, /MATURING/);
  assert.doesNotMatch(maturing, /resolveCommit/);

  const revealable = await runPhase({ now: maturesAt });
  assert.match(revealable, /REVEALABLE/);
  assert.doesNotMatch(revealable, /resolveCommit/);

  const refundableClosed = await runPhase({ now: maturesAt + 10n, closedAt: maturesAt + 5n });
  assert.match(refundableClosed, /REFUNDABLE/);
  assert.match(refundableClosed, new RegExp('cast send ' + toChecksumAddress(REG) + ' "resolveCommit\\(uint256,address,bytes32\\)" 5 ' + HUNTER + ' ' + hash));

  const refundableVerifier = await runPhase({ now: committedAt + 1n, verifierHash: H2 });
  assert.match(refundableVerifier, /REFUNDABLE/);
  assert.match(refundableVerifier, /verifier code changed/);
  assert.match(refundableVerifier, /resolveCommit\(uint256,address,bytes32\)/);
});

/* ------------------------------------------------------------------ Audit Regression Tests: H3, H4, M1, M3, L4, I2 */

test('Audit H3: Sources.commitHashOnChain and getCommit use allSettled, flag value-vs-revert/AbiError RED, stay non-RED on transient, and reject when already RED', async () => {
  const hash = '0x' + '55'.repeat(32);
  const rec = { bondId: 2n, deposit: 10n ** 16n, committedAt: 1000n };

  const mkReader = (url, overrides) => {
    const r = reader({ url });
    Object.assign(r, overrides);
    return r;
  };

  for (const [method, invoke, code] of [
    ['commitHashOnChain', (s) => s.commitHashOnChain(1n, HUNTER.toLowerCase(), H1, SALT), 'COMMIT_DISAGREE'],
    ['getCommit', (s) => s.getCommit(HUNTER.toLowerCase(), hash), 'COMMIT_RECORD_DISAGREE'],
  ]) {
    const goodValue = method === 'commitHashOnChain' ? hash : rec;

    // 1. Value vs RpcError('revert') -> RED SourceDisagreement
    const sRev = new Sources([
      mkReader('https://a.example', { [method]: async () => goodValue }),
      mkReader('https://b.example', { [method]: async () => { throw new RpcError('revert', 'execution reverted', '0x'); } }),
    ]);
    await sRev.connect();
    await assert.rejects(invoke(sRev), SourceDisagreement, `${method}: value vs revert`);
    assert.equal(sRev.agreement.level, 'red', `${method}: value vs revert turns RED`);
    assert.equal(sRev.agreement.code, code);
    // Already RED -> immediately throws SourceDisagreement without calling endpoints again
    let calledAfterRed = false;
    sRev.active[0][method] = async () => { calledAfterRed = true; return goodValue; };
    sRev.active[1][method] = async () => { calledAfterRed = true; return goodValue; };
    await assert.rejects(invoke(sRev), SourceDisagreement, `${method}: stays RED`);
    assert.equal(calledAfterRed, false, `${method}: already-RED guard short-circuits`);

    // 2. Value vs AbiError -> RED SourceDisagreement
    const sAbi = new Sources([
      mkReader('https://a.example', { [method]: async () => goodValue }),
      mkReader('https://b.example', { [method]: async () => { throw new AbiError('short', 'truncated'); } }),
    ]);
    await sAbi.connect();
    await assert.rejects(invoke(sAbi), SourceDisagreement, `${method}: value vs AbiError`);
    assert.equal(sAbi.agreement.level, 'red');
    assert.equal(sAbi.agreement.code, code);

    // 3. RpcError('revert') vs AbiError -> RED SourceDisagreement
    const sRevAbi = new Sources([
      mkReader('https://a.example', { [method]: async () => { throw new RpcError('revert', 'execution reverted', '0x'); } }),
      mkReader('https://b.example', { [method]: async () => { throw new AbiError('short', 'truncated'); } }),
    ]);
    await sRevAbi.connect();
    await assert.rejects(invoke(sRevAbi), SourceDisagreement, `${method}: revert vs AbiError`);
    assert.equal(sRevAbi.agreement.level, 'red');
    assert.equal(sRevAbi.agreement.code, code);

    // 4. Value vs transient RpcError ('network' / 'timeout' / 'rpc') -> throws transient, stays non-RED
    for (const kind of ['network', 'timeout', 'rpc']) {
      const sTr = new Sources([
        mkReader('https://a.example', { [method]: async () => goodValue }),
        mkReader('https://b.example', { [method]: async () => { throw new RpcError(kind, 'transient ' + kind); } }),
      ]);
      await sTr.connect();
      await assert.rejects(invoke(sTr), (e) => e instanceof RpcError && e.kind === kind && !(e instanceof SourceDisagreement), `${method}: transient ${kind}`);
      assert.equal(sTr.agreement.level, 'ok', `${method}: transient ${kind} does not turn RED`);
    }

    // 5. Both endpoints revert -> throws RpcError('revert'), stays non-RED
    const sBothRev = new Sources([
      mkReader('https://a.example', { [method]: async () => { throw new RpcError('revert', 'reverted', '0x'); } }),
      mkReader('https://b.example', { [method]: async () => { throw new RpcError('revert', 'reverted', '0x'); } }),
    ]);
    await sBothRev.connect();
    await assert.rejects(invoke(sBothRev), (e) => e instanceof RpcError && e.kind === 'revert' && !(e instanceof SourceDisagreement), `${method}: both revert`);
    assert.equal(sBothRev.agreement.level, 'ok', `${method}: both reverting is not a disagreement`);
  }
});

test('Audit H3: renderHunt crossCheck & checkCommit call onDisagreement and render red RPC DISAGREE banner; app.js wires onDisagreement -> renderStatus', async () => {
  const appSrc = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(appSrc, /onDisagreement\s*:\s*\(\)\s*=>\s*\{[\s\S]*?renderStatus\(\)/, 'app.js wires onDisagreement to renderStatus()');

  const hash = '0x' + '55'.repeat(32);
  let disagreeCalls = 0;
  const disagreeReader = {
    commitHashOnChain: async () => { throw new SourceDisagreement('commit hashes differ', { level: 'red', code: 'COMMIT_DISAGREE' }); },
    getCommit: async () => { throw new SourceDisagreement('commit records differ', { level: 'red', code: 'COMMIT_RECORD_DISAGREE' }); },
  };

  await withFakeDom(async () => {
    const root = renderHunt({
      reader: disagreeReader,
      settings: { chainId: 31337n, registry: REG },
      info: { commitMaturity: 600n, revealWindow: 86400n, block: { timestamp: 20_000n } },
      regAssess: { known: true, entry: null, flags: [] },
      onDisagreement: () => { disagreeCalls++; },
    });
    const byId = (id) => findAll(root, (n) => n.attrs.id === id)[0];

    // 1. crossCheck throws SourceDisagreement -> calls onDisagreement, renders banner-red + chip-red "RPC DISAGREE"
    byId('h-bond').value = '1';
    byId('h-hunter').value = HUNTER;
    byId('h-proof').value = PROOF;
    byId('h-salt').value = SALT;
    const crossBtn = findAll(root, (n) => n.tag === 'button' && n.text === 'Compute and cross-check with registry')[0];
    await crossBtn.listeners.click[0]();
    assert.equal(disagreeCalls, 1, 'crossCheck calls onDisagreement');
    const hOut = byId('h-out');
    assert.ok(findAll(hOut, (n) => (n.attrs.class || '').includes('banner-red')).length >= 1, 'crossCheck renders banner-red');
    assert.ok(findAll(hOut, (n) => (n.attrs.class || '').includes('chip-red') && n.text === 'RPC DISAGREE').length === 1, 'crossCheck renders red RPC DISAGREE chip');
    assert.doesNotMatch(textOf(hOut), /CHECK FAILED/);

    // 2. checkCommit throws SourceDisagreement -> calls onDisagreement, renders banner-red + chip-red "RPC DISAGREE"
    byId('hc-hunter').value = HUNTER;
    byId('hc-hash').value = hash;
    await fire(findAll(root, (n) => n.attrs.class === 'commit-check-form')[0], 'submit');
    assert.equal(disagreeCalls, 2, 'checkCommit calls onDisagreement');
    const hcOut = byId('hc-out');
    assert.ok(findAll(hcOut, (n) => (n.attrs.class || '').includes('banner-red')).length >= 1, 'checkCommit renders banner-red');
    assert.ok(findAll(hcOut, (n) => (n.attrs.class || '').includes('chip-red') && n.text === 'RPC DISAGREE').length === 1, 'checkCommit renders red RPC DISAGREE chip');
    assert.doesNotMatch(textOf(hcOut), /CHECK FAILED/);
  });
});

test('Audit H4: checkCommit fails closed on missing bond or verifierCode, reloads incomplete preset.view, and flags unchecked critical parts', async () => {
  const hash = '0x' + '88'.repeat(32);
  const committedAt = 10_000n;
  const pastDeadline = committedAt + 600n + 86400n + 100n; // would wrongly classify FORFEITABLE if bond/verifierCode missing

  // 1. loadBonds returns bond: null -> fail closed (amber retry banner + raw commit fields, NO FORFEITABLE / resolveCommit)
  for (const [label, returnedView] of [
    ['bond null', { id: 7n, bond: null, verifierCode: { hash: H1, size: 10 } }],
    ['verifierCode null', { id: 7n, bond: { closedAt: 0n, verifierCodehash: H1 }, verifierCode: null }],
  ]) {
    await withFakeDom(async () => {
      const root = renderHunt({
        reader: {
          getCommit: async () => ({ bondId: 7n, deposit: 10n ** 16n, committedAt }),
          loadBonds: async () => [returnedView],
        },
        settings: { chainId: 31337n, registry: REG },
        info: { commitMaturity: 600n, revealWindow: 86400n, block: { timestamp: pastDeadline } },
        regAssess: { known: true, entry: null, flags: [] },
      });
      const byId = (id) => findAll(root, (n) => n.attrs.id === id)[0];
      byId('hc-hunter').value = HUNTER;
      byId('hc-hash').value = hash;
      await fire(findAll(root, (n) => n.attrs.class === 'commit-check-form')[0], 'submit');
      const hcOut = byId('hc-out');
      const txt = textOf(hcOut);
      assert.match(txt, /Cannot verify commit status: bond state or verifier code could not be read \(transient RPC error\); retry before acting\./, label);
      assert.ok(findAll(hcOut, (n) => (n.attrs.class || '').includes('banner-amber')).length >= 1, label);
      assert.match(txt, /#7/, `${label}: raw bondId shown`);
      assert.match(txt, /0\.01 \(native token\) \(raw 10000000000000000 wei\)/, `${label}: raw deposit shown`);
      assert.match(txt, /10000/, `${label}: raw committedAt shown`);
      assert.doesNotMatch(txt, /FORFEITABLE|REVEALABLE|MATURING|REFUNDABLE|resolveCommit/, `${label}: must not misclassify`);
    });
  }

  // 2. preset.view with verifierCode: null MUST trigger loadBonds reload (not blindly trust preset.view)
  await withFakeDom(async () => {
    let reloadedIds = null;
    const root = renderHunt(
      {
        reader: {
          getCommit: async () => ({ bondId: 7n, deposit: 10n ** 16n, committedAt }),
          loadBonds: async (ids) => {
            reloadedIds = ids;
            // Fresh read reveals verifier code changed -> REFUNDABLE!
            return [{ id: 7n, bond: { closedAt: 0n, verifierCodehash: H1 }, verifierCode: { hash: H2, size: 10 }, unchecked: [] }];
          },
        },
        settings: { chainId: 31337n, registry: REG },
        info: { commitMaturity: 600n, revealWindow: 86400n, block: { timestamp: pastDeadline } },
        regAssess: { known: true, entry: null, flags: [] },
      },
      { view: { id: 7n, bond: { closedAt: 0n, verifierCodehash: H1 }, verifierCode: null } },
    );
    const byId = (id) => findAll(root, (n) => n.attrs.id === id)[0];
    byId('hc-hunter').value = HUNTER;
    byId('hc-hash').value = hash;
    await fire(findAll(root, (n) => n.attrs.class === 'commit-check-form')[0], 'submit');
    assert.deepEqual(reloadedIds, [7n], 'incomplete preset.view forces fresh loadBonds');
    const txt = textOf(byId('hc-out'));
    assert.match(txt, /REFUNDABLE/, 'fresh loadBonds detects changed verifier -> REFUNDABLE instead of FORFEITABLE');
  });

  // 3. loadedView with unchecked: ['bond'] or ['verifierCode'] displays amber NOT FULLY CROSS-CHECKED warning banner
  for (const part of ['bond', 'verifierCode']) {
    await withFakeDom(async () => {
      let retried = false;
      const root = renderHunt(
        {
          reader: {
            getCommit: async () => ({ bondId: 7n, deposit: 10n ** 16n, committedAt }),
            loadBonds: async () => {
              retried = true;
              return [{ id: 7n, bond: { closedAt: 0n, verifierCodehash: H1 }, verifierCode: { hash: H1, size: 10 }, unchecked: [part] }];
            },
          },
          settings: { chainId: 31337n, registry: REG },
          info: { commitMaturity: 600n, revealWindow: 86400n, block: { timestamp: committedAt + 700n } },
          regAssess: { known: true, entry: null, flags: [] },
        },
        { view: { id: 7n, bond: { closedAt: 0n, verifierCodehash: H1 }, verifierCode: { hash: H1, size: 10 }, unchecked: [part] } },
      );
      const byId = (id) => findAll(root, (n) => n.attrs.id === id)[0];
      byId('hc-hunter').value = HUNTER;
      byId('hc-hash').value = hash;
      await fire(findAll(root, (n) => n.attrs.class === 'commit-check-form')[0], 'submit');
      assert.equal(retried, true, `${part}: unchecked preset.view retries loadBonds`);
      const hcOut = byId('hc-out');
      const txt = textOf(hcOut);
      assert.match(txt, /NOT FULLY CROSS-CHECKED/, part);
      assert.match(txt, new RegExp(part), part);
      assert.match(txt, /REVEALABLE/, `${part}: status still shown alongside warning`);
      assert.ok(findAll(hcOut, (n) => (n.attrs.class || '').includes('banner-amber')).length >= 1, part);
    });
  }
});

test('Audit M1: hostKey normalises trailing DNS dots, omits non-loopback ports, decodes IPv4-mapped IPv6, and collapses loopback aliases', () => {
  assert.equal(hostKey('https://rpc.example.com/a'), hostKey('https://rpc.example.com./b'));
  assert.equal(hostKey('https://rpc.example.com:8443/a'), hostKey('https://rpc.example.com.:8443/b'));
  assert.equal(hostKey('https://rpc.example.com/a'), hostKey('https://rpc.example.com:8443/b'));
  assert.equal(hostKey('http://[::1]:8545/rpc'), '127.0.0.1:8545');
  assert.equal(hostKey('http://[::1]/rpc'), '127.0.0.1:80');
  assert.equal(hostKey('https://[::ffff:7f00:1]:8545/rpc'), '127.0.0.1:8545');
});

test('Audit M3: renderDetail handles hostile slashFeeBps/trancheBps without throwing and handles 0% hunter share without +0%', async () => {
  await withFakeDom(async () => {
    const codeHash = hashCode('0x60016000').hash;
    const tiers = parseTiers({
      version: 1,
      registries: [],
      verifiers: [{ name: 'V', codehash: codeHash, source: 's', audited: false }],
      vaults: [{ name: 'Vault', chainId: 31337, address: VAULT, source: 's', audited: false }],
    });
    const renderHostile = async (slashFeeBps, trancheBps) => {
      const rd = reader({ bondOverrides: { verifierCodehash: codeHash, trancheBps } });
      const info = { ...(await rd.connect()), slashFeeBps };
      const [v] = await rd.loadBonds([1n]);
      const regAssess = assessRegistry(tiers, { chainId: 31337n, address: REG, code: info.registryCode });
      const ctx = { reader: rd, info, settings: { chainId: 31337n, registry: REG }, tiers, regAssess };
      decorate(ctx, [v]);
      return renderDetail(ctx, v);
    };

    // Hostile bps (> 10000 or sum > 10000 or negative): MUST NOT throw; preserves red UNKNOWN REGISTRY banner
    for (const [fee, tranche] of [[12000n, 0n], [9000n, 2000n], [-1n, 0n]]) {
      const dom = await renderHostile(fee, tranche);
      const txt = textOf(dom);
      assert.match(txt, /unavailable \(invalid fee\/tranche bps\)/, `fee=${fee}, tranche=${tranche}`);
      assert.ok(findAll(dom, (n) => (n.attrs.class || '').includes('banner-red')).length >= 1, 'preserves red banners on page');
    }

    // 0% hunter share (fee + tranche == 10000n -> depthMultiplierBps === null): must NOT print "+0%"
    for (const [fee, tranche] of [[300n, 9700n], [10000n, 0n]]) {
      const dom = await renderHostile(fee, tranche);
      const txt = textOf(dom);
      assert.match(txt, /0% hunter share \(fee \+ tranche = 100%\)/, `fee=${fee}, tranche=${tranche}`);
      assert.doesNotMatch(txt, /\+0%/, `fee=${fee}, tranche=${tranche}: no misleading +0%`);
    }
  });
});

test('Audit L4 + I2 + README: 60s revokeObjectURL timer, proof autocomplete=off, probeCmd hex validation, prototype-safe claimClass, forked signedRelease needsPublicData, BondMetadata doc', async () => {
  // L4: downloadJson schedules URL.revokeObjectURL after 60_000 ms (and calls .unref())
  await withFakeDom(async () => {
    let scheduledMs = null;
    let unrefCalled = false;
    const origSetTimeout = globalThis.setTimeout;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    globalThis.setTimeout = (fn, ms) => {
      scheduledMs = ms;
      return { unref: () => { unrefCalled = true; } };
    };
    URL.createObjectURL = () => 'blob:mock-url';
    URL.revokeObjectURL = () => {};
    try {
      downloadJson('test.json', { a: 1 });
      assert.equal(scheduledMs, 60_000, 'revokeObjectURL delay must be 60_000 ms');
      assert.equal(unrefCalled, true, 'timer must be unref()ed');
    } finally {
      globalThis.setTimeout = origSetTimeout;
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  // L4/I2: views.js h-proof autocomplete="off" and probeCmd rejects non-hex claimParams
  await withFakeDom(async () => {
    const root = renderHunt(
      {
        reader: {},
        settings: { chainId: 31337n, registry: REG },
        info: { commitMaturity: 600n, revealWindow: 86400n },
        regAssess: { known: true, entry: null, flags: [] },
      },
      { verifier: VERIFIER, claimParams: '0x12; rm -rf /' },
    );
    const proofEl = findAll(root, (n) => n.attrs.id === 'h-proof')[0];
    assert.equal(proofEl.attrs.autocomplete, 'off', 'h-proof textarea must have autocomplete=off');
    const txt = textOf(root);
    assert.match(txt, /"isFalsified\(bytes,bytes\)\(bool\)" <claimParamsHex> <dummyProofHex>/, 'non-hex claimParams falls back to placeholder');
    assert.doesNotMatch(txt, /rm -rf/, 'injected non-hex claimParams must never appear in probeCmd');
  });

  // I2: prototype property name on raw claimClass cannot resolve Object.prototype.constructor
  await withFakeDom(async () => {
    const codeHash = hashCode('0x60016000').hash;
    const rd = reader({ bondOverrides: { verifierCodehash: codeHash } });
    const info = await rd.connect();
    const [v] = await rd.loadBonds([1n]);
    const tiers = parseTiers({ version: 1, registries: [], verifiers: [], vaults: [] });
    const ctx = { reader: rd, info, settings: { chainId: 31337n, registry: REG }, tiers, regAssess: { known: true, entry: null, flags: [] } };
    decorate(ctx, [v]);
    // Simulate raw unparsed verifier entry carrying prototype key 'constructor'
    v.assess.verifier = { known: true, entry: { name: 'Raw', codehash: codeHash, audited: false, claimClass: 'constructor', needsPublicData: false } };
    const txt = textOf(renderDetail(ctx, v));
    assert.match(txt, /Claim class Class constructor/);
    assert.doesNotMatch(txt, /function Object/);
  });

  // I2: effectiveClaimMeta defaults needsPublicData=true for forked signedRelease verifiers, while Phase-1 stays authoritative
  assert.deepEqual(
    effectiveClaimMeta({ codehash: H2, claimKind: 'signedRelease', needsPublicData: false }),
    { claimClass: null, needsPublicData: true },
    'forked signedRelease verifier defaults needsPublicData: true',
  );
  assert.deepEqual(
    effectiveClaimMeta({ codehash: H2, claimKind: 'signedRelease', claimClass: 'A' }),
    { claimClass: 'A', needsPublicData: true },
  );
  assert.deepEqual(
    effectiveClaimMeta({ codehash: shippedHash('CanaryPreimageFalsifier'), claimKind: 'signedRelease' }),
    { claimClass: 'A', needsPublicData: false },
    'Phase-1 codehash stays authoritative over tampered claimKind',
  );

  // Doc fix: README references BondMetadata (not BondCreated) for uri
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /BondMetadata/);
  assert.doesNotMatch(readme, /BondCreated/);
});

