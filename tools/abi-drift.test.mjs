// abi-drift.test.mjs - every hand-written ABI fragment and cast signature string used by tools/*.mjs, tools/lib/*.mjs and
// client/js (tx-export WRITE_ABI, actions, claimant) checked against the compiled contracts: the function or event exists and
// has the same selector (and, where written down, the same outputs and indexed flags). Needs out/ and out-extensions/:
// `forge build && FOUNDRY_PROFILE=extensions forge build`. Skipped without them, fails under CI_REQUIRE_BUILD=1.
// Fragments that a module does not export are read out of its source text; a new declaration style fails the coverage test.
// Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { selector, signature, topic0, typeSignature } from '../client/js/abi.js';
import { keccak256Hex } from '../client/js/keccak.js';
import { utf8ToBytes } from '../client/js/bytes.js';
import { WRITE_ABI } from '../client/js/tx-export.js';
import { EFFECT_EVENTS, EXTENSION_EVENTS } from '../client/js/tx-status.js';
import { SIGNATURE } from '../client/js/actions.js';
import { KEEPER_ABI } from './popper-keeper.mjs';
import { EXPECTED_CONSTANTS as WATCH_CONSTANTS, WATCHED_EVENTS } from './watch-bonds.mjs';
import { EXPECTED_CONSTANTS as VERIFY_CONSTANTS } from './verify-deployment.mjs';
import { FN_IS_FALSIFIED } from './solvency-witness.mjs';
import { HUNT_COMMIT_EVENT } from './popper-pool-keeper.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
/** label -> artifact. Only contracts a tool can really be talking to (no adversarial test mocks). */
const ARTIFACTS = {
  registry: 'out/PopperRegistry.sol/PopperRegistry.json',
  erc4626: 'out/IERC4626.sol/IERC4626.json',
  erc20: 'out/IERC20Metadata.sol/IERC20Metadata.json',
  testToken: 'out/DeployTestVault.s.sol/WorthlessTestToken.json',
  falsifier: 'out/CanaryPreimageFalsifier.sol/CanaryPreimageFalsifier.json', // validateClaim is on the falsifiers, not IFalsifier
  huntPool: 'out-extensions/HuntPool.sol/HuntPool.json',
  coPool: 'out-extensions/CoUnderwritingPool.sol/CoUnderwritingPool.json',
  trustGate: 'out-extensions/PopperTrustGate.sol/PopperTrustGate.json',
  solvency: 'out-extensions/RegistrySolvencyFalsifier.sol/RegistrySolvencyFalsifier.json',
  // not a deployed contract: the forge script whose entry points deploy-plan-extensions names with --sig
  deployScript: 'out-extensions/DeployExtensions.s.sol/DeployExtensions.json',
};
const built = Object.values(ARTIFACTS).every((p) => existsSync(ROOT + p));
const opts = { skip: !built && !process.env.CI_REQUIRE_BUILD && 'run forge build and FOUNDRY_PROFILE=extensions forge build first' };

/** Drift in a file another owner holds: `file: name` -> why. Listed cases are reported as todo instead of failing. */
const KNOWN_DRIFT = new Map();

