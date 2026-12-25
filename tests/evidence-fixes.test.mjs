#!/usr/bin/env node
// No empty case when there is no tab; single actions are kept as evidence;
// frames of other extensions (which cut the debugger off) are removed.
//   node tests/evidence-fixes.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sfb-ev-'));
process.env.BROWSER_BRIDGE_EVIDENCE_DIR = root;
const { runSteps } = await import('../mcp-server/src/steps.js');
const { cleanResults, Guided, Trail } = await import('../mcp-server/src/evidence.js');
const { BLOCKED_RE, removeForeignFrames } = createRequire(import.meta.url)('../extension/foreignframes.js');
let failed = 0;
const check = (ok, what) => { if (!ok) failed++; console.log(`${ok ? 'ok ' : 'FAIL'} ${what}`); };
const cases = () => fs.readdirSync(root, { recursive: true }).filter((f) => String(f).endsWith('case.json'));

const noTab = async () => { throw new Error('No controlled tab in this session. Call browser_open first.'); };
let r = await runSteps(noTab, { steps: [{ action: 'click', text: 'Save' }] });
check(!r.ok && !cases().length && !/Evidence:/.test(r.text), 'steps before a tab is open: no evidence case');
r = await runSteps(async () => { throw new Error('Browser extension is not connected. Make sure Chrome/Edge is running.'); }, { steps: [{ action: 'click', text: 'Save' }] });
check(!r.ok && !cases().length, 'steps without a browser: no evidence case');
const page = async (m) => (m === 'evidenceShot' ? { image: 'AAAA', mimeType: 'image/jpeg' } : { clicked: 'button "Save"' });
r = await runSteps(page, { steps: [{ action: 'click', text: 'Save' }] });
check(r.ok && cases().length === 1, 'a step that reaches a tab still gets a case');

const slow = async (m, p, t) => { if (m === 'click') await new Promise((res) => setTimeout(res, 300)); return page(m, p, t); };
r = await runSteps(slow, { steps: [{ action: 'click', text: 'Save' }], evidence: { case: 'timed' } });
const ms = JSON.parse(fs.readFileSync(path.join(r.evidenceDir, 'case.json'))).durationMs;
check(ms >= 290, `the case time includes the first step (${ms}ms)`);

const t = new Trail({ session: 'test', root });
check((await t.add(page, 'browser_snapshot', {}, true, '')) === null && !t.case, 'reading is not recorded');
check((await t.add(page, 'browser_click', { text: 'Save' }, false, 'click needs a brief first')) === null && !t.case, 'a refused action is not recorded');
const dir = await t.add(page, 'browser_click', { text: 'Save' }, true, '');
check(!!dir && (await t.add(page, 'browser_fill', { fields: [{ label: 'Name' }] }, false, 'not found')) === null, 'the folder is reported once');
const steps = JSON.parse(fs.readFileSync(path.join(dir, 'case.json'))).steps;
check(steps.length === 2 && steps.every((s) => s.screenshot) && steps[1].status === 'failed', 'both actions saved with a screenshot');

