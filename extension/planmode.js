// Plan mode: a session (lane) in plan mode may act on the page only through
// the steps of a saved plan (the MCP server's plan runner marks those commands
// with __plan). Reading and navigating stay allowed. Explore mode (the
// default) is unchanged. Guided mode (the user clicks, Claude points) has its
// own gate in guided.js. Free walk (only the user turns it on, in the popup):
// explore mode, but on sites outside Salesforce no brief is needed; Salesforce
// pages keep every usual rule, and the site lists still apply. Loaded by background.js (importScripts) and by the
// node tests (require).
(function (root) {
  const MODES = ['explore', 'plan', 'guided', 'free'];
  const NAV_KEYS = /^(Tab|Shift\+Tab|Escape|Esc|Arrow(Up|Down|Left|Right)|PageUp|PageDown|Home|End)$/i;

  // Does this command act on the page (as opposed to reading it)?
  function acts(method, params = {}) {
    switch (method) {
      case 'click': case 'fill': case 'type': case 'select': case 'upload': case 'evaluate': case 'recordAction':
        return true;
      case 'key': return !NAV_KEYS.test(String(params.key || ''));
      case 'path': return (params.action || 'read') !== 'read';
      case 'dialog': return params.accept !== false;
      default: return false;
    }
  }

  // null = allowed; otherwise the refusal message (with the next call to make).
  function planGate(method, params, lane) {
    if (!lane || !lane.agent || lane.mode?.mode !== 'plan') return null;
    if (!acts(method, params || {})) return null;
    if (params && params.__plan && typeof params.__plan === 'object' && params.__plan.plan) return null;
    return 'This session is in plan mode: only planned steps run (browser_plan action=run). Reading is allowed. '
      + 'To test something new, add it to a plan (browser_plan action=save), or switch to explore mode (browser_plan action=mode mode=explore).';
  }

  // A mode change: { mode, by, reason, since } or an error message.
  function makeMode(mode, by, reason) {
    if (!MODES.includes(mode)) return { error: `mode must be ${MODES.join(' or ')}` };
    return { mode, by: by === 'user' ? 'user' : 'agent', reason: String(reason || '').slice(0, 200), since: new Date().toISOString() };
  }

  // Free walk: does this page need no brief? Only outside Salesforce.
  // isSalesforce(url) -> truthy for a Salesforce host (SitePolicy.orgInfo).
  function freeWalk(lane, url, isSalesforce) {
    return lane?.mode?.mode === 'free' && !isSalesforce(String(url || ''));
  }

  const api = { MODES, acts, planGate, makeMode, freeWalk };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PlanMode = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
