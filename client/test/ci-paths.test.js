// ci-paths.test.js - the two rules in .github/workflows/ci.yml that decide whether a change is "prose only" agree with each
// other, and both count as code every documentation file that a test of the contracts job reads.
// Why: tools/*.test.mjs and the build-dependent client tests run only in the contracts job. A prose-only pull request skips
// that job and a prose-only push to main starts no run, so a pinned README, schema or reference file could go wrong with
// CI green. Needs no forge build.
// Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const CI = read('.github/workflows/ci.yml');

/* ---- the pull request rule: the shell test in the `changes` job ---- */

const PINNED_SRC = /^ +pinned='([^']+)'$/m.exec(CI);
const PROSE_SRC = /grep -qvE '([^']+)' <<<"\$files"/.exec(CI);

/** Mirrors the shell: prose only when there are files, none is pinned and none falls outside the prose pattern. */
function pullRequestRunsCode(files) {
  const pinned = new RegExp(PINNED_SRC[1]);
  const prose = new RegExp(PROSE_SRC[1]);
  return !(files.length > 0 && !files.some((f) => pinned.test(f)) && files.every((f) => prose.test(f)));
}

/* ---- the push rule: on.push.paths ---- */

function pushPatterns() {
  const start = CI.indexOf('\n    paths:\n');
  assert.ok(start > 0 && start < CI.indexOf('\njobs:'), 'on.push.paths not found');
  const out = [];
  for (const line of CI.slice(start + '\n    paths:\n'.length).split('\n')) {
    const m = /^ {6}- "([^"]+)"$/.exec(line);
    if (!m) break;
    out.push(m[1]);
  }
  return out;
}

/** GitHub path filter globs, only the forms this workflow uses: `**` crosses directories, `*` does not, a leading `!` negates. */
function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; ) {
    if (glob.startsWith('**/', i)) {
      re += '(?:.*/)?';
      i += 3;
    } else if (glob.startsWith('**', i)) {
      re += '.*';
      i += 2;
    } else if (glob[i] === '*') {
      re += '[^/]*';
      i += 1;
    } else {
      re += glob[i].replace(/[.^$(){}|\\]/g, '\\$&');
      i += 1;
    }
  }
  return new RegExp(`^${re}$`);
}

/** Patterns are checked in order and the last match wins; a run starts when at least one changed file stays included. */
function pushStartsRun(files) {
  const patterns = pushPatterns();
  return files.some((f) => {
    let included = false;
    for (const p of patterns) {
      const negative = p.startsWith('!');
      if (globToRegExp(negative ? p.slice(1) : p).test(f)) included = !negative;
    }
    return included;
  });
}

const CODE = [
  'src/PopperRegistry.sol',
  'tools/popper-cli.mjs',
  'client/js/app.js',
  'client/tiers.json',
  '.github/workflows/ci.yml',
  'docs/base-sepolia-runbook.md',
  'docs/deployment-checklist.md',
  'docs/guides/integration.md',
  'docs/guides/claimant-quickstart.md',
  'docs/guides/hunter-quickstart.md',
  'docs/reference/cli.md',
  'docs/reference/interface.md',
  'docs/reference/abi/PopperRegistry.abi.json',
  'docs/schemas/certificate.schema.json',
  'docs/schemas/README.md',
  'sdk/README.md',
  'examples/README.md',
  'tools/README.md',
  'tools/py/README.md',
];

const PROSE = [
  'README.md',
  'LICENSE',
  'THIRD-PARTY-NOTICES',
  'client/README.md',
  'extensions/README.md',
  'deploy/README.md',
  'docs/README.md',
  'docs/audit-prep.md',
  'docs/guides/architecture.md',
  'docs/superpowers/specs/2026-12-16-popper-core-design.md',
];

test('the shell test of the changes job has the shape this file mirrors', () => {
  assert.ok(PINNED_SRC, 'the pinned pattern is missing');
  assert.ok(PROSE_SRC, 'the prose pattern is missing');
  const shape = /if \[ -n "\$files" \] && ! grep -qE "\$pinned" <<<"\$files" \\\n +&& ! grep -qvE '[^']+' <<<"\$files"; then code=false; fi/;
  assert.match(CI, shape);
  // The glob model above knows no other special character.
  for (const p of pushPatterns()) assert.ok(!/[?+[\]]/.test(p), p);
});

test('a pull request and a push to main agree on what is prose', () => {
  for (const f of CODE) {
    assert.equal(pullRequestRunsCode([f]), true, `pull request: ${f}`);
    assert.equal(pushStartsRun([f]), true, `push: ${f}`);
  }
  for (const f of PROSE) {
    if (!f.includes('superpowers')) assert.ok(existsSync(join(ROOT, f)), `sample no longer exists: ${f}`);
    assert.equal(pullRequestRunsCode([f]), false, `pull request: ${f}`);
    assert.equal(pushStartsRun([f]), false, `push: ${f}`);
  }
  // One file that counts as code is enough, whatever else changed with it.
  assert.equal(pullRequestRunsCode(['README.md', 'tools/README.md']), true);
  assert.equal(pushStartsRun(['README.md', 'tools/README.md']), true);
  assert.equal(pullRequestRunsCode(PROSE), false);
  assert.equal(pushStartsRun(PROSE), false);
  // No file list at all (the diff failed or was empty) must not skip anything.
  assert.equal(pullRequestRunsCode([]), true);
});

