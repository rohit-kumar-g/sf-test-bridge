// SF Test Bridge - background service worker.
// Connects to the local MCP hub (ws://127.0.0.1:<port>/ext), executes commands
// against tabs Claude is allowed to control, and reports results.
//
// Safety model: Claude may only act on tabs it opened itself (and popups/new
// tabs those tabs open) or tabs the user explicitly shared from the popup.
// Sessions: every Claude session (MCP server process) gets its own lane - the
// tabs it opened, its default tab, its window and tab group. A session cannot
// act on another session's tabs, so several sessions work side by side. A lane
// ends when its session disconnects, calls browser_end_session, or is idle.
// Briefs: an AI agent session (MCP server) must record a brief (org, target,
// expected result, data: read-only | write) with browser_brief before any
// command that changes data or the page; with a brief, the lane also stays
// in that org. People (CLI, test suite) are not gated.
// A "Pause" switch in the popup rejects every command and detaches debuggers.
// Site lists (popup): Claude may only act on pages whose URL is in the allow
// list (when one is set) and not in the block list - see sitepolicy.js.
// Guided mode (guided.js): the user does every click; Claude reads the page
// and shows where to act (highlight). Nothing that acts on the page runs,
// and the user's own site lists don't limit reading and highlighting.

importScripts('sitepolicy.js', 'planmode.js', 'guided.js', 'foreignframes.js');

const DEFAULT_PORT = 17345;
const PING_MS = 20_000;
const CONSOLE_CAP = 500;
const NETWORK_CAP = 600;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, msg) => Promise.race([
  p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms)),
]);

// ---------------------------------------------------------------------------
// persistent state
// ---------------------------------------------------------------------------
const S = {
  // chrome.storage.local
  port: DEFAULT_PORT,
  paused: false,
  openMode: 'window', // 'window' = dedicated Claude window, 'tab' = current window
  allowList: [], // site patterns Claude may act on (empty = any site)
  blockList: [], // site patterns Claude may never act on (wins over allowList)
  sitesDefaultsVersion: 1, // SitePolicy.DEFAULTS_VERSION the lists were last reset to
  orgConsent: {}, // "<org key>|<partition>" -> { host, at }: orgs whose setup Claude may read (UI API)
  orgTypeOverride: {}, // "<org key>|<partition>" -> 'production' | 'sandbox' | 'developer' | 'scratch' (set by the user)
  prodWrites: {}, // "<org key>|<partition>" -> { host, until }: user allowed writes in that production org until
  managed: {}, // Chrome enterprise policy (chrome.storage.managed): allowList, blockList, productionWrites, orgSetupReading
  closeOnEnd: false, // when a lane ends: close its tabs (true) or only release them
  laneIdleMin: 30, // end a lane after this many idle minutes (0 = never)
  defaultMode: 'explore', // mode of new agent sessions: explore | plan | guided (planmode.js)
  // tab ownership: chrome.storage.local so it survives extension reloads;
  // cleared on browser startup because tab ids are reused across sessions.
  controlled: {}, // tabId -> 'claude' | 'user' | 'child'
  owner: {}, // tabId -> lane id (session); missing = shared by the user, not claimed yet
  lanes: {}, // lane id -> { id, label, keep, lastTabId, windowId, color, since, lastSeen }
  groups: {}, // `${windowId}|${laneId}` -> groupId
  guidedKeep: {}, // lane id -> mode: a guided session that ended without the user; it comes back guided
  // per extension load (storage.session is wiped by a reload): stale content
  // scripts from a previous load are replaced instead of reused.
  boot: null,
};
const TAB_KEYS = ['controlled', 'owner', 'lanes', 'groups', 'guidedKeep'];
const ready = (async () => {
  const l = await chrome.storage.local.get(['port', 'paused', 'openMode', 'allowList', 'blockList', 'sitesDefaultsVersion', 'orgConsent', 'orgTypeOverride', 'prodWrites', 'closeOnEnd', 'laneIdleMin', 'defaultMode', ...TAB_KEYS]);
  Object.assign(S, Object.fromEntries(Object.entries(l).filter(([, v]) => v !== undefined)));
  // First start (or first start since site lists exist): use the defaults.
  // After that the user's lists are kept, even if they emptied them.
  const fresh = {};
  if (l.allowList === undefined) fresh.allowList = S.allowList = [...SitePolicy.DEFAULT_ALLOW];
  if (l.blockList === undefined) fresh.blockList = S.blockList = [...SitePolicy.DEFAULT_BLOCK];
  if (l.allowList === undefined && l.blockList === undefined) fresh.sitesDefaultsVersion = S.sitesDefaultsVersion = SitePolicy.DEFAULTS_VERSION;
  if (Object.keys(fresh).length) await chrome.storage.local.set(fresh);
  S.managed = await readManaged();
  compileSites();
  ({ approvals: S.approvals = {} } = await chrome.storage.session.get('approvals'));
  let { boot } = await chrome.storage.session.get('boot');
  if (!boot) { boot = crypto.randomUUID(); await chrome.storage.session.set({ boot }); }
  S.boot = boot;
  // drop tabs that no longer exist
  const live = new Set((await chrome.tabs.query({})).map((t) => t.id));
  for (const id of Object.keys(S.controlled)) if (!live.has(Number(id))) delete S.controlled[id];
  for (const id of Object.keys(S.owner)) if (!S.controlled[id]) delete S.owner[id];
})();
const saveSession = () => chrome.storage.local.set(Object.fromEntries(TAB_KEYS.map((k) => [k, S[k]])));
// ---------------------------------------------------------------------------
// site allow / block lists
// ---------------------------------------------------------------------------
const sites = { allow: SitePolicy.compile([]), block: SitePolicy.compile([]), policyAllow: SitePolicy.compile([]), policyBlock: SitePolicy.compile([]) };
function compileSites() {
  // lists set by the organization's policy replace the user's own
  sites.allow = SitePolicy.compile(Array.isArray(S.managed.allowList) ? S.managed.allowList : S.allowList);
  sites.block = SitePolicy.compile(Array.isArray(S.managed.blockList) ? S.managed.blockList : S.blockList);
  // guided mode: only the organization's lists
  sites.policyAllow = SitePolicy.compile(Array.isArray(S.managed.allowList) ? S.managed.allowList : []);
  sites.policyBlock = SitePolicy.compile(Array.isArray(S.managed.blockList) ? S.managed.blockList : []);
}
// ---------------------------------------------------------------------------
// organization policy (Chrome enterprise: storage.managed, see managed_schema.json)
// ---------------------------------------------------------------------------
async function readManaged() {
  try { return (await chrome.storage.managed.get(null)) || {}; } catch { return {}; }
}
chrome.storage.onChanged.addListener(async (_changes, area) => {
  if (area !== 'managed') return;
  await ready;
  S.managed = await readManaged();
  compileSites();
});
const siteCheck = (url) => SitePolicy.check(url, sites.allow, sites.block);
// Guided mode: the user makes every click, so the session may read and mark
// any page in its own tabs. Lists set by the organization's policy still apply.
const isGuided = (lane) => lane?.mode?.mode === 'guided';
function siteCheckLane(lane, url) {
  if (!isGuided(lane)) return siteCheck(url);
  const c = SitePolicy.check(url, sites.policyAllow, sites.policyBlock);
  return c.allowed ? { allowed: true, reason: 'guided mode' } : { ...c, reason: `${c.reason}, set by your organization's policy` };
}
// For a tab: by the mode of the session that owns it.
const siteCheckFor = (tabId, url) => siteCheckLane(S.lanes[S.owner[tabId]], url);
// A redirect here means the browser is logged out, not that a site is missing from the lists.
const SF_LOGIN = /^https:\/\/(login|test)\.salesforce\.com\/|^https:\/\/[^/]+\.my\.salesforce\.com\/(\?|$|login)/i;
const siteRefusal = (url, why) => SF_LOGIN.test(url)
  ? 'Not logged in to Salesforce: the page went to the login screen. Ask the user to log in in this browser, then try again. Do not log in yourself.'
  : `${url} is outside the sites the user allows Claude to work on (${why}). `
  + 'Nothing was done on that page. The user manages the allowed and blocked sites in the SF Test Bridge popup (Sites tab), '
  + 'or switches this session to guided mode (the user clicks, you only read and highlight), where their lists do not apply.';
class SiteBlocked extends Error {}
function assertSite(url, lane = null) {
  const c = lane ? siteCheckLane(lane, url) : siteCheck(url);
  if (!c.allowed) throw new SiteBlocked(siteRefusal(url, c.reason));
}
// ---------------------------------------------------------------------------
// org setup through the UI API (read-only, the user's own browser session)
// ---------------------------------------------------------------------------
// The service worker calls the org's Lightning host with the browser's own
// cookies (no token is read or handled). Only GET, only these paths. Works
// for users with "API Enabled"; others get 403 API_DISABLED_FOR_ORG and the
// tool falls back to reading the page. Live-tested: these reads don't count
// against the org's daily API limit.
const UIAPI_PATHS = [
  /^ui-api\/object-info$/,
  /^ui-api\/object-info\/\w+$/,
  /^ui-api\/object-info\/batch\/[\w,]+$/,
  /^ui-api\/object-info\/\w+\/picklist-values\/\w{15,18}(\/\w+)?$/,
  /^ui-api\/layout\/\w+\?[\w=&]+$/,
  /^ui-api\/record-defaults\/create\/\w+(\?[\w=&]+)?$/,
  /^ui-api\/list-info\/\w+$/,
  /^ui-api\/related-list-info\/\w+$/,
  /^chatter\/users\/me$/,
  /^connect\/organization$/,
];
const orgKeyOf = (info) => `${info.key}|${info.partition}`;
// Org type of a URL: from its address, unless the user corrected it in the popup.
function orgTypeOf(url) {
  const info = SitePolicy.orgInfo(url || '');
  if (!info) return null;
  const set = S.orgTypeOverride[orgKeyOf(info)];
  return { ...info, type: set || info.type, source: set ? 'set by the user' : 'from the address', key: orgKeyOf(info) };
}

// The org's Lightning host (the cookie session there is what the UI API accepts).
function lightningHost(urlOrHost) {
  const info = SitePolicy.orgInfo(urlOrHost);
  if (!info) return null;
  const host = info.host
    .replace(/\.my\.salesforce-setup\.com$/, '.lightning.force.com')
    .replace(/\.my\.salesforce\.com$/, '.lightning.force.com')
    .replace(/--\w+\.((sandbox|develop|scratch|patch|demo|trailblaze|free)\.)?(vf|file)\.force\.com$/, (m, p) => `.${p || ''}lightning.force.com`);
  return /\.lightning\.force\.com$/.test(host) ? { ...info, host } : null;
}
// Which org: explicit, else the brief's org, else the session's current tab.
async function orgFor(p) {
  const lane = laneOf(p);
  let src = p.org || lane.brief?.org;
  if (!src && lane.lastTabId != null && S.controlled[lane.lastTabId]) src = (await chrome.tabs.get(lane.lastTabId).catch(() => null))?.url;
  if (!src) throw new Error('Which org? Pass org (its URL), record a brief, or open a page of the org first.');
  const org = lightningHost(src);
  if (!org) throw new Error(`${src} is not a Salesforce org address.`);
  assertBriefOrg(lane, `https://${org.host}/`);
  if (!siteCheck(`https://${org.host}/lightning/page/home`).allowed) throw new SiteBlocked(siteRefusal(`https://${org.host}`, siteCheck(`https://${org.host}/lightning/page/home`).reason));
  if (S.managed.orgSetupReading === false) {
    throw new Error('Reading org setup is turned off by your organization\'s policy. Read the page itself instead (browser_snapshot, browser_options).');
  }
  if (!S.orgConsent[orgKeyOf(org)]) {
    throw new Error(`The user has not allowed Claude to read the setup of ${org.host} (fields, picklists, layouts). Ask them to allow it: extension popup > Control > "Let Claude read this org's setup". Until then, read the page itself (browser_snapshot, browser_options).`);
  }
  return org;
}
const apiVersions = new Map(); // host -> 'v68.0'
async function apiVersion(host) {
  if (apiVersions.has(host)) return apiVersions.get(host);
  let v = null;
  try {
    const r = await fetch(`https://${host}/services/data/`, { credentials: 'include' });
    const list = await r.json();
    if (Array.isArray(list) && list.length) v = `v${list[list.length - 1].version}`;
  } catch { /* fall back below */ }
  if (!v) {
    for (const n of [70, 69, 68, 67, 66, 65, 64, 62, 60, 58]) {
      const r = await fetch(`https://${host}/services/data/v${n}.0/ui-api/object-info/User`, { credentials: 'include' }).catch(() => null);
      if (r && r.status !== 404) { v = `v${n}.0`; break; }
    }
  }
  v = v || 'v62.0';
  apiVersions.set(host, v);
  return v;
}
// One GET. Returns { status, body, errorCode, mode } where mode is
// 'api' (answered), 'no-api-access' (user lacks API Enabled) or 'cannot'
// (this user may not see that item: an answer, not a failure).
async function uiApiGet(host, path) {
  if (!UIAPI_PATHS.some((re) => re.test(path))) throw new Error(`not an allowed read-only UI API path: ${path}`);
  const v = await apiVersion(host);
  const r = await withTimeout(fetch(`https://${host}/services/data/${v}/${path}`, { credentials: 'include', headers: { Accept: 'application/json' } }), 30_000, `UI API ${path} timed out`);
  let body = null;
  try { body = await r.json(); } catch { /* not JSON */ }
  const err = Array.isArray(body) ? body[0] : null;
  const errorCode = err?.errorCode;
  const mode = r.ok ? 'api' : errorCode === 'API_DISABLED_FOR_ORG' ? 'no-api-access' : [400, 403, 404].includes(r.status) ? 'cannot' : 'error';
  return { status: r.status, version: v, mode, ...(r.ok ? { body } : { errorCode, message: err?.message || `HTTP ${r.status}` }) };
}

// A controlled tab that moves onto a blocked page (link, redirect, Lightning
// in-app navigation): stop capturing its console and network.
async function onTabUrl(details) {
  if (details.frameId !== 0) return;
  await ready;
  if (!S.controlled[details.tabId] || siteCheckFor(details.tabId, details.url).allowed) return;
  // A command is running on the tab (e.g. navigating away from the blocked
  // page; App Builder changes its URL while it loads): detaching now would
  // hide a "Leave site?" dialog from it. handle() detaches when it ends.
  if (runs.has(details.tabId)) return;
  if (dbg.get(details.tabId)?.attached && !dbg.get(details.tabId)?.dialog) await detach(details.tabId).catch(() => {});
}
chrome.webNavigation.onCommitted.addListener(onTabUrl);
chrome.webNavigation.onHistoryStateUpdated.addListener(onTabUrl);

chrome.runtime.onStartup.addListener(() => {
  chrome.storage.local.remove(TAB_KEYS);
  Object.assign(S, { controlled: {}, owner: {}, lanes: {}, groups: {} });
});

// ---------------------------------------------------------------------------
// hub connection
// ---------------------------------------------------------------------------
const conn = { ws: null, connected: false, retryMs: 1000, pingTimer: null, retryTimer: null, lastError: null };

function browserName() {
  const brands = navigator.userAgentData?.brands?.map((b) => b.brand) || [];
  if (navigator.brave) return 'Brave';
  for (const b of ['Microsoft Edge', 'Google Chrome', 'Opera', 'Vivaldi']) if (brands.includes(b)) return b;
  return brands.find((b) => !/Not.?A.?Brand|Chromium/i.test(b)) || 'Chromium';
}

async function connect() {
  await ready;
  if (conn.ws && conn.ws.readyState <= 1) return;
  clearTimeout(conn.retryTimer);
  let ws;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${S.port}/ext`);
  } catch (e) { conn.lastError = String(e); scheduleReconnect(); return; }
  conn.ws = ws;
  ws.onopen = () => {
    conn.connected = true;
    conn.retryMs = 1000;
    conn.lastError = null;
    ws.send(JSON.stringify({
      type: 'hello', role: 'extension', browser: browserName(),
      version: chrome.runtime.getManifest().version, userAgent: navigator.userAgent,
    }));
    clearInterval(conn.pingTimer);
    conn.pingTimer = setInterval(() => { if (ws.readyState === 1) ws.send('{"type":"ping"}'); }, PING_MS);
    updateBadge();
  };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'cancel') { cancelRequest(msg.id); return; }
    if (msg.type === 'ext-response') { const p = hubCalls.get(msg.id); if (p) { hubCalls.delete(msg.id); if (msg.error) p.reject(new Error(msg.error)); else p.resolve(msg.result); } return; }
    // the hub saw a session disconnect
    if (msg.type === 'session-end') { endLane(String(msg.session), { why: msg.reason || 'the session disconnected' }).catch(() => {}); return; }
    // sessions connected to the hub right now: end lanes of sessions that are gone
    // (e.g. the hub process itself exited and another session took over)
    if (msg.type === 'sessions') { endMissingLanes(msg.live || []).catch(() => {}); return; }
    if (msg.type !== 'request') return;
    handle(msg.method, msg.params || {}, msg.id).then(
      (result) => send({ type: 'response', id: msg.id, result }),
      (err) => send({ type: 'response', id: msg.id, error: { message: err?.message || String(err) } }),
    );
  };
  ws.onclose = () => {
    if (conn.ws === ws) { conn.ws = null; conn.connected = false; }
    clearInterval(conn.pingTimer);
    updateBadge();
    scheduleReconnect();
  };
  ws.onerror = () => { conn.lastError = `hub not reachable on 127.0.0.1:${S.port}`; };
}
// Ask the hub (MCP server) to do something for the popup, e.g. debug logs.
const hubCalls = new Map();
function hubCall(method, params, timeoutMs = 120_000) {
  if (conn.ws?.readyState !== 1) return Promise.reject(new Error('not connected to the Claude MCP server (it runs while Claude Code has the browser server loaded)'));
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { hubCalls.delete(id); reject(new Error('the MCP server did not answer')); }, timeoutMs);
    hubCalls.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
    send({ type: 'ext-request', id, method, params });
  });
}
function send(obj) {
  if (conn.ws?.readyState === 1) conn.ws.send(JSON.stringify(obj));
}
function scheduleReconnect() {
  clearTimeout(conn.retryTimer);
  conn.retryTimer = setTimeout(connect, conn.retryMs);
  conn.retryMs = Math.min(conn.retryMs * 2, 15_000);
}
function updateBadge() {
  const waiting = Object.values(S.approvals || {}).some((a) => a.status === 'pending' && Date.now() - a.at < 10 * 60_000);
  const text = waiting ? '?' : S.paused ? '||' : conn.connected ? 'on' : '';
  chrome.action.setBadgeText({ text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: waiting ? '#c62828' : S.paused ? '#888' : '#d97757' }).catch(() => {});
  if (waiting) chrome.action.setTitle({ title: 'SF Test Bridge: Claude is waiting for your approval' }).catch(() => {});
  else chrome.action.setTitle({ title: 'SF Test Bridge' }).catch(() => {});
}

chrome.alarms.create('cbb-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'cbb-keepalive') connect(); });
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();

// ---------------------------------------------------------------------------
// tab ownership
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// lanes (one per Claude session)
// ---------------------------------------------------------------------------
const LANE_COLORS = ['orange', 'blue', 'green', 'purple', 'cyan', 'pink', 'yellow', 'red', 'grey'];
// The session a command comes from (sent by the MCP server as __session).
// Commands without one (older MCP servers) share the lane "local".
function laneOf(params) {
  const s = params?.__session;
  const id = String(s?.id || 'local');
  let lane = S.lanes[id];
  if (!lane) {
    const used = new Set(Object.values(S.lanes).map((l) => l.color));
    lane = S.lanes[id] = {
      id, label: String(s?.label || 'Claude').slice(0, 40), keep: s ? !!s.keep : true, agent: !!s?.agent,
      lastTabId: null, windowId: null, color: LANE_COLORS.find((c) => !used.has(c)) || 'grey', since: Date.now(),
      ...(s?.agent && S.defaultMode === 'plan' ? { mode: PlanMode.makeMode('plan', 'user', 'new sessions start in plan mode (extension settings)') } : {}),
      ...(s?.agent && S.defaultMode === 'guided' ? { mode: PlanMode.makeMode('guided', 'user', 'new sessions start in guided mode (extension settings)') } : {}),
      ...(s?.agent && S.defaultMode === 'free' ? { mode: PlanMode.makeMode('free', 'user', 'new sessions start in free walk (extension settings)') } : {}),
    };
    // A guided session that ended itself (or went idle) comes back guided:
    // ending the session is no way out of guided mode.
    if (S.guidedKeep[id]) { lane.mode = S.guidedKeep[id]; delete S.guidedKeep[id]; }
  }
  lane.lastSeen = Date.now();
  return lane;
}

// ---------------------------------------------------------------------------
// briefs (AI agent sessions)
// ---------------------------------------------------------------------------
class BriefRequired extends Error {}
// A session in plan mode tried to act outside its plan (planmode.js).
class PlanModeOnly extends Error {}
// A session in guided mode tried to act on the page (guided.js).
class GuidedOnly extends Error {}
// Commands that change data or the page need a brief with data: "write".
// verb: a destructive action word (Delete, Mass Update, ...) when it is one.
function requireWrite(params, what, verb = null) {
  const lane = laneOf(params);
  if (!lane.agent) return;
  // free walk (turned on by the user): no brief outside Salesforce; a
  // destructive action (Delete, Merge, ...) still waits for the user's approval
  const here = params.__tabUrl || '';
  if (PlanMode.freeWalk(lane, here, SitePolicy.orgInfo)) {
    if (verb) assertApproved(lane, what, verb, here);
    return;
  }
  if (!lane.brief) {
    throw new BriefRequired(`${what} changes data or the page, so it needs a brief first: call browser_brief with org, target, expected and data: "write", as agreed with the user (instructions, section 5). Reading needs no brief.`);
  }
  if (lane.brief.data !== 'write') {
    throw new BriefRequired(`${what} changes data or the page, but this session's brief is read-only. Ask the user; if they agree, call browser_brief again with data: "write".`);
  }
  const url = params.__tabUrl || lane.brief.org;
  assertProductionWrite(url, what);
  if (verb) assertApproved(lane, what, verb, url);
}
// Destructive actions: need the user's approval in the popup (any org).
const DESTRUCTIVE = /^(delete|mass delete|mass update|change owner|merge|convert)\b/i;
class ApprovalNeeded extends Error {}
const APPROVAL_MS = 2 * 60_000;
const saveApprovals = () => chrome.storage.session.set({ approvals: S.approvals }).catch(() => {});
// Production: writes only while the user allows them for that org (popup).
function assertProductionWrite(url, what) {
  const o = orgTypeOf(url);
  if (!o || o.type !== 'production') return;
  if (S.managed.productionWrites === 'never') {
    throw new BriefRequired(`${o.host} is a production org and your organization's policy does not allow Claude to change anything there. ${what} was not done.`);
  }
  const grant = S.prodWrites[o.key];
  if (grant && grant.until > Date.now()) return;
  throw new BriefRequired(`${o.host} is a production org (${o.source}), so it is read-only for Claude. ${what} was not done. If the user wants this, they can allow writes in this org for a limited time: extension popup > Control > "Allow writes in production". If the org is not production, they can correct its type there.`);
}
// Approval per (session, action verb, page) for 2 minutes after the user approves.
function assertApproved(lane, what, verb, url) {
  const key = `${lane.id}|${verb.toLowerCase()}|${url}`;
  const a = Object.values(S.approvals).find((x) => x.key === key);
  const now = Date.now();
  if (a?.status === 'approved' && now - a.decidedAt < APPROVAL_MS) return;
  if (a?.status === 'denied' && now - a.decidedAt < APPROVAL_MS) throw new ApprovalNeeded(`The user denied ${what} on this page. Do not try again unless they ask.`);
  if (a?.status === 'pending' && now - a.at < 10 * 60_000) throw new ApprovalNeeded(`Still waiting for the user's approval of ${what}. Ask them to click Approve (or Deny) in the SF Test Bridge popup, then repeat the same call.`);
  const id = crypto.randomUUID();
  for (const [k, x] of Object.entries(S.approvals)) if (x.key === key || now - x.at > 30 * 60_000) delete S.approvals[k];
  S.approvals[id] = { id, key, session: lane.label, what, verb, url, at: now, status: 'pending' };
  saveApprovals();
  updateBadge();
  throw new ApprovalNeeded(`${what} is destructive, so it needs the user's approval: ask them to click Approve in the SF Test Bridge popup (Control tab), then repeat the same call. The approval covers "${verb}" on this page for 2 minutes. Nothing was done.`);
}

