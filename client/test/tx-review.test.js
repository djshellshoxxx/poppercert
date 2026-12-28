// tx-review.test.js - offline review of all 13 core unsigned txs, all 19 extension unsigned txs,
// core & extension Safe batches, and exhaustive negative/tampering/secret-redaction tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeCall } from '../js/abi.js';
import { buildUnsignedTx, buildSafeBatch, safeChecksum, WRITE_ABI } from '../js/tx-export.js';
import { buildExtensionTx, buildApprovedExtensionTxs, EXTENSION_ACTIONS, HUNT_ESCROW_ABI, extFunction } from '../js/ext-tx-export.js';
import { HUNT_POOL_ABI } from '../js/extensions-abi.js';
import { REDACTED } from '../js/tx-decode.js';
import { reviewTransaction } from '../js/tx-review.js';

const REG = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const POOL = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const A = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const B = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const H = '0x' + 'ab'.repeat(32);
const N = '0x' + '77'.repeat(32);
const SECRET_PROOF = '0xdeadbeefcafebabe0123456789abcdef';
const SECRET_SALT = '0x' + 'fe'.repeat(16) + 'dc'.repeat(16);

const CREATE_INPUT = {
  vault: A,
  verifier: B,
  claimParams: '0x1234',
  specHash: H,
  metadataRef: 'ipfs://spec-v1',
  unbondingDays: '30',
  trancheBps: '500',
  commitDepositWei: '1000',
  assets: '500',
  minSharesOut: '450',
};

const CORE_CASES = {
  createBond: { input: CREATE_INPUT },
  approve: { token: A, amount: '5' },
  topUp: { bondId: '1', assets: '10', minSharesOut: '9' },
  harvestYield: { bondId: '2' },
  skimYield: { bondId: '3' },
  initiateUnbond: { bondId: '4' },
  settle: { bondId: '5' },
  withdrawShares: { vault: A, to: B, amount: '300' },
  withdrawEth: { to: B, amount: '3000' },
  sweepFees: { vault: A },
  commitChallenge: { bondId: '6', commitHash: H, depositWei: '10000' },
  resolveCommit: { bondId: '7', hunter: A, commitHash: H },
  revealAndFalsify: { bondId: '8', proof: SECRET_PROOF, salt: SECRET_SALT },
};

const EXT_CASES = {
  'hunt.approve': { token: A, amount: '5' },
  'hunt.pledge': { amount: '500' },
  'hunt.commit': { commitNonce: N, commitHash: H, depositWei: '10000' },
  'hunt.resolve': { committer: A, commitNonce: N },
  'hunt.claimBounty': { to: B },
  'hunt.claimShares': { to: B, amount: '30' },
  'hunt.withdrawEth': { commitNonce: N, to: B, amount: '300' },
  'hunt.refund': { to: B },
  'escrow.withdrawEth': { to: B, amount: '300' },
  'co.approve': { token: A, amount: '50' },
  'co.fundSponsor': { firstLoss: '500', premium: '20' },
  'co.underwrite': { assets: '500' },
  'co.withdrawUnderwriting': { assets: '250', to: B },
  'co.cancelFunding': {},
  'co.launchBond': { verifier: A, claimParams: '0xabcd', specHash: H, uri: 'ipfs://co-spec', minShares: '7', minUnderwritten: '9' },
  'co.initiateUnbond': {},
  'co.finalize': {},
  'co.claimUnderwriter': { to: B },
  'co.claimSponsor': { to: B },
};

const makeCore = (action, params = CORE_CASES[action]) => buildUnsignedTx({ action, chainId: 31337n, registry: REG, params });
const makeExt = (action, params = EXT_CASES[action]) => buildExtensionTx({ action, chainId: 31337n, contract: POOL, params });

function assertNoSecrets(obj) {
  const s = JSON.stringify(obj);
  assert.ok(!s.includes('deadbeef'), 'leaked proof bytes');
  assert.ok(!s.includes('cafebabe'), 'leaked proof bytes');
  assert.ok(!s.includes('fefefefe'), 'leaked salt bytes');
  assert.ok(!s.includes('dcdcdcdc'), 'leaked salt bytes');
}

