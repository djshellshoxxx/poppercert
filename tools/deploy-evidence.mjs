#!/usr/bin/env node
// deploy-evidence.mjs - keep the deployment evidence for one candidate in a hash-chained bundle and re-verify it later.
//
// LOCAL ONLY: copies files you give it and hashes them. It never deploys, signs, broadcasts or opens a network
// connection, never writes evidence of its own (operator approval is only ever a file you add), and never marks a gate
// closed. The hash chain is not a signature: record the head digest somewhere else to catch a rewritten bundle.
// Exit codes: 0 = ok, 1 = runtime or a bundle that does not verify, 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { parseArgs } from 'node:util';
import { sanitizeLine } from '../client/js/format.js';
import { addEvidence, bundleStatus, initBundle, ROLES, verifyBundle } from './lib/evidence-chain.mjs';
import { isMain } from './lib/is-main.mjs';

class UsageError extends Error {}

export const USAGE = [
  'deploy-evidence: a hash-chained deployment evidence bundle (local files only, nothing is signed or sent)',
  '',
  '  node tools/deploy-evidence.mjs init   --dir <new dir> --commit <40-hex sha> --chain <id> [--registry <0x..>] [--json]',
  '  node tools/deploy-evidence.mjs add    --dir <dir> --role <role> <file> [--json]',
  '  node tools/deploy-evidence.mjs verify --dir <dir> [--head <sha256>] [--json]',
  '  node tools/deploy-evidence.mjs status --dir <dir> [--json]',
  '',
  'Roles:',
  ...ROLES.map((r) => '  ' + r),
  '',
  '"Counted" means that status takes the file towards what a decision asks for. Three kinds of role:',
  '  Refused by add when the content is wrong: deployment-report, target-probe-report, extension-report.',
  '  Kept whatever they hold, but counted only when the content is right: build-check, pin-check. verify still',
  '  passes, and status lists each build-check or pin-check that is not counted, with the reason. A single-source probe',
  '  report is kept and not counted either; status --json gives their number as probeSingleSource.',
  '  Every other role is counted on presence alone: the content is not looked at beyond the secret check.',
  '  No decision asks for extension-report or note, so neither is ever counted.',
  '',
  'deployment-report: verify-deployment --strict --json output with strictOk true, same chain id and registry as the',
  '  bundle (so the bundle needs --registry at init), covering all four Phase-1 verifiers. The creation transaction has',
  '  to be checked too: a report whose deploy_tx row is missing or not_checked is refused.',
  'target-probe-report: target-probe --json output for the same chain id with no failed item. A report made from a',
  '  single RPC source is kept, but status does not count it: probe with --rpc and --rpc2 on different hosts. One engine,',
  '  gas, vault, registry or account result that only one endpoint gave is enough to make it single-source.',
  'extension-report: verify-extension --strict --json output that is ok, same chain id and registry as the bundle.',
  '  The creation transaction has to be checked too: a report whose deploy_tx row is missing or not_checked is refused.',
  '  An escrow report whose creation is covered by its pool is taken, and is only as good as the report of that pool.',
  '  Optional: status lists it, no decision asks for it. trust-gate and solvency-falsifier are bound to no registry, so',
  '  there the registry is only the one the check was started with.',
  'build-check: the --json output of a passing build-manifest check (ok true), not its text line. The file names no commit',
  '  and no chain, so nothing ties it to the commit of the bundle.',
  'pin-check: the pin-registry entry for the chain id and registry of the bundle (so it needs --registry at init), filed',
  '  as the --json output that says reportChecked true. A bare entry is not counted: it does not show that a deployment',
  '  report was checked. The output is unsigned and nothing in it is checked again here.',
  'A failed or unrelated report can still be kept under the role "note".',
  '',
  'add refuses files that look like they hold secrets or API keys. That check reads plain text only and can miss things,',
  'so look at every file before you add it. Files cannot be removed: start a new bundle instead.',
  'It refuses JSON marked "secret": true, and a revealAndFalsify call with a literal proof or salt unless the same record',
  'carries the transaction hash or receipt, because a mined reveal is public.',
  '"evidence present" means a file is on record, not that its content is right. Closing a gate is an operator decision.',
  'A bond that has not been falsified is never proof that its claim is true.',
  '',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');

const COMMANDS = {
  init: { required: ['dir', 'commit', 'chain'], optional: ['registry'], files: 0 },
  add: { required: ['dir', 'role'], optional: [], files: 1 },
  verify: { required: ['dir'], optional: ['head'], files: 0 },
  status: { required: ['dir'], optional: [], files: 0 },
};

function parse(argv) {
  const options = { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };
  for (const name of ['dir', 'commit', 'chain', 'registry', 'role', 'head']) options[name] = { type: 'string' };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true, tokens: true });
  } catch (e) {
    throw new UsageError(e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'unknown option' : 'bad arguments (see --help)');
  }
  const seen = parsed.tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  return parsed;
}

const CLOSING = 'This tool never closes a gate. Closing a gate is an operator decision.';

const problemLine = (p) => `  ${p.kind.padEnd(9)} ${p.path ? sanitizeLine(p.path, 120) : p.seq ? 'record ' + p.seq : 'manifest'}: ${p.detail}`;

