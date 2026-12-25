// invariant-check.mjs - the one state-only predicate check for onChainInvariant bonds. READ-ONLY: eth_getCode and eth_call
// at the block the reader is pinned to. It never holds a key, signs or sends, and the proof it passes to isFalsified is
// always EMPTY (that verifier ignores it), so nothing secret leaves. No other claim kind is ever asked (design D23).
// A true from isFalsified is decisive: `violated`, also when validateClaim was not read. A false is not: a verifier may answer
// false both for "the predicate holds" and for "I cannot evaluate this claim". So `holds` also needs a validateClaim that at
// least one endpoint answered with true and none answered with false, a revert or data that cannot be read. Nothing is asked
// when the verifier code is not the bonded code, validateClaim is false on every endpoint that answered, or the target no
// longer has the pinned codehash. Everything else is `not_checked` with a fixed reason. One false still cannot be told apart:
// a target call that reverts or does not return one word is "not falsified" too, so the reason given with `holds` names both.
// The answer describes one block: it says nothing about whether the claim is sound or whether a reveal will get through,
// because the predicate can change and another mature commit can race.
// Licence: MIT.

import { RpcError } from '../../client/js/rpc.js';
import { hashCode } from '../../client/js/registry.js';
import { SourceDisagreement } from '../../client/js/sources.js';
import { encodeCall, decodeOutputs } from '../../client/js/abi.js';
import { VERIFIER_ABI } from '../../client/js/registry-abi.js';
import { decodeClaim } from '../../client/js/claims.js';
import { claimKindForCodehash, EMPTY_TIERS } from '../../client/js/tiers.js';
import { STATE } from '../../client/js/metrics.js';

const FN_IS_FALSIFIED = Object.freeze({
  type: 'function',
  name: 'isFalsified',
  stateMutability: 'view',
  inputs: [{ name: 'claimParams', type: 'bytes' }, { name: 'proof', type: 'bytes' }],
  outputs: [{ name: '', type: 'bool' }],
});
const FN_VALIDATE = VERIFIER_ABI.find((f) => f.name === 'validateClaim');

const answer = (state, reason) => Object.freeze({ state, reason });
const notChecked = (reason) => answer('not_checked', reason);
const CLAIM_REJECTED = 'validateClaim rejects this claim, so the verifier cannot evaluate it';

/** One endpoint's answer to a boolean view: true | false | 'revert' | 'junk' | 'transient'. */
async function askBool(reader, to, fn, args) {
  let raw;
  try {
    raw = await reader.rpc.ethCall(to, encodeCall(fn, args), reader.tag);
  } catch (e) {
    // Transport and node errors say nothing about the chain; a revert is that endpoint's answer.
    return e instanceof RpcError && e.kind !== 'revert' ? 'transient' : 'revert';
  }
  try {
    return decodeOutputs(fn, raw)[0];
  } catch (_) {
    return 'junk';
  }
}

/**
 * Why the answers to validateClaim do not support reading isFalsified false as "the predicate holds"; null when they do.
 * A revert is the verifier rejecting the claim, the same as false. An endpoint that did not answer is left out.
 */
function claimProblem(answers) {
  const given = answers.filter((v) => v !== 'transient').map((v) => (v === 'revert' ? false : v));
  if (given.length === 0) return 'validateClaim was not answered, so whether the verifier can evaluate this claim is not known';
  if (given.includes('junk')) return 'validateClaim returned data that could not be read, so whether the verifier can evaluate this claim is not known';
  if (given.some((v) => v !== given[0])) return 'the RPC endpoints returned different answers to validateClaim: one of them is wrong or lying';
  return given[0] === true ? null : CLAIM_REJECTED;
}

/** Code hash at `address` on every endpoint: a hash, null when any endpoint could not serve it, or a disagreement. */
async function agreedCodeHash(readers, address, what) {
  const got = await Promise.all(readers.map(async (r) => {
    try {
      const raw = await r.rpc.getCode(address.toLowerCase(), r.tag);
      const code = hashCode(raw);
      return code.size === 0 ? 'no code' : code.hash;
    } catch (_) {
      return null;
    }
  }));
  if (got.includes(null)) return null;
  if (got.some((h) => h !== got[0])) throw new SourceDisagreement(`the RPC endpoints returned different ${what} code: one of them is wrong or lying`);
  return got[0];
}

/**
 * Is the invariant of this onChainInvariant bond violated at the reader's pinned block?
 * @param {object} reader a connected Sources (every active endpoint is asked) or a RegistryReader
 * @param {string} registry the registry the bond was read from; it must be the one the reader reads
 * @param {object} bond the decoded getBond struct
 * @param {{tiers?: object}} [opts] the trust list that names verifier codehashes; without it only the built-in ones count
 * @returns {Promise<{state: 'violated'|'holds'|'not_checked', reason: string}>}
 * @throws {SourceDisagreement} when two endpoints serve different code or differ on isFalsified, or the session already found a
 *   difference. Endpoints that differ on validateClaim only are not an error here: that alone is never `holds`.
 */
export async function checkInvariant(reader, registry, bond, { tiers = EMPTY_TIERS } = {}) {
  if (reader?.agreement?.level === 'red') throw new SourceDisagreement(reader.agreement.text);
  const readers = Array.isArray(reader?.active) ? reader.active : [reader];
  if (readers.some((r) => String(r.registry).toLowerCase() !== String(registry).toLowerCase())) return notChecked('the reader is not reading this registry');
  if (!bond || (bond.state !== STATE.ACTIVE && bond.state !== STATE.UNBONDING)) return notChecked('the bond is not open');
  const pinned = String(bond.verifierCodehash).toLowerCase();
  if (claimKindForCodehash(tiers, pinned) !== 'onChainInvariant') return notChecked('the verifier is not a listed onChainInvariant verifier');

  const verifier = await agreedCodeHash(readers, bond.verifier, 'verifier');
  if (verifier === null) return notChecked('the verifier code could not be read');
  if (verifier !== pinned) return notChecked('the verifier code is not the code pinned when the bond was created');

  const valid = await Promise.all(readers.map((r) => askBool(r, bond.verifier, FN_VALIDATE, [bond.claimParams])));
  const problem = claimProblem(valid);
  if (problem === CLAIM_REJECTED) return notChecked(problem);

  const decoded = decodeClaim('onChainInvariant', bond.claimParams);
  if (!decoded.ok || !decoded.target) return notChecked('the claim could not be decoded, so its target cannot be compared');
  const target = await agreedCodeHash(readers, decoded.target, 'target');
  if (target === null) return notChecked('the target code could not be read');
  if (target !== decoded.targetCodehash.toLowerCase()) return notChecked('the target no longer has the pinned codehash');

  const answers = await Promise.all(readers.map((r) => askBool(r, bond.verifier, FN_IS_FALSIFIED, [bond.claimParams, '0x'])));
  if (answers.includes('transient')) return notChecked('an RPC endpoint could not answer isFalsified');
  if (answers.some((a) => a !== answers[0])) throw new SourceDisagreement('the RPC endpoints returned different answers to isFalsified: one of them is wrong or lying');
  if (answers[0] === true) return answer('violated', 'isFalsified answered true at the pinned block');
  if (answers[0] === false && problem !== null) return notChecked(problem);
  if (answers[0] === false) return answer('holds', 'isFalsified answered false at the pinned block: the predicate holds, or the call to the target failed or did not return one word');
  return notChecked(answers[0] === 'revert' ? 'isFalsified reverted' : 'isFalsified returned data that could not be read');
}
