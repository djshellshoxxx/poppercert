// cert-export.test.js - making a certificate from injected endpoints: the good case (one and two endpoints), every refusal with its
// fixed text, hostile proofs, and what is asked of whom. The node is a scripted transport under the real RpcClient, over the
// independent trie of helpers/fake-chain.js. tools/cert-export-browser.e2e.test.mjs compares with popper-cert on anvil.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CertExportError, EXPORT_ERRORS, MAX_PROOF_RESPONSE_BYTES, exportCertificate } from '../js/cert-export.js';
import * as certificate from '../js/certificate.js';
import * as rpc from '../js/rpc.js';
import * as sources from '../js/sources.js';
import { RegistryReader } from '../js/registry.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { encode, selector } from '../js/abi.js';
import { bytesToHex } from '../js/bytes.js';
import { exportCommand } from '../js/views-cert.js';
import { REGISTRY, VAULT, VERIFIER, codeOf, makeBond, makeChain } from './helpers/fake-chain.js';

const { STATUS, buildCertificate, canonicalJson, certificateId, certificateSlots, parseCertificate, survivalAt, verifyCertificate } = certificate;
const fn = (name) => REGISTRY_ABI.find((i) => i.type === 'function' && i.name === name);
const LONG = '0x' + '7e'.repeat(100);
const chain = makeChain({ bonds: { 1: makeBond(), 2: makeBond({ state: 2n, unbondReadyAt: 9_000n, claimParams: LONG }), 3: makeBond({ claimParams: '0x' + '01'.repeat(5) }) } });
const SECRET = 'https://rpc.example/v3/SECRETKEY';

class NodeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
/**
 * A real RpcClient over a scripted node. `patch[method](params, honest)` replaces an answer; it may throw a NodeError (a JSON-RPC
 * error object) or return a Response. Every request is kept in `log` as [method, params].
 */
function node(patch = {}, { over = chain, log = [] } = {}) {
  const honest = {
    eth_chainId: () => '0x7a69',
    eth_getBlockByNumber: ([tag]) => (BigInt(tag) === BigInt(over.block.number) ? over.block : null),
    eth_getProof: ([address, keys]) => over.getProof(address, keys),
    eth_call: ([{ to, data }]) => {
      if (to !== REGISTRY) return '0x';
      const bond = over.bonds[Number('0x' + data.slice(10))];
      if (data.startsWith(selector(fn('getBond')))) {
        const zero = Object.fromEntries(Object.entries(makeBond()).map(([k, v]) => [k, typeof v === 'bigint' ? 0n : k === 'claimParams' ? '0x' : v.replace(/[^x]/g, '0')]));
        return bytesToHex(encode(fn('getBond').outputs, [bond ?? zero]));
      }
      return bytesToHex(encode([{ type: 'uint256' }], [survivalAt(bond, BigInt(over.block.timestamp))]));
    },
  };
  return new rpc.RpcClient(SECRET, {
    fetch: async (_url, init) => {
      const { id, method, params } = JSON.parse(init.body);
      log.push([method, params]);
      try {
        const result = patch[method] ? patch[method](params, honest[method]) : honest[method](params);
        return result instanceof Response ? result : new Response(JSON.stringify({ jsonrpc: '2.0', id, result }));
      } catch (e) {
        if (!(e instanceof NodeError)) throw e;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: e.code, message: e.message } }));
      }
    },
  });
}
const nodeError = (code, message) => () => { throw new NodeError(code, message); };
const ask = (clients, over = {}) => exportCertificate({ clients, registry: REGISTRY, chainId: 31337n, bondId: 1n, blockNumber: 100n, ...over });
/** The export must end in `code` with exactly its fixed text. */
async function refused(code, clients, over, why = code) {
  await assert.rejects(ask(clients, over), (e) => {
    assert.ok(e instanceof CertExportError, `${why}: ${e}`);
    assert.equal(e.code, code, why);
    assert.equal(e.message, EXPORT_ERRORS[code]);
    return true;
  }, why);
}
const clone = (v) => JSON.parse(JSON.stringify(v));
/** An eth_getProof patch that changes the honest answer for one address. */
const forge = (address, change) => ({
  eth_getProof: (params, honest) => {
    const answer = clone(honest(params));
    return params[0] === address ? change(answer, params) ?? answer : answer;
  },
});

