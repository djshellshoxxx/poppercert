// popper-cert.test.mjs - tools/popper-cert.mjs against a fake RPC built from the reference trie (client/test/helpers/fake-chain.js).
// Run: node --test tools/popper-cert.test.mjs. The live round trip is in popper-cert.e2e.test.mjs. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REGISTRY_ABI } from '../client/js/registry-abi.js';
import { encode, selector } from '../client/js/abi.js';
import { bytesToHex } from '../client/js/bytes.js';
import { RpcClient } from '../client/js/rpc.js';
import { certificateId, parseCertificate, survivalAt, MAX_CERTIFICATE_CHARS } from '../client/js/certificate.js';
import { REGISTRY, VAULT, codeOf, makeBond, makeChain } from '../client/test/helpers/fake-chain.js';
import { toChecksumAddress } from '../client/js/address.js';
import { principalNote, standingText } from '../client/js/cert-text.js';
import { main, parseArgs, USAGE } from './popper-cert.mjs';
import { main as cliMain } from './popper-cli.mjs';
import { main as txMain } from './popper-tx.mjs';
import { main as claimMain } from './popper-claim.mjs';

const RPC = 'https://rpc-one.example.org/v1/SECRETKEY';
const RPC2 = 'https://rpc-two.example.net/SECRETKEY2';
const fn = (name) => REGISTRY_ABI.find((i) => i.name === name);
const quantity = (n) => '0x' + n.toString(16);
const chain = makeChain({ bonds: { 1: makeBond({ challengeDeadline: 5_000n }), 2: makeBond({ state: 3n, shares: 0n, closedAt: 1_800n, claimParams: '0x' + '33'.repeat(70) }) } });
const HASH = chain.block.hash;

/** A node over `c`: answers with real RPC shapes through the real RpcClient. `lie(method, params, result)` may change any answer. */
function node(c, { chainId = 31337n, head = 105n, lie = (_m, _p, r) => r, log = [] } = {}) {
  const number = BigInt(c.block.number);
  const timestamp = BigInt(c.block.timestamp);
  const other = (n) => ({ ...c.block, number: quantity(n), hash: '0x' + '0f'.repeat(32) });
  const answer = (method, params) => {
    if (method === 'eth_chainId') return quantity(chainId);
    if (method === 'eth_getBlockByHash') return params[0] === c.block.hash ? c.block : params[0] === '0x' + '0f'.repeat(32) ? other(number) : null;
    if (method === 'eth_getBlockByNumber') {
      if (params[0] === 'latest') return other(head);
      return BigInt(params[0]) === number ? c.block : other(BigInt(params[0]));
    }
    assert.equal(params.at(-1), c.block.number, 'state reads are pinned to the certified block');
    if (method === 'eth_getProof') return c.getProof(params[0], params[1]);
    if (method === 'eth_call') {
      const [{ to, data }] = params;
      const id = BigInt('0x' + data.slice(10));
      const bond = c.bonds[id] ?? { ...makeBond(), ...Object.fromEntries(Object.entries(makeBond()).map(([k, v]) => [k, typeof v === 'bigint' ? 0n : v])) };
      if (to !== REGISTRY) return '0x';
      const name = ['getBond', 'survivalCapitalSeconds'].find((n) => data.startsWith(selector(fn(n))));
      return bytesToHex(encode(fn(name).outputs, [name === 'getBond' ? bond : survivalAt(bond, timestamp)]));
    }
    throw new Error('unexpected RPC method ' + method);
  };
  return async (url, init) => {
    const { id, method, params } = JSON.parse(init.body);
    log.push({ url, method, params });
    const result = lie(method, params, structuredClone(answer(method, params)));
    return new Response(JSON.stringify(result instanceof Error ? { jsonrpc: '2.0', id, error: { code: -32000, message: result.message } } : { jsonrpc: '2.0', id, result }));
  };
}

