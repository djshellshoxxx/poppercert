#!/usr/bin/env node
// popper.mjs - one front door for the command-line tools: it lists them by who uses them and starts one in a child process.
// It changes nothing about any tool. The list is the table in tools/README.md (read at run time) plus the client/tools table
// in gen-cli-docs.mjs, so there is no second list to keep. It reads no argument after the tool name, takes no key or seed,
// and signs and sends nothing itself. A bond that has not been falsified is never proof that its claim is true.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { constants } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIENT_TOOLS } from './gen-cli-docs.mjs';
import { isMain } from './lib/is-main.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_README_BYTES = 256 * 1024;

export const TABLE_HEADER = '| tool | who uses it | reads or prints | node or offline | writes | wave |';

export const AUDIENCES = Object.freeze(['claimant', 'hunter', 'certificate reader', 'pool user', 'deployer or operator', 'developer']);

/** How a phrase of the "who uses it" column maps to a group. First match wins; a phrase that matches nothing is an error. */
const PHRASES = Object.freeze([
  [/certificate|^reader$/, 'certificate reader'],
  [/claimant/, 'claimant'],
  [/hunter/, 'hunter'],
  [/\bpool\b/, 'pool user'],
  [/developer|integrator/, 'developer'],
  [/deployer|keeper|reviewer|publisher|^anyone/, 'deployer or operator'],
]);

export const USAGE = [
  'popper: one front door for the command-line tools. Usage:',
  '',
  '  node tools/popper.mjs                    the tools, grouped by who uses them',
  '  node tools/popper.mjs list [--json]      the same; --json prints one JSON line',
  '  node tools/popper.mjs <tool> [args...]   start a tool; everything after its name goes to it untouched',
  '  node tools/popper.mjs help <tool>        run that tool with --help',
  '  node tools/popper.mjs --help             this text (also -h)',
  '',
  '<tool> is a name from the list. The "popper-" in front can be left off: cli and popper-cli are the same tool.',
  'Only names from the list work, never a path. For a client/tools command, help prints its table row and runs nothing,',
  'because some of those write files whatever they are given.',
  '',
  'The dispatcher takes no key or seed, signs and sends nothing, and never reads or prints a tool\'s arguments.',
  'What the tool itself does with them is up to the tool. A tool keeps its own audit status, started from here or not.',
  'SIGTERM and SIGHUP are passed on to the tool. SIGINT is left to the terminal, which gives it to both.',
  'Exit codes: the tool\'s own; 128 plus the signal number when a signal killed it; 1 the list could not be read or the tool',
  'could not be started; 2 usage.',
  '',
  'In no audit wave: needs an owner decision before real use.',
].join('\n');

class TableError extends Error {
  constructor() {
    super('cannot read the tool table in tools/README.md');
  }
}

function groupsOf(who) {
  const found = who.split(',').map((phrase) => {
    const hit = PHRASES.find(([re]) => re.test(phrase.trim()));
    if (!hit) throw new TableError();
    return hit[1];
  });
  return [...new Set(found)];
}

/** The rows under TABLE_HEADER, parsed strictly: anything out of shape throws rather than being skipped. */
function readmeEntries(root) {
  let text;
  try {
    const path = join(root, 'tools', 'README.md');
    if (statSync(path).size > MAX_README_BYTES) throw new TableError();
    text = readFileSync(path, 'utf8');
  } catch {
    throw new TableError();
  }
  const lines = text.split(/\r?\n/);
  const at = lines.indexOf(TABLE_HEADER);
  if (at === -1) throw new TableError();
  const entries = [];
  for (const line of lines.slice(at + 2)) {
    if (!line.startsWith('|')) break;
    const m = /^\| `([a-z][a-z0-9-]*)\.mjs` \|(.+)\|$/.exec(line);
    // eslint-disable-next-line no-control-regex
    if (!m || /[\x00-\x1f\x7f]/.test(line)) throw new TableError();
    const cells = m[2].split('|').map((c) => c.replaceAll('`', '').trim());
    if (cells.length !== 5 || cells.some((c) => !c)) throw new TableError();
    const [who, summary, nodeNeed, writes, wave] = cells;
    if (!/^(1|2|none)$/.test(wave)) throw new TableError();
    const [audience, ...also] = groupsOf(who);
    entries.push({ row: { name: m[1], file: `tools/${m[1]}.mjs`, audience, summary, node: nodeNeed, writes, wave }, also, client: false });
  }
  if (!entries.length) throw new TableError();
  return entries;
}

const plain = (text) => text.replaceAll('`', '');

function clientEntries() {
  return CLIENT_TOOLS.filter(([, , flags]) => flags !== 'not a command').map(([file, what, flags, needs, writes]) => ({
    row: { name: file.replace(/\.mjs$/, ''), file: `client/tools/${file}`, audience: 'developer', summary: plain(what), node: `needs ${plain(needs)}`, writes, wave: null },
    also: [],
    client: true,
    flags: plain(flags),
  }));
}

/** name -> entry. This map is the only thing a typed name is ever looked up in. */
export function loadTable(root = ROOT) {
  const table = new Map();
  for (const entry of [...readmeEntries(root), ...clientEntries()]) {
    if (table.has(entry.row.name)) throw new TableError();
    table.set(entry.row.name, entry);
  }
  return table;
}

