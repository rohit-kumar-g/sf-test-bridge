// Test evidence store: annotated screenshots + step results on disk, for the
// dashboard (dashboard/server.js). Claude only ever gets file paths back.
//
// <root>/<project>/<run>/run.json
//                       /<NN>_<case-slug>/case.json
//                       /<NN>_<case-slug>/<SS>_<status>.jpg   (and <SS>_<status>_detail.jpg on failure)
// A plan run (plans.js) has one folder per planned case, named after its caseId.
// Every update of run.json / case.json holds a lock file, so parallel windows
// and agents lose nothing; totals are worked out from the case files when read.
//
// root:    BROWSER_BRIDGE_EVIDENCE_DIR, default <repo>/evidence
// project: who/what is tested (default "default"); run: one test run (many cases)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { timed } from './notes.js';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// a git checkout: <repo>/evidence; installed from npm (the package lives in node_modules,
// which npx clears): ~/.sf-test-bridge/evidence
const INSTALLED = /[\\/]node_modules[\\/]/.test(REPO);
export const EVIDENCE_ROOT = path.resolve(process.env.BROWSER_BRIDGE_EVIDENCE_DIR || (INSTALLED ? path.join(os.homedir(), '.sf-test-bridge', 'evidence') : path.join(REPO, 'evidence')));
// steps (default): capture after every step + a detail shot on failure;
// failures: only failing steps (and steps with evidence: true); off: nothing.
export const EVIDENCE_MODE = (process.env.BROWSER_BRIDGE_EVIDENCE || 'steps').toLowerCase();

export const slug = (s, max = 60) => String(s || '').normalize('NFKD').replace(/[^\w\s-]/g, '').trim()
  .replace(/[\s_]+/g, '-').replace(/-+/g, '-').toLowerCase().slice(0, max).replace(/-$/, '') || 'x';
const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15); // 20261106_083015
const pad = (n, w = 2) => String(n).padStart(w, '0');

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Atomic write: a temp file per process, then rename (retried: on Windows the
// rename fails while another process has the file open for reading).
export function writeJson(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1));
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      if (i >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) { fs.rmSync(tmp, { force: true }); throw e; }
      pause(25);
    }
  }
}
export const readJson = (file, dflt = null) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return dflt; } };

// Run fn while holding <file>.lock, so read-modify-write of a shared file by
// several processes (parallel windows, agents, the dashboard) loses nothing.
// Locks are held for milliseconds: one older than 5 s is taken over.
export function withLock(file, fn) {
  const lock = `${file}.lock`;
  const t0 = Date.now();
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      break;
    } catch (e) {
      // EPERM: Windows, while another process is deleting the lock
      if (e.code !== 'EEXIST' && !(e.code === 'EPERM' && Date.now() - t0 < 10_000)) throw e;
      let age = 0;
      try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { pause(5); continue; }
      if (age > 5000 || Date.now() - t0 > 10_000) { fs.rmSync(lock, { force: true }); continue; }
      pause(15 + Math.random() * 20);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
}

// Effective status of a case: a reviewer's manual result wins over the automatic one.
export const caseStatus = (c) => c.review?.status || c.status;

// Totals from the case files (never trusted from run.json: a stored copy goes stale).
export function runTotals(dir, cases) {
  const totals = { passed: 0, failed: 0, blocked: 0, retest: 0, untested: 0 };
  for (const cid of cases || []) {
    const c = readJson(path.join(dir, cid, 'case.json'));
    const st = c ? caseStatus(c) : 'untested';
    totals[st] = (totals[st] || 0) + 1;
  }
  return totals;
}

// Where this session's evidence goes when a call does not say (set from the
// brief, index.js), and what was written, for the session's summary.
export const session = { project: null, run: null, title: null, description: null, runs: new Map() };

// The run to make a plan from: the named one, else the last of this session,
// whatever project it was filed under. Runs of a plan do not count.
export function sessionRun(name) {
  return [...session.runs.values()].filter((x) => !x.data.plan && !x.data.guided && (!name || x.data.id === slug(name, 80))).pop()?.data || null;
}

// The agent's result table: [{check, result, saw}] with result passed | failed | not checked.
export function cleanResults(list) {
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { return []; } }
  const text = (x, max) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  return (Array.isArray(list) ? list : []).filter((r) => r && text(r.check, 1)).slice(0, 100).map((r) => ({
    check: text(r.check, 300), saw: text(r.saw, 1500),
    result: /^\s*pass/i.test(r.result) ? 'passed' : /^\s*fail/i.test(r.result) ? 'failed' : 'not checked',
  }));
}

