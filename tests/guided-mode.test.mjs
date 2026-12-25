#!/usr/bin/env node
// Guided mode (extension/guided.js): the user does every click; Claude only
// reads the page and highlights where to act. Every command that acts is
// refused (an allowlist decides), and a JS path is parsed, never run.
//   node tests/guided-mode.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { guidedGate, parseJsPath, runJsPath, READS } = require('../extension/guided.js');
const { makeMode, planGate } = require('../extension/planmode.js');

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; };
const guided = { agent: true, mode: makeMode('guided', 'user', 'guide me') };
const explore = { agent: true, mode: makeMode('explore', 'agent') };
const refused = (m, p = {}, lane = guided, ctx = {}) => typeof guidedGate(m, p, lane, ctx) === 'string';

// ---- the gate ------------------------------------------------------------
ok(makeMode('guided', 'agent').mode === 'guided', 'guided is a mode');
const ACTING = [
  ['click', {}], ['click', { text: 'Cancel' }], ['click', { text: 'Close' }], ['click', { selector: 'a.help' }], ['click', { ref: 'e3' }],
  ['fill', { fields: [] }], ['type', { text: 'x' }], ['select', { values: ['a'] }], ['upload', { paths: [] }],
  ['evaluate', { expression: '1+1' }], ['evaluate', { expression: 'document.title' }],
  ['recordAction', { label: 'Edit' }], ['recordAction', { label: 'Follow' }],
  ['key', { key: 'Enter' }], ['key', { key: 'Tab' }], ['key', { key: 'Escape' }], ['key', { key: 'ArrowDown' }],
  ['hover', {}], ['options', { label: 'Stage' }],
  ['path', { action: 'mark' }], ['path', { action: 'select', stage: 'Closed' }],
  // reading the Path clicks too (it expands the key fields, or selects a stage)
  ['path', {}], ['path', { action: 'read' }], ['path', { action: 'read', stage: 'Closed' }],
  ['dialog', { accept: true }], ['dialog', { accept: false }],
  ['navigate', { url: 'https://example.com' }], ['navigate', { action: 'back' }], ['navigate', { action: 'reload' }], ['hardReload', {}],
  ['dismissAlerts', {}], ['window', { state: 'maximized' }], ['window', { zoom: 'in' }], ['window', { width: 800 }],
  ['somethingNew', {}],
];
for (const [m, p] of ACTING) {
  const r = guidedGate(m, p, guided);
  ok(typeof r === 'string' && /guided mode/.test(r) && /browser_highlight/.test(r) && /Only the user can turn guided mode off/.test(r), `${m} ${JSON.stringify(p)} refused in guided mode`);
  ok(guidedGate(m, p, explore) === null, `${m} not gated by guided.js in explore mode`);
}
// planned steps get no exception in guided mode
ok(refused('click', { __plan: { plan: 'opp', version: 1, caseId: 'TC01', stepNo: 1 } }), 'a planned step is refused too');
// the agent (no tab change) and non-agent lanes alike
ok(refused('click', {}, { agent: false, mode: makeMode('guided', 'user') }), 'a CLI lane in guided mode is refused as well');
for (const [m, p] of [['snapshot', {}], ['getText', {}], ['waitFor', { text: 'Saved' }], ['scroll', { dy: 300 }], ['scroll', { text: 'Contacts' }],
  ['screenshot', { reason: 'x' }], ['evidenceShot', {}], ['highlight', { title: 'Click Setup' }], ['highlight', { action: 'wait' }],
  ['console', {}], ['network', {}], ['window', {}], ['status', {}], ['tabs', {}], ['open', { url: 'x' }]]) {
  ok(guidedGate(m, p, guided) === null, `${m} ${JSON.stringify(p)} (reading / pointing) allowed`);
}
ok(refused('close', {}, guided, {}), 'closing a tab: refused unless Claude opened it');
ok(refused('close', {}, guided, { openedByClaude: false }), 'closing a tab the user shared or opened: refused');
ok(guidedGate('close', {}, guided, { openedByClaude: true }) === null, 'closing a tab Claude opened: allowed');
ok(guidedGate('click', {}, { agent: true }) === null, 'no mode = explore');
ok(planGate('highlight', {}, { agent: true, mode: makeMode('plan', 'user') }) === null, 'highlighting is allowed in plan mode (it does not act)');

