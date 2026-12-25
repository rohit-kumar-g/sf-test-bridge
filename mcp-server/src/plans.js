// Test plans: fixed, replayable test cases for rechecks and regression runs.
//
// Exploratory testing decides each step on the way. A plan is the opposite:
// cases saved once (written by the agent, or promoted from the passed steps of
// an earlier exploratory run), locked as a version, then run exactly as saved,
// as often as needed, each run compared with the previous one.
//
// <PLANS_ROOT>/<project>/<plan>/v<N>.json   one file per version; a locked
//                                           version is never written again
// PLANS_ROOT: BROWSER_BRIDGE_PLANS_DIR, default <repo>/plans (a git checkout)
//             or ~/.sf-test-bridge/plans (installed from npm)
//
// A plan step is a browser_steps step, plus optional:
//   expected  what should happen, in words (shown in reports)
//   save      a name for the record the step opened or created ("opp"): after
//             the step its Id is read from the tab URL, for {{opp}} later
// Placeholders in any text of a step, resolved when the step runs:
//   {{run}} a short tag unique to the run (for record names), {{stamp}},
//   {{today}}, {{today+N}} / {{today-N}} (YYYY-MM-DD),
//   {{opp}} / {{opp.id}}, {{opp.url}} (record page), {{opp.object}}
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EvidenceRun, EVIDENCE_ROOT, readJson, writeJson, withLock, slug, runTotals, caseStatus, shown } from './evidence.js';
import { runSteps, STEP_ACTION_NAMES } from './steps.js';
import { recordFromUrl } from './trace.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INSTALLED = /[\\/]node_modules[\\/]/.test(REPO);
export const plansRoot = () => path.resolve(process.env.BROWSER_BRIDGE_PLANS_DIR || (INSTALLED ? path.join(os.homedir(), '.sf-test-bridge', 'plans') : path.join(REPO, 'plans')));
const evidenceRoot = () => path.resolve(process.env.BROWSER_BRIDGE_EVIDENCE_DIR || EVIDENCE_ROOT);

