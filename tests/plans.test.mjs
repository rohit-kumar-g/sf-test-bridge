#!/usr/bin/env node
// Plans (mcp-server/src/plans.js): save, validate, lock, revise, promote from
// an exploratory run, run with placeholders / saved record Ids / cleanup /
// one retry, every case listed, comparison with the previous run; and the
// evidence store's lock (parallel writers lose nothing). Offline: a fake
// browser stands in for the extension.
//   node tests/plans.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbb-plans-'));
process.env.BROWSER_BRIDGE_EVIDENCE_DIR = path.join(tmp, 'evidence');
process.env.BROWSER_BRIDGE_PLANS_DIR = path.join(tmp, 'plans');
const P = await import('../mcp-server/src/plans.js');
const E = await import('../mcp-server/src/evidence.js');

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; };
const throws = (fn, re, m) => { assert.throws(fn, re, m); n++; };
const ORG = 'https://acme--dev.sandbox.lightning.force.com';
const OPP = (k) => `006000000000${String(k).padStart(3, '0')}AAA`;

// ---- a fake browser: one tab; Save on a New form opens a new record ----
function fakeBrowser({ failToast = false, flakyClicks = 0, deleteFails = false } = {}) {
  const b = { url: `${ORG}/lightning/o/Opportunity/list`, calls: [], created: [], deleted: [], flaky: flakyClicks, seq: 0 };
  b.request = async (m, p = {}) => {
    b.calls.push({ m, p });
    switch (m) {
      case 'status': return { lastTabId: 1 };
      case 'tabs': return [{ tabId: 1, url: b.url }];
      case 'navigate': b.url = p.url.startsWith('http') ? p.url : `${ORG}${p.url}`; return { title: 'Page', url: b.url };
      case 'recordAction':
        if (p.label === 'Delete') { if (deleteFails) throw new Error('button "Delete" not found'); b.deleted.push(b.url); return { action: 'Delete', via: 'header' }; }
        return { action: p.label, via: 'header', openModal: 'New Opportunity' };
      case 'fill': {
        if (p.submit === 'Save') {
          const id = OPP(++b.seq);
          b.created.push({ id, fields: p.fields });
          b.url = `${ORG}/lightning/r/Opportunity/${id}/view`;
          return { fields: (p.fields || []).map((f) => ({ label: f.label, value: f.value, kind: 'text' })), submitted: { button: 'Save', outcome: 'saved' }, alerts: [failToast ? 'Review the errors on this page.' : 'Opportunity "x" was created.'] };
        }
        return { fields: [] };
      }
      case 'click':
        if (b.flaky > 0) { b.flaky--; throw new Error(`no element matches text "${p.text}" (not found)`); }
        return { clicked: p.text, alerts: p.text === 'Delete' ? ['Opportunity was deleted.'] : [] };
      case 'dialog': return { handled: true };
      case 'waitFor': return { waitedMs: 1 };
      case 'getText': return { text: 'Stage Prospecting' };
      default: return {};
    }
  };
  return b;
}

const CASE_OPP = {
  caseId: 'TC01', title: 'Create an Opportunity and check its stage',
  steps: [
    { action: 'navigate', url: '/lightning/o/Opportunity/new', name: 'New form' },
    { action: 'fill', name: 'Create', fields: [{ label: 'Opportunity Name', value: 'Bridge Test {{run}}' }, { label: 'Close Date', value: '{{today+30}}' }], submit: 'Save', expect: { toast: 'was created' }, expected: 'Saved; the record opens', save: 'opp' },
    { action: 'navigate', url: '{{opp.url}}', name: 'Reopen' },
    { action: 'get_text', name: 'Stage', expect: { text: 'Prospecting' }, expected: 'Stage is Prospecting' },
  ],
  cleanup: [{ action: 'navigate', url: '{{opp.url}}' }, { action: 'record_action', label: 'Delete' }, { action: 'click', text: 'Delete' }],
};
const CASE_LIST = { caseId: 'TC02', title: 'List view loads', steps: [{ action: 'navigate', url: '/lightning/o/Opportunity/list' }, { action: 'get_text', expect: { text: 'Stage' } }] };

