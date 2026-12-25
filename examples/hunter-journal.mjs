#!/usr/bin/env node
// hunter-journal.mjs - SDK example: from a commit backup file to the phase, deadlines and next step of that commit, read
// through two RPC endpoints. Read-only. The proof, salt and proof digest are never sent or printed; it never builds a
// reveal. Exit codes: 0 = read and cross-checked, 1 = not checked or runtime error, 2 = usage.
// In no audit wave: needs an owner decision before real use. Licence: MIT.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { commitBackup, format, huntJournal, registry, rpc, sources } from '../sdk/index.mjs';

export const USAGE = [
  'usage: node examples/hunter-journal.mjs --backup <file> --rpc <url> --rpc2 <url>',
  '  Both endpoints must be on different hosts. Only the public commit hash and addresses reach them.',
  '  The reveal itself is node tools/popper-cli.mjs hunter reveal, never this program. No predicate check for onChainInvariant bonds here: tools/popper-journal.mjs has one.',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');
class UsageError extends Error {}

function options(argv) {
  const names = { backup: 'string', rpc: 'string', rpc2: 'string', help: 'boolean' };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, strict: true, tokens: true, options: Object.fromEntries(Object.entries(names).map(([n, type]) => [n, { type }])) });
  } catch (_) {
    throw new UsageError('unknown option or bad arguments (see --help)');
  }
  const seen = parsed.tokens.filter((t) => t.kind === 'option').map((t) => t.name);
  if (new Set(seen).size !== seen.length) throw new UsageError('an option was given twice');
  return parsed.values;
}

function load(path) { // only the public view leaves this
  let text;
  try {
    const st = statSync(path);
    if (st.isFile() && st.size <= commitBackup.MAX_BACKUP_BYTES) text = readFileSync(path, 'utf8');
  } catch (_) { /* fall through: no path echoed */ }
  if (text === undefined) throw new Error('cannot read the backup file, or it is too large');
  return commitBackup.publicView(commitBackup.parseCommitBackup(text));
}

export async function main(argv, io = {}) {
  const out = io.writeOut || ((l) => process.stdout.write(l + '\n'));
  const err = io.writeErr || ((l) => process.stderr.write(l + '\n'));
  const mkClient = io.mkClient || ((u) => new rpc.RpcClient(u));
  try {
    const o = options(argv);
    if (o.help) return out(USAGE), 0;
    if (!o.backup || !o.rpc || !o.rpc2) throw new UsageError('need --backup, --rpc and --rpc2 (see --help)');
    if (sources.hostKey(o.rpc) === sources.hostKey(o.rpc2)) throw new UsageError('--rpc2 shares a host with --rpc: that is one source, not two');
    const view = load(o.backup);
    const src = new sources.Sources([o.rpc, o.rpc2].map((u) => new registry.RegistryReader(mkClient(u), view.registry)));
    const info = await src.connect();
    const checked = () => { if (src.agreement.level !== 'ok') throw new Error('not checked: ' + src.agreement.text); };
    checked();
    if (info.chainId !== view.chainId) throw new Error('the endpoints are on another chain than the backup');
    if (!info.registryCode?.size || typeof info.commitMaturity !== 'bigint' || typeof info.revealWindow !== 'bigint') throw new Error('not checked: no registry, or its timing constants could not be read');
    const commit = await src.getCommit(view.hunter.toLowerCase(), view.commitHash);
    const [seen] = await src.loadBonds([view.bondId]);
    checked();
    // Only the bond and its verifier's code matter here: a vault that reverts must not hide the reveal deadline.
    const bond = !seen.bond || seen.bond.state === 0n ? null : seen.bond;
    // Only the bond and its verifier code matter: a vault that reverts must not hide the reveal deadline.
    const unread = !seen.bond || seen.unchecked.includes('bond') || (bond && (!seen.verifierCode || seen.unchecked.includes('verifierCode')));
    if (unread) throw new Error('not checked: the bond or its verifier code could not be read from both endpoints');
    const verifierChanged = bond ? seen.verifierCode.size === 0 || seen.verifierCode.hash !== bond.verifierCodehash.toLowerCase() : null;
    const e = huntJournal.journalEntry({ publicView: view, commit, bond, constants: info, now: info.block.timestamp, verifierChanged });

    out(`commit ${view.commitHash}, bond ${view.bondId}, at block ${info.block.number}, agreed by 2 endpoints`);
    out(`phase: ${e.phase}`);
    if (e.maturesAt !== null) {
      out(`reveal opens: ${format.formatTimestamp(e.maturesAt)}`);
      out(`reveal deadline (inclusive): ${format.formatTimestamp(e.revealDeadline)}${e.secondsLeft === null ? '' : `, ${format.formatDuration(e.secondsLeft)} left`}`);
    }
    const age = sources.describeAge(info.block.timestamp, io.now ? io.now() : BigInt(Math.floor(Date.now() / 1000)));
    if (age.level !== 'ok') out(`warning: the block read is ${age.text}. By your clock you may have less time than shown.`);
    for (const w of e.warnings) out(`warning: ${format.sanitizeLine(w, 600)}`);
    out(`next (${e.next.action}): ${e.next.command}`);
    return 0;
  } catch (e) {
    err('Error: ' + format.sanitizeLine(String(e?.message || 'failed'), 300));
    return e instanceof UsageError ? 2 : 1;
  }
}

// Real paths, so a symlinked start still runs: the check in tools/lib/is-main.mjs, inline because examples import only the SDK.
const real = (p) => { try { return realpathSync(p); } catch { return null; } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}
