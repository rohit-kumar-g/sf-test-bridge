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
      if (e.code !== 'EEXIST') throw e;
      let age = 0;
      try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; }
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

export class EvidenceRun {
  // Open (or continue) a run. `run` is a name or id; the same name within a
  // project continues the same folder, so several browser_steps calls (one per
  // test case) build up one test run. No name: one ad-hoc run per day.
  // extra: more run.json fields for a new run (e.g. plan: {...} for a plan run).
  static open({ root = EVIDENCE_ROOT, project = 'default', run, title, description, env, extra } = {}) {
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
    return new EvidenceRun(dir, file, data);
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

  finish() {
    this.update((d) => { d.finishedAt = new Date().toISOString(); });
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
  async capture(request, { n, status, caption, detail = false, tabId }) {
    try {
      const r = await request('evidenceShot', { tabId, caption, status, detail }, 30_000);
      if (!r?.image) return null;
      const ext = r.mimeType === 'image/png' ? 'png' : 'jpg';
      const name = `${pad(n)}_${slug(status || 'step', 10)}${detail ? '_detail' : ''}.${ext}`;
      fs.writeFileSync(path.join(this.dir, name), Buffer.from(r.image, 'base64'));
      return { file: name, url: r.url, marked: r.marked };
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

// All runs (newest first) with their totals, for a short text listing.
export function listRuns(root = EVIDENCE_ROOT, limit = 20) {
  const out = [];
  const sub = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; } };
  for (const p of sub(root)) {
    for (const r of sub(path.join(root, p))) {
      const run = readJson(path.join(root, p, r, 'run.json'));
      if (run) out.push({ project: p, id: r, title: run.title, startedAt: run.startedAt, finishedAt: run.finishedAt, totals: runTotals(path.join(root, p, r), run.cases), cases: run.cases.length, ...(run.plan ? { plan: run.plan } : {}) });
    }
  }
  return out.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))).slice(0, limit);
}

// Relative path of a stored file, from the evidence root (for messages).
export const shown = (c, file = '') => path.join(EVIDENCE_ROOT, path.relative(EVIDENCE_ROOT, c.dir), file).replace(/\\/g, '/');
