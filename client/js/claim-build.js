// claim-build.js - encode the claimParams a claimant bonds and the proof a hunter reveals, for the four Phase-1 verifiers
// (src/falsifiers/*.sol) and, claimParams only, for extensions/RegistrySolvencyFalsifier.sol. Pure and local: no I/O, no key, no RPC.
// Every rule here mirrors a contract rule (exact lengths, non-zero and clean address words, op 0..5, 4..512 bytes of call data,
// codehash pin, canonical low-s signatures with v 27/28); test/claim-build.anvil.test.js checks that against the real bytecode.
// The builders fail closed: a claim the verifier would reject, or a proof it would not accept, throws ClaimBuildError.
//
// Signatures: both signed digests are RAW 32-byte hashes. There is no EIP-191 prefix and no EIP-712 domain, so a wallet's normal
// "sign message" gives a signature the verifier ignores. The matching command is `cast wallet sign --no-hash <digest>`.
// A canary secret and a finished proof are secret until the reveal (design D23): never send them, or a digest of them, to an RPC.
// Licence: MIT.

import { decode, encode } from './abi.js';
import { parseAddress, toChecksumAddress, ZERO_ADDRESS } from './address.js';
import { bigintToBytes, bytesToBigint, bytesToHex, concatBytes, hexToBytes, isHex, isHexN, utf8ToBytes } from './bytes.js';
import { claimCaveat, decodeClaim, MAX_INVARIANT_CALLDATA, OP_SYMBOLS } from './claims.js';
import { keccak256, keccak256Hex } from './keccak.js';
import { inclusionPath, nameHashOf, versionHashOf, ManifestError } from './release-manifest.js';
import { parseStrictJson, StrictJsonError } from './strict-json.js';
import { CLAIM_KINDS } from './tiers.js';

/** CanaryPreimageFalsifier.MAX_PREIMAGE. */
export const MAX_CANARY_SECRET = 1024;
/** A shorter secret cannot hold the 128 bits of entropy the verifier's NatSpec requires. */
export const MIN_CANARY_SECRET = 16;
export const KEY_COMPROMISE_DOMAIN = keccak256Hex(utf8ToBytes('POPPER/KeyCompromise/v1'));
export const RELEASE_DOMAIN = keccak256Hex(utf8ToBytes('POPPER/Release/v1'));

const ZERO32 = '0x' + '00'.repeat(32);
const EMPTY_HASH = keccak256Hex(new Uint8Array(0));
const MAX_UINT256 = (1n << 256n) - 1n;
const P = (types) => types.map((type) => ({ type }));
const TYPES = Object.freeze({
  canary: P(['bytes32']),
  keyCompromise: P(['address', 'bytes32']),
  signedRelease: P(['address', 'bytes32']),
  onChainInvariant: P(['address', 'bytes32', 'bytes', 'uint8', 'uint256']),
  registrySolvency: P(['address', 'address']),
});
const RELEASE_PROOF_TYPES = P(['bytes32', 'bytes32', 'bytes32', 'bytes32', 'bytes', 'bytes32[]']);

/**
 * Rejected input. `field` is the input property at fault. `code`: INPUT = malformed or out of bounds; EVIDENCE = well-formed, but it
 * does not falsify this claim. Messages never contain a secret or a signature.
 */
export class ClaimBuildError extends Error {
  constructor(field, message, code = 'INPUT') {
    super(message);
    this.name = 'ClaimBuildError';
    this.field = field;
    this.code = code;
  }
}

/* ------------------------------------------------------------------ typed inputs */

const text = (v) => (typeof v === 'string' ? v.trim() : '');

function address(input, field, what, warnings, { allowZero = false } = {}) {
  const p = parseAddress(input[field]);
  if (!p.ok) throw new ClaimBuildError(field, `${what}: ${p.error}`);
  if (p.address === ZERO_ADDRESS && !allowZero) throw new ClaimBuildError(field, `${what} must not be the zero address (the verifier rejects it)`);
  if (p.unchecksummed) warnings.push(`${what} has no EIP-55 checksum: compare every character with the original source.`);
  return p.address;
}