test('the exports this module and its page rely on are still there', () => {
  for (const name of ['CertificateError', 'buildCertificate', 'canonicalJson', 'certificateId', 'certificateSlots', 'verifyCertificate']) assert.equal(typeof certificate[name], 'function', name);
  assert.match(certificate.CLAIM_STATEMENT, /not proven true/);
  for (const name of ['RpcError', 'RpcClient', 'parseQuantity']) assert.equal(typeof rpc[name], 'function', name);
  assert.equal(typeof rpc.RpcClient.prototype.request, 'function');
  assert.equal(typeof sources.hostKey, 'function');
  // the page reaches the clients of a connection this way
  const client = node();
  assert.deepEqual(new sources.Sources([new RegistryReader(client, REGISTRY)]).active.map((r) => r.rpc), [client]);
});

test('one endpoint: the certificate buildCertificate makes, verified, and marked as not cross-checked', async () => {
  const log = [];
  const r = await ask([node({}, { log })], { blockHash: chain.block.hash.toUpperCase().replace('0X', '0x') });
  const word = (v) => '0x' + v.toString(16).padStart(64, '0');
  assert.deepEqual(r.certificate, buildCertificate({
    chainId: 31337n, registry: REGISTRY, bondId: 1n, block: chain.block, registryProof: chain.getProof(REGISTRY, certificateSlots(1n, 32).map(word)),
    verifier: VERIFIER, verifierProof: chain.getProof(VERIFIER), vault: VAULT, vaultProof: chain.getProof(VAULT),
  }));
  assert.equal(r.text, canonicalJson(r.certificate));
  assert.equal(r.id, certificateId(parseCertificate(r.text)));
  assert.equal(r.crossChecked, false);
  assert.equal(verifyCertificate(parseCertificate(r.text), { trustedBlockHash: chain.block.hash, expectedRegistry: REGISTRY, expectedChainId: 31337n }).status, STATUS.PROVEN);
  assert.deepEqual(r.states, { chainId: 31337n, registry: REGISTRY, bondId: 1n, bondState: 'ACTIVE', blockNumber: 100n, blockHash: chain.block.hash, blockTimestamp: 2_000n });
  assert.ok(exportCommand(1n, REGISTRY, 31337n).endsWith(' --out ' + r.fileName), 'the name the printed command uses');
  assert.deepEqual([...new Set(log.map(([m]) => m))], ['eth_chainId', 'eth_getBlockByNumber', 'eth_call', 'eth_getProof']);
  for (const [method, params] of log) if (['eth_call', 'eth_getProof'].includes(method)) assert.equal(params.at(-1), '0x64', 'everything at the one block');
});

test('two endpoints: both name the chain and the block, only the first is asked for the rest', async () => {
  const logs = [[], []];
  const r = await ask(logs.map((log) => node({}, { log })));
  assert.equal(r.crossChecked, true);
  assert.equal(r.text, (await ask([node()])).text);
  assert.deepEqual(logs[1].map(([m]) => m), ['eth_chainId', 'eth_getBlockByNumber']);
});

test('short and long claim parameters, and an unbonding bond', async () => {
  const long = await ask([node()], { bondId: 2n });
  assert.equal(long.certificate.registryProof.storageProof.length, 1 + 12 + 4);
  assert.equal(long.states.bondState, 'UNBONDING');
  assert.equal((await ask([node()], { bondId: 3n })).certificate.registryProof.storageProof.length, 13);
});

test('every fixed text names the command line, except where nothing was read or the person stopped it', () => {
  for (const [code, text] of Object.entries(EXPORT_ERRORS)) {
    assert.equal(/node tools\/popper-cert\.mjs export/.test(text), !['INPUT', 'CANCELLED'].includes(code), code);
    assert.match(text, /Nothing was (made|read)/, code);
  }
  assert.match(EXPORT_ERRORS.OLD_STATE, /archive node/);
});

