#!/usr/bin/env node
// Checks the npm package before it is published (npm publish runs it: prepublishOnly),
// and in CI:
// - one version in package.json and mcp-server/package.json; the extension has its own, in the line the server accepts
// - the same dependencies in both package.json files
// - every packed file is tracked by git: nothing local (logs, evidence, org data) can slip in
// - the files the package needs are there, and the test and work folders are not
//   node tools/check-package.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
const problems = [];

const root = read('package.json');
const server = read('mcp-server/package.json');
const manifest = read('extension/manifest.json');
if (root.version !== server.version) problems.push(`versions differ: package.json ${root.version}, mcp-server/package.json ${server.version}`);
const line = fs.readFileSync(path.join(ROOT, 'mcp-server/src/doctor.js'), 'utf8').match(/EXTENSION_LINE = '([^']+)'/)?.[1];
if (!line || !manifest.version.startsWith(`${line}.`)) problems.push(`the server accepts extension ${line}.x, but extension/manifest.json is ${manifest.version}`);
if (JSON.stringify(root.dependencies) !== JSON.stringify(server.dependencies)) {
  problems.push('dependencies differ between package.json and mcp-server/package.json');
}

const run = (cmd) => execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 });
const [pack] = JSON.parse(run('npm pack --dry-run --json --ignore-scripts'));
const packed = pack.files.map((f) => f.path.replace(/\\/g, '/'));
const tracked = new Set(run('git ls-files').split('\n').filter(Boolean));
const untracked = packed.filter((f) => f !== 'package.json' && !tracked.has(f));
if (untracked.length) problems.push(`not tracked by git, would be published: ${untracked.join(', ')}`);

const needed = ['package.json', 'README.md', 'LICENSE', 'mcp-server/package.json', 'mcp-server/src/bin.js', 'mcp-server/src/index.js', 'mcp-server/src/tools.json',
  ...['core', 'sf', 'plan', 'guided', 'free'].map((n) => `mcp-server/src/instructions/${n}.md`), 'extension/manifest.json', 'extension/sitepolicy.js', 'extension/planmode.js', 'extension/foreignframes.js', 'mcp-server/src/plans.js', 'mcp-server/src/dashboard.js', 'dashboard/server.js'];
for (const f of needed) if (!packed.includes(f)) problems.push(`missing from the package: ${f}`);
const forbidden = /^(tests|runs|logs|evidence|prompts|salesforce|scripts|tools|\.github|\.claude|\.vscode)\/|^mcp-server\/(logs|node_modules)\/|\.log$/;
const leaked = packed.filter((f) => forbidden.test(f));
if (leaked.length) problems.push(`must not be published: ${leaked.join(', ')}`);

if (problems.length) {
  console.error(`Package check failed:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log(`Package check passed: ${pack.name}@${pack.version}, ${packed.length} files, ${(pack.size / 1024).toFixed(0)} kB packed.`);
