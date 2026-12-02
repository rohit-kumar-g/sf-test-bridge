// Start the local evidence dashboard (dashboard/server.js) if it is not
// running, and return its URL. Used by browser_evidence action=dashboard and
// the extension popup's "Dashboard" button (through the hub).
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EVIDENCE_ROOT } from './evidence.js';
import { plansRoot } from './plans.js';

export const DASHBOARD_PORT = Number(process.env.BROWSER_BRIDGE_DASHBOARD_PORT || 17380);
const DASHBOARD_JS = fileURLToPath(new URL('../../dashboard/server.js', import.meta.url));

const dashboardUp = () => new Promise((resolve) => {
  const req = http.get({ host: '127.0.0.1', port: DASHBOARD_PORT, path: '/api/health', timeout: 1500 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
  req.on('error', () => resolve(false));
  req.on('timeout', () => { req.destroy(); resolve(false); });
});

// Start it detached (it outlives this process) unless it already runs.
export async function ensureDashboard() {
  if (!(await dashboardUp())) {
    spawn(process.execPath, [DASHBOARD_JS], { detached: true, stdio: 'ignore', env: { ...process.env, BROWSER_BRIDGE_EVIDENCE_DIR: EVIDENCE_ROOT, BROWSER_BRIDGE_PLANS_DIR: plansRoot() } }).unref();
    for (let i = 0; i < 20 && !(await dashboardUp()); i++) await new Promise((r) => setTimeout(r, 250));
  }
  return `http://127.0.0.1:${DASHBOARD_PORT}`;
}
