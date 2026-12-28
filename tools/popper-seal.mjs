#!/usr/bin/env node
// popper-seal.mjs - zero-dependency, offline CLI for sealing and unsealing Popper secret backup files
// (popper-commit-backup/v1, popper-canary-secret/v1, popper-hunt-backup/v1) into popper-sealed-backup/v1
// using scrypt + AES-256-GCM with header-bound AAD.
//
// Security rules:
//   - Offline only: no network, no RPC, no signing, no wallet keys.
//   - Passphrases are read ONLY from --passphrase-file or --passphrase-fd, NEVER from command-line flags.
//   - Refuses symlinks, pipes, FIFOs, devices, and directories for --in and --passphrase-file.
//   - Output files (--out) are always create-only (O_CREAT | O_EXCL | O_NOFOLLOW, mode 0600); never overwritten.
//   - Never prints plaintext backup contents, secret, proof, salt, or passphrase to stdout or stderr.
//   - Zeroizes passphrase, derived key, and plaintext buffers in finally blocks.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs';
import { sanitizeLine } from '../client/js/format.js';
import { UNEXPECTED_ARGUMENT, unknownToken } from './lib/args.mjs';
import { ignoreClosedOutput } from './lib/closed-output.mjs';
import { isMain } from './lib/is-main.mjs';
import {
  DEFAULT_SCRYPT,
  inspectSealed,
  MAX_PASSPHRASE_BYTES,
  MAX_PLAINTEXT_BYTES,
  MAX_SEALED_BYTES,
  RECOGNIZED_BACKUP_SCHEMAS,
  SEALED_CIPHER,
  SEALED_SCHEMA,
  sealBackup,
  SealError,
  unsealBackup,
} from './lib/seal.mjs';

export const AUDIT_NOTE = 'In no audit wave: needs an owner decision before real use.';
const MIN_RECOMMENDED_PASSPHRASE_CHARS = 12;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

export class CliError extends Error {
  constructor(message, code = 'ERROR') {
    super(message);
    this.name = 'CliError';
    this.code = code;
  }
}

const COMMANDS = Object.freeze({
  seal: { allowed: ['in', 'out', 'passphrase-file', 'passphrase-fd'], required: ['in', 'out'], needsPassphrase: true },
  unseal: { allowed: ['in', 'out', 'passphrase-file', 'passphrase-fd'], required: ['in', 'out'], needsPassphrase: true },
  inspect: { allowed: ['in'], required: ['in'], needsPassphrase: false },
});

const VALUE_FLAGS = new Set(['in', 'out', 'passphrase-file', 'passphrase-fd']);
const BOOL_FLAGS = new Set(['json', 'help']);
const FORBIDDEN_SECRET_FLAGS = new Set(['passphrase', 'password', 'secret', 'private-key', 'mnemonic', 'seed']);

export const USAGE = [
  'popper-seal - offline authenticated encryption for Popper secret backups (scrypt + AES-256-GCM).',
  '',
  'Usage:',
  '  node tools/popper-seal.mjs seal    --in <backup.json> --out <sealed.json> (--passphrase-file <file> | --passphrase-fd <n>) [--json]',
  '  node tools/popper-seal.mjs unseal  --in <sealed.json> --out <backup.json> (--passphrase-file <file> | --passphrase-fd <n>) [--json]',
  '  node tools/popper-seal.mjs inspect --in <sealed.json> [--json]',
  '',
  `Supported backup schemas: ${RECOGNIZED_BACKUP_SCHEMAS.join(', ')}`,
  `Sealed envelope schema:   ${SEALED_SCHEMA} (${SEALED_CIPHER}, default scrypt N=${DEFAULT_SCRYPT.N}, r=${DEFAULT_SCRYPT.r}, p=${DEFAULT_SCRYPT.p})`,
  '',
  'Security rules:',
  '  - Passphrases are NEVER accepted as command-line arguments; use --passphrase-file (mode 0600) or --passphrase-fd <n>.',
  '  - At most one trailing newline (LF or CRLF) is stripped from the passphrase input; empty passphrases are refused.',
  '  - --in and --passphrase-file must be regular files (no symlinks, pipes, FIFOs, devices, or directories).',
  '  - --out is create-only with mode 0600 and will never overwrite an existing file.',
  '  - inspect checks sealed envelope structure, KDF bounds, and innerSchema offline without needing a passphrase.',
  '  - Plaintext backup contents, secrets, proofs, salts, and passphrases are never printed to stdout or stderr.',
  '',
  'Options:',
  '  --json      Print one compact JSON object on stdout',
  '  --help, -h  Print this usage text and exit 0',
  '',
  'Exit codes: 0 = ok, 1 = crypto, validation, or file error, 2 = CLI usage error.',
  AUDIT_NOTE,
].join('\n');

