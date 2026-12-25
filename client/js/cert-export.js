// cert-export.js - makes a "popper-certificate/v1" of one bond at one block from the endpoints the page is connected to: the
// browser counterpart of `node tools/popper-cert.mjs export`, with the same reads and the same checks. The certificate itself
// is built and verified by certificate.js, never here.
//
// One block for everything: its header must hash to the block hash, both endpoints must name that same hash, and every proof
// must hold against the state root in that header. The reads after the header ask by block number (more nodes accept that than
// a hash). That is safe, because an answer from any other block does not fit the header and ends in an error.
//
// Read-only: eth_chainId, eth_getBlockByNumber, eth_call and eth_getProof through the injected clients, and no network access of
// its own. This is the only module of the client that asks for eth_getProof. An endpoint is never believed and never quoted:
// every failure is one of the fixed texts below, and nothing partial is returned. A certificate is evidence of chain state at one
// block. It never shows that the claim behind the bond is true.
// In no audit wave: needs an owner decision before real use. Licence: MIT.

import { RpcError, parseQuantity } from './rpc.js';
import { REGISTRY_ABI } from './registry-abi.js';
import { encodeCall, decodeOutputs } from './abi.js';
import { bigintToBytes, bytesToHex, isHexN } from './bytes.js';
import { STATE } from './metrics.js';
import { CertificateError, buildCertificate, canonicalJson, certificateId, certificateSlots, verifyCertificate } from './certificate.js';

/** Up to 77 storage proofs come in one answer, so it may be larger than what the client accepts elsewhere. */
export const MAX_PROOF_RESPONSE_BYTES = 8 * 1024 * 1024;

const ELSEWHERE = ' Nothing was made. Try another endpoint, here or on the command line: node tools/popper-cert.mjs export.';

/** Every message this module can end in, by code. Fixed on purpose: nothing an endpoint said, no value and no URL is in them. */
export const EXPORT_ERRORS = Object.freeze({
  INPUT: 'The bond id, the block number or a setting is not valid. Nothing was read.',
  CANCELLED: 'The read was stopped. Nothing was made.',
  CHAIN: 'An RPC endpoint is not on the chain in your settings.' + ELSEWHERE,
  CHAIN_DISAGREE: 'The two RPC endpoints report different chain ids: one of them is wrong or lying.' + ELSEWHERE,
  BLOCK_DISAGREE: 'The two RPC endpoints give different hashes for this block: one of them is wrong, lying or on a fork.' + ELSEWHERE,
  BLOCK_MISSING: 'An RPC endpoint does not have this block.' + ELSEWHERE,
  BLOCK_CHANGED: 'This block no longer has the hash it had when the page connected (a reorganisation, or another node answered). Nothing was made. Press "Refresh from chain" and try again, or use the command line: node tools/popper-cert.mjs export.',
  HEADER: 'The block header does not hash to the block hash: the answer is wrong, or this chain uses a header format that certificates do not support.' + ELSEWHERE,
  OLD_STATE: 'The RPC endpoint no longer has the state of this block, or never had it. Old blocks need an archive node, and some nodes serve proofs for recent blocks only.' + ELSEWHERE,
  NO_PROOFS: 'The RPC endpoint gave no storage proofs (eth_getProof), which a certificate is made of. Many public endpoints do not serve them, or only a few at a time.' + ELSEWHERE,
  TOO_LARGE: 'The answer of the RPC endpoint is too large to be a proof for this bond.' + ELSEWHERE,
  READ: 'An RPC endpoint did not answer, or not in a usable form.' + ELSEWHERE,
  NO_REGISTRY: 'No PopperRegistry answers at the address in your settings at this block.' + ELSEWHERE,
  NO_BOND: 'There is no bond with this id at this block. Nothing was made. Check the id, or choose a later block. The command line reads the same state: node tools/popper-cert.mjs export.',
  PROOF: 'The proofs from the RPC endpoint do not hold: they are incomplete, for something else, or do not fit the block header.' + ELSEWHERE,
  MISMATCH: 'The proven storage is not what the contract itself reports: this is not a known PopperRegistry build, or the endpoint gave a wrong answer.' + ELSEWHERE,
});

