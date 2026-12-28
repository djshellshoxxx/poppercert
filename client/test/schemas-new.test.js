// schemas-new.test.js - the second set of docs/schemas against the validator and against what the real producers write today.
// Everything runs offline (fake JSON-RPC answers, no anvil, no build output). A producer that changes shape fails here, on purpose.
// Licence: MIT.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { validate } from '../js/json-schema.js';
import { CLAIM_DOC_SCHEMA, SPEC_HASH_RULE, MAX_METADATA_CHARS, buildClaimDoc, serializeClaimDoc } from '../js/claim-doc.js';
import { MANIFEST_FORMAT, MANIFEST_STATUS, MANIFEST_VERDICT_FORMAT, ENTRY_CODE, MAX_ENTRIES, buildManifest, manifestId, verifyManifest } from '../js/cert-manifest.js';
import { ANCHOR_FORMAT, MAX_ANCHOR_HEADERS, MAX_ANCHOR_HEADER_BYTES } from '../js/block-anchor.js';
import { EXPORT_SCHEMA, bondDeadlines, commitDeadlines, buildDeadlinesExport } from '../js/deadlines.js';
import { STATUS, buildCertificate, canonicalJson, certificateSlots, encodeHeader, survivalAt } from '../js/certificate.js';
import { COMPARE_STATUS } from '../js/cert-compare.js';
import { buildCommitBackup } from '../js/commit.js';
import { buildUnsignedTx } from '../js/tx-export.js';
import { CLAIM_KINDS } from '../js/tiers.js';
import { STATE } from '../js/metrics.js';
import { REGISTRY_ABI } from '../js/registry-abi.js';
import { encode, selector, topic0 } from '../js/abi.js';
import { EFFECT_EVENTS } from '../js/tx-status.js';
import { hashCode } from '../js/registry.js';
import { bigintToBytes, bytesToHex, utf8ToBytes } from '../js/bytes.js';
import { keccak256Hex } from '../js/keccak.js';
import { RpcClient } from '../js/rpc.js';
import { fakeNode, word, strWord, REG, VAULT, VERIFIER } from './helpers/fake-node.js';
import * as chainHelper from './helpers/fake-chain.js';

import { main as anchorMain } from '../../tools/popper-anchor.mjs';
import { ROLES, FORMAT as EVIDENCE_FORMAT, MAX_RECORDS, initBundle, addEvidence } from '../../tools/lib/evidence-chain.mjs';
import { FORMAT as BUILD_FORMAT, NOTE as BUILD_NOTE, PINNED_CONTRACTS } from '../../tools/build-manifest.mjs';
import { main as journalMain } from '../../tools/popper-journal.mjs';
import { main as huntMain } from '../../tools/popper-hunt.mjs';
import { main as bondMain } from '../../tools/popper-bond.mjs';
import { main as extensionMain } from '../../tools/verify-extension.mjs';
import { KINDS } from '../../tools/lib/ext-attest.mjs';
import { main as trackMain, SCHEMA as TRACK_SCHEMA } from '../../tools/popper-track.mjs';
import { main as verifyCurrentMain } from '../../tools/popper-verify-current.mjs';

const DIR = new URL('../../docs/schemas/', import.meta.url);
const NAMES = [
  'block-anchor', 'build-manifest', 'certificate-manifest', 'claim-doc', 'deadlines-export', 'deploy-evidence', 'extension-report',
  'hunt-list', 'journal-record', 'manifest-verdict', 'preflight-report', 'track-record', 'verify-current-report',
];
const SCHEMAS = Object.fromEntries(NAMES.map((n) => [n, JSON.parse(readFileSync(new URL(`${n}.schema.json`, DIR), 'utf8'))]));
const tmp = mkdtempSync(join(tmpdir(), 'popper-schemas-new-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const valid = (name, value, label = name) => assert.deepEqual(validate(SCHEMAS[name], value).errors, [], label);
const invalid = (name, value, label) => assert.equal(validate(SCHEMAS[name], value).ok, false, `${name}: ${label}`);

/** A required member removed, a wrong type, and an extra member in an object the schema closes (`closed` picks it). */
function negatives(name, sample, { drop, mistype, closed = (s) => s }) {
  valid(name, sample);
  const a = structuredClone(sample);
  assert.ok(Object.hasOwn(a, drop), `${name}: ${drop} is in the sample`);
  delete a[drop];
  invalid(name, a, `without ${drop}`);
  const b = structuredClone(sample);
  assert.ok(Object.hasOwn(b, mistype), `${name}: ${mistype} is in the sample`);
  b[mistype] = typeof b[mistype] === 'number' ? 'seven' : 7;
  invalid(name, b, `${mistype} of the wrong type`);
  const c = structuredClone(sample);
  closed(c).surprise = '1';
  invalid(name, c, 'extra member');
}

/** Run a tool main and return its exit code and parsed JSON lines. */
async function lines(main, argv, io = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), ...io });
  return { code, err: err.join('\n'), json: out.join('\n').split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
}

