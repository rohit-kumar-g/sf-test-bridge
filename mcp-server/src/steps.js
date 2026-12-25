// browser_steps: run an ordered list of browser actions in one call.
//
// Each step is { action, ...params, expect? }. Actions: navigate, click, fill,
// record_action, path, wait_for, get_text, press_key, dialog, type, options.
// Runs stop at the first failing step. The result is one compact text line per
// step plus a final PASS/FAIL line, so a whole test case costs one tool call.
//
// expect (all optional, substrings, case-insensitive):
//   toast       - a toast/alert shown during or after the step
//   error       - an error the step must produce: thrown error, field error,
//                 validation message or error toast (the step then PASSES)
//   fieldError  - an inline field error / field-level fill error
//   text        - text on the page after the step (waits up to expect.timeoutMs, default 5000)
//   textGone    - text no longer on the page
//   url         - the URL contains this
//   outcome     - the step's outcome (e.g. "stage changed", "saved", "modal closed")
//   current     - path: the current stage after the step
//
// Old alerts: Salesforce error toasts and popovers stay on screen across
// actions. Every action stamps the alerts already visible; its result lists
// only alerts it produced (`alerts`) and the rest as `staleAlerts`. error and
// toast expectations count only this step's alerts, or for error a save
// response from the server sent during the step (works even when the same
// error re-appears in the same element). Before an acting step with
// expect.error / expect.toast, open toasts and error popovers are closed first
// (step option dismissAlerts: false keeps them; true closes them for any
// acting step). wait_for / expect.text ignore text that is only in an old
// alert (step option allowStale: true accepts it).

import { EvidenceRun, EVIDENCE_MODE, shown as shownPath } from './evidence.js';
import { timed } from './notes.js';

const shown = (c) => shownPath(c, '');

const ACTIONS = {
  navigate: { method: 'navigate', timeoutMs: 90_000 },
  click: { method: 'click', timeoutMs: 60_000 },
  fill: { method: 'fill', timeoutMs: 180_000 },
  record_action: { method: 'recordAction', timeoutMs: 60_000 },
  path: { method: 'path', timeoutMs: 180_000 },
  wait_for: { method: 'waitFor', timeoutMs: (a) => Math.min(a.timeoutMs || 15_000, 120_000) + 15_000 },
  get_text: { method: 'getText', timeoutMs: 180_000 },
  press_key: { method: 'key', timeoutMs: 60_000 },
  dialog: { method: 'dialog', timeoutMs: 30_000 },
  type: { method: 'type', timeoutMs: 60_000 },
  options: { method: 'options', timeoutMs: 60_000 },
};
export const STEP_ACTION_NAMES = Object.keys(ACTIONS);
// Steps that act on the page (and can produce a new error or toast).
const ACTING = new Set(['click', 'fill', 'record_action', 'path', 'press_key', 'type']);

// Errors where the command could not act at all (worth one more try in a plan
// run): the target was not there yet, or the page did not answer in time.
const RETRYABLE = /not found|no (element|match|field|button)|could not find|timed out|timeout|no progress|did not answer|unresponsive|not visible|covered|not ready|detached|stopped while/i;

const has = (hay, needle) => String(hay ?? '').toLowerCase().includes(String(needle).toLowerCase());
const short = (s, n = 160) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };

// Every message a step produced that could be an error or a toast.
function messagesOf(r) {
  if (!r || typeof r !== 'object') return [];
  const out = [...(r.alerts || [])];
  for (const f of r.fields || []) if (f.error) out.push(f.error);
  if (r.outcome) out.push(r.outcome);
  if (r.submitted?.outcome) out.push(r.submitted.outcome);
  return out;
}
function fieldErrorsOf(r) {
  if (!r || typeof r !== 'object') return [];
  return [...(r.fields || []).filter((f) => f.error).map((f) => f.error), ...(r.alerts || [])];
}

