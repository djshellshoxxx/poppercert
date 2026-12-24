// popper-claim.test.mjs - functional tests for tools/popper-claim.mjs (no network, no anvil): every subcommand, file modes, stdin,
// exit codes, and that no secret, signature or proof is ever printed or sent. The encodings themselves are checked against the real
// verifier bytecode in client/test/claim-build.anvil.test.js. Run: node --test tools/popper-claim.test.mjs. Licence: MIT.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, parseArgs, USAGE } from './popper-claim.mjs';
import { main as popperCli, UsageError } from './popper-cli.mjs';
import { decode, encode } from '../client/js/abi.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '../client/js/bytes.js';
import { buildClaimParams } from '../client/js/claim-build.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { manifestRoot, MANIFEST_SCHEMA, serializeManifest } from '../client/js/release-manifest.js';
import { VERIFIER_ABI } from '../client/js/registry-abi.js';
import { RpcClient } from '../client/js/rpc.js';

const CLI = fileURLToPath(new URL('./popper-claim.mjs', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'popper-claim-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let seq = 0;
const path = (name) => join(dir, `${seq++}-${name}`);
const file = (name, content) => { const p = path(name); writeFileSync(p, content); return p; };

const h = (b) => '0x' + b.repeat(32);
const KEY = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'; // anvil account 1; signatures below: `cast wallet sign --no-hash`
const TAG = h('7a');
const KC_SIG = '0x07dfaefc0cc03112328a911e31eb3dec3a065f962b681d006b794c4136f9819546e84d90491cf10cd3094a7c5195fffb36dda4df983782648fddde971fa304231c';
const KC_SIG_EIP191 = '0x41b73d6ec70c05688eb65d143af333943346ff32ab9ae4ca58cb94a651c3476c73a7e1cb9b34d9193527a46cda3800868316e46d10d26a7d0d7db324ac5be41d1b';
const SR_SIG = '0xe7c6a55845c349217857182b1987021ed642a839fd33eb49d912729381ca904a1e641c056d2d6b80a40633d27f640a0c3a916b49234b031d3599d381179fb5f11b';
const RELEASE = ['--name', 'popper-cli-linux-x64', '--version', '1.0.1', '--signed-hash', h('ee')];
const MANIFEST = { schema: MANIFEST_SCHEMA, hashAlgorithm: 'sha256', entries: [
  { name: 'popper-cli-linux-x64', version: '1.0.1', hash: h('c3') },
  { name: 'popper-cli-linux-x64', version: '1.0.0', hash: h('b2') },
] };
const KC_CLAIM = buildClaimParams('keyCompromise', { key: KEY, tag: TAG }).claimParams;
const SR_CLAIM = buildClaimParams('signedRelease', { releaseKey: KEY, manifestRoot: manifestRoot(MANIFEST) }).claimParams;

/** Run main(); asserts that none of `hidden` was printed. */
async function run(args, { io = {}, hidden = [], json = true } = {}) {
  const out = [];
  const err = [];
  const code = await main(json ? [...args, '--json'] : args, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), ...io });
  const all = [...out, ...err].join('\n').toLowerCase();
  for (const s of hidden) assert.ok(!all.includes(String(s).replace(/^0x/, '').toLowerCase()), 'secret material was printed');
  return { code, body: json && out.length ? JSON.parse(out.at(-1)) : null, text: out.join('\n'), err: err.join('\n') };
}

