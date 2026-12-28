#!/usr/bin/env node
// Offline check of which extension IDs may connect: npm and Edge Add-ons by default,
// nothing else; with BROWSER_BRIDGE_EXTENSION_ID only that one. And which extension versions fit.
//   node tests/extension-ids.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbb-ids-'));
process.env.BROWSER_BRIDGE_RAW_LOG_DIR = tmp;
delete process.env.BROWSER_BRIDGE_EXTENSION_ID;
const { WebSocket } = createRequire(new URL('../mcp-server/package.json', import.meta.url))('ws');
const NPM = 'kokfnnhacmipalbbndbpnbhpfhilopef', EDGE = 'ekkcnajhdadlgmbnddghjpnjlcjfomio', OTHER = 'a'.repeat(32);

const start = async (Bridge, port) => {
  const hub = new Bridge({ port, token: 'test' });
  const ready = new Promise((r) => hub.once('role', r));
  hub.start();
  await ready;
  return hub;
};
const connects = (port, id) => new Promise((r) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ext`, { headers: { origin: `chrome-extension://${id}` } });
  ws.once('open', () => { ws.terminate(); r(true); });
  ws.once('error', () => r(false));
});

const a = await import('../mcp-server/src/hub.js');
const hub = await start(a.Bridge, 17386);
process.env.BROWSER_BRIDGE_EXTENSION_ID = OTHER;
const b = await import('../mcp-server/src/hub.js?own-id'); // read again with the setting
const own = await start(b.Bridge, 17387);
const { versionCheck } = await import('../mcp-server/src/doctor.js');
const shipped = JSON.parse(fs.readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8')).version;
const checks = [
  ['npm extension connects', await connects(17386, NPM)],
  ['Edge Add-ons extension connects', await connects(17386, EDGE)],
  ['another extension is refused', !(await connects(17386, OTHER))],
  ['own ID connects', await connects(17387, OTHER)],
  ['own ID replaces the npm one', !(await connects(17387, NPM))],
  ['own ID replaces the Edge Add-ons one', !(await connects(17387, EDGE))],
  ['the extension in this repository fits the server', versionCheck(shipped).ok],
  ['a later patch fits', versionCheck('0.1.9').ok],
  ['0.7.1 (same code as 0.1.0) fits', versionCheck('0.7.1').ok],
  ['older and newer lines do not fit', ['0.7.0', '0.6.0', '0.10.0', '0.2.0', '1.0.0'].every((v) => !versionCheck(v).ok)],
];
let failed = 0;
for (const [name, ok] of checks) { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`); }
hub.close(); own.close();
process.exit(failed ? 1 : 0);
