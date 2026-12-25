// The report a user can send to the developer. Nothing is sent from here: the
// dashboard shows it, the user saves the file and sends it.
//
// Built from an allow list, not by removing known secrets: tool names and texts
// are kept only when they are part of the bridge's own source. Orgs become
// "org-1 (sandbox)". No addresses, record or field names, values, page texts,
// briefs, user names or exact times.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { problemOf, report } from './performance.js';

const BASE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
let source = null;
function ownText() {
  if (source) return source;
  const js = (dir) => { try { return fs.readdirSync(path.join(BASE, dir)).filter((f) => f.endsWith('.js')).map((f) => readText(path.join(BASE, dir, f))); } catch { return []; } };
  // code only: an example in a comment is not a message
  source = [...js('mcp-server/src'), ...js('extension')].join('\n').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n').replace(/\s+/g, ' ');
  return source;
}
const memo = (fn) => { const m = new Map(); return (k) => { if (!m.has(k)) m.set(k, fn(k)); return m.get(k); }; };
const isOwn = memo((t) => ownText().includes(t));
// The parts of a message that are the bridge's own words; everything else becomes "…".
export const ownWords = memo((message) => {
  const out = [];
  for (const part of String(message || '').replace(/^error: /, '').slice(0, 400).split(/"[^"]*"|'[^']*'|https?:\S+|[\d{}[\]():;|<>=`…\n]+/)) {
    const words = part.trim().split(/\s+/).filter(Boolean);
    let kept = '';
    for (let n = words.length; n >= 3 && !kept; n--) { const t = words.slice(0, n).join(' '); if (isOwn(t)) kept = t; }
    if (kept) out.push(kept);
    if (out.length === 3) break;
  }
  return out.join(' … ') || 'text left out';
});

const kindOf = (host) => (/\.sandbox\./.test(host) ? 'sandbox' : /\.scratch\./.test(host) ? 'scratch' : /\.develop\.|-dev-ed\b/.test(host) ? 'developer' : /\.(force|salesforce)\.com$/.test(host) ? 'other' : 'not Salesforce');
const APPS = /claude-code|claude-ai|claude desktop|cursor|visual studio code|windsurf|codex|gemini-cli|copilot|cline|roo code|zed|opencode|continue|goose|amazon q|kiro/i;
const BROWSERS = /Google Chrome|Microsoft Edge|Brave|Opera|Vivaldi|Chromium/;
export function anonymous(rows) {
  const orgs = new Map();
  const runs = new Map();
  const id = (map, k, make) => { if (!map.has(k)) map.set(k, make(map.size + 1)); return map.get(k); };
  // only names on this list: an app of a company's own would tell who it is
  const known = (v, list) => { const m = list.exec(String(v || '')); return m ? [m[0], /\s(\d+(\.\d+){0,3})/.exec(String(v).slice(m.index + m[0].length))?.[1]].filter(Boolean).join(' ') : v ? 'other' : null; };
  const setups = rows.filter((x) => x.action === 'setup' && x.source === 'sf-test-bridge (setup)').map((x) => ({
    time: x.time, source: x.source, action: 'setup', result: 'ok', runId: id(runs, x.runId, (n) => `session-${n}`), target: null,
    details: { app: known(x.details?.app, APPS), browser: known(x.details?.browser, BROWSERS), extension: /^\d+(\.\d+){0,3}$/.test(x.details?.extension || '') ? x.details.extension : null },
  }));
  return [...setups, ...rows.filter((x) => /^browser_[a-z_]{2,40}$/.test(x.action) && isOwn(x.action)).map((x) => {
    const bad = x.result !== 'ok';
    const phases = Object.fromEntries(Object.entries(x.phases || {}).filter(([k, v]) => Number.isFinite(v) && (k === 'total' || (k.length > 6 && isOwn(k)))));
    return {
      time: x.time, source: x.source, action: x.action, details: {}, ms: Number.isFinite(x.ms) ? x.ms : undefined, chars: Number.isFinite(x.chars) ? x.chars : undefined,
      runId: id(runs, x.runId, (n) => `session-${n}`),
      target: x.target ? id(orgs, x.target, (n) => `org-${n} (${kindOf(x.target)})`) : null,
      result: bad ? `error: ${/help shown first/.test(x.result || '') ? 'help shown first' : ownWords(x.result)}` : 'ok',
      ...(bad ? { problem: problemOf(x.result || '')[0] } : {}),
      ...(Object.keys(phases).length ? { phases } : {}),
      ...(x.outcome ? { outcome: Object.fromEntries(['passed', 'failed', 'unchecked'].map((k) => [k, Number.isFinite(x.outcome[k]) ? x.outcome[k] : 0])) } : {}),
    };
  })];
}

export function diagnosis(rows, { days = 30, now = Date.now() } = {}) {
  const recent = anonymous(rows.filter((x) => Date.parse(x.time) > now - days * 2 * 86_400_000));
  const r = report(recent, { days, now });
  const from = now - days * 86_400_000;
  const cur = recent.filter((x) => Date.parse(x.time) > from);
  const count = (list) => { const m = new Map(); for (const k of list) m.set(k, (m.get(k) || 0) + 1); return [...m].sort((a, b) => b[1] - a[1]); };
  const messages = count(cur.filter((x) => x.problem && !/help shown first/.test(x.result)).map((x) => `${x.action.replace(/^browser_/, '')}: ${x.result.replace(/^error: /, '')}`)).slice(0, 25).map(([text, times]) => ({ text, times }));
  const phases = {};
  for (const x of cur) for (const [k, v] of Object.entries(x.phases || {})) if (k !== 'total') { const p = phases[k] ||= { step: k, times: 0, total: 0 }; p.times++; p.total += v; }
  let version = null;
  try { version = JSON.parse(readText(path.join(BASE, 'package.json'))).version; } catch { /* unknown */ }
  return {
    kind: 'sf-test-bridge-diagnosis', format: 1, made: new Date(now).toISOString().slice(0, 10), note: '', model: '',
    setup: { version, node: process.version, system: `${os.platform()} ${os.release().split('.')[0]} ${os.arch()}`, cores: os.cpus().length, memoryGB: Math.round(os.totalmem() / 2 ** 30) },
    ...r,
    problems: r.problems.map(({ last, ...p }) => ({ ...p, last: last.slice(0, 10) })),
    sessions: r.sessions.map(({ id, at, ...x }) => ({ ...x, at: at.slice(0, 10) })),
    messages, steps: Object.values(phases).sort((a, b) => b.total - a.total).slice(0, 20),
  };
}