test('claim: every kind prints the same claimParams as the builder, as JSON and as text', async () => {
  const cases = {
    canary: [['--hash', h('ab')], { canaryHash: h('ab') }],
    keyCompromise: [['--key', KEY, '--tag', TAG], { key: KEY, tag: TAG }],
    signedRelease: [['--key', KEY, '--root', h('cc')], { releaseKey: KEY, manifestRoot: h('cc') }],
    onChainInvariant: [['--target', KEY, '--codehash', h('cd'), '--call-data', '0x01e1d114', '--op', '>=', '--bound', '1000'], { target: KEY, targetCodehash: h('cd'), callData: '0x01e1d114', op: 3, bound: 1000n }],
    registrySolvency: [['--registry', KEY, '--vault', '0x' + '00'.repeat(20)], { registry: KEY, vault: '0x' + '00'.repeat(20) }],
  };
  for (const [kind, [args, input]] of Object.entries(cases)) {
    const { claimParams } = buildClaimParams(kind, input);
    const r = await run(['claim', kind, ...args]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual([r.body.ok, r.body.command, r.body.kind, r.body.claimParams, r.body.check], [true, 'claim ' + kind, kind, claimParams, null]);
    assert.ok((await run(['claim', kind, ...args], { json: false })).text.split('\n').includes(claimParams), 'the hex stands alone on a line');
  }
  const a = (await run(['claim', 'keyCompromise', '--key', KEY, '--tag', 'random'])).body;
  const b = (await run(['claim', 'keyCompromise', '--key', KEY, '--tag', 'random'])).body;
  assert.notEqual(a.claimParams, b.claimParams, 'random tags differ');
});

test('canary: a generated secret goes only to a new 0600 file, and that file proves the claim', async () => {
  const out = path('secret.json');
  const r = await run(['claim', 'canary', '--generate-secret', out]);
  assert.equal(r.code, 0, r.err);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  const { secretHex, canaryHash } = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(secretHex.length, 66);
  assert.equal(r.body.claimParams, canaryHash);
  assert.equal(keccak256Hex(hexToBytes(secretHex)), canaryHash);
  assert.ok(!JSON.stringify(r).includes(secretHex.slice(2)), 'the secret was printed');

  const again = await run(['claim', 'canary', '--generate-secret', out]);
  assert.deepEqual([again.code, again.body.error.code], [1, 'FILE']);
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).secretHex, secretHex, 'an existing secret is never overwritten');

  const proof = path('proof.hex');
  const p = await run(['proof', 'canary', '--claim-params', canaryHash, '--secret-file', out, '--secret-format', 'json', '--out', proof], { hidden: [secretHex] });
  assert.equal(p.code, 0, p.err);
  assert.equal(readFileSync(proof, 'utf8'), secretHex + '\n');
  assert.equal(statSync(proof).mode & 0o777, 0o600);

  // the file goes straight into the hunter commit, as the printed next step says
  const backup = path('commit.json');
  const commit = ['hunter', 'commit', '--registry', KEY, '--chain', '31337', '--bond', '1', '--hunter', KEY, '--deposit-wei', '1', '--proof-file', proof, '--proof-format', 'hex', '--out', backup];
  assert.equal(await popperCli(commit, { writeOut() {}, writeErr() {} }), 0);
  assert.equal(JSON.parse(readFileSync(backup, 'utf8')).proofHex, secretHex);
});

test('canary: raw and hex secret files, and a real stdin pipe; the final line break is part of a raw secret and is pointed out', async () => {
  const secret = 'a passphrase of enough length';
  const hash = keccak256Hex(utf8ToBytes(secret));
  assert.equal((await run(['claim', 'canary', '--secret-file', file('raw', secret)], { hidden: [secret] })).body.claimParams, hash);
  assert.equal((await run(['claim', 'canary', '--secret-file', file('hex', bytesToHex(utf8ToBytes(secret)) + '\n'), '--secret-format', 'hex'])).body.claimParams, hash);
  const nl = await run(['claim', 'canary', '--secret-file', file('nl', secret + '\n')], { hidden: [secret] });
  assert.notEqual(nl.body.claimParams, hash);
  assert.ok(nl.body.warnings.some((w) => /ends with a line break/.test(w)));
  const piped = spawnSync('sh', ['-c', `(sleep 0.3; printf '%s' "$SECRET") | "$NODE" "$CLI" claim canary --secret-file - --json`], { env: { ...process.env, SECRET: secret, NODE: process.execPath, CLI }, encoding: 'utf8' });
  assert.equal(piped.status, 0, piped.stderr);
  assert.equal(JSON.parse(piped.stdout).claimParams, hash);

  const out = path('no-proof');
  const bad = await run(['proof', 'canary', '--claim-params', hash, '--secret-file', file('nl2', secret + '\n'), '--out', out], { hidden: [secret] });
  assert.equal(bad.code, 1);
  assert.match(bad.err, /line break at the end/);
  assert.ok(!existsSync(out), 'no file is left behind for evidence that proves nothing');
  assert.equal((await run(['claim', 'canary', '--secret-file', file('big', Buffer.alloc(70_000))])).code, 1);
  assert.match((await run(['claim', 'canary', '--secret-file', file('1025', Buffer.alloc(1025, 1))])).err, /1\.\.1024 bytes, got 1025/);
});