const H = '0x' + 'ab'.repeat(32);
const ME = '0x' + '12'.repeat(20);

/* ------------------------------------------------------------------ the schema files */

test('every new schema uses only the supported subset, says what passing means and is listed in the README', () => {
  const readme = readFileSync(new URL('README.md', DIR), 'utf8');
  for (const name of NAMES) {
    const s = SCHEMAS[name];
    validate(s, {}); // throws on anything unsupported, anywhere in the document
    assert.equal(s.$id, `urn:popper:schema:${name}`);
    assert.ok(s.title);
    assert.match(s.description, /Passing this schema means the file is well formed, it is NOT verification/);
    assert.ok(!JSON.stringify(s).includes('\u2014'), `${name}: no em dashes`);
    assert.ok(readme.includes(`\`${name}.schema.json\``), `README lists ${name}`);
  }
  assert.ok(!readme.includes('\u2014'));
});

test('each description names the code that produces the format', () => {
  // by file, without a line number: a line number went stale with every unrelated edit of that file
  for (const name of NAMES) {
    const refs = [...SCHEMAS[name].description.matchAll(/((?:client|tools)\/[A-Za-z0-9_./-]+\.m?js)(:\d+)?/g)];
    assert.ok(refs.length > 0, `${name}: names the producing code`);
    for (const [, path, line] of refs) {
      assert.equal(line, undefined, `${name}: ${path} carries a line number`);
      assert.ok(existsSync(new URL(`../../${path}`, import.meta.url)), `${name}: ${path}`);
    }
  }
});

test('every path in a description exists as schemas.test.js reads it', () => {
  // The same pattern as test/schemas.test.js, which stops a ".json" path after ".js": write such a path without its directory.
  for (const name of NAMES) {
    for (const [, path] of SCHEMAS[name].description.matchAll(/((?:client|tools|deploy)\/[A-Za-z0-9_./-]+\.(?:js|mjs|md))(?::(\d+))?/g)) {
      assert.ok(existsSync(new URL(`../../${path}`, import.meta.url)), `${name}: ${path}`);
    }
  }
});

test('constants copied into the schemas still match the code', () => {
  const claim = SCHEMAS['claim-doc'].properties;
  assert.equal(claim.schema.const, CLAIM_DOC_SCHEMA);
  assert.equal(claim.specHashRule.const, SPEC_HASH_RULE);
  assert.equal(claim.metadataRef.maxLength, MAX_METADATA_CHARS);
  assert.deepEqual(claim.kind.enum, [...CLAIM_KINDS]);
  assert.deepEqual(SCHEMAS['hunt-list'].$defs.bond.properties.claimKind.enum, [...CLAIM_KINDS, 'unknown']);
  const manifest = SCHEMAS['certificate-manifest'].properties;
  assert.equal(manifest.format.const, MANIFEST_FORMAT);
  assert.equal(manifest.entries.maxItems, MAX_ENTRIES);
  const verdict = SCHEMAS['manifest-verdict'].properties;
  assert.equal(verdict.format.const, MANIFEST_VERDICT_FORMAT);
  assert.deepEqual(verdict.status.enum, Object.values(MANIFEST_STATUS));
  // a listed entry and a supplied file that matches no entry have separate code lists; together they are ENTRY_CODE
  assert.deepEqual([...verdict.entries.items.properties.code.enum, ...verdict.extra.items.properties.code.enum].sort(), Object.values(ENTRY_CODE).sort());
  assert.deepEqual(verdict.entries.items.properties.code.enum.filter((c) => verdict.extra.items.properties.code.enum.includes(c)), []);
  assert.deepEqual(verdict.entries.items.properties.verdict.anyOf[1].properties.status.enum, Object.values(STATUS));
  const anchor = SCHEMAS['block-anchor'].properties;
  assert.equal(anchor.format.const, ANCHOR_FORMAT);
  assert.equal(anchor.headers.maxItems, MAX_ANCHOR_HEADERS);
  assert.equal(anchor.headers.items.maxLength, 2 + 2 * MAX_ANCHOR_HEADER_BYTES);
  const evidence = SCHEMAS['deploy-evidence'].properties;
  assert.equal(evidence.header.properties.format.const, EVIDENCE_FORMAT);
  assert.equal(evidence.records.maxItems, MAX_RECORDS);
  assert.deepEqual(evidence.records.items.properties.role.enum, [...ROLES]);
  const build = SCHEMAS['build-manifest'].properties;
  assert.equal(build.format.const, BUILD_FORMAT);
  assert.equal(build.note.const, BUILD_NOTE);
  assert.deepEqual(build.contracts.items.properties.name.enum, [...PINNED_CONTRACTS]);
  assert.equal(build.contracts.minItems, PINNED_CONTRACTS.length);
  assert.deepEqual(SCHEMAS['extension-report'].$defs.summary.properties.kind.enum, Object.keys(KINDS));
  assert.equal(SCHEMAS['track-record'].$defs.stateLine.properties.schema.const, TRACK_SCHEMA);
  assert.equal(SCHEMAS['deadlines-export'].properties.schema.const, EXPORT_SCHEMA);
  const current = SCHEMAS['verify-current-report'].$defs.currentState.properties.status.enum;
  assert.deepEqual([...current].sort(), [...Object.values(COMPARE_STATUS), 'UNKNOWN'].sort());
  // the embedded copy of the unsigned transaction cannot drift from the standalone one
  const u = JSON.parse(readFileSync(new URL('unsigned-tx.schema.json', DIR), 'utf8'));
  assert.deepEqual(SCHEMAS['preflight-report'].$defs.addressAnyCase, u.$defs.addressAnyCase);
  assert.deepEqual(SCHEMAS['preflight-report'].$defs.unsignedTx, { type: u.type, required: u.required, properties: u.properties, additionalProperties: u.additionalProperties });
});

