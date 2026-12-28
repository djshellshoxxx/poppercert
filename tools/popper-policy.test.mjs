// popper-policy.test.mjs - the command line of popper-policy over the scripted fake node: arguments, files, exit codes, the code
// check of --gate and a gate whose answer differs. The live comparison is in popper-policy.e2e.test.mjs. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIMITS, main, USAGE } from './popper-policy.mjs';
import { loadExtensionArtifact, REPO_ROOT } from './lib/ext-attest.mjs';
import { extFunction } from '../client/js/ext-tx-export.js';
import { TRUST_GATE_ABI } from '../client/js/extensions-abi.js';
import { selector } from '../client/js/abi.js';
import { hashCode } from '../client/js/registry.js';
import { parsePolicyFile } from '../client/js/trust-policy.js';
import { fakeNode, REG, strWord, VAULT, word } from '../client/test/helpers/fake-node.js';

const CLI = fileURLToPath(new URL('./popper-policy.mjs', import.meta.url));
const AUDIT = 'In no audit wave: needs an owner decision before real use.';
const MARK = 'c0ffee5ec2e7';
const GATE = '0x' + '6a'.repeat(20);
const EVALUATE = selector(extFunction(TRUST_GATE_ABI, 'evaluate'));
const STUB = '0x6001600052600060205260406000f3'; // returns (true, 0) to everything
const A = ['--rpc', 'https://a.example'];
const AB = [...A, '--rpc2', 'https://b.example'];
const ON = ['--registry', REG, '--bond', '1'];
const built = existsSync(join(REPO_ROOT, 'out-extensions')) || !!process.env.CI_REQUIRE_BUILD;
const needsBuild = { skip: !built && 'needs FOUNDRY_PROFILE=extensions forge build' };

const dir = mkdtempSync(join(tmpdir(), 'popper-policy-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const file = (content) => {
  const path = join(dir, `f${n++}`);
  writeFileSync(path, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content));
  return path;
};

/** Per host: options of fakeNode, plus `gate`: {code, reply} for the contract at GATE. `asked` counts evaluate calls. */
function world(hosts = {}, asked = []) {
  return (url) => {
    const { gate = {}, bond = {}, ...opts } = hosts[new URL(url).hostname] ?? hosts.all ?? {};
    const client = fakeNode({ url, decimals: word(6), symbol: strWord('mUSD'), ...opts, bondOverrides: { verifierCodehash: hashCode('0x60016000').hash, ...bond } });
    const inner = client.fetch;
    client.fetch = async (u, init) => {
      const reply = await (await inner(u, init)).json();
      const patch = (q, res) => {
        if (q.method === 'eth_getCode' && q.params[0] === GATE) return { jsonrpc: '2.0', id: q.id, result: gate.code ?? '0x' };
        if (q.method !== 'eth_call' || q.params[0].to !== GATE) return res;
        assert.equal(q.params[0].data.slice(0, 10), EVALUATE);
        asked.push(q.params[1]);
        return { jsonrpc: '2.0', id: q.id, result: gate.reply };
      };
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify(Array.isArray(body) ? body.map((q) => patch(q, reply.find((x) => x.id === q.id))) : patch(body, reply)));
    };
    return client;
  };
}
async function run(argv, { mkClient = world(), root } = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, { writeOut: (l) => out.push(l), writeErr: (l) => err.push(l), mkClient, root });
  return { code, out: out.join('\n'), err: err.join('\n'), json: argv.includes('--json') ? JSON.parse(out[0]) : null, lines: out.length };
}
const pinned = async (over = {}) => {
  const doc = JSON.parse((await run(['pin', ...ON, ...A])).out);
  return file({ ...doc, policy: { ...doc.policy, ...over } });
};

test('help ends with the audit sentence and names what it does not say', () => {
  const r = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.ok(r.stdout.trimEnd().endsWith(AUDIT));
  for (const l of LIMITS) assert.ok(USAGE.includes(l));
  assert.match(LIMITS.join(' '), /nothing about whether the claim is true.*not audited: a human audit is planned for it and has not happened.*in no audit wave/);
});