function withValidChecksum(batch) {
  const copy = structuredClone(batch);
  copy.meta.checksum = safeChecksum(copy);
  return copy;
}

test('all 13 core unsigned transactions pass review with matching expectations', () => {
  assert.deepEqual(Object.keys(CORE_CASES).sort(), Object.keys(WRITE_ABI).sort());
  for (const action of Object.keys(CORE_CASES)) {
    const tx = makeCore(action);
    const json = JSON.stringify(tx);
    const res = reviewTransaction(json, {
      expectedChainId: 31337n,
      expectedTo: action === 'approve' ? A : REG,
      expectedAction: action,
    });
    assert.equal(res.ok, true, `${action}: ${res.errors.join('; ')}`);
    assert.equal(res.kind, 'unsigned-tx', action);
    assert.equal(res.chainId, '31337', action);
    assert.equal(res.secret, action === 'revealAndFalsify', action);
    assert.equal(res.errors.length, 0, action);
    assert.equal(res.transactions.length, 1, action);
    assert.equal(res.transactions[0].ok, true, action);
    assert.equal(res.transactions[0].action, action, action);
    if (action === 'revealAndFalsify') {
      assert.equal(res.transactions[0].args.proof, REDACTED);
      assert.equal(res.transactions[0].args.salt, REDACTED);
      assert.equal(res.transactions[0].args.proofBytes, 16);
      assertNoSecrets(res);
    }
    // Also accepts parsed object directly
    assert.equal(reviewTransaction(tx).ok, true, `${action} as object`);
  }
});

test('all 19 extension unsigned transactions pass review with matching expectations', () => {
  assert.deepEqual(Object.keys(EXT_CASES).sort(), [...EXTENSION_ACTIONS].sort());
  for (const action of EXTENSION_ACTIONS) {
    const tx = makeExt(action);
    const res = reviewTransaction(JSON.stringify(tx), {
      expectedChainId: '31337',
      expectedTo: action.endsWith('.approve') ? A : POOL,
      expectedContract: POOL,
      expectedAction: action,
    });
    assert.equal(res.ok, true, `${action}: ${res.errors.join('; ')}`);
    assert.equal(res.kind, 'ext-unsigned-tx', action);
    assert.equal(res.chainId, '31337', action);
    assert.equal(res.secret, false, action);
    assert.equal(res.errors.length, 0, action);
    assert.equal(res.transactions.length, 1, action);
    assert.equal(res.transactions[0].action, action, action);
  }
});

test('revealAndFalsify gas checks handle offline worst-case, known claimParams, large proofs, and tampered gas', () => {
  // Small proof with known 32-byte claimParams (gas 500000)
  const smallKnown = makeCore('revealAndFalsify', { bondId: '1', proof: SECRET_PROOF, salt: SECRET_SALT, claimParams: H });
  assert.equal(smallKnown.gas, '500000');
  const withoutOpt = reviewTransaction(JSON.stringify(smallKnown));
  assert.equal(withoutOpt.ok, true, withoutOpt.errors.join('; '));
  assert.ok(withoutOpt.warnings.some((w) => /claimParams of up to 32 bytes/.test(w)));
  assertNoSecrets(withoutOpt);

  // With matching claimParams option -> no claimParams sizing warning
  const withOpt = reviewTransaction(JSON.stringify(smallKnown), { claimParams: H });
  assert.equal(withOpt.ok, true, withOpt.errors.join('; '));
  assert.ok(!withOpt.warnings.some((w) => /claimParams of up to/.test(w)));
  assertNoSecrets(withOpt);

  // With mismatched claimParams option (2048 bytes expects 642000, file has 500000) -> FAILS
  const wrongClaimLen = reviewTransaction(JSON.stringify(smallKnown), { claimParams: '0x' + 'aa'.repeat(2048) });
  assert.equal(wrongClaimLen.ok, false);
  assert.ok(wrongClaimLen.findings.some((f) => f.code === 'GAS_MISMATCH'));
  assertNoSecrets(wrongClaimLen);

  // Large proof (10,000 non-zero bytes): exact gas passes, lowered gas (500000) fails
  const bigProof = '0x' + 'ab'.repeat(10_000);
  const bigReveal = makeCore('revealAndFalsify', { bondId: '2', proof: bigProof, salt: SECRET_SALT, claimParams: H });
  assert.equal(reviewTransaction(JSON.stringify(bigReveal)).ok, true);
  const starved = { ...bigReveal, gas: '500000' };
  const starvedRes = reviewTransaction(JSON.stringify(starved));
  assert.equal(starvedRes.ok, false);
  assert.ok(starvedRes.findings.some((f) => f.code === 'GAS_MISMATCH'));
  assert.ok(!JSON.stringify(starvedRes).includes('abababababababab'));
  assertNoSecrets(starvedRes);

  // Off-by-one tampered gas (642001) fails even without claimParams opt
  const offline = makeCore('revealAndFalsify');
  const offByOne = reviewTransaction(JSON.stringify({ ...offline, gas: '642001' }));
  assert.equal(offByOne.ok, false);
  assert.ok(offByOne.findings.some((f) => f.code === 'GAS_MISMATCH'));
  assertNoSecrets(offByOne);
});