export class EvidenceRun {
  // Open (or continue) a run. `run` is a name or id; the same name within a
  // project continues the same folder, so several browser_steps calls (one per
  // test case) build up one test run. No name: one ad-hoc run per day.
  // extra: more run.json fields for a new run (e.g. plan: {...} for a plan run).
  static open({ root = EVIDENCE_ROOT, project, run, title, description, env, extra } = {}) {
    project ||= session.project || 'default';
    if (!run && session.run) { run = session.run; title ||= session.title; description ||= session.description; }
    const projDir = path.join(root, slug(project));
    fs.mkdirSync(projDir, { recursive: true });
    const id = run ? slug(run, 80) : `adhoc-${stamp().slice(0, 8)}`;
    const dir = path.join(projDir, id);
    const file = path.join(dir, 'run.json');
    fs.mkdirSync(dir, { recursive: true });
    const data = withLock(file, () => {
      let d = readJson(file);
      if (!d) {
        d = {
          id, project: slug(project), title: title || run || `Ad-hoc run ${stamp().slice(0, 8)}`, description: description || '',
          startedAt: new Date().toISOString(), finishedAt: null, env: env || {}, ...(extra || {}), cases: [], totals: {},
        };
        writeJson(file, d);
      }
      return d;
    });
    const opened = new EvidenceRun(dir, file, data);
    session.runs.set(dir, opened);
    return opened;
  }

  constructor(dir, file, data) { this.dir = dir; this.file = file; this.data = data; }

  // Change run.json under the lock, on its current content: fn(data) edits it.
  update(fn = () => {}) {
    return withLock(this.file, () => {
      const d = readJson(this.file, this.data);
      fn(d);
      d.totals = runTotals(this.dir, d.cases);
      writeJson(this.file, d);
      this.data = d;
      return d;
    });
  }

  save() { this.update(); }

  startCase(title, extra = {}) {
    let id; let n;
    this.update((d) => {
      n = d.cases.length + 1;
      // a folder of that number may exist without being listed (older runs)
      while (fs.existsSync(path.join(this.dir, `${pad(n, 3)}_${slug(title)}`))) n++;
      id = `${pad(n, 3)}_${slug(title)}`;
      fs.mkdirSync(path.join(this.dir, id), { recursive: true });
      d.cases.push(id);
      const c = new EvidenceCase(this, id, path.join(this.dir, id), { id, n, title, status: 'untested', startedAt: new Date().toISOString(), durationMs: null, steps: [], ...extra });
      c.save();
    });
    return this.caseById(id);
  }

  // A planned case: a stable folder named after its caseId, listed once
  // (calling it again returns the same case).
  planCase(caseId, title, extra = {}) {
    const id = slug(caseId, 60);
    this.update((d) => {
      if (d.cases.includes(id)) return;
      fs.mkdirSync(path.join(this.dir, id), { recursive: true });
      d.cases.push(id);
      if (!fs.existsSync(path.join(this.dir, id, 'case.json'))) {
        new EvidenceCase(this, id, path.join(this.dir, id), { id, n: d.cases.length, caseId, title, status: 'untested', startedAt: null, durationMs: null, steps: [], ...extra }).save();
      }
    });
    return this.caseById(id);
  }

  caseById(id) {
    const dir = path.join(this.dir, id);
    const c = readJson(path.join(dir, 'case.json'));
    return c ? new EvidenceCase(this, id, dir, c) : null;
  }

  // The case with this title in the run (created if missing): for ad-hoc
  // captures that should land in the same case across several tool calls.
  caseNamed(title) {
    this.data = readJson(this.file, this.data);
    for (const id of this.data.cases) {
      const dir = path.join(this.dir, id);
      const c = readJson(path.join(dir, 'case.json'));
      if (c && c.title === title) return new EvidenceCase(this, id, dir, c);
    }
    return this.startCase(title);
  }

  // results: the agent's own table, one row per check (cleanResults).
  finish(results) {
    this.update((d) => { d.finishedAt = new Date().toISOString(); if (results?.length) d.results = results; });
  }
}

export class EvidenceCase {
  constructor(run, id, dir, data) { this.run = run; this.id = id; this.dir = dir; this.data = data; this.t0 = Date.now(); }

  // The reviewer's result is written by the dashboard: keep the one on disk.
  save() {
    const file = path.join(this.dir, 'case.json');
    withLock(file, () => {
      const disk = readJson(file);
      if (disk?.review) this.data.review = disk.review;
      if (disk?.reviews) this.data.reviews = disk.reviews;
      writeJson(file, this.data);
    });
  }