test('usage errors exit 2 and never repeat what was typed', async () => {
  const good = ['pin', ...ON, ...A];
  const cases = [
    [], [MARK], ['pin'], ['pin', MARK, ...ON, ...A], ['check', ...ON, ...A], ['validate'], [...good, '--private-key', MARK], [...good, `--${MARK}`], [...good, '--bond', '2'], [...good, '--policy', MARK], [...good, '--gate', GATE],
    ['validate', '--policy', 'x', ...A], ['pin', '--registry', MARK, '--bond', '1', ...A], ['pin', '--registry', '0x' + '00'.repeat(20), '--bond', '1', ...A], ['pin', '--registry', REG, '--bond', MARK, ...A], ['pin', '--registry', REG, '--bond', '0', ...A],
    ['pin', ...ON, '--rpc', `http://${MARK}.example`], ['pin', ...ON, '--rpc', `https://u:${MARK}@a.example`], ['pin', ...ON, ...A, '--rpc2', 'https://a.example/other'], [...good, '--chain', MARK], ['check', '--policy', 'x', ...ON, ...A, '--gate', MARK],
  ];
  for (const argv of cases) {
    const r = await run([...argv, '--json'], { mkClient: () => assert.fail('no request before the arguments are checked') });
    assert.equal(r.code, 2, argv.join(' '));
    assert.equal(r.json.ok, false);
    assert.ok(!(r.out + r.err).includes(MARK), r.err);
  }
});

test('pin: stdout is the file, warnings go to stderr, and the wording does not vouch for the values', async () => {
  const r = await run(['pin', ...ON, ...A]);
  assert.equal(r.code, 0);
  const f = parsePolicyFile(r.out);
  assert.deepEqual([f.chainId, f.registry, { ...f.pinnedFrom }, f.policy.requiredVault, f.policy.requireUnchallenged], [31337n, REG, { bondId: 1n, blockNumber: 5n }, VAULT, false]);
  for (const field of ['minPrincipalAssets', 'minLiveSlashableAssets', 'minSurvivalCapitalSeconds', 'minUnbondingPeriod', 'maxTrancheBps', 'maxCommitDepositWei']) assert.match(r.err, new RegExp(`THRESHOLD_NOT_SET\\] ${field} is `));
  assert.match(r.err, /UNCHALLENGED_OFF/);
  assert.match(r.err, /NOT_CROSS_CHECKED/);
  assert.match(r.err, /only equal this bond/);
  for (const l of LIMITS) assert.ok(r.err.includes(l));
});

test('pin --out: a new 0600 file, never an existing one, and nothing when the pin fails', async () => {
  const path = join(dir, 'policy.json');
  const r = await run(['pin', ...ON, ...AB, '--chain', '31337', '--out', path, '--json']);
  assert.deepEqual([r.code, r.lines, r.json.ok, r.json.written, r.json.agreement.crossChecked], [0, 1, true, true, true], r.err);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), r.json.file);
  const again = await run(['pin', ...ON, ...A, '--out', path, '--json']);
  assert.deepEqual([again.code, again.json.ok], [1, false]);
  assert.ok(!again.err.includes(path));
  for (const [mkClient, extra] of [[world({ all: { bond: { state: 3n } } })], [world({ all: { bond: { state: 0n } } })], [world({ all: { bond: { verifierCodehash: '0x' + '11'.repeat(32) } } })], [world({ all: { failCalls: ['getBond'] } })], [world(), ['--chain', '1']], [world({ 'b.example': { bond: { claimParams: '0x' } } })]]) {
    const out = join(dir, `never${n++}`);
    const f = await run(['pin', ...ON, ...AB, ...(extra ?? []), '--out', out, '--json'], { mkClient });
    assert.deepEqual([f.code, f.json.ok, existsSync(out)], [1, false, false]);
  }
});

