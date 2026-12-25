#!/usr/bin/env node
// Test evidence dashboard (TestRail-style test runs) for the evidence that
// browser_steps and the regression suite store on disk.
//
//   node dashboard/server.js            http://127.0.0.1:17380
//
// BROWSER_BRIDGE_EVIDENCE_DIR  evidence root (default <repo>/evidence)
// BROWSER_BRIDGE_DASHBOARD_PORT  port (default 17380)
//
// Local only: binds 127.0.0.1, checks the Host header, and accepts writes
// (a reviewer's result + comment) only from its own page (Origin check).
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { diagnosis } from './diagnosis.js';
import { readLog, report } from './performance.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// same default as the MCP server: <repo>/evidence, or ~/.sf-test-bridge/evidence when installed from npm
const ROOT = path.resolve(process.env.BROWSER_BRIDGE_EVIDENCE_DIR
  || (/[\\/]node_modules[\\/]/.test(HERE) ? path.join(os.homedir(), '.sf-test-bridge', 'evidence') : path.join(HERE, '..', 'evidence')));
// test plans (mcp-server/src/plans.js): same default rule, <repo>/plans or ~/.sf-test-bridge/plans
const PLANS = path.resolve(process.env.BROWSER_BRIDGE_PLANS_DIR
  || (/[\\/]node_modules[\\/]/.test(HERE) ? path.join(os.homedir(), '.sf-test-bridge', 'plans') : path.join(HERE, '..', 'plans')));
const PORT = Number(process.env.BROWSER_BRIDGE_DASHBOARD_PORT || 17380);
// what the tools log about every call (mcp-server/src/actionlog.js)
const LOG = process.env.BROWSER_BRIDGE_ACTION_LOG || path.join(os.homedir(), '.sf-test-bridge', 'actions.jsonl');
const PUBLIC = path.join(HERE, 'public');
const STATUSES = ['passed', 'failed', 'blocked', 'retest', 'untested'];
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };

const readJson = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJson = (f, o) => { const t = `${f}.${process.pid}.tmp`; fs.writeFileSync(t, JSON.stringify(o, null, 1)); fs.renameSync(t, f); };
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// The same lock file as the MCP server's evidence store (evidence.js withLock):
// a reviewer's result and a running test never overwrite each other.
function withLock(file, fn) {
  const lock = `${file}.lock`;
  const t0 = Date.now();
  for (;;) {
    try { fs.closeSync(fs.openSync(lock, 'wx')); break; } catch (e) {
      // EPERM: Windows, while another process is deleting the lock
      if (e.code !== 'EEXIST' && !(e.code === 'EPERM' && Date.now() - t0 < 10_000)) throw e;
      let age = 0;
      try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { pause(5); continue; }
      if (age > 5000 || Date.now() - t0 > 10_000) { fs.rmSync(lock, { force: true }); continue; }
      pause(20);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
}
const dirs = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name); } catch { return []; } };
const SAFE = /^[\w.-]+$/;
// Resolve a path below ROOT from URL segments; null if it escapes or is odd.
function below(root, ...segs) {
  if (!segs.length || !segs.every((s) => typeof s === 'string' && SAFE.test(s) && !s.startsWith('.'))) return null;
  const p = path.resolve(root, ...segs);
  return p.startsWith(root + path.sep) ? p : null;
}
function inRoot(...segs) {
  return below(ROOT, ...segs);
}
const effective = (c) => c?.review?.status || c?.status || 'untested';