/** The entry for a typed name, or null. Exact names only, with "popper-" optional. */
export function resolveName(table, typed) {
  return table.get(typed) ?? (typed.startsWith('popper') ? null : table.get(`popper-${typed}`)) ?? null;
}

/** The rows of list --json. */
export function toolList(root = ROOT) {
  return [...loadTable(root).values()].map((e) => e.row);
}

function listText(table) {
  const entries = [...table.values()];
  const width = Math.max(...entries.map((e) => e.row.name.length));
  const out = ['PopperCert command-line tools. Start one with: node tools/popper.mjs <tool> [args...]'];
  for (const group of AUDIENCES) {
    const rows = entries.filter((e) => e.row.audience === group);
    if (!rows.length) continue;
    out.push('', group);
    for (const { row, client, flags } of rows) {
      const wave = row.wave === null ? 'not in the README table' : row.wave;
      const extra = client ? ` | writes: ${row.writes} | flags: ${flags}` : '';
      out.push(`  ${row.name.padEnd(width)}  ${row.summary} | ${row.node}${extra} | wave: ${wave}`);
    }
    const also = entries.filter((e) => e.also.includes(group)).map((e) => e.row.name);
    if (also.length) out.push(`  see also: ${also.join(', ')}`);
  }
  out.push('', 'Wave is the audit wave the owner put a tool in, a plan and not a result. See tools/README.md.');
  out.push('A bond that has not been falsified is never proof that its claim is true.');
  return out.join('\n');
}

/** Run the tool and resolve to the exit code to pass on. Its arguments are handed over and not looked at. */
function start(path, args, env) {
  return new Promise((done) => {
    const failed = () => {
      env.err('Error: the tool could not be started');
      done(1);
    };
    let child;
    try {
      child = env.spawn(process.execPath, [path, ...args], { stdio: 'inherit' });
    } catch {
      failed();
      return;
    }
    // A terminal sends SIGINT and SIGQUIT to the whole process group, so the tool already has it: stay alive and wait.
    // SIGTERM and SIGHUP are often sent to one process only, so those are passed on.
    const handlers = { SIGINT: () => {}, SIGQUIT: () => {}, SIGTERM: () => child.kill('SIGTERM'), SIGHUP: () => child.kill('SIGHUP') };
    for (const [signal, fn] of Object.entries(handlers)) process.on(signal, fn);
    const settle = (end) => {
      for (const [signal, fn] of Object.entries(handlers)) process.off(signal, fn);
      end();
    };
    child.once('error', () => settle(failed));
    child.once('exit', (code, signal) => settle(() => done(signal ? 128 + (constants.signals[signal] ?? 0) : (code ?? 1))));
  });
}

export async function main(argv, io = {}) {
  const env = {
    out: io.writeOut || ((l) => process.stdout.write(l + '\n')),
    err: io.writeErr || ((l) => process.stderr.write(l + '\n')),
    spawn: io.spawn || spawn,
  };
  const root = io.root || ROOT;
  const [first = 'list', ...rest] = argv;
  const help = (a) => a === '--help' || a === '-h';
  const usage = () => {
    env.out(USAGE);
    return 0;
  };
  // Never say what was typed: it can be a secret pasted in the wrong place.
  const badArguments = (json) => {
    const message = 'bad arguments (see --help)';
    if (json) env.out(JSON.stringify({ ok: false, error: message }));
    env.err('Error: ' + message);
    return 2;
  };

  if (help(first)) return rest.length ? badArguments(false) : usage();
  try {
    if (first === 'list') {
      if (rest.length === 1 && help(rest[0])) return usage();
      const json = rest.some((a) => a === '--json');
      if (rest.length > (json ? 1 : 0)) return badArguments(json);
      try {
        const table = loadTable(root);
        env.out(json ? JSON.stringify({ ok: true, tools: [...table.values()].map((e) => e.row) }) : listText(table));
        return 0;
      } catch (e) {
        if (json && e instanceof TableError) env.out(JSON.stringify({ ok: false, error: e.message }));
        throw e;
      }
    }
    if (first === 'help' && (rest.length === 0 || (rest.length === 1 && help(rest[0])))) return usage();
    if (first === 'help' && rest.length > 1) return badArguments(false);

    const table = loadTable(root);
    const entry = resolveName(table, first === 'help' ? rest[0] : first);
    if (!entry) {
      env.err(`Error: unknown tool. The names are: ${[...table.keys()].join(', ')}`);
      return 2;
    }
    const { row, client, flags } = entry;
    if (first === 'help' && client) {
      env.out(`${row.file}: ${row.summary}\nflags: ${flags}\nwrites: ${row.writes}\n${row.node}\nThe tool was not run: see its header comment for the rest.`);
      return 0;
    }
    return await start(join(root, row.file), first === 'help' ? ['--help'] : rest, env);
  } catch (e) {
    env.err(`Error: ${e instanceof TableError ? e.message : 'failed'}`);
    return 1;
  }
}

if (isMain(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
