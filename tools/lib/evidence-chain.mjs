// evidence-chain.mjs - the "popper-deploy-evidence/v1" bundle: a directory of evidence files plus a hash-chained manifest.
//
// What the chain can do: show that a file or record was edited, dropped, added or reordered since it was recorded. What it
// cannot do: it is not a signature. Anyone who can write the directory can rebuild the whole chain, so only a head digest
// kept somewhere else (--head) catches a deliberate rewrite. It says nothing about whether the evidence is true, and a
// present file never closes a release gate. No timestamps are recorded, so equal inputs give equal hashes.
// Never deploys, signs, sends or talks to a network. Every file system call goes through an injectable `fs` object.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { createHash } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { extname, join } from 'node:path';
import { parseAddress } from '../../client/js/address.js';
import { HUNT_BACKUP_SCHEMA } from '../popper-pools.mjs';
import { CANARY_BACKUP_SCHEMA } from '../../client/js/claim-build.js';
import { buildCommitBackup } from '../../client/js/commit.js';
import { PHASE1_VERIFIERS } from '../../client/tools/phase1.mjs';

export const FORMAT = 'popper-deploy-evidence/v1';
export const MAX_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 1024 * 1024;
export const MAX_RECORDS = 500;
const MANIFEST = 'manifest.json';
const MANIFEST_TMP = 'manifest.json.tmp';
const LOCK = 'manifest.lock';
const EVIDENCE = 'evidence';
const HEX32 = /^[0-9a-f]{64}$/;

export class EvidenceError extends Error {}

/* ------------------------------------------------------------------ roles and readiness decisions */

/** Fixed role list, from the readiness record and Step 7 table of the Base Sepolia runbook and the deployment checklist. */
export const ROLES = Object.freeze([
  'build-check', 'ci-results', 'review-resolution',
  'target-probe-report', 'target-traces', 'fork-observations',
  'dry-run-log', 'operator-approval',
  'broadcast-receipts', 'source-verification', 'deployment-report', 'codehash-check', 'pin-check', 'client-verdict',
  'audit-freeze-log', 'audit-report',
  'soak-report', 'rehearsal-record',
  'owner-confirmation', 'counsel-signoff',
  'note',
]);

const need = (role, count = 1) => Object.freeze({ role, count });

/** One entry per row of the runbook readiness record. `count` is the number of DIFFERENT files the row asks for. */
export const DECISIONS = Object.freeze([
  ['engineering-candidate', 'Engineering candidate', [need('build-check'), need('ci-results'), need('review-resolution')]],
  ['target-compatibility', 'Target compatibility', [need('target-probe-report'), need('target-traces'), need('fork-observations')]],
  ['signing-and-broadcast', 'Signing and broadcast', [need('dry-run-log'), need('operator-approval')]],
  ['verification-and-pinning', 'Deployment verification and pinning', [need('broadcast-receipts'), need('source-verification'),
    need('deployment-report'), need('codehash-check'), need('pin-check'), need('client-verdict')]],
  ['audit-freeze', 'Audit freeze', [need('audit-freeze-log', 2)]],
  ['human-review', 'Human review', [need('audit-report', 2)]],
  ['public-rehearsal', 'Public rehearsal', [need('soak-report'), need('rehearsal-record')]],
  ['owner-and-legal', 'Owner and legal', [need('owner-confirmation'), need('counsel-signoff')]],
].map(([id, title, needs]) => Object.freeze({ id, title, needs: Object.freeze(needs) })));

/* ------------------------------------------------------------------ injectable file system */

