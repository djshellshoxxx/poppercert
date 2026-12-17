// dom.js - tiny DOM builder. Text only ever enters the document through createTextNode / textContent, so
// chain- or RPC-derived strings can never become markup. Links are only produced for https: and ipfs: URLs.
// Licence: MIT.

const ALLOWED_ATTRS = new Set([
  'id', 'class', 'type', 'value', 'placeholder', 'for', 'name', 'role', 'title', 'colspan', 'scope', 'disabled',
  'readonly', 'autocomplete', 'spellcheck', 'inputmode', 'rows', 'cols', 'min', 'max', 'step', 'required',
  'checked', 'selected', 'tabindex', 'lang', 'dir', 'open',
]);

/** Allow only https: and ipfs: URLs (max 2048 chars); anything else returns null. */
export function safeUrl(u) {
  if (typeof u !== 'string' || u.length > 2048) return null;
  let url;
  try {
    url = new URL(u);
  } catch (_) {
    return null;
  }
  return url.protocol === 'https:' || url.protocol === 'ipfs:' ? url.href : null;
}

/**
 * Create an element. `props`: attributes from an allow-list, `text` (textContent), `on` (event handlers),
 * and `aria-*` / `data-*` attributes. Anything else (style, on*, href, src, ...) throws.
 */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'text') node.textContent = String(v);
    else if (k === 'on') for (const [ev, fn] of Object.entries(v)) node.addEventListener(ev, fn);
    else if (ALLOWED_ATTRS.has(k) || /^(aria|data)-[a-z-]+$/.test(k)) node.setAttribute(k, v === true ? '' : String(v));
    else throw new Error('attribute not allowed: ' + k);
  }
  append(node, children);
  return node;
}

/** Append strings (as text nodes), nodes, or nested arrays. */
export function append(node, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    node.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c)));
  }
  return node;
}

/** Replace all children. */
export function setChildren(node, ...children) {
  node.replaceChildren();
  return append(node, children);
}

/** A link for https:/ipfs: URLs with hardened rel; plain text span for anything else. */
export function link(text, url) {
  const href = safeUrl(url);
  if (!href) return el('span', { text });
  const a = el('a', { text });
  a.setAttribute('href', href);
  a.setAttribute('rel', 'noopener noreferrer nofollow');
  a.setAttribute('target', '_blank');
  return a;
}

/**
 * A link to another page of THIS client (relative URL only: `index.html` + optional query and hash). It resolves against
 * whatever origin served the current page, so a badge always links to the client you are running and never to a hosted
 * copy. Anything that is not a plain relative client URL becomes a text span.
 */
export function localLink(text, rel) {
  if (typeof rel !== 'string' || rel.length > 4096 || !/^index\.html(\?[^#\s]*)?(#[^\s]*)?$/.test(rel) || rel.includes('//')) return el('span', { text });
  const a = el('a', { text });
  const href = rel;
  a.setAttribute('href', href);
  a.setAttribute('rel', 'noopener noreferrer');
  a.setAttribute('target', '_blank');
  return a;
}

/** Status chip: text always carries the meaning; colour is secondary. */
export function chip(text, level = 'info') {
  return el('span', { class: 'chip chip-' + level, text });
}

/** Warning banner list from assess flags. */
export function banners(flags) {
  return flags.map((f) =>
    el('div', { class: 'banner banner-' + f.level, role: f.level === 'red' ? 'alert' : 'note' }, el('strong', { text: label(f.level) + ' ' }), f.text),
  );
}

function label(level) {
  return level === 'red' ? 'DANGER:' : level === 'amber' ? 'WARNING:' : 'Note:';
}

/** Trigger a local JSON file download via a Blob URL. Zero network traffic. */
export function downloadJson(filename, data) {
  const json = JSON.stringify(data, null, 2) + '\n';
  const blob = new Blob([json], { type: 'application/json' });
  const href = URL.createObjectURL(blob);
  const a = el('a', {});
  a.setAttribute('href', href);
  a.setAttribute('download', filename);
  if (document.body && typeof document.body.appendChild === 'function') document.body.appendChild(a);
  if (typeof a.click === 'function') a.click();
  if (typeof a.remove === 'function') a.remove();
  const t = setTimeout(() => URL.revokeObjectURL(href), 60_000);
  if (t && typeof t.unref === 'function') t.unref();
}
