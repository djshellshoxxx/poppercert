// views-extensions.js - the "Extensions" page: look at one HuntPool, commit escrow, CoUnderwritingPool or PopperTrustGate
// verdict through the read models (ext-read.js, copool-read.js, trust-gate-read.js) and print the command line that prepares
// each next step. Inspection only: it builds no transaction data, signs and sends nothing. The code at the address is compared
// with the build this client was generated from (ext-code-check.js) before anything else is read. Other code, code bound to
// another registry, and a read that failed or did not agree show an error and none of the values. There is no override.
// A reveal is only named, never printed with arguments.
// `ctx` = {reader (Sources), info: {chainId}, onDisagreement}. Not wired into the router: `route` is what a route registry
// needs, and render() includes its own h2#view-title. In no audit wave: needs an owner decision before real use. Licence: MIT.

import { el, setChildren } from './dom.js';
import { parseAddress, toChecksumAddress, ZERO_ADDRESS } from './address.js';
import { formatDuration, formatTimestamp, rawUnits, sanitizeLine } from './format.js';
import { describeFailure } from './registry.js';
import { SourceDisagreement } from './sources.js';
import { chainFlag, shellQuote, PLACEHOLDER_RPC } from './claimant.js';
import { stateName } from './metrics.js';
import { readHuntPool, readHuntEscrow, ExtReadError, HUNT_LIMITS, HUNT_PHASES } from './ext-read.js';
import { readAtOneBlock, readCoPool, requireAddress, COPOOL_PHASES, COPOOL_LAUNCH_TOOL } from './copool-read.js';
import { verifyExtensionCode } from './ext-code-check.js';
import { evaluateGate, policyWarnings, validatePolicy, POLICY_FIELDS, GATE_VERDICT_LIMIT } from './trust-gate-read.js';

/** URL kind -> label and the name tools/verify-extension.mjs uses (the KINDS table of tools/lib/ext-attest.mjs). */
export const EXTENSION_KINDS = Object.freeze({
  'hunt-pool': Object.freeze({ label: 'Hunt pool (HuntPool)', verifyKind: 'hunt-pool' }),
  'hunt-escrow': Object.freeze({ label: 'Commit escrow (HuntCommitEscrow)', verifyKind: 'hunt-escrow' }),
  'co-pool': Object.freeze({ label: 'Co-underwriting pool (CoUnderwritingPool)', verifyKind: 'co-underwriting' }),
  'trust-gate': Object.freeze({ label: 'Trust gate (PopperTrustGate)', verifyKind: 'trust-gate' }),
});

/** The only thing this page says about revealing. */
export const REVEAL_COMMAND_NAME = 'node tools/popper-pools.mjs hunt reveal --backup <backup.json>';

/** A refusal with its own headline. The message is safe to show. */
class Refused extends Error {
  constructor(title, message) {
    super(message);
    this.title = title;
  }
}

const ZERO_HASH = '0x' + '00'.repeat(32);
const stops = new Set();

/** Drop any read in flight; the router calls this when the route changes. */
export function stopExtensions() {
  for (const stop of stops) stop();
  stops.clear();
}

/* ------------------------------------------------------------------ small pieces */

const banner = (level, text) => el('p', { class: 'banner banner-' + level, role: level === 'red' ? 'alert' : 'note', text });
const row = (k, v) => (v === null || v === undefined ? null : el('div', { class: 'kv' }, el('dt', { text: k }), el('dd', { class: 'mono wrap', text: String(v) })));
const section = (title, ...children) => el('section', { 'aria-label': title }, el('h3', { text: title }), ...children);
const facts = (title, rows, empty) => section(title, rows.some(Boolean) ? el('dl', { class: 'summary' }, rows) : el('p', { class: 'muted', text: empty }));
const list = (items) => el('ul', {}, items.map((t) => el('li', { text: t })));
const command = (text) => el('pre', { class: 'mono wrap', tabindex: '0', 'aria-label': 'Command line', text });
const addr = (a) => (typeof a !== 'string' ? null : a.toLowerCase() === ZERO_ADDRESS ? 'none (zero address)' : toChecksumAddress(a));
const amount = (v, unit) => (typeof v === 'bigint' ? `${rawUnits(v)} ${unit}` : null);
const duration = (v) => (typeof v === 'bigint' ? formatDuration(v) : null);