// Every command the extension knows: refused in guided mode unless it only reads.
const bg = fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const body = bg.slice(bg.indexOf('const commands = {'), bg.indexOf('// Commands that never touch a page'));
const commands = [...body.matchAll(/^ {2}async (\w+)\(/gm)].map((m) => m[1]);
ok(commands.length > 30 && commands.includes('highlight') && commands.includes('click'), `commands found (${commands.length})`);
const ALLOWED = new Set(['status', 'reload', 'tabs', 'open', 'endSession', 'setBrief', 'setMode', 'orgRead', 'snapshot', 'getText', 'waitFor',
  'scroll', 'screenshot', 'evidenceShot', 'highlight', 'console', 'network', 'netMark', 'serverMessages', 'window', 'close']);
for (const c of commands) {
  if (ALLOWED.has(c)) continue;
  ok(refused(c, {}), `extension command "${c}" is refused in guided mode`);
}
for (const r of READS) ok(ALLOWED.has(r), `"${r}" in the read list is a reviewed read`);
// the worker checks the gate before choosing a tab, and for close once the tab is known
ok(/isGuided\(lane0\) && method !== 'close'[\s\S]{0,200}GuidedMode\.guidedGate/.test(bg), 'background.js gates guided sessions before anything else');
ok(/openedByClaude: S\.controlled\[tabId\] === 'claude'/.test(bg), 'background.js passes who opened the tab for close');
ok((bg.match(/removeTab\([^)]*, \{ discard: !isGuided\(/g) || []).length === 2, 'guided: closing a tab or ending the session keeps what the user typed');
ok((bg.match(/chrome\.tabs\.remove\(tabId\)/g) || []).length === 1 && !/chrome\.tabs\.remove\((t|tab\.id)\)/.test(bg), 'every close goes through removeTab, which answers "Leave site?"');
// only the user turns guided mode off
ok(/isGuided\(lane\) && m\.mode !== 'guided'[\s\S]{0,80}throw new GuidedOnly/.test(bg), 'setMode refuses an agent leaving guided mode');
ok(/S\.guidedKeep\[laneId\] = lane\.mode/.test(bg) && /if \(S\.guidedKeep\[id\]\)/.test(bg), 'ending the session does not end guided mode');

// ---- JS paths -------------------------------------------------------------
const steps = parseJsPath('document.querySelector("body > one-app").shadowRoot.querySelector(\'#q\')');
ok(steps.length === 3 && steps[0].op === 'qs' && steps[0].arg === 'body > one-app' && steps[1].op === 'shadow' && steps[2].arg === '#q', 'DevTools JS path parsed');
ok(parseJsPath('document.querySelectorAll("a.x")[2]')[0].index === 2, 'querySelectorAll with an index');
ok(parseJsPath('  document?.querySelector(`div[title="Setup"]`)?.closest("li").children[0].nextElementSibling;  ').length === 4, '?. , template string without ${}, closest, children, siblings, trailing ;');
ok(parseJsPath('document.body.querySelector("x")')[0].name === 'body', 'document.body');
ok(parseJsPath('document.getElementById("a\\"b")')[0].arg === 'a"b', 'escaped quote in a string');
ok(parseJsPath('document.querySelector("\\u0041")')[0].arg === 'A', '\\u escape');
const BAD = [
  'document.querySelector("a").click()', 'document.querySelector("a").remove()', 'document.querySelector("a").value = "x"',
  'document.querySelector("a"); alert(1)', 'document.querySelector("a"), fetch("/x")', 'window.document.querySelector("a")',
  'eval("document.body")', 'document.querySelector(`${alert(1)}`)', 'document.querySelector("a" + "b")', 'document.querySelector(x)',
  'document.querySelectorAll("a")', 'document.querySelectorAll("a")[i]', 'document.querySelector("a")["click"]()',
  'document.querySelector("a").constructor.constructor("alert(1)")()', 'document.querySelector("a").ownerDocument.defaultView.alert(1)',
  'document.querySelector("a", "b")', 'document', 'document.cookie', 'document.querySelector("a").innerHTML', 'document.querySelector("a")\nalert(1)',
  '(document.querySelector("a"))', 'document.querySelector("a").shadowRoot.host', 'document.querySelector("unterminated)',
  'document.querySelector("a").body', `document${'.parentElement'.repeat(45)}`, `document.querySelector("${'x'.repeat(5000)}")`,
];
for (const b of BAD) {
  let err = null;
  try { parseJsPath(b); } catch (e) { err = e; }
  ok(err && /jsPath/.test(err.message), `refused: ${b.slice(0, 70)}`);
}

// running the steps (a tiny fake DOM)
const el = (name, kids = [], extra = {}) => {
  const node = { nodeType: 1, name, children: kids, ...extra };
  node.querySelector = (s) => node.children.find((k) => k.name === s) || null;
  node.querySelectorAll = (s) => node.children.filter((k) => k.name === s);
  node.closest = () => null;
  for (const k of kids) k.parentElement = node;
  return node;
};
const inner = el('input#q');
const sr = { nodeType: 11, querySelector: (s) => (s === '#q' ? inner : null), getElementById: () => null };
const app = el('one-app', [], {});
const closed = el('closed-host');
const doc = { nodeType: 9, querySelector: (s) => ({ 'one-app': app, 'closed-host': closed }[s] || null), querySelectorAll: () => [] };
app.shadowRoot = sr;
ok(runJsPath(parseJsPath('document.querySelector("one-app").shadowRoot.querySelector("#q")'), doc) === inner, 'runs into an open shadow root');
ok(runJsPath(parseJsPath('document.querySelector("closed-host").shadowRoot.querySelector("#q")'), doc, (h) => (h === closed ? sr : h.shadowRoot)) === inner, 'closed shadow roots through the given shadowOf');
ok(runJsPath(parseJsPath('document.querySelector("nope").shadowRoot.querySelector("#q")'), doc) === null, 'a missing step gives null, no error');
ok(runJsPath(parseJsPath('document.querySelector("one-app").shadowRoot'), doc) === null, 'a path that ends on a shadow root is not an element');

// ---- the MCP side ----------------------------------------------------------
const idx = fs.readFileSync(new URL('../mcp-server/src/index.js', import.meta.url), 'utf8');
ok(/name: 'browser_highlight'/.test(idx) && /bridge\.request\('highlight'/.test(idx), 'browser_highlight tool offered');
ok(/enum: \['plan', 'explore', 'guided'\]/.test(idx), 'browser_plan action=mode accepts guided');
ok(/mode === 'guided' && \(a\.steps \|\| \[\]\)\.some/.test(idx), 'browser_steps refuses acting steps in guided mode');
const charter = fs.readFileSync(new URL('../mcp-server/src/instructions/guided.md', import.meta.url), 'utf8');
ok(/# Guided mode/.test(charter) && /Only the user can turn it off/.test(charter), 'the default instructions explain guided mode');
const content = fs.readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
ok((content.match(/if \(!e\.isTrusted/g) || []).length >= 4, 'every card button (Copy, Paste & search, Stop, drag) checks isTrusted');
ok(/const mine = \(e\) => e\.isTrusted/.test(content) && (content.match(/if \(!mine\(e\)/g) || []).length === 4, 'all four step listeners take only real user events (isTrusted)');
ok(/attachShadow\(\{ mode: 'closed' \}\)/.test(content) && !/innerHTML = [^;]*p\.(title|reason|text)/.test(content), 'the card is in a closed shadow root; Claude\'s words go in as text');
ok(/hasAttribute\('data-cbb-overlay'\)/.test(content), 'snapshots and text search skip the overlay');
ok(!/'Done'\)/.test(content) && !/guideSend\('done'\)/.test(content), 'no Done button: the page tells when the step is done');
for (const t of ['pointerdown', 'keydown', 'input', 'change']) ok(new RegExp(`\['${t}', on\w+\]`).test(content), `listens for ${t}`);
ok(/!g\.pasting/.test(content), 'keys typed by Paste & search are not taken for the user step');
ok(/'typed'/.test(bg) && /'changed'/.test(bg) && !/'done'/.test(bg.slice(bg.indexOf('const GUIDE_END'), bg.indexOf('const saveGuides'))), 'the worker knows typed and changed, and no longer done');

console.log(`\nguided mode: ${n} checks passed`);