/** `code` is a key of EXPORT_ERRORS, the message is that fixed text. */
export class CertExportError extends Error {
  constructor(code) {
    super(EXPORT_ERRORS[code]);
    this.name = 'CertExportError';
    this.code = code;
  }
}
const fail = (code) => {
  throw new CertExportError(code);
};

const quantity = (n) => '0x' + n.toString(16);
const word = (v) => bytesToHex(bigintToBytes(v, 32));
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const regFn = (name) => REGISTRY_ABI.find((i) => i.type === 'function' && i.name === name);

/** How geth, reth, erigon, nethermind, anvil and the large providers say that a block's state is gone. Only used to pick a text. */
const NO_STATE = /missing trie node|no state available|block is too old|state (?:is )?(?:not available|unavailable|already discarded)|(?:historical|old) state|prun|archive|header not found|proof window|block not found|unknown block|out of range/i;

/** One request. Whatever goes wrong becomes one of the codes above; `refused` is the one for a node that answers with an error. */
async function ask(client, method, params, { refused, signal, maxResponseBytes } = {}) {
  if (signal?.aborted) fail('CANCELLED');
  try {
    return await client.request(method, params, { signal, maxResponseBytes });
  } catch (e) {
    if (signal?.aborted) fail('CANCELLED');
    const kind = e instanceof RpcError ? e.kind : null;
    if (kind === 'size') fail('TOO_LARGE');
    if (kind === 'rpc' && e.code !== -32601 && NO_STATE.test(e.message)) fail('OLD_STATE');
    if (refused && ['rpc', 'revert', 'http'].includes(kind)) fail(refused(kind));
    return fail('READ');
  }
}

/** The header of block `number` as one endpoint gives it. Its hash is only a declaration until buildCertificate recomputed it. */
async function readBlock(client, number, signal) {
  const block = await ask(client, 'eth_getBlockByNumber', [quantity(number), false], { signal });
  if (block === null) fail('BLOCK_MISSING');
  if (!isObject(block) || !isHexN(block.hash, 32)) fail('READ');
  let got;
  try {
    got = parseQuantity(block.number);
  } catch (_) {
    fail('READ');
  }
  if (got !== number) fail('READ');
  return block;
}

async function readChainId(client, signal) {
  const answer = await ask(client, 'eth_chainId', [], { signal });
  try {
    return parseQuantity(answer);
  } catch (_) {
    return fail('READ');
  }
}

/** What the contract itself answers. It says which slots and accounts to ask for; what goes in the file comes from the proofs. */
async function askRegistry(client, registry, name, bondId, tag, signal) {
  const fn = regFn(name);
  const answer = await ask(client, 'eth_call', [{ to: registry, data: encodeCall(fn, [bondId]) }, tag], {
    signal, refused: (kind) => (kind === 'revert' ? 'NO_REGISTRY' : 'READ'),
  });
  try {
    return decodeOutputs(fn, answer)[0];
  } catch (_) {
    return fail('NO_REGISTRY');
  }
}

/** One eth_getProof answer: for the address and exactly the slots that were asked for, in that order. */
async function readProof(client, address, slots, tag, signal) {
  const answer = await ask(client, 'eth_getProof', [address, slots.map(word), tag], {
    signal, maxResponseBytes: MAX_PROOF_RESPONSE_BYTES, refused: () => 'NO_PROOFS',
  });
  if (answer === null) fail('NO_PROOFS');
  if (!isObject(answer) || !Array.isArray(answer.accountProof) || !Array.isArray(answer.storageProof)) fail('PROOF');
  if (typeof answer.address !== 'string' || answer.address.toLowerCase() !== address.toLowerCase()) fail('PROOF');
  const isSlot = (s, i) => typeof s?.key === 'string' && /^0x[0-9a-f]{1,64}$/i.test(s.key) && BigInt(s.key) === slots[i];
  if (answer.storageProof.length !== slots.length || !answer.storageProof.every(isSlot)) fail('PROOF');
  return answer;
}

const inRange = (v, bits) => typeof v === 'bigint' && v >= 0n && v >> BigInt(bits) === 0n;

