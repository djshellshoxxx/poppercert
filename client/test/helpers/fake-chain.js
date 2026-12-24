// fake-chain.js - test-only Merkle-Patricia trie builder and a tiny chain made from it (header, accounts, registry storage), so
// the certificate code can be tested on states and header shapes a local node does not produce. The Bond packing is written out
// by hand here, on purpose: it must agree with the generated client/js/storage-layout.js, not be derived from it.
import { hexToBytes, bytesToHex, bigintToBytes, concatBytes, bytesToBigint, utf8ToBytes } from '../../js/bytes.js';
import { keccak256, keccak256Hex } from '../../js/keccak.js';
import { encodeRlp, decodeRlp, uintToRlpBytes } from '../../js/rlp.js';

const nibbles = (b) => [...b].flatMap((x) => [x >> 4, x & 15]);
export const hexPrefix = (path, leaf) => {
  const flag = (leaf ? 2 : 0) + (path.length % 2);
  const n = path.length % 2 ? [flag, ...path] : [flag, 0, ...path];
  return Uint8Array.from({ length: n.length / 2 }, (_, i) => n[2 * i] * 16 + n[2 * i + 1]);
};

/** Reference trie: builds every node from the full key set, straight from the yellow paper definition. */
export class Trie {
  constructor(entries) {
    this.db = new Map();
    const node = this.#build(entries.map(([k, v]) => [nibbles(k), v]));
    const enc = encodeRlp(node);
    this.root = keccak256Hex(enc);
    this.db.set(this.root, enc);
  }

  #ref(node) {
    const enc = encodeRlp(node);
    if (enc.length < 32) return node;
    const h = keccak256Hex(enc);
    this.db.set(h, enc);
    return hexToBytes(h);
  }

  #build(list) {
    if (list.length === 0) return new Uint8Array(0);
    if (list.length === 1) return [hexPrefix(list[0][0], true), list[0][1]];
    let p = 0;
    while (list.every(([k]) => k.length > p && k[p] === list[0][0][p])) p++;
    if (p > 0) return [hexPrefix(list[0][0].slice(0, p), false), this.#ref(this.#build(list.map(([k, v]) => [k.slice(p), v])))];
    const kids = Array.from({ length: 16 }, (_, i) => {
      const sub = list.filter(([k]) => k.length > 0 && k[0] === i).map(([k, v]) => [k.slice(1), v]);
      return sub.length === 0 ? new Uint8Array(0) : this.#ref(this.#build(sub));
    });
    return [...kids, list.find(([k]) => k.length === 0)?.[1] ?? new Uint8Array(0)];
  }

  /** Nodes on the path of `key`, the way geth lists them (embedded nodes are not repeated). */
  prove(key) {
    const out = [this.db.get(this.root)];
    let node = decodeRlp(out[0]);
    let path = nibbles(key);
    while (Array.isArray(node)) {
      let ref;
      if (node.length === 17) {
        if (path.length === 0) break;
        ref = node[path.shift()];
      } else {
        const p = nibbles(node[0]);
        const own = p.slice(p[0] % 2 ? 1 : 2);
        if (p[0] >= 2 || own.some((x, i) => path[i] !== x)) break;
        path = path.slice(own.length);
        ref = node[1];
      }
      if (Array.isArray(ref)) node = ref;
      else if (ref.length === 0) break;
      else {
        out.push(this.db.get(bytesToHex(ref)));
        node = decodeRlp(out.at(-1));
      }
    }
    return out;
  }
}

export const REGISTRY = '0x' + 'a1'.repeat(20);
export const VAULT = '0x' + 'b2'.repeat(20);
export const VERIFIER = '0x' + 'c3'.repeat(20);
export const codeOf = (address) => keccak256Hex(utf8ToBytes('code of ' + address));
const EMPTY_ROOT = keccak256Hex(Uint8Array.of(0x80));
const word = (v) => bigintToBytes(v, 32);

export function makeBond(over = {}) {
  return {
    claimant: '0x' + 'd4'.repeat(20), state: 1n, createdAt: 1_000n, unbondReadyAt: 0n, unbondingPeriod: 1_209_600n, holdUntil: 0n,
    challengeDeadline: 0n, scdCheckpoint: 1_500n, closedAt: 0n, lastSkimAt: 1_600n, trancheBps: 500n, vault: VAULT, verifier: VERIFIER,
    asset: '0x' + 'e5'.repeat(20), commitDepositWei: 10n ** 16n, verifierCodehash: codeOf(VERIFIER), specHash: '0x' + '5c'.repeat(32),
    shares: 10n ** 24n, principalAssets: 10n ** 12n, baselineAssets: 10n ** 12n + 7n, scdAccum: 77n, claimParams: '0x' + '11'.repeat(32),
    ...over,
  };
}