// With a brief, the lane stays in the brief's org.
function assertBriefOrg(lane, url) {
  if (!lane.brief || !url || /^about:(blank|srcdoc)/.test(url)) return;
  // free walk: sites outside Salesforce are not another org (other Salesforce orgs still are)
  if (PlanMode.freeWalk(lane, url, SitePolicy.orgInfo)) return;
  if (!SitePolicy.sameOrg(lane.brief.org, url)) {
    let host = url;
    try { host = new URL(url).hostname; } catch { /* keep url */ }
    throw new BriefRequired(`${host} is outside this session's brief (org ${new URL(lane.brief.org).hostname}). Stay in that org, or agree a new brief with the user and call browser_brief again.`);
  }
}
// Clicking these (or running these record actions) changes data, or
// commits a form or flow step. Edit, New, Clone etc. only open a form: the
// Save / Next that commits it is caught here.
const WRITE_CLICK = /^(save|save & new|submit|delete|confirm|approve|reject|recall|convert|merge|change owner|mark .*\b(complete|current)|close case|send|finish|next|done|ok|yes|apply|remove|mass\b|update|follow|unfollow|lock|unlock)\b/i;
// Keys that only move around.
const NAV_KEYS = /^((Shift\+)?Tab|Escape|Arrow(Up|Down|Left|Right)|PageUp|PageDown|Home|End)$/i;
const laneName = (id) => S.lanes[id]?.label || 'another session';
const ownTabs = (laneId) => Object.keys(S.controlled).map(Number).filter((t) => S.owner[t] === laneId);
const laneBusy = (laneId) => ownTabs(laneId).some((t) => runs.get(t) && !runs.get(t).cancelled);

// End a lane: stop its running commands, then release its tabs (they stay
// open, ungrouped, and Claude can no longer act on them) or close them.
async function endLane(laneId, { closeTabs = S.closeOnEnd, why = '' } = {}) {
  await ready;
  const lane = S.lanes[laneId];
  const tabs = ownTabs(laneId);
  for (const t of tabs) { const r = runs.get(t); if (r && !r.cancelled) r.cancelled = `the session ended (${why})`; }
  const closed = [];
  const released = [];
  for (const t of tabs) {
    // guided mode: the text in the form is the user's own, so such a tab stays open
    if (closeTabs && (await removeTab(t, { discard: !isGuided(lane) })).closed) { closed.push(t); continue; }
    await releaseTab(t).catch(() => {});
    await chrome.tabs.ungroup(t).catch(() => {});
    released.push(t);
  }
  delete S.lanes[laneId];
  if (isGuided(lane) && why !== 'ended by the user') S.guidedKeep[laneId] = lane.mode;
  for (const [k, m] of Object.entries(S.guidedKeep)) if (Date.now() - Date.parse(m.since || 0) > 7 * 86_400_000) delete S.guidedKeep[k];
  for (const k of Object.keys(S.groups)) if (k.endsWith(`|${laneId}`)) delete S.groups[k];
  await saveSession();
  return { session: lane?.label || laneId, ended: true, why, closedTabs: closed, releasedTabs: released };
}
async function endMissingLanes(live) {
  const alive = new Set(live.map(String));
  for (const [id, l] of Object.entries(S.lanes)) if (!alive.has(id) && !l.keep) await endLane(id, { why: 'the session is no longer connected' });
}
// idle lanes (a session that died without the hub noticing, a forgotten CLI lane)
chrome.alarms.create('cbb-lanes', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(async (a) => {
  if (a.name !== 'cbb-lanes') return;
  await ready;
  if (!(S.laneIdleMin > 0)) return;
  for (const [id, l] of Object.entries(S.lanes)) {
    const idleMin = (Date.now() - (l.lastSeen || l.since || 0)) / 60_000;
    if (idleMin >= S.laneIdleMin && !laneBusy(id)) await endLane(id, { why: `idle for ${Math.round(idleMin)} minutes` }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// tab ownership
// ---------------------------------------------------------------------------
async function controlTab(tabId, how, laneId) {
  S.controlled[tabId] = how;
  if (laneId) { S.owner[tabId] = laneId; if (S.lanes[laneId]) S.lanes[laneId].lastTabId = tabId; }
  await saveSession();
}
function forgetTab(tabId) {
  delete S.controlled[tabId];
  delete S.owner[tabId];
  for (const l of Object.values(S.lanes)) if (l.lastTabId === tabId) l.lastTabId = null;
}
async function releaseTab(tabId) {
  forgetTab(tabId);
  await saveSession();
  await detach(tabId);
}
// Close a tab. With unsaved text in a form Chrome asks "Leave site?" first; the
// bridge must still be attached to see and answer that, so the tab is released
// only afterwards. discard: false keeps the tab (and what was typed) instead.
async function removeTab(tabId, { discard = true } = {}) {
  let done = false;
  let unsaved = false;
  chrome.tabs.remove(tabId).then(() => { done = true; }, () => { done = true; });
  for (const t0 = Date.now(); !done && Date.now() - t0 < 8000;) {
    const d = dbg.get(tabId);
    if (d?.attached && d.dialog?.type === 'beforeunload') {
      unsaved = true;
      d.dialog = null;
      await withTimeoutFn(chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', { accept: discard }), 4000, () => 'timed out').catch(() => {});
      if (!discard) break;
    }
    await sleep(50);
  }
  const closed = !(await chrome.tabs.get(tabId).catch(() => null));
  await releaseTab(tabId).catch(() => {});
  return { closed, unsaved };
}
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  dbg.delete(tabId);
  if (S.controlled[tabId]) { forgetTab(tabId); saveSession(); }
});
// New tabs / popups opened by a controlled tab (target=_blank, window.open,
// SSO popups) become controllable too, in the same lane.
chrome.tabs.onCreated.addListener(async (tab) => {
  await ready;
  if (tab.openerTabId != null && S.controlled[tab.openerTabId]) {
    S.controlled[tab.id] = 'child';
    const owner = S.owner[tab.openerTabId];
    if (owner) S.owner[tab.id] = owner;
    saveSession();
    addToGroup(tab, owner).catch(() => {});
  }
});
chrome.windows.onRemoved.addListener(async (windowId) => {
  await ready;
  for (const l of Object.values(S.lanes)) if (l.windowId === windowId) l.windowId = null;
  for (const k of Object.keys(S.groups)) if (k.startsWith(`${windowId}|`)) delete S.groups[k];
  saveSession();
});

// One tab group per lane and window: "Claude · <session label>".
async function addToGroup(tab, laneId) {
  if (!chrome.tabGroups) return;
  const win = await chrome.windows.get(tab.windowId);
  if (win.type !== 'normal') return;
  const key = `${tab.windowId}|${laneId || ''}`;
  let groupId = S.groups[key];
  if (groupId != null) {
    try { await chrome.tabGroups.get(groupId); } catch { groupId = null; }
  }
  groupId = await chrome.tabs.group({ tabIds: [tab.id], ...(groupId != null ? { groupId } : { createProperties: { windowId: tab.windowId } }) });
  S.groups[key] = groupId;
  const lane = S.lanes[laneId];
  await chrome.tabGroups.update(groupId, { title: lane ? `Claude · ${lane.label}` : 'Claude', color: lane?.color || 'orange' });
  await saveSession();
}

// anySite: also return a tab that is on a blocked page (only for leaving it:
// browser_close, browser_navigate to an allowed URL or back).
async function tabFor(params, { anySite = false } = {}) {
  await ready;
  if (S.paused) throw new Error('SF Test Bridge is paused by the user (extension popup). Ask the user to resume it.');
  const lane = laneOf(params);
  let tabId = params.tabId;
  if (tabId == null) {
    // the default tab is always one of this session's own tabs
    const own = ownTabs(lane.id);
    if (lane.lastTabId != null && own.includes(lane.lastTabId)) tabId = lane.lastTabId;
    else if (own.length === 1) tabId = own[0];
    else if (own.length) throw new Error(`Several tabs in this session (${own.join(', ')}); pass tabId.`);
    else {
      const free = Object.keys(S.controlled).map(Number).filter((t) => !S.owner[t]);
      if (free.length === 1) tabId = free[0];
      else throw new Error(free.length ? `This session has no tab yet. Tabs the user shared: ${free.join(', ')}; pass tabId, or call browser_open.` : 'No controlled tab in this session. Call browser_open first, or ask the user to share a tab from the extension popup.');
    }
  }
  tabId = Number(tabId);
  if (!S.controlled[tabId]) {
    throw new Error(`Tab ${tabId} is not controlled by Claude. Only tabs opened with browser_open (or shared by the user via the extension popup) can be used.`);
  }
  const owner = S.owner[tabId];
  if (owner && owner !== lane.id) {
    throw new Error(`Tab ${tabId} belongs to another Claude session ("${laneName(owner)}"). Each session works on its own tabs so they do not get in each other's way: open your own with browser_open.`);
  }
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch { await releaseTab(tabId); throw new Error(`Tab ${tabId} no longer exists.`); }
  if (!owner) { S.owner[tabId] = lane.id; addToGroup(tab, lane.id).catch(() => {}); } // claim a tab the user shared
  lane.lastTabId = tabId;
  saveSession();
  if (!anySite) {
    assertSite(tab.url || tab.pendingUrl, lane);
    // guided mode: the user goes where they decide (no site or org limit on reading)
    if (!isGuided(lane)) assertBriefOrg(lane, tab.url || tab.pendingUrl);
  }
  return tab;
}

// ---------------------------------------------------------------------------
// debugger (CDP)
// ---------------------------------------------------------------------------
const dbg = new Map(); // tabId -> session record

function dbgRec(tabId) {
  let d = dbg.get(tabId);
  if (!d) {
    d = { attached: false, attaching: null, console: [], consoleSeq: 0, network: new Map(), netSeq: 0, inflight: new Map(), dialog: null, cdpUnavailable: null };
    dbg.set(tabId, d);
  }
  return d;
}
// Another extension's frame cuts the debugger off (foreignframes.js). Take such
// frames out of the tab; give up after FOREIGN_ROUNDS on one page (they keep
// coming back). Not in guided mode: the user works that page themselves.
const FOREIGN_ROUNDS = 3;
// narrower than this, Lightning hides actions and tabs in "More" menus
const MIN_WIDTH = 1280;
// Only for a window the bridge has just opened: the user's windows stay as they are.
async function widenWindow(w) {
  if (w.width >= MIN_WIDTH) return;
  for (const width of [1440, MIN_WIDTH]) { // too wide for a small screen: Chrome refuses the bounds
    if (await chrome.windows.update(w.id, { left: 0, top: 0, width }).then((u) => u.width >= MIN_WIDTH, () => false)) return;
  }
  await chrome.windows.update(w.id, { state: 'maximized' }).catch(() => {});
}
async function clearForeignFrames(tabId) {
  const d = dbgRec(tabId);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !S.controlled[tabId] || isGuided(S.lanes[S.owner[tabId]] || {})) return false;
  const page = String(tab.url || '').split(/[?#]/)[0];
  if (d.foreign?.page !== page) d.foreign = { page, rounds: 0, ids: d.foreign?.ids || [], told: false };
  if (d.foreign.rounds >= FOREIGN_ROUNDS) return false;
  const all = (await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)) || [];
  const frameIds = all.filter((f) => siteCheckFor(tabId, f.url).allowed).map((f) => f.frameId);
  if (!frameIds.length) return false;
  const res = await withTimeoutFn(chrome.scripting.executeScript({ target: { tabId, frameIds }, func: removeForeignFrames, args: [chrome.runtime.id] }), 5000, () => 'timed out').catch(() => []);
  const ids = res.flatMap((r) => r?.result || []);
  if (!ids.length) return false;
  d.foreign.rounds++;
  d.foreign.ids = [...new Set([...d.foreign.ids, ...ids])];
  d.attached = false;
  await sleep(100);
  return true;
}
const BLOCKED_HELP = 'Console, network, server-reply and stall detection are off on this page, and screenshots use the visible tab. Fix: turn that extension off for this site, or use a separate browser profile for testing.';
// What the agent and browser_doctor should know about the debugger on a tab.
function debuggerNote(tabId) {
  const d = dbg.get(tabId);
  if (!d) return null;
  const ids = d.foreign?.ids?.length ? ` (extension id ${d.foreign.ids.join(', ')}, see chrome://extensions)` : '';
  if (!d.attached && d.cdpUnavailable) {
    return BLOCKED_RE.test(d.cdpUnavailable)
      ? `debugger blocked: another extension's frame is on this page${ids}. ${BLOCKED_HELP}`
      : `debugger unavailable: ${d.cdpUnavailable}`;
  }
  return ids ? `removed another extension's frame from this tab because it cut the debugger off${ids}; a reload brings it back. Turn that extension off for this site to avoid this.` : null;
}
async function attach(tabId) {
  const d = dbgRec(tabId);
  if (d.attached) return d;
  if (d.attaching) { await d.attaching; return d; }
  const connect1 = async () => {
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
    } catch (e) {
      if (!/already attached/i.test(e.message)) throw e;
    }
    d.attached = true;
    d.cdpUnavailable = null;
    d.stalled = null;
    const t = { tabId };
    // Runtime.enable does not answer while the page is blocked (e.g. by a
    // JavaScript dialog that opened before the bridge attached): never wait forever.
    const hung = [];
    await Promise.all([
      ['Page.enable'], ['Runtime.enable'], ['Log.enable'], ['Network.enable', { maxPostDataSize: 0 }],
    ].map(([m, prm]) => withTimeoutFn(chrome.debugger.sendCommand(t, m, prm), 4000, () => `${m} timed out`).catch((e) => {
      if (/timed out/.test(e.message)) hung.push(m); else throw e;
    })));
    if (hung.length) d.stalled = `${hung.join(', ')} did not answer`;
    // Make the page believe it has focus even if the window is in the background.
    await withTimeoutFn(chrome.debugger.sendCommand(t, 'Emulation.setFocusEmulationEnabled', { enabled: true }), 3000, () => 'focus emulation timed out').catch(() => {});
  };
  d.attaching = connect1().catch(async (e) => {
    d.attached = false;
    if (!BLOCKED_RE.test(e.message) || !(await clearForeignFrames(tabId))) throw e;
    await connect1();
  });
  try { await d.attaching; } catch (e) { d.cdpUnavailable = e.message; throw e; } finally { d.attaching = null; }
  return d;
}
async function detach(tabId) {
  const d = dbg.get(tabId);
  if (d?.attached) { d.attached = false; await chrome.debugger.detach({ tabId }).catch(() => {}); }
}
async function canCdp(tabId) {
  try { await withTimeoutFn(attach(tabId), 8000, () => 'attach timed out'); return true; } catch { return false; }
}
// The bridge only works inside sessions the user already has. It never reads
// cookies or credentials, so these CDP methods are refused outright.
const FORBIDDEN_CDP = /^(Network\.(getCookies|getAllCookies|setCookie|setCookies|deleteCookies|clearBrowserCookies)|Storage\.(getCookies|setCookies|clearCookies|clearDataForOrigin)|Security\.)/;
const PASSWORD_REFUSAL = 'Refused: the browser bridge never types into password fields or performs logins. Log in yourself in the browser; Claude then works inside that session.';

async function cdp(tabId, method, params = {}, timeoutMs = 15_000) {
  if (FORBIDDEN_CDP.test(method)) throw new Error(`Refused: ${method} is blocked (the bridge never accesses cookies or credentials).`);
  checkRun(tabId);
  await attach(tabId);
  // The dialog note is built when the timeout fires (a dialog often opens
  // during the command, e.g. beforeunload during Page.navigate).
  const send = () => withTimeoutFn(chrome.debugger.sendCommand({ tabId }, method, params), timeoutMs, () => `${method} timed out after ${timeoutMs}ms${dialogNote(tabId)}`);
  try {
    return await send();
  } catch (e) {
    if (!BLOCKED_RE.test(e.message)) throw e;
    dbgRec(tabId).attached = false;
    if (!(await clearForeignFrames(tabId))) { dbgRec(tabId).cdpUnavailable = e.message; throw e; }
    await attach(tabId);
    return send(); // the refused command did not run, so it is safe to send again
  }
}
const withTimeoutFn = (p, ms, msgFn) => {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(msgFn())), ms); })]).finally(() => clearTimeout(t));
};
function dialogNote(tabId) {
  const dl = dbg.get(tabId)?.dialog;
  return dl ? ` (a JavaScript ${dl.type} dialog is open${dl.message ? `: "${dl.message}"` : ''} - use browser_dialog)` : '';
}

// ---------------------------------------------------------------------------
// per-tab run tracking: current step, watchdog, cancellation
// ---------------------------------------------------------------------------
// One command runs per tab at a time. Each records the step it is on, so a
// call that stops answering can say where it stopped. A command that was
// abandoned (watchdog fired, hub gave up, or a newer command for the same tab
// arrived) is cancelled: its next CDP/content-script call throws instead of
// acting on the page minutes later.
const listRead = new Set(); // tabs where a dropdown was read and closed, and nothing acted on the page since
const runs = new Map(); // tabId -> {id, method, step, stepAt, started, cancelled}
let runSeq = 0;
class Cancelled extends Error {}
function checkRun(tabId) {
  const r = runs.get(tabId);
  if (r?.cancelled) throw new Cancelled(`command ${r.method} was cancelled (${r.cancelled})`);
}
// Where a command's time went, per kind of step (names and seconds left out).
function endPhase(r) {
  const k = r.step.replace(/ to https?:.*$|\s*[("].*$/, '');
  r.phases[k] = (r.phases[k] || 0) + Date.now() - r.stepAt;
}
// The last ms went to making sure, not to Salesforce: the page was already quiet
// or complete, or the bridge went on without the quiet it had waited for.
function ownWait(tabId, ms) {
  const r = runs.get(tabId);
  ms = Math.min(ms, r ? Date.now() - r.stepAt : 0);
  if (ms <= 0) return;
  r.phases['making sure the page is ready'] = (r.phases['making sure the page is ready'] || 0) + ms;
  r.stepAt += ms;
}
function step(tabId, what) {
  const r = runs.get(tabId);
  if (r) { endPhase(r); r.step = what; r.stepAt = Date.now(); }
  checkRun(tabId);
}
const DIALOG_OK = new Set(['dialog', 'status', 'tabs', 'console', 'network', 'close', 'reload', 'open', 'cancel']);
class TabBlocked extends Error {}
function blockedError(tabId, r) {
  const dl = dbg.get(tabId)?.dialog;
  const kind = dl.type === 'beforeunload' ? 'beforeunload ("Leave site? Changes you made may not be saved")' : dl.type;
  return new TabBlocked(`tab blocked by a JavaScript ${kind} dialog${dl.message ? ` "${dl.message}"` : ''}${r ? ` while ${r.step || 'starting'}` : ''}. `
    + 'The page cannot run anything until it is answered: call browser_dialog (accept:true leaves/discards, accept:false stays)'
    + `${dl.type === 'beforeunload' ? ', or pass onBeforeUnload to browser_navigate' : ''}.`);
}

chrome.debugger.onDetach.addListener((src, reason) => {
  const d = dbg.get(src.tabId);
  if (d) { d.attached = false; d.inflight.clear(); if (reason === 'canceled_by_user') d.cdpUnavailable = 'debugger detached by user'; }
  // The tab is still there: another extension's frame may have cut us off. Get
  // back at once, so the next save's reply is still captured.
  if (d && reason === 'target_closed') {
    setTimeout(async () => { if (await clearForeignFrames(src.tabId)) await attach(src.tabId).catch(() => {}); }, 50);
  }
});

function pushCapped(arr, item, cap) { arr.push(item); if (arr.length > cap) arr.splice(0, arr.length - cap); }
function argText(a) {
  if (a.type === 'string') return a.value;
  if ('value' in a) return JSON.stringify(a.value);
  return a.unserializableValue || a.description || a.type;
}

chrome.debugger.onEvent.addListener((src, method, p) => {
  const d = dbg.get(src.tabId);
  if (!d) return;
  switch (method) {
    case 'Runtime.consoleAPICalled': {
      const frame = p.stackTrace?.callFrames?.[0];
      pushCapped(d.console, {
        seq: ++d.consoleSeq, time: Date.now(), level: p.type === 'warn' ? 'warning' : p.type,
        text: (p.args || []).map(argText).join(' ').slice(0, 2000),
        source: frame ? `${frame.url}:${frame.lineNumber + 1}` : undefined,
      }, CONSOLE_CAP);
      break;
    }
    case 'Runtime.exceptionThrown': {
      const ex = p.exceptionDetails;
      pushCapped(d.console, {
        seq: ++d.consoleSeq, time: Date.now(), level: 'error', exception: true,
        text: (ex.exception?.description || ex.text || 'exception').slice(0, 2000),
        source: ex.url ? `${ex.url}:${ex.lineNumber + 1}` : undefined,
      }, CONSOLE_CAP);
      break;
    }
    case 'Log.entryAdded': {
      const e = p.entry;
      pushCapped(d.console, {
        seq: ++d.consoleSeq, time: Date.now(), level: e.level === 'verbose' ? 'debug' : e.level,
        text: e.text.slice(0, 2000), source: e.url,
      }, CONSOLE_CAP);
      break;
    }
    case 'Page.frameNavigated':
      if (!p.frame.parentId) {
        pushCapped(d.console, { seq: ++d.consoleSeq, time: Date.now(), level: 'info', text: `[navigated] ${p.frame.url}` }, CONSOLE_CAP);
      }
      break;
    case 'Page.javascriptDialogOpening':
      d.dialog = { type: p.type, message: p.message, defaultPrompt: p.defaultPrompt, url: p.url };
      break;
    case 'Page.javascriptDialogClosed':
      d.dialog = null;
      break;
    case 'Network.requestWillBeSent': {
      const r = {
        seq: ++d.netSeq, id: p.requestId, time: Date.now(), method: p.request.method, url: p.request.url,
        type: p.type, status: null, ok: null,
      };
      if (p.redirectResponse) {
        const prev = d.network.get(p.requestId);
        if (prev) { prev.status = p.redirectResponse.status; prev.ok = true; prev.redirected = true; d.network.delete(p.requestId); d.network.set(`${p.requestId}#${prev.seq}`, prev); }
      }
      d.network.set(p.requestId, r);
      if (!isLongLived(r) && !NOISE_URL.test(r.url)) d.lastNet = Date.now();
      if (d.network.size > NETWORK_CAP) d.network.delete(d.network.keys().next().value);
      if (!isLongLived(r) && !NOISE_URL.test(r.url)) d.inflight.set(p.requestId, Date.now());
      break;
    }
    case 'Network.responseReceived': {
      const r = d.network.get(p.requestId);
      // an endless answer: what it brings shows as changes of the page
      if (/event-stream|ndjson|x-mixed-replace/i.test(p.response.mimeType || '')) { d.inflight.delete(p.requestId); requestEnded(); }
      if (r) { r.status = p.response.status; r.statusText = p.response.statusText; r.mimeType = p.response.mimeType; r.ok = p.response.status < 400; }
      break;
    }
    case 'Network.loadingFinished': {
      const r = d.network.get(p.requestId);
      if (r) { r.done = true; r.durationMs = Date.now() - r.time; r.bytes = p.encodedDataLength; }
      if (d.inflight.has(p.requestId)) d.lastNet = Date.now();
      d.inflight.delete(p.requestId);
      requestEnded();
      break;
    }
    case 'Network.loadingFailed': {
      const r = d.network.get(p.requestId);
      if (r) { r.done = true; r.ok = false; r.failed = true; r.errorText = p.errorText; r.canceled = p.canceled; r.blockedReason = p.blockedReason; }
      d.inflight.delete(p.requestId);
      requestEnded();
      break;
    }
  }
});
// Telemetry beacons that fail routinely; still listed by browser_network.
// SetupDomainRolloutServlet: Lightning's probe of the Setup domain, often never answered
const NOISE_URL = /InstrumentationBeacon|SetupDomainRolloutServlet|\/_ui\/common\/request\/servlet|\/csp-report/i;
function isLongLived(r) {
  return r.type === 'EventSource' || r.type === 'WebSocket' || /\/cometd\/|\/longpoll|event-?stream/i.test(r.url);
}

// ---------------------------------------------------------------------------
// waiting
// ---------------------------------------------------------------------------
async function waitForLoad(tabId, timeoutMs = 30_000) {
  const start = Date.now();
  await sleep(150);
  while (Date.now() - start < timeoutMs) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) throw new Error(`tab ${tabId} closed`);
    if (t.status === 'complete') return true;
    if (dbg.get(tabId)?.dialog) return false;
    await sleep(100);
  }
  return false;
}
// browser_steps says what the next step needs (next): { wait: true } when that
// step waits for itself, { header: true } for a record's action buttons,
// { label } for a form field, else a click target. The
// page is ready once that is there and holds still; Lightning keeps fetching for
// seconds more. false: not seen in time, wait for the network as usual.
async function nextReady(tabId, next) {
  if (!next || !dbg.get(tabId)?.attached) return false;
  if (next.wait) return true;
  step(tabId, 'waiting for what the next step needs');
  let seen = 0;
  let since = 0;
  const there = !!(await poll(async () => {
    const at = await (next.header ? callFrame(tabId, 0, 'headerActions', {}).then((a) => a.length) : next.label ? locateFieldOnce(tabId, next.label, next) : locateOnce(tabId, next)).catch(() => null);
    const m = at && await callFrame(tabId, 0, 'modalState').catch(() => null);
    seen = m && (!m.open || m.ready) && !(await spinning(tabId)) ? seen + 1 : 0;
    if (seen === 1) since = Date.now();
    return seen >= 3;
  }, 8000, 200));
  if (there) ownWait(tabId, Date.now() - since);
  return there;
}
// Network idle: no in-flight (non long-poll) request for `quietMs`.
async function waitIdle(tabId, { quietMs = 500, timeoutMs = 5000 } = {}) {
  const d = dbg.get(tabId);
  if (!d?.attached) { await sleep(Math.min(700, timeoutMs)); ownWait(tabId, Math.min(700, timeoutMs)); return false; }
  const start = Date.now();
  let quietSince = Date.now();
  while (Date.now() - start < timeoutMs) {
    const now = Date.now();
    let busy = false;
    for (const [id, t] of d.inflight) {
      if (now - t > 15_000) d.inflight.delete(id); // stuck/long request: ignore
      else busy = true;
    }
    if (busy || d.dialog) quietSince = now;
    else if (now - quietSince >= quietMs) { ownWait(tabId, now - quietSince); return true; }
    await sleep(100);
  }
  ownWait(tabId, Date.now() - start);
  return false;
}

// ---------------------------------------------------------------------------
// content-script calls
// ---------------------------------------------------------------------------
async function inject(tabId, frameIds) {
  await ready;
  if (!frameIds) {
    // never put the content script into a frame on a blocked site
    const all = (await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)) || [];
    if (all.some((f) => !siteCheckFor(tabId, f.url).allowed)) {
      frameIds = all.filter((f) => siteCheckFor(tabId, f.url).allowed).map((f) => f.frameId);
      if (!frameIds.length) return;
    }
  }
  const target = frameIds ? { tabId, frameIds } : { tabId, allFrames: true };
  // Remove a content script left by a previous extension load, then inject.
  const t = (p) => withTimeoutFn(p, 10_000, () => `inject timed out${dialogNote(tabId)}`);
  await t(chrome.scripting.executeScript({
    target, func: (boot) => { if (globalThis.__cbb && globalThis.__cbbBoot !== boot) delete globalThis.__cbb; }, args: [S.boot],
  })).catch(() => {});
  await t(chrome.scripting.executeScript({ target, files: ['guided.js', 'content.js'] }))
    .catch(() => {}); // some frames (chrome-error://, sandboxed) refuse; ignore
  await t(chrome.scripting.executeScript({ target, func: (boot) => { globalThis.__cbbBoot = boot; }, args: [S.boot] })).catch(() => {});
}
// A page blocked by a JavaScript dialog (or a hung renderer) never answers
// executeScript, so every content-script call has its own timeout.
const FRAME_TIMEOUT_MS = 20_000;
async function callFrame(tabId, frameId, method, params = {}) {
  await ready;
  checkRun(tabId);
  const fr = await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => null);
  if (fr && !siteCheckFor(tabId, fr.url).allowed) throw new SiteBlocked(`frame ${frameId}: ${siteRefusal(fr.url, siteCheckFor(tabId, fr.url).reason)}`);
  const run = () => withTimeoutFn(chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func: (m, p, boot) => (globalThis.__cbb && globalThis.__cbbBoot === boot
      ? globalThis.__cbb.call(m, p).then((r) => ({ ok: true, r }), (e) => ({ ok: false, e: String(e?.message || e) }))
      : { missing: true }),
    args: [method, params, S.boot],
  }), params.__timeoutMs || FRAME_TIMEOUT_MS, () => `page did not answer "${method}" in frame ${frameId} within ${params.__timeoutMs || FRAME_TIMEOUT_MS}ms${dialogNote(tabId)}`);
  let [res] = await run();
  checkRun(tabId);
  if (res?.result?.missing) {
    await inject(tabId, [frameId]);
    [res] = await run();
  }
  const out = res?.result;
  if (!out) throw new Error(`could not run in frame ${frameId} (${res?.error?.message || 'no result'})`);
  if (out.missing) throw new Error(`content script could not be injected into frame ${frameId}`);
  if (!out.ok) throw new Error(out.e);
  return out.r;
}
async function frames(tabId) {
  const all = (await chrome.webNavigation.getAllFrames({ tabId })) || [{ frameId: 0, parentFrameId: -1, url: '' }];
  return all
    .filter((f) => f.frameId === 0 || (!f.errorOccurred && /^(https?|file|about):/.test(f.url) && f.url !== 'about:blank' && siteCheckFor(tabId, f.url).allowed))
    .sort((a, b) => (a.frameId === 0 ? -1 : b.frameId === 0 ? 1 : a.frameId - b.frameId));
}
const prefixFor = (frameId) => (frameId ? `f${frameId}` : '');
// True if `method` returns truthy in any frame of the tab.
async function anyFrame(tabId, method, params = {}) {
  for (const f of await frames(tabId)) {
    if (await callFrame(tabId, f.frameId, method, params).catch(() => false)) return true;
  }
  return false;
}
function parseRef(ref) {
  const m = /^(?:f(\d+))?e(\d+)$/.exec(String(ref).trim().replace(/^ref=/, ''));
  if (!m) throw new Error(`bad ref "${ref}" - expected something like "e12" or "f3e12" from browser_snapshot`);
  return { frameId: Number(m[1] || 0), ref: Number(m[2]) };
}

