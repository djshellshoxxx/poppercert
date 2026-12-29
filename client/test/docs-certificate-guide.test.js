// docs-certificate-guide.test.js - docs/guides/certificate-verification.md against the tools: every command line parses, the
// worked example gives the output the guide shows, and the names, limits and links exist in the source. Offline. Licence: MIT.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CLAIM_STATEMENT, MAX_CERTIFICATE_CHARS, STATUS, buildCertificate, canonicalJson, certificateSlots } from '../js/certificate.js';
import { FAILURE_CLASS, classifyFailure } from '../js/cert-report.js';
import { COMPARE_STATUS } from '../js/cert-compare.js';
import { ENTRY_CODE, MANIFEST_STATUS } from '../js/cert-manifest.js';
import { CODE_STATUS } from '../js/code-check.js';
import { MAX_ANCHOR_HEADERS } from '../js/block-anchor.js';
import { main as certMain } from '../../tools/popper-cert.mjs';
import { main as verifyMain } from '../../tools/popper-verify.mjs';
import { main as anchorMain } from '../../tools/popper-anchor.mjs';
import { main as manifestMain } from '../../tools/popper-cert-manifest.mjs';
import { main as currentMain } from '../../tools/popper-verify-current.mjs';
import { main as exampleMain } from '../../examples/verify-certificate.mjs';
import { main as reportExampleMain } from '../../examples/verify-with-report.mjs';
import { REGISTRY, VERIFIER, makeChain } from './helpers/fake-chain.js';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';
import { certConnection, renderCertificate, resetCertDraft } from '../js/views-cert.js';
import { renderVerify, stopVerify, route as verifyRoute } from '../js/views-verify.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DOC_URL = new URL('../../docs/guides/certificate-verification.md', import.meta.url);
const doc = readFileSync(DOC_URL, 'utf8');
const source = (path) => readFileSync(join(ROOT, path), 'utf8');
const fixture = JSON.parse(source('client/test/fixtures/certificate-anvil.json'));

