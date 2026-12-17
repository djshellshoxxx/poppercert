import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeBond, encodeCall, decodeBool, decodeUint, decodeSlashable, encodeUint } from '../js/abi.js';
import { selector } from '../js/keccak.js';
import { tierForVerifier, tierForVault } from '../js/tiers.js';
import { formatUnits, parseHash } from '../js/format.js';
import { capitalDays, daysUnbroken } from '../js/registry.js';

const fixture = readFileSync(new URL('./fixtures/bond.hex', import.meta.url), 'utf8').trim();

test('decodeBond matches a cast-encoded Bond tuple', () => {
  const b = decodeBond(fixture);
  assert.equal(b.claimant, '0x1111111111111111111111111111111111111111');
  assert.equal(b.stateName, 'UNBONDING');
  assert.equal(b.createdAt, 1000);
  assert.equal(b.unbondReadyAt, 2000);
  assert.equal(b.unbondingPeriod, 1209600);
  assert.equal(b.holdUntil, 3000);
  assert.equal(b.challengeDeadline, 4000);
  assert.equal(b.scdCheckpoint, 5000);
  assert.equal(b.closedAt, 0);
  assert.equal(b.trancheBps, 500);
  assert.equal(b.vault, '0x2222222222222222222222222222222222222222');
  assert.equal(b.verifier, '0x3333333333333333333333333333333333333333');
  assert.equal(b.commitDepositWei, 10000000000000000n);
  assert.equal(b.verifierCodehash, '0x' + 'aa'.repeat(32));
  assert.equal(b.specHash, '0x' + 'bb'.repeat(32));
  assert.equal(b.shares, 777n);
  assert.equal(b.principalAssets, 888n);
  assert.equal(b.baselineAssets, 999n);
  assert.equal(b.scdAccum, 123456n);
  assert.equal(b.claimParams, '0xdeadbeef01');
});

test('decodeBond rejects malformed data', () => {
  assert.throws(() => decodeBond('0x'));
  assert.throws(() => decodeBond('0x' + '00'.repeat(32) + '00'.repeat(32))); // bad struct offset
  const words = fixture.slice(2).match(/.{64}/g);
  words[2] = encodeUint(9); // state word (after the struct offset and claimant)
  assert.throws(() => decodeBond('0x' + words.join('')), /unknown state/);
  assert.throws(() => decodeBond(fixture.slice(0, fixture.length - 64)), /out of bounds/); // truncated bytes tail
});

test('encodeCall and scalar decoders', () => {
  assert.equal(encodeCall(selector('getBond(uint256)'), ['uint256'], [5]), selector('getBond(uint256)') + encodeUint(5));
  assert.throws(() => encodeCall('0x12345678', ['uint256'], [-1]));
  assert.throws(() => encodeCall('0x12345678', ['address'], ['0x12']));
  assert.equal(decodeUint('0x' + encodeUint(42)), 42n);
  assert.equal(decodeBool('0x' + encodeUint(1)), true);
  assert.throws(() => decodeBool('0x' + encodeUint(2)));
  assert.deepEqual(decodeSlashable('0x' + encodeUint(1) + encodeUint(55)), { ok: true, assets: 55n });
});

test('verifier and vault tiers', () => {
  const tiers = { verifiers: [{ name: 'Canary', codehash: '0x' + 'AA'.repeat(32), note: 'n' }], vaults: [] };
  assert.equal(tierForVerifier(tiers, '0x' + 'aa'.repeat(32)).tier, 1);
  const unk = tierForVerifier(tiers, '0x' + 'cc'.repeat(32));
  assert.equal(unk.tier, 0);
  assert.match(unk.note, /MAY BE UNFALSIFIABLE/);
  assert.equal(tierForVault(tiers, '0x' + '11'.repeat(20)).tier, 0);
});

test('formatting and metrics', () => {
  assert.equal(formatUnits(1234567890n, 6), '1,234.56');
  assert.equal(formatUnits(5n, 6), '0');
  assert.equal(formatUnits(1_000_000n, 6), '1');
  assert.deepEqual(parseHash('#/bond/12'), { bond: 12 });
  assert.deepEqual(parseHash('#/bond/12; alert(1)'), {});
  assert.equal(capitalDays(180n * 86400n * 1_000_000n * 1_000_000n, 6), 180_000_000n); // $1M x 180 days
  const base = { createdAt: 0, scdCheckpoint: 5 * 86400 };
  assert.equal(daysUnbroken({ ...base, state: 1 }, 10 * 86400), 10);
  assert.equal(daysUnbroken({ ...base, state: 2 }, 10 * 86400), 5);
  assert.equal(daysUnbroken({ ...base, state: 3 }, 10 * 86400), 0);
});
