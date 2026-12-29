#!/usr/bin/env node
// popper-doctor.mjs - READ-ONLY. Is this checkout and toolchain in the state the runbook expects? Looks at the Node and Foundry
// versions, the installed JS dependencies, the build artifacts, every generator's --check and (with --base) the frozen sources.
// It never installs, builds, fetches or changes anything in the checkout. Child processes get an argument array, no shell, a
// timeout and a small environment with no RPC or key variables. Forge output is pointed at a temporary copy of out/ and cache/,
// because `forge inspect` (used by one generator) would otherwise rewrite artifacts in place.
// A clean report says the tooling is in order. It says nothing about whether the contracts or any claim are correct.
// Exit codes: 0 = no check failed, 1 = a check failed or the run broke, 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { sanitizeLine } from '../client/js/format.js';
import { isMain } from './lib/is-main.mjs';

export const MIN_NODE_MAJOR = 22;
export const AUDIT_NOTE = 'In no audit wave: needs an owner decision before real use.';
export const FROZEN_PATHS = Object.freeze(['src', 'lib', 'foundry.toml', 'remappings.txt']);
const CI_FILE = '.github/workflows/ci.yml';
const NPM_CI = 'npm ci --ignore-scripts --no-audit --no-fund';
const BUILD = 'forge build';
const BUILD_EXT = 'FOUNDRY_PROFILE=extensions forge build';
const SHORT_TIMEOUT_MS = 30_000;
const GEN_TIMEOUT_MS = 300_000;

/** The generators this checkout is expected to have. Anything else named client/tools/gen-*.mjs is discovered and run too. */
export const GENERATORS = Object.freeze([
  { path: 'client/tools/gen-abi.mjs', needs: ['out'], fix: 'node client/tools/gen-abi.mjs' },
  { path: 'client/tools/gen-storage-layout.mjs', needs: ['forge', 'out'], fix: 'node client/tools/gen-storage-layout.mjs --write' },
  { path: 'client/tools/gen-extensions-abi.mjs', needs: ['out-extensions'], fix: 'node client/tools/gen-extensions-abi.mjs' },
  { path: 'client/tools/gen-extensions-code.mjs', needs: ['out-extensions'], fix: 'node client/tools/gen-extensions-code.mjs --write' },
  { path: 'client/tools/verifier-codehashes.mjs', needs: ['out', 'out-extensions'], fix: 'node client/tools/verifier-codehashes.mjs --write' },
  { path: 'client/tools/gen-registry-code.mjs', needs: ['out'], fix: 'node client/tools/gen-registry-code.mjs --write' },
  { path: 'client/tools/gen-interface.mjs', needs: ['out', 'out-extensions'], fix: 'node client/tools/gen-interface.mjs --write' },
  { path: 'sdk/gen-surface.mjs', needs: [], fix: 'node sdk/gen-surface.mjs --write' },
  // Never suggest --write here: the manifest pins the frozen build, so a mismatch means the build is wrong, not the pin.
  { path: 'tools/build-manifest.mjs', needs: ['out'], fix: 'forge clean && forge build && node tools/build-manifest.mjs --check' },
  { path: 'tools/gen-cli-docs.mjs', needs: [], fix: 'node tools/gen-cli-docs.mjs --write' },
  { path: 'tools/gen-vectors.mjs', needs: [], fix: 'node tools/gen-vectors.mjs --write' },
]);

export const USAGE = [
  'popper-doctor: is this checkout and toolchain ready? Read-only: installs, builds, fetches and changes nothing.',
  '',
  '  node tools/popper-doctor.mjs [--base <git ref>] [--json]',
  '',
  '  --base  also check that src/, lib/, foundry.toml and remappings.txt are unchanged against this ref (committed or not)',
  '  --json  one JSON object: {ok, checks: [{id, status, reason, fix}], note}',
  '',
  `Checks: Node ${MIN_NODE_MAJOR} or later; forge, cast and anvil on PATH; forge at the version pinned in ${CI_FILE};`,
  'JS dependencies at the locked versions; an artifact for every .sol file under src/ and extensions/ (presence only);',
  'and --check on every generator found, including the build manifest (frozen registry hash and compiler settings).',
  'Each check is PASS, FAIL or SKIPPED, with the command that fixes a FAIL. SKIPPED is not a pass: read the reason.',
  'It does not run any tests, and a clean report says nothing about whether the contracts are correct.',
  'Exit codes: 0 = no check failed, 1 = a check failed or the run broke, 2 = usage.',
  '',
  AUDIT_NOTE,
].join('\n');

class UsageError extends Error {}

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/~^@{}-]{0,199}$/;