// Resolve {ref|selector|text} to {frameId, params, el} (params uses a numeric ref).
// Auto-wait: Lightning renders lazily, so a target that is not there yet is
// retried until `timeoutMs` (default 5s) before giving up.
// If the target is still missing after a short wait, scroll the page (or the
// open modal) step by step: Lightning only renders sections near the viewport.
async function locate(tabId, target) {
  // a JS path is parsed here, never run (guided.js)
  if (target.jsPath && !target.jsSteps) target = { ...target, jsSteps: GuidedMode.parseJsPath(target.jsPath) };
  const timeoutMs = target.timeoutMs ?? 5000;
  const deadline = Date.now() + timeoutMs;
  const scrollFrom = Date.now() + Math.min(1500, timeoutMs);
  const canScroll = !target.ref && target.scrollToFind !== false && timeoutMs > 0;
  let scrollDone = false;
  let steps = 0;
  step(tabId, `locating ${describeTarget(target)}`);
  for (;;) {
    checkRun(tabId);
    try {
      return await locateOnce(tabId, target);
    } catch (e) {
      if (/^bad ref|give a target/.test(e.message) || e instanceof Cancelled || e instanceof TabBlocked) throw e;
      if (canScroll && !scrollDone && Date.now() > scrollFrom) {
        const r = await scrollStepIn(tabId, target.scope);
        steps++;
        scrollDone = r.atEnd || !r.moved || steps >= 40;
        await waitIdle(tabId, { quietMs: 300, timeoutMs: 2500 });
        continue;
      }
      // not there yet, but the page is still loading: wait for it (wait cycle)
      if (Date.now() > deadline && (await spinning(tabId))) {
        await pollWhileBusy(tabId, async () => !(await spinning(tabId)), 0);
        continue;
      }
      if (Date.now() > deadline) {
        if (steps) e.message += ` (also scrolled ${steps} step(s) to load lazy content)`;
        throw e;
      }
      await sleep(300);
    }
  }
}
async function scrollStepIn(tabId, scope, extra = {}) {
  const inModal = scope !== 'page' && (await callFrame(tabId, 0, 'modalState').catch(() => ({ open: false }))).open;
  return callFrame(tabId, 0, 'scrollStep', { ...extra, inModal }).catch(() => ({ atEnd: true, moved: false }));
}
// Scroll through the whole page so lazily rendered sections exist, then back to top.
async function loadAllContent(tabId, maxSteps = 40) {
  let steps = 0;
  for (; steps < maxSteps; steps++) {
    const r = await scrollStepIn(tabId, 'page');
    await waitIdle(tabId, { quietMs: 300, timeoutMs: 2500 });
    if (r.atEnd || !r.moved) break;
  }
  await scrollStepIn(tabId, 'page', { toTop: true });
  // sections that just came into view are still fetching their data
  await sleep(300);
  await waitIdle(tabId, { quietMs: 800, timeoutMs: 8000 });
  return steps;
}
async function locateOnce(tabId, target) {
  if (target.ref) {
    const { frameId, ref } = parseRef(target.ref);
    const el = await callFrame(tabId, frameId, 'find', { ref, prefix: prefixFor(frameId) });
    if (!el) throw new Error(`ref ${target.ref} is stale or gone. Take a new browser_snapshot.`);
    return { frameId, params: { ref, prefix: prefixFor(frameId) }, el };
  }
  if (!target.selector && !target.text && !target.jsSteps) throw new Error('give a target: ref (from browser_snapshot), selector, jsPath or text');
  const list = target.frame != null ? [{ frameId: Number(target.frame) }] : await frames(tabId);
  let lastErr = null;
  for (const f of list) {
    const el = await callFrame(tabId, f.frameId, 'find', {
      selector: target.selector, text: target.text, jsSteps: target.jsSteps, exact: target.exact, role: target.role,
      scope: target.scope || 'auto', within: target.within, index: target.index, prefix: prefixFor(f.frameId),
    }).catch((e) => { if (/out of range|no section, card/.test(e.message)) lastErr = e; return null; });
    if (el) {
      const { ref } = parseRef(el.ref);
      return { frameId: f.frameId, params: { ref, prefix: prefixFor(f.frameId) }, el };
    }
  }
  if (lastErr) throw lastErr;
  throw new Error(`no element matches ${JSON.stringify(target.jsSteps ? { jsPath: target.jsPath } : target.selector ? { selector: target.selector } : { text: target.text, within: target.within, role: target.role })} in any frame`);
}
const describeTarget = (t) => (t.ref ? `ref ${t.ref}` : t.jsPath ? `jsPath ${String(t.jsPath).slice(0, 120)}` : t.selector ? `selector ${t.selector}` : `"${t.text}"${t.role ? ` (${[].concat(t.role).join('/')})` : ''}`);
const describeEl = (el) => `${el.role} "${el.name || ''}" (${el.ref})`;
// Warn when a text/selector target matched several elements.
const ambiguity = (el, target) => (el?.matchCount > 1 && !target.index
  ? `${el.matchCount} elements match; used #1. Pass index (1-${el.matchCount}) or within (a section/card label) to choose another.`
  : undefined);

// ---------------------------------------------------------------------------
// input via CDP
// ---------------------------------------------------------------------------
const KEYS = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' }, Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 }, Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 }, Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 }, ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 }, ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 }, End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 }, PageDown: { code: 'PageDown', keyCode: 34 },
  Insert: { code: 'Insert', keyCode: 45 },
};
for (let i = 1; i <= 12; i++) KEYS[`F${i}`] = { code: `F${i}`, keyCode: 111 + i };
const KEY_ALIASES = { esc: 'Escape', return: 'Enter', del: 'Delete', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', ' ': 'Space', spacebar: 'Space' };
const MODS = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
const EDIT_COMMANDS = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo', y: 'redo' };

async function pressKey(tabId, combo) {
  const parts = combo.split('+').map((s) => s.trim()).filter(Boolean);
  let keyName = parts.pop() || combo;
  let modifiers = 0;
  for (const m of parts) {
    const bit = MODS[m.toLowerCase()];
    if (!bit) throw new Error(`unknown modifier "${m}" (use Control, Shift, Alt, Meta)`);
    modifiers |= bit;
  }
  keyName = KEY_ALIASES[keyName.toLowerCase()] || keyName;
  let def = KEYS[keyName] || KEYS[keyName[0].toUpperCase() + keyName.slice(1)];
  if (!def) {
    if ([...keyName].length !== 1) throw new Error(`unknown key "${keyName}"`);
    const ch = (modifiers & 8) ? keyName.toUpperCase() : keyName;
    const up = keyName.toUpperCase();
    def = {
      key: ch, code: /[a-z]/i.test(keyName) ? `Key${up}` : /\d/.test(keyName) ? `Digit${keyName}` : '',
      keyCode: /[a-z0-9]/i.test(keyName) ? up.charCodeAt(0) : 0, text: ch,
    };
  }
  const key = def.key || keyName;
  const plainText = (modifiers & 7) ? undefined : def.text;
  const commands = (modifiers & 6) && EDIT_COMMANDS[key.toLowerCase()] ? [EDIT_COMMANDS[key.toLowerCase()]] : undefined;
  const base = { key, code: def.code, windowsVirtualKeyCode: def.keyCode, nativeVirtualKeyCode: def.keyCode, modifiers };
  await cdp(tabId, 'Input.dispatchKeyEvent', { ...base, type: plainText ? 'keyDown' : 'rawKeyDown', text: plainText, unmodifiedText: plainText, commands }, 5000);
  await cdp(tabId, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' }, 5000);
}

async function mouseClick(tabId, x, y, { button = 'left', double = false } = {}) {
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' }, 5000);
  for (let n = 1; n <= (double ? 2 : 1); n++) {
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: button === 'right' ? 2 : 1, clickCount: n }, 5000);
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: n }, 5000);
  }
}

// Coordinates of an element in the top-level viewport (handles nested iframes).
async function pointOf(tabId, loc) {
  if (loc.frameId !== 0) await inject(tabId); // every frame must answer frame-offset queries
  return callFrame(tabId, loc.frameId, 'point', loc.params);
}

// ---------------------------------------------------------------------------
// result reporting
// ---------------------------------------------------------------------------
// Taken at the start of every action. Besides the console/network positions it
// stamps the alerts visible now (content alertsMark), so the action's report
// lists only alerts it produced; older ones go to `staleAlerts`.
const alertEpochs = new Map(); // tabId -> last mark epoch
async function marks(tabId) {
  const d = dbg.get(tabId);
  const epoch = (alertEpochs.get(tabId) || 0) + 1;
  alertEpochs.set(tabId, epoch);
  if (!d?.dialog) await callFrame(tabId, 0, 'alertsMark', { epoch }).catch(() => null);
  return { consoleSeq: d?.consoleSeq || 0, netSeq: d?.netSeq || 0, epoch };
}
async function pageReport(tabId, before, { alerts = true } = {}) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const out = { tabId, title: tab?.title, url: tab?.url };
  const d = dbg.get(tabId);
  if (d?.foreign?.ids.length && !d.foreign.told) { d.foreign.told = true; out.debugger = debuggerNote(tabId); }
  if (d?.dialog) out.dialog = d.dialog;
  if (alerts && !d?.dialog) {
    const a = await callFrame(tabId, 0, 'alerts').catch(() => null);
    if (a?.alerts?.length) out.alerts = a.alerts;
    if (a?.stale?.length) out.staleAlerts = a.stale;
    if (a?.reused?.length) out.reusedAlerts = a.reused;
    if (a?.modal) out.openModal = a.modal;
  }
  if (before && d) {
    const errs = d.console.filter((c) => c.seq > before.consoleSeq && c.level === 'error' && !NOISE_URL.test(c.source || ''));
    if (errs.length) out.newConsoleErrors = errs.slice(-5).map((c) => c.text.slice(0, 300));
    const bad = [...d.network.values()].filter((r) => r.seq > before.netSeq && r.ok === false && !r.canceled && !NOISE_URL.test(r.url));
    if (bad.length) out.failedRequests = bad.slice(-5).map((r) => `${r.method} ${r.status ?? r.errorText} ${r.url.slice(0, 200)}`);
  }
  return out;
}
// Requests this command caused and the page may still be waiting for. Not
// counted: those that ran before it, images, and Salesforce's own bookkeeping.
// (an Aura request names its actions in the URL: all of them must be bookkeeping).
const BACKGROUND_ACTION = /\.(logFingerprint|updateMru|getSystemMessages|getHasSeenAppNavDocked|getDockableActionsList|getSessionTimeoutConfig)$|\.(OnboardingManager|DefenseHook|UnsupportedContainer\w*|AssistantSuggestionsDataProvider|ConversationRuntimeProxy|EvfSdk|Notifications)\./;
function isBackground(url) {
  if (/\/security\/session\/SessionTimeServlet/.test(url)) return true;
  if (!/\/aura\?/.test(url)) return false;
  try {
    const actions = [...new URL(url).searchParams.keys()].filter((k) => k.includes('.') && !/^aura\.(mode|app|context|token)$/.test(k));
    return actions.length > 0 && actions.every((a) => BACKGROUND_ACTION.test(a));
  } catch { return false; }
}
// Trackers and ads on other sites: nothing on the page waits for them.
const TRACKER_HOST = /(^|\.)(google-analytics|googletagmanager|googleadservices|googlesyndication|doubleclick|hotjar|segment|mixpanel|amplitude|sentry|datadoghq|browser-intake-datadoghq|nr-data|newrelic|fullstory|clarity|bugsnag|logrocket|cloudflareinsights|scorecardresearch|criteo|taboola|outbrain|quantserve|heapanalytics|pendo|omtrdc|demdex|adnxs|matomo|plausible)\.[a-z.]{2,8}$|^(bat\.bing\.com|connect\.facebook\.net|px\.ads\.linkedin\.com|analytics\.tiktok\.com|pagead2\..*)$/i;
const isTracker = (url) => { try { return TRACKER_HOST.test(new URL(url).hostname); } catch { return false; } };
function pending(tabId) {
  const d = dbg.get(tabId);
  const since = runs.get(tabId)?.netSeq ?? 0;
  if (!d?.attached) return false;
  for (const [id, t] of d.inflight) {
    const r = d.network.get(id);
    if (r && r.seq > since && Date.now() - t < 15_000 && /^(XHR|Fetch|Document|Script)$/.test(r.type) && !isBackground(r.url) && !isTracker(r.url)) return true;
  }
  return false;
}
// Resolves when they are finished: told by the browser, not polled.
const netWaiters = new Set(); // functions called when a request ends
const requestEnded = () => { for (const f of [...netWaiters]) f(); };
function answered(tabId, maxMs) {
  return new Promise((done) => {
    const end = (v) => { clearTimeout(t); clearInterval(again); netWaiters.delete(look); done(v); };
    const look = () => { if (!pending(tabId) || dbg.get(tabId)?.dialog) end(true); };
    const t = setTimeout(() => end(false), maxMs);
    const again = setInterval(look, 500); // a stuck request stops counting without an event
    netWaiters.add(look);
    look();
  });
}
// A page that was just opened: until the browser says it is loaded, or until it
// has been still for a second (a slow image or advert holds the load back).
async function pageLoaded(tabId, timeoutMs = 30_000) {
  step(tabId, 'waiting for the page to load');
  const t0 = Date.now();
  let loaded = false;
  const load = waitForLoad(tabId, timeoutMs).then((v) => { loaded = true; return v; });
  load.catch(() => { loaded = true; });
  const still = (async () => {
    await sleep(1200);
    while (!loaded && Date.now() - t0 < timeoutMs && !dbg.get(tabId)?.dialog) {
      if (dbg.get(tabId)?.attached && !pending(tabId)) {
        const q = await callFrame(tabId, 0, 'whenQuiet', { ms: 1000, maxMs: 1100, __timeoutMs: 4000 }).catch(() => null);
        if (q?.quiet && !pending(tabId)) return true;
      }
      await sleep(100);
    }
    return load;
  })();
  return Promise.race([load, still]);
}
// Wait until the page is done with what the command started: its requests are
// answered, the page stopped changing (an observer in the page tells), no
// spinner shows and an open modal has its controls.
//   hold  - at least this long: something may start late (typing, hover)
//   leave - title of the modal that a Cancel / Close is closing
async function settle(tabId, timeoutMs = 3000, { quietMs = 250, hold = 400, leave = null } = {}) {
  step(tabId, 'waiting for the page to settle');
  const d = dbg.get(tabId);
  // blind for requests or for changes inside a frame: be more careful
  if (!d?.attached) quietMs = Math.max(quietMs, 700);
  else if (lastTarget.get(tabId)?.loc.frameId) quietMs = Math.max(quietMs, 500);
  const t0 = Date.now();
  const left = () => timeoutMs - (Date.now() - t0);
  let netDone = t0; // since when nothing is pending
  let q = null;
  let fails = 0;
  let wait = Math.max(hold, leave ? 0 : quietMs);
  while (left() > 0 && !d?.dialog) {
    checkRun(tabId);
    if (pending(tabId)) { await answered(tabId, left()); netDone = Date.now(); wait = 150; continue; }
    const closing = leave && Date.now() - t0 < 2000;
    try {
      const maxMs = Math.max(50, Math.min(left(), 600));
      q = await callFrame(tabId, 0, 'whenQuiet', { ms: closing ? 120 : quietMs, hold: wait, maxMs: Math.max(maxMs, wait), leave: closing ? leave : null, __timeoutMs: 8000 });
    } catch (e) {
      if (e instanceof Cancelled || e instanceof TabBlocked || e instanceof SiteBlocked) throw e;
      // the page is being replaced, or it is one no script can run in
      if (++fails > 3) { await waitIdle(tabId, { quietMs: 400, timeoutMs: Math.max(500, left()) }); return; }
      await waitForLoad(tabId, Math.max(200, left()));
      wait = quietMs;
      continue;
    }
    wait = 0;
    if (pending(tabId)) continue;
    // a page that never stops changing (ticker, animation) ends 1 s after the last answer
    if (q.quiet || (q.calm && Date.now() - netDone >= 1000)) {
      ownWait(tabId, Math.min(q.idleMs, Date.now() - netDone));
      if (q.quiet || q.calm) return;
    }
  }
  if (d?.dialog) return;
  // time is up; only what shows on screen still counts: a page or form that is loading, a spinner
  await poll(async () => !/^Loading\b/i.test((await chrome.tabs.get(tabId)).title || ''), 10_000, 250);
  await pollWhileBusy(tabId, async () => !(await spinning(tabId)), 0);
  await callFrame(tabId, 0, 'whenQuiet', { ms: 0, maxMs: 8000 }).catch(() => {});
}
// The outcome is already known: only let the new view finish drawing. Lightning
// goes on fetching for seconds after that, which nothing here depends on.
const settleKnown = (tabId) => settle(tabId, 800, { quietMs: 200, hold: 200 });

