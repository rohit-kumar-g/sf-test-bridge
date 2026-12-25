#!/usr/bin/env node
// The dashboard groups tool calls into test steps (no browser needed).
//   node tests/dashboard.test.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbb-dash-'));
const write = (f, o) => { fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true }); fs.writeFileSync(path.join(tmp, f), JSON.stringify(o)); };
const call = (action, extra = {}) => ({ action, status: 'passed', durationMs: 100, params: {}, ...extra });
const ID = '001jV00000NqJHSQA3';
write('p/r1/run.json', { id: 'r1', title: 'r1', cases: ['c1', 'c2'] });
write('p/r1/c1/case.json', { title: 'Create', status: 'failed', steps: [
  call('navigate'), call('click'), call('fill', { screenshot: '03_pass.jpg', params: { submit: 'Save' }, name: 'Save the record', saved: { object: 'Account', id: ID }, alerts: ['Account "Bridge One" was created.'], url: 'https://acme.lightning.force.com/lightning/r/x' }),
  call('click', { stepTitle: 'Move the stage' }), call('wait_for', { expect: { timeoutMs: 5 } }), call('path', { status: 'failed', screenshot: '06_fail.jpg', detail: '06_fail_detail.jpg', expect: { toast: 'x' }, error: `expected toast "x"; alerts: none (the toast was not seen, but the server confirms the save: Account ${ID})` }),
  call('click', { cleanup: true }),
] });
write('p/r1/c2/case.json', { title: 'Not run', status: 'untested', steps: [] });

