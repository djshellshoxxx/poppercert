// claims.js - decode a bond's claimParams for display, for the four Phase-1 verifiers (design section 9) and the
// non-authoritative §11b dogfood extension verifier (RegistrySolvencyFalsifier). This is a
// DISPLAY aid so a person can see what is actually claimed; it proves nothing. The verifier itself is the authority:
// the client also asks it `validateClaim(claimParams)` (registry.js) and shows both. Which decoder to use is the hardcoded
// kind of the four Phase-1 codehashes (phase1.js), else the `claimKind` of the matching tiers.json entry (tiers.js
// claimKindForCodehash); tiers.json is non-authoritative, so every view shows the on-chain verifier address and codehash
// next to it. All output is plain strings that reach the page through text nodes only.
// Licence: MIT.

import { decode, encode } from './abi.js';
import { isHex, hexToBytes, bytesToHex } from './bytes.js';
import { toChecksumAddress, ZERO_ADDRESS } from './address.js';
import { keccak256Hex } from './keccak.js';

/** `op` codes of OnChainInvariantFalsifier: `v <op> bound` must HOLD, falsified when it does not. */
export const OP_SYMBOLS = Object.freeze(['<', '<=', '>', '>=', '==', '!=']);
export const MAX_INVARIANT_CALLDATA = 512;
const ZERO_WORD = '0x' + '00'.repeat(32);
/** keccak256 of the empty string: no admissible canary proof (1..1024 bytes) can match it, so the verifier refuses it. */
const EMPTY_HASH = keccak256Hex(new Uint8Array(0));

const T = (type) => ({ type });

function bytesOf(claimParams) {
  if (!isHex(claimParams)) throw new Error('claimParams is not hex');
  return hexToBytes(claimParams, 1 << 16);
}

/**
 * Decode `claimParams` for `kind`. Never throws. `ok` means: decodes, and the verifier's validateClaim has no reason to refuse it that is
 * visible in the bytes (what depends on chain state, such as code at an address, is not checked here). A claim that decodes but is refused
 * is `ok: false` with BOTH the reason and the rows, so a view can show what the claim says next to why nobody can ever falsify it.
 * @returns {{ok: true, kind: string, rows: Array<[string, string]>, selector?: string} | {ok: false, kind: string, error: string, rows?: Array<[string, string]>}}
 */
export function decodeClaim(kind, claimParams) {
  try {
    const b = bytesOf(claimParams);
    switch (kind) {
      case 'canary': {
        if (b.length !== 32) return fail(kind, `expected exactly 32 bytes (one bytes32), got ${b.length}`);
        const [h] = decode([T('bytes32')], b);
        return judge(kind, [['Canary hash', h]], h === ZERO_WORD ? 'the canary hash is zero' : h === EMPTY_HASH ? 'the canary hash is the hash of an empty preimage' : null);
      }
      case 'keyCompromise': {
        if (b.length !== 64) return fail(kind, `expected exactly 64 bytes (address key, bytes32 tag), got ${b.length}`);
        const [key, tag] = decode([T('address'), T('bytes32')], b);
        return judge(kind, [['Key', toChecksumAddress(key)], ['Tag', tag]], key === ZERO_ADDRESS ? 'the key is the zero address' : null);
      }
      case 'signedRelease': {
        if (b.length !== 64) return fail(kind, `expected exactly 64 bytes (address releaseKey, bytes32 manifestRoot), got ${b.length}`);
        const [key, root] = decode([T('address'), T('bytes32')], b);
        return judge(kind, [['Release key', toChecksumAddress(key)], ['Manifest root', root]],
          key === ZERO_ADDRESS ? 'the release key is the zero address' : root === ZERO_WORD ? 'the manifest root is zero' : null);
      }
      case 'onChainInvariant':
        return decodeInvariant(b);
      case 'registrySolvency':
        return decodeRegistrySolvency(b);
      default:
        return fail(String(kind), 'no decoder for this verifier kind');
    }
  } catch (e) {
    return fail(String(kind), 'could not decode (' + (e && e.code ? e.code : 'malformed') + ')');
  }
}

function decodeRegistrySolvency(b) {
  const kind = 'registrySolvency';
  if (b.length !== 64) return fail(kind, `expected exactly 64 bytes (address registry, address vault), got ${b.length}`);
  const [registry, vault] = decode([T('address'), T('address')], b);
  const isEthOnly = vault === ZERO_ADDRESS;
  const regCheck = toChecksumAddress(registry);
  const vaultCheck = toChecksumAddress(vault);
  const r = judge(kind, [
    ['Registry', regCheck],
    ['Vault', isEthOnly ? `${vaultCheck} (ETH-only solvency; share insolvency disabled)` : vaultCheck],
    ['Mode', isEthOnly
      ? 'ETH-only solvency (live commits + ethCredits <= registry.balance)'
      : 'Share + ETH solvency (bond shares + shareCredits <= vault.balanceOf(registry), plus ETH ledger)'],
  ], registry === ZERO_ADDRESS ? 'the registry is the zero address (it must be non-zero)' : null);
  r.registry = regCheck;
  r.vault = vaultCheck;
  r.ethOnly = isEthOnly;
  return r;
}