// ---------------------------------------------------------------------------
// validation, save, lock, revise
// ---------------------------------------------------------------------------
{
  const v = P.validatePlan({ cases: [{ caseId: 'A', title: 'x', steps: [{ action: 'click', text: 'Go' }] }] });
  ok(v.errors.some((e) => /no step checks a result/.test(e)), 'a case without any expect cannot be locked');
  const v2 = P.validatePlan({ cases: [{ caseId: 'A', title: 'x', steps: [{ action: 'navigate', url: '{{acc.url}}', expect: { url: 'x' } }] }] });
  ok(v2.errors.some((e) => /\{\{acc\}\} is used before any step saves it/.test(e)), 'a placeholder needs an earlier save');
  const v3 = P.validatePlan({ cases: [{ caseId: 'A', title: 'x', steps: [{ action: 'jump', expect: { url: 'x' } }] }, { caseId: 'A', title: 'y', steps: [] }] });
  ok(v3.errors.some((e) => /unknown action "jump"/.test(e)), 'unknown action');
  ok(v3.errors.some((e) => /caseId used twice/.test(e)), 'duplicate caseId');
  ok(v3.errors.some((e) => /no steps/.test(e)), 'empty case');
  ok(P.validatePlan({ cases: [CASE_OPP] }).errors.length === 0, 'the Opportunity case is valid');
  ok(P.validatePlan({ cases: [{ ...CASE_OPP, cleanup: undefined }] }).warnings.some((w) => /no cleanup/.test(w)), 'records without cleanup: a warning');
}
{
  const s = P.savePlan({ project: 'dev', plan: 'opp', title: 'Opportunity basics', cases: [{ ...CASE_LIST, steps: [{ action: 'navigate', url: '/x' }] }] });
  ok(s.version === 1 && s.status === 'draft' && s.toFixBeforeLock.length === 1, 'save: draft v1, with the problem to fix before lock');
  throws(() => P.lockPlan({ project: 'dev', plan: 'opp' }), /cannot be locked yet[\s\S]*no step checks a result/, 'lock refuses an invalid plan');
  const s2 = P.savePlan({ project: 'dev', plan: 'opp', cases: [CASE_OPP, CASE_LIST] });
  ok(s2.cases.length === 2 && !s2.toFixBeforeLock.length, 'save upserts by caseId');
  const l = P.lockPlan({ project: 'dev', plan: 'opp' });
  ok(l.status === 'locked' && /2 case\(s\), 6 step\(s\), 3 with a checked result/.test(l.summary), `lock summary (${l.summary})`);
  throws(() => P.savePlan({ project: 'dev', plan: 'opp', cases: [CASE_LIST] }), /v1 is locked[\s\S]*action=revise/, 'a locked version is never changed');
}

// ---------------------------------------------------------------------------
// running: placeholders, save, cleanup, all cases listed, compare
// ---------------------------------------------------------------------------
const b1 = fakeBrowser();
const r1 = await P.runPlan(b1.request, { project: 'dev', plan: 'opp' });
ok(r1.ok && r1.runId === 'opp-v1-r1', `first run passes (${r1.text})`);
ok(/First run of this plan/.test(r1.text), 'first run is the baseline');
const made = b1.created[0];
ok(/^Bridge Test r1-\d{8}$/.test(made.fields[0].value), `{{run}} gives a unique name (${made.fields[0].value})`);
ok(/^\d{4}-\d{2}-\d{2}$/.test(made.fields[1].value), '{{today+30}} is a date');
ok(b1.calls.some((c) => c.m === 'navigate' && c.p.url === `${ORG}/lightning/r/Opportunity/${made.id}/view`), '{{opp.url}} opens the saved record');
ok(b1.deleted.length === 1, 'cleanup deleted the record');
ok(b1.calls.filter((c) => !['status', 'tabs'].includes(c.m)).every((c) => c.p.__plan?.plan === 'opp' && c.p.__plan.version === 1), 'every browser command carries __plan');
const runDir = path.join(tmp, 'evidence', 'dev', 'opp-v1-r1');
const run1 = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
// plan order: TC02 was saved first; a later save replaced it in place
ok(run1.plan.id === 'opp' && run1.cases.join() === 'tc02,tc01', 'run.json lists every planned case, in plan order, in a stable folder');
const tc01 = JSON.parse(fs.readFileSync(path.join(runDir, 'tc01', 'case.json'), 'utf8'));
ok(tc01.caseId === 'TC01' && tc01.status === 'passed' && tc01.saved.opp === made.id, 'case result and saved Id stored');
ok(tc01.steps.filter((s) => !s.cleanup).map((s) => s.stepNo).join() === '1,2,3,4' && tc01.steps.filter((s) => s.cleanup).length === 3, 'steps numbered as planned, cleanup kept apart');
ok(tc01.steps[1].expected === 'Saved; the record opens', 'expected text stored with the step');