test('bad input is refused before anything is asked', async () => {
  const log = [];
  const client = node({}, { log });
  for (const over of [
    { registry: '0x12' }, { registry: null }, { chainId: 0n }, { chainId: 31337 }, { chainId: undefined }, { bondId: 0n }, { bondId: -1n }, { bondId: 1n << 256n }, { bondId: '1' },
    { blockNumber: -1n }, { blockNumber: 1n << 64n }, { blockNumber: 'latest' }, { blockHash: '0x00' }, { blockHash: 7 },
  ]) await refused('INPUT', [client], over, Object.keys(over)[0]);
  await refused('INPUT', []);
  await refused('INPUT', [client, client, client]);
  await refused('INPUT', client);
  assert.deepEqual(log, []);
});

test('chain and block: disagreement, another chain, a missing or moved block, a header that is not one', async () => {
  const log = [];
  const good = () => node({}, { log });
  const other = makeChain({ timestamp: 2_001n });
  await refused('CHAIN', [node({ eth_chainId: () => '0x1' })]);
  await refused('CHAIN_DISAGREE', [good(), node({ eth_chainId: () => '0x1' })]);
  await refused('BLOCK_DISAGREE', [good(), node({}, { over: other })]);
  await refused('BLOCK_CHANGED', [node({}, { over: other })], { blockHash: chain.block.hash });
  await refused('BLOCK_MISSING', [good()], { blockNumber: 101n });
  await refused('BLOCK_MISSING', [good(), node({ eth_getBlockByNumber: () => null })]);
  for (const block of [{ ...chain.block, number: '0x65' }, { ...chain.block, hash: null }, { ...chain.block, hash: '0x12' }, [], 'x', { number: '0x64' }]) {
    await refused('READ', [node({ eth_getBlockByNumber: () => block })], {}, JSON.stringify(block).slice(0, 40));
    await refused('READ', [good(), node({ eth_getBlockByNumber: () => block })]);
  }
  assert.ok(!log.some(([m]) => ['eth_call', 'eth_getProof'].includes(m)), 'nothing is read for the certificate before the endpoints agree');
  // a field that was changed, a missing one, a shape no fork has: the declared hash is right, the header is not
  for (const block of [{ ...chain.block, timestamp: '0x1' }, { ...chain.block, stateRoot: other.block.stateRoot }, { ...chain.block, miner: undefined }, { ...chain.block, requestsHash: undefined, parentBeaconBlockRoot: undefined }]) {
    await refused('HEADER', [node({ eth_getBlockByNumber: () => block })]);
  }
});

test('a real block under another number is refused, whoever relabels it', async () => {
  const relabelled = { ...chain.block, number: '0x65' };
  await refused('HEADER', [node({ eth_getBlockByNumber: () => relabelled })], { blockNumber: 101n });
});

test('an endpoint that serves no proofs: method not found, an error object, null, an HTTP refusal', async () => {
  for (const [why, answer] of Object.entries({
    'method not found': nodeError(-32601, 'the method eth_getProof does not exist/is not available'),
    'method not found, in the words of an old block': nodeError(-32601, 'archive method, block not found'),
    'other error': nodeError(-32000, 'rate limited, upgrade your plan'),
    'revert-shaped error': nodeError(3, 'execution reverted'),
    'null': () => null,
    'HTTP 403': () => new Response('no', { status: 403 }),
  })) await refused('NO_PROOFS', [node({ eth_getProof: answer })], {}, why);
});

test('a state that is gone names the archive node, from the call or from the proof', async () => {
  for (const message of [
    'missing trie node 1c2f (path ) state 0x1c2f is not available', 'header not found', 'distance to target block exceeds maximum proof window',
    'state at block #100 is pruned', 'historical state is not available', 'required historical state unavailable (reexec=128)', 'Archive node required',
    'No state available for block 100 (0x1c2f)', // nethermind
    'requested block is too old, block must be within 1000 blocks of the head block number (currently 5000)', // erigon, for eth_getProof
  ]) {
    await refused('OLD_STATE', [node({ eth_getProof: nodeError(-32000, message) })], {}, message);
    await refused('OLD_STATE', [node({ eth_call: nodeError(-32000, message) })], {}, message);
  }
});

