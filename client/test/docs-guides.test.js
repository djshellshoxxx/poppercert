// docs-guides.test.js - docs/guides/architecture.md and integration.md against the checkout: links, paths and source line
// references exist, SDK names used in snippets are exported, the documented example and tool commands are accepted and the
// examples really run offline, Mermaid blocks look well formed, and the wording rules hold. Lives in client/test so that it
// also runs for documentation-only pull requests. No forge build and no network needed. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as sdk from '../../sdk/index.mjs';
import { main as readBond } from '../../examples/read-bond.mjs';
import { main as verifyCert } from '../../examples/verify-certificate.mjs';
import { main as buildTx } from '../../examples/build-unsigned-tx.mjs';
import { main as monitor } from '../../examples/monitor-due-actions.mjs';
import { KEEPER_ABI } from '../../tools/popper-keeper.mjs';
import { selector } from '../js/abi.js';
import { RpcClient } from '../js/rpc.js';
import { fakeNode, strWord, word, REG, VAULT } from './helpers/fake-node.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path) => readFileSync(resolve(ROOT, path), 'utf8');
const DOCS = ['docs/guides/architecture.md', 'docs/guides/integration.md'].map((path) => ({ path, text: read(path) }));
const [ARCHITECTURE, INTEGRATION] = DOCS.map((d) => d.text);
const EXAMPLES = { 'read-bond': readBond, 'verify-certificate': verifyCert, 'build-unsigned-tx': buildTx, 'monitor-due-actions': monitor };

/** Fenced blocks of one language. */
const blocks = (text, lang) => [...text.matchAll(/^```(\w+)\n([\s\S]*?)^```$/gm)].filter((m) => m[1] === lang).map((m) => m[2]);
const prose = (text) => text.replace(/^```[\s\S]*?^```$/gm, '');
/** GitHub's heading anchor. */
const slug = (heading) => heading.trim().toLowerCase().replace(/[^\w\- ]/g, '').replaceAll(' ', '-');
const anchors = (text) => new Set([...prose(text).matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1])));
const links = (text) => [...prose(text).matchAll(/\[([^\]]*)\]\(([^)\s]+)\)/g)].map((m) => ({ label: m[1], target: m[2] }));
/** Argument vectors of the `node <dir>/<name>.mjs ...` lines in the bash blocks of the integration guide. */
const commands = (dir) => blocks(INTEGRATION, 'bash').flatMap((b) => b.split('\n'))
  .filter((l) => l.startsWith(`node ${dir}/`))
  .map((l) => {
    const [, script, ...argv] = l.split(' ');
    return { line: l, script, name: script.slice(dir.length + 1, -4), argv };
  });

test('every relative link and anchor in both guides resolves', () => {
  for (const doc of DOCS) {
    const found = links(doc.text);
    assert.ok(found.length > 15, `${doc.path}: too few links, is the pattern broken?`);
    for (const { target } of found) {
      assert.doesNotMatch(target, /^[a-z]+:/, `${doc.path}: external link ${target}`);
      const [path, anchor] = target.split('#');
      const file = path ? resolve(ROOT, dirname(doc.path), path) : resolve(ROOT, doc.path);
      assert.ok(existsSync(file), `${doc.path}: ${target} does not exist`);
      if (anchor === undefined) continue;
      if (file.endsWith('.md')) assert.ok(anchors(readFileSync(file, 'utf8')).has(anchor), `${doc.path}: no heading for ${target}`);
      else assert.match(anchor, /^L\d+(-L\d+)?$/, `${doc.path}: ${target}`);
    }
  }
});

