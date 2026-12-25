// is-main.test.mjs - every command line tool runs when it is started, however its path was spelled, and none runs when imported.
// Run: node --test tools/is-main.test.mjs (no build and no network needed). Licence: MIT.
//
// The tools run from a temporary copy without build artifacts, so that nothing a tool does here can touch the checkout.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMain } from './lib/is-main.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * Tools whose entry guard still compares path strings: started through a symlink they print nothing and exit 0. Each has another owner
 * and is fixed there. A test below fails as soon as one of them is fixed (or gone) and still listed, so the list can only shrink.
 */
const SYMLINK_IGNORED = [
  'tools/popper-keeper.mjs',
  'tools/deploy-plan.mjs',
  'tools/target-probe.mjs',
  'tools/verify-deployment.mjs',
  'client/tools/pin-registry.mjs', // the same guard, the same owner as the four above
];
/** Scripts without any entry guard: they start through every path, but importing one runs it. Same rule: fixed means off the list. */
const RUNS_ON_IMPORT = [
  'client/tools/gen-abi.mjs',
  'client/tools/capture-fixture.mjs',
];

const files = ['tools', 'client/tools'].flatMap((dir) => readdirSync(join(ROOT, dir))
  .filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs')).sort().map((f) => `${dir}/${f}`));
const source = (f) => readFileSync(join(ROOT, f), 'utf8');
/** An entry point has a shebang line; client/tools/phase1.mjs, for one, is a module and has none. */
const tools = files.filter((f) => source(f).startsWith('#!'));

let work;
let repo;
before(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), 'popper-is-main-')));
  repo = join(work, 'repo');
  const skip = new Set(['test', 'e2e', 'css', 'node_modules']);
  for (const dir of ['tools', 'client']) cpSync(join(ROOT, dir), join(repo, dir), { recursive: true, filter: (p) => !(dirname(p) === join(ROOT, 'client') && skip.has(basename(p))) });
  symlinkSync(repo, join(work, 'linked-dir'));
  mkdirSync(join(work, 'bin'));
  mkdirSync(join(work, 'cwd'));
});
after(() => rmSync(work, { recursive: true, force: true }));

