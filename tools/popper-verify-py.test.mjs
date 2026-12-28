// popper-verify-py.test.mjs - tools/py/popper_cert_verify.py against client/js/certificate.js: two verifiers that share no code get
// the same good and hostile certificates and must give the same status, the same failure code and the same proven values.
// Also: Keccak-256 vectors, hand-written trie nodes with the answer the specification asks for, and the command line.
// Skips without python3 on PATH, unless CI_REQUIRE_PYTHON=1. Run: node --test tools/popper-verify-py.test.mjs. Licence: MIT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as reference from '../client/js/certificate.js';
import { bigintToBytes, bytesToHex, concatBytes, hexToBytes } from '../client/js/bytes.js';
import { toChecksumAddress } from '../client/js/address.js';
import { keccak256, keccak256Hex } from '../client/js/keccak.js';
import { decodeRlp, encodeRlp, uintToRlpBytes } from '../client/js/rlp.js';
import { REGISTRY, VAULT, VERIFIER, bondStorage, codeOf, hexPrefix, makeBond, makeChain } from '../client/test/helpers/fake-chain.js';

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(here, 'py/popper_cert_verify.py');
const SOURCE = readFileSync(SCRIPT, 'utf8');
const fixture = JSON.parse(readFileSync(resolve(here, '../client/test/fixtures/certificate-anvil.json'), 'utf8'));

const probe = spawnSync('python3', ['-I', '-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 3)'], { timeout: 20_000 });
const ready = !probe.error && probe.status === 0;
const opts = { skip: !ready && process.env.CI_REQUIRE_PYTHON !== '1' && 'python3 (3.8 or newer) is not on PATH' };

/* ------------------------------------------------------------------ the two verifiers behind one interface */

const DRIVER = `
import base64, json, sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import popper_cert_verify as p
for line in sys.stdin:
    case = json.loads(line)
    try:
        v = p._plain(p.verify(base64.b64decode(case['raw']), **case['inputs']))
    except p.OptionsError:
        v = {'status': 'OPTIONS'}
    print(json.dumps(v))
`;

/** Answers of the Python verifier for cases {raw: Buffer, inputs}, all in one interpreter. */
function python(cases) {
  const input = cases.map((c) => JSON.stringify({ raw: c.raw.toString('base64'), inputs: c.inputs }) + '\n').join('');
  const r = spawnSync('python3', ['-I', '-B', '-c', DRIVER, dirname(SCRIPT)], { input, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 300_000 });
  assert.equal(r.error, undefined);
  assert.equal(r.status, 0, r.stderr.slice(-2000));
  const out = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(out.length, cases.length);
  return out;
}

const plain = (v) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));

/** Answer of the JavaScript verifier for the same case, in the same shape. */
function javascript({ raw, inputs }) {
  const { parseCertificate, verifyCertificate, CertificateError } = reference;
  const o = {};
  if (inputs.block_hash !== undefined) o.trustedBlockHash = inputs.block_hash;
  if (inputs.registry !== undefined) o.expectedRegistry = inputs.registry;
  if (inputs.registry_codehash !== undefined) o.expectedRegistryCodehash = inputs.registry_codehash;
  if (inputs.chain_id !== undefined) o.expectedChainId = BigInt(inputs.chain_id);
  try {
    return plain(verifyCertificate(parseCertificate(raw.toString('utf8')), o));
  } catch (e) {
    assert.ok(e instanceof CertificateError, String(e));
    return e.code === 'OPTIONS' ? { status: 'OPTIONS' } : { status: 'INVALID', failure: { code: e.code } };
  }
}

/** [path, value] of every leaf of a JSON value. */
const leaves = (v, path = '') => (v !== null && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => leaves(x, path + '/' + k)) : [[path, v]]);

// Everything a passing answer has to hold. Without this list a value that Python stopped reporting would go unnoticed.
const CONTENTS = [
  'block/hash', 'block/number', 'block/stateRoot', 'block/timestamp', 'bondCount', 'bondId', 'registry/address', 'registry/codeHash', 'registry/storageHash',
  'survivalCapitalSeconds', 'verifier/address', 'verifier/codeHash', 'verifier/codeHashAtCreation', 'verifier/unchanged',
].map((x) => '/' + x);
const PROTOCOL = ['challengePending', 'settleable', 'settlementHeld', 'state', 'verifierCodeUnchanged'];

/** Run every case through both verifiers and compare. `want` (status or failure code) is the answer by the specification. */
function compare(t, cases) {
  const answers = python(cases);
  const seen = {};
  let values = 0;
  cases.forEach((c, i) => {
    const py = answers[i];
    const js = javascript(c);
    assert.equal(py.status, js.status, `${c.name}: python ${py.status} ${py.failure?.code}, javascript ${js.status} ${js.failure?.code}`);
    const code = py.failure?.code ?? py.status;
    if (!c.anyCode) assert.equal(code, js.failure?.code ?? js.status, `${c.name}: failure code`);
    if (c.want) assert.equal(code, c.want, `${c.name}: answer by the specification`);
    seen[code] = (seen[code] ?? 0) + 1;
    if (py.status !== 'OPTIONS') assert.equal(py.verified, py.status === 'PROVEN', `${c.name}: verified`);
    for (const member of ['proven', 'claimed']) {
      if (py[member] === undefined) continue;
      assert.equal(py[member] === null, (js[member] ?? null) === null, `${c.name}: ${member}`);
      if (py[member] === null) continue;
      const theirs = new Map(leaves(js[member]));
      for (const [path, value] of leaves(py[member])) {
        assert.ok(theirs.has(path), `${c.name}: the JavaScript verdict has no ${path}`);
        assert.equal(value, theirs.get(path), `${c.name}: ${path}`);
        values++;
      }
      const vault = py[member].vault === null ? ['/vault'] : ['/vault/address', '/vault/codeHash'];
      assert.deepEqual(leaves(py[member]).map(([path]) => path).filter((x) => !x.startsWith('/bond/')).sort(), [...CONTENTS, ...vault].sort(), c.name);
      assert.deepEqual(Object.keys(py.protocolState).sort(), PROTOCOL, c.name);
      assert.deepEqual(Object.keys(py[member].bond).sort(), Object.keys(js[member].bond).sort());
      assert.equal(py.certificateId, js.certificateId, c.name);
      for (const [k, v] of Object.entries(py.protocolState)) assert.equal(v, js.protocolState[k], `${c.name}: ${k}`);
    }
  });
  t.diagnostic(`${cases.length} certificates compared, ${values} proven or claimed values equal. Answers: ${JSON.stringify(seen)}`);
  return seen;
}

/* ------------------------------------------------------------------ making certificates */

const HEADER_UINTS = new Set(['difficulty', 'number', 'gasLimit', 'gasUsed', 'timestamp', 'baseFeePerGas', 'blobGasUsed', 'excessBlobGas']);
const headerItems = (block) => Object.entries(block).filter(([k]) => k !== 'hash').map(([k, v]) => (HEADER_UINTS.has(k) ? uintToRlpBytes(BigInt(v)) : hexToBytes(v)));
const word = (v) => bytesToHex(bigintToBytes(v, 32));