// Merge alerts/toasts seen while waiting into the report's `alerts`.
function withToasts(report, outcome) {
  if (outcome?.toasts?.length) {
    const all = [...(report.alerts || [])];
    for (const t of outcome.toasts) if (!all.includes(t)) all.push(t);
    report.alerts = all;
  }
  if (outcome?.saved) report.saved = outcome.saved;
  if (report.submitted?.outcome?.result) report.submitted.outcome = report.submitted.outcome.result;
  return report;
}
// Buttons that commit a modal/flow screen; after them we wait for the outcome.
const COMMIT_BUTTON = /^(save|save & new|next|finish|submit|delete|done|confirm|ok|yes|apply|change owner|send)\b/i;
const screenBefore = new Map(); // tabId -> the flow screen showing before the click
const currentModal = (tabId) => callFrame(tabId, 0, 'modalState').then((m) => { screenBefore.set(tabId, m.screen); return m.open ? m.title : null; }).catch(() => null);
// After committing a modal, wait (up to 15s) until it closes, changes
// (next flow screen / error popover) or shows an error/toast.
// Toasts are transient, so every alert seen while waiting is collected: call
// this right after the click, with no other wait in between.
async function awaitOutcome(tabId, modalBefore, timeoutMs = 15_000) {
  step(tabId, `waiting for the outcome of "${modalBefore}"`);
  const start = Date.now();
  const seen = [];
  const collect = async () => {
    const a = await callFrame(tabId, 0, 'alerts').catch(() => null);
    for (const t of a?.alerts || []) if (!seen.includes(t)) seen.push(t);
    return (a?.alerts || []).join(' ');
  };
  let res = 'still open';
  let last = modalBefore;
  await pollWhileBusy(tabId, async () => {
    const txt = await collect();
    const bad = await saveError(tabId);
    if (bad) { res = 'error shown'; if (!seen.includes(bad)) seen.push(bad); return true; }
    const m = await callFrame(tabId, 0, 'modalState').catch(() => ({ open: false }));
    // the same new state twice, with no save still running: not a redraw in between
    const now = m.open ? m.title : null;
    const steady = now === last && !saving(tabId);
    last = now;
    if (!m.open) { if (steady) res = 'modal closed'; return steady; }
    if (m.title !== modalBefore) { if (steady) res = `modal changed: ${m.title}`; return steady; }
    const was = screenBefore.get(tabId);
    if (was && m.ready && m.screen && m.screen !== was) { res = 'next screen'; return true; }
    if (/error|snag|complete this field|required|invalid|duplicate|can't|cannot|please (enter|select|choose)/i.test(txt)) { res = 'error shown'; return true; }
    return false;
  }, timeoutMs, 150);
  const took = ((Date.now() - start) / 1000).toFixed(1);
  // a success toast usually appears right after the modal closes; the end of a
  // flow has none, so it is not waited for as long
  if (res === 'modal closed') {
    step(tabId, 'waiting for the toast');
    const onlyFlow = dbg.get(tabId)?.attached && !commits(tabId, RECORD_URL).length && !commits(tabId, APEX_URL).length;
    await poll(async () => /success|was (created|saved|deleted)/i.test(seen.join(' ')) || /success|was (created|saved|deleted)/i.test(await collect()), onlyFlow ? 1000 : 4000, 150);
  }
  if (res === 'still open') await settle(tabId, 3000); else await settleKnown(tabId);
  await collect();
  return { result: `${res} after ${took}s`, toasts: seen, saved: await savedRecord(tabId) };
}

// After Save in a record page's inline edit: wait until the editor closes
// (Save button gone) or an error shows. Toasts seen meanwhile are collected.
async function awaitInlineOutcome(tabId, saveLoc, timeoutMs = 15_000) {
  step(tabId, 'waiting for the inline edit save');
  const start = Date.now();
  const seen = [];
  const collect = async () => {
    const a = await callFrame(tabId, 0, 'alerts').catch(() => null);
    for (const t of a?.alerts || []) if (!seen.includes(t)) seen.push(t);
    return (a?.alerts || []).join(' ');
  };
  let res = 'still editing';
  let wasGone = false;
  await pollWhileBusy(tabId, async () => {
    const txt = await collect();
    const bad = await saveError(tabId);
    if (bad) { res = 'error shown (still editing)'; if (!seen.includes(bad)) seen.push(bad); return true; }
    const s = await callFrame(tabId, saveLoc.frameId, 'optionState', saveLoc.params).catch(() => ({ gone: true }));
    const steady = s.gone && wasGone && !saving(tabId);
    wasGone = s.gone;
    if (steady) { res = 'saved (inline edit closed)'; return true; }
    if (/error|snag|complete this field|required|invalid|duplicate|can't|cannot|review the errors/i.test(txt)) { res = 'error shown (still editing)'; return true; }
    return false;
  }, timeoutMs, 150);
  const took = ((Date.now() - start) / 1000).toFixed(1);
  if (res.startsWith('saved')) {
    step(tabId, 'waiting for the toast');
    // often there is none: the server's answer is enough
    const sure = await savedRecord(tabId);
    await poll(async () => /saved|success/i.test(seen.join(' ')) || /saved|success/i.test(await collect()), sure ? 500 : 3000, 150);
  }
  if (res === 'still editing') await settle(tabId, 2000); else await settleKnown(tabId);
  await collect();
  return { result: `${res} after ${took}s`, toasts: seen, saved: await savedRecord(tabId) };
}

// Click a located element. Trusted CDP click at its coordinates when possible,
// DOM click as fallback (or when method === 'dom').
// Element the last click / typing went to (outlined in evidence screenshots).
const lastTarget = new Map(); // tabId -> {loc, label, at}
const noteTarget = (tabId, loc) => lastTarget.set(tabId, { loc, label: describeEl(loc.el).replace(/ \((f\d+)?e\d+\)$/, ''), at: Date.now() });

async function clickLoc(tabId, loc, { method = 'auto', button, double } = {}) {
  step(tabId, `clicking ${describeEl(loc.el)}`);
  noteTarget(tabId, loc);
  let note;
  if (method !== 'dom' && await canCdp(tabId)) {
    const pt = await pointOf(tabId, loc);
    if (pt.offsetError) note = `could not compute iframe offset (${pt.offsetError})`;
    else if (!pt.inView) note = 'element not in viewport after scrolling';
    else if (pt.covered && method === 'auto') note = `element is covered by ${pt.coveredBy}; used a DOM click instead`;
    else {
      if (pt.covered) note = `element is covered by ${pt.coveredBy}; the click went to that element`;
      const pick = method === 'auto' && /^(option|menuitem|menuitemradio|menuitemcheckbox)$/.test(loc.el.role);
      const toggle = method === 'auto' && !double && /^(radio|checkbox|switch)$/.test(loc.el.role);
      const stateBefore = pick || toggle ? await callFrame(tabId, loc.frameId, 'optionState', loc.params).catch(() => null) : null;
      await mouseClick(tabId, pt.x, pt.y, { button, double });
      if (stateBefore && !stateBefore.gone) return { how: await confirmPick(tabId, loc, stateBefore, toggle), note };
      return { how: 'trusted', note };
    }
    if (method === 'cdp') throw new Error(`trusted click impossible: ${note}`);
  }
  await callFrame(tabId, loc.frameId, 'domClick', { ...loc.params, double });
  return { how: 'dom', note };
}

// Some Lightning dropdowns (e.g. App Launcher inside a console app) ignore a
// trusted click on an option. A pick took effect if the option disappeared or
// its selected state changed; otherwise retry with a DOM click, then Enter.
async function confirmPick(tabId, loc, before, toggle = false) {
  const urlBefore = (await chrome.tabs.get(tabId)).url;
  const took = () => poll(async () => {
    if ((await chrome.tabs.get(tabId)).url !== urlBefore) return true; // navigated
    const s = await callFrame(tabId, loc.frameId, 'optionState', loc.params).catch(() => ({ gone: true }));
    return s.gone || s.selected !== before.selected;
  }, toggle ? 1200 : 2500, 200);
  if (await took()) return 'trusted';
  if (toggle) {
    // radio/checkbox ignored the click (e.g. re-rendered underneath): aim again
    const pt = await pointOf(tabId, loc).catch(() => null);
    if (pt?.inView && !pt.covered) {
      await mouseClick(tabId, pt.x, pt.y);
      if (await took()) return 'trusted (second attempt)';
    }
    await callFrame(tabId, loc.frameId, 'domClick', loc.params).catch(() => {});
    if (await took()) return 'trusted, then dom';
    return 'trusted (state did not change)';
  }
  await callFrame(tabId, loc.frameId, 'domClick', loc.params).catch(() => {});
  if (await took()) return 'trusted, then dom (trusted click was ignored)';
  await callFrame(tabId, loc.frameId, 'focus', loc.params).catch(() => {});
  await pressKey(tabId, 'Enter');
  if (await took()) return 'trusted, dom, then Enter key';
  return 'trusted (no visible effect)';
}

// Type into a located element (focus by click, optional clear, insert text).
// Short text is typed key by key (real keydown/keyup: filters and type-ahead
// listen to those); long text is inserted in one go.
async function typeLoc(tabId, loc, text, { clear = true, slowly, method = 'auto' } = {}) {
  slowly = slowly ?? text.length <= 60;
  if (loc.el.type === 'password') throw new Error(PASSWORD_REFUSAL);
  step(tabId, `typing into ${describeEl(loc.el)}`);
  noteTarget(tabId, loc);
  const nativeOnly = ['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'].includes(loc.el.type);
  if (method === 'dom' || nativeOnly || !(await canCdp(tabId))) {
    await callFrame(tabId, loc.frameId, 'domType', { ...loc.params, text, clear });
    return 'dom';
  }
  const pt = await pointOf(tabId, loc);
  if (pt.inView && !pt.covered && !pt.offsetError) await mouseClick(tabId, pt.x, pt.y);
  else await callFrame(tabId, loc.frameId, 'focus', loc.params);
  if (clear) {
    const sel = await callFrame(tabId, loc.frameId, 'selectForClear', loc.params);
    if (sel.hasContent) await pressKey(tabId, 'Backspace');
  }
  if (slowly) {
    for (const ch of text) {
      if (ch === '\n') await pressKey(tabId, 'Enter');
      else {
        await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch }, 5000);
        await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: ch }, 5000);
      }
      await sleep(30);
    }
  } else if (text) {
    await cdp(tabId, 'Input.insertText', { text }, 10_000);
  }
  return 'trusted';
}

// Poll `fn` until it returns a truthy value or the timeout passes.
async function poll(fn, timeoutMs, everyMs = 200) {
  const start = Date.now();
  for (;;) {
    const v = await fn().catch((e) => { if (e instanceof Cancelled || e instanceof TabBlocked) throw e; return null; });
    if (v || Date.now() - start > timeoutMs) return v;
    await sleep(everyMs);
  }
}
// Salesforce is still working: a spinner on screen, or a request running.
const spinning = (tabId) => callFrame(tabId, 0, 'busy').catch(() => false);
// poll(), but a slow save or flow is not a failure: what Salesforce is doing
// decides, not the clock. Past timeoutMs it keeps watching while a save request
// is unanswered or a spinner is on screen. A spinner with no network activity
// for STALL_MS is stuck; BUSY_MAX_MS (for the whole command) is the limit.
const BUSY_MAX_MS = 180_000;
const STALL_MS = 60_000;
// requests that commit something (Aura puts the action names in the URL)
const COMMIT_URL = /saveRecord|updateRecord|createRecord|deleteRecord|quickAction|flowRuntime|navigateFlow|startFlow|\/ui-api\/records/i;
// Apex from a component may save too: waited for, but its errors are left to the
// page (an Apex read that fails must not fail the step).
const APEX_URL = /ApexAction/i;
// those of COMMIT_URL that save a record (a toast follows)
const RECORD_URL = /saveRecord|updateRecord|createRecord|deleteRecord|quickAction|\/ui-api\/records/i;
function commits(tabId, url = COMMIT_URL) {
  const d = dbg.get(tabId);
  const since = runs.get(tabId)?.netSeq ?? Infinity; // only this command's
  return d ? [...d.network.values()].filter((r) => r.seq > since && /^(POST|PATCH|DELETE)$/.test(r.method) && url.test(r.url)) : [];
}
const saving = (tabId) => commits(tabId).some((r) => !r.done && !r.canceled);
// The record in the server's answer to a save ({ object, id }), or null. The
// outermost one: the answer also holds related records (owner, parent).
function recordIn(raw) {
  let level;
  try { level = [JSON.parse(raw.slice(raw.indexOf('{')))]; } catch { return null; }
  for (let depth = 0; level.length && depth < 8; depth++) {
    const hit = level.find((o) => typeof o.apiName === 'string' && /^[a-zA-Z0-9]{18}$/.test(o.id || ''));
    if (hit) return { object: hit.apiName, id: hit.id };
    level = level.flatMap((o) => Object.values(o).filter((v) => v && typeof v === 'object'));
  }
  return null;
}
async function savedRecord(tabId) {
  await saveError(tabId); // reads answers not read yet
  return commits(tabId, RECORD_URL).map((r) => r.saved).filter(Boolean).pop();
}
// The error in Salesforce's answer to this command's save, or ''. Known as soon
// as the server replies, whatever the spinner does.
async function saveError(tabId) {
  for (const r of commits(tabId)) {
    if (!r.done || r.canceled) continue;
    if (r.error === undefined) {
      const body = await cdp(tabId, 'Network.getResponseBody', { requestId: r.id }, 5000).catch(() => null);
      const raw = body && !body.base64Encoded ? String(body.body).slice(0, 2_000_000) : '';
      const bad = r.ok === false || /FIELD_CUSTOM_VALIDATION_EXCEPTION|"errorCode"|"state"\s*:\s*"ERROR"|"isUserDefinedException"/.test(raw);
      r.error = bad ? (/"message"\s*:\s*"((?:[^"\\]|\\.){1,400})"/.exec(raw)?.[1] || `the save request failed (${r.status || r.errorText})`).replace(/\\(["\\/'])/g, '$1') : '';
      if (!bad && RECORD_URL.test(r.url)) r.saved = recordIn(raw);
    }
    if (r.error) return r.error;
  }
  return '';
}
async function pollWhileBusy(tabId, fn, timeoutMs, everyMs = 300) {
  const began = runs.get(tabId)?.started ?? Date.now();
  let v = await poll(fn, timeoutMs, everyMs);
  let active = Date.now(); // last sign that something is happening
  for (let idle = 0; !v;) {
    const waited = Date.now() - began;
    const saving = [...commits(tabId), ...commits(tabId, APEX_URL)].some((r) => !r.done);
    const spinner = await spinning(tabId);
    // other requests count only at first (Salesforce polls on its own)
    idle = saving || spinner || (waited < 20_000 && netBusy(tabId)) ? 0 : idle + 1;
    if (idle >= 2) break; // nothing is running: the result is real
    const d = dbg.get(tabId);
    if (!d?.attached || saving || netBusy(tabId)) active = Date.now();
    else active = Math.max(active, d.lastNet || 0);
    const stuck = Date.now() - active >= STALL_MS;
    if (!idle && (stuck || waited >= BUSY_MAX_MS)) {
      throw new Error(`unresponsive: Salesforce still busy after ${sec(waited)} (${stuck ? `spinner on screen and no network activity for ${sec(STALL_MS)}` : saving ? 'the save request has no answer' : 'spinner still on screen'})`);
    }
    step(tabId, `Salesforce still working (${Math.round(waited / 1000)}s${saving ? ', waiting for the server' : ''})`);
    v = await poll(fn, 2000, everyMs);
  }
  return v;
}
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
function pickOption(options, value) {
  const w = norm(value);
  return options.find((o) => norm(o.name) === w || norm(o.title) === w)
    || options.find((o) => norm(o.title).startsWith(w) || norm(o.name).startsWith(w))
    || options.find((o) => norm(o.name).includes(w));
}
const asList = (v) => (Array.isArray(v) ? v : String(v ?? '').split(/\s*[,;]\s*/)).map(String).filter(Boolean);
const asBool = (v) => (typeof v === 'boolean' ? v : /^(true|yes|y|1|on|checked)$/i.test(String(v).trim()));

// Locate a form field by its visible label across frames (modal first).
async function locateField(tabId, label, opts = {}) {
  const deadline = Date.now() + (opts.timeoutMs ?? 5000);
  step(tabId, `locating field "${label}"`);
  for (;;) {
    checkRun(tabId);
    try {
      return await locateFieldOnce(tabId, label, opts);
    } catch (e) {
      if (Date.now() > deadline || e instanceof Cancelled || e instanceof TabBlocked) throw e;
      await sleep(300);
    }
  }
}
async function locateFieldOnce(tabId, label, { exact, scope, frame, skip, kind, within, index, inline } = {}) {
  const list = frame != null ? [{ frameId: Number(frame) }] : await frames(tabId);
  let lastErr = null;
  for (const f of list) {
    const field = await callFrame(tabId, f.frameId, 'findField', { label, exact, scope: scope || 'auto', skip, kind, within, index, inline, prefix: prefixFor(f.frameId) })
      .catch((e) => { if (e instanceof Cancelled || e instanceof TabBlocked) throw e; if (/out of range|no section, card/.test(e.message)) lastErr = e; return null; });
    if (field) {
      const { ref } = parseRef(field.ref);
      return { frameId: f.frameId, params: { ref, prefix: prefixFor(f.frameId) }, el: field, field };
    }
  }
  if (lastErr) throw lastErr;
  throw new Error(`no form field labelled "${label}"${kind ? ` of kind ${kind}` : ''}${within ? ` within "${within}"` : ''} found${scope && scope !== 'auto' ? ` in scope ${scope}` : ' (searched the open modal first, then the page)'}`);
}
const locFromRef = (refStr, el) => {
  const { frameId, ref } = parseRef(refStr);
  return { frameId, params: { ref, prefix: prefixFor(frameId) }, el };
};

// ---------------------------------------------------------------------------
// lookups
// ---------------------------------------------------------------------------
const LOOKUP_JUNK = /^(search|show (all|more) results|new\b|add\b|\+|recent|advanced search|"[^"]*" in )/i;
const LOOKUP_FULL = /^(search\b|show (all|more) results|advanced search|"[^"]*" in )/i;
function netBusy(tabId) {
  const d = dbg.get(tabId);
  if (!d?.attached) return false;
  const now = Date.now();
  for (const t of d.inflight.values()) if (now - t < 15_000) return true;
  return false;
}
// Search-ish requests since `netSeq` (Aura puts the action names in the URL).
function searchRequests(tabId, netSeq) {
  const d = dbg.get(tabId);
  if (!d) return [];
  return [...d.network.values()]
    .filter((r) => r.seq > netSeq && /lookup|search|typeahead|getRecords|mru/i.test(r.url) && !NOISE_URL.test(r.url))
    .slice(-3)
    .map((r) => `${r.method} ${r.status ?? (r.failed ? r.errorText : 'pending')}${r.durationMs != null ? ` ${r.durationMs}ms` : ''} ${r.url.replace(/^https?:\/\/[^/]+/, '').slice(0, 140)}`);
}
const fieldError = (msg, details) => Object.assign(new Error(msg), { details });

// Type into a lookup and pick `value`. When nothing matches, the error says
// which of these happened (details.status):
//   searching  - a spinner was still visible (or requests in flight) when the wait ended
//   no-results - the search finished (no spinner, network idle) and Salesforce listed no record
//   no-match   - records came back but none matched (they are listed)
// spec.fullSearch: also run the full search ("Search <Object>..." / "Show all
// results") and report its result count and rows; a matching row is picked.
// After clicking a lookup option: does the field now hold a selection?
async function lookupTook(tabId, label, spec, opt) {
  await settle(tabId, 2000);
  const f = await locateFieldOnce(tabId, label, { ...spec, exact: true, index: undefined, inline: false }).catch(() => null);
  if (!f) return { ok: true, note: 'field not found again after the pick (editor closed?)' }; // e.g. a modal that closed
  const v = f.field.value || '';
  return { ok: f.field.kind === 'pill' || (norm(v).includes(norm(opt.title)) && f.field.kind !== 'lookup'), shows: v };
}
async function fillLookup(tabId, loc, spec) {
  const { label, value } = spec;
  const fieldLabel = loc.field?.fieldLabel || label;
  const search = String(spec.search ?? value);
  const netSeq = dbg.get(tabId)?.netSeq || 0;
  const t0 = Date.now();
  await typeLoc(tabId, loc, search, { clear: true, slowly: spec.slowly ?? true });
  const typedMs = Date.now() - t0;
  step(tabId, `waiting for lookup results for "${search}"`);
  const waitMs = spec.timeoutMs || 8000;
  let tw = Date.now();
  let last = { options: [], real: [] };
  let quietSince = null;
  let attempts = 0;
  for (;;) {
    checkRun(tabId);
    const r = await callFrame(tabId, loc.frameId, 'listOptions', loc.params).catch((e) => {
      if (e instanceof Cancelled || e instanceof TabBlocked) throw e;
      return { open: false, options: [] };
    });
    const real = r.options.filter((o) => !LOOKUP_JUNK.test(o.title));
    const opt = pickOption(real, value);
    if (opt) {
      // The dropdown re-renders while results arrive (e.g. "Recent Items" are
      // replaced by search results): pick only from a settled list.
      if ((r.spinner || netBusy(tabId)) && Date.now() - tw < waitMs) { await sleep(250); continue; }
      await clickLoc(tabId, locFromRef(opt.ref, { role: 'option', name: opt.name, ref: opt.ref }));
      const took = await lookupTook(tabId, fieldLabel, spec, opt);
      if (took.ok) return null;
      if (++attempts >= 2) {
        throw fieldError(`"${label}": clicked "${opt.title}" twice but the lookup did not take it (the field still shows "${took.shows}")`, {
          status: 'not-picked', typed: search, option: opt.title, shows: took.shows,
        });
      }
      // retype and pick again from a fresh list
      step(tabId, `lookup did not take "${opt.title}"; typing "${search}" again`);
      loc = await locateField(tabId, fieldLabel, { ...spec, exact: true, index: undefined, inline: false, timeoutMs: 3000 }).catch(() => loc);
      await typeLoc(tabId, loc, search, { clear: true, slowly: spec.slowly ?? true });
      tw = Date.now();
      quietSince = null;
      continue;
    }
    last = { ...r, real };
    // Final once nothing has been loading for 1.5s: no spinner, no request in flight.
    if (!r.spinner && !netBusy(tabId)) quietSince = quietSince ?? Date.now(); else quietSince = null;
    if (quietSince && Date.now() - quietSince >= 1500 && Date.now() - tw >= 1500 && (r.open || r.emptyText)) break;
    if (Date.now() - tw > waitMs) break;
    await sleep(250);
  }
  const waitedMs = Date.now() - tw;
  const status = last.spinner || (netBusy(tabId) && !last.real.length) ? 'searching' : last.real.length ? 'no-match' : 'no-results';
  const shown = last.options.map((o) => o.title);
  const details = {
    status, typed: search, inputValue: last.inputValue, typedMs, waitedMs,
    shown: shown.slice(0, 15), emptyText: last.emptyText || undefined,
    searchRequests: searchRequests(tabId, netSeq),
  };
  const what = {
    'searching': `lookup still searching after ${sec(waitedMs)} (a spinner was visible or a request was still running when the wait ended; try a larger timeoutMs)`,
    'no-results': `lookup search finished with zero results (no spinner, network idle${last.emptyText ? `, Salesforce says "${last.emptyText}"` : ''}; only ${shown.length ? shown.join(' | ') : 'nothing'} shown)`,
    'no-match': `lookup results came back but none matched "${value}": ${last.real.map((o) => o.title).slice(0, 15).join(' | ')}`,
  }[status];
  let msg = `"${label}": ${what}. Typed "${search}" in ${sec(typedMs)} (field shows "${last.inputValue ?? '?'}"), waited ${sec(waitedMs)}.`;

  if (spec.fullSearch) {
    const full = shown.length ? last.options.find((o) => LOOKUP_FULL.test(o.title)) : null;
    let via;
    if (full) {
      step(tabId, `running the full search (${full.title})`);
      await clickLoc(tabId, locFromRef(full.ref, { role: 'option', name: full.name, ref: full.ref }));
      via = `dropdown entry "${full.title}"`;
    } else {
      // No "Search ..." entry: press the search (lens) icon in the input, or Enter.
      step(tabId, 'running the full search (search icon)');
      const lens = await callFrame(tabId, loc.frameId, 'lookupSearchButton', loc.params).catch(() => null);
      if (lens) {
        await clickLoc(tabId, locFromRef(lens.ref, { role: 'button', name: lens.name, ref: lens.ref }));
        via = `search icon "${lens.name}"`;
      } else {
        await callFrame(tabId, loc.frameId, 'focus', loc.params).catch(() => {});
        await pressKey(tabId, 'Enter');
        via = 'Enter in the search box';
      }
    }
    {
      await settle(tabId, 5000);
      const res = await poll(async () => {
        const x = await callFrame(tabId, 0, 'searchResults', {});
        return x?.ready ? x : null;
      }, 12_000, 300) || await callFrame(tabId, 0, 'searchResults', {}).catch(() => null);
      if (!res) {
        details.fullSearch = { via, error: 'the full search did not open a results view' };
      } else {
        details.fullSearch = { via, title: res.title, count: res.count, rows: res.rows.map((r) => r.text).slice(0, 20), emptyText: res.emptyText || undefined };
        const w = norm(value);
        const row = res.rows.find((r) => r.link && (norm(r.linkText) === w || norm(r.linkText).startsWith(w)))
          || res.rows.find((r) => r.link && norm(r.text).includes(w));
        if (row) {
          await clickLoc(tabId, locFromRef(row.link, { role: 'link', name: row.linkText, ref: row.link }));
          await settle(tabId, 3000);
          return { label, kind: 'lookup', value: row.linkText, via: `full search (${res.count} result(s))`, fullSearch: details.fullSearch };
        }
        msg += ` Full search "${res.title}": ${res.count} result(s)${res.rows.length ? `: ${details.fullSearch.rows.slice(0, 10).join(' / ')}` : ''}${res.emptyText ? ` ("${res.emptyText}")` : ''}.`;
        if (res.closeRef) await clickLoc(tabId, locFromRef(res.closeRef, { role: 'button', name: 'Cancel', ref: res.closeRef })).catch(() => {});
        else await pressKey(tabId, 'Escape').catch(() => {});
        await poll(async () => (await currentModal(tabId)) !== res.title, 4000, 250);
      }
    }
  }
  throw fieldError(msg, details);
}

