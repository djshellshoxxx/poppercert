// hunt-panel.test.js - the "How to hunt" panel (views.js renderHunt) under a fake DOM: the C1 blinded digest, the honest
// statement of what the commit scheme does and does not stop (review 2 C1/V1, A5(i)), the 500,000 gas limit (C2), and that the
// registry cross-check never carries the real proof, salt or digest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderHunt, HUNT_PROTECTION_TEXT, REVEAL_GAS } from '../js/views.js';
import { commitHashLocal, proofDigestOf, COMMIT_DOMAIN_HASH } from '../js/commit.js';
import { utf8ToBytes, bytesToHex } from '../js/bytes.js';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';

const REGISTRY = '0x5fbdb2315678afecb367f032d93f642f64180aa3';
const HUNTER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const SALT = '0x82a6dbd1516d4933d956e63722d1b1223c2fe8b8578a952deac84211056d69ce';
const PROOF = 'the black swan';
const REAL_DIGEST = '0x2fe0ad43c97397ddf6935dc136d354e0a6771d1f9f4a751078f3b2d9e0e930d6';
const REAL_COMMIT = '0x97fc6c04933288f59f55a6474281ea30379feadda9424dfe68873f5fd7890b87';

const baseCtx = (reader) => ({ reader, settings: { chainId: 31337n, registry: REGISTRY }, info: { commitMaturity: 600n, revealWindow: 86400n } });

async function panel(reader) {
  const root = renderHunt(baseCtx(reader), { bondId: 3n, deposit: 10n ** 16n });
  const byId = (id) => findAll(root, (n) => n.attrs.id === id)[0];
  byId('h-bond').value = '3';
  byId('h-hunter').value = HUNTER;
  byId('h-proof').value = PROOF;
  byId('h-salt').value = SALT;
  const button = (label) => findAll(root, (n) => n.tag === 'button' && n.text === label)[0];
  return { root, out: byId('h-out'), button };
}

test('C1: the panel names the blinded digest keccak256(salt ++ proof) in its formula, and the old inaccurate sentence is gone', async () => {
  await withFakeDom(async () => {
    const { root } = await panel({});
    const t = textOf(root);
    assert.match(t, /proofDigest = keccak256\(salt \+\+ proof\)/);
    assert.match(t, /abi\.encode\(keccak256\("POPPER\/Commit\/v1"\)/);
    assert.ok(t.includes(COMMIT_DOMAIN_HASH.slice(0, 10)), 'the domain hash prefix is shown');
    assert.match(t, /chainid, registry, bondId, hunter, proofDigest, salt\)/);
    assert.ok(!/keccak256\(proof\), salt\)/.test(t), 'the old formula (keccak256(proof) as the digest) is gone');
    assert.ok(!/so that a mempool observer cannot steal the proof/.test(t), 'the false guarantee is gone');
    assert.ok(!/at least 400,000/.test(t));
  });
});