// A run named only by a date or an id is shown by what its cases test.
// The org a run tested: from the pages it was on, whatever the project is called.
function orgOf(cases) {
  for (const c of cases) for (const s of c.steps || []) for (const u of [s.url, s.params?.url]) {
    const m = /^https:\/\/([\w-]+)(?:\.[\w-]+)*\.(?:force|salesforce)\.com(?:\/|$)/.exec(String(u || ''));
    if (m) return m[1];
  }
  return null;
}
function plainTitle(run, cases) {
  const t = String(run.title || run.id);
  if (run.guided) { // named by the brief, else after its first step
    const n = cases.reduce((a, c) => a + (c.steps?.length || 0), 0);
    return run.guided.named || n < 2 ? t : `${t} (+${n - 1} more)`;
  }
  const generic = t === run.id || /^(ad-?hoc|single actions|\d{4}-?\d\d-?\d\d)/i.test(t);
  const first = cases.map((c) => c.title).find((x) => x && !/^(single actions|browser_steps)/i.test(x));
  return generic && first && !run.plan ? `${first}${cases.length > 1 ? ` (+${cases.length - 1} more)` : ''}` : t;
}
const CHECKS = { toast: 'the message "%" appears', error: 'it is refused with "%"', fieldError: 'the field error "%" shows', text: '"%" is on the page', textGone: '"%" is gone', url: 'the address contains "%"', outcome: 'the outcome is "%"', current: 'the stage is "%"' };
const checkKeys = (s) => Object.keys(s.expect || {}).filter((k) => CHECKS[k] && s.expect[k]);
const wantedOf = (s) => s.expected || checkKeys(s).map((k) => CHECKS[k].replace('%', () => s.expect[k])).join(' and ') || null;
// Why a call failed, in plain words (the exact text stays in its details).
function gotOf(s) {
  let t = String(s.error || s.line || '');
  if (!t) return 'It was marked as failed; no reason was recorded.';
  const e = s.expect || {};
  // "expected <kind> "<value>"<rest>": what was expected is shown on its own
  const cut = (label, value, fn) => {
    const head = `${label} "${value}"`;
    const i = value ? t.indexOf(head) : -1;
    if (i >= 0) t = t.slice(0, i) + fn(t.slice(i + head.length));
  };
  cut('expected toast', e.toast, (r) => r.replace(/^; alerts: none/, 'No message appeared.').replace(/^; alerts: /, 'The page said: ')
    .replace(/ \(the toast was not seen, but the server confirms the save: (\w+) \w+\)/, ' Salesforce did save the $1.'));
  cut('expected field error', e.fieldError, (r) => r.replace(/^; got: none/, 'No field error appeared.').replace(/^; got: /, 'The page said: '));
  cut('expected error', e.error, (r) => r.replace(/^, but the step succeeded with no error/, 'It went through without an error.').replace(/^, got: /, ''));
  cut('expected outcome', e.outcome, (r) => r.replace(/^, got "([^"]*)"/, 'It ended with: $1.'));
  cut('expected current stage', e.current, (r) => r.replace(/^, got "([^"]*)"/, 'The stage was "$1".'));
  cut('expected url to contain', e.url, (r) => r.replace(/^, got (\S+)/, 'The address was $1'));
  cut('expected text', e.text, (r) => r.replace(/^ on the page/, `"${e.text}" was not on the page.`));
  cut('expected text', e.textGone, (r) => r.replace(/^ to be gone/, `"${e.textGone}" was still on the page.`));
  t = t.replace(/(?:field "[^"]*": )?no form field labelled ("[^"]*")(?: of kind \w+)? found(?: \([^)]*\))?(?: in scope \w+)?/g, 'There is no field $1 on the page.')
    .replace(/field "([^"]*)": "\1": /g, 'Field "$1": ')
    .replace(/no element matches \{"?(?:text|selector|ref)"?:("[^"]*")[^}]*\} in any frame(?: \((?:[^()]|\([^)]*\))*\))?/g, 'Nothing on the page matches $1.')
    .replace(/condition not met within (\d+)ms: \{"text":("[^"]*")[^}]*\}/g, (_, ms, x) => `${x} did not appear within ${ms / 1000} s.`)
    .replace(/outcome: still open after ([\d.]+)s/g, 'The window was still open after $1 s.')
    .replace(/outcome: error shown(?: \(still editing\))? after [\d.]+s \((.*)\)/g, 'An error was shown: $1')
    .replace(/Close error dialog |Error notification\. /g, '').replace(/\.; /g, '. ').trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}
// In plain words: what was checked, what failed, which records were saved.
function summaryOf(cases) {
  const checks = [];
  const records = new Map();
  let actions = 0;
  let failure = null;
  for (const c of cases) for (const s of c.steps || []) {
    if (s.status === 'failed' && !s.cleanup) failure ||= gotOf(s);
    if (s.action === 'highlight') continue; // the user's own step: nothing was checked
    if (checkKeys(s).length) checks.push({ status: s.status, what: s.expected || `${s.stepTitle || s.name ? `${s.stepTitle || s.name}: ` : ''}${wantedOf(s)}` });
    else actions++;
    if (s.saved?.id) {
      const made = /"([^"]{1,200})" was created/.exec((s.alerts || []).join(' '));
      const old = records.get(s.saved.id);
      let host = null;
      try { host = new URL(s.url).origin; } catch { /* no page address */ }
      records.set(s.saved.id, { ...s.saved, name: old?.name || made?.[1] || null, created: !!(old?.created || made), url: old?.url || (host && /^https:\/\/[\w.-]+\.force\.com$/.test(host) ? `${host}/lightning/r/${s.saved.object}/${s.saved.id}/view` : null) });
    }
  }
  return { checks, unchecked: actions, failure: failure && String(failure).slice(0, 300), records: [...records.values()] };
}

// The picture that shows a run best: the failure, else the last check, else the last one.
function shotOf(cases) {
  let best = null;
  for (const [cid, c] of cases) for (const s of c.steps || []) {
    if (!s.screenshot || s.cleanup) continue;
    const rank = s.status === 'failed' ? 3 : checkKeys(s).length ? 2 : 1;
    if (!best || rank > best.rank || (rank === best.rank && rank < 3)) best = { rank, file: `${cid}/${s.status === 'failed' && s.detail ? s.detail : s.screenshot}` };
  }
  return best?.file || null;
}

// The agent's own verdict per check comes first; a reviewer's "failed" still counts.
function verdictOf(run, cases, totals) {
  const by = totals.failed ? 'failed' : totals.blocked ? 'blocked' : totals.retest ? 'retest' : totals.passed ? 'passed' : 'untested';
  const res = Array.isArray(run.results) ? run.results : [];
  if (!res.length) return { result: by };
  const n = (k) => res.filter((r) => r.result === k).length;
  const bad = res.find((r) => r.result === 'failed');
  return {
    results: res,
    result: bad || cases.some((c) => c.review?.status === 'failed') ? 'failed' : n('passed') ? 'passed' : 'untested',
    ...(bad ? { failure: `${bad.check}: ${bad.saw}`.slice(0, 300) } : { failure: null }),
  };
}
function runSummary(project, id) {
  const dir = inRoot(project, id);
  const run = dir && readJson(path.join(dir, 'run.json'));
  if (!run) return null;
  const totals = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  let durationMs = 0;
  let lastAt = run.startedAt;
  const read = [];
  const byId = [];
  for (const cid of run.cases || []) {
    const c = readJson(path.join(dir, cid, 'case.json'));
    totals[effective(c)]++;
    durationMs += c?.durationMs || 0;
    if (c) { read.push(c); byId.push([cid, c]); }
    if (c?.finishedAt && c.finishedAt > lastAt) lastAt = c.finishedAt;
  }
  // single actions have no times of their own: from the first to the end of the session
  if (!durationMs && run.finishedAt && read.some((c) => c.steps?.length)) durationMs = Math.max(0, Date.parse(run.finishedAt) - Date.parse(run.startedAt));
  return { project, id, shot: shotOf(byId), org: orgOf(read), title: plainTitle(run, read), ...summaryOf(read), ...verdictOf(run, read, totals), description: run.description, startedAt: run.startedAt, finishedAt: run.finishedAt, lastAt, env: run.env, totals, cases: (run.cases || []).length, durationMs, ...(run.plan ? { plan: run.plan } : {}), ...(run.compare ? { compare: run.compare } : {}), ...(run.guided ? { guided: guidedOf(read) } : {}) };
}
// A guided run: the user did the steps, the agent showed them.
function guidedOf(cases) {
  const steps = cases.flatMap((c) => c.steps || []);
  return { steps: steps.length, done: steps.filter((s) => s.status === 'passed').length, stopped: steps.some((s) => s.status === 'blocked') };
}

// One test step = the tool calls that belong together. Worked out from what is
// stored, so it needs nothing from the agent and applies to old runs too: a step
// ends at the call that checks a result (expect), saves (submit) or fails; a
// stepTitle on a call starts a new one; cleanup is kept apart.
// A call in words, when the agent gave it no name.
function inWords(c) {
  const p = c.params || {};
  const q = (x) => `"${x}"`;
  switch (c.action) {
    case 'navigate': return p.url ? `Open ${String(p.url).replace(/^https?:\/\/[^/]+/, '').replace(/\?.*$/, '') || '/'}` : `Go ${p.action || 'to a page'}`;
    case 'click': return `Click ${p.text ? q(p.text) : 'an element'}`;
    case 'fill': return `Fill ${(p.fields || [p]).map((f) => f.label).filter(Boolean).join(', ')}${p.submit ? `, then ${p.submit}` : ''}`;
    case 'record_action': return `Record action ${q(p.label)}`;
    case 'path': return `Path: ${p.action || p.do || 'read'} ${p.stage || ''}`.trim();
    case 'wait_for': return p.text ? `Wait for ${q(p.text)}` : 'Wait';
    case 'get_text': return 'Read the page';
    case 'press_key': return `Press ${p.key}`;
    case 'highlight': return c.name || 'Show a step';
    default: return c.action;
  }
}
// "Click New" five times says little: name the object of the page it was on.
const onObject = (c) => { const m = /\/lightning\/[or]\/(\w+)\//.exec(String(c.url || '')); return m ? ` (${m[1].replace(/__c$/, '').replace(/_/g, ' ')})` : ''; };
const singleTitle = (c) => (c.action === 'click' ? `Click ${/^(f\d+)?e\d+$/.test(c.name || '') || !c.name ? 'an element' : `"${c.name}"`}` : c.action === 'options' ? c.name : c.name && c.action === 'fill' ? `Fill ${c.name}` : inWords(c));
// single: actions the server recorded one by one; each is its own step.
function groupSteps(calls, single) {
  // guided: one highlight, one step; the title is what the user was asked to do
  if (calls?.length && calls.every((c) => c.action === 'highlight')) {
    return calls.map((c) => ({ calls: [c], cleanup: false, title: c.name || 'Step', why: c.why || null, did: `${c.did || ''}${c.after ? `\nThe page after it: ${c.after}` : ''}`, checked: true, expected: null, status: c.status, durationMs: c.durationMs || 0 }));
  }
  const groups = [];
  let cur = null;
  let closed = true;
  for (const s of calls || []) {
    if (closed || single || s.stepTitle || !!s.cleanup !== !!cur.cleanup) groups.push(cur = { calls: [], cleanup: !!s.cleanup });
    cur.calls.push(s);
    closed = s.status === 'failed' || !!s.params?.submit || Object.keys(s.expect || {}).some((k) => k !== 'timeoutMs');
  }
  return groups.map((g) => {
    const last = g.calls[g.calls.length - 1];
    const bad = g.calls.find((c) => c.status === 'failed');
    const named = [...g.calls].reverse().find((c) => c.name);
    return {
      ...g,
      calls: g.calls.map((c) => ({ ...c, name: c.name || inWords(c) })),
      title: single ? `${singleTitle(last)}${onObject(last)}` : g.calls.find((c) => c.stepTitle)?.stepTitle || last.expected || named?.name || inWords(last),
      ...(single && last.status !== 'failed' ? { saw: last.action === 'options' ? last.result : [...new Set([...(last.marked?.toasts || []), ...(last.marked?.errors || [])])].join('\n').replace(/Close error dialog /g, '') || null } : {}),
      checked: g.calls.some((c) => checkKeys(c).length > 0),
      expected: wantedOf(bad || last),
      ...(bad ? { got: gotOf(bad) } : {}),
      status: bad ? 'failed' : 'passed',
      durationMs: g.calls.reduce((n, c) => n + (c.durationMs || 0), 0),
    };
  });
}

// ---------- deleting: into a .trash folder beside the projects, until it is emptied ----------
// <root>/.trash/<id>/item.json + data/ (the run or plan folder, moved as it is)
const trashRoots = { run: ROOT, plan: PLANS };
const TRASH_ID = /^\d{13}-[0-9a-f]{8}$/;
const sizeOf = (dir) => { let n = 0; try { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); n += e.isDirectory() ? sizeOf(f) : fs.statSync(f).size; } } catch { /* gone meanwhile */ } return n; };
// A test is writing to it: not finished, and changed in the last two minutes.
function running(dir) {
  const run = readJson(path.join(dir, 'run.json'));
  if (!run || run.finishedAt) return false;
  const times = [path.join(dir, 'run.json'), ...(run.cases || []).map((c) => path.join(dir, c, 'case.json'))].map((f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } });
  return Date.now() - Math.max(...times) < 120_000;
}
const mustBeItems = (x) => { if (!Array.isArray(x) || !x.length || x.length > 500) throw new Error('nothing chosen'); return x; };
function toTrash(items) {
  const moved = [];
  const kept = [];
  for (const it of mustBeItems(items)) {
    const root = Object.hasOwn(trashRoots, it?.kind) ? trashRoots[it.kind] : null;
    const dir = root && below(root, it.project, it.id);
    const known = dir && (it.kind === 'run' ? fs.existsSync(path.join(dir, 'run.json')) : dirs(path.dirname(dir)).includes(it.id));
    if (!known) { kept.push({ id: String(it?.id), why: 'not found' }); continue; }
    if (it.kind === 'run' && running(dir)) { kept.push({ id: it.id, why: 'still running' }); continue; }
    const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const to = path.join(root, '.trash', id);
    fs.mkdirSync(to, { recursive: true });
    writeJson(path.join(to, 'item.json'), { kind: it.kind, project: it.project, id: it.id, title: String(it.title || it.id).slice(0, 200), deletedAt: new Date().toISOString() });
    try { fs.renameSync(dir, path.join(to, 'data')); } catch (e) { // Windows: a file of it is open
      fs.rmSync(to, { recursive: true, force: true });
      kept.push({ id: it.id, why: `in use (${e.code})` });
      continue;
    }
    try { fs.rmdirSync(path.dirname(dir)); } catch { /* the project has more in it */ }
    moved.push(id);
  }
  return { moved, kept };
}
function trashList() {
  const out = [];
  for (const root of new Set(Object.values(trashRoots))) {
    const t = path.join(root, '.trash');
    let ids = [];
    try { ids = fs.readdirSync(t).filter((x) => TRASH_ID.test(x)); } catch { /* no trash yet */ }
    for (const id of ids) { const item = readJson(path.join(t, id, 'item.json')); if (item) out.push({ trashId: id, dir: path.join(t, id), root, ...item }); }
  }
  return out.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
}
function restore(ids) {
  mustBeItems(ids);
  const restored = [];
  const kept = [];
  for (const t of trashList().filter((x) => ids.includes(x.trashId))) {
    const dir = below(t.root, t.project, t.id);
    if (!dir || fs.existsSync(dir)) { kept.push({ id: t.id, why: 'one with the same name exists again' }); continue; }
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    try { fs.renameSync(path.join(t.dir, 'data'), dir); } catch (e) { kept.push({ id: t.id, why: `in use (${e.code})` }); continue; }
    fs.rmSync(t.dir, { recursive: true, force: true });
    restored.push(t.trashId);
  }
  return { restored, kept };
}
function emptyTrash(ids) {
  mustBeItems(ids);
  let removed = 0;
  for (const t of trashList().filter((x) => ids.includes(x.trashId))) { fs.rmSync(t.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); removed++; }
  return { removed };
}