const ID = /^[\w.-]{1,60}$/;
const VAR = /^[a-zA-Z]\w{0,30}$/;
const BUILTIN = new Set(['run', 'stamp', 'today']);
const PLACEHOLDER = /\{\{\s*([a-zA-Z]\w*)(?:\.(\w+))?\s*([+-]\s*\d+)?\s*\}\}/g;
// Salesforce record Ids written into steps (15 or 18 characters, with the
// run of zeros record Ids have after their prefix): a hint, not a parser.
const recordIds = (v) => [...new Set((JSON.stringify(v).match(/\b[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?\b/g) || []).filter((x) => /\d/.test(x) && /000/.test(x)))];

const NEXT = {
  save: 'browser_plan action=save',
  lock: 'browser_plan action=lock',
  revise: 'browser_plan action=revise',
  run: 'browser_plan action=run',
};

// ---------------------------------------------------------------------------
// store
// ---------------------------------------------------------------------------
const dirOf = (project, plan) => path.join(plansRoot(), slug(project || 'default'), slug(plan, 60));
const versionsIn = (dir) => {
  try { return fs.readdirSync(dir).map((f) => /^v(\d+)\.json$/.exec(f)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b); } catch { return []; }
};
const fileOf = (dir, v) => path.join(dir, `v${v}.json`);

export function loadPlan({ project, plan, version } = {}) {
  if (!plan) throw new Error('plan is required (the plan id, e.g. "discount-rule"); browser_plan action=list shows the plans');
  const dir = dirOf(project, plan);
  const vs = versionsIn(dir);
  if (!vs.length) throw new Error(`no plan "${plan}" in project "${project || 'default'}". Create it with ${NEXT.save} (or action=from_run); action=list shows the plans`);
  const v = version ? Number(version) : vs[vs.length - 1];
  const data = readJson(fileOf(dir, v));
  if (!data) throw new Error(`plan "${plan}" has no version ${v} (versions: ${vs.join(', ')})`);
  return { dir, versions: vs, data };
}

function latestLocked(project, plan) {
  const { dir, versions } = loadPlan({ project, plan });
  for (let i = versions.length - 1; i >= 0; i--) {
    const d = readJson(fileOf(dir, versions[i]));
    if (d?.status === 'locked') return d;
  }
  return null;
}

const hashOf = (p) => crypto.createHash('sha256').update(JSON.stringify({ cases: p.cases, evidence: p.evidence || 'failures' })).digest('hex').slice(0, 16);

// ---------------------------------------------------------------------------
// validation
// ---------------------------------------------------------------------------
const hasExpect = (s) => s.expect && typeof s.expect === 'object' && Object.keys(s.expect).some((k) => k !== 'timeoutMs' && s.expect[k] !== '' && s.expect[k] != null);
// every placeholder name in a value (deep)
function placeholdersIn(v, out = []) {
  if (typeof v === 'string') for (const m of v.matchAll(PLACEHOLDER)) out.push(m[1]);
  else if (Array.isArray(v)) v.forEach((x) => placeholdersIn(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => placeholdersIn(x, out));
  return out;
}

// errors stop a lock; warnings do not. Messages say what to change.
export function validatePlan(p) {
  const errors = [];
  const warnings = [];
  if (!Array.isArray(p.cases) || !p.cases.length) errors.push(`the plan has no cases: add them with ${NEXT.save} cases=[{caseId, title, steps}]`);
  const seen = new Set();
  for (const c of p.cases || []) {
    const who = c.caseId ? `case ${c.caseId}` : 'a case';
    if (!c.caseId || !ID.test(c.caseId)) errors.push(`${who}: caseId is required (letters, digits, - _ . ; e.g. "TC01"); it stays the same in every run`);
    else if (seen.has(c.caseId)) errors.push(`${who}: caseId used twice; give each case its own id`);
    seen.add(c.caseId);
    if (!String(c.title || '').trim()) errors.push(`${who}: title is required`);
    if (!Array.isArray(c.steps) || !c.steps.length) { errors.push(`${who}: no steps`); continue; }
    const saved = new Set();
    const check = (list, part) => list.forEach((s, i) => {
      const where = `${who} ${part} ${i + 1}`;
      if (!s || typeof s !== 'object') { errors.push(`${where}: not a step object`); return; }
      if (!STEP_ACTION_NAMES.includes(s.action)) errors.push(`${where}: unknown action "${s.action}" (use ${STEP_ACTION_NAMES.join(', ')})`);
      for (const name of placeholdersIn(s)) {
        if (!BUILTIN.has(name) && !saved.has(name)) errors.push(`${where}: {{${name}}} is used before any step saves it: add save: "${name}" to the step that opens or creates that record`);
      }
      if (s.save != null) {
        if (!VAR.test(String(s.save)) || BUILTIN.has(s.save)) errors.push(`${where}: save must be a short name like "opp" (not ${[...BUILTIN].join(', ')})`);
        else saved.add(s.save);
      }
    });
    check(c.steps, 'step');
    if (c.cleanup != null) {
      if (!Array.isArray(c.cleanup)) errors.push(`${who}: cleanup must be a list of steps`);
      else check(c.cleanup, 'cleanup step');
    }
    if (!c.steps.some(hasExpect)) {
      errors.push(`${who}: no step checks a result. A regression case needs at least one expect (toast, error, fieldError, text, textGone, url, outcome, current); without it, "passed" would only mean the clicks worked`);
    }
    const created = c.steps.some((s) => s.save) || c.steps.some((s) => /^(Save|Finish|Submit)$/i.test(String(s.submit || '')) && !s.expect?.error && !s.expect?.fieldError);
    if (created && !c.cleanup?.length) warnings.push(`${who}: creates records but has no cleanup steps; each run leaves its records in the org`);
    if (recordIds(c.steps).length && !c.steps.some((s) => s.save)) warnings.push(`${who}: has fixed record Ids; if the case should use fresh data each run, save the record (save: "x") and use {{x}}`);
  }
  if (p.evidence && !['steps', 'failures', 'off'].includes(p.evidence)) errors.push('evidence must be steps, failures or off');
  return { errors, warnings };
}

// ---------------------------------------------------------------------------
// plan changes
// ---------------------------------------------------------------------------
const cleanCase = (c) => ({
  caseId: String(c.caseId || '').trim(), title: String(c.title || '').trim(),
  ...(c.purpose ? { purpose: String(c.purpose) } : {}),
  steps: (c.steps || []).map((s) => Object.fromEntries(Object.entries(s || {}).filter(([k]) => !k.startsWith('__') && k !== 'tabId'))),
  ...(c.cleanup ? { cleanup: c.cleanup.map((s) => Object.fromEntries(Object.entries(s || {}).filter(([k]) => !k.startsWith('__') && k !== 'tabId'))) } : {}),
});

// Upsert cases (by caseId) into the plan's draft; creates the plan (v1) or
// refuses when the latest version is locked. remove: caseIds to drop.
export function savePlan({ project = 'default', plan, title, description, evidence, cases = [], remove = [] } = {}) {
  if (!plan || !ID.test(plan)) throw new Error('plan is required: a short id like "discount-rule" (letters, digits, - _ .)');
  const dir = dirOf(project, plan);
  fs.mkdirSync(dir, { recursive: true });
  const vs = versionsIn(dir);
  const v = vs.length ? vs[vs.length - 1] : 1;
  const file = fileOf(dir, v);
  const isNew = !vs.length;
  return withLock(file, () => {
    let p = readJson(file);
    if (p?.status === 'locked') throw new Error(`${plan} v${v} is locked (it is the baseline of its runs). To change it: ${NEXT.revise} plan=${plan} (starts v${v + 1}), then save`);
    p ||= { id: slug(plan, 60), project: slug(project), title: title || plan, description: description || '', version: v, status: 'draft', createdAt: new Date().toISOString(), lockedAt: null, hash: null, evidence: 'failures', cases: [] };
    if (title) p.title = title;
    if (description != null) p.description = description;
    if (evidence) p.evidence = evidence;
    for (const id of remove || []) p.cases = p.cases.filter((c) => c.caseId !== id);
    for (const c of (cases || []).map(cleanCase)) {
      const i = p.cases.findIndex((x) => x.caseId === c.caseId);
      if (i >= 0) p.cases[i] = c; else p.cases.push(c);
    }
    p.updatedAt = new Date().toISOString();
    writeJson(file, p);
    const { errors, warnings } = validatePlan(p);
    const like = isNew ? similarPlans(p) : [];
    return { plan: p.id, project: p.project, version: p.version, status: p.status, ...(like.length ? { similarPlans: like, similarNote: `these plans already test much the same: prefer revising one (${NEXT.revise}) over keeping a second copy` } : {}), cases: p.cases.map((c) => `${c.caseId}: ${c.title} (${c.steps.length} steps${c.cleanup?.length ? `, ${c.cleanup.length} cleanup` : ''})`), toFixBeforeLock: errors, warnings, next: errors.length ? 'fix the cases listed in toFixBeforeLock, then lock' : `${NEXT.lock} plan=${p.id}` };
  });
}

// What a case does, without its data: page, fields, buttons and checks.
const shapeOf = (p) => new Set((p.cases || []).flatMap((c) => c.steps || []).flatMap((s) => [
  s.action === 'navigate' ? `nav ${String(s.url || '').replace(/^https?:\/\/[^/]+/, '').replace(/[?#].*$/, '').replace(/\b[a-zA-Z0-9]{15,18}\b/g, 'ID')}` : `${s.action} ${s.text || s.label || ''} ${s.submit || ''}`,
  ...(s.fields || []).map((f) => `field ${f.label}`),
  ...Object.keys(s.expect || {}).filter((k) => k !== 'timeoutMs').map((k) => `expect ${k}`),
]).map((x) => x.toLowerCase().trim()));
function similarPlans(p) {
  const a = shapeOf(p);
  return listPlans().filter((o) => o.project !== p.project || o.plan !== p.id).filter((o) => {
    const b = shapeOf(loadPlan({ project: o.project, plan: o.plan }).data);
    const both = [...a].filter((x) => b.has(x)).length;
    return a.size && both / (a.size + b.size - both) >= 0.6;
  }).slice(0, 5).map((o) => `${o.project}/${o.plan}: ${o.title} (${o.latest}, last run ${o.lastRun})`);
}

// The project of a plan named without one: its own if only one project has it.
export function projectOf(plan) {
  const has = listPlans().filter((p) => plan && p.plan === slug(plan, 60));
  return has.length === 1 ? has[0].project : null;
}

export function lockPlan({ project = 'default', plan } = {}) {
  const { dir, data } = loadPlan({ project, plan });
  if (data.status === 'locked') return { plan: data.id, version: data.version, status: 'locked', note: `v${data.version} was already locked; run it with ${NEXT.run} plan=${data.id}` };
  const file = fileOf(dir, data.version);
  return withLock(file, () => {
    const p = readJson(file);
    const { errors, warnings } = validatePlan(p);
    if (errors.length) throw new Error(`${p.id} v${p.version} cannot be locked yet:\n- ${errors.join('\n- ')}\nFix them with ${NEXT.save}, then lock again.`);
    p.status = 'locked';
    p.lockedAt = new Date().toISOString();
    p.hash = hashOf(p);
    writeJson(file, p);
    const steps = p.cases.reduce((n, c) => n + c.steps.length, 0);
    const checks = p.cases.reduce((n, c) => n + c.steps.filter(hasExpect).length, 0);
    return { plan: p.id, version: p.version, status: 'locked', summary: `${p.cases.length} case(s), ${steps} step(s), ${checks} with a checked result`, warnings, next: `${NEXT.run} plan=${p.id}` };
  });
}

// New draft from the latest locked version (runs of older versions stay as they were).
export function revisePlan({ project = 'default', plan } = {}) {
  const { dir, versions, data } = loadPlan({ project, plan });
  if (data.status !== 'locked') return { plan: data.id, version: data.version, status: 'draft', note: `v${data.version} is already a draft: change it with ${NEXT.save}` };
  const v = versions[versions.length - 1] + 1;
  const p = { ...data, version: v, status: 'draft', basedOn: data.version, createdAt: new Date().toISOString(), lockedAt: null, hash: null };
  writeJson(fileOf(dir, v), p);
  return { plan: p.id, version: v, status: 'draft', basedOn: data.version, next: `change cases with ${NEXT.save}, then ${NEXT.lock}` };
}

// Promote evidence cases of an earlier (exploratory) run into ONE plan case:
// their passed steps, in order. Failed attempts are left out. Made to replay:
// it starts by opening the page the run started on, a record the run created
// gets {{run}} in its name, and its Id becomes a saved {{record}}. Other record
// Ids written into the steps are listed.
const deepReplace = (v, from, to) => (typeof v === 'string' ? v.split(from).join(to) : Array.isArray(v) ? v.map((x) => deepReplace(x, from, to))
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepReplace(x, from, to)])) : v);
function makeReplayable(steps, source, startUrl) {
  const changed = [];
  let out = steps;
  let n = 0;
  source.forEach((s, i) => {
    const name = /"([^"]{2,200})" was created/.exec((s.alerts || []).join(' '))?.[1];
    if (!name) return;
    if (JSON.stringify(out).includes(JSON.stringify(name).slice(1, -1)) && !name.includes('{{')) {
      out = deepReplace(out, name, `${name} {{run}}`);
      changed.push(`"${name}" is now "${name} {{run}}" (a new name each run)`);
    }
    const id = s.saved?.id;
    const later = id && out.slice(i + 1).some((x) => JSON.stringify(x).includes(id.slice(0, 15)));
    if (later && !out[i].save) {
      const v = n++ ? `record${n}` : 'record';
      out = out.map((x, j) => (j > i ? deepReplace(deepReplace(x, id, `{{${v}}}`), id.slice(0, 15), `{{${v}}}`) : j === i ? { ...x, save: v } : x));
      changed.push(`the Id of the new ${s.saved.object} is now {{${v}}}`);
    }
  });
  if (out[0].action !== 'navigate' && startUrl) {
    out = [{ action: 'navigate', name: 'Open the start page', url: startUrl }, ...out];
    changed.push(`starts by opening ${startUrl}`);
  }
  return { steps: out, changed };
}
// Several evidence cases that each check something become one plan case each,
// unless `into` names the one case to make. lock: true locks the result.
export function fromRun({ project = 'default', plan, run, cases, into = {}, planProject, title: planTitle, lock = false } = {}) {
  if (!run) throw new Error('run is required: the evidence run to take cases from (browser_evidence action=runs lists them)');
  const runDir = path.join(evidenceRoot(), slug(project), slug(run, 80));
  const r = readJson(path.join(runDir, 'run.json'));
  if (!r) throw new Error(`no evidence run "${run}" in project "${project}" (browser_evidence action=runs lists them)`);
  // no plan id: named after the title, else the run (without its time)
  plan ||= slug(planTitle || into.title || r.title || String(run).replace(/-\d{8}-\d{6}$/, ''), 40);
  const old = versionsIn(dirOf(planProject || project, plan));
  if (old.length && readJson(fileOf(dirOf(planProject || project, plan), old[old.length - 1]))?.status === 'locked') {
    throw new Error(`plan "${plan}" exists and is locked; nothing was saved. Same test: keep it, it can be repeated with ${NEXT.run} plan=${plan}. Changed test: ${NEXT.revise} plan=${plan}, then this call again. Another test: use another plan id.`);
  }
  const ids = cases?.length ? cases : r.cases;
  const planArgs = { project: planProject || project, plan, title: planTitle };
  const finish = (saved, extra) => {
    if (!lock) return { ...saved, ...extra };
    if (saved.toFixBeforeLock.length) return { ...saved, ...extra, notLocked: 'fix the cases listed in toFixBeforeLock first' };
    return { ...saved, ...extra, ...lockPlan({ project: planArgs.project, plan }) };
  };
  const checked = ids.filter((id) => readJson(path.join(runDir, id, 'case.json'))?.steps?.some((s) => s.status === 'passed' && hasExpect(s)));
  if (!into.caseId && checked.length > 1) {
    const parts = checked.map((id, i) => fromRun({ project, plan, run, cases: [id], planProject, title: planTitle, into: { caseId: `TC${String(i + 1).padStart(2, '0')}` } }));
    const last = parts[parts.length - 1];
    const of = (k) => parts.flatMap((p, i) => (p[k] ? [].concat(p[k]).map((x) => `TC${String(i + 1).padStart(2, '0')}: ${typeof x === 'string' ? x : JSON.stringify(x)}`) : []));
    return finish(last, { ...(parts[0].similarPlans ? { similarPlans: parts[0].similarPlans, similarNote: parts[0].similarNote } : {}), promoted: { into: checked.map((id, i) => `TC${String(i + 1).padStart(2, '0')} from ${id}`) }, madeReplayable: of('madeReplayable') });
  }
  let steps = [];
  const source = [];
  let startUrl = null;
  const took = [];
  for (const id of ids) {
    const c = readJson(path.join(runDir, id, 'case.json'));
    if (!c) throw new Error(`run ${run} has no case "${id}"; its cases: ${r.cases.join(', ')}`);
    let n = 0;
    if (!steps.length) startUrl = c.startUrl || null;
    for (const s of c.steps || []) {
      if (s.status !== 'passed' || !STEP_ACTION_NAMES.includes(s.action) || s.cleanup) continue;
      const params = Object.fromEntries(Object.entries(s.params || {}).filter(([k]) => k !== 'tabId' && !k.startsWith('__')));
      steps.push({ action: s.action, ...(s.name ? { name: s.name } : {}), ...(s.stepTitle ? { stepTitle: s.stepTitle } : {}), ...params, ...(s.expect ? { expect: s.expect } : {}), ...(s.expected ? { expected: s.expected } : {}) });
      source.push(s);
      n++;
    }
    took.push(`${id}: ${n} passed step(s) of ${(c.steps || []).length}`);
  }
  if (!steps.length) throw new Error(`no passed steps in ${ids.join(', ')}: nothing to promote`);
  const made = makeReplayable(steps, source, startUrl);
  steps = made.steps;
  const caseId = into.caseId || `TC${String(Date.now()).slice(-4)}`;
  const title = into.title || (ids.length === 1 ? readJson(path.join(runDir, ids[0], 'case.json'))?.title : null) || `From ${run}`;
  const saved = savePlan({ ...planArgs, cases: [{ caseId, title, purpose: into.purpose, steps, cleanup: into.cleanup }] });
  const fixed = recordIds(steps);
  return finish(saved, {
    promoted: { into: caseId, from: took }, ...(made.changed.length ? { madeReplayable: made.changed } : {}),
    ...(steps[0].action !== 'navigate' ? { noStartPage: 'the first step does not open a page: add a navigate step first, or the plan depends on the tab that happens to be open' } : {}),
    ...(fixed.length ? { fixedRecordIds: fixed, note: `These record Ids are written into the steps. For fresh data each run: add save: "name" to the step that creates the record and use {{name}} / {{name.url}} instead (${NEXT.save}). Keep an Id only for a record every run should use.` } : {}),
  });
}

