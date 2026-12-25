#!/usr/bin/env node
// MCP server (stdio) exposing browser tools backed by the SF Test Bridge
// extension running in the user's real Chrome/Edge profile.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ListPromptsRequestSchema, GetPromptRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Bridge, makeSession } from './hub.js';
import { ACTION_LOG, logAction } from './actionlog.js';
import { countResults, note, withNotes } from './notes.js';
import { optionsText, runSteps, STEP_ACTION_NAMES } from './steps.js';
import { cleanResults, Guided, EvidenceRun, EVIDENCE_MODE, EVIDENCE_ROOT, listRuns, shown, Trail, session as evidenceSession, sessionRun, slug } from './evidence.js';
import { loadCharter, gate } from './charter.js';
import { runDoctor, versionCheck, SERVER_VERSION } from './doctor.js';
import { loadProject, projectView } from './project.js';
import { orgInfo, prepareFill } from './orginfo.js';
import { verifyChanges } from './changes.js';
import { stateView, stop as dlStop, remove as dlRemove, analyzeWindow, traceWindow, lastSearch, readCapture, captureView, captureCheck, captureSend, captureStart, captureStop, captureSearch, captureExplain } from './debuglog.js';
import { recordFromUrl } from './trace.js';
import { savePlan, lockPlan, revisePlan, fromRun, listPlans, showPlan, runPlan, compareRuns, projectOf } from './plans.js';
import { ensureDashboard } from './dashboard.js';
import path from 'node:path';
import fs from 'node:fs';

// The session's mode (explore = "SF" / plan / guided / free), kept by the extension per session.
// The mode the gate checks against; null when the extension cannot say.
async function liveMode() {
  try { const st = await bridge.request('status', { __waitMs: 0 }, 8000); return st.mode?.mode || 'explore'; } catch { return null; }
}
async function sessionMode() {
  try { return (await bridge.request('status', { __waitMs: 0 }, 8000)).mode || { mode: 'explore' }; } catch { return { mode: 'explore' }; }
}
const GUIDED_MODE_REFUSAL = 'This session is in guided mode: the user makes every click, keystroke and choice, so steps that act on the page are not run. Show the user where to act with browser_highlight, one step at a time. Only the user can turn guided mode off (extension popup).';
const READ_STEPS = new Set(['wait_for', 'get_text']);
const PLAN_MODE_REFUSAL = 'This session is in plan mode: only planned steps run (browser_plan action=run). Reading is allowed. To test something new, add it to a plan (browser_plan action=save), or switch to SF mode (browser_plan action=mode mode=explore).';
const evidenceSpec = {
  description: 'Test evidence (annotated screenshots saved to disk; only the folder path is returned). Omit for the default (BROWSER_BRIDGE_EVIDENCE: steps), false for none, or {project, run, case, mode: "steps"|"failures"|"off", description}. The same run name collects several calls (one test case each) into one test run.',
  anyOf: [{ type: 'boolean' }, {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'e.g. the org or app under test (default "default")' },
      run: { type: 'string', description: 'Test run name; reuse it for every case of the run (default: one ad-hoc run per day)' },
      runTitle: { type: 'string' }, runDescription: { type: 'string' },
      case: { type: 'string', description: 'Test case title (default: from the step names)' },
      description: { type: 'string', description: 'Test case description / requirement' },
      mode: { type: 'string', enum: ['steps', 'failures', 'off'] },
    },
  }],
};

const PORT = Number(process.env.BROWSER_BRIDGE_PORT || 17345);
// This Claude session's lane in the browser. BROWSER_BRIDGE_SESSION names it
// (tab group "Claude · <name>"); default: the project folder name.
const SESSION = makeSession({ label: process.env.BROWSER_BRIDGE_SESSION, agent: true });
// Instructions (charter) this session has read: mode -> hash. guideMode: the last one read.
const charterRead = new Map();
let guideMode = 'explore';
// ---- debug logs (Phase 4) ----
const debugLogDir = () => path.join(EVIDENCE_ROOT, 'debug-logs', new Date().toISOString().replace(/[:.]/g, '-'));
async function currentOrgHost() {
  try {
    const st = await bridge.request('status', { __waitMs: 0 }, 10_000);
    const org = st.brief?.org || (await bridge.request('tabs', {}, 10_000)).find((t) => t.tabId === st.lastTabId)?.url;
    return org ? new URL(org).hostname : null;
  } catch { return null; }
}
async function currentTabUrl() {
  try {
    const st = await bridge.request('status', { __waitMs: 0 }, 10_000);
    return (await bridge.request('tabs', {}, 10_000)).find((t) => t.tabId === st.lastTabId)?.url || null;
  } catch { return null; }
}
// Besides the write tools, these ask for the session's mode before running.
const MODE_CHECK = new Set(['browser_open', 'browser_navigate', 'browser_highlight', 'browser_brief', 'browser_plan']);
// When this session acted on the page (a change trace starts there).
const WRITE_TOOLS = new Set(['browser_click', 'browser_fill', 'browser_type', 'browser_press_key', 'browser_select', 'browser_upload', 'browser_path', 'browser_record_action', 'browser_dialog', 'browser_steps', 'browser_evaluate']);
const acted = { first: null, last: null };
// Single actions made under a write brief are kept as evidence by the server.
let trail = null;
let askedResults = false; // browser_end_session asked for the result table
// One evidence run per brief: filed under the org, named after what is tested.
function nameSessionRun(brief) {
  const org = /^(?:https?:\/\/)?([\w-]+)/.exec(String(brief.org || '').trim())?.[1];
  const target = String(brief.target || '').replace(/\s+/g, ' ').trim();
  if (!org || !target || (evidenceSession.title === target.slice(0, 120) && evidenceSession.project === slug(org))) return;
  const now = new Date();
  const at = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
  Object.assign(evidenceSession, { project: slug(org), run: `${slug(target, 40)}-${at}`, title: target.slice(0, 120), description: String(Array.isArray(brief.expected) ? brief.expected.join('; ') : brief.expected || '').slice(0, 500) });
}
// A highlight: the picture of it is saved first, then the user may click.
const guided = new Guided();
async function highlight(a) {
  const action = a.action || 'show';
  if (!['show', 'wait', 'clear'].includes(action)) throw new Error('action must be show, wait or clear');
  const ask = (p, ms) => bridge.request('highlight', p, ms);
  const waitFor = (ms, id) => ask({ action: 'wait', tabId: id, waitMs: ms }, Math.min(Math.max(0, ms), 600_000) + 75_000);
  if (action !== 'show') {
    const r = action === 'wait' ? await waitFor(a.waitMs ?? 60_000, a.tabId) : await ask(a, 75_000);
    if (action === 'wait') guided.answer(r.tabId, r); else guided.leave(r.tabId);
    return r;
  }
  if (!guided.on) return ask(a, Math.min(Math.max(0, a.waitMs || 0), 600_000) + 75_000);
  const { waitMs, ...show } = a;
  let at = await ask({ ...show, __save: true }, 75_000);
  if (at.before) guided.answer(at.tabId, at.before);
  if (!at.locked) return waitMs ? { ...at, ...(await waitFor(waitMs, at.tabId)) } : at; // an extension from before this
  let picture;
  for (let i = 0; !picture; i++) {
    try { picture = await guided.save((m, p, t) => bridge.request(m, p, t), show, at); } catch (e) {
      if (!i) { // once more, on a fresh highlight: the page may have changed under it
        const next = await ask({ ...show, tabId: at.tabId, __save: true }, 75_000).catch(() => null);
        if (next?.locked) { at = next; continue; }
      }
      await ask({ action: 'clear', tabId: at.tabId }, 20_000).catch(() => {});
      throw new Error(`The picture of this step could not be saved (${e.message}), so the highlight was removed and the user could not click. Read the page and show the step again; if this repeats, tell the user.`);
    }
  }
  await ask({ action: 'unlock', tabId: at.tabId, __saved: at.locked }, 20_000).catch(() => {}); // page gone: the wait below says so
  const { locked, url, page, before, next, ...out } = at;
  if (!waitMs) return { ...out, next: 'browser_highlight action=wait (waitMs) tells you what the user did' };
  const r = await waitFor(waitMs, at.tabId);
  guided.answer(at.tabId, r);
  return { ...out, ...r };
}
async function trailNote(tool, args, ok, result) {
  if (!trail) return '';
  const dir = await trail.add((m, p, t) => bridge.request(m, p, t), tool, args, ok, result).catch(() => null);
  return dir ? `\n(Evidence of single actions is saved automatically in ${dir}; browser_steps adds expected results and pass/fail.)` : '';
}
// Change trace as a few lines for a tool result.
function traceText(r) {
  if (!r.used) return `\nChange trace: ${r.note}`;
  if (!r.logs) return `\nChange trace: ${r.note}`;
  const lines = [`\nChange trace (${r.logs.length} log(s) chosen of ${r.window.logs} in the window${r.record ? `; record ${r.record.recordId}` : ''}):`];
  lines.push(...(r.changes.length ? r.changes.slice(0, 10).map((c) => `  ${c}`) : [r.sameValue?.length ? `  saved, but no field changed: automation set ${r.sameValue.join(', ')} to the value it already had` : '  no field changes found in the log']));
  if (r.errors.length) lines.push(...r.errors.map((e) => `  ${e}`));
  if (r.traceMd) lines.push(`  full trace: ${r.traceMd}`);
  return lines.join('\n');
}
let debugHintShown = false; // "debug logs could help": at most once per session
async function debugLogNote(t0) {
  try {
    const view = stateView();
    if (view.state !== 'on') {
      if (debugHintShown) return '';
      debugHintShown = true;
      return view.state === 'ready'
        ? `\n(Debug logs are set up but not on. The developer can start them in the extension popup to see the cause of failures like this one.)`
        : '\n(Debug logs could show the cause of a failure like this one. Only the developer can set them up: node mcp-server/src/cli.js debuglog setup. Mention it once; do not ask again.)';
    }
    // logs arrive a few seconds after the request: wait up to 12 s for them
    const r = await analyzeWindow({ sinceMs: t0 - 3000, orgHost: await currentOrgHost(), projectRoot: loadProject(process.cwd())?.root, saveDir: debugLogDir(), waitMs: 12_000, aroundMs: Date.now() });
    if (!r.used || !r.logs) return `\nDebug log: ${r.note}`;
    const counts = `${r.logs} log(s) in the window, ${r.read} read${r.notRead ? `; ${r.notRead}` : ''}`;
    if (!r.rootCause) return `\nDebug log: ${counts}; no Apex / flow / validation failure in them.`;
    return `\nDebug log root cause: ${r.rootCause}\n(${counts}${r.savedTo ? `; full logs: ${r.savedTo}` : ''}; browser_debuglog analyze for details)`;
  } catch (e) { return `\nDebug log: could not read (${e.message})`; }
}

