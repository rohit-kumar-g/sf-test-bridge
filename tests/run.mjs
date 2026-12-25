#!/usr/bin/env node
// Runs every tests/*.test.mjs, a few at a time (each uses its own port and temp folder).
//   node tests/run.mjs [filter]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const dir = fileURLToPath(new URL('.', import.meta.url));
const queue = fs.readdirSync(dir).filter((f) => f.endsWith('.test.mjs') && f.includes(process.argv[2] || ''));
const total = queue.length;
if (!total) { console.log('no tests match'); process.exit(1); }
const failed = [];
const t0 = Date.now();
const one = (f) => new Promise((done) => {
  const s = Date.now();
  let out = '';
  const p = spawn(process.execPath, [dir + f], { stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { out += d; });
  p.on('close', (code) => {
    console.log(`${code === 0 ? 'ok  ' : 'FAIL'} ${f} (${((Date.now() - s) / 1000).toFixed(1)}s)`);
    if (code !== 0) { failed.push(f); console.log(out.replace(/^/gm, '     ')); }
    done();
  });
});
await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) await one(queue.shift()); }));
console.log(`\n${total - failed.length}/${total} test files passed in ${((Date.now() - t0) / 1000).toFixed(1)}s${failed.length ? `; failed: ${failed.join(', ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
