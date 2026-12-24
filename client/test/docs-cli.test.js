// docs-cli.test.js - docs/reference/cli.md must be what tools/gen-cli-docs.mjs produces today, every operator CLI must have a
// section that names every long option its argument parser accepts, and tools/README.md must list every tool with the audit
// wave docs/audit-prep.md gives it. Runs --help only: no forge build, no network. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIENT_TOOLS, COMMAND, findVolatile, generate, listTools, main } from '../../tools/gen-cli-docs.mjs';
import { EXTENSION_FIELDS } from '../js/ext-tx-export.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p) => readFileSync(join(root, ...p), 'utf8');
const committed = read('docs', 'reference', 'cli.md');
const tools = listTools(root);

/** The part of cli.md under one tool's heading. */
function section(doc, file) {
  const start = doc.indexOf(`\n## tools/${file}\n`);
  if (start === -1) return null;
  const end = doc.indexOf('\n## ', start + 1);
  return doc.slice(start, end === -1 ? undefined : end);
}

/* ---------------------------------------------------------------- what a tool's parser accepts */

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const quoted = (text) => [...text.matchAll(/'([^'\\]*)'/g)].map((m) => m[1]).filter((w) => NAME.test(w));

/** The text from the bracket at `open` to its partner. Quoted strings are skipped over. */
function block(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "'" || c === '"' || c === '`') {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++;
    } else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && --depth === 0) return src.slice(open, i + 1);
  }
  return src.slice(open);
}

/**
 * Long option names read out of a tool's source, for the ways tools here declare them. There is no shared parser, so this
 * knows the idioms. A tool with a new idiom fails the "finds what the help advertises" test below: teach it here.
 */