test('core and extension Safe Transaction Builder batches pass review', () => {
  // Core multi-tx Safe batch: approve + topUp
  const coreBatch = buildSafeBatch([makeCore('approve'), makeCore('topUp')], { createdAt: 1700000000000, safeAddress: B, name: 'Top up bond #1' });
  const r1 = reviewTransaction(JSON.stringify(coreBatch), { expectedChainId: 31337n, expectedContract: REG });
  assert.equal(r1.ok, true, r1.errors.join('; '));
  assert.equal(r1.kind, 'safe-batch');
  assert.equal(r1.meta.checksumValid, true);
  assert.equal(r1.meta.createdFromSafeAddress, B);
  assert.equal(r1.transactions.length, 2);
  assert.equal(r1.transactions[0].ambiguous, true);
  assert.equal(r1.transactions[1].action, 'topUp');

  // Core Safe batch with commitChallenge is allowed with a warning
  const commitBatch = buildSafeBatch([makeCore('commitChallenge')], { createdAt: 1700000000000 });
  const rCommit = reviewTransaction(JSON.stringify(commitBatch), { expectedTo: REG, expectedAction: 'commitChallenge' });
  assert.equal(rCommit.ok, true, rCommit.errors.join('; '));
  assert.ok(rCommit.warnings.some((w) => /Safe reveal proposal exposes proof and salt/.test(w)));

  // Extension Safe batches: approve + pull for hunt.pledge, co.fundSponsor, co.underwrite
  for (const action of ['hunt.pledge', 'co.fundSponsor', 'co.underwrite']) {
    const txs = buildApprovedExtensionTxs({ action, chainId: 31337n, contract: POOL, params: EXT_CASES[action], token: A });
    const batch = buildSafeBatch(txs, { createdAt: 1700000000000 });
    const r = reviewTransaction(JSON.stringify(batch), { expectedChainId: 31337n, expectedContract: POOL });
    assert.equal(r.ok, true, `${action}: ${r.errors.join('; ')}`);
    assert.equal(r.transactions.length, 2);
    assert.equal(r.transactions[1].action, action);
  }

  // Extension single-tx Safe batch for co.launchBond & escrow.withdrawEth
  for (const action of ['co.launchBond', 'escrow.withdrawEth', 'hunt.claimBounty']) {
    const batch = buildSafeBatch([makeExt(action)], { createdAt: 1700000000000 });
    const r = reviewTransaction(JSON.stringify(batch), { expectedChainId: 31337n, expectedTo: POOL, expectedAction: action });
    assert.equal(r.ok, true, `${action}: ${r.errors.join('; ')}`);
  }
});