/* ------------------------------------------------------------------ argument parsing */

/**
 * Strictly parse argv without ever echoing flag values or unknown positional arguments.
 * Rejects secret-bearing flags (--passphrase, --password, --secret, --private-key, --mnemonic, --seed),
 * unknown flags, duplicate flags, and stray positionals with UsageError (exit 2).
 */
export function parseArgs(argv) {
  const out = { command: null, flags: {}, json: false, help: false };
  let i = 0;

  if (argv.length > 0 && !String(argv[0]).startsWith('-')) {
    const cmd = String(argv[0]);
    if (!Object.hasOwn(COMMANDS, cmd)) {
      throw new UsageError('unknown command; expected seal, unseal, or inspect');
    }
    out.command = cmd;
    i = 1;
  }

  const seen = new Set();
  for (; i < argv.length; i++) {
    const token = String(argv[i]);
    if (token === '-h') {
      if (seen.has('help')) throw new UsageError('duplicate flag: --help');
      seen.add('help');
      out.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      throw new UsageError(UNEXPECTED_ARGUMENT);
    }
    const eq = token.indexOf('=');
    const key = eq === -1 ? token.slice(2) : token.slice(2, eq);

    if (FORBIDDEN_SECRET_FLAGS.has(key)) {
      throw new UsageError('passphrases and secrets are never accepted on the command line; use --passphrase-file or --passphrase-fd');
    }
    if (BOOL_FLAGS.has(key)) {
      if (eq !== -1) throw new UsageError(`--${key} does not take a value`);
      if (seen.has(key)) throw new UsageError(`duplicate flag: --${key}`);
      seen.add(key);
      out[key] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(key)) {
      throw new UsageError(`unknown argument${unknownToken(token, i + 1)}`);
    }
    if (seen.has(key)) throw new UsageError(`duplicate flag: --${key}`);
    seen.add(key);

    let val;
    if (eq !== -1) {
      val = token.slice(eq + 1);
    } else {
      if (i + 1 >= argv.length) throw new UsageError(`missing value for --${key}`);
      val = String(argv[++i]);
      if (val === '-h' || val.startsWith('--')) throw new UsageError(`missing value for --${key}`);
    }
    if (val === '' || val.includes('\0')) throw new UsageError(`invalid or empty value for --${key}`);
    out.flags[key] = val;
  }

  if (out.help) return out;

  if (out.command === null) {
    throw new UsageError('a command is required: seal, unseal, or inspect (see --help)');
  }
  const spec = COMMANDS[out.command];
  for (const name of Object.keys(out.flags)) {
    if (!spec.allowed.includes(name)) throw new UsageError(`--${name} is not valid for "${out.command}"`);
  }
  for (const name of spec.required) {
    if (out.flags[name] === undefined) throw new UsageError(`--${name} is required for "${out.command}"`);
  }
  if (spec.needsPassphrase) {
    const hasFile = out.flags['passphrase-file'] !== undefined;
    const hasFd = out.flags['passphrase-fd'] !== undefined;
    if (hasFile === hasFd) {
      throw new UsageError(`give exactly one of --passphrase-file or --passphrase-fd for "${out.command}"`);
    }
    if (hasFd) {
      const rawFd = out.flags['passphrase-fd'].trim();
      if (!/^(?:0|[1-9][0-9]{0,5})$/.test(rawFd)) {
        throw new UsageError('--passphrase-fd must be a non-negative integer file descriptor');
      }
      const fdNum = Number(rawFd);
      if (fdNum === 1 || fdNum === 2) {
        throw new UsageError('--passphrase-fd must be a readable file descriptor (0 or >= 3)');
      }
      out.flags['passphrase-fd'] = fdNum;
    }
  }
  for (const pathFlag of ['in', 'out', 'passphrase-file']) {
    if (out.flags[pathFlag] === '-') {
      throw new UsageError(`--${pathFlag} must be a regular file path, not "-"`);
    }
  }

  return out;
}

