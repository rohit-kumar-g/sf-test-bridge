// Another extension's frame on a page (a password manager, a Salesforce helper)
// makes Chrome and Edge cut the debugger off: every command fails with "Cannot
// access a chrome-extension:// URL of different extension" and console and
// network events stop. webNavigation does not list such frames; the page's DOM
// does (closed shadow roots included, through chrome.dom). Removing the frame
// from that one tab brings the debugger back; a reload restores it.
/* global chrome */
const BLOCKED_RE = /chrome-extension:\/\/ URL of different extension/i;

// Runs inside the page (chrome.scripting), so it uses nothing from outside.
// Returns the ids of the extensions whose frames were removed.
function removeForeignFrames(selfId) {
  // never on a login page: the user may need their password manager there
  if (document.querySelector('input[type=password]')) return [];
  const removed = [];
  const walk = (root) => {
    for (const el of root.querySelectorAll('*')) {
      const src = el.tagName === 'IFRAME' || el.tagName === 'FRAME' ? el.src : '';
      if (/^(chrome|moz)-extension:\/\//.test(src)) {
        const id = new URL(src).host;
        if (id !== selfId) { removed.push(id); el.remove(); }
        continue;
      }
      let shadow = el.shadowRoot;
      try { shadow = chrome.dom.openOrClosedShadowRoot(el) || shadow; } catch { /* not an HTML element */ }
      if (shadow) walk(shadow);
    }
  };
  walk(document);
  return removed;
}

if (typeof module !== 'undefined') module.exports = { BLOCKED_RE, removeForeignFrames };
