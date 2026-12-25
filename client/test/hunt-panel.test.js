// hunt-panel.test.js - the "How to hunt" panel (views.js renderHunt) under a fake DOM: the C1 blinded digest, the honest
// statement of what the commit scheme does and does not stop (review 2 C1/V1, A5(i)), the 500,000 gas limit (C2), and that the
// registry cross-check never carries the real proof, salt or digest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { buildCanaryBackup } from '../js/claim-build.js';
import { renderHunt, proofMistakeText, HUNT_PROTECTION_TEXT, REVEAL_GAS } from '../js/views.js';
import { commitHashLocal, proofDigestOf, COMMIT_DOMAIN_HASH } from '../js/commit.js';
import { utf8ToBytes, bytesToHex } from '../js/bytes.js';
import { keccak256Hex } from '../js/keccak.js';
import { PHASE1_BY_CODEHASH } from '../js/phase1.js';
import { MAX_SHELL_PROOF_BYTES } from '../js/claimant.js';
import { RegistryReader } from '../js/registry.js';
import { Sources } from '../js/sources.js';
import { liveClients, REG as NODE_REG } from './helpers/fake-node.js';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';

const REGISTRY = '0x5fbdb2315678afecb367f032d93f642f64180aa3';
const HUNTER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const SALT = '0x82a6dbd1516d4933d956e63722d1b1223c2fe8b8578a952deac84211056d69ce';
const PROOF = 'the black swan';
const REAL_DIGEST = '0x2fe0ad43c97397ddf6935dc136d354e0a6771d1f9f4a751078f3b2d9e0e930d6';
const REAL_COMMIT = '0x97fc6c04933288f59f55a6474281ea30379feadda9424dfe68873f5fd7890b87';

const HASH_A = '0x' + '11'.repeat(32);
const HASH_B = '0x' + '22'.repeat(32);
/** A loaded bond view as the detail page hands it over; the verifier is unknown to this client unless `codehash` says otherwise. */
const bondView = ({ id = 3n, state = 1n, claimParams = HASH_A, codehash = HASH_B, code = { hash: codehash, size: 10 }, deposit = 10n ** 16n, ...bond } = {}) =>
  ({ id, bond: { state, claimParams, verifierCodehash: codehash, commitDepositWei: deposit, closedAt: 0n, ...bond }, verifierCode: code });

const baseCtx = (reader) => ({ reader, settings: { chainId: 31337n, registry: REGISTRY }, info: { commitMaturity: 600n, revealWindow: 86400n } });

async function panel(reader, preset = { bondId: 3n, deposit: 10n ** 16n, view: bondView() }, ctx = {}) {
  const root = renderHunt({ ...baseCtx(reader), ...ctx }, preset);
  const byId = (id) => findAll(root, (n) => n.attrs.id === id)[0];
  byId('h-bond').value = '3';
  byId('h-hunter').value = HUNTER;
  byId('h-proof').value = PROOF;
  byId('h-salt').value = SALT;
  const button = (label) => findAll(root, (n) => n.tag === 'button' && n.text === label)[0];
  const form = findAll(root, (n) => n.attrs.class === 'hunt-form')[0];
  /** Submit and wait until the async compute() is through. */
  const compute = async () => {
    await fire(form, 'submit');
    await new Promise((r) => setTimeout(r, 0));
    return textOf(byId('h-out'));
  };
  return { root, out: byId('h-out'), button, byId, form, compute };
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
    // CJ-3: the proof and the salt come from the backup file at run time; signing uses a keystore, never a raw key on the command line
    assert.match(t, /"revealAndFalsify\(uint256,bytes,bytes32\)" 3 "\$\(jq -r \.proofHex <path\/to\/your-commit-backup\.json>\)" "\$\(jq -r \.salt /);
    assert.ok(!t.includes(SALT.slice(2)) && !t.includes(bytesToHex(utf8ToBytes(PROOF)).slice(2)), 'neither the salt nor the proof is printed');
    assert.ok(!/--private-key/.test(t));
    assert.equal(t.match(/--account <keystore>/g).length, 2);
    assert.equal(t.match(/ --chain 31337/g).length, 2, 'CLI-2: both sends pin the connected chain');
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
    assert.match(t, /--value <commitDepositWei> --rpc-url/);
    assert.match(t, /exactly the commitDepositWei of the bond/);
  });
});