// Fill with the org-setup checks (apiName -> label, picklist values checked
// before typing, length notes). Used by browser_fill and fill steps.
async function fillChecked(params, timeoutMs = 180_000) {
  const { __notes, ...prepared } = await prepareFill((m, p, t) => bridge.request(m, p, t), params);
  const r = await bridge.request('fill', prepared, timeoutMs);
  return __notes ? { ...r, notes: __notes } : r;
}
const bridge = new Bridge({
  port: PORT,
  session: SESSION,
  allowedOrigins: (process.env.BROWSER_BRIDGE_EXTRA_ORIGINS || '').split(',').filter(Boolean),
}).start();

// ---------------------------------------------------------------------------
// tool schemas
// ---------------------------------------------------------------------------
const tabId = { type: 'integer', description: 'Tab id (from browser_open / browser_tabs). Defaults to the tab this session used last.' };
const target = {
  ref: { type: 'string', description: 'Element ref from browser_snapshot, e.g. "e12" or "f3e12" (element in frame 3). Most reliable.' },
  text: { type: 'string', description: 'Visible text / accessible name / label of the element (e.g. a button label). Searches the topmost open modal first, then the page.' },
  selector: { type: 'string', description: 'CSS selector, matched through shadow DOM (LWC) and all frames.' },
  jsPath: { type: 'string', description: 'A JS path as DevTools "Copy JS path" gives it, e.g. document.querySelector("one-app").shadowRoot.querySelector("#q"). Only element lookups (querySelector, querySelectorAll(..)[i], shadowRoot, getElementById, closest, children[i], parentElement ...); it is parsed, never run. Tried in every frame.' },
  exact: { type: 'boolean', description: 'With text: require an exact (case-insensitive) match.' },
  role: {
    type: 'array', items: { type: 'string' },
    description: 'With text: only match these roles, e.g. ["button"], ["menuitem"], ["link"], ["tab"], ["option"], ["checkbox"].',
  },
  scope: {
    type: 'string', enum: ['auto', 'modal', 'page', 'header'],
    description: 'Where text/selector are searched. auto (default) = topmost open modal/dialog first (LWC quick action, Flow modal, lightning-modal), then the page. header = Salesforce record highlights panel.',
  },
  frame: { type: 'integer', description: 'Restrict text/selector search to this frame id.' },
  within: { type: 'string', description: 'Only search inside the section/card/tab bar/region with this label, e.g. "Contacts" (related list card) to click its "New", or the aria-label of a tab bar.' },
  index: { type: 'integer', description: '1-based: pick the Nth of several equally good matches (results warn when a target is ambiguous).' },
  timeoutMs: { type: 'integer', description: 'Auto-wait up to this long for the target to appear (default 5000).' },
  scrollToFind: { type: 'boolean', description: 'If the target is not rendered yet, scroll the page/modal step by step to trigger lazy loading (default true).' },
};
const fieldSpec = {
  type: 'object',
  properties: {
    label: { type: 'string', description: 'Visible field label, e.g. "Account Name", "Stage", "Close Date". The required "*" is ignored.' },
    apiName: { type: 'string', description: 'The field API name instead of its label, e.g. "Discount__c" (needs the user permission to read the org setup, in the extension popup).' },
    value: { description: 'Value to set. Text for inputs/textarea/date; option label for picklists, radio groups and native selects; record name for lookups; true/false for checkboxes and toggles; a list (array or "a, b") for checkbox groups and dual listboxes.' },
    exact: { type: 'boolean', description: 'Require an exact label match (default: exact preferred, then prefix, then contains).' },
    search: { type: 'string', description: 'Lookup only: text to type in the search box if it differs from the value to pick.' },
    slowly: { type: 'boolean', description: 'Type key by key (default true for lookups, false otherwise).' },
    blur: { type: 'boolean', description: 'Press Tab after typing (always done for date/time pickers).' },
    kind: { type: 'string', enum: ['lookup', 'picklist', 'text', 'textarea', 'date', 'checkbox', 'radio', 'select', 'duallistbox'], description: 'Only match a field of this kind (when several fields share a label, e.g. the Account Name lookup vs a picklist "Account Name Source").' },
    within: { type: 'string', description: 'Only match a field inside this section / card / modal (its heading), e.g. "Opportunity Information".' },
    index: { type: 'integer', description: '1-based: pick the Nth of the candidates listed in an "N fields match" warning.' },
    fullSearch: { type: 'boolean', description: 'Lookup only: if the dropdown has no match, also run the full search ("Search <Object>..." / "Show all results"), report its result count and rows, and pick a matching row.' },
    timeoutMs: { type: 'integer', description: 'Lookup: how long to wait for results (default 8000). The wait ends early once the search has finished (no spinner, network idle).' },
  },
  required: ['value'], // plus label or apiName
};