/** Certificate of bond `id`, put together without any check, so that impossible bonds can be certified too. */
function assemble(chain, id = 1n, { vault = true, claimLength } = {}) {
  const bond = chain.bonds[id] ?? makeBond();
  const slots = reference.certificateSlots(BigInt(id), claimLength ?? (bond.claimParams.length - 2) / 2);
  const p = chain.getProof(REGISTRY, slots.map(word));
  const accountItem = (proof, i) => bytesToHex(decodeRlp(decodeRlp(hexToBytes(proof.at(-1)))[1])[i]);
  const other = (address) => {
    const { accountProof } = chain.getProof(address);
    // a proof of absence ends in a branch or in the leaf of another account
    const last = decodeRlp(hexToBytes(accountProof.at(-1)));
    const mine = last.length === 2 && keccak256Hex(hexToBytes(address)).endsWith(bytesToHex(last[0]).slice(last[0][0] >> 4 === 3 ? 3 : 4));
    return { address, codeHash: mine ? accountItem(accountProof, 3) : '0x' + '00'.repeat(32), accountProof };
  };
  return {
    format: reference.CERTIFICATE_FORMAT, chainId: '31337', registry: REGISTRY, bondId: String(id),
    block: { number: String(BigInt(chain.block.number)), timestamp: String(BigInt(chain.block.timestamp)), hash: chain.block.hash, headerRlp: bytesToHex(encodeRlp(headerItems(chain.block))) },
    registryProof: {
      accountProof: p.accountProof, codeHash: accountItem(p.accountProof, 3), storageHash: accountItem(p.accountProof, 2),
      storageProof: p.storageProof.map((s) => ({ key: s.key, value: word(BigInt(s.value)), proof: s.proof })),
    },
    verifierProof: other(VERIFIER),
    ...(vault ? { vaultProof: other(VAULT) } : {}),
  };
}

const text = (cert) => Buffer.from(reference.canonicalJson(cert));
const trusted = (cert, over = {}) => ({ block_hash: cert.block.hash, registry: cert.registry, ...over });
const caseOf = (name, cert, want, inputs) => ({ name, raw: text(cert), inputs: inputs ?? trusted(cert), want });
const edited = (cert, f) => {
  const c = structuredClone(cert);
  f(c);
  return c;
};

/** Every list of trie nodes in a certificate. */
const nodeLists = (c) => [c.registryProof.accountProof, ...c.registryProof.storageProof.map((s) => s.proof), c.verifierProof.accountProof, ...(c.vaultProof ? [c.vaultProof.accountProof] : [])];
const allNodes = (c) => nodeLists(c).flatMap((list) => list.map((_, i) => [list, i]));

/** Small deterministic generator (mulberry32), so that every run checks the same cases. */
function random(seed) {
  return (n) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

/** The same bytes with one byte changed. */
function flip(hex, rnd) {
  const b = hexToBytes(hex);
  b[rnd(b.length)] ^= 1 + rnd(255);
  return bytesToHex(b);
}

const T = 2_000n;
const STATE_BONDS = {
  ACTIVE: { state: 1n, challengeDeadline: T, holdUntil: T },
  UNBONDING: { state: 2n, unbondReadyAt: T - 1n, holdUntil: T - 1n, challengeDeadline: T - 1n },
  FALSIFIED: { state: 3n, shares: 0n, closedAt: 1_900n, unbondReadyAt: 1_800n },
  WITHDRAWN: { state: 4n, shares: 0n, closedAt: 1_900n, unbondReadyAt: 1_800n, scdCheckpoint: 1_900n },
};
const FORK_FIELDS = { 15: 0, 16: 1, 17: 2, 20: 5, 21: 6 };
const LENGTHS = { short: [0, 1, 31, 20, 5], long: [32, 33, 224, 64, 2048] };

/** 5 header shapes x 4 states x short and long claimParams x with and without the vault: 80 certificates. */
function corpus() {
  const out = [];
  Object.entries(FORK_FIELDS).forEach(([items, forkFields], h) => {
    for (const [state, over] of Object.entries(STATE_BONDS)) {
      for (const kind of ['short', 'long']) {
        const claimParams = '0x' + 'a7'.repeat(LENGTHS[kind][h]);
        const chain = makeChain({ bonds: { 1: makeBond(), 2: makeBond({ ...over, claimParams }) }, timestamp: T, forkFields });
        for (const vault of [true, false]) out.push([`${items} header items, ${state}, ${LENGTHS[kind][h]} bytes of claimParams, vault ${vault}`, assemble(chain, 2n, { vault })]);
      }
    }
  });
  return out;
}
const CORPUS = ready ? corpus() : [];

/* ------------------------------------------------------------------ prerequisites */

test('python3 is there when CI_REQUIRE_PYTHON=1', { skip: !ready && process.env.CI_REQUIRE_PYTHON !== '1' && 'python3 is not on PATH' }, () => {
  assert.ok(ready, 'python3 (3.8 or newer) is not on PATH');
});

test('the exports of certificate.js this file relies on are there', () => {
  for (const name of ['parseCertificate', 'verifyCertificate', 'canonicalJson', 'certificateSlots', 'buildCertificate', 'CertificateError']) assert.equal(typeof reference[name], 'function', name);
  assert.deepEqual(Object.keys(reference.STATUS).sort(), ['INVALID', 'PROVEN', 'UNANCHORED', 'UNKNOWN_REGISTRY']);
});

test('the Python file: 3.8 syntax, standard library only, no way to reach a network, a process or another file', opts, () => {
  const py = `
import ast, sys
tree = ast.parse(sys.stdin.read(), feature_version=(3, 8))
names = [a.name for n in ast.walk(tree) if isinstance(n, ast.Import) for a in n.names]
assert not [n for n in ast.walk(tree) if isinstance(n, ast.ImportFrom)]
calls = [n.func.id for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)]
print(' '.join(sorted(names)), calls.count('open'), sorted({'eval', 'exec', '__import__', 'compile'} & set(calls)))
`;
  const r = spawnSync('python3', ['-I', '-c', py], { input: SOURCE, encoding: 'utf8' });
  assert.equal(r.stdout, 'functools json re sys 1 []\n', r.stderr);
});

test('honest wording in the header, the help and the README', opts, () => {
  const readme = readFileSync(resolve(here, 'py/README.md'), 'utf8');
  const help = spawnSync('python3', ['-I', '-B', SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.ok(help.stdout.endsWith('In no audit wave: needs an owner decision before real use.\n'));
  assert.ok(SOURCE.slice(0, 1200).includes('In no audit wave: needs an owner decision before real use.'));
  for (const body of [SOURCE, readme]) {
    assert.ok(!/[\u2013\u2014]/.test(body));
    assert.ok(!/\baudited\b|risk-free|production-ready|trustless|verified claim/i.test(body.replace(/unaudited/gi, '')));
  }
  assert.match(readme, /In no audit wave: needs an owner decision before real use\./);
  assert.match(readme, /never\s+(?:means|shows|proves)\s+that the claim/);
});

/* ------------------------------------------------------------------ Keccak-256 */

test('Keccak-256: known vectors, then every length around the block boundaries against the JavaScript one', opts, () => {
  const py = `
import sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import popper_cert_verify as p
for line in sys.stdin:
    print(p.keccak256(bytes.fromhex(line.strip())).hex())
`;
  const vectors = {
    '': 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
    '616263': '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45',
    '80': '56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421',
    [Buffer.from('The quick brown fox jumps over the lazy dog').toString('hex')]: '4d741b6f1eb29cb2a9b9911c82f56fa8d73b04959d3d9d222895df6c0b28aa15',
    [Buffer.from('transfer(address,uint256)').toString('hex')]: 'a9059cbb2ab09eb219583f4a59a5d0623ade346d962bcd4e46b11da047c9049b',
  };
  const more = [...Array(20).keys(), 134, 135, 136, 137, 271, 272, 273, 1000].map((n) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 37 + n) & 255)).toString('hex'));
  const inputs = [...Object.keys(vectors), ...more];
  const r = spawnSync('python3', ['-I', '-B', '-c', py, dirname(SCRIPT)], { input: inputs.join('\n') + '\n', encoding: 'utf8' });
  const got = r.stdout.trim().split('\n');
  assert.deepEqual(got, [...Object.values(vectors), ...more.map((m) => keccak256Hex(Buffer.from(m, 'hex')).slice(2))], r.stderr);
});

/* ------------------------------------------------------------------ whole certificates */