test('transport failures, on any read and on either endpoint', async () => {
  const boom = () => { throw new TypeError('socket ' + SECRET); };
  for (const method of ['eth_chainId', 'eth_getBlockByNumber', 'eth_call', 'eth_getProof']) {
    await refused('READ', [node({ [method]: boom })], {}, method);
    await refused('READ', [node({ [method]: () => new Response('<html>') })], {}, method);
  }
  for (const method of ['eth_chainId', 'eth_getBlockByNumber']) await refused('READ', [node(), node({ [method]: boom })], {}, method);
  await refused('READ', [node({ eth_chainId: () => 31337 })]);
  await refused('READ', [{}], {}, 'a client that is none');
});

test('an oversized answer is cut off', async () => {
  const huge = () => new Response(new ReadableStream({
    pull(c) { c.enqueue(new Uint8Array(1 << 20).fill(0x20)); }, // endless
  }));
  await refused('TOO_LARGE', [node({ eth_getProof: huge })]);
  await refused('TOO_LARGE', [node({ eth_getProof: () => new Response('{}', { headers: { 'content-length': String(MAX_PROOF_RESPONSE_BYTES + 1) } }) })]);
  // a long but honest answer, over what the client accepts by default, is still read
  const long = forge(REGISTRY, (a) => ({ ...a, padding: 'x'.repeat(rpc.DEFAULTS.maxResponseBytes) }));
  assert.equal((await ask([node(long)])).text, (await ask([node()])).text);
});

test('no registry, no bond', async () => {
  for (const answer of [() => '0x', () => '0x1234', () => null, nodeError(3, 'execution reverted')]) await refused('NO_REGISTRY', [node({ eth_call: answer })]);
  await refused('NO_REGISTRY', [node()], { registry: VAULT });
  await refused('NO_BOND', [node()], { bondId: 9n });
});

test('hostile proofs: for another account or slot, truncated, padded, from another state, malformed', async () => {
  const other = makeChain({ timestamp: 2_001n, bonds: { 1: makeBond({ principalAssets: 5n }) } });
  const cases = {
    'a valid proof of another account, labelled as itself': forge(REGISTRY, () => chain.getProof(VAULT, [])),
    'a valid proof of another account under the right label': forge(REGISTRY, (a) => ({ ...a, accountProof: chain.getProof(VAULT).accountProof })),
    'the same for the verifier': forge(VERIFIER, (a) => ({ ...a, accountProof: chain.getProof(VAULT).accountProof })),
    'the same for the vault': forge(VAULT, (a) => ({ ...a, accountProof: chain.getProof(VERIFIER).accountProof })),
    'a good proof labelled as another account': forge(REGISTRY, (a) => ({ ...a, address: VAULT })),
    'no address': forge(REGISTRY, (a) => ({ ...a, address: undefined })),
    'a truncated node': forge(REGISTRY, (a) => { a.accountProof[0] = a.accountProof[0].slice(0, -2); }),
    'a truncated storage node': forge(REGISTRY, (a) => { a.storageProof[3].proof[0] = a.storageProof[3].proof[0].slice(0, -2); }),
    'a missing node': forge(REGISTRY, (a) => { a.accountProof.pop(); }),
    'a missing storage node': forge(REGISTRY, (a) => { a.storageProof[2].proof.pop(); }),
    'an extra node': forge(REGISTRY, (a) => { a.accountProof.push(a.accountProof[0]); }),
    'another state root': { eth_getProof: ([address, keys]) => other.getProof(address, keys) },
    'storage of another state': forge(REGISTRY, (a, [, keys]) => ({ ...a, storageProof: other.getProof(REGISTRY, keys).storageProof })),
    'two slots swapped': forge(REGISTRY, (a) => { [a.storageProof[1], a.storageProof[2]] = [a.storageProof[2], a.storageProof[1]]; }),
    'a proof of another slot under the right key': forge(REGISTRY, (a) => { a.storageProof[1].proof = a.storageProof[2].proof; }),
    'a slot left out': forge(REGISTRY, (a) => { a.storageProof.pop(); }),
    'a slot too many': forge(REGISTRY, (a) => { a.storageProof.push(a.storageProof[0]); }),
    'a key that is no quantity': forge(REGISTRY, (a) => { a.storageProof[0].key = '0'; }),
    'no storage proofs': forge(REGISTRY, (a) => ({ ...a, storageProof: null })),
    'no account proof': forge(REGISTRY, (a) => ({ ...a, accountProof: undefined })),
    'nodes that are no hex': forge(REGISTRY, (a) => { a.accountProof[0] = 'zz'; }),
    'an empty proof': forge(REGISTRY, (a) => ({ ...a, accountProof: [] })),
    'a list': { eth_getProof: () => [] },
    'a string': { eth_getProof: () => '0x' },
  };
  for (const [why, patch] of Object.entries(cases)) await refused('PROOF', [node(patch)], {}, why);
});

