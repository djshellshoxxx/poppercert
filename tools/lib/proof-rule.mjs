// proof-rule.mjs - the one rule popper-cli and popper-pools apply to a proof before a deposit is committed against it or a reveal is handed
// over: a proof that cannot falsify the claim of the bond is refused, because its reveal reverts and has published it all the same.
// Pure: no part of the proof goes anywhere but into the answer of this module, which never quotes it (design D23). Licence: MIT.

import { rawProofMistakes, checkProofLocally } from '../../client/js/proof-check.js';
import { keccak256Hex } from '../../client/js/keccak.js';
import { claimKindForCodehash } from '../../client/js/tiers.js';
import { shellQuote } from '../../client/js/claimant.js';

export const badProof = (why) => ({ code: 'BAD_PROOF', message: `the proof fails the local check, its reveal would revert and publish it (${why})` });

/** checkProofLocally against the claim and the pinned verifier code of `bond`. */
export const checkProof = (tiers, bond, proof) => checkProofLocally({ kind: claimKindForCodehash(tiers, bond.verifierCodehash), claimParams: bond.claimParams, proof });

/** The line of the output that says what the check found. */
export const proofCheckLine = (check) => `local proof check: ${check.status.toUpperCase()}: ${check.reason}`;

/**
 * Judge a proof that is about to be committed.
 * @param {{tiers: object|null, bond: object|null, proof: Uint8Array, proofFormat: string, proofFile: string}} p `bond` is null when nothing was
 *        read from the chain; `tiers` is then not used. `proofFile` is named in the command that repairs a backup file given as the proof
 * @returns {{check: {status: string, reason: string}|null, mistakes: string[], problems: Array<{code: string, message: string}>, warnings: string[]}}
 *          `problems` are for enforce(); `mistakes` says what looks wrong with a raw proof file, whatever the check says
 */
export function judgeProof({ tiers, bond, proof, proofFormat, proofFile }) {
  const found = proofFormat === 'raw' ? rawProofMistakes(proof, { proofFile: shellQuote(proofFile), claimParams: bond?.claimParams }) : [];
  const mistakes = found.map((m) => `${m.problem}: ${m.fix}`);
  const check = bond ? checkProof(tiers, bond, proof) : null;
  const judged = { check, mistakes, problems: [], warnings: [] };
  if (check?.status === 'ok') return judged;
  const hints = found.map((m, i) => mistakes[i] + (bond && m.fixedProof && checkProof(tiers, bond, m.fixedProof).status === 'ok' ? ' (the corrected bytes pass)' : ''));
  if (check?.status === 'bad') judged.problems.push(badProof([check.reason, ...hints].join('; ')));
  else if (keccak256Hex(proof) !== bond?.claimParams.toLowerCase()) { // a verifier that is not known can still be bonded to the hash of these exact bytes
    // Not judged: a backup file in place of the secret is refused, the other mistakes may be meant and only warn.
    found.forEach((m, i) => (m.code === 'CANARY_BACKUP' ? judged.problems.push({ code: 'BAD_PROOF', message: hints[i] }) : judged.warnings.push(hints[i])));
  }
  return judged;
}