  // Ask the extension for an annotated screenshot and store it. Returns the
  // path relative to the run folder, or null (never throws: evidence must not
  // fail a test).
  // guide: the id of a highlight, which is then the only annotation.
  async capture(request, { n, status, caption, detail = false, tabId, guide }) {
    try {
      const r = await timed('saving screenshots', request('evidenceShot', { tabId, caption, status, detail, ...(guide ? { guide } : {}) }, 30_000));
      if (!r?.image) return null;
      const ext = r.mimeType === 'image/png' ? 'png' : 'jpg';
      const name = `${pad(n)}_${slug(status || 'step', 10)}${detail ? '_detail' : ''}.${ext}`;
      fs.writeFileSync(path.join(this.dir, name), Buffer.from(r.image, 'base64'));
      return { file: name, url: r.url, title: r.title, marked: r.marked };
    } catch (e) {
      return { error: e.message };
    }
  }

  addStep(step) {
    this.data.steps.push(step);
    this.save();
  }

  finish(status, note) {
    this.data.status = status;
    if (note) this.data.note = note;
    this.data.finishedAt = new Date().toISOString();
    this.data.durationMs = Date.now() - this.t0;
    this.save();
    this.run.save();
  }
}

// Single actions (browser_click, browser_fill, ...) are recorded by the server,
// so a session that never calls browser_steps still leaves evidence: one case per
// session, a screenshot after each action, no expectations (status untested).
export const TRAIL_TOOLS = new Set(['browser_click', 'browser_fill', 'browser_record_action', 'browser_path', 'browser_select', 'browser_upload', 'browser_options']);
export class Trail {
  constructor({ session, mode = EVIDENCE_MODE, root = EVIDENCE_ROOT } = {}) { Object.assign(this, { session, mode, root, case: null, queue: Promise.resolve() }); }

  // Returns the case folder the first time something is saved, else null.
  async add(request, tool, args, ok, result) {
    if (this.mode === 'off' || !TRAIL_TOOLS.has(tool) || (tool === 'browser_path' && (args.action || 'read') === 'read')) return null;
    if (!ok && /extension is not connected|no controlled tab|has no tab yet|needs a brief|call browser_brief|nothing was done/i.test(result)) return null; // nothing was done
    const first = !this.case;
    if (first) {
      const run = EvidenceRun.open({ root: this.root, ...(session.run ? {} : { run: `single-actions-${stamp()}-${this.session || process.pid}`, title: 'Single actions (recorded automatically)' }) });
      this.case = run.startCase('Single actions', { description: 'Recorded by the server after each single action; no expected results.' });
    }
    const n = this.case.data.steps.length + 1;
    const action = tool.replace('browser_', '');
    // named after what was clicked: the reply has it when the call only had a reference
    const reply = result && typeof result === 'object' ? result : {};
    const hit = /"([^"]+)"/.exec(String(reply.clicked || ''))?.[1];
    const read = action === 'options';
    const what = read ? `Values of ${(args.labels || [args.label || /"([^"]+)"/.exec(String(reply.text || result))?.[1] || 'a dropdown']).join(', ')}`.slice(0, 160)
      : String(args.label || args.text || hit || args.ref || args.fields?.map((f) => f.label).join(', ') || args.action || '').slice(0, 80);
    const shownAfter = read ? String(result) : [reply.outcome, reply.alerts?.length && `alerts: ${reply.alerts.join(' | ')}`].filter(Boolean).join('; ');
    const line = `#${n} ${ok ? 'done' : 'FAILED'} ${action} ${what}`.trim();
    const shot = !read && (this.mode === 'steps' || !ok) ? await this.case.capture(request, { n, status: ok ? 'info' : 'fail', caption: line, tabId: args.tabId }) : null;
    this.case.addStep({
      n, name: what, action, status: ok ? 'passed' : 'failed', durationMs: 0, line, params: args,
      ...(ok && shownAfter ? { result: shownAfter.slice(0, 3000) } : {}),
      error: ok ? null : String(result).slice(0, 500), screenshot: shot?.file || null, url: shot?.url || null, marked: shot?.marked || null, captureError: shot?.error || null,
    });
    return first ? shown(this.case) : null;
  }
}

// What the user did on a guided step, for the person who reads the run.
const GUIDED_DID = {
  clicked: () => 'The user clicked it.',
  pasted: (s) => `The user pasted "${s.paste}"${s.submit ? ' and searched' : ''}.`,
  entered: () => 'The user pressed Enter in it.',
  typed: (s) => `The user typed "${s.paste}".`,
  changed: () => 'The user changed its value.',
  stopped: () => 'The user pressed Stop, so this step was not done.',
  gone: () => 'The page changed and this element went away before the user used it.',
  navigated: () => 'The user went to another page instead.',
  closed: () => 'The user closed the tab.',
  unsaved: () => 'This step was taken off the page before the user could do it.',
};
const GUIDED_DONE = /^(clicked|pasted|entered|typed|changed)$/;

// Guided steps (browser_highlight) are recorded by the server: one run per
// guidance, one step per highlight. The picture of the highlight is on disk
// before the user can click the element (index.js unlocks it then).
export class Guided {
  constructor({ mode = EVIDENCE_MODE, root = EVIDENCE_ROOT } = {}) { Object.assign(this, { mode, root, case: null, named: null, open: new Map() }); }