test('canary: a JSON backup or a hex file read as raw bytes would bond the hash of the text; the backup is refused, hex is pointed out', async () => {
  const backup = path('backup.json');
  const { claimParams } = (await run(['claim', 'canary', '--generate-secret', backup])).body;
  const { secretHex } = JSON.parse(readFileSync(backup, 'utf8'));
  const out = path('proof');
  for (const raw of [[], ['--secret-format', 'raw']]) {
    for (const args of [['claim', 'canary'], ['proof', 'canary', '--claim-params', claimParams, '--out', out]]) {
      const r = await run([...args, '--secret-file', backup, ...raw], { hidden: [secretHex] });
      assert.deepEqual([r.code, r.body.error.code], [1, 'FILE'], args.join(' '));
      assert.match(r.err, /popper-canary-secret\/v1 backup.*--secret-format json/);
    }
  }
  assert.ok(!existsSync(out));
  assert.equal((await run(['claim', 'canary', '--secret-file', backup, '--secret-format', 'json'])).body.claimParams, claimParams);
  // a bond that already pins the hash of such a text (made with another tool) can still be proven: the bytes are what the verifier hashes
  const text = readFileSync(backup);
  assert.equal((await run(['proof', 'canary', '--claim-params', keccak256Hex(new Uint8Array(text)), '--secret-file', backup, '--out', out])).code, 0);
  assert.equal(readFileSync(out, 'utf8'), bytesToHex(new Uint8Array(text)) + '\n');

  const hex = await run(['claim', 'canary', '--secret-file', file('hex', secretHex)], { hidden: [secretHex] });
  assert.notEqual(hex.body.claimParams, claimParams);
  assert.ok(hex.body.warnings.some((w) => /--secret-format hex/.test(w)));
});

test('digest and keyCompromise proof: the digest is printed with the raw-signing command, the signature file becomes the proof', async () => {
  const d = await run(['digest', 'keyCompromise', '--key', KEY, '--tag', TAG]);
  assert.equal(d.body.digest, '0x37aae0cdd08b5571cffbeb863a9bc2b5029b1418077994a9ae99c84d27378f3f');
  assert.equal(d.body.command, 'digest keyCompromise');
  assert.match(d.body.signCommand, /^cast wallet sign --no-hash 0x37aae0cd/);
  assert.deepEqual((await run(['digest', 'keyCompromise', '--claim-params', KC_CLAIM])).body, d.body);
  assert.equal((await run(['digest', 'signedRelease', ...RELEASE])).body.digest, '0xfbbe6941c77ce15bb36f20eaabada800cd8577cbed26a4a4e23dd9bd2b2f8184');
  assert.equal((await run(['digest', 'keyCompromise', '--key', KEY])).code, 2);

  const out = path('kc-proof');
  const p = await run(['proof', 'keyCompromise', '--claim-params', KC_CLAIM, '--signature-file', file('sig', KC_SIG + '\n'), '--out', out], { hidden: [KC_SIG] });
  assert.deepEqual([p.code, p.body.bytes, p.body.out], [0, 65, out]);
  assert.equal(readFileSync(out, 'utf8'), KC_SIG + '\n');
  const wrong = await run(['proof', 'keyCompromise', '--claim-params', KC_CLAIM, '--signature-file', file('sig2', KC_SIG_EIP191), '--out', path('x')], { hidden: [KC_SIG_EIP191] });
  assert.equal(wrong.code, 1);
  assert.match(wrong.err, /EIP-191.*--no-hash/);
});