test('negative: tampered to, value, data, gas, chainId, description, secret flag, and extra fields fail', () => {
  const settle = makeCore('settle');
  const commit = makeCore('commitChallenge');
  const approve = makeCore('approve');
  const reveal = makeCore('revealAndFalsify');
  const pledge = makeExt('hunt.pledge');

  // Tampered to: bad EIP-55 checksum, zero address, wrong address on approve / ext
  assert.equal(reviewTransaction(JSON.stringify({ ...settle, to: REG.slice(0, -1) + 'A' })).ok, false);
  assert.equal(reviewTransaction(JSON.stringify({ ...settle, to: '0x' + '0'.repeat(40) })).ok, false);
  assert.equal(reviewTransaction(JSON.stringify({ ...approve, to: B })).ok, false); // description names A, not B
  assert.equal(reviewTransaction(JSON.stringify({ ...pledge, to: B })).ok, false); // description names POOL, not B

  // All-lowercase valid `to` is normalized with a warning, not rejected
  const lowerTo = reviewTransaction(JSON.stringify({ ...settle, to: REG.toLowerCase() }), { expectedTo: REG });
  assert.equal(lowerTo.ok, true, lowerTo.errors.join('; '));
  assert.ok(lowerTo.warnings.some((w) => /no EIP-55 checksum/.test(w)));

  // Tampered value
  assert.equal(reviewTransaction(JSON.stringify({ ...settle, value: '1' })).ok, false);
  assert.equal(reviewTransaction(JSON.stringify({ ...commit, value: '0' })).ok, false);
  assert.equal(reviewTransaction(JSON.stringify({ ...commit, value: '99999' })).ok, false); // description still says 10000 wei
  assert.equal(reviewTransaction(JSON.stringify({ ...pledge, value: '1' })).ok, false);

  // Tampered data (wrong arg, wrong selector, trailing bytes, uppercase hex)
  assert.equal(reviewTransaction(JSON.stringify({ ...settle, data: makeCore('settle', { bondId: '99' }).data })).ok, false);
  assert.equal(reviewTransaction(JSON.stringify({ ...settle, data: makeCore('initiateUnbond').data })).ok, false);
  assert.equal(reviewTransaction(JSON.stringify({ ...settle, data: settle.data + '00' })).ok, false);
  assert.equal(reviewTransaction(JSON.stringify({ ...settle, data: '0x' + settle.data.slice(2).toUpperCase() })).ok, false);

  // Tampered gas
  assert.equal(reviewTransaction(JSON.stringify({ ...settle, gas: '21000' })).ok, false);
  assert.equal(reviewTransaction(JSON.stringify({ ...pledge, gas: '500000' })).ok, false);

  // Tampered chainId
  assert.equal(reviewTransaction(JSON.stringify({ ...settle, chainId: '0' })).ok, false);
  assert.equal(reviewTransaction(JSON.stringify({ ...settle, chainId: 'not-a-number' })).ok, false);
  assert.equal(reviewTransaction(JSON.stringify({ ...settle, chainId: (1n << 64n).toString() })).ok, false);

  // Tampered description
  assert.equal(reviewTransaction(JSON.stringify({ ...settle, description: 'completely harmless' })).ok, false);

  // Wrong secret flag
  const revealFalse = reviewTransaction(JSON.stringify({ ...reveal, secret: false }));
  assert.equal(revealFalse.ok, false);
  assert.ok(revealFalse.findings.some((f) => f.code === 'SECRET_FLAG_MISMATCH'));
  assertNoSecrets(revealFalse);

  const settleTrue = reviewTransaction(JSON.stringify({ ...settle, secret: true }));
  assert.equal(settleTrue.ok, false);
  assert.ok(settleTrue.findings.some((f) => f.code === 'SECRET_FLAG_MISMATCH'));

  // Reveal calldata smuggled under non-reveal action never leaks secrets
  const smuggled = reviewTransaction(JSON.stringify({ ...settle, data: reveal.data }));
  assert.equal(smuggled.ok, false);
  assert.equal(smuggled.secret, true);
  assertNoSecrets(smuggled);

  // Extension reveal as unsigned tx fails and never leaks secrets
  const huntRevealData = encodeCall(extFunction(HUNT_POOL_ABI, 'revealAndFalsify'), [N, SECRET_PROOF, SECRET_SALT]);
  const extReveal = reviewTransaction(JSON.stringify({ ...pledge, action: 'hunt.reveal', data: huntRevealData }));
  assert.equal(extReveal.ok, false);
  assert.ok(extReveal.findings.some((f) => f.code === 'FORBIDDEN_EXTENSION_REVEAL'));
  assertNoSecrets(extReveal);

  // Extra field rejected
  assert.equal(reviewTransaction(JSON.stringify({ ...settle, nonce: '0' })).ok, false);
});