// Descriptions live in tools.json. The tool list carries only the short line and
// the bare parameters; browser_tool_help gives the rest when a tool is needed.
const CATALOG = new Map(JSON.parse(fs.readFileSync(new URL('./tools.json', import.meta.url), 'utf8')).map((t) => [t.name, t]));
// without the parameter notes (a property that is itself named "description" stays)
const bare = (v) => (Array.isArray(v) ? v.map(bare) : v && typeof v === 'object'
  ? Object.fromEntries(Object.entries(v).filter(([k, x]) => !(k === 'description' && typeof x === 'string')).map(([k, x]) => [k, bare(x)])) : v);
function paramNotes(schema, at = '', out = []) {
  for (const [k, v] of Object.entries(schema?.properties || {})) {
    if (typeof v.description === 'string') out.push(`${at}${k}: ${v.description}`);
    paramNotes(v.items || v, `${at}${k}.`, out);
  }
  return out;
}

// A parameter a tool does not have is named in the result, never dropped silently.
const STEP_KEYS = new Set(['action', 'name', 'stepTitle', 'expect', 'evidence', 'expected', 'save', 'dismissAlerts', 'allowStale', 'do', 'where', 'method']);
function unknownParams(tool, args) {
  const known = (name) => TOOLS.find((t) => t.name === name)?.inputSchema.properties || {};
  const out = Object.keys(args).filter((k) => !(k in known(tool.name)));
  if (tool.name === 'browser_steps') {
    (Array.isArray(args.steps) ? args.steps : []).forEach((s, i) => {
      const props = known(`browser_${s?.action}`);
      if (Object.keys(props).length) out.push(...Object.keys(s).filter((k) => !(k in props) && !STEP_KEYS.has(k)).map((k) => `step ${i + 1} ${k}`));
    });
  }
  return out.length ? `\n(Ignored, no such parameter: ${out.join(', ')})` : '';
}

// Complex tools: the first call returns their help instead of running, unless
// this session has already had it.
// (Writing plan cases needs it; from_run, list, run and the rest do not.)
const HELP_FIRST = new Set(['browser_plan', 'browser_highlight']);
const needsHelp = (name, args) => HELP_FIRST.has(name) && !helped.has(name) && (name !== 'browser_plan' || args.action === 'save');
const helped = new Set();
function toolHelp(name) {
  const tool = TOOLS.find((x) => x.name === name);
  if (!tool) return `## ${name}\nunknown tool`;
  helped.add(name);
  return `## ${name}\n${CATALOG.get(name).full}\n${paramNotes(tool.inputSchema).join('\n')}`.trim();
}