function summarize(action, r) {
  if (r == null) return '';
  if (typeof r === 'string') return short(r, 300);
  const parts = [];
  switch (action) {
    case 'navigate':
      parts.push(`${short(r.title, 60)} ${String(r.url || '').replace(/^https?:\/\/[^/]+/, '')}`);
      if (r.note) parts.push(r.note);
      break;
    case 'click':
      parts.push(`clicked ${r.clicked}${r.via ? ` via ${r.via}` : ''}`);
      if (r.outcome) parts.push(r.outcome);
      if (r.ambiguous) parts.push(r.ambiguous);
      break;
    case 'fill':
      parts.push((r.fields || []).map((f) => (f.error ? `${f.label}: ERROR ${f.error}` : `${f.label}=${short(f.value, 50)} (${f.kind}${f.inlineEdit ? ', inline edit' : ''}${f.via ? `, ${f.via}` : ''})${f.ambiguous ? ` [${f.ambiguous}]` : f.note ? ` [${f.note}]` : ''}`)).join('; '));
      if (r.submitted) parts.push(`submitted ${r.submitted.button}: ${r.submitted.outcome || 'clicked'}`);
      if (r.note) parts.push(r.note);
      break;
    case 'record_action':
      parts.push(`${r.action} via ${r.via}`);
      break;
    case 'path':
      if (r.outcome) parts.push(`${r.clicked}: ${r.outcome}`);
      parts.push(`current: ${r.current}${r.selected && r.selected !== r.current ? `, selected: ${r.selected}` : ''}`);
      if (r.keyFields) parts.push(`key fields: ${r.keyFields.join('; ')}`);
      if (r.fields) parts.push((r.fields || []).map((f) => (f.error ? `${f.label}: ERROR ${f.error}` : `${f.label}=${short(f.value, 40)}`)).join('; '));
      if (r.submitted) parts.push(`submitted: ${r.submitted.outcome || 'clicked'}`);
      if (r.editable) parts.push(`editable: ${r.editable.join(', ')}`);
      break;
    case 'wait_for':
      parts.push(`ok after ${r.waitedMs}ms`);
      break;
    case 'get_text':
      parts.push(`"${short(r.text, r.__max || 600)}"`);
      break;
    case 'options':
      parts.push(optionsText(r).replace(/\n/g, '; '));
      break;
    default:
      for (const k of ['pressed', 'typedInto', 'handled', 'value']) if (r[k] != null) parts.push(`${k}: ${short(JSON.stringify(r[k]), 80)}`);
  }
  if (r.saved) parts.push(`server saved ${r.saved.object} ${r.saved.id}`);
  if (r.windowNote) parts.push(r.windowNote);
  if (r.alerts?.length) parts.push(`alerts: ${r.alerts.map((a) => `"${short(a, 140)}"`).join(', ')}`);
  if (r.staleAlerts?.length) parts.push(`old alerts ignored: ${r.staleAlerts.length}`);
  if (r.openModal) parts.push(`modal: ${r.openModal}`);
  if (r.dialog) parts.push(`JS dialog: ${r.dialog.type}`);
  if (r.failedRequests?.length) parts.push(`${r.failedRequests.length} failed request(s)`);
  if (r.debugger) parts.push(r.debugger);
  return parts.filter(Boolean).join(' | ');
}

// Where this call's evidence goes. `evidence`: false = none; true / omitted =
// default mode (BROWSER_BRIDGE_EVIDENCE: steps | failures | off); or
// {project, run, case, mode, description}. Each runSteps call is one test case.
function openEvidence(evidence, steps) {
  if (evidence === false) return null;
  const o = evidence && typeof evidence === 'object' ? evidence : {};
  const mode = (o.mode || EVIDENCE_MODE).toLowerCase();
  if (mode === 'off') return null;
  const run = EvidenceRun.open({ project: o.project, run: o.run, title: o.runTitle, description: o.runDescription });
  const title = o.case || steps.map((s) => s.name).filter(Boolean).slice(0, 3).join(' / ') || `browser_steps ${new Date().toISOString().slice(11, 19)}`;
  return { mode, case: run.startCase(title, { description: o.description || '' }) };
}

