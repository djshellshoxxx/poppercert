// carry.test.js - "Refresh from chain" keeps what the user typed (views.js inputCarry) under a fake DOM: same registry, chain and
// route only, never a computed result, and the claim builder (with its generated secret) comes along. Licence: MIT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inputCarry, renderHunt, renderClaimant } from '../js/views.js';
import { el, setChildren } from '../js/dom.js';
import { withFakeDom, textOf, findAll, fire } from './helpers/fake-dom.js';

const REGISTRY = '0x5fbdb2315678afecb367f032d93f642f64180aa3';
const SALT = '0x' + 'ab'.repeat(32);
const ctx = () => ({ reader: {}, settings: { chainId: 31337n, registry: REGISTRY }, info: { commitMaturity: 600n, revealWindow: 86400n } });
const byId = (root, id) => findAll(root, (n) => n.attrs.id === id)[0];

/** A hunt page as the controller shows it, with the fields filled the way a user would. */
function typedHunt(carry, scope = 'a', route = '#/hunt') {
  carry.open(scope, route);
  const page = renderHunt(ctx());
  carry.shown(scope, route, page);
  byId(page, 'h-hunter').value = 'me';
  byId(page, 'h-proof').value = 'the black swan';
  byId(page, 'h-fmt').value = 'hex';
  byId(page, 'h-salt').value = SALT;
  byId(page, 'hc-hash').value = '0x12';
  return page;
}
/** What the controller does on a refresh that leads to (scope, route). */
function redraw(carry, scope = 'a', route = '#/hunt', render = () => renderHunt(ctx())) {
  carry.hold(scope);
  const builder = carry.open(scope, route);
  const page = render(builder);
  carry.shown(scope, route, page, builder);
  return page;
}
const typed = (page) => ['h-hunter', 'h-proof', 'h-fmt', 'h-salt', 'hc-hash'].map((id) => byId(page, id).value);

test('a refresh of the same route keeps the typed fields and shows no earlier result', async () => {
  await withFakeDom(async () => {
    const carry = inputCarry();
    const old = typedHunt(carry);
    const form = findAll(old, (n) => n.attrs.class === 'hunt-form')[0];
    await fire(form, 'submit');
    assert.notEqual(textOf(byId(old, 'h-out')), '', 'the old page shows a result');
    const fresh = redraw(carry);
    assert.deepEqual(typed(fresh), ['me', 'the black swan', 'hex', SALT, '0x12']);
    assert.equal(textOf(byId(fresh, 'h-out')), '', 'CJ-6: no computed output survives');
    // and again, from the page that was restored
    assert.deepEqual(typed(redraw(carry)), ['me', 'the black swan', 'hex', SALT, '0x12']);
  });
});

test('a refresh that fails (no page, or a page without the form) does not lose the typed fields', async () => {
  await withFakeDom(async () => {
    const carry = inputCarry();
    typedHunt(carry);
    carry.hold('a'); // connect failed: nothing was shown
    redraw(carry, 'a', '#/hunt', () => document.createElement('div')); // "Load failed"
    assert.equal(byId(redraw(carry), 'h-salt').value, SALT);
  });
});

test('nothing is carried to another registry or chain, another route, or after a navigation', async () => {
  await withFakeDom(async () => {
    for (const step of [
      (c) => redraw(c, 'b'),
      (c) => redraw(c, 'a', '#/bond/3'),
      (c) => { c.clear(); return redraw(c); },
      (c) => { c.hold('b'); return redraw(c); }, // over to another registry and back: gone for good
    ]) {
      const carry = inputCarry();
      typedHunt(carry);
      assert.equal(byId(step(carry), 'h-salt').value, '');
    }
  });
});

test('an untouched default follows the new page, a typed value and the claim builder stay', async () => {
  await withFakeDom(async () => {
    const carry = inputCarry();
    const render = (min) => (builder) => renderClaimant({ ...ctx(), info: { minCommitDeposit: min }, claimBuilder: builder });
    const old = redraw(carry, 'a', '#/claimant', render(5n));
    byId(old, 'c-vault').value = '0xvault';
    const builderNode = byId(old, 'cb-kind');
    const fresh = redraw(carry, 'a', '#/claimant', render(7n));
    assert.equal(byId(fresh, 'c-vault').value, '0xvault');
    assert.equal(byId(fresh, 'c-deposit').value, '7', 'the default was never typed, so it is not carried');
    assert.equal(byId(fresh, 'cb-kind'), builderNode, 'the same claim builder: a generated secret is not discarded');
    carry.clear();
    assert.notEqual(byId(redraw(carry, 'a', '#/claimant', render(7n)), 'cb-kind'), builderNode);
  });
});

test('a field that the page rebuilds when a restored select changes is filled too', async () => {
  await withFakeDom(async () => {
    const render = () => {
      const box = el('div', {});
      const kind = el('select', { id: 'x-kind', value: 'a' });
      const draw = () => setChildren(box, el('input', { id: 'x-only-' + kind.value, type: 'text' }), el('input', { id: 'x-both', type: 'text' }));
      kind.addEventListener('change', draw);
      draw();
      return el('div', {}, kind, box);
    };
    const carry = inputCarry();
    const old = redraw(carry, 'a', '#/x', render);
    byId(old, 'x-kind').value = 'b';
    fire(byId(old, 'x-kind'), 'change');
    byId(old, 'x-only-b').value = 'typed';
    byId(old, 'x-both').value = 'typed too';
    const fresh = redraw(carry, 'a', '#/x', render);
    assert.deepEqual(['x-kind', 'x-only-b', 'x-both'].map((id) => byId(fresh, id).value), ['b', 'typed', 'typed too']);
  });
});

test('after a refresh the claim builder that came along talks to the new page: its commands are withdrawn there', async () => {
  await withFakeDom(async () => {
    const carry = inputCarry();
    const render = (builder) => renderClaimant({ ...ctx(), claimBuilder: builder });
    const button = (page, label) => findAll(page, (n) => n.tag === 'button' && n.text === label)[0];
    const submit = (page, id) => fire(findAll(page, (n) => n.tag === 'form' && findAll(n, (x) => x === byId(page, id)).length > 0)[0], 'submit');
    redraw(carry, 'a', '#/claimant', render);
    const page = redraw(carry, 'a', '#/claimant', render);
    fire(button(page, 'Generate a secret locally'), 'click');
    submit(page, 'cb-kind');
    const claim = byId(page, 'c-claim').value;
    const address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
    for (const [k, v] of Object.entries({ vault: address, verifier: address, spec: SALT, deposit: '10000000000000000', assets: '1000' })) byId(page, 'c-' + k).value = v;
    submit(page, 'c-claim');
    assert.ok(textOf(byId(page, 'c-out')).includes(claim.slice(2)));
    fire(button(page, 'Generate a secret locally'), 'click');
    assert.ok(!textOf(byId(page, 'c-out')).includes(claim.slice(2)));
    assert.match(textOf(byId(page, 'c-out')), /discarded without a backup/);
  });
});