// Fill one field according to its kind. Returns a short result record.
// "3 fields match ...; used #1 ..." when a label matched several fields.
function fieldAmbiguity(field, label) {
  if (!field.candidates) return undefined;
  const c = field.candidates;
  const desc = (x) => `#${x.n} ${x.kind} "${x.label}"${x.section ? ` in ${x.section}` : ''} (${x.match})`;
  return `${c.length} fields match "${label}"; used #1. Pass index, within (section) or kind to choose: ${c.map(desc).join(' | ')}`;
}
async function fillField(tabId, spec) {
  try {
    return await fillFieldInner(tabId, spec);
  } catch (e) {
    // Tell the caller when a wrong field may have been picked.
    if (e.ambiguous && !/fields match/.test(e.message)) e.message += ` [${e.ambiguous}]`;
    throw e;
  }
}
// A record page hides most fields until the Details tab or the Path's key
// fields panel is open. Open them (no data changes) so fields can be found.
// `found()` says whether the field is visible now; reveal stops once it is.
async function revealRecordFields(tabId, found) {
  if (await currentModal(tabId)) return [];
  const done = [];
  const ps = await callFrame(tabId, 0, 'pathState', {}).catch(() => null);
  if (ps?.toggle && !ps.expanded) {
    step(tabId, 'opening the Path key fields panel');
    await clickLoc(tabId, locFromRef(ps.toggle.ref, { role: 'button', name: ps.toggle.name, ref: ps.toggle.ref })).catch(() => {});
    await poll(async () => (await callFrame(tabId, 0, 'pathState', {}))?.keyFields?.length, 4000, 250);
    done.push('opened the Path key fields panel');
    if (await found()) return done;
  }
  const det = await locate(tabId, { text: 'Details', exact: true, role: ['tab'], scope: 'page', timeoutMs: 0, scrollToFind: false }).catch(() => null);
  if (det && (await callFrame(tabId, det.frameId, 'optionState', det.params).catch(() => ({})))?.selected !== 'true') {
    step(tabId, 'opening the Details tab');
    await clickLoc(tabId, det).catch(() => {});
    if (!(await poll(found, 3000, 200))) await settle(tabId, 3000);
    done.push('opened the Details tab');
  }
  return done;
}
async function fillFieldInner(tabId, spec) {
  const { label } = spec;
  let revealed;
  // on a record page the field may be on a tab that is not open: look there soon
  const onRecord = spec.scope !== 'modal' && spec.timeoutMs == null && /\/lightning\/r\//.test((await chrome.tabs.get(tabId)).url || '') && !(await currentModal(tabId));
  let loc = await locateField(tabId, label, onRecord ? { ...spec, timeoutMs: 1200 } : spec).catch(async (e) => {
    if (!/^no form field labelled/.test(e.message) || spec.scope === 'modal') throw e;
    revealed = await revealRecordFields(tabId, () => locateFieldOnce(tabId, label, spec).then(() => true, () => false));
    if (!revealed.length) { if (onRecord) return locateField(tabId, label, spec); throw e; }
    return locateField(tabId, label, { ...spec, timeoutMs: 3000 }).catch((e2) => { e2.message += ` (after: ${revealed.join(', ')})`; throw e2; });
  });
  const ambiguous = fieldAmbiguity(loc.field, label);
  const matched = loc.field.match && loc.field.match !== 'exact' ? `matched "${loc.field.fieldLabel}" by ${loc.field.match}` : undefined;
  let inlineEdit;
  try {
    if (loc.field.kind === 'inline') {
      // Read-mode record field: open inline edit with its pencil, then fill the editor.
      step(tabId, `opening inline edit for "${loc.field.fieldLabel}"`);
      await clickLoc(tabId, loc);
      await settle(tabId, 3000);
      loc = await locateField(tabId, loc.field.fieldLabel, { ...spec, exact: true, index: undefined, inline: false, timeoutMs: 6000 })
        .catch(() => locateField(tabId, label, { ...spec, index: undefined, inline: false, timeoutMs: 2000 }));
      inlineEdit = true;
    }
    const r = await fillFieldKind(tabId, spec, loc);
    return { ...r, ...(inlineEdit ? { inlineEdit } : {}), ...(revealed?.length ? { revealed: revealed.join(', ') } : {}), ...(ambiguous ? { ambiguous } : matched ? { note: matched } : {}) };
  } catch (e) {
    e.ambiguous = ambiguous || matched;
    e.inlineEdit = inlineEdit;
    throw e;
  }
}
async function fillFieldKind(tabId, spec, loc) {
  const { label, value } = spec;
  step(tabId, `filling "${label}"`);
  let usedSkip = 0;
  // Same label on a radio/checkbox group and another control (e.g. "X open as"):
  // if the group has no matching option, use the next field with that label.
  for (let skip = 1; skip <= 3 && /^(radiogroup|checkboxgroup)$/.test(loc.field.kind); skip++) {
    const names = (loc.field.options || []).map((o) => norm(o.name));
    if (asList(value).every((v) => names.includes(norm(v)))) break;
    const next = await locateField(tabId, label, { ...spec, skip, index: undefined, inline: false, timeoutMs: 0 }).catch(() => null);
    if (!next || next.field.ref === loc.field.ref) break;
    loc = next;
    usedSkip = skip;
  }
  let kind = loc.field.kind;

  if (kind === 'pill') { // lookup already holds a value: clear it first
    if (norm(loc.field.value).includes(norm(value))) return { label, kind: 'lookup', value: loc.field.value, note: 'already set' };
    await clickLoc(tabId, loc);
    await settle(tabId, 1500);
    loc = await locateField(tabId, label, { ...spec, exact: true, index: undefined, inline: false })
      .catch(() => locateField(tabId, label, { ...spec, index: undefined, inline: false }));
    kind = loc.field.kind;
  }

  switch (kind) {
    case 'text':
    case 'native':
    case 'file': {
      if (kind === 'file') throw new Error(`"${label}" is a file input; use browser_upload`);
      await typeLoc(tabId, loc, String(value), { clear: true, slowly: spec.slowly });
      if (loc.field.dateLike || spec.blur) await pressKey(tabId, 'Tab');
      break;
    }
    case 'select':
      await callFrame(tabId, loc.frameId, 'select', { ...loc.params, values: Array.isArray(value) ? value : [value] });
      break;
    case 'checkbox': {
      const want = asBool(value);
      if (loc.field.checked !== want) await clickLoc(tabId, loc);
      break;
    }
    case 'radio':
    case 'radiogroup': {
      const opts = loc.field.options || [{ ref: loc.field.ref, name: loc.field.name }];
      const opt = pickOption(opts, value) || (opts.length === 1 && asBool(value) ? opts[0] : null);
      if (!opt) throw new Error(`"${label}": no radio option "${value}". Options: ${opts.map((o) => o.name).join(' | ')}`);
      await clickLoc(tabId, locFromRef(opt.ref, { role: 'radio', name: opt.name, ref: opt.ref }));
      break;
    }
    case 'checkboxgroup': {
      const want = asList(value).map(norm);
      const opts = loc.field.options || [];
      const missing = want.filter((w) => !opts.some((o) => norm(o.name) === w));
      if (missing.length) throw new Error(`"${label}": no checkbox ${missing.join(', ')}. Options: ${opts.map((o) => o.name).join(' | ')}`);
      for (const o of opts) {
        if (o.checked !== want.includes(norm(o.name))) await clickLoc(tabId, locFromRef(o.ref, { role: 'checkbox', name: o.name, ref: o.ref }));
      }
      break;
    }
    case 'duallistbox': {
      const want = asList(value).map(norm);
      const state = () => callFrame(tabId, loc.frameId, 'dualState', loc.params);
      let st = await state();
      const all = [...st.available, ...st.chosen];
      const missing = want.filter((w) => !all.some((o) => norm(o.name) === w));
      if (missing.length) throw new Error(`"${label}": no option ${missing.join(', ')}. Options: ${all.map((o) => o.name).join(' | ')}`);
      const move = async (opt, btnRef, dir) => {
        if (!btnRef) throw new Error(`"${label}": dual listbox has no "move to ${dir}" button`);
        await clickLoc(tabId, locFromRef(opt.ref, { role: 'option', name: opt.name, ref: opt.ref }));
        await clickLoc(tabId, locFromRef(btnRef, { role: 'button', name: `move to ${dir}`, ref: btnRef }));
        await sleep(150);
      };
      for (const w of want) {
        st = await state();
        const opt = st.available.find((o) => norm(o.name) === w);
        if (opt) await move(opt, st.toChosen, 'chosen');
      }
      for (;;) {
        st = await state();
        const extra = st.chosen.find((o) => !want.includes(norm(o.name)));
        if (!extra) break;
        await move(extra, st.toAvailable, 'available');
      }
      break;
    }
    case 'picklist': {
      await clickLoc(tabId, loc);
      step(tabId, `waiting for the "${label}" listbox`);
      const list = await poll(async () => {
        const r = await callFrame(tabId, loc.frameId, 'listOptions', loc.params);
        return r.open && r.options.length ? r : null;
      }, 4000);
      if (!list) throw new Error(`"${label}": picklist did not open any options`);
      const opt = pickOption(list.options, value);
      if (!opt) {
        // close the dropdown only: Escape with no dropdown open would close the modal
        if ((await callFrame(tabId, loc.frameId, 'listOptions', loc.params).catch(() => ({}))).open) await pressKey(tabId, 'Escape').catch(() => {});
        throw new Error(`"${label}": no option "${value}". Options: ${list.options.map((o) => o.name).slice(0, 40).join(' | ')}`);
      }
      await clickLoc(tabId, locFromRef(opt.ref, { role: 'option', name: opt.name, ref: opt.ref }));
      break;
    }
    case 'lookup': {
      const r = await fillLookup(tabId, loc, spec);
      if (r) return r; // picked through the full search
      break;
    }
    default:
      throw new Error(`"${label}": unsupported field kind ${kind}`);
  }
  // typed text loads nothing; a choice may load dependent fields
  if (kind === 'text' && !loc.field.dateLike) await sleep(100); else await settle(tabId, 1500);
  const after = await locateField(tabId, loc.field.fieldLabel || label, { ...spec, exact: !!loc.field.fieldLabel, index: undefined, inline: false, skip: usedSkip, timeoutMs: 1000 }).catch(() => null);
  return { label, kind: kind === 'pill' ? 'lookup' : kind, value: after?.field.kind === 'checkbox' ? after.field.checked : after?.field.value };
}

// ---------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// guided mode: highlights on the page and the user's answers
// ---------------------------------------------------------------------------
// One highlight per tab. The page sends the user's answer (clicked the
// highlighted element, typed or pasted the text, changed the value, Stop) as a runtime message;
// only real clicks of the user count (isTrusted, checked in content.js).
const guides = new Map(); // tabId -> { id, frameId, url, at, events: [{type, at, url}] }
const GUIDE_END = new Set(['clicked', 'pasted', 'entered', 'typed', 'changed', 'stopped', 'gone', 'navigated', 'closed', 'unsaved']);
const saveGuides = () => chrome.storage.session.set({ guides: Object.fromEntries(guides) }).catch(() => {});
chrome.storage.session.get('guides').then(({ guides: g }) => { for (const [k, v] of Object.entries(g || {})) guides.set(Number(k), v); }, () => {});
async function clearGuide(tabId) {
  const had = guides.delete(tabId);
  if (had) saveGuides();
  const all = (await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)) || [];
  await Promise.all(all.map((f) => chrome.scripting.executeScript({
    target: { tabId, frameIds: [f.frameId] }, func: () => globalThis.__cbb?.call('guideClear', {}),
  }).catch(() => {})));
  return had;
}
// What the user did, for the agent.
const GUIDE_SAYS = {
  clicked: 'The user clicked the highlighted element.',
  pasted: 'The user used Paste & search.',
  entered: 'The user pressed Enter in the highlighted field.',
  typed: 'The user typed the text from the card into the field.',
  changed: 'The user changed the value of the highlighted element.',
  stopped: 'The user clicked Stop: they don\'t want to go on. Do nothing more on the page; ask them what they want.',
  gone: 'The highlighted element went away (the page changed). Read the page again before the next step.',
  navigated: 'The page changed: the user went somewhere else. Read the page before the next step.',
  closed: 'The user closed the tab.',
  unsaved: 'The picture of this step was not saved, so the highlight was removed and the user could not act. Show it again.',
};
function guideAnswer(g, tab) {
  const last = g.events.filter((e) => GUIDE_END.has(e.type)).pop();
  return {
    user: last.type, says: GUIDE_SAYS[last.type], afterMs: last.at - g.at,
    ...(g.events.some((e) => e.type === 'copied') ? { copied: true } : {}),
    ...(tab ? { url: tab.url, title: tab.title } : {}),
  };
}
// Wait for the user's answer to the tab's highlight (or a page change).
const guideWake = new Map(); // tabId -> function: the user answered
async function waitGuide(tabId, waitMs) {
  const g = guides.get(tabId);
  if (!g) return { user: 'none', says: 'No highlight is shown on this tab: show one first (browser_highlight).' };
  const deadline = Date.now() + Math.min(Math.max(0, Number(waitMs) || 0), 600_000);
  for (;;) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) {
      g.events.push({ type: 'closed', at: Date.now() });
      guides.delete(tabId);
      saveGuides();
      return guideAnswer(g, null);
    }
    if (g.events.some((e) => GUIDE_END.has(e.type))) return guideAnswer(g, await afterUser(tabId, g, tab));
    if (tab.url && g.url && tab.url !== g.url) {
      g.events.push({ type: 'navigated', at: Date.now(), url: tab.url });
      saveGuides();
      return guideAnswer(g, await afterUser(tabId, g, tab));
    }
    if (Date.now() >= deadline) {
      return { user: 'waiting', says: 'No answer yet; the highlight stays on the page. Wait again (action=wait), or change it.', ...(g.events.some((e) => e.type === 'copied') ? { copied: true } : {}) };
    }
    step(tabId, 'waiting for the user');
    await new Promise((r) => { const t = setTimeout(r, 250); guideWake.set(tabId, () => { clearTimeout(t); r(); }); });
    guideWake.delete(tabId);
  }
}
// The user clicked or typed: the page gets the same wait as after an agent's
// click, so what is read next is there.
async function afterUser(tabId, g, tab) {
  const last = g.events[g.events.length - 1]?.type;
  const r = runs.get(tabId);
  if (!r || !/^(clicked|entered|typed|changed|pasted|navigated)$/.test(last)) return tab;
  r.netSeq = Math.min(g.netSeq ?? 0, r.netSeq); // what the user started may be older than this call
  await settle(tabId, 3000).catch((e) => { if (e instanceof Cancelled || e instanceof TabBlocked) throw e; });
  return (await chrome.tabs.get(tabId).catch(() => null)) || tab;
}
// The page's answer (content.js). Only from the frame of a controlled tab
// that shows that very highlight.
const FROM_PAGE = new Set(['clicked', 'entered', 'typed', 'changed', 'stopped', 'gone', 'copied', 'paste', 'unsaved']);
async function onGuideEvent(msg, sender) {
  const tabId = sender.tab?.id;
  const g = tabId != null && S.controlled[tabId] ? guides.get(tabId) : null;
  if (!g || msg.id !== g.id || sender.frameId !== g.frameId) return { ok: false, error: 'This highlight is no longer active.' };
  const type = String(msg.type || '');
  if (!FROM_PAGE.has(type) || g.events.length >= 50) return { ok: false };
  if (g.locked && !/^(stopped|gone|unsaved)$/.test(type)) return { ok: false, error: 'One moment: saving a picture of this step.' };
  let out = { ok: true };
  if (type === 'paste') out = await guidePaste(tabId, g);
  const event = type === 'paste' ? (out.ok ? 'pasted' : null) : type;
  if (event) {
    g.events.push({ type: event, at: Date.now(), url: sender.tab.url });
    saveGuides();
    guideWake.get(tabId)?.();
  }
  // the user's answer goes to the traffic log (no page content)
  send({ type: 'popup-action', cmd: 'guidedAnswer', args: { tabId, answer: type }, ok: out.ok, error: out.error });
  return out;
}
// "Paste & search", clicked by the user: types the text saved when the
// highlight was shown (never text sent by the page) into the field the page
// just focused, with trusted key events, then Enter.
async function guidePaste(tabId, g) {
  if (!g.paste) return { ok: false, error: 'Nothing to paste.' };
  if (await anyFrame(tabId, 'activeIsPassword').catch(() => false)) return { ok: false, error: 'Not into a password field.' };
  try {
    await cdp(tabId, 'Input.insertText', { text: g.paste }, 10_000);
    if (g.submit) await pressKey(tabId, 'Enter');
  } catch {
    // no debugger (another one is attached): type through the page
    try { await callFrame(tabId, g.frameId, 'guidePasteDom', {}); } catch (e) { return { ok: false, error: 'Could not paste here. Use Copy.' }; }
  }
  return { ok: true };
}

async function openIn(tab, p, url, lane) {
  await controlTab(tab.id, 'claude', lane.id);
  await addToGroup(tab, lane.id).catch(() => {});
  const before = await marks(tab.id);
  // Attach before navigating so console/network are captured from the start.
  const hasCdp = await canCdp(tab.id);
  if (url !== 'about:blank') {
    step(tab.id, 'navigating');
    if (hasCdp) {
      const r = await cdp(tab.id, 'Page.navigate', { url }, 60_000);
      if (r.errorText) throw new Error(`navigation failed: ${r.errorText}`);
    } else {
      await chrome.tabs.update(tab.id, { url });
    }
    await pageLoaded(tab.id);
    const now = (await chrome.tabs.get(tab.id)).url;
    if (!siteCheckFor(tab.id, now).allowed) throw new SiteBlocked(`opened tab ${tab.id}, but it was redirected: ${siteRefusal(now, siteCheckFor(tab.id, now).reason)}`);
    if (!(await nextReady(tab.id, p.__next))) await settle(tab.id, 8000, { quietMs: 400 });
  }
  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  const narrow = win && win.width < MIN_WIDTH && SitePolicy.orgInfo(url)
    ? `the window is ${win.width}px wide, so Lightning hides buttons and tabs in "More" menus. ${tab.windowId === lane.windowId ? 'Widen it with browser_window width: 1400.' : 'It is the user\'s own window: do not resize or maximize it; if the width matters, use browser_open where: "window".'}`
    : null;
  return { ...(await pageReport(tab.id, before)), cdp: hasCdp ? 'attached' : `unavailable: ${dbgRec(tab.id).cdpUnavailable}`, ...(narrow ? { windowNote: narrow } : {}) };
}