/* ------------------------------------------------------------------ files */

test('claim-doc: serializeClaimDoc output, with and without the optional members', () => {
  const base = { textBytes: utf8ToBytes('the claim\n'), textSha256: H, kind: 'canary', claimParams: '0x' + '22'.repeat(32) };
  valid('claim-doc', JSON.parse(serializeClaimDoc(buildClaimDoc(base))), 'required members only');
  const doc = JSON.parse(serializeClaimDoc(buildClaimDoc({ ...base, verifier: VERIFIER, chainId: 31337n, registry: REG, metadataRef: 'ref' })));
  negatives('claim-doc', doc, { drop: 'specHash', mistype: 'claimParams' });
  invalid('claim-doc', { ...doc, chainId: '0x7a69' }, 'hex chain id');
  invalid('claim-doc', { ...doc, proof: '0x12' }, 'a proof member');
});

const bonds = { 1: chainHelper.makeBond(), 2: chainHelper.makeBond({ claimParams: '0x' + '33'.repeat(70) }) };
function certFor(chain, id) {
  const bond = chain.bonds[Number(id)];
  const keys = certificateSlots(id, (bond.claimParams.length - 2) / 2).map((s) => bytesToHex(bigintToBytes(s, 32)));
  return buildCertificate({
    chainId: 31337n, registry: chainHelper.REGISTRY, bondId: id, block: chain.block, registryProof: chain.getProof(chainHelper.REGISTRY, keys),
    verifier: chainHelper.VERIFIER, verifierProof: chain.getProof(chainHelper.VERIFIER), vault: chainHelper.VAULT, vaultProof: chain.getProof(chainHelper.VAULT),
  });
}

