// tx-decode.test.js - calldata decoding for all 13 core actions and all 19 extension actions,
// shared-selector disambiguation, canonical ABI re-encoding checks, and secret redaction.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeCall, selector, signature } from '../js/abi.js';
import { hexToBytes } from '../js/bytes.js';
import { proofDigestOf } from '../js/commit.js';
import { buildUnsignedTx, WRITE_ABI } from '../js/tx-export.js';
import { buildExtensionTx, EXTENSION_ACTIONS, HUNT_ESCROW_ABI, extFunction } from '../js/ext-tx-export.js';
import { HUNT_POOL_ABI } from '../js/extensions-abi.js';
import {
  CALL_CATALOG,
  SELECTOR_TABLE,
  REDACTED,
  MAX_CALLDATA_BYTES,
  lookupSelector,
  isRevealSelector,
  isSafeForbiddenSelector,
  getActionDescriptor,
  decodeCalldata,
} from '../js/tx-decode.js';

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

test('catalog covers every core and extension action and every selector group has matching ABI signatures', () => {
  assert.deepEqual(Object.keys(CORE_CASES).sort(), Object.keys(WRITE_ABI).sort());
  assert.deepEqual(Object.keys(EXT_CASES).sort(), [...EXTENSION_ACTIONS].sort());
  for (const action of [...Object.keys(WRITE_ABI), ...EXTENSION_ACTIONS]) {
    const desc = getActionDescriptor(action);
    assert.ok(desc, `missing catalog entry for ${action}`);
    assert.equal(desc.exportable, true, action);
  }
  for (const [sel, list] of Object.entries(SELECTOR_TABLE)) {
    assert.match(sel, /^0x[0-9a-f]{8}$/);
    const sigs = new Set(list.map((e) => e.signature));
    assert.equal(sigs.size, 1, `selector ${sel} should not mix distinct signatures`);
    for (const e of list) assert.equal(selector(e.abi), sel, e.action);
  }
  assert.ok(CALL_CATALOG.length >= 13 + 19 + 4);
});

test('all 13 core actions round-trip decode and prove canonical ABI encoding', () => {
  for (const [action, params] of Object.entries(CORE_CASES)) {
    const tx = buildUnsignedTx({ action, chainId: 31337n, registry: REG, params });
    const d = decodeCalldata(tx.data, { action, domain: 'core' });
    assert.equal(d.ok, true, `${action}: ${d.error}`);
    assert.equal(d.action, action, action);
    assert.equal(d.domain, 'core', action);
    assert.equal(d.ambiguous, false, action);
    assert.equal(d.canonical, true, action);
    assert.equal(d.lowercase, true, action);
    assert.equal(d.selector, selector(WRITE_ABI[action]), action);
    assert.equal(d.signature, signature(WRITE_ABI[action]), action);
    assert.equal(d.secret, action === 'revealAndFalsify', action);
    assert.ok(typeof d.summary === 'string' && d.summary.length > 0, action);
    // Must be JSON-serializable without BigInt errors
    const serialized = JSON.stringify(d);
    assert.ok(serialized.length > 0, action);
  }
  // Spot-check decoded field formatting on createBond
  const cbTx = buildUnsignedTx({ action: 'createBond', chainId: 31337n, registry: REG, params: CORE_CASES.createBond });
  const cb = decodeCalldata(cbTx.data, { action: 'createBond' });
  assert.equal(cb.args.params.vault, A);
  assert.equal(cb.args.params.verifier, B);
  assert.equal(cb.args.params.claimParams, '0x1234');
  assert.equal(cb.args.params.claimParamsBytes, 2);
  assert.equal(cb.args.params.metadataRef, 'ipfs://spec-v1');
  assert.equal(cb.args.params.unbondingPeriod, String(30 * 86400));
  assert.equal(cb.args.params.assets, '500');
});

