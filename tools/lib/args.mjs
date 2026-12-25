// args.mjs - what a tool says about an argument it does not know: it may be a pasted secret, so its text is never repeated. Pure. Licence: MIT.

export const UNEXPECTED_ARGUMENT = 'unexpected argument (secrets are never accepted on the command line)';

/**
 * The end of an error about an unknown argument: ": --name (position 3)" for a flag with a short lower-case name (the part before "="), else
 * " at position 3". The rule of watch-bonds: no flag of the tools is longer than 20 characters, and a key or a hash is.
 * @param {number} position 1 for the first argument after the script
 */
export function unknownToken(token, position) {
  const name = /^--([a-z][a-z-]{0,19})(?:=|$)/.exec(String(token));
  return name ? `: --${name[1]} (position ${position})` : ` at position ${position}`;
}