function parse(argv) {
  const options = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, base: { type: 'string' } };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: false, strict: true, tokens: true });
  } catch (e) {
    throw new UsageError(e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'unknown option' : 'bad arguments (see --help)');
  }
  const seen = parsed.tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  const { base } = parsed.values;
  if (base !== undefined && !REF_RE.test(base)) throw new UsageError('--base must be a git branch, tag or commit id');
  return parsed.values;
}

/** Only what a tool needs to start. Nothing that could hold an RPC URL, a key or a Foundry override is passed on. */
export function childEnv(source, extra = {}) {
  const env = {};
  for (const k of ['PATH', 'HOME', 'TMPDIR', 'SystemRoot']) if (typeof source[k] === 'string') env[k] = source[k];
  return { ...env, LANG: 'C', NO_COLOR: '1', FOUNDRY_OFFLINE: 'true', GIT_OPTIONAL_LOCKS: '0', ...extra };
}

/** Default runner: {code, stdout, error: null | 'missing' | 'too large' | 'timeout' | 'failed'}. */
export function runChild(cmd, args, { cwd, env, timeoutMs }) {
  return new Promise((done) => {
    execFile(cmd, args, { cwd, env, timeout: timeoutMs, maxBuffer: 1 << 22, encoding: 'utf8', shell: false }, (err, stdout) => {
      if (!err) return done({ code: 0, stdout, error: null });
      if (err.code === 'ENOENT') return done({ code: null, stdout: '', error: 'missing' });
      // Before `killed`: Node kills the child when its output outgrows maxBuffer, which is not a timeout.
      if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return done({ code: null, stdout: '', error: 'too large' });
      if (err.killed) return done({ code: null, stdout: '', error: 'timeout' });
      return done({ code: typeof err.code === 'number' ? err.code : null, stdout: stdout || '', error: typeof err.code === 'number' ? null : 'failed' });
    });
  });
}

const pass = (id, reason) => ({ id, status: 'PASS', reason, fix: null });
const fail = (id, reason, fix) => ({ id, status: 'FAIL', reason, fix });
const skip = (id, reason, fix = null) => ({ id, status: 'SKIPPED', reason, fix });

const why = (r) => (r.error === 'timeout' ? 'timed out' : r.error === 'too large' ? 'printed too much output to check' : r.error === 'missing' ? 'not found'
  : r.code === null ? 'did not run' : `exited ${r.code}`);

