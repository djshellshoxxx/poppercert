#!/usr/bin/env node
// gen-cli-docs.mjs - write docs/reference/cli.md from the --help text of every operator CLI in tools/. It runs each tool with
// --help only (argument array, no shell, with a timeout) and quotes the output as it is. The tools are found by reading the
// directory, never from a list. It touches no network and no key; --write rewrites that one file and nothing else.
// The generator refuses text that would differ between machines (absolute paths, dates, output that changes with the
// working directory or home directory), so the committed file can be compared byte for byte (client/test/docs-cli.test.js).
// Exit codes: 0 = ok, 1 = stale or failed, 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/is-main.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const COMMAND = 'node tools/gen-cli-docs.mjs --write';
const DOC = join('docs', 'reference', 'cli.md');
const TIMEOUT_MS = 30_000;

export const USAGE = [
  'gen-cli-docs: write docs/reference/cli.md from the --help text of every operator CLI in tools/.',
  '',
  '  node tools/gen-cli-docs.mjs --write   regenerate the file',
  '  node tools/gen-cli-docs.mjs --check   exit 1 if the committed file is stale',
  '  node tools/gen-cli-docs.mjs --help    this text',
  '',
  'Exit codes: 0 = ok, 1 = stale or failed, 2 = usage.',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');

/**
 * The client/tools generators are described by hand and never run here: some of them write files when given an argument
 * they do not know. client/test/docs-cli.test.js fails if a file in client/tools/ has no row.
 * Columns: file, what, flags, needs, and what it writes (popper.mjs lists that one; the reference table leaves it out).
 */
export const CLIENT_TOOLS = Object.freeze([
  ['capture-fixture.mjs', 're-captures client/test/fixtures/getbond-anvil.json from a fresh local anvil', 'no flag captures; `--help`; anything else is refused', 'forge, cast, anvil, out/', 'the fixture when run with no flag'],
  ['gen-abi.mjs', 'writes client/js/registry-abi.js', 'no flag writes; `--check`; `--help`; anything else is refused', 'out/', 'client/js/registry-abi.js when run with no flag'],
  ['gen-extensions-abi.mjs', 'writes client/js/extensions-abi.js', 'no flag writes; `--check`; `--help`; anything else is refused', 'out-extensions/', 'client/js/extensions-abi.js when run with no flag'],
  ['gen-extensions-code.mjs', 'writes client/js/extensions-code.js', '`--write` or no flag writes; `--check`; `--help`; anything else is refused', 'out-extensions/', 'client/js/extensions-code.js with --write or no flag'],
  ['gen-interface.mjs', 'writes docs/reference/abi/*.abi.json and docs/reference/interface.md', '`--write`, `--check` or `--help`, exactly one', 'out/, out-extensions/', 'docs/reference/abi/*.abi.json and docs/reference/interface.md with --write'],
  ['gen-registry-code.mjs', 'writes client/js/registry-code.js', '`--write` or no flag writes; `--check`; `--help`; anything else is refused', 'out/', 'client/js/registry-code.js with --write or no flag'],
  ['gen-storage-layout.mjs', 'writes client/js/storage-layout.js', '`--write` or no flag writes; `--check`; `--help`; anything else is refused', 'forge', 'client/js/storage-layout.js with --write or no flag'],
  ['phase1.mjs', 'library used by verifier-codehashes.mjs', 'not a command', 'out/ when called', 'no file'],
  ['pin-registry.mjs', 'prints a tiers.json registry entry read from an endpoint; writes no file', '`--rpc`, `--registry` and optional flags such as `--report` and `--json` (see `--help`)', 'a node', 'no file'],
  ['verifier-codehashes.mjs', 'prints, checks or writes the verifier entries in client/tiers.json and client/js/phase1.js', 'no flag prints; `--check`; `--write`; `--help`; anything else is refused', 'out/, out-extensions/', 'client/tiers.json and client/js/phase1.js with --write'],
]);

/** Every operator CLI: tools/*.mjs that is not a test and not a generator (directories such as tools/lib are not files). */
export function listTools(root = ROOT) {
  return readdirSync(join(root, 'tools'), { withFileTypes: true })
    .filter((e) => !e.isDirectory() && e.name.endsWith('.mjs') && !e.name.endsWith('.test.mjs') && !e.name.startsWith('gen-'))
    .map((e) => e.name)
    .sort();
}

/** What in `text` would not be the same on another machine or another day. Empty when nothing was found. */
export function findVolatile(text, needles = []) {
  const found = [];
  for (const n of needles) {
    if (!n || n.length <= 3) continue;
    // A checkout at /tools must not match "client/tools", and a machine called "build" or "localhost" is just a word in the
    // help, so a bare name only counts when it has a digit in it.
    const isPath = /[\\/]/.test(n);
    if (!isPath && !/\d/.test(n)) continue;
    const literal = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?<![\\w.-])${literal}(?![\\w-])`).test(text)) found.push('a path or name of this machine');
  }
  if (/(^|[\s"'`(=:[<])\/(home|root|tmp|Users|var|usr|opt|etc|private|mnt|workspace|srv|github|runner)\//m.test(text)) found.push('an absolute path');
  if (/\b[A-Za-z]:\\|file:\/\//.test(text)) found.push('an absolute path');
  if (/\b(19|20)\d\d-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?![\d-])/.test(text)) found.push('a date');
  if (/\b([01]\d|2[0-3]):[0-5]\d:[0-5]\d\b/.test(text)) found.push('a time of day');
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(text)) found.push('a control character');
  return [...new Set(found)];
}