async function run(argv, { nodes = {}, input, files = {} } = {}) {
  const r = { out: '', err: '', files };
  r.code = await main(argv, {
    writeOut: (s) => (r.out += s + '\n'),
    writeRaw: (s) => (r.out += s),
    writeErr: (s) => (r.err += s + '\n'),
    mkClient: (u) => new RpcClient(u, { fetch: nodes[u] ?? (() => assert.fail('no RPC expected')) }),
    ...(input === undefined ? {} : { readInput: async () => input }),
    writeNewFile: (p, s) => {
      if (p in files) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      files[p] = s;
    },
  });
  for (const s of ['SECRETKEY', 'rpc-one', 'rpc-two']) assert.ok(!(r.out + r.err).includes(s), 'an RPC URL is never echoed');
  return r;
}
const EXPORT = ['export', '1', '--registry', REGISTRY, '--rpc', RPC];
const exported = async (opts = {}, extra = []) => run([...EXPORT, ...extra], { nodes: { [RPC]: node(chain, opts) } });

test('export: default block is 5 below the head, output is the canonical file only, read-only methods only', async () => {
  const log = [];
  const r = await exported({ log });
  assert.equal(r.code, 0, r.err);
  const cert = parseCertificate(r.out);
  assert.equal(cert.block.number, '100');
  assert.equal(cert.chainId, '31337');
  assert.match(r.err, new RegExp(`certificate id +${certificateId(cert)}`));
  assert.deepEqual([...new Set(log.map((l) => l.method))].sort(), ['eth_call', 'eth_chainId', 'eth_getBlockByNumber', 'eth_getProof']);
  assert.ok(!/http|example|SECRET/.test(r.out));
  // the same block by number, by hash, and with a second endpoint: the same file
  const nodes = { [RPC]: node(chain), [RPC2]: node(chain, { head: 103n }) };
  for (const extra of [['--block', '100'], ['--block', HASH], ['--confirmations', '3', '--rpc2', RPC2]]) {
    const again = await run([...EXPORT, ...extra], { nodes });
    assert.equal(again.out, r.out, `${extra}: ${again.err}`);
  }
  const noVault = await exported({}, ['--no-vault']);
  assert.ok(!('vaultProof' in parseCertificate(noVault.out)));
});

test('export: --out creates a new file and never overwrites', async () => {
  const files = {};
  const nodes = { [RPC]: node(chain) };
  const a = await run([...EXPORT, '--out', 'c.json'], { nodes, files });
  assert.equal(a.code, 0);
  assert.equal(a.out, '');
  assert.ok(parseCertificate(files['c.json']));
  const b = await run([...EXPORT, '--out', 'c.json'], { nodes, files });
  assert.equal(b.code, 1);
  assert.match(b.err, /never overwritten/);
});

