// fake-dom.js - a minimal fake DOM, enough for dom.js / views.js to build a tree under node, to read its text back and to
// fire the handlers views.js registers. TEST ONLY.

export function fakeDocument() {
  const mk = (tag) => ({
    tag,
    attrs: {},
    children: [],
    text: '',
    listeners: {},
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    },
    getAttribute(k) {
      return k in this.attrs ? this.attrs[k] : null;
    },
    appendChild(c) {
      this.children.push(c);
      return c;
    },
    append(...cs) {
      this.children.push(...cs.map((c) => (typeof c === 'object' ? c : { data: String(c) })));
    },
    prepend(...cs) {
      this.children.unshift(...cs.map((c) => (typeof c === 'object' ? c : { data: String(c) })));
    },
    replaceChildren(...cs) {
      this.children = cs;
    },
    addEventListener(ev, fn) {
      (this.listeners[ev] ||= []).push(fn);
    },
    /** The handlers of this node only: there is no bubbling. */
    dispatchEvent(ev) {
      for (const fn of this.listeners[ev.type] || []) fn(ev);
      return true;
    },
    focus() {},
    get firstChild() {
      return this.children[0] || null;
    },
    set textContent(v) {
      this.text = String(v);
    },
    get textContent() {
      return this.text;
    },
    // form controls: `value` starts as the `value` attribute and can be assigned
    get value() {
      return this._value !== undefined ? this._value : this.attrs.value ?? '';
    },
    set value(v) {
      this._value = String(v);
    },
  });
  return { createElement: mk, createTextNode: (t) => ({ data: String(t) }) };
}

/** Run `fn` with a global fake `document` installed (dom.js reads the global). */
export async function withFakeDom(fn) {
  const saved = globalThis.document;
  globalThis.document = fakeDocument();
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete globalThis.document;
    else globalThis.document = saved;
  }
}

export function* walk(n) {
  yield n;
  for (const c of n.children || []) yield* walk(c);
}

/** All visible text under `n`, concatenated with single spaces. */
export function textOf(n) {
  let out = '';
  for (const x of walk(n)) {
    if (typeof x.data === 'string') out += ' ' + x.data;
    else if (x.text) out += ' ' + x.text;
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function findAll(root, pred) {
  return [...walk(root)].filter((n) => n.tag && pred(n));
}

/** Fire the handlers registered for `ev` on `node`; returns the last handler's return value (a promise for async handlers). */
export function fire(node, ev, arg = { preventDefault() {} }) {
  let last;
  for (const fn of node.listeners[ev] || []) last = fn(arg);
  return last;
}