const src = (p) => readFileSync(ROOT + p, 'utf8');
const isSource = (f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs');
const TOOL_FILES = [
  ...readdirSync(ROOT + 'tools').filter(isSource).map((f) => 'tools/' + f),
  ...readdirSync(ROOT + 'tools/lib').filter(isSource).map((f) => 'tools/lib/' + f),
];
const SCANNED = [...TOOL_FILES, 'client/js/tx-export.js', 'client/js/actions.js', 'client/js/claimant.js'];

let cache = null;
function artifacts() {
  cache ??= Object.fromEntries(Object.entries(ARTIFACTS).map(([k, p]) => [k, JSON.parse(src(p))]));
  return cache;
}

/** Why a function fragment does not match `contract`, or null. `inputs` / `outputs` are canonical type strings. */
function functionProblem(contract, name, inputs, outputs = null) {
  const art = artifacts()[contract];
  const sig = `${name}(${inputs.join(',')})`;
  const want = art.methodIdentifiers[sig];
  if (!want) return `${contract} has no function ${sig}`;
  if (keccak256Hex(utf8ToBytes(sig)).slice(2, 10) !== want) return `${contract} selector of ${sig} differs`;
  if (outputs === null) return null;
  const item = art.abi.find((i) => i.type === 'function' && signature(i) === sig);
  const have = item.outputs.map(typeSignature);
  return have.join() === outputs.join() ? null : `${contract} ${sig} returns (${have}), the tool expects (${outputs})`;
}
function eventProblem(contract, ev, indexed) {
  const item = artifacts()[contract].abi.find((i) => i.type === 'event' && i.name === ev.name);
  if (!item || topic0(item) !== topic0(ev)) return `${contract} has no event ${signature(ev)}`;
  if (indexed && item.inputs.map((i) => !!i.indexed).join() !== ev.inputs.map((i) => !!i.indexed).join()) return `${contract} ${ev.name}: indexed flags differ`;
  return null;
}
const fragment = (contract, f) => functionProblem(contract, f.name, f.inputs.map(typeSignature), f.outputs.map(typeSignature));
function report(t, file, problems) {
  const real = [];
  for (const [name, problem] of problems) {
    if (!problem) continue;
    if (KNOWN_DRIFT.has(`${file}: ${name}`)) t.todo(`${file}: ${problem} (${KNOWN_DRIFT.get(`${file}: ${name}`)})`);
    else real.push(`${file}: ${problem}`);
  }
  assert.deepEqual(real, []);
}

test('client WRITE_ABI and actions SIGNATURE', opts, (t) => {
  report(t, 'client/js/tx-export.js', Object.entries(WRITE_ABI).map(([n, f]) => {
    const contract = n === 'approve' ? 'erc20' : 'registry';
    const problem = functionProblem(contract, f.name, f.inputs.map(typeSignature));
    return [n, problem ?? (selector(f) === '0x' + artifacts()[contract].methodIdentifiers[signature(f)] ? null : `${n}: selector differs`)];
  }));
  report(t, 'client/js/actions.js', Object.entries(SIGNATURE).map(([n, s]) => [n, artifacts().registry.methodIdentifiers[s] ? null : `registry has no function ${s}`]));
});

test('keeper KEEPER_ABI and the solvency witness isFalsified', opts, (t) => {
  const vault = new Set(['convertToShares', 'previewWithdraw']);
  report(t, 'tools/popper-keeper.mjs', Object.entries(KEEPER_ABI).map(([n, f]) => [n, fragment(vault.has(n) ? 'erc4626' : 'registry', f)]));
  report(t, 'tools/solvency-witness.mjs', [['isFalsified', fragment('solvency', FN_IS_FALSIFIED)]]);
});

/* ---- fragments that are not exported, read from the source */

const json = (s) => JSON.parse(s.replaceAll("'", '"'));
const CONTRACT_OF = { balanceOf: 'erc20', validateClaim: 'falsifier', maxDeposit: 'erc4626' };
const contractOf = (name) => CONTRACT_OF[name] ?? 'registry';

const count = (text, re) => [...text.matchAll(re)].length;
/** Output types of a literal `outputs: [...]` list, a flat tuple written as `(a,b,c)` like typeSignature does. */
function literalOutputs(list) {
  const types = [...list.matchAll(/type: '(\w+)'/g)].map((m) => m[1]);
  return types[0] === 'tuple' ? [`(${types.slice(1)})`] : types;
}
function solvencyFunctions() {
  const text = src('tools/solvency-witness.mjs');
  const viaHelper = [...text.matchAll(/\bview\('(\w+)', (\[\]|\[\[.*?\]\]), (\[\]|\[\[.*?\]\])\);/g)]
    .map(([, name, i, o]) => ({ name, inputs: json(i).map(([, type]) => type), outputs: json(o).map(([, type]) => type) }));
  const literal = [...text.matchAll(/type: 'function', name: '(\w+)'[^\n]*\n\s*inputs: \[([^\]]*)\],\n\s*outputs: \[(.*)\],\n/g)]
    .map(([, name, i, o]) => ({ name, inputs: [...i.matchAll(/type: '(\w+)'/g)].map((m) => m[1]), outputs: literalOutputs(o) }));
  // every declaration must be parsed: a new one in another layout would otherwise go unchecked (the helper itself is the -1)
  assert.equal(viaHelper.length, count(text, /\bview\(/g), 'a view() call the pattern cannot read: update this test');
  assert.equal(literal.length, count(text, /type: 'function'/g) - 1, 'a literal function fragment the pattern cannot read: update this test');
  return [...viaHelper, ...literal];
}
/** Literal `{ type: 'function', name, stateMutability: 'view', inputs, outputs }` fragments of one file; `helpers` is the
 * number of `type: 'function'` occurrences that are a fragment-building helper and not a fragment. */
function literalViews(file, helpers = 0) {
  const text = src(file);
  const found = [...text.matchAll(/type: 'function',\s*name: '(\w+)',\s*stateMutability: 'view',\s*inputs: \[([^\]]*)\],\s*outputs: \[([^\]]*)\]/g)]
    .map(([, name, i, o]) => ({ name, inputs: [...i.matchAll(/type: '(\w+)'/g)].map((m) => m[1]), outputs: literalOutputs(o) }));
  assert.equal(found.length, count(text, /type: 'function'/g) - helpers, `${file}: a function fragment the pattern cannot read: update this test`);
  return found;
}
const cliFunctions = () => literalViews('tools/popper-cli.mjs');
/** popper-bond builds vault and token reads with view(name, [types], output = 'uint256') and has one literal write, redeem. */
function bondFunctions() {
  const text = src('tools/popper-bond.mjs');
  const viaHelper = [...text.matchAll(/\bview\('(\w+)', (\[[^\]]*\])(?:, '(\w+)')?\)/g)]
    .map(([, name, i, o]) => ({ name, inputs: json(i), outputs: [o ?? 'uint256'] }));
  assert.equal(viaHelper.length, count(text, /\bview\(/g), 'tools/popper-bond.mjs: a view() call the pattern cannot read: update this test');
  const writes = [...text.matchAll(/\{ type: 'function', name: '(\w+)', inputs: \[([^\]]*)\], outputs: \[\], stateMutability: 'nonpayable' \}/g)]
    .map(([, name, i]) => ({ name, inputs: [...i.matchAll(/type: '(\w+)'/g)].map((m) => m[1]), outputs: null })); // only the call is encoded
  assert.equal(writes.length, count(text, /type: 'function'/g) - 1, 'tools/popper-bond.mjs: a literal fragment the pattern cannot read: update this test');
  return [...viaHelper, ...writes];
}
/** popper-pools takes its pool, gate and token ABI from the generated extensions-abi.js; only a vault read and a verifier
 * read are written by hand, with view(name, [types], [types]). */
