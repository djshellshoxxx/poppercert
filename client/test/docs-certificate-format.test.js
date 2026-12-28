// docs-certificate-format.test.js - docs/reference/certificate-format.md says what the code does: statuses, failure codes, limits,
// members, layout and header tables against the source, and every value of the worked example recomputed from the fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  STATUS, CERTIFICATE_FORMAT, CertificateError, MAX_CERTIFICATE_CHARS, MAX_CLAIM_PARAMS,
  bondBaseSlot, buildCertificate, canonicalJson, certificateId, certificateSlots, decodeHeader, parseCertificate, verifyCertificate,
} from '../js/certificate.js';
import { REGISTRY_SLOTS, BOND_LAYOUT, BOND_STATES } from '../js/storage-layout.js';
import { EMPTY_CODE_HASH, EMPTY_TRIE_ROOT, MAX_NODE_BYTES, MAX_PROOF_NODES, verifyAccountProof, verifyMptProof, verifyStorageProof } from '../js/mpt.js';
import { RLP_LIMITS, decodeRlp, encodeRlp } from '../js/rlp.js';
import { keccak256, keccak256Hex } from '../js/keccak.js';
import { bigintToBytes, bytesToHex, concatBytes, hexToBytes } from '../js/bytes.js';
import { REGISTRY, VAULT, VERIFIER, makeBond, makeChain } from './helpers/fake-chain.js';

const DOC_URL = new URL('../../docs/reference/certificate-format.md', import.meta.url);
const doc = readFileSync(DOC_URL, 'utf8');
const source = (name) => readFileSync(new URL(`../js/${name}.js`, import.meta.url), 'utf8');
const fixture = JSON.parse(readFileSync(new URL('./fixtures/certificate-anvil.json', import.meta.url), 'utf8'));
const cert = fixture.certificate;
const be32 = (v) => bigintToBytes(BigInt(v), 32);
const word = (v) => bytesToHex(be32(v));

/* ------------------------------------------------------------------ reading the document */

/** Text under the heading that starts with `number`, up to the next heading of any level. */
function section(number) {
  const lines = doc.split('\n');
  const from = lines.findIndex((l) => new RegExp(`^#+ ${number.replaceAll('.', '\\.')}\\.? `).test(l));
  assert.ok(from >= 0, `section ${number} is missing`);
  let fenced = false;
  const end = lines.findIndex((l, i) => {
    if (l.startsWith('```')) fenced = !fenced;
    return i > from && !fenced && /^#+ /.test(l);
  });
  return lines.slice(from + 1, end < 0 ? undefined : end).join('\n');
}

/** Body rows (cells without code marks) of the table in `number` whose header row is `header`. */
function table(number, header) {
  const lines = section(number).split('\n');
  const from = lines.indexOf(header);
  assert.ok(from >= 0, `table "${header}" is missing in section ${number}`);
  const rows = [];
  for (let i = from + 2; lines[i]?.startsWith('|'); i++) rows.push(lines[i].slice(1, -1).split(' | ').map((c) => c.replaceAll('`', '').trim()));
  assert.ok(rows.length > 0);
  return rows;
}

const sorted = (list) => [...list].sort();
const names = (rows) => rows.map((r) => r[0]);

/* ------------------------------------------------------------------ style and links */

test('no em dash, no assurance words, the notes a reader must see are there', () => {
  assert.ok(!/[\u2013\u2014]/.test(doc));
  assert.ok(!/\baudited\b|risk-free|production-ready|battle-tested|trustless/i.test(doc));
  assert.match(doc, /Nothing here has had an audit/);
  assert.match(doc, /are in no audit wave, so\s+using them for real decisions needs an owner decision/);
  assert.match(section('9'), /not falsified so far/);
  assert.match(section('9'), /not an\s+assurance/);
  for (const what of ['The chain id', 'canonical deployment', 'frozen build', 'Finality', 'Anything after that block', 'That the claim is true']) assert.ok(section('9').includes(what), what);
  for (const [, body] of doc.matchAll(/```sh\n([\s\S]*?)```/g)) assert.ok(!/private-key|mnemonic|cast (send|wallet|publish|mktx)/.test(body));
});

