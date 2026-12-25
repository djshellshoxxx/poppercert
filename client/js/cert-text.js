// cert-text.js - the words that the #/certificate page and tools/popper-cert.mjs share, so that both say the same about one bond.
// They describe chain state at one block, never whether the claim is true. Pure. Licence: MIT.

const NO_STAKE = 'Nothing is at stake on the claim any more.';
const STANDING = {
  ACTIVE: 'Not falsified so far: the registry had accepted no counterexample as of this block.',
  UNBONDING: 'Not falsified so far: the registry had accepted no counterexample as of this block. The claimant has started to withdraw.',
  FALSIFIED: `Falsified: the verifier accepted a counterexample and the registry closed the bond. ${NO_STAKE}`,
  WITHDRAWN: `Withdrawn: the claimant closed the bond without an accepted counterexample. ${NO_STAKE}`,
};

/**
 * Standing of the claim, from the protocolState of a verdict. A live commit outranks the bond state: the registry's isChallenged calls
 * such a bond challenged.
 */
export function standingText(p) {
  if (!p.challengePending) return STANDING[p.state] || p.state;
  return 'Under challenge: a commit was pending at this block. The registry had accepted no counterexample so far.'
    + (p.state === 'UNBONDING' ? ' The claimant has started to withdraw.' : '');
}

/** What to add to the principal of a closed bond, else null: the registry keeps the number in storage after it has paid the stake out. */
export const principalNote = (state) => (state === 'FALSIFIED' || state === 'WITHDRAWN' ? 'staked until the bond closed; nothing is at stake any more' : null);