test('validate: offline, exit 0 for a policy and 1 with fixed text for anything else', async () => {
  const offline = { mkClient: () => assert.fail('validate must not use the network') };
  const ok = await run(['validate', '--policy', await pinned(), '--json'], offline);
  assert.deepEqual([ok.code, ok.json.ok, ok.json.chainId, ok.json.pinnedFrom], [0, true, '31337', { bondId: '1', blockNumber: '5' }]);
  const loose = await run(['validate', '--policy', await pinned({ requireUnchallenged: true, requiredVault: '0x' + '00'.repeat(20), minPrincipalAssets: '5' })], offline);
  assert.equal(loose.code, 0);
  assert.match(loose.out, /GRIEFABLE/);
  assert.match(loose.out, /VAULT_UNPINNED/);
  assert.match(loose.out, /No bond, registry or gate was looked at/);
  const doc = JSON.parse(readFileSync(await pinned(), 'utf8'));
  for (const bad of [file(`{"${MARK}`), file(''), file(Buffer.from([0xff, 0xfe])), file('\ufeff' + JSON.stringify(doc)), file({ ...doc, [MARK]: MARK }), file({ ...doc, format: MARK }), file(' '.repeat(20_000)), dir, join(dir, MARK), await pinned({ maxTrancheBps: '65536' })]) {
    const r = await run(['validate', '--policy', bad, '--json'], offline);
    assert.deepEqual([r.code, r.json.ok, r.lines], [1, false, 1]);
    assert.ok(r.json.error.length > 10 && !(r.out + r.err).includes(MARK), r.err);
  }
});