/* ------------------------------------------------------------------ safe file I/O */

/**
 * Open a regular file without following symlinks or blocking on FIFOs, enforce maxBytes BEFORE allocating
 * memory, warn if group/other permissions are set, and read its exact bytes.
 */
function readRegularFile(path, maxBytes, label, warnings) {
  let fd;
  let buf = null;
  try {
    if (!constants.O_NOFOLLOW) {
      const lst = lstatSync(path);
      if (lst.isSymbolicLink()) {
        throw new CliError(`${label} is a symlink; refusing to follow symlinks`, 'SYMLINK');
      }
    }
    const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0);
    fd = openSync(path, openFlags);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new CliError(`${label} is not a regular file (symlinks, pipes, FIFOs, devices, and directories are refused)`, 'NOT_FILE');
    }
    if (st.size > maxBytes) {
      throw new CliError(`${label} exceeds maximum size of ${maxBytes} bytes`, 'TOO_LARGE');
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      warnings.push(`WARNING: ${label} is readable or writable by group or others; restrict with chmod 600.`);
    }
    buf = Buffer.alloc(st.size + 1);
    let total = 0;
    while (total < buf.length) {
      const got = readSync(fd, buf, total, buf.length - total, null);
      if (got === 0) break;
      total += got;
    }
    if (total > maxBytes) {
      throw new CliError(`${label} exceeds maximum size of ${maxBytes} bytes`, 'TOO_LARGE');
    }
    if (total !== st.size) {
      throw new CliError(`${label} changed while being read; retry`, 'FILE');
    }
    const out = Buffer.allocUnsafe(total);
    buf.copy(out, 0, 0, total);
    return out;
  } catch (e) {
    if (e instanceof CliError) throw e;
    if (e?.code === 'ELOOP') {
      throw new CliError(`${label} is a symlink; refusing to follow symlinks`, 'SYMLINK');
    }
    throw new CliError(`cannot read ${label} (${sanitizeLine(String(e?.code || 'error'), 20)})`, 'FILE');
  } finally {
    if (buf) buf.fill(0);
    if (fd !== undefined) closeSync(fd);
  }
}

/** Read a passphrase from an already-open file descriptor (e.g. 0 for stdin, or 3) with a strict byte cap. */
function readPassphraseFd(fd, warnings) {
  let st;
  try {
    st = fstatSync(fd);
  } catch (e) {
    throw new CliError(`cannot read --passphrase-fd (${sanitizeLine(String(e?.code || 'error'), 20)})`, 'FILE');
  }
  if (st.isDirectory()) {
    throw new CliError('--passphrase-fd points to a directory', 'NOT_FILE');
  }
  if (st.isFile()) {
    if (st.size > MAX_PASSPHRASE_BYTES) {
      throw new CliError(`--passphrase-fd exceeds maximum size of ${MAX_PASSPHRASE_BYTES} bytes`, 'TOO_LARGE');
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      warnings.push('WARNING: --passphrase-fd points to a file readable or writable by group or others; restrict with chmod 600.');
    }
  }
  const buf = Buffer.alloc(MAX_PASSPHRASE_BYTES + 1);
  let total = 0;
  try {
    while (total < buf.length) {
      const got = readSync(fd, buf, total, buf.length - total, null);
      if (got === 0) break;
      total += got;
    }
    if (total > MAX_PASSPHRASE_BYTES) {
      throw new CliError(`--passphrase-fd exceeds maximum size of ${MAX_PASSPHRASE_BYTES} bytes`, 'TOO_LARGE');
    }
    const out = Buffer.allocUnsafe(total);
    buf.copy(out, 0, 0, total);
    return out;
  } catch (e) {
    if (e instanceof CliError) throw e;
    throw new CliError(`cannot read --passphrase-fd (${sanitizeLine(String(e?.code || 'error'), 20)})`, 'FILE');
  } finally {
    buf.fill(0);
  }
}