test('certificate-manifest and manifest-verdict: buildManifest and verifyManifest', () => {
  const chain = chainHelper.makeChain({ bonds, number: 100n, bondCount: 2n });
  const certs = [certFor(chain, 1n), certFor(chain, 2n)];
  const manifest = buildManifest(certs);
  negatives('certificate-manifest', manifest, { drop: 'registry', mistype: 'chainId', closed: (m) => m.entries[0] });
  invalid('certificate-manifest', { ...manifest, entries: [] }, 'no entries');
  invalid('certificate-manifest', { ...manifest, registry: '0x' + 'A1'.repeat(20) }, 'upper case registry');

  const trusted = { trustedManifestId: manifestId(manifest), expectedRegistry: chainHelper.REGISTRY, expectedChainId: 31337n, trustedBlockHashes: new Map([[100n, chain.block.hash]]) };
  const good = verifyManifest(manifest, certs, trusted);
  assert.equal(good.ok, true);
  const verdicts = [good, verifyManifest(manifest, certs), verifyManifest(manifest, [certs[0], certs[0]], { trustedManifestId: H }), verifyManifest({}, [])];
  assert.deepEqual(verdicts.map((v) => v.status), ['AUTHENTIC', 'UNTRUSTED', 'MISMATCH', 'INVALID']);
  assert.ok(verdicts[2].extra.length > 0 && verdicts[2].failures.includes('MISSING_FILE'));
  for (const v of verdicts) valid('manifest-verdict', JSON.parse(JSON.stringify(v)), v.status);
  // a supplied file that did not parse as a certificate (the caller passes null for it) gets its own result, and the set does not verify
  const withJunk = verifyManifest(manifest, [...certs, null], trusted);
  assert.equal(withJunk.ok, false);
  assert.deepEqual(withJunk.extra.map((x) => x.code), [ENTRY_CODE.UNPARSABLE_FILE]);
  assert.deepEqual(withJunk.entries.map((e) => e.code), ['OK', 'OK']);
  valid('manifest-verdict', JSON.parse(JSON.stringify(withJunk)), 'with a file that is not a certificate');
  invalid('manifest-verdict', { ...JSON.parse(JSON.stringify(withJunk)), extra: [{ ...withJunk.extra[0], code: 'OK' }] }, 'an entry code is not an extra-file code');
  const printed = JSON.parse(JSON.stringify(good));
  negatives('manifest-verdict', printed, { drop: 'statement', mistype: 'ok', closed: (v) => v.entries[0] });
  invalid('manifest-verdict', { ...printed, status: 'PROVEN' }, 'a certificate status is not a manifest status');
});

test('block-anchor: the file popper-anchor collect writes', async () => {
  const q = (n) => '0x' + n.toString(16);
  const blocks = new Map([[100n, chainHelper.makeChain({}).block]]);
  for (let n = 101n; n <= 103n; n++) {
    const b = { ...blocks.get(100n), number: q(n), parentHash: blocks.get(n - 1n).hash };
    blocks.set(n, { ...b, hash: keccak256Hex(encodeHeader(b)), transactions: [], size: '0x1' });
  }
  const answer = ({ id, method, params }) => ({ jsonrpc: '2.0', id, result: method === 'eth_chainId' ? '0x1' : blocks.get(BigInt(params[0])) });
  const fetch = async (_u, init) => {
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)));
  };
  let file = null;
  const r = await lines(anchorMain, ['collect', '--rpc', 'https://rpc.example.org', '--from-block', '103', '--to-block', '100', '--out', 'a.json', '--json'], {
    mkClient: (u) => new RpcClient(u, { fetch }),
    exists: () => false,
    writeNewFile: (_p, text) => (file = text),
  });
  assert.equal(r.code, 0, r.err);
  const anchor = JSON.parse(file);
  negatives('block-anchor', anchor, { drop: 'headers', mistype: 'from', closed: (a) => a.to });
  invalid('block-anchor', { ...anchor, headers: [] }, 'no headers');
  invalid('block-anchor', { ...anchor, headers: ['0xABCD'] }, 'upper case header');
});