const commands = {
  async status(p = {}) {
    await ready;
    const lane = laneOf(p);
    return {
      browser: browserName(), version: chrome.runtime.getManifest().version, paused: S.paused,
      openMode: S.openMode, session: lane.label, controlledTabs: ownTabs(lane.id), lastTabId: lane.lastTabId,
      ...(debuggerNote(lane.lastTabId) ? { debugger: debuggerNote(lane.lastTabId) } : {}),
      ...(lane.agent ? { brief: lane.brief || 'none yet (needed before writes: browser_brief)', mode: lane.mode || { mode: 'explore' } } : {}),
      sessions: Object.values(S.lanes).map((l) => ({
        session: l.label, you: l.id === lane.id, tabs: ownTabs(l.id).length, busy: laneBusy(l.id),
        idleMin: Math.round((Date.now() - (l.lastSeen || l.since)) / 60_000),
      })),
      laneEnd: { closeTabs: S.closeOnEnd, idleMinutes: S.laneIdleMin },
      orgSetupAllowed: Object.values(S.orgConsent || {}).map((c) => c.host),
      productionWritesAllowed: Object.values(S.prodWrites || {}).filter((g) => g.until > Date.now()).map((g) => `${g.host} until ${new Date(g.until).toISOString()}`),
      waitingForApproval: Object.values(S.approvals || {}).filter((a) => a.status === 'pending' && a.key.startsWith(`${lane.id}|`)).map((a) => a.what),
      ...(Object.keys(S.managed || {}).length ? { policy: S.managed } : {}),
      sites: { allow: S.allowList, block: S.blockList, rule: 'the block list wins; an empty allow list allows every site that is not blocked', defaultsVersion: S.sitesDefaultsVersion || 1, currentDefaults: SitePolicy.DEFAULTS_VERSION },
    };
  },

  // Re-read the unpacked extension from disk (picks up code changes). The
  // worker restarts and reconnects to the hub within a few seconds.
  async reload(p = {}) {
    await ready;
    // A reload stops every command in flight, including other sessions' ones.
    const me = laneOf(p).id;
    const others = Object.keys(S.lanes).filter((id) => id !== me && laneBusy(id));
    if (others.length && !p.force) {
      throw new Error(`Not reloaded: another Claude session is running a command right now (${others.map(laneName).join(', ')}) and a reload would break it. Try again in a moment, or pass force: true.`);
    }
    setTimeout(() => chrome.runtime.reload(), 200);
    // A dialog open during a reload can no longer be answered through the
    // debugger afterwards (the new worker attaches after it opened).
    const open = [...dbg.entries()].filter(([, d]) => d.dialog).map(([id, d]) => `tab ${id}: ${d.dialog.type}`);
    return { reloading: true, version: chrome.runtime.getManifest().version, ...(open.length ? { warning: `JavaScript dialog open (${open.join(', ')}); after the reload browser_dialog cannot answer it - the user must, or close the tab` } : {}) };
  },

  // Resize / maximize the window of a controlled tab, and zoom the tab.
  // Zoom is per tab, so the user's other tabs on the same site are unaffected.
  async window(p) {
    const tab = await tabFor(p);
    const upd = {};
    if (p.state) upd.state = p.state;
    for (const k of ['width', 'height', 'left', 'top']) if (p[k] != null) upd[k] = Math.round(p[k]);
    if (Object.keys(upd).length) {
      if ((upd.width || upd.height || upd.left != null || upd.top != null) && !upd.state) upd.state = 'normal';
      try {
        await chrome.windows.update(tab.windowId, upd);
      } catch (e) {
        // new size would put the window mostly off-screen at its current position
        if (!/bounds/i.test(e.message) || upd.left != null || upd.top != null) throw e;
        await chrome.windows.update(tab.windowId, { ...upd, left: 0, top: 0 });
      }
    }
    if (p.zoom != null) {
      await chrome.tabs.setZoomSettings(tab.id, { mode: 'automatic', scope: 'per-tab' });
      const cur = await chrome.tabs.getZoom(tab.id);
      const STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
      let z = p.zoom;
      if (z === 'in') z = STEPS.find((s) => s > cur + 0.001) ?? 5;
      else if (z === 'out') z = [...STEPS].reverse().find((s) => s < cur - 0.001) ?? 0.25;
      else if (z === 'reset') z = 1;
      z = Number(z);
      if (!(z >= 0.25 && z <= 5)) throw new Error('zoom must be in, out, reset or a factor between 0.25 and 5');
      await chrome.tabs.setZoom(tab.id, z);
      await sleep(300);
    }
    const w = await chrome.windows.get(tab.windowId);
    const vp = await callFrame(tab.id, 0, 'ping').catch(() => null);
    return {
      tabId: tab.id, windowId: w.id, state: w.state, width: w.width, height: w.height, left: w.left, top: w.top,
      zoom: await chrome.tabs.getZoom(tab.id), viewport: vp?.viewport,
    };
  },

  // A session sees its own tabs and tabs the user shared (not claimed yet);
  // all=true lists every tab, with the session that owns it. For the
  // popup (__popup) every controlled tab is listed.
  async tabs(p = {}) {
    await ready;
    const lane = p.__popup ? null : laneOf(p);
    const tabs = await chrome.tabs.query({});
    return tabs
      .filter((t) => p.all || (S.controlled[t.id] && (!lane || !S.owner[t.id] || S.owner[t.id] === lane.id)))
      .map((t) => {
        const owner = S.owner[t.id];
        return {
          tabId: t.id, windowId: t.windowId, title: t.title, url: t.url, active: t.active,
          controlled: S.controlled[t.id] || false, status: t.status,
          ...(S.controlled[t.id] ? { session: owner ? laneName(owner) : null, ...(lane ? { yours: !owner || owner === lane.id } : {}) } : {}),
        };
      });
  },

  // Read the org's setup through the UI API: { org?, paths: [...] }. Read-only;
  // needs the user's consent for that org (popup). No brief needed.
  async orgRead(p) {
    await ready;
    const org = await orgFor(p);
    const paths = (Array.isArray(p.paths) ? p.paths : [p.path]).filter(Boolean).slice(0, 10);
    if (!paths.length) throw new Error('paths is required');
    const results = {};
    for (const path of paths) results[path] = await uiApiGet(org.host, path);
    return { host: org.host, orgType: org.type, orgKey: orgKeyOf(org), results };
  },

  // Record the session's brief (agreed with the user). Required before any
  // write by an AI agent session; keeps the lane in the brief's org.
  async setBrief(p) {
    await ready;
    const lane = laneOf(p);
    const b = p.brief || {};
    const info = SitePolicy.orgInfo(b.org || '');
    if (!info) throw new Error(`brief.org must be the Salesforce org's URL or host, e.g. https://acme--uat.sandbox.lightning.force.com (got "${b.org || ''}")`);
    for (const k of ['target', 'expected']) if (!String(b[k] || '').trim()) throw new Error(`brief.${k} is required: ${k === 'target' ? 'what to test' : 'what counts as working (or "derive from the change / org setup", if the user agreed)'}`);
    if (!['read-only', 'write'].includes(b.data)) throw new Error('brief.data must be "read-only" or "write" (may you create or change test data?)');
    if (b.data === 'write' && info.type === 'production' && !b.allowProduction) {
      throw new Error(`${info.host} looks like a production org (its address has no sandbox, developer or scratch part). Writes there need the user's explicit permission: ask them, then pass allowProduction: true.`);
    }
    lane.brief = {
      org: `https://${info.host}`, orgType: info.type, target: String(b.target).slice(0, 500), expected: String(b.expected).slice(0, 1000),
      data: b.data, rules: b.rules ? String(b.rules).slice(0, 1000) : undefined, cleanup: b.cleanup !== false,
      ...(b.allowProduction ? { allowProduction: true } : {}), setAt: new Date().toISOString(),
    };
    await saveSession();
    return { brief: lane.brief, note: lane.brief.data === 'write' ? 'Writes allowed in this org for this session.' : 'Read-only: writes stay refused until a new brief allows them.' };
  },

  // Switch the session between explore, plan and guided mode (planmode.js).
  // Claude may turn guided mode on; only the user turns it off (popup).
  async setMode(p) {
    await ready;
    const lane = laneOf(p);
    const m = PlanMode.makeMode(p.mode, 'agent', p.reason);
    if (m.error) throw new Error(m.error);
    if (m.mode === 'free' && lane.mode?.mode !== 'free') {
      throw new Error('Only the user can turn free walk on, in the extension popup (the mode next to this session). Ask them if you need to work on sites outside Salesforce without a brief.');
    }
    if (isGuided(lane) && m.mode !== 'guided') {
      throw new GuidedOnly(`This session is in guided mode${lane.mode.by === 'user' ? ', turned on by the user' : ''}. Only the user can turn it off, in the extension popup. Ask them if you need to act on the page yourself.`);
    }
    lane.mode = m;
    await saveSession();
    const note = { plan: 'Plan mode: only planned steps act on the page (browser_plan action=run); reading stays allowed.', guided: 'Guided mode: the user does every click; show them where with browser_highlight. Only the user can turn it off.', free: 'Free walk (on).' }[m.mode] || 'SF mode.';
    return { mode: m.mode, note };
  },

  // The session's work is done: release (or close) its tabs and end its lane.
  async endSession(p = {}) {
    const lane = laneOf(p);
    return endLane(lane.id, { closeTabs: p.closeTabs ?? S.closeOnEnd, why: 'ended by the session' });
  },

  async open(p) {
    let { url = 'about:blank', where } = p;
    const t0 = Date.now();
    await ready;
    if (S.paused) throw new Error('SF Test Bridge is paused by the user.');
    const lane = laneOf(p);
    // guided mode: the user clicks, so opening a page to read and mark follows
    // only the organization's lists (same as reading it)
    assertSite(url, lane);
    assertBriefOrg(lane, url);
    where = where || S.openMode;
    let tab;
    if (where === 'window') {
      // each session gets its own window
      let winOk = false;
      if (lane.windowId != null) winOk = !!(await chrome.windows.get(lane.windowId).catch(() => null));
      if (winOk) tab = await chrome.tabs.create({ windowId: lane.windowId, url: 'about:blank', active: true });
      else {
        const w = await chrome.windows.create({ url: 'about:blank', focused: true, type: 'normal' });
        await widenWindow(w);
        lane.windowId = w.id;
        tab = w.tabs[0];
      }
    } else {
      tab = await chrome.tabs.create({ url: 'about:blank', active: true });
    }
    // tracked like the other commands, so the log can say where the time went
    const run = { id: ++runSeq, method: 'open', netSeq: 0, step: 'opening the tab', stepAt: t0, started: t0, cancelled: null, phases: {} };
    runs.set(tab.id, run);
    try {
      const r = await openIn(tab, p, url, lane);
      endPhase(run);
      return { ...r, __ms: { total: Date.now() - t0, ...run.phases } };
    } finally { if (runs.get(tab.id) === run) runs.delete(tab.id); }
  },

  // Closing the last tab of a window closes the window too, which has cost
  // the hub connection before. Keep the window: open a blank tab first.
  async close(p) {
    const tab = await tabFor(p, { anySite: true });
    const siblings = await chrome.tabs.query({ windowId: tab.windowId });
    let kept;
    if (siblings.length <= 1) {
      const blank = await chrome.tabs.create({ windowId: tab.windowId, url: 'about:blank', active: true });
      kept = blank.id;
    }
    const { closed, unsaved } = await removeTab(tab.id, { discard: !isGuided(laneOf(p)) });
    if (!closed) throw new Error(`tab ${tab.id} is still open: ${unsaved ? 'the user has unsaved changes in it, so it was left to them' : 'the browser asks something there (for example "Leave site?"); ask the user to answer it'}. It is no longer controlled by this session.`);
    const notes = [unsaved && 'the page had unsaved changes; they were discarded', kept && `it was the last tab in its window; opened a blank tab (${kept}) first so the window stays open`].filter(Boolean);
    return { closed: tab.id, ...(notes.length ? { note: notes.join('; ') } : {}) };
  },

  // onBeforeUnload: what to do when the page asks "Leave site? Changes you
  // made may not be saved" (unsaved inline edit / form):
  //   report (default) - stay on the page (unsaved changes kept) and fail with that message
  //   accept           - leave the page, discarding the unsaved changes
  //   dismiss          - stay on the page and return normally with a note
  async navigate(p) {
    const action = p.action || (p.url ? 'goto' : null);
    // Leaving a blocked page is allowed (goto an allowed URL, or back);
    // reload / forward on it is not.
    const tab = await tabFor(p, { anySite: action === 'goto' || action === 'back' });
    if (action === 'goto') { assertSite(p.url); assertBriefOrg(laneOf(p), p.url); }
    const before = siteCheck(tab.url).allowed ? await marks(tab.id) : null;
    const mode = p.onBeforeUnload || 'report';
    if (!/^(report|accept|dismiss)$/.test(mode)) throw new Error('onBeforeUnload must be report, accept or dismiss');
    const fromUrl = tab.url;
    let start;
    if (action === 'goto') {
      if (await canCdp(tab.id)) {
        start = async () => {
          const r = await cdp(tab.id, 'Page.navigate', { url: p.url }, 60_000);
          if (r.errorText && !/ERR_ABORTED/.test(r.errorText)) throw new Error(`navigation failed: ${r.errorText}`);
        };
      } else start = () => chrome.tabs.update(tab.id, { url: p.url });
    } else if (action === 'back') start = () => chrome.tabs.goBack(tab.id);
    else if (action === 'forward') start = () => chrome.tabs.goForward(tab.id);
    else if (action === 'reload') start = () => chrome.tabs.reload(tab.id, { bypassCache: !!p.bypassCache });
    else throw new Error('give url, or action: back | forward | reload');

    const d = dbgRec(tab.id);
    let note;
    // A beforeunload dialog already open (left over from an earlier action).
    const answer = async () => {
      if (d.dialog?.type !== 'beforeunload') return false;
      step(tab.id, 'answering the beforeunload dialog');
      if (mode === 'accept') {
        await cdp(tab.id, 'Page.handleJavaScriptDialog', { accept: true }, 5000);
        d.dialog = null;
        note = 'the page had unsaved changes ("Leave site?"); left it and discarded them (onBeforeUnload: accept)';
        return false;
      }
      await cdp(tab.id, 'Page.handleJavaScriptDialog', { accept: false }, 5000);
      d.dialog = null;
      const msg = `navigation not done: the page has unsaved changes and asked "Leave site?" (beforeunload). Stayed on ${fromUrl}; the unsaved changes are still there. Save or cancel them first, or pass onBeforeUnload: "accept" to discard them.`;
      if (mode === 'report') throw new Error(msg);
      note = msg.replace('navigation not done', 'stayed on the page (onBeforeUnload: dismiss)');
      return true;
    };
    if (await answer()) return { note, ...(await pageReport(tab.id, before)) };
    step(tab.id, `navigating${action === 'goto' ? ` to ${p.url}` : ` (${action})`}`);
    let done = false;
    let navErr = null;
    start().then(() => { done = true; }, (e) => { navErr = e; done = true; });
    // Page.navigate does not return while a beforeunload dialog is open.
    for (const t0 = Date.now(); !done && Date.now() - t0 < 60_000;) {
      if (await answer()) return { note, ...(await pageReport(tab.id, before)) };
      await sleep(100);
    }
    if (navErr) throw navErr;
    await pageLoaded(tab.id, p.timeoutMs || 30_000);
    if (await answer()) return { note, ...(await pageReport(tab.id, before)) };
    if (await nextReady(tab.id, p.__next)) return { ...(note ? { note } : {}), ...(await pageReport(tab.id, before)) };
    await settle(tab.id, 8000, { quietMs: 400 });
    return { ...(note ? { note } : {}), ...(await pageReport(tab.id, before)) };
  },

  // Clear what the browser cached for the tab's origin, then reload past the
  // cache, IndexedDB included (Lightning keeps component data there). Cookies
  // and local storage stay, so the login does too.
  async hardReload(p) {
    const tab = await tabFor(p);
    let url;
    try { url = new URL(tab.url); } catch { /* refused below */ }
    if (!/^https?:$/.test(url?.protocol)) throw new Error(`hard reload needs an http(s) page; this tab is on ${tab.url || 'no page'}`);
    step(tab.id, `clearing the cache of ${url.origin}`);
    await chrome.browsingData.remove({ origins: [url.origin] }, { cache: true, cacheStorage: true, serviceWorkers: true, indexedDB: true });
    const report = await commands.navigate({ ...p, tabId: tab.id, url: undefined, action: 'reload', bypassCache: true });
    return { cacheCleared: url.origin, ...report };
  },

  async snapshot(p) {
    const tab = await tabFor(p);
    if (p.loadAll) await loadAllContent(tab.id);
    const maxChars = p.maxChars || 20_000;
    let budget = maxChars;
    const parts = [`Page: ${tab.title}`, `URL: ${tab.url}`, `Tab: ${tab.id}`];
    const d = dbg.get(tab.id);
    if (d?.dialog) parts.push(`!! JavaScript ${d.dialog.type} dialog open: "${d.dialog.message}" - use browser_dialog`);
    let truncated = 0;
    for (const f of await frames(tab.id)) {
      if (budget < 200) { truncated++; continue; }
      step(tab.id, `reading frame ${f.frameId}`);
      const snap = await callFrame(tab.id, f.frameId, 'snapshot', { mode: p.mode, maxChars: budget, prefix: prefixFor(f.frameId) })
        .catch((e) => ({ error: e.message, lines: [] }));
      if (!snap.lines.length && f.frameId !== 0) continue;
      const block = [];
      if (f.frameId !== 0) block.push(`\n--- frame f${f.frameId}: ${snap.url || f.url} ---`);
      if (snap.error) block.push(`(could not read frame: ${snap.error})`);
      block.push(...snap.lines);
      truncated += snap.truncated || 0;
      const text = block.join('\n');
      budget -= text.length;
      parts.push(text);
    }
    if (truncated) parts.push(`\n… ${truncated} more element(s) omitted (maxChars=${maxChars}). Use browser_get_text, a larger maxChars, or scroll/act on a smaller region.`);
    return { text: parts.join('\n') };
  },

  async click(p) {
    const tab = await tabFor(p);
    let loc;
    let via;
    try {
      loc = await locate(tab.id, p);
    } catch (e) {
      // A tab that does not fit the bar lives in its "More" overflow menu
      // (console workspace tabs, record page tabs, app nav items).
      const wantsTab = p.text && Array.isArray(p.role) && p.role.includes('tab');
      if (!wantsTab) throw e;
      const more = await locate(tab.id, { text: 'Show additional tabs', role: ['button'], within: p.within, timeoutMs: 0, scrollToFind: false })
        .catch(() => locate(tab.id, { text: 'More', role: ['button'], within: p.within, timeoutMs: 0, scrollToFind: false }))
        .catch(() => null);
      if (!more) throw e;
      await clickLoc(tab.id, more);
      loc = await locate(tab.id, { text: p.text, exact: p.exact, role: ['menuitem', 'option', 'tab', 'link'], scope: 'page', timeoutMs: 3000, scrollToFind: false })
        .catch(async () => { await pressKey(tab.id, 'Escape').catch(() => {}); throw e; });
      via = 'overflow "More" menu';
    }
    const name = String(loc.el.name || '').trim();
    if (COMMIT_BUTTON.test(name) || WRITE_CLICK.test(name)) requireWrite(p, `clicking "${name}"`, DESTRUCTIVE.exec(name)?.[1] || null);
    const before = await marks(tab.id);
    const open = await currentModal(tab.id);
    const modalBefore = COMMIT_BUTTON.test(loc.el.name || '') ? open : null;
    const { how, note } = await clickLoc(tab.id, loc, p);
    if (!modalBefore) await settle(tab.id, p.waitMs ?? 3000, { hold: 250, leave: /^(cancel|close|discard)\b/i.test(name) ? open : null });
    const outcome = modalBefore ? await awaitOutcome(tab.id, modalBefore) : undefined;
    return withToasts({ clicked: describeEl(loc.el), via, how, note, ambiguous: ambiguity(loc.el, p), outcome: outcome?.result, ...(await pageReport(tab.id, before)) }, outcome);
  },

  // Fill form fields by visible label: text, textarea, picklist (lightning-combobox),
  // lookup, checkbox/toggle, radio group, native select, date. Modal-aware.
  async fill(p) {
    const tab = await tabFor(p);
    const before = await marks(tab.id);
    // no fields but a submit: just the button (a required field left empty)
    const specs = p.fields?.length ? p.fields : p.submit && !p.label ? [] : [{ label: p.label, value: p.value }];
    const results = [];
    for (const f of specs) {
      if (!f.label) throw new Error('each field needs a label');
      try {
        results.push(await fillField(tab.id, { scope: p.scope, frame: p.frame, ...f }));
      } catch (e) {
        results.push({ label: f.label, error: e.message, ...(e.inlineEdit ? { inlineEdit: true } : {}), ...(e.details ? { details: e.details } : {}) });
        if (!p.continueOnError) break;
      }
    }
    let submitted;
    const inline = results.some((r) => r.inlineEdit);
    if (p.submit && !results.some((r) => r.error)) {
      step(tab.id, `clicking "${p.submit}"`);
      const loc = await locate(tab.id, { text: p.submit, exact: true, role: ['button'], scope: p.scope || 'auto' })
        .catch(() => locate(tab.id, { text: p.submit, role: ['button', 'link', 'clickable'], scope: p.scope || 'auto' }));
      const modalBefore = await currentModal(tab.id);
      submitted = { button: describeEl(loc.el), ...(await clickLoc(tab.id, loc)) };
      if (modalBefore) submitted.outcome = await awaitOutcome(tab.id, modalBefore);
      else if (inline || /^save\b/i.test(loc.el.name || '')) submitted.outcome = await awaitInlineOutcome(tab.id, loc);
      else await settle(tab.id, 6000);
    }
    const out = { fields: results, submitted, ...(await pageReport(tab.id, before)) };
    if (inline && (!p.submit || !submitted)) out.note = 'inline edit is still open with unsaved changes: click Save or Cancel (or fill with submit "Save"); leaving the page now asks "Leave site?"';
    return withToasts(out, submitted?.outcome);
  },

  // Click a record action (highlights panel), using the "Show more actions"
  // overflow menu when the action is not shown directly.
  async recordAction(p) {
    const tab = await tabFor(p);
    const before = await marks(tab.id);
    const label = p.label;
    const roles = ['button', 'menuitem', 'link'];
    const tryFind = (scope, exact, timeoutMs = 0) => locate(tab.id, { text: label, exact, role: roles, scope, timeoutMs, scrollToFind: false }).catch(() => null);
    // in a narrow header most actions are in the overflow menu: once that button
    // is there, a label not shown beside it will not appear any more
    let seenMore = 0;
    let loc = await poll(async () => {
      const x = await tryFind('header', true);
      if (x) return x;
      const more = await locateOnce(tab.id, { text: 'Show more actions', role: ['button'], scope: 'header' }).catch(() => null);
      seenMore = more ? seenMore + 1 : 0;
      return seenMore >= 3 ? 'menu' : null;
    }, 3000, 150);
    if (loc === 'menu') loc = null;
    loc = loc || (await tryFind('header', false));
    let via = 'highlights panel';
    if (!loc) {
      const more = await locate(tab.id, { text: 'Show more actions', role: ['button'], scope: 'header', timeoutMs: 1000 })
        .catch(() => locate(tab.id, { text: 'more actions', role: ['button'], scope: 'header', timeoutMs: 0 }))
        .catch(() => null);
      if (more) {
        await clickLoc(tab.id, more);
        loc = await locate(tab.id, { text: label, exact: true, role: ['menuitem'], scope: 'page', timeoutMs: 4000 })
          .catch(() => locate(tab.id, { text: label, role: ['menuitem'], scope: 'page', timeoutMs: 0 })).catch(() => null);
        via = 'Show more actions menu';
      }
    }
    if (!loc && p.anywhere !== false) {
      loc = (await tryFind('page', true)) || null;
      via = 'page';
    }
    if (!loc) {
      const avail = await callFrame(tab.id, 0, 'headerActions', {}).catch(() => []);
      await pressKey(tab.id, 'Escape').catch(() => {});
      throw new Error(`record action "${label}" not found. Visible header actions: ${avail.map((a) => a.name).join(' | ') || '(none - is a record page open?)'}`);
    }
    const r = await clickLoc(tab.id, loc);
    await settle(tab.id, 5000);
    // waitForModal: true (default, 4s) / false / a number of ms (slow console apps)
    if (p.waitForModal !== false) await poll(() => callFrame(tab.id, 0, 'modal'), typeof p.waitForModal === 'number' ? Math.min(p.waitForModal, 60_000) : 4000, 250);
    return { action: label, via, clicked: describeEl(loc.el), ...r, ...(await pageReport(tab.id, before)) };
  },

  // Salesforce Path on a record page.
  //   action "read" (default): stages (complete/current/incomplete), the
  //     current and selected stage, time in stage, key fields and guidance
  //     (details: false skips opening the key-fields panel). stage: show that
  //     stage's key fields and guidance.
  //   action "select": click a stage (shows its key fields/guidance).
  //   action "mark": optionally select `stage`, then click the mark button
  //     ("Mark as Current Stage" / "Mark Stage as Complete" / "Select Closed
  //     Stage"; `button` requires a specific label). closedStage picks the
  //     value in the closed-stage dialog. Returns the outcome, toasts and errors.
  //   action "editKeyFields": open the key fields' Edit and return the
  //     editable fields; with `fields` fill them, and with submit (default
  //     "Save" when fields are given) save and return the outcome.
  async path(p) {
    const tab = await tabFor(p);
    const before = await marks(tab.id);
    const action = p.action || 'read';
    if (!/^(read|select|mark|editKeyFields)$/.test(action)) throw new Error('action must be read, select, mark or editKeyFields');
    step(tab.id, 'reading the Path');
    const read = () => callFrame(tab.id, 0, 'pathState', {});
    let st = await poll(read, p.timeoutMs ?? 5000, 300);
    if (!st) {
      await loadAllContent(tab.id, 6);
      st = await read();
    }
    if (!st) throw new Error('no Path on this page (no .slds-path stages found). Is a record page with a Path component open?');
    const loc = (ref, el) => locFromRef(ref, el);
    const fmt = (s) => s.stages.map((x) => `${x.name} [${x.state}${x.selected && x.state !== 'current' ? ', selected' : ''}]`).join(' > ');
    const findStage = (s, name) => {
      const w = norm(name);
      const hit = s.stages.find((x) => norm(x.name) === w) || s.stages.find((x) => norm(x.name).startsWith(w));
      if (!hit) throw new Error(`no stage "${name}". Stages: ${s.stages.map((x) => x.name).join(' | ')}`);
      return hit;
    };
    const selectStage = async (name) => {
      const sg = findStage(st, name);
      if (!sg.selected) {
        step(tab.id, `selecting stage "${sg.name}"`);
        await clickLoc(tab.id, loc(sg.ref, { role: 'option', name: sg.name, ref: sg.ref }), { method: 'auto' });
        await settle(tab.id, 3000);
        st = await poll(async () => { const x = await read(); return x && x.selected && norm(x.selected) === norm(sg.name) && (!x.expanded || x.keyFields?.length) ? x : null; }, 5000, 250) || await read();
      }
      return sg;
    };
    const expand = async () => {
      if (st.expanded && !st.keyFields?.length && !st.guidance) {
        // panel open (it stays open across page loads) but still rendering
        st = await poll(async () => { const x = await read(); return x?.keyFields?.length ? x : null; }, 6000, 250) || st;
      }
      if (st.expanded || !st.toggle) return;
      step(tab.id, 'opening the key fields / guidance panel');
      await clickLoc(tab.id, loc(st.toggle.ref, { role: 'button', name: st.toggle.name, ref: st.toggle.ref }));
      // the key fields render a moment after the panel opens
      st = await poll(async () => { const x = await read(); return x?.expanded && x.keyFields?.length ? x : null; }, 6000, 250) || await read();
    };
    const result = (extra) => ({
      ...extra,
      stages: fmt(st), current: st.current, selected: st.selected, timeInStage: st.timeInStage,
      ...(st.keyFields ? { keyFields: st.keyFields.map((f) => `${f.label}${f.required ? '*' : ''}: ${f.value || '(empty)'}`), keyFieldsMode: st.keyFieldsMode } : {}),
      ...(st.guidance ? { guidance: st.guidance } : {}),
      markButton: st.markButton?.name,
    });

    if (p.stage && action !== 'mark') await selectStage(p.stage);
    if (action === 'read' || action === 'select') {
      if (p.details !== false && action === 'read') await expand();
      return { ...result({}), ...(await pageReport(tab.id, before)) };
    }

    if (action === 'mark') {
      if (p.stage) await selectStage(p.stage);
      const btn = st.markButton;
      if (!btn) throw new Error(`no mark button on the Path (selected: ${st.selected || st.current})`);
      if (p.button && !norm(btn.name).startsWith(norm(p.button))) throw new Error(`the Path button is "${btn.name}", not "${p.button}" (selected stage: ${st.selected || st.current})`);
      if (btn.disabled) throw new Error(`the Path button "${btn.name}" is disabled`);
      const from = st.current;
      const seen = [];
      const collect = async () => {
        const a = await callFrame(tab.id, 0, 'alerts').catch(() => null);
        for (const t of a?.alerts || []) if (!seen.includes(t)) seen.push(t);
        return a;
      };
      step(tab.id, `clicking "${btn.name}"`);
      await clickLoc(tab.id, loc(btn.ref, { role: 'button', name: btn.name, ref: btn.ref }));
      await settle(tab.id, 4000);
      let outcome;
      const modal = await currentModal(tab.id);
      if (modal) {
        // "Select Closed Stage" dialog
        if (!p.closedStage) {
          return { ...result({ clicked: btn.name, outcome: `dialog open: ${modal}. Pass closedStage (e.g. "Closed Won") to choose.` }), ...(await pageReport(tab.id, before)) };
        }
        step(tab.id, `choosing closed stage "${p.closedStage}"`);
        await fillField(tab.id, { label: 'Stage', value: p.closedStage, scope: 'modal' });
        const ok = await locate(tab.id, { text: 'Save', exact: true, role: ['button'], scope: 'modal', timeoutMs: 2000 })
          .catch(() => locate(tab.id, { text: 'Done', exact: true, role: ['button'], scope: 'modal', timeoutMs: 1000 }));
        await clickLoc(tab.id, ok);
        outcome = (await awaitOutcome(tab.id, modal)).result;
      }
      step(tab.id, 'waiting for the stage change');
      let res = 'no change';
      await pollWhileBusy(tab.id, async () => {
        const a = await collect();
        const bad = await saveError(tab.id);
        if (bad) { res = 'error shown'; if (!seen.includes(bad)) seen.push(bad); return true; }
        const x = await read();
        if (x) st = x;
        if (x && x.current !== from) { res = `stage changed: ${from} -> ${x.current}`; return true; }
        if (/error|snag|review|required|invalid|can't|cannot|must|choose/i.test((a?.alerts || []).join(' '))) { res = 'error shown'; return true; }
        return false;
      }, p.waitMs ?? 12_000, 300);
      if (res.startsWith('stage changed')) await poll(async () => (await collect(), seen.some((t) => /changed|success|saved|updated/i.test(t))), 2500, 250);
      st = (await read()) || st;
      const report = await pageReport(tab.id, before);
      const out = { ...result({ clicked: btn.name, outcome: outcome ? `${outcome}; ${res}` : res }), ...report };
      return withToasts(out, { toasts: seen });
    }

    // editKeyFields
    await expand();
    if (st.keyFieldsMode !== 'edit') {
      if (!st.editRef) throw new Error(`the key fields panel has no Edit button (key fields: ${(st.keyFields || []).map((f) => f.label).join(', ') || 'none'})`);
      step(tab.id, 'opening key fields Edit');
      await clickLoc(tab.id, loc(st.editRef, { role: 'button', name: 'Edit', ref: st.editRef }));
      // Depending on the org the key fields open inline or in an "Edit <Object>" modal.
      await poll(async () => { const x = await read(); return x?.keyFieldsMode === 'edit' || (await currentModal(tab.id)); }, 8000, 250);
      await settle(tab.id, 3000);
      st = (await read()) || st;
    }
    const modal = st.keyFieldsMode === 'edit' ? null : await currentModal(tab.id);
    if (!modal && st.keyFieldsMode !== 'edit') throw new Error('key fields Edit did not open an editor');
    const scope = modal ? 'modal' : 'page';
    if (!p.fields?.length) {
      const editable = modal
        ? (await callFrame(tab.id, 0, 'formFields', { scope: 'modal' })).map((f) => `${f.label} (${f.kind})${f.required ? '*' : ''}: ${f.value || '(empty)'}`)
        : (st.keyFields || []).filter((f) => f.editable).map((f) => f.label);
      return { ...result({ editor: modal ? `modal "${modal}"` : 'inline', editable }), ...(await pageReport(tab.id, before)) };
    }
    const filled = [];
    for (const f of p.fields) {
      try { filled.push(await fillField(tab.id, { scope, inline: false, ...f })); } catch (e) {
        filled.push({ label: f.label, error: e.message, ...(e.details ? { details: e.details } : {}) });
        break;
      }
    }
    let submitted;
    const submit = p.submit ?? 'Save';
    if (submit && !filled.some((r) => r.error) && modal) {
      const sLoc = await locate(tab.id, { text: submit, exact: true, role: ['button'], scope: 'modal' });
      submitted = { button: describeEl(sLoc.el), ...(await clickLoc(tab.id, sLoc)) };
      submitted.outcome = await awaitOutcome(tab.id, modal);
      st = (await read()) || st;
    } else if (submit && !filled.some((r) => r.error)) {
      st = (await read()) || st;
      const ref = /^save$/i.test(submit) ? st.saveRef : /^cancel$/i.test(submit) ? st.cancelRef : null;
      const sLoc = ref ? loc(ref, { role: 'button', name: submit, ref }) : await locate(tab.id, { text: submit, exact: true, role: ['button'], scope: 'page' });
      submitted = { button: describeEl(sLoc.el), ...(await clickLoc(tab.id, sLoc)) };
      await settle(tab.id, 3000);
      submitted.outcome = await awaitInlineOutcome(tab.id, sLoc);
      st = (await read()) || st;
    }
    return withToasts({ ...result({ editor: modal ? `modal "${modal}"` : 'inline', fields: filled, submitted }), ...(await pageReport(tab.id, before)) }, submitted?.outcome);
  },

  // Options of a dropdown/combobox (opens it first if needed).
  async options(p) {
    const tab = await tabFor(p);
    const read = async (loc) => {
      const list = () => callFrame(tab.id, loc.frameId, 'listOptions', { ...loc.params, strict: true });
      let r = await list();
      const wasOpen = r.open && r.options.length > 0;
      if (!wasOpen) {
        await clickLoc(tab.id, loc);
        r = (await poll(async () => { const x = await list(); return x.open && x.options.length ? x : null; }, 4000)) || r;
      }
      // Close what was opened here. Escape only while it is open: otherwise it would close the form.
      if (!wasOpen && !p.keepOpen && (await list().catch(() => ({}))).open) {
        await pressKey(tab.id, 'Escape').catch(() => {});
        await poll(async () => !(await list()).open, 1000);
      }
      const open = (await list().catch(() => r)).open;
      if (!wasOpen && !open) listRead.add(tab.id);
      return { field: describeEl(loc.el), open, options: r.options };
    };
    if (!Array.isArray(p.labels)) return read(p.label ? await locateField(tab.id, p.label, p) : await locate(tab.id, p));
    const fields = [];
    for (const label of p.labels.slice(0, 30)) {
      try {
        fields.push({ label, ...(await read(await locateField(tab.id, label, { ...p, timeoutMs: fields.some((f) => f.options) ? 500 : 5000 }))) });
      } catch (e) {
        if (e instanceof Cancelled || e instanceof TabBlocked) throw e;
        fields.push({ label, error: e.message });
      }
    }
    return { fields };
  },

  async hover(p) {
    const tab = await tabFor(p);
    const loc = await locate(tab.id, p);
    const pt = await pointOf(tab.id, loc);
    await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y }, 5000);
    await settle(tab.id, 1500, { hold: 500 });
    return { hovered: describeEl(loc.el), covered: pt.covered ? pt.coveredBy : undefined };
  },

  async type(p) {
    const tab = await tabFor(p);
    // Text targets only match editable elements (never a link or button).
    const loc = await locate(tab.id, p.text && !p.role ? { ...p, role: ['textbox', 'searchbox', 'combobox', 'spinbutton'] } : p);
    // typing into a search box only looks something up
    const isSearch = loc.el.role === 'searchbox' || loc.el.type === 'search' || /\bsearch\b/i.test(loc.el.name || '');
    if (!isSearch) requireWrite(p, `typing into "${loc.el.name || loc.el.role}"`);
    const before = await marks(tab.id);
    const how = await typeLoc(tab.id, loc, String(p.value ?? ''), { clear: p.clear !== false, slowly: p.slowly, method: p.method });
    if (p.submit) {
      if (how === 'trusted' || await canCdp(tab.id)) await pressKey(tab.id, 'Enter');
      else throw new Error('submit needs the debugger (CDP), which is unavailable on this tab');
    }
    await settle(tab.id, p.submit ? 5000 : 1500, { hold: 500 });
    const after = await callFrame(tab.id, loc.frameId, 'value', loc.params).catch(() => null);
    return { typedInto: describeEl(loc.el), how, value: after?.value, ...(await pageReport(tab.id, before)) };
  },

  async select(p) {
    const tab = await tabFor(p);
    const loc = await locate(tab.id, p);
    const before = await marks(tab.id);
    const values = Array.isArray(p.values) ? p.values : [p.values];
    const r = await callFrame(tab.id, loc.frameId, 'select', { ...loc.params, values });
    await settle(tab.id, 2000);
    return { selected: r.selected, in: describeEl(loc.el), ...(await pageReport(tab.id, before)) };
  },

  async key(p) {
    const tab = await tabFor(p);
    // "Escape" right after browser_options: the dropdown is closed already, and
    // the key would close the form instead.
    if (p.key === 'Escape' && listRead.delete(tab.id)) return { pressed: 'nothing: browser_options had already closed the dropdown (Escape would have closed the form; press it again if you want that)' };
    const before = await marks(tab.id);
    if (p.ref || p.selector || p.text) {
      const loc = await locate(tab.id, p);
      if (loc.el.type === 'password') throw new Error(PASSWORD_REFUSAL);
      await callFrame(tab.id, loc.frameId, 'focus', loc.params);
    }
    if (!/^(Shift\+)?Tab$|^Escape$/i.test(p.key) && await anyFrame(tab.id, 'activeIsPassword')) throw new Error(PASSWORD_REFUSAL);
    for (let i = 0; i < (p.repeat || 1); i++) await pressKey(tab.id, p.key);
    await settle(tab.id, 2000);
    return { pressed: p.key, ...(await pageReport(tab.id, before)) };
  },

  async scroll(p) {
    const tab = await tabFor(p);
    if (p.ref || p.selector || p.text) {
      const loc = await locate(tab.id, p);
      return { scrolledTo: describeEl(await callFrame(tab.id, loc.frameId, 'scroll', loc.params)) };
    }
    const dy = p.dy ?? (p.direction === 'up' ? -600 : 600);
    return callFrame(tab.id, 0, 'scroll', { dy, dx: p.dx || 0 });
  },

  // Annotated evidence screenshot (for test reports; the MCP server stores it
  // on disk and gives Claude only the path). CSS markup drawn on the page
  // just for the capture: the element last acted on (orange), error messages
  // (red), success toasts (green) and a caption banner with the status.
  //   caption, status ("pass" / "fail" / ...), detail (scroll the first error
  //   into view), target (false = no element outline), format jpeg|png, quality.
  async evidenceShot(p) {
    const tab = await tabFor(p);
    step(tab.id, 'capturing evidence');
    if (p.guide) { // guided mode: the highlight itself is the annotation
      const g = guides.get(tab.id);
      const at = g?.id === p.guide && await callFrame(tab.id, g.frameId, 'guideReady', { id: g.id });
      if (!at?.ready) throw new Error('the highlight is not on the page any more');
    }
    const boxes = [];
    const lt = p.guide ? null : lastTarget.get(tab.id);
    if (p.target !== false && lt && Date.now() - lt.at < (p.targetMaxAgeMs ?? 180_000)) {
      const r = await callFrame(tab.id, lt.loc.frameId, 'rect', lt.loc.params).catch(() => null);
      if (r && r.width > 0 && r.height > 0) boxes.push({ x: r.x, y: r.y, width: r.width, height: r.height, kind: 'target', label: p.targetLabel || lt.label });
    }
    const format = p.format === 'png' ? 'png' : 'jpeg';
    try {
      const marked = p.guide ? null : await callFrame(tab.id, 0, 'markup', { boxes, caption: p.caption || '', status: p.status || '', messages: p.messages !== false, scrollToMessage: !!p.detail });
      if (!p.guide) await sleep(80); // let the overlay paint
      let shot;
      try {
        shot = await cdp(tab.id, 'Page.captureScreenshot', { format, ...(format === 'jpeg' ? { quality: p.quality || 70 } : {}), optimizeForSpeed: true }, 15_000);
      } catch {
        // Chrome can cut the debugger off (another extension's frame on the page):
        // capture the visible tab instead, as browser_screenshot does.
        if (!tab.active) await chrome.tabs.update(tab.id, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true, state: 'normal' });
        await sleep(400);
        const url = await chrome.tabs.captureVisibleTab(tab.windowId, { format, ...(format === 'jpeg' ? { quality: p.quality || 70 } : {}) });
        shot = { data: url.split(',')[1] };
      }
      const cur = await chrome.tabs.get(tab.id).catch(() => tab);
      return { image: shot.data, mimeType: `image/${format}`, url: cur.url, title: cur.title, marked };
    } finally {
      if (!p.guide) await callFrame(tab.id, 0, 'unmarkup').catch(() => {});
    }
  },

  async screenshot(p) {
    const tab = await tabFor(p);
    if (!tab.active) { await chrome.tabs.update(tab.id, { active: true }); await sleep(300); }
    const format = p.format === 'jpeg' ? 'jpeg' : 'png';
    const params = { format, ...(format === 'jpeg' ? { quality: p.quality || 75 } : {}) };
    if (p.ref || p.selector || p.text) {
      const loc = await locate(tab.id, p);
      const pt = await pointOf(tab.id, loc);
      const m = await cdp(tab.id, 'Page.getLayoutMetrics');
      const vv = m.cssVisualViewport || m.visualViewport;
      params.clip = { x: pt.rect.x + vv.pageX, y: pt.rect.y + vv.pageY, width: Math.max(1, pt.rect.width), height: Math.max(1, pt.rect.height), scale: 1 };
    } else if (p.fullPage) {
      const m = await cdp(tab.id, 'Page.getLayoutMetrics');
      const cs = m.cssContentSize || m.contentSize;
      params.clip = { x: 0, y: 0, width: Math.ceil(cs.width), height: Math.min(Math.ceil(cs.height), 16_000), scale: 1 };
      params.captureBeyondViewport = true;
    }
    try {
      const r = await cdp(tab.id, 'Page.captureScreenshot', params, 10_000);
      return { image: r.data, mimeType: `image/${format}`, tabId: tab.id, url: tab.url };
    } catch (e) {
      if (params.clip) throw e;
      // Occluded/minimized window: bring it forward and use the plain capture API.
      await chrome.windows.update(tab.windowId, { focused: true, state: 'normal' });
      await sleep(400);
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format, quality: params.quality });
      return { image: dataUrl.split(',')[1], mimeType: `image/${format}`, tabId: tab.id, url: tab.url, note: 'captured after focusing the window' };
    }
  },

  async getText(p) {
    const tab = await tabFor(p);
    if (p.loadAll) await loadAllContent(tab.id);
    if ((p.scope === 'modal' || p.scope === 'header') && !(p.ref || p.selector || p.text)) {
      return callFrame(tab.id, 0, 'text', { scope: p.scope, maxChars: p.maxChars });
    }
    if (p.ref || p.selector || p.text) {
      const loc = await locate(tab.id, p);
      step(tab.id, `reading text of ${describeEl(loc.el)}`);
      return callFrame(tab.id, loc.frameId, 'text', { ...loc.params, maxChars: p.maxChars });
    }
    const chunks = [];
    let budget = p.maxChars || 20_000;
    for (const f of await frames(tab.id)) {
      if (budget < 100) break;
      const r = await callFrame(tab.id, f.frameId, 'text', { maxChars: budget }).catch(() => null);
      if (!r?.text) continue;
      chunks.push(f.frameId ? `\n--- frame f${f.frameId}: ${r.url} ---\n${r.text}` : r.text);
      budget -= r.text.length;
    }
    return { url: tab.url, title: tab.title, text: chunks.join('\n') };
  },

  async waitFor(p) {
    const tab = await tabFor(p);
    const timeoutMs = Math.min(p.timeoutMs || 15_000, 120_000);
    const start = Date.now();
    let staleOnly = false;
    const check = async () => {
      const fl = await frames(tab.id);
      const anyFrame = async (method, params) => {
        for (const f of fl) if (await callFrame(tab.id, f.frameId, method, params).catch(() => false)) return true;
        return false;
      };
      if (p.text && !(await anyFrame('hasText', { text: p.text }))) return false;
      // Text found only in an alert left over from an earlier action does not
      // count: keep waiting for this action's own message (allowStale: true
      // accepts it).
      if (p.text && !p.allowStale) {
        const tf = await callFrame(tab.id, 0, 'textFreshness', { text: p.text }).catch(() => null);
        staleOnly = !!(tf && !tf.inFresh && tf.inStale && !tf.elsewhere);
        if (staleOnly) return false;
      }
      if (p.textGone && (await anyFrame('hasText', { text: p.textGone }))) return false;
      if (p.option && !(await anyFrame('hasOption', { text: p.option }))) return false;
      if (p.selector && !(await anyFrame('hasSelector', { selector: p.selector }))) return false;
      if (p.selectorGone && (await anyFrame('hasSelector', { selector: p.selectorGone }))) return false;
      if (p.urlIncludes && !(await chrome.tabs.get(tab.id)).url.includes(p.urlIncludes)) return false;
      if (p.networkIdle && !(await waitIdle(tab.id, { quietMs: 500, timeoutMs: 1000 }))) return false;
      return true;
    };
    const conditional = !!(p.text || p.textGone || p.option || p.selector || p.selectorGone || p.urlIncludes);
    const done = async () => (dbg.get(tab.id)?.dialog ? 'dialog' : (await check()) && 'ok');
    const end = conditional ? await pollWhileBusy(tab.id, done, timeoutMs) : await poll(done, timeoutMs, 300);
    if (end === 'ok') return { ok: true, waitedMs: Date.now() - start, ...(await pageReport(tab.id, null)) };
    if (!p.text && !p.textGone && !p.option && !p.selector && !p.selectorGone && !p.urlIncludes && !p.networkIdle) {
      return { ok: true, waitedMs: timeoutMs }; // plain sleep
    }
    const shown = Object.fromEntries(Object.entries(p).filter(([k]) => !k.startsWith('__') && k !== 'tabId'));
    const staleNote = staleOnly ? ` (the text is on screen only in an old alert left from an earlier action, not one this action produced; pass allowStale: true to accept it)` : '';
    throw new Error(`condition not met within ${Math.max(timeoutMs, Date.now() - start)}ms: ${JSON.stringify(shown)}${staleNote}${dialogNote(tab.id)}`);
  },

  // Close visible toasts and the record edit error popover before an action,
  // so any message after it must be new. Waits up to 3s for the toasts to go.
  async dismissAlerts(p) {
    const tab = await tabFor(p);
    step(tab.id, 'closing old toasts');
    const r = await callFrame(tab.id, 0, 'dismissAlerts').catch(() => ({ closed: 0 }));
    if (r.closed) {
      await poll(async () => {
        const a = await callFrame(tab.id, 0, 'alerts').catch(() => null);
        return !(a?.alerts || []).some((t) => (r.texts || []).includes(t));
      }, 3000, 200);
    }
    return { closed: r.closed || 0, texts: r.texts || [] };
  },

  // Network position, taken by browser_steps before an action.
  async netMark(p) {
    const tab = await tabFor(p);
    if (!dbg.get(tab.id)?.attached) await canCdp(tab.id);
    return { tabId: tab.id, netSeq: dbg.get(tab.id)?.netSeq || 0, captured: !!dbg.get(tab.id)?.attached, ...(dbg.get(tab.id)?.attached ? {} : { note: debuggerNote(tab.id) }) };
  },

  // Error messages the server returned to save requests sent after sinceSeq
  // (Aura actions, UI API, REST). Proof that an action produced an error even
  // when the page shows it in the same element as before. With `text`,
  // `matched` says whether any of those responses contains it. Only error
  // messages are returned, never record data.
  async serverMessages(p) {
    const tab = await tabFor(p);
    const d = dbgRec(tab.id);
    if (!d.attached) return { captured: false, matched: false, errors: [] };
    const since = Number(p.sinceSeq) || 0;
    const isSave = (r) => r.seq > since && r.method === 'POST' && /\/aura\?|\/ui-api\/|\/services\/data\//i.test(r.url) && !NOISE_URL.test(r.url);
    // let requests still in flight finish (bounded)
    await poll(async () => ![...d.network.values()].some((r) => isSave(r) && !r.done), p.waitMs ?? 3000, 200);
    const unescape = (s) => s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\(["\\/'])/g, '$1').replace(/\\n/g, ' ')
      .replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    const squash = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
    const want = p.text ? squash(p.text) : null;
    const errors = [];
    let matched = false;
    let checked = 0;
    for (const r of [...d.network.values()].filter(isSave).slice(-40)) {
      if (!r.done || r.failed) continue;
      const body = await cdp(tab.id, 'Network.getResponseBody', { requestId: r.id }, 5000).catch(() => null);
      if (!body || body.base64Encoded) continue;
      checked++;
      const raw = String(body.body).slice(0, 2_000_000);
      const looksError = r.ok === false || /FIELD_CUSTOM_VALIDATION_EXCEPTION|"errorCode"|"state"\s*:\s*"(ERROR|INCOMPLETE)"|"isUserDefinedException"/.test(raw);
      if (!looksError) continue;
      if (want && squash(unescape(raw)).includes(want)) matched = true;
      for (const m of raw.matchAll(/"message"\s*:\s*"((?:[^"\\]|\\.){1,400})"/g)) {
        const msg = unescape(m[1]).trim();
        if (msg && !errors.includes(msg)) errors.push(msg);
      }
    }
    return { captured: true, checked, matched, errors: errors.slice(0, 10) };
  },

  async evaluate(p) {
    const tab = await tabFor(p);
    if (await anyFrame(tab.id, 'hasSelector', { selector: 'input[type=password]' })) {
      throw new Error('Refused: browser_evaluate does not run on pages with a password field (login pages).');
    }
    const ms = Math.min(p.timeoutMs || 30_000, 120_000);
    // replMode (top-level await, re-declaring const/let) waits only for the
    // REPL completion, like the DevTools console: an expression that returns
    // a promise, e.g. (async () => ...)(), comes back as the promise object.
    // So evaluate without returnByValue and wait for a returned promise here.
    const r = await cdp(tab.id, 'Runtime.evaluate', {
      expression: p.expression, returnByValue: false, awaitPromise: true, userGesture: true, replMode: true, objectGroup: 'cbb-eval',
    }, ms);
    try {
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      }
      let v = r.result;
      if (v.subtype === 'promise' && v.objectId) {
        const a = await cdp(tab.id, 'Runtime.awaitPromise', { promiseObjectId: v.objectId, returnByValue: true }, ms);
        if (a.exceptionDetails) throw new Error(a.exceptionDetails.exception?.description || a.exceptionDetails.text);
        v = a.result;
      } else if (v.objectId) {
        // serialize objects and arrays (a value object can't be returned by reference)
        const s = await cdp(tab.id, 'Runtime.callFunctionOn', { objectId: v.objectId, functionDeclaration: 'function () { return this; }', returnByValue: true }, ms);
        if (!s.exceptionDetails) v = s.result;
      }
      return { type: v.type, value: 'value' in v ? v.value : (v.unserializableValue ?? v.description) };
    } finally {
      cdp(tab.id, 'Runtime.releaseObjectGroup', { objectGroup: 'cbb-eval' }, 3000).catch(() => {});
    }
  },

  async console(p) {
    const tab = await tabFor(p);
    const d = dbgRec(tab.id);
    if (!d.attached) await canCdp(tab.id);
    let items = d.console;
    if (p.level) {
      const order = ['debug', 'log', 'info', 'warning', 'error'];
      const min = order.indexOf(p.level === 'warn' ? 'warning' : p.level);
      items = items.filter((c) => order.indexOf(c.level === 'verbose' ? 'debug' : c.level) >= min || (min < 0 && c.level === p.level));
    }
    if (p.pattern) { const re = new RegExp(p.pattern, 'i'); items = items.filter((c) => re.test(c.text)); }
    const out = items.slice(-(p.limit || 50)).map((c) => ({ level: c.level, text: c.text, source: c.source, time: new Date(c.time).toISOString() }));
    if (p.clear) d.console = [];
    const note = debuggerNote(tab.id);
    return { tabId: tab.id, count: out.length, captured: d.attached, ...(note ? { note } : {}), entries: out };
  },

  async network(p) {
    const tab = await tabFor(p);
    const d = dbgRec(tab.id);
    if (p.requestId) {
      const body = await cdp(tab.id, 'Network.getResponseBody', { requestId: p.requestId });
      const text = body.base64Encoded ? `[base64, ${body.body.length} chars]` : body.body;
      return { requestId: p.requestId, body: text.slice(0, p.maxChars || 20_000), truncated: text.length > (p.maxChars || 20_000) };
    }
    if (!d.attached) await canCdp(tab.id);
    let items = [...d.network.values()];
    if (p.failedOnly) items = items.filter((r) => r.ok === false && !r.canceled);
    if (p.pattern) { const re = new RegExp(p.pattern, 'i'); items = items.filter((r) => re.test(r.url)); }
    if (p.types?.length) items = items.filter((r) => p.types.includes(r.type));
    const out = items.slice(-(p.limit || 50)).map((r) => ({
      requestId: r.id, method: r.method, status: r.status ?? (r.failed ? r.errorText : 'pending'),
      type: r.type, url: r.url.length > 300 ? r.url.slice(0, 300) + '…' : r.url, ms: r.durationMs,
    }));
    if (p.clear) { d.network.clear(); }
    const note = debuggerNote(tab.id);
    return { tabId: tab.id, count: out.length, captured: d.attached, ...(note ? { note } : {}), requests: out };
  },

  async dialog(p) {
    const tab = await tabFor(p, { anySite: true });
    const d = dbgRec(tab.id);
    let was = d.dialog;
    // On a blocked page only leaving is allowed: answer a "Leave site?"
    // (beforeunload) dialog either way, any other dialog only by cancelling.
    if (p.accept !== false && was?.type !== 'beforeunload') requireWrite(p, `accepting a ${was?.type || 'JavaScript'} dialog`);
    if (!siteCheck(tab.url).allowed && p.accept !== false && was?.type !== 'beforeunload') {
      throw new SiteBlocked(`${siteRefusal(tab.url, siteCheck(tab.url).reason)} On this page browser_dialog can only cancel (accept: false), or answer a "Leave site?" dialog.`);
    }
    if (!was) {
      // A dialog that opened before the bridge attached sends no event; try anyway.
      try {
        await withTimeoutFn(attach(tab.id), 6000, () => 'attach timed out').catch(() => {});
        await withTimeoutFn(chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.handleJavaScriptDialog', { accept: p.accept !== false, promptText: p.promptText }), 4000, () => 'timed out');
        was = { type: 'unknown (opened before the bridge attached)' };
      } catch (e) {
        const stalled = dbg.get(tab.id)?.stalled && !(await probeTab(tab.id));
        return {
          handled: false,
          note: stalled
            ? 'the page is blocked but the debugger cannot see a dialog: it opened before the bridge attached and is shown in the browser window. Ask the user to answer it there, or close this tab with browser_close (that works) and open the page again.'
            : `no JavaScript dialog is open (${e.message})`,
        };
      }
    } else {
      await cdp(tab.id, 'Page.handleJavaScriptDialog', { accept: p.accept !== false, promptText: p.promptText });
    }
    d.dialog = null;
    d.stalled = null;
    await settle(tab.id, 3000);
    return { handled: true, dialog: was, accepted: p.accept !== false, ...(await pageReport(tab.id, null)) };
  },

  // Guided mode (works in every mode): show the user where to act, with an
  // arrow, what to do and why, and text to copy or paste into the field.
  //   action: show (default) | wait | clear
  //   show: target (ref / text / selector / jsPath ...), title, reason, text,
  //         submit (Paste & search presses Enter; default true), step, also
  //         ([{target..., note}] more marks, same frame), dim, waitMs
  // __save (set by the server only): the element takes no click until the
  // server has saved a picture of the step and calls action=unlock.
  async highlight(p) {
    const tab = await tabFor(p);
    const action = p.action || 'show';
    if (action === 'clear') return { cleared: await clearGuide(tab.id), tabId: tab.id };
    if (action === 'wait') return { tabId: tab.id, ...(await waitGuide(tab.id, p.waitMs ?? 60_000)) };
    if (action === 'unlock') {
      const g = guides.get(tab.id);
      if (!g || g.id !== p.__saved) return { unlocked: false };
      const r = await callFrame(tab.id, g.frameId, 'guideUnlock', { id: g.id });
      if (r.unlocked) { g.locked = false; g.at = Date.now(); saveGuides(); }
      return r;
    }
    if (action !== 'show') throw new Error('action must be show, wait or clear');
    const title = String(p.title || '').trim();
    if (!title) throw new Error('title is required: what the user should do, in a few words, e.g. "Click Setup"');
    const loc = await locate(tab.id, p);
    const also = [];
    const skipped = [];
    for (const a of (Array.isArray(p.also) ? p.also : []).slice(0, 6)) {
      const l = await locate(tab.id, { ...a, timeoutMs: a.timeoutMs ?? 1500 }).catch(() => null);
      if (l && l.frameId === loc.frameId) also.push({ ref: l.params.ref, note: String(a.note || '').slice(0, 80) });
      else skipped.push(`${describeTarget(a)}: ${l ? 'in another frame' : 'not found'}`);
    }
    // the user may have answered the one before without the agent asking
    const last = guides.get(tab.id);
    if (last && !last.events.some((e) => GUIDE_END.has(e.type)) && last.url && tab.url !== last.url) last.events.push({ type: 'navigated', at: Date.now() });
    const before = last?.events.some((e) => GUIDE_END.has(e.type)) ? guideAnswer(last, tab) : null;
    await clearGuide(tab.id);
    const id = crypto.randomUUID();
    const rec = { id, netSeq: dbg.get(tab.id)?.netSeq || 0, frameId: loc.frameId, url: tab.url, at: Date.now(), events: [], locked: !!p.__save, paste: p.paste != null ? String(p.paste).slice(0, 500) : '', submit: p.submit !== false };
    guides.set(tab.id, rec);
    // how the page finds the element again after Lightning re-renders it
    const spec = { selector: p.selector, text: p.text, exact: p.exact, role: p.role, scope: p.scope, within: p.within, index: p.index, jsSteps: p.jsPath ? GuidedMode.parseJsPath(p.jsPath) : undefined };
    const shown = await callFrame(tab.id, loc.frameId, 'guideShow', {
      ...loc.params, spec, id, title: title.slice(0, 120), reason: String(p.reason || '').slice(0, 400),
      text: p.paste != null ? String(p.paste).slice(0, 500) : '', submit: p.submit !== false,
      step: p.step != null ? String(p.step).slice(0, 12) : '', also, dim: p.dim !== false, locked: !!p.__save,
    }).catch((e) => { guides.delete(tab.id); throw e; });
    const now = await chrome.tabs.get(tab.id).catch(() => tab);
    rec.url = now.url;
    saveGuides();
    if (!now.active) await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    const out = {
      shown: describeEl(loc.el), tabId: tab.id, ...(loc.frameId ? { frame: loc.frameId } : {}),
      ...(ambiguity(loc.el, p) ? { ambiguous: ambiguity(loc.el, p) } : {}),
      ...(p.paste != null ? { paste: shown.paste ? `Copy and ${p.submit !== false ? 'Paste & search' : 'Paste'} offered` : 'Copy offered (the element takes no typing)' } : {}),
      ...(skipped.length ? { notMarked: skipped } : {}),
    };
    if (p.__save) return { ...out, locked: id, url: now.url, page: now.title, ...(before ? { before } : {}) }; // the server saves the picture, unlocks, then waits
    if (p.waitMs) return { ...out, ...(await waitGuide(tab.id, p.waitMs)) };
    return { ...out, next: 'browser_highlight action=wait (waitMs) tells you what the user did' };
  },

  async upload(p) {
    const tab = await tabFor(p);
    const loc = await locate(tab.id, p);
    const nonce = Math.random().toString(36).slice(2);
    const input = await callFrame(tab.id, loc.frameId, 'markForUpload', { ...loc.params, nonce });
    await cdp(tab.id, 'DOM.getDocument', { depth: 0 });
    const search = await cdp(tab.id, 'DOM.performSearch', { query: `[data-cbb-upload="${nonce}"]`, includeUserAgentShadowDOM: false });
    let nodeId;
    if (search.resultCount) {
      const { nodeIds } = await cdp(tab.id, 'DOM.getSearchResults', { searchId: search.searchId, fromIndex: 0, toIndex: 1 });
      nodeId = nodeIds[0];
    }
    await cdp(tab.id, 'DOM.discardSearchResults', { searchId: search.searchId }).catch(() => {});
    if (!nodeId) throw new Error('file input not reachable through the debugger (it may be inside a cross-origin iframe)');
    const before = await marks(tab.id);
    await cdp(tab.id, 'DOM.setFileInputFiles', { files: p.paths, nodeId });
    await settle(tab.id, 5000);
    return { uploaded: p.paths, into: describeEl(input), ...(await pageReport(tab.id, before)) };
  },
};