// ---------------------------------------------------------------------------
// listing
// ---------------------------------------------------------------------------
const dirs = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name); } catch { return []; } };

// Runs of a plan (newest last), from the evidence store.
export function planRuns(project, plan, { includeTrials = false } = {}) {
  const pdir = path.join(evidenceRoot(), slug(project || 'default'));
  const out = [];
  for (const id of dirs(pdir)) {
    const r = readJson(path.join(pdir, id, 'run.json'));
    if (!r?.plan || r.plan.id !== slug(plan, 60)) continue;
    if (r.plan.trial && !includeTrials) continue;
    out.push({ id, dir: path.join(pdir, id), run: r, totals: runTotals(path.join(pdir, id), r.cases) });
  }
  return out.sort((a, b) => String(a.run.startedAt).localeCompare(String(b.run.startedAt)));
}

export function listPlans({ project } = {}) {
  const out = [];
  for (const p of project ? [slug(project)] : dirs(plansRoot())) {
    for (const id of dirs(path.join(plansRoot(), p))) {
      const vs = versionsIn(path.join(plansRoot(), p, id));
      if (!vs.length) continue;
      const last = readJson(fileOf(path.join(plansRoot(), p, id), vs[vs.length - 1]));
      const runs = planRuns(p, id);
      const lr = runs[runs.length - 1];
      out.push({
        project: p, plan: id, title: last?.title, latest: `v${vs[vs.length - 1]} ${last?.status}`, versions: vs.length, cases: last?.cases?.length || 0,
        lastRun: lr ? `${lr.id}: ${Object.entries(lr.totals).filter(([, v]) => v).map(([k, v]) => `${v} ${k}`).join(', ')}` : 'never run',
      });
    }
  }
  return out;
}