const ASSET_UNITS = 'asset base units';
const BOUNTY_UNITS = 'bounty token base units';
const SHARE_UNITS = 'vault share base units';
const WEI = 'wei';

/** A limit of a read model without its sentence that nobody compared the code: this page did. */
const withoutCodeLimit = (text) => text.replace(/[^.]*NOT verified here[^.]*\.\s*/, '');

/** A chain timestamp with its distance from the time of the block that was read. */
function deadline(at, now) {
  if (typeof at !== 'bigint') return null;
  if (at === 0n) return 'none set';
  const rel = at > now ? `in ${formatDuration(at - now)}` : at === now ? 'at this block' : `${formatDuration(now - at)} before this block`;
  return `${formatTimestamp(at)} (${rel})`;
}

/* ------------------------------------------------------------------ command lines: from the read model's params, never calldata */

const word = (v, placeholder) => (v === null || v === undefined ? placeholder : shellQuote(String(v)));
const positive = (v, placeholder) => (typeof v === 'bigint' && v > 0n ? String(v) : placeholder);

/** The command that prepares `a` for the contract of model `m`, or null when there is none. ext-tx-export.test.js compares it with the builders. */
export function commandFor(a, m, chainId) {
  if (a.action === 'hunt.reveal') return REVEAL_COMMAND_NAME;
  const chain = typeof chainId === 'bigint' && chainId > 0n ? chainFlag(chainId) : '';
  const net = ` --rpc ${PLACEHOLDER_RPC}${chain}`;
  const p = a.params;
  const who = m.account ? shellQuote(toChecksumAddress(m.account)) : null;
  const from = who ? ` --from ${who}` : '';
  const at = shellQuote(m.address);
  const hunt = (verb, rest, sender = from) => `node tools/popper-pools.mjs hunt ${verb} --pool ${at}${rest}${sender}${net}`;
  const co = (verb, rest, sender = from) => `node tools/popper-pools.mjs underwrite ${verb} --pool ${at}${rest}${sender}${net}`;
  const role = (r) => ` --to <recipient> --role ${r}`;
  switch (a.action) {
    case 'hunt.pledge':
      return hunt('pledge', ' --amount <amount>');
    case 'hunt.commit':
      return hunt('commit', ' --proof-file <proof file> --out <backup.json>', ` --from ${who ?? '<your address>'}`);
    case 'hunt.resolve':
      return hunt('resolve', ` --nonce ${word(p.commitNonce, '<commit nonce>')}`, ` --from ${p.committer ? shellQuote(toChecksumAddress(p.committer)) : '<committer>'}`);
    case 'hunt.withdrawEth':
      return hunt('withdraw-eth', ` --nonce ${word(p.commitNonce, '<commit nonce>')} --to <recipient> --amount ${positive(p.amount, '<amount>')}`);
    case 'hunt.claimBounty':
      return hunt('claim-bounty', ' --to <recipient>');
    case 'hunt.claimShares':
      return hunt('claim-shares', ` --to <recipient> --amount ${positive(p.amount, '<amount>')}`);
    case 'hunt.refund':
      return hunt('refund', ' --to <recipient>');
    case 'escrow.withdrawEth':
      return `node tools/popper-ext-tx.mjs export escrow.withdrawEth --contract ${at} --chain ${chain ? shellQuote(String(chainId)) : '<chain id>'} --to <recipient> --amount ${positive(p.amount, '<amount>')}`;
    case 'co.fundSponsor':
      return co('fund', ` --first-loss ${positive(p.missingFirstLoss, '<first loss amount>')} --premium ${positive(p.missingPremium, '<premium amount>')}`);
    case 'co.underwrite':
      return co('deposit', ' --amount <amount>');
    case 'co.withdrawUnderwriting':
      return co('withdraw', ` --amount ${positive(p.assets, '<amount>')} --to <recipient>`);
    case 'co.cancelFunding':
      return co('refund', role('<underwriter|sponsor>'));
    case 'co.launchBond':
      return `${COPOOL_LAUNCH_TOOL} --pool ${at} --claim-params <claim params> --min-underwritten <amount> --verifier ${word(p.verifier && toChecksumAddress(p.verifier), '<verifier>')}`
        + ` --spec-hash ${word(p.specHash, '<spec hash>')}${from}${net}`;
    case 'co.initiateUnbond':
      return co('unbond', '');
    case 'co.finalize':
      return co('finalize', '', '');
    case 'co.claimUnderwriter':
      return co('claim', role('underwriter'));
    case 'co.claimSponsor':
      return co('claim', role('sponsor'));
    default:
      return null;
  }
}