const TOOLS = [
  {
    name: 'browser_tool_help',
    inputSchema: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' } } }, required: ['names'] },
    run: (a) => [].concat(a.names || []).map(toolHelp).join('\n\n'),
  },
  {
    name: 'browser_status',
    inputSchema: { type: 'object', properties: { use: { type: 'string' } } },
    run: async (a) => {
      if (a.use) await bridge.request('hub.use', { id: a.use });
      const hub = await bridge.request('hub.status');
      let browser = null;
      if (hub.extensions?.length) browser = await bridge.request('status', { __waitMs: 0 }).catch((e) => ({ error: e.message }));
      const c = loadCharter(browser?.mode?.mode || guideMode);
      return {
        thisProcess: bridge.role, session: SESSION.label, actionLog: ACTION_LOG, ...hub, browser,
        versions: versionCheck(hub.extensions?.find((e) => e.active)?.version),
        instructions: { read: charterRead.get(c.mode) === c.hash, version: c.customised ? `customised, edited ${c.edited.slice(0, 10)}` : 'default', file: c.file },
      };
    },
  },
  {
    name: 'browser_guide',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      let st = null;
      try { st = await bridge.request('status', { __waitMs: 0 }, 8000); } catch { /* extension not connected */ }
      const c = loadCharter(st?.mode?.mode || 'explore');
      charterRead.set(c.mode, c.hash);
      guideMode = c.mode;
      const state = {
        session: SESSION.label,
        instructions: c.customised ? `customised by the user (edited ${c.edited.slice(0, 10)})` : 'default',
        extension: st ? `${st.browser} ${st.version}${st.paused ? ' (PAUSED by the user)' : ''}` : 'not connected (ask the user to open the browser with the extension)',
        versions: versionCheck(st?.version),
        brief: st?.brief || 'none yet: needed before any write (browser_brief)',
        mode: st?.mode ? `${st.mode.mode}${st.mode.mode !== 'explore' ? ` (turned on by ${st.mode.by === 'user' ? 'the user' : 'an agent'}${st.mode.reason ? `: ${st.mode.reason}` : ''}): ${{ plan: 'only planned steps act on the page (browser_plan)', guided: 'the user does every click; show them where with browser_highlight (guided mode instructions)', free: 'no brief needed on sites outside Salesforce; the site lists still apply; Salesforce pages keep every rule (free walk instructions)' }[st.mode.mode] || ''}` : ''}` : 'explore',
        yourTabs: st?.controlledTabs || [],
        otherSessions: (st?.sessions || []).filter((x) => !x.you).map((x) => x.session),
        siteLists: st ? `${(st.sites?.allow || []).filter((l) => l && !String(l).startsWith('#')).length || 'any site'} allowed, ${(st.sites?.block || []).filter((l) => l && !String(l).startsWith('#')).length} blocked (browser_status shows them)` : undefined,
      };
      return `${c.text.trim()}\n\n---\nCurrent state:\n${JSON.stringify(state)}\n\nYou have read the instructions for this mode. Follow them${c.mode === 'guided' ? '' : '; start with Intake'}.`;
    },
  },
  {
    name: 'browser_brief',
    inputSchema: {
      type: 'object',
      properties: {
        org: { type: 'string', description: 'The org to test: its URL or host, e.g. https://acme--uat.sandbox.lightning.force.com. Never guessed: from the user or the tab they pointed to.' },
        target: { type: 'string', description: 'What to test: the feature, change, object or page.' },
        expected: { type: 'string', description: 'What counts as working, as agreed with the user (or "derive from the change / org setup" if they said so).' },
        data: { type: 'string', enum: ['read-only', 'write'], description: 'read-only: look only. write: the user allows creating / changing test data.' },
        rules: { type: 'string', description: 'Which records may be touched, naming, anything the user said about data.' },
        cleanup: { type: 'boolean', description: 'Delete the records you created at the end (default true).' },
        allowProduction: { type: 'boolean', description: 'Only if the user explicitly allowed writes in a production org.' },
      },
      required: ['org', 'target', 'expected', 'data'],
    },
    run: (a) => bridge.request('setBrief', { brief: a }),
  },
  {
    name: 'browser_org_info',
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string', description: 'API name, e.g. Opportunity or Invoice__c. Omit to list objects.' },
        recordType: { type: 'string', description: 'Record type name or id (default: the user\'s default)' },
        include: { type: 'array', items: { type: 'string', enum: ['fields', 'picklists', 'layout', 'recordTypes'] }, description: 'Parts to return (default all)' },
        org: { type: 'string', description: 'Org URL (default: the brief\'s org, else this session\'s current tab)' },
        refresh: { type: 'boolean', description: 'Read again instead of using the cache (e.g. after a deploy)' },
      },
    },
    run: (a) => orgInfo((m, p, t) => bridge.request(m, p, t), a),
  },
  {
    name: 'sf_verify_change',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Project folder (default: this session\'s working folder)' },
        since: { type: 'string', description: 'Git ref to compare with (e.g. main, HEAD~3). Default: uncommitted changes, or the last commit when there are none.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Changed source files, when the project is not in git' },
        runUi: { type: 'boolean', description: 'Run the read-only UI checks in the browser (default true)' },
        org: { type: 'string', description: 'Org URL (default: the brief\'s org, else this session\'s current tab)' },
      },
    },
    run: async (a) => {
      const r = await verifyChanges({ request: (m, p, t) => bridge.request(m, p, t), root: a.path || process.cwd(), since: a.since, files: a.files, runUi: a.runUi !== false, org: a.org });
      const { report, ...details } = r;
      return `${report}\n\n---\nDetails (JSON):\n${JSON.stringify(details)}`;
    },
  },
  {
    name: 'sf_project_info',
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string', description: 'API name, e.g. Opportunity: everything about that object' },
        path: { type: 'string', description: 'Project folder (default: this session\'s working folder, searched upward and one level down for sfdx-project.json)' },
      },
    },
    run: async (a) => {
      const model = loadProject(a.path || process.cwd());
      if (!model) return { found: false, note: 'No Salesforce DX project (sfdx-project.json) found here. Ask the user where the project is, or pass path.' };
      return projectView(model, { object: a.object });
    },
  },
  {
    name: 'browser_doctor',
    inputSchema: { type: 'object', properties: {} },
    run: () => runDoctor((m, p, t) => bridge.request(m, p, t)),
  },
  {
    name: 'browser_reload_extension',
    inputSchema: { type: 'object', properties: { force: { type: 'boolean' } } },
    run: async (a) => {
      const r = await bridge.request('reload', { force: !!a.force });
      await new Promise((res) => setTimeout(res, 1500));
      const status = await bridge.request('status', {}, 40_000);
      return { ...r, reconnected: status };
    },
  },
  {
    name: 'browser_window',
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        state: { type: 'string', enum: ['normal', 'maximized', 'minimized', 'fullscreen'] },
        width: { type: 'integer' }, height: { type: 'integer' }, left: { type: 'integer' }, top: { type: 'integer' },
        zoom: { description: '"in", "out", "reset", or a factor 0.25-5 (1 = 100%).' },
      },
    },
    run: (a) => bridge.request('window', a),
  },
  {
    name: 'browser_open',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        where: { type: 'string', enum: ['window', 'tab'], description: 'window = Claude\'s own window (default from extension settings); tab = the user\'s current window.' },
      },
      required: ['url'],
    },
    run: (a) => bridge.request('open', a, 90_000),
  },
  {
    name: 'browser_tabs',
    inputSchema: { type: 'object', properties: { all: { type: 'boolean' } } },
    run: (a) => bridge.request('tabs', a),
  },
  {
    name: 'browser_navigate',
    inputSchema: {
      type: 'object',
      properties: {
        tabId, url: { type: 'string' }, action: { type: 'string', enum: ['back', 'forward', 'reload'] },
        onBeforeUnload: { type: 'string', enum: ['report', 'accept', 'dismiss'], description: 'When the page asks "Leave site?" (unsaved changes): report (default) = stay on the page and fail with that message; accept = leave and discard the changes; dismiss = stay and return normally with a note.' },
      },
    },
    run: (a) => bridge.request('navigate', a, 90_000),
  },
  {
    name: 'browser_hard_reload',
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        onBeforeUnload: { type: 'string', enum: ['report', 'accept', 'dismiss'], description: 'When the page asks "Leave site?" (unsaved changes): report (default) = stay on the page and fail with that message; accept = reload and discard the changes; dismiss = stay and return normally with a note.' },
      },
    },
    run: (a) => bridge.request('hardReload', a, 90_000),
  },
  {
    name: 'browser_end_session',
    inputSchema: {
      type: 'object',
      properties: {
        results: {
          type: 'array', description: 'One row per check of the task: what the user reads in the dashboard.',
          items: { type: 'object', properties: { check: { type: 'string' }, result: { type: 'string', enum: ['pass', 'fail', 'not checked'] }, saw: { type: 'string', description: 'the fact seen; for not checked: why' } }, required: ['check', 'result'] },
        },
        closeTabs: { type: 'boolean' },
      },
    },
    run: async (a) => {
      // Tested something but no table: ask once. Plan runs have their own results.
      if (a.results === undefined && !askedResults && EVIDENCE_MODE !== 'off' && [...evidenceSession.runs.values()].some((x) => !x.data.plan && !x.data.guided && fs.existsSync(x.file))) {
        askedResults = true;
        return 'Not ended yet: the user sees no result for this test. Call browser_end_session again with results: [{check, result: "pass" | "fail" | "not checked", saw}], one row per check of the task ([] if nothing was tested).';
      }
      askedResults = false;
      const results = EVIDENCE_MODE === 'off' ? [] : cleanResults(a.results);
      // reading only: nothing was recorded yet, the results still get a run
      if (results.length && evidenceSession.run && ![...evidenceSession.runs.values()].some((x) => !x.data.guided)) EvidenceRun.open();
      // guided steps nobody asked about: what the user did with them, if anything
      for (const id of [...guided.open.keys()]) {
        guided.answer(id, await bridge.request('highlight', { action: 'wait', tabId: id, waitMs: 0 }, 10_000).catch(() => null));
        guided.leave(id);
      }
      const main = [...evidenceSession.runs.values()].filter((x) => fs.existsSync(x.file)).sort((x, y) => !!x.data.guided - !!y.data.guided || (y.data.cases?.length || 0) - (x.data.cases?.length || 0))[0];
      if (results.length && main) main.finish(results);
      note('outcome', countResults(results));
      delete a.results;
      const r = await bridge.request('endSession', a);
      const runs = [...evidenceSession.runs.values()];
      for (const x of runs) if (!x.data.finishedAt && fs.existsSync(x.file)) x.finish(); // not there: the user deleted it
      evidenceSession.runs.clear();
      return { ...r, ...(runs.length ? { evidence: runs.map((x) => shown(x)) } : {}), ...(results.length ? { resultsSaved: main ? results.length : 'none: no brief was recorded, so there is no run to save them in' } : {}) };
    },
  },
  {
    name: 'browser_close',
    inputSchema: { type: 'object', properties: { tabId } },
    run: (a) => bridge.request('close', a),
  },
  {
    name: 'browser_snapshot',
    inputSchema: {
      type: 'object',
      properties: {
        tabId, mode: { type: 'string', enum: ['interactive', 'full'] }, maxChars: { type: 'integer', description: 'default 20000' },
        loadAll: { type: 'boolean', description: 'Scroll through the whole page first so lazily loaded sections (related lists, cards) are rendered.' },
      },
    },
    run: async (a) => (await bridge.request('snapshot', a, 180_000)).text,
  },
  {
    name: 'browser_highlight',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['show', 'wait', 'clear'], description: 'default show' },
        tabId, ...target,
        title: { type: 'string', description: 'show: what the user should do, in a few words, e.g. "Click Setup" (required)' },
        reason: { type: 'string', description: 'show: why this step, in one sentence, e.g. "Object Manager is in Setup."' },
        paste: { type: 'string', description: 'show: text the user should type or search for. The card shows it with Copy, and Paste & search when the element (or a field inside it) takes typing.' },
        submit: { type: 'boolean', description: 'show: Paste & search presses Enter after pasting (default true); false = Paste only.' },
        step: { type: 'string', description: 'show: step number or label, e.g. "2" or "2/5"' },
        also: {
          type: 'array', description: 'show: up to 6 more elements to mark with a dashed box and a note (same frame), e.g. the value to check.',
          items: { type: 'object', properties: { ref: { type: 'string' }, text: { type: 'string' }, selector: { type: 'string' }, jsPath: { type: 'string' }, within: { type: 'string' }, index: { type: 'integer' }, note: { type: 'string' } } },
        },
        dim: { type: 'boolean', description: 'show: dim the rest of the page (default true)' },
        waitMs: { type: 'integer', description: 'Wait up to this long for the user\'s answer (show: default 0 = return at once; wait: default 60000; max 600000).' },
      },
    },
    run: highlight,
  },
  {
    name: 'browser_click',
    inputSchema: {
      type: 'object',
      properties: {
        tabId, ...target,
        double: { type: 'boolean' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        method: { type: 'string', enum: ['auto', 'cdp', 'dom'], description: 'auto (default) = trusted click unless the element is covered; cdp = always coordinates; dom = synthetic events.' },
        waitMs: { type: 'integer', description: 'Max wait for network idle after the click (default 3000).' },
      },
    },
    run: (a) => bridge.request('click', a),
  },
  {
    name: 'browser_fill',
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        fields: { type: 'array', items: fieldSpec, description: 'Fields to fill, in order.' },
        label: { type: 'string', description: 'Single field shortcut (instead of fields).' },
        value: { description: 'Single field shortcut value.' },
        submit: { type: 'string', description: 'Label of a button to click after filling, e.g. "Save", "Next", "Finish".' },
        scope: target.scope,
        frame: target.frame,
        continueOnError: { type: 'boolean', description: 'Keep filling other fields after one fails (default false).' },
      },
    },
    // apiName -> label, and picklist values checked before anything is typed
    run: (a) => fillChecked(a, 180_000),
  },
  {
    name: 'browser_record_action',
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        label: { type: 'string' },
        anywhere: { type: 'boolean', description: 'Fall back to any matching button on the page (default true).' },
        waitForModal: { type: ['boolean', 'integer'], description: 'Wait for a modal after clicking: true (default, up to 4s), false, or a number of ms (e.g. 10000 for slow console apps).' },
      },
      required: ['label'],
    },
    run: (a) => bridge.request('recordAction', a),
  },
  {
    name: 'browser_path',
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        action: { type: 'string', enum: ['read', 'select', 'mark', 'editKeyFields'] },
        stage: { type: 'string', description: 'Stage name to select (read/select/mark/editKeyFields).' },
        button: { type: 'string', description: 'mark: require this button label, e.g. "Mark as Current Stage".' },
        closedStage: { type: 'string', description: 'mark on "Select Closed Stage": the closed value to choose, e.g. "Closed Won".' },
        details: { type: 'boolean', description: 'read: open the key fields / guidance panel (default true).' },
        fields: { type: 'array', items: fieldSpec, description: 'editKeyFields: fields to fill.' },
        submit: { type: 'string', description: 'editKeyFields with fields: button to click afterwards (default "Save"; "" to leave the editor open).' },
        waitMs: { type: 'integer', description: 'mark: how long to wait for the stage change or an error (default 12000).' },
      },
    },
    run: (a) => bridge.request('path', a, 180_000),
  },
  {
    name: 'browser_steps',
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: STEP_ACTION_NAMES },
              name: { type: 'string', description: 'What this action does.' },
              stepTitle: { type: 'string', description: 'On the first action of a test step: its title, e.g. "Create the opportunity".' },
              expect: {
                type: 'object',
                properties: {
                  toast: { type: 'string' }, error: { type: 'string' }, fieldError: { type: 'string' }, text: { type: 'string' },
                  textGone: { type: 'string' }, url: { type: 'string' }, outcome: { type: 'string' }, current: { type: 'string' }, timeoutMs: { type: 'integer' },
                },
              },
            },
            required: ['action'],
            additionalProperties: true,
          },
        },
        evidence: evidenceSpec,
        trace: { type: ['boolean', 'object'], properties: { recordId: { type: 'string' }, object: { type: 'string' } }, description: 'With debug logs on: after the steps, trace what changed and why (fields set, by which flow element / trigger / Apex line / workflow rule, with source files). true = the record open at the end; or {recordId, object}.' },
      },
      required: ['steps'],
    },
    run: async (a) => {
      const mode = (await sessionMode()).mode;
      if (mode === 'plan') throw new Error(PLAN_MODE_REFUSAL);
      if (mode === 'guided' && (a.steps || []).some((st) => !READ_STEPS.has(st?.action))) throw new Error(GUIDED_MODE_REFUSAL);
      const t0 = Date.now();
      const text = (await runSteps(
        (m, p, t) => (m === 'fill' ? fillChecked(p, t) : bridge.request(m, p, t)), a,
        (action, params, ok, res, ms) => logAction('sf-test-bridge (browser_steps)', `browser_${action}`, params, ok, res, ms),
      )).text;
      if (a.trace && stateView().state === 'on') {
        const rec = typeof a.trace === 'object' && a.trace.recordId ? a.trace : recordFromUrl(await currentTabUrl()) || {};
        try {
          const r = await traceWindow({ fromMs: t0 - 3000, toMs: Date.now(), aroundMs: t0, recordId: rec.recordId, object: rec.object, orgHost: await currentOrgHost(), projectRoot: loadProject(process.cwd())?.root, saveDir: debugLogDir(), waitMs: 12_000 });
          return `${text}${traceText(r)}`;
        } catch (e) { return `${text}\nChange trace: could not read (${e.message})`; }
      }
      // a failed test case: add the cause from the debug logs when they are on
      return /^FAIL/m.test(text) ? `${text}${await debugLogNote(t0)}` : text;
    },
  },
  {
    name: 'browser_debuglog',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'analyze', 'trace', 'capture_start', 'capture_stop', 'capture_search', 'capture_view', 'capture', 'stop', 'remove'] },
        ids: { type: 'string', description: 'capture_view: comma-separated log ids of the capture to explain together (saved for the developer too)' },
        id: { type: 'string', description: 'capture_view: one log id of the capture to explain' },
        minutes: { type: 'integer', description: 'analyze: how far back (default 10, max 60). trace: how far back (default: from the first action of this session, else from when logging started)' },
        recordId: { type: 'string', description: 'trace: the record to explain (default: the record open in the tab). capture_start: the record to watch (default: the record open in the tab; \"none\" for no record)' },
        object: { type: 'string', description: 'trace: its object API name (needed for custom objects when recordId is given)' },
        terms: { type: 'string', description: 'capture_start / capture_search: comma-separated search words, record ids included. trace: comma-separated words to look for in the logs (a record id, a value, an API name, a flow or element name, a class name); only logs containing them are used' },
        path: { type: 'string', description: 'analyze: project folder for matching lines to source (default: working folder)' },
      },
      required: ['action'],
    },
    run: async (a) => {
      if (a.action === 'status') {
        const ls = lastSearch(); const cp = readCapture();
        return { ...stateView(), ...(ls ? { lastSearchByDeveloper: ls } : {}), ...(cp && cp.status !== 'ended' ? { capture: { status: cp.status, since: cp.at, ...(cp.stoppedAt ? { until: cp.stoppedAt } : {}), terms: cp.terms, logs: cp.total ?? cp.logs?.length ?? 0, say: cp.say, note: 'browser_debuglog capture_view gives the details' } } : {}) };
      }
      if (/^capture/.test(a.action)) {
        // Claude's side of the shared capture: marked "by claude"; never changes the org
        const by = 'claude';
        const projectRoot = loadProject(a.path || process.cwd())?.root;
        if (a.action === 'capture_start') {
          const rec = a.recordId === 'none' ? undefined : a.recordId || (recordFromUrl(await currentTabUrl()) || {}).recordId; // "none": no record
          return captureStart({ by, recordId: rec, terms: a.terms, projectRoot });
        }
        const cp = readCapture();
        if (!cp || cp.status === 'ended') return { status: 'none', note: 'No capture running. Start one with capture_start (logging must be on), or the developer starts it in the extension popup (Debug logs > Start capture).' };
        if (a.action === 'capture_stop') return captureStop({ by });
        if (a.action === 'capture_search') return captureSearch({ by, terms: a.terms, sync: true });
        if (a.id) return captureExplain({ id: String(a.id), projectRoot });
        if (a.ids) return captureSend({ by, ids: String(a.ids).split(','), projectRoot });
        return captureCheck({ by, projectRoot });
      }
      if (a.action === 'stop') return dlStop();
      if (a.action === 'remove') return dlRemove();
      if (a.action === 'trace') {
        const rec = a.recordId ? { recordId: a.recordId, object: a.object } : recordFromUrl(await currentTabUrl()) || {};
        return traceWindow({ fromMs: a.minutes ? Date.now() - Math.min(60, a.minutes) * 60_000 : acted.first ?? undefined, toMs: Date.now(), aroundMs: acted.last ?? undefined, recordId: a.terms && !a.recordId ? undefined : rec.recordId, object: rec.object, terms: a.terms, orgHost: await currentOrgHost(), projectRoot: loadProject(a.path || process.cwd())?.root, saveDir: debugLogDir(), waitMs: 8_000 });
      }
      const minutes = Math.min(60, Math.max(1, a.minutes || 10));
      return analyzeWindow({ sinceMs: Date.now() - minutes * 60_000, orgHost: await currentOrgHost(), projectRoot: loadProject(a.path || process.cwd())?.root, saveDir: debugLogDir() });
    },
  },
  {
    name: 'browser_evidence',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['capture', 'runs', 'dashboard'] },
        tabId,
        project: { type: 'string' }, run: { type: 'string' },
        case: { type: 'string', description: 'capture: test case title (created if missing)' },
        caption: { type: 'string', description: 'capture: banner text, e.g. "Validation message on stage move"' },
        status: { type: 'string', enum: ['pass', 'fail', 'blocked', 'info'], description: 'capture: banner colour / step status' },
        detail: { type: 'boolean', description: 'capture: scroll the first error message into view first' },
        caseStatus: { type: 'string', enum: ['passed', 'failed', 'blocked', 'retest'], description: 'capture: also set the case result' },
      },
      required: ['action'],
    },
    run: async (a) => {
      if (a.action === 'dashboard') return { url: await ensureDashboard(), evidenceRoot: EVIDENCE_ROOT };
      if (a.action === 'runs') {
        const runs = listRuns();
        return runs.length ? runs.map((r) => `${r.project}/${r.id}: ${r.title} - ${r.results ? `${['passed', 'failed', 'not checked'].map((k) => [k, r.results.filter((x) => x.result === k).length]).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ')}; steps: ` : ''}${Object.entries(r.totals || {}).filter(([, v]) => v).map(([k, v]) => `${v} ${k}`).join(', ') || 'no cases'} (${r.cases} case(s), started ${r.startedAt})`).join('\n') : `no runs in ${EVIDENCE_ROOT}`;
      }
      if (a.action !== 'capture') throw new Error('action must be capture, runs or dashboard');
      const run = EvidenceRun.open({ project: a.project, run: a.run });
      const c = run.caseNamed(a.case || 'Ad-hoc evidence');
      const n = c.data.steps.length + 1;
      const status = a.status || 'info';
      const shot = await c.capture((m, p, t) => bridge.request(m, p, t), { n, status, caption: a.caption || `#${n} ${status}`, detail: !!a.detail, tabId: a.tabId });
      if (!shot?.file) throw new Error(`no screenshot: ${shot?.error || 'unknown error'}`);
      c.addStep({ n, name: a.caption || '', action: 'capture', status: { pass: 'passed', fail: 'failed', blocked: 'blocked' }[status] || 'passed', durationMs: 0, line: a.caption || '', screenshot: shot.file, url: shot.url, marked: shot.marked });
      if (a.caseStatus) c.finish(a.caseStatus); else run.save();
      return { saved: shown(c, shot.file), marked: shot.marked };
    },
  },
  {
    name: 'browser_plan',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['mode', 'list', 'show', 'save', 'from_run', 'lock', 'revise', 'run', 'compare'] },
        mode: { type: 'string', enum: ['plan', 'explore', 'guided'], description: 'mode: switch this session (omit to read it). guided: the user does every click and you point (browser_highlight); only the user can turn it off. (Free walk, for sites outside Salesforce, is turned on only by the user, in the popup.)' },
        reason: { type: 'string', description: 'mode: why (shown to the user in the extension popup), e.g. "regression after the Discount rule change"' },
        project: { type: 'string', description: 'The org or app under test (default "default"); the same as the evidence project' },
        plan: { type: 'string', description: 'Plan id, e.g. "discount-rule"' },
        title: { type: 'string' }, description: { type: 'string' },
        version: { type: 'integer', description: 'show / run: a specific version (default: the latest; run uses the latest locked)' },
        cases: {
          description: 'save: cases to add or replace (by caseId). run: caseIds to run (default all). from_run: evidence case folders to merge (default all of the run).',
          type: 'array',
          items: {
            anyOf: [{ type: 'string' }, {
              type: 'object',
              properties: {
                caseId: { type: 'string' }, title: { type: 'string' }, purpose: { type: 'string' },
                steps: { type: 'array', items: { type: 'object', additionalProperties: true } },
                cleanup: { type: 'array', items: { type: 'object', additionalProperties: true } },
              },
              required: ['caseId', 'title', 'steps'],
            }],
          },
        },
        remove: { type: 'array', items: { type: 'string' }, description: 'save: caseIds to drop from the draft' },
        evidence: { type: 'string', enum: ['steps', 'failures', 'off'], description: 'save: screenshots in runs (default failures). run: override for this run' },
        run: { type: 'string', description: 'from_run: the evidence run to promote from. compare: the run to compare (default the latest)' },
        against: { type: 'string', description: 'compare: the run to compare with (default the one before)' },
        into: { type: 'object', properties: { caseId: { type: 'string' }, title: { type: 'string' }, purpose: { type: 'string' } }, description: 'from_run: the plan case to create' },
        lock: { type: 'boolean', description: 'from_run: lock the plan at once' },
        draft: { type: 'boolean', description: 'run: try the unlocked draft (a trial run, never compared)' },
        tabId,
      },
      required: ['action'],
    },
    run: async (a) => {
      const project = a.project || (['save', 'from_run'].includes(a.action) ? null : projectOf(a.plan)) || evidenceSession.project || 'default';
      switch (a.action) {
        case 'mode': {
          if (!a.mode) return { ...(await sessionMode()), note: 'explore = you decide the steps; plan = only planned steps act on the page; guided = the user clicks, you point (browser_highlight); free = free walk, set by the user: no brief on sites outside Salesforce' };
          const r = await bridge.request('setMode', { mode: a.mode, reason: a.reason || '' });
          return { ...r, next: { plan: 'browser_plan action=list, then action=run plan=<id>', guided: 'read the page, then browser_highlight the first element to act on (title, reason, paste), with waitMs' }[a.mode] || 'explore as usual; save useful cases with browser_plan action=save' };
        }
        case 'list': {
          const l = listPlans({ project: a.project });
          return l.length ? l.map((p) => `${p.project}/${p.plan}: ${p.title} - ${p.latest}, ${p.cases} case(s), ${p.versions} version(s); last run ${p.lastRun}`).join('\n') : 'No plans yet. Save one with browser_plan action=save (or action=from_run from an earlier run).';
        }
        case 'show': return showPlan({ project, plan: a.plan, version: a.version });
        case 'save': return savePlan({ project, plan: a.plan, title: a.title, description: a.description, evidence: a.evidence, cases: (a.cases || []).filter((c) => typeof c === 'object'), remove: a.remove });
        case 'from_run': {
          const mine = sessionRun(a.run);
          return fromRun({ project: mine?.project || project, planProject: project, plan: a.plan, run: mine?.id || a.run || evidenceSession.run, cases: (a.cases || []).filter((c) => typeof c === 'string'), into: a.into || {}, title: a.title, lock: !!a.lock });
        }
        case 'lock': return lockPlan({ project, plan: a.plan });
        case 'revise': return revisePlan({ project, plan: a.plan });
        case 'compare': return compareRuns({ project, plan: a.plan, run: a.run, against: a.against }).text;
        case 'run': {
          if (!a.plan) throw new Error('plan is required: browser_plan action=list shows the plans');
          if ((await sessionMode()).mode === 'guided') throw new Error(GUIDED_MODE_REFUSAL);
          const t0 = Date.now();
          const r = await runPlan((m, p, t) => (m === 'fill' ? fillChecked(p, t) : bridge.request(m, p, t)),
            { project, plan: a.plan, version: a.version, cases: (a.cases || []).filter((c) => typeof c === 'string'), draft: !!a.draft, tabId: a.tabId, evidence: a.evidence },
            (action, params, ok, res, ms) => logAction('sf-test-bridge (browser_plan run)', `browser_${action}`, params, ok, res, ms));
          note('outcome', countResults(Object.values(r.results).map((x) => ({ result: x.status }))));
          return r.ok ? r.text : `${r.text}${await debugLogNote(t0)}`;
        }
        default: throw new Error('action must be mode, list, show, save, from_run, lock, revise, run or compare');
      }
    },
  },
  {
    name: 'browser_options',
    inputSchema: { type: 'object', properties: {
        tabId, label: { type: 'string', description: 'Field label' }, ...target,
        labels: { type: 'array', items: { type: 'string' }, description: 'Several field labels: all their dropdowns are read in this one call.' },
        keepOpen: { type: 'boolean', description: 'Leave the dropdown open (default: it is closed again; to choose a value use browser_fill).' },
      },
    },
    run: async (a) => optionsText(await bridge.request('options', a, Array.isArray(a.labels) ? 180_000 : undefined)),
  },
  {
    name: 'browser_type',
    inputSchema: {
      type: 'object',
      properties: {
        tabId, ...target,
        value: { type: 'string', description: 'Text to type.' },
        clear: { type: 'boolean', description: 'Clear existing content first (default true).' },
        submit: { type: 'boolean', description: 'Press Enter afterwards.' },
        slowly: { type: 'boolean', description: 'Type key by key (triggers per-key handlers, e.g. search-as-you-type).' },
        method: { type: 'string', enum: ['auto', 'dom'] },
      },
      required: ['value'],
    },
    run: (a) => bridge.request('type', a),
  },
  {
    name: 'browser_select',
    inputSchema: { type: 'object', properties: { tabId, ...target, values: { type: 'array', items: { type: 'string' } } }, required: ['values'] },
    run: (a) => bridge.request('select', a),
  },
  {
    name: 'browser_press_key',
    inputSchema: { type: 'object', properties: { tabId, key: { type: 'string' }, repeat: { type: 'integer' }, ...target }, required: ['key'] },
    run: (a) => bridge.request('key', a),
  },
  {
    name: 'browser_hover',
    inputSchema: { type: 'object', properties: { tabId, ...target } },
    run: (a) => bridge.request('hover', a),
  },
  {
    name: 'browser_scroll',
    inputSchema: { type: 'object', properties: { tabId, ...target, dy: { type: 'integer' }, direction: { type: 'string', enum: ['up', 'down'] } } },
    run: (a) => bridge.request('scroll', a),
  },
  {
    name: 'browser_screenshot',
    inputSchema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'The UI/UX aspect being reviewed visually (required), e.g. "modal layout on narrow width".' },
        tabId, ...target, fullPage: { type: 'boolean' }, format: { type: 'string', enum: ['png', 'jpeg'] }, quality: { type: 'integer' },
      },
      required: ['reason'],
    },
    run: (a) => bridge.request('screenshot', a, 60_000),
  },
  {
    name: 'browser_get_text',
    inputSchema: { type: 'object', properties: { tabId, ...target, maxChars: { type: 'integer', description: 'default 20000' }, loadAll: { type: 'boolean', description: 'Scroll the whole page first (lazy loading).' } } },
    run: (a) => bridge.request('getText', a, 180_000),
  },
  {
    name: 'browser_wait_for',
    inputSchema: {
      type: 'object',
      properties: {
        tabId, text: { type: 'string' }, allowStale: { type: 'boolean', description: 'Accept text that is only in an old alert left from an earlier action.' }, textGone: { type: 'string' }, selector: { type: 'string' }, selectorGone: { type: 'string' },
        option: { type: 'string', description: 'A visible dropdown option (lookup result, picklist value, menu item) containing this text.' },
        urlIncludes: { type: 'string' }, networkIdle: { type: 'boolean' }, timeoutMs: { type: 'integer', description: 'default 15000, max 120000' },
      },
    },
    run: (a) => bridge.request('waitFor', a, Math.min(a.timeoutMs || 15_000, 120_000) + 15_000),
  },
  {
    name: 'browser_evaluate',
    inputSchema: { type: 'object', properties: { tabId, expression: { type: 'string' }, timeoutMs: { type: 'integer' } }, required: ['expression'] },
    run: (a) => bridge.request('evaluate', a, 130_000),
  },
  {
    name: 'browser_console',
    inputSchema: {
      type: 'object',
      properties: {
        tabId, level: { type: 'string', enum: ['debug', 'log', 'info', 'warning', 'error'], description: 'Minimum level.' },
        pattern: { type: 'string', description: 'Regex filter on the message.' }, limit: { type: 'integer' }, clear: { type: 'boolean' },
      },
    },
    run: (a) => bridge.request('console', a),
  },
  {
    name: 'browser_network',
    inputSchema: {
      type: 'object',
      properties: {
        tabId, failedOnly: { type: 'boolean' }, pattern: { type: 'string', description: 'Regex on URL' },
        types: { type: 'array', items: { type: 'string' }, description: 'e.g. ["XHR","Fetch","Document"]' },
        requestId: { type: 'string' }, maxChars: { type: 'integer' }, limit: { type: 'integer' }, clear: { type: 'boolean' },
      },
    },
    run: (a) => bridge.request('network', a),
  },
  {
    name: 'browser_dialog',
    inputSchema: { type: 'object', properties: { tabId, accept: { type: 'boolean' }, promptText: { type: 'string' } } },
    run: (a) => bridge.request('dialog', a),
  },
  {
    name: 'browser_upload',
    inputSchema: { type: 'object', properties: { tabId, ...target, paths: { type: 'array', items: { type: 'string' } } }, required: ['paths'] },
    run: (a) => bridge.request('upload', a, 120_000),
  },
];