test('the fixture under every combination of reader inputs', opts, (t) => {
  const c = fixture.certificate;
  const good = { block_hash: fixture.blockHash, registry: fixture.registry, registry_codehash: fixture.registryCodehash, chain_id: '31337' };
  const bad = { block_hash: '0x' + 'ab'.repeat(32), registry: '0x' + 'ab'.repeat(20), registry_codehash: '0x' + 'ab'.repeat(32), chain_id: '1' };
  const cases = [];
  for (let i = 0; i < 81; i++) {
    const inputs = {};
    Object.keys(good).forEach((k, j) => {
      const pick = Math.floor(i / 3 ** j) % 3;
      if (pick) inputs[k] = (pick === 1 ? good : bad)[k];
    });
    cases.push(caseOf('inputs ' + i, c, undefined, inputs));
  }
  const seen = compare(t, cases);
  assert.deepEqual(seen, { UNANCHORED: 8, UNKNOWN_REGISTRY: 4, PROVEN: 4, BLOCK_HASH: 27, CHAIN: 18, REGISTRY: 20 });
  // malformed is never "not given", and either case of hex digits is fine
  const upper = { block_hash: '0x' + fixture.blockHash.slice(2).toUpperCase(), registry: '0x' + fixture.registry.slice(2).toUpperCase(), registry_codehash: '0x' + fixture.registryCodehash.slice(2).toUpperCase() };
  compare(t, [
    caseOf('upper-case inputs', c, 'PROVEN', upper),
    ...['', '0x', '0x' + 'ab'.repeat(31), 'ab'.repeat(32), '0X' + 'ab'.repeat(32), '0x' + 'zz'.repeat(32), '0x' + 'ab'.repeat(32) + '\n'].flatMap((x) => [
      caseOf('malformed block hash', c, 'OPTIONS', { ...good, block_hash: x }),
      caseOf('malformed code hash', c, 'OPTIONS', { ...good, registry_codehash: x }),
      caseOf('malformed registry', c, 'OPTIONS', { ...good, registry: x }),
    ]),
    caseOf('chain id 0', c, 'OPTIONS', { ...good, chain_id: '0' }),
  ]);
});

test('corpus: 80 certificates over every header shape, state, claimParams form, with and without the vault', opts, (t) => {
  assert.equal(CORPUS.length, 80);
  assert.deepEqual([...new Set(CORPUS.map(([, c]) => decodeRlp(hexToBytes(c.block.headerRlp)).length))], [15, 16, 17, 20, 21]);
  const cases = CORPUS.map(([name, c]) => caseOf(name, c, 'PROVEN'));
  cases.push(...CORPUS.filter((_, i) => i % 9 === 0).flatMap(([name, c]) => [caseOf(name, c, 'UNANCHORED', {}), caseOf(name, c, 'UNKNOWN_REGISTRY', { block_hash: c.block.hash })]));
  // the assembler of this file makes what the exporter makes
  const chain = makeChain({ timestamp: T });
  const c = assemble(chain);
  assert.deepEqual(c, reference.buildCertificate({
    chainId: 31337n, registry: REGISTRY, bondId: 1n, block: chain.block, registryProof: chain.getProof(REGISTRY, c.registryProof.storageProof.map((s) => s.key)),
    verifier: VERIFIER, verifierProof: chain.getProof(VERIFIER), vault: VAULT, vaultProof: chain.getProof(VAULT),
  }));
  // verifier code changed, verifier or vault gone
  const changed = makeChain({ timestamp: T, codes: { [VERIFIER]: codeOf(VAULT) } });
  cases.push(caseOf('verifier code changed', assemble(changed), 'PROVEN'));
  for (const gone of [VERIFIER, VAULT]) cases.push(caseOf('account gone', assemble(makeChain({ timestamp: T, absent: [gone] })), 'PROVEN'));
  compare(t, cases);
});

test('one byte flipped: in every proof node of 6 certificates, in 4 nodes of each of the others', opts, (t) => {
  const rnd = random(1);
  const cases = [];
  const all = [['fixture', fixture.certificate], ...CORPUS];
  all.forEach(([name, cert], i) => {
    const total = allNodes(cert).length;
    // the fixture and one certificate per header shape in full
    const full = i === 0 || (i - 1) % 16 === 5;
    const picks = full ? [...Array(total).keys()] : Array.from({ length: 4 }, () => rnd(total));
    for (const at of picks) {
      cases.push(caseOf(`${name}, node ${at}`, edited(cert, (c) => {
        const [list, n] = allNodes(c)[at];
        list[n] = flip(list[n], rnd);
      }), 'MPT_HASH'));
    }
  });
  t.diagnostic(`6 certificates in full, 75 sampled`);
  const seen = compare(t, cases);
  assert.ok(seen.MPT_HASH > 500);
});

test('other edits of whole certificates', opts, (t) => {
  const cases = [];
  const zero = '0x' + '00'.repeat(32);
  const from = [['fixture', fixture.certificate], ...CORPUS.filter((_, i) => i % 7 === 0)];
  for (const [name, cert] of from) {
    const add = (what, f, want, inputs) => cases.push(caseOf(`${name}: ${what}`, edited(cert, f), want, inputs));
    const same = () => {};
    add('wrong trusted hash', same, 'BLOCK_HASH', trusted(cert, { block_hash: zero }));
    add('wrong registry', same, 'REGISTRY', trusted(cert, { registry: VAULT }));
    add('wrong chain id', same, 'CHAIN', trusted(cert, { chain_id: '8453' }));
    add('right chain id', same, 'PROVEN', trusted(cert, { chain_id: '31337' }));
    add('registry renamed', (c) => (c.registry = VERIFIER), undefined, { block_hash: cert.block.hash });
    add('other bond id', (c) => (c.bondId = '7'), 'SLOT');
    add('header number', (c) => (c.block.number = '99'), 'HEADER');
    add('header time', (c) => (c.block.timestamp = '99'), 'HEADER');
    add('block hash replaced', (c) => (c.block.hash = zero), 'BLOCK_HASH', { registry: cert.registry });
    add('header byte', (c) => (c.block.headerRlp = flip(c.block.headerRlp, random(cases.length))), 'BLOCK_HASH');
    add('code hash', (c) => (c.registryProof.codeHash = zero), 'ACCOUNT');
    add('storage hash', (c) => (c.registryProof.storageHash = zero), 'ACCOUNT');
    add('verifier code hash', (c) => (c.verifierProof.codeHash = zero), 'ACCOUNT');
    add('verifier address', (c) => (c.verifierProof.address = VAULT), 'ACCOUNT');
    add('vault is the verifier', (c) => (c.vaultProof = c.verifierProof), 'ACCOUNT');
    add('no storage entries', (c) => (c.registryProof.storageProof = []), 'SLOT');
    add('last entry removed', (c) => c.registryProof.storageProof.pop(), 'SLOT');
    add('extra entry', (c) => c.registryProof.storageProof.push(c.registryProof.storageProof.at(-1)), cert.registryProof.storageProof.length === 77 ? 'SCHEMA' : 'SLOT');
    add('entries swapped', (c) => c.registryProof.storageProof.splice(3, 2, c.registryProof.storageProof[4], c.registryProof.storageProof[3]), 'SLOT');
    for (const i of [0, 1, 11, 12]) {
      add(`value ${i}`, (c) => (c.registryProof.storageProof[i].value = flip(c.registryProof.storageProof[i].value, random(i))), 'SLOT');
      add(`proof ${i} without its last node`, (c) => c.registryProof.storageProof[i].proof.pop(), 'MPT_MISSING');
      add(`proof ${i} with a node more`, (c) => c.registryProof.storageProof[i].proof.push('0x80'), 'MPT_EXTRA');
      add(`proof ${i} empty`, (c) => (c.registryProof.storageProof[i].proof = []), 'MPT_MISSING');
    }
    add('account proof empty', (c) => (c.registryProof.accountProof = []), 'MPT_MISSING');
  }
  compare(t, cases);
});