/** Extra words next to a command. */
function noteFor(a) {
  const p = a.params;
  switch (a.action) {
    case 'hunt.pledge':
      return typeof p.max === 'bigint' ? `At most ${amount(p.max, BOUNTY_UNITS)} more.` : null;
    case 'hunt.commit':
      return typeof p.depositWei === 'bigint' ? `The commit deposit is ${amount(p.depositWei, WEI)}. The command reads your proof file on your computer; this page never sees it.` : null;
    case 'hunt.reveal':
      return 'A reveal publishes the proof. This page only names the command; run it with --help first, it needs an endpoint as well as the backup.';
    case 'hunt.resolve':
    case 'hunt.withdrawEth':
      return 'This page takes no commit nonce, so it can not look at one commit. node tools/popper-pools.mjs hunt status with --from and --nonce shows it.';
    case 'co.fundSponsor':
      return 'A filled-in amount is what is still missing to the minimum. Leave out a flag you do not need.';
    case 'co.underwrite':
      return typeof p.max === 'bigint' ? `At most ${amount(p.max, ASSET_UNITS)} more.` : null;
    case 'co.cancelFunding':
      return 'popper-pools has no command that only cancels. Its refund prints the cancel transaction first, and it checks your own deposit, so it refuses an address that put nothing in.';
    default:
      return null;
  }
}

function actionList(m, chainId) {
  const inconsistent = m.phase.phase === 'INCONSISTENT';
  return section('Next actions',
    el('p', { class: 'muted', text: inconsistent
      ? 'No commands are shown for a contract that contradicts itself.'
      : 'popper-pools prints the cast command for you to run, with placeholders for the endpoint (--rpc-url) and the key (--account <keystore>). popper-ext-tx writes an unsigned transaction. This page does neither.' }),
    el('ol', {}, m.actions.map((a) => {
      const text = inconsistent ? null : commandFor(a, m, chainId);
      const note = inconsistent ? null : noteFor(a);
      const allowed = a.allowed === true ? 'yes, the contract\'s own checks pass at this block' : a.allowed === false ? 'no' : 'not known';
      return el('li', { 'data-action': a.action },
        el('h4', { text: a.action }),
        el('dl', { class: 'summary' },
          row('Who may call it', a.who),
          row('Allowed now', allowed),
          row(a.allowed === false ? 'Why not' : 'Why it is not known', a.allowed === true ? null : a.reason)),
        text ? command(text) : null,
        note ? el('p', { class: 'muted', text: note }) : null,
      );
    })),
  );
}

/* ------------------------------------------------------------------ one layout per kind */

function bondRows(b) {
  if (!b) return [];
  return [
    row('Bond state', stateName(b.state)),
    row('Bond principal', amount(b.principalAssets, ASSET_UNITS)),
    row('Bond shares', amount(b.shares, SHARE_UNITS)),
  ];
}

