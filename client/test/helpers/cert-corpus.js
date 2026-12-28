// cert-corpus.js - builds the popper-certificate/v1 compatibility corpus (test-only). The result is committed as
// fixtures/certificates-v1.json and the compatibility test reads only those bytes; this builder is run by hand, see
// cert-formats.test.js. Licence: MIT.
import { readFileSync } from 'node:fs';
import { buildCertificate, canonicalJson, certificateId, certificateSlots } from '../../js/certificate.js';
import { bigintToBytes, bytesToHex } from '../../js/bytes.js';
import { REGISTRY, makeBond, makeChain } from './fake-chain.js';

export const HEADER_FIELD_COUNTS = [15, 16, 17, 20, 21];
export const STATES = ['ACTIVE', 'UNBONDING', 'FALSIFIED', 'WITHDRAWN'];
export const CLAIM_LENGTHS = [20, 97]; // inside the struct word, and spread over four data words
const STATE_BONDS = {
  ACTIVE: {},
  UNBONDING: { state: 2n, unbondReadyAt: 1_900n },
  FALSIFIED: { state: 3n, closedAt: 1_900n, shares: 0n },
  WITHDRAWN: { state: 4n, closedAt: 1_900n, unbondReadyAt: 1_800n, shares: 0n },
};

const key = (s) => bytesToHex(bigintToBytes(s, 32));

function entry(name, chain, vault) {
  const bond = chain.bonds[1];
  const cert = buildCertificate({
    chainId: 31337n, registry: REGISTRY, bondId: 1n, block: chain.block,
    registryProof: chain.getProof(REGISTRY, certificateSlots(1n, (bond.claimParams.length - 2) / 2).map(key)),
    verifier: bond.verifier, verifierProof: chain.getProof(bond.verifier),
    ...(vault ? { vault: bond.vault, vaultProof: chain.getProof(bond.vault) } : {}),
  });
  return { name, registry: REGISTRY, blockHash: chain.block.hash, certificateId: certificateId(cert), text: canonicalJson(cert) };
}

export function buildCorpus() {
  const out = [];
  HEADER_FIELD_COUNTS.forEach((count, h) => {
    STATES.forEach((state, s) => {
      // Walks all four combinations of claim length and vault proof across the header shapes and states.
      const length = CLAIM_LENGTHS[(h + s) % 2];
      const vault = (h + (s >> 1)) % 2 === 0;
      const claimParams = bytesToHex(Uint8Array.from({ length }, (_, i) => 1 + (i % 255)));
      const chain = makeChain({ forkFields: count - 15, bonds: { 1: makeBond({ ...STATE_BONDS[state], claimParams }) } });
      out.push(entry(`header${count}-${state}-claim${length}-${vault ? 'vault' : 'novault'}`, chain, vault));
    });
  });
  // The certificate captured from a real node, copied so that a later rewrite of that fixture cannot change this corpus.
  const anvil = JSON.parse(readFileSync(new URL('../fixtures/certificate-anvil.json', import.meta.url), 'utf8'));
  out.push({ name: 'anvil-seed-bond-10', registry: anvil.registry, blockHash: anvil.blockHash, certificateId: anvil.certificateId, text: canonicalJson(anvil.certificate) });
  return out;
}