test('schema: every member removed, replaced and joined by a stranger', opts, (t) => {
  const base = assemble(makeChain({ timestamp: T }));
  const cases = [];
  const add = (name, f, want) => cases.push(caseOf(name, edited(base, f), want, trusted(base)));
  const visit = (value, path) => {
    if (value === null || typeof value !== 'object') return;
    if (!Array.isArray(value)) {
      const at = (c) => path.reduce((o, k) => o[k], c);
      const name = path.join('.') || 'top';
      add(`stranger in ${name}`, (c) => (at(c).zzz = 'x'), 'SCHEMA');
      add(`__proto__ in ${name}`, (c) => Object.defineProperty(at(c), '__proto__', { value: 'x', enumerable: true }), 'SCHEMA');
      for (const [k, v] of Object.entries(value)) {
        add(`${name}.${k} removed`, (c) => delete at(c)[k], k === 'vaultProof' ? 'PROVEN' : 'SCHEMA');
        const others = ['', '0x', '0x0', '0X00', '1', '01', '-1', '0x' + 'AB'.repeat(32), '0x' + 'ab'.repeat(20), '0x' + 'ab'.repeat(21), '0x' + 'ab'.repeat(32), '0x' + 'ab'.repeat(33), '9'.repeat(78), '9'.repeat(79), String(1n << 64n), [], {}, ['0x'], [[]], ['0xZZ'], [v]];
        for (const x of others) add(`${name}.${k} = ${JSON.stringify(x).slice(0, 40)}`, (c) => (at(c)[k] = structuredClone(x)));
      }
    }
    const seen = Array.isArray(value) ? value.slice(0, 1).map((v) => [0, v]) : Object.entries(value);
    for (const [k, v] of seen) visit(v, [...path, k]);
  };
  visit(base, []);
  const nodes = (n) => Array(n).fill('0x');
  add('66 nodes', (c) => (c.registryProof.accountProof = nodes(66)), 'SCHEMA');
  add('65 nodes', (c) => (c.registryProof.accountProof = nodes(65)), 'MPT_HASH');
  add('node of 1025 bytes', (c) => (c.registryProof.accountProof[0] = '0x' + '00'.repeat(1025)), 'SCHEMA');
  add('78 storage entries', (c) => (c.registryProof.storageProof = Array(78).fill(c.registryProof.storageProof[0])), 'SCHEMA');
  compare(t, cases);
});

/* ------------------------------------------------------------------ the text of the file */

test('the text: truncation, duplicates, escapes, white space, numbers, nesting, size, encoding', opts, (t) => {
  const c = assemble(makeChain({ timestamp: T }), 1n, { vault: false });
  const good = text(c).toString();
  const inputs = trusted(c);
  const cases = [];
  const add = (name, raw, want, extra = {}) => cases.push({ name, raw: Buffer.isBuffer(raw) ? raw : Buffer.from(raw), inputs, want, ...extra });
  add('unchanged', good, 'PROVEN');
  add('pretty-printed', JSON.stringify(JSON.parse(good), null, 2) + '\n', 'PROVEN');
  add('tabs and carriage returns', good.replaceAll(',', '\t,\r\n '), 'PROVEN');
  for (const at of [0, 1, 100, 1000, good.length >> 1, good.length - 2, good.length - 1]) add(`cut at ${at}`, good.slice(0, at), 'INPUT');
  add('two values', good + good, 'INPUT');
  add('garbage behind', good + 'x', 'INPUT');
  add('byte order mark', '\ufeff' + good, 'INPUT');
  add('vertical tab', good + '\v', 'INPUT');
  add('no-break space', good + '\u00a0', 'INPUT');
  add('trailing comma', good.slice(0, -1) + ',}', 'INPUT');
  add('NUL', good + '\0', 'INPUT');
  add('duplicate at the top, same value', good.replace('"bondId":"1"', '"bondId":"1","bondId":"1"'), 'CANONICAL');
  add('duplicate at the top, first wins', good.replace('"bondId":"1"', '"bondId":"1","bondId":"9"'), 'CANONICAL');
  add('duplicate at the top, last wins', good.replace('"bondId":"1"', '"bondId":"9","bondId":"1"'), 'CANONICAL');
  add('duplicate inside', good.replace('"value":', '"value":"0x","value":'), 'CANONICAL');
  add('duplicate through an escape', good.replace('"bondId":"1"', '"bondId":"1","bond\\u0049d":"1"'), 'CANONICAL');
  add('escape', good.replace('"bondId":"1"', '"bondId":"\\u0031"'), 'CANONICAL');
  add('escaped slash', good.replace('certificate/v1', 'certificate\\/v1'), 'CANONICAL');
  add('unsorted', '{"registry":"' + c.registry + '",' + good.slice(1).replace(`"registry":"${c.registry}",`, ''), 'CANONICAL');
  add('extra member', good.slice(0, -1) + ',"zzz":"x"}', 'SCHEMA');
  add('upper-case hex', good.replace(c.registry, c.registry.toUpperCase().replace('0X', '0x')), 'SCHEMA');
  add('space inside a string', good.replace('"bondId":"1"', '"bondId":"1 "'), 'CANONICAL');
  add('raw tab inside a string', good.replace('"bondId":"1"', '"bondId":"1\t"'), 'INPUT');
  for (const v of ['1', '1.0', '1e3', '-0', '1e999', '9'.repeat(6000), 'null', 'true', '" "', '"\u00e9"', '"\\ud800"', '"\\"', '01', '+1', '.5', 'NaN', 'Infinity', '-Infinity', 'nul', "'1'", '"\u007f"']) {
    const refused = ['"\\"', '01', '+1', '.5', 'NaN', 'Infinity', '-Infinity', 'nul', "'1'"].includes(v);
    add(`bondId ${v.slice(0, 12)}`, good.replace('"bondId":"1"', `"bondId":${v}`), refused ? 'INPUT' : 'CANONICAL');
  }
  for (const v of ['', ' ', 'null', '1', 'true', '"x"', '[]', '{}', '[1]', '""']) add(`only ${v}`, v);
  add('depth 8', '['.repeat(8) + '"x"' + ']'.repeat(8), 'SCHEMA');
  add('depth 9', '['.repeat(9) + '"x"' + ']'.repeat(9), 'CANONICAL');
  add('empty array at depth 9', '['.repeat(10) + ']'.repeat(10), 'CANONICAL');
  add('a million brackets', '['.repeat(1e6) + ']'.repeat(1e6), 'CANONICAL');
  add('a million open brackets', '['.repeat(1e6), undefined, { anyCode: true }); // the parsers give up at different points
  add('nested objects', '{"a":'.repeat(2e5) + '"x"' + '}'.repeat(2e5), 'CANONICAL');
  add('at the size limit', good + ' '.repeat(reference.MAX_CERTIFICATE_CHARS - good.length), 'PROVEN');
  add('one over the size limit', good + ' '.repeat(reference.MAX_CERTIFICATE_CHARS - good.length + 1), 'SIZE');
  for (const bytes of [[0xff], [0xc3], [0xed, 0xa0, 0x80], [0xc0, 0xb1], [0xf5, 0x80, 0x80, 0x80]]) {
    const b = Buffer.from(good.replace('"bondId":"1"', '"bondId":"#"'), 'latin1');
    const at = b.indexOf('"#"') + 1;
    add('invalid UTF-8 in a string', Buffer.concat([b.subarray(0, at), Buffer.from(bytes), b.subarray(at + 1)]), undefined, { anyCode: true });
  }
  add('UTF-16', Buffer.from(good, 'utf16le'), undefined, { anyCode: true });
  const seen = compare(t, cases);
  assert.equal(seen.PROVEN, 4);
});

