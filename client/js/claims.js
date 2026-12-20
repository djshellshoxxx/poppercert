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
import { toChecksumAddress } from './address.js';

/** `op` codes of OnChainInvariantFalsifier: `v <op> bound` must HOLD, falsified when it does not. */
export const OP_SYMBOLS = Object.freeze(['<', '<=', '>', '>=', '==', '!=']);
export const MAX_INVARIANT_CALLDATA = 512;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const T = (type) => ({ type });

function bytesOf(claimParams) {
  if (!isHex(claimParams)) throw new Error('claimParams is not hex');
  return hexToBytes(claimParams, 1 << 16);
}

/**
 * Decode `claimParams` for `kind`. Never throws.
 * @returns {{ok: true, kind: string, rows: Array<[string, string]>, selector?: string} | {ok: false, kind: string, error: string}}
 */
export function decodeClaim(kind, claimParams) {
  try {
    const b = bytesOf(claimParams);
    switch (kind) {
      case 'canary': {
        if (b.length !== 32) return fail(kind, `expected exactly 32 bytes (one bytes32), got ${b.length}`);
        const [h] = decode([T('bytes32')], b);
        return ok(kind, [['Canary hash', h]]);
      }
      case 'keyCompromise': {
        if (b.length !== 64) return fail(kind, `expected exactly 64 bytes (address key, bytes32 tag), got ${b.length}`);
        const [key, tag] = decode([T('address'), T('bytes32')], b);
        return ok(kind, [['Key', toChecksumAddress(key)], ['Tag', tag]]);
      }
      case 'signedRelease': {
        if (b.length !== 64) return fail(kind, `expected exactly 64 bytes (address releaseKey, bytes32 manifestRoot), got ${b.length}`);
        const [key, root] = decode([T('address'), T('bytes32')], b);
        return ok(kind, [['Release key', toChecksumAddress(key)], ['Manifest root', root]]);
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
  if (registry.toLowerCase() === ZERO_ADDRESS) {
    return fail(kind, 'registry address must be non-zero (the verifier rejects zero registry)');
  }
  const isEthOnly = vault.toLowerCase() === ZERO_ADDRESS;
  const regCheck = toChecksumAddress(registry);
  const vaultCheck = toChecksumAddress(vault);
  const r = ok(kind, [
    ['Registry', regCheck],
    ['Vault', isEthOnly ? `${vaultCheck} (ETH-only solvency; share insolvency disabled)` : vaultCheck],
    ['Mode', isEthOnly
      ? 'ETH-only solvency (live commits + ethCredits <= registry.balance)'
      : 'Share + ETH solvency (bond shares + shareCredits <= vault.balanceOf(registry), plus ETH ledger)'],
  ]);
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
  if (cd.length < 4 || cd.length > MAX_INVARIANT_CALLDATA) return fail(kind, `call data must be 4..${MAX_INVARIANT_CALLDATA} bytes, got ${cd.length}`);
  if (op > 5n) return fail(kind, 'op must be 0..5');
  const sel = callData.slice(0, 10);
  const sym = OP_SYMBOLS[Number(op)];
  const r = ok(kind, [
    ['Target', toChecksumAddress(target)],
    ['Target codehash', codehash],
    ['Selector', sel],
    ['Call data', callData],
    ['Op', `${sym}  (${op})`],
    ['Bound', bound.toString()],
    ['Predicate', `returned word ${sym} ${bound} must hold; the bond is falsified when it does not`],
  ]);
  r.target = toChecksumAddress(target);
  r.targetCodehash = codehash;
  r.selector = sel;
  return r;
}

const ok = (kind, rows) => ({ ok: true, kind, rows });
const fail = (kind, error) => ({ ok: false, kind, error });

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
      return 'Design §11b dogfood solvency verifier (non-authoritative extension, Wave 2 audit pending). Inside VERIFIER_GAS (300,000), a cold witness fits up to ~8 compact bonds, 1 max-2048B bond, or 64 credit holders in one reveal, so shortfalls smaller than an omitted tail on a crowded vault cannot be proved in a single reveal. During COMMIT_MATURITY (10 min), a defender can pad balance by creating a new liability outside the committed witness. For ETH insolvency on the same registry, the shortfall must exceed this bond\'s commitDepositWei. Share insolvency assumes the pinned vault does not rebase down or confiscate registry shares.';
    default:
      return '';
  }
}
