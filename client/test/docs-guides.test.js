// docs-guides.test.js - docs/guides/architecture.md and integration.md against the checkout: links, paths and source line
// references exist, SDK names used in snippets are exported, the documented example and tool commands are accepted and the
// examples really run offline, Mermaid blocks look well formed, and the wording rules hold. Lives in client/test so that it
// also runs for documentation-only pull requests. No forge build and no network needed. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as sdk from '../../sdk/index.mjs';
import { main as readBond } from '../../examples/read-bond.mjs';
import { main as verifyCert } from '../../examples/verify-certificate.mjs';
import { main as buildTx } from '../../examples/build-unsigned-tx.mjs';
import { main as monitor } from '../../examples/monitor-due-actions.mjs';
import { KEEPER_ABI } from '../../tools/popper-keeper.mjs';
import { foundryTestEnv } from '../../tools/lib/test-env.mjs';
import { selector } from '../js/abi.js';
import { buildCanaryBackup, parseCanaryBackup } from '../js/claim-build.js';
import { buildCommitBackup } from '../js/commit.js';
import { parseCommitBackup } from '../js/commit-backup.js';
import { classifyFailure } from '../js/cert-report.js';
import { RpcClient } from '../js/rpc.js';
import { ADVISORY } from '../js/preflight.js';
import { EXTENSION_ACTIONS } from '../js/ext-tx-export.js';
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
  // popper-tx and popper-pools follow the same rule: the guides say so
  const tx = spawnSync(process.execPath, [resolve(ROOT, 'tools/popper-tx.mjs'), 'export', 'revealAndFalsify', '--backup', 'none.json', '--out', join(tmpdir(), 'popper-docs-never-written.json'), '--registry', REG, '--chain', '1'], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(tx.status, 2, tx.stderr);
  assert.match(tx.stderr, /--offline/);
  // --force overrides a failed check, it does not replace saying --rpc or --offline
  const forced = spawnSync(process.execPath, [resolve(ROOT, 'tools/popper-cli.mjs'), 'hunter', 'reveal', '--backup', 'none.json', '--force'], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(forced.status, 2, forced.stderr);
  for (const doc of DOCS) assert.match(doc.text, /`--force`\s+turns\s+a\s+failed\s+check\s+into\s+a\s+warning/, doc.path);
  assert.match(ARCHITECTURE, /in `tools\/` are Node 22 programs [^.]*, plus one Python script/); // tools/py is not
  for (const doc of DOCS) assert.match(doc.text, /popper-tx\.mjs export revealAndFalsify`[\s\S]{0,20}follows the same rule/, doc.path);
  const pools = spawnSync(process.execPath, [resolve(ROOT, 'tools/popper-pools.mjs'), 'hunt', 'reveal', '--backup', 'none.json'], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(pools.status, 2, pools.stderr);
  assert.match(pools.stderr, /--offline/, 'popper-pools hunt reveal changed: update the architecture guide');
  assert.match(read('tools/popper-pools.mjs'), /from '\.\/lib\/reveal-rule\.mjs'/, 'popper-pools left the shared rule: update the architecture guide');
  assert.match(ARCHITECTURE, /and so does the pooled `popper-pools\.mjs hunt reveal`/);
  for (const doc of DOCS) assert.match(doc.text, /`--offline`/, `${doc.path}: --offline and --force skip the timing check`);

  const routes = read('client/js/routes.js');
  const linked = /(\w+) more pages are registered in[\s\S]*?\n\n/.exec(ARCHITECTURE);
  assert.ok(linked, 'the paragraph about the registered pages is gone');
  // the guide names exactly the views routes.js registers, and its count is theirs
  const registered = [...routes.matchAll(/from '\.\/(views-[a-z]+\.js)'/g)].map((m) => m[1]);
  const named = [...linked[0].matchAll(/\[(views-[a-z]+\.js)\]/g)].map((m) => m[1]);
  assert.deepEqual([...named].sort(), [...registered].sort());
  assert.equal(['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'].indexOf(linked[1]), registered.length, 'the count in the guide');
  for (const view of named) assert.ok(existsSync(resolve(ROOT, 'client/js', view)), view);
  // "linked from the section menu" holds only while app.js uses the registry for the route, the link and the stop
  const app = read('client/js/app.js');
  for (const name of ['resolveRoute', 'renderRouted', 'addExtraNav', 'stopExtraRoutes']) {
    assert.ok(new RegExp(`import \\{[^}]*\\b${name}\\b[^}]*\\} from './routes\\.js';`).test(app), `app.js no longer imports ${name}`);
    assert.ok(app.split(`${name}(`).length >= 2, `app.js no longer calls ${name}`);
  }
  assert.ok(app.includes("'./views-cert.js'"), 'the guide names views-cert.js as a reachable page');

  // not every format has a schema (the report of the policy tool is one without), so "each file" would be false
  const schemas = read('docs/schemas/README.md');
  assert.ok(schemas.includes('popper-verification-report/v1'));
  assert.ok(!readdirSync(resolve(ROOT, 'docs/schemas')).some((f) => f.includes('policy-report')), 'the policy tool report has a schema now');
  assert.match(schemas, /has no schema here:[^\n]*`popper-policy --json`/);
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
  assert.doesNotMatch(INTEGRATION, /Pending re-check|is still being changed/);
});

test('the Solidity snippet compiles against the gate with the extensions profile settings', (t) => {
  const required = process.env.CI_REQUIRE_BUILD === '1';
  const env = foundryTestEnv();
  const skip = (why) => {
    assert.ok(!required, why);
    t.skip(why);
  };
  if (spawnSync('forge', ['--version'], { env }).status !== 0) return skip('forge is not installed');
  const modules = resolve(ROOT, 'node_modules');
  if (!existsSync(join(modules, '@openzeppelin'))) return skip('node_modules is not installed');
  const dir = mkdtempSync(join(tmpdir(), 'popper-docs-sol-'));
  try {
    mkdirSync(join(dir, 'extensions'));
    cpSync(resolve(ROOT, 'src/interfaces'), join(dir, 'src', 'interfaces'), { recursive: true });
    cpSync(resolve(ROOT, 'extensions/PopperTrustGate.sol'), join(dir, 'extensions', 'PopperTrustGate.sol'));
    cpSync(resolve(ROOT, 'remappings.txt'), join(dir, 'remappings.txt'));
    symlinkSync(modules, join(dir, 'node_modules'), 'dir');
    writeFileSync(join(dir, 'extensions', 'GatedByBond.sol'), blocks(INTEGRATION, 'solidity')[0]);
    const config = read('foundry.toml');
    const setting = (name) => {
      const value = new RegExp(`^${name} *= *(.+)$`, 'm').exec(config)?.[1];
      assert.ok(value, `foundry.toml has no ${name}`);
      return `${name} = ${value}`;
    };
    const settings = ['solc_version', 'evm_version', 'optimizer', 'optimizer_runs', 'bytecode_hash', 'cbor_metadata'].map(setting);
    writeFileSync(join(dir, 'foundry.toml'), ['[profile.default]', 'src = "extensions"', 'out = "out"', 'libs = []', ...settings, ''].join('\n'));
    const r = spawnSync('forge', ['build', '--offline', '--root', dir], { cwd: dir, env: { ...env, FOUNDRY_PROFILE: 'default' }, encoding: 'utf8', timeout: 300_000 });
    if (r.status !== 0 && /solc|offline|compiler version/i.test(r.stderr) && !/Error \(\d+\)/.test(r.stderr + r.stdout)) return skip('the pinned solc is not installed');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(existsSync(join(dir, 'out', 'GatedByBond.sol', 'GatedByBond.json')), 'the snippet was not compiled');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the schema list says who writes and reads each file, and what the schemas do not cover', () => {
  const schemas = read('docs/schemas/README.md');
  for (const name of readdirSync(resolve(ROOT, 'docs/schemas')).filter((f) => f.endsWith('.schema.json'))) assert.ok(schemas.includes(`\`${name}\``), name);
  const row = (name) => schemas.split('\n').find((l) => l.startsWith(`| \`${name}.schema.json\``));
  // every tool a row names exists and names the flag or format it is listed for
  const reads = { 'block-anchor': '--anchor', 'verify-current-report': '--current', 'certificate-manifest': '--manifest' };
  const report = spawnSync(process.execPath, [resolve(ROOT, 'tools/popper-verify.mjs'), '--help'], { encoding: 'utf8' }).stdout;
  for (const [name, flag] of Object.entries(reads)) {
    assert.match(row(name), new RegExp(`popper-verify report ${flag}`), name);
    assert.ok(report.includes(flag), flag);
  }
  for (const [name, tool, flag] of [['safe-batch', 'popper-ext-tx', '--safe'], ['safe-batch', 'popper-bond', '--safe-out']]) {
    assert.ok(row(name).includes(tool), `${name}: ${tool}`);
    assert.ok(spawnSync(process.execPath, [resolve(ROOT, `tools/${tool}.mjs`), '--help'], { encoding: 'utf8' }).stdout.includes(flag), `${tool} ${flag}`);
  }
  const verdict = read('docs/schemas/manifest-verdict.schema.json');
  const result = read('docs/schemas/verification-report.schema.json');
  for (const code of ['EVIDENCE_INVALID', 'EVIDENCE_CONTRADICTS']) assert.ok(schemas.includes(code) && result.includes(`"${code}"`), code);
  // unusable is not the same as speaking against the report, and a registry code mismatch is neither of the two
  assert.equal(classifyFailure('EVIDENCE_OTHER_CERTIFICATE'), 'EVIDENCE_INVALID');
  assert.equal(classifyFailure('REGISTRY_CODE'), 'IDENTITY_MISMATCH');
  assert.match(schemas, /`EVIDENCE_INVALID` means [^.]*could not be used[^.]*, `EVIDENCE_CONTRADICTS` [^.]*speaks against the report\. [^.]*`IDENTITY_MISMATCH`/);
  assert.ok(schemas.includes('UNPARSABLE_FILE') && verdict.includes('UNPARSABLE_FILE'));
});