/* ------------------------------------------------------------------ hostile contents behind correct hashes */

const reheader = (c, items) => {
  const rlp = items instanceof Uint8Array ? items : encodeRlp(items);
  c.block.headerRlp = bytesToHex(rlp);
  c.block.hash = keccak256Hex(rlp);
  return c;
};

test('headers with a correct hash and a wrong form', opts, (t) => {
  const base = assemble(makeChain({ timestamp: T }));
  const items = decodeRlp(hexToBytes(base.block.headerRlp));
  const cases = [];
  const add = (name, hdr, want) => cases.push(caseOf(name, reheader(structuredClone(base), hdr), want));
  add('unchanged', items, 'PROVEN');
  for (let n = 0; n <= 70; n++) if (n !== 21) add(`${n} items`, Array.from({ length: n }, (_, i) => items[i] ?? new Uint8Array(0)), [15, 16, 17, 20].includes(n) ? 'PROVEN' : n > 63 ? 'RLP_ITEMS' : 'HEADER');
  items.forEach((item, i) => {
    const put = (x) => items.map((y, j) => (j === i ? x : y));
    add(`field ${i} is a list`, put([]), 'RLP_DEPTH');
    add(`field ${i} empty`, put(new Uint8Array(0)));
    add(`field ${i} one byte longer`, put(concatBytes(item, Uint8Array.of(1))));
    add(`field ${i} with a zero in front`, put(concatBytes(Uint8Array.of(0), item)));
    add(`field ${i} one byte shorter`, put(item.slice(1)));
    for (const n of [8, 9, 32, 33]) add(`field ${i} of ${n} bytes`, put(new Uint8Array(n).fill(7)));
  });
  const enc = encodeRlp(items);
  add('trailing byte', concatBytes(enc, Uint8Array.of(0)), 'RLP_TRAILING');
  add('truncated', enc.slice(0, -1), 'RLP_TRUNCATED');
  add('empty', new Uint8Array(0), 'RLP_TRUNCATED');
  add('a byte string', encodeRlp(new Uint8Array(60)), 'HEADER');
  add('length with a leading zero', concatBytes(Uint8Array.of(0xfa, 0), enc.slice(1)), 'RLP_NONCANONICAL');
  add('16384 bytes', concatBytes(Uint8Array.of(0xf9, 0x3f, 0xfd), new Uint8Array(16381)), 'RLP_ITEMS');
  compare(t, cases);
});

/** Leaf node holding `value` for the whole 32-byte key. */
const leaf = (key, value) => encodeRlp([hexPrefix([...key].flatMap((x) => [x >> 4, x & 15]), true), value]);
const nib = (b) => [...b].flatMap((x) => [x >> 4, x & 15]);
const HASH0 = keccak256(bigintToBytes(0n, 32)); // trie key of slot 0, the first storage proof that is checked
const KEY0 = nib(HASH0);
const base = ready ? assemble(makeChain({ timestamp: T })) : null;

/** Certificate whose first storage proof is `proof` under the hash of its first node, with everything above it consistent. */
function withStorage(proof, value = 5n, root = proof.length ? keccak256(proof[0]) : new Uint8Array(32)) {
  const c = structuredClone(base);
  c.registryProof.storageHash = bytesToHex(root);
  c.registryProof.storageProof[0] = { ...c.registryProof.storageProof[0], value: word(value), proof: proof.map(bytesToHex) };
  return withAccount(encodeRlp([uintToRlpBytes(1n), uintToRlpBytes(5n), root, hexToBytes(c.registryProof.codeHash)]), c);
}
/** Certificate whose registry account record is `record`, whatever that is. */
function withAccount(record, c = structuredClone(base)) {
  const node = leaf(keccak256(hexToBytes(c.registry)), record);
  c.registryProof.accountProof = [bytesToHex(node)];
  const items = decodeRlp(hexToBytes(c.block.headerRlp));
  items[3] = keccak256(node);
  return reheader(c, items);
}

const list = (...parts) => {
  const body = concatBytes(...parts);
  if (body.length < 56) return concatBytes(Uint8Array.of(0xc0 + body.length), body);
  return body.length < 256 ? concatBytes(Uint8Array.of(0xf8, body.length), body) : concatBytes(Uint8Array.of(0xf9, body.length >> 8, body.length & 255), body);
};
const nested = (n) => (n === 1 ? Uint8Array.of(0xc0) : list(nested(n - 1)));
const none = new Uint8Array(0);
const branch = (kids = {}, value = none) => [...Array.from({ length: 16 }, (_, i) => kids[i] ?? none), value];