// a run of only TC02: TC01 stays listed as untested
const r2 = await P.runPlan(fakeBrowser().request, { project: 'dev', plan: 'opp', cases: ['TC02'] });
ok(/Not run \(listed as untested\): TC01/.test(r2.text) && /not run: TC01/.test(r2.text), `skipped cases stay visible (${r2.text})`);

// a regression: the save now shows an error
const r3 = await P.runPlan(fakeBrowser({ failToast: true }).request, { project: 'dev', plan: 'opp' });
ok(!r3.ok && /TC01 FAILED: step 2 FAIL Create: fill/.test(r3.text), `failure reported with the step (${r3.text})`);
ok(/NEWLY FAILING \(regression\): TC01/.test(r3.text), 'compared with the previous run: regression');
// fixed again, with one flaky click in cleanup... and one in a step
const r4 = await P.runPlan(fakeBrowser().request, { project: 'dev', plan: 'opp' });
ok(/fixed: TC01/.test(r4.text), `fixed (${r4.text})`);

// ---------------------------------------------------------------------------
// retry once: only when the command could not act
// ---------------------------------------------------------------------------
P.revisePlan({ project: 'dev', plan: 'opp' });
P.savePlan({ project: 'dev', plan: 'opp', cases: [{ caseId: 'TC03', title: 'Click Refresh', steps: [{ action: 'navigate', url: '/lightning/o/Opportunity/list' }, { action: 'click', text: 'Refresh', expect: { url: 'Opportunity' } }] }] });
const r5 = await P.runPlan(fakeBrowser({ flakyClicks: 1 }).request, { project: 'dev', plan: 'opp', draft: true, cases: ['TC03'] });
ok(r5.runId === 'opp-v2-trial1' && /TRIAL/.test(r5.text), 'draft runs are trials');
ok(/TC03 PASSED \(2 steps, passed after 1 retry\)/.test(r5.text), `a step that could not act is retried once (${r5.text})`);
ok(!/Compared with/.test(r5.text), 'trials are not compared');
const r6 = await P.runPlan(fakeBrowser({ flakyClicks: 2 }).request, { project: 'dev', plan: 'opp', draft: true, cases: ['TC03'] });
ok(/TC03 FAILED/.test(r6.text) && /retried once/.test(r6.text), 'only one retry');
const b7 = fakeBrowser({ failToast: true });
await P.runPlan(b7.request, { project: 'dev', plan: 'opp', draft: true, cases: ['TC01'] });
ok(b7.calls.filter((c) => c.m === 'fill' && c.p.submit === 'Save').length === 1, 'a wrong result is never retried');
throws(() => P.lockPlan({ project: 'dev', plan: 'nope' }), /no plan "nope"/, 'unknown plan');
await assert.rejects(P.runPlan(fakeBrowser().request, { project: 'dev', plan: 'opp', version: 2 }), /v2 is a draft: lock it first/);
n++;