/** Trim at most one trailing LF or CRLF directly on raw bytes (never converts the passphrase to a JS string). */
function trimOneTrailingNewline(buf) {
  let end = buf.length;
  if (end > 0 && buf[end - 1] === 0x0a) {
    end -= 1;
    if (end > 0 && buf[end - 1] === 0x0d) {
      end -= 1;
    }
  }
  return buf.subarray(0, end);
}

/** Count UTF-8 code points in a Buffer without allocating an immutable JS string. */
function utf8CharCount(buf) {
  let count = 0;
  for (let i = 0; i < buf.length; i++) {
    if ((buf[i] & 0xc0) !== 0x80) count++;
  }
  return count;
}

/** Read, trim, and validate passphrase bytes into an owned Buffer that the caller MUST zeroize in finally. */
function readPassphrase(flags, warnings, { warnShort = false } = {}) {
  const raw = flags['passphrase-file'] !== undefined
    ? readRegularFile(flags['passphrase-file'], MAX_PASSPHRASE_BYTES, '--passphrase-file', warnings)
    : readPassphraseFd(flags['passphrase-fd'], warnings);
  const trimmed = trimOneTrailingNewline(raw);
  if (trimmed.length === 0) {
    raw.fill(0);
    throw new CliError('passphrase must not be empty', 'EMPTY_PASSPHRASE');
  }
  if (warnShort && utf8CharCount(trimmed) < MIN_RECOMMENDED_PASSPHRASE_CHARS) {
    warnings.push(`WARNING: passphrase is shorter than ${MIN_RECOMMENDED_PASSPHRASE_CHARS} characters; consider using a longer passphrase.`);
  }
  return { raw, trimmed };
}

/** Fast non-authoritative existence check before running scrypt; writeNewSecretFile enforces O_CREAT | O_EXCL atomically. */
function assertOutNotPresent(outPath) {
  try {
    lstatSync(outPath);
  } catch (e) {
    if (e?.code === 'ENOENT') return;
    return;
  }
  throw new CliError('--out already exists and will not be overwritten; choose a new path', 'EEXIST');
}

/** Create-only atomic file write with explicit mode 0600 and fchmodSync(fd, 0o600). */
function writeNewSecretFile(outPath, data) {
  let fd;
  let created = false;
  try {
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0);
    fd = openSync(outPath, flags, 0o600);
    created = true;
    if (process.platform !== 'win32') {
      fchmodSync(fd, 0o600);
    }
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    let written = 0;
    while (written < buf.length) {
      written += writeSync(fd, buf, written, buf.length - written);
    }
  } catch (e) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch (_) { /* ignore */ }
      fd = undefined;
    }
    if (created) {
      try { unlinkSync(outPath); } catch (_) { /* ignore */ }
    }
    if (e?.code === 'EEXIST') {
      throw new CliError('--out already exists and will not be overwritten; choose a new path', 'EEXIST');
    }
    if (e?.code === 'ELOOP') {
      throw new CliError('--out is a symlink and will not be written through', 'SYMLINK');
    }
    throw new CliError(`cannot write --out (${sanitizeLine(String(e?.code || 'error'), 20)})`, 'FILE');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/* ------------------------------------------------------------------ subcommands */

function runSeal(flags, env) {
  const warnings = [];
  assertOutNotPresent(flags.out);
  let plainBytes = null;
  let pass = null;
  try {
    plainBytes = readRegularFile(flags.in, MAX_PLAINTEXT_BYTES, '--in', warnings);
    pass = readPassphrase(flags, warnings, { warnShort: true });
    const sealed = sealBackup(plainBytes, pass.trimmed, env.kdf ? { kdf: env.kdf } : {});
    writeNewSecretFile(flags.out, sealed.json);
    return {
      ok: true,
      command: 'seal',
      schema: SEALED_SCHEMA,
      innerSchema: sealed.innerSchema,
      cipher: sealed.cipher,
      kdf: sealed.kdf,
      ciphertextBytes: sealed.ciphertextBytes,
      warnings,
      lines: [
        `Sealed ${sealed.innerSchema} backup (${SEALED_SCHEMA}, ${SEALED_CIPHER}, scrypt N=${sealed.kdf.N} r=${sealed.kdf.r} p=${sealed.kdf.p}).`,
        `Wrote sealed backup to --out (mode 0600, ${sealed.ciphertextBytes} encrypted bytes).`,
        ...warnings,
        AUDIT_NOTE,
      ],
    };
  } finally {
    if (plainBytes) plainBytes.fill(0);
    if (pass) pass.raw.fill(0);
  }
}

