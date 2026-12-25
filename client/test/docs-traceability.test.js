// docs-traceability.test.js - keeps docs/reference/traceability.md honest: paths, names, coverage, no empty cell.
// It reads sources only (no forge build). It does not check that a test asserts what its row says.
// Licence: MIT.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (p) => readFileSync(ROOT + p, 'utf8');
const DOC = read('docs/reference/traceability.md');
const DESIGN = read('docs/superpowers/specs/2026-12-16-popper-core-design.md');

const isPath = (t) => /^[\w./-]+\.(sol|js|mjs|json|md|yml|html)$/.test(t) && t.includes('/');
const isSolTest = (p) => /^test[\w-]*\/.*\.t\.sol$/.test(p);
const isJsTest = (p) => /^(client\/test|tools)\/.*\.test\.(js|mjs)$/.test(p);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function section(heading) {
  const start = DOC.indexOf(`\n## ${heading}`);
  assert.ok(start >= 0, `missing table heading: ${heading}`);
  const end = DOC.indexOf('\n## ', start + 4);
  return DOC.slice(start, end < 0 ? undefined : end);
}

// Data rows of one table, each as its five cells.
function rows(heading) {
  const lines = section(heading).split('\n').filter((l) => l.startsWith('|'));
  return lines.slice(2).map((l) => {
    assert.ok(l.endsWith('|'), `unterminated row: ${l}`);
    return l.slice(1, -1).split('|').map((c) => c.trim());
  });
}
const specRows = () => rows('docs/SPEC.md');
const decisionRows = () => rows('Owner decisions');
const allRows = () => [...specRows(), ...decisionRows()];

