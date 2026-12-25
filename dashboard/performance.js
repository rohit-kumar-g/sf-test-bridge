// The performance report, worked out from the action log the tools write
// themselves (mcp-server/src/actionlog.js). Nothing here needs the agent.
import fs from 'node:fs';

const MAX = 12 * 1024 * 1024; // the newest part of a very long log is enough
export function readLog(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return []; }
  try {
    const size = fs.fstatSync(fd).size;
    const from = Math.max(0, size - MAX);
    const buf = Buffer.alloc(size - from);
    fs.readSync(fd, buf, 0, buf.length, from);
    const lines = buf.toString('utf8').split('\n');
    if (from) lines.shift(); // cut in the middle
    return lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((x) => x?.time && x.action);
  } finally { fs.closeSync(fd); }
}

const PAUSE = 120_000; // a longer gap is a pause (the user reading, a coffee), not the agent thinking
const USER = 'waiting for the user'; // guided mode: the user's own time, not anybody's delay
const WAITS = /^waiting(?! for the user)|^navigating|still working/i; // phases that wait for Salesforce
const mid = (a, q = 0.5) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * q))]; };
const sum = (a) => a.reduce((x, y) => x + y, 0);
const name = (a) => a.replace(/^browser_/, '').replace(/_/g, ' ');
const groupBy = (l, key) => { const o = {}; for (const x of l) (o[key(x)] ||= []).push(x); return o; };
const inner = (x) => /\((browser_steps|browser_plan run)\)/.test(x.source);
export const SURE = 'making sure the page is ready'; // the bridge's own caution (extension: ownWait)
export const SHOTS = 'saving screenshots';
// Where one call's time went, as far as it is known: waiting for Salesforce, the
// bridge making sure the page is ready, evidence screenshots.
function partsOf(x) {
  const p = x.phases || {};
  const shots = p[SHOTS] || 0;
  // opening a page is waiting for it, also where no phases were logged
  if (x.action === 'browser_wait_for' || (x.action === 'browser_open' && !x.phases)) return { salesforce: Math.max(0, (x.ms || 0) - shots), check: 0, shots };
  const waits = sum(Object.entries(p).filter(([k]) => WAITS.test(k)).map(([, v]) => v));
  if (p[SURE] != null) return { salesforce: waits, check: p[SURE], shots };
  // older logs have both in one number; at least half a second of each was caution
  const check = Math.min(520, p['waiting for the page to settle'] || 0) + Math.min(500, p['waiting for network idle'] || 0);
  return { salesforce: waits - check, check, shots };
}
export const PARTS = ['agent', 'salesforce', 'check', 'shots', 'bridge'];

const PROBLEMS = [
  ['connection', 'The browser did not answer', /not connected|disconnected|did not answer|unresponsive|no browser/i, 'Check that Chrome is open and the extension is switched on; if it goes on, reload the extension.'],
  ['login', 'The Salesforce login had expired', /ec=\d+&startURL|login page|log in again|redirected: \S*startURL/i, 'Log in to the org again in your browser.'],
  ['rules', 'Refused by your rules', /needs a brief|brief\.org|read-only|not allowed|outside this session|is locked|blocked|instructions first|instructions changed|Which org/i, 'Normal: this is the protection working. If it happens a lot, check the site list and permissions in the popup.'],
  ['notfound', 'Something was not found on the page', /no element matches|no form field|no section|no controlled tab|has no tab/i, 'The agent looked for the wrong name, or the page was not ready.'],
  ['timeout', 'Waited in vain', /condition not met|timed out|did not open|not within/i, 'The page was slow, or what was expected never came.'],
];
export const problemOf = (t, known) => PROBLEMS.find((p) => (known ? p[0] === known : p[2].test(t))) || ['other', 'Other', null, ''];

// actions that could have gone into one browser_steps call
const GROUPABLE = /^browser_(navigate|click|fill|record_action|path|wait_for|get_text|press_key|dialog|type|options)$/;