function poolsFunctions() {
  const text = src('tools/popper-pools.mjs');
  const found = [...text.matchAll(/\bview\('(\w+)', (\[[^\]]*\]), (\[[^\]]*\])\)/g)]
    .map(([, name, i, o]) => ({ name, inputs: json(i), outputs: json(o) }));
  assert.equal(found.length, count(text, /\bview\(/g), 'tools/popper-pools.mjs: a view() call the pattern cannot read: update this test');
  assert.equal(count(text, /type: '(function|event)'/g), 1, 'tools/popper-pools.mjs: a fragment outside view(): update this test');
  return found;
}
/** popper-journal builds its two credit reads with view1(name, [{ name, type }, ...]); the output is always uint256. */
function journalFunctions() {
  const text = src('tools/popper-journal.mjs');
  const found = [...text.matchAll(/\bview1\('(\w+)', \[([^\]]*)\]\)/g)]
    .map(([, name, i]) => ({ name, inputs: [...i.matchAll(/type: '(\w+)'/g)].map((m) => m[1]), outputs: ['uint256'] }));
  assert.equal(found.length, count(text, /\bview1\(/g), 'tools/popper-journal.mjs: a view1() call the pattern cannot read: update this test');
  assert.equal(count(text, /type: 'function'/g), 1, 'tools/popper-journal.mjs: a fragment outside view1(): update this test');
  return found;
}

test('unexported view fragments in solvency-witness and popper-cli', opts, (t) => {
  const solvency = solvencyFunctions();
  const cli = cliFunctions();
  assert.ok(solvency.length >= 8 && cli.length >= 2, 'the source patterns no longer find the fragments: update this test');
  for (const [file, list] of [['tools/solvency-witness.mjs', solvency], ['tools/popper-cli.mjs', cli]]) {
    report(t, file, list.map((f) => [f.name, f.name === 'isFalsified' ? null : functionProblem(contractOf(f.name), f.name, f.inputs, f.outputs)]));
  }
});