test('export: refuses missing bonds, foreign contracts, wrong chains, reorged blocks and nodes that lie', async () => {
  const refuse = async (opts, extra, re) => {
    const r = await exported(opts, extra);
    assert.equal(r.code, 1, String(re));
    assert.match(r.err, re);
    assert.equal(r.out, '', 'nothing is written on failure');
  };
  const on = (method, f) => ({ lie: (m, p, r) => (m === method ? f(r, p) : r) });
  await refuse({}, ['--chain', '1'], /chain id 31337, expected 1/);
  await refuse({ head: 3n }, [], /only 3 blocks/);
  await refuse({}, ['--block', '0x' + '0f'.repeat(32)], /not on the canonical chain/);
  await refuse({}, ['--block', '0x' + '0e'.repeat(32)], /does not know the block/);
  await refuse(on('eth_getBlockByNumber', (b) => ({ ...b, number: '0x1' })), ['--block', '100'], /different block/);
  await refuse(on('eth_getBlockByNumber', (b) => ({ ...b, stateRoot: '0x' + '00'.repeat(32) })), [], /do not hash to the block hash/);
  await refuse(on('eth_getBlockByNumber', (b) => ({ ...b, parentBeaconBlockRoot: undefined })), [], /header/);
  await refuse(on('eth_getProof', (p) => ({ ...p, accountProof: p.accountProof.slice(0, -1) })), [], /proof ends before/);
  await refuse(on('eth_getProof', (p) => ({ ...p, storageProof: p.storageProof.slice(1) })), [], /does not cover the slots of this bond/);
  await refuse(on('eth_getProof', () => null), [], /malformed/);
  await refuse(on('eth_getProof', () => new Error('missing trie node')), [], /missing trie node/);
  // a node whose eth_call is not the contract the proofs show
  await refuse(on('eth_call', (r) => r.replace('d4d4d4', 'd4d4d5')), [], /claimant.*not a known PopperRegistry/);
  const missing = await run(['export', '9', '--registry', REGISTRY, '--rpc', RPC], { nodes: { [RPC]: node(chain) } });
  assert.match(missing.err, /bond #9 does not exist/);
  const foreign = await run(['export', '1', '--registry', VAULT, '--rpc', RPC], { nodes: { [RPC]: node(chain) } });
  assert.match(foreign.err, /no PopperRegistry answers/);
  assert.equal(foreign.code, 1);
});

test('export and verify: two endpoints that disagree on the chain id or the block hash stop everything', async () => {
  const text = (await exported()).out;
  for (const opts of [{ chainId: 1n }, { lie: (m, _p, r) => (m === 'eth_getBlockByNumber' && r.number === '0x64' ? { ...r, hash: '0x' + '0d'.repeat(32) } : r) }]) {
    const nodes = { [RPC]: node(chain), [RPC2]: node(chain, opts) };
    for (const argv of [[...EXPORT, '--rpc2', RPC2], ['verify', '-', '--registry', REGISTRY, '--rpc', RPC, '--rpc2', RPC2]]) {
      const r = await run(argv, { nodes, input: text });
      assert.equal(r.code, 1);
      assert.match(r.err, /disagree/);
      assert.equal(r.out, '');
    }
  }
});

test('verify: exit 0 only for a trusted block hash and the expected registry address; the text says what is missing', async () => {
  const input = (await exported()).out;
  const v = (...args) => run(['verify', 'x.json', ...args], { input });
  let r = await v();
  assert.equal(r.code, 1);
  assert.match(r.out, /^NOT VERIFIED: no trusted block hash/);
  assert.match(r.out, /NOT CHECKED/);
  r = await v('--block-hash', HASH);
  assert.equal(r.code, 1);
  assert.match(r.out, /^NOT VERIFIED: .*no expected registry address/);
  assert.match(r.out, /in registry 0x[0-9a-fA-F]{40} \(address NOT CHECKED\)\n/);
  // the right code hash alone is not enough: the same code can be deployed elsewhere with forged storage
  r = await v('--block-hash', HASH, '--registry-codehash', codeOf(REGISTRY));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^NOT VERIFIED: .*no expected registry address/);
  assert.match(r.out, /to verify +pass --registry <0x\.\.>/);
  assert.match(r.out, /registry identity 0x[0-9a-f]{40}: .*same code can be deployed/);
  r = await v('--block-hash', HASH, '--registry-codehash', codeOf(REGISTRY), '--json');
  assert.deepEqual([r.code, JSON.parse(r.out).verified, JSON.parse(r.out).proven], [1, false, null]);
  for (const [extra, codeNote] of [[[], 'not compared with an expected value'], [['--registry-codehash', codeOf(REGISTRY)], 'as expected']]) {
    r = await v('--block-hash', HASH, '--registry', REGISTRY, ...extra);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /in registry 0x[0-9a-fA-F]{40} \(address as expected\)\n/);
    assert.ok(r.out.includes(`registry codehash  ${codeOf(REGISTRY)} (${codeNote})\n`), r.out);
    assert.match(r.out, /^PROVEN chain state at block 100\n/);
    assert.match(r.out, /reveal possible until 5000/);
    assert.match(r.out, /chainId 31337: declared/);
    assert.match(r.out, /not proven true/);
    assert.ok(!/NOT CHECKED|NOT VERIFIED/.test(r.out));
  }
  for (const wrong of [['--block-hash', '0x' + '00'.repeat(32)], ['--block-hash', HASH, '--registry', VAULT], ['--block-hash', HASH, '--registry-codehash', codeOf(VAULT)], ['--block-hash', HASH, '--chain', '1']]) {
    r = await v(...wrong);
    assert.equal(r.code, 1);
    assert.match(r.out, /^INVALID: [^\n]+\n$/);
  }
  r = await v('--block-hash', HASH, '--registry', REGISTRY, '--json');
  const j = JSON.parse(r.out);
  assert.deepEqual([r.code, j.status, j.verified, j.blockHashSource, j.proven.bond.principalAssets], [0, 'PROVEN', true, 'user', '1000000000000']);
});