test('all 19 extension actions round-trip decode and prove canonical ABI encoding', () => {
  for (const [action, params] of Object.entries(EXT_CASES)) {
    const tx = buildExtensionTx({ action, chainId: 31337n, contract: POOL, params });
    const d = decodeCalldata(tx.data, { action, domain: 'extension' });
    assert.equal(d.ok, true, `${action}: ${d.error}`);
    assert.equal(d.action, action, action);
    assert.equal(d.domain, 'extension', action);
    assert.equal(d.ambiguous, false, action);
    assert.equal(d.canonical, true, action);
    assert.equal(d.lowercase, true, action);
    assert.equal(d.secret, false, action);
    assert.equal(d.safeForbidden, action === 'hunt.commit', action);
    assert.ok(JSON.stringify(d).length > 0, action);
  }
  // Zero-arg extension calls have clean summary
  for (const action of ['co.cancelFunding', 'co.initiateUnbond', 'co.finalize']) {
    const tx = buildExtensionTx({ action, chainId: 31337n, contract: POOL, params: {} });
    const d = decodeCalldata(tx.data);
    assert.equal(d.ok, true, action);
    assert.equal(d.action, action, action);
    assert.deepEqual(d.args, {}, action);
    assert.equal(d.summary, `${action}()`, action);
  }
});

test('shared selectors return candidates when ambiguous and disambiguate with action or domain hints', () => {
  // approve(address,uint256): core approve, hunt.approve, co.approve
  const approveData = buildUnsignedTx({ action: 'approve', chainId: 1n, registry: REG, params: { token: A, amount: '42' } }).data;
  const ambigApprove = decodeCalldata(approveData);
  assert.equal(ambigApprove.ok, true);
  assert.equal(ambigApprove.ambiguous, true);
  assert.equal(ambigApprove.action, null);
  assert.equal(ambigApprove.domain, null);
  assert.equal(ambigApprove.contract, 'ERC20');
  assert.deepEqual(ambigApprove.candidates.map((c) => c.action).sort(), ['approve', 'co.approve', 'hunt.approve']);
  assert.equal(ambigApprove.args.spender, REG);
  assert.equal(ambigApprove.args.amount, '42');

  const coreApprove = decodeCalldata(approveData, { domain: 'core' });
  assert.equal(coreApprove.ok, true);
  assert.equal(coreApprove.ambiguous, false);
  assert.equal(coreApprove.action, 'approve');

  const extApprove = decodeCalldata(approveData, { domain: 'extension' });
  assert.equal(extApprove.ok, true);
  assert.equal(extApprove.ambiguous, true);
  assert.deepEqual(extApprove.candidates.map((c) => c.action).sort(), ['co.approve', 'hunt.approve']);

  assert.equal(decodeCalldata(approveData, { action: 'hunt.approve' }).action, 'hunt.approve');
  assert.equal(decodeCalldata(approveData, { action: 'co.approve' }).action, 'co.approve');

  // withdrawEth(address,uint256): core withdrawEth vs escrow.withdrawEth
  const wethData = buildUnsignedTx({ action: 'withdrawEth', chainId: 1n, registry: REG, params: { to: B, amount: '99' } }).data;
  const ambigWeth = decodeCalldata(wethData);
  assert.equal(ambigWeth.ok, true);
  assert.equal(ambigWeth.ambiguous, true);
  assert.equal(ambigWeth.action, null);
  assert.deepEqual(ambigWeth.candidates.map((c) => c.action).sort(), ['escrow.withdrawEth', 'withdrawEth']);
  assert.equal(decodeCalldata(wethData, { domain: 'core' }).action, 'withdrawEth');
  assert.equal(decodeCalldata(wethData, { domain: 'extension' }).action, 'escrow.withdrawEth');
  assert.equal(decodeCalldata(wethData, { action: 'escrow.withdrawEth' }).contract, 'HuntCommitEscrow');

  // withdrawShares(address,address,uint256): core withdrawShares vs escrow.withdrawShares
  const wshData = buildUnsignedTx({ action: 'withdrawShares', chainId: 1n, registry: REG, params: { vault: A, to: B, amount: '7' } }).data;
  assert.equal(decodeCalldata(wshData).ambiguous, true);
  assert.equal(decodeCalldata(wshData, { domain: 'core' }).action, 'withdrawShares');
  assert.equal(lookupSelector(wshData, { action: 'withdrawShares' }).length, 1);

  // Hint mismatch fails closed
  const settleData = buildUnsignedTx({ action: 'settle', chainId: 1n, registry: REG, params: { bondId: '1' } }).data;
  assert.equal(decodeCalldata(settleData, { action: 'topUp' }).code, 'HINT_MISMATCH');
  assert.equal(decodeCalldata(settleData, { domain: 'extension' }).code, 'HINT_MISMATCH');
  assert.equal(decodeCalldata(settleData, { action: 'doesNotExist' }).code, 'UNKNOWN_ACTION');
  assert.equal(decodeCalldata(settleData, { domain: 'bogus' }).code, 'INVALID_OPTION');
});

