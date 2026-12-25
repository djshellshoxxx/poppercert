// build-env.mjs - the one list of environment variables through which forge takes a build setting on top of any profile.
// tools/deploy-plan.mjs and tools/deploy-plan-extensions.mjs print an `unset` line with these names before their forge
// commands, so that a value left in the operator's shell cannot change the bytecode that gets deployed.
//
// How the list was derived: each name was set on its own, with the profile pinned, and kept if `forge config --json`
// (forge 1.5.1) showed a changed build setting or output directory. tools/deploy-plan.test.mjs repeats that with the
// installed forge and fails if a name stops having an effect. It is not a proof that no other name has one.
// Left out because they changed none of the deployed bytecode tried: *_SRC, *_LIBS, *_USE_LITERAL_CONTENT. The last two
// names of OVERRIDE_NAMES act together (a restriction picks an extra profile).
// FOUNDRY_PROFILE is not here: each printed command sets it. A profile that sets a value itself (the extensions profile
// sets `out`) keeps it once the variable is unset.
// In no audit wave: needs an owner decision before real use.
// Licence: MIT.

const OVERRIDE_NAMES = ['EVM_VERSION', 'OPTIMIZER', 'OPTIMIZER_RUNS', 'OPTIMIZER_DETAILS', 'VIA_IR', 'SOLC', 'SOLC_VERSION',
  'BYTECODE_HASH', 'CBOR_METADATA', 'OUT', 'REMAPPINGS', 'REVERT_STRINGS', 'ADDITIONAL_COMPILER_PROFILES', 'COMPILATION_RESTRICTIONS'];

export const BUILD_OVERRIDE_ENV = Object.freeze([
  'FOUNDRY_CONFIG', // replaces foundry.toml altogether
  ...['FOUNDRY', 'DAPP'].flatMap((prefix) => OVERRIDE_NAMES.map((n) => `${prefix}_${n}`)),
]);

/** What the unset line does not reach. Printed with every plan. */
export const BUILD_NOTE = 'forge also reads a .env file in the project root and ~/.foundry/foundry.toml, which the unset line does ' +
  'not clear, and accepts the variable names in lower case too: make sure none of these sets a build setting';