test('unexported fragments in popper-bond, popper-hunt and popper-journal', opts, (t) => {
  const bond = bondFunctions();
  const hunt = literalViews('tools/lib/invariant-check.mjs');
  const journal = journalFunctions();
  assert.ok(bond.length >= 7 && hunt.length === 1 && journal.length === 2, 'the source patterns no longer find the fragments: update this test');
  const token = new Set(['balanceOf', 'allowance']);
  report(t, 'tools/popper-bond.mjs', bond.map((f) => [f.name, functionProblem(token.has(f.name) ? 'erc20' : 'erc4626', f.name, f.inputs, f.outputs)]));
  // isFalsified is declared by every falsifier with the same shape; the shared predicate check (used by popper-hunt)
  // calls it on the bond's own verifier
  report(t, 'tools/lib/invariant-check.mjs', hunt.map((f) => [f.name, functionProblem('falsifier', f.name, f.inputs, f.outputs)]));
  report(t, 'tools/popper-journal.mjs', journal.map((f) => [f.name, functionProblem('registry', f.name, f.inputs, f.outputs)]));
});

test('unexported view fragments in popper-pools', opts, (t) => {
  const pools = poolsFunctions();
  assert.equal(pools.length, 2, 'the source pattern no longer finds the fragments: update this test');
  report(t, 'tools/popper-pools.mjs', pools.map((f) => [f.name, functionProblem(contractOf(f.name) === 'registry' ? 'falsifier' : contractOf(f.name), f.name, f.inputs, f.outputs)]));
});