test('deploy-evidence: the manifest initBundle and addEvidence write', () => {
  const dir = join(tmp, 'bundle');
  const source = join(tmp, 'note.txt');
  writeFileSync(source, 'soak went fine\n');
  initBundle(dir, { commit: 'a'.repeat(40), chainId: '84532' });
  valid('deploy-evidence', JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')), 'empty bundle without a registry');
  addEvidence(dir, 'note', source);
  addEvidence(dir, 'soak-report', source);
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  negatives('deploy-evidence', m, { drop: 'head', mistype: 'records', closed: (x) => x.records[0] });
  invalid('deploy-evidence', { ...m, records: [{ ...m.records[0], role: 'approval' }] }, 'unknown role');
  invalid('deploy-evidence', { ...m, records: [{ ...m.records[0], path: 'evidence/../x' }] }, 'path outside the bundle');
});

test('build-manifest: the committed deploy/build-manifest.json as is', () => {
  const m = JSON.parse(readFileSync(new URL('../../deploy/build-manifest.json', import.meta.url), 'utf8'));
  negatives('build-manifest', m, { drop: 'srcTree', mistype: 'compiler', closed: (x) => x.contracts[0] });
  invalid('build-manifest', { ...m, contracts: m.contracts.slice(1) }, 'a pin is missing');
  invalid('build-manifest', { ...m, note: 'all good' }, 'another note');
});

/* ------------------------------------------------------------------ journal */

const HUNTER = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const CODEHASH = hashCode('0x60016000').hash;
const AT = 1_000_000;
const ethSel = selector({ type: 'function', name: 'ethCredits', inputs: [{ type: 'address' }] });
const shareSel = selector({ type: 'function', name: 'shareCredits', inputs: [{ type: 'address' }, { type: 'address' }] });
const backup = (n) => buildCommitBackup({ chainId: 31337n, registry: REG, bondId: 1n, hunter: HUNTER, proof: utf8ToBytes('TOPSECRET-proof'), salt: '0x' + n.repeat(32) });

/** fakeNode plus the two credit views. */
function journalNode(records, timestamp) {
  const commits = {};
  for (const [b, over] of records) commits[`${HUNTER}:${b.commitHash}`] = { bondId: 1n, deposit: 10n ** 16n, committedAt: BigInt(AT), ...over };
  const client = fakeNode({ timestamp, commits, bondOverrides: { verifierCodehash: CODEHASH } });
  const inner = client.fetch;
  client.fetch = async (url, init) => {
    const reqs = JSON.parse(init.body);
    const one = async (r) => {
      const data = r.method === 'eth_call' ? r.params[0].data : '';
      if (data.startsWith(ethSel) || data.startsWith(shareSel)) return { jsonrpc: '2.0', id: r.id, result: word(0n) };
      return (await inner(url, { body: JSON.stringify(r) })).json();
    };
    return new Response(JSON.stringify(Array.isArray(reqs) ? await Promise.all(reqs.map(one)) : await one(reqs)));
  };
  return client;
}

test('journal-record: every object in the schema is closed, including the ones no sample reaches', () => {
  // The description promises this: a sample based check alone misses e.g. $defs/unchecked or a nested resend.
  const open = [];
  let objects = 0;
  const walk = (node, path) => {
    if (node === null || typeof node !== 'object') return;
    if (node.type === 'object' || Object.hasOwn(node, 'properties')) {
      objects++;
      if (node.additionalProperties !== false) open.push(path);
    }
    for (const [k, v] of Object.entries(node)) walk(v, `${path}/${k}`);
  };
  walk(SCHEMAS['journal-record'], '#');
  assert.ok(objects > 5, 'the walk reached the record shapes');
  assert.deepEqual(open, []);
});

test('journal-record: status, list, verify, watch and error lines, none of them with room for a secret', async () => {
  const dir = join(tmp, 'journal');
  mkdirSync(dir);
  const found = backup('01');
  const lost = backup('02');
  const otherChain = buildCommitBackup({ chainId: 1n, registry: REG, bondId: 1n, hunter: HUNTER, proof: utf8ToBytes('p'), salt: '0x' + '03'.repeat(32) });
  for (const [name, b] of [['found.json', found], ['lost.json', lost], ['other.json', otherChain]]) writeFileSync(join(dir, name), JSON.stringify(b), { mode: 0o600 });
  const now = AT + 700;
  const io = { mkClient: () => journalNode([[found, {}]], now), now: () => BigInt(now) };
  const net = ['--rpc', 'https://rpc-one.example', '--json'];

  const status = (await lines(journalMain, ['status', '--backup', join(dir, 'found.json'), ...net], io)).json[0];
  const resend = (await lines(journalMain, ['status', '--backup', join(dir, 'lost.json'), ...net], io)).json[0];
  assert.equal(status.phase, 'REVEALABLE');
  assert.equal(resend.phase, 'NOT_FOUND');
  assert.ok(resend.resend, 'the never mined commit offers a resend');
  const list = (await lines(journalMain, ['list', '--dir', dir, ...net], io)).json[0];
  assert.ok(list.entries.some((e) => e.error) && list.entries.some((e) => e.phase), 'a checked and an unchecked entry');
  const verify = (await lines(journalMain, ['verify', '--backup', join(dir, 'found.json'), '--json'])).json[0];
  const events = (await lines(journalMain, ['watch', '--dir', dir, '--once', ...net], io)).json;
  assert.ok(events.length > 0 && events.every((e) => e.event));
  const error = (await lines(journalMain, ['status', '--json'])).json[0];
  for (const r of [status, resend, list, verify, ...events, error]) valid('journal-record', r, r.command ?? r.event ?? 'error');

  negatives('journal-record', status, { drop: 'phase', mistype: 'rpcSources', closed: (r) => r.next });
  for (const sample of [status, verify, events[0], error, list]) {
    for (const member of ['proof', 'proofHex', 'salt', 'proofDigest']) invalid('journal-record', { ...sample, [member]: '0x12' }, `a ${member} member`);
  }
  invalid('journal-record', { ...list, entries: [{ ...list.entries.find((e) => e.phase), salt: H }] }, 'a salt inside a list entry');
});

/* ------------------------------------------------------------------ hunt list */

test('hunt-list: popper-hunt list --json and its error line', async () => {
  const io = {
    // a token that answers decimals() and symbol(): without them every bond would be listed as not checked
    mkClient: () => fakeNode({ decimals: word(6), symbol: strWord('mUSD'), consts: { bondCount: 3 }, bondOverridesById: { 2: { state: 2n, unbondReadyAt: 10n ** 9n }, 3: { state: 3n, closedAt: 200n } } }),
    readTiers: () => readFileSync(new URL('../tiers.json', import.meta.url), 'utf8'),
    now: () => BigInt(100 + 86400 * 3),
  };
  const args = ['list', '--registry', REG, '--rpc', 'https://rpc-one.example', '--include-closed', '--json'];
  const r = await lines(huntMain, args, io);
  assert.equal(r.code, 0, r.err);
  const list = r.json[0];
  assert.equal(list.bonds.length, 3);
  negatives('hunt-list', list, { drop: 'bonds', mistype: 'scanned', closed: (x) => x.bonds[0] });
  invalid('hunt-list', { ...list, bonds: [{ ...list.bonds[0], id: 1 }] }, 'a numeric bond id');
  const error = (await lines(huntMain, ['list', '--json'], io)).json[0];
  assert.equal(error.ok, false);
  valid('hunt-list', error, 'error line');
});

/* ------------------------------------------------------------------ preflight */

const sel = (name, ...inputs) => selector({ type: 'function', name, inputs: inputs.map((type) => ({ type })) });
function bondNode(cap = (1n << 256n) - 1n) {
  const rpc = fakeNode({ bondOverrides: { verifierCodehash: hashCode('0x60016000').hash } });
  const answers = {
    [sel('balanceOf', 'address')]: 10n ** 30n,
    [sel('allowance', 'address', 'address')]: 0n,
    [sel('previewDeposit', 'uint256')]: 1000n,
    [sel('convertToAssets', 'uint256')]: 1000n,
    [sel('maxDeposit', 'address')]: cap,
  };
  const inner = rpc.fetch;
  rpc.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const own = (r) => {
      const v = r.method === 'eth_call' ? answers[r.params[0].data.slice(0, 10)] : undefined;
      return v === undefined ? null : { jsonrpc: '2.0', id: r.id, result: word(v) };
    };
    const one = async (r) => own(r) || (await (await inner(url, { body: JSON.stringify(r) })).json());
    return new Response(JSON.stringify(Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body)));
  };
  return rpc;
}

