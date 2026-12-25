#!/usr/bin/env node
// popper-config-check.mjs - READ-ONLY, OFFLINE check of the files operators handle. Each kind is judged by the module that owns
// the format; this file only reads the bytes, calls that module and reports. No network, no key, nothing signed, sent or written.
// Nothing from a checked file is printed except the public fields of a commit backup and counts or ids of public manifests.
// Errors never carry file content or argument values. "Valid" means well formed by the owner module, never verified on chain,
// and never that a claim is true. A kind whose owner module cannot be loaded is "unavailable" (exit 2), never valid.
// Exit codes: 0 = valid, 1 = invalid (or unreadable), 2 = usage or unavailable.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { sanitizeLine } from '../client/js/format.js';
import { isMain } from './lib/is-main.mjs';

export const AUDIT_NOTE = 'In no audit wave: needs an owner decision before real use.';
const MAX_TIERS_BYTES = 1_000_000;
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_CANARY_BYTES = 16 * 1024;
const MAX_SCHEMA_INPUT_BYTES = 4 * 1024 * 1024;
const SCHEMA_DIR = 'docs/schemas';

class UsageError extends Error {}
class Unavailable extends Error {}
/** A verdict of "not valid" with text that is safe to print. */
class Invalid extends Error {
  constructor(errors, warnings = []) {
    super('invalid');
    this.errors = errors;
    this.warnings = warnings;
  }
}

const READER = { path: 'tools/popper-claim-doc.mjs', names: ['readRegular'] };
const STRICT_JSON = { path: 'tools/lib/evidence-chain.mjs', names: ['parseStrictJson'] };

/** Who owns each format, and the exports used from it. The test loads every one, so a renamed export fails loudly. */
export const OWNERS = Object.freeze({
  tiers: [{ path: 'client/js/tiers.js', names: ['parseTiers'] }, STRICT_JSON],
  deploy: [{ path: 'tools/deploy-plan.mjs', names: ['buildPlan'] }, STRICT_JSON],
  'deploy-extensions': [{ path: 'tools/deploy-plan-extensions.mjs', names: ['buildPlan', 'parseConfigText'] }],
  'commit-backup': [{ path: 'client/js/commit-backup.js', names: ['parseCommitBackup', 'publicView', 'MAX_BACKUP_BYTES'] }],
  'canary-backup': [{ path: 'client/js/claim-build.js', names: ['parseCanaryBackup', 'MIN_CANARY_SECRET'] }, STRICT_JSON],
  'claim-doc': [{ path: 'client/js/claim-doc.js', names: ['parseClaimDoc', 'MAX_CLAIM_DOC_BYTES'] }],
  'release-manifest': [{ path: 'client/js/release-manifest.js', names: ['parseManifest', 'MAX_MANIFEST_BYTES'] }],
  'cert-manifest': [{ path: 'client/js/cert-manifest.js', names: ['parseManifest', 'manifestId', 'MAX_MANIFEST_CHARS'] }],
  anchor: [{ path: 'client/js/block-anchor.js', names: ['parseAnchor', 'verifyAnchor', 'MAX_ANCHOR_CHARS'] }],
  'trust-policy': [{ path: 'client/js/trust-policy.js', names: ['parsePolicyFile', 'MAX_POLICY_FILE_BYTES'] }],
  evidence: [{ path: 'tools/lib/evidence-chain.mjs', names: ['verifyBundle'] }],
  schema: [{ path: 'client/js/json-schema.js', names: ['validate'] }, STRICT_JSON],
});

export const USAGE = [
  'popper-config-check: is this file well formed? Offline and read-only: no network, no keys, nothing is written.',
  '',
  '  node tools/popper-config-check.mjs <kind> <file> [--json]',
  '  node tools/popper-config-check.mjs evidence <dir> [--json]',
  '  node tools/popper-config-check.mjs schema <schema name> <file> [--json]',
  '',
  'Kinds:',
  '  tiers              tiers.json as the client would load it (ignored registry entries are a warning)',
  '  deploy             core deployment config (tools/deploy-plan.mjs; no plan is printed)',
  '  deploy-extensions  extension deployment config (tools/deploy-plan-extensions.mjs; deadlines are judged against now)',
  '  commit-backup      popper-commit-backup/v1: integrity only; proof, salt and digests are never printed',
  '  canary-backup      popper-canary-secret/v1: integrity only; the secret is never printed',
  '  claim-doc          popper-claim-doc/v1 (does not look at the claim text; see popper-claim-doc verify)',
  '  release-manifest   popper-release-manifest/v1',
  '  cert-manifest      popper-certificate-manifest/v1 (the certificates themselves are not read)',
  '  anchor             popper-block-anchor/v1: the headers link up to the hash the file itself declares, nothing more',
  '  trust-policy       popper-trust-policy/v1 for PopperTrustGate; legal but risky choices are warnings (no bond is looked at)',
  '  evidence           a tools/deploy-evidence.mjs bundle directory (use deploy-evidence verify --head to detect a rewrite)',
  `  schema             any JSON file against ${SCHEMA_DIR}/<schema name>.schema.json: shape only, one JSON value per file`,
  '',
  'Backup files that are readable or writable by group or others get a warning (chmod 600).',
  '"Valid" is a statement about the file. It is not a check against a chain, and never that a claim is true: a bond that has',
  'not been falsified is never proof that its claim is true.',
  'Exit codes: 0 = valid, 1 = invalid or unreadable, 2 = usage, or the kind is unavailable in this checkout.',
  '',
  AUDIT_NOTE,
].join('\n');