function headerLines(v) {
  return [
    `Commit   : ${v.header.commit} (as supplied by the operator, not checked against git)`,
    `Chain id : ${v.header.chainId}`,
    `Registry : ${v.header.registry ?? 'not recorded'}`,
    `Records  : ${v.records.length}`,
    `Head     : ${v.head}`,
  ];
}

function run(command, flags, files) {
  if (command === 'init') {
    const m = initBundle(flags.dir, { commit: flags.commit, chainId: flags.chain, registry: flags.registry });
    return { code: 0, json: { head: m.head, header: m.header }, text: [`Bundle created. Head: ${m.head}`] };
  }
  if (command === 'add') {
    const { record, head } = addEvidence(flags.dir, flags.role, files[0]);
    return { code: 0, json: { record, head }, text: [`Added record ${record.seq} (${record.role}) as ${record.path}`, `Head: ${head}`, 'Write the head down somewhere outside the bundle.'] };
  }
  if (command === 'verify') {
    if (flags.head !== undefined && !/^[0-9a-f]{64}$/.test(flags.head)) throw new UsageError('--head must be a 64 character lowercase hex digest');
    const v = verifyBundle(flags.dir, { expectedHead: flags.head ?? null });
    const text = [...headerLines(v), '', ...v.problems.map(problemLine),
      v.ok ? 'PASS: files and chain are consistent.' : `FAIL: ${v.problems.length} problem(s).`,
      ...(v.ok && flags.head === undefined ? ['No --head given, so a rebuilt bundle would look the same.'] : []),
      'This checks integrity, not whether the evidence is true or complete.'];
    return { code: v.ok ? 0 : 1, json: { header: v.header, head: v.head, headChecked: flags.head !== undefined, records: v.records.length, problems: v.problems }, text };
  }
  const s = bundleStatus(flags.dir);
  const text = [...headerLines(s), ''];
  if (!s.ok) text.push(`The bundle does not verify (${s.problems.length} problem(s), run verify), so every decision is open.`,
    ...s.problems.filter((p) => p.kind === 'content' || p.kind === 'secret').map(problemLine), '');
  for (const d of s.decisions) {
    const missing = d.missing.map((m) => (m.need > 1 ? `${m.role} (${m.have} of ${m.need})` : m.role)).join(', ');
    text.push(`${d.state.padEnd(16)} ${d.title}${missing ? ': missing ' + missing : ''}`);
  }
  for (const n of s.notCounted) text.push(`${'not counted'.padEnd(16)} ${sanitizeLine(n.path, 120)}: ${n.reason}`);
  for (const o of s.optional.filter((x) => x.have)) text.push(`${'optional'.padEnd(16)} ${o.role}: ${o.have} on file, for information only`);
  if (s.probeSingleSource && s.decisions.some((d) => d.missing.some((m) => m.role === 'target-probe-report'))) {
    text.push('', `${s.probeSingleSource} target probe report(s) are single-source (one endpoint gave a result alone), so they are on record but do not count. Rerun`,
      'node tools/target-probe.mjs --rpc <url> --rpc2 <url> --json with two independent endpoints (different hosts) and add it.');
  }
  if (s.probeOpenItems) text.push('', `The target probe report(s) still list ${s.probeOpenItems} open item(s).`);
  text.push('', 'The tool cannot tell whether a file is genuine, whether two reviews are independent, or whether this chain id',
    'was a local imitation.', CLOSING);
  return {
    code: s.ok ? 0 : 1,
    json: { header: s.header, head: s.head, decisions: s.decisions, optional: s.optional, probeOpenItems: s.probeOpenItems, probeSingleSource: s.probeSingleSource, notCounted: s.notCounted, problems: s.problems, note: CLOSING },
    text,
  };
}

export async function main(argv, io = {}) {
  const out = io.writeOut || ((l) => process.stdout.write(l + '\n'));
  const err = io.writeErr || ((l) => process.stderr.write(l + '\n'));
  let json = argv.includes('--json');
  try {
    const { values: flags, positionals } = parse(argv);
    json = !!flags.json;
    if (flags.help) { out(USAGE); return 0; }
    const [command, ...files] = positionals;
    if (!Object.hasOwn(COMMANDS, command ?? '')) throw new UsageError('expected a command: init, add, verify or status (see --help)');
    const spec = COMMANDS[command];
    const allowed = new Set(['json', 'help', ...spec.required, ...spec.optional]);
    if (Object.keys(flags).some((k) => !allowed.has(k))) throw new UsageError(`${command} got an option it does not take`);
    for (const name of spec.required) if (!flags[name]) throw new UsageError(`${command} needs --${name}`);
    if (files.length !== spec.files) throw new UsageError(spec.files ? `${command} takes exactly one file` : `${command} takes no file`);
    const result = run(command, flags, files);
    if (json) out(JSON.stringify({ ok: result.code === 0, ...result.json }));
    else for (const line of result.text) out(line);
    return result.code;
  } catch (e) {
    const usage = e instanceof UsageError;
    // Node's own file errors quote the path, which is an argument value: keep only the code.
    const message = sanitizeLine(e?.code ? `file system error (${e.code})` : String(e?.message || 'failed'), 300);
    if (json) out(JSON.stringify({ ok: false, error: message }));
    err('Error: ' + message);
    return usage ? 2 : 1;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