test('negative: Safe batch tampered checksum, forbidden calls (reveals & hunt.commit), bad shape, and bad args fail', () => {
  const baseBatch = buildSafeBatch([makeCore('settle')], { createdAt: 1700000000000 });

  // Tampered meta.checksum / modified body without updating checksum
  assert.equal(reviewTransaction(JSON.stringify({ ...baseBatch, chainId: '1' })).ok, false);
  assert.equal(reviewTransaction(JSON.stringify({ ...baseBatch, meta: { ...baseBatch.meta, checksum: '0x' + '00'.repeat(32) } })).ok, false);
  assert.equal(reviewTransaction(JSON.stringify({
    ...baseBatch,
    transactions: [{ ...baseBatch.transactions[0], value: '1' }],
  })).ok, false);

  // Forbidden calls in Safe batch — EVEN WITH valid recomputed checksum!
  const forbiddenTxs = [
    ['core revealAndFalsify', { to: REG, value: '0', data: makeCore('revealAndFalsify').data }],
    ['HuntPool revealAndFalsify', { to: POOL, value: '0', data: encodeCall(extFunction(HUNT_POOL_ABI, 'revealAndFalsify'), [N, SECRET_PROOF, SECRET_SALT]) }],
    ['HuntCommitEscrow revealAndFalsify', { to: POOL, value: '0', data: encodeCall(extFunction(HUNT_ESCROW_ABI, 'revealAndFalsify'), [SECRET_PROOF, SECRET_SALT]) }],
    ['hunt.commit', { to: POOL, value: '10000', data: makeExt('hunt.commit').data }],
  ];
  for (const [label, txEntry] of forbiddenTxs) {
    const forged = withValidChecksum({ ...baseBatch, transactions: [txEntry] });
    const r = reviewTransaction(JSON.stringify(forged));
    assert.equal(r.ok, false, label);
    assert.equal(r.meta.checksumValid, true, label);
    assert.ok(r.findings.some((f) => f.code === 'FORBIDDEN_SAFE_TX'), `${label}: ${JSON.stringify(r.findings)}`);
    assertNoSecrets(r);
  }

  // Bad version, empty transactions, >16 transactions, extra field
  assert.equal(reviewTransaction(JSON.stringify(withValidChecksum({ ...baseBatch, version: '2.0' }))).ok, false);
  assert.equal(reviewTransaction(JSON.stringify(withValidChecksum({ ...baseBatch, transactions: [] }))).ok, false);
  assert.equal(reviewTransaction(JSON.stringify(withValidChecksum({
    ...baseBatch,
    transactions: Array.from({ length: 17 }, () => baseBatch.transactions[0]),
  }))).ok, false);
  assert.equal(reviewTransaction(JSON.stringify(withValidChecksum({ ...baseBatch, extra: true }))).ok, false);

  // Non-payable call with non-zero value (even with valid checksum) fails
  const paidSettle = withValidChecksum({
    ...baseBatch,
    transactions: [{ ...baseBatch.transactions[0], value: '100' }],
  });
  assert.equal(reviewTransaction(JSON.stringify(paidSettle)).ok, false);

  // Canonical ABI but protocol-invalid args (bondId = 0) fails exporter validation
  const zeroBond = withValidChecksum({
    ...baseBatch,
    transactions: [{ to: REG, value: '0', data: encodeCall(WRITE_ABI.settle, [0n]) }],
  });
  assert.equal(reviewTransaction(JSON.stringify(zeroBond)).ok, false);
});