function hex32(input, field, what, { nonZero = false } = {}) {
  const h = text(input[field]).toLowerCase();
  if (!isHexN(h, 32)) throw new ClaimBuildError(field, `${what} must be 32 bytes of hex (0x + 64 characters)`);
  if (nonZero && h === ZERO32) throw new ClaimBuildError(field, `${what} must not be zero (the verifier rejects it)`);
  return h;
}

function secretBytes(input, min) {
  const s = input.secret;
  if (!(s instanceof Uint8Array)) throw new ClaimBuildError('secret', 'the secret must be bytes');
  if (s.length === 0 || s.length > MAX_CANARY_SECRET) {
    throw new ClaimBuildError('secret', `the secret must be 1..${MAX_CANARY_SECRET} bytes, got ${s.length}; hash a larger file first and bond that digest`);
  }
  if (s.length < min) {
    throw new ClaimBuildError('secret', `a secret of ${s.length} bytes can be brute-forced from the public hash; use at least ${min} random bytes (32 recommended)`);
  }
  return s;
}

function operator(input) {
  const v = typeof input.op === 'string' ? input.op.trim() : input.op;
  const i = OP_SYMBOLS.indexOf(v);
  const n = i !== -1 ? i : /^[0-5]$/.test(String(v)) ? Number(v) : -1;
  if (n === -1) throw new ClaimBuildError('op', 'op must be 0..5 or one of ' + OP_SYMBOLS.join(' '));
  return n;
}

function uint256(input, field, what) {
  const v = input[field];
  const s = typeof v === 'bigint' ? v.toString() : text(v);
  if (!/^(?:0|[1-9][0-9]{0,77}|0x[0-9a-fA-F]{1,64})$/.test(s) || BigInt(s) > MAX_UINT256) {
    throw new ClaimBuildError(field, `${what} must be an unsigned 256-bit integer (decimal or 0x hex, no unit or sign)`);
  }
  return BigInt(s);
}

/* ------------------------------------------------------------------ claimParams */

/** The verifier's own acceptance rule (validateClaim), as far as it is visible without a chain. Returns the decoded values. */
export function parseClaimParams(kind, claimParams) {
  const refuse = (why) => new ClaimBuildError('claimParams', `these claim parameters are not a valid ${kind} claim: ${why}`);
  if (!CLAIM_KINDS.includes(kind)) throw new ClaimBuildError('kind', 'unknown claim kind; expected one of ' + CLAIM_KINDS.join(', '));
  const hex = text(claimParams).toLowerCase();
  const shown = decodeClaim(kind, hex); // exact length, clean words, canonical encoding, op and call data bounds
  if (!shown.ok) throw refuse(shown.error);
  const v = decode(TYPES[kind], hex);
  switch (kind) {
    case 'canary':
      if (v[0] === ZERO32 || v[0] === EMPTY_HASH) throw refuse('no admissible proof can match this hash (zero, or the hash of an empty secret)');
      return { canaryHash: v[0] };
    case 'keyCompromise':
      if (v[0] === ZERO_ADDRESS) throw refuse('the key is the zero address');
      return { key: v[0], tag: v[1] };
    case 'signedRelease':
      if (v[0] === ZERO_ADDRESS || v[1] === ZERO32) throw refuse('the release key and the manifest root must not be zero');
      return { releaseKey: v[0], manifestRoot: v[1] };
    case 'onChainInvariant':
      if (v[0] === ZERO_ADDRESS || v[1] === ZERO32) throw refuse('the target and its codehash must not be zero');
      return { target: v[0], targetCodehash: v[1], callData: v[2], op: Number(v[3]), bound: v[4] };
    default:
      return { registry: v[0], vault: v[1] };
  }
}

/** Per kind: the builder warning about what only a chain can answer. Exported so that a caller who asks a chain can narrow or drop it. */
export const UNCHECKED = Object.freeze({
  onChainInvariant: 'Not checked here: that the target has exactly this codehash, and that the call returns one 32-byte word. '
    + 'If either is wrong, the claim can never be falsified.',
  registrySolvency: 'Not checked here: that the registry (and the vault, unless it is zero) has code on the chain of the bond. '
    + 'The verifier rejects the claim otherwise.',
});