function huntPage(m) {
  const b = m.bond;
  return {
    bound: [row('Registry', addr(m.REGISTRY)), row('Bond', `#${m.BOND_ID}`), row('Vault', addr(m.BOND_VAULT)), row('Bond asset', addr(b?.asset)),
      row('Bounty token', addr(m.BOUNTY_TOKEN)), row('Verifier', addr(b?.verifier)), row('Winner', addr(m.winner)), row('Winning escrow', addr(m.winningEscrow))],
    state: [row('Phase', `${m.phase.phase}: ${HUNT_PHASES[m.phase.phase]}`), row('Because', m.phase.reason),
      row('Verifier code', m.verifierIntact === true ? 'the same as when the bond was made' : m.verifierIntact === false ? 'changed since the bond was made' : null),
      row('Bounty claimed', m.bountyClaimed === null ? null : m.bountyClaimed ? 'yes' : 'no'), ...bondRows(b).slice(0, 1)],
    amounts: [row('Bounty pledged in total', amount(m.totalPledged, BOUNTY_UNITS)), row('Your pledge', amount(m.pledged, BOUNTY_UNITS)),
      row('Pool token balance', amount(m.poolTokenBalance, BOUNTY_UNITS)), row('Your token balance', amount(m.accountTokenBalance, BOUNTY_UNITS)),
      row('Room for more pledges', amount(m.maxFurtherPledge, BOUNTY_UNITS)), row('Registry shares held by the pool', amount(m.poolRegistryShares, SHARE_UNITS)),
      ...bondRows(b).slice(1), row('Commit deposit', amount(b?.commitDepositWei, WEI))],
    deadlines: [row('Last block time for a pledge or commit (DEADLINE)', deadline(m.DEADLINE, m.now)), row('Pledges held until (holdUntil)', deadline(m.holdUntil, m.now)),
      row('Next phase change', deadline(m.phase.nextAt, m.now)), row('Commit maturity', duration(m.commitMaturity)), row('Reveal window', duration(m.revealWindow))],
    limits: HUNT_LIMITS.map(withoutCodeLimit),
  };
}

const ESCROW_PHASES = Object.freeze({
  UNKNOWN: 'Not known.',
  INCONSISTENT: 'This address does not fit what the contract says about itself. Do not use it.',
  CREDIT: 'The registry owes this escrow ETH.',
  NO_CREDIT: 'A commit went through this escrow and there is no ETH to withdraw now.',
  UNUSED: 'Nothing was ever committed through this escrow.',
});

function escrowPage(m) {
  return {
    bound: [row('Registry', addr(m.REGISTRY)), row('Bond', `#${m.BOND_ID}`), row('Pool', addr(m.POOL)), row('Owner', addr(m.OWNER)),
      row('Vault and asset', 'not reported by an escrow')],
    state: [row('Phase', `${m.phase.phase}: ${ESCROW_PHASES[m.phase.phase]}`), row('Because', m.phase.reason), row('Committed', m.committed ? 'yes' : 'no'),
      row('Address check against a commit nonce', m.derivation === 'not checked'
        ? 'not checked: this page takes no commit nonce. Give it to tools/verify-extension.mjs with --pool, --owner and --nonce' : m.derivation)],
    amounts: [row('ETH credit at the registry', amount(m.ethCredit, WEI))],
    deadlines: [],
    // the two hunt limits that are about an escrow as much as about its pool
    limits: HUNT_LIMITS.filter((t) => /Commit-reveal|NOT verified/.test(t)).map(withoutCodeLimit),
  };
}

function coPoolPage(m) {
  const b = m.bond;
  const claim = (p) => (p ? `${amount(p.sharesOut, SHARE_UNITS)} and ${amount(p.assetOut, ASSET_UNITS)}` : null);
  return {
    bound: [row('Registry', addr(m.REGISTRY)), row('Vault', addr(m.VAULT)), row('Asset', addr(m.ASSET)),
      row('Bond', m.bondId > 0n ? `#${m.bondId}` : 'none (never launched)'), row('Sponsor', addr(m.SPONSOR)), row('Verifier', addr(m.VERIFIER))],
    state: [row('State', m.state), row('Phase', `${m.phase.phase}: ${COPOOL_PHASES[m.phase.phase]}`), row('Because', m.phase.reason), ...bondRows(b).slice(0, 1)],
    amounts: [row('Sponsor first loss', amount(m.sponsorFirstLoss, ASSET_UNITS)), row('Minimum first loss', amount(m.MIN_FIRST_LOSS, ASSET_UNITS)),
      row('Premium', amount(m.premiumAssets, ASSET_UNITS)), row('Minimum premium', amount(m.MIN_PREMIUM, ASSET_UNITS)),
      row('Underwritten in total', amount(m.totalUnderwritten, ASSET_UNITS)), row('Underwriting cap', amount(m.MAX_UNDERWRITER_ASSETS, ASSET_UNITS)),
      row('Commit deposit', amount(m.COMMIT_DEPOSIT_WEI, WEI)), row('Burned tranche', `${m.TRANCHE_BPS} basis points`),
      row('Shares at launch', amount(m.initialBondShares, SHARE_UNITS)), row('Underwriter share pool', amount(m.underwriterSharePool, SHARE_UNITS)),
      row('Sponsor share payout', amount(m.sponsorSharePayout, SHARE_UNITS)), ...bondRows(b).slice(1),
      row('Your stake', amount(m.underwrites, ASSET_UNITS)), row('Your claim as underwriter', claim(m.previewUnderwriterClaim)),
      row('Your claim as sponsor', claim(m.previewSponsorClaim))],
    deadlines: [
      ...m.deadlines.map((d) => el('div', { class: 'kv' }, el('dt', { text: d.name }),
        el('dd', { class: 'wrap' }, el('span', { class: 'mono', text: d.value === null ? 'not fixed yet' : deadline(d.value, m.now) }), el('p', { class: 'muted', text: d.rule })))),
      row('Term', duration(m.TERM_SECONDS)), row('Unbonding period', duration(m.UNBONDING_PERIOD)),
    ],
    limits: m.limits.map((l) => withoutCodeLimit(l.text)),
  };
}