test('CJ-3: every printed command is one valid shell line once the placeholders are filled in', async () => {
  await withFakeDom(async () => {
    const { out, compute } = await panel({});
    await compute();
    const commands = findAll(out, (n) => n.tag === 'pre' && /^cast send/.test(n.text)).map((n) => n.text);
    assert.equal(commands.length, 2);
    for (const c of commands) {
      const filled = c.replace('<keystore>', 'hunter').replaceAll('<path/to/your-commit-backup.json>', '/dev/null');
      const r = spawnSync('bash', ['-n', '-c', filled], { encoding: 'utf8' });
      assert.equal(r.status, 0, `${c}\n${r.stderr}`);
      assert.ok(!/[<>()]/.test(filled.replace(/"[^"]*"/g, '')), 'no text that the shell would read as syntax: ' + filled);
    }
    assert.match(commands[0], /--value 10000000000000000 --rpc-url https:\/\/rpc\.example\.org --account <keystore> --chain 31337$/);
  });
});

test('reveal gas: the printed limit and its text follow the claim and the proof; an unknown claim counts as the longest', async () => {
  await withFakeDom(async () => {
    const limitOf = async (preset, proof, reader = {}) => {
      const p = await panel(reader, preset);
      if (proof) p.byId('h-proof').value = proof;
      const t = await p.compute();
      const n = Number(/--gas-limit (\d+) /.exec(t)[1]);
      assert.ok(t.includes('Set the gas limit explicitly to ' + String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')), 'the text names the printed limit');
      return n;
    };
    const long = '0x' + 'ab'.repeat(2048);
    assert.equal(await limitOf({ bondId: 3n, view: bondView() }), 500_000);
    assert.equal(await limitOf({ bondId: 3n, view: bondView({ claimParams: long }) }), 642_000);
    assert.equal(await limitOf({ bondId: 3n, view: bondView() }, 'x'.repeat(12_288)), 709_000);
    assert.equal(await limitOf({ bondId: 3n, deposit: 1n }), 642_000, 'nothing known about the claim');
    assert.equal(await limitOf({ bondId: 3n, deposit: 1n, claimParams: HASH_A }), 500_000);
  });
});

test('CJ-5: no command for a bond that cannot be challenged; an unreadable state is said and does not stop the local computation', async () => {
  await withFakeDom(async () => {
    const red = (out) => findAll(out, (n) => (n.attrs.class || '') === 'banner banner-red').map((n) => textOf(n)).join(' ');
    for (const [view, why] of [
      [bondView({ state: 0n }), /Bond #3 does not exist/],
      [bondView({ state: 3n }), /Bond #3 is FALSIFIED.*NotSlashable/],
      [bondView({ state: 4n }), /Bond #3 is WITHDRAWN.*NotSlashable/],
      [bondView({ code: { hash: HASH_A, size: 10 } }), /verifier code of bond #3 has changed.*VerifierCodeChanged/],
    ]) {
      const { out, compute } = await panel({}, { bondId: 3n, view });
      const t = await compute();
      assert.match(red(out), why);
      assert.ok(t.includes(REAL_COMMIT), 'the local result stays');
      assert.doesNotMatch(t, /cast send|Unsigned transaction/);
    }
    for (const state of [1n, 2n]) {
      assert.match(await (await panel({}, { bondId: 3n, view: bondView({ state }) })).compute(), /cast send .*commitChallenge/);
    }

    // another bond id than the page's, or no page at all: the bond is read from the chain, by its id only
    const asked = [];
    const reader = { loadBonds: async (ids) => { asked.push(ids); return [bondView({ id: ids[0], state: ids[0] === 4n ? 4n : 1n, deposit: 777n })]; } };
    const other = await panel(reader);
    other.byId('h-bond').value = '4';
    assert.match(await other.compute(), /Bond #4 is WITHDRAWN/);
    const alone = await panel(reader, {});
    assert.match(await alone.compute(), /--value 777 /, 'and its deposit is used');
    assert.deepEqual(asked, [[4n], [3n]]);

    for (const loadBonds of [async () => { throw new Error('timeout'); }, async () => [{ id: 3n, bond: null, verifierCode: null }], async () => [bondView({ code: null })]]) {
      const t = await (await panel({ loadBonds }, {})).compute();
      assert.match(t, /could not be read/);
      assert.match(t, /cast send .*commitChallenge/, 'the user can still go on, warned');
    }
  });
});

test('CJ-5: a disagreement found while reading the bond is red and stops the commands', async () => {
  await withFakeDom(async () => {
    const { SourceDisagreement } = await import('../js/sources.js');
    let told = 0;
    const root = renderHunt({ ...baseCtx({ loadBonds: async () => { throw new SourceDisagreement('bond data differs'); } }), onDisagreement: () => { told++; } });
    const byId = (id) => findAll(root, (n) => n.attrs.id === id)[0];
    for (const [id, v] of [['h-bond', '3'], ['h-hunter', HUNTER], ['h-proof', PROOF], ['h-salt', SALT]]) byId(id).value = v;
    await fire(findAll(root, (n) => n.attrs.class === 'hunt-form')[0], 'submit');
    await new Promise((r) => setTimeout(r, 0));
    const t = textOf(byId('h-out'));
    assert.match(t, /RPC DISAGREE/);
    assert.doesNotMatch(t, /cast send/);
    assert.equal(told, 1);
  });
});

/** The hunt page on real readers and fake nodes: the page connects first, then the test moves `chain` on. */
async function livePage(chain, nodes = [{}], preset = {}) {
  const sent = [];
  const reader = new Sources(liveClients(chain, nodes, sent).map((client) => new RegistryReader(client, NODE_REG)));
  const info = await reader.connect();
  let told = 0;
  const p = await panel(reader, preset, { settings: { chainId: 31337n, registry: NODE_REG }, info, onDisagreement: () => { told++; } });
  const compute = async () => {
    await fire(p.form, 'submit');
    for (let i = 0; i < 200 && /Computing\.\.\./.test(textOf(p.out)); i++) await new Promise((r) => setTimeout(r, 1));
    return textOf(p.out);
  };
  return { ...p, compute, reader, info, sent, told: () => told };
}
const seconds = () => Math.floor(Date.now() / 1000);
/** Options of a chain on which bond 3 is made in block 9. */
const bornAt9 = (n) => ({ bondOverridesById: { 3: n < 9n ? { state: 0n, commitDepositWei: 0n, claimParams: '0x' } : { commitDepositWei: 777n } } });

test('CJ-1 / CJ-5: a bond made after the page connected gets its commands; "does not exist" is only said of the newest block, which is named', async () => {
  await withFakeDom(async () => {
    for (const nodes of [[{}], [{}, {}]]) {
      const chain = { latest: 5n, timestamp: seconds(), at: bornAt9 };
      const p = await livePage(chain, nodes);
      let t = await p.compute();
      assert.match(t, /Bond #3 does not exist in this registry as of block 5 \(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC, \d+s old\)/);
      assert.match(t, /If it was made just now, wait for the receipt of that transaction and compute again/);
      assert.doesNotMatch(t, /cast send/);
      // the bond is made while the page stays open: same form, nothing refreshed
      chain.latest = 9n;
      p.sent.length = 0;
      t = await p.compute();
      assert.match(t, /Bond #3 is ACTIVE as of block 9 /);
      assert.match(t, /cast send .*commitChallenge.* --value 777 /);
      assert.match(t, /--gas-limit 500000 /, 'the limit follows the claim that was read');
      assert.doesNotMatch(t, /does not exist/);
      assert.equal(p.reader.block.number, 5n, 'the rest of the page stays pinned');
      const digest = /proofDigest = keccak256\(salt \+\+ proof\): 0x([0-9a-f]{64})/.exec(t)[1];
      for (const secret of [SALT.slice(2), digest, bytesToHex(utf8ToBytes(PROOF)).slice(2)]) assert.ok(!p.sent.join().includes(secret), 'D23: the read names the bond only');
      assert.equal(p.told(), 0);
    }
  });
});

test('CJ-1 / CJ-5: when the newest block cannot be read, a missing bond is not known to be missing; a lie or another chain stops the commands', async () => {
  await withFakeDom(async () => {
    const chainOf = () => ({ latest: 5n, timestamp: seconds(), at: bornAt9 });
    const late = chainOf();
    const blind = await livePage(late);
    late.blockOf = () => null; // the pinned read still answers, a new connection fails
    let t = await blind.compute();
    assert.match(t, /Bond #3 does not exist as of block 5 \(.*and the newest block could not be read \(.+\), so a bond made since then is not ruled out/);
    assert.match(t, /cast send .*commitChallenge.* --value <commitDepositWei> /);
    assert.match(t, /--gas-limit 642000 /, 'the claim is unknown: the longest one is assumed');

    const chain = chainOf();
    const second = {};
    const lied = await livePage(chain, [{}, second]);
    chain.latest = 9n;
    second.at = () => bornAt9(5n); // this endpoint denies the new bond
    t = await lied.compute();
    assert.match(t, /RPC DISAGREE/);
    assert.doesNotMatch(t, /cast send/);
    assert.equal(lied.told(), 1);
    assert.equal(lied.reader.agreement.level, 'red', 'it counts for the whole page');

    const moved = chainOf();
    const other = await livePage(moved);
    moved.chainIdHex = '0x1';
    t = await other.compute();
    assert.match(t, /now reports chain 1, not the chain this page connected to/);
    assert.doesNotMatch(t, /cast send/);
  });
});

test('CJ-5: every bond state is shown with the block it was read at; an old one is amber and says how to read it again', async () => {
  await withFakeDom(async () => {
    const run = async (view, age) => {
      const p = await panel({}, { bondId: 3n, view }, { info: { commitMaturity: 600n, revealWindow: 86400n, block: { number: 29n, timestamp: BigInt(seconds() - age) } } });
      return { t: await p.compute(), amber: findAll(p.out, (n) => (n.attrs.class || '') === 'banner banner-amber').map((n) => textOf(n)).filter((s) => s.startsWith('Bond #')).join(' ') };
    };
    const fresh = await run(bondView({ state: 2n }), 10);
    assert.match(fresh.t, /Bond #3 is UNBONDING as of block 29 \([^)]*1\ds old\)/);
    assert.equal(fresh.amber, '');
    const old = await run(bondView(), 4000);
    assert.match(old.amber, /Bond #3 is ACTIVE as of block 29 \([^)]* old\)\. That is old: a bond that closed since then makes the commit revert/);
    assert.match(old.amber, /"Refresh from chain" reads it again: what you typed stays, but this result is cleared, so compute again/);
    assert.match(old.t, /cast send/);
    assert.match((await run(bondView({ state: 3n }), 10)).t, /Bond #3 is FALSIFIED as of block 29 /);
    assert.match((await run(bondView({ code: { hash: HASH_A, size: 10 } }), 10)).t, /has changed since the bond was made.* Read as of block 29 /);
  });
});

test('a proof that the printed reveal cannot carry gets no commit command, and the limit is the one of a real shell', { skip: process.platform !== 'linux' && 'the limit is the one of Linux' }, async () => {
  const argv = (n) => spawnSync('bash', ['-c', 'x=$(head -c ' + 2 * n + ' /dev/zero | tr "\\0" a); /bin/true "0x$x"']).status;
  assert.deepEqual([argv(MAX_SHELL_PROOF_BYTES), argv(MAX_SHELL_PROOF_BYTES + 1)], [0, 126]);
  await withFakeDom(async () => {
    const run = async (proof, fmt) => {
      const p = await panel({});
      p.byId('h-fmt').value = fmt;
      p.byId('h-proof').value = proof;
      return p.compute();
    };
    assert.match(await run('0x' + 'ab'.repeat(MAX_SHELL_PROOF_BYTES), 'hex'), /cast send .*commitChallenge/);
    for (const [proof, fmt] of [['0x' + 'ab'.repeat(MAX_SHELL_PROOF_BYTES + 1), 'hex'], ['x'.repeat(MAX_SHELL_PROOF_BYTES + 1), 'utf8']]) {
      const t = await run(proof, fmt);
      assert.match(t, /The proof is 65,535 bytes long.*at most 65,534 bytes/);
      assert.doesNotMatch(t, /cast send|proofDigest|Download commitment backup/);
    }
    // hex typed as text is asked about at every size, before its length as text is held against it
    for (const n of [32_768, MAX_SHELL_PROOF_BYTES]) assert.match(await run('0x' + 'ab'.repeat(n), 'utf8'), /looks like 0x hex/);
  });
});

test('CJ-4: a proof that cannot falsify the bond prints no command without an explicit override; "no problem found" is never a promise', async () => {
  await withFakeDom(async () => {
    const canary = Object.entries(PHASE1_BY_CODEHASH).find(([, v]) => v.claimKind === 'canary')[0];
    const viewFor = (secret) => bondView({ codehash: canary, claimParams: keccak256Hex(utf8ToBytes(secret)) });

    const good = await panel({}, { bondId: 3n, view: viewFor(PROOF) });
    const okText = await good.compute();
    assert.match(okText, /Local proof check: no problem found/);
    assert.match(okText, /equals the canary hash/);
    assert.match(okText, /not a guarantee/);
    assert.match(okText, /cast send/);
    assert.equal(findAll(good.out, (n) => /chip-ok/.test(n.attrs.class || '') && /local|proof/i.test(n.text)).length, 0, 'not shown in green');

    const bad = await panel({}, { bondId: 3n, view: viewFor('another secret') });
    let t = await bad.compute();
    assert.match(t, /this proof cannot falsify the bond/);
    assert.match(t, /does not equal the canary hash/);
    assert.ok(t.includes(REAL_COMMIT));
    assert.doesNotMatch(t, /cast send|Unsigned transaction/);
    const box = bad.byId('h-override');
    assert.equal(box.attrs.type, 'checkbox');
    assert.ok(findAll(bad.out, (n) => n.tag === 'label' && n.attrs.for === 'h-override').length === 1);
    box.checked = true;
    fire(box, 'change');
    t = textOf(bad.out);
    assert.match(t, /cast send .*commitChallenge/);
    assert.match(t, /this proof cannot falsify the bond/, 'the warning stays');
    box.checked = false;
    fire(box, 'change');
    assert.doesNotMatch(textOf(bad.out), /cast send/);
    // the override belongs to one computation
    box.checked = true;
    fire(box, 'change');
    assert.doesNotMatch(await bad.compute(), /cast send/);

    // an unknown verifier says that nothing was checked
    assert.match(await (await panel({})).compute(), /Local proof check: not conclusive: unknown verifier kind/);
  });
});

test('CJ-4: hex typed as text asks which one is meant, unless the text itself is a proof', async () => {
  await withFakeDom(async () => {
    const canary = Object.entries(PHASE1_BY_CODEHASH).find(([, v]) => v.claimKind === 'canary')[0];
    const hexProof = '0x' + 'a1'.repeat(20);
    const digestOf = (bytes) => proofDigestOf(bytes, SALT);
    const run = async (view) => {
      const p = await panel({}, { bondId: 3n, view });
      p.byId('h-proof').value = hexProof;
      return { p, t: await p.compute() };
    };
    const { p, t } = await run(bondView());
    assert.match(t, /looks like 0x hex/);
    assert.doesNotMatch(t, /cast send|proofDigest|Download commitment backup/, 'no digest and no backup of a proof that may be the wrong one');
    await p.button('Use it as 0x hex bytes').listeners.click[0]();
    let after = textOf(p.out);
    assert.equal(p.byId('h-fmt').value, 'hex');
    assert.ok(after.includes(digestOf(new Uint8Array(20).fill(0xa1))));
    assert.match(after, /cast send/);

    const text = (await run(bondView())).p;
    await text.button('Keep it as text').listeners.click[0]();
    after = textOf(text.out);
    assert.ok(after.includes(digestOf(utf8ToBytes(hexProof))));
    assert.match(after, /cast send/);
    // the line break after a kept text is committed too: it is still pointed out
    const kept = await panel({});
    kept.byId('h-proof').value = hexProof + '\n';
    assert.match(await kept.compute(), /looks like 0x hex/);
    await kept.button('Keep it as text').listeners.click[0]();
    assert.match(textOf(kept.out), /ends in a line break.*cast send/);
    // the answer was about that text: another one is asked about again
    text.byId('h-proof').value = hexProof + 'ff';
    fire(text.form, 'input');
    assert.match(await text.compute(), /looks like 0x hex/);

    // a canary whose secret IS that text: the local check settles it, nobody is asked
    const literal = await run(bondView({ codehash: canary, claimParams: keccak256Hex(utf8ToBytes(hexProof)) }));
    assert.match(literal.t, /no problem found/);
    assert.match(literal.t, /cast send/);

    // a trailing line break is part of the proof: said, not guessed
    const nl = await panel({});
    nl.byId('h-proof').value = PROOF + '\n';
    assert.match(await nl.compute(), /ends in a line break/);
  });
});

test('a commit that would not hold settlement open is warned about before the deposit is spent, by the later of the block and this clock', async () => {
  await withFakeDom(async () => {
    const show = async (bond, block = null) => {
      const info = { commitMaturity: 600n, revealWindow: 86400n, ...(block === null ? {} : { block: { number: 9n, timestamp: BigInt(block) } }) };
      const { out, compute } = await panel({}, { bondId: 3n, view: bondView({ state: 2n, ...bond }) }, { info });
      const t = await compute();
      assert.match(t, /cast send .*commitChallenge/, 'a warning: the hunter decides');
      return findAll(out, (n) => (n.attrs.class || '') === 'banner banner-amber').map((n) => textOf(n)).join(' ');
    };
    const now = seconds();
    for (const block of [null, now, now - 7200]) {
      assert.match(await show({ unbondReadyAt: BigInt(now - 5), holdUntil: 0n }, block), /NO HOLDBACK: .*settle\(\) can close the bond before you can reveal/);
      assert.match(await show({ unbondReadyAt: BigInt(now + 300), holdUntil: 0n }, block), /HOLDBACK AT RISK/);
      assert.doesNotMatch(await show({ unbondReadyAt: BigInt(now + 86400), holdUntil: 0n }, block), /HOLDBACK/);
    }
    assert.match(await show({ unbondReadyAt: BigInt(now + 3600), holdUntil: 0n }, now + 7200), /NO HOLDBACK/, 'the chain can be ahead of this clock');
    assert.match(await show({}), /HOLDBACK UNKNOWN/, 'not read is said, not passed over');
    const { compute } = await panel({}, { bondId: 3n, view: bondView() });
    assert.doesNotMatch(await compute(), /HOLDBACK/);
  });
});

test('a canary secret backup typed as the proof is named and gets no command without an override; no kind of mistake is passed over', async () => {
  await withFakeDom(async () => {
    const backup = buildCanaryBackup(utf8ToBytes('correct horse battery staple'));
    const text = JSON.stringify(backup, null, 2);
    const canary = Object.entries(PHASE1_BY_CODEHASH).find(([, v]) => v.claimKind === 'canary')[0];
    for (const view of [bondView(), bondView({ codehash: canary, claimParams: backup.canaryHash })]) {
      const p = await panel({}, { bondId: 3n, view });
      p.byId('h-proof').value = text;
      const t = await p.compute();
      const red = findAll(p.out, (n) => (n.attrs.class || '') === 'banner banner-red').map((n) => textOf(n)).join(' ');
      assert.match(red, /backup file, not the secret in it.*secretHex.*0x hex/);
      assert.ok(!t.includes(backup.secretHex.slice(2)), 'the secret is not repeated in the page');
      assert.doesNotMatch(t, /cast send|Unsigned transaction/);
      const box = p.byId('h-override');
      box.checked = true;
      fire(box, 'change');
      assert.match(textOf(p.out), /cast send .*commitChallenge/);
      // what the text says to do works
      p.byId('h-proof').value = backup.secretHex;
      p.byId('h-fmt').value = 'hex';
      assert.match(await p.compute(), /cast send .*commitChallenge/);
      assert.doesNotMatch(textOf(p.out), /backup file, not the secret/);
    }
    // the bond asks for exactly these bytes, at a verifier this page does not know: as in popper-cli, there is nothing to point out
    const exact = await panel({}, { bondId: 3n, view: bondView({ claimParams: keccak256Hex(utf8ToBytes(text)) }) });
    exact.byId('h-proof').value = text;
    assert.match(await exact.compute(), /cast send .*commitChallenge/);

    assert.deepEqual(proofMistakeText({ code: 'NEW_KIND', problem: 'the proof is odd', fix: 'make it even' }), 'The proof is odd: make it even.');
    for (const code of ['HEX_TEXT', 'LINE_BREAK', 'CANARY_BACKUP']) assert.doesNotMatch(proofMistakeText({ code, problem: 'x', fix: 'y' }), /x: y/, 'the page has its own words: it has no --proof-format');
  });
});

test('CJ-6: editing any input, or generating a salt, removes the result at once', async () => {
  await withFakeDom(async () => {
    const p = await panel({});
    for (const edit of [() => fire(p.form, 'input'), () => fire(p.form, 'change'), () => p.button('Generate random salt').listeners.click[0]()]) {
      p.byId('h-salt').value = SALT;
      assert.match(await p.compute(), /cast send/);
      edit();
      const t = textOf(p.out);
      assert.ok(!t.includes(REAL_COMMIT) && !/cast send/.test(t));
      assert.match(t, /The inputs changed: compute again/);
    }
    // nothing on screen: typing does not make the page talk
    const fresh = await panel({});
    fire(fresh.form, 'input');
    assert.equal(textOf(fresh.out), '');
  });
});

test('CJ-7: an answer for earlier inputs never replaces, or joins, a newer result', async () => {
  await withFakeDom(async () => {
    const waiting = [];
    const reader = { commitHashOnChain: (bondId, hunter, digest, salt) => new Promise((resolve) => waiting.push(() => resolve(commitHashLocal({ chainId: 31337n, registry: REGISTRY, bondId, hunter, proofDigest: digest, salt })))) };
    const p = await panel(reader);
    const cross = () => p.button('Compute and cross-check with registry').listeners.click[0]();
    const slow = cross();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(waiting.length, 1);
    p.byId('h-proof').value = 'another proof';
    fire(p.form, 'input');
    assert.ok(!textOf(p.out).includes(REAL_COMMIT), 'the edit cleared the pending result');
    const quick = await p.compute();
    assert.ok(!quick.includes(REAL_COMMIT) && /cast send/.test(quick));
    waiting[0]();
    await slow;
    assert.equal(textOf(p.out), quick, 'the late answer changed nothing');
  });
});

test('hunt panel: the commit is exported as an unsigned transaction; the reveal is not', async () => {
  await withFakeDom(async () => {
    const { out, compute } = await panel({});
    const t = await compute();
    assert.match(t, /Unsigned transaction: commitChallenge/);
    assert.match(t, /Value \(wei\) 10000000000000000/);
    assert.doesNotMatch(t, /Unsigned transaction: revealAndFalsify|Show secret reveal data/);
    assert.equal(findAll(out, (n) => n.tag === 'details').length, 1, 'folded');
    // without the exact deposit there is no transaction to export
    assert.doesNotMatch(await (await panel({}, { bondId: 3n })).compute(), /Unsigned transaction/);
  });
});

test('D23: the lookup below the form refuses the salt, the proof and the digest of this form before any request', async () => {
  await withFakeDom(async () => {
    let calls = 0;
    const reader = { getCommit: async () => { calls++; return { bondId: 0n, deposit: 0n, committedAt: 0n }; } };
    const p = await panel(reader);
    const proofWord = '0x' + 'c3'.repeat(32);
    p.byId('h-proof').value = proofWord;
    p.byId('h-fmt').value = 'hex';
    const lookup = async (hash) => {
      p.byId('hc-hunter').value = HUNTER;
      p.byId('hc-hash').value = hash;
      await fire(findAll(p.root, (n) => n.attrs.class === 'commit-check-form')[0], 'submit');
      return textOf(p.byId('hc-out'));
    };
    assert.match(await lookup(SALT), /That is your salt/, 'also before anything was computed');
    assert.match(await lookup(proofWord), /That is your proof/);
    const digest = proofDigestOf(new Uint8Array(32).fill(0xc3), SALT);
    await p.compute();
    // the values of an earlier computation stay secret after the form changed
    p.byId('h-salt').value = '0x' + '01'.repeat(32);
    p.byId('h-proof').value = 'x';
    fire(p.form, 'input');
    for (const [v, name] of [[digest, 'proofDigest'], [SALT, 'salt'], [proofWord, 'proof']]) assert.match(await lookup(v), new RegExp('That is your ' + name));
    assert.equal(calls, 0);
    assert.match(await lookup('0x' + '99'.repeat(32)), /NOT_FOUND/);
    assert.equal(calls, 1);
  });
});

test('a MISMATCH of the registry cross-check prints no command; a check that could not run says so and leaves them', async () => {
  await withFakeDom(async () => {
    const run = async (commitHashOnChain) => {
      const p = await panel({ commitHashOnChain });
      await p.button('Compute and cross-check with registry').listeners.click[0]();
      return textOf(p.out);
    };
    const wrong = await run(async () => HASH_A);
    assert.match(wrong, /MISMATCH.*Do NOT commit/);
    assert.doesNotMatch(wrong, /cast send|Unsigned transaction/);
    const failed = await run(async () => { throw new Error('timeout'); });
    assert.match(failed, /CHECK FAILED/);
    assert.match(failed, /cast send .*commitChallenge/);
  });
});

test('a bond whose vault or token tells each endpoint something else: the panel says so in red, and the reveal command stays', async () => {
  await withFakeDom(async () => {
    const LINE = (part) => new RegExp(`THE TWO RPC ENDPOINTS DIFFER ABOUT THIS BOND: ${part} not shown\\..*What a reveal would pay is unknown\\.`);
    for (const [part, second] of [['slashable', { consts: { bondCount: 3, live: 2 } }], ['token', { decimals: '0x' + '12'.padStart(64, '0') }], [null, {}]]) {
      const sources = new Sources(liveClients({ latest: 5n, consts: { bondCount: 3 } }, [{}, second]).map((client) => new RegistryReader(client, NODE_REG)));
      const info = await sources.connect();
      const [view] = await sources.loadBonds([3n]);
      const ctx = { info, settings: { chainId: 31337n, registry: NODE_REG } };
      // the view the page has loaded, and the one the panel reads itself
      for (const preset of [{ bondId: 3n, deposit: 10n ** 16n, view }, {}]) {
        const p = await panel(sources, preset, ctx);
        const t = await p.compute();
        for (let i = 0; i < 50 && /^Computing/.test(textOf(p.out)); i++) await new Promise((r) => setTimeout(r, 1));
        const shown = /^Computing/.test(t) ? textOf(p.out) : t;
        const red = findAll(p.out, (n) => n.attrs.class === 'banner banner-red').map(textOf);
        if (part) assert.ok(red.length === 1 && LINE(part).test(red[0]), `${part}: ${shown}`);
        else assert.deepEqual(red, []);
        assert.match(shown, /revealAndFalsify\(uint256,bytes,bytes32\)/);
        assert.match(shown, /commitChallenge\(uint256,bytes32\)/);
      }
    }
  });
});