export function showPlan({ project = 'default', plan, version } = {}) {
  const { versions, data } = loadPlan({ project, plan, version });
  return { ...data, versions: versions.map((v) => `v${v}`), check: validatePlan(data) };
}

// ---------------------------------------------------------------------------
// placeholders
// ---------------------------------------------------------------------------
const day = (offset = 0) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

export function resolve(value, ctx) {
  if (typeof value === 'string') {
    return value.replace(PLACEHOLDER, (all, name, prop, off) => {
      if (name === 'run') return ctx.run;
      if (name === 'stamp') return ctx.stamp;
      if (name === 'today') return day(off ? Number(String(off).replace(/\s/g, '')) : 0);
      const v = ctx.vars[name];
      if (!v) throw new Error(`{{${name}}} has no value: the step with save: "${name}" did not run or did not open a record`);
      const k = prop || 'id';
      if (!(k in v)) throw new Error(`{{${name}.${k}}}: use {{${name}}}, {{${name}.url}} or {{${name}.object}}`);
      return v[k];
    });
  }
  if (Array.isArray(value)) return value.map((x) => resolve(x, ctx));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, x]) => [k, resolve(x, ctx)]));
  return value;
}

// ---------------------------------------------------------------------------
// running a plan
// ---------------------------------------------------------------------------
// The tab the steps act on: the given one, else the session's current tab.
async function currentUrl(request, tabId) {
  const st = tabId == null ? await request('status', { __waitMs: 0 }, 10_000).catch(() => null) : null;
  const id = tabId ?? st?.lastTabId;
  const tabs = await request('tabs', {}, 10_000).catch(() => []);
  return (tabs || []).find((t) => t.tabId === id)?.url || null;
}