const VALUES = {
  canary(input, warnings) {
    if (input.secret !== undefined && input.canaryHash !== undefined) throw new ClaimBuildError('canaryHash', 'give either the secret or its hash, not both');
    if (input.secret !== undefined) return [keccak256Hex(secretBytes(input, MIN_CANARY_SECRET))];
    const h = hex32(input, 'canaryHash', 'the canary hash', { nonZero: true });
    if (h === EMPTY_HASH) throw new ClaimBuildError('canaryHash', 'this is the hash of an empty secret (the verifier rejects it)');
    warnings.push(`Only the hash is checked here. If the secret behind it is longer than ${MAX_CANARY_SECRET} bytes, the claim can never be `
      + 'falsified; if it is guessable, anyone can take the bond.');
    return [h];
  },
  keyCompromise(input, warnings) {
    const key = address(input, 'key', 'the key address', warnings);
    warnings.push('The key must be a plain private-key account. The address of a contract or smart wallet passes the lint but can never be falsified.');
    warnings.push('Use a fresh random tag for every bond: one signature over (key, tag) falsifies every bond that uses the same pair, on every chain.');
    return [key, hex32(input, 'tag', 'the tag')];
  },
  signedRelease(input, warnings) {
    return [address(input, 'releaseKey', 'the release key address', warnings), hex32(input, 'manifestRoot', 'the manifest root', { nonZero: true })];
  },
  onChainInvariant(input, warnings) {
    const target = address(input, 'target', 'the target address', warnings);
    const codehash = hex32(input, 'targetCodehash', 'the target codehash', { nonZero: true });
    if (codehash === EMPTY_HASH) {
      throw new ClaimBuildError('targetCodehash', 'this is the codehash of an account without code: the claim could never be falsified');
    }
    const callData = text(input.callData).toLowerCase();
    const n = isHex(callData) ? (callData.length - 2) / 2 : 0;
    if (n < 4 || n > MAX_INVARIANT_CALLDATA) {
      throw new ClaimBuildError('callData', `the call data must be 4..${MAX_INVARIANT_CALLDATA} bytes of 0x hex (selector, then arguments)`);
    }
    const op = operator(input);
    const bound = uint256(input, 'bound', 'the bound');
    // OP_SYMBOLS order: < <= > >= == !=
    if ((op === 1 && bound === MAX_UINT256) || (op === 3 && bound === 0n)) {
      warnings.push('This predicate holds for every value, so the claim can never be falsified and proves nothing.');
    }
    if ((op === 0 && bound === 0n) || (op === 2 && bound === MAX_UINT256)) {
      warnings.push('This predicate holds for no value, so anyone can take the bond right away.');
    }
    warnings.push(UNCHECKED.onChainInvariant);
    return [target, codehash, callData, op, bound];
  },
  registrySolvency(input, warnings) {
    const registry = address(input, 'registry', 'the registry address', warnings);
    if (text(input.vault) === '') throw new ClaimBuildError('vault', 'the vault address is required; enter the zero address for an ETH-only claim');
    warnings.push(UNCHECKED.registrySolvency);
    return [registry, address(input, 'vault', 'the vault address', warnings, { allowZero: true })];
  },
};

/**
 * Encode claimParams for `kind`. Inputs (strings as a person types them; `secret` is bytes):
 *   canary {canaryHash} or {secret} | keyCompromise {key, tag} | signedRelease {releaseKey, manifestRoot}
 *   onChainInvariant {target, targetCodehash, callData, op, bound} | registrySolvency {registry, vault}
 * @returns {{kind: string, claimParams: string, rows: Array<[string, string]>, caveat: string, warnings: string[], signing: object|null}}
 *          `rows` is claims.js decodeClaim of the result; `signing` is the falsifying digest, for keyCompromise only
 */
export function buildClaimParams(kind, input = {}) {
  if (!CLAIM_KINDS.includes(kind)) throw new ClaimBuildError('kind', 'unknown claim kind; expected one of ' + CLAIM_KINDS.join(', '));
  const warnings = [];
  const claimParams = bytesToHex(encode(TYPES[kind], VALUES[kind](input, warnings)));
  parseClaimParams(kind, claimParams);
  return {
    kind,
    claimParams,
    rows: decodeClaim(kind, claimParams).rows,
    caveat: claimCaveat(kind),
    warnings,
    signing: kind === 'keyCompromise' ? signingRequest(kind, input) : null,
  };
}

/* ------------------------------------------------------------------ signatures */

