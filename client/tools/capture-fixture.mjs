#!/usr/bin/env node
// capture-fixture.mjs - re-capture test/fixtures/getbond-anvil.json from a FRESH local anvil run of
// script/SeedLocal.s.sol. Never hand-edit the fixture: contract changes are picked up by re-running this.
//
//   export PATH="$HOME/.foundry/bin:$PATH"; forge build; node client/tools/capture-fixture.mjs
//
// For every seeded bond it stores the raw eth_call return data of getBond(id) and an independent decode made by
// `cast call` (the tuple signature is built from the Foundry artifact, not from client/js/registry-abi.js). For the
// Phase-1 bonds it also stores the validateClaim(bytes) calldata and result as `cast` computes them.
// Starts its own anvil on a free port and kills it by PID when done. Licence: MIT.

import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../../tools/lib/is-main.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const OUT = resolve(here, '..', 'test', 'fixtures', 'getbond-anvil.json');
const USAGE = 'usage: node client/tools/capture-fixture.mjs [--help]   (no argument re-captures client/test/fixtures/getbond-anvil.json from a fresh local anvil)';

const cast = (...a) => execFileSync('cast', a, { encoding: 'utf8', env: process.env }).trim();

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
    s.on('error', rej);
  });
}

/** Solidity type string of an ABI parameter, expanding tuples. */
function typeOf(p) {
  return p.type.startsWith('tuple') ? '(' + p.components.map(typeOf).join(',') + ')' + p.type.slice(5) : p.type;
}

/** Decode `cast call` text output of a flat tuple into an array of strings (integers lose the "[1e9]" hint). */
function splitTuple(text) {
  const t = text.trim().replace(/^\(/, '').replace(/\)$/, '').replace(/ \[[^\]]*\]/g, '');
  return t.split(', ');
}

async function main(args = []) {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(USAGE);
    return 0;
  }
  if (args.length > 0) {
    console.error(USAGE);
    return 2;
  }
  const abi = JSON.parse(readFileSync(resolve(root, 'out', 'PopperRegistry.sol', 'PopperRegistry.json'), 'utf8')).abi;
  const getBond = abi.find((i) => i.type === 'function' && i.name === 'getBond');
  const comps = getBond.outputs[0].components;
  const sig = `getBond(uint256)(${typeOf(getBond.outputs[0])})`;

  const port = await freePort();
  const rpc = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent'], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 100; i++) {
      try {
        cast('chain-id', '--rpc-url', rpc);
        break;
      } catch (_) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    const out = execFileSync('forge', ['script', 'script/SeedLocal.s.sol', '--rpc-url', rpc, '--broadcast'], { cwd: root, encoding: 'utf8', env: process.env, maxBuffer: 1 << 26 });
    const seed = JSON.parse(/SEED_JSON=(\{.*\})/.exec(out)[1]);
    const bonds = {};
    for (let id = 1; id <= seed.bondCount; id++) {
      const raw = cast('call', seed.registry, 'getBond(uint256)', String(id), '--rpc-url', rpc);
      const vals = splitTuple(cast('call', seed.registry, sig, String(id), '--rpc-url', rpc));
      if (vals.length !== comps.length) throw new Error(`bond ${id}: cast decoded ${vals.length} fields, ABI has ${comps.length}`);
      const expected = {};
      comps.forEach((c, i) => (expected[c.name] = vals[i]));
      bonds[id] = { raw, expected };
    }
    // validateClaim(bytes) for the four Phase-1 bonds (7..10): calldata as cast encodes it, result as the chain answers
    const claims = {};
    for (const id of [7, 8, 9, 10]) {
      const e = bonds[id].expected;
      const calldata = cast('calldata', 'validateClaim(bytes)', e.claimParams);
      const result = cast('call', e.verifier, 'validateClaim(bytes)(bool)', e.claimParams, '--rpc-url', rpc);
      claims[id] = { verifier: e.verifier, claimParams: e.claimParams, calldata, valid: result === 'true' };
    }
    const fixture = {
      _note:
        `Raw eth_call return data of getBond(id), captured from a fresh local anvil seeded by script/SeedLocal.s.sol (registry ${seed.registry}, chain 31337) by client/tools/capture-fixture.mjs. ` +
        "'expected' = independent decode by 'cast call' (integers as decimal strings, addresses checksummed, hex lower-case). 'claims' = validateClaim(bytes) calldata (cast calldata) and the chain's answer for the Phase-1 bonds. Do not edit by hand.",
      seed: { registry: seed.registry, bondCount: seed.bondCount, verifiers: { canary: seed.canaryVerifier, keyCompromise: seed.keyVerifier, signedRelease: seed.releaseVerifier, onChainInvariant: seed.invariantVerifier } },
      bonds,
      claims,
    };
    writeFileSync(OUT, JSON.stringify(fixture, null, 1) + '\n');
    console.log('wrote', OUT, 'with', seed.bondCount, 'bonds');
    return 0;
  } finally {
    try {
      process.kill(anvil.pid, 'SIGTERM');
    } catch (_) {
      /* already gone */
    }
  }
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code ?? 0; })
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    });
}