// A cell is read left to right: a backticked path, then the names that belong to it (backticked or double-quoted).
function citations(cell) {
  const out = [];
  for (const m of cell.matchAll(/`([^`]+)`|"([^"]+)"/g)) {
    const [, code, quoted] = m;
    if (code !== undefined && isPath(code)) out.push({ path: code, names: [] });
    else {
      assert.ok(out.length > 0, `a name without a file in: ${cell}`);
      out.at(-1).names.push(code ?? quoted);
    }
  }
  return out;
}

// The titles of test() / it() calls, unescaped. Titles built with ${...} are not citable, nor are skip and todo calls.
function jsTitles(source) {
  const titles = new Set();
  for (const m of source.matchAll(/^[ \t]*(?:test|it)(?:\.only)?\(\s*(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/gm)) {
    titles.add(m[2].replace(/\\(.)/g, '$1'));
  }
  return titles;
}

const hasSolTest = (source, name) => /^(test|testFuzz|invariant)_?\w*$/.test(name)
  && new RegExp(`^[ \\t]*function\\s+${escapeRe(name)}\\s*\\(`, 'm').test(source);

const declares = (source, name) => {
  if (name === 'constructor') return /\bconstructor\s*\(/.test(source);
  const n = escapeRe(name);
  // functions, types, JS bindings, class-less methods, and Solidity state: `uint256 public constant NAME`, `mapping(..) public NAME`.
  return new RegExp(`^(?![ \\t]*(?:/\\*|\\*))(?:(?!//)[^\\n])*?\\b(function|contract|library|interface|class|const|let)\\s+${n}\\b`, 'm').test(source)
    || new RegExp(`^\\s*[\\w\\[\\]]+[^;=\\n]*\\b(public|private|internal)\\b[^;=(\\n]*\\b${n}\\s*[;=]`, 'm').test(source)
    || new RegExp(`^\\s*mapping\\(.*\\)\\s+(public\\s+)?${n};`, 'm').test(source);
};

test('the name checks find what is there and refuse what is not', () => {
  const titles = jsTitles("test('a \\'quoted\\' title', () => {});\n  it(\"two\", f);\n// test('commented', f)");
  assert.deepEqual([...titles], ["a 'quoted' title", 'two']);
  const sol = 'contract C {\n  uint256 public constant CAP = 1;\n  function test_a() public {}\n}';
  assert.ok(declares(sol, 'CAP') && declares(sol, 'test_a') && declares(sol, 'C'));
  assert.ok(!declares(sol, 'test_') && !declares(sol, 'MISSING') && !declares('// calls foo()', 'foo'));
  // A test that is commented out or switched off pins nothing.
  assert.ok(hasSolTest(sol, 'test_a') && !hasSolTest('  // function test_a() public {}', 'test_a'));
  assert.ok(!declares('  /// @dev function foo does it', 'foo') && !declares('x = 1; // const foo', 'foo'));
  assert.deepEqual([...jsTitles("test.skip('off', f);\ntest.todo('later');\ntest.only('on', f);")], ['on']);
});

test('no row has an empty cell, and every row has five', () => {
  for (const r of allRows()) {
    assert.equal(r.length, 5, r.join(' | '));
    for (const c of r) assert.ok(c.length > 0, `empty cell in: ${r.join(' | ')}`);
  }
});

test('every cited path exists and every cited implementation and test name is in its file', () => {
  let tests = 0;
  for (const r of allRows()) {
    for (const [col, cell] of [[2, r[2]], [3, r[3]]]) {
      for (const { path, names } of citations(cell)) {
        assert.ok(existsSync(ROOT + path) && statSync(ROOT + path).isFile(), `no such file: ${path}`);
        const source = read(path);
        if (col === 3) {
          assert.ok(isSolTest(path) || isJsTest(path), `not a test file: ${path}`);
          assert.ok(names.length > 0, `a test file without a test name: ${path}`);
          for (const n of names) {
            const found = isSolTest(path)
              ? hasSolTest(source, n)
              : jsTitles(source).has(n);
            assert.ok(found, `${path} has no test called ${n}`);
            tests += 1;
          }
        } else {
          for (const n of names) assert.ok(declares(source, n), `${path} does not declare ${n}`);
        }
      }
    }
  }
  assert.ok(tests > 80, `the citation scan found only ${tests} tests`);
});

test('a row without a cited test says "no test"', () => {
  for (const r of allRows()) {
    if (citations(r[3]).length === 0) assert.match(r[3], /^no test\b/, r.join(' | '));
  }
});

test('the SPEC table covers every numbered section of docs/SPEC.md, and no other', () => {
  // The rule stated in the header: level 2 or 3 headings that start with a number.
  const headings = [...read('docs/SPEC.md').matchAll(/^#{2,3} (\d+(?:\.\d+)?)\.? /gm)].map((m) => m[1]);
  const covered = [...new Set(specRows().map((r) => r[0]))];
  assert.ok(headings.length > 20, 'the heading scan found almost nothing');
  assert.equal(covered.length, headings.length);
  assert.deepEqual(covered, headings);
});

test('the decision table has one row for every item of design section 12', () => {
  const body = DESIGN.slice(DESIGN.indexOf('\n## 12. '));
  const items = [...body.matchAll(/^(\d+)\. /gm)].map((m) => m[1]);
  assert.ok(items.length >= 19, 'the item scan found too little');
  assert.deepEqual(decisionRows().map((r) => r[0]), items);
});

test('design decision and deviation ids in the last column exist in the design document', () => {
  for (const r of allRows()) {
    for (const [id] of r[4].matchAll(/\b[DV]\d+\b/g)) assert.match(DESIGN, new RegExp(`\\b${id}\\b`), id);
  }
});

test('every deviation from the brief (the V ids of the design document) is pointed at by a row', () => {
  const last = Number(/explicit deviations V1\u2013V(\d+)/.exec(DESIGN)?.[1]);
  assert.ok(last >= 15, 'design section 12 item 10 no longer states the range');
  const ids = Array.from({ length: last }, (_, i) => `V${i + 1}`);
  const cited = new Set(allRows().flatMap((r) => [...r[4].matchAll(/\bV\d+\b/g)].map((m) => m[0])));
  assert.deepEqual(ids.filter((id) => !cited.has(id)), []);
});

test('the header says what the table is not, and the wording stays modest', () => {
  const head = DOC.slice(0, DOC.indexOf('\n## '));
  assert.match(head, /not: an audit, or proof that anything is correct/);
  // Neither the core nor the extensions: naming only the extensions would read as if the core had been audited.
  assert.match(head.replace(/\s+/g, ' '), /No part of the repository, the core included, has been audited by an independent human/);
  assert.ok(!DOC.includes('\u2014'), 'no em dashes');
  assert.doesNotMatch(DOC, /production[- ]ready|risk[- ]free|fully audited/i);
});
