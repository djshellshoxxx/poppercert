// views-timeline.js - renders the bond lifecycle / challenge-window timeline (timeline.js) as an ordered list in the bond
// detail. Text only via dom.js (textContent); every string comes from fixed labels or BigInt formatting, no chain string
// reaches the page. Static hosting and CSP safe: no inline style or script. Licence: MIT.

import { el } from './dom.js';
import { formatTimestamp } from './format.js';
import { deriveTimeline, STEP_STATUS } from './timeline.js';

const STATUS_TEXT = Object.freeze({
  [STEP_STATUS.DONE]: 'DONE',
  [STEP_STATUS.ACTIVE]: 'ACTIVE',
  [STEP_STATUS.PENDING]: 'PENDING',
  [STEP_STATUS.SKIPPED]: 'SKIPPED',
});

/** One `<li>`: status chip (text carries the meaning), label, timestamp and countdown, then the notes. */
function renderStep(s) {
  const when = s.timestamp === null ? s.countdown : s.time + (s.countdown ? ' - ' + s.countdown : '');
  return el(
    'li',
    { class: 'tl-step tl-step-' + s.status, 'data-step': s.key },
    el('div', { class: 'tl-head' }, el('span', { class: 'chip tl-chip tl-chip-' + s.status, text: STATUS_TEXT[s.status] }), ' ', el('strong', { text: s.label })),
    el('div', { class: 'tl-when mono wrap', text: when }),
    s.notes.length ? el('ul', { class: 'tl-notes muted' }, s.notes.map((n) => el('li', { text: n }))) : null,
  );
}

/**
 * The timeline section for a loaded bond view, or null when it has nothing to show (no bond, state NONE, or no chain time).
 * @param {object} view loaded bond view (`bond`, `challenged`, `metrics.now`)
 * @param {{info?: {revealWindow?: bigint|null, commitMaturity?: bigint|null}}} [ctx]
 */
export function renderTimeline(view, ctx = {}) {
  if (!view || !view.bond || !view.metrics || typeof view.metrics.now !== 'bigint') return null;
  const info = ctx && ctx.info ? ctx.info : {};
  let tl;
  try {
    tl = deriveTimeline(view.bond, view.metrics.now, { challenged: view.challenged, revealWindow: info.revealWindow, commitMaturity: info.commitMaturity });
  } catch (e) {
    return el('section', { class: 'timeline' }, el('h3', { text: 'Lifecycle and challenge timeline' }), el('p', { class: 'muted', text: 'Timeline unavailable: ' + (e instanceof TypeError ? e.message : 'bond data could not be read') }));
  }
  if (tl.steps.length === 0) return null;
  return el(
    'section',
    { class: 'timeline', 'aria-labelledby': 'timeline-title' },
    el('h3', { id: 'timeline-title', text: 'Lifecycle and challenge timeline' }),
    el('p', { class: 'muted', text: 'Chain time ' + formatTimestamp(tl.now) + ' (latest block, not your clock). settle() needs now > unbondReadyAt and now > holdUntil; every comparison is exact to the second.' }),
    el('ol', { class: 'tl-steps', 'aria-label': 'Bond lifecycle phases in order' }, tl.steps.map(renderStep)),
  );
}

/** Append the timeline section to `root` (no-op when there is nothing to show). */
export function appendTimeline(root, view, ctx) {
  const section = renderTimeline(view, ctx);
  if (section) root.append(section);
}