const PORT = 17397;
const server = spawn(process.execPath, [fileURLToPath(new URL('../dashboard/server.js', import.meta.url))], { env: { ...process.env, BROWSER_BRIDGE_EVIDENCE_DIR: tmp, BROWSER_BRIDGE_PLANS_DIR: path.join(tmp, 'plans'), BROWSER_BRIDGE_DASHBOARD_PORT: String(PORT) } });
await new Promise((ok) => server.stdout.once('data', ok));
let failed = 0;
const check = (ok, what) => { if (!ok) failed++; console.log(`${ok ? 'ok ' : 'FAIL'} ${what}`); };
try {
  const run = await (await fetch(`http://127.0.0.1:${PORT}/api/run/p/r1`)).json();
  const { slides } = run;
  check(run.result === 'failed' && run.checks.length === 1 && /message "x" appears/.test(run.checks[0].what), 'the run says in words what was checked');
  check(run.records.length === 1 && run.records[0].created && run.records[0].name === 'Bridge One' && run.records[0].url === `https://acme.lightning.force.com/lightning/r/Account/${ID}/view`, 'records created are listed with a link');
  const { runs } = await (await fetch(`http://127.0.0.1:${PORT}/api/runs`)).json();
  check(runs[0].title === 'Create (+1 more)' && runs[0].created === 1, 'a run named by its id is titled by its cases');
  check(runs[0].shot === 'c1/06_fail_detail.jpg', 'the picture of a failed run is its failure');
  check(slides.length === 4, `calls are grouped into steps (${slides.length})`);
  check(slides[0].calls.length === 3 && slides[0].title === 'Save the record', 'a step ends at submit');
  check(slides[1].calls.length === 3 && slides[1].title === 'Move the stage' && slides[1].status === 'failed', 'stepTitle names a step; a wait without a check does not end it');
  check(slides[1].expected === 'the message "x" appears' && slides[1].got === 'No message appeared. Salesforce did save the Account.', `a failed step says what was expected and what came instead (${slides[1].got})`);
  check(slides[1].checked && !slides[0].checked, 'a step without an expected result is not shown as checked');
  check(slides[2].cleanup && slides[2].calls.length === 1, 'cleanup is its own step');
  check(slides[3].case === 'c2' && !slides[3].calls.length && slides[3].status === 'untested', 'a case that did not run still shows');

  // the agent's result table decides the status; its own wrong step does not
  write('q/r2/run.json', { id: 'r2', title: 'Forms', cases: ['c1'], finishedAt: '2026-01-01T00:00:00Z', results: [{ check: 'A', result: 'passed', saw: 'ok' }, { check: 'B', result: 'not checked', saw: 'no access' }] });
  write('q/r2/c1/case.json', { title: 'Single actions', status: 'untested', steps: [call('click', { name: 'New' }), call('click', { name: 'e51', marked: { errors: ['Name Complete this field.'] } }), call('options', { name: 'Values of Type', result: 'Type: A | B' }), call('click', { name: 'Nope', status: 'failed', error: 'x' })] });
  const q = async () => (await fetch(`http://127.0.0.1:${PORT}/api/run/q/r2`)).json();
  let r2 = await q();
  check(r2.result === 'passed' && r2.results.length === 2 && !r2.failure, 'the run has the result of its table, not of a wrong step');
  check(r2.slides.map((x) => x.title).join('|') === 'Click "New"|Click an element|Values of Type|Click "Nope"', `single actions are separate, named steps (${r2.slides.map((x) => x.title).join('|')})`);
  check(r2.slides[1].saw === 'Name Complete this field.' && r2.slides[2].saw === 'Type: A | B', 'a step shows what the page said and what was read');
  write('q/r2/run.json', { id: 'r2', title: 'Forms', cases: ['c1'], results: [{ check: 'A', result: 'failed', saw: 'extra value' }] });
  r2 = await q(); check(r2.result === 'failed' && r2.failure === 'A: extra value', 'a failed row fails the run and says why');
  fs.rmSync(path.join(tmp, 'q'), { recursive: true, force: true });

  // guided steps: their own kind of run
  write('g/g1/run.json', { id: 'g1', title: 'Click Setup', guided: { named: false }, cases: ['c1'] });
  write('g/g1/c1/case.json', { title: 'Guided steps', status: 'untested', steps: [call('highlight', { name: 'Click Setup', why: 'It is there.', did: 'The user clicked it.', after: 'Setup Home', screenshot: '01_guide.jpg' }), call('highlight', { name: 'Click Save', status: 'untested', did: 'Waiting for the user.', screenshot: '02_guide.jpg' })] });
  const g1 = await (await fetch(`http://127.0.0.1:${PORT}/api/run/g/g1`)).json();
  check(g1.title === 'Click Setup (+1 more)' && g1.guided.done === 1 && g1.guided.steps === 2 && !g1.checks.length, 'a guided run is counted in steps, not checks');
  check(g1.slides.length === 2 && g1.slides[0].did === 'The user clicked it.\nThe page after it: Setup Home' && g1.slides[0].why === 'It is there.' && g1.slides[1].status === 'untested', 'each guided step says why and what happened');
  fs.rmSync(path.join(tmp, 'g'), { recursive: true, force: true });

  // delete -> trash -> restore / empty
  const url = `http://127.0.0.1:${PORT}`;
  const post = async (p, body, origin = url) => { const r = await fetch(`${url}/api/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body) }); return { code: r.status, ...(await r.json().catch(() => ({}))) }; };
  const get = async (p) => (await fetch(`${url}/api/${p}`)).json();
  const has = (f) => fs.existsSync(path.join(tmp, f));
  const run1 = [{ kind: 'run', project: 'p', id: 'r1', title: 'Create' }];
  check((await post('trash', { items: run1 }, 'http://evil.example')).code === 403 && has('p/r1/run.json'), 'another site cannot delete');
  let out = await post('trash', { items: run1 });
  check(out.kept?.[0]?.why === 'still running' && has('p/r1'), 'a run that is still being written is kept');
  write('p/r1/run.json', { id: 'r1', title: 'r1', cases: ['c1', 'c2'], finishedAt: '2026-01-01T00:00:00Z' });
  for (const bad of [{ project: '..', id: 'x' }, { project: 'p', id: '..' }, { project: '.trash', id: 'x' }, { project: 'p', id: 'r1/c1' }, { project: 'p', id: 'none' }, { kind: 'other', project: 'p', id: 'r1' }, { kind: 'constructor', project: 'p', id: 'r1' }]) {
    out = await post('trash', { items: [{ kind: 'run', ...bad }] });
    check(out.moved?.length === 0 && has('p/r1/c1/case.json'), `refused: ${JSON.stringify(bad)}`);
  }
  out = await post('trash', { items: run1 });
  let st = await get('storage');
  check(out.moved?.length === 1 && !has('p') && !(await get('runs')).runs.length && st.trash[0]?.title === 'Create' && st.trashBytes > 0, 'a deleted run is in the trash and in no list');
  check((await fetch(`${url}/api/run/.trash/${out.moved[0]}`)).status === 404, 'the trash is not a project');
  write('p/r1/run.json', { id: 'r1', title: 'new', cases: [], finishedAt: 'x' });
  check((await post('restore', { ids: out.moved })).kept.length === 1, 'restore does not overwrite a new run of the same name');
  fs.rmSync(path.join(tmp, 'p'), { recursive: true });
  check((await post('restore', { ids: out.moved })).restored.length === 1 && has('p/r1/c1/case.json') && !(await get('storage')).trash.length, 'restore brings it back');
  write('plans/acme/accounts/v1.json', { id: 'accounts', title: 'Accounts', version: 1, status: 'locked', cases: [] });
  out = await post('trash', { items: [{ kind: 'plan', project: 'acme', id: 'accounts' }] });
  check(out.moved.length === 1 && !(await get('plans')).plans.length && has('p/r1'), 'a plan is deleted, runs stay');
  check((await post('empty-trash', { ids: ['../p', '..'] })).removed === 0 && has('p/r1'), 'emptying takes only what is in the trash');
  check((await post('empty-trash', { ids: out.moved })).removed === 1 && !has(`plans/.trash/${out.moved[0]}`), 'emptied for good');
} finally {
  server.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exitCode = failed ? 1 : 0; // not process.exit(): it can crash Node on Windows right after a fetch