function measure(rows) {
  const bySession = new Map();
  for (const x of rows) { if (!bySession.has(x.runId)) bySession.set(x.runId, []); bySession.get(x.runId).push(x); }
  const sessions = [];
  for (const [id, list] of bySession) {
    const calls = list.filter((x) => !inner(x)).map((x) => ({ x, end: Date.parse(x.time), start: Date.parse(x.time) - (x.ms || 0) })).sort((a, b) => a.start - b.start);
    if (!calls.length) continue;
    let busy = 0; let agent = 0; let upTo = null;
    const gaps = [];
    for (const c of calls) {
      if (upTo != null && c.start > upTo && c.start - upTo <= PAUSE) { agent += c.start - upTo; gaps.push(c.start - upTo); }
      const from = upTo == null ? c.start : Math.max(c.start, upTo);
      if (c.end > from) busy += c.end - from; // calls at the same time count once
      upTo = Math.max(upTo ?? 0, c.end);
    }
    busy = Math.max(0, busy - sum(list.map((x) => x.phases?.[USER] || 0)));
    const known = { salesforce: 0, check: 0, shots: 0 };
    for (const x of list) for (const [k, v] of Object.entries(partsOf(x))) known[k] += v;
    // calls at the same time: their parts overlap too
    const fit = Math.min(1, busy / (sum(Object.values(known)) || 1));
    for (const k of Object.keys(known)) known[k] = Math.floor(known[k] * fit);
    const brief = list.find((x) => x.action === 'browser_brief' && x.result === 'ok');
    const bad = calls.filter((c) => c.x.result !== 'ok');
    const steps = list.filter(inner);
    // the agent's result table; a session that only ran plans has theirs
    const outcomes = (action) => list.filter((x) => x.action === action && x.outcome).map((x) => x.outcome).reduce((a, o) => ({ passed: a.passed + (o.passed || 0), failed: a.failed + (o.failed || 0), unchecked: a.unchecked + (o.unchecked || 0) }), { passed: 0, failed: 0, unchecked: 0 });
    const table = outcomes('browser_end_session');
    const checks = sum(Object.values(table)) ? table : outcomes('browser_plan');
    sessions.push({
      id, at: new Date(calls[0].start).toISOString(), title: String(brief?.details?.target || '').slice(0, 120) || null, org: list.find((x) => x.target)?.target?.split('.')[0] || null,
      calls: calls.length, errors: bad.length, chars: sum(calls.map((c) => c.x.chars || 0)), ms: busy + agent, agent, ...known, bridge: busy - sum(Object.values(known)),
      gaps, checks, checked: sum(Object.values(checks)), grouped: steps.length, stepErrors: steps.filter((x) => x.result !== 'ok').length, single: calls.filter((c) => GROUPABLE.test(c.x.action)).length, end: upTo,
    });
  }
  return sessions;
}

// How much work a test takes. Counts only.
function efficiency(sessions, setups, now) {
  const real = sessions.filter((s) => (s.org || s.title) && s.single + s.grouped > 0);
  const add = (l, k) => sum(l.map((s) => s[k]));
  const done = real.filter((s) => s.checked);
  const checks = add(done, 'checked');
  // older versions did not log outcomes: only sessions that did can be missing one
  const logged = new Set(setups.map((x) => x.runId));
  const able = real.filter((s) => s.checked || (logged.has(s.id) && now - s.end > 30 * 60_000));
  return {
    sessions: real.length, calls: mid(real.map((s) => s.calls)), ms: mid(real.map((s) => s.ms)), think: mid(real.flatMap((s) => s.gaps)),
    single: add(real, 'single'), grouped: add(real, 'grouped'), stepErrors: add(real, 'stepErrors'),
    passed: sum(done.map((s) => s.checks.passed)), failed: sum(done.map((s) => s.checks.failed)), unchecked: sum(done.map((s) => s.checks.unchecked)),
    withResult: done.length, noResult: able.length - done.length,
    callsPerCheck: checks ? Math.round((10 * add(done, 'calls')) / checks) / 10 : 0, msPerCheck: checks ? Math.round(add(done, 'ms') / checks) : 0,
  };
}
// The setups the sessions ran in: agent app, browser, extension version.
const seen = (setups) => Object.fromEntries(['app', 'browser', 'extension'].map((k) => [k, Object.entries(groupBy(setups.filter((x) => x.details?.[k]), (x) => x.details[k])).map(([what, l]) => ({ what, sessions: l.length })).sort((a, b) => b.sessions - a.sessions).slice(0, 5)]));