// Keys only the server sets (e.g. __plan, which lets a planned step run in plan
// mode): never taken from a caller's step.
const stripInternal = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !k.startsWith('__')));
// What the step after a page load needs on that page, so the load can end as
// soon as it is there (extension: nextReady). null: wait for the whole page.
function nextNeeds(s) {
  if (!s || s.ref || s.tabId != null) return null;
  if (s.action === 'wait_for') return s.text || s.selector ? { wait: true } : null;
  if (s.action === 'fill') { const f = s.fields?.[0] || s; return f.label ? { label: f.label, scope: s.scope, frame: s.frame } : s.submit ? { text: s.submit, scope: s.scope, frame: s.frame } : null; }
  if (s.action === 'record_action') return { header: true };
  if (s.action === 'click' && (s.text || s.selector)) return Object.fromEntries(['text', 'selector', 'exact', 'role', 'scope', 'within', 'index', 'frame'].filter((k) => s[k] != null).map((k) => [k, s[k]]));
  return null;
}
// The step never reached a page: nothing to keep as evidence.
const NO_TAB_ERROR = /no controlled tab|has no tab yet/i;
const NOTHING_DONE = /no controlled tab|has no tab yet|extension is not connected/i;
// Step fields that belong to the plan / report, not to the browser command.
const STEP_META = ['action', 'expect', 'name', 'evidence', 'expected', 'save', 'stepTitle'];