// Commands that never touch a page (or create their own tab).
const NO_TAB = new Set(['status', 'reload', 'tabs', 'open', 'endSession', 'setBrief', 'setMode', 'orgRead']);
// Commands allowed on a tab that is on a blocked page (they only leave it).
const LEAVE_OK = new Set(['close', 'navigate', 'dialog']);
// Read-only debugging commands: never supersede a running command.
const PASSIVE = new Set(['console', 'network', 'netMark', 'serverMessages']);
// Default watchdog budgets, a few seconds under the MCP tool timeouts, used
// when the hub does not send __budgetMs.
const BUDGET = { highlight: 60_000, fill: 175_000, getText: 175_000, snapshot: 175_000, navigate: 85_000, hardReload: 85_000, evaluate: 125_000, upload: 115_000, path: 175_000, screenshot: 55_000 };
const sec = (ms) => `${(ms / 1000).toFixed(1)}s`;

async function probeTab(tabId) {
  return withTimeoutFn(chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: () => 1 }), 3000, () => 'probe timeout')
    .then(() => true, () => false);
}
// The page stopped answering: find out why and try to make the next call work.
async function recoverTab(tabId) {
  if (dbg.get(tabId)?.dialog) return 'blocked by a JavaScript dialog: answer it with browser_dialog';
  if (await probeTab(tabId)) {
    await inject(tabId).catch(() => {});
    return 'tab unresponsive, recovered (the page answers again; content script re-injected)';
  }
  await withTimeoutFn(detach(tabId), 3000, () => 'detach timed out').catch(() => {});
  dbgRec(tabId).dialog = null;
  await withTimeoutFn(attach(tabId), 8000, () => 'attach timed out').catch(() => {});
  if (dbg.get(tabId)?.stalled && !dbg.get(tabId)?.dialog) return `tab unresponsive (${dbg.get(tabId).stalled}): probably a JavaScript dialog opened before the bridge attached - call browser_dialog; otherwise reload needed`;
  if (dbg.get(tabId)?.dialog) return 'blocked by a JavaScript dialog (seen after re-attaching): answer it with browser_dialog';
  if (await probeTab(tabId)) {
    await inject(tabId).catch(() => {});
    return 'tab unresponsive, recovered (debugger re-attached, content script re-injected)';
  }
  return 'tab unresponsive, reload needed (the page does not run scripts; use browser_navigate action "reload")';
}