test('check without --gate: the local verdict, the exit code, and the sentence that no gate was asked', async () => {
  const pass = await run(['check', '--policy', await pinned(), ...ON, ...AB]);
  assert.equal(pass.code, 0, pass.err);
  assert.match(pass.out, /^PASS: bond #1 meets this policy at block 5/);
  assert.match(pass.out, /No on-chain gate was asked/);
  for (const l of LIMITS) assert.ok(pass.out.includes(l));
  const fail = await run(['check', '--policy', await pinned({ minPrincipalAssets: '1000001', minLiveSlashableAssets: '900001' }), ...ON, ...A, '--json']);
  assert.deepEqual([fail.code, fail.json.ok, fail.json.gate, fail.json.local], [1, false, null, { ok: false, failMask: String((1 << 5) | (1 << 7)), failures: ['FAIL_PRINCIPAL_LOW', 'FAIL_LIVE_LOW'] }]);
  assert.match(fail.json.gateNote, /No on-chain gate was asked/);
  assert.match(fail.json.vaultAnswer, /creator chose that vault/);
  assert.match(fail.json.error, /FAIL_PRINCIPAL_LOW, FAIL_LIVE_LOW/);
  assert.deepEqual(fail.json.limits, [...LIMITS]);
});

test('check: another registry, another chain or endpoints that disagree give no verdict', async () => {
  const p = await pinned();
  const other = await run(['check', '--policy', p, '--registry', VAULT, '--bond', '1', ...A, '--json'], { mkClient: () => assert.fail('decided offline') });
  assert.deepEqual([other.code, other.json.local], [1, undefined]);
  assert.match(other.json.error, /another registry/);
  const doc = { ...JSON.parse(readFileSync(p, 'utf8')), chainId: '1' };
  assert.match((await run(['check', '--policy', file(doc), ...ON, ...A, '--json'])).json.error, /wrong chain.*the policy file says 1/);
  assert.match((await run(['check', '--policy', p, ...ON, ...A, '--chain', '1', '--json'])).json.error, /wrong chain.*--chain says 1/);
  const empty = await run(['check', '--policy', p, ...ON, ...A, '--json'], { mkClient: world({ all: { registryCode: '0x' } }) });
  assert.deepEqual([empty.code, empty.json.local], [1, undefined]);
  assert.match(empty.json.error, /no contract code at --registry/);
  for (const b of [{ bond: { state: 2n } }, { chainIdHex: '0x1' }, { failCalls: ['getBond'] }, { latestOnly: true }]) {
    const r = await run(['check', '--policy', p, ...ON, ...AB, '--json'], { mkClient: world({ 'b.example': b }) });
    assert.deepEqual([r.code, r.json.ok, r.json.local], [1, false, undefined], JSON.stringify(Object.keys(b)));
  }
});

test('check --gate: code that is not the local build is refused and never asked', needsBuild, async () => {
  const p = await pinned();
  const real = loadExtensionArtifact('PopperTrustGate').deployedBytecode.object;
  const yes = word(1) + word(0).slice(2);
  const flipped = real.slice(0, -2) + (real.endsWith('00') ? '01' : '00');
  for (const code of ['0x', STUB, '0x363d3d373d3d3d363d73' + '11'.repeat(20) + '5af43d82803e903d91602b57fd5bf3', '0xef0100' + '11'.repeat(20), flipped, real + '00']) {
    const asked = [];
    const r = await run(['check', '--policy', p, ...ON, ...A, '--gate', GATE, '--json'], { mkClient: world({ all: { gate: { code, reply: yes } } }, asked) });
    assert.deepEqual([r.code, r.json.ok, r.json.gate, asked], [1, false, undefined, []], code.slice(0, 30));
    assert.match(r.json.error, /--gate/);
  }
  const split = await run(['check', '--policy', p, ...ON, ...AB, '--gate', GATE, '--json'], { mkClient: world({ 'a.example': { gate: { code: real, reply: yes } }, 'b.example': { gate: { code: STUB, reply: yes } } }) });
  assert.match(split.json.error, /different code for --gate/);
});

test('check --gate: any difference from the local answer fails, in both directions', needsBuild, async () => {
  const code = loadExtensionArtifact('PopperTrustGate').deployedBytecode.object;
  const answer = (mask) => word(mask === 0 ? 1 : 0) + word(mask).slice(2);
  const ask = async (policy, mask) => {
    const asked = [];
    const r = await run(['check', '--policy', policy, ...ON, ...A, '--gate', GATE, '--json'], { mkClient: world({ all: { gate: { code, reply: answer(mask) } } }, asked) });
    assert.deepEqual(asked, ['0x5'], 'asked once, at the pinned block');
    return r;
  };
  const p = await pinned();
  const low = await pinned({ minPrincipalAssets: '1000001' });
  const same = await ask(p, 0);
  assert.deepEqual([same.code, same.json.ok, same.json.gate.agrees, same.json.gate.codehash], [0, true, true, hashCode(code).hash]);
  const sameFail = await ask(low, 1 << 5);
  assert.deepEqual([sameFail.code, sameFail.json.gate.agrees, sameFail.json.gate.differing], [1, true, []]);
  for (const [policy, mask, differing] of [[low, 0, ['FAIL_PRINCIPAL_LOW']], [p, 1 << 5, ['FAIL_PRINCIPAL_LOW']], [low, (1 << 5) | 1, ['FAIL_NOT_ACTIVE']], [low, 1 << 7, ['FAIL_PRINCIPAL_LOW', 'FAIL_LIVE_LOW']]]) {
    const r = await ask(policy, mask);
    assert.deepEqual([r.code, r.json.ok, r.json.gate.agrees, r.json.gate.differing], [1, false, false, differing]);
    assert.match(r.json.error, /the gate and the local evaluation differ in FAIL_.*do not rely on either/);
    const text = await run(['check', '--policy', policy, ...ON, ...A, '--gate', GATE], { mkClient: world({ all: { gate: { code, reply: answer(mask) } } }) });
    assert.match(text.out, /^NO VERDICT: the gate and the local evaluation differ/, 'stdout alone must not read as a pass');
    assert.doesNotMatch(text.out, /^PASS/m);
  }
  const unknown = await ask(p, 1 << 20);
  assert.deepEqual([unknown.code, unknown.json.ok], [1, false]);
});

test('check --gate without a local build fails before any request', async () => {
  const r = await run(['check', '--policy', await pinned(), ...ON, ...A, '--gate', GATE, '--json'], { root: dir, mkClient: () => assert.fail('no request') });
  assert.equal(r.code, 1);
  assert.match(r.json.error, /cannot read the local build of PopperTrustGate.*forge build/);
});

test('check --gate with a build older than the source in the checkout fails before any request', needsBuild, async () => {
  const root = join(dir, 'stale');
  const artifact = loadExtensionArtifact('PopperTrustGate');
  const rel = join('out-extensions', 'PopperTrustGate.sol', 'PopperTrustGate.json');
  for (const f of [rel, ...Object.keys(artifact.metadata.sources)]) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    cpSync(join(REPO_ROOT, f), join(root, f));
  }
  const argv = ['check', '--policy', await pinned(), ...ON, ...A, '--gate', GATE, '--json'];
  const reply = word(1) + word(0).slice(2);
  const fresh = await run(argv, { root, mkClient: world({ all: { gate: { code: artifact.deployedBytecode.object, reply } } }) });
  assert.equal(fresh.code, 0, 'the copy itself is accepted: ' + fresh.err);
  const source = join(root, 'extensions/PopperTrustGate.sol');
  writeFileSync(source, readFileSync(source, 'utf8') + '\n');
  const stale = await run(argv, { root, mkClient: () => assert.fail('no request') });
  assert.equal(stale.code, 1);
  assert.match(stale.json.error, /can not be judged: the local build is stale/);
});
