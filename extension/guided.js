// Guided mode: the user does every click, every keystroke and every choice;
// Claude only reads the page and shows the user where to act
// (browser_highlight: a highlight, an arrow, the reason, and text to paste).
//
//   - Commands that act on the page are refused, whatever they look like:
//     an allowlist decides, so a command added later is refused until it is
//     listed here. No exceptions (planned steps included).
//   - The user's own site lists don't apply to reading and highlighting in
//     the session's tabs (lists set by the organization's policy still do).
//   - Claude may turn guided mode on; only the user turns it off.
//
// Also: a parser for "JS paths" (what DevTools' "Copy JS path" gives,
// e.g. document.querySelector("one-app").shadowRoot.querySelector("#q")).
// The path is parsed into steps, never run as code, so a "selector" can only
// find an element. Loaded by background.js (importScripts) and the node
// tests (require).
(function (root) {
  // Commands that only read the page, draw on it or move the view.
  const READS = new Set([
    'snapshot', 'getText', 'waitFor', 'scroll', 'screenshot', 'evidenceShot', 'highlight',
    'console', 'network', 'netMark', 'serverMessages',
    // no tab involved (not gated by the page anyway)
    'status', 'tabs', 'open', 'endSession', 'setBrief', 'setMode', 'orgRead', 'reload',
  ]);
  const WINDOW_CHANGES = ['state', 'width', 'height', 'left', 'top', 'zoom'];
  const WHAT = {
    click: 'Clicking', fill: 'Filling fields', type: 'Typing', select: 'Choosing an option', upload: 'Uploading files',
    evaluate: 'Running JavaScript in the page', recordAction: 'Running a record action', key: 'Pressing keys',
    hover: 'Moving the mouse', options: 'Opening a dropdown', path: 'Using the Path tool (it clicks, even to read: use browser_snapshot)', dialog: 'Answering a dialog',
    navigate: 'Changing the page', hardReload: 'Reloading the page', dismissAlerts: 'Closing messages', close: 'Closing a tab Claude did not open',
    window: 'Changing the window',
  };

  // null = allowed; otherwise the refusal (with what to do instead).
  //   ctx.openedByClaude: the tab was opened by Claude (browser_open), not
  //   shared by the user or opened from a page.
  function guidedGate(method, params, lane, ctx = {}) {
    if (!lane || lane.mode?.mode !== 'guided') return null;
    const p = params || {};
    if (READS.has(method)) return null;
    if (method === 'window' && !WINDOW_CHANGES.some((k) => p[k] != null)) return null;
    if (method === 'close' && ctx.openedByClaude === true) return null;
    const what = WHAT[method] || `"${method}"`;
    return `This session is in guided mode: the user makes every click, keystroke and choice. ${what} was not done. `
      + 'Show the user where to act with browser_highlight (title, reason, and text for anything to type or search), '
      + 'then wait for their answer (waitMs). Reading the page is allowed. Only the user can turn guided mode off (extension popup).';
  }

  // ---- JS paths ---------------------------------------------------------
  // document[.body|.documentElement] then any of:
  //   .querySelector(s) .querySelectorAll(s)[i] .getElementById(s)
  //   .getElementsByClassName(s)[i] .getElementsByTagName(s)[i] .getElementsByName(s)[i]
  //   .closest(s) .shadowRoot .children[i] .parentElement .firstElementChild
  //   .lastElementChild .nextElementSibling .previousElementSibling
  // Strings in '', "" or `` (no ${}); "?." works like "."; a trailing ";" is ignored.
  const CALLS = {
    querySelector: { op: 'qs' }, querySelectorAll: { op: 'qsa', index: true }, getElementById: { op: 'id' },
    getElementsByClassName: { op: 'cls', index: true }, getElementsByTagName: { op: 'tag', index: true },
    getElementsByName: { op: 'name', index: true }, closest: { op: 'closest' },
  };
  const PROPS = new Set(['shadowRoot', 'parentElement', 'firstElementChild', 'lastElementChild', 'nextElementSibling', 'previousElementSibling']);
  const MAX_LEN = 4000;
  const MAX_STEPS = 40;

  function parseJsPath(src) {
    const s = String(src || '').trim().replace(/;\s*$/, '');
    if (!s) throw new Error('jsPath is empty');
    if (s.length > MAX_LEN) throw new Error(`jsPath is longer than ${MAX_LEN} characters`);
    let i = 0;
    const fail = (why) => { throw new Error(`jsPath: ${why} at position ${i + 1} (only element lookups like document.querySelector("...").shadowRoot.querySelector("...") are accepted; nothing is run)`); };
    const ws = () => { while (i < s.length && /\s/.test(s[i])) i++; };
    const ident = () => {
      const m = /^[A-Za-z_$][\w$]*/.exec(s.slice(i));
      if (!m) fail('a name was expected');
      i += m[0].length;
      return m[0];
    };
    const str = () => {
      ws();
      const q = s[i];
      if (q !== '"' && q !== "'" && q !== '`') fail('a quoted string was expected');
      i++;
      let out = '';
      while (i < s.length && s[i] !== q) {
        let c = s[i++];
        if (q === '`' && c === '$' && s[i] === '{') fail('template expressions are not allowed');
        if (c === '\\') {
          const e = s[i++];
          if (e === undefined) fail('unfinished escape');
          if (e === 'u') {
            const hex = /^[0-9a-fA-F]{4}/.exec(s.slice(i));
            if (!hex) fail('bad \\u escape');
            c = String.fromCharCode(parseInt(hex[0], 16));
            i += 4;
          } else if (e === 'x') {
            const hex = /^[0-9a-fA-F]{2}/.exec(s.slice(i));
            if (!hex) fail('bad \\x escape');
            c = String.fromCharCode(parseInt(hex[0], 16));
            i += 2;
          } else c = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' }[e] ?? e;
        }
        out += c;
      }
      if (s[i] !== q) fail('unterminated string');
      i++;
      ws();
      return out;
    };
    const index = () => {
      ws();
      if (s[i] !== '[') fail('an index like [0] was expected after a list');
      i++;
      ws();
      const m = /^\d{1,6}/.exec(s.slice(i));
      if (!m) fail('the index must be a whole number');
      i += m[0].length;
      ws();
      if (s[i] !== ']') fail('"]" expected');
      i++;
      return Number(m[0]);
    };
    const steps = [];
    ws();
    if (ident() !== 'document') { i = 0; fail('a JS path starts with "document"'); }
    for (;;) {
      ws();
      if (i >= s.length) break;
      if (s.startsWith('?.', i)) i += 2;
      else if (s[i] === '.') i++;
      else fail(`unexpected "${s[i]}"`);
      ws();
      const name = ident();
      ws();
      if (CALLS[name]) {
        if (s[i] !== '(') fail(`"(" expected after ${name}`);
        i++;
        const arg = str();
        if (s[i] !== ')') fail('only one string argument is allowed');
        i++;
        const step = { op: CALLS[name].op, arg };
        if (CALLS[name].index) step.index = index();
        steps.push(step);
      } else if (PROPS.has(name)) {
        steps.push({ op: name === 'shadowRoot' ? 'shadow' : 'prop', ...(name === 'shadowRoot' ? {} : { name }) });
      } else if (name === 'children') {
        steps.push({ op: 'child', index: index() });
      } else if ((name === 'body' || name === 'documentElement') && !steps.length) {
        steps.push({ op: 'prop', name });
      } else {
        fail(`"${name}" is not an element lookup`);
      }
      if (steps.length > MAX_STEPS) fail(`more than ${MAX_STEPS} steps`);
    }
    if (!steps.length) fail('the path finds no element (add .querySelector(...))');
    return steps;
  }

  // Run parsed steps from a document. shadowOf(el) gives open or closed
  // shadow roots (the content script passes chrome.dom.openOrClosedShadowRoot).
  function runJsPath(steps, doc, shadowOf = (el) => el.shadowRoot) {
    let cur = doc;
    for (const st of steps) {
      if (!cur) return null;
      switch (st.op) {
        case 'qs': cur = cur.querySelector ? cur.querySelector(st.arg) : null; break;
        case 'qsa': cur = cur.querySelectorAll ? cur.querySelectorAll(st.arg)[st.index] || null : null; break;
        case 'id': cur = cur.getElementById ? cur.getElementById(st.arg) : (cur.querySelector ? cur.querySelector(`#${CSS.escape(st.arg)}`) : null); break;
        case 'cls': cur = cur.getElementsByClassName ? cur.getElementsByClassName(st.arg)[st.index] || null : null; break;
        case 'tag': cur = cur.getElementsByTagName ? cur.getElementsByTagName(st.arg)[st.index] || null : null; break;
        case 'name': cur = cur.getElementsByName ? cur.getElementsByName(st.arg)[st.index] || null : null; break;
        case 'closest': cur = cur.closest ? cur.closest(st.arg) : null; break;
        case 'shadow': cur = cur.nodeType === 1 ? shadowOf(cur) || null : null; break;
        case 'child': cur = cur.children ? cur.children[st.index] || null : null; break;
        case 'prop': cur = cur[st.name] || null; break;
        default: return null;
      }
    }
    return cur && cur.nodeType === 1 ? cur : null;
  }

  const api = { guidedGate, parseJsPath, runJsPath, READS };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.GuidedMode = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