/** KeyCompromiseFalsifier.digestOf(key, tag). */
export const keyCompromiseDigest = (key, tag) => keccak256Hex(encode(P(['bytes32', 'address', 'bytes32']), [KEY_COMPROMISE_DOMAIN, key, tag]));
/** SignedReleaseFalsifier.digestOf(nameHash, versionHash, signedHash). */
export const releaseDigest = (nameHash, versionHash, signedHash) =>
  keccak256Hex(encode(P(['bytes32', 'bytes32', 'bytes32', 'bytes32']), [RELEASE_DOMAIN, nameHash, versionHash, signedHash]));

/** Release names and versions follow the manifest rules; report a bad one as an input error of its own field. */
function releaseHash(hashOf, input, field) {
  try {
    return hashOf(input[field]);
  } catch (e) {
    if (e instanceof ManifestError) throw new ClaimBuildError(field, e.message);
    throw e;
  }
}

/**
 * The exact 32-byte digest a key signs, and how to sign it outside this page.
 *   keyCompromise {key, tag}: signing it falsifies the claim | signedRelease {name, version, signedHash}: the release attestation
 */
export function signingRequest(kind, input = {}) {
  let digest;
  let note;
  if (kind === 'keyCompromise') {
    const key = address(input, 'key', 'the key address', []);
    digest = keyCompromiseDigest(key, hex32(input, 'tag', 'the tag'));
    note = 'A signature over this digest IS the proof that falsifies the claim, on every chain. A claimant must never sign it.';
  } else if (kind === 'signedRelease') {
    const signedHash = hex32(input, 'signedHash', 'the signed artifact hash');
    digest = releaseDigest(releaseHash(nameHashOf, input, 'name'), releaseHash(versionHashOf, input, 'version'), signedHash);
    note = 'Signing this attests that this name and version has exactly this hash. '
      + 'If the bonded manifest lists another hash for it, the signature falsifies the claim.';
  } else {
    throw new ClaimBuildError('kind', 'only keyCompromise and signedRelease use a signature');
  }
  return {
    digest,
    scheme: 'raw secp256k1 signature over the 32-byte digest: no EIP-191 prefix, no EIP-712 domain; 65 bytes r || s || v, low s, v 27 or 28',
    signCommand: `cast wallet sign --no-hash ${digest} --account <keystore>`,
    note,
  };
}

const FIELD_P = 2n ** 256n - 2n ** 32n - 977n;
/** Order of the secp256k1 group, and the largest s of a canonical (low-s) signature: StrictSig.HALF_N. */
export const ORDER_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export const HALF_N = ORDER_N / 2n;
const G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n];
const mod = (a, m) => ((a % m) + m) % m;

function inverse(a, m) {
  let [r0, r1, t0, t1] = [m, mod(a, m), 0n, 1n];
  while (r1 !== 0n) {
    const q = r0 / r1;
    [r0, r1, t0, t1] = [r1, r0 - q * r1, t1, t0 - q * t1];
  }
  return mod(t0, m);
}

function power(base, exp, m) {
  let out = 1n;
  for (let b = base, e = exp; e > 0n; e >>= 1n, b = (b * b) % m) if (e & 1n) out = (out * b) % m;
  return out;
}

/** Affine point addition on secp256k1; null is the point at infinity. */
function add(p, q) {
  if (p === null) return q;
  if (q === null) return p;
  let slope;
  if (p[0] !== q[0]) slope = (q[1] - p[1]) * inverse(q[0] - p[0], FIELD_P);
  else if (p[1] === q[1]) slope = 3n * p[0] * p[0] * inverse(2n * p[1], FIELD_P);
  else return null;
  const x = mod(slope * slope - p[0] - q[0], FIELD_P);
  return [x, mod(slope * (p[0] - x) - p[1], FIELD_P)];
}

/**
 * StrictSig.recover: the signer of a canonical 65-byte signature over `digest`, or null. It handles public values only (nothing here
 * is constant-time), so never extend it to signing.
 */