test('preflight-report: create and topup with and without blockers, and the error line', async () => {
  const io = { mkClient: () => bondNode(), now: () => 1_700_000_000_000 };
  const net = ['--registry', REG, '--rpc', 'https://a.example', '--from', ME, '--json'];
  const create = (assets) => ['preflight', 'create', ...net, '--vault', VAULT, '--verifier', VERIFIER, '--claim-params', '0x' + '22'.repeat(32),
    '--spec-hash', H, '--unbonding-days', '30', '--commit-deposit-wei', '10000000000000000', '--assets', assets, '--min-shares-out', '990', '--unsigned'];
  const clean = (await lines(bondMain, create('1000'), io)).json[0];
  assert.equal(clean.ok, true, JSON.stringify(clean.blockers));
  assert.ok(clean.transactions.length > 0);
  const blocked = (await lines(bondMain, create('0'), io)).json[0];
  assert.equal(blocked.ok, false);
  const topup = (await lines(bondMain, ['preflight', 'topup', ...net, '--bond', '1', '--assets', '1000', '--min-shares-out', '1'], io)).json[0];
  const error = (await lines(bondMain, ['preflight', 'create', '--json'], io)).json[0];
  for (const r of [clean, blocked, topup, error]) valid('preflight-report', r, r.command ?? 'error');
  assert.equal(clean.facts.maxDeposit, String((1n << 256n) - 1n));
  const capped = (await lines(bondMain, create('1000'), { ...io, mkClient: () => bondNode(999n) })).json[0];
  assert.deepEqual(capped.blockers.map((b) => b.code), ['DepositCapExceeded']);
  valid('preflight-report', capped, 'capped');
  negatives('preflight-report', clean, { drop: 'blockers', mistype: 'forced', closed: (r) => r.facts });
  invalid('preflight-report', { ...clean, transactions: [buildUnsignedTx({ action: 'settle', chainId: 31337n, registry: REG, params: { bondId: '1' } }), { to: REG }] }, 'half a transaction');
  invalid('preflight-report', { ...clean, command: 'preflight withdraw' }, 'unknown command');
  invalid('preflight-report', { ...clean, facts: { ...clean.facts, maxDeposit: 5 } }, 'maxDeposit as a number');
});