test('trie nodes and stored values behind correct hashes, with the answer the specification asks for', opts, (t) => {
  // After a first proof that is fine the next entry fails with MPT_HASH, because it belongs to another trie. So every such case has
  // a twin that declares another value: SLOT there shows that slot 0 really was resolved to the first one.
  const PASSED = 'MPT_HASH';
  const cases = [];
  const add = (name, proof, want, value = 5n) => {
    cases.push(caseOf(name, withStorage(proof, value), want));
    if (want === PASSED) cases.push(caseOf(`${name}, other value declared`, withStorage(proof, value ^ 1n), 'SLOT'));
  };
  const five = Uint8Array.of(5);
  add('leaf', [leaf(HASH0, five)], PASSED);
  add('leaf holding the RLP integer zero', [leaf(HASH0, Uint8Array.of(0x80))], PASSED, 0n);
  add('leaf holding the byte 00', [leaf(HASH0, Uint8Array.of(0))], 'RLP_INTEGER', 0n);
  add('stored value 8105', [leaf(HASH0, Uint8Array.of(0x81, 5))], 'RLP_NONCANONICAL');
  add('stored value with a leading zero', [leaf(HASH0, Uint8Array.of(0x82, 0, 5))], 'RLP_INTEGER');
  add('stored value of 33 bytes', [leaf(HASH0, concatBytes(Uint8Array.of(0xa1), new Uint8Array(33).fill(1)))], 'RLP_INTEGER');
  add('stored value with trailing bytes', [leaf(HASH0, Uint8Array.of(5, 5))], 'RLP_TRAILING');
  add('stored value is a list', [leaf(HASH0, Uint8Array.of(0xc0))], 'RLP_INTEGER');
  add('stored value nested 16 deep', [leaf(HASH0, nested(16))], 'RLP_INTEGER');
  add('stored value nested 17 deep', [leaf(HASH0, nested(17))], 'RLP_DEPTH');
  add('stored value in long form without need', [leaf(HASH0, concatBytes(Uint8Array.of(0xb8, 5), new Uint8Array(5).fill(1)))], 'RLP_NONCANONICAL');
  add('length field of 5 bytes', [leaf(HASH0, Uint8Array.of(0xbc, 1, 0, 0, 0, 0))], 'RLP_SIZE');
  add('length field cut off', [leaf(HASH0, Uint8Array.of(0xb9, 1))], 'RLP_TRUNCATED');
  add('leaf without a value', [leaf(HASH0, none)], 'MPT_NODE');
  add('leaf value is a list', [leaf(HASH0, [five])], 'MPT_NODE');
  add('leaf for another key', [leaf(keccak256(five), five)], PASSED, 0n);
  add('leaf with a path that is too short', [encodeRlp([hexPrefix(KEY0.slice(0, 62), true), five])], PASSED, 0n);
  add('leaf with a path that is too long', [encodeRlp([hexPrefix([...KEY0, 1, 1], true), five])], PASSED, 0n);
  add('flag 4', [encodeRlp([concatBytes(Uint8Array.of(0x40), HASH0), five])], 'MPT_NODE');
  add('non-zero padding', [encodeRlp([concatBytes(Uint8Array.of(0x21), HASH0), five])], 'MPT_NODE');
  add('empty path item', [encodeRlp([none, five])], 'MPT_NODE');
  add('path item is a list', [encodeRlp([[], five])], 'MPT_NODE');
  add('three items', [encodeRlp([none, five, five])], 'MPT_NODE');
  add('empty list', [Uint8Array.of(0xc0)], 'MPT_NODE');
  add('a byte string as a node', [Uint8Array.of(5)], 'MPT_NODE');
  add('empty node', [none], 'RLP_TRUNCATED');
  add('node of 1024 bytes', [concatBytes(Uint8Array.of(0xb9, 3, 253), new Uint8Array(1021))], 'MPT_NODE');
  cases.push(caseOf('empty trie, no nodes, zero', withStorage([], 0n, keccak256(Uint8Array.of(0x80))), 'MPT_HASH'));
  cases.push(caseOf('empty trie, something declared', withStorage([], 5n, keccak256(Uint8Array.of(0x80))), 'SLOT'));
  cases.push(caseOf('empty trie, wrong node', withStorage([five], 0n, keccak256(Uint8Array.of(0x80))), 'MPT_HASH'));
  cases.push(caseOf('empty trie, two nodes', withStorage([Uint8Array.of(0x80), Uint8Array.of(0x80)], 0n), 'MPT_EXTRA'));
  add('empty trie, its one node', [Uint8Array.of(0x80)], PASSED, 0n);

  // branches and extensions
  const rest = leafRest(1);
  add('branch and leaf', [encodeRlp(branch({ [KEY0[0]]: keccak256(rest) })), rest], PASSED);
  add('branch without the child', [encodeRlp(branch({ [KEY0[0] ^ 1]: keccak256(rest) }))], PASSED, 0n);
  add('branch with a bad child elsewhere', [encodeRlp(branch({ [KEY0[0]]: keccak256(rest), [KEY0[0] ^ 1]: Uint8Array.of(1, 2) })), rest], 'MPT_NODE');
  add('branch with an embedded child that is too long elsewhere', [encodeRlp(branch({ [KEY0[0]]: keccak256(rest), [KEY0[0] ^ 1]: [new Uint8Array(40)] })), rest], 'MPT_NODE');
  // a list around 29 or 30 bytes takes 31 or 32 bytes: the longest child that may be embedded, and the shortest that may not
  add('branch with an embedded child of 31 bytes elsewhere', [encodeRlp(branch({ [KEY0[0]]: keccak256(rest), [KEY0[0] ^ 1]: [new Uint8Array(29)] })), rest], PASSED);
  add('branch with an embedded child of 32 bytes elsewhere', [encodeRlp(branch({ [KEY0[0]]: keccak256(rest), [KEY0[0] ^ 1]: [new Uint8Array(30)] })), rest], 'MPT_NODE');
  add('branch value is a list', [encodeRlp(branch({ [KEY0[0]]: keccak256(rest) }, [])), rest], 'MPT_NODE');
  add('branch value on the way is ignored', [encodeRlp(branch({ [KEY0[0]]: keccak256(rest) }, five)), rest], PASSED);
  add('branch of 16 items', [encodeRlp(branch().slice(1))], 'MPT_NODE');
  const deep = (tail) => encodeRlp([hexPrefix(KEY0.slice(0, 64 - tail), false), embedded(tail)]);
  add('extension to an embedded branch and leaf', [deep(4)], PASSED);
  add('extension, wrong path', [encodeRlp([hexPrefix([KEY0[0] ^ 1], false), keccak256(rest)])], PASSED, 0n);
  add('extension without a path', [encodeRlp([hexPrefix([], false), keccak256(rest)])], 'MPT_NODE');
  add('extension without a child', [encodeRlp([hexPrefix([KEY0[0]], false), none])], 'MPT_NODE');
  add('extension without a child, off the path', [encodeRlp([hexPrefix([KEY0[0] ^ 1], false), none])], 'MPT_NODE');
  add('extension with a child of 31 bytes', [encodeRlp([hexPrefix([KEY0[0]], false), new Uint8Array(31)])], 'MPT_NODE');
  add('extension after extension', [encodeRlp([hexPrefix([KEY0[0]], false), [hexPrefix([KEY0[1]], false), [hexPrefix([KEY0[2] ^ 1], true), five]]])], PASSED, 0n);
  add('embedded node repeated in the list', [deep(4), encodeRlp(embedded(4))], 'MPT_EXTRA');
  add('value of a branch at the end of the key', [encodeRlp([hexPrefix(KEY0, false), branch({}, five)])], PASSED);
  add('no value of a branch at the end of the key', [encodeRlp([hexPrefix(KEY0, false), branch()])], PASSED, 0n);
  add('extension longer than the key', [encodeRlp([hexPrefix([...KEY0, 1], false), branch({}, five)])], PASSED, 0n);
  add('malformed embedded child on the path', [encodeRlp([hexPrefix(KEY0.slice(0, 3), false), branch({ [KEY0[3]]: [five] })])], 'MPT_NODE');
  add('malformed embedded child off the path', [encodeRlp([hexPrefix(KEY0.slice(0, 3), false), branch({ [KEY0[3] ^ 1]: [five] })])], PASSED, 0n);
  // one node per nibble: the longest proof there is
  const chainOf = (tail) => {
    const out = [encodeRlp(branch({}, five))];
    for (let i = 63; i >= 0; i--) out.unshift(encodeRlp(branch({ [KEY0[i]]: out[0].length < 32 ? decodeRlp(out.shift()) : keccak256(out[0]) })));
    return tail ? [...out, tail] : out;
  };
  add('one branch per nibble', chainOf(), PASSED);

  // the account record
  const good = [uintToRlpBytes(1n), uintToRlpBytes(5n), hexToBytes(base.registryProof.storageHash), hexToBytes(base.registryProof.codeHash)];
  const account = (name, record, want) => cases.push(caseOf('account ' + name, withAccount(record instanceof Uint8Array ? record : encodeRlp(record)), want));
  account('as it was', good, 'MPT_HASH'); // the verifier proof no longer fits the state root
  account('of 3 items', good.slice(0, 3), 'MPT_VALUE');
  account('of 5 items', [...good, none], 'MPT_VALUE');
  account('is a byte string', none, 'MPT_NODE');
  account('is one byte', five, 'MPT_VALUE');
  account('nested 16 deep', nested(16), 'MPT_VALUE');
  account('nested 17 deep', nested(17), 'RLP_DEPTH');
  account('nonce 00', [Uint8Array.of(0), ...good.slice(1)], 'RLP_INTEGER');
  account('nonce of 9 bytes', [new Uint8Array(9).fill(1), ...good.slice(1)], 'RLP_INTEGER');
  account('nonce is a list', [[], ...good.slice(1)], 'RLP_INTEGER');
  account('balance of 33 bytes', [good[0], new Uint8Array(33).fill(1), ...good.slice(2)], 'RLP_INTEGER');
  account('storage root of 31 bytes', [good[0], good[1], good[2].slice(1), good[3]], 'MPT_VALUE');
  account('code hash is a list', [good[0], good[1], good[2], []], 'MPT_VALUE');
  account('with a trailing byte', concatBytes(encodeRlp(good), five), 'RLP_TRAILING');
  cases.push(caseOf('registry account absent', edited(base, (c) => {
    const { accountProof } = makeChain({ timestamp: T }).getProof('0x' + 'fe'.repeat(20));
    c.registry = '0x' + 'fe'.repeat(20);
    c.registryProof.accountProof = accountProof;
  }), 'ACCOUNT'));
  compare(t, cases);
});

/** The rest of the leaf for slot 0 below `depth` nibbles, as an encoded node. */
function leafRest(depth) {
  return encodeRlp([hexPrefix(KEY0.slice(depth), true), Uint8Array.of(5)]);
}
/** Branch with an embedded leaf for the last `tail` nibbles of the key of slot 0. */
function embedded(tail) {
  return branch({ [KEY0[64 - tail]]: [hexPrefix(KEY0.slice(65 - tail), true), Uint8Array.of(5)] });
}