export function recoverSigner(digest, signature) {
  if (!isHexN(digest, 32) || !isHexN(signature, 65)) return null;
  const sig = hexToBytes(signature);
  const [r, s, v] = [bytesToBigint(sig.subarray(0, 32)), bytesToBigint(sig.subarray(32, 64)), sig[64]];
  if ((v !== 27 && v !== 28) || r === 0n || r >= ORDER_N || s === 0n || s > HALF_N) return null;
  const square = mod(r * r * r + 7n, FIELD_P);
  let y = power(square, (FIELD_P + 1n) / 4n, FIELD_P);
  if ((y * y) % FIELD_P !== square) return null;
  if (Number(y & 1n) !== v - 27) y = FIELD_P - y;
  // Q = r^-1 * (s*R - z*G), both products in one pass (Shamir's trick)
  const point = [r, y];
  const rInv = inverse(r, ORDER_N);
  const a = mod(s * rInv, ORDER_N);
  const b = mod(-bytesToBigint(hexToBytes(digest)) * rInv, ORDER_N);
  const both = add(point, G);
  let q = null;
  for (let i = 255n; i >= 0n; i--) {
    q = add(q, q);
    const [ba, bb] = [(a >> i) & 1n, (b >> i) & 1n];
    if (ba && bb) q = add(q, both);
    else if (ba) q = add(q, point);
    else if (bb) q = add(q, G);
  }
  if (q === null) return null;
  return bytesToHex(keccak256(concatBytes(bigintToBytes(q[0], 32), bigintToBytes(q[1], 32))).subarray(12));
}

/**
 * Why a well-formed signature is not one by `signer` (lower-case address) over the raw `digest`, or null. The usual mistake is named: a
 * wallet's "sign message", and `cast wallet sign` without --no-hash, sign the digest behind the EIP-191 prefix.
 */
export function signerProblem(digest, signature, signer) {
  if (recoverSigner(digest, signature) === signer) return null;
  const prefixed = keccak256Hex(concatBytes(utf8ToBytes('\x19Ethereum Signed Message:\n32'), hexToBytes(digest)));
  if (recoverSigner(prefixed, signature) === signer) {
    return 'was made with the EIP-191 "Ethereum Signed Message" prefix; the verifier needs the raw digest signed: use cast wallet sign --no-hash';
  }
  return `was not made by ${toChecksumAddress(signer)} over the raw digest`;
}

/** A signature as the verifier accepts it, made by `signer` over `digest`; otherwise an error that says what is wrong with it. */
function checkedSignature(input, digest, signer) {
  const sig = text(input.signature).toLowerCase();
  const refuse = (why, code) => new ClaimBuildError('signature', 'signature ' + why, code);
  if (!isHexN(sig, 65)) throw refuse('must be exactly 65 bytes of hex: 0x, then r (32), s (32), v (1); the 64-byte compact form is not accepted');
  const bytes = hexToBytes(sig);
  if (bytes[64] !== 27 && bytes[64] !== 28) throw refuse('must end in v = 27 (1b) or 28 (1c)');
  if (bytesToBigint(bytes.subarray(32, 64)) > HALF_N) throw refuse('has a high s value, which the verifier rejects; sign again with a tool that gives low-s signatures');
  const why = signerProblem(digest, sig, signer);
  if (why !== null) throw refuse(`${why} (digest ${digest})`, 'EVIDENCE');
  return sig;
}

/* ------------------------------------------------------------------ proofs */

const PROOFS = {
  canary(claim, input) {
    const secret = secretBytes(input, 1);
    if (keccak256Hex(secret) === claim.canaryHash) return secret;
    let end = secret.length;
    while (end > 0 && (secret[end - 1] === 10 || secret[end - 1] === 13)) end--;
    const newline = end < secret.length && keccak256Hex(secret.subarray(0, end)) === claim.canaryHash;
    const hint = newline ? '; they do without the line break at the end, so remove it from the file' : '';
    throw new ClaimBuildError('secret', 'these bytes do not hash to the canary hash in the claim' + hint, 'EVIDENCE');
  },
  keyCompromise: (claim, input) => hexToBytes(checkedSignature(input, keyCompromiseDigest(claim.key, claim.tag), claim.key)),
  // The Merkle path proves what the manifest EXPECTS for (name, version); the signature proves the key attested something else.
  signedRelease(claim, input) {
    const { digest } = signingRequest('signedRelease', input);
    const signedHash = hex32(input, 'signedHash', 'the signed artifact hash');
    let e;
    try {
      e = inclusionPath(input.manifest, input.name, input.version);
    } catch (err) {
      if (err instanceof ManifestError) throw new ClaimBuildError('manifest', err.message, err.code === 'NOT_FOUND' ? 'EVIDENCE' : 'INPUT');
      throw err;
    }
    if (e.root !== claim.manifestRoot) {
      throw new ClaimBuildError('manifest', `this is not the bonded manifest: its root is ${e.root}, the claim has ${claim.manifestRoot}`, 'EVIDENCE');
    }
    if (signedHash === e.expectedHash) {
      throw new ClaimBuildError('signedHash', 'the signed hash is the one the manifest expects, so this release does not falsify the claim', 'EVIDENCE');
    }
    const signature = checkedSignature(input, digest, claim.releaseKey);
    return encode(RELEASE_PROOF_TYPES, [e.nameHash, e.versionHash, signedHash, e.expectedHash, signature, e.path]);
  },
  onChainInvariant: () => new Uint8Array(0),
};