test('verify --rpc: asks only for the chain id and one block header, and sends nothing from the certificate', async () => {
  const input = (await exported()).out;
  const log = [];
  const go = (opts, ...args) => run(['verify', '-', '--registry', REGISTRY, '--rpc', RPC, ...args], { input, nodes: { [RPC]: node(chain, { log, ...opts }), [RPC2]: node(chain) } });
  let r = await go({});
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /matches one RPC endpoint/);
  assert.deepEqual(log.map(({ method, params }) => [method, params]), [['eth_chainId', []], ['eth_getBlockByNumber', ['0x64', false]]]);
  r = await go({}, '--rpc2', RPC2);
  assert.match(r.out, /matches two RPC endpoints/);
  r = await go({ chainId: 10n }); // the hash matches but the file declares another chain
  assert.equal(r.code, 1);
  assert.match(r.out, /^INVALID: the file declares chain id 31337, expected 10/);
  r = await go({ lie: (m, _p, x) => (m === 'eth_getBlockByNumber' ? { ...x, hash: '0x' + '0d'.repeat(32) } : x) });
  assert.match(r.out, /^INVALID: block.hash is not the trusted block hash/);
  r = await go({ lie: () => new Error('\u202eevil\nPROVEN chain state') }, '--json');
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.out).verified, false);
  assert.ok(!r.err.includes('\u202e') && r.err.trim().split('\n').length === 1);
  // a broken file is rejected before any request is made
  log.length = 0;
  const broken = await run(['verify', '-', '--registry', REGISTRY, '--rpc', RPC], { input: input.replace('"bondId":"1"', '"bondId":"2"'), nodes: { [RPC]: node(chain, { log }) } });
  assert.match(broken.out, /^INVALID/);
  assert.equal(log.length, 0);
});

test('verify: a falsified bond and a changed verifier are proven facts, shown as such', async () => {
  const two = await run(['export', '2', '--registry', REGISTRY, '--rpc', RPC], { nodes: { [RPC]: node(chain) } });
  let r = await run(['verify', '-', '--block-hash', HASH, '--registry', REGISTRY], { input: two.out });
  assert.equal(r.code, 0);
  assert.match(r.out, /protocol state +FALSIFIED\n/);
  const broken = makeChain({ bonds: { 1: makeBond({ challengeDeadline: 5_000n }) }, codes: { [makeBond().verifier]: '0x' + 'ee'.repeat(32) } });
  const cert = await run(EXPORT, { nodes: { [RPC]: node(broken) } });
  r = await run(['verify', '-', '--block-hash', broken.block.hash, '--registry', REGISTRY], { input: cert.out });
  assert.match(r.out, /CODE CHANGED since creation/);
  assert.match(r.out, /challenge +commit posted, but reveals fail because the verifier code changed; the deposit is refundable\n/);
  assert.ok(!/reveal possible/.test(r.out), 'revealAndFalsify reverts with VerifierCodeChanged');
});

test('verify: the vault is named, and a closed bond is not shown as if its principal were still at stake; the page uses the same words', async () => {
  const verify = async (id, ...extra) => {
    const cert = await run(['export', id, '--registry', REGISTRY, '--rpc', RPC], { nodes: { [RPC]: node(chain) } });
    return (await run(['verify', '-', '--block-hash', HASH, '--registry', REGISTRY, ...extra], { input: cert.out })).out;
  };
  const vaultRow = new RegExp(`\\n  vault +${toChecksumAddress(VAULT)}\\n`);
  const open = await verify('1');
  assert.match(open, vaultRow);
  assert.match(open, /\n  principal +1000000000000 base units of asset 0x[0-9a-fA-F]{40}\n/);
  assert.match(open, /\n  standing +Under challenge/);
  const closed = await verify('2');
  assert.match(closed, vaultRow);
  assert.match(closed, /\n  principal +\d+ base units of asset 0x[0-9a-fA-F]{40}, staked until the bond closed; nothing is at stake any more\n/);
  assert.match(closed, /\n  standing +Falsified: .*Nothing is at stake on the claim any more\.\n/);
  for (const state of ['FALSIFIED', 'WITHDRAWN']) {
    assert.match(standingText({ state, challengePending: false }), /Nothing is at stake on the claim any more/);
    assert.match(principalNote(state), /nothing is at stake any more/);
  }
  for (const state of ['ACTIVE', 'UNBONDING']) assert.equal(principalNote(state), null);
});