/* ------------------------------------------------------------------ loading and reading */

async function loadOne(root, { path, names }) {
  const file = join(root, path);
  if (!existsSync(file)) throw new Unavailable(`unavailable: ${path} is not in this checkout`);
  let mod;
  try {
    mod = await import(pathToFileURL(file).href);
  } catch {
    throw new Unavailable(`unavailable: ${path} could not be loaded`);
  }
  const absent = names.filter((n) => mod[n] === undefined);
  if (absent.length) throw new Unavailable(`unavailable: ${path} no longer exports ${absent.join(', ')}`);
  return Object.fromEntries(names.map((n) => [n, mod[n]]));
}

export async function loadOwners(root, kind) {
  const loaded = {};
  for (const spec of OWNERS[kind]) Object.assign(loaded, await loadOne(root, spec));
  return loaded;
}

/** A byte order mark is kept unless the kind's own loader drops it (`dropBom`). */
async function readText(ctx, path, max, { dropBom = false } = {}) {
  const { readRegular } = await loadOne(ctx.root, READER);
  let bytes;
  try {
    bytes = readRegular(path, max, 'the file');
  } catch (e) {
    // readRegular's own messages name the problem, never the path
    throw new Invalid([sanitizeLine(String(e?.message || 'cannot read the file'), 120)], ctx.warnings);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: !dropBom }).decode(bytes);
  } catch {
    throw new Invalid(['the file is not valid UTF-8'], ctx.warnings);
  }
}

/** Run an owner's parser. Its message is kept only when `describe` says it is made of fixed text. */
function judge(ctx, run, describe) {
  try {
    return run();
  } catch (e) {
    throw new Invalid([sanitizeLine(describe(e), 300)], ctx.warnings);
  }
}
const own = (name, fallback) => (e) => (e?.name === name ? e.message : fallback);

function permissionWarning(ctx, path) {
  try {
    if ((ctx.stat(path).mode & 0o077) !== 0) ctx.warnings.push('the backup file is open to group or others: chmod 600 it');
  } catch {
    ctx.warnings.push('the file permissions were not checked');
  }
}

const strictJson = (ctx, m, text) => judge(ctx, () => m.parseStrictJson(text), own('Error', 'not valid JSON'));

/* ------------------------------------------------------------------ one function per kind: returns {details, lines} */

const planVerdict = (ctx, res) => {
  // deploy-plan names an unknown key; a key is file content, so it is not repeated here
  const clean = (list) => list.map((m) => sanitizeLine(String(m).replace(/^unknown key.*$/s, 'unknown key (name not shown)'), 300));
  ctx.warnings.push(...clean(res.warnings));
  if (!res.ok) throw new Invalid(clean(res.errors), ctx.warnings);
  return {};
};