function decodeInvariant(b) {
  const kind = 'onChainInvariant';
  if (b.length < 160) return fail(kind, `expected at least 160 bytes, got ${b.length}`);
  const types = [T('address'), T('bytes32'), T('bytes'), T('uint8'), T('uint256')];
  const [target, codehash, callData, op, bound] = decode(types, b);
  // Canonical encoding only, exactly as the contract requires: one byte string per claim.
  const again = bytesToHex(encode(types, [target, codehash, callData, op, bound]));
  if (again !== bytesToHex(b)) return fail(kind, 'not canonical ABI encoding (the verifier would reject this claim)');
  const cd = hexToBytes(callData);
  const sel = callData.slice(0, 10);
  const sym = OP_SYMBOLS[Number(op)];
  const refused = target === ZERO_ADDRESS ? 'the target is the zero address'
    : codehash === ZERO_WORD ? 'the target codehash is zero'
      : cd.length < 4 || cd.length > MAX_INVARIANT_CALLDATA ? `call data must be 4..${MAX_INVARIANT_CALLDATA} bytes, got ${cd.length}`
        : sym === undefined ? 'op must be 0..5' : null;
  const r = judge(kind, [
    ['Target', toChecksumAddress(target)],
    ['Target codehash', codehash],
    ['Selector', sel],
    ['Call data', callData],
    ['Op', sym === undefined ? `${op} (not an operator)` : `${sym}  (${op})`],
    ['Bound', bound.toString()],
    ...(refused ? [] : [['Predicate', `returned word ${sym} ${bound} must hold; the bond is falsified when it does not`]]),
  ], refused);
  r.target = toChecksumAddress(target);
  r.targetCodehash = codehash;
  r.selector = sel;
  return r;
}

const fail = (kind, error) => ({ ok: false, kind, error });
/** Decoded rows, plus the verifier's reason to refuse the claim when it has one. */
const judge = (kind, rows, refused) => (refused ? { ok: false, kind, error: refused + ': the verifier refuses this claim, so no proof can falsify it', rows } : { ok: true, kind, rows });

/**
 * SOLV-4: the solvency verifier accepts any contract as its registry. A claim about another registry than the one this page reads says
 * nothing about the bonds here, and one about a contract that is no registry can never be falsified. Returns the warning, or null.
 */
export function foreignRegistryWarning(decoded, registry) {
  if (!decoded || !decoded.registry || typeof registry !== 'string' || decoded.registry.toLowerCase() === registry.toLowerCase()) return null;
  return `This claim names registry ${decoded.registry}, not the registry this page reads (${toChecksumAddress(registry)}). It says nothing about the solvency of `
    + 'the registry that holds this bond, and if that address is not a PopperRegistry the claim can never be falsified.';
}

/**
 * Human note per kind, shown with the decoded claim. These are the claim-design caveats a bond reader needs: what the
 * verifier can and can not prove, which claims are insider-provable, and how to word a claim so it can be falsified.
 */
export function claimCaveat(kind) {
  switch (kind) {
    case 'canary':
      return 'Anyone who learns the secret can take the bond, including the claimant through a burner address (cost: protocol fee and burned tranche). The secret must be high-entropy or the bond is brute-forceable. The preimage must be 1..1024 bytes; a longer secret can never be proven (hash a large file first and bond a hash-of-secret within 1024 bytes). The commit digest keeps a thief without the secret from pre-committing.';
    case 'keyCompromise':
      return 'The key holder can falsify this claim (including the claimant, through a burner address). The signature is chain-independent: one signature falsifies the claim on every chain.';
    case 'signedRelease':
      return 'Whoever holds the release key can sign a deviating release and take the bond (including the claimant, through a burner address). The manifest holds one leaf per (nameHash, versionHash): use a distinct nameHash per artifact and platform, because if two leaves share a pair the key\'s own legitimate signature over one of them falsifies the other. Publish the manifest at the bond\'s uri (set in its creation event), because a hunter needs its sibling hashes to build a Merkle path.';
    case 'onChainInvariant':
      return 'A current-block spot predicate: it says nothing about history and can be flipped for one block by anyone who can move the target value (flash loan, donation). Treat the bond as contestable. "Anyone who can move the target value" includes the claimant if it controls the target (owner-set gauge, upgradeable proxy, multisig oracle): then it is insider-provable in practice (~10 min self-slash).';
    case 'registrySolvency':
      return 'Design §11b dogfood solvency verifier (non-authoritative extension, Wave 2 audit pending). Inside VERIFIER_GAS (300,000), a cold witness fits up to ~8 compact bonds, 1 max-2048B bond, or 64 credit holders in one reveal, so shortfalls smaller than an omitted tail on a crowded vault cannot be proved in a single reveal. During COMMIT_MATURITY (10 min), a defender can pad balance by creating a new liability outside the committed witness. For ETH insolvency on the same registry, the shortfall must exceed this bond\'s commitDepositWei. Share insolvency assumes the pinned vault does not rebase down or confiscate registry shares. The witness is public chain state, so there is no secret to protect it: anyone with a matured commit can race the hunter with the same witness. The verifier accepts any contract as the registry, so compare the registry above with the one that holds this bond.';
    default:
      return '';
  }
}