test('popper-ext-tx output fails the unsigned-tx schema and its Safe batch passes, as the schema list says', async () => {
  const { validate } = await import('../js/json-schema.js');
  const args = ['export', 'escrow.withdrawEth', '--contract', '0x' + '11'.repeat(20), '--chain', '31337', '--to', '0x' + '22'.repeat(20), '--amount', '1'];
  const help = spawnSync(process.execPath, [resolve(ROOT, 'tools/popper-ext-tx.mjs'), '--help'], { encoding: 'utf8' }).stdout;
  assert.match(help, /^\s+escrow\.withdrawEth\s/m);
  const run_ = (extra) => {
    const r = spawnSync(process.execPath, [resolve(ROOT, 'tools/popper-ext-tx.mjs'), ...args, ...extra, '--json'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  };
  const schema = (name) => JSON.parse(read(`docs/schemas/${name}.schema.json`));
  const plain = run_([]);
  const refused = validate(schema('unsigned-tx'), plain);
  assert.equal(refused.ok, false);
  assert.deepEqual([...new Set(refused.errors.map((e) => e.path))], ['/action'], 'only the action value is the reason');
  const safe = run_(['--safe']);
  assert.equal(validate(schema('safe-batch'), safe).ok, true);
});

test('the backup readers treat extra members as the schema list says', () => {
  const backup = { ...buildCommitBackup({ chainId: 31337n, registry: REG, bondId: 1n, hunter: VAULT, proof: Uint8Array.of(1, 2, 3), salt: '0x' + '5a'.repeat(32) }), extra: 'x' };
  assert.throws(() => parseCommitBackup(JSON.stringify(backup)), /unknown field/);
  const canary = { ...buildCanaryBackup(new Uint8Array(32).fill(7)), extra: 'x' };
  assert.equal(parseCanaryBackup(JSON.stringify(canary)).length, 32);
  const dir = mkdtempSync(join(tmpdir(), 'popper-docs-'));
  try {
    const file = join(dir, 'backup.json');
    writeFileSync(file, JSON.stringify(backup), { mode: 0o600 });
    const node = (tool, ...args) => spawnSync(process.execPath, [resolve(ROOT, `tools/${tool}.mjs`), ...args], { encoding: 'utf8', timeout: 20_000 });
    const reveal = node('popper-cli', 'hunter', 'reveal', '--backup', file, '--offline');
    assert.equal(reveal.status, 0, reveal.stderr);
    const tx = node('popper-tx', 'export', 'revealAndFalsify', '--backup', file, '--offline', '--registry', REG, '--chain', '31337', '--out', join(dir, 'tx.json'));
    assert.equal(tx.status, 0, tx.stderr);
    assert.equal(node('popper-config-check', 'commit-backup', file).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the fail bit table is the one in PopperTrustGateLib', () => {
  const gate = read('extensions/PopperTrustGate.sol');
  const inSource = [...gate.matchAll(/uint256 internal constant (FAIL_\w+) = 1 << (\d+);/g)].map((m) => `${m[2]} ${m[1]}`);
  const inGuide = [...INTEGRATION.matchAll(/^\| (\d+) \| `(FAIL_\w+)` \|/gm)].map((m) => `${m[1]} ${m[2]}`);
  assert.equal(inSource.length, 17);
  assert.deepEqual(inGuide, inSource);
  assert.match(INTEGRATION, /gate decode --mask <n>/);
  const help = spawnSync(process.execPath, [resolve(ROOT, 'tools/popper-pools.mjs'), '--help'], { encoding: 'utf8' }).stdout;
  assert.match(help, /gate check\s+--gate/);
  assert.match(help, /gate decode\s+--mask/);
  // the documented check command has everything the tool insists on: it gets as far as the network
  const documented = /`gate check (--gate <address>[^`]*)`/.exec(INTEGRATION)[1];
  const values = { '--gate': VAULT, '--registry': REG, '--bond': '1', '--rpc': 'http://127.0.0.1:1' };
  const argv = documented.split(' ').filter((w) => w.startsWith('--')).flatMap((flag) => [flag, values[flag]]);
  const check = spawnSync(process.execPath, [resolve(ROOT, 'tools/popper-pools.mjs'), 'gate', 'check', ...argv], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(check.status, 1, check.stderr);
  assert.match(INTEGRATION, /FAIL_VAULT_UNPINNED/);
  assert.ok(existsSync(resolve(ROOT, 'client/js/extensions-abi.js')));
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

/* ------------------------------------------------------------------ statements about what exists */

const flat = (text) => text.replace(/\s+/g, ' ');
const EXT_PREFIXES = [...new Set(EXTENSION_ACTIONS.map((a) => a.split('.')[0]))].sort();

test('the guides say what popper-ext-tx covers, as its action list has it', () => {
  // a new prefix, or a dropped one, means these sentences are out of date
  assert.deepEqual(EXT_PREFIXES, ['co', 'escrow', 'hunt']);
  const help = spawnSync(process.execPath, [resolve(ROOT, 'tools/popper-ext-tx.mjs'), '--help'], { encoding: 'utf8' }).stdout;
  assert.match(help, /No action for PopperTrustGate/);
  for (const path of ['docs/guides/integration.md', 'docs/guides/operator-quickstart.md']) {
    const text = flat(read(path));
    assert.doesNotMatch(text, /nothing for (`CoUnderwritingPool`|co-underwriting)/, path);
    const sentence = text.split(/(?<=[.:]) /).find((s) => /writes .*`CoUnderwritingPool`/.test(s));
    assert.ok(sentence, `${path}: no sentence says what popper-ext-tx writes`);
    for (const name of ['HuntPool', 'HuntCommitEscrow', 'CoUnderwritingPool']) assert.ok(sentence.includes(`\`${name}\``), `${path}: ${name}`);
    assert.match(text, /nothing for the trust gate, which has no state-changing call/, path);
  }
});