test('verify --json: INVALID is a file that is no certificate, ERROR is a check that could not be made; a usage error is JSON too', async () => {
  const input = (await exported()).out;
  const json = async (args, opts) => {
    const r = await run(['verify', ...args, '--json'], opts);
    assert.equal(r.out.trim().split('\n').length, 1, 'one JSON object');
    return { code: r.code, body: JSON.parse(r.out), err: r.err };
  };
  const good = await json(['-', '--block-hash', HASH, '--registry', REGISTRY], { input });
  for (const [bad, code] of [['not json', 'INPUT'], ['', 'INPUT'], [input.replace('{', '{"a":1,'), 'CANONICAL'], ['"' + 'a'.repeat(MAX_CERTIFICATE_CHARS) + '"', 'SIZE'], ['{}', 'SCHEMA'], ['null', 'CANONICAL']]) {
    const r = await json(['-', '--block-hash', HASH, '--registry', REGISTRY], { input: bad });
    assert.deepEqual([r.code, r.body.status, r.body.verified, r.body.proven, r.body.claimed, r.body.failure.code], [1, 'INVALID', false, null, null, code], bad.slice(0, 20));
    assert.deepEqual(Object.keys(r.body).sort(), Object.keys(good.body).sort(), 'every verdict has the same fields');
    assert.deepEqual(r.body.trust, good.body.trust);
  }
  assert.equal((await json(['-'], { input: 'not json' })).body.certificateId, null);
  const down = await json(['-', '--registry', REGISTRY, '--rpc', RPC], { input, nodes: { [RPC]: node(chain, { lie: () => new Error('down') }) } });
  assert.deepEqual([down.code, down.body.status, down.body.verified], [1, 'ERROR', false]);
  for (const args of [['-', '--registry', '0x12'], ['-', '--block-hash', HASH, '--rpc', RPC], [], ['-', '--private-key', 'SECRETKEY']]) {
    const r = await json(args, { input });
    assert.deepEqual([r.code, r.body.status, r.body.verified, r.body.failure.code], [2, 'ERROR', false, 'USAGE'], args.join(' '));
    assert.match(r.err, /run with --help/);
  }
});

test('an endpoint that quotes its own URL in an error does not get the key printed, on stderr or in --json; any other error text stays', async () => {
  const input = (await exported()).out;
  const says = (text) => ({ [RPC]: node(chain, { lie: () => new Error(text) }) });
  const verify = ['verify', '-', '--registry', REGISTRY, '--rpc', RPC, '--json'];
  for (const text of ['invalid key SECRETKEY', `no access to ${RPC}`, 'denied: ' + 'x'.repeat(100) + '/v1/SECRETKEY']) {
    for (const argv of [EXPORT, verify]) {
      const r = await run(argv, { input, nodes: says(text) }); // run() looks for the key and the host in both streams
      assert.equal(r.code, 1);
      assert.match(r.err, /error: (invalid key|no access to|denied:) \[URL hidden\]/, text);
      if (argv === verify) assert.match(JSON.parse(r.out).failure.message, /\[URL hidden\]/);
    }
    // the other tools print through the same helper
    for (const [tool, argv] of [[cliMain, ['status', '1', '--registry', REGISTRY, '--rpc', RPC, '--json']], [txMain, ['status', HASH, '--registry', REGISTRY, '--chain', '31337', `--rpc=${RPC}`]],
      [txMain, ['status', HASH, '--registry', REGISTRY, '--chain', '31337', '--rpc', RPC, '--json']],
      [claimMain, ['claim', 'canary', '--hash', HASH, '--rpc', RPC, '--verifier', VAULT, '--json']]]) {
      const lines = [];
      const add = (l) => lines.push(l);
      assert.equal(await tool(argv, { writeOut: add, writeErr: add, mkClient: (u) => new RpcClient(u, { fetch: says(text)[RPC] }) }), 1);
      assert.match(lines.join(), /\[URL hidden\]/, argv.join(' '));
      assert.doesNotMatch(lines.join(), /secretkey|rpc-one/i, argv.join(' '));
    }
  }
  assert.match((await run(EXPORT, { nodes: says('missing trie node') })).err, /error: missing trie node/);
});

test('id: prints the id of a consistent file, refuses anything else', async () => {
  const input = (await exported()).out;
  assert.deepEqual(await run(['id', '-'], { input }).then((r) => [r.code, r.out]), [0, certificateId(JSON.parse(input)) + '\n']);
  for (const bad of ['', '{}', 'null', '{"a":1}', input.slice(0, -1), input.replace('"bondId":"1"', '"bondId":"3"')]) {
    const r = await run(['id', '-'], { input: bad });
    assert.deepEqual([r.code, r.out], [1, ''], bad.slice(0, 30));
    assert.match(r.err, /^error: [^\n]+\n$/);
  }
});