function api(req, url) {
  const parts = url.pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent); // after "api"
  const [what, project, run, kase] = parts;
  if (what === 'storage') {
    const trash = trashList();
    const trashBytes = trash.reduce((n, t) => n + sizeOf(t.dir), 0);
    let runBytes = 0;
    for (const p of dirs(ROOT)) for (const r of dirs(path.join(ROOT, p))) if (fs.existsSync(path.join(ROOT, p, r, 'run.json'))) runBytes += sizeOf(path.join(ROOT, p, r));
    return { runsDir: ROOT, plansDir: PLANS, runBytes, trashBytes, trash: trash.map(({ dir, root, ...t }) => t) };
  }
  if (what === 'performance') return { ...report(LOG === 'off' ? [] : readLog(LOG), { days: Math.min(90, Math.max(1, Number(url.searchParams.get('days')) || 7)) }), log: LOG };
  if (what === 'diagnosis') return diagnosis(LOG === 'off' ? [] : readLog(LOG)); // shown to the user, who sends it
  if (what === 'health') return { ok: true, root: ROOT };
  if (what === 'runs') {
    // all runs of all projects, newest first
    const out = [];
    for (const p of dirs(ROOT)) for (const r of dirs(path.join(ROOT, p))) { const s = runSummary(p, r); if (s) out.push(s); }
    out.sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)));
    return { root: ROOT, runs: out.map(({ checks, records, results, ...r }) => ({ ...r, checks: results ? results.length : checks.length, open: results ? results.filter((x) => x.result === 'not checked').length : 0, created: records.filter((x) => x.created).length })) };
  }
  if (what === 'run' && project && run) {
    const dir = inRoot(project, run);
    const s = dir && runSummary(project, run);
    if (!s) return null;
    const runJson = readJson(path.join(dir, 'run.json'));
    s.dir = dir;
    s.slides = [];
    s.caseList = (runJson.cases || []).map((cid) => {
      const c = readJson(path.join(dir, cid, 'case.json'), { id: cid, title: cid, status: 'untested', steps: [] });
      const groups = groupSteps(c.steps, c.title === 'Single actions');
      const of = { case: cid, caseId: c.caseId || null, caseTitle: c.title };
      // a case that did not run still gets a slide, so nothing is hidden
      s.slides.push(...(groups.length ? groups.map((g) => ({ ...of, ...g })) : [{ ...of, title: c.title, status: effective(c), calls: [] }]));
      const failed = (c.steps || []).find((x) => x.status === 'failed');
      const cmp = runJson.compare ? Object.entries(runJson.compare).find(([k, v]) => Array.isArray(v) && k !== 'notRun' && v.includes(c.caseId || cid))?.[0] : null;
      return { id: cid, n: c.n, caseId: c.caseId || null, title: c.title, status: effective(c), autoStatus: c.status, reviewed: !!c.review, durationMs: c.durationMs, steps: (c.steps || []).length, failure: failed ? (failed.error || failed.line) : c.note || null, startedAt: c.startedAt, retries: c.retries || 0, cleanup: c.cleanup || null, compare: cmp };
    });
    return s;
  }
  if (what === 'plans') {
    // every plan: its versions and the runs of each (from the evidence store)
    const runsOf = {};
    for (const p of dirs(ROOT)) for (const r of dirs(path.join(ROOT, p))) {
      const s = runSummary(p, r);
      if (s?.plan) (runsOf[`${p}/${s.plan.id}`] ||= []).push({ id: s.id, version: s.plan.version, trial: !!s.plan.trial, startedAt: s.startedAt, totals: s.totals, compare: s.compare || null });
    }
    const out = [];
    for (const p of dirs(PLANS)) for (const id of dirs(path.join(PLANS, p))) {
      const versions = fs.readdirSync(path.join(PLANS, p, id)).map((f) => /^v(\d+)\.json$/.exec(f)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b)
        .map((v) => readJson(path.join(PLANS, p, id, `v${v}.json`))).filter(Boolean);
      if (!versions.length) continue;
      out.push({ project: p, id, title: versions[versions.length - 1].title, versions, runs: (runsOf[`${p}/${id}`] || []).sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))) });
    }
    return { root: PLANS, plans: out };
  }
  if (what === 'case' && project && run && kase) {
    const dir = inRoot(project, run, kase);
    const c = dir && readJson(path.join(dir, 'case.json'));
    if (!c) return null;
    return { ...c, effectiveStatus: effective(c), project, run };
  }
  return undefined;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 256 * 1024) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const host = (req.headers.host || '').toLowerCase();
  if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) { res.writeHead(403).end('forbidden host'); return; }
  const url = new URL(req.url, `http://${host}`);
  const send = (code, body, type = 'application/json; charset=utf-8') => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  try {
    // reviewer result: POST /api/review/<project>/<run>/<case> {status, comment}
    if (req.method === 'POST') {
      const origin = req.headers.origin || '';
      if (origin !== `http://127.0.0.1:${PORT}` && origin !== `http://localhost:${PORT}`) return send(403, { error: 'cross-origin write refused' });
      if (!/application\/json/.test(req.headers['content-type'] || '')) return send(415, { error: 'json only' });
      const [, what, project, run, kase] = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      if (what === 'trash' || what === 'restore' || what === 'empty-trash') {
        const b = JSON.parse(await readBody(req) || '{}');
        return send(200, what === 'trash' ? toTrash(b.items) : what === 'restore' ? restore(b.ids) : emptyTrash(b.ids));
      }
      if (what !== 'review') return send(404, { error: 'not found' });
      const dir = inRoot(project, run, kase);
      const file = dir && path.join(dir, 'case.json');
      if (!file || !readJson(file)) return send(404, { error: 'case not found' });
      const body = JSON.parse(await readBody(req) || '{}');
      if (body.status && !STATUSES.includes(body.status)) return send(400, { error: `status must be one of ${STATUSES.join(', ')}` });
      const comment = String(body.comment || '').slice(0, 4000);
      const c = withLock(file, () => {
        const cur = readJson(file);
        cur.reviews = [...(cur.reviews || []), { status: body.status || null, comment, at: new Date().toISOString() }];
        if (body.status) cur.review = { status: body.status, comment, at: new Date().toISOString() };
        if (body.clear) delete cur.review;
        writeJson(file, cur);
        return cur;
      });
      return send(200, { ok: true, effectiveStatus: effective(c) });
    }
    if (req.method !== 'GET') return send(405, { error: 'method not allowed' });
    if (url.pathname.startsWith('/api/')) {
      const r = api(req, url);
      return r ? send(200, r) : send(404, { error: 'not found' });
    }
    // evidence files: /files/<project>/<run>/<case>/<file>
    if (url.pathname.startsWith('/files/')) {
      const segs = url.pathname.split('/').filter(Boolean).slice(1).map(decodeURIComponent);
      const f = inRoot(...segs);
      if (!f || !/\.(jpe?g|png|json)$/i.test(f) || !fs.existsSync(f)) return send(404, { error: 'not found' });
      return send(200, fs.readFileSync(f), TYPES[path.extname(f).toLowerCase()]);
    }
    // the app
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (!SAFE.test(name)) return send(404, 'not found', 'text/plain');
    const f = path.join(PUBLIC, name);
    if (!fs.existsSync(f)) return send(404, 'not found', 'text/plain');
    return send(200, fs.readFileSync(f), TYPES[path.extname(f)] || 'application/octet-stream');
  } catch (e) {
    return send(500, { error: e.message });
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') { console.error(`port ${PORT} is in use (dashboard already running?) - open http://127.0.0.1:${PORT}`); process.exit(2); }
  throw e;
});
server.listen(PORT, '127.0.0.1', () => console.log(`evidence dashboard: http://127.0.0.1:${PORT}  (evidence root ${ROOT})`));
