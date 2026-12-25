#!/usr/bin/env node
// After a click the wait ends when the page is done with it, not after a fixed time.
//   node tests/settle.test.mjs
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8').replace(/\r/g, '');
const from = src.indexOf('// Requests this command caused');
const code = src.slice(from, src.indexOf('// The outcome is already known', from));
let failed = 0;
const check = (ok, what) => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// requests: [from, to, url, seq, type]; changes: times the page changes; closes: when the modal is gone
const run = async ({ requests = [], changes = [], ticker = false, closes = 0, opts, timeout = 3000, broken = false }) => {
  const t0 = Date.now();
  const at = () => Date.now() - t0;
  const d = { attached: true, inflight: new Map(), network: new Map() };
  const made = {};
  const x = new Function('dbg', 'runs', 'lastTarget', 'step', 'checkRun', 'callFrame', 'waitForLoad', 'waitIdle', 'poll', 'chrome', 'pollWhileBusy', 'spinning', 'ownWait', 'Cancelled', 'TabBlocked', 'SiteBlocked', `${code}; return { settle, requestEnded };`)(
    new Map([[1, d]]), new Map([[1, { netSeq: 10 }]]), new Map(), () => {}, () => {},
    async (_t, _f, method, p) => {
      if (broken) throw new Error('no script here');
      if (method !== 'whenQuiet') return { open: false };
      for (const c0 = at(); ; await sleep(10)) {
        const last = ticker ? at() : Math.max(-9999, ...changes.filter((c) => c <= at()));
        const calm = !(p.leave && at() < closes);
        const left = Math.max(last + p.ms, c0 + (p.hold || 0)) - at();
        if ((left <= 0 && calm) || at() - c0 >= p.maxMs) return { quiet: calm && left <= 0, calm, idleMs: at() - last };
      }
    }, async () => {}, async () => { made.fallback = true; }, async (fn) => fn(), { tabs: { get: async () => ({ title: 'Account' }) } }, async () => {}, async () => false, (_t, ms) => { made.own = ms; }, class A extends Error {}, class B extends Error {}, class C extends Error {});
  requests.forEach(([a, b, url = 'https://o/aura?getRecord=1', seq = 11, type = 'XHR'], k) => {
    setTimeout(() => { d.network.set(k, { url, seq, type }); d.inflight.set(k, Date.now()); }, a);
    setTimeout(() => { d.inflight.delete(k); x.requestEnded(); }, b);
  });
  await sleep(5);
  await x.settle(1, timeout, { hold: 250, ...opts });
  return { ms: at(), ...made };
};
const near = (v, lo, hi) => v >= lo - 20 && v <= hi + 250;
const [plain, data, late, before, noise, mixed, tracker, image, chain, ticking, stuck, cancel, typing, none] = await Promise.all([
  run({ changes: [30] }),
  run({ requests: [[20, 900]], changes: [30, 910] }), // tab Details: quiet at first, the fields come with the answer
  run({ changes: [30, 230, 420] }),
  run({ requests: [[0, 2500, undefined, 5]], changes: [30] }),
  run({ requests: [[0, 2500, 'https://o/s/aura?r=1&ui-force.Fingerprint.logFingerprint=1']], changes: [30] }),
  run({ requests: [[0, 900, 'https://o/s/aura?r=1&ui-force.Fingerprint.logFingerprint=1&aura.RecordUi.getRecordWithFields=1']], changes: [30] }),
  run({ requests: [[0, 2500, 'https://www.google-analytics.com/g/collect?v=2', 11, 'Fetch']], changes: [30] }),
  run({ requests: [[0, 2500, 'https://o/a.png', 11, 'Image']], changes: [30] }),
  run({ requests: [[20, 500], [520, 1000]], changes: [30, 510, 1010] }),
  run({ ticker: true }),
  run({ requests: [[0, 9000]], timeout: 1200 }),
  run({ changes: [30, 440], closes: 440, opts: { leave: 'New Account' } }),
  run({ opts: { hold: 500 } }),
  run({ broken: true, timeout: 1000 }),
]);
check(near(plain.ms, 280, 280), `a click that only changes the page: done at once (${plain.ms} ms)`);
check(near(data.ms, 1160, 1160), `data the click asked for is waited for, though the page is quiet (${data.ms} ms)`);
check(near(late.ms, 670, 670), `changes one after the other are waited for (${late.ms} ms)`);
check(near(before.ms, 280, 280), `requests from before the click do not count (${before.ms} ms)`);
check(near(noise.ms, 280, 280) && near(image.ms, 280, 280), `nor do Salesforce's bookkeeping and images (${noise.ms}, ${image.ms} ms)`);
check(near(mixed.ms, 1050, 1050), `bookkeeping together with page data counts (${mixed.ms} ms)`);
check(near(tracker.ms, 280, 280), `trackers of other sites do not (${tracker.ms} ms)`);
check(near(chain.ms, 1260, 1260), `a request that follows an answer is waited for (${chain.ms} ms)`);
check(near(ticking.ms, 1000, 1250), `a page that never stops changing does not hold it up (${ticking.ms} ms)`);
check(near(stuck.ms, 1200, 1200), `an unanswered request: until the time limit (${stuck.ms} ms)`);
check(near(cancel.ms, 560, 560), `Cancel: until the form is gone (${cancel.ms} ms)`);
check(near(typing.ms, 500, 500), `typing and hovering: time for a late start (${typing.ms} ms)`);
check(none.fallback, 'a page no script can run in: the network decides, as before');
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