test('usage errors: exit 2, no value echoed, no request made', async () => {
  const bad = [
    [], ['nope'], ['export'], ['export', '1'], ['export', '1', '2'], ['export', '0', '--registry', REGISTRY, '--rpc', RPC], ['export', '1', '--registry', REGISTRY], [...EXPORT, '--rpc', RPC], [...EXPORT, '--private-key', 'SECRETKEY'],
    [...EXPORT, '--private-key=SECRETKEY'], [...EXPORT, '--block'], [...EXPORT, '--block', '1.5'], [...EXPORT, '--block', '0x12'], [...EXPORT, '--block', '5', '--confirmations', '5'], [...EXPORT, '--confirmations', '-1'], [...EXPORT, '--chain', '0'],
    [...EXPORT, '--rpc2', RPC + '/other'], ['export', '1', '--registry', REGISTRY, '--rpc2', RPC2], ['export', '1', '--registry', REGISTRY, '--rpc', 'http://rpc-one.example.org/SECRETKEY'], ['export', '1', '--registry', '0x12', '--rpc', RPC],
    ['export', '1', '--registry', '0xA1a1a1A1A1A1A1a1a1A1a1a1A1A1A1a1a1a1a1A2', '--rpc', RPC], ['verify'], ['verify', 'x', '--block-hash', '0x12'], ['verify', 'x', '--block-hash', HASH, '--rpc', RPC], ['verify', 'x', '--registry-codehash', 'zz'], ['id', 'x', '--json'], ['id', 'x', 'y'],
  ];
  for (const argv of bad) {
    const log = [];
    const r = await run(argv, { nodes: { [RPC]: node(chain, { log }) }, input: '{}' });
    assert.equal(log.length, 0, argv.join(' '));
    assert.equal(r.code, 2, argv.join(' ') + ' -> ' + r.err);
    assert.match(r.err, /^error: [^\n]+\nrun with --help for usage\n$/);
    assert.equal(r.out, '');
  }
  for (const pasted of ['--' + 'ab'.repeat(32), '--0x' + 'ab'.repeat(32), '-abababababab', '--Abababababab=x', '--' + 'ab'.repeat(11)]) {
    const r = await run([...EXPORT, pasted]);
    assert.equal(r.code, 2);
    assert.ok(!/abab/i.test(r.err), r.err);
  }
  assert.match((await run([...EXPORT, '--private-key=SECRETKEY'])).err, /unknown argument for "export": --private-key \(position \d+\)\n/);
  assert.match((await run(['id', 'a.json', '--Pasted'])).err, /unknown argument for "id" at position 3\n/);
  assert.equal((await run(['--help'])).out, USAGE + '\n');
  assert.deepEqual(parseArgs(['verify', '-', '--json']), { command: 'verify', positional: '-', flags: { json: true }, help: false });
});

test('as a process: bounded input, unreadable files, stdin', () => {
  const cli = (args, input = '') => spawnSync(process.execPath, [fileURLToPath(new URL('./popper-cert.mjs', import.meta.url)), ...args], { encoding: 'utf8', input, maxBuffer: 1 << 24 });
  let r = cli(['id', '-'], '"' + 'a'.repeat(MAX_CERTIFICATE_CHARS) + '"');
  assert.deepEqual([r.status, r.stderr], [1, 'error: certificate is too large\n']);
  r = cli(['verify', '/nonexistent/file.json']);
  assert.deepEqual([r.status, r.stderr], [1, 'error: cannot read the certificate (ENOENT)\n']);
  r = cli(['verify', '-'], 'not json');
  assert.deepEqual([r.status, r.stderr], [1, 'error: not valid JSON\n']);
  r = cli(['verify', '-', '--json'], '"' + 'a'.repeat(MAX_CERTIFICATE_CHARS) + '"');
  assert.deepEqual([r.status, JSON.parse(r.stdout).status, JSON.parse(r.stdout).failure.code], [1, 'INVALID', 'SIZE'], 'cut off while reading: still about the file');
  r = cli(['verify', '/nonexistent/file.json', '--json']);
  assert.deepEqual([r.status, JSON.parse(r.stdout).status, JSON.parse(r.stdout).failure.code], [1, 'ERROR', 'FILE'], 'nothing is known about a file that was not read');
});