// guided steps: the picture is on disk when save() returns, and what the user did is in words
const g = new Guided({ root });
const at = { tabId: 1, locked: 'id1', url: 'https://acme.lightning.force.com/lightning/setup', shown: 'button "Setup"' };
const pic = await g.save(page, { title: 'Click Setup', reason: 'It is in Setup.', step: '1' }, at);
const kase = () => JSON.parse(fs.readFileSync(path.join(path.dirname(pic), 'case.json')));
check(fs.existsSync(pic) && kase().steps[0].did === 'Waiting for the user.' && kase().status === 'untested' && /[\\/]acme[\\/]/.test(path.resolve(pic)), 'a guided step is saved, under its org, before the user acts');
g.answer(1, { user: 'waiting' });
await g.save(page, { title: 'Click Setup' }, at);
check(kase().steps.length === 1, 'the same step shown again keeps its place');
g.answer(1, { user: 'clicked', afterMs: 900, title: 'Setup Home' });
await g.save(page, { title: 'Search', paste: 'Flows', step: '2' }, at);
g.answer(1, { user: 'pasted', afterMs: 10 });
check(kase().status === 'passed' && kase().steps[1].did === 'The user pasted "Flows" and searched.' && kase().steps[0].after === 'Setup Home', 'what the user did, in words');
await g.save(page, { title: 'Click Delete', step: '3' }, at);
g.answer(1, { user: 'stopped' });
check(kase().status === 'blocked', 'Stop is kept as stopped');
await g.save(page, { title: 'Click Home', step: '1' }, at);
check(kase().steps.length === 3 && g.case.data.steps.length === 1, 'step 1 again starts a new run');
let lost = null;
try { await g.save(async () => { throw new Error('no picture'); }, { title: 'Click X', step: '2' }, at); } catch (e) { lost = e.message; }
check(lost === 'no picture' && g.case.data.steps.length === 1, 'no picture: an error, and no step');
fs.rmSync(g.case.run.dir, { recursive: true });
check(fs.existsSync(await g.save(page, { title: 'Click Y', step: '2' }, at)), 'a run deleted meanwhile: a new one is started');

await t.add(page, 'browser_click', { ref: 'e51' }, true, { clicked: 'button "Save" (e51)', outcome: 'error shown after 0.2s', alerts: ['Complete this field.'] });
await t.add(page, 'browser_options', { labels: ['Type', 'Rating'] }, true, 'Type: A | B\nRating: Hot');
const [byRef, readStep] = JSON.parse(fs.readFileSync(path.join(dir, 'case.json'))).steps.slice(2);
check(byRef.name === 'Save' && /error shown.*Complete this field/.test(byRef.result), `a click by reference is named after the button (${byRef.name})`);
check(readStep.name === 'Values of Type, Rating' && /Rating: Hot/.test(readStep.result) && !readStep.screenshot, 'dropdown values that were read are kept');
const rows = cleanResults([{ check: 'A', result: 'PASS', saw: 'x\n y' }, { check: 'B', result: 'fail' }, { check: 'C', result: 'maybe' }, { result: 'pass' }, null]);
check(rows.map((x) => x.result).join() === 'passed,failed,not checked' && rows[0].saw === 'x y', 'the result table is cleaned; anything unclear is "not checked"');
check(cleanResults('[{"check":"A","result":"pass"}]').length === 1 && !cleanResults('nonsense').length && !cleanResults().length, 'a table sent as text is read; nonsense is ignored');

const removed = [];
const el = (tagName, src, shadowRoot) => ({ tagName, src, shadowRoot, remove: () => removed.push(src) });
const tree = (...els) => ({ querySelectorAll: () => els });
globalThis.chrome = { dom: { openOrClosedShadowRoot: (e) => e.closed || null } };
const closed = { tagName: 'DIV', closed: tree(el('IFRAME', 'chrome-extension://other/b.html')) };
globalThis.document = { querySelector: () => null, ...tree(el('IFRAME', 'https://x.vf.force.com/apex/p'), el('IFRAME', 'chrome-extension://self/a.html'), el('DIV', '', tree(el('IFRAME', 'chrome-extension://open/c.html'))), closed) };
const ids = removeForeignFrames('self');
check(ids.join() === 'open,other' && removed.length === 2, `only other extensions' frames are removed, shadow roots included (${ids})`);
document.querySelector = () => ({});
check(removeForeignFrames('self').length === 0, 'nothing is removed on a login page');
check(BLOCKED_RE.test('Cannot access a chrome-extension:// URL of different extension'), "Chrome's refusal is recognised");

const bg = fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const noise = new RegExp(/const NOISE_URL = \/(.*)\/i;/.exec(bg)[1], 'i');
check(noise.test('https://x.lightning.force.com/setup/SetupDomainRolloutServlet?probing') && !noise.test('https://x.lightning.force.com/aura?r=1'), "Lightning's unanswered Setup probe is not page activity");

fs.rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