test('the other verifiers it names exist, and the report codes it mentions are the report ones', () => {
  const report = source('cert-report');
  for (const code of ['FORMAT', 'UNSUPPORTED_VERSION']) assert.ok(section('12').includes(`\`${code}\``) && report.includes(`'${code}'`), code);
  for (const code of ['FORMAT', 'UNSUPPORTED_VERSION']) assert.ok(!sourceCodes().has(code), `${code} is a code of the format now`);
  const py = readFileSync(new URL('../../tools/py/popper_cert_verify.py', import.meta.url), 'utf8');
  assert.ok(!/^\s*(from|import)\s+(subprocess|socket|urllib|http)\b/m.test(py), 'the Python verifier gained a process or network import');
  assert.match(readFileSync(new URL('../js/routes.js', import.meta.url), 'utf8'), /'certificate'/);
});

test('relative links resolve, section references exist', () => {
  const links = [...doc.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]);
  assert.ok(links.length >= 6);
  for (const link of links) {
    assert.ok(!/^[a-z]+:/i.test(link), `not relative: ${link}`);
    assert.ok(existsSync(new URL(link.split('#')[0], DOC_URL)), link);
  }
  for (const [, n] of doc.matchAll(/\bsections?\s+(\d+(?:\.\d+)?)/gi)) section(n);
});

/* ------------------------------------------------------------------ statuses and codes */