// What is normal: [good up to, bad above]. From the developer's own 50 longer
// sessions of December 2026 (about the best and the worst quarter), on one
// developer org and one sandbox. Adjust when more reports have come in.
export const LIMITS = { pages: [8000, 15_000], clicks: [2000, 4000], think: [2000, 5000], single: [50, 80], errors: [4, 10], bridge: [20, 40], missing: [10, 30] };
function judge({ total, orgs, cur, sessions, problems, usage }) {
  const out = [];
  const s = (ms) => `${(ms / 1000).toFixed(1)} s`;
  const pct = (v) => `${Math.round(v)}%`;
  const add = (id, area, enough, v, [good, ok, bad], show, what, advice) => {
    if (!enough) return;
    const [lo, hi] = LIMITS[id];
    const level = v <= lo ? 'good' : v <= hi ? 'ok' : 'bad';
    out.push({ id, area, level, word: { good, ok, bad }[level], value: `${show(v)} ${what}`, normal: `${show(lo)} to ${show(hi)}`, advice: level === 'bad' ? advice : '' });
  };
  const opens = cur.filter((x) => /^browser_(navigate|open)$/.test(x.action) && x.result === 'ok' && x.ms && x.target).map((x) => x.ms);
  const clicks = cur.filter((x) => x.action === 'browser_click' && x.result === 'ok' && x.ms).map((x) => x.ms - (x.phases?.[SHOTS] || 0));
  const actions = usage.single + usage.grouped;
  const real = sum(problems.filter((p) => p.id !== 'rules').map((p) => p.count));
  const own = (100 * (total.check + total.shots + total.bridge)) / (total.ms - total.agent || 1);
  const rated = usage.withResult + usage.noResult;
  const slowest = orgs.filter((o) => o.pages >= 5).sort((a, b) => b.typical - a.typical)[0];
  add('pages', 'Page speed', opens.length >= 5, mid(opens), ['Fast', 'Normal', 'Slow'], s, 'to open a page', `Salesforce or the connection${slowest && orgs.length > 1 ? `; slowest: ${slowest.org}` : ''}. Fewer page changes per test help most.`);
  add('clicks', 'Clicks', clicks.length >= 10, mid(clicks), ['Fast', 'Normal', 'Slow'], s, 'per click, with the wait after it', 'Slow components or automation in the org, or a busy computer.');
  add('think', 'Agent speed', sum(sessions.map((x) => x.gaps.length)) >= 20, usage.think, ['Fast', 'Normal', 'Slow'], s, 'of thinking between calls', 'A faster model or lower effort shortens this.');
  add('single', 'Agent calls', actions >= 20, (100 * usage.single) / (actions || 1), ['Well grouped', 'Partly grouped', 'Many small calls'], pct, 'of the actions were calls of their own', 'Grouped steps (browser_steps) save time and tokens.');
  add('errors', 'Reliability', total.calls >= 20, (100 * real) / (total.calls + usage.grouped || 1), ['Good', 'Normal', 'Many failures'], pct, 'of the calls failed', 'See the problems below.');
  add('bridge', 'The bridge itself', total.ms > 60_000, own, ['Light', 'Normal', 'Heavy'], pct, 'of the time in the browser was the bridge, not Salesforce', 'Send the report to the developer.');
  add('missing', 'Results', rated >= 3, (100 * usage.noResult) / (rated || 1), ['Saved', 'Mostly saved', 'Often missing'], pct, 'of the tests ended without a result', 'The agent stopped before ending its session.');
  return out;
}