const tmp = mkdtempSync(join(tmpdir(), 'popper-cert-guide-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const demo = join(tmp, 'demo.cert.json');

/* ------------------------------------------------------------------ reading the document */

/** Fenced blocks in order: {lang, lines}. */
const blocks = [...doc.matchAll(/^```(\w+)\n([\s\S]*?)^```$/gm)].map(([, lang, body]) => ({ lang, lines: body.replace(/\\\n\s*/g, '').split('\n').filter(Boolean) }));
const shell = blocks.filter((b) => b.lang === 'sh').flatMap((b) => b.lines);
const commands = shell.filter((l) => /^node tools\/|^node examples\//.test(l));

/** The text block that follows the first shell block holding a command that matches. */
function outputAfter(pattern) {
  const at = blocks.findIndex((b) => b.lang === 'sh' && b.lines.some((l) => pattern.test(l)));
  assert.ok(at >= 0 && blocks[at + 1]?.lang === 'text', `no output block after ${pattern}`);
  return blocks[at + 1].lines;
}

const VARS = {
  REGISTRY: fixture.registry, BLOCK_HASH: fixture.blockHash, RPC: 'http://127.0.0.1:1', RPC2: 'http://localhost:2',
  NEW_HASH: '0x' + 'cd'.repeat(32), NEW_BLOCK: '60', MANIFEST_ID: '0x' + 'ef'.repeat(32),
};

/** A documented command as argv, with variables filled in, redirects dropped and demo files put in the temp folder. */
function argvOf(line, vars = VARS) {
  const words = line.replace(/\s+>\s+\S+$/, '').split(/\s+/).map((w) => w.replace(/\$([A-Z0-9_]+)/g, (_, n) => {
    assert.ok(Object.hasOwn(vars, n), `unknown variable $${n}`);
    return vars[n];
  }));
  return words.slice(1).map((w) => (/^(?:demo\.cert\.json|demo\.manifest\.json|hashes\.txt)$/.test(w) ? join(tmp, w) : w));
}

/* ------------------------------------------------------------------ style, links, commands */

test('no em dash, no assurance words, no signing commands', () => {
  assert.ok(!/[\u2013\u2014]/.test(doc));
  assert.ok(!/\baudited\b|risk-free|production-ready|battle-tested|trustless/i.test(doc));
  assert.match(doc, /in no audit wave: they need an owner decision before real use/);
  assert.ok(!shell.some((l) => /private-key|mnemonic|--account|cast (send|wallet|publish|mktx)/.test(l)));
});

test('relative links resolve', () => {
  const links = [...doc.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]);
  assert.ok(links.length >= 5);
  for (const link of links) {
    assert.ok(!/^[a-z]+:/i.test(link), `not relative: ${link}`);
    assert.ok(existsSync(new URL(link.split('#')[0], DOC_URL)), link);
  }
});

const TOOLS = {
  'tools/popper-cert.mjs': certMain,
  'tools/popper-verify.mjs': verifyMain,
  'tools/popper-anchor.mjs': anchorMain,
  'tools/popper-cert-manifest.mjs': manifestMain,
  'tools/popper-verify-current.mjs': currentMain,
  'examples/verify-certificate.mjs': exampleMain,
  'examples/verify-with-report.mjs': reportExampleMain,
};

/** Run one tool with everything outside faked: any file is the demo certificate, and every RPC call fails. */
async function parses(tool, args) {
  const offline = () => {
    throw new Error('offline');
  };
  return TOOLS[tool](args, {
    writeOut: () => {}, writeRaw: () => {}, writeErr: () => {}, writeNewFile: () => {}, exists: () => false, now: () => 0,
    mkClient: () => ({ chainId: offline, blockAt: offline, request: offline, batch: offline, ethCall: offline, latestBlock: offline }),
    readInput: async () => JSON.stringify(fixture.certificate),
  });
}

test('every command line in the guide is accepted by the real tool', async () => {
  writeFileSync(demo, JSON.stringify(fixture.certificate));
  assert.ok(commands.length >= 18);
  const used = new Set();
  for (const line of commands) {
    const [tool, ...args] = argvOf(line);
    assert.ok(Object.hasOwn(TOOLS, tool), line);
    used.add(tool);
    assert.notEqual(await parses(tool, args), 2, `usage error: ${line}`);
    assert.equal(await parses(tool, [...args, '--no-such-flag', 'x']), 2, `the check itself: ${tool} must refuse an unknown flag`);
  }
  assert.deepEqual([...used].sort(), Object.keys(TOOLS).sort());
});

test('every option named in the guide is in the help of one of the tools', () => {
  const help = Object.keys(TOOLS).map((t) => execFileSync(process.execPath, [t, '--help'], { cwd: ROOT, encoding: 'utf8' })).join('\n') + '\n--input-type --rpc-url --block --bind --directory';
  for (const [flag] of doc.matchAll(/(?<![-\w])--[a-z][a-z0-9-]*/g)) assert.ok(help.includes(flag), flag);
});

/* ------------------------------------------------------------------ the worked example, run for real */

const run = (line, vars) => {
  const r = spawnSync(process.execPath, argvOf(line, vars), { cwd: ROOT, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
};
const commandLike = (pattern) => {
  const line = commands.find((l) => pattern.test(l));
  assert.ok(line, String(pattern));
  return line;
};
/** Every line of a documented output, "..." aside, is in the real output, in the same order. */
function shows(pattern, real) {
  const lines = real.split('\n');
  let at = 0;
  for (const want of outputAfter(pattern)) {
    if (want === '...') continue;
    const i = lines.indexOf(want, at);
    assert.ok(i >= 0, `not in the real output: ${want}`);
    at = i + 1;
  }
}

test('worked example: the file is written, PROVEN with the fixture values, INVALID with another hash', () => {
  assert.ok(shell.includes(`REGISTRY=${fixture.registry}`));
  assert.ok(shell.includes(`BLOCK_HASH=${fixture.blockHash}`));
  const make = shell.find((l) => l.startsWith('node --input-type=module -e '));
  const script = /^node --input-type=module -e "(.*)"$/.exec(make)[1];
  assert.ok(script.includes("'demo.cert.json'"));
  rmSync(demo, { force: true });
  execFileSync(process.execPath, ['--input-type=module', '-e', script.replace("'demo.cert.json'", JSON.stringify(demo))], { cwd: ROOT });

  const inspect = run(commandLike(/popper-verify\.mjs inspect/));
  assert.equal(inspect.code, 0);
  shows(/popper-verify\.mjs inspect/, inspect.out);

  const good = commandLike(/popper-verify\.mjs report demo\.cert\.json --registry \$REGISTRY --block-hash \$BLOCK_HASH$/);
  const proven = run(good);
  assert.equal(proven.code, 0, proven.out);
  shows(/popper-verify\.mjs report demo\.cert\.json --registry \$REGISTRY --block-hash \$BLOCK_HASH$/, proven.out);

  const wrong = run(commandLike(/--block-hash 0x(?:ab){32}$/));
  assert.equal(wrong.code, 1);
  shows(/--block-hash 0x(?:ab){32}$/, wrong.out);
  assert.ok(!/^PROVEN/m.test(wrong.out));

  const flat = run(commandLike(/popper-cert\.mjs verify demo\.cert\.json --registry \$REGISTRY --block-hash/));
  assert.equal(flat.code, 0);
  shows(/popper-cert\.mjs verify demo\.cert\.json --registry \$REGISTRY --block-hash/, flat.out);

  const id = run(commandLike(/popper-cert\.mjs id /));
  assert.equal(id.out.trim(), fixture.certificateId);
  shows(/popper-cert\.mjs id /, id.out);

  const json = run(commandLike(/--chain 31337 --json$/));
  assert.equal(json.code, 0);
  assert.equal(JSON.parse(json.out).chainBinding.status, 'MATCHED');

  const tiers = run(commandLike(/--tiers /));
  assert.equal(tiers.code, 0, tiers.out);

  const sdk = run(commandLike(/^node examples\//));
  assert.equal(sdk.code, 0, sdk.out);
});

test('worked example: the manifest commands give the output shown', () => {
  assert.equal(run(commandLike(/popper-cert-manifest\.mjs build/)).code, 0);
  const id = run(commandLike(/popper-cert-manifest\.mjs id/)).out.trim();
  writeFileSync(join(tmp, 'hashes.txt'), `35 ${fixture.blockHash}\n`);
  const vars = { ...VARS, MANIFEST_ID: id };
  const verified = run(commandLike(/popper-cert-manifest\.mjs verify/), vars);
  assert.equal(verified.code, 0, verified.out);
  shows(/popper-cert-manifest\.mjs verify/, verified.out);
  const listed = run(commandLike(/--manifest demo\.manifest\.json/), vars);
  assert.match(listed.out, /manifest +LISTED/);
});

test('the sample outputs that need a chain still use the wording of the tools', () => {
  for (const [path, phrase] of [
    ['tools/popper-anchor.mjs', 'anchor written: '], ['tools/popper-anchor.mjs', 'parent links back'],
    ['tools/popper-anchor.mjs', 'no header carries a chain id'], ['tools/popper-verify.mjs', 'MATCH, the frozen PopperRegistry build'],
    ['tools/popper-verify-current.mjs', 'current block'], ['client/js/cert-compare.js', 'the stored bond is identical at both blocks'],
    ['tools/popper-cert.mjs', 'registry codehash  '], ['tools/popper-cert.mjs', 'Readers must get the block hash and the registry address from their own source'],
  ]) {
    assert.ok(source(path).includes(phrase), `${path}: ${phrase}`);
    assert.ok(doc.includes(phrase.trim()), phrase);
  }
});

/* ------------------------------------------------------------------ the browser page and the Python verifier */

test('the browser steps use the labels, headlines and limits of views-cert.js', () => {
  const view = source('client/js/views-cert.js');
  const part = doc.slice(doc.indexOf('## In the browser'), doc.indexOf('## A second verifier'));
  assert.ok(part.length > 500);
  for (const label of [
    'Certificate file', 'Or paste the certificate', 'Expected registry address', 'Use the connected registry',
    'Trusted block hash (of the block the certificate is for)', 'Read the hash from both endpoints', 'Check certificate', 'Reason:',
    'PROVEN: CHAIN STATE', 'NOT PROVEN', 'INVALID',
  ]) {
    assert.ok(part.includes(label), `guide: ${label}`);
    assert.ok(view.includes(label), `views-cert.js: ${label}`);
  }
  const app = source('client/js/app.js');
  assert.ok(app.includes("navLink('Check a certificate', '#/certificate')"));
  assert.equal(MAX_CERTIFICATE_CHARS, 4 * 1024 * 1024);
  assert.match(part, /over 4 MiB are refused/);
  // "what the page leaves to the command line": it imports none of the modules that would do those checks
  const imports = [...view.matchAll(/from '\.\/([a-z-]+)\.js'/g)].map((m) => m[1]);
  assert.ok(imports.includes('certificate'));
  for (const name of ['cert-report', 'code-check', 'block-anchor', 'cert-compare', 'cert-manifest', 'tiers']) assert.ok(!imports.includes(name), 'the page imports ' + name + ' now: update the guide');
  assert.ok(existsSync(join(ROOT, 'client/index.html')));
});

test('the report page section uses the labels of views-verify.js, and the page does what the section says', async () => {
  const view = source('client/js/views-verify.js');
  const part = doc.slice(doc.indexOf('### The four-part report as a page'), doc.indexOf('## A second verifier'));
  assert.ok(part.length > 500);
  for (const label of [
    'Certificate file', 'Or paste the certificate', 'Expected registry address', 'Trusted block hash', 'Registry code file', 'Block anchor file',
    'Current state file', 'Manifest file', 'Expected manifest id (with a manifest file)', 'Expected chain id', 'Check certificate',
    'Download report JSON', 'NOT PROVEN',
  ]) {
    assert.ok(part.includes(label), `guide: ${label}`);
    assert.ok(view.includes(label), `views-verify.js: ${label}`);
  }
  assert.deepEqual([verifyRoute.path, verifyRoute.navLabel], ['/verify', 'Verify']);
  assert.match(part, /`#\/verify` \(the nav link is "Verify"/);
  // "uses no connection": the page imports nothing that could ask an endpoint or read saved settings
  const imports = [...view.matchAll(/from '\.\/([a-z-]+)\.js'/g)].map((m) => m[1]);
  assert.ok(imports.includes('cert-evidence'));
  for (const name of ['rpc', 'sources', 'registry', 'tiers']) assert.ok(!imports.includes(name), 'the page imports ' + name + ' now: update the guide');
  // from config.js only the chain id parser, which popper-verify uses too: nothing that reads saved settings or the address
  assert.deepEqual([...view.matchAll(/import \{([^}]*)\} from '\.\/config\.js'/g)].map((m) => m[1].trim()), ['parseChainId']);
  await withFakeDom(async () => {
    const page = renderVerify();
    const byId = (id) => findAll(page, (n) => n.attrs.id === id)[0];
    const type = (id, value) => {
      byId(id).value = value;
      fire(byId(id), 'input');
    };
    const check = async () => {
      await fire(findAll(page, (n) => n.tag === 'form')[0], 'submit');
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    };
    type('verify-paste', canonicalJson(fixture.certificate));
    type('verify-registry', fixture.registry);
    await check();
    // no block hash typed: not proven, and the hash that only the file vouches for stays off the screen
    assert.match(textOf(page), /NOT PROVEN/);
    assert.ok(!textOf(page).includes(fixture.blockHash));
    type('verify-hash', fixture.blockHash);
    assert.doesNotMatch(textOf(page), /PROVEN/); // changing an input removed the report
    await check();
    assert.match(textOf(page), /PROVEN/);
    assert.doesNotMatch(textOf(page), /NOT PROVEN/);
    assert.equal(findAll(page, (n) => n.tag === 'button' && n.text === 'Download report JSON').length, 1);
    // what the section says about the chain id: declared when left empty, a match or the CHAIN failure when typed
    assert.match(part, /only declared by the file/);
    assert.match(textOf(page), /declared by the file only/);
    assert.match(part, /`IDENTITY_MISMATCH`/);
    type('verify-chain', '31337');
    await check();
    assert.match(textOf(page), /the id you typed/);
    type('verify-chain', '1');
    await check();
    assert.match(textOf(page), /Failure class IDENTITY_MISMATCH, code CHAIN/);
    stopVerify();
  });
});

test('the page, driven as the guide says: typed values prove the demo file, and a changed input removes the answer', async () => {
  await withFakeDom(async () => {
    resetCertDraft();
    const page = renderCertificate(certConnection({ connected: false }));
    const byId = (id) => findAll(page, (n) => n.attrs.id === id)[0];
    const type = (id, value) => {
      byId(id).value = value;
      fire(byId(id), 'input');
    };
    type('cert-paste', canonicalJson(fixture.certificate));
    type('cert-registry', fixture.registry);
    type('cert-hash', fixture.blockHash);
    await fire(findAll(page, (n) => n.tag === 'form')[0], 'submit');
    const out = textOf(byId('cert-out'));
    for (const part of ['PROVEN: CHAIN STATE', 'What you relied on', 'vault', 'Factual truth', 'What this does not prove', fixture.certificateId, CLAIM_STATEMENT]) {
      assert.ok(out.includes(part), part);
    }
    type('cert-registry', fixture.registry + ' ');
    assert.equal(textOf(byId('cert-out')), '');

    // a wrong hash is a verdict with a code; text that cannot be read as a certificate gets one line, no verdict and no code
    type('cert-hash', '0x' + 'ab'.repeat(32));
    await fire(findAll(page, (n) => n.tag === 'form')[0], 'submit');
    assert.match(textOf(byId('cert-out')), /^INVALID[\s\S]*Reason: BLOCK_HASH: /);
    type('cert-paste', 'not a certificate');
    await fire(findAll(page, (n) => n.tag === 'form')[0], 'submit');
    assert.equal(textOf(byId('cert-out')), '');
    assert.equal(textOf(byId('cert-live')), 'not valid JSON');
    assert.match(doc, /no verdict and no code[^\n]*That is not a pass/);
  });
});

const python = spawnSync('python3', ['--version']).status === 0;

test('the Python command in the guide gives PROVEN for the demo certificate', { skip: !python && !process.env.CI_REQUIRE_PYTHON && 'python3 is not on PATH' }, () => {
  const line = shell.find((l) => l.startsWith('python3 -I tools/py/popper_cert_verify.py '));
  assert.ok(line);
  writeFileSync(demo, canonicalJson(fixture.certificate));
  const run_ = (argv) => spawnSync('python3', argv, { cwd: ROOT, encoding: 'utf8' });
  const argv = ['-I', ...argvOf(line).slice(1)];
  const good = run_(argv);
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.match(good.stdout, /^PROVEN\n/);
  assert.equal(run_(argv.map((a) => (a === fixture.blockHash ? '0x' + 'ab'.repeat(32) : a))).status, 1);
  // exit 2 is for what the reader typed; a malformed certificate file is INVALID and exits 1
  assert.equal(run_(argv.map((a) => (a === fixture.blockHash ? '0x12' : a))).status, 2);
  writeFileSync(demo, 'not a certificate');
  const junk = run_(argv);
  writeFileSync(demo, canonicalJson(fixture.certificate));
  assert.equal(junk.status, 1);
  assert.match(junk.stdout, /^INVALID /);
  for (const text of [doc, source('tools/py/README.md')]) assert.match(text.replace(/\s+/g, ' '), /malformed certificate file (?:included|is INVALID and exits 1)/);
  const help = run_(['-I', 'tools/py/popper_cert_verify.py', '--help']).stdout;
  for (const flag of ['--registry', '--block-hash', '--registry-codehash', '--chain', '--json']) assert.ok(help.includes(flag), flag);
  assert.ok(!/--anchor|--current|--manifest/.test(help), 'the Python verifier takes evidence now: update the guide');
});

/* ------------------------------------------------------------------ names, claim statement, limits */

test('the claim statement is the one in the code, wherever it is quoted', () => {
  assert.ok(doc.includes(`> ${CLAIM_STATEMENT}\n`), 'update the quoted sentence in the guide');
  for (const [line] of doc.matchAll(/^.*This is about what a contract stored.*$/gm)) assert.ok(line.includes(CLAIM_STATEMENT), line);
});

test('every status and failure class of the code is in the guide', () => {
  const all = [STATUS, FAILURE_CLASS, COMPARE_STATUS, MANIFEST_STATUS, ENTRY_CODE, CODE_STATUS].flatMap((o) => Object.values(o));
  for (const name of [...all, 'UNKNOWN', 'NOT_CHECKED', 'ERROR', 'PINNED', 'LISTED_BY_HOST', 'LISTED', 'NOT_LISTED', 'NOT_AUTHENTIC', 'UNUSABLE', 'NOT_EVALUATED']) {
    assert.ok(doc.includes('`' + name + '`'), name);
  }
});

const SOURCES = [
  'client/js/certificate.js', 'client/js/cert-report.js', 'client/js/cert-formats.js', 'client/js/cert-compare.js', 'client/js/cert-manifest.js',
  'client/js/code-check.js', 'client/js/mpt.js', 'client/js/rlp.js', 'tools/popper-cert.mjs', 'tools/popper-verify-current.mjs',
].map(source).join('\n');

test('every upper case name in code marks exists in the source', () => {
  const names = [...doc.matchAll(/`([A-Z][A-Z_]{2,})(\*?)`/g)];
  assert.ok(names.length > 40);
  for (const [, name, star] of names) assert.ok(new RegExp(`\\b${name}${star ? '' : '\\b'}`).test(SOURCES), name);
});

test('the failure class table matches classifyFailure and leaves no code out', () => {
  const rows = [...doc.matchAll(/^\| `([A-Z_]+)` \| (`[^|]*) \|/gm)].filter(([, cls]) => Object.hasOwn(FAILURE_CLASS, cls));
  assert.deepEqual(rows.map((r) => r[1]).sort(), Object.values(FAILURE_CLASS).sort());
  const listed = new Set();
  for (const [, cls, cell] of rows) {
    for (const [, code] of cell.matchAll(/`([A-Z_*]+)`/g)) {
      listed.add(code);
      assert.equal(classifyFailure(code.replace('*', code.startsWith('RLP') ? 'SIZE' : 'NODE')), cls, code);
    }
  }
  const table = /const byClass = \{([\s\S]*?)\n\};/.exec(source('client/js/cert-report.js'));
  assert.ok(table, 'byClass moved: update this test');
  for (const [, code] of table[1].matchAll(/'([A-Z_]+)'/g)) {
    const shown = /^(RLP|MPT)_/.test(code) ? code.replace(/_.*/, '_*') : code;
    assert.ok(listed.has(shown), code);
  }
});

/** popper-verify report on the demo certificate, with extra evidence files given as text. */
async function demoReport(args, files = {}, cert = fixture.certificate, hash = fixture.blockHash) {
  let out = '';
  const code = await verifyMain(['report', 'c', '--registry', fixture.registry, '--block-hash', hash, ...args, '--json'], {
    writeOut: (l) => (out += l), writeErr: () => {}, readInput: async (path) => files[path] ?? canonicalJson(cert),
  });
  return { code, report: JSON.parse(out) };
}
/** One line of the document (a table row, a list item or a paragraph) that starts like this. */
const lineOf = (start) => {
  const line = doc.split('\n').find((l) => l.startsWith(start));
  assert.ok(line, start);
  return line;
};

test('registry code file: text that is not hex is unusable evidence, not a mismatch', async () => {
  const text = await demoReport(['--registry-code', 'code'], { code: 'hello\n' });
  assert.deepEqual([text.report.failure.class, text.report.registryCode.status], ['EVIDENCE_INVALID', 'NOT_CHECKED']);
  const other = await demoReport(['--registry-code', 'code'], { code: '0x\n' }); // what cast prints for an address without code
  assert.deepEqual([other.report.failure.class, other.report.registryCode.code], ['IDENTITY_MISMATCH', 'LENGTH']);
  const listed = /`MISMATCH` comes with a code:(.*?)Any of them/.exec(lineOf('A match does **not**'))[1];
  const reachable = [...source('client/js/code-check.js').matchAll(/result\('([A-Z_]+)'\)/g)].map((m) => m[1]).filter((c) => c !== 'HEX');
  assert.deepEqual([...listed.matchAll(/`([A-Z_]+)`/g)].map((m) => m[1]).sort(), [...new Set(reachable)].sort());
  assert.match(lineOf('A match does **not**'), /not one line of hex .*`EVIDENCE_INVALID`/);
});

test('a bond that is CHANGED, CLOSED or UNKNOWN now does not fail the report, and the guide says so', async () => {
  const { certificateId, blockHash, certificate } = fixture;
  // the shapes the comparison really gives: closing writes the state and the closing time together
  for (const [status, changed] of [['CHANGED', ['shares']], ['CLOSED', ['state', 'closedAt']], ['UNKNOWN', []]]) {
    const at = status === 'UNKNOWN' ? { blockNumber: null, blockHash: null } : { blockNumber: '99', blockHash: '0x' + 'cd'.repeat(32) };
    const now = JSON.stringify({
      ok: false, currentState: { status, ...at, ageSeconds: null, changed }, current: { status, changed, ...at }, reason: 'x',
      certificate: { bondId: certificate.bondId, blockNumber: certificate.block.number, blockHash, certificateId }, endpoints: 1, warnings: [], trust: 'x', statement: 'x',
    });
    const { code, report } = await demoReport(['--current', 'now'], { now });
    assert.deepEqual([code, report.status, report.currentState.status], [0, 'PROVEN', status]);
  }
  assert.match(lineOf('The report is about the certified block'), /`PROVEN` and exits 0 when the current state is `CHANGED`, `CLOSED` or `UNKNOWN`/);
  assert.match(lineOf('| `popper-verify report` |'), /`CHANGED`, `CLOSED` or `UNKNOWN`/);
});

test('popper-cert gives a damaged header the code BLOCK_HASH, and the guide warns about it', async () => {
  const cert = structuredClone(fixture.certificate);
  cert.block.headerRlp = cert.block.headerRlp.replace(/..$/, (x) => (x === '00' ? '01' : '00'));
  let out = '';
  await certMain(['verify', 'c', '--registry', fixture.registry, '--block-hash', fixture.blockHash], { writeOut: (l) => (out += l), readInput: async () => canonicalJson(cert) });
  assert.match(out, /does not hash to block\.hash \[BLOCK_HASH\]/);
  assert.deepEqual((await demoReport([], {}, cert)).report.failure.code, 'HEADER_HASH');
  assert.match(lineOf('Every failure in the report'), /`BLOCK_HASH` where the report says `HEADER_HASH`/);
});

test('the BOND code also covers a bond id the registry does not have', () => {
  const chain = makeChain(); // one bond
  const word = (v) => '0x' + v.toString(16).padStart(64, '0');
  assert.throws(() => buildCertificate({
    chainId: 1n, registry: REGISTRY, bondId: 2n, block: chain.block, registryProof: chain.getProof(REGISTRY, certificateSlots(2n, 0).map(word)),
    verifier: VERIFIER, verifierProof: chain.getProof(VERIFIER),
  }), (e) => e.code === 'BOND' && /bond #2 does not exist/.test(e.message));
  assert.match(lineOf('| `STATE_IMPOSSIBLE` |'), /bond that does not exist/);
});

test('the limits are the ones in the code', () => {
  const counts = /HEADER_FIELD_COUNTS = new Set\(\[([0-9, ]+)\]\)/.exec(source('client/js/certificate.js'))[1].split(', ');
  assert.ok(doc.includes(`${counts.slice(0, -1).join(', ')} or ${counts.at(-1)} fields`), counts.join());
  assert.ok(doc.includes(`at most ${MAX_ANCHOR_HEADERS - 1} blocks back`));
  const confirmations = /DEFAULT_CONFIRMATIONS = (\d+)n/.exec(source('tools/popper-cert.mjs'))[1];
  assert.ok(doc.includes(`certifies ${confirmations} blocks below the head`));
  for (const what of ['chain id is declared, not proven', 'canonical deployment', 'No finality statement', 'Nothing after the certified block', 'archive node']) {
    assert.ok(doc.includes(what), what);
  }
});

test('what the guide says about the client, the SDK and the registry list is still so', () => {
  assert.equal(JSON.parse(source('client/tiers.json')).registries.length, 0, 'a registry is published now: update "What you bring yourself"');
  const sdk = source('sdk/index.mjs');
  assert.match(sdk, /export \* as certificate from/);
  // Every namespace the integrator section names is exported under that name, from the module the name suggests.
  const named = { certReport: 'cert-report', blockAnchor: 'block-anchor', certManifest: 'cert-manifest', certCompare: 'cert-compare', codeCheck: 'code-check' };
  const section = doc.slice(doc.indexOf('**From the SDK.**'));
  for (const [name, file] of Object.entries(named)) {
    assert.ok(section.includes(`\`${name}\``), `${name} is not named in the integrator section`);
    assert.ok(sdk.includes(`export * as ${name} from '../client/js/${file}.js';`), `${name} is not exported by the SDK`);
  }
  for (const example of ['verify-certificate.mjs', 'verify-with-report.mjs']) {
    assert.ok(section.includes(`node examples/${example} `), example);
    assert.ok(source(`examples/${example}`).length > 0);
  }
});