function runUnseal(flags) {
  const warnings = [];
  assertOutNotPresent(flags.out);
  let sealedBytes = null;
  let pass = null;
  let unsealed = null;
  try {
    sealedBytes = readRegularFile(flags.in, MAX_SEALED_BYTES, '--in', warnings);
    pass = readPassphrase(flags, warnings, { warnShort: false });
    unsealed = unsealBackup(sealedBytes, pass.trimmed);
    writeNewSecretFile(flags.out, unsealed.plaintext);
    return {
      ok: true,
      command: 'unseal',
      schema: SEALED_SCHEMA,
      innerSchema: unsealed.innerSchema,
      bytes: unsealed.bytesLength,
      warnings,
      lines: [
        `Unsealed ${unsealed.innerSchema} backup (${unsealed.bytesLength} bytes, integrity verified).`,
        'Wrote plaintext backup to --out (mode 0600; keep secret and restrict access).',
        ...warnings,
        AUDIT_NOTE,
      ],
    };
  } finally {
    if (sealedBytes) sealedBytes.fill(0);
    if (pass) pass.raw.fill(0);
    if (unsealed && unsealed.plaintext) unsealed.plaintext.fill(0);
  }
}

function runInspect(flags) {
  const warnings = [];
  const sealedBytes = readRegularFile(flags.in, MAX_SEALED_BYTES, '--in', warnings);
  const meta = inspectSealed(sealedBytes);
  return {
    ok: true,
    command: 'inspect',
    ...meta,
    warnings,
    lines: [
      `Sealed backup: ${meta.schema}`,
      `  innerSchema: ${meta.innerSchema}`,
      `  cipher:      ${meta.cipher} (iv ${meta.ivBytes} B, tag ${meta.tagBytes} B, ciphertext ${meta.ciphertextBytes} B)`,
      `  kdf:         ${meta.kdf.name} (N=${meta.kdf.N}, r=${meta.kdf.r}, p=${meta.kdf.p}, keylen=${meta.kdf.keylen}, salt ${meta.kdf.saltBytes} B)`,
      'Offline structure check passed; passphrase and ciphertext authentication were not verified (use unseal to verify and decrypt).',
      ...warnings,
      AUDIT_NOTE,
    ],
  };
}

/* ------------------------------------------------------------------ entrypoint */

function safeErrorMessage(e) {
  if (e instanceof UsageError || e instanceof CliError || e instanceof SealError) {
    return e.message;
  }
  return `failed (${sanitizeLine(String(e?.code || e?.name || 'error'), 40)})`;
}

export async function main(argv, io = {}) {
  const env = {
    out: io.writeOut || ((line) => process.stdout.write(line + '\n')),
    err: io.writeErr || ((line) => process.stderr.write(line + '\n')),
    kdf: io.kdf || null,
  };
  const json = argv.includes('--json');
  try {
    const parsed = parseArgs(argv);
    if (parsed.help) {
      env.out(USAGE);
      return 0;
    }
    let result;
    if (parsed.command === 'seal') result = runSeal(parsed.flags, env);
    else if (parsed.command === 'unseal') result = runUnseal(parsed.flags);
    else result = runInspect(parsed.flags);

    const { lines, ...payload } = result;
    if (json) env.out(JSON.stringify(payload));
    else for (const line of lines) env.out(line);
    return 0;
  } catch (e) {
    const message = sanitizeLine(safeErrorMessage(e), 400);
    if (json) env.out(JSON.stringify({ ok: false, error: message }));
    env.err('Error: ' + message);
    return e instanceof UsageError ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  ignoreClosedOutput();
  main(process.argv.slice(2)).then(
    (code) => void (process.exitCode = code),
    (e) => {
      process.stderr.write('Error: ' + sanitizeLine(String(e?.code || e?.name || 'error'), 40) + '\n');
      process.exitCode = 1;
    },
  );
}
