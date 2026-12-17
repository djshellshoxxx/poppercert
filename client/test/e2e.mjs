// Manual end-to-end check against a live RPC (anvil after script/DemoLocal.s.sol):
//   RPC=http://127.0.0.1:8545 REGISTRY=0x... node client/test/e2e.mjs
import { readFileSync } from 'node:fs';
import { bondCount, loadBond, liveCodehash, capitalDays } from '../js/registry.js';
import { tierForVerifier } from '../js/tiers.js';

const { RPC, REGISTRY } = process.env;
if (!RPC || !REGISTRY) throw new Error('set RPC and REGISTRY');
const tiers = JSON.parse(readFileSync(new URL('../data/tiers.json', import.meta.url), 'utf8'));
const n = await bondCount(RPC, REGISTRY);
if (n < 1) throw new Error('no bonds');
const b = await loadBond(RPC, REGISTRY, n);
const live = await liveCodehash(RPC, b.verifier);
const tier = tierForVerifier(tiers, b.verifierCodehash);
console.log({ n, state: b.stateName, principal: b.principalAssets, slashable: b.slashable, live, recorded: b.verifierCodehash, tier: tier.name });
const fail = (m) => { console.error('FAIL', m); process.exit(1); };
if (b.stateName !== 'ACTIVE') fail('state');
if (b.principalAssets !== 1_000_000_000_000n) fail('principal');
if (live !== b.verifierCodehash) fail('live codehash != recorded');
if (tier.tier !== 1) fail('canonical verifier not recognised by tiers.json');
if (!b.slashable.ok || b.slashable.assets < 999_000_000_000n) fail('slashable');
if (capitalDays(b.survivalCapitalSeconds, 6) < 0n) fail('scd');
console.log('E2E OK');
