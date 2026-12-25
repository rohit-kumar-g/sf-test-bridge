// The performance report made from the action log (dashboard/performance.js). No browser needed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PARTS, readLog, report } from '../dashboard/performance.js';
let failed = 0;
const check = (ok, what) => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); };
const now = Date.parse('2026-01-10T12:00:00Z');
const at = (s) => new Date(now - 3_600_000 + s * 1000).toISOString();
const row = (end, action, ms, extra = {}) => ({ time: at(end), source: 'sf-test-bridge', runId: 'a', action: `browser_${action}`, target: 'acme.lightning.force.com', result: 'ok', ms, details: {}, ...extra });
const rows = [
  row(1, 'brief', 1000, { details: { target: 'Quote form' } }),
  row(11, 'open', 10_000),                                            // 1..11: waiting, no gap
  row(20, 'click', 4000, { phases: { total: 4000, 'waiting for the page to settle': 3000, locating: 1000 }, chars: 400 }), // 5 s thinking before
  row(20, 'click', 4000, { phases: { total: 4000 } }),                // at the same time: counts once
  row(620, 'snapshot', 0, { chars: 800 }),                            // after a 10 min pause
  row(625, 'click', 1000, { result: 'error: no element matches {"text":"X"} in any frame' }),
  row(626, 'click', 100, { result: 'error: browser did not answer "click"' }),
  row(626, 'steps', null, { result: 'error: help shown first' }),
];
let r = report(rows, { days: 7, now });
check(r.total.calls === 7 && r.total.sessions === 1 && r.total.errors === 2, `calls, sessions and errors are counted; showing help is no error (${JSON.stringify(r.total)})`);
check(r.total.salesforce === 12_480 && r.total.check === 520 && r.total.agent === 5000 + 4000 + 900, 'time is split; calls at the same time count once; a long pause is left out');
check(r.total.ms === PARTS.reduce((a, k) => a + r.total[k], 0), 'the parts add up');
check(r.sessions[0].title === 'Quote form' && r.sessions[0].chars === 1200, 'a session is named by its brief');
check(r.problems.map((p) => p.id).sort().join() === 'connection,notfound' && r.findings.some((f) => /did not answer 1 time/.test(f.text)), 'problems are grouped and explained');
check(!report(rows, { days: 7, now: now + 30 * 86_400_000 }).total.calls, 'only the chosen period');
const load = (day, ms, k) => row(0, 'navigate', ms, { time: new Date(now - day * 86_400_000 + k * 1000).toISOString(), runId: `d${day}` });
r = report([1, 2, 3, 4, 5].flatMap((k) => [load(1, 9000, k * 100), load(9, 3000, k * 100)]), { days: 7, now });
check(r.findings.some((f) => /open slower than in the 7 days before: 9.0 s, was 3.0 s/.test(f.text)), 'slower than the period before is noticed');
check(report([row(1, 'click', 10)], { days: 7, now }).findings[0].level === 'good', 'nothing wrong: it says so');
// a new log: own waiting and screenshots apart, outcomes, setup, grouped steps
const step = (end, action, ms, extra) => row(end, action, ms, { source: 'sf-test-bridge (browser_steps)', ...extra });
const setup = (id) => ({ time: at(0), source: 'sf-test-bridge (setup)', runId: id, action: 'setup', result: 'ok', details: { app: 'claude-code 2.1', browser: 'Google Chrome 143', extension: '0.6.0' } });
r = report([
  setup('a'), setup('b'),
  step(9, 'click', 4000, { phases: { total: 4000, 'waiting for the page to settle': 1000, 'making sure the page is ready': 800, locating: 2200 } }),
  step(10, 'fill', 1000, { result: 'error: no form field "X"' }),
  row(12, 'steps', 7000, { phases: { 'saving screenshots': 1500, 'waiting for the expected result': 500 } }),
  row(13, 'end_session', 100, { target: null, outcome: { passed: 3, failed: 1, unchecked: 0 } }),
  row(20, 'click', 500, { runId: 'b' }),
], { days: 7, now });
check(r.total.salesforce === 1500 && r.total.check === 800 && r.total.shots === 1500, `the bridge's own waiting and screenshots are apart from Salesforce (${JSON.stringify(r.total)})`);
check(r.usage.passed === 3 && r.usage.failed === 1 && r.usage.withResult === 1 && r.usage.noResult === 1 && r.usage.callsPerCheck === 0.5, `outcomes and calls per check (${JSON.stringify(r.usage)})`);
check(r.usage.grouped === 2 && r.usage.single === 1 && r.usage.stepErrors === 1, 'steps inside grouped calls and their failures are counted');
check(r.setups.app[0].what === 'claude-code 2.1' && r.setups.app[0].sessions === 2 && r.total.calls === 3, 'the setup is shown and is no call');
const opens = (ms) => report([1, 2, 3, 4, 5, 6].map((k) => row(k * 100, 'navigate', ms)), { days: 7, now }).verdicts.find((v) => v.id === 'pages');
check(opens(5000).level === 'good' && opens(11_000).level === 'ok' && opens(20_000).word === 'Slow', 'a verdict per area');
check(!report([row(1, 'navigate', 9000)], { days: 7, now }).verdicts.length, 'too little to judge: no verdict');
const f = path.join(os.tmpdir(), `perf-${process.pid}.jsonl`);
fs.writeFileSync(f, `${JSON.stringify(rows[0])}\nbroken line\n{"time":1}\n`);
check(readLog(f).length === 1 && !readLog(`${f}.none`).length, 'broken lines and a missing log are no problem');
fs.rmSync(f);
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