/** Every failure code the reference code can produce, read from its source. */
function sourceCodes() {
  const own = [...source('certificate').matchAll(/\bfail\(\s*'([A-Z_]+)'/g)].map((m) => m[1]);
  const typed = (name, cls, prefix) => [...source(name).matchAll(new RegExp(`new ${cls}\\(\\s*'([A-Z_]+)'`, 'g'))].map((m) => prefix + m[1]);
  // describe() names what is neither a proof error nor a CertificateError
  const describe = /function describe\(e\) \{([\s\S]*?)\n\}/.exec(source('certificate'));
  assert.ok(describe, 'describe() moved: update this test');
  const fallback = [...describe[1].matchAll(/'([A-Z]+)'/g)].map((m) => m[1]);
  assert.deepEqual([...describe[1].matchAll(/'([A-Z]+_)'/g)].map((m) => m[1]), ['RLP_', 'MPT_']);
  return new Set([...own, ...typed('rlp', 'RlpError', 'RLP_'), ...typed('mpt', 'MptError', 'MPT_'), ...fallback]);
}

test('statuses: the document and the source name the same ones', () => {
  assert.deepEqual(sorted(names(table('3.2', '| Status | When |'))), sorted(Object.keys(STATUS)));
  for (const [k, v] of Object.entries(STATUS)) assert.equal(k, v);
});

test('failure codes: every one the source can raise is documented, every documented one exists', () => {
  const rows = table('8', '| Code | Status | Raised when |');
  assert.equal(new Set(names(rows)).size, rows.length, 'duplicate row');
  const codes = sourceCodes();
  assert.ok(codes.size >= 20);
  assert.deepEqual(sorted(names(rows)), sorted(codes));
  for (const [code, status] of rows) assert.equal(status, code === 'OPTIONS' ? 'no verdict' : 'INVALID', code);
  // codes used in the prose are the documented ones too
  for (const [, c] of doc.matchAll(/`((?:RLP|MPT)_[A-Z]+|BLOCK_HASH|SCHEMA|CANONICAL|SIZE|HEADER|ACCOUNT|SLOT|BOND|CHAIN|REGISTRY|OPTIONS)`/g)) assert.ok(codes.has(c), c);
  assert.throws(() => verifyCertificate(cert, { trustedBlockHash: '0x' }), (e) => e instanceof CertificateError && e.code === 'OPTIONS');
});

test('the four statements of a report: named here, printed under the same names by the Python verifier', () => {
  const names = [...section('3.3').matchAll(/^(\d)\. \*\*(.+?)\.\*\*/gm)].map((m) => m[2]);
  assert.deepEqual(names, ['Authenticity of the file', 'State at that block', 'Current state', 'Truth of the claim']);
  says('3.3', 'MUST make the last two whenever it shows contents');
  says('3.3', 'For `INVALID` it MAY give only the failure');
  says('3.3', 'Never proven, whatever the status');
  const py = readFileSync(new URL('../../tools/py/popper_cert_verify.py', import.meta.url), 'utf8');
  const readme = readFileSync(new URL('../../tools/py/README.md', import.meta.url), 'utf8');
  names.forEach((n, i) => {
    assert.ok(py.includes(`'${i + 1}. ${n} `), n);
    assert.ok(readme.includes(`${i + 1}. **${n}.**`), n);
  });
});

test('what a verifier may decide for itself does not make the reference verifier wrong', () => {
  says('2.1', 'A reader MAY apply the limit to the bytes or to the decoded characters');
  assert.throws(() => parseCertificate(' '.repeat(MAX_CERTIFICATE_CHARS + 1)), { code: 'SIZE' });
  assert.throws(() => parseCertificate('["' + '\u00e9'.repeat(MAX_CERTIFICATE_CHARS - 4) + '"]'), { code: 'CANONICAL' });
  says('2.1', 'A parser that gives up on deep nesting MAY report `CANONICAL`');
  says('2.2', 'Whether an answer of `INVALID` still names the id is up to the verifier');
  says('3.1', 'or let it end in `CHAIN`');
  assert.equal(verifyCertificate(cert, { expectedChainId: 1n << 64n }).failure.code, 'CHAIN');
});

/* ------------------------------------------------------------------ limits, members, header, layout */

test('limits equal the constants of the source', () => {
  const limits = new Map(table('1', '| Limit | Value | Unit |').map(([k, v]) => [k, Number(v)]));
  const header = /const MAX_HEADER_BYTES = (\d+) \* (\d+);/.exec(source('certificate'));
  assert.deepEqual(Object.fromEntries(limits), {
    'certificate text': MAX_CERTIFICATE_CHARS,
    'block header': header[1] * header[2],
    'trie node': MAX_NODE_BYTES,
    'nodes in one proof': MAX_PROOF_NODES,
    claimParams: MAX_CLAIM_PARAMS,
    'storageProof entries': certificateSlots(1n, MAX_CLAIM_PARAMS).length,
  });
  assert.match(source('certificate'), /decodeRlp\(rlp, \{ maxBytes: MAX_HEADER_BYTES, maxDepth: 1, maxItems: 64 \}\)/);
  assert.match(section('4'), /has at most 64 items counting the outer list/);
  assert.equal(RLP_LIMITS.maxDepth, 16);
  assert.match(section('4'), /at most 16 lists nested/);
  assert.ok(section('1').includes(EMPTY_CODE_HASH));
  assert.ok(section('5.6').includes(EMPTY_TRIE_ROOT));
});

test('canonical form: depth, whitespace and character rules as written', () => {
  const nest = (n) => '['.repeat(n) + '"x"' + ']'.repeat(n); // the string sits at depth n
  assert.doesNotThrow(() => parseCertificate(nest(8)));
  assert.throws(() => parseCertificate(nest(9)), { code: 'CANONICAL' });
  assert.doesNotThrow(() => parseCertificate(' [ "a" ,\t"b"\r\n] \n'));
  for (const bad of ['["a b"]', '["\\u0061"]', '["\t"]', '[1]', '[null]', '[true]', '{"b":"","a":""}', '{"a":"","a":""}']) assert.throws(() => parseCertificate(bad), CertificateError, bad);
  for (const bad of ['\ufeff[]', '[', '']) assert.throws(() => parseCertificate(bad), { code: 'INPUT' });
  for (let c = 0; c < 256; c++) {
    const ok = c >= 0x21 && c <= 0x7e && c !== 0x22 && c !== 0x5c;
    if (ok) assert.equal(canonicalJson(String.fromCharCode(c)), `"${String.fromCharCode(c)}"`);
    else assert.throws(() => canonicalJson(String.fromCharCode(c)), { code: 'CANONICAL' });
  }
});

test('member table: exactly the members of a full certificate, with the sizes the schema enforces', () => {
  const rows = table('2.3', '| Member | Type | Required | Meaning |');
  const paths = new Set();
  const walk = (v, path) => {
    if (path) paths.add(path);
    if (Array.isArray(v)) {
      if (typeof v[0] === 'object') v.forEach((x) => walk(x, path + '[i]'));
    } else if (typeof v === 'object') for (const k of Object.keys(v)) walk(v[k], path ? `${path}.${k}` : k);
  };
  walk(cert, '');
  paths.delete('registryProof.storageProof[i]');
  assert.deepEqual(sorted(names(rows)), sorted(paths));
  assert.ok(doc.includes(`exactly \`${CERTIFICATE_FORMAT}\``));

  const edited = (path, f) => {
    const c = structuredClone(cert);
    const keys = path.replaceAll('[i]', '.0').split('.');
    const last = keys.pop();
    const parent = keys.reduce((o, k) => o[k], c);
    f(parent, last);
    return verifyCertificate(c).failure?.code ?? null;
  };
  for (const [path, type, required] of rows) {
    assert.equal(edited(path, (o, k) => delete o[k]), required === 'yes' ? 'SCHEMA' : null, `${path} removed`);
    const put = (x) => edited(path, (o, k) => (o[k] = x));
    const hex = /^hex(<=)?(\d+)$/.exec(type);
    const uint = /^uint(\d+)$/.exec(type);
    if (hex) {
      const n = Number(hex[2]);
      assert.notEqual(put('0x' + 'ab'.repeat(n)), 'SCHEMA', path);
      for (const bad of ['0x' + 'ab'.repeat(n + 1), '0x' + 'AB'.repeat(n), '0x' + 'ab'.repeat(n - 1) + 'a', 'ab'.repeat(n)]) assert.equal(put(bad), 'SCHEMA', path);
      assert.equal(put('0x' + 'ab'.repeat(n - 1)) === 'SCHEMA', !hex[1], path);
    } else if (uint) {
      const max = 1n << BigInt(uint[1]);
      assert.notEqual(put((max - 1n).toString()), 'SCHEMA', path);
      for (const bad of [max.toString(), '01', '-1', '0x1', '']) assert.equal(put(bad), 'SCHEMA', path);
    } else if (type === 'nodes') {
      assert.notEqual(put(Array(MAX_PROOF_NODES).fill('0x')), 'SCHEMA', path);
      for (const bad of [Array(MAX_PROOF_NODES + 1).fill('0x'), ['0x' + '00'.repeat(MAX_NODE_BYTES + 1)], '0x']) assert.equal(put(bad), 'SCHEMA', path);
    } else {
      assert.ok(['object', 'array', 'string'].includes(type), type);
      assert.equal(put('x'), 'SCHEMA', path);
    }
  }
});

test('header table and field counts equal the source', () => {
  const src = source('certificate');
  const list = /const HEADER_FIELDS = \[([\s\S]*?)\n\];/.exec(src)[1];
  const fields = [...list.matchAll(/\['(\w+)', (?:'(\w+)'|(\d+))(?:, (\d+))?\]/g)].map(([, name, kind, size, width]) => [
    name,
    kind === 'uint' ? `integer, at most ${width} bytes` : kind === 'any' ? 'any bytes' : `${size} bytes`,
  ]);
  assert.equal(fields.length, 21);
  assert.deepEqual(table('5.3', '| Index | Field | Form |'), fields.map((f, i) => [String(i), ...f]));
  const counts = /HEADER_FIELD_COUNTS = new Set\(\[([\d, ]+)\]\)/.exec(src)[1].split(',').map(Number);
  assert.match(section('5.3'), new RegExp(`exactly ${counts.slice(0, -1).join(', ')} or ${counts.at(-1)} items`));
  const shapes = table('5.3', '| Items | Fields added to the shape above it |');
  assert.deepEqual(shapes.map((r) => Number(r[0])), counts);
  shapes.slice(1).forEach(([n, added], i) => assert.equal(added.replace(/ \(\w+\)$/, ''), fields.slice(counts[i], n).map((f) => f[0]).join(', ')));
});

test('slots, struct layout and states equal the generated layout', () => {
  const slots = Object.fromEntries(table('5.2', '| Variable | Slot |').map(([k, v]) => [k, Number(v)]));
  assert.deepEqual(slots, { bondCount: REGISTRY_SLOTS.bondCount, _bonds: REGISTRY_SLOTS._bonds });
  assert.ok(section('5.2').includes(`keccak256(be32(bondId) ++ be32(${REGISTRY_SLOTS._bonds}))`));
  assert.equal(BOND_LAYOUT.words, 12); // "12 words", "first 13 keys", "base + 11" in the text
  assert.equal(BOND_LAYOUT.members.at(-1).name, 'claimParams');
  assert.deepEqual(
    table('6.1', '| Word | Offset | Bytes | Member | Kind |'),
    BOND_LAYOUT.members.map((m) => [m.slot, m.offset, m.bytes, m.name, m.kind].map(String)),
  );
  // the prose about unused bits: the only words with a gap, and the size of it
  const free = Array(BOND_LAYOUT.words).fill(32);
  for (const m of BOND_LAYOUT.members) free[m.slot] -= m.bytes;
  assert.deepEqual(free, [1, 0, 12, 12, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(names(table('6.3', '| Member | Unit | Meaning |')), BOND_LAYOUT.members.map((m) => m.name));
  assert.deepEqual(table('6.3', '| Value | State | Meaning |').map((r) => [r[0], r[1]]), BOND_STATES.map((s, i) => [String(i), s]));
});

/* ------------------------------------------------------------------ rules in the prose, each next to what the code does */

/** The document with line breaks as spaces, so that a sentence can be quoted wherever it wraps. */
const prose = (number) => section(number).replace(/\s+/g, ' ');
const says = (number, text) => assert.ok(prose(number).includes(text), `section ${number} no longer says: ${text}`);

test('a list inside the header or nested too deep in a proven value: the code the document names', () => {
  const fields = decodeRlp(hexToBytes(cert.block.headerRlp));
  says('5.3', 'A list in place of any field is refused while decoding (`RLP_DEPTH`, section 4)');
  says('5.3', 'an RLP item that is not a list is `HEADER`');
  for (let i = 0; i < fields.length; i++) {
    const h = fields.slice();
    h[i] = [];
    assert.throws(() => decodeHeader(encodeRlp(h)), { name: 'RlpError', code: 'DEPTH' }, `field ${i}`);
  }
  assert.throws(() => decodeHeader(encodeRlp(new Uint8Array(40))), { code: 'HEADER' });

  // the same limit of 16 lists holds for the account record and the stored value
  says('4', 'A trie node, an account record and a stored value may have at most 16 lists nested in each other');
  const nested = (n) => (n === 1 ? Uint8Array.of(0xc0) : ((inner) => Uint8Array.of(0xc0 + inner.length, ...inner))(nested(n - 1)));
  const under = (key, value) => {
    const node = encodeRlp([concatBytes(Uint8Array.of(0x20), key), value]);
    return [keccak256Hex(node), [node]];
  };
  const account = (n) => {
    const [root, proof] = under(keccak256(hexToBytes(REGISTRY)), nested(n));
    return () => verifyAccountProof(root, REGISTRY, proof);
  };
  const stored = (n) => {
    const [root, proof] = under(keccak256(be32(0)), nested(n));
    return () => verifyStorageProof(root, 0n, proof);
  };
  assert.throws(account(16), { name: 'MptError', code: 'VALUE' });
  assert.throws(account(17), { name: 'RlpError', code: 'DEPTH' });
  assert.throws(stored(16), { name: 'RlpError', code: 'INTEGER' });
  assert.throws(stored(17), { name: 'RlpError', code: 'DEPTH' });
});

/** Verdict on a bond in an invented chain whose block time is 2000. */
function verdictFor(over, { id = 1n, bondCount = 1n } = {}) {
  const bond = makeBond(over);
  const chain = makeChain({ bonds: { [id]: bond }, bondCount, timestamp: 2_000n });
  const slots = certificateSlots(id, (bond.claimParams.length - 2) / 2).map(word);
  const c = buildCertificate({
    chainId: 1n, registry: REGISTRY, bondId: id, block: chain.block, registryProof: chain.getProof(REGISTRY, slots),
    verifier: VERIFIER, verifierProof: chain.getProof(VERIFIER), vault: VAULT, vaultProof: chain.getProof(VAULT),
  });
  return verifyCertificate(c, { trustedBlockHash: chain.block.hash, expectedRegistry: REGISTRY });
}

test('inclusive and exclusive boundaries of the text are those of the code', () => {
  const rules = new Map(table('7.1', '| Value | Rule |'));
  assert.equal(rules.get('challengePending'), 'state is ACTIVE or UNBONDING, and t <= challengeDeadline');
  assert.equal(rules.get('settlementHeld'), 'state is UNBONDING, and t <= holdUntil');
  assert.equal(rules.get('settleable'), 'state is UNBONDING, t > unbondReadyAt and t > holdUntil');
  const flags = (over) => (({ challengePending, settlementHeld, settleable }) => [challengePending, settlementHeld, settleable])(verdictFor(over).protocolState);
  assert.deepEqual(flags({ state: 1n, challengeDeadline: 2_000n, holdUntil: 2_000n }), [true, false, false]);
  assert.deepEqual(flags({ state: 1n, challengeDeadline: 1_999n }), [false, false, false]);
  assert.deepEqual(flags({ state: 2n, challengeDeadline: 2_000n, holdUntil: 2_000n, unbondReadyAt: 1_999n }), [true, true, false]);
  assert.deepEqual(flags({ state: 2n, holdUntil: 1_999n, unbondReadyAt: 2_000n }), [false, false, false]);
  assert.deepEqual(flags({ state: 2n, holdUntil: 1_999n, unbondReadyAt: 1_999n }), [false, false, true]);
  assert.deepEqual(flags({ state: 3n, challengeDeadline: 2_000n, holdUntil: 2_000n }), [false, false, false]);

  says('7.2', 'A checkpoint later than `t`, or a result of 2^256 or more, is `BOND`');
  assert.equal(verdictFor({ scdCheckpoint: 2_000n, scdAccum: 9n }).proven.survivalCapitalSeconds, 9n);
  assert.throws(() => verdictFor({ scdCheckpoint: 2_001n }), { code: 'BOND' });
  assert.equal(verdictFor({ state: 2n, scdCheckpoint: 2_001n, scdAccum: 9n }).proven.survivalCapitalSeconds, 9n);

  says('6.2', 'MUST be at most 31');
  says('6.2', 'MUST be from 32 to 2048');
  for (const n of [0, 31, 32, 33, 2048]) assert.equal(verdictFor({ claimParams: '0x' + 'a7'.repeat(n) }).proven.bond.claimParams.length, 2 + 2 * n);

  says('5.1', '`bondId` is not 0 and not greater than `bondCount`');
  assert.equal(verdictFor({}, { id: 5n, bondCount: 5n }).status, 'PROVEN');
  assert.throws(() => verdictFor({}, { id: 5n, bondCount: 4n }), { code: 'BOND' });
  assert.throws(() => verdictFor({}, { id: 0n }), { code: 'BOND' });
});

/* ------------------------------------------------------------------ worked example */

const rp = cert.registryProof;
const nodeHash = (n) => keccak256Hex(hexToBytes(n));
const items = (n) => decodeRlp(hexToBytes(n));
/** Item `i` of a decoded node as hex. */
const item = (n, i) => bytesToHex(items(n)[i]);
/** The step tables of 10.x as label -> value; `computed` must have exactly the same labels and values. */
function checkSteps(number, computed) {
  const rows = table(number, '| Step | Value |');
  assert.deepEqual(rows, Object.entries(computed).map(([k, v]) => [k, String(v)]));
}

test('example 10.1: header and registry account recomputed', () => {
  const rlp = hexToBytes(cert.block.headerRlp);
  const header = decodeHeader(rlp);
  const key = keccak256Hex(hexToBytes(cert.registry));
  const [n0, n1, n2] = rp.accountProof;
  assert.equal(rp.accountProof.length, 3);
  const account = verifyAccountProof(header.stateRoot, cert.registry, rp.accountProof.map((n) => hexToBytes(n)));
  assert.match(key, /^0x44/);
  assert.equal(item(n2, 0), '0x20' + key.slice(4));
  assert.equal(nodeHash(cert.block.headerRlp), fixture.blockHash);
  assert.equal(cert.registry, fixture.registry);
  checkSteps('10.1', {
    'length of the canonical text, bytes': canonicalJson(cert).length,
    'certificate id': certificateId(cert),
    'header length, bytes': rlp.length,
    'header items': decodeRlp(rlp).length,
    'keccak256(headerRlp) = block hash': nodeHash(cert.block.headerRlp),
    'header number': header.number,
    'header timestamp': header.timestamp,
    'header stateRoot': header.stateRoot,
    'registry address': cert.registry,
    'registry account key = keccak256(address)': key,
    'account node 0, branch, hash': nodeHash(n0),
    'account node 1, branch, hash (child 4 of node 0)': item(n0, 4),
    'account node 2, leaf, hash (child 4 of node 1)': item(n1, 4),
    'account leaf path item (flag 2, padding 0, 62 nibbles)': item(n2, 0),
    'registry nonce': account.nonce,
    'registry storage root': account.storageHash,
    'registry code hash': account.codeHash,
  });
  assert.deepEqual([nodeHash(n1), nodeHash(n2)], [item(n0, 4), item(n1, 4)]);
});

const base = bondBaseSlot(BigInt(cert.bondId));

test('example 10.2: a present slot recomputed', () => {
  const entry = rp.storageProof[1];
  assert.equal(cert.bondId, '10');
  assert.equal(word(base), keccak256Hex(concatBytes(be32(10), be32(1))));
  const trieKey = keccak256(be32(base));
  const proof = entry.proof.map((n) => hexToBytes(n));
  const [n0, n1, n2] = entry.proof;
  assert.equal(proof.length, 3);
  const w = verifyStorageProof(rp.storageHash, base, proof);
  checkSteps('10.2', {
    'base = keccak256(be32(10) ++ be32(1))': word(base),
    'trie key = keccak256(be32(base))': bytesToHex(trieKey),
    'storage node 0, branch, hash = storage root': nodeHash(n0),
    'storage node 1, branch, hash (child e of node 0)': item(n0, 0xe),
    'storage node 2, leaf, hash (child 3 of node 1)': item(n1, 3),
    'leaf path item': item(n2, 0),
    'leaf value item, still RLP': bytesToHex(verifyMptProof(rp.storageHash, trieKey, proof)),
    'word 0': word(w),
  });
  assert.deepEqual([nodeHash(n0), nodeHash(n1), nodeHash(n2)], [rp.storageHash, item(n0, 0xe), item(n1, 3)]);

  const { bond } = verifyCertificate(cert).claimed;
  const hex = word(w).slice(2);
  let used = 0;
  const cut = (n) => hex.slice(64 - 2 * (used += n), 64 - 2 * (used - n));
  const rows = BOND_LAYOUT.members.filter((m) => m.slot === 0).map((m) => [m.name, cut(m.bytes), String(bond[m.name])]);
  rows.push(['unused', cut(32 - used), '0']);
  assert.deepEqual(table('10.2', '| Member of word 0 | Bytes in the word | Value |'), rows);
});

test('example 10.3: an absent slot recomputed', () => {
  const entry = rp.storageProof[11];
  const slot = base + 10n;
  assert.equal(BigInt(entry.key), slot);
  assert.equal(BOND_LAYOUT.members.find((m) => m.name === 'scdAccum').slot, 10);
  const [n0, n1] = entry.proof;
  assert.equal(entry.proof.length, 2);
  const trieKey = keccak256(be32(slot));
  assert.equal(verifyMptProof(rp.storageHash, trieKey, entry.proof.map((n) => hexToBytes(n))), null);
  assert.equal(nodeHash(n1), item(n0, 0xc));
  checkSteps('10.3', {
    'slot = base + 10': word(slot),
    'trie key': bytesToHex(trieKey),
    'absent: node 1, branch, hash (child c of node 0)': item(n0, 0xc),
    'child e of node 1': item(n1, 0xe),
    'word 10': word(verifyStorageProof(rp.storageHash, slot, entry.proof.map((n) => hexToBytes(n)))),
  });
});

test('example 10.4: claimParams and totals recomputed', () => {
  const f = verifyCertificate(cert).claimed;
  const at = (i) => word(verifyStorageProof(rp.storageHash, BigInt(rp.storageProof[i].key), rp.storageProof[i].proof.map((n) => hexToBytes(n))));
  const head = BigInt(at(12));
  const length = Number(head >> 1n);
  assert.equal(head, 0x1c1n);
  assert.equal(length, (f.bond.claimParams.length - 2) / 2);
  const t = decodeHeader(hexToBytes(cert.block.headerRlp)).timestamp;
  const { principalAssets, scdCheckpoint, scdAccum } = f.bond;
  const survival = scdAccum + principalAssets * (t - scdCheckpoint);
  assert.equal(survival, f.survivalCapitalSeconds);
  const slots = certificateSlots(10n, length);
  assert.deepEqual(rp.storageProof.map((s) => BigInt(s.key)), slots);
  checkSteps('10.4', {
    'head slot = base + 11': word(base + 11n),
    'head word': word(head),
    'length = 0x1c1 >> 1': length,
    'data words': Math.ceil(length / 32),
    'entries in storageProof': slots.length,
    'first data slot = keccak256(be32(head slot))': keccak256Hex(be32(base + 11n)),
    'first data word': at(13),
    bondCount: BigInt(at(0)),
    principalAssets,
    scdCheckpoint,
    [`survivalCapitalSeconds = ${scdAccum} + ${principalAssets} * (${t} - ${scdCheckpoint})`]: survival,
  });
  assert.equal(slots[13], BigInt(keccak256Hex(be32(base + 11n))));
});

test('example 10.5: the reference verifier gives every expected answer', () => {
  const both = { trustedBlockHash: fixture.blockHash, expectedRegistry: fixture.registry };
  const edit = (f) => {
    const c = structuredClone(cert);
    f(c, c.registryProof.storageProof);
    return [c, both];
  };
  const cases = {
    'both inputs': [cert, both],
    'both inputs and chain id 31337': [cert, { ...both, expectedChainId: 31337n }],
    'only the block hash': [cert, { trustedBlockHash: fixture.blockHash }],
    'only the registry address': [cert, { expectedRegistry: fixture.registry }],
    'no inputs': [cert, {}],
    'block hash of 32 bytes 0xab': [cert, { ...both, trustedBlockHash: '0x' + 'ab'.repeat(32) }],
    'registry address of 20 bytes 0xab': [cert, { ...both, expectedRegistry: '0x' + 'ab'.repeat(20) }],
    'expected chain id 1': [cert, { ...both, expectedChainId: 1n }],
    'vaultProof removed': edit((c) => delete c.vaultProof),
    'vaultProof replaced by verifierProof': edit((c) => (c.vaultProof = c.verifierProof)),
    'member note added at the top level': edit((c) => (c.note = 'x')),
    'bondId set to the JSON number 10': edit((c) => (c.bondId = 10)),
    'bondId set to "9"': edit((c) => (c.bondId = '9')),
    'block.number set to "36"': edit((c) => (c.block.number = '36')),
    'last entry of storageProof removed': edit((_, s) => s.pop()),
    'storageProof[1].value set to zero': edit((_, s) => (s[1].value = word(0))),
    'last node of storageProof[1].proof removed': edit((_, s) => s[1].proof.pop()),
    'last node of storageProof[1].proof repeated': edit((_, s) => s[1].proof.push(s[1].proof.at(-1))),
    'last node of storageProof[1].proof replaced by its first node': edit((_, s) => (s[1].proof[2] = s[1].proof[0])),
    'storageProof[11].proof cut to its first node': edit((_, s) => (s[11].proof.length = 1)),
  };
  const answers = Object.entries(cases).map(([name, [c, o]]) => {
    const v = verifyCertificate(c, o);
    return [name, v.status, v.failure?.code ?? 'none'];
  });
  assert.deepEqual(table('10.5', '| Case | Status | Code |'), answers);
});

test('the cast recipe uses the values of the example', () => {
  const recipe = section('11');
  assert.ok(recipe.includes(`REGISTRY=${cert.registry}\nBOND=${cert.bondId}\nBLOCK=${cert.block.number}\n`));
  assert.ok(recipe.includes(`cast index uint256 "$BOND" ${REGISTRY_SLOTS._bonds}`));
  assert.equal(decodeHeader(hexToBytes(cert.block.headerRlp)).stateRoot, bytesToHex(decodeRlp(hexToBytes(cert.block.headerRlp))[3]));
});