function acceptedFlags(source) {
  const src = source.split('\n').filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join('\n');
  const found = new Set();
  const add = (words) => words.forEach((w) => found.add(w));
  const blocks = (re) => [...src.matchAll(re)].map((m) => ({ m, text: block(src, m.index + m[0].length - 1) }));

  // parseArgs option objects: name: { type: 'string' }
  add([...src.matchAll(/(?:'([a-z][a-z0-9-]*)'|\b([a-z][a-z0-9]*))\s*:\s*\{\s*type:\s*'(?:string|boolean)'/g)].map((m) => m[1] || m[2]));
  // per-command tables: value: [...], bool: [...], flags: [...], required: [...], optional: [...]
  for (const b of blocks(/\b(?:value|bool|flags|required|optional)\s*:\s*\[/g)) add(quoted(b.text));
  // helper that builds such a row: spec(['pool', 'from'], ['pool'])
  for (const b of blocks(/\bspec\(\[/g)) add(quoted(b.text));
  // named lists: VALUE_FLAGS = new Set([...]), const VALUES = [...], const NET = [...]
  for (const b of blocks(/\b(?:[A-Za-z]*(?:_FLAGS|Flags)|FLAGS|VALUES|BOOLEANS|NET|CHECK|PREFLIGHT)\s*=\s*(?:new Set\()?\[/g)) add(quoted(b.text));
  // lists walked into an options object: for (const n of [...]) options[n] = ..., and [...].map((n) => [n, { type: ... }])
  for (const b of blocks(/\bfor \(const \w+ of \[/g)) if (/options\[/.test(src.slice(b.m.index, b.m.index + b.m[0].length + b.text.length + 40))) add(quoted(b.text));
  for (const b of blocks(/Object\.fromEntries\(\[/g)) if (/\{\s*type:/.test(src.slice(b.m.index, b.m.index + b.text.length + 120))) add(quoted(b.text));
  // lists spread into a set of names: new Set(['rpc', ..., ...Object.keys(X)])
  for (const b of blocks(/\bnames = new Set\(\[/g)) add(quoted(b.text));
  // object tables whose keys are flags (FLAGS, CREATE_FLAGS, POLICY_KEYS) or whose values are lists of flags
  for (const b of blocks(/\bconst (?:(?:[A-Z]+_)?FLAGS|POLICY_KEYS) = (?:Object\.freeze\()?\{/g)) {
    const lists = [...b.text.matchAll(/:\s*(\[\s*'[^\]]*\])/g)].map((m) => m[1]);
    if (/\{\s*type:/.test(b.text)) continue; // a parseArgs object, read above
    if (lists.length && !b.m[0].includes('POLICY_KEYS')) lists.forEach((l) => add(quoted(l)));
    else {
      const inner = b.text.slice(1, -1).replace(/\[[^\]]*\]/g, '[]');
      add([...inner.matchAll(/(?:^|[,{\n])\s*(?:'([a-z][a-z0-9-]*)'|([a-z][a-z0-9]*))\s*:/g)].map((m) => m[1] || m[2]));
    }
  }
  // hand-written loops: a === '--config', ['--help', '--json'].includes(a)
  add([...src.matchAll(/(?:===|!==|\bcase)\s*'--([a-z][a-z0-9-]*)'/g)].map((m) => m[1]));
  for (const m of src.matchAll(/\[((?:\s*'--[a-z0-9-]+',?)+\s*)\]\.includes\(/g)) add(quoted(m[1].replaceAll("'--", "'")));
  // VALUES.includes(name) || name === 'json'
  add([...src.matchAll(/\.includes\(name\) \|\| name === '([a-z][a-z0-9-]*)'/g)].map((m) => m[1]));
  // one flag per field of the extension actions, taken from the client's own table (popper-ext-tx)
  if (/Object\.values\(EXTENSION_FIELDS\)\.flat\(\)\.map\(flagOf\)/.test(src)) add(Object.values(EXTENSION_FIELDS).flat().map((f) => f.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())));
  // the shared parser in popper-claim-doc.mjs adds --json to whatever table it is given
  if (/^import \{[^}]*\bparseStrict\b[^}]*\} from '\.\/popper-claim-doc\.mjs'/m.test(src)) found.add('json');
  found.delete('help');
  return [...found].sort();
}

const names = (text, flag) => new RegExp(`--${flag}(?![a-z0-9-])`).test(text);

/**
 * Accepted but not named in the help. All in files another engineer owns right now, so the help is theirs to fix.
 * An entry that stops being true fails the test, so this cannot go stale.
 */
const UNDOCUMENTED = {
  // underwrite fund/deposit also take --asset (skips reading the asset from the pool)
  'popper-pools.mjs': ['asset'],
};

/** Long options a help text mentions that belong to another program, not to the tool's own parser. */
const OTHER_PROGRAMS = {
  'deploy-evidence.mjs': ['strict', 'rpc', 'rpc2'], // "verify-deployment --strict --json output", "probe with --rpc and --rpc2"
  'popper-anchor.mjs': ['block-hash', 'registry'], // "popper-cert.mjs verify ... --registry ... --block-hash"
  'popper-claim.mjs': ['proof-format'], // "popper-cli hunter commit --proof-format hex"
  'popper-config-check.mjs': ['head'], // "use deploy-evidence verify --head to detect a rewrite"
  'popper-doctor.mjs': ['check'], // "runs every generator with --check"
  'popper-cli.mjs': ['account'], // the printed cast command
  // "run node tools/verify-extension.mjs --kind ... --address ... --registry ... --rpc ... first", "popper-pools hunt reveal --backup"
  'popper-ext-tx.mjs': ['backup', 'kind', 'address', 'registry', 'rpc'],
  'popper-keeper.mjs': ['account'],
  'popper-pool-keeper.mjs': ['account'],
  'popper-pools.mjs': ['account'],
  'popper-verify.mjs': ['block'], // "cast code <registry> --block <certificate block>"
  'verify-deployment.mjs': ['slow'], // forge script --slow
};

/* ---------------------------------------------------------------- the reference */

test('docs/reference/cli.md is up to date', () => {
  assert.ok(generate(root) === committed, `docs/reference/cli.md is stale; run: ${COMMAND}`);
});

test('every operator CLI has a section', () => {
  assert.ok(tools.length >= 27, 'tool discovery found too few files');
  const onDisk = readdirSync(join(root, 'tools')).filter((f) => /^(?!gen-).*(?<!\.test)\.mjs$/.test(f)).sort();
  assert.deepEqual(tools, onDisk);
  for (const file of tools) assert.ok(section(committed, file), `no section for tools/${file}; run: ${COMMAND}`);
});

test('every long option a parser accepts is named in its section', () => {
  for (const file of tools) {
    const flags = acceptedFlags(read('tools', file));
    assert.ok(flags.length > 0, `no options found in the source of tools/${file}: teach acceptedFlags its parser`);
    const text = section(committed, file) ?? '';
    const missing = flags.filter((f) => !names(text, f));
    assert.deepEqual(missing, UNDOCUMENTED[file] ?? [], `tools/${file}: options missing from its help (then run: ${COMMAND})`);
  }
});

test('the option reader finds what the help advertises', () => {
  for (const file of tools) {
    const flags = new Set(acceptedFlags(read('tools', file)));
    const text = section(committed, file) ?? '';
    const advertised = [...new Set([...text.matchAll(/(?<![\w-])--([a-z][a-z0-9]*(?:-[a-z0-9]+)*)/g)].map((m) => m[1]))];
    const unknown = advertised.filter((f) => f !== 'help' && !flags.has(f) && !(OTHER_PROGRAMS[file] ?? []).includes(f));
    assert.deepEqual(unknown, [], `tools/${file}: the help names options acceptedFlags did not find in the source`);
  }
});

test('the option reader knows each parser idiom in use', () => {
  const has = (file, ...flags) => {
    const got = acceptedFlags(read('tools', file));
    for (const f of flags) assert.ok(got.includes(f), `${file}: --${f} not found`);
  };
  has('popper-pools.mjs', 'asset', 'role', 'require-active', 'rpc2', 'force');
  has('popper-tx.mjs', 'safe-address', 'commit-hash', 'min-shares-out', 'confirmations');
  has('popper-anchor.mjs', 'trusted-hash', 'from-block', 'json');
  has('popper-journal.mjs', 'soon-s', 'once');
  has('deploy-plan.mjs', 'config', 'json');
  has('target-probe.mjs', 'forced-inclusion-source', 'timeout-ms');
  has('build-manifest.mjs', 'check', 'clean-copy');
  assert.deepEqual(acceptedFlags("const x = { 'new-one': { type: 'string' } };\nif (a === '--other') {}\n// if (a === '--comment') {}"), ['new-one', 'other']);
});

test('the client/tools table has a row for every file there, and only those', () => {
  const files = readdirSync(join(root, 'client', 'tools')).filter((f) => f.endsWith('.mjs')).sort();
  assert.deepEqual(CLIENT_TOOLS.map((r) => r[0]).sort(), files, 'update CLIENT_TOOLS in tools/gen-cli-docs.mjs');
});

/* ---------------------------------------------------------------- the generator refuses what it must */

test('findVolatile catches what differs between machines', () => {
  for (const bad of ['see /home/someone/x', 'at (/tmp/a/b)', 'C:\\Users\\a', 'file:///x', 'built 2031-02-03', 'at 12:34:56', '\x1b[1mbold']) {
    assert.notDeepEqual(findVolatile(bad), [], JSON.stringify(bad));
  }
  assert.notDeepEqual(findVolatile('run on buildhost7', ['buildhost7']), []);
  assert.notDeepEqual(findVolatile('built in /srv2/co', ['/srv2/co']), []);
  for (const fine of ['docs/reference/cli.md', 'http on localhost', '<file | ->', 'popper-certificate/v1', './solvency-proof-<mode>-<block>.hex']) {
    assert.deepEqual(findVolatile(fine), [], fine);
  }
});

test('a machine or checkout with an ordinary name does not make the committed file look machine-dependent', () => {
  for (const name of ['localhost', 'build', 'node', 'popper', '/test', '/tools', '/deploy']) assert.deepEqual(findVolatile(committed, [name]), [], name);
});

function fixture(help, extra = '') {
  const dir = mkdtempSync(join(tmpdir(), 'popper-docs-'));
  mkdirSync(join(dir, 'tools', 'lib'), { recursive: true });
  writeFileSync(join(dir, 'tools', 'popper-x.mjs'), `#!/usr/bin/env node\n// popper-x.mjs - a fixture. Licence: MIT.\n${extra}\nprocess.stdout.write(${help});\n`);
  writeFileSync(join(dir, 'tools', 'popper-x.test.mjs'), 'process.exit(1);\n');
  writeFileSync(join(dir, 'tools', 'gen-y.mjs'), 'process.exit(1);\n');
  writeFileSync(join(dir, 'tools', 'lib', 'z.mjs'), 'process.exit(1);\n');
  return dir;
}

test('the generator adds subcommand help where it differs, and skips tests, generators and lib', () => {
  const dir = fixture("process.argv[2] === 'go' ? 'help of go\\n' : 'usage: node tools/popper-x.mjs <go|stay> [--n x]\\n'");
  try {
    assert.deepEqual(listTools(dir), ['popper-x.mjs']);
    const doc = generate(dir);
    assert.match(doc, /From the file's header comment: popper-x\.mjs - a fixture\./);
    assert.match(doc, /### popper-x\.mjs go\n\n```text\nhelp of go\n```/);
    assert.ok(!doc.includes('### popper-x.mjs stay'), 'same text as the top level is not repeated');
    assert.equal(generate(dir), doc, 'deterministic');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the generator fails on help that is machine-dependent, failing or noisy', () => {
  const cases = [
    ["'see /home/a/b\\n'", /absolute path/],
    ["'as of 2031-02-03\\n'", /a date/],
    ["'cwd ' + process.cwd().length + '\\n'", /differs between two environments/],
    ["'x\\n'", /exit 0/, 'process.stderr.write("warn");'],
    ["'x\\n'", /exit 0/, 'process.exitCode = 3;'],
    ["''", /exit 0/],
    ["'```\\n'", /code fence/],
  ];
  for (const [help, message, extra] of cases) {
    const dir = fixture(help, extra);
    try {
      assert.throws(() => generate(dir), message, help);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('gen-cli-docs arguments: --write, --check, and nothing unknown', () => {
  const dir = fixture("'usage: x\\n'");
  const err = [];
  const io = { root: dir, writeOut: () => {}, writeErr: (l) => err.push(l) };
  try {
    for (const argv of [[], ['--chek'], ['--write', '--check'], ['--private-key=0xSECRET']]) assert.equal(main(argv, io), 2, argv.join(' '));
    assert.ok(!err.join('\n').includes('SECRET'));
    assert.equal(main(['--check'], io), 1, 'a missing file is stale');
    assert.match(err.at(-1), /gen-cli-docs\.mjs --write/);
    assert.equal(main(['--write'], io), 0);
    assert.equal(main(['--check'], io), 0);
    writeFileSync(join(dir, 'docs', 'reference', 'cli.md'), 'edited by hand\n');
    assert.equal(main(['--check'], io), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- tools/README.md */

/** The rows of the first table in tools/README.md: tool name -> cells. */
function readmeRows() {
  const rows = new Map();
  for (const line of read('tools', 'README.md').split('\n')) {
    const m = /^\| `([a-z-]+\.mjs)` \|(.*)\|$/.exec(line);
    if (m && !rows.has(m[1])) rows.set(m[1], m[2].split('|').map((c) => c.trim()));
  }
  return rows;
}

test('tools/README.md has one row per tool, with an audit wave', () => {
  const rows = readmeRows();
  assert.deepEqual([...rows.keys()].sort(), tools, 'the table in tools/README.md and the files in tools/ differ: add or remove rows');
  for (const [file, cells] of rows) assert.match(cells.at(-1), /^(1|2|none)$/, `${file}: last column is the audit wave`);
});

test('tools/README.md agrees with docs/audit-prep.md about the tools it names per wave', () => {
  const rows = readmeRows();
  for (const line of read('docs', 'audit-prep.md').split('\n')) {
    const wave = /^\s*- \*\*Wave ([12]):\*\*/.exec(line);
    if (!wave) continue;
    for (const [, file] of line.matchAll(/`tools\/([a-z-]+\.mjs)`/g)) {
      assert.equal(rows.get(file)?.at(-1), wave[1], `docs/audit-prep.md puts tools/${file} in wave ${wave[1]}`);
    }
  }
});

test('tools/README.md names every option the reference is missing', () => {
  const readme = read('tools', 'README.md');
  for (const [file, flags] of Object.entries(UNDOCUMENTED)) {
    for (const flag of flags) assert.ok(readme.includes(`\`--${flag}\``), `tools/README.md must say that --${flag} of ${file} is not in the reference`);
  }
});

test('tools/README.md warns where a bad value does not exit 2', async () => {
  const { main: tx } = await import('../../tools/popper-tx.mjs');
  const code = await tx(['export', 'settle', '--bond', '0', '--registry', `0x${'1'.repeat(40)}`, '--chain', '1'], { writeOut: () => {}, writeErr: () => {} });
  assert.equal(/`popper-tx\.mjs export` exits `1`/.test(read('tools', 'README.md')), code === 1, `popper-tx export exit code is ${code}`);
});