function run(root, file, args, { cwd, env }) {
  const r = spawnSync(process.execPath, [join(root, 'tools', file), ...args], { cwd, env, encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 1 << 20 });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '', failed: !!r.error };
}

/** The tool's --help, run twice from two places: it has to exit 0, say nothing on stderr and not depend on where it ran. */
function helpOf(root, file) {
  const path = process.env.PATH || '';
  const a = run(root, file, ['--help'], { cwd: root, env: { PATH: path, HOME: homedir(), TZ: 'UTC' } });
  const b = run(root, file, ['--help'], { cwd: tmpdir(), env: { PATH: path, HOME: tmpdir(), TZ: 'Pacific/Kiritimati', LANG: 'de_DE.UTF-8', COLUMNS: '40' } });
  if (a.failed || a.code !== 0 || a.stderr !== '' || a.stdout.trim() === '') {
    throw new Error(`${file} --help must exit 0 with text on stdout and nothing on stderr (exit ${a.code})`);
  }
  if (b.stdout !== a.stdout || b.code !== a.code) throw new Error(`${file} --help differs between two environments`);
  return a.stdout.replace(/\s+$/, '');
}

/** Subcommand words from the usage lines: `node tools/x.mjs claimant <create|topup>` gives "claimant", "claimant create", ... */
function subcommands(file, help) {
  const out = new Set();
  const words = (token) => {
    const m = /^<([a-z][a-z-]*(\|[a-z][a-z-]*)+)>$|^([a-z][a-z-]*)$/.exec(token || '');
    return m ? (m[1] ? m[1].split('|') : [m[3]]) : [];
  };
  for (const line of help.split('\n')) {
    const at = line.indexOf(`tools/${file} `);
    if (at === -1) continue;
    const [first, second] = line.slice(at + file.length + 7).trim().split(/\s+/);
    for (const a of words(first)) {
      out.add(a);
      for (const b of words(second)) out.add(`${a} ${b}`);
    }
  }
  return [...out];
}

/** First paragraph of the file's header comment, for tools whose help is only a usage line. */
function headerSummary(root, file) {
  const lines = readFileSync(join(root, 'tools', file), 'utf8').split('\n');
  const para = [];
  for (const line of lines.slice(lines[0].startsWith('#!') ? 1 : 0)) {
    if (!line.startsWith('// ') || line.trim() === '//') break;
    para.push(line.slice(3).trim());
  }
  return para.join(' ').replace(/\s*Licence: MIT\.$/, '');
}

