#!/usr/bin/env node
// Plan mode gate (extension/planmode.js): in plan mode an agent session can
// act on the page only through planned steps (__plan); reading stays allowed.
//   node tests/plan-gate.test.mjs
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { planGate, makeMode, acts } = createRequire(import.meta.url)('../extension/planmode.js');

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; };
const plan = { agent: true, mode: makeMode('plan', 'user', 'regression') };
const explore = { agent: true, mode: makeMode('explore', 'agent') };
const planned = { __plan: { plan: 'opp', version: 1, caseId: 'TC01', stepNo: 2 } };

for (const [m, p] of [['click', {}], ['fill', {}], ['type', {}], ['select', {}], ['upload', {}], ['evaluate', {}], ['recordAction', { label: 'Edit' }], ['key', { key: 'Enter' }], ['path', { action: 'mark' }], ['dialog', {}]]) {
  ok(/plan mode: only planned steps run[\s\S]*browser_plan action=mode mode=explore/.test(planGate(m, p, plan) || ''), `${m} refused in plan mode without __plan`);
  ok(planGate(m, { ...p, ...planned }, plan) === null, `${m} allowed as a planned step`);
  ok(planGate(m, p, explore) === null, `${m} allowed in explore mode`);
}
for (const [m, p] of [['snapshot', {}], ['getText', {}], ['navigate', { url: 'x' }], ['waitFor', {}], ['key', { key: 'Tab' }], ['path', { action: 'read' }], ['path', {}], ['dialog', { accept: false }], ['hover', {}], ['options', {}]]) {
  ok(planGate(m, p, plan) === null, `${m} ${JSON.stringify(p)} (reading) allowed in plan mode`);
}
ok(planGate('click', {}, { agent: false, mode: makeMode('plan', 'user') }) === null, 'the CLI / test suite (not an agent) is not gated');
ok(planGate('click', {}, { agent: true }) === null, 'no mode set = explore');
ok(planGate('click', { __plan: 'yes' }, plan) !== null, 'a bare __plan value is not a planned step');
ok(makeMode('fast').error, 'unknown mode refused');
ok(makeMode('plan', 'user').by === 'user' && makeMode('plan', 'x').by === 'agent', 'who switched it');
ok(acts('key', { key: 'Shift+Tab' }) === false && acts('key', { key: 'Control+A' }) === true, 'navigation keys only read');

console.log(`\nplan gate: ${n} checks passed`);
