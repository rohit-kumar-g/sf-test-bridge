#!/usr/bin/env node
// Used by tests/plans.test.mjs: one of several processes adding cases to the
// same evidence run at the same time.   node evidence-writer.mjs <tag> <count>
const { EvidenceRun } = await import('../../mcp-server/src/evidence.js');
const [tag, count] = process.argv.slice(2);
for (let i = 0; i < Number(count); i++) {
  const run = EvidenceRun.open({ project: 'par', run: 'parallel' });
  const c = run.startCase(`${tag} case ${i}`);
  c.addStep({ n: 1, action: 'navigate', status: 'passed' });
  c.finish('passed');
}