export function report(all, { days = 7, now = Date.now() } = {}) {
  const rows = all.filter((x) => /^sf-test-bridge( \((browser_steps|browser_plan run)\))?$/.test(x.source) && !/help shown first/.test(x.result || ''));
  const inDays = (from, to) => rows.filter((x) => { const t = Date.parse(x.time); return t > now - from * 86_400_000 && t <= now - to * 86_400_000; });
  const cur = inDays(days, 0);
  const sessions = measure(cur);
  const setups = all.filter((x) => x.action === 'setup' && Date.parse(x.time) > now - days * 86_400_000);
  const top = cur.filter((x) => !inner(x));
  const total = { calls: top.length, sessions: sessions.filter((x) => x.org || x.title).length, errors: top.filter((x) => x.result !== 'ok').length, ms: sum(sessions.map((s) => s.ms)), ...Object.fromEntries(PARTS.map((k) => [k, sum(sessions.map((s) => s[k]))])), chars: sum(sessions.map((s) => s.chars)) };

  const steps = groupBy(cur.filter(inner), (x) => x.action);
  const tools = Object.entries(groupBy(top.filter((x) => x.ms != null), (x) => x.action)).map(([action, l]) => ({
    tool: name(action), calls: l.length, typical: mid(l.map((x) => x.ms)), slow: mid(l.map((x) => x.ms), 0.9), total: sum(l.map((x) => x.ms)), errors: l.filter((x) => x.result !== 'ok').length,
    chars: mid(l.filter((x) => x.chars).map((x) => x.chars)), steps: steps[action]?.length || 0, stepErrors: (steps[action] || []).filter((x) => x.result !== 'ok').length,
  })).sort((a, b) => b.total - a.total);

  const loads = (l) => Object.entries(groupBy(l.filter((x) => /^browser_(navigate|open)$/.test(x.action) && x.result === 'ok' && x.ms && x.target), (x) => x.target.split('.')[0]))
    .map(([org, y]) => ({ org, pages: y.length, typical: mid(y.map((x) => x.ms)), slow: mid(y.map((x) => x.ms), 0.9) })).sort((a, b) => b.pages - a.pages);
  const orgs = loads(cur);
  const before = loads(inDays(days * 2, days));

  const groups = new Map();
  for (const x of cur.filter((y) => y.result !== 'ok')) {
    if (!inner(x) && /^browser_(steps|plan)$/.test(x.action) && cur.some((y) => inner(y) && y.runId === x.runId && y.result === x.result)) continue; // counted once
    const [id, title, , advice] = problemOf(x.result, x.problem);
    const g = groups.get(id) || { id, title, advice, count: 0, last: x.time, example: '' };
    g.count++; if (x.time >= g.last) { g.last = x.time; g.example = `${name(x.action)}: ${x.result.replace(/^error: /, '').replace(/\s*\(Full usage[\s\S]*$/, '').slice(0, 200)}`; }
    groups.set(id, g);
  }
  const problems = [...groups.values()].sort((a, b) => b.count - a.count);

  // what stands out, in words, with what to do about it
  const findings = [];
  const add = (level, text, advice) => findings.push({ level, text, advice });
  const s = (ms) => `${(ms / 1000).toFixed(1)} s`;
  const share = (v) => Math.round((100 * v) / (total.ms || 1));
  const lost = groups.get('connection');
  if (lost) add(lost.count > 2 ? 'bad' : 'warn', `The browser did not answer ${lost.count} time${lost.count > 1 ? 's' : ''}.`, lost.advice);
  if (groups.get('login')) add('warn', `Work stopped at a Salesforce login ${groups.get('login').count} time${groups.get('login').count > 1 ? 's' : ''}.`, groups.get('login').advice);
  for (const o of orgs) { const b = before.find((x) => x.org === o.org); if (b && o.pages >= 5 && b.pages >= 5 && Math.abs(o.typical / b.typical - 1) > 0.25) add(o.typical > b.typical ? 'warn' : 'good', `Pages in ${o.org} open ${o.typical > b.typical ? 'slower' : 'faster'} than in the ${days} days before: ${s(o.typical)}, was ${s(b.typical)}.`, ''); }
  if (total.ms > 60_000) {
    const most = PARTS.reduce((a, k) => (total[k] > total[a] ? k : a));
    add('info', `Most time goes to ${{ agent: 'the agent thinking between calls', salesforce: 'waiting for Salesforce', check: 'the bridge making sure pages are ready', shots: 'evidence screenshots', bridge: 'the bridge working on the page' }[most]}: ${share(total[most])}%.`,
      { agent: 'A faster model or lower effort shortens this most.', salesforce: 'The model or the bridge cannot change this much.', check: 'Not your setup: the developer can shorten this.', shots: 'Fewer screenshots: BROWSER_BRIDGE_EVIDENCE=failures.', bridge: 'Look at the slowest tools below.' }[most]);
  }
  const usage = efficiency(sessions, setups, now);
  const verdicts = judge({ total, orgs, cur, sessions, problems, usage });
  if (total.calls && !verdicts.some((v) => v.level === 'bad') && !findings.some((f) => f.level === 'bad' || f.level === 'warn')) findings.unshift({ level: 'good', text: 'Nothing stands out: your setup works normally.', advice: '' });
  return { days, total, findings, verdicts, usage, setups: seen(setups), tools, orgs, problems, sessions: sessions.filter((x) => x.org || x.title).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 25).map(({ gaps, single, end, checked, ...x }) => x) };
}