test('verify-deployment getter table and the expected constants', opts, (t) => {
  const getters = [...src('tools/verify-deployment.mjs').matchAll(/\{ name: '(\w+)', type: '(\w+)', kind: '(?:constant|immutable|state)' \}/g)];
  const table = /GETTER_SPECS = Object\.freeze\(\[([\s\S]*?)\]\.map\(/.exec(src('tools/verify-deployment.mjs'))?.[1] ?? '';
  assert.ok(getters.length >= 19 && getters.length === count(table, /\{/g), 'GETTER_SPECS no longer matches: update this test');
  report(t, 'tools/verify-deployment.mjs', [
    ...getters.map(([, n, type]) => [n, functionProblem('registry', n, [], [type])]),
    ...Object.keys(VERIFY_CONSTANTS).map((n) => [n, functionProblem('registry', n, [])]),
  ]);
  report(t, 'tools/watch-bonds.mjs', Object.keys(WATCH_CONSTANTS).map((n) => [n, functionProblem('registry', n, [])]));
});

/** target-probe builds vault and L1Block reads with fnView(name, out, [in]). L1Block is a predeploy with no artifact here. */
const L1_BLOCK = ['number', 'timestamp', 'sequenceNumber'];
test('target-probe fnView calls', opts, (t) => {
  const text = src('tools/target-probe.mjs');
  const calls = [...text.matchAll(/fnView\('(\w+)', '(\w+)'(?:, (\[[^\]]*\]))?\)/g)];
  assert.ok(calls.length >= 7, 'the fnView pattern no longer matches: update this test');
  assert.equal(text.match(/fnView\((?!')/g)?.length, 1, 'a new fnView call with a computed name: check it here');
  assert.ok(text.includes(`for (const name of ${JSON.stringify(L1_BLOCK).replaceAll('"', "'").replaceAll(',', ', ')})`), 'the L1Block name list changed');
  report(t, 'tools/target-probe.mjs', calls.map(([, name, out, ins]) => [name,
    functionProblem(name === 'decimals' ? 'erc20' : 'erc4626', name, ins ? json(ins) : [], [out])]));
});

test('event fragments: watch-bonds, tx-status, solvency-witness and the pool keeper', opts, (t) => {
  report(t, 'tools/popper-pool-keeper.mjs', [[HUNT_COMMIT_EVENT.name, eventProblem('huntPool', HUNT_COMMIT_EVENT, true)]]);
  report(t, 'tools/watch-bonds.mjs', WATCHED_EVENTS.map((e) => [e.name, eventProblem('registry', e, true)]));
  report(t, 'client/js/tx-status.js', Object.values(EFFECT_EVENTS).map((e) => [e.name, eventProblem(e.name === 'Approval' ? 'erc20' : 'registry', e, false)]));
  // the pool events are written out by hand in tx-status.js (the generated extensions ABI carries no events)
  report(t, 'client/js/tx-status.js (HuntPool)', Object.values(EXTENSION_EVENTS.HuntPool).map((e) => [e.name, eventProblem('huntPool', e, false)]));
  report(t, 'client/js/tx-status.js (CoUnderwritingPool)', Object.values(EXTENSION_EVENTS.CoUnderwritingPool).map((e) => [e.name, eventProblem('coPool', e, false)]));
  const local = [...src('tools/solvency-witness.mjs').matchAll(/^\s*ev\('(\w+)', (\[.*\])\),$/gm)]
    .map(([, name, list]) => ({ name, inputs: json(list).map(([n, type, indexed]) => ({ name: n, type, indexed })) }));
  assert.ok(local.length >= 3 && local.length === count(src('tools/solvency-witness.mjs'), /\bev\('/g), 'the ev() pattern no longer matches: update this test');
  report(t, 'tools/solvency-witness.mjs', local.map((e) => [e.name, eventProblem('registry', e, true)]));
});

/* ---- quoted "name(types)" signature strings (cast commands and labels) */

/** Index just past the parenthesis group that opens at `i`, or -1. Only ABI type characters are allowed inside. */
function group(s, i) {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === '(') depth++;
    else if (s[j] === ')') {
      if (--depth === 0) return j + 1;
    } else if (!/[a-z0-9,[\]]/.test(s[j])) return -1;
  }
  return -1;
}
/** Every string literal that is exactly `name(types)` with an optional cast return group. */
function signatureStrings(source) {
  const text = source.replace(/^\s*(?:\/\/|\/\*|\*).*$/gm, ''); // prose in comments is not a call
  const out = [];
  for (const m of text.matchAll(/(["'`])([A-Za-z_]\w*)\(/g)) {
    let end = group(text, m.index + m[0].length - 1);
    if (end < 0) continue;
    const sig = text.slice(m.index + 1, end);
    if (text[end] === '(') end = group(text, end);
    if (end > 0 && text[end] === m[1]) out.push(sig);
  }
  return out;
}
const PLACEHOLDERS = new Set(['f']); // `cast abi-encode "f(...)"`: an argument list, not a function

test('the signature scanner reads casts, tuples and return groups and skips prose', () => {
  const text = `"a()" 'b(uint256,address)' \`c((address,bytes)[])(uint256)\` "call d() first" "e(x y)" g(1)`;
  assert.deepEqual(signatureStrings(text), ['a()', 'b(uint256,address)', 'c((address,bytes)[])']);
});

test('every quoted signature string names a real function with that argument list', opts, (t) => {
  const known = new Set(Object.values(artifacts()).flatMap((a) => Object.keys(a.methodIdentifiers)));
  // `cast abi-encode "constructor(...)"` encodes constructor arguments: held against the constructors of the same artifacts
  for (const a of Object.values(artifacts())) {
    for (const item of a.abi.filter((i) => i.type === 'constructor')) known.add(`constructor(${item.inputs.map(typeSignature).join(',')})`);
  }
  let total = 0;
  for (const file of SCANNED) {
    const sigs = [...new Set(signatureStrings(src(file)))].filter((s) => !PLACEHOLDERS.has(s.slice(0, s.indexOf('('))));
    total += sigs.length;
    report(t, file, sigs.map((s) => [s, known.has(s) ? null : `no contract has a function ${s}`]));
  }
  assert.ok(total > 40, 'the scanner found almost nothing: update this test');
});

test('coverage: hand-written ABI fragments live only in the files checked above', () => {
  const withAbi = TOOL_FILES.filter((f) => /type: '(function|event)'/.test(src(f)));
  const checked = ['popper-bond', 'popper-cli', 'popper-hunt', 'popper-journal', 'popper-keeper', 'popper-pool-keeper', 'popper-pools', 'solvency-witness', 'target-probe', 'verify-deployment', 'watch-bonds', 'lib/invariant-check'].map((n) => `tools/${n}.mjs`);
  assert.deepEqual(withAbi.filter((f) => !checked.includes(f)), [], 'a tool declares its own ABI: add it to tools/abi-drift.test.mjs');
});
