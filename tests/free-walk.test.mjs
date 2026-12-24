#!/usr/bin/env node
// Free walk (extension/planmode.js freeWalk + background.js): only the user
// turns it on; outside Salesforce no brief is needed; Salesforce pages keep
// every rule; the site lists still apply.
//   node tests/free-walk.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { freeWalk, makeMode, MODES } = require('../extension/planmode.js');
const { orgInfo } = require('../extension/sitepolicy.js');

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; };
const free = { agent: true, mode: makeMode('free', 'user', 'turned on in the extension') };
const explore = { agent: true, mode: makeMode('explore', 'agent') };

ok(MODES.includes('free'), 'free walk is a mode');
for (const url of ['https://github.com/acme/repo/issues', 'https://docs.example.com/page', 'http://localhost:3000/', 'about:blank', '']) {
  ok(freeWalk(free, url, orgInfo) === true, `free walk: no brief needed on ${url || '(no url)'}`);
  ok(freeWalk(explore, url, orgInfo) === false, `explore: the brief rules apply on ${url || '(no url)'}`);
}
for (const url of [
  'https://acme.lightning.force.com/lightning/r/Account/001/view', 'https://acme--uat.sandbox.my.salesforce.com/',
  'https://acme.my.salesforce-setup.com/lightning/setup/SetupOneHome/home', 'https://acme--c.vf.force.com/apex/x',
  'https://acme.my.site.com/s/', 'https://acme.file.force.com/sfc/x', 'https://login.salesforce.com/',
]) ok(freeWalk(free, url, orgInfo) === false, `Salesforce keeps every rule in free walk: ${url}`);
ok(freeWalk({ agent: true }, 'https://github.com', orgInfo) === false, 'no mode = explore');
ok(freeWalk(free, 'https://evil-salesforce.com.example.org/', orgInfo) === true, 'a look-alike host is not Salesforce (and the site lists decide)');

// wiring in the worker
const bg = fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const rw = bg.slice(bg.indexOf('function requireWrite('), bg.indexOf('// Destructive actions: need'));
ok(/PlanMode\.freeWalk\(lane, here, SitePolicy\.orgInfo\)[\s\S]{0,120}if \(verb\) assertApproved/.test(rw), 'free walk skips the brief but keeps the approval of destructive actions');
ok(rw.indexOf('freeWalk') < rw.indexOf('if (!lane.brief)'), 'the free-walk check comes before the brief check');
const bo = bg.slice(bg.indexOf('function assertBriefOrg('), bg.indexOf('// Clicking these'));
ok(/PlanMode\.freeWalk\(lane, url, SitePolicy\.orgInfo\)\) return/.test(bo), 'other sites are not "another org" in free walk; other Salesforce orgs still are');
const sm = bg.slice(bg.indexOf('async setMode(p)'), bg.indexOf('async endSession('));
ok(/m\.mode === 'free' && lane\.mode\?\.mode !== 'free'[\s\S]{0,40}throw/.test(sm), 'the agent cannot turn free walk on');
ok(/S\.defaultMode = \['plan', 'guided', 'free'\]\.includes/.test(bg) && /S\.defaultMode === 'free' \? \{ mode: PlanMode\.makeMode\('free', 'user'/.test(bg), 'the user can make free walk the default for new sessions (set by the user, in the popup)');
ok(!/freeWalk/.test(bg.slice(bg.indexOf('function tabFor('), bg.indexOf('// debugger (CDP)'))) && /assertSite\(tab\.url \|\| tab\.pendingUrl, lane\)/.test(bg), 'the site lists are untouched by free walk');
const idx = fs.readFileSync(new URL('../mcp-server/src/index.js', import.meta.url), 'utf8');
ok(/enum: \['plan', 'explore', 'guided'\]/.test(idx), 'browser_plan action=mode does not offer free walk to the agent');
const popup = fs.readFileSync(new URL('../extension/popup.js', import.meta.url), 'utf8');
ok(/free: 'Free walk'/.test(popup), 'the popup offers free walk');
const charter = fs.readFileSync(new URL('../mcp-server/src/charter.default.md', import.meta.url), 'utf8');
ok(/## 9\. Free walk/.test(charter) && /Only the user turns it on/.test(charter), 'the default instructions explain free walk');

console.log(`\nfree walk: ${n} checks passed`);