const PROOF_NOTES = {
  canary: 'The proof is the secret itself.',
  keyCompromise: 'The proof is the 65-byte signature.',
  signedRelease: 'The proof holds the signed hash, the expected hash, the signature and the Merkle path to the bonded root.',
  onChainInvariant: 'The verifier ignores the proof, so it is empty. The claim is falsified only if the target returns a violating value in the '
    + 'block of the reveal, and since there is no secret, any other mature commit can take the bond first.',
};

/**
 * Build the proof bytes that falsify `input.claimParams`, or throw if the evidence does not falsify it.
 *   canary {secret: bytes} | keyCompromise {signature} | onChainInvariant {} (state-only: empty proof, NOT checked against a chain)
 *   signedRelease {manifest, name, version, signedHash, signature} (manifest: a parsed release-manifest.js object)
 * The result is secret until the reveal. @returns {{kind: string, proof: Uint8Array, proofHex: string, note: string}}
 */
export function buildProof(kind, input = {}) {
  if (kind === 'registrySolvency') throw new ClaimBuildError('kind', 'a registrySolvency proof is a witness over live registry state; it is not built here');
  const claim = parseClaimParams(kind, input.claimParams);
  const proof = PROOFS[kind](claim, input);
  return { kind, proof, proofHex: bytesToHex(proof), note: PROOF_NOTES[kind] };
}

/* ------------------------------------------------------------------ canary secret backup */

export const CANARY_BACKUP_SCHEMA = 'popper-canary-secret/v1';
export const CANARY_BACKUP_WARNING = 'KEEP SECRET - whoever learns secretHex can take the bond; never upload it or send it to an RPC';

/** JSON-serialisable backup of a canary secret. It holds the secret: only ever write it to a file the user asked for. */
export function buildCanaryBackup(secret) {
  const s = secretBytes({ secret }, MIN_CANARY_SECRET);
  return { schema: CANARY_BACKUP_SCHEMA, warning: CANARY_BACKUP_WARNING, canaryHash: keccak256Hex(s), secretHex: bytesToHex(s) };
}

/**
 * Read a backup back (untrusted text) into the secret bytes; the stored hash must match the stored secret. Members it does not know are
 * ignored, as by the readers of the commit and hunt backups: nothing but the checked secret is used, and a file that its owner annotated
 * must still open on the day it is needed.
 */
export function parseCanaryBackup(json) {
  let o = null;
  try {
    o = parseStrictJson(json);
  } catch (e) {
    if (e instanceof StrictJsonError && e.code === 'DUPLICATE') {
      throw new ClaimBuildError('secret', `not a valid ${CANARY_BACKUP_SCHEMA} backup file (duplicate JSON key)`);
    }
    /* reported below */
  }
  if (!o || typeof o !== 'object' || o.schema !== CANARY_BACKUP_SCHEMA || !isHex(o.secretHex) || o.secretHex.length > 2 + 2 * MAX_CANARY_SECRET) {
    throw new ClaimBuildError('secret', `not a ${CANARY_BACKUP_SCHEMA} backup file`);
  }
  const secret = secretBytes({ secret: hexToBytes(o.secretHex) }, 1);
  if (keccak256Hex(secret) !== o.canaryHash) throw new ClaimBuildError('secret', 'the backup is damaged: its secret does not match its own canaryHash');
  return secret;
}
