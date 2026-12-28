#!/usr/bin/env node
// The npm package's command (npx sf-test-bridge):
//   sf-test-bridge                 the MCP server on stdio (what Claude Code runs)
//   sf-test-bridge extension       copy the browser extension to ~/.sf-test-bridge/extension, say how to load it
//   sf-test-bridge --version       the version
//   sf-test-bridge --help          this help
//   sf-test-bridge <command> ...   the command line (doctor, charter, debuglog setup, status, ...; see cli.js)
// With no arguments nothing may be printed: stdout belongs to the MCP protocol.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [cmd] = process.argv.slice(2);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const version = () => JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version;

if (!cmd) {
  await import('./index.js');
} else if (cmd === '--version' || cmd === '-v') {
  console.log(version());
} else if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
  console.log(`SF Test Bridge ${version()}: your AI agent tests Salesforce and other web apps in your own browser, with your login.

Usage:
  sf-test-bridge                 run the MCP server (add it to Claude Code, see below)
  sf-test-bridge extension       copy the browser extension to a folder you load once in Chrome / Edge
  sf-test-bridge doctor          check the setup and say what to fix
  sf-test-bridge charter         show your instructions for AI agents (charter diff | charter reset)
  sf-test-bridge debuglog setup  set up Salesforce debug logs (uses your Salesforce CLI login)
  sf-test-bridge --version

Add to Claude Code:
  claude mcp add --scope user browser -- npx -y sf-test-bridge             (macOS / Linux)
  claude mcp add --scope user browser -- cmd /c npx -y sf-test-bridge      (Windows)

Docs: https://github.com/rohit-kumar-g/sf-test-bridge`);
} else if (cmd === 'extension') {
  // A stable folder for "Load unpacked": the npm cache moves and gets cleared. Only this
  // folder is replaced; the extension's ID is pinned by its manifest key, so it stays the same.
  const src = path.join(HERE, '..', '..', 'extension');
  const dest = process.env.BROWSER_BRIDGE_EXTENSION_DIR || path.join(os.homedir(), '.sf-test-bridge', 'extension');
  if (!fs.existsSync(path.join(src, 'manifest.json'))) { console.error(`The extension is not in this install (${src}).`); process.exit(1); }
  const had = (() => { try { return JSON.parse(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8')).version; } catch { return null; } })();
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
  const v = JSON.parse(fs.readFileSync(path.join(src, 'manifest.json'), 'utf8')).version; // its own version, not the server's
  console.log(`Browser extension ${v} is in:\n  ${dest}\n`);
  if (had) {
    console.log(had === v ? 'It was already this version.' : `Updated from ${had}.`);
    console.log('Reload it: chrome://extensions (or edge://extensions) > SF Test Bridge > reload.');
  } else {
    console.log('Load it once:');
    console.log('  1. Open chrome://extensions (or edge://extensions).');
    console.log('  2. Turn on Developer mode.');
    console.log('  3. Click "Load unpacked" and choose the folder above.');
    console.log('\nAfter you update the package, run this again and reload the extension.');
  }
} else {
  await import('./cli.js');
}