test('a proof whose root is not the one of the header', async () => {
  // A header that hashes to its own hash, but whose state root belongs to another state: the endpoint is consistent only with itself.
  const other = makeChain({ bonds: { 1: makeBond({ shares: 1n }) } });
  await refused('PROOF', [node({ eth_getBlockByNumber: () => other.block })]);
});

test('declared values in a proof answer are never taken over: the certificate comes from the proofs', async () => {
  const lie = forge(REGISTRY, (a) => {
    a.codeHash = '0x' + 'ff'.repeat(32);
    a.storageHash = a.codeHash;
    a.storageProof.forEach((s) => { s.value = '0x1'; });
  });
  assert.equal((await ask([node(lie)])).text, (await ask([node()])).text);
});

test('a contract answer that is not the proven storage is refused', async () => {
  const lying = (over) => node({
    eth_call: (params, honest) => (params[0].data.startsWith(selector(fn('getBond'))) ? bytesToHex(encode(fn('getBond').outputs, [makeBond(over)])) : honest(params)),
  });
  await refused('MISMATCH', [lying({ principalAssets: 10n ** 30n })]);
  await refused('MISMATCH', [lying({ claimParams: '0x' + '22'.repeat(32) })]);
  await refused('MISMATCH', [node({ eth_call: (params, honest) => (params[0].data.startsWith(selector(fn('getBond'))) ? honest(params) : '0x' + '00'.repeat(32)) })]);
  await refused('PROOF', [lying({ verifier: VAULT })], {}, 'another verifier'); // the proven bond names the real one
  await refused('PROOF', [lying({ claimParams: '0x' })], {}, 'other slots');
  await refused('NO_REGISTRY', [lying({ claimParams: '0x' + '22'.repeat(2049) })], {}, 'longer than the registry allows');
});

test('a verifier that no longer exists is certified as such, not refused', async () => {
  const gone = makeChain({ absent: [VERIFIER] });
  const r = await ask([node({}, { over: gone })]);
  assert.equal(r.certificate.verifierProof.codeHash, '0x' + '00'.repeat(32));
  assert.notEqual(r.certificate.verifierProof.codeHash, codeOf(VERIFIER));
});

test('stopping ends the read, before and during it', async () => {
  const log = [];
  await refused('CANCELLED', [node({}, { log })], { signal: AbortSignal.abort() });
  assert.deepEqual(log, []);
  for (const method of ['eth_chainId', 'eth_getBlockByNumber', 'eth_call', 'eth_getProof']) {
    const ctl = new AbortController();
    const seen = [];
    const client = node({ [method]: (params, honest) => { ctl.abort(); return honest(params); } }, { log: seen });
    await refused('CANCELLED', [client], { signal: ctl.signal }, method);
    if (method !== 'eth_getProof') assert.ok(!seen.some(([m]) => m === 'eth_getProof'), method);
  }
});

test('no text of an endpoint and no URL reaches an error', async () => {
  for (const method of ['eth_chainId', 'eth_getBlockByNumber', 'eth_call', 'eth_getProof']) {
    for (const message of ['denied for ' + SECRET, 'missing trie node ' + SECRET]) {
      const e = await ask([node({ [method]: nodeError(-32000, message) })]).then(() => assert.fail(method), (x) => x);
      assert.equal(e.message, EXPORT_ERRORS[e.code]);
      assert.equal(e.cause, undefined);
      assert.doesNotMatch(e.stack, /SECRETKEY/);
    }
  }
});

test('the module has no network, storage or clock of its own, and signs nothing', () => {
  const source = readFileSync(new URL('../js/cert-export.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /from 'node:|XMLHttpRequest|WebSocket|localStorage|sessionStorage|indexedDB|Date\.now|new Date|document\.|private|mnemonic/);
  assert.doesNotMatch(source, /e\.message(?!\))/, 'the text of an endpoint is only matched, never used');
});