test('signedRelease: manifest root and verify, claim from the manifest, and the proof of a deviating signature', async () => {
  const m = file('manifest.json', JSON.stringify(MANIFEST));
  const root = manifestRoot(MANIFEST);
  const canonical = path('canonical.json');
  const r = await run(['manifest', 'root', '--manifest', m, '--out', canonical]);
  assert.deepEqual([r.code, r.body.root, r.body.entries], [0, root, 2]);
  assert.equal(readFileSync(canonical, 'utf8'), serializeManifest(MANIFEST));
  assert.equal((await run(['claim', 'signedRelease', '--key', KEY, '--manifest', m])).body.claimParams, SR_CLAIM);
  const v = await run(['manifest', 'verify', '--manifest', canonical, '--root', root, ...RELEASE.slice(0, 4)]);
  assert.deepEqual([v.code, v.body.matches, v.body.entry.expectedHash, v.body.entry.path.length], [0, true, h('c3'), 1]);
  const mismatch = await run(['manifest', 'verify', '--manifest', m, '--root', h('cc')]);
  assert.deepEqual([mismatch.code, mismatch.body.error.code], [1, 'ROOT_MISMATCH']);
  assert.equal((await run(['manifest', 'verify', '--manifest', m, '--root', root, '--name', 'nope', '--version', '1'])).code, 1);
  assert.equal((await run(['manifest', 'root', '--manifest', file('dup', JSON.stringify({ ...MANIFEST, entries: [MANIFEST.entries[0], MANIFEST.entries[0]] }))])).body.error.code, 'MANIFEST');

  const out = path('sr-proof');
  const args = ['proof', 'signedRelease', '--claim-params', SR_CLAIM, '--manifest', m, '--signature-file', file('srsig', SR_SIG)];
  const p = await run([...args, ...RELEASE, '--out', out], { hidden: [SR_SIG] });
  assert.equal(p.code, 0, p.err);
  const fields = decode(['bytes32', 'bytes32', 'bytes32', 'bytes32', 'bytes', 'bytes32[]'].map((type) => ({ type })), readFileSync(out, 'utf8').trim());
  assert.deepEqual([fields[2], fields[3], fields[4], fields[5].length], [h('ee'), h('c3'), SR_SIG, 1]);
  const matching = await run([...args, ...RELEASE.slice(0, 5), h('c3'), '--out', path('x')], { hidden: [SR_SIG] });
  assert.deepEqual([matching.code, matching.body.error.code], [1, 'EVIDENCE']);
});

test('onChainInvariant proof is an empty 0x file; a symlink or an existing file at --out is not written through', async () => {
  const { claimParams } = buildClaimParams('onChainInvariant', { target: KEY, targetCodehash: h('cd'), callData: '0x01e1d114', op: 3, bound: 1n });
  const out = path('empty');
  assert.equal((await run(['proof', 'onChainInvariant', '--claim-params', claimParams, '--out', out])).code, 0);
  assert.equal(readFileSync(out, 'utf8'), '0x\n');
  const victim = path('victim');
  const link = path('link');
  symlinkSync(victim, link);
  for (const p of [out, link]) assert.deepEqual((await run(['proof', 'onChainInvariant', '--claim-params', claimParams, '--out', p])).code, 1);
  assert.ok(!existsSync(victim));
});