function readHeader(block, now, agreement, warnings) {
  const note = agreement.crossChecked ? null : agreement.note ?? 'Not fully cross-checked: fewer than two RPC endpoints vouch for these values.';
  return [
    el('p', { class: 'muted', text: `Read at block ${block}, chain time ${formatTimestamp(now)}. Time left is counted from that block, not from your clock. It does not update by itself.` }),
    note && !warnings.includes(note) ? banner('amber', note) : null,
    warnings.map((w) => banner('amber', w)),
  ];
}

function codeSection(check) {
  return facts('Code check', [
    row('Runtime code', `matches the unaudited build of ${check.contract} that this client was generated from`),
    row('Registry stored in the code', check.registry === null ? 'none: this contract stores no registry' : `${addr(check.registry)}, the connected one`),
  ], '');
}

function drawModel(m, check, chainId) {
  const page = m.kind === 'hunt-pool' ? huntPage(m) : m.kind === 'hunt-escrow' ? escrowPage(m) : coPoolPage(m);
  return el('div', {},
    readHeader(m.block, m.now, m.agreement, m.warnings),
    codeSection(check),
    m.phase.phase === 'INCONSISTENT' ? banner('red', `This contract contradicts itself or the registry. Do not use it. ${sanitizeLine(m.phase.reason, 600)}`) : null,
    facts('Bound to (what the contract says)', page.bound, 'Nothing reported.'),
    facts('State and phase', page.state, 'Nothing reported.'),
    facts('Amounts', page.amounts, 'No amounts.'),
    facts('Deadlines', page.deadlines, 'This contract reports no deadline.'),
    actionList(m, chainId),
    section('Limits', list(page.limits)),
  );
}

function drawVerdict(v, check, { registry, bondId, policy }) {
  const vault = policy.requiredVault === ZERO_ADDRESS ? 'any (the policy does not pin one)' : toChecksumAddress(policy.requiredVault);
  return el('div', {},
    readHeader(v.block.number, v.block.timestamp, v.agreement, []),
    codeSection(check),
    facts('Bound to', [row('Registry asked about (the connected one)', toChecksumAddress(registry)), row('Bond', `#${bondId}`), row('Vault the policy requires', vault),
      row('Asset', 'not reported by the gate')], 'Nothing.'),
    section('Verdict',
      el('p', { class: 'banner banner-' + (v.ok ? 'info' : 'red'), role: 'status', text: v.ok
        ? 'PASS: the gate reports no failed check for this policy at this block.'
        : 'FAIL: the gate reports these failed checks.' }),
      v.ok ? null : list(v.failures),
      banner('amber', v.limit),
    ),
    el('p', { class: 'muted', text: 'A trust gate holds no money, has no deadline of its own and offers no action.' }),
  );
}

/* ------------------------------------------------------------------ the page */

/** Every check switched off. 10000 is "no tranche limit"; 0 there would let only bonds without a tranche pass. */
function offValue({ name, type }) {
  if (name === 'maxTrancheBps') return '10000';
  if (type === 'bool') return 'false';
  if (type === 'address') return ZERO_ADDRESS;
  if (type === 'bytes32') return ZERO_HASH;
  return '0';
}