function readRegular(path, max) {
  // O_NOFOLLOW refuses a symlink, O_NONBLOCK keeps a FIFO from hanging the open.
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new EvidenceError('not a regular file');
    if (st.size > max) throw new EvidenceError('file is larger than the size cap');
    const buf = Buffer.alloc(max + 1);
    let n = 0;
    for (let got = 1; got > 0 && n < buf.length; n += got) got = readSync(fd, buf, n, buf.length - n, null);
    if (n > max) throw new EvidenceError('file is larger than the size cap');
    return Buffer.from(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
}

export const nodeFs = Object.freeze({
  readFile: readRegular,
  /** Create-only write, mode 0600 whatever the umask says. */
  writeNew(path, data) {
    const fd = openSync(path, 'wx', 0o600);
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, data);
    } finally {
      closeSync(fd);
    }
  },
  mkdir: (path) => mkdirSync(path, { mode: 0o700 }),
  rename: renameSync,
  unlink: unlinkSync,
  readdir: (path) => readdirSync(path),
  /** 'file' | 'dir' | 'other' (symlinks included) | null when absent. */
  kind(path) {
    let st;
    try { st = lstatSync(path); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    return st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other';
  },
});

/* ------------------------------------------------------------------ canonical and strict JSON */

export function canonicalJson(v) {
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
  return JSON.stringify(v);
}

export const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');

/** JSON.parse that also rejects duplicate object keys and deep nesting. */
export function parseStrictJson(text) {
  let value;
  try { value = JSON.parse(text); } catch (_) { throw new EvidenceError('not valid JSON'); }
  // The text is valid JSON now, so only strings and structural characters need looking at.
  const stack = [];
  const token = /"(?:[^"\\]|\\.)*"|[{}[\]]/g;
  const colon = /\s*:/y;
  for (let m = token.exec(text); m; m = token.exec(text)) {
    const t = m[0];
    if (t === '{' || t === '[') {
      stack.push(t === '{' ? new Set() : null);
      if (stack.length > 64) throw new EvidenceError('JSON is nested too deeply');
    } else if (t === '}' || t === ']') {
      stack.pop();
    } else {
      colon.lastIndex = token.lastIndex;
      if (!colon.test(text)) continue;
      const key = JSON.parse(t);
      const keys = stack[stack.length - 1];
      if (keys.has(key)) throw new EvidenceError('duplicate JSON key');
      keys.add(key);
    }
  }
  return value;
}

/* ------------------------------------------------------------------ refusing secrets */

// The commit backup schema string is read off the real builder, so a new version in client/js/commit.js is picked up.
const COMMIT_BACKUP_SCHEMA = buildCommitBackup({
  chainId: 1, registry: '0x' + '11'.repeat(20), bondId: 1, hunter: '0x' + '22'.repeat(20), proof: new Uint8Array(1), salt: '0x' + '33'.repeat(32),
}).schema;