test('usage errors exit 2, never echo a value, and refuse secrets on the command line and --rpc on proof', async () => {
  const secret = 'deadbeef'.repeat(8);
  const usage = [
    [], ['claim'], ['claim', 'nope'], ['proof', 'registrySolvency'], ['toString', 'x'], ['claim', 'canary'], ['claim', 'canary', '--hash', h('ab'), '--secret-file', 'x'],
    ['claim', 'canary', '--secret', secret], ['claim', 'canary', secret], ['claim', 'canary', '--' + secret, 'x'], ['claim', 'canary', '--hash', secret],
    ['proof', 'canary', '--claim-params', h('ab'), '--secret-file', 'x'], ['proof', 'canary', '--claim-params', h('ab'), '--secret-file', 'x', '--out', 'y', '--rpc', 'http://127.0.0.1:1'],
    ['proof', 'keyCompromise', '--claim-params', '0x12', '--signature-file', 'x', '--out', 'y'], ['proof', 'keyCompromise', '--claim-params', KC_CLAIM, '--signature', secret],
    ['proof', 'signedRelease', '--claim-params', SR_CLAIM, '--manifest', '-', '--signature-file', '-', ...RELEASE, '--out', 'y'],
    ['claim', 'keyCompromise', '--key', KEY, '--tag'], ['claim', 'keyCompromise', '--key', KEY, '--key', KEY, '--tag', TAG], ['claim', 'signedRelease', '--key', KEY],
    ['claim', 'canary', '--hash', h('ab'), '--verifier', KEY], ['claim', 'canary', '--hash', h('ab'), '--rpc', 'http://evil.example', '--verifier', KEY],
    ['claim', 'canary', '--hash', h('ab'), '--secret-format', 'hex'],
  ];
  for (const args of usage) assert.equal((await run(args, { hidden: [secret] })).code, 2, args.join(' '));
  assert.throws(() => parseArgs(['claim', 'canary', '--private-key', 'x']), UsageError);
  assert.equal((await run(['proof', 'canary', '--claim-params', h('ab'), '--secret-file', path('absent'), '--out', path('y')])).code, 1);
  const help = await run(['--help'], { json: false });
  assert.deepEqual([help.code, help.text], [0, USAGE]);
});

/* ------------------------------------------------------------------ --rpc check against a mocked node */

const CODEHASHES = Object.fromEntries(JSON.parse(readFileSync(new URL('../client/tiers.json', import.meta.url), 'utf8')).verifiers.map((v) => [v.claimKind, v.codehash]));

function node({ code = '0x6001', codes = {}, valid = true, chain = '0x7a69', head = 16, hash = h('11'), log = [] } = {}) {
  const word = (v) => bytesToHex(encode([{ type: 'bool' }], [v]));
  const answer = {
    eth_chainId: () => chain,
    eth_getBlockByNumber: ([tag]) => ({ number: tag === 'latest' ? '0x' + head.toString(16) : tag, timestamp: '0x20', hash }),
    eth_getCode: ([address]) => codes[address.toLowerCase()] ?? code,
    eth_call: () => word(valid),
  };
  const fetch = async (_url, init) => {
    const q = JSON.parse(init.body);
    log.push(q);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: answer[q.method](q.params) }));
  };
  return { log, io: { mkClient: (u) => new RpcClient(u, { fetch }) } };
}
const NET = ['--rpc', 'http://127.0.0.1:8545/key-SECRET', '--verifier', KEY];

test('--rpc: sends validateClaim with the public claimParams only, never the generated secret; read-only methods', async () => {
  const n = node();
  const out = path('rpc-secret.json');
  const r = await run(['claim', 'canary', '--generate-secret', out, ...NET, '--chain', '31337'], { io: n.io, hidden: ['key-SECRET'] });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.body.check.validateClaim, r.body.check.chainId, r.body.check.sources], [true, '31337', 1]);
  assert.ok(r.body.warnings.some((w) => /not one this repository knows/.test(w)));
  assert.deepEqual([...new Set(n.log.map((q) => q.method))], ['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call']);
  const [sent] = decode(VERIFIER_ABI[0].inputs, '0x' + n.log.at(-1).params[0].data.slice(10));
  assert.equal(sent, r.body.claimParams);
  assert.ok(!JSON.stringify(n.log).includes(JSON.parse(readFileSync(out, 'utf8')).secretHex.slice(2)));
});

