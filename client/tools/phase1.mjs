// phase1.mjs - the four Phase-1 verifiers and how to compute their runtime codehash from Foundry output.
// They are stateless and have NO immutables, so the deployed runtime code is exactly `deployedBytecode` in
// out/<Name>.sol/<Name>.json (cbor metadata and bytecode hash are disabled in foundry.toml); one codehash covers every
// deployment of the same compiled contract. The hash is computed with the client's own keccak.js. Licence: MIT.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak256 } from '../js/keccak.js';
import { hexToBytes, bytesToHex } from '../js/bytes.js';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, '..', '..');

/**
 * name: contract name; claimKind: how the client decodes claimParams (js/claims.js); claimClass / needsPublicData:
 * research amendment A12; insiderProvable / flipContestable: design section 9; label: tier label shown next to the
 * on-chain address and codehash.
 */
export const PHASE1_VERIFIERS = [
  { name: 'CanaryPreimageFalsifier', claimKind: 'canary', claimClass: 'A', needsPublicData: false, insiderProvable: true, flipContestable: false, label: 'Phase 1: warrant canary (secret preimage)' },
  { name: 'KeyCompromiseFalsifier', claimKind: 'keyCompromise', claimClass: 'A', needsPublicData: false, insiderProvable: true, flipContestable: false, label: 'Phase 1: key never signs (key compromise)' },
  { name: 'SignedReleaseFalsifier', claimKind: 'signedRelease', claimClass: 'A', needsPublicData: true, insiderProvable: true, flipContestable: false, label: 'Phase 1: signed releases match the manifest' },
  { name: 'OnChainInvariantFalsifier', claimKind: 'onChainInvariant', claimClass: 'A', needsPublicData: false, insiderProvable: false, flipContestable: true, label: 'Phase 1: current-block spot predicate (flash-loan / donation manipulable)' },
];

export const EXTENSION_VERIFIERS = [
  {
    name: 'RegistrySolvencyFalsifier',
    outDir: 'out-extensions',
    sourcePath: 'extensions/RegistrySolvencyFalsifier.sol',
    buildCmd: 'FOUNDRY_PROFILE=extensions forge build',
    claimKind: 'registrySolvency',
    claimClass: 'A',
    needsPublicData: false,
    insiderProvable: false,
    flipContestable: false,
    label: 'Design §11b: dogfood registry solvency (share + ETH ledgers)',
  },
];

export const SHIPPED_VERIFIERS = [...PHASE1_VERIFIERS, ...EXTENSION_VERIFIERS];

export function artifactPath(name, root = REPO_ROOT, outDir = 'out') {
  return resolve(root, outDir, `${name}.sol`, `${name}.json`);
}

/** Runtime bytecode (0x hex) of a compiled contract. Throws with a clear message if `forge build` has not run. */
export function runtimeBytecode(name, root = REPO_ROOT, outDir = 'out') {
  let art;
  try {
    art = JSON.parse(readFileSync(artifactPath(name, root, outDir), 'utf8'));
  } catch (e) {
    const hint = outDir === 'out-extensions' ? 'FOUNDRY_PROFILE=extensions forge build' : 'forge build';
    throw new Error(`cannot read the Foundry artifact for ${name} (run "${hint}" first): ${e.message}`);
  }
  const obj = art && art.deployedBytecode && art.deployedBytecode.object;
  if (typeof obj !== 'string' || !/^0x([0-9a-fA-F]{2})+$/.test(obj)) throw new Error(`${name}: artifact has no deployedBytecode`);
  if (/__\$[0-9a-fA-F]{34}\$__/.test(obj)) throw new Error(`${name}: runtime code has unlinked library placeholders`);
  return obj.toLowerCase();
}

/** keccak256 of the runtime bytecode, computed with the client's keccak. */
export function runtimeCodehash(name, root = REPO_ROOT, outDir = 'out') {
  return bytesToHex(keccak256(hexToBytes(runtimeBytecode(name, root, outDir), 1 << 20)));
}