/* ------------------------------------------------------------------ extension report */

/** A temp repository with a stand-in build of PopperTrustGate (no immutables), so no forge output is needed. */
function gateRoot() {
  const root = join(tmp, 'gate');
  mkdirSync(join(root, 'extensions'), { recursive: true });
  mkdirSync(join(root, 'out-extensions', 'PopperTrustGate.sol'), { recursive: true });
  const source = '// stand-in';
  writeFileSync(join(root, 'extensions', 'PopperTrustGate.sol'), source);
  const code = '0x5f3560e01c00';
  writeFileSync(join(root, 'out-extensions', 'PopperTrustGate.sol', 'PopperTrustGate.json'), JSON.stringify({
    abi: [],
    deployedBytecode: { object: code, immutableReferences: {} },
    metadata: { compiler: { version: 'test' }, settings: { compilationTarget: { 'extensions/PopperTrustGate.sol': 'PopperTrustGate' } }, sources: { 'extensions/PopperTrustGate.sol': { keccak256: keccak256Hex(utf8ToBytes(source)) } } },
  }));
  return { root, code };
}

test('extension-report: a passing and a failing verify-extension --json, and the error line', async () => {
  const { root, code } = gateRoot();
  const address = '0x' + 'a1'.repeat(20);
  const io = (live) => ({
    root,
    mkClient: (u) => new RpcClient(u, {
      fetch: async (_u, init) => {
        const one = (r) => {
          let result = live;
          if (r.method === 'eth_chainId') result = '0x7a69';
          else if (r.method === 'eth_getBlockByNumber') result = { number: '0x64', hash: H, timestamp: '0x3e8' };
          return { jsonrpc: '2.0', id: r.id, result };
        };
        const body = JSON.parse(init.body);
        return new Response(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)));
      },
    }),
  });
  const args = ['--kind', 'trust-gate', '--address', address, '--registry', REG, '--rpc', 'https://one.example', '--json'];
  const pass = await lines(extensionMain, args, io(code));
  assert.equal(pass.code, 0, JSON.stringify(pass.json));
  const fail = await lines(extensionMain, args, io('0x'));
  assert.equal(fail.code, 1);
  const error = (await lines(extensionMain, ['--json'])).json[0];
  for (const r of [pass.json[0], fail.json[0], error]) valid('extension-report', r);
  negatives('extension-report', pass.json[0], { drop: 'checks', mistype: 'strict', closed: (r) => r.summary });
  invalid('extension-report', { ...pass.json[0], exitCode: 2 }, 'exit 2 is not a report');
  invalid('extension-report', { ...pass.json[0], facts: [['one only']] }, 'a fact that is not a pair');
});

/* ------------------------------------------------------------------ track */

test('track-record: state, result and error lines of popper-track --json', async () => {
  const hash = '0x' + '11'.repeat(32);
  const block = '0x' + 'bb'.repeat(32);
  const reg = REG.toLowerCase();
  const settle = buildUnsignedTx({ action: 'settle', chainId: 31337n, registry: reg, params: { bondId: '4' } });
  const tx = { hash, from: HUNTER, to: reg, value: '0x0', gas: '0x2dc6c0', input: settle.data, chainId: '0x7a69' };
  const receipt = { transactionHash: hash, status: '0x1', blockNumber: '0x64', blockHash: block, from: HUNTER, to: reg, gasUsed: '0x5208',
    // a settle counts as confirmed only with its own event from the registry in the receipt
    logs: [{ address: reg, topics: [topic0(EFFECT_EVENTS.BondWithdrawn), '0x' + '4'.padStart(64, '0')] }] };
  let poll = 0;
  const client = {
    chainId: async () => {
      if (poll === 0) throw new Error('could not reach the RPC');
      return 31337n;
    },
    request: async (method, params) => {
      if (method === 'eth_getTransactionReceipt') return poll < 2 ? null : receipt;
      if (method === 'eth_getTransactionByHash') return tx;
      return params[0] === 'latest' ? { number: '0x200' } : { hash: block };
    },
  };
  let ms = 0;
  const args = ['wait', hash, '--registry', reg, '--rpc', 'http://127.0.0.1:1', '--chain', '31337', '--poll-ms', '1000', '--timeout-s', '10', '--json'];
  const r = await lines(trackMain, args, { mkClient: () => client, now: () => ms, sleep: async (n) => { ms += n; poll++; } });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.map((l) => l.state ?? 'error'), ['not-checked', 'pending', 'final', 'final']);
  const error = (await lines(trackMain, ['wait', '--json'])).json[0];
  for (const l of [...r.json, error]) valid('track-record', l, l.event ?? 'error');
  const result = r.json.at(-1);
  negatives('track-record', result, { drop: 'exit', mistype: 'timedOut', closed: (x) => x.status.calls[0] });
  invalid('track-record', { ...r.json[1], schema: 'popper-track/v2' }, 'another version');
  invalid('track-record', { ...result, status: { ...result.status, state: 'mined' } }, 'mined is a line state, not a tx-status state');
});