async function handle(method, params, reqId) {
  const fn = commands[method];
  if (!fn) throw new Error(`unknown command "${method}"`);
  if (NO_TAB.has(method) || PASSIVE.has(method)) return fn(params);
  // also validates ownership / pause / site lists
  // guided mode: nothing that acts on the page runs (checked before anything else)
  // (close: once the tab is known, below)
  const lane0 = laneOf(params);
  if (isGuided(lane0) && method !== 'close') {
    const refusal = GuidedMode.guidedGate(method, params, lane0);
    if (refusal) throw new GuidedOnly(refusal);
  }
  const tab0 = await tabFor(params, { anySite: LEAVE_OK.has(method) });
  const tabId = tab0.id;
  if (!/^(key|options|evaluate|snapshot|getText|screenshot|evidenceShot|console|network)$/.test(method)) listRead.delete(tabId);
  if (isGuided(lane0) && method === 'close') {
    const refusal = GuidedMode.guidedGate(method, params, lane0, { openedByClaude: S.controlled[tabId] === 'claude' });
    if (refusal) throw new GuidedOnly(refusal);
  }
  const onSite = siteCheckFor(tabId, tab0.url || tab0.pendingUrl).allowed;
  params.__tabUrl = tab0.url || tab0.pendingUrl; // for the production / approval checks
  // commands that always change data or the page (click, type and dialog
  // decide inside, once they know the target)
  const WRITE_METHODS = { fill: 'browser_fill', select: 'browser_select', upload: 'browser_upload', evaluate: 'browser_evaluate' };
  // plan mode: only the steps of a saved plan act on the page
  const planRefusal = PlanMode.planGate(method, params, laneOf(params));
  if (planRefusal) throw new PlanModeOnly(planRefusal);
  // record actions: by label, like clicks (Edit / New / Clone only open a form)
  if (method === 'recordAction' && WRITE_CLICK.test(String(params.label || '').trim())) {
    requireWrite(params, `the "${params.label}" action`, DESTRUCTIVE.exec(String(params.label).trim())?.[1] || null);
  }
  if (WRITE_METHODS[method]) requireWrite(params, WRITE_METHODS[method]);
  if (method === 'path' && (params.action || 'read') !== 'read') requireWrite(params, `browser_path ${params.action}`);
  if (method === 'key' && !NAV_KEYS.test(String(params.key || ''))) requireWrite(params, `pressing "${params.key}"`);
  // Attach first (bounded) so a dialog that is already open is known before
  // any page call: page calls freeze while one is open.
  if (onSite && method !== 'dialog' && !dbg.get(tabId)?.attached) await withTimeoutFn(attach(tabId), 8000, () => 'attach timed out').catch(() => {});
  const d = dbg.get(tabId);
  // waiting for the user's answer goes on while the page shows a dialog (theirs to answer)
  const dialogOk = DIALOG_OK.has(method) || (method === 'highlight' && params.action === 'wait');
  if (d?.stalled && !d.dialog && !dialogOk) {
    // The debugger answers but the page does not: confirm with a probe.
    if (await probeTab(tabId)) d.stalled = null;
    else {
      throw new TabBlocked(`the page is not running scripts (${d.stalled}); most likely a JavaScript dialog ("Leave site?", alert or confirm) is open that opened before the bridge attached. `
        + 'Call browser_dialog (accept:true leaves/confirms, accept:false stays/cancels). If it says no dialog is showing, the dialog is displayed in the browser window itself: ask the user to answer it, or close this tab with browser_close and open the page again.');
    }
  }
  const nav = method === 'navigate' || method === 'hardReload';
  // a highlight is in the way of a command that acts (explore / plan mode)
  if (guides.has(tabId) && PlanMode.acts(method, params)) await clearGuide(tabId);
  if (d?.dialog && !dialogOk && !(nav && d.dialog.type === 'beforeunload' && /^(accept|dismiss)$/.test(params.onBeforeUnload || ''))) {
    throw blockedError(tabId, null);
  }
  // A newer command for the same tab supersedes an older one still running
  // (the caller gave up on it): it must not act on the page any more.
  const prev = runs.get(tabId);
  if (prev && !prev.cancelled) prev.cancelled = `superseded by ${method} after ${sec(Date.now() - prev.started)} while ${prev.step || 'starting'}`;
  const run = { id: ++runSeq, reqId, method, netSeq: dbg.get(tabId)?.netSeq || 0, step: 'starting', stepAt: Date.now(), started: Date.now(), cancelled: null, phases: {} };
  runs.set(tabId, run);
  const budget = Math.max(5000, (params.__budgetMs ? params.__budgetMs - 4000 : BUDGET[method] || (method === 'waitFor' ? Math.min(params.timeoutMs || 15_000, 120_000) + 10_000 : 55_000)));
  let watch;
  const watchdog = new Promise((_, reject) => {
    watch = setInterval(() => {
      const dl = dbg.get(tabId)?.dialog;
      if (dl && !dialogOk && !(nav && dl.type === 'beforeunload')) {
        run.cancelled = 'tab blocked by a dialog';
        reject(blockedError(tabId, run));
      } else if (run.cancelled && /hub/.test(run.cancelled)) {
        reject(new Cancelled(`cancelled: ${run.cancelled}`));
      } else if (Date.now() - run.started > budget) {
        run.cancelled = `watchdog after ${sec(budget)}`;
        reject(Object.assign(new Error(`no progress within ${sec(budget)}`), { watchdog: true }));
      }
    }, 200);
  });
  try {
    const result = await Promise.race([fn(params), watchdog]);
    // The action took the tab onto a blocked page (link, redirect): hand back
    // nothing that was read from it.
    if (method !== 'close') {
      const now = await chrome.tabs.get(tabId).catch(() => null);
      const c = now ? siteCheckFor(tabId, now.url) : { allowed: true };
      if (!c.allowed && method === 'dialog') {
        // say whether the dialog was answered, but nothing read from the page
        const { handled, dialog, accepted, note } = result || {};
        return { handled, dialog, accepted, note, tabId, url: now.url, siteBlocked: `the tab is still on a page outside the allowed sites (${c.reason}); page content not returned` };
      }
      if (!c.allowed) {
        throw new SiteBlocked(`${method} ran, but tab ${tabId} is now on ${now.url}, which is outside the allowed sites (${c.reason}); its content was not returned. Leave it with browser_navigate (action "back" or an allowed url) or browser_close.`);
      }
    }
    // for the action log only: the server takes it off again (hub.js)
    if (result && typeof result === 'object' && !Array.isArray(result)) { endPhase(run); result.__ms = { total: Date.now() - run.started, ...run.phases }; }
    return result;
  } catch (e) {
    if (e instanceof TabBlocked || e instanceof Cancelled || e instanceof SiteBlocked || e instanceof BriefRequired || e instanceof ApprovalNeeded || e instanceof PlanModeOnly || e instanceof GuidedOnly) throw e;
    if (e.watchdog || /did not answer|timed out after/.test(e.message)) {
      run.cancelled = run.cancelled || 'page stopped answering';
      const where = `${method} stopped while ${run.step} (step running for ${sec(Date.now() - run.stepAt)}, ${sec(Date.now() - run.started)} in total)`;
      const status = await recoverTab(tabId);
      throw new Error(`${where}: ${e.message}. ${status}.`);
    }
    throw e;
  } finally {
    clearInterval(watch);
    if (runs.get(tabId) === run) runs.delete(tabId);
    // Ended on a blocked page: stop capturing it (unless a dialog there
    // still has to be answered to leave).
    if (!runs.has(tabId) && dbg.get(tabId)?.attached && !dbg.get(tabId)?.dialog) {
      const now = await chrome.tabs.get(tabId).catch(() => null);
      if (now && !siteCheckFor(tabId, now.url).allowed) await detach(tabId).catch(() => {});
    }
  }
}
// The hub gave up on a request (its own timeout): stop that command.
function cancelRequest(reqId) {
  for (const r of runs.values()) if (r.reqId === reqId && !r.cancelled) r.cancelled = 'the hub stopped waiting for it';
}

// ---------------------------------------------------------------------------
// popup messages
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  // from a page (content.js): the user's answer to a highlight
  if (!String(_sender.url || '').startsWith(chrome.runtime.getURL(''))) {
    if (msg?.cmd === 'guideEvent') { ready.then(() => onGuideEvent(msg, _sender)).then(reply, () => reply({ ok: false })); return true; }
    return false; // pages send nothing else
  }
  (async () => {
    await ready;
    switch (msg.cmd) {
      case 'status': {
        const [cur] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const tabs = await commands.tabs({ __popup: true });
        return {
          connected: conn.connected, port: S.port, paused: S.paused, openMode: S.openMode,
          lastError: conn.lastError, browser: browserName(),
          currentTab: cur ? { id: cur.id, title: cur.title, url: cur.url, controlled: S.controlled[cur.id] || false, site: siteCheck(cur.url) } : null,
          tabs, allowList: S.allowList, blockList: S.blockList,
          sessions: Object.values(S.lanes).map((l) => ({
            id: l.id, label: l.label, color: l.color, tabs: ownTabs(l.id).length, busy: laneBusy(l.id),
            brief: l.brief ? { data: l.brief.data, target: l.brief.target, org: l.brief.org } : null, agent: !!l.agent,
            mode: l.mode || { mode: 'explore' },
            idleMin: Math.round((Date.now() - (l.lastSeen || l.since)) / 60_000),
          })),
          closeOnEnd: S.closeOnEnd, laneIdleMin: S.laneIdleMin, defaultMode: S.defaultMode,
          sitesDefaultsVersion: S.sitesDefaultsVersion || 1,
          orgConsent: S.orgConsent,
          currentOrg: (() => {
            const o = cur && lightningHost(cur.url || '');
            if (!o) return null;
            const t = orgTypeOf(`https://${o.host}`);
            const g = S.prodWrites[orgKeyOf(o)];
            return { host: o.host, type: t.type, typeSource: t.source, detectedType: o.type, allowed: !!S.orgConsent[orgKeyOf(o)], prodWritesUntil: g && g.until > Date.now() ? g.until : null };
          })(),
          approvals: Object.values(S.approvals || {}).filter((a) => a.status === 'pending' && Date.now() - a.at < 10 * 60_000),
          managed: { siteLists: Array.isArray(S.managed.allowList) || Array.isArray(S.managed.blockList), productionWrites: S.managed.productionWrites || null, orgSetupReading: S.managed.orgSetupReading !== false },
        };
      }
      case 'endLane': return endLane(String(msg.id), { why: 'ended by the user' });
      case 'orgConsent': {
        // allow / revoke reading an org's setup (only the popup, i.e. the user)
        const org = lightningHost(msg.url || '');
        if (!org) return { ok: false, error: 'not a Salesforce org' };
        if (msg.allow) S.orgConsent[orgKeyOf(org)] = { host: org.host, at: new Date().toISOString() };
        else {
          delete S.orgConsent[orgKeyOf(org)];
          send({ type: 'clear-org-cache', orgHost: org.host }); // the hub deletes what it cached for that org
        }
        await chrome.storage.local.set({ orgConsent: S.orgConsent });
        return { ok: true, consent: S.orgConsent };
      }
      case 'approval': {
        const a = S.approvals[msg.id];
        if (!a) return { ok: false, error: 'no such request (it may have expired)' };
        a.status = msg.approve ? 'approved' : 'denied';
        a.decidedAt = Date.now();
        saveApprovals();
        updateBadge();
        return { ok: true };
      }
      case 'setOrgType': {
        const info = SitePolicy.orgInfo(msg.url || '');
        if (!info) return { ok: false, error: 'not a Salesforce org' };
        if (msg.type) S.orgTypeOverride[orgKeyOf(info)] = String(msg.type);
        else delete S.orgTypeOverride[orgKeyOf(info)];
        await chrome.storage.local.set({ orgTypeOverride: S.orgTypeOverride });
        return { ok: true };
      }
      case 'prodWrites': {
        const info = SitePolicy.orgInfo(msg.url || '');
        if (!info) return { ok: false, error: 'not a Salesforce org' };
        if (S.managed.productionWrites === 'never') return { ok: false, error: 'not allowed by your organization\'s policy' };
        const min = Math.min(60, Math.max(0, Number(msg.minutes) || 0));
        if (min) S.prodWrites[orgKeyOf(info)] = { host: info.host, until: Date.now() + min * 60_000 };
        else delete S.prodWrites[orgKeyOf(info)];
        await chrome.storage.local.set({ prodWrites: S.prodWrites });
        return { ok: true };
      }
      case 'debuglog': {
        // the popup's Debug logs card: status / start / stop / remove (setup only in the terminal)
        if (!['status', 'start', 'stop', 'remove', 'orgs', 'plan', 'setup', 'search', 'capture'].includes(msg.action)) return { ok: false, error: 'not allowed' };
        const { cmd: _c, ...params } = msg;
        return { ok: true, debuglog: await hubCall('debuglog', params, ['setup', 'search', 'capture'].includes(msg.action) ? 240_000 : 120_000) };
      }
      case 'clearOrgCache':
        send({ type: 'clear-org-cache', orgHost: msg.host || null });
        return { ok: true };
      case 'setLaneMode': {
        // the user switches a session's mode (explore, plan, guided, free walk: free walk only here)
        const lane = S.lanes[String(msg.id)];
        if (!lane) return { ok: false, error: 'session not found' };
        const m = PlanMode.makeMode(msg.mode, 'user', msg.mode !== 'explore' ? 'turned on in the extension' : '');
        if (m.error) return { ok: false, error: m.error };
        lane.mode = m;
        // leaving guided mode: take the guide marks off the session's pages
        if (m.mode !== 'guided') for (const t of ownTabs(lane.id)) clearGuide(t).catch(() => {});
        await saveSession();
        return { ok: true };
      }
      case 'setDefaultMode':
        S.defaultMode = ['plan', 'guided', 'free'].includes(msg.mode) ? msg.mode : 'explore';
        await chrome.storage.local.set({ defaultMode: S.defaultMode });
        return { ok: true };
      case 'openDashboard': {
        // start the evidence dashboard through the MCP server, then open it
        let url = 'http://127.0.0.1:17380';
        let note = null;
        try { url = (await hubCall('dashboard', {}, 15_000))?.url || url; } catch (e) { note = 'Claude is not connected, so the dashboard may not be running.'; }
        await chrome.tabs.create({ url });
        return { ok: true, url, note };
      }
      case 'setLaneOptions':
        S.closeOnEnd = !!msg.closeOnEnd;
        S.laneIdleMin = Math.max(0, Math.min(1440, Number(msg.laneIdleMin) || 0));
        await chrome.storage.local.set({ closeOnEnd: S.closeOnEnd, laneIdleMin: S.laneIdleMin });
        return { ok: true };
      case 'setSites': {
        // Only the popup (the user) changes the lists; the hub has no command for it.
        if (Array.isArray(S.managed.allowList) || Array.isArray(S.managed.blockList)) return { ok: false, errors: ['The site lists are set by your organization\'s policy.'] };
        const allow = SitePolicy.compile(msg.allow);
        const block = SitePolicy.compile(msg.block);
        const errors = [...allow.errors.map((e) => `Allow: ${e}`), ...block.errors.map((e) => `Block: ${e}`)];
        if (errors.length) return { ok: false, errors };
        // keep the user's comment lines, drop empty ones
        const lines = (v) => (Array.isArray(v) ? v : String(v || '').split(/\r?\n/)).map((x) => String(x).trim()).filter(Boolean);
        S.allowList = lines(msg.allow);
        S.blockList = lines(msg.block);
        // saved right after "Reset to defaults": the lists are now current
        if (msg.defaultsVersion) S.sitesDefaultsVersion = Number(msg.defaultsVersion);
        await chrome.storage.local.set({ sitesDefaultsVersion: S.sitesDefaultsVersion });
        await chrome.storage.local.set({ allowList: S.allowList, blockList: S.blockList });
        compileSites();
        for (const id of Object.keys(S.controlled).map(Number)) {
          const t = await chrome.tabs.get(id).catch(() => null);
          if (t && !siteCheckFor(id, t.url).allowed && dbg.get(id)?.attached) await detach(id).catch(() => {});
        }
        return { ok: true, allowList: S.allowList, blockList: S.blockList };
      }
      case 'share': await controlTab(msg.tabId, 'user'); return { ok: true };
      case 'unshare': await releaseTab(msg.tabId); return { ok: true };
      case 'setPaused':
        S.paused = !!msg.value;
        await chrome.storage.local.set({ paused: S.paused });
        if (S.paused) for (const id of dbg.keys()) await detach(id);
        updateBadge();
        return { ok: true };
      case 'setOpenMode':
        S.openMode = msg.value === 'tab' ? 'tab' : 'window';
        await chrome.storage.local.set({ openMode: S.openMode });
        return { ok: true };
      case 'setPort':
        S.port = Number(msg.value) || DEFAULT_PORT;
        await chrome.storage.local.set({ port: S.port });
        conn.ws?.close();
        conn.retryMs = 500;
        connect();
        return { ok: true };
      case 'reconnect':
        conn.retryMs = 1000;
        await connect();
        return { ok: true };
      default: return { error: 'unknown' };
    }
  })().then((r) => r, (e) => ({ error: e.message })).then((r) => {
    // every user decision in the popup is recorded in the hub's traffic log
    if (msg.cmd !== 'status' && !(msg.cmd === 'debuglog' && (['status', 'orgs', 'plan'].includes(msg.action) || (msg.action === 'capture' && ['view', 'check', 'log', 'search', 'explain', 'findusers'].includes(msg.step))))) send({ type: 'popup-action', cmd: msg.cmd, args: { ...msg, cmd: undefined }, ok: !(r && (r.error || r.ok === false)), error: r?.error || r?.errors?.join('; ') });
    reply(r);
  });
  return true;
});