test('--rpc: a refusal, a missing contract, another chain and a dead endpoint are errors, and leave no orphan secret file', async () => {
  for (const [opts, code, extra] of [[{ valid: false }, 'CLAIM_REFUSED', []], [{ code: '0x' }, 'NO_VERIFIER', []], [{}, 'CHAIN_MISMATCH', ['--chain', '1']]]) {
    const out = path('orphan.json');
    const r = await run(['claim', 'canary', '--generate-secret', out, ...NET, ...extra], { io: node(opts).io });
    assert.deepEqual([r.code, r.body.error.code, existsSync(out)], [1, code, false]);
  }
  const dead = { mkClient: (u) => new RpcClient(u, { fetch: async () => { throw new Error('down'); } }) };
  assert.equal((await run(['claim', 'canary', '--hash', h('ab'), ...NET], { io: dead, hidden: ['key-SECRET'] })).body.error.code, 'RPC_ERROR');
});

test('--rpc: a warning never says that something is unchecked, or "below", when the check just covered it', async () => {
  const pinned = (codehash) => ['claim', 'onChainInvariant', '--target', KEY, '--codehash', codehash, '--call-data', '0x01e1d114', '--op', '>=', '--bound', '1000'];
  const has = (r, re) => r.body.warnings.some((w) => re.test(w));
  const offline = await run(pinned(keccak256Hex(hexToBytes('0x6001'))));
  assert.ok(has(offline, /Not checked here: that the target has exactly this codehash/));
  const match = await run([...pinned(keccak256Hex(hexToBytes('0x6001'))), ...NET], { io: node().io });
  assert.equal(match.code, 0, match.err);
  assert.ok(!has(match, /exactly this codehash|does not have the pinned codehash/));
  assert.ok(has(match, /Not checked here: that the call returns one 32-byte word/), 'the part that is still unchecked stays');
  assert.ok(!has(match, /below/));
  const differs = await run([...pinned(h('cd')), ...NET], { io: node().io });
  assert.ok(has(differs, /does not have the pinned codehash/));
  assert.ok(!has(differs, /exactly this codehash/));
  // an unknown contract can answer anything, so its "true" does not show that the registry has code
  const solvency = ['claim', 'registrySolvency', '--registry', KEY, '--vault', '0x' + '00'.repeat(20)];
  assert.ok(has(await run([...solvency, ...NET], { io: node().io }), /Not checked here: that the registry/));
});

/** Two endpoints with their own answers; `log` collects what each was asked. */
function pair(one, two) {
  const nodes = { 'rpc-one.example': node(one), 'rpc-two.example': node(two) };
  return { logs: Object.values(nodes).map((n) => n.log), io: { mkClient: (u) => nodes[new URL(u).hostname].io.mkClient(u) } };
}
const NET2 = ['--rpc', 'https://rpc-one.example/key-SECRET', '--rpc2', 'https://rpc-two.example/key-SECRET', '--verifier', KEY];

test('--rpc2: both endpoints are read at one common block and must agree on the chain, the block, the code and the answer', async () => {
  const claim = ['claim', 'canary', '--hash', h('ab')];
  const go = (one, two, extra = []) => {
    const n = pair(one, two);
    return run([...claim, ...NET2, ...extra], { io: n.io, hidden: ['key-SECRET'] }).then((r) => ({ ...r, logs: n.logs }));
  };
  const ok = await go({ head: 20 }, { head: 17 });
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual([ok.body.check.sources, ok.body.check.block], [2, '17'], 'the lower head: both can serve it');
  for (const log of ok.logs) {
    assert.deepEqual([...new Set(log.map((q) => q.method))], ['eth_chainId', 'eth_getBlockByNumber', 'eth_getCode', 'eth_call']);
    for (const q of log.filter((x) => ['eth_getCode', 'eth_call'].includes(x.method))) assert.equal(q.params[1], '0x11');
  }
  const text = await run([...claim, ...NET2], { io: pair({}, {}).io, json: false });
  assert.match(text.text, /block 16, 2 RPC endpoints agree/);

  for (const [what, two] of [['chain id', { chain: '0x1' }], ['hash of block', { hash: h('22') }], ['verifier code', { code: '0x6002' }], ['validateClaim', { valid: false }]]) {
    for (const [a, b] of [[{}, two], [two, {}]]) {
      const out = path('orphan.json');
      const n = pair(a, b);
      const r = await run(['claim', 'canary', '--generate-secret', out, ...NET2], { io: n.io });
      assert.deepEqual([r.code, r.body.error.code, existsSync(out)], [1, 'DISAGREEMENT', false], what);
      assert.match(r.err, new RegExp(`disagree on the .*${what}`));
    }
  }
  // the pinned target of an invariant claim is read on both as well
  const pinned = ['claim', 'onChainInvariant', '--target', '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC', '--codehash', h('cd'), '--call-data', '0x01e1d114', '--op', '>=', '--bound', '1'];
  const target = await run([...pinned, ...NET2], { io: pair({}, { codes: { '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc': '0x6002' } }).io });
  assert.deepEqual([target.code, target.body.error.code], [1, 'DISAGREEMENT']);

  const down = { mkClient: (u) => (u.includes('two') ? new RpcClient(u, { fetch: async () => { throw new Error('down'); } }) : node().io.mkClient(u)) };
  assert.deepEqual((await run([...claim, ...NET2], { io: down })).body.error.code, 'RPC_ERROR', 'one answer is not the cross-check that was asked for');
  for (const bad of [
    ['--rpc2', 'https://rpc-two.example', '--verifier', KEY], ['--rpc', 'https://rpc-one.example/a', '--rpc2', 'https://rpc-one.example/b', '--verifier', KEY],
    ['--rpc', 'https://rpc-one.example', '--rpc2', 'http://rpc-two.example', '--verifier', KEY], ['--rpc', 'https://rpc-one.example', '--rpc2', 'https://rpc-two.example'],
  ]) assert.equal((await run([...claim, ...bad])).code, 2, bad.join(' '));
});

