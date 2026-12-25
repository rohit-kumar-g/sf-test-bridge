#!/usr/bin/env node
// A run promoted to a plan can be replayed: start page, new names, saved Ids;
// a similar plan is pointed out; session naming; a first step opens the tab;
// a missed toast says that the server confirmed the save.
//   node tests/replayable.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sfb-replay-'));
process.env.BROWSER_BRIDGE_EVIDENCE_DIR = path.join(tmp, 'evidence');
process.env.BROWSER_BRIDGE_PLANS_DIR = path.join(tmp, 'plans');
const { runSteps } = await import('../mcp-server/src/steps.js');
const { session, sessionRun } = await import('../mcp-server/src/evidence.js');
const { fromRun, showPlan, projectOf, savePlan } = await import('../mcp-server/src/plans.js');
let failed = 0;
const check = (ok, what) => { if (!ok) failed++; console.log(`${ok ? 'ok ' : 'FAIL'} ${what}`); };

const ID = '001jV00000NqJHSQA3';
const NEW = 'https://acme.lightning.force.com/lightning/o/Account/new';
const calls = [];
const page = async (m, p) => {
  calls.push([m, p]);
  if (m === 'tabs') return [{ tabId: 1, url: NEW }];
  if (m === 'evidenceShot') return { image: 'AAAA', mimeType: 'image/jpeg' };
  if (m === 'fill') return { fields: [{ label: 'Account Name', value: 'Bridge One', kind: 'text' }], submitted: { button: 'Save', outcome: 'modal closed after 1s' }, saved: { object: 'Account', id: ID }, alerts: ['Success notification. Account "Bridge One" was created.'], url: 'x' };
  if (m === 'navigate' || m === 'open') return { title: 't', url: p.url };
  if (m === 'getText') return { text: 'Bridge One' };
  return {};
};
Object.assign(session, { project: 'acme', run: 'account-create-1', title: 'Account create' });
const fill = { action: 'fill', fields: [{ label: 'Account Name', value: 'Bridge One' }], submit: 'Save', expect: { toast: 'was created' } };
let r = await runSteps(page, { steps: [fill, { action: 'navigate', url: `https://acme.lightning.force.com/lightning/r/Account/${ID}/view` }, { action: 'get_text', expect: { text: 'Bridge One' } }] });
check(r.ok && r.evidenceDir.includes(path.join('acme', 'account-create-1')), 'evidence goes to the run named after the brief');

let out = fromRun({ project: 'acme', plan: 'accounts', run: session.run, into: { caseId: 'TC01', title: 'Create' } });
let steps = showPlan({ project: 'acme', plan: 'accounts' }).cases[0].steps;
check(steps[0].action === 'navigate' && steps[0].url === NEW, 'the plan starts by opening the page the run started on');
check(steps[1].fields[0].value === 'Bridge One {{run}}' && steps[3].expect.text === 'Bridge One {{run}}', 'the created name is new in each run, in the checks too');
check(steps[1].save === 'record' && steps[2].url.endsWith('/Account/{{record}}/view'), 'the new record is saved and used by later steps');
check(!out.toFixBeforeLock.length && out.madeReplayable.length === 3, 'it can be locked as it is, and says what was changed');

out = savePlan({ project: 'other', plan: 'account-new', cases: [{ caseId: 'A', title: 'x', steps: [{ action: 'navigate', url: NEW }, fill, { action: 'navigate', url: `https://acme.lightning.force.com/lightning/r/Account/${ID}/view` }, { action: 'get_text', expect: { text: 'x' } }] }] });
check(out.similarPlans?.[0].startsWith('acme/accounts'), 'saving a second plan for the same test names the first');
out = savePlan({ project: 'other', plan: 'cases', cases: [{ caseId: 'A', title: 'x', steps: [{ action: 'record_action', label: 'Close Case', expect: { error: 'x' } }] }] });
check(!out.similarPlans, 'a different test is not called similar');
check(projectOf('accounts') === 'acme' && projectOf('nope') === null, 'a plan is found without its project');

Object.assign(session, { run: 'two-cases' });
await runSteps(page, { steps: [{ ...fill, expect: { text: 'x' } }], evidence: { case: 'one' } });
await runSteps(async (m, p) => (m === 'waitFor' ? {} : page(m, p)), { steps: [fill], evidence: { case: 'two' } });
out = fromRun({ project: 'acme', plan: 'both', title: 'Both cases', run: session.run, lock: true });
const both = showPlan({ project: 'acme', plan: 'both' });
check(out.status === 'locked' && both.status === 'locked' && both.title === 'Both cases' && both.cases.map((c) => `${c.caseId} ${c.title}`).join() === 'TC01 one,TC02 two', 'one call turns every checked case into its own plan case and locks');
check(both.cases.every((c) => c.steps[0].action === 'navigate'), 'each of them opens its own start page');

const again = (a) => { try { return fromRun({ project: 'acme', run: 'two-cases', lock: true, ...a }); } catch (e) { return { error: e.message }; } };
check(/exists and is locked; nothing was saved.*action=run plan=both/.test(again({ plan: 'both' }).error), 'onto a locked plan: says how to repeat, change or keep it');
check(again({ title: 'Named by title' }).plan === 'named-by-title', 'no plan id: named after the title');
await runSteps(page, { steps: [fill], evidence: { project: 'my-own', run: 'elsewhere', case: 'x' } });
check(sessionRun()?.project === 'my-own' && sessionRun('two-cases')?.project === 'acme' && sessionRun('nope') === null, "this session's run is found under any project");

calls.length = 0;
const noTab = async (m, p) => { if (m === 'navigate') throw new Error('No controlled tab in this session. Call browser_open first.'); return page(m, p); };
r = await runSteps(noTab, { steps: [{ action: 'navigate', url: NEW }, fill], evidence: false });
const open = calls.find(([m]) => m === 'open');
check(r.ok && open?.[1].url === NEW && open[1].__next?.label === 'Account Name', 'the first navigate opens the tab and says what the next step needs');
r = await runSteps(page, { steps: [{ ...fill, __next: { wait: true }, expect: { toast: 'was updated' } }], evidence: false });
check(!r.ok && /the server confirms the save: Account 001/.test(r.text), 'a toast that was not seen: the server\'s answer is reported');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