test('rejects dirty padding, trailing garbage, non-canonical offsets, invalid UTF-8, and unknown selectors', () => {
  const settleData = buildUnsignedTx({ action: 'settle', chainId: 1n, registry: REG, params: { bondId: '1' } }).data;
  // Trailing bytes on static call
  assert.equal(decodeCalldata(settleData + '00').code, 'NON_CANONICAL');
  assert.equal(decodeCalldata(settleData + 'deadbeef').code, 'NON_CANONICAL');

  // Dirty high bits in address word
  const approveData = buildUnsignedTx({ action: 'approve', chainId: 1n, registry: REG, params: { token: A, amount: '5' } }).data;
  const dirtyAddr = approveData.slice(0, 10) + '01' + approveData.slice(12);
  const dirtyRes = decodeCalldata(dirtyAddr, { action: 'approve' });
  assert.equal(dirtyRes.ok, false);
  assert.equal(dirtyRes.code, 'DECODE_ERROR');
  assert.equal(dirtyRes.abiCode, 'DIRTY');

  // Dirty right-padding bytes on dynamic `bytes` (claimParams = 0xabcd -> 2 bytes + 30 zero bytes)
  const launchData = buildExtensionTx({ action: 'co.launchBond', chainId: 1n, contract: POOL, params: EXT_CASES['co.launchBond'] }).data;
  // Find the 0xabcd padded word and flip its last padding byte from 00 to 01
  const abcdIdx = launchData.indexOf('abcd' + '00'.repeat(30));
  assert.ok(abcdIdx > 10, 'expected padded claimParams word');
  const dirtyBytesPad = launchData.slice(0, abcdIdx + 62) + '01' + launchData.slice(abcdIdx + 64);
  assert.equal(decodeCalldata(dirtyBytesPad, { action: 'co.launchBond' }).code, 'NON_CANONICAL');

  // Dirty right-padding bytes on dynamic `string`
  const specHex = Buffer.from('ipfs://co-spec', 'utf8').toString('hex');
  const specPadIdx = launchData.indexOf(specHex);
  assert.ok(specPadIdx > 10);
  const wordEnd = specPadIdx + 64;
  const dirtyStrPad = launchData.slice(0, wordEnd - 2) + 'ff' + launchData.slice(wordEnd);
  assert.equal(decodeCalldata(dirtyStrPad, { action: 'co.launchBond' }).code, 'NON_CANONICAL');

  // Invalid UTF-8 bytes inside dynamic `string` (replace 'i' = 0x69 with lone continuation byte 0xff)
  const badUtf8 = launchData.slice(0, specPadIdx) + 'ff' + launchData.slice(specPadIdx + 2);
  assert.equal(decodeCalldata(badUtf8, { action: 'co.launchBond' }).code, 'NON_CANONICAL');

  // Non-canonical dynamic offset (insert a 32-byte zero gap before proof tail and bump offset from 0x60 to 0x80)
  const revealData = buildUnsignedTx({ action: 'revealAndFalsify', chainId: 1n, registry: REG, params: CORE_CASES.revealAndFalsify }).data;
  const headBond = revealData.slice(10, 74);
  const headOff = revealData.slice(74, 138);
  assert.equal(headOff, '0'.repeat(62) + '60');
  const headSalt = revealData.slice(138, 202);
  const tailProof = revealData.slice(202);
  const shiftedOff = '0'.repeat(62) + '80';
  const gapReveal = revealData.slice(0, 10) + headBond + shiftedOff + headSalt + '00'.repeat(32) + tailProof;
  const gapRes = decodeCalldata(gapReveal, { action: 'revealAndFalsify' });
  assert.equal(gapRes.ok, false);
  assert.equal(gapRes.code, 'NON_CANONICAL');
  // Error on non-canonical reveal must NOT leak proof or salt
  assert.ok(!JSON.stringify(gapRes).includes('deadbeef'));
  assert.ok(!JSON.stringify(gapRes).includes('fefefefe'));

  // Swapped dynamic tails in co.launchBond (offsets out of canonical order)
  const launchHead = launchData.slice(10, 10 + 6 * 64);
  const tailStart = 10 + 6 * 64;
  const offClaim = launchHead.slice(64, 128); // 0xc0
  const offUri = launchHead.slice(192, 256); // 0x100
  assert.equal(offClaim, '0'.repeat(62) + 'c0');
  assert.equal(offUri, '0'.repeat(61) + '100');
  const claimTail = launchData.slice(tailStart, tailStart + 128); // len + 1 word
  const uriTail = launchData.slice(tailStart + 128); // len + 1 word
  const swappedLaunch = launchData.slice(0, 10)
    + launchHead.slice(0, 64) + offUri + launchHead.slice(128, 192) + offClaim + launchHead.slice(256)
    + uriTail + claimTail;
  assert.equal(decodeCalldata(swappedLaunch, { action: 'co.launchBond' }).code, 'NON_CANONICAL');

  // Dirty high bits in createBond uint40 (unbondingPeriod is word 5 inside the tuple, after outer tuple offset word 0)
  const cbData = buildUnsignedTx({ action: 'createBond', chainId: 1n, registry: REG, params: CORE_CASES.createBond }).data;
  const unbondWordStart = 10 + 64 + 5 * 64; // selector + outer tuple offset + 5 words before unbondingPeriod
  const dirtyUint40 = cbData.slice(0, unbondWordStart) + '01' + cbData.slice(unbondWordStart + 2);
  const dirtyUintRes = decodeCalldata(dirtyUint40, { action: 'createBond' });
  assert.equal(dirtyUintRes.ok, false);
  assert.equal(dirtyUintRes.abiCode, 'DIRTY');

  // Unknown selector, truncated, bad hex, oversized
  assert.equal(decodeCalldata('0x12345678').code, 'UNKNOWN_SELECTOR');
  assert.equal(decodeCalldata('0x1234').code, 'TOO_SHORT');
  assert.equal(decodeCalldata('0x').code, 'TOO_SHORT');
  assert.equal(decodeCalldata('0x123').code, 'INVALID_HEX');
  assert.equal(decodeCalldata('not-hex').code, 'INVALID_HEX');
  assert.equal(decodeCalldata(null).code, 'INVALID_HEX');
  assert.equal(decodeCalldata('0x' + '00'.repeat(MAX_CALLDATA_BYTES + 1)).code, 'TOO_LARGE');

  // Uppercase hex is recognized as canonical ABI but marked lowercase: false
  const upper = '0x' + settleData.slice(2).toUpperCase();
  const upRes = decodeCalldata(upper);
  assert.equal(upRes.ok, true);
  assert.equal(upRes.canonical, true);
  assert.equal(upRes.lowercase, false);
});