/**
 * Every quoted name ending in .md in a tools test, mapped to the repository file it means. null: not a repository file.
 * A new name fails the test below on purpose: decide whether CI must treat the file as code, then add it here and, if it
 * is a repository file, to both lists in ci.yml.
 */
const TOOL_TEST_DOCS = {
  'README.md': 'tools/README.md',
  'py/README.md': 'tools/py/README.md',
  '../sdk/README.md': 'sdk/README.md',
  '../examples/README.md': 'examples/README.md',
  'base-sepolia-runbook.md': 'docs/base-sepolia-runbook.md',
  'deployment-checklist.md': 'docs/deployment-checklist.md',
  'claimant-quickstart.md': 'docs/guides/claimant-quickstart.md',
  'hunter-quickstart.md': 'docs/guides/hunter-quickstart.md',
  'rehearsal.md': null, // written by the rehearsal into a temp directory
};

test('every documentation file that a tools test names counts as code', () => {
  const seen = new Set();
  for (const name of readdirSync(join(ROOT, 'tools')).filter((n) => n.endsWith('.test.mjs'))) {
    for (const m of read(`tools/${name}`).matchAll(/['"`]([^'"`\s]*\.md)['"`]/g)) {
      assert.ok(Object.hasOwn(TOOL_TEST_DOCS, m[1]), `tools/${name} names ${m[1]}: add it to TOOL_TEST_DOCS and, if needed, to ci.yml`);
      seen.add(m[1]);
    }
  }
  for (const [name, path] of Object.entries(TOOL_TEST_DOCS)) {
    assert.ok(seen.has(name), `no tools test names ${name} any more: remove it from TOOL_TEST_DOCS`);
    if (path === null) continue;
    assert.ok(existsSync(join(ROOT, path)), path);
    assert.equal(pullRequestRunsCode([path]), true, `pull request: ${path}`);
    assert.equal(pushStartsRun([path]), true, `push: ${path}`);
  }
});

/**
 * Client tests that skip part of themselves without a forge build (they name CI_REQUIRE_BUILD) and read files under docs/.
 * Those parts run only in the contracts job, so the files they read must count as code. A new such test fails the test below
 * on purpose: list here what it reads.
 */
const BUILD_TEST_DOCS = {
  'docs-guides.test.js': ['docs/guides/integration.md'], // its Solidity snippet is compiled with forge
  'docs-interface.test.js': ['docs/reference/interface.md', 'docs/reference/abi/PopperRegistry.abi.json'],
  'schema-deployment-report.test.js': ['docs/schemas/deployment-report.schema.json'],
  'schema-extension-report.test.js': ['docs/schemas/extension-report.schema.json'],
  'schema-verification-report.test.js': ['docs/schemas/verification-report.schema.json'],
};

test('every docs/ file read by a client test that needs the build counts as code', () => {
  const found = [];
  for (const name of readdirSync(join(ROOT, 'client', 'test')).filter((n) => n.endsWith('.test.js') && n !== 'ci-paths.test.js')) {
    const text = read(`client/test/${name}`);
    if (text.includes('CI_REQUIRE_BUILD') && /['"`/]docs['"`/]/.test(text)) found.push(name);
  }
  assert.deepEqual(found.sort(), Object.keys(BUILD_TEST_DOCS).sort(), 'the build-dependent client tests that read docs/ changed: update BUILD_TEST_DOCS');
  for (const [name, paths] of Object.entries(BUILD_TEST_DOCS)) {
    for (const p of paths) {
      assert.ok(existsSync(join(ROOT, p)), `${name}: ${p}`);
      assert.equal(pullRequestRunsCode([p]), true, `pull request: ${p}`);
      assert.equal(pushStartsRun([p]), true, `push: ${p}`);
    }
  }
});

test('the clean-copy rebuild runs with the tool tests everywhere but on pull requests', () => {
  const step = CI.slice(CI.indexOf('- name: All operator tool tests'));
  const env = step.slice(0, step.indexOf('\n        run:'));
  assert.match(env, /POPPER_CLEAN_COPY: \$\{\{ github\.event_name != 'pull_request' && '1' \|\| '' \}\}/);
  // The test it switches on: skipped unless the variable is non-empty.
  assert.match(read('tools/build-manifest.test.mjs'), /skip: !process\.env\.POPPER_CLEAN_COPY && /);
});