/** [slot, word] pairs of `_bonds[id]`, packed by hand from the struct definition. */
export function bondStorage(id, b) {
  const base = bytesToBigint(keccak256(concatBytes(word(id), word(1n))));
  const claim = hexToBytes(b.claimParams);
  const head = claim.length < 32
    ? bytesToBigint(concatBytes(claim, new Uint8Array(31 - claim.length), Uint8Array.of(claim.length * 2)))
    : BigInt(claim.length * 2 + 1);
  const words = [
    BigInt(b.claimant) | (b.state << 160n) | (b.createdAt << 168n) | (b.unbondReadyAt << 208n),
    b.unbondingPeriod | (b.holdUntil << 40n) | (b.challengeDeadline << 80n) | (b.scdCheckpoint << 120n) | (b.closedAt << 160n) | (b.lastSkimAt << 200n) | (b.trancheBps << 240n),
    BigInt(b.vault), BigInt(b.verifier), BigInt(b.asset) | (b.commitDepositWei << 160n), BigInt(b.verifierCodehash), BigInt(b.specHash),
    b.shares, b.principalAssets, b.baselineAssets, b.scdAccum, head,
  ];
  const out = words.map((w, i) => [base + BigInt(i), w]);
  if (claim.length >= 32) {
    const data = bytesToBigint(keccak256(word(base + 11n)));
    for (let i = 0; i < claim.length; i += 32) {
      const w = new Uint8Array(32);
      w.set(claim.subarray(i, i + 32));
      out.push([data + BigInt(i / 32), bytesToBigint(w)]);
    }
  }
  return out;
}

/**
 * One block whose state holds a registry with `bonds` ({id: bond}).
 * `forkFields`: how many of the six optional header fields to include. `storage`: extra or overriding [slot, word] pairs.
 */
export function makeChain({ bonds = { 1: makeBond() }, bondCount, timestamp = 2_000n, number = 100n, forkFields = 6, storage = [], codes = {}, absent = [] } = {}) {
  const slots = new Map([[0n, bondCount ?? BigInt(Object.keys(bonds).length)]]);
  for (const [id, b] of Object.entries(bonds)) for (const [k, v] of bondStorage(BigInt(id), b)) slots.set(k, v);
  for (let i = 0n; i < 40n; i++) slots.set((1n << 200n) + i, i + 1n); // unrelated slots, so that proofs have some depth
  for (const [k, v] of storage) slots.set(k, v);
  const storageTrie = new Trie([...slots].filter(([, v]) => v !== 0n).map(([k, v]) => [keccak256(word(k)), encodeRlp(uintToRlpBytes(v))]));
  const accounts = [REGISTRY, VAULT, VERIFIER, ...Array.from({ length: 40 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0'))].filter((a) => !absent.includes(a));
  const stateTrie = new Trie(accounts.map((a) => [
    keccak256(hexToBytes(a)),
    encodeRlp([uintToRlpBytes(1n), uintToRlpBytes(5n), hexToBytes(a === REGISTRY ? storageTrie.root : EMPTY_ROOT), hexToBytes(codes[a] ?? codeOf(a))]),
  ]));
  const h = (b) => '0x' + b.repeat(32);
  const block = {
    parentHash: h('01'), sha3Uncles: h('02'), miner: '0x' + '03'.repeat(20), stateRoot: stateTrie.root, transactionsRoot: h('04'), receiptsRoot: h('05'),
    logsBloom: '0x' + '00'.repeat(256), difficulty: '0x0', number: '0x' + number.toString(16), gasLimit: '0x1c9c380', gasUsed: '0x5208',
    timestamp: '0x' + timestamp.toString(16), extraData: '0x706f', mixHash: h('06'), nonce: '0x' + '00'.repeat(8),
  };
  const optional = { baseFeePerGas: '0x7', withdrawalsRoot: h('07'), blobGasUsed: '0x0', excessBlobGas: '0x20000', parentBeaconBlockRoot: h('08'), requestsHash: h('09') };
  Object.keys(optional).slice(0, forkFields).forEach((k) => (block[k] = optional[k]));
  const uints = new Set(['difficulty', 'number', 'gasLimit', 'gasUsed', 'timestamp', 'baseFeePerGas', 'blobGasUsed', 'excessBlobGas']);
  block.hash = keccak256Hex(encodeRlp(Object.entries(block).map(([k, v]) => (uints.has(k) ? uintToRlpBytes(BigInt(v)) : hexToBytes(v)))));
  const list = (nodes) => nodes.map(bytesToHex);
  /** The eth_getProof answer of an honest node. */
  const getProof = (address, keys = []) => ({
    address,
    accountProof: list(stateTrie.prove(keccak256(hexToBytes(address)))),
    storageProof: keys.map((key) => ({ key, value: '0x' + (slots.get(BigInt(key)) ?? 0n).toString(16), proof: list(storageTrie.prove(keccak256(word(BigInt(key))))) })),
  });
  return { block, bonds, getProof };
}