/** The single FOUNDRY_VERSION in the CI workflow as "x.y.z", or null. */
export function readPin(text) {
  const found = new Set([...text.matchAll(/^[ \t]*FOUNDRY_VERSION:[ \t]*["']?v?(\d+\.\d+\.\d+)["']?[ \t]*(?:#.*)?\r?$/gm)].map((m) => m[1]));
  const lines = [...text.matchAll(/^[ \t]*FOUNDRY_VERSION:/gm)].length;
  return found.size === 1 && lines === 1 ? [...found][0] : null;
}

/** "x.y.z" from `forge --version` for a release build, null for nightlies, pre-releases and anything unreadable. */
export function forgeVersion(output) {
  const m = /^forge(?: Version:)? v?(\d+\.\d+\.\d+)(\S*)/m.exec(output);
  if (!m || /nightly|dev|rc|alpha|beta/i.test(m[2])) return null;
  return m[1];
}

function checkNode(version) {
  const major = Number(/^(\d+)\./.exec(version)?.[1]);
  return major >= MIN_NODE_MAJOR
    ? pass('node', `Node ${version}`)
    : fail('node', `Node ${MIN_NODE_MAJOR} or later is needed`, `nvm install ${MIN_NODE_MAJOR} && nvm use ${MIN_NODE_MAJOR}`);
}

async function checkFoundry(ctx) {
  let pin = null;
  try {
    pin = readPin(readFileSync(join(ctx.root, CI_FILE), 'utf8'));
  } catch {
    /* reported below */
  }
  const install = `foundryup --install v${pin ?? '<FOUNDRY_VERSION from ' + CI_FILE + '>'} && export PATH="$HOME/.foundry/bin:$PATH"`;
  const checks = [];
  let forge = null;
  for (const tool of ['forge', 'cast', 'anvil']) {
    const r = await ctx.run(tool, ['--version'], { cwd: ctx.root, env: ctx.env(), timeoutMs: SHORT_TIMEOUT_MS });
    const ok = r.error === null && r.code === 0;
    checks.push(ok ? pass(tool, `${tool} is on PATH`) : fail(tool, `${tool} --version ${why(r)}`, install));
    if (tool === 'forge' && ok) forge = r.stdout;
  }
  if (pin === null) checks.push(fail('forge-version', `no single FOUNDRY_VERSION line in ${CI_FILE}`, `git diff HEAD -- ${CI_FILE}`));
  else if (forge === null) checks.push(skip('forge-version', 'forge did not run', install));
  else {
    const have = forgeVersion(forge);
    checks.push(have === pin
      ? pass('forge-version', `forge ${have} matches the pin in ${CI_FILE}`)
      : fail('forge-version', `forge is ${have === null ? 'not a release build' : have}, ${CI_FILE} pins ${pin}`, install));
  }
  return { checks, haveForge: forge !== null };
}

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

function checkDependencies(root) {
  try {
    const pkg = readJson(join(root, 'package.json'));
    const lock = readJson(join(root, 'package-lock.json'));
    const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    for (const name of names) {
      const locked = lock.packages?.[`node_modules/${name}`]?.version;
      let have = null;
      try {
        have = readJson(join(root, 'node_modules', name, 'package.json')).version;
      } catch {
        /* not installed */
      }
      if (!locked || have !== locked) {
        return fail('js-dependencies', `${sanitizeLine(name, 80)} is ${have === null ? 'not installed' : 'not at the locked version'}`, NPM_CI);
      }
    }
    return pass('js-dependencies', `${names.length} package(s) at the locked version`);
  } catch {
    return fail('js-dependencies', 'package.json or package-lock.json could not be read', NPM_CI);
  }
}

function solFiles(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => (e.isDirectory() ? solFiles(join(dir, e.name)) : e.name.endsWith('.sol') ? [e.name] : []));
}

function checkArtifacts(root, id, sources, outDir, fix) {
  const names = solFiles(join(root, sources));
  if (names.length === 0) return fail(id, `no .sol files under ${sources}/`, `git status --short -- ${sources}`);
  const missing = names.filter((name) => {
    try {
      return !readdirSync(join(root, outDir, name)).some((f) => f.endsWith('.json'));
    } catch {
      return true;
    }
  });
  return missing.length === 0
    ? pass(id, `${outDir}/ has an artifact for all ${names.length} files under ${sources}/ (presence only, not freshness)`)
    : fail(id, `${missing.length} of ${names.length} files under ${sources}/ have no artifact in ${outDir}/`, fix);
}

const idOf = (path) => path.split('/').pop().replace(/\.mjs$/, '');

function generatorList(root) {
  let found = [];
  try {
    found = readdirSync(join(root, 'client', 'tools')).filter((f) => /^gen-[A-Za-z0-9._-]+\.mjs$/.test(f) && !f.endsWith('.test.mjs'));
  } catch {
    /* the known list still reports what is absent */
  }
  const known = new Set(GENERATORS.map((g) => g.path));
  const extra = found.map((f) => `client/tools/${f}`).filter((p) => !known.has(p)).sort();
  return [...GENERATORS, ...extra.map((path) => ({ path, needs: [], fix: null, discovered: true }))];
}

async function checkGenerators(ctx, state) {
  const checks = [];
  const scratch = mkdtempSync(join(tmpdir(), 'popper-doctor-'));
  try {
    for (const dir of ['out', 'cache']) {
      if (existsSync(join(ctx.root, dir))) cpSync(join(ctx.root, dir), join(scratch, dir), { recursive: true, preserveTimestamps: true });
    }
    const env = ctx.env({ FOUNDRY_OUT: join(scratch, 'out'), FOUNDRY_CACHE_PATH: join(scratch, 'cache') });
    for (const g of generatorList(ctx.root)) {
      const id = idOf(g.path);
      const file = join(ctx.root, g.path);
      if (!existsSync(file)) {
        checks.push(skip(id, `${g.path} is not in this checkout`));
        continue;
      }
      // An unknown script that does not mention --check might ignore it and write, so it is not run.
      if (g.discovered && !readFileSync(file, 'utf8').includes('--check')) {
        checks.push(skip(id, `${g.path} does not mention --check, so it was not run`));
        continue;
      }
      const missing = g.needs.filter((n) => !state[n]);
      if (missing.length) {
        checks.push(skip(id, `needs ${missing.join(' and ')}; see the checks above`));
        continue;
      }
      const r = await ctx.run(ctx.node, [file, '--check'], { cwd: ctx.root, env, timeoutMs: GEN_TIMEOUT_MS });
      if (r.error === null && r.code === 0) checks.push(pass(id, `node ${g.path} --check is clean`));
      else {
        checks.push(fail(id, `node ${g.path} --check ${why(r)} (stale committed file or stale artifacts; run it to see which)`,
          g.fix ?? `node ${g.path} --check`));
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return checks;
}

async function checkFrozen(ctx, base) {
  if (base === undefined) return skip('frozen-sources', 'no --base given', 'node tools/popper-doctor.mjs --base origin/main');
  const git = (args) => ctx.run('git', args, { cwd: ctx.root, env: ctx.env(), timeoutMs: SHORT_TIMEOUT_MS });
  const paths = FROZEN_PATHS.join(' ');
  const look = `git diff <ref> -- ${paths}`;
  const rev = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`]);
  const sha = rev.stdout.trim();
  if (rev.error !== null || rev.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) {
    return fail('frozen-sources', 'the --base ref does not name a commit here', 'git fetch origin <ref>');
  }
  const diff = await git(['diff', '--quiet', '--no-ext-diff', '--no-textconv', sha, '--', ...FROZEN_PATHS]);
  if (diff.error !== null || (diff.code !== 0 && diff.code !== 1)) return fail('frozen-sources', `git diff ${why(diff)}`, look);
  const untracked = await git(['ls-files', '--others', '--exclude-standard', '--', ...FROZEN_PATHS]);
  if (untracked.error !== null || untracked.code !== 0) return fail('frozen-sources', `git ls-files ${why(untracked)}`, look);
  // git diff does not look at files marked assume-unchanged (lower case tag) or skip-worktree (S)
  const index = await git(['ls-files', '-v', '--', ...FROZEN_PATHS]);
  if (index.error !== null || index.code !== 0) return fail('frozen-sources', `git ls-files ${why(index)}`, look);
  // forge compiles a source file whether or not git ignores it, and a pattern like out/ matches at any depth
  const ignored = await git(['ls-files', '--others', '--ignored', '--exclude-standard', '--', ...FROZEN_PATHS]);
  if (ignored.error !== null || ignored.code !== 0) return fail('frozen-sources', `git ls-files ${why(ignored)}`, look);
  if (diff.code === 1) return fail('frozen-sources', `${paths} differ from the --base ref`, look);
  if (/^(?:[a-z]|S) /m.test(index.stdout)) {
    return fail('frozen-sources', 'files under the frozen paths are marked assume-unchanged or skip-worktree, so git cannot vouch for them',
      `git ls-files -v -- ${paths}   (then: git update-index --no-assume-unchanged --no-skip-worktree <file>)`);
  }
  if (/\.(?:sol|yul|vy)$/m.test(ignored.stdout)) {
    return fail('frozen-sources', 'there are source files under the frozen paths that git ignores', `git status --short --ignored -- ${paths}`);
  }
  if (untracked.stdout.trim() !== '') return fail('frozen-sources', 'there are untracked files under the frozen paths', `git status --short -- ${paths}`);
  return pass('frozen-sources', `${paths} are unchanged against the --base ref`);
}

/** `io` overrides root, run, nodeVersion, nodePath and env for the tests; the CLI always uses its own checkout. */
export async function runChecks({ base } = {}, io = {}) {
  const root = io.root ?? resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const source = io.env ?? process.env;
  const ctx = { root, run: io.run ?? runChild, node: io.nodePath ?? process.execPath, env: (extra) => childEnv(source, extra) };
  const checks = [checkNode(io.nodeVersion ?? process.versions.node)];
  const foundry = await checkFoundry(ctx);
  checks.push(...foundry.checks, checkDependencies(root));
  const artifacts = checkArtifacts(root, 'artifacts', 'src', 'out', BUILD);
  const extensions = checkArtifacts(root, 'artifacts-extensions', 'extensions', 'out-extensions', BUILD_EXT);
  checks.push(artifacts, extensions);
  const state = { forge: foundry.haveForge, out: artifacts.status === 'PASS', 'out-extensions': extensions.status === 'PASS' };
  checks.push(...(await checkGenerators(ctx, state)));
  checks.push(await checkFrozen(ctx, base));
  return checks;
}

export async function main(argv, io = {}) {
  const out = io.writeOut || ((l) => process.stdout.write(l + '\n'));
  const err = io.writeErr || ((l) => process.stderr.write(l + '\n'));
  let json = argv.includes('--json');
  try {
    const flags = parse(argv);
    json = !!flags.json;
    if (flags.help) {
      out(USAGE);
      return 0;
    }
    const checks = await runChecks({ base: flags.base }, io);
    const count = (s) => checks.filter((c) => c.status === s).length;
    const ok = count('FAIL') === 0;
    const note = `Nothing was installed, built or changed in the checkout. ${AUDIT_NOTE}`;
    if (json) out(JSON.stringify({ ok, checks, note }));
    else {
      for (const c of checks) {
        out(`${c.status.padEnd(8)}${c.id.padEnd(22)}${c.reason}`);
        if (c.fix && c.status !== 'PASS') out(`${' '.repeat(8)}fix: ${c.fix}`);
      }
      out(`${count('PASS')} passed, ${count('FAIL')} failed, ${count('SKIPPED')} skipped.`);
      out(note);
    }
    return ok ? 0 : 1;
  } catch (e) {
    const usage = e instanceof UsageError;
    const message = usage ? e.message : `unexpected failure (${sanitizeLine(String(e?.code || e?.name || 'error'), 40)})`;
    if (json) out(JSON.stringify({ ok: false, error: message }));
    err('Error: ' + message);
    return usage ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