// ---------------------------------------------------------------------------
// MCP wiring
// ---------------------------------------------------------------------------
const INSTRUCTIONS = `SF Test Bridge: test Salesforce in the developer's own browser, with their own login, while they build (dev, sandboxes, POCs).
REQUIRED: call browser_guide first, once per session. It holds the user's instructions (purpose, your role, rules, when to stop and ask). All other browser tools refuse until it has been read.
Tool descriptions are short: before first using a tool with options you are unsure of, call browser_tool_help with its name (several at once is fine). browser_highlight and browser_plan action=save return their help on the first call instead of running: read it and call again.
Any command that changes data or the page also needs a brief agreed with the user (browser_brief); reading needs none.
Rechecks and regressions use plan mode: fixed test cases saved in a plan and run exactly as saved (browser_plan).
Guided mode: the user does every click and you point at the page with browser_highlight; nothing that acts on the page runs.`;
const server = new Server({ name: 'sf-test-bridge', version: SERVER_VERSION }, { capabilities: { tools: {}, prompts: {} }, instructions: INSTRUCTIONS });

// Guided start (a slash command in Claude Code): asks for what's missing,
// then reads the instructions and records the brief.
const PROMPTS = [{
  name: 'start-test',
  description: 'Start a test with SF Test Bridge: give what you know; Claude asks only for what is missing, then records the brief.',
  arguments: [
    { name: 'org', description: 'Org URL or name (sandbox / dev / scratch)' },
    { name: 'target', description: 'What to test (feature, change, object, page)' },
    { name: 'expected', description: 'What counts as working' },
    { name: 'data', description: 'May Claude create or change test data? (read-only / write)' },
  ],
}];
server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: PROMPTS }));
server.setRequestHandler(GetPromptRequestSchema, async (req) => {
  if (req.params.name !== 'start-test') throw new Error(`unknown prompt ${req.params.name}`);
  const a = req.params.arguments || {};
  const known = ['org', 'target', 'expected', 'data'].map((k) => `- ${k}: ${a[k] ? a[k] : '(not given)'}`).join('\n');
  return {
    description: 'Start a test with SF Test Bridge',
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: `I want to test something with SF Test Bridge.\n\nWhat I've given so far:\n${known}\n\n`
          + 'First call browser_guide and follow its instructions. If anything under Intake is missing or unclear, ask me all of it at once as numbered questions with options or defaults, and do nothing in the browser yet. '
          + 'When the brief is complete, restate it in two lines, record it with browser_brief, and start.',
      },
    }],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map(({ name, inputSchema }) => ({ name, description: CATALOG.get(name).short, inputSchema: bare(inputSchema) })),
}));