  get on() { return this.mode !== 'off'; }

  // A new run: the first step, another brief, step 1 again, or the last run was ended or deleted.
  start(args, url) {
    const c = this.case;
    if (c && session.runs.has(c.run.dir) && fs.existsSync(path.join(c.dir, 'case.json')) && this.named === session.title
      && !(/^\s*(step\s*)?1\s*($|\/|of)/i.test(String(args.step ?? '')) && c.data.steps.length > 1)) return;
    for (const id of [...this.open.keys()]) this.leave(id);
    this.named = session.title;
    let host = null;
    try { host = new URL(url).hostname; } catch { /* no address */ }
    const org = host && (/\.(force|salesforce)\.com$/.test(host) ? host.split('.')[0] : host.replace(/^www\./, '').replace(/\./g, '-'));
    const run = EvidenceRun.open({
      root: this.root, project: session.project || org || undefined, run: `guided-${stamp()}-${process.pid}`,
      title: session.title || args.title, description: session.description, extra: { guided: { named: !!session.title } },
    });
    this.case = run.startCase('Guided steps', { description: 'The agent pointed, the user did each step.' });
  }

  // Save the picture and the step. Throws when it is not on disk.
  async save(request, args, at) {
    this.start(args, at.url);
    const c = this.case;
    const steps = c.data.steps;
    // the same step shown again without an answer keeps its place
    const again = this.open.get(at.tabId);
    const same = again?.name === String(args.title).slice(0, 160);
    if (!same) this.leave(at.tabId);
    const n = same ? again.n : steps.length + 1;
    const shot = await c.capture(request, { n, status: 'guide', tabId: at.tabId, guide: at.locked });
    if (!shot?.file || !fs.statSync(path.join(c.dir, shot.file)).size) throw new Error(shot?.error || 'no picture came back');
    const now = new Date().toISOString();
    const step = {
      n, name: String(args.title).slice(0, 160), action: 'highlight', status: 'untested', durationMs: 0, shownAt: now,
      why: String(args.reason || '').slice(0, 400) || null, did: 'Waiting for the user.', line: `#${n} show ${at.shown || ''}`.trim(),
      ...(args.paste != null ? { paste: String(args.paste).slice(0, 500), submit: args.submit !== false } : {}),
      params: args, screenshot: shot.file, url: shot.url || at.url || null, page: shot.title || null,
    };
    if (n <= steps.length) steps[n - 1] = step; else steps.push(step);
    this.open.set(at.tabId, step);
    this.done(c);
    return shown(c, shot.file);
  }

  // What the user did with the step shown on this tab.
  answer(tabId, r) {
    const s = this.open.get(tabId);
    if (!s || !this.case || !GUIDED_DID[r?.user]) return;
    this.open.delete(tabId);
    s.answer = r.user;
    s.status = GUIDED_DONE.test(r.user) ? 'passed' : r.user === 'stopped' ? 'blocked' : 'untested';
    s.did = GUIDED_DID[r.user](s);
    s.durationMs = r.afterMs || 0;
    if (r.title && r.title !== s.page) s.after = r.title;
    this.done(this.case);
  }

  // Still open when the next one is shown or the session ends.
  leave(tabId) {
    const s = this.open.get(tabId);
    if (!s) return;
    this.open.delete(tabId);
    s.did = 'No answer from the user was seen.';
    this.done(this.case);
  }

  done(c) {
    if (!fs.existsSync(c.dir)) return; // the user deleted it
    const all = c.data.steps;
    c.finish(all.some((s) => s.status === 'blocked') ? 'blocked' : all.every((s) => s.status === 'passed') ? 'passed' : 'untested');
  }
}

// All runs (newest first) with their totals, for a short text listing.
// Folders starting with a dot are not projects (.trash: what the user deleted in the dashboard).
export function listRuns(root = EVIDENCE_ROOT, limit = 20) {
  const out = [];
  const sub = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name); } catch { return []; } };
  for (const p of sub(root)) {
    for (const r of sub(path.join(root, p))) {
      const run = readJson(path.join(root, p, r, 'run.json'));
      if (run) out.push({ project: p, id: r, title: run.title, startedAt: run.startedAt, finishedAt: run.finishedAt, results: run.results || null, totals: runTotals(path.join(root, p, r), run.cases), cases: run.cases.length, ...(run.plan ? { plan: run.plan } : {}), ...(run.guided ? { guided: true } : {}) });
    }
  }
  return out.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))).slice(0, limit);
}

// Relative path of a stored file, from the evidence root (for messages).
export const shown = (c, file = '') => path.join(EVIDENCE_ROOT, path.relative(EVIDENCE_ROOT, c.dir), file).replace(/\\/g, '/');