/** Run node in an empty directory; resolves to { code, out, err }. */
const node = (args, env = {}) => new Promise((res, rej) => {
  const p = spawn(process.execPath, args, { cwd: join(work, 'cwd'), env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
  let [out, err] = ['', ''];
  p.stdout.setEncoding('utf8').on('data', (d) => (out += d));
  p.stderr.setEncoding('utf8').on('data', (d) => (err += d));
  p.on('error', rej);
  p.on('close', (code) => res({ code, out, err }));
});

const UNKNOWN = '--no-such-flag';
/** The same tool started directly, through a symlinked directory, a symlinked file and a symlink without extension (an installed command). */
async function everyWay(f) {
  const file = join(work, 'bin', basename(f));
  const command = join(work, 'bin', basename(f, '.mjs'));
  symlinkSync(join(repo, f), file);
  symlinkSync(join(repo, f), command);
  const [direct, ...linked] = await Promise.all([join(repo, f), join(work, 'linked-dir', f), file, command].map((p) => node([p, UNKNOWN])));
  return { direct, linked };
}
const silent = { code: 0, out: '', err: '' };

test('every .mjs file is an entry point with a shebang line or a module that does not look at the command line', () => {
  assert.ok(tools.length >= 18, `only ${tools.length} entry points found`);
  for (const f of files.filter((x) => !tools.includes(x))) assert.doesNotMatch(source(f), /process\.argv/, `${f} reads the command line but has no shebang line`);
  for (const f of [...SYMLINK_IGNORED, ...RUNS_ON_IMPORT]) assert.ok(tools.includes(f), `${f} is listed as an exception but does not exist: remove it from the list`);
});

test('the published site (client/js and the pages) imports nothing from a tools directory', () => {
  const site = [...readdirSync(join(ROOT, 'client', 'js')).map((f) => `client/js/${f}`), 'client/index.html', 'client/badge.html'];
  for (const f of site) assert.doesNotMatch(source(f), /(?:from|import|src=)\s*\(?['"][^'"]*tools\//, f);
});

for (const f of tools) {
  const known = (list) => (list.includes(f) ? ' (known exception)' : '');
  test(`${f}: a symlink in its path changes nothing${known(SYMLINK_IGNORED)}`, async () => {
    const { direct, linked } = await everyWay(f);
    assert.ok(direct.code > 0, `exit ${direct.code} for an unknown flag`);
    assert.ok((direct.out + direct.err).trim() !== '', 'no output for an unknown flag');
    if (SYMLINK_IGNORED.includes(f)) {
      for (const r of linked) assert.deepEqual(r, silent, `${f} is fixed: remove it from SYMLINK_IGNORED`);
    } else {
      for (const r of linked) assert.deepEqual([r.code, r.out === '', r.err === ''], [direct.code, direct.out === '', direct.err === '']);
    }
  });

  test(`${f}: importing it runs nothing${known(RUNS_ON_IMPORT)}`, async () => {
    // another script imports it, and `node -e` does; neither has the tool as its main module
    const importer = join(work, 'cwd', basename(f) + '.importer.mjs');
    writeFileSync(importer, `await import(${JSON.stringify(pathToFileURL(join(repo, f)).href)});\n`);
    const runs = await Promise.all([[importer, UNKNOWN], ['--input-type=module', '-e', readFileSync(importer, 'utf8')]].map((args) => node(args)));
    if (RUNS_ON_IMPORT.includes(f)) assert.ok(runs.every((r) => r.code !== 0), `${f} is fixed: remove it from RUNS_ON_IMPORT`);
    else for (const r of runs) assert.deepEqual(r, silent);
  });
}

test('isMain compares real paths and answers false when there is nothing to compare', () => {
  const dir = join(work, 'unit');
  mkdirSync(join(dir, 'a b#%'), { recursive: true });
  const real = join(dir, 'a b#%', 'tool é.mjs');
  const url = pathToFileURL(real).href;
  writeFileSync(real, '');
  writeFileSync(join(dir, 'other.mjs'), '');
  symlinkSync(join(dir, 'a b#%'), join(dir, 'dir'));
  symlinkSync(real, join(dir, 'link.mjs'));
  symlinkSync('link.mjs', join(dir, 'command'));
  for (const p of [real, join(dir, 'dir', 'tool é.mjs'), join(dir, 'link.mjs'), join(dir, 'command'), relative(process.cwd(), real), relative(process.cwd(), join(dir, 'command'))]) {
    assert.equal(isMain(url, p), true, p);
  }
  // node --preserve-symlinks-main leaves the symlink in import.meta.url
  assert.equal(isMain(pathToFileURL(join(dir, 'link.mjs')).href, join(dir, 'link.mjs')), true);
  for (const p of [undefined, null, '', '-', join(dir, 'other.mjs'), dir, join(dir, 'gone.mjs'), 'gone.mjs', join(dir, 'a b#%', 'tool é')]) assert.equal(isMain(url, p), false, String(p));
  for (const u of [undefined, '', 'data:text/javascript,1', 'https://example.org/tool.mjs', '[eval1]']) assert.equal(isMain(u, real), false, String(u));

  // the file was moved or deleted after node had loaded it: the names still say which file it was
  unlinkSync(real);
  assert.equal(isMain(url, real), true);
  assert.equal(isMain(url, join(dir, 'other.mjs')), false);
  assert.equal(isMain(url, join(dir, 'link.mjs')), false); // a dangling symlink no longer leads anywhere
});

test('isMain takes process.argv[1] by default', () => {
  const saved = process.argv[1];
  try {
    process.argv[1] = fileURLToPath(import.meta.url);
    assert.equal(isMain(import.meta.url), true);
    process.argv.length = 1;
    assert.equal(isMain(import.meta.url), false);
  } finally {
    process.argv[1] = saved;
  }
});