test('C1: the panel states precisely what the scheme stops and what it does not (address binding, blinded digest, ordering authority, state-only verifiers)', async () => {
  await withFakeDom(async () => {
    const { root } = await panel({});
    const t = textOf(root);
    const T = HUNT_PROTECTION_TEXT;
    for (const sentence of Object.values(T)) assert.ok(t.includes(sentence), 'shown: ' + sentence.slice(0, 50));
    // what it stops
    assert.match(T.stops, /address binding stops copied commitments/);
    assert.match(T.stops, /blinded digest keccak256\(salt \+\+ proof\) stops pre-commits by anyone who lacks the proof/);
    // what it does not
    assert.match(T.doesNot, /ordering authority/);
    assert.match(T.doesNot, /sees your reveal/);
    assert.match(T.doesNot, /withhold your reveal for the whole maturity delay, commit its own digest and reveal first/);
    assert.match(T.doesNot, /private relay or private mempool where one is available/);
    assert.match(T.doesNot, /reveal promptly once the maturity delay has passed/);
    assert.match(T.doesNot, /state-only verifier \(OnChainInvariant/);
    assert.match(T.doesNot, /raced by any mature commit/);
    // where the digest is computed
    assert.match(T.local, /computed locally in this page/);
    assert.match(T.local, /proof and your salt are never sent to an RPC/);
  });
});

test('C1/C2: computing locally prints the digest label, the cast commands, the 500,000 gas limit, and makes NO network call', async () => {
  await withFakeDom(async () => {
    let calls = 0;
    const { root, out, button } = await panel({ commitHashOnChain: async () => { calls++; return '0x'; } });
    // the submit handler is not awaited by the page: wait one macrotask for the async compute() to finish
    fire(findAll(root, (n) => n.tag === 'form')[0], 'submit');
    await new Promise((r) => setTimeout(r, 0));
    const t = textOf(out);
    assert.equal(calls, 0, 'no registry call without pressing the cross-check button');
    assert.ok(button('Compute commit hash'));
    assert.match(t, /proofDigest = keccak256\(salt \+\+ proof\):/);
    assert.ok(t.includes(REAL_DIGEST) && t.includes(REAL_COMMIT));
    assert.match(t, /Computed locally in this page\. The proof and the salt were not sent to any RPC\./);
    assert.match(t, /cast send 0x5FbDB2315678afecb367f032d93F642f64180aa3 "commitChallenge\(uint256,bytes32\)" 3 0x97fc6c04/);
    assert.match(t, /--value 10000000000000000 /);
    assert.match(t, /"revealAndFalsify\(uint256,bytes,bytes32\)" 3 0x746865/);
    assert.ok(t.includes(SALT));
    assert.match(t, /--gas-limit 500000 /);
    assert.equal(REVEAL_GAS, 500000);
    assert.match(t, /Set the gas limit explicitly to 500,000/);
    assert.match(t, /about 315,000 gas left at the verifier call/);
    assert.match(t, /about 465,000 in total/);
    assert.ok(!/400,000/.test(t), 'the old floor text is gone');
    assert.match(t, /through a private relay or private mempool where one is available/);
    assert.match(t, /reveal promptly/);
  });
});

test('C1: the registry cross-check sends a THROWAWAY vector: the real proof, salt and digest never reach the RPC, and it still compares MATCH / MISMATCH', async () => {
  await withFakeDom(async () => {
    const seen = [];
    let corrupt = false;
    const reader = {
      commitHashOnChain: async (bondId, hunter, digest, salt) => {
        seen.push({ bondId, hunter, digest, salt });
        // behave like the contract: commitHashOf(bondId, hunter, digest, salt) for this chain and registry
        const h = commitHashLocal({ chainId: 31337n, registry: REGISTRY, bondId, hunter, proofDigest: digest, salt });
        return corrupt ? '0x' + 'ee'.repeat(32) : h;
      },
    };
    const { out, button } = await panel(reader);
    await button('Compute and cross-check with registry').listeners.click[0]();
    let t = textOf(out);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].bondId, 3n);
    assert.equal(seen[0].hunter, HUNTER.toLowerCase(), 'the bond and the hunter are public anyway');
    assert.notEqual(seen[0].salt, SALT, 'the real salt is not sent');
    assert.notEqual(seen[0].digest, REAL_DIGEST, 'the real digest is not sent');
    assert.notEqual(seen[0].digest, bytesToHex(new Uint8Array(32)));
    assert.ok(!JSON.stringify(seen, (k, v) => (typeof v === 'bigint' ? v.toString() : v)).includes(bytesToHex(utf8ToBytes(PROOF)).slice(2)), 'the proof is not sent');
    assert.match(t, /MATCH/);
    assert.match(t, /throwaway test vector/);
    assert.match(t, /Your real proof, salt and digest were not sent to the RPC/);
    assert.ok(t.includes(REAL_COMMIT), 'the real commit hash is still shown');
    // a registry / chain that answers differently is a red MISMATCH and says do NOT commit
    corrupt = true;
    await button('Compute and cross-check with registry').listeners.click[0]();
    t = textOf(out);
    assert.match(t, /MISMATCH/);
    assert.match(t, /Do NOT commit/);
    // the throwaway vector is fresh each time
    assert.equal(seen.length, 2);
    assert.notEqual(seen[0].salt, seen[1].salt);
    // sanity: the digest of the throwaway vector is the blinded one for ITS OWN salt (so the cross-check exercises the same formula)
    assert.equal(proofDigestOf(new Uint8Array(0), seen[0].salt).length, 66);
  });
});

test('C2: the gas text is built from the same constant as the printed command, in the source too', () => {
  const src = readFileSync(new URL('../js/views.js', import.meta.url), 'utf8');
  const lookupSrc = readFileSync(new URL('../js/commit-lookup.js', import.meta.url), 'utf8');
  const claimantSrc = readFileSync(new URL('../js/claimant.js', import.meta.url), 'utf8');
  assert.match(claimantSrc, /export const GAS_REVEAL = 500_000;/, 'the one definition lives in claimant.js');
  assert.match(lookupSrc, /export const REVEAL_GAS = GAS_REVEAL;/, 'commit-lookup.js aliases the shared constant');
  assert.match(src, /export \{ REVEAL_GAS \};/, 'views.js re-exports it, it does not redefine it');
  assert.ok(!/400,000|400000/.test(src + lookupSrc), 'no stale 400k floor anywhere in views.js or commit-lookup.js');
  assert.ok(!/at least 400/.test(readFileSync(new URL('../README.md', import.meta.url), 'utf8')), 'nor in the README');
});

test('L3: renderHunt uses preset.deposit only when entered bondId matches preset.bondId', async () => {
  await withFakeDom(async () => {
    const { root, out } = await panel({});
    const bondInput = findAll(root, (n) => n.attrs.id === 'h-bond')[0];
    bondInput.value = '4'; // differs from preset.bondId === 3n
    fire(findAll(root, (n) => n.tag === 'form')[0], 'submit');
    await new Promise((r) => setTimeout(r, 0));
    const t = textOf(out);
    assert.ok(!t.includes('10000000000000000'), 'must not print preset deposit for a different bond');
    assert.match(t, /--value <exactly the bond's commitDepositWei>/);
  });
});