// request(method, params, timeoutMs) -> result; log(stepAction, params, ok, resultOrMessage)
// Options used by the plan runner (plans.js), not by the browser_steps tool:
//   evidenceCase      an EvidenceCase to record into (instead of opening one)
//   evidenceMode      steps | failures | off, with evidenceCase
//   finishCase        false: leave the case status to the caller
//   prepare(step, i)  the step to run (placeholders resolved), called just before it runs
//   after(step, i)    after a passing step: a problem text fails the step (e.g. no record to save)
//   stepInfo(i)       extra fields stored with step i (planned stepNo, expected text, cleanup)
//   retryActionErrors when the browser command itself throws (element not found,
//                     timeout, page not answering), run it once more after 2 s;
//                     a wrong result (an expectation not met) is never retried
//   continueOnFail    run the remaining steps after a failure (cleanup)
// Dropdown values as text: "Rating: --None-- (selected) | Hot | Warm". References only while the dropdown is open.
export function optionsText(r) {
  const one = (f) => `${f.label || f.field}: ${f.error ? `NOT READ (${f.error})` : (f.options || []).map((o) => `${o.name}${f.open && o.ref ? ` [${o.ref}]` : ''}${o.selected ? ' (selected)' : ''}`).join(' | ') || '(no options shown)'}${f.open ? ' (dropdown still open)' : ''}`;
  return (r.fields || [r]).map(one).join('\n');
}
export async function runSteps(request, { steps, tabId, evidence, evidenceCase, evidenceMode, finishCase = true, prepare, after, stepInfo, retryActionErrors = false, continueOnFail = false } = {}, log = () => {}) {
  if (!Array.isArray(steps) || !steps.length) throw new Error('steps must be a non-empty array of {action, ...}');
  steps = steps.map(stripInternal);
  const lines = [];
  const t0 = Date.now();
  let failedAt = null;
  // our own case is created by the first step worth recording, never before
  let ev = evidenceCase ? { mode: String(evidenceMode || EVIDENCE_MODE).toLowerCase(), case: evidenceCase } : null;
  let shots = 0;
  let retries = 0;
  // where the case began, so it can be replayed as a plan (plans.js fromRun)
  let startUrl = null;
  if (!evidenceCase && evidence !== false && steps[0].action !== 'navigate') {
    const tabs = await request('tabs', {}, 10_000).catch(() => null);
    const st = Array.isArray(tabs) && tabs.length > 1 && tabId == null ? await request('status', { __waitMs: 0 }, 10_000).catch(() => null) : null;
    if (Array.isArray(tabs)) startUrl = (tabs.find((t) => t.tabId === (tabId ?? st?.lastTabId)) || (tabs.length === 1 ? tabs[0] : null))?.url || null;
  }
  // Store one step (and its screenshots) in the evidence case.
  const record = async (i, stepName, action, ok, secs, line, extra) => {
    if (!ev && !(!ok && NOTHING_DONE.test(extra.error || ''))) {
      ev = openEvidence(evidence, steps);
      if (ev) { ev.case.t0 = t0; ev.case.data.startedAt = new Date(t0).toISOString(); if (startUrl) ev.case.data.startUrl = startUrl; } // the case began with the call
    }
    if (!ev) return;
    const st = steps[i];
    // off (plan runs only): the steps are recorded, without screenshots
    const want = ev.mode !== 'off' && st.evidence !== false && (ev.mode === 'steps' || !ok || st.evidence === true);
    const exp = st.expect ? Object.entries(st.expect).filter(([k]) => k !== 'timeoutMs').map(([k, v]) => `${k} "${v}"`).join(', ') : '';
    const caption = `#${i + 1} ${ok ? 'PASS' : 'FAIL'} ${stepName ? `${stepName} - ` : ''}${action}${exp ? ` | expect ${exp}` : ''}`;
    const tab = st.tabId ?? tabId;
    const sn = ev.case.data.steps.length + 1; // a plan case also holds its cleanup steps
    let shot = null;
    let detail = null;
    const c0 = Date.now();
    if (want) {
      shot = await ev.case.capture(request, { n: sn, status: ok ? 'pass' : 'fail', caption, tabId: tab });
      if (!ok) detail = await ev.case.capture(request, { n: sn, status: 'fail', caption: `${caption} (first error in view)`, detail: true, tabId: tab });
    }
    if (shot?.file) shots++;
    if (detail?.file) shots++;
    ev.case.addStep({
      n: sn, name: stepName || '', action, status: ok ? 'passed' : 'failed', durationMs: Math.round(Number(secs) * 1000),
      line, params: Object.fromEntries(Object.entries(st).filter(([k]) => !STEP_META.includes(k) && k !== 'tabId')),
      expect: st.expect, ...(st.stepTitle ? { stepTitle: st.stepTitle } : {}), ...(stepInfo ? stepInfo(i) : {}), ...extra,
      screenshot: shot?.file || null, detail: detail?.file || null, url: shot?.url || null,
      marked: shot?.marked || null, captureError: shot?.error || null, ...(want ? { captureMs: Date.now() - c0 } : {}),
    });
  };
  for (let i = 0; i < steps.length; i++) {
    if (prepare) {
      try { steps[i] = stripInternal(await prepare(steps[i], i)); } catch (e) {
        lines.push(`#${i + 1} FAIL ${steps[i].name ? `${steps[i].name}: ` : ''}${steps[i].action}: ${e.message}`);
        await record(i, steps[i].name, steps[i].action, false, '0', lines[lines.length - 1], { error: e.message });
        failedAt ??= i + 1;
        if (continueOnFail) continue;
        break;
      }
    }
    const { action, expect = {}, evidence: _ev, expected: _x, save: _s, stepTitle: _t, ...params } = steps[i];
    const n = `#${i + 1}`;
    const def = ACTIONS[action];
    if (!def) {
      lines.push(`${n} FAIL ${action}: unknown action (use ${STEP_ACTION_NAMES.join(', ')})`);
      await record(i, params.name, action, false, '0', lines[lines.length - 1], { error: 'unknown action' });
      failedAt ??= i + 1;
      if (continueOnFail) continue;
      break;
    }
    // A step description can go in `name` (shown in the result line).
    const stepName = params.name || '';
    const name = stepName ? `${stepName}: ` : '';
    delete params.name;
    if (tabId != null && params.tabId == null) params.tabId = tabId;
    // browser_path has its own `action` (read/select/mark/editKeyFields): in a
    // step it is given as `do`, because `action` names the step type.
    if (action === 'path' && params.do) { params.action = params.do; delete params.do; }
    if (action === 'navigate' && !steps[i].expect) {
      const next = nextNeeds(steps[i + 1]);
      if (next) params.__next = next;
    }
    const timeoutMs = typeof def.timeoutMs === 'function' ? def.timeoutMs(params) : def.timeoutMs;
    const s0 = Date.now();
    const dismissOpt = params.dismissAlerts;
    delete params.dismissAlerts;
    const allowStale = !!params.allowStale;
    if (action !== 'wait_for') delete params.allowStale;
    const acting = ACTING.has(action);
    // Start clean: close old toasts / error popovers before an acting step
    // that expects an error or toast.
    let dismissed = 0;
    if (acting && (dismissOpt === true || (dismissOpt !== false && (expect.error || expect.toast)))) {
      dismissed = (await request('dismissAlerts', { tabId: params.tabId }, 20_000).catch(() => null))?.closed || 0;
    }
    // Network position, to check the server's answer to this step's save.
    const net = acting && expect.error ? await request('netMark', { tabId: params.tabId }, 10_000).catch(() => null) : null;
    let r = null;
    let err = null;
    let firstError = null;
    for (let attempt = 0; ; attempt++) {
      const a0 = Date.now();
      try {
        r = await request(def.method, params, timeoutMs).catch((e) => {
          // no tab yet: the first step opens one
          if (action !== 'navigate' || !params.url || params.tabId != null || !NO_TAB_ERROR.test(e.message)) throw e;
          return request('open', { url: params.url, where: params.where, __next: params.__next }, 90_000);
        });
        log(action, params, true, r, Date.now() - a0);
        err = null;
      } catch (e) {
        err = e.message;
        log(action, params, false, err, Date.now() - a0);
      }
      // one retry when the command could not act (not for refusals or wrong results)
      // never repeat an action Salesforce may still be working on (a second Save)
      if (!err || !retryActionErrors || attempt || expect.error || !RETRYABLE.test(err) || /still busy after/.test(err)) break;
      firstError = err;
      retries++;
      await new Promise((res) => setTimeout(res, 2000));
    }
    if (r && action === 'get_text') r.__max = params.maxChars && params.maxChars < 2000 ? params.maxChars : 600;
    const problems = [];
    const msgs = messagesOf(r);
    const stale = r && typeof r === 'object' ? r.staleAlerts || [] : [];
    const staleNote = (want) => (!allowStale && has(stale.join(' \n '), want) ? ': it is on screen only in an old alert left from an earlier action; this step did not produce it' : '');
    let server = null;
    let errorSource = null;
    // what counts as failure without expectations
    if (expect.error) {
      const onPage = has([err, ...msgs].join(' \n '), expect.error) || (allowStale && has(stale.join(' \n '), expect.error));
      if (net?.captured) server = await request('serverMessages', { tabId: params.tabId, sinceSeq: net.netSeq, text: expect.error }, 30_000).catch(() => null);
      if (server?.matched) errorSource = onPage ? 'server response and page' : 'server response';
      else if (onPage) errorSource = has((r?.reusedAlerts || []).join(' \n '), expect.error) ? 'page (re-rendered alert)' : 'page';
      if (!errorSource) {
        const sn = staleNote(expect.error);
        problems.push(`expected error "${expect.error}"${sn || (err ? `, got: ${err}` : msgs.length ? `, got: ${msgs.map((m) => short(m, 120)).join(' / ')}` : ', but the step succeeded with no error')}`);
      }
    } else if (err) {
      problems.push(err);
    } else {
      const fieldErr = (r?.fields || []).find((f) => f.error);
      if (fieldErr && !expect.fieldError) problems.push(`field "${fieldErr.label}": ${fieldErr.error}`);
      const oc = r?.submitted?.outcome || (action === 'path' ? r?.outcome : null) || (action === 'click' ? r?.outcome : null);
      if (oc && /error shown|still open|still editing|no change/.test(oc) && !expect.outcome && !expect.fieldError) problems.push(`outcome: ${oc}${r.alerts?.length ? ` (${r.alerts.map((a) => short(a, 120)).join(' / ')})` : ''}`);
    }
    if (!err || expect.error) {
      if (expect.toast && !has(msgs.join(' \n '), expect.toast) && !(allowStale && has(stale.join(' \n '), expect.toast))) problems.push(`expected toast "${expect.toast}"${staleNote(expect.toast) || `; alerts: ${(r?.alerts || []).map((a) => short(a, 100)).join(' / ') || 'none'}`}${r?.saved ? ` (the toast was not seen, but the server confirms the save: ${r.saved.object} ${r.saved.id})` : ''}`);
      if (expect.fieldError && !has(fieldErrorsOf(r).join(' \n '), expect.fieldError)) problems.push(`expected field error "${expect.fieldError}"; got: ${fieldErrorsOf(r).map((a) => short(a, 100)).join(' / ') || 'none'}`);
      if (expect.outcome && !has(`${r?.outcome || ''} ${r?.submitted?.outcome || ''}`, expect.outcome)) problems.push(`expected outcome "${expect.outcome}", got "${r?.submitted?.outcome || r?.outcome || 'none'}"`);
      if (expect.current && !has(r?.current, expect.current)) problems.push(`expected current stage "${expect.current}", got "${r?.current}"`);
      if (expect.url && !has(r?.url, expect.url)) {
        const st = await request('tabs', {}, 10_000).catch(() => []);
        const t = (st || []).find((x) => x.tabId === (params.tabId ?? r?.tabId)) || st?.[0];
        if (!has(t?.url, expect.url)) problems.push(`expected url to contain "${expect.url}", got ${t?.url || r?.url}`);
      }
      if (expect.text) {
        if (!(action === 'get_text' && has(r?.text, expect.text))) {
          const res = await timed('waiting for the expected result', request('waitFor', { tabId: params.tabId, text: expect.text, allowStale, timeoutMs: expect.timeoutMs ?? 5000 }, (expect.timeoutMs ?? 5000) + 15_000)).then(() => null, (e) => e.message || 'not found');
          if (res) problems.push(`expected text "${expect.text}" on the page${/old alert/.test(res) ? ' (found only in an old alert left from an earlier action)' : ''}`);
        }
      }
      if (expect.textGone) {
        const ok = await timed('waiting for the expected result', request('waitFor', { tabId: params.tabId, textGone: expect.textGone, timeoutMs: expect.timeoutMs ?? 5000 }, (expect.timeoutMs ?? 5000) + 15_000)).then(() => true, () => false);
        if (!ok) problems.push(`expected text "${expect.textGone}" to be gone`);
      }
    }
    const secsN = ((Date.now() - s0) / 1000).toFixed(1);
    const secs = `${secsN}s`;
    const summary = err ? (expect.error ? `failed as expected: ${short(err, 300)}` : '') : summarize(action, r);
    const unchecked = net && !net.captured ? `server reply not checked (${net.note || 'the debugger is not attached'})` : '';
    const body = [dismissed ? `closed ${dismissed} old alert(s) first` : '', summary, errorSource ? `error from: ${errorSource}` : '', unchecked].filter(Boolean).join(' | ');
    const extra = {
      error: problems.length ? problems.join('; ') : null, alerts: r?.alerts || [], result: body || null,
      ...(r?.saved ? { saved: r.saved } : {}),
      ...(stale.length ? { staleAlerts: stale } : {}),
      ...(r?.reusedAlerts?.length ? { reusedAlerts: r.reusedAlerts } : {}),
      ...(server?.errors?.length ? { serverErrors: server.errors } : {}),
      ...(errorSource ? { errorSource } : {}),
      ...(dismissed ? { dismissedAlerts: dismissed } : {}),
    };
    if (!problems.length && after) {
      const p = await after(steps[i], i, r);
      if (p) problems.push(p);
    }
    if (firstError) {
      extra.retried = true;
      extra.firstError = firstError;
    }
    const retryNote = firstError ? ` [retried once; first try: ${short(firstError, 120)}]` : '';
    if (problems.length) {
      extra.error = problems.join('; ');
      lines.push(`${n} FAIL ${name}${action} (${secs}): ${problems.join('; ')}${body ? ` || ${body}` : ''}${retryNote}`);
      await record(i, stepName, action, false, secsN, lines[lines.length - 1], extra);
      failedAt ??= i + 1;
      if (continueOnFail) continue;
      break;
    }
    lines.push(`${n} PASS ${name}${action} (${secs})${body ? `: ${body}` : ''}${retryNote}`);
    await record(i, stepName, action, true, secsN, lines[lines.length - 1], extra);
  }
  const total = `${((Date.now() - t0) / 1000).toFixed(1)}s`;
  const failLine = [...lines].reverse().find((l) => /^#\d+ FAIL /.test(l));
  lines.push(failedAt
    ? `FAIL at step ${failedAt}/${steps.length} (${total}); ${continueOnFail ? 'the other steps still ran' : 'steps after it were not run'}`
    : `PASS ${steps.length}/${steps.length} steps (${total})`);
  if (ev && finishCase) {
    ev.case.finish(failedAt ? 'failed' : 'passed', failedAt ? failLine : undefined);
    // only the folder goes back to Claude, never the images
    lines.push(`Evidence: ${shown(ev.case)} (${shots} screenshot${shots === 1 ? '' : 's'}; case.json)`);
  }
  return { ok: !failedAt, failedAt, retries, text: lines.join('\n'), evidenceDir: ev ? ev.case.dir : null };
}