test('fuzz: 1000 generated proofs, each with two declared values, behind correct hashes', opts, (t) => {
  const rnd = random(20261224);
  const pick = (a) => a[rnd(a.length)];
  const bytes = (n) => Uint8Array.from({ length: n }, () => (rnd(4) ? rnd(256) : 0));
  /** Encoded RLP item, most of the time canonical. */
  const encoded = (x) => {
    const e = encodeRlp(x);
    const r = rnd(40);
    if (r === 0) return concatBytes(Uint8Array.of(0x81), e);
    if (r === 1) return concatBytes(e, bytes(1));
    if (r === 2) return e.slice(0, -1);
    if (r === 3 && e[0] >= 0x80 && e.length < 57) return concatBytes(Uint8Array.of(e[0] >= 0xc0 ? 0xf8 : 0xb8, e.length - 1), e.slice(1));
    return e;
  };
  /** Node for the rest of the key from `at` on. Children that need a hash go to `out`. */
  const node = (at, out) => {
    const key = KEY0.slice(at);
    const left = 6 - rnd(3) - out.length;
    const kind = key.length === 0 ? 1 : left <= 0 ? 0 : rnd(4);
    const value = pick([Uint8Array.of(5), Uint8Array.of(0x80), none, bytes(1 + rnd(3)), Uint8Array.of(0x81, 0x85), [], bytes(34)]);
    if (kind === 0) return [flagged(rnd(8) ? key : key.map((x) => (rnd(20) ? x : x ^ 1)), true), rnd(3) ? Uint8Array.of(5) : value];
    const child = (n) => {
      const enc = encodeRlp(n);
      if (enc.length < 32 ? rnd(10) !== 0 : rnd(25) === 0) return n;
      out.push(rnd(50) ? enc : bytes(5));
      return keccak256(enc);
    };
    if (kind === 1) {
      const kids = {};
      for (let i = rnd(3); i > 0; i--) kids[rnd(16)] = pick([bytes(32), none, [], [bytes(3), bytes(3)], bytes(rnd(34)), [bytes(rnd(40))]]);
      if (key.length && rnd(8)) kids[key[0]] = child(node(at + 1, out));
      return rnd(30) ? branch(kids, rnd(4) ? none : value) : branch(kids, value).slice(rnd(4));
    }
    const step = kind === 2 ? Math.min(key.length, 1 + rnd(4)) : Math.max(key.length - rnd(5), 0);
    return [flagged(rnd(12) ? key.slice(0, step) : bytes(step).map((x) => x & 15), false), child(node(at + step, out))];
  };
  const flagged = (path, isLeaf) => {
    const p = hexPrefix([...path], isLeaf);
    if (rnd(40) === 0) p[0] ^= 1 << rnd(8);
    return p;
  };
  const cases = [];
  while (cases.length < 2000) {
    const below = [];
    const top = encoded(node(0, below));
    const proof = [top, ...below.reverse()];
    if (rnd(30) === 0) proof.push(bytes(4));
    if (rnd(30) === 0) proof.pop();
    if (proof.some((n) => n.length > 1024) || proof.length > 65) continue;
    // two values: whenever the walk resolves to a word, one of the two must end in SLOT
    for (const value of [0n, 5n]) cases.push(caseOf(`fuzz ${cases.length}, value ${value}: ${proof.map(bytesToHex).join(' ')}`, withStorage(proof, value, keccak256(top))));
  }
  const seen = compare(t, cases);
  // the generator has to reach both answers and every rule, or this test shows little
  for (const code of ['MPT_HASH', 'SLOT', 'MPT_NODE', 'MPT_MISSING', 'MPT_EXTRA', 'RLP_NONCANONICAL', 'RLP_INTEGER', 'RLP_TRUNCATED', 'RLP_TRAILING']) assert.ok(seen[code] >= 5, code + ' ' + seen[code]);
});

/* ------------------------------------------------------------------ bonds the registry never writes */

test('bonds with impossible words, honestly proven', opts, (t) => {
  const cases = [];
  /** `change(words)` edits the [slot, word] pairs of bond 1 before the chain is built. */
  const add = (name, over, want, { change = () => {}, id = 1n, claimLength, bondCount } = {}) => {
    const bond = makeBond(over);
    const words = bondStorage(1n, bond).map((x) => [...x]);
    change(words);
    const chain = makeChain({ bonds: { 1: bond }, timestamp: T, storage: words, bondCount });
    cases.push(caseOf(name, assemble(chain, id, { claimLength }), want));
  };
  add('unchanged', {}, 'PROVEN');
  for (const state of [0n, 5n, 255n]) add(`state ${state}`, { state }, 'BOND');
  add('claimant of zeros', { claimant: '0x' + '00'.repeat(20) }, 'PROVEN');
  add('top byte of word 0', {}, 'BOND', { change: (w) => (w[0][1] |= 1n << 248n) });
  add('highest bit of word 0', {}, 'BOND', { change: (w) => (w[0][1] |= 1n << 255n) });
  add('bit 160 of word 2', {}, 'BOND', { change: (w) => (w[2][1] |= 1n << 160n) });
  add('bit 255 of word 3', {}, 'BOND', { change: (w) => (w[3][1] |= 1n << 255n) });
  add('checkpoint at the block', { scdCheckpoint: T }, 'PROVEN');
  add('checkpoint after the block', { scdCheckpoint: T + 1n }, 'BOND');
  add('checkpoint after the block, closed', { state: 3n, scdCheckpoint: T + 1n }, 'PROVEN');
  const max = (1n << 256n) - 1n;
  add('survival is the largest word', { scdAccum: max, scdCheckpoint: T }, 'PROVEN');
  add('survival one over', { scdAccum: max, scdCheckpoint: T - 1n, principalAssets: 1n }, 'BOND');
  add('every field at its largest', {
    state: 4n, createdAt: 2n ** 40n - 1n, unbondReadyAt: 2n ** 40n - 1n, unbondingPeriod: 2n ** 40n - 1n, holdUntil: 2n ** 40n - 1n, challengeDeadline: 2n ** 40n - 1n, scdCheckpoint: 2n ** 40n - 1n,
    closedAt: 2n ** 40n - 1n, lastSkimAt: 2n ** 40n - 1n, trancheBps: 65535n, commitDepositWei: 2n ** 96n - 1n, shares: max, principalAssets: max, baselineAssets: max, scdAccum: max,
  }, 'PROVEN');
  for (const [name, over] of [['inclusive', { challengeDeadline: T, holdUntil: T, unbondReadyAt: T }], ['one second later', { challengeDeadline: T - 1n, holdUntil: T - 1n, unbondReadyAt: T - 1n }], ['held', { holdUntil: T, unbondReadyAt: T - 1n }], ['not ready', { holdUntil: T - 1n, unbondReadyAt: T }]]) {
    for (const state of [1n, 2n, 3n, 4n]) add(`boundaries ${name}, state ${state}`, { ...over, state }, 'PROVEN');
  }
  // claimParams
  const at = 11;
  const head = (x) => ({ change: (w) => (w[at][1] = x) });
  add('dirty byte behind short claimParams', { claimParams: '0xaabb' }, 'BOND', head((0xaabbn << 240n) | 0x0100n | 4n));
  add('length 32 in the short form', { claimParams: '0x' }, 'BOND', head(64n));
  add('length 127 in the short form', { claimParams: '0x' }, 'BOND', head(254n));
  add('length 31 in the long form', { claimParams: '0x' }, 'BOND', head(63n));
  add('length 0 in the long form', { claimParams: '0x' }, 'BOND', head(1n));
  add('length 2049', { claimParams: '0x' }, 'BOND', head(2049n * 2n + 1n));
  add('length of all bits', { claimParams: '0x' }, 'BOND', head(max));
  add('length 2^255 with a small low part', { claimParams: '0x' }, 'BOND', head((1n << 255n) | 65n));
  add('dirty byte behind long claimParams', { claimParams: '0x' + '22'.repeat(33) }, 'BOND', { change: (w) => (w.at(-1)[1] |= 1n) });
  add('data slots missing', { claimParams: '0x' + '22'.repeat(33) }, 'SLOT', { claimLength: 31 });
  add('one data slot missing', { claimParams: '0x' + '22'.repeat(33) }, 'SLOT', { claimLength: 32 });
  add('one data slot too many', { claimParams: '0x' + '22'.repeat(33) }, 'SLOT', { claimLength: 65 });
  add('data slots for the short form', { claimParams: '0x22' }, 'SLOT', { claimLength: 32 });
  for (const n of [0, 1, 30, 31, 32, 33, 63, 64, 65, 2047, 2048]) add(`${n} bytes`, { claimParams: '0x' + '5a'.repeat(n) }, 'PROVEN');
  // ids
  add('bond 0', {}, 'BOND', { id: 0n, claimLength: 0 });
  add('bond above the count', {}, 'BOND', { bondCount: 0n });
  add('bond that was never made', {}, 'BOND', { id: 2n, claimLength: 0, bondCount: 5n });
  add('largest id', {}, 'BOND', { id: max, claimLength: 0 });
  compare(t, cases);
});