// Wait until the tab shows a record other than `before` (Lightning opens the
// new record after Save, a moment after the toast).
async function savedRecord(request, tabId, before, waitMs = 10_000) {
  const t0 = Date.now();
  for (;;) {
    const url = await currentUrl(request, tabId);
    const rec = recordFromUrl(url);
    if (rec && rec.recordId !== before) return { id: rec.recordId, object: rec.object, url: `${new URL(url).origin}/lightning/r/${rec.object}/${rec.recordId}/view` };
    if (Date.now() - t0 >= waitMs) return null;
    await new Promise((r) => setTimeout(r, 500));
  }
}

// A new evidence run folder for this plan run: <plan>-v<N>-r<K> (or -trial<K>).
function newRunId(project, p, trial) {
  const pdir = path.join(evidenceRoot(), slug(project));
  fs.mkdirSync(pdir, { recursive: true });
  const base = `${p.id}-v${p.version}-${trial ? 'trial' : 'r'}`;
  for (let k = 1; ; k++) {
    try { fs.mkdirSync(path.join(pdir, `${base}${k}`)); return { id: `${base}${k}`, k }; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
}

// request(method, params, timeoutMs) -> result. log(action, params, ok, res).
// Runs every planned case (or `cases`) of the latest locked version (or the
// draft with draft: true = a trial run, never compared). Every planned case is
// listed in the evidence run from the start; cases not run stay untested.
export async function runPlan(request, { project = 'default', plan, version, cases, draft = false, tabId, evidence } = {}, log = () => {}) {
  let p;
  if (draft) {
    p = loadPlan({ project, plan }).data;
    const { errors } = validatePlan(p);
    if (errors.length) throw new Error(`${p.id} v${p.version} has problems to fix first:\n- ${errors.join('\n- ')}`);
  } else if (version) {
    p = loadPlan({ project, plan, version }).data;
    if (p.status !== 'locked') throw new Error(`${p.id} v${p.version} is a draft: lock it first (${NEXT.lock} plan=${p.id}), or try it with draft: true (a trial run, not compared)`);
  } else {
    p = latestLocked(project, plan);
    if (!p) throw new Error(`${plan} has no locked version yet: ${NEXT.lock} plan=${plan} (or run it as a trial with draft: true)`);
  }
  const want = cases?.length ? new Set(cases) : null;
  if (want) for (const id of want) if (!p.cases.some((c) => c.caseId === id)) throw new Error(`${p.id} v${p.version} has no case ${id}; its cases: ${p.cases.map((c) => c.caseId).join(', ')}`);
  const { id: runId, k } = newRunId(project, p, draft);
  const started = new Date();
  const ctxBase = { run: `r${k}${draft ? 't' : ''}-${started.toISOString().slice(5, 10).replace('-', '')}${String(started.getUTCHours()).padStart(2, '0')}${String(started.getUTCMinutes()).padStart(2, '0')}`, stamp: started.toISOString().replace(/[-:]/g, '').slice(0, 15) };
  const run = EvidenceRun.open({
    project, run: runId, title: `${p.title} v${p.version} ${draft ? `trial ${k}` : `run ${k}`}`, description: p.description,
    extra: { plan: { id: p.id, version: p.version, hash: p.hash, trial: !!draft, run: k, tag: ctxBase.run } },
  });
  for (const c of p.cases) run.planCase(c.caseId, c.title, { purpose: c.purpose || '', planned: { steps: c.steps.length, cleanup: c.cleanup?.length || 0 } });
  const mode = evidence || p.evidence || 'failures';
  const lines = [`${p.title} (${p.id} v${p.version}${draft ? ', TRIAL of the draft: not compared' : ''}), run ${runId}, data tag ${ctxBase.run}`];
  const results = {};
  for (const c of p.cases) {
    if (want && !want.has(c.caseId)) continue;
    const ev = run.caseById(slug(c.caseId, 60));
    ev.data.startedAt = new Date().toISOString();
    ev.t0 = Date.now();
    const ctx = { ...ctxBase, vars: {} };
    let stepNo = 0;
    let before = null;
    const req = (m, params, t) => request(m, { ...params, __plan: { plan: p.id, version: p.version, caseId: c.caseId, stepNo } }, t);
    const hooks = (list, cleanup) => ({
      prepare: async (s, i) => {
        stepNo = cleanup ? `C${i + 1}` : i + 1;
        const out = resolve(list[i], ctx);
        before = list[i].save ? recordFromUrl(await currentUrl(request, tabId))?.recordId || null : null;
        return out;
      },
      after: async (s) => {
        if (!s.save) return null;
        const rec = await savedRecord(request, tabId, before);
        if (!rec) return `save "${s.save}": no new record page opened after the step (the tab URL shows no record Id)`;
        ctx.vars[s.save] = rec;
        return null;
      },
      stepInfo: (i) => ({ stepNo: cleanup ? `C${i + 1}` : i + 1, ...(list[i].expected ? { expected: list[i].expected } : {}), ...(cleanup ? { cleanup: true } : {}) }),
    });
    const common = { tabId, evidenceCase: ev, evidenceMode: mode, finishCase: false, retryActionErrors: true };
    const r = await runSteps(req, { steps: c.steps, ...common, ...hooks(c.steps, false) }, log);
    let cleanupNote = '';
    if (c.cleanup?.length) {
      const cl = await runSteps(req, { steps: c.cleanup, ...common, continueOnFail: true, ...hooks(c.cleanup, true) }, log);
      if (!cl.ok) cleanupNote = ` | CLEANUP FAILED at cleanup step ${cl.failedAt}: records may be left in the org`;
      ev.data.cleanup = cl.ok ? 'done' : 'failed';
    }
    const status = r.ok ? 'passed' : 'failed';
    const failLine = r.ok ? '' : (r.text.split('\n').find((l) => /^#\d+ FAIL /.test(l)) || '');
    ev.data.retries = r.retries;
    ev.data.saved = Object.fromEntries(Object.entries(ctx.vars).map(([k2, v]) => [k2, v.id]));
    ev.finish(status, failLine || undefined);
    results[c.caseId] = { status, retried: r.retries > 0 };
    lines.push(`${c.caseId} ${status.toUpperCase()}${r.ok ? ` (${c.steps.length} steps${r.retries ? `, passed after ${r.retries} retry` : ''})` : `: ${failLine.replace(/^#/, 'step ')}`}${cleanupNote}`);
  }
  run.finish();
  const skipped = p.cases.filter((c) => want && !want.has(c.caseId)).map((c) => c.caseId);
  if (skipped.length) lines.push(`Not run (listed as untested): ${skipped.join(', ')}`);
  const t = runTotals(run.dir, run.data.cases);
  lines.push(`Totals: ${Object.entries(t).filter(([, v]) => v).map(([k2, v]) => `${v} ${k2}`).join(', ')}`);
  if (!draft) {
    const cmp = compareRuns({ project, plan: p.id });
    if (cmp.previous) {
      run.update((d) => { d.compare = cmp; });
      lines.push(cmp.text);
    } else lines.push('First run of this plan: it is the baseline for the next runs.');
  }
  lines.push(`Evidence: ${shown(run)} (dashboard: browser_evidence action=dashboard)`);
  return { ok: Object.values(results).every((x) => x.status === 'passed'), runId, results, text: lines.join('\n') };
}

// Compare two runs of a plan, case by case (default: the last two non-trial runs).
export function compareRuns({ project = 'default', plan, run, against } = {}) {
  const runs = planRuns(project, plan);
  if (!runs.length) return { text: `no runs of ${plan} yet`, previous: null };
  const cur = run ? runs.find((r) => r.id === run) : runs[runs.length - 1];
  if (!cur) throw new Error(`no run ${run} of ${plan}; runs: ${runs.map((r) => r.id).join(', ')}`);
  const prev = against ? runs.find((r) => r.id === against) : runs[runs.indexOf(cur) - 1];
  if (!prev) return { text: `${cur.id} is the first run of ${plan}: nothing to compare with`, current: cur.id, previous: null };
  const st = (r) => Object.fromEntries((r.run.cases || []).map((id) => {
    const c = readJson(path.join(r.dir, id, 'case.json'));
    return [c?.caseId || id, { status: c ? caseStatus(c) : 'untested', retried: (c?.retries || 0) > 0, run: r.id }];
  }));
  const ran = (x) => x && x.status !== 'untested' && x.status !== 'retest';
  // each case against the last earlier run that ran it (a run of a few cases
  // does not hide a regression in the others)
  const earlier = against ? [prev] : runs.slice(0, runs.indexOf(cur)).reverse();
  const a = {};
  for (const r of earlier) {
    for (const [id, x] of Object.entries(st(r))) {
      if (!a[id]) a[id] = x;
      else if (!ran(a[id]) && ran(x)) a[id] = x;
    }
  }
  const b = st(cur);
  const out = { regression: [], fixed: [], stillFailing: [], flaky: [], newCase: [], notRun: [], removed: [] };
  const bad = (s) => s === 'failed' || s === 'blocked';
  for (const [id, now] of Object.entries(b)) {
    const was = a[id];
    if (now.status === 'untested' || now.status === 'retest') { out.notRun.push(id); continue; }
    if (!was) out.newCase.push(id);
    else if (was.status === 'passed' && bad(now.status)) out.regression.push(id);
    else if (bad(was.status) && now.status === 'passed') out.fixed.push(id);
    else if (bad(was.status) && bad(now.status)) out.stillFailing.push(id);
    if (now.status === 'passed' && now.retried) out.flaky.push(id);
  }
  for (const id of Object.keys(a)) if (!b[id]) out.removed.push(id);
  const label = { regression: 'NEWLY FAILING (regression)', fixed: 'fixed', stillFailing: 'still failing', flaky: 'flaky (passed only on retry)', newCase: 'new case', notRun: 'not run', removed: 'not in this version' };
  const parts = Object.entries(out).filter(([, v]) => v.length).map(([k, v]) => `  ${label[k]}: ${v.join(', ')}`);
  const versions = prev.run.plan.version !== cur.run.plan.version ? ` (plan v${prev.run.plan.version} -> v${cur.run.plan.version})` : '';
  const text = `Compared with ${prev.id}${versions}:\n${parts.length ? parts.join('\n') : '  no changes: every case has the same result'}`;
  return { current: cur.id, previous: prev.id, ...out, text };
}
