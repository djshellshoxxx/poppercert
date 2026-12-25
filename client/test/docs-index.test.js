// docs-index.test.js - docs/README.md links every document, and docs/guides/release-readiness.md names things that exist.
// The document list comes from walking the tree, so a new guide without an index line fails. Needs no forge build.
// Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

const INDEX = 'docs/README.md';
const READY = 'docs/guides/release-readiness.md';

/** Owner-decision bullets at the time of writing. The source list is a working note outside the repository. */
const OWNER_DECISIONS = 36;

const SKIP = new Set(['node_modules', 'broadcast', 'rehearsal-out']);

function walk(dir, out = []) {
  for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    if (e.name.startsWith('.') || /^(out|cache)(-|$)/.test(e.name) || SKIP.has(e.name)) continue;
    const p = dir === '.' ? e.name : `${dir}/${e.name}`;
    // tools/lib and similar are ours; only the top-level lib/ is vendored.
    if (p === 'lib') continue;
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.md')) out.push(p);
  }
  return out;
}

/** Every .md under docs/, every README.md elsewhere, and the two files the index adds by name. */
const documents = () => walk('.').filter((p) => p !== INDEX && (p.startsWith('docs/') || /(^|\/)README\.md$/.test(p) || p === 'NOTES.md'));

const links = (text) => [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
const local = (text) => links(text).filter((l) => !/^[a-z]+:/i.test(l));

/** GitHub's heading anchor, for the plain ASCII headings these documents use. */
const slug = (h) => h.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').toLowerCase().replace(/[^a-z0-9 _-]/g, '').replace(/ /g, '-');
const anchors = (file) => new Set([...read(file).replace(/^```[\s\S]*?^```/gm, '').matchAll(/^#{1,6} +(.+?) *$/gm)].map((m) => slug(m[1])));

const section = (text, n) => {
  const m = new RegExp(`^## ${n}\\. [\\s\\S]*?(?=^## |(?![\\s\\S]))`, 'm').exec(text);
  assert.ok(m, `section ${n} is missing`);
  return m[0];
};

/** Checklist items with their continuation lines. */
const items = (text) => [...text.matchAll(/^- \[[ x]\] .*(?:\n {2,}.*)*/gm)].map((m) => m[0].replace(/\s+/g, ' '));

test('the walk finds the documents it should', () => {
  const found = documents();
  for (const p of ['README.md', 'client/README.md', 'tools/README.md', 'tools/py/README.md', 'sdk/README.md', 'examples/README.md', 'extensions/README.md', 'deploy/README.md', 'docs/schemas/README.md', 'docs/threat-model.md', 'docs/superpowers/specs/2026-12-16-popper-core-design.md', READY]) {
    assert.ok(found.includes(p), p);
  }
});

test('every document is linked from the index', () => {
  const linked = new Set(local(read(INDEX)).map((l) => relative(ROOT, resolve(ROOT, 'docs', l.split('#')[0]))));
  assert.deepEqual(documents().filter((p) => !linked.has(p)), []);
});

test('relative links and anchors resolve', () => {
  for (const doc of [INDEX, READY]) {
    for (const link of local(read(doc))) {
      const [path, anchor] = link.split('#');
      const target = path ? resolve(ROOT, dirname(doc), path) : join(ROOT, doc);
      assert.ok(existsSync(target), `${doc}: ${link}`);
      if (anchor) assert.ok(anchors(relative(ROOT, target)).has(anchor), `${doc}: no heading for ${link}`);
    }
  }
});

test('every CI job quoted exists, and every CI job is quoted', () => {
  const ci = read('.github/workflows/ci.yml');
  const jobs = [...ci.slice(ci.indexOf('\njobs:')).matchAll(/^ {2}([a-z0-9_-]+):$/gm)].map((m) => m[1]);
  const quoted = [...read(READY).matchAll(/^\| `([a-z0-9-]+)` \|/gm)].map((m) => m[1]);
  assert.ok(quoted.length > 0);
  assert.deepEqual(quoted.filter((j) => !jobs.includes(j)), []);
  assert.deepEqual(jobs.filter((j) => !quoted.includes(j)), []);
  const prose = [...read(READY).matchAll(/`([a-z0-9-]+)`\s+job\b/g)].map((m) => m[1]);
  assert.ok(prose.length > 0);
  assert.deepEqual(prose.filter((j) => !jobs.includes(j)), []);
});

test('the invariant gate does not take calls for runs', () => {
  const ci = read('.github/workflows/ci.yml');
  const runs = Number(/FOUNDRY_INVARIANT_RUNS: "(\d+)"/.exec(ci)[1]);
  const depth = Number(/FOUNDRY_INVARIANT_DEPTH: "(\d+)"/.exec(ci)[1]);
  assert.ok(runs < 1e6, 'the dispatch now reaches the gate: update the page and this test');
  const gate = items(section(read(READY), 2)).find((i) => i.includes('1,000,000 invariant runs per property'));
  assert.ok(gate, 'the invariant gate is missing');
  assert.ok(gate.includes(`${runs.toLocaleString('en-US')} runs of ${depth} calls`), gate);
  assert.match(gate, /calls, not (1,000,000 )?runs/);
});

test('the warning about client/tools names the scripts that write on --help, and only those', () => {
  const rows = [...read('docs/reference/cli.md').matchAll(/^\| ([\w-]+\.mjs) \|(.*)$/gm)];
  const writers = rows.filter((m) => /any other argument|any run rewrites/.test(m[2])).map((m) => m[1]).sort();
  assert.ok(writers.length > 0, 'client/tools table not found');
  const warning = read(READY).split(/\n\n/).find((p) => p.includes('--help') && p.includes('client/tools/'));
  assert.ok(warning, 'the warning is missing');
  assert.deepEqual([...warning.matchAll(/client\/tools\/([\w-]+\.mjs)/g)].map((m) => m[1]).sort(), writers);
});

test('every tool or script named exists', () => {
  for (const doc of [INDEX, READY]) {
    const text = read(doc);
    const paths = [...text.matchAll(/(?<![\w./-])((?:tools|client|script|sdk|examples|extensions|deploy|src)\/[\w./-]*\.(?:mjs|js|sol|json|py|yml))(?![\w*])/g)].map((m) => m[1]);
    for (const p of paths) assert.ok(existsSync(join(ROOT, p)), `${doc}: ${p}`);
    const bare = [...text.matchAll(/`([\w-]+\.mjs)`/g)].map((m) => m[1]);
    for (const b of bare) assert.ok(existsSync(join(ROOT, 'tools', b)), `${doc}: ${b}`);
  }
});

test('the audit wave lists agree with the tools table', () => {
  const rows = [...read('tools/README.md').matchAll(/^\| `([\w-]+\.mjs)` \|.*\| ([\w]+) \|$/gm)].map((m) => [m[1], m[2]]);
  assert.ok(rows.length > 20, 'tools table not found');
  const text = section(read(READY), 2);
  const block = (start) => {
    const from = text.indexOf(start);
    assert.ok(from >= 0, start);
    return text.slice(from, text.indexOf('\n\n', from));
  };
  const blocks = { 1: block('**Wave 1:**'), 2: block('**Wave 2:**'), none: block('**In no wave**') };
  for (const [tool, wave] of rows) {
    for (const [name, body] of Object.entries(blocks)) {
      const listed = body.includes(`\`${tool}\``) || body.includes(`\`tools/${tool}\``);
      assert.equal(listed, name === wave, `${tool} and wave ${name}`);
    }
  }
});

test('every checklist line outside the owner list says what shows it and where it stands', () => {
  const text = read(READY);
  const owner = section(text, 4);
  const lines = items(text.replace(owner, ''));
  assert.ok(lines.length > 15);
  for (const line of lines) {
    assert.match(line, /Shown by: .*(`[^`]+`|\]\()/, line);
    assert.match(line, /State: /, line);
  }
});

test('the frozen registry hash quoted equals the pinned one', () => {
  const manifest = JSON.parse(read('deploy/build-manifest.json'));
  const pinned = manifest.contracts.find((c) => c.name === 'PopperRegistry').runtimeSha256;
  const quoted = [...read(READY).matchAll(/\b[0-9a-f]{64}\b/g)].map((m) => m[0]);
  assert.ok(quoted.length > 0);
  for (const h of quoted) assert.equal(h, pinned);
});

test('the owner decision list is complete and nothing in it is ticked', () => {
  const owner = section(read(READY), 4);
  assert.equal(items(owner).length, OWNER_DECISIONS);
  assert.equal([...owner.matchAll(/^- /gm)].length, OWNER_DECISIONS, 'a bullet without a checkbox');
  assert.doesNotMatch(owner, /^- \[x\]/m);
  assert.match(owner, /None of these is resolved/);
});

/** Sentences, with bullets, table rows, headings and paragraphs kept apart so one cannot lend its "not" to the next. */
const sentences = (text) => text.split(/\n\s*\n|\n(?=\s*(?:[-|#]|\d+\.) ?)/).flatMap((b) => b.replace(/\s+/g, ' ').split(/(?<=[.!?:;]) /));

/** True when a loaded word has no negation in front of it in the same sentence. */
const claimsLoadedWord = (sentence) =>
  [...sentence.matchAll(/\b(?:audited|risk-free|production-ready)\b/gi)].some(
    (m) => !/\b(?:not|no|never|nothing|none|nobody|neither)\b|n't\b/i.test(sentence.slice(0, m.index)));

test('the wording check tells a negated sentence from a claim', () => {
  const claims = (t) => sentences(t).some(claimsLoadedWord);
  for (const ok of ['This is not audited.', "It isn't production-ready.", 'The code is unaudited.']) assert.ok(!claims(ok), ok);
  for (const bad of ['The code is audited.', 'The code is audited and nothing is missing.', '- It is not deployed\n- It is audited']) assert.ok(claims(bad), bad);
});

test('wording: no em dash, and the loaded words only appear negated', () => {
  for (const doc of [INDEX, READY]) {
    const text = read(doc);
    assert.ok(!text.includes('\u2014'), `${doc}: em dash`);
    for (const sentence of sentences(text)) assert.ok(!claimsLoadedWord(sentence), `${doc}: ${sentence}`);
  }
});

test('the index states the status plainly', () => {
  const text = read(INDEX).replace(/\s+/g, ' ');
  for (const re of [/unaudited/, /not deployed it anywhere/, /no mainnet use/, /only not falsified so far/, /\]\(guides\/trust-model\.md\)/, /\]\(threat-model\.md\)/]) {
    assert.match(text, re);
  }
});

test('the index names what the extensions guide covers', () => {
  const guide = read('docs/guides/extensions-guide.md');
  const entry = /^## Pool participant[\s\S]*?(?=^## )/m.exec(read(INDEX))?.[0].replace(/\s+/g, ' ');
  assert.ok(entry, 'no pool participant section');
  assert.doesNotMatch(entry, /not walked through/);
  // the list item itself: the section heading also says "co-underwriting" and would hide a dropped entry
  const item = /1\. \[Extensions participant guide\].*?(?= 2\. )/.exec(entry)?.[0];
  assert.ok(item, 'no entry for the extensions guide');
  for (const [heading, words] of [['Underwrite a co-pool', /underwrite a co-pool/i], ['Gate an integration on a bond', /trust gate/i]]) {
    assert.ok(guide.includes(`\n## ${heading}\n`), heading);
    assert.match(item, words, heading);
  }
});

test('the operator entry lists the extension tools and their guide', () => {
  const entry = /^## Deployer or operator[\s\S]*?(?=^## )/m.exec(read(INDEX))?.[0];
  assert.ok(entry, 'no operator section');
  assert.ok(local(entry).includes('guides/extensions-guide.md'));
  for (const tool of ['verify-extension', 'popper-ext-tx', 'popper-pool-keeper', 'popper-policy']) {
    assert.ok(local(entry).includes(`../tools/${tool}.mjs`), tool);
    assert.ok(existsSync(join(ROOT, 'tools', `${tool}.mjs`)), tool);
    assert.match(read(`tools/${tool}.mjs`), /in no audit wave/i, tool);
  }
  assert.match(entry.replace(/\s+/g, ' '), /in no audit wave and need an owner decision before real use/);
});

test('the project README says where to start, and the links exist', () => {
  const block = /^## Start here\n[\s\S]*?(?=^## )/m.exec(read('README.md'))?.[0];
  assert.ok(block, 'no "Start here" section');
  const found = local(block);
  for (const want of [INDEX, 'docs/guides/claimant-quickstart.md', 'docs/guides/hunter-quickstart.md', 'docs/guides/integration.md', 'sdk/README.md', 'examples/README.md']) {
    assert.ok(found.includes(want), want);
  }
  for (const link of found) assert.ok(existsSync(join(ROOT, link)), link);
});