test('negative: duplicate JSON keys, deep nesting, and expectation mismatches fail', () => {
  const settle = makeCore('settle');
  const dupTx = JSON.stringify(settle).replace('{', '{"to":"' + B + '",');
  const dupRes = reviewTransaction(dupTx);
  assert.equal(dupRes.ok, false);
  assert.ok(dupRes.findings.some((f) => f.code === 'JSON_DUPLICATE'));

  const batch = buildSafeBatch([settle], { createdAt: 1700000000000 });
  const dupBatch = JSON.stringify(batch).replace('"version":"1.0"', '"version":"1.0","version":"1.0"');
  const dupBatchRes = reviewTransaction(dupBatch);
  assert.equal(dupBatchRes.ok, false);
  assert.ok(dupBatchRes.findings.some((f) => f.code === 'JSON_DUPLICATE'));

  // Deep nesting rejected
  const deep = '['.repeat(70) + ']'.repeat(70);
  const deepRes = reviewTransaction(deep);
  assert.equal(deepRes.ok, false);
  assert.ok(deepRes.findings.some((f) => f.code === 'JSON_DEPTH'));

  // Expectation mismatches on single tx
  assert.equal(reviewTransaction(JSON.stringify(settle), { expectedChainId: 1n }).ok, false);
  assert.equal(reviewTransaction(JSON.stringify(settle), { expectedTo: B }).ok, false);
  assert.equal(reviewTransaction(JSON.stringify(settle), { expectedAction: 'topUp' }).ok, false);

  // Expectation mismatches on Safe batch
  assert.equal(reviewTransaction(JSON.stringify(batch), { expectedChainId: 1n }).ok, false);
  assert.equal(reviewTransaction(JSON.stringify(batch), { expectedTo: B }).ok, false);
  assert.equal(reviewTransaction(JSON.stringify(batch), { expectedAction: 'topUp' }).ok, false);

  // Invalid expectation options fail closed
  assert.equal(reviewTransaction(JSON.stringify(settle), { expectedChainId: 0n }).ok, false);
  assert.equal(reviewTransaction(JSON.stringify(settle), { expectedTo: 'not-an-address' }).ok, false);
  assert.equal(reviewTransaction(JSON.stringify(settle), { expectedAction: 'nonexistent' }).ok, false);
});

test('edge cases: empty claimParams/metadataRef, explicit format option, truncated forbidden Safe selector, and >64 KiB proof', () => {
  // Empty claimParams & metadataRef for createBond and co.launchBond
  const minCreate = makeCore('createBond', { input: { ...CREATE_INPUT, claimParams: '0x', metadataRef: '' } });
  assert.equal(reviewTransaction(JSON.stringify(minCreate)).ok, true);
  const minLaunch = makeExt('co.launchBond', { ...EXT_CASES['co.launchBond'], claimParams: '0x', uri: '', minShares: '0', minUnderwritten: '0' });
  assert.equal(reviewTransaction(JSON.stringify(minLaunch)).ok, true);

  // Explicit format option enforcement
  const settle = makeCore('settle');
  const batch = buildSafeBatch([settle], { createdAt: 1700000000000 });
  assert.equal(reviewTransaction(JSON.stringify(settle), { format: 'unsigned-tx' }).ok, true);
  assert.equal(reviewTransaction(JSON.stringify(settle), { format: 'ext-unsigned-tx' }).ok, false);
  assert.equal(reviewTransaction(JSON.stringify(batch), { format: 'unsigned-tx' }).ok, false);
  assert.equal(reviewTransaction(JSON.stringify(settle), { format: 'bogus' }).ok, false);

  // Truncated reveal selector in Safe batch still triggers FORBIDDEN_SAFE_TX
  const truncRevealBatch = withValidChecksum({
    ...batch,
    transactions: [{ to: REG, value: '0', data: makeCore('revealAndFalsify').data.slice(0, 10) }],
  });
  const truncRes = reviewTransaction(JSON.stringify(truncRevealBatch));
  assert.equal(truncRes.ok, false);
  assert.ok(truncRes.findings.some((f) => f.code === 'FORBIDDEN_SAFE_TX'));

  // Oversized proof (>64 KiB) in revealAndFalsify fails without leaking proof bytes
  const hugeProof = '0x' + 'be'.repeat(65_537);
  const hugeRevealData = encodeCall(WRITE_ABI.revealAndFalsify, [1n, hugeProof, SECRET_SALT]);
  const baseReveal = makeCore('revealAndFalsify', { bondId: '1', proof: '0x12', salt: SECRET_SALT });
  const hugeRevealRes = reviewTransaction(JSON.stringify({ ...baseReveal, data: hugeRevealData }));
  assert.equal(hugeRevealRes.ok, false);
  assert.ok(!JSON.stringify(hugeRevealRes).includes('bebebebebebebebe'));
  assertNoSecrets(hugeRevealRes);
});