const CHECKS = {
  async tiers(ctx, m, path) {
    const value = strictJson(ctx, m, await readText(ctx, path, MAX_TIERS_BYTES, { dropBom: true }));
    const tiers = judge(ctx, () => m.parseTiers(value), own('TiersError', 'not a tiers file'));
    // the warnings quote entry names, so only their number is reported
    if (tiers.warnings.length) ctx.warnings.push(`${tiers.warnings.length} registry entry(ies) would be ignored: chainId or address not pinned`);
    const details = { registries: tiers.registries.length, verifiers: tiers.verifiers.length, vaults: tiers.vaults.length, rpcs: tiers.rpcs.length };
    return { details };
  },
  async deploy(ctx, m, path) {
    const value = strictJson(ctx, m, await readText(ctx, path, MAX_CONFIG_BYTES));
    return planVerdict(ctx, m.buildPlan(value));
  },
  async 'deploy-extensions'(ctx, m, path) {
    const text = await readText(ctx, path, MAX_CONFIG_BYTES, { dropBom: true });
    const value = judge(ctx, () => m.parseConfigText(text), own('Error', 'not a valid config'));
    return planVerdict(ctx, m.buildPlan(value, { now: ctx.now() }));
  },
  async 'commit-backup'(ctx, m, path) {
    permissionWarning(ctx, path);
    const text = await readText(ctx, path, m.MAX_BACKUP_BYTES);
    const b = m.publicView(judge(ctx, () => m.parseCommitBackup(text), own('CommitBackupError', 'not a commit backup')));
    // commitHash is left out on purpose: it is derived from the proof and may not be on chain yet
    return { details: { chainId: String(b.chainId), registry: b.registry, bondId: String(b.bondId), hunter: b.hunter } };
  },
  async 'canary-backup'(ctx, m, path) {
    permissionWarning(ctx, path);
    const text = await readText(ctx, path, MAX_CANARY_BYTES);
    strictJson(ctx, m, text); // duplicate keys
    const secret = judge(ctx, () => m.parseCanaryBackup(text), own('ClaimBuildError', 'not a canary backup'));
    if (secret.length < m.MIN_CANARY_SECRET) ctx.warnings.push(`the secret is shorter than ${m.MIN_CANARY_SECRET} bytes and may be guessable`);
    return {};
  },
  async 'claim-doc'(ctx, m, path) {
    const text = await readText(ctx, path, m.MAX_CLAIM_DOC_BYTES);
    judge(ctx, () => m.parseClaimDoc(text), own('ClaimDocError', 'not a claim document'));
    return {};
  },
  async 'release-manifest'(ctx, m, path) {
    const text = await readText(ctx, path, m.MAX_MANIFEST_BYTES);
    // the DUPLICATE message quotes the entry's name and version
    const manifest = judge(ctx, () => m.parseManifest(text), (e) => (e?.code === 'DUPLICATE'
      ? 'a JSON key or a release entry is listed twice'
      : own('ManifestError', 'not a release manifest')(e)));
    return { details: { entries: manifest.entries.length } };
  },
  async 'cert-manifest'(ctx, m, path) {
    const text = await readText(ctx, path, m.MAX_MANIFEST_CHARS);
    const describe = own('ManifestError', 'not a certificate manifest');
    const manifest = judge(ctx, () => m.parseManifest(text), describe);
    return { details: { entries: manifest.entries.length, manifestId: judge(ctx, () => m.manifestId(manifest), describe) } };
  },
  async anchor(ctx, m, path) {
    const text = await readText(ctx, path, m.MAX_ANCHOR_CHARS);
    // codes only: some anchor messages carry numbers read from the file
    const describe = (e) => (e?.name === 'AnchorError' ? `not a valid block anchor [${e.code}]` : 'not a valid block anchor');
    const anchor = judge(ctx, () => m.parseAnchor(text), describe);
    const r = judge(ctx, () => m.verifyAnchor(anchor, { trustedBlockHash: anchor?.from?.hash }), describe);
    if (!r.ok) throw new Invalid([`not a valid block anchor [${sanitizeLine(String(r.code), 30)}]`], ctx.warnings);
    ctx.warnings.push('not checked against a block hash you trust: the file only agrees with itself');
    return {};
  },
  async 'trust-policy'(ctx, m, path) {
    const text = await readText(ctx, path, m.MAX_POLICY_FILE_BYTES);
    const file = judge(ctx, () => m.parsePolicyFile(text), own('TrustPolicyError', 'not a trust policy'));
    ctx.warnings.push(...file.warnings.map((w) => w.text)); // fixed text: member names, never a value
    return {};
  },
  async evidence(ctx, m, path) {
    const describe = (e) => (e?.code ? `file system error (${e.code})` : String(e?.message || 'not an evidence bundle'));
    const v = judge(ctx, () => m.verifyBundle(path), describe);
    ctx.warnings.push('no recorded head was given, so a rebuilt bundle would look the same');
    // problem details and paths can name files found in the directory: report kinds and record numbers only
    if (!v.ok) throw new Invalid(v.problems.map((p) => `${p.kind}${p.seq ? ` (record ${p.seq})` : ''}`), ctx.warnings);
    return { details: { records: v.records.length, head: v.head } };
  },
  async schema(ctx, m, path, name) {
    if (/backup/.test(name)) permissionWarning(ctx, path);
    let schema;
    try {
      schema = m.parseStrictJson((await readText(ctx, join(ctx.root, SCHEMA_DIR, `${name}.schema.json`), MAX_SCHEMA_INPUT_BYTES)));
    } catch {
      throw new Unavailable(`unavailable: the ${name} schema could not be read`);
    }
    const value = strictJson(ctx, m, await readText(ctx, path, MAX_SCHEMA_INPUT_BYTES));
    let res;
    try {
      res = m.validate(schema, value);
    } catch {
      throw new Unavailable(`unavailable: the ${name} schema uses something the validator does not support`);
    }
    // the validator's paths and messages are built from the schema only
    if (!res.ok) throw new Invalid(res.errors.map((e) => sanitizeLine(`${e.path || '/'} ${e.keyword}: ${e.message}`, 300)), ctx.warnings);
    ctx.warnings.push('shape only: hashes, signatures and cross-field rules were not checked');
    return {};
  },
};