test('what the guides and the SDK page say the SDK exports, it exports', () => {
  const integration = flat(INTEGRATION);
  assert.doesNotMatch(integration, /SDK does not re-export/);
  const bullet = /^- Extension calls are built by [\s\S]*?(?=^- |^## )/m.exec(INTEGRATION)?.[0];
  assert.ok(bullet, 'the bullet about extension calls is gone');
  // the name must be the one this guide imports the SDK under, or the snippet is an undefined identifier
  const ns = /import \* as (\w+) from '[^']*sdk\/index\.mjs'/.exec(INTEGRATION)?.[1];
  assert.ok(ns, 'the guide no longer imports the SDK');
  const named = [...flat(bullet).matchAll(/`(\w+)\.([A-Za-z]+)`/g)].filter((m) => !EXTENSION_ACTIONS.includes(`${m[1]}.${m[2]}`)).map((m) => { assert.equal(m[1], ns, m[0]); return m[2]; });
  assert.deepEqual([...named].sort(), ['copoolRead', 'extRead', 'extTxExport', 'trustGateRead']);
  for (const n of named) assert.ok(sdk[n], n);
  assert.equal(typeof sdk.extTxExport.buildExtensionTx, 'function');
  // a batch exists for every action but one, and the bullet says which
  const batch = spawnSync(process.execPath, [resolve(ROOT, 'tools/popper-ext-tx.mjs'), 'export', 'hunt.commit', '--contract', REG, '--chain', '31337', '--commit-nonce', '0x' + '11'.repeat(32),
    '--commit-hash', '0x' + '22'.repeat(32), '--deposit-wei', '5', '--safe'], { encoding: 'utf8' });
  assert.equal(batch.status, 2);
  assert.match(batch.stderr, /hunt\.commit has no --safe export/);
  assert.match(flat(bullet), /Safe batches \(not for `hunt\.commit`\)/);

  const page = flat(read('sdk/README.md'));
  assert.doesNotMatch(page, /not exported yet/);
  for (const [n, fn] of [['copoolRead', 'readCoPool'], ['trustGateRead', 'evaluateGate']]) {
    assert.equal(typeof sdk[n]?.[fn], 'function', `${n}.${fn}`);
    assert.ok(page.includes(`\`${n}\``), n);
  }
});

test('the client reads the logs of one receipt and never scans for them', () => {
  assert.doesNotMatch(flat(ARCHITECTURE), /read event logs/);
  assert.match(flat(ARCHITECTURE), /scan for event logs/);
  assert.match(flat(ARCHITECTURE), /reads the logs inside that one receipt/);
  const files = readdirSync(resolve(ROOT, 'client/js')).filter((f) => f.endsWith('.js'));
  for (const f of files) assert.doesNotMatch(read(`client/js/${f}`), /eth_(getLogs|newFilter|subscribe)/, f);
  assert.match(read('client/js/tx-status.js'), /eth_getTransactionReceipt/);
});

test('the tools table promises no more of a preflight than preflight does', () => {
  const rows = read('tools/README.md').split('\n').filter((l) => l.includes('`popper-bond.mjs preflight create`'));
  assert.equal(rows.length, 1);
  assert.doesNotMatch(rows[0], /would be accepted/);
  assert.match(rows[0], /would be refused/);
  assert.match(rows[0], /one block, nothing simulated/);
  assert.match(ADVISORY, /state at one block[\s\S]*not a promise/);
});