/**
 * Read, build and verify one certificate. Throws CertExportError and never returns anything partial.
 * @param {object} o
 * @param {{request: Function}[]} o.clients one or two RpcClients. Two must be independent endpoints: the caller drops the second
 *   when both URLs are on one host (sources.js hostKey). The proofs come from the first; the second only has to name the same chain and block hash.
 * @param {string} o.registry the registry address
 * @param {bigint} o.chainId the chain id the person expects
 * @param {bigint} o.bondId
 * @param {bigint} o.blockNumber
 * @param {string|null} [o.blockHash] the hash this block is already known by: any other hash is an error
 * @param {AbortSignal} [o.signal]
 * @returns {Promise<{certificate: object, text: string, id: string, fileName: string, crossChecked: boolean, states: object}>}
 *   `text` is the canonical JSON, byte for byte what popper-cert export writes. `crossChecked` is false with one endpoint.
 *   `states` is what the file says: chainId, registry, bondId, bondState, blockNumber, blockHash, blockTimestamp.
 */
export async function exportCertificate({ clients, registry, chainId, bondId, blockNumber, blockHash = null, signal }) {
  if (!Array.isArray(clients) || clients.length < 1 || clients.length > 2) fail('INPUT');
  if (!isHexN(registry, 20) || !inRange(chainId, 64) || chainId === 0n) fail('INPUT');
  if (!inRange(bondId, 256) || bondId === 0n || !inRange(blockNumber, 64) || (blockHash !== null && !isHexN(blockHash, 32))) fail('INPUT');
  const [first] = clients;

  const chains = await Promise.all(clients.map((c) => readChainId(c, signal)));
  if (chains.some((c) => c !== chains[0])) fail('CHAIN_DISAGREE');
  if (chains[0] !== chainId) fail('CHAIN');

  const blocks = await Promise.all(clients.map((c) => readBlock(c, blockNumber, signal)));
  const hashes = blocks.map((b) => b.hash.toLowerCase());
  if (hashes.some((h) => h !== hashes[0])) fail('BLOCK_DISAGREE');
  const [hash] = hashes;
  if (blockHash !== null && blockHash.toLowerCase() !== hash) fail('BLOCK_CHANGED');

  const tag = quantity(blockNumber);
  const bond = await askRegistry(first, registry, 'getBond', bondId, tag, signal);
  if (bond.state === STATE.NONE) fail('NO_BOND');
  const survival = await askRegistry(first, registry, 'survivalCapitalSeconds', bondId, tag, signal);
  let slots;
  try {
    slots = certificateSlots(bondId, (bond.claimParams.length - 2) / 2);
  } catch (_) {
    fail('NO_REGISTRY');
  }
  const { verifier, vault } = bond;
  const [registryProof, verifierProof, vaultProof] = await Promise.all([
    readProof(first, registry, slots, tag, signal),
    readProof(first, verifier, [], tag, signal),
    readProof(first, vault, [], tag, signal),
  ]);
  if (signal?.aborted) fail('CANCELLED');

  let certificate;
  try {
    certificate = buildCertificate({ chainId, registry, bondId, block: blocks[0], registryProof, verifier, verifierProof, vault, vaultProof });
  } catch (e) {
    fail(e instanceof CertificateError && e.code === 'HEADER' ? 'HEADER' : 'PROOF');
  }
  // The same last check as popper-cert: the bond decoded from proven storage must be the bond the contract's own code reports.
  const { proven, protocolState } = verifyCertificate(certificate, { trustedBlockHash: hash, expectedRegistry: registry, expectedChainId: chainId });
  if (proven === null || proven.block.number !== blockNumber) fail('HEADER');
  if (Object.keys(bond).some((k) => bond[k] !== proven.bond[k]) || proven.survivalCapitalSeconds !== survival) fail('MISMATCH');

  return {
    certificate,
    text: canonicalJson(certificate),
    id: certificateId(certificate),
    fileName: `bond-${bondId}.json`, // the name in the export command the bond page prints (views-cert.js exportCommand)
    crossChecked: clients.length > 1,
    states: {
      chainId, registry: proven.registry.address, bondId, bondState: protocolState.state,
      blockNumber, blockHash: proven.block.hash, blockTimestamp: proven.block.timestamp,
    },
  };
}