const fence = (text) => {
  if (text.includes('```')) throw new Error('a help text contains a code fence');
  return ['```text', text, '```'];
};

/** The whole reference as a string. Reads the tools, writes nothing. */
export function generate(root = ROOT) {
  const out = [
    '<!-- Generated by tools/gen-cli-docs.mjs. Do not edit by hand. -->',
    '# Command line reference',
    '',
    'Generated file: do not edit it. Regenerate it after any change to a tool or its help text with',
    '',
    '```sh',
    COMMAND,
    '```',
    '',
    'Each section quotes what `node tools/<name> --help` prints. A help text that says nothing about audits does not mean the',
    'tool was audited. For which tool to reach for, what needs a node, what writes files and which audit wave a tool is in,',
    'see [tools/README.md](../../tools/README.md). A bond that has not been falsified is never proof that its claim is true.',
    '',
  ];
  const tools = listTools(root);
  for (const file of tools) {
    const help = helpOf(root, file);
    out.push(`## tools/${file}`, '');
    if (/^usage:/i.test(help)) {
      const summary = headerSummary(root, file);
      if (summary) out.push(`From the file's header comment: ${summary}`, '');
    }
    out.push(...fence(help), '');
    const seen = new Set([help]);
    for (const sub of subcommands(file, help)) {
      const r = run(root, file, [...sub.split(' '), '--help'], { cwd: root, env: { PATH: process.env.PATH || '', HOME: homedir(), TZ: 'UTC' } });
      const text = r.stdout.replace(/\s+$/, '');
      if (r.failed || r.code !== 0 || r.stderr !== '' || text === '' || seen.has(text)) continue;
      seen.add(text);
      out.push(`### ${file} ${sub}`, '', ...fence(text), '');
    }
  }
  out.push(
    '## client/tools (generators and helpers)',
    '',
    'This table is written by hand (in tools/gen-cli-docs.mjs). Nothing runs these to build this file, and you should not try',
    'an unknown flag on them to see what happens.',
    '',
    '| file in client/tools | what it does | flags | needs |',
    '|---|---|---|---|',
    ...CLIENT_TOOLS.map(([f, what, flags, needs]) => `| ${f} | ${what} | ${flags} | ${needs} |`),
    '',
  );
  const text = out.join('\n');
  const volatile = findVolatile(text, [root, homedir(), tmpdir(), hostname()]);
  if (volatile.length) throw new Error(`the reference would not be reproducible, it contains ${volatile.join(' and ')}`);
  return text;
}

export function main(argv, io = {}) {
  const out = io.writeOut || ((l) => process.stdout.write(l + '\n'));
  const err = io.writeErr || ((l) => process.stderr.write(l + '\n'));
  const root = io.root || ROOT;
  if (argv.length !== 1 || !['--write', '--check', '--help'].includes(argv[0])) {
    err('Error: expected exactly one of --write, --check or --help');
    return 2;
  }
  if (argv[0] === '--help') {
    out(USAGE);
    return 0;
  }
  try {
    const text = generate(root);
    const path = join(root, DOC);
    if (argv[0] === '--write') {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
      out(`wrote docs/reference/cli.md (${listTools(root).length} tools)`);
      return 0;
    }
    let current = null;
    try {
      current = readFileSync(path, 'utf8');
    } catch {
      /* a missing file is a stale file */
    }
    if (current !== text) {
      err(`docs/reference/cli.md is stale; run: ${COMMAND}`);
      return 1;
    }
    out('docs/reference/cli.md is up to date');
    return 0;
  } catch (e) {
    err(`Error: ${String(e?.message || 'failed').split('\n')[0].slice(0, 300)}`);
    return 1;
  }
}

if (isMain(import.meta.url)) process.exitCode = main(process.argv.slice(2));
