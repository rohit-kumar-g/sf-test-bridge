// Dropdown values: text form, only the field's own dropdown, closed afterwards. No browser needed.
import fs from 'node:fs';
import { optionsText } from '../mcp-server/src/steps.js';
let failed = 0;
const check = (ok, what) => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); };
const o = (...names) => names.map((name, i) => ({ name, ref: `e${i}`, selected: i === 0 }));
check(optionsText({ field: 'Rating', open: false, options: o('--None--', 'Hot') }) === 'Rating: --None-- (selected) | Hot', 'one field, without references once closed');
check(optionsText({ field: 'Rating', open: true, options: o('Hot') }) === 'Rating: Hot [e0] (selected) (dropdown still open)', 'references while it is open');
check(optionsText({ fields: [{ label: 'A', options: o('x') }, { label: 'B', error: 'no field' }] }) === 'A: x (selected)\nB: NOT READ (no field)', 'several fields, one of them missing');
check(optionsText({ field: 'I', options: o(...Array.from({ length: 33 }, (_, i) => `v${i}`)) }).includes('v32'), 'long lists are complete');
const src = (f) => fs.readFileSync(new URL(`../extension/${f}`, import.meta.url), 'utf8').replace(/\r/g, '');
check(/if \(strict && el\.getAttribute\('aria-expanded'\) === 'false'\) return \{ open: false/.test(src('content.js')), 'a closed field never returns the list of another one');
check(/!wasOpen && !p\.keepOpen && \(await list\(\)[^\n]*\.open\) \{\n\s*await pressKey\(tab\.id, 'Escape'\)/.test(src('background.js')), 'Escape only while its dropdown is open');
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