export const SECRET_SCHEMAS = Object.freeze([COMMIT_BACKUP_SCHEMA, CANARY_BACKUP_SCHEMA, HUNT_BACKUP_SCHEMA]);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
// A `schema` FIELD with that value, also when the JSON sits escaped inside a log. Prose that only names the format is fine.
const SCHEMA_FIELD = new RegExp(`schema\\\\*["']?\\s*[:=]\\s*\\\\*["']?(?:${SECRET_SCHEMAS.map(escapeRe).join('|')})`, 'i');
// 32-byte values under key-like names. DEPLOY_SALT is a public CREATE2 input, so it is let through.
const KEY_VALUE = /(?:private[_\- ]?key|priv[_\- ]?key|secret(?:[_\- ]?(?:key|hex))?|(?<!deploy[_\- ]?)salt|proof(?:[_\- ]?(?:hex|digest))?|(?<![a-z])pk)\\*["']?\s*(?:[:=]\s*|\s)\\*["']?(?:0x)?[0-9a-f]{64}/i;
// The same under the names accounts usually get (hunterKey in the local seed output, DEPLOYER_KEY), lists included.
const ACCOUNT_KEY = /(?:private|priv|deployer|hunter|owner|signer|signing|wallet|account|admin|operator|claimant|committer|keeper)[_\- ]?(?:private[_\- ]?)?keys?\\*["']?\s*(?:[:=]\s*|\s)(?:\[\s*)?\\*["']?(?:0x)?[0-9a-f]{64}/i;
// Env style, upper case only so that "key" or "storageKey" in prose and RPC output stays usable.
const ENV_KEY = /(?<![A-Za-z0-9_])(?:[A-Z0-9]+_)*(?:KEYS?|PK)\\*["']?\s*=\s*\\*["']?(?:0x)?[0-9a-fA-F]{64}/;
const KEY_BANNER = /private keys[\s=]{0,200}\(\d{1,3}\)\s*0x[0-9a-f]{64}/i; // anvil's start-up output
const API_KEY = /(?<![A-Za-z0-9_])(?:[A-Z0-9]+_)*API_?KEY\\*["']?\s*=\s*\\*["']?[A-Za-z0-9_-]{16,}/;
// Bounded quantifiers: two adjacent \s* around a class that also takes a space go quadratic on a run of spaces.
const MNEMONIC = /(?:mnemonic|seed[_\- ]?phrase)\\{0,8}["']?[\s:=]{1,16}\\{0,8}["']?(?:[a-z]{3,8} +){11,}[a-z]{3,8}/i;
// user:password@ under any scheme (database, redis, git). Neither class overlaps the next separator.
const CREDENTIAL_URL = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/"'<>?#@:]*:[^\s/"'<>?#@]*@/i;
const PEM = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const AUTH_HEADER = /(?:authorization["']?\s*:\s*["']?(?:bearer|basic)|x-api-key["']?\s*:)\s*["']?[A-Za-z0-9._~+/=-]{8,}/i;
const URL_RE = /\b(?:https?|wss?):\/\/[^\s"'<>`\\)\]}]+/gi;
const QUERY_SECRET = /^(?:.*[_-])?(?:key|apikey|token|secret|auth|password|passwd|sig|signature|dkey|access)$/i;
const RPC_PROVIDER = /(?:^|\.)(?:alchemy\.com|alchemyapi\.io|infura\.io|quiknode\.pro|quicknode\.com|ankr\.com|chainstack\.com|blastapi\.io|drpc\.org|getblock\.io|nodereal\.io)$/i;
const CID = /^(?:Qm[1-9A-HJ-NP-Za-km-z]{44}|baf[a-z2-7]{50,})$/;

function looksLikeKey(segment, previous, host) {
  // forge verify-contract --verifier sourcify prints a job URL ending in a UUID.
  if (previous === 'verify' && /(?:^|\.)sourcify\.dev$/i.test(host) && /^[0-9a-f-]{36}$/i.test(segment)) return false;
  if (/^0x(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(segment) || CID.test(segment)) return false; // addresses, tx hashes, content ids
  if (/^[0-9a-f]{40}$/i.test(segment) && (/^(?:commits?|tree|blob|compare)$/.test(previous) || /(?:^|\.)github\.com$/i.test(host))) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return true;
  if (/^v[23]$/.test(previous) && segment.length >= 16 && /^[A-Za-z0-9_-]+$/.test(segment)) return true;
  return segment.split(/[-._~]/).some((p) => p.length >= 20 && /[a-z]/i.test(p) && /\d/.test(p));
}

function urlProblem(raw) {
  let u;
  try { u = new URL(raw); } catch (_) { return /\/\/[^/?#]*@/.test(raw) ? 'a URL with embedded credentials' : null; }
  if (u.username || u.password) return 'a URL with embedded credentials';
  const decode = (s) => { try { return decodeURIComponent(s); } catch (_) { return s; } };
  for (const [name, value] of u.searchParams) {
    if (value && (QUERY_SECRET.test(name) || looksLikeKey(value, '', u.hostname))) return 'a URL that looks like it carries an API key in its query';
  }
  const parts = u.pathname.split('/').filter(Boolean).map(decode);
  const provider = RPC_PROVIDER.test(u.hostname) && parts.some((p) => p.length >= 16);
  if (provider || parts.some((p, i) => looksLikeKey(p, parts[i - 1] || '', u.hostname))) return 'a URL that looks like it carries an API key in its path';
  return null;
}

function textProblem(text) {
  if (SCHEMA_FIELD.test(text)) return 'it is a secret backup (commit, hunt or canary backup schema)';
  if ([KEY_VALUE, ACCOUNT_KEY, ENV_KEY, KEY_BANNER, MNEMONIC, PEM].some((re) => re.test(text))) return 'it holds what looks like a private key, salt, proof or seed under a key-like name';
  if (/"ciphertext"\s*:/.test(text) && /"kdf"\s*:/.test(text)) return 'it looks like an encrypted keystore';
  if (AUTH_HEADER.test(text)) return 'it holds what looks like an API credential header';
  if (API_KEY.test(text)) return 'it holds what looks like an API key';
  if (CREDENTIAL_URL.test(text.replace(/\\\//g, '/'))) return 'it holds a URL with embedded credentials';
  for (const m of text.replace(/\\\//g, '/').matchAll(URL_RE)) {
    const why = urlProblem(m[0]);
    if (why) return 'it holds ' + why;
  }
  return null;
}

// gzip, zip, xz, zstd, bzip2, 7z.
const ARCHIVE_MAGIC = [[0x1f, 0x8b], [0x50, 0x4b, 0x03], [0xfd, 0x37, 0x7a, 0x58, 0x5a], [0x28, 0xb5, 0x2f, 0xfd], [0x42, 0x5a, 0x68], [0x37, 0x7a, 0xbc, 0xaf]];

/**
 * Why a file must not go into a bundle, or null. The answer never quotes the content. This is a heuristic net over
 * plain text: it cannot see inside compressed data (PDF streams, for example), so read what you add.
 */
export function secretProblem(bytes) {
  if (ARCHIVE_MAGIC.some((m) => m.every((b, i) => bytes[i] === b))) {
    return 'it is a compressed archive, which cannot be checked for secrets (add the files unpacked)';
  }
  const text = bytes.toString('utf8');
  const views = [text];
  if (bytes.includes(0)) views.push(text.replace(/\0/g, '')); // UTF-16 text
  try { views.push(canonicalJson(JSON.parse(text))); } catch (_) { /* not JSON: the raw text is what we have */ }
  for (const view of views) {
    const why = textProblem(view);
    if (why) return why;
  }
  return null;
}

/* ------------------------------------------------------------------ content checks for machine formats */

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const DEPLOY_CHECKS = ['rpc_agreement', 'registry_bytecode', 'verifier_bytecodes', 'proxy_and_delegation', 'forbidden_opcodes', 'constants_and_immutables'];

function deploymentReportProblem(r, header) {
  if (!isObj(r) || !isObj(r.summary) || !Array.isArray(r.checks) || !Array.isArray(r.warnings)) return 'not a verify-deployment --json report';
  if (r.strictOk !== true) return 'strictOk is not true';
  if (r.ok !== true || r.exitCode !== 0 || r.failed !== 0 || r.warnings.length !== 0) return 'the report contradicts its own strictOk';
  if (!DEPLOY_CHECKS.every((id) => r.checks.some((c) => c?.id === id)) || !r.checks.every((c) => c?.ok === true)) return 'a verification check is missing or failed';
  const listed = r.checks.find((c) => c.id === 'verifier_bytecodes').verifiers;
  if (!Array.isArray(listed) || !PHASE1_VERIFIERS.every((p) => listed.some((v) => v?.name === p.name))) {
    return 'the report does not cover all four Phase-1 verifiers';
  }
  if (r.summary.sources !== 2) return 'the report did not use two RPC sources';
  if (String(r.summary.chainId) !== header.chainId) return 'the report is for a different chain id than the bundle';
  if (!header.registry) return 'the bundle header has no registry, so the report cannot be matched to one (init the bundle with --registry)';
  if (String(r.summary.registry).toLowerCase() !== header.registry.toLowerCase()) return 'the report is for a different registry than the bundle';
  return null;
}

function targetProbeProblem(r, header) {
  if (!isObj(r) || r.tool !== 'target-probe' || !Array.isArray(r.items) || r.items.length === 0 || !r.items.every(isObj)) return 'not a target-probe --json report';
  if (String(r.chainId) !== header.chainId) return 'the probe is for a different chain id than the bundle';
  if (r.ok !== true || r.exitCode !== 0 || r.items.some((i) => i.result === 'fail')) return 'the probe has failed items';
  return null;
}

const CONTENT_CHECKS = { 'deployment-report': deploymentReportProblem, 'target-probe-report': targetProbeProblem };

/** Why a file of a known machine format does not fit this bundle, or null (also null for free-form roles). */
export function contentProblem(role, bytes, header) {
  if (!Object.hasOwn(CONTENT_CHECKS, role)) return null;
  let report;
  try { report = parseStrictJson(bytes.toString('utf8')); } catch (e) { return e.message; }
  return CONTENT_CHECKS[role](report, header);
}

/* ------------------------------------------------------------------ manifest */

/** Validate the operator-supplied header fields. Errors never echo the value. */
export function makeHeader({ commit, chainId, registry }) {
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) throw new EvidenceError('commit must be a full 40 character lowercase hex git SHA');
  if (typeof chainId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(chainId)) throw new EvidenceError('chain id must be a positive decimal integer');
  const header = { format: FORMAT, commit, chainId };
  if (registry !== undefined && registry !== null) {
    const pa = parseAddress(registry);
    if (!pa.ok || /^0x0{40}$/i.test(pa.address)) throw new EvidenceError('registry must be a non-zero address with a valid checksum');
    header.registry = pa.checksum;
  }
  return header;
}

export function recordHashOf({ recordHash: _ignored, ...record }) {
  return sha256Hex(canonicalJson(record));
}

/** The one digest to write down somewhere else. It covers the header, the record count and, through the chain, every record. */
export function headOf(header, records) {
  return sha256Hex(canonicalJson({ header, count: records.length, last: records.length ? records[records.length - 1].recordHash : null }));
}

const exactKeys = (o, keys) => isObj(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));
const pathPattern = (seq, role) => new RegExp(`^${EVIDENCE}/${String(seq).padStart(4, '0')}-${role}(?:\\.[a-z0-9]{1,8})?$`);

function parseManifest(text) {
  const m = parseStrictJson(text);
  const bad = (why) => new EvidenceError(`manifest.json is not a valid ${FORMAT} manifest (${why})`);
  if (!exactKeys(m, ['header', 'records', 'head'])) throw bad('top level keys');
  const h = m.header;
  if (!exactKeys(h, ['format', 'commit', 'chainId', ...(h && Object.hasOwn(h, 'registry') ? ['registry'] : [])]) || h.format !== FORMAT) throw bad('header');
  const again = makeHeader(h);
  if (canonicalJson(again) !== canonicalJson(h)) throw bad('header');
  if (!Array.isArray(m.records) || m.records.length > MAX_RECORDS) throw bad('records');
  for (const r of m.records) {
    if (!exactKeys(r, ['seq', 'role', 'path', 'sha256', 'bytes', 'prev', 'recordHash'])
      || !Number.isInteger(r.seq) || r.seq < 1 || r.seq > 9999 || !ROLES.includes(r.role)
      || typeof r.path !== 'string' || !pathPattern(r.seq, r.role).test(r.path)
      || !HEX32.test(r.sha256) || !Number.isInteger(r.bytes) || r.bytes < 0
      || !(r.prev === null || HEX32.test(r.prev)) || !HEX32.test(r.recordHash)) throw bad('a record has the wrong shape');
  }
  if (!HEX32.test(m.head)) throw bad('head');
  return m;
}

const encodeManifest = (m) => JSON.stringify(m, null, 2) + '\n';

function loadManifest(dir, fs) {
  if (fs.kind(dir) !== 'dir') throw new EvidenceError('the bundle directory does not exist or is not a plain directory');
  let text;
  try { text = fs.readFile(join(dir, MANIFEST), MAX_MANIFEST_BYTES).toString('utf8'); } catch (_) {
    throw new EvidenceError('manifest.json is missing, too large or not a regular file');
  }
  return parseManifest(text);
}

/** Start a bundle in a directory that does not exist yet. */
export function initBundle(dir, fields, fs = nodeFs) {
  const header = makeHeader(fields);
  try { fs.mkdir(dir); } catch (e) {
    throw new EvidenceError(e.code === 'EEXIST' ? 'the directory already exists, init needs a new one' : `cannot create the directory (${e.code || 'error'})`);
  }
  fs.mkdir(join(dir, EVIDENCE));
  const manifest = { header, records: [], head: headOf(header, []) };
  fs.writeNew(join(dir, MANIFEST), encodeManifest(manifest));
  return manifest;
}

/* ------------------------------------------------------------------ verify */

/**
 * Recompute every hash and the chain. Returns {ok, header, head, records, problems:[{kind, path?, seq?, detail}]}.
 * `expectedHead` is a digest the operator recorded elsewhere; without it a consistent rewrite cannot be detected.
 */
export function verifyBundle(dir, { fs = nodeFs, expectedHead = null, ignoreLock = false } = {}) {
  const { header, records, head } = loadManifest(dir, fs);
  const problems = [];
  const add = (kind, detail, where = {}) => problems.push({ kind, ...where, detail });

  const seqs = records.map((r) => r.seq);
  if (seqs.some((s, i) => s !== i + 1)) {
    const permuted = [...seqs].sort((a, b) => a - b).every((s, i) => s === i + 1);
    add(permuted ? 'reordered' : 'chain', permuted ? 'records are not in the order they were recorded' : 'sequence numbers have gaps or repeats');
  }
  records.forEach((r, i) => {
    const prev = i === 0 ? null : records[i - 1].recordHash;
    if (r.prev !== prev) add('chain', 'prev does not match the record before it', { seq: r.seq });
    if (recordHashOf(r) !== r.recordHash) add('chain', 'the record was edited after it was hashed', { seq: r.seq });
  });
  if (headOf(header, records) !== head) add('head', 'the stored head does not match the header and records (edited or truncated manifest)');
  if (expectedHead !== null && headOf(header, records) !== expectedHead) add('head', 'the bundle head differs from the head you recorded');

  const evidenceDir = join(dir, EVIDENCE);
  const haveEvidence = fs.kind(evidenceDir) === 'dir';
  if (!haveEvidence) add('missing', 'the evidence directory is missing or not a plain directory', { path: EVIDENCE });
  const listed = new Set(records.map((r) => r.path));
  for (const r of records) {
    const where = { seq: r.seq, path: r.path };
    const file = join(dir, r.path);
    const kind = haveEvidence ? fs.kind(file) : null;
    if (kind === null) { add('missing', 'recorded file is missing', where); continue; }
    if (kind !== 'file') { add('modified', 'recorded file was replaced by something that is not a regular file', where); continue; }
    let bytes;
    try { bytes = fs.readFile(file, MAX_FILE_BYTES); } catch (_) { add('modified', 'recorded file is unreadable or too large', where); continue; }
    if (bytes.length !== r.bytes || sha256Hex(bytes) !== r.sha256) add('modified', 'file contents differ from the recorded hash', where);
    const secret = secretProblem(bytes);
    if (secret) add('secret', secret, where);
    const content = contentProblem(r.role, bytes, header);
    if (content) add('content', content, where);
  }
  for (const name of fs.readdir(dir)) {
    if (name !== MANIFEST && name !== EVIDENCE && !(ignoreLock && name === LOCK)) add('extra', 'not part of the bundle', { path: name });
  }
  if (haveEvidence) {
    for (const name of fs.readdir(evidenceDir)) {
      if (!listed.has(`${EVIDENCE}/${name}`)) add('extra', 'file is not in the manifest', { path: `${EVIDENCE}/${name}` });
    }
  }
  return { ok: problems.length === 0, header, head: headOf(header, records), records, problems };
}

/* ------------------------------------------------------------------ add */

/** Copy `source` into the bundle (mode 0600) and append a chained record. Refuses to extend a bundle that does not verify. */
export function addEvidence(dir, role, source, { fs = nodeFs } = {}) {
  if (!ROLES.includes(role)) throw new EvidenceError('unknown role (see --help for the list)');
  if (fs.kind(dir) !== 'dir') throw new EvidenceError('the bundle directory does not exist or is not a plain directory');
  const lock = join(dir, LOCK);
  try { fs.writeNew(lock, ''); } catch (e) {
    throw new EvidenceError(e.code === 'EEXIST' ? 'manifest.lock exists: another add is running, or one crashed (remove the lock once you are sure)' : 'cannot create manifest.lock');
  }
  try {
    const before = verifyBundle(dir, { fs, ignoreLock: true });
    if (!before.ok) throw new EvidenceError('the bundle does not verify, so nothing was added (run verify)');
    if (before.records.length >= MAX_RECORDS) throw new EvidenceError('the bundle is full');
    let bytes;
    try {
      if (fs.kind(source) !== 'file') throw new EvidenceError('not a regular file');
      bytes = fs.readFile(source, MAX_FILE_BYTES);
    } catch (e) {
      throw new EvidenceError(`cannot read the evidence file (${e instanceof EvidenceError ? e.message : e.code || 'error'})`);
    }
    if (bytes.length === 0) throw new EvidenceError('refused: the file is empty, which is not evidence of anything');
    const secret = secretProblem(bytes);
    if (secret) throw new EvidenceError(`refused: ${secret}. Nothing was copied.`);
    const content = contentProblem(role, bytes, before.header);
    if (content) throw new EvidenceError(`refused as ${role}: ${content}. Keep it under the role "note" if you want it on file.`);
    const digest = sha256Hex(bytes);
    if (before.records.some((r) => r.role === role && r.sha256 === digest)) throw new EvidenceError('this exact file is already recorded under that role');

    const seq = before.records.length + 1;
    const ext = extname(source).toLowerCase();
    const path = `${EVIDENCE}/${String(seq).padStart(4, '0')}-${role}${/^\.[a-z0-9]{1,8}$/.test(ext) ? ext : ''}`;
    const record = { seq, role, path, sha256: digest, bytes: bytes.length, prev: seq === 1 ? null : before.records[seq - 2].recordHash };
    record.recordHash = recordHashOf(record);
    const records = [...before.records, record];
    const manifest = { header: before.header, records, head: headOf(before.header, records) };
    const text = encodeManifest(manifest);
    if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) throw new EvidenceError('the manifest would exceed its size cap');

    fs.writeNew(join(dir, path), bytes);
    const tmp = join(dir, MANIFEST_TMP);
    try {
      fs.writeNew(tmp, text);
      fs.rename(tmp, join(dir, MANIFEST));
    } catch (e) {
      for (const p of [tmp, join(dir, path)]) { try { fs.unlink(p); } catch (_) { /* verify will report it as extra */ } }
      throw new EvidenceError(`could not write the manifest (${e.code || 'error'}), nothing was added`);
    }
    return { record, head: manifest.head };
  } finally {
    fs.unlink(lock);
  }
}

/* ------------------------------------------------------------------ status */

/**
 * Which readiness rows have their evidence on file. A bundle that does not verify counts for nothing. A target probe report
 * made from a single RPC source (independentSources not true) stays on record but does not count: probeSingleSource says how many.
 */
export function bundleStatus(dir, { fs = nodeFs } = {}) {
  const v = verifyBundle(dir, { fs });
  let probeOpenItems = 0;
  let probeSingleSource = 0;
  const uncounted = new Set();
  if (v.ok) {
    for (const r of v.records.filter((x) => x.role === 'target-probe-report')) {
      const probe = parseStrictJson(fs.readFile(join(dir, r.path), MAX_FILE_BYTES).toString('utf8'));
      probeOpenItems += probe.items.filter((i) => i.result === 'open').length;
      if (probe.independentSources !== true) {
        probeSingleSource += 1;
        uncounted.add(r.sha256);
      }
    }
  }
  const decisions = DECISIONS.map((d) => {
    const missing = [];
    for (const { role, count } of d.needs) {
      const have = v.ok ? new Set(v.records.filter((r) => r.role === role && !uncounted.has(r.sha256)).map((r) => r.sha256)).size : 0;
      if (have < count) missing.push({ role, have, need: count });
    }
    return { id: d.id, title: d.title, state: missing.length ? 'open' : 'evidence present', missing };
  });
  return { ...v, decisions, probeOpenItems, probeSingleSource };
}
