// The report for the developer must not contain anything about the user's org (dashboard/diagnosis.js).
import { diagnosis, ownWords } from '../dashboard/diagnosis.js';
let failed = 0;
const check = (ok, what) => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); };
const now = Date.parse('2026-01-10T12:34:56Z');
const row = (n, action, extra = {}) => ({ time: new Date(now - 60_000 + n * 1000).toISOString(), target: 'acmecorp--uat.sandbox.lightning.force.com', username: 'jane.doe@acmecorp.com', source: 'sf-test-bridge', runId: '2026-01-10T12-00-00_abc', action, result: 'ok', ms: 500, details: {}, ...extra });
const rows = [
  row(1, 'browser_brief', { details: { target: 'Zebra merger project', org: 'https://acmecorp--uat.sandbox.lightning.force.com' } }),
  row(2, 'browser_fill', { details: { fields: [{ label: 'Secret Margin', value: '4711 Zebra' }] }, phases: { total: 400, 'locating field': 100, 'opening Zebra merger': 300 } }),
  row(3, 'browser_click', { result: 'error: no element matches {"text":"Zebra Approve"} in any frame (also scrolled 1 step(s) to load lazy content)' }),
  row(4, 'browser_click', { result: 'error: Zebra Ltd must have a Secret Margin above 12 jane.doe@acmecorp.com' }),
  row(5, 'browser_navigate', { result: 'error: tab 12 is now on https://acmecorp.my.salesforce.com/?ec=302&startURL=%2F001000000000001AAA' }),
  row(6, 'browser_evaluate', { result: 'error: browser did not answer "Zebra" within 60000ms' }),
  row(7, 'Zebra_custom', {}), row(8, 'browser_zebra', {}),
  row(9, 'browser_fill', { result: 'error: field "Secret Margin": no option Zebra Gold. Options: Zebra Gold | Zebra Silver' }),
  { time: new Date(now - 60_000).toISOString(), source: 'sf-test-bridge (setup)', runId: '2026-01-10T12-00-00_abc', action: 'setup', result: 'ok', details: { app: 'Zebra Agent 4711', browser: 'Google Chrome 143', extension: '0.6.0 jane' } },
  { time: new Date(now - 60_000).toISOString(), source: 'sf-test-bridge (setup)', runId: 'other_abc', action: 'setup', result: 'ok', details: { app: 'claude-code 2.1.9 acme', browser: 'AcmeBrowser 1', extension: '0.6.0' } },
  row(10, 'browser_end_session', { outcome: { passed: 2, failed: 1, unchecked: 'Zebra', note: 'Zebra' } }),
];
const r = diagnosis(rows, { now });
const text = JSON.stringify(r);
const found = text.match(/zebra|acme|jane|secret|margin|4711|force\.com|https?:|001000|302|12:3|abc/gi);
check(!found, `nothing of the org, the records or the user is in it${found ? ` (found: ${found})` : ''}`);
check(r.orgs.length === 0 || /^org-1 \(sandbox\)$/.test(r.orgs[0].org), 'an org is a number and a kind');
check(r.sessions[0].org === 'org-1 (sandbox)' && r.sessions[0].at === '2026-01-10' && !r.sessions[0].title, 'a session has a day, no time and no title');
check(r.total.calls === 8 && r.total.errors === 5, `calls and errors are still counted (${r.total.calls}, ${r.total.errors})`);
check(['connection', 'login', 'notfound'].every((id) => r.problems.some((p) => p.id === id)), `the kind of problem is kept (${r.problems.map((p) => p.id)})`);
check(r.messages.some((m) => /no element matches/.test(m.text)) && /did not answer/.test(ownWords('browser did not answer "x"')), "the bridge's own words are kept");
check(r.usage.passed === 2 && r.usage.failed === 1 && r.setups.app.map((x) => x.what).sort().join() === 'claude-code 2.1.9,other' && r.setups.browser.some((x) => x.what === 'Google Chrome 143'), `outcomes are counts; only known app and browser names (${JSON.stringify(r.setups)})`);
check(r.steps.length === 1 && r.steps[0].step === 'locating field', 'a step with an unknown name is left out');
check(ownWords('Quarterly numbers look terrible') === 'text left out', 'an unknown text is left out');
check(!!r.setup.version && !text.includes((await import('node:os')).hostname()), 'version yes, computer name no');
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