test('--rpc: a verifier with EIP-7702 delegated code is refused, because createBond reverts on it; the known kind is named', async () => {
  const r = await run(['claim', 'canary', '--hash', h('ab'), ...NET], { io: node({ code: '0xef0100' + '12'.repeat(20) }).io });
  assert.deepEqual([r.code, r.body.error.code], [1, 'DELEGATED_VERIFIER']);
  assert.match(r.err, /delegates its code to 0x1212.*DelegatedVerifier/);
  assert.equal((await run(['claim', 'canary', '--hash', h('ab'), ...NET], { io: node({ code: '0xef0100' + '12'.repeat(21) }).io })).code, 0);
});

const solvencyArtifact = new URL('../out-extensions/RegistrySolvencyFalsifier.sol/RegistrySolvencyFalsifier.json', import.meta.url);
const noExtensions = !existsSync(solvencyArtifact) && !process.env.CI_REQUIRE_BUILD && 'run the extensions build first';
test('--rpc: the known solvency verifier answers true only if the registry has code, so that warning goes away', { skip: noExtensions }, async () => {
  const code = JSON.parse(readFileSync(solvencyArtifact, 'utf8')).deployedBytecode.object;
  const r = await run(['claim', 'registrySolvency', '--registry', KEY, '--vault', '0x' + '00'.repeat(20), ...NET], { io: node({ code }).io });
  assert.deepEqual([r.body.check.knownKind, r.body.check.knownName], ['registrySolvency', 'RegistrySolvencyFalsifier']);
  assert.deepEqual(r.body.warnings, []);
});

const artifact = new URL('../out/SignedReleaseFalsifier.sol/SignedReleaseFalsifier.json', import.meta.url);
test('--rpc: the wrong known verifier is refused even when it lints the claim true', { skip: !existsSync(artifact) && !process.env.CI_REQUIRE_BUILD && 'run forge build first' }, async () => {
  const code = JSON.parse(readFileSync(artifact, 'utf8')).deployedBytecode.object;
  assert.equal(keccak256Hex(hexToBytes(code)), CODEHASHES.signedRelease);
  const wrong = await run(['claim', 'keyCompromise', '--key', KEY, '--tag', TAG, ...NET], { io: node({ code }).io });
  assert.deepEqual([wrong.code, wrong.body.error.code], [1, 'KIND_MISMATCH']);
  assert.equal((await run(['claim', 'signedRelease', '--key', KEY, '--root', TAG, ...NET], { io: node({ code }).io })).body.check.knownKind, 'signedRelease');
});