function queryReader(query) {
  return (k) => {
    const v = typeof query?.get === 'function' ? query.get(k) : query?.[k];
    return typeof v === 'string' ? v : '';
  };
}

/**
 * The page. Starts with the h2#view-title.
 * @param {object} ctx {reader (Sources), info: {chainId}, onDisagreement}
 * @param {{query?: URLSearchParams|object}} [opts] query: kind, address, account, bond. A contract kind with an address is read at
 *        once; a trust gate waits for the button, so that the policy and its warnings are seen first.
 *        `templates` replaces the table of ext-code-check.js in a test; the route never passes it.
 */
export function renderExtensions(ctx, opts = {}) {
  const query = queryReader(opts.query);
  const registry = ctx.reader.registry ?? ctx.reader.active?.[0]?.registry ?? null;
  let generation = 0;
  let busy = false;
  let red = false; // the sources disagreed, before or during a read: nothing more can be read in this session

  const input = (id, placeholder) => el('input', { id, type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder });
  const field = (label, control) => el('div', { class: 'field' }, el('label', { for: control.getAttribute('id'), text: label }), control);
  const option = (value, text) => el('option', { value, text });

  const kindSel = el('select', { id: 'ext-kind' }, Object.entries(EXTENSION_KINDS).map(([k, v]) => option(k, v.label)));
  const addressIn = input('ext-address', '0x + 40 hex characters');
  const accountIn = input('ext-account', 'optional: the address that would sign');
  const bondIn = input('ext-bond', 'a bond id of the connected registry');
  const policyIn = POLICY_FIELDS.map((f) => {
    const control = f.type === 'bool'
      ? el('select', { id: 'ext-p-' + f.name }, option('false', 'off'), option('true', 'on'))
      : input('ext-p-' + f.name, f.type.startsWith('uint') ? 'a whole number' : '0x...');
    control.value = offValue(f);
    return { f, control };
  });

  // Never cut a longer value down: its first 42 characters would read as a valid, different address.
  const short = (v, max) => (v.length <= max ? v : '');
  const wanted = query('kind');
  kindSel.value = Object.hasOwn(EXTENSION_KINDS, wanted) ? wanted : 'hunt-pool';
  addressIn.value = short(query('address'), 42);
  accountIn.value = short(query('account'), 42);
  bondIn.value = short(query('bond'), 78);

  const unpinned = el('div', {});
  const gateSlot = el('div', {});
  const policyNotes = el('div', { role: 'status', 'aria-live': 'polite' });
  const status = el('p', { role: 'status', 'aria-live': 'polite', text: 'Nothing read yet.' });
  const problem = el('div', {});
  const out = el('div', {});
  const submit = el('button', { type: 'submit', text: 'Read contract' });
  const heading = el('h2', { id: 'view-title', tabindex: '-1', text: 'Extensions' });

  const rawPolicy = () => Object.fromEntries(policyIn.map(({ f, control }) => [f.name, f.type === 'bool' ? control.value === 'true' : control.value.trim()]));

  const drawPolicyNotes = () => {
    try {
      const warnings = policyWarnings(rawPolicy());
      setChildren(policyNotes, warnings.length
        ? warnings.map((w) => el('p', { class: 'banner banner-amber', text: w.text }))
        : el('p', { class: 'muted', text: 'No warning for this policy. That is not a judgement that it is a good one.' }));
    } catch (e) {
      setChildren(policyNotes, el('p', { class: 'banner banner-red', text: sanitizeLine(describeFailure(e), 300) }));
    }
  };

  const gateFields = el('fieldset', {},
    el('legend', { text: 'Trust gate: the bond and the policy' }),
    field('Bond id', bondIn),
    el('p', { class: 'muted', text: 'The policy starts with every check off. The registry asked about is the connected one.' }),
    policyIn.map(({ f, control }) => field(`${f.name} (${f.type})`, control)),
    policyNotes,
  );

  let drawnKind = null;
  const drawKind = () => {
    const kind = Object.hasOwn(EXTENSION_KINDS, kindSel.value) ? kindSel.value : 'hunt-pool';
    const parsed = parseAddress(addressIn.value.trim());
    const address = parsed.ok ? toChecksumAddress(parsed.address) : '<address>';
    const reg = registry ? toChecksumAddress(registry) : '<registry>';
    const escrow = kind === 'hunt-escrow';
    const origin = escrow ? '--pool <pool> --owner <owner> --nonce <commit nonce>' : '--deploy-tx <transaction hash>';
    setChildren(unpinned,
      el('div', { class: 'banner banner-amber', role: 'note' },
        el('strong', { text: 'What this page checks: ' }),
        `before it shows anything from the contract, it compares the code at the address with the unaudited build that this client was generated from${kind === 'trust-gate' ? '' : ', and the registry stored in that code with the connected one'}. `
        + 'It does not check storage that another constructor may have written, or which constructor ran: the same code can be installed with, for example, a deposit nobody made. '
        + (escrow ? 'An escrow is created by its pool. This command asks the pool whether it made this escrow, with the owner and the commit nonce. That answer is only as good as the pool: check the pool too, with --kind hunt-pool and --deploy-tx.' : 'This command checks that too, with the transaction that created the contract:'),
        command(`node tools/verify-extension.mjs --kind ${EXTENSION_KINDS[kind].verifyKind} --address ${address} --registry ${reg} ${origin} --rpc ${PLACEHOLDER_RPC}`)));
    // Only when the kind changes: taking the fields out and putting them back would drop the keyboard focus at every keystroke.
    if (kind !== drawnKind) setChildren(gateSlot, kind === 'trust-gate' ? gateFields : null);
    drawnKind = kind;
  };

  const clear = () => {
    setChildren(problem);
    setChildren(out);
  };

  const setBusy = (v) => {
    busy = v;
    // not `disabled` while reading: that drops the focus of the person who just pressed the button. run() ignores a press.
    submit.setAttribute('aria-disabled', v ? 'true' : 'false');
    submit.disabled = red;
  };

  const edited = () => {
    drawKind();
    if (red) return;
    const had = busy || out.children.length || problem.children.length;
    generation++;
    setBusy(false);
    clear();
    if (had) status.textContent = 'The form changed. Press Read contract again.';
  };

  const stop = () => {
    generation++;
    if (!busy) return;
    setBusy(false);
    status.textContent = 'Read stopped.';
  };

  const fail = (title, text) => {
    clear();
    status.textContent = title;
    setChildren(problem, el('div', { class: 'banner banner-red', role: 'alert' }, el('strong', { text: title + ' ' }), text, ' No values from the contract are shown. No command for a next step is printed.'));
  };

  /** The code at the address, from every endpoint and at the pinned block, compared with the build. Throws unless it matches and uses this registry. */
  const checkCode = async (kind, raw) => {
    const address = requireAddress(raw, { 'hunt-escrow': 'Escrow', 'trust-gate': 'Gate' }[kind] ?? 'Pool');
    const { verifyKind, label } = EXTENSION_KINDS[kind];
    let got;
    try {
      got = await readAtOneBlock(ctx.reader, (r) => r.rpc.getCode(address, r.tag), 'contract code');
    } catch (e) {
      if (e instanceof SourceDisagreement || e instanceof ExtReadError) throw e;
      throw new Refused('Not read.', `The code at this address could not be read from every endpoint in use (${describeFailure(e)}), so it was not compared with the build that this client was generated from. Retry.`);
    }
    const check = verifyExtensionCode(verifyKind, got.value, opts.templates);
    if (!check.ok) {
      throw new Refused('Code does not match.', `The code at this address is not the build of ${check.contract ?? label} that this client was generated from: ${check.reason}. It may be another version of that contract, or another contract.`);
    }
    if (check.registry !== null && check.registry !== got.context.registry) {
      throw new Refused('Bound to another registry.', `The code at this address matches the unaudited build of ${check.contract}, but the registry stored in it is ${toChecksumAddress(check.registry)} and the connected one is ${toChecksumAddress(got.context.registry)}.`);
    }
    return { ...check, block: got.context.block };
  };
  /** The values have to come from the block the code was read at: a reconnect in between moves the session. */
  const atBlockOf = (check, block) => {
    if (check.block !== block) throw new ExtReadError('NOT_PINNED', 'The session moved to another block between the code check and the read. Press Read contract again.');
  };

  const read = async () => {
    const kind = kindSel.value;
    if (!Object.hasOwn(EXTENSION_KINDS, kind)) throw new ExtReadError('INPUT', 'Choose a kind of contract');
    const address = addressIn.value.trim();
    const account = accountIn.value.trim() || null;
    if (kind === 'trust-gate') {
      const policy = validatePolicy(rawPolicy());
      const bondId = bondIn.value.trim();
      const check = await checkCode(kind, address);
      const verdict = await evaluateGate(ctx.reader, address, registry, bondId, policy);
      atBlockOf(check, verdict.block.number);
      return () => drawVerdict(verdict, check, { registry, bondId, policy });
    }
    const check = await checkCode(kind, address);
    let m;
    if (kind === 'co-pool') m = await readCoPool(ctx.reader, address, { account });
    else m = await (kind === 'hunt-pool' ? readHuntPool : readHuntEscrow)(ctx.reader, address, { account });
    // The hunt reads keep what they could not read as null. This page shows all of it or none of it.
    if (m.unknown.length || m.agreement.unchecked?.length) throw new ExtReadError('NOT_READ', 'Some values could not be read, or not from both endpoints (network, RPC or contract error). Retry.');
    if (!m.pinned) throw new ExtReadError('NOT_PINNED', 'An endpoint could not serve reads at one pinned block. Try another endpoint.');
    atBlockOf(check, m.block);
    return () => drawModel(m, check, ctx.info?.chainId);
  };

  async function run() {
    if (busy || red) return;
    const mine = ++generation;
    stops.add(stop);
    clear();
    setBusy(true);
    status.textContent = 'Reading...';
    try {
      const draw = await read();
      if (mine !== generation) return;
      // another read may have turned the session red after these reads had passed the check
      const { agreement } = ctx.reader;
      if (agreement?.level === 'red') throw new SourceDisagreement(agreement.text, agreement);
      const node = draw();
      setChildren(out, node);
      status.textContent = 'Read finished.';
      setBusy(false);
    } catch (e) {
      const disagreed = e instanceof SourceDisagreement;
      if (disagreed && typeof ctx.onDisagreement === 'function') ctx.onDisagreement();
      if (disagreed) red = true;
      else if (mine !== generation) return;
      // a red session disables the button for good: hand the focus on before it falls to the body
      if (red && document.activeElement === submit) heading.focus();
      setBusy(false);
      if (disagreed) fail('RPC SOURCES DISAGREE.', sanitizeLine(e.message, 500));
      else if (e instanceof Refused) fail(e.title, sanitizeLine(e.message, 600));
      else fail('Not read.', sanitizeLine(e instanceof ExtReadError ? e.message : describeFailure(e), 400));
    }
  }

  kindSel.addEventListener('change', edited);
  for (const control of [addressIn, accountIn, bondIn]) control.addEventListener('input', edited);
  for (const { control } of policyIn) {
    for (const ev of ['input', 'change']) control.addEventListener(ev, () => { edited(); drawPolicyNotes(); });
  }

  const node = el('div', { class: 'extensions-view' },
    heading,
    el('p', { class: 'muted', text: 'Looks at one extension contract and prints the command lines for what can be done next. It only reads: nothing is signed or sent. A bond that has not been falsified is never proof that its claim is true.' }),
    banner('amber', 'The extensions are separate unaudited contracts outside the frozen registry.'),
    unpinned,
    el('form', { on: { submit: (e) => { e.preventDefault(); return run(); } } },
      field('Kind of contract', kindSel),
      field('Contract address', addressIn),
      field('Account to look at (optional, not used for a trust gate)', accountIn),
      gateSlot,
      el('div', { class: 'actions' }, submit),
    ),
    status,
    problem,
    out,
  );

  drawKind();
  drawPolicyNotes();
  if (ctx.reader.agreement?.level === 'red') {
    red = true;
    submit.disabled = true;
    fail('RPC SOURCES DISAGREE.', sanitizeLine(ctx.reader.agreement.text, 500));
  } else if (Object.hasOwn(EXTENSION_KINDS, wanted) && wanted !== 'trust-gate' && addressIn.value) {
    run();
  }
  return node;
}

export const route = Object.freeze({
  path: '/extensions',
  name: 'extensions',
  title: 'Extensions',
  navLabel: 'Extensions',
  render: (ctx, m) => renderExtensions(ctx, { query: m?.query }),
  stop: stopExtensions,
});