test('source line references point into src/ and at the thing they name', () => {
  let checked = 0;
  for (const doc of DOCS) {
    for (const { label, target } of links(doc.text)) {
      const at = /#L(\d+)(?:-L(\d+))?$/.exec(target);
      if (!at) continue;
      assert.match(target, /^\.\.\/\.\.\/src\//, `${doc.path}: line numbers only for the frozen src/: ${target}`);
      const lines = read(target.split('#')[0].slice('../../'.length)).split('\n');
      const [from, to] = [Number(at[1]), Number(at[2] ?? at[1])];
      assert.ok(from <= to && to <= lines.length, `${doc.path}: ${target} is out of range`);
      const named = /(\w+) L\d/.exec(label)?.[1];
      if (!named || named === 'notes') continue;
      assert.ok(lines.slice(from - 1, to).join('\n').toLowerCase().includes(named.toLowerCase()), `${doc.path}: ${named} is not at ${target}`);
      checked++;
    }
  }
  assert.ok(checked > 15, `only ${checked} named line references checked`);
});

test('every repository path written as code or imported in a snippet exists', () => {
  const pathLike = /^(?:client|tools|sdk|examples|extensions|src|docs|script|deploy)\/[\w./-]+$/;
  for (const doc of DOCS) {
    for (const [, code] of prose(doc.text).matchAll(/`([^`\n]+)`/g)) {
      const first = code.split(' ')[0];
      if (pathLike.test(first)) assert.ok(existsSync(resolve(ROOT, first)), `${doc.path}: ${first}`);
    }
    for (const [, spec] of blocks(doc.text, 'js').join('\n').matchAll(/from '(\.[^']+)'/g)) {
      assert.ok(statSync(resolve(ROOT, spec)).isFile(), `${doc.path}: import ${spec}`);
    }
  }
});

test('every SDK name the guides use is exported by sdk/index.mjs', () => {
  const used = [...INTEGRATION.matchAll(/\bpopper\.(\w+)\.(\w+)/g)];
  assert.ok(used.length >= 6, 'expected the guide to use the SDK');
  for (const [name, namespace, member] of used) assert.ok(sdk[namespace]?.[member] !== undefined, `${name} is not exported`);
  // the prose names these two as the only parser and verifier
  assert.equal(typeof sdk.certificate.parseCertificate, 'function');
  assert.equal(typeof sdk.certificate.verifyCertificate, 'function');
});

/* ------------------------------------------------------------------ running what is documented */

const TOKEN = { decimals: word(6), symbol: strWord('USD') };

/** The shared fake node does not answer the keeper's extra reads: add those, delegate everything else. */
function keeperNode(url) {
  const base = fakeNode({ url, ...TOKEN });
  const extra = new Map([
    [selector(KEEPER_ABI.MAX_SKIM_ELAPSED), word(90 * 86_400)], [selector(KEEPER_ABI.MAX_YIELD_BPS_PER_YEAR), word(10_000)],
    [selector(KEEPER_ABI.shareCredits), word(0)], [selector(KEEPER_ABI.convertToShares), word(5)], [selector(KEEPER_ABI.previewWithdraw), word(5)],
  ]);
  return new RpcClient(url, {
    fetch: async (u, init) => {
      const requests = JSON.parse(init.body);
      const answers = await Promise.all([requests].flat().map(async (r) => {
        const hit = r.method === 'eth_call' && extra.get(r.params[0].data.slice(0, 10));
        if (hit) return { jsonrpc: '2.0', id: r.id, result: hit };
        return (await base.fetch(u, { ...init, body: JSON.stringify(r) })).json();
      }));
      return new Response(JSON.stringify(Array.isArray(requests) ? answers : answers[0]));
    },
  });
}

async function run(main, argv, io = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), ...io });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const fixture = JSON.parse(read('client/test/fixtures/certificate-anvil.json'));

/** Swap the guide's placeholders for what the fake node and the captured certificate hold. */
function filled(argv, certPath) {
  const values = { '--registry': certPath ? fixture.registry : REG, '--cert': certPath, '--trusted-block-hash': fixture.blockHash, '--block-hash': fixture.blockHash };
  return argv.map((a, i) => (argv[i - 1] in values && values[argv[i - 1]] ? values[argv[i - 1]] : a));
}

test('all four examples named in the guide run offline with the documented arguments', async () => {
  const documented = commands('examples');
  assert.deepEqual([...new Set(documented.map((c) => c.name))].sort(), Object.keys(EXAMPLES).sort());
  const dir = mkdtempSync(join(tmpdir(), 'popper-docs-'));
  try {
    const cert = join(dir, 'cert.json');
    writeFileSync(cert, JSON.stringify(fixture.certificate));
    const expect = {
      'read-bond': /agreed by 2 endpoints/,
      'verify-certificate': /status: PROVEN/,
      'build-unsigned-tx': /"safeBatch"/,
      'monitor-due-actions': /cross-checked against 2 endpoints/,
    };
    const io = {
      'read-bond': { mkClient: (u) => fakeNode({ url: u, ...TOKEN }) },
      'monitor-due-actions': { mkClient: keeperNode },
    };
    for (const c of documented) {
      const r = await run(EXAMPLES[c.name], filled(c.argv, c.name === 'verify-certificate' ? cert : null), io[c.name]);
      assert.equal(r.code, 0, `${c.line}\n${r.out}\n${r.err}`);
      assert.match(r.out, expect[c.name], c.line);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('documented tool commands use options the tools list, and the offline ones run', () => {
  const documented = commands('tools');
  assert.ok(documented.length >= 4);
  const dir = mkdtempSync(join(tmpdir(), 'popper-docs-'));
  try {
    const cert = join(dir, 'cert.json');
    writeFileSync(cert, JSON.stringify(fixture.certificate));
    const node = (...args) => spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8', timeout: 20_000 });
    for (const c of documented) {
      const help = node(resolve(ROOT, c.script), '--help');
      assert.equal(help.status, 0, `${c.script} --help: ${help.stderr}`);
      for (const flag of c.argv.filter((a) => a.startsWith('--'))) assert.match(help.stdout, new RegExp(`${flag}(?![\\w-])`), `${c.line}: ${flag} is not in --help`);
    }
    const offline = documented.filter((c) => c.name === 'popper-verify' || c.name === 'popper-tx');
    assert.equal(offline.length, 2);
    for (const c of offline) {
      const argv = filled(c.argv, c.name === 'popper-verify' ? fixture && cert : null).map((a) => (a === 'cert.json' ? cert : a));
      const r = node(resolve(ROOT, c.script), ...argv);
      assert.equal(r.status, 0, `${c.line}\n${r.stdout}\n${r.stderr}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('statements about reveals, routes, schemas and deployment match the code they describe', () => {
  // popper-cli refuses a reveal without --rpc, so wherever the guides point at it they must say so
  const refused = spawnSync(process.execPath, [resolve(ROOT, 'tools/popper-cli.mjs'), 'hunter', 'reveal', '--backup', 'none.json'], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(INTEGRATION, /`tools\/popper-cli\.mjs hunter reveal --backup <file> --rpc <url>`/);
  for (const doc of DOCS) assert.match(doc.text, /`--offline`/, `${doc.path}: --offline and --force skip the timing check`);

  const routes = read('client/js/routes.js');
  const unlinked = /Some more views exist[\s\S]*?\n\n/.exec(ARCHITECTURE)[0];
  const [registered, unregistered] = unlinked.split('registers the first four');
  assert.ok(unregistered, 'the guide says which views routes.js registers');
  const named = [...registered.matchAll(/\[(views-[a-z]+\.js)\]/g)].map((m) => m[1]).filter((v) => v !== 'views-cert.js');
  assert.deepEqual(named.map((v) => routes.includes(`from './${v}'`)), [true, true, true, true, false], named.join(' '));
  assert.match(unregistered, /does not import it yet/);
  assert.ok(!read('client/js/app.js').includes("'./routes.js'"), 'app.js uses the route registry now: update the guide');
  assert.ok(read('client/js/app.js').includes("'./views-cert.js'"), 'the guide names views-cert.js as a reachable page');

  // not every format has a schema (the pool keeper's report is one without), so "each file" would be false
  const schemas = read('docs/schemas/README.md');
  assert.ok(schemas.includes('popper-verification-report/v1'));
  assert.ok(!schemas.includes('pool-keeper'), 'the pool keeper report has a schema now: pick another example');
  for (const doc of DOCS) assert.doesNotMatch(doc.text, /for (each file|the files) the tools write/i, doc.path);

  // rehearse-local runs the deployment script against its own node
  assert.match(read('tools/rehearse-local.mjs'), /forgeScript\('Deploy\.s\.sol'/);
  assert.doesNotMatch(ARCHITECTURE, /No tool here does\./);
  assert.match(ARCHITECTURE, /only `rehearse-local\.mjs` runs it, against its own local node/);
});

test('the SDK snippet reads a bond through two endpoints and refuses a disagreement', async () => {
  const [snippet, ...others] = blocks(INTEGRATION, 'js');
  assert.equal(others.length, 0, 'a second JS snippet needs its own check here');
  const dir = mkdtempSync(join(tmpdir(), 'popper-docs-'));
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  try {
    const source = snippet
      .replace("'./sdk/index.mjs'", `'${pathToFileURL(resolve(ROOT, 'sdk/index.mjs'))}'`)
      .replace(/const REGISTRY = '0x[0-9a-f]{40}';/, `const REGISTRY = '${REG}';`);
    const attempt = async (name, second) => {
      globalThis.fetch = async (url, init) => {
        if (second.dead && String(url).includes('rpc-b')) throw new TypeError('unreachable');
        return fakeNode({ url: String(url), ...TOKEN, ...(String(url).includes('rpc-b') ? second : {}) }).fetch(url, init);
      };
      const file = join(dir, `${name}.mjs`);
      writeFileSync(file, source);
      await import(pathToFileURL(file).href);
    };
    const lines = [];
    console.log = (l) => lines.push(l);
    await attempt('agree', {});
    assert.match(lines.join('\n'), /^block 5, state 1 /);
    await assert.rejects(attempt('differ', { bondOverrides: { state: 3n } }), /not checked|disagree|differ/i);
    // an unreachable second endpoint leaves one source, and an unread part leaves a gap: neither may print a bond
    await assert.rejects(attempt('dead', { dead: true }), /not checked/);
    await assert.rejects(attempt('partial', { codeFails: [VAULT] }), /not checked/);
    assert.equal(lines.length, 1);
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the Solidity snippet names every Policy field of PopperTrustGateLib, and pins claim, verifier and vault', () => {
  const [snippet] = blocks(INTEGRATION, 'solidity');
  const gate = read('extensions/PopperTrustGate.sol');
  const struct = /struct Policy \{([\s\S]*?)\n    \}/.exec(gate)?.[1];
  assert.ok(struct, 'PopperTrustGate.sol no longer has struct Policy');
  const fields = [...struct.matchAll(/^\s+\w+ (\w+);$/gm)].map((m) => m[1]);
  const literal = /PopperTrustGateLib\.Policy\(\{([\s\S]*?)\}\);/.exec(snippet)[1];
  const given = [...literal.matchAll(/^\s+(\w+):/gm)].map((m) => m[1]);
  assert.deepEqual(given, fields);
  for (const pin of ['requiredVault', 'expectedVerifierCodehash', 'expectedClaimHash']) {
    assert.doesNotMatch(literal, new RegExp(`${pin}: (address|bytes32)\\(0\\)`), pin);
  }
  assert.match(gate, /library PopperTrustGateLib \{/);
  assert.match(gate, /function enforce\(IPopperRegistry registry, uint256 bondId, Policy memory policy\) internal view/);
  assert.match(INTEGRATION, /Pending re-check/);
});

/* ------------------------------------------------------------------ diagrams and wording */

/** Strips quoted text, then checks that (), [] and {} nest properly. */
function balanced(text) {
  const open = { ')': '(', ']': '[', '}': '{' };
  const stack = [];
  for (const ch of text.replace(/"[^"\n]*"/g, '')) {
    if (Object.values(open).includes(ch)) stack.push(ch);
    else if (ch in open && stack.pop() !== open[ch]) return false;
  }
  return stack.length === 0;
}

test('Mermaid blocks have a diagram type, balanced brackets and closed subgraphs', () => {
  const found = blocks(ARCHITECTURE, 'mermaid');
  const types = found.map((b) => b.trimStart().split(/\s/)[0]);
  assert.ok(types.includes('flowchart'), 'the component diagram');
  assert.ok(types.filter((t) => t === 'sequenceDiagram').length >= 2, 'the two data flows');
  for (const block of found) {
    assert.match(block, /^(flowchart (TB|LR)|sequenceDiagram)\n/);
    assert.ok(balanced(block), block);
    assert.equal(block.match(/^\s*subgraph\b/gm)?.length ?? 0, block.match(/^\s*end$/gm)?.length ?? 0, block);
    assert.doesNotMatch(block, /;/, 'a semicolon ends a Mermaid statement early');
  }
  assert.ok(!balanced('a[b'), 'the check can fail');
  assert.match(ARCHITECTURE, /^## Data flow: create a bond$/m);
  assert.match(ARCHITECTURE, /^## Data flow: falsify a bond$/m);
});

test('wording: no em dash, no unnegated claim of audit or safety, and the warnings an integrator needs', () => {
  for (const doc of DOCS) {
    assert.ok(!doc.text.includes('\u2014'), `${doc.path}: em dash`);
    for (const sentence of doc.text.split(/(?<=[.!?|])\s+|\n\n/)) {
      if (!/\baudited\b|risk-free|production[- ]ready/i.test(sentence)) continue;
      assert.match(sentence, /\b(no|not|never|none|nothing)\b/i, `${doc.path}: ${sentence}`);
    }
  }
  assert.match(INTEGRATION, /open bond is not proof of its claim/i);
  assert.match(INTEGRATION, /Tiers are hints/);
  // a reveal is never something these guides tell anyone to assemble or print themselves
  for (const block of DOCS.flatMap((d) => blocks(d.text, 'bash'))) assert.doesNotMatch(block, /reveal/i);
});
