#!/usr/bin/env node
// A slow save or flow is not a failure: the extension waits while the page is busy.
//   node tests/busy-wait.test.mjs
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8').replace(/\r/g, '');
const grab = (from, to) => src.slice(src.indexOf(from), src.indexOf(to, src.indexOf(from)));
// a fake clock: sleeping moves it, so 180 s take no time
let now = 0;
const clock = { now: () => now };
const make = new Function('netBusy', 'callFrame', 'cdp', 'dbg', 'runs', 'step', 'sec', 'Cancelled', 'TabBlocked', 'Date', 'setTimeout', `const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
${grab('async function poll(', 'const norm = (s)')}
return { pollWhileBusy, saveError };`);
let failed = 0;
const check = (ok, what) => { if (!ok) failed++; console.log(`${ok ? 'ok ' : 'FAIL'} ${what}`); };
const save = (more) => ({ seq: 2, id: 'x', method: 'POST', url: 'https://o/aura?RecordGvp.saveRecord=1', done: false, ok: true, ...more });
// spinner: on screen this long; traffic: network events this long; doneAt: when the result appears
const run = async ({ spinner = 0, traffic = 0, doneAt = Infinity, request }) => {
  now = 0;
  const d = { attached: true, network: new Map(request ? [['x', request]] : []), get lastNet() { return Math.min(now, traffic); } };
  const x = make(() => false, async () => now < spinner, async () => ({ body: '{"state":"ERROR","message":"Discount needs an approver"}' }),
    new Map([[1, d]]), new Map([[1, { started: 0, netSeq: 1 }]]), () => {}, (ms) => `${ms / 1000}s`, class {}, class {}, clock, (r, ms) => { now += ms; r(); });
  try { return { ok: !!(await x.pollWhileBusy(1, async () => now >= doneAt, 5000)), at: now / 1000, x }; } catch (e) { return { error: e.message, at: now / 1000, x }; }
};
let r = await run({ spinner: 70_000, traffic: 70_000, doneAt: 70_000 });
check(r.ok && r.at < 72, `a slow save passes as soon as it finishes (${r.at}s)`);
r = await run({});
check(!r.ok && !r.error && r.at < 10, `nothing running: it fails soon, as before (${r.at}s)`);
r = await run({ request: save(), doneAt: 90_000 });
check(r.ok && r.at >= 90, `an unanswered save request is waited for without a spinner (${r.at}s)`);
r = await run({ request: save({ url: 'https://o/aura?aura.ApexAction.execute=1' }), doneAt: 60_000 });
check(r.ok && r.at >= 60, `an unanswered Apex call is waited for too (${r.at}s)`);
r = await run({ request: save({ done: true, url: 'https://o/aura?aura.ApexAction.execute=1' }) });
check((await r.x.saveError(1)) === '', 'an Apex error is left to the page');
r = await run({ spinner: Infinity });
check(/unresponsive: .*still busy after .*no network activity/.test(r.error || '') && r.at < 68, `a stuck spinner is unresponsive early (${r.at}s)`);
r = await run({ spinner: Infinity, traffic: Infinity });
check(/unresponsive: .*still busy after 18/.test(r.error || '') && r.at < 183, `busy for 180s: unresponsive (${r.at}s)`);
r = await run({ request: save({ done: true }) });
check((await r.x.saveError(1)) === 'Discount needs an approver', 'the error in the save reply is read');
r = await run({ request: save({ done: true, url: 'https://o/aura?RecordUiController.getRecord=1' }) });
check((await r.x.saveError(1)) === '', 'other requests are not taken for the save');
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