test('redacts proof and salt for core revealAndFalsify, hunt.reveal, and escrow.reveal', () => {
  const expectedDigest = proofDigestOf(hexToBytes(SECRET_PROOF), SECRET_SALT);
  const cases = [
    [
      'revealAndFalsify',
      buildUnsignedTx({ action: 'revealAndFalsify', chainId: 31337n, registry: REG, params: CORE_CASES.revealAndFalsify }).data,
    ],
    [
      'hunt.reveal',
      encodeCall(extFunction(HUNT_POOL_ABI, 'revealAndFalsify'), [N, SECRET_PROOF, SECRET_SALT]),
    ],
    [
      'escrow.reveal',
      encodeCall(extFunction(HUNT_ESCROW_ABI, 'revealAndFalsify'), [SECRET_PROOF, SECRET_SALT]),
    ],
  ];

  for (const [action, data] of cases) {
    assert.equal(isRevealSelector(data), true, action);
    assert.equal(isSafeForbiddenSelector(data), true, action);

    const pub = decodeCalldata(data);
    assert.equal(pub.ok, true, action);
    assert.equal(pub.action, action, action);
    assert.equal(pub.secret, true, action);
    assert.equal(pub.redacted, true, action);
    assert.equal(pub.safeForbidden, true, action);
    assert.equal(pub.args.proof, REDACTED, action);
    assert.equal(pub.args.salt, REDACTED, action);
    assert.equal(pub.args.proofBytes, 16, action);
    assert.equal(pub.args.proofDigest, expectedDigest, action);
    const json = JSON.stringify(pub);
    assert.ok(!json.includes('deadbeef'), `${action} leaked proof`);
    assert.ok(!json.includes('cafebabe'), `${action} leaked proof`);
    assert.ok(!json.includes('fefefefe'), `${action} leaked salt`);
    assert.ok(!json.includes('dcdcdcdc'), `${action} leaked salt`);
    assert.match(pub.summary, /\[REDACTED 16 bytes, proofDigest=0x[0-9a-f]{64}\]/);
    assert.match(pub.summary, /salt=\[REDACTED\]/);

    // includeRaw without includeSecrets still redacts rawValues
    const rawRedacted = decodeCalldata(data, { includeRaw: true });
    assert.ok(rawRedacted.rawValues.includes(REDACTED), action);
    assert.ok(!rawRedacted.rawValues.includes(SECRET_PROOF), action);
    assert.ok(!rawRedacted.rawValues.includes(SECRET_SALT), action);

    // Explicit opt-in exposes proof/salt in args & rawValues, but summary stays redacted
    const unredacted = decodeCalldata(data, { includeSecrets: true, includeRaw: true });
    assert.equal(unredacted.redacted, false, action);
    assert.equal(unredacted.args.proof, SECRET_PROOF, action);
    assert.equal(unredacted.args.salt, SECRET_SALT, action);
    assert.equal(unredacted.args.proofBytes, 16, action);
    assert.equal(unredacted.args.proofDigest, expectedDigest, action);
    assert.ok(!unredacted.summary.includes('deadbeef'), `${action} summary must stay redacted`);
    assert.ok(!unredacted.summary.includes('fefefefe'), `${action} summary must stay redacted`);
  }

  // Empty proof (0 bytes) works and stays redacted
  const emptyReveal = buildUnsignedTx({ action: 'revealAndFalsify', chainId: 1n, registry: REG, params: { bondId: '1', proof: '0x', salt: SECRET_SALT } }).data;
  const emptyDecoded = decodeCalldata(emptyReveal);
  assert.equal(emptyDecoded.ok, true);
  assert.equal(emptyDecoded.args.proofBytes, 0);
  assert.equal(emptyDecoded.args.proofDigest, proofDigestOf(new Uint8Array(0), SECRET_SALT));
  assert.ok(!JSON.stringify(emptyDecoded).includes('fefefefe'));

  // hunt.commit is forbidden in Safe batches but is not a reveal
  const huntCommit = buildExtensionTx({ action: 'hunt.commit', chainId: 1n, contract: POOL, params: EXT_CASES['hunt.commit'] }).data;
  assert.equal(isRevealSelector(huntCommit), false);
  assert.equal(isSafeForbiddenSelector(huntCommit), true);
});