function schemaNames(root) {
  let files;
  try {
    files = readdirSync(join(root, SCHEMA_DIR));
  } catch {
    throw new Unavailable(`unavailable: ${SCHEMA_DIR} is not in this checkout`);
  }
  return files.filter((f) => f.endsWith('.schema.json')).map((f) => f.slice(0, -'.schema.json'.length)).sort();
}

/** Room for one usage error line. The list of schema names must fit in it whole, or say how many it left out. */
const USAGE_LINE_MAX = 2000;

/** The names for an error line: all of them while they fit, else as many as fit and a count, so a cut is never silent. */
function nameList(names, budget = USAGE_LINE_MAX - 200) {
  const shown = [];
  let used = 0;
  for (const n of names) {
    if (used + n.length + 2 > budget) break;
    shown.push(n);
    used += n.length + 2;
  }
  return shown.length === names.length ? shown.join(', ') : `${shown.join(', ')}, and ${names.length - shown.length} more in ${SCHEMA_DIR}`;
}

/* ------------------------------------------------------------------ CLI */

function parse(argv) {
  const options = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true, tokens: true });
  } catch (e) {
    throw new UsageError(e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'unknown option' : 'bad arguments (see --help)');
  }
  const seen = parsed.tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  return parsed;
}

/** `io.root`, `io.stat` and `io.now` exist for the tests; the CLI always uses its own checkout. */
export async function main(argv, io = {}) {
  const out = io.writeOut || ((l) => process.stdout.write(l + '\n'));
  const err = io.writeErr || ((l) => process.stderr.write(l + '\n'));
  const ctx = {
    root: io.root ?? resolve(dirname(fileURLToPath(import.meta.url)), '..'),
    stat: io.stat || statSync,
    now: io.now || (() => BigInt(Math.floor(Date.now() / 1000))),
    warnings: [],
  };
  let json = argv.includes('--json');
  let kind = null;
  try {
    const { values: flags, positionals } = parse(argv);
    json = !!flags.json;
    if (flags.help) {
      out(USAGE);
      return 0;
    }
    const [command, ...rest] = positionals;
    if (!Object.hasOwn(OWNERS, command ?? '')) throw new UsageError('expected a kind (see --help)');
    kind = command;
    if (rest.length !== (kind === 'schema' ? 2 : 1)) {
      throw new UsageError(kind === 'schema' ? 'schema takes a schema name and a file' : `${kind} takes exactly one ${kind === 'evidence' ? 'directory' : 'file'}`);
    }
    let name;
    if (kind === 'schema') {
      const names = schemaNames(ctx.root);
      name = rest[0];
      if (!names.includes(name)) throw new UsageError(`unknown schema name (one of: ${nameList(names)})`);
    }
    const owner = await loadOwners(ctx.root, kind);
    const { details } = await CHECKS[kind](ctx, owner, rest[rest.length - 1], name);
    if (json) out(JSON.stringify({ ok: true, kind, errors: [], warnings: ctx.warnings, ...(details ? { details } : {}) }));
    else {
      out(`valid: ${kind}${name ? ` ${name}` : ''}`);
      for (const [k, v] of Object.entries(details ?? {})) out(`  ${k}: ${v}`);
      for (const w of ctx.warnings) out(`WARNING: ${w}`);
      out('This says the file is well formed. It is not a check against a chain, or of any claim.');
    }
    return 0;
  } catch (e) {
    if (e instanceof Invalid) {
      if (json) out(JSON.stringify({ ok: false, kind, error: `invalid ${kind}`, errors: e.errors, warnings: e.warnings }));
      err(`invalid ${kind}:`);
      for (const m of e.errors) err(`  - ${m}`);
      for (const w of e.warnings) err(`WARNING: ${w}`);
      return 1;
    }
    const usage = e instanceof UsageError || e instanceof Unavailable;
    const message = usage ? sanitizeLine(e.message, USAGE_LINE_MAX) : `unexpected failure (${sanitizeLine(String(e?.code || e?.name || 'error'), 40)})`;
    if (json) out(JSON.stringify({ ok: false, error: message }));
    err('Error: ' + message);
    return usage ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
