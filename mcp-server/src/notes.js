// What one tool call reports about itself for the action log: time spent on
// screenshots, waits for an expected result, outcomes as counts. Kept per call,
// so calls that run at the same time do not mix.
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage();
export const withNotes = (fn) => { const notes = { phases: {} }; return store.run(notes, () => fn(notes)); };
export const note = (key, value) => { const n = store.getStore(); if (n) n[key] = value; };
export async function timed(phase, promise) {
  const t0 = Date.now();
  try { return await promise; } finally {
    const p = store.getStore()?.phases;
    if (p) p[phase] = (p[phase] || 0) + Date.now() - t0;
  }
}
// rows: [{result: 'passed' | 'failed' | ...}]
export const countResults = (rows) => ({ passed: rows.filter((r) => r.result === 'passed').length, failed: rows.filter((r) => r.result === 'failed').length, unchecked: rows.filter((r) => !/^(passed|failed)$/.test(r.result)).length });