/* ------------------------------------------------------------------ deadlines */

test('deadlines-export: buildDeadlinesExport over real bond and commit rows', () => {
  const bond = {
    state: STATE.UNBONDING, createdAt: 100n, unbondReadyAt: 2_000_000n, unbondingPeriod: 1_209_600n, holdUntil: 2_100_000n,
    challengeDeadline: 2_100_000n, closedAt: 0n, lastSkimAt: 100n,
  };
  const rows = [
    ...bondDeadlines({ bondId: 1n, bond, now: 1_900_000n }).rows,
    ...commitDeadlines({ commit: { bondId: 1n, committedAt: 1_899_000n }, bond, commitMaturity: 600n, revealWindow: 86_400n, now: 1_900_000n }).rows,
  ];
  const doc = JSON.parse(JSON.stringify(buildDeadlinesExport({ chainId: 31337n, registry: REG, block: { number: 9n, timestamp: 1_900_000n }, crossChecked: false, rows })));
  assert.ok(doc.deadlines.some((d) => d.secondsRemaining.startsWith('-')), 'a passed deadline');
  assert.ok(doc.deadlines.some((d) => d.scope === 'commit'));
  negatives('deadlines-export', doc, { drop: 'asOfBlock', mistype: 'crossChecked', closed: (d) => d.deadlines[0] });
  invalid('deadlines-export', { ...doc, schema: 'popper-deadlines/v2' }, 'another version');
  invalid('deadlines-export', { ...doc, deadlines: [{ ...doc.deadlines[0], key: 'reminder' }] }, 'unknown key');
});

/* ------------------------------------------------------------------ verify-current */

test('verify-current-report: SAME_STATE, UNKNOWN and the error line of popper-verify-current --json', async () => {
  const chainAt = (number) => chainHelper.makeChain({ bonds: { 1: chainHelper.makeBond() }, number, timestamp: number === 100n ? 2_000n : 9_000n });
  const old = chainAt(100n);
  const now = chainAt(200n);
  const text = canonicalJson(certFor(old, 1n));
  const fn = (name) => REGISTRY_ABI.find((i) => i.name === name);
  const fetch = async (_u, init) => {
    const { id, method, params } = JSON.parse(init.body);
    const q = (n) => '0x' + n.toString(16);
    let result;
    if (method === 'eth_chainId') result = '0x7a69';
    else if (method === 'eth_getBlockByNumber') {
      if (params[0] === 'latest') result = { ...now.block, number: q(205n), hash: '0x' + '0f'.repeat(32) };
      else result = BigInt(params[0]) === 100n ? old.block : now.block;
    } else if (method === 'eth_getProof') result = now.getProof(params[0], params[1]);
    else {
      const name = ['getBond', 'survivalCapitalSeconds'].find((n) => params[0].data.startsWith(selector(fn(n))));
      result = bytesToHex(encode(fn(name).outputs, [name === 'getBond' ? now.bonds[1] : survivalAt(now.bonds[1], 9_000n)]));
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }));
  };
  const args = ['--cert', 'c.json', '--registry', chainHelper.REGISTRY, '--block-hash', old.block.hash, '--rpc', 'https://rpc-one.example.org', '--json'];
  const io = (f) => ({ readInput: async () => text, now: () => 9_100, mkClient: (u) => new RpcClient(u, { fetch: f }) });
  const same = await lines(verifyCurrentMain, args, io(fetch));
  assert.equal(same.code, 0, same.err + JSON.stringify(same.json));
  const unknown = await lines(verifyCurrentMain, args, io(async () => { throw new Error('offline'); }));
  assert.equal(unknown.json[0].currentState.status, 'UNKNOWN');
  const error = (await lines(verifyCurrentMain, ['--json'])).json[0];
  for (const r of [same.json[0], unknown.json[0], error]) valid('verify-current-report', r);
  negatives('verify-current-report', same.json[0], { drop: 'statement', mistype: 'endpoints', closed: (r) => r.current });
  invalid('verify-current-report', { ...same.json[0], currentState: { ...same.json[0].currentState, status: 'TRUE' } }, 'unknown status');
});