// cleanup failure: a warning, not a case failure
const r8 = await P.runPlan(fakeBrowser({ deleteFails: true }).request, { project: 'dev', plan: 'opp', draft: true, cases: ['TC01'] });
ok(/TC01 PASSED/.test(r8.text) && /CLEANUP FAILED/.test(r8.text), `cleanup failure is reported (${r8.text})`);

// ---------------------------------------------------------------------------
// promote from an exploratory run (two fragments of one test -> one case)
// ---------------------------------------------------------------------------
{
  const run = E.EvidenceRun.open({ project: 'dev', run: 'explore-1' });
  const a = run.startCase('Open Acme');
  a.addStep({ n: 1, action: 'navigate', status: 'passed', params: { url: `${ORG}/lightning/r/Account/001000000000123AAA/view`, tabId: 7 } });
  a.addStep({ n: 2, action: 'click', status: 'failed', params: { text: 'Edti' } });
  a.finish('failed');
  const c = run.startCase('Edit Acme');
  c.addStep({ n: 1, action: 'fill', name: 'Rating', status: 'passed', params: { fields: [{ label: 'Rating', value: 'Hot' }], submit: 'Save' }, expect: { toast: 'was saved' } });
  c.finish('passed');
  const f = P.fromRun({ project: 'dev', plan: 'acct', run: 'explore-1', cases: [a.id, c.id], into: { caseId: 'TC01', title: 'Rate Acme' } });
  const p = P.showPlan({ project: 'dev', plan: 'acct' });
  ok(p.cases[0].steps.length === 2 && p.cases[0].steps.map((s) => s.action).join() === 'navigate,fill', 'only passed steps, in order, merged into one case');
  ok(!('tabId' in p.cases[0].steps[0]), 'tab ids dropped');
  ok(f.fixedRecordIds?.includes('001000000000123AAA') && /\{\{name\}\}/.test(f.note), 'hard-coded record Ids listed');
  ok(P.lockPlan({ project: 'dev', plan: 'acct' }).status === 'locked', 'the promoted case locks (it has a checked result)');
}
ok(P.listPlans({}).length === 2, 'two plans listed');

// ---------------------------------------------------------------------------
// evidence store: parallel writers, totals when read, reviews kept
// ---------------------------------------------------------------------------
{
  const writer = fileURLToPath(new URL('./fixtures/evidence-writer.mjs', import.meta.url));
  const go = (tag) => new Promise((res, rej) => {
    const ch = spawn(process.execPath, [writer, tag, '20'], { env: process.env, stdio: 'inherit' });
    ch.on('exit', (code) => (code ? rej(new Error(`writer ${tag} exited ${code}`)) : res()));
  });
  await Promise.all([go('a'), go('b'), go('c')]);
  const dir = path.join(tmp, 'evidence', 'par', 'parallel');
  const r = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
  const folders = fs.readdirSync(dir).filter((x) => fs.statSync(path.join(dir, x)).isDirectory());
  ok(r.cases.length === 60 && new Set(r.cases).size === 60, `3 parallel writers x 20 cases: all 60 listed (got ${r.cases.length})`);
  ok(folders.length === 60 && folders.every((f) => r.cases.includes(f)), 'no folder missing from run.json');
  ok(new Set(r.cases.map((x) => x.slice(0, 3))).size === 60, 'no number used twice');
  const t = E.runTotals(dir, r.cases);
  ok(t.passed === 60, 'totals worked out from the case files');
  ok(E.listRuns(path.join(tmp, 'evidence')).find((x) => x.id === 'parallel').totals.passed === 60, 'listRuns computes totals when read');
}
{
  const run = E.EvidenceRun.open({ project: 'dev', run: 'review' });
  const c = run.startCase('x');
  const file = path.join(c.dir, 'case.json');
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  disk.review = { status: 'blocked', comment: 'env down' };
  fs.writeFileSync(file, JSON.stringify(disk));
  c.addStep({ n: 1, action: 'navigate', status: 'passed' });
  ok(JSON.parse(fs.readFileSync(file, 'utf8')).review?.status === 'blocked', 'a reviewer result written meanwhile is kept');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nplans: ${n} checks passed`);