// Once per session, for the Performance page: which agent app, browser and
// extension version. Written beside the first call; nothing waits for it.
let setupLogged = false;
async function logSetup() {
  if (setupLogged) return;
  setupLogged = true;
  const app = server.getClientVersion();
  const ext = await bridge.request('hub.status', {}, 5000).then((h) => h.extensions?.find((e) => e.active), () => null);
  const major = /(?:Edg|OPR|Chrome)\/(\d+)/.exec((/Edg\/\d+|OPR\/\d+/.exec(ext?.userAgent || '') || [ext?.userAgent || ''])[0])?.[1];
  logAction('sf-test-bridge (setup)', 'setup', { write: false, app: app ? `${app.name} ${app.version}` : null, browser: ext ? [ext.browser, major].filter(Boolean).join(' ') : null, extension: ext?.version || null }, true);
}

server.setRequestHandler(CallToolRequestSchema, (req) => withNotes(async (notes) => {
  const tool = TOOLS.find((t) => t.name === req.params.name);
  if (!tool) return { isError: true, content: [{ type: 'text', text: `unknown tool ${req.params.name}` }] };
  // keys starting with "__" are set only by the server (e.g. __plan: a planned step)
  const args = Object.fromEntries(Object.entries(req.params.arguments || {}).filter(([k]) => !k.startsWith('__')));
  // The user's instructions must be read first (once per session, and again after they change).
  const refusal = gate(tool.name, charterRead, charterRead.size && (WRITE_TOOLS.has(tool.name) || MODE_CHECK.has(tool.name)) ? (await liveMode()) || guideMode : guideMode);
  if (refusal) {
    logAction('sf-test-bridge', tool.name, args, false, refusal);
    return { isError: true, content: [{ type: 'text', text: refusal }] };
  }
  if (needsHelp(tool.name, args)) {
    const text = `Not run yet: first use of ${tool.name}. Read this, then call it again.\n\n${toolHelp(tool.name)}`;
    logAction('sf-test-bridge', tool.name, args, false, 'help shown first');
    return { content: [{ type: 'text', text }] };
  }
  const ignored = unknownParams(tool, args);
  if (WRITE_TOOLS.has(tool.name)) { acted.last = Date.now() - 2000; acted.first ??= acted.last; }
  const c0 = Date.now();
  try {
    const result = await tool.run(args);
    if (tool.name === 'browser_brief') nameSessionRun(args);
    if (tool.name === 'browser_brief') trail = args.data === 'write' ? trail || new Trail({ session: process.env.BROWSER_BRIDGE_SESSION?.replace(/[^\w-]/g, '') }) : null;
    const saved = await trailNote(tool.name, args, true, result);
    // logged after the evidence screenshot: that time is the bridge's, not the agent's
    logAction('sf-test-bridge', tool.name, args, true, result, Date.now() - c0, result?.image ? 0 : (typeof result === 'string' ? result : JSON.stringify(result) || '').length, notes);
    if (tool.name === 'browser_guide') logSetup().catch(() => {});
    if (result && typeof result === 'object' && result.image) {
      const { image, mimeType, ...meta } = result;
      return { content: [{ type: 'image', data: image, mimeType }, { type: 'text', text: JSON.stringify(meta) }] };
    }
    const text = typeof result === 'string' ? result : JSON.stringify(result);
    return { content: [{ type: 'text', text: `${text}${ignored}${saved}` }] };
  } catch (e) {
    const saved = await trailNote(tool.name, args, false, e.message);
    logAction('sf-test-bridge', tool.name, args, false, e.message, Date.now() - c0, String(e.message).length, notes);
    const hint = tool.name === 'browser_tool_help' ? '' : `\n(Full usage: browser_tool_help names=["${tool.name}"])`;
    return { isError: true, content: [{ type: 'text', text: `${e.message}${ignored}${hint}${saved}` }] };
  }
}));

await server.connect(new StdioServerTransport());
process.stdin.on('close', () => { bridge.close(); process.exit(0); });