/* ------------------------------------------------------------------ command line */

test('command line: answers, exit codes, usage errors that repeat nothing', opts, () => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-py-'));
  try {
    const file = join(dir, 'cert.json');
    writeFileSync(file, text(fixture.certificate));
    const cli = (args, input) => spawnSync('python3', ['-I', '-B', SCRIPT, ...args], { encoding: 'utf8', input, timeout: 60_000 });
    const both = ['--registry', fixture.registry, '--block-hash', fixture.blockHash];

    const ok = cli(['verify', file, ...both, '--chain', '31337', '--json']);
    assert.equal(ok.status, 0, ok.stderr);
    const v = JSON.parse(ok.stdout);
    assert.equal(ok.stdout.trim().split('\n').length, 1);
    assert.equal(v.status, 'PROVEN');
    assert.equal(v.verified, true);
    assert.equal(v.certificateId, fixture.certificateId);
    assert.equal(BigInt(v.proven.survivalCapitalSeconds), BigInt(fixture.survivalCapitalSeconds));
    assert.match(v.statements.currentState, /^NOT CHECKED/);
    assert.match(v.statements.claimTruth, /^NEVER PROVEN/);
    // no number reaches a JSON reader that might round it
    assert.ok(leaves(v).every(([, x]) => typeof x !== 'number'));

    // standard input, readable output, the four statements for every status
    for (const [args, status, code, contents] of [[both, 'PROVEN', 0, 'Proven contents:'], [both.slice(0, 2), 'UNANCHORED', 1, 'Claimed contents, NOT proven:'], [both.slice(2), 'UNKNOWN_REGISTRY', 1, 'Claimed contents, NOT proven:'], [[...both, '--chain', '1'], 'INVALID', 1, null]]) {
      const r = cli(['verify', '-', ...args], text(fixture.certificate));
      assert.equal(r.status, code, r.stderr);
      assert.ok(r.stdout.startsWith(status));
      for (const s of ['1. Authenticity of the file', '2. State at that block', '3. Current state              NOT CHECKED', '4. Truth of the claim         NEVER PROVEN']) assert.ok(r.stdout.includes(s), s);
      if (status === 'PROVEN') assert.equal(r.stdout.match(/ {2}PROVEN:/g).length, 2);
      if (contents) assert.ok(r.stdout.includes(contents));
      else assert.ok(!/contents:|principalAssets/.test(r.stdout), 'an invalid file shows no contents');
      if (status !== 'PROVEN') assert.ok(!/ {2}PROVEN:/.test(r.stdout));
    }

    // a mixed-case address has to pass its checksum
    const sum = toChecksumAddress(fixture.registry);
    assert.equal(cli(['verify', file, '--registry', sum, '--block-hash', fixture.blockHash]).status, 0);
    const i = sum.search(/[A-F]/);
    assert.equal(cli(['verify', file, '--registry', sum.slice(0, i) + sum[i].toLowerCase() + sum.slice(i + 1), '--block-hash', fixture.blockHash]).status, 2);
    assert.equal(cli(['verify', file, ...both, '--chain', '0x7a69']).status, 0);

    const secret = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
    const usage = [
      [], ['verify'], ['verify', file, file, ...both], ['check', file], ['verify', file, ...both, '--private-key', secret], ['verify', file, ...both, '--private-key=' + secret],
      ['verify', file, ...both, '--rpc', 'https://rpc.example.org/' + secret], ['verify', file, ...both, ...both], ['verify', file, '--json', '--json'], ['verify', file, '--registry'],
      ['verify', file, '--registry', '--json'], ['verify', file, '--registry', '0x' + secret], ['verify', file, '--block-hash', secret], ['verify', file, '--block', fixture.blockHash], ['verify', file, '--registry-codehash', secret],
      ...['0', '-1', '1.5', '0x', secret, String(1n << 64n), '', ' 1'].map((x) => ['verify', file, '--chain', x]),
      ['verify', join(dir, secret), '--chain', '0'], // malformed input wins over a file that is not there
    ];
    for (const args of usage) {
      const r = cli(args);
      assert.equal(r.status, 2, JSON.stringify(args));
      assert.ok(!(r.stdout + r.stderr).includes(secret));
      assert.ok(!/Traceback/.test(r.stderr));
    }
    // exit code 0 means PROVEN to a script, so a file or value called --help must not reach it. Help stands alone
    for (const args of [['--help'], ['-h'], ['verify', '--help'], ['verify', '-h']]) assert.equal(cli(args).status, 0);
    for (const args of [['verify', '--help', ...both], ['verify', '-h', ...both], ['verify', file, ...both, '--help'], ['verify', file, '--registry', '-h'], ['--help', '--json']]) {
      assert.equal(cli(args).status, 2, JSON.stringify(args));
    }
    // standard input that is closed is a file that cannot be read
    const closed = spawnSync('sh', ['-c', 'exec python3 -I -B "$@" <&-', 'sh', SCRIPT, 'verify', '-', ...both, '--json'], { encoding: 'utf8', timeout: 60_000 });
    assert.deepEqual([closed.status, closed.stderr], [1, 'Error: cannot read the certificate file\n']);
    assert.deepEqual(JSON.parse(closed.stdout), { ok: false, error: 'cannot read the certificate file' });

    const jsonError = cli(['verify', file, '--json', '--chain', secret]);
    assert.deepEqual([jsonError.status, JSON.parse(jsonError.stdout).ok], [2, false]);
    for (const path of [join(dir, secret), dir]) {
      const r = cli(['verify', path, ...both]);
      assert.equal(r.status, 1);
      assert.equal(r.stderr, 'Error: cannot read the certificate file\n');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('speed: the committed fixture in a fresh interpreter', opts, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'popper-py-'));
  try {
    const file = join(dir, 'cert.json');
    writeFileSync(file, text(fixture.certificate));
    const start = process.hrtime.bigint();
    const r = spawnSync('python3', ['-I', '-B', SCRIPT, 'verify', file, '--registry', fixture.registry, '--block-hash', fixture.blockHash], { timeout: 60_000 });
    const ms = Number((process.hrtime.bigint() - start) / 1_000_000n);
    assert.equal(r.status, 0);
    t.diagnostic(`${ms} ms`);
    assert.ok(ms < 20_000, `${ms} ms`); // typical is far below a second, the margin is for a busy machine
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
