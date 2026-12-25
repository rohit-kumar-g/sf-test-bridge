// Test evidence dashboard: runs -> cases -> steps with annotated screenshots.
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const app = $('#app');
  const STATUSES = ['passed', 'failed', 'blocked', 'retest', 'untested'];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const enc = encodeURIComponent;
  // a guided run has no pass or fail: the user did the steps, or not
  const GUIDED = { passed: 'done', blocked: 'stopped', untested: 'not finished' };
  const word = (st, g) => (g && GUIDED[st]) || st;
  const chip = (st, small, g) => `<span class="chip ${small ? 'small ' : ''}s-${esc(st)}">${esc(word(st, g))}</span>`;
  const dur = (ms) => (!ms ? '' : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);
  const when = (iso) => (iso ? new Date(iso).toLocaleString() : '');
  const color = (st) => `var(--${st})`;
  const bar = (t) => {
    const total = STATUSES.reduce((a, s) => a + (t[s] || 0), 0) || 1;
    return `<div class="bar" title="${STATUSES.map((s) => `${s}: ${t[s] || 0}`).join(', ')}">${STATUSES.map((s) => (t[s] ? `<i style="width:${(t[s] / total) * 100}%;background:${color(s)}"></i>` : '')).join('')}</div>`;
  };
  // An answer that arrives after the user went to another page is dropped (never
  // resolves), so a slow page cannot draw over the one on screen.
  let page = 0;
  const api = async (p) => {
    const on = page;
    let out; let err;
    try {
      const r = await fetch(`/api/${p}`);
      out = await r.json().catch(() => ({}));
      if (!r.ok) err = new Error(out.error || r.statusText);
    } catch (e) { err = e; }
    if (on !== page) return new Promise(() => {});
    if (err) throw err;
    return out;
  };
  const CMP = { regression: ['newly failing', 'failed'], fixed: ['fixed', 'passed'], stillFailing: ['still failing', 'blocked'], flaky: ['flaky', 'retest'], newCase: ['new case', 'untested'], removed: ['not in this version', 'untested'] };
  const cmpTag = (k) => (k && CMP[k] ? `<span class="chip small s-${CMP[k][1]}" title="compared with the previous run of the plan">${esc(CMP[k][0])}</span>` : '');
  const planTag = (pl) => (pl ? `<span class="tag" title="plan run: fixed steps, run as saved">plan ${esc(pl.id)} v${esc(pl.version)}${pl.trial ? ' · trial' : ''}</span>` : '');
  const crumbs = (items) => {
    $('#crumbs').innerHTML = items.map(([label, href]) => (href ? `<a href="${href}">${esc(label)}</a>` : `<span>${esc(label)}</span>`)).join('<span class="sep">/</span>');
  };

  // Refs and labels meant for the agent, left out of what people read.
  const plain = (t) => String(t || '').replace(/ \((?:f\d+)?e\d+\)/g, '').replace(/\bmodal: /g, 'window: ').replace(/Press Control \+ F6[^"|]*/g, '');
  const ago = (iso) => {
    const m = Math.round((Date.now() - Date.parse(iso)) / 60_000);
    return !iso ? '' : m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : new Date(iso).toLocaleDateString();
  };
  const top = (nav, path, items = []) => {
    crumbs(items);
    $('#root').title = `Stored in ${path || ''}`;
    $('#root').textContent = path || '';
    document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('on', a.dataset.nav === nav));
  };

  // ---------- runs (home) ----------
  const look = { q: '', status: '', open: new Set(), unfold: new Set(), y: 0, last: null }; // kept while the page is open
  const PER_GROUP = 8;
  // Today, Yesterday, Last 7 days, then the month.
  const period = (iso) => {
    const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const d = new Date(iso);
    if (!iso || Number.isNaN(d.getTime())) return 'No date';
    const days = Math.round((day(new Date()) - day(d)) / 86_400_000);
    return days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : days < 7 ? 'Last 7 days' : d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  };
  // Runs of the same test in one org and period are one row: the newest, the others on demand.
  const fold = (runs) => {
    const rows = new Map();
    for (const r of runs) {
      const key = [r.org, period(r.lastAt), r.plan ? `plan ${r.project}/${r.plan.id}` : r.title.replace(/ \(\+\d+ more\)$/, '').toLowerCase()].join('|');
      if (rows.has(key)) rows.get(key).runs.push(r); else rows.set(key, { key, period: period(r.lastAt), runs: [r] });
    }
    return [...rows.values()];
  };
  const matches = (r) => {
    const q = look.q.trim().toLowerCase();
    return (!look.status || r.result === look.status) && (!q || `${r.title} ${r.id} ${r.project} ${r.org || ''} ${r.description || ''} ${r.failure || ''}`.toLowerCase().includes(q));
  };
  const guidedText = (g) => `${g.done} of ${g.steps} step${g.steps === 1 ? '' : 's'} done`;
  let seen = ''; // the list on screen
  const stamp = (runs) => runs.map((r) => `${r.project}/${r.id} ${r.lastAt} ${r.result} ${r.checks} ${r.guided?.done || 0}/${r.guided?.steps || 0}`).join();
  // Test runs, or (guided) what the user was shown and did.
  async function runsView(guided = false) {
    const { runs: all, root } = await api('runs');
    seen = stamp(all);
    const runs = all.filter((r) => !!r.guided === guided);
    if (look.guided !== guided) Object.assign(look, { guided, status: '', q: '' });
    top(guided ? 'guided' : 'runs', root);
    if (!runs.length) {
      app.innerHTML = `<div class="panel empty">${guided ? 'No guided steps yet. In guided mode Claude shows you where to click; each step appears here with its picture.' : 'No test runs yet. They appear here as soon as Claude tests something.'}</div>`;
      return;
    }
    const count = (s) => runs.filter((r) => r.result === s).length;
    app.innerHTML = `<h1>${guided ? 'Guided steps' : 'Recent runs'}</h1>
      <div class="filters" role="group" aria-label="Filter by result"><button data-s="">All (${runs.length})</button>${STATUSES.filter(count).map((s) => `<button data-s="${s}">${word(s, guided)} (${count(s)})</button>`).join('')}
        <input type="search" placeholder="${guided ? 'Search steps, orgs' : 'Search tests, orgs, errors'}" aria-label="Search runs" value="${esc(look.q)}"></div><div id="groups"></div>`;
    const row = (r, f, kid) => {
      const href = `#/run/${enc(r.project)}/${enc(r.id)}`;
      const sub = r.result === 'failed' && r.failure ? `<div class="fail-text clip">${esc(plain(r.failure))}</div>`
        : r.guided ? `<div class="muted">${guidedText(r.guided)} · ${esc(r.project)}</div>`
        : `<div class="muted">${r.checks ? `${r.checks} check${r.checks > 1 ? 's' : ''}` : 'no expected results'}${r.open ? `, ${r.open} not checked` : ''}${r.cases > 1 ? ` · ${r.cases} cases` : ''}${r.created ? ` · ${r.created} record${r.created > 1 ? 's' : ''} created` : ''} · ${esc(r.project)}</div>`;
      const more = f && f.runs.length > 1 ? `<button class="fold" data-k="${esc(f.key)}" aria-expanded="${look.unfold.has(f.key)}">${look.unfold.has(f.key) ? '▾' : '▸'} ${f.runs.length - 1} earlier run${f.runs.length > 2 ? 's' : ''}<span class="dots" aria-hidden="true">${f.runs.slice(1, 13).map((x) => `<i class="s-${esc(x.result)}" title="${esc(x.result)}, ${esc(ago(x.lastAt))}"></i>`).join('')}</span></button>` : '';
      const pic = r.shot ? `<img loading="lazy" alt="" src="/files/${enc(r.project)}/${enc(r.id)}/${r.shot.split('/').map(enc).join('/')}">` : '';
      return `<tr class="click${kid ? ' kid' : ''}${look.last === `${r.project}/${r.id}` ? ' last' : ''}" data-href="${href}"><td class="pic"><span>${pic}</span></td><td class="st">${chip(r.result, true, r.guided)}</td><td><a href="${href}">${esc(r.title)}</a> ${planTag(r.plan)}${sub}${more}</td>
        <td class="num" title="${esc(when(r.lastAt))}">${esc(ago(r.lastAt))}</td><td class="num hide-sm">${dur(r.durationMs)}</td></tr>`;
    };
    const draw = () => {
      const q = look.q.trim();
      const list = runs.filter(matches);
      const groups = new Map(); // newest first, so the org used last comes first
      for (const r of list) { const g = r.org || 'No org recorded'; groups.set(g, [...(groups.get(g) || []), r]); }
      $('#groups').innerHTML = [...groups].map(([p, rs]) => {
        const folds = fold(rs);
        const all = q || look.open.has(p) || folds.length <= PER_GROUP + 1;
        const rows = (all ? folds : folds.slice(0, PER_GROUP)).map((f, i, list) => `${i && list[i - 1].period === f.period ? '' : `${i ? '</tbody></table>' : ''}<h3 class="day">${esc(f.period)}</h3><table class="runs"><tbody>`}${row(f.runs[0], f)}${look.unfold.has(f.key) ? f.runs.slice(1).map((r) => row(r, null, true)).join('') : ''}`).join('');
        return `<h2>${esc(p)} <span class="muted">${rs.length}</span></h2><div class="panel">${rows}</tbody></table>${all ? '' : `<button class="more" data-p="${esc(p)}">Show ${folds.length - PER_GROUP} more</button>`}</div>`;
      }).join('') || '<div class="panel empty">No runs match.</div>';
      app.querySelectorAll('.filters button').forEach((b) => { b.classList.toggle('on', b.dataset.s === look.status); b.setAttribute('aria-pressed', b.dataset.s === look.status); });
      app.querySelectorAll('.more').forEach((b) => { b.onclick = () => { look.open.add(b.dataset.p); draw(); }; });
    };
    $('#groups').addEventListener('click', (e) => {
      const b = e.target.closest('.fold');
      if (!b) return;
      if (!look.unfold.delete(b.dataset.k)) look.unfold.add(b.dataset.k);
      draw();
      [...app.querySelectorAll('.fold')].find((x) => x.dataset.k === b.dataset.k)?.focus();
    });
    // back from a run that was folded away: show it
    const f = fold(runs.filter(matches)).find((x) => x.runs.slice(1).some((r) => `${r.project}/${r.id}` === look.last));
    if (f && look.fresh) look.unfold.add(f.key);
    look.fresh = false;
    app.querySelectorAll('.filters button').forEach((b) => { b.onclick = () => { look.status = b.dataset.s; draw(); }; });
    $('.filters input').oninput = (ev) => { look.q = ev.target.value; draw(); };
    draw();
  }

  // ---------- run: the list of steps, one step at a time beside it ----------
  // Two fingers on a touchpad (or the mouse wheel) over `el`: one swipe = one
  // move(1 | -1). The rest of the same swipe (it glides on) is ignored.
  // vertical(): whether up / down swipes count too, or scroll as usual.
  const onSwipe = (el, move, vertical = () => true) => {
    let sum = 0; let at = 0; let moved = 0; let before = 0; let resting = false;
    el.addEventListener('wheel', (e) => {
      if (e.ctrlKey) return; // pinch: zoom
      const side = Math.abs(e.deltaX) > Math.abs(e.deltaY);
      if (!side && !vertical()) return;
      e.preventDefault(); // also keeps a side swipe from leaving the page
      const d = (side ? e.deltaX : e.deltaY) * (e.deltaMode === 1 ? 33 : 1);
      const now = e.timeStamp; // when the fingers moved, not when a busy page got to it
      const size = Math.abs(d);
      if (now - at > 150) { sum = 0; resting = false; } // a new swipe
      // not gliding out: a second swipe right after, or a wheel turned on
      else if (resting && now - moved > 300 && (size > before * 1.6 + 8 || (size >= 80 && size >= before))) { sum = 0; resting = false; }
      at = now; before = size;
      if (resting) return;
      sum += d;
      if (Math.abs(sum) < 40) return;
      resting = true; moved = now;
      move(Math.sign(sum)); sum = 0;
    }, { passive: false });
  };
  let slide = null; // { step(n), run(n) } of the run page on screen
  const MARK = { passed: '✓', failed: '✕', blocked: '!', retest: '↻', untested: '–' };
  const mark = (st, checked = true) => `<i class="mark ${checked || st !== 'passed' ? `s-${esc(st)}` : 'nocheck'}" aria-hidden="true">${MARK[st] || '·'}</i>`;
  const callHtml = (c) => {
    const text = [c.error, c.result, c.alerts?.length && !/alerts:/.test(c.result || '') ? `alerts: ${c.alerts.join(' | ')}` : '', c.serverErrors?.length ? `server errors: ${c.serverErrors.join(' | ')}` : ''].filter(Boolean).join('\n');
    return `<li class="call ${c.status === 'failed' ? 'bad' : ''}"><div class="callhead"><b>${esc(c.name || '')}</b> <code>${esc(c.action)}</code> ${chip(c.status, true)}<span class="muted">${dur(c.durationMs)}${c.retried ? ' · retried once' : ''}</span></div>
      ${text ? `<div class="line">${esc(plain(text))}</div>` : ''}</li>`;
  };
  // Pictures of a step, and the one to show first: the failure, else the last.
  const picturesOf = (s, file) => {
    const pics = s.calls.flatMap((c) => [c.screenshot && { f: c.screenshot }, c.detail && { f: c.detail, close: true }].filter(Boolean)
      .map((im) => ({ src: file(im.f), bad: c.status === 'failed', label: `${c.name || c.action}${im.close ? ' (error in view)' : ''}`, cap: `${c.status} ${c.name || c.action}` })));
    const bad = pics.map((p) => p.bad).lastIndexOf(true);
    return { pics, first: bad >= 0 ? bad : pics.length - 1 };
  };
  const recordsHtml = (r) => {
    const rec = (x) => { const t = `${x.object} ${x.name || x.id}`; return x.url ? `<a href="${esc(x.url)}" target="_blank" rel="noreferrer">${esc(t)}</a>` : esc(t); };
    const line = (label, list) => (list.length ? `<div class="muted">${label}: ${list.slice(0, 3).map(rec).join(', ')}${list.length > 3 ? ` <details class="inline"><summary>and ${list.length - 3} more</summary>${list.slice(3).map(rec).join(', ')}</details>` : ''}</div>` : '');
    return line('Records created', r.records.filter((x) => x.created)) + line('Records changed', r.records.filter((x) => !x.created));
  };
  const checksText = (r) => {
    if (r.guided && !r.results) return `<b>${guidedText(r.guided)}</b> by the user`;
    if (r.results) {
      const n = (k) => r.results.filter((x) => x.result === k).length;
      return `<b>${n('passed')} of ${r.results.length}</b> checks passed${n('failed') ? `, <b>${n('failed')} failed</b>` : ''}${n('not checked') ? `, ${n('not checked')} not checked` : ''}`;
    }
    const ok = r.checks.filter((c) => c.status === 'passed').length;
    return r.checks.length ? `<b>${ok} of ${r.checks.length}</b> check${r.checks.length > 1 ? 's' : ''} passed` : 'No expected results were given, so nothing was checked';
  };
  // The agent's result table: failures first, long texts folded.
  const resultsHtml = (list) => {
    const order = ['failed', 'not checked', 'passed'];
    const saw = (t) => (t.length > 220 ? `<details><summary>${esc(t.slice(0, 160).replace(/\s\S*$/, ''))} …</summary>${esc(t)}</details>` : esc(t));
    return `<table class="results"><thead><tr><th>Result</th><th>Check</th><th>What was seen</th></tr></thead><tbody>${[...list].sort((a, b) => order.indexOf(a.result) - order.indexOf(b.result))
      .map((x) => `<tr><td><span class="chip small s-${x.result === 'not checked' ? 'untested' : esc(x.result)}">${esc(x.result)}</span></td><td>${esc(x.check)}</td><td>${saw(x.saw || '')}</td></tr>`).join('')}</tbody></table>`;
  };
  // Links to the runs before and after this one in the list, with its filter.
  async function runLinks(project, run, el) {
    let all = (await api('runs').catch(() => null))?.runs;
    if (!all || !el.isConnected) return;
    const kind = !!all.find((x) => x.project === project && x.id === run)?.guided;
    all = all.filter((x) => !!x.guided === kind); // tests and guided steps are separate lists
    const at = (list) => list.findIndex((x) => x.project === project && x.id === run);
    const org = all[at(all)]?.org;
    const same = all.filter((x) => x.org === org);
    let list = same.filter(matches);
    const filtered = at(list) >= 0 && list.length < same.length;
    if (at(list) < 0) list = same; // opened from elsewhere: the filter does not apply
    const n = at(list);
    if (n < 0 || list.length < 2) return;
    const link = (x, label, key) => (x ? `<a class="btn" data-replace href="#/run/${enc(x.project)}/${enc(x.id)}" title="${esc(`${x.title} (${word(x.result, x.guided)}) · Shift + ${key}`)}">${label}</a>` : `<span class="btn off">${label}</span>`);
    el.innerHTML = `<span class="muted">${n + 1} of ${list.length}${filtered ? ` ${esc([look.status, look.q.trim() && `"${look.q.trim()}"`].filter(Boolean).join(', '))}` : ''} runs</span>${link(list[n - 1], '‹ Newer', '←')}${link(list[n + 1], 'Older ›', '→')}`;
    const go = (x) => { if (x) location.replace(`#/run/${enc(x.project)}/${enc(x.id)}`); };
    if (slide) slide.run = (d) => go(list[n + d]);
  }
  async function runView(project, run, at) {
    const r = await api(`run/${enc(project)}/${enc(run)}`);
    const base = `#/run/${enc(project)}/${enc(run)}`;
    look.last = `${project}/${run}`;
    look.fresh = true;
    top(r.plan ? 'plans' : r.guided ? 'guided' : 'runs', r.dir, r.plan ? [[r.plan.id, `#/plan/${enc(project)}/${enc(r.plan.id)}`], [r.title]] : [[r.title]]);
    const slides = r.slides || [];
    if (r.results) slides.unshift({ results: r.results, title: 'Results', status: r.result, checked: true, calls: [] }); // first, then how it was tested
    const caseOf = Object.fromEntries(r.caseList.map((c) => [c.id, c]));
    const item = (s, i) => {
      const c = caseOf[s.case];
      const head = s.results ? '' : i && slides[i - 1].case === s.case ? '' : `<li class="casehead"><span title="${esc(c.title)}">${esc(c.caseId ? `${c.caseId} ${c.title}` : c.title)}</span>${c.compare ? cmpTag(c.compare) : ''}${c.reviewed ? chip(c.status, true) : ''}<a${r.guided ? ' hidden' : ''} href="#/case/${enc(project)}/${enc(run)}/${enc(s.case)}">review</a></li>`;
      return `${head}<li><button class="stepbtn" data-i="${i}">${mark(s.status, s.checked)}<span><span class="t">${esc(s.title)}</span><span class="sr"> ${esc(word(s.status, r.guided))}</span></span><span class="muted">${dur(s.durationMs)}</span></button></li>`;
    };
    app.innerHTML = `<div class="runhead"><div class="info"><h1>${chip(r.result, false, r.guided && !r.results)} ${esc(r.title)} ${planTag(r.plan)}</h1>
        <div>${checksText(r)} <span class="muted">· ${esc(ago(r.startedAt))} · ${dur(r.durationMs)} · ${esc(r.org || r.project)}</span></div>
        ${r.compare?.previous ? `<div>Compared with <a href="#/run/${enc(project)}/${enc(r.compare.previous)}">${esc(r.compare.previous)}</a>: ${Object.keys(CMP).filter((k) => r.compare[k]?.length).map((k) => `${cmpTag(k)} ${esc(r.compare[k].join(', '))}`).join(' · ') || 'no changes'}</div>` : ''}
        ${recordsHtml(r)}</div><nav class="runnav" aria-label="Runs"></nav></div>
      <div class="player"><ol class="steplist panel" aria-label="Steps">${slides.map(item).join('')}</ol>
        <section class="panel stage"><div class="stagebar"><span class="muted count"></span><button class="btn prev" title="Left arrow key">‹ Previous</button><button class="btn next" title="Right arrow key">Next ›</button></div><div id="slide"></div></section></div>`;
    if (!slides.length) { $('.player').innerHTML = '<div class="panel empty">No steps recorded.</div>'; slide = { step() {}, run() {} }; runLinks(project, run, $('.runnav')); return; }
    const fileOf = (s) => (f) => `/files/${enc(project)}/${enc(run)}/${enc(s.case)}/${enc(f)}`;
    let i = 0;
    let shown = 0;
    const slideIn = (d) => {
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      $('.shot img')?.animate([{ transform: `translateX(${d * 40}px)`, opacity: 0.3 }, { transform: 'none', opacity: 1 }], { duration: 160, easing: 'ease-out' });
    };
    const show = (n, d) => { // one picture of the step, large
      shown = n;
      const p = gallery[n];
      const img = $('.shot img');
      if (!p || !img) return;
      img.src = p.src;
      img.alt = `Screenshot: ${p.label}`;
      app.querySelectorAll('.frames button').forEach((b, k) => { b.classList.toggle('on', k === n); b.setAttribute('aria-pressed', k === n); });
      const row = $('.frames'); const on = $('.frames .on'); // keep it in view in a long row
      if (on && (on.offsetLeft < row.scrollLeft || on.offsetLeft + on.offsetWidth > row.scrollLeft + row.clientWidth)) row.scrollLeft = on.offsetLeft - row.clientWidth / 2;
      if (d) slideIn(d);
    };
    const go = (n, last) => { // last: start at its last picture (swiping back)
      i = Math.max(0, Math.min(slides.length - 1, n));
      const s = slides[i];
      const { pics, first } = picturesOf(s, fileOf(s));
      gallery = pics;
      const cap = (t) => esc(plain(t).replace(/^./, (x) => x.toUpperCase()));
      const verdict = s.results ? resultsHtml(s.results) : s.did ? `<div class="verdict">${s.why ? `<div><b>Why</b><p>${esc(s.why)}</p></div>` : ''}<div><b>What happened</b><p>${esc(s.did).replace(/\n/g, '<br>')}</p></div></div>` : s.saw ? `<div class="verdict"><div><b>${s.calls[0].action === 'options' ? 'Values read' : 'The page showed'}</b><p>${esc(plain(s.saw)).replace(/\n/g, '<br>')}</p></div></div>` : s.status === 'failed'
        ? `<div class="verdict bad">${s.expected ? `<div><b>Expected</b><p>${cap(s.expected)}</p></div>` : ''}<div class="got"><b>${s.expected ? 'Got' : 'What went wrong'}</b><p>${cap(s.got || 'It failed.')}</p></div></div>`
        : s.expected ? `<div class="verdict"><div><b>${s.checked ? 'Checked' : 'Expected'}</b><p>${cap(s.expected)}</p></div></div>`
          : `<p class="muted">${s.calls.length ? 'Nothing was checked in this step.' : 'This case was not run.'}</p>`;
      $('#slide').innerHTML = `<h2>${mark(s.status, s.checked)} ${esc(s.title)}${s.cleanup ? ' <span class="tag">cleanup</span>' : ''}</h2>${verdict}
        ${pics.length ? `<button class="shot${s.status === 'failed' ? ' fail' : ''}" title="Enlarge"><img></button>` : s.calls.length ? '<div class="empty noshot">No screenshot was taken for this step.</div>' : ''}
        ${pics.length > 1 ? `<div class="frames">${pics.map((p, k) => `<button data-k="${k}" title="${esc(p.label)}"><img loading="lazy" src="${p.src}" alt="${esc(p.label)}"></button>`).join('')}</div>` : ''}
        ${s.calls.length && !s.did ? `<details class="more-info"${pics.length ? '' : ' open'}><summary>Details (${s.calls.length} action${s.calls.length > 1 ? 's' : ''})</summary><ol class="calls">${s.calls.map(callHtml).join('')}</ol></details>` : ''}`;
      show(last ? pics.length - 1 : first);
      $('.stage').scrollTop = 0;
      $('.count').textContent = r.results && !i ? `Results, then ${slides.length - 1} step${slides.length === 2 ? '' : 's'}` : `Step ${i + (r.results ? 0 : 1)} of ${slides.length - (r.results ? 1 : 0)}`;
      $('.prev').disabled = i === 0;
      $('.next').disabled = i === slides.length - 1;
      app.querySelectorAll('.stepbtn').forEach((b, k) => { b.classList.toggle('on', k === i); if (k === i) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current'); });
      // keep the chosen step visible in the list, without moving the page
      const list = $('.steplist'); const b = app.querySelectorAll('.stepbtn')[i];
      const lr = list.getBoundingClientRect(); const br = b.getBoundingClientRect();
      if (br.top < lr.top || br.bottom > lr.bottom) list.scrollTop += br.top - lr.top - lr.height / 3;
      if (br.left < lr.left || br.right > lr.right) list.scrollLeft += br.left - lr.left - 12;
      history.replaceState(null, '', `${base}/${i + 1}`); // reload and shared links keep the step
      const nx = slides[i + 1] && picturesOf(slides[i + 1], fileOf(slides[i + 1])); // the next picture is there at once
      if (nx?.pics.length) new Image().src = nx.pics[nx.first].src;
    };
    slide = { step: (d) => go(i + d), run() {} };
    $('.prev').onclick = () => go(i - 1);
    $('.next').onclick = () => go(i + 1);
    $('.steplist').addEventListener('click', (e) => { const b = e.target.closest('.stepbtn'); if (b) go(Number(b.dataset.i)); });
    $('#slide').addEventListener('click', (e) => {
      const f = e.target.closest('.frames button');
      if (f) show(Number(f.dataset.k));
      else if (e.target.closest('.shot')) openLb(shown);
    });
    // the picture pointed at is shown large; only when the pointer moves, not when
    // a new step appears under a resting one
    const over = (e) => { if (e.type === 'mousemove' && !e.movementX && !e.movementY) return; const f = e.target.closest('.frames button'); if (f && Number(f.dataset.k) !== shown) show(Number(f.dataset.k)); };
    $('#slide').addEventListener('mousemove', over);
    $('#slide').addEventListener('focusin', over);
    // swiping goes through the pictures of the step, then on to the next step
    onSwipe($('#slide'), (d) => {
      if (gallery[shown + d]) show(shown + d, d);
      else if (slides[i + d]) { go(i + d, d < 0); slideIn(d); }
    }, () => { const s = $('.stage'); return window.innerWidth > 900 && s.scrollHeight <= s.clientHeight + 1; });
    // open on the asked step, else the first failing one
    go(at ? at - 1 : r.results ? 0 : Math.max(0, slides.findIndex((s) => s.status === 'failed')));
    runLinks(project, run, $('.runnav'));
  }

  // ---------- case ----------
  let gallery = [];
  async function caseView(project, run, id) {
    const [c, r] = await Promise.all([api(`case/${enc(project)}/${enc(run)}/${enc(id)}`), api(`run/${enc(project)}/${enc(run)}`)]);
    top(r.plan ? 'plans' : 'runs', r.dir, [[r.title, `#/run/${enc(project)}/${enc(run)}`], [c.title]]);
    const file = (f) => `/files/${enc(project)}/${enc(run)}/${enc(id)}/${enc(f)}`;
    gallery = [];
    const steps = (c.steps || []).map((s) => {
      const imgs = [s.screenshot && { f: s.screenshot, cap: `#${s.n} ${s.status} ${s.name || s.action}` }, s.detail && { f: s.detail, cap: `#${s.n} ${s.status} ${s.name || s.action} (first error in view)`, fail: true }].filter(Boolean);
      const thumbs = imgs.map((im) => { gallery.push({ src: file(im.f), cap: im.cap }); return `<img class="thumb${im.fail ? ' fail' : ''}" loading="lazy" src="${file(im.f)}" data-i="${gallery.length - 1}" alt="${esc(im.cap)}">`; }).join('');
      return `<tr${s.cleanup ? ' class="cleanup"' : ''}><td class="muted">${esc(s.stepNo ?? s.n)}</td><td><b>${esc(s.name || s.action)}</b><div class="muted">${esc(s.action)}${s.cleanup ? ' · cleanup' : ''}${s.retried ? ` · <span title="${esc(s.firstError || '')}">retried once</span>` : ''}</div>${s.expected ? `<div class="expected">Expected: ${esc(s.expected)}</div>` : ''}</td>
        <td>${chip(s.status, true)}</td><td class="num">${dur(s.durationMs)}</td>
        <td class="line hide-sm">${esc(s.error ? `${plain(s.error)}\n` : '')}${esc(plain(s.result))}${s.alerts?.length && !/alerts:/.test(s.result || '') ? `\nalerts: ${esc(s.alerts.join(' | '))}` : ''}${s.staleAlerts?.length ? `\nold alerts from earlier actions (ignored): ${esc(s.staleAlerts.join(' | '))}` : ''}${s.serverErrors?.length ? `\nserver errors: ${esc(s.serverErrors.join(' | '))}` : ''}${s.captureError ? `\n(no screenshot: ${esc(s.captureError)})` : ''}</td>
        <td><div class="thumbs">${thumbs}</div></td></tr>`;
    }).join('');
    const idx = r.caseList.findIndex((x) => x.id === id);
    const prev = r.caseList[idx - 1];
    const next = r.caseList[idx + 1];
    const caseLink = (x, label) => (x ? `<a href="#/case/${enc(project)}/${enc(run)}/${enc(x.id)}">${label}</a>` : '<span></span>');
    app.innerHTML = `<div class="panel head"><div class="info"><h1>${esc(c.title)}</h1>
        <div class="muted">C${String(c.n || '').padStart(3, '0')} · ${esc(when(c.startedAt))} · ${dur(c.durationMs)} · ${(c.steps || []).length} step(s)</div>
        ${c.description ? `<p>${esc(c.description)}</p>` : ''}${c.note && c.status !== 'passed' ? `<div class="fail-text">${esc(c.note)}</div>` : ''}</div>
        <div>${chip(c.effectiveStatus)}${c.review ? `<div class="muted" style="margin-top:4px">automatic: ${esc(c.status)}</div>` : ''}</div></div>
      <div class="cols" style="margin-top:16px">
        <div class="panel"><table class="steps"><thead><tr><th>#</th><th>Step</th><th>Status</th><th class="num">Time</th><th class="hide-sm">Result</th><th>Evidence</th></tr></thead>
          <tbody>${steps || '<tr><td colspan="6" class="empty">No steps recorded.</td></tr>'}</tbody></table></div>
        <div class="panel review"><b>Result</b><div class="muted">Set the reviewed result (overrides the automatic one)</div>
          <div class="btns">${STATUSES.filter((s) => s !== 'untested').map((s) => `<button data-s="${s}" class="${c.review?.status === s ? `on s-${s}` : ''}">${s}</button>`).join('')}</div>
          <textarea placeholder="Comment (defect id, observations...)"></textarea>
          <button class="save">Save result</button>
          ${c.review ? '<div style="margin-top:6px"><a href="#" class="clear">Back to the automatic result</a></div>' : ''}
          <div class="history">${(c.reviews || []).slice().reverse().map((h) => `<div>${h.status ? chip(h.status, true) : ''} <span class="muted">${esc(when(h.at))}</span><br>${esc(h.comment)}</div>`).join('')}</div>
        </div></div>
      <div class="pager">${caseLink(prev, '‹ previous case')}${caseLink(next, 'next case ›')}</div>`;
    let pick = c.review?.status || '';
    app.querySelectorAll('.review .btns button').forEach((b) => b.addEventListener('click', () => {
      pick = b.dataset.s;
      app.querySelectorAll('.review .btns button').forEach((x) => { x.className = x === b ? `on s-${pick}` : ''; });
    }));
    const post = async (body) => {
      const res = await fetch(`/api/review/${enc(project)}/${enc(run)}/${enc(id)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok) alert((await res.json().catch(() => ({}))).error || res.statusText);
      route();
    };
    $('.review .save').addEventListener('click', () => post({ status: pick || undefined, comment: $('.review textarea').value }));
    $('.review .clear')?.addEventListener('click', (e) => { e.preventDefault(); post({ clear: true, comment: 'reset to the automatic result' }); });
    app.querySelectorAll('.thumb').forEach((t) => t.addEventListener('click', () => openLb(Number(t.dataset.i))));
  }

  // ---------- plans ----------
  const planCase = (c) => `<tr><td class="muted">${esc(c.caseId)}</td><td><details><summary>${esc(c.title)}</summary><ol class="plansteps">${c.steps.map((st) => `<li><b>${esc(st.name || st.action)}</b> <span class="muted">${esc(st.action)}</span>${st.expected ? `<div class="expected">Expected: ${esc(st.expected)}</div>` : ''}${st.expect ? `<div class="muted">checks: ${esc(Object.entries(st.expect).map(([k, v]) => `${k} "${v}"`).join(', '))}</div>` : ''}</li>`).join('')}${(c.cleanup || []).map((st) => `<li class="cleanup"><b>${esc(st.name || st.action)}</b> <span class="muted">cleanup</span></li>`).join('')}</ol></details></td>
    <td class="num">${c.steps.length}</td><td class="muted">${c.steps.filter((st) => st.expect && Object.keys(st.expect).length).length}</td></tr>`;
  const planRun = (p, r) => `<tr class="click" data-href="#/run/${enc(p.project)}/${enc(r.id)}"><td><a href="#/run/${enc(p.project)}/${enc(r.id)}">${esc(r.id)}</a>${r.trial ? ' <span class="muted">trial</span>' : ''}</td><td>${esc(when(r.startedAt))}</td><td>${bar(r.totals)}</td>
    <td>${r.compare?.previous ? Object.keys(CMP).filter((k) => r.compare[k]?.length).map((k) => cmpTag(k)).join(' ') || '<span class="muted">no changes</span>' : '<span class="muted">baseline</span>'}</td></tr>`;
  const lastRun = (p) => p.runs.find((r) => !r.trial) || p.runs[0];
  async function plansView() {
    const { plans, root } = await api('plans');
    top('plans', root);
    if (!plans.length) {
      app.innerHTML = `<div class="panel empty">No test plans yet. Claude saves them with <code>browser_plan action=save</code> (or <code>from_run</code>) in <code>${esc(root)}</code>.</div>`;
      return;
    }
    app.innerHTML = `<h1>Test plans</h1><p class="muted">Pick a plan to see its runs.</p>
      <div class="panel"><table><thead><tr><th>Plan</th><th>Project</th><th class="num">Cases</th><th class="num">Runs</th><th>Last run</th><th class="hide-sm">When</th></tr></thead><tbody>${plans.map((p) => {
        const href = `#/plan/${enc(p.project)}/${enc(p.id)}`;
        const last = lastRun(p);
        const v = p.versions[p.versions.length - 1];
        return `<tr class="click" data-href="${href}"><td><a href="${href}">${esc(p.title)}</a><div class="muted">${esc(p.id)} · v${esc(v.version)} ${esc(v.status)}</div></td><td>${esc(p.project)}</td>
          <td class="num">${v.cases.length}</td><td class="num">${p.runs.length}</td><td>${last ? bar(last.totals) : '<span class="muted">not run yet</span>'}</td><td class="hide-sm">${esc(when(last?.startedAt))}</td></tr>`;
      }).join('')}</tbody></table></div>`;
  }
  async function planView(project, id) {
    const { plans, root } = await api('plans');
    const p = plans.find((x) => x.project === project && x.id === id);
    if (!p) throw new Error(`no plan ${id} in ${project}`);
    const last = p.versions[p.versions.length - 1];
    top('plans', root, [[p.title]]);
    app.innerHTML = `<h1>${esc(p.title)}</h1><p class="muted">${esc(p.project)}/${esc(p.id)} · ${p.versions.map((v) => `v${v.version} ${v.status}`).join(' · ')}</p>${last.description ? `<p>${esc(last.description)}</p>` : ''}
      <h2>Runs</h2><div class="panel">${p.runs.length ? `<table><thead><tr><th>Run</th><th>Started</th><th>Results</th><th>Compared</th></tr></thead><tbody>${p.runs.map((r) => planRun(p, r)).join('')}</tbody></table>` : '<div class="empty">Not run yet.</div>'}</div>
      <h2>Cases in v${esc(last.version)}</h2><div class="panel"><table><thead><tr><th>Case</th><th>Title</th><th class="num">Calls</th><th>Checks</th></tr></thead><tbody>${last.cases.map(planCase).join('')}</tbody></table></div>`;
  }

  // ---------- settings: theme, delete runs and plans, trash ----------
  const post = async (p, body) => {
    const r = await fetch(`/api/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(out.error || r.statusText);
    return out;
  };
  const size = (b) => (b < 1e6 ? `${Math.ceil(b / 1e3)} KB` : `${(b / 1e6).toFixed(b < 1e7 ? 1 : 0)} MB`);
  const many = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const ask = (title, text, yes) => new Promise((done) => {
    const d = $('#ask');
    $('h2', d).textContent = title; $('p', d).textContent = text; $('.yes', d).textContent = yes;
    d.returnValue = '';
    $('.no', d).onclick = () => d.close();
    $('.yes', d).onclick = () => d.close('yes');
    d.onclose = () => done(d.returnValue === 'yes');
    d.showModal();
    $('.no', d).focus();
  });
  let toastTimer;
  const toast = (text, action, fn) => {
    const t = $('#toast');
    t.innerHTML = `<span>${esc(text)}</span>${action ? `<button>${esc(action)}</button>` : ''}`;
    t.hidden = false;
    if (action) $('button', t).onclick = () => { t.hidden = true; fn(); };
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 10_000);
  };
  const inParts = async (list, fn) => { const out = []; for (let i = 0; i < list.length; i += 200) out.push(await fn(list.slice(i, i + 200))); return out; };
  const keptText = (kept) => (kept.length ? ` ${kept.length} not: ${[...new Set(kept.map((k) => k.why))].join(', ')}.` : '');
  const act = async (fn) => { try { await fn(); } catch (e) { toast(`That did not work: ${e.message}`); } };
  const putBack = (ids) => act(async () => {
    const parts = await inParts(ids, (x) => post('restore', { ids: x }));
    toast(`${parts.reduce((n, p) => n + p.restored.length, 0)} restored.${keptText(parts.flatMap((p) => p.kept))}`);
    if (location.hash === '#/settings') await settingsView();
  });
  const remove = (word, items) => act(async () => {
    if (!await ask(`Delete ${many(items.length, word)}?`, `${items.length === 1 ? 'It goes' : 'They go'} to the trash. You can restore from there until you empty it.${word === 'plan' ? ' Runs of a plan are kept.' : ''}`, 'Delete')) return;
    const parts = await inParts(items, (x) => post('trash', { items: x }));
    const moved = parts.flatMap((p) => p.moved);
    toast(`${many(moved.length, word)} deleted.${keptText(parts.flatMap((p) => p.kept))}`, moved.length ? 'Undo' : '', () => putBack(moved));
    await settingsView();
  });
  // One list to choose from: search, choose all shown, delete the chosen ones.
  const picker = (el, word, items) => {
    const chosen = new Set();
    let q = '';
    el.innerHTML = `<div class="bar2"><input type="search" placeholder="Search ${word}s" aria-label="Search ${word}s"><button class="btn all">Select all</button>
        ${word === 'run' ? '<select aria-label="Select by age"><option value="">Select older than…</option><option value="7">7 days</option><option value="30">30 days</option><option value="90">90 days</option></select>' : ''}
        <button class="btn danger gap del"></button><button class="btn danger every">Delete all ${items.length}</button></div><div class="picks"></div>`;
    const shown = () => items.filter((x) => `${x.title} ${x.id} ${x.project} ${x.org || ''} ${x.result || ''}`.toLowerCase().includes(q));
    const key = (x) => `${x.project}/${x.id}`;
    const count = () => {
      const list = shown();
      $('.del', el).textContent = chosen.size ? `Delete ${many(chosen.size, word)}` : 'Delete selected';
      $('.del', el).disabled = !chosen.size;
      $('.all', el).textContent = list.length && list.every((x) => chosen.has(key(x))) ? 'Select none' : q ? `Select these ${list.length}` : `Select all ${list.length}`;
      $('.all', el).disabled = !list.length;
    };
    const draw = () => {
      $('.picks', el).innerHTML = shown().map((x) => `<label class="pick"><input type="checkbox" value="${esc(key(x))}"${chosen.has(key(x)) ? ' checked' : ''}>${x.result ? chip(x.result, true) : '<span></span>'}<span title="${esc(key(x))}">${esc(x.title)} <span class="muted">${esc(x.org || x.project)}</span></span><span class="muted">${esc(x.note)}</span></label>`).join('') || '<div class="empty">Nothing found.</div>';
      count();
    };
    $('input[type=search]', el).oninput = (e) => { q = e.target.value.trim().toLowerCase(); draw(); };
    $('.picks', el).onchange = (e) => { if (e.target.checked) chosen.add(e.target.value); else chosen.delete(e.target.value); count(); };
    $('.all', el).onclick = () => { const list = shown(); const none = list.every((x) => chosen.has(key(x))); list.forEach((x) => (none ? chosen.delete(key(x)) : chosen.add(key(x)))); draw(); };
    const age = $('select', el);
    if (age) age.onchange = () => { chosen.clear(); if (age.value) items.filter((x) => Date.now() - Date.parse(x.at) > age.value * 86_400_000).forEach((x) => chosen.add(key(x))); if (age.value && !chosen.size) toast(`No runs older than ${age.value} days.`); draw(); };
    const drop = (list) => remove(word, list.map((x) => ({ kind: word, project: x.project, id: x.id, title: x.title })));
    $('.del', el).onclick = () => drop(items.filter((x) => chosen.has(key(x))));
    $('.every', el).onclick = () => drop(items);
    draw();
  };
  async function settingsView() {
    const [{ runs }, { plans }, st] = await Promise.all([api('runs'), api('plans'), api('storage')]);
    top('settings', '', [['Settings']]);
    const theme = localStorage.getItem('theme') || '';
    app.innerHTML = `<div class="settings"><h1>Settings</h1>
      <section class="panel"><h2>Appearance</h2><div class="bar2 themes">${[['', 'Same as system'], ['light', 'Light'], ['dark', 'Dark']].map(([v, l]) => `<button class="btn${v === theme ? ' on' : ''}" data-v="${v}" aria-pressed="${v === theme}">${l}</button>`).join('')}</div></section>
      <section class="panel"><h2>Test runs and guided steps</h2><div class="muted">${many(runs.length, 'run')}, ${size(st.runBytes)} with screenshots. Stored in ${esc(st.runsDir)}</div><div id="pickruns"></div></section>
      <section class="panel"><h2>Test plans</h2><div class="muted">${many(plans.length, 'plan')}. Stored in ${esc(st.plansDir)}</div><div id="pickplans"></div></section>
      <section class="panel"><h2>Trash</h2><div class="muted">${st.trash.length ? `${many(st.trash.length, 'item')}, ${size(st.trashBytes)}. Emptying it deletes them for good.` : 'Empty. Deleted runs and plans can be restored from here.'}</div>
        ${st.trash.length ? `<div class="bar2"><button class="btn back">Restore all</button><button class="btn danger gap forever">Empty trash</button></div>
        <div class="picks">${st.trash.map((t) => `<div class="pick" style="cursor:default"><span></span><span class="tag">${esc(t.kind)}</span><span title="${esc(`${t.project}/${t.id}`)}">${esc(t.title)} <span class="muted">deleted ${esc(ago(t.deletedAt))}</span></span><button class="btn one" data-id="${esc(t.trashId)}">Restore</button></div>`).join('')}</div>` : ''}</section></div>`;
    app.querySelectorAll('.themes button').forEach((b) => { b.onclick = () => {
      if (b.dataset.v) { localStorage.setItem('theme', b.dataset.v); document.documentElement.dataset.theme = b.dataset.v; } else { localStorage.removeItem('theme'); delete document.documentElement.dataset.theme; }
      app.querySelectorAll('.themes button').forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-pressed', x === b); });
    }; });
    if (runs.length) picker($('#pickruns'), 'run', runs.map((r) => ({ ...r, at: r.lastAt, note: ago(r.lastAt) })));
    if (plans.length) picker($('#pickplans'), 'plan', plans.map((p) => ({ project: p.project, id: p.id, title: p.title, note: many(p.runs.length, 'run') })));
    const ids = st.trash.map((t) => t.trashId);
    app.querySelectorAll('.one').forEach((b) => { b.onclick = () => putBack([b.dataset.id]); });
    if (ids.length) {
      $('.back').onclick = () => putBack(ids);
      $('.forever').onclick = () => act(async () => {
        if (!await ask(`Delete ${many(ids.length, 'item')} for good?`, 'Their results and screenshots cannot be brought back.', 'Delete for good')) return;
        await inParts(ids, (x) => post('empty-trash', { ids: x }));
        toast('Trash emptied.');
        await settingsView();
      });
    }
  }

  // ---------- performance: from the log the tools write themselves ----------
  let perfDays = 7;
  async function performanceView() {
    const r = await api(`performance?days=${perfDays}`);
    top('performance', r.log);
    app.innerHTML = `<div class="titlerow"><h1>Performance</h1><a class="btn" href="#/report">Report to the developer</a></div>
      <div class="filters" role="group" aria-label="Period">${[[1, 'Last 24 hours'], [7, 'Last 7 days'], [30, 'Last 30 days']].map(([d, l]) => `<button data-d="${d}" class="${d === perfDays ? 'on' : ''}" aria-pressed="${d === perfDays}">${l}</button>`).join('')}</div>${perfHtml(r)}`;
    app.querySelectorAll('[data-d]').forEach((b) => { b.onclick = () => { perfDays = Number(b.dataset.d); performanceView(); }; });
  }
  function perfHtml(r) {
    const t = r.total;
    const long = (ms) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);
    const size = (c) => (c ? (c < 1000 ? `${c}` : `${(c / 1000).toFixed(1)}k`) : '');
    const PARTS = [['agent', 'Agent thinking'], ['salesforce', 'Waiting for Salesforce'], ['check', 'Making sure the page is ready'], ['shots', 'Screenshots'], ['bridge', 'The bridge working']];
    const split = (x) => `<div class="split" role="img" aria-label="${PARTS.map(([k, l]) => `${l} ${Math.round((100 * x[k]) / (x.ms || 1))}%`).join(', ')}">${PARTS.map(([k, l]) => (x[k] ? `<i class="p-${k}" style="width:${(100 * x[k]) / (x.ms || 1)}%" title="${l}: ${long(x[k])}"></i>` : '')).join('')}</div>`;
    const work = (u) => [
      ['A typical session', `${u.calls} calls, ${long(u.ms)}`],
      ...(u.callsPerCheck ? [['Per check with a result', `${u.callsPerCheck} calls, ${long(u.msPerCheck)}`]] : []),
      ['Steps in grouped calls', `${u.grouped} of ${u.single + u.grouped}`, u.stepErrors ? `${u.stepErrors} of them failed` : ''],
      ...(u.withResult ? [['Checks', `${u.passed} passed, ${u.failed} failed, ${u.unchecked} not checked`]] : []),
      ...(u.withResult + u.noResult ? [['Tests that ended without a result', `${u.noResult} of ${u.withResult + u.noResult}`]] : [['Test results', 'none counted yet', 'They are counted from this version on.']]),
    ];
    const table = (head, rows) => `<div class="panel scroll"><table class="perf"><thead><tr>${head.map((h, k) => `<th${k ? ' class="num"' : ''}>${h}</th>`).join('')}</tr></thead><tbody>${rows.map((c) => `<tr>${c.map((x, k) => `<td${k ? ' class="num"' : ''}>${x}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
    return `${!t.calls ? '<div class="panel empty">Nothing was tested in this period.</div>' : `
      <div class="panel findings">${r.findings.map((f) => `<div class="finding f-${esc(f.level)}"><b>${esc(f.text)}</b>${f.advice ? ` <span class="muted">${esc(f.advice)}</span>` : ''}</div>`).join('')}</div>
      ${r.verdicts?.length ? `<h2>How it performs</h2><div class="panel scroll"><table class="perf"><thead><tr><th>Area</th><th>Verdict</th><th>Measured</th><th class="num">Normal</th></tr></thead><tbody>${r.verdicts.map((v) => `<tr><td><b>${esc(v.area)}</b></td><td><span class="rate v-${esc(v.level)}">${esc(v.word)}</span></td><td>${esc(v.value)}${v.advice ? `<div class="muted">${esc(v.advice)}</div>` : ''}</td><td class="num muted">${esc(v.normal)}</td></tr>`).join('')}</tbody></table></div>
      <p class="muted">"Normal" is a first estimate from the developer's own tests.</p>` : ''}
      <h2>Where the time goes</h2>
      <div class="panel pad">${split(t)}<div class="legend">${PARTS.map(([k, l]) => `<span><i class="p-${k}"></i>${l} <b>${Math.round((100 * t[k]) / (t.ms || 1))}%</b> <span class="muted">${long(t[k])}</span></span>`).join('')}</div>
        <p class="muted">${t.sessions} session${t.sessions > 1 ? 's' : ''}, ${t.calls} calls, ${long(t.ms)} of work. Pauses over 2 minutes are left out; a quick answer from you counts as thinking time. Older logs do not show screenshots and most of the bridge's own waiting apart.</p></div>
      ${r.usage?.sessions ? `<h2>Work per test</h2><div class="panel scroll"><table class="perf"><tbody>${work(r.usage).map(([a, b, c]) => `<tr><td>${a}${c ? `<div class="muted">${c}</div>` : ''}</td><td class="num">${b}</td></tr>`).join('')}</tbody></table></div>` : ''}
      ${r.orgs.length ? `<h2>How fast pages open</h2>${table(['Org', 'Pages', 'Typical', 'Slow (1 in 10)'], r.orgs.map((o) => [esc(o.org), o.pages, long(o.typical), long(o.slow)]))}` : ''}
      ${r.problems.length ? `<h2>Problems</h2>${table(['What', 'Times'], r.problems.map((p) => [`<b>${esc(p.title)}</b>${p.advice ? `<div class="muted">${esc(p.advice)}</div>` : ''}<details><summary class="muted">Last one, ${esc(ago(p.last))}</summary>${esc(plain(p.example))}</details>`, p.count]))}` : ''}
      <h2>Tools</h2>${table(['Tool', 'Calls', 'Typical', 'Slow (1 in 10)', 'Total', 'Failed', 'Reply size'], r.tools.slice(0, 15).map((x) => [esc(x.tool), `${x.calls}${x.steps ? `<div class="muted">+${x.steps} grouped</div>` : ''}`, long(x.typical), long(x.slow), long(x.total), x.errors + (x.stepErrors || 0) || '', size(x.chars)]))}
      <p class="muted">Reply size: characters the agent has to read each time (about 4 per token).</p>
      <h2>Recent sessions</h2>${table(['Session', 'Time split', 'Time', 'Calls', 'Failed'], r.sessions.map((x) => [`${esc(x.title || (r.kind ? 'Session' : 'No brief'))}<div class="muted">${esc(x.org || '')} ${esc(ago(x.at))}</div>`, split(x), long(x.ms), x.calls, x.errors || '']))}`}`;
  }

  // ---------- report to the developer: shown first, sent by the user ----------
  const ISSUE = 'https://github.com/rohit-kumar-g/sf-test-bridge/issues/new?template=diagnosis_report.yml&title=Diagnosis%20report';
  async function reportView() {
    const r = await api('diagnosis');
    top('performance', '', [['Performance', '#/performance'], ['Report to the developer']]);
    const text = () => JSON.stringify({ ...r, note: $('#note').value.trim().slice(0, 2000), model: $('#model').value.trim().slice(0, 60) }, null, 1);
    app.innerHTML = `<h1>Report to the developer</h1>
      <p>Helps to find out why the bridge is slow or fails on your computer. <b>Nothing is sent by itself:</b> you save the report and send it.</p>
      <div class="panel pad two"><div><b>In the report</b><ul><li>Version, system, memory, agent app, browser</li><li>Times, number of calls, how many checks passed or failed, last ${r.days} days</li><li>Kinds of errors, in the bridge's own words</li><li>What you write below</li></ul></div>
        <div><b>Not in it</b><ul><li>Org names and addresses (they become "org-1")</li><li>Records, fields, values, page texts</li><li>What you tested, screenshots</li><li>Your name, logins, exact times</li></ul></div></div>
      <label class="notelabel" for="note"><b>What went wrong?</b> <span class="muted">Optional. Write no names or customer data.</span></label>
      <textarea id="note" maxlength="2000" rows="3"></textarea>
      <label class="notelabel" for="model"><b>Which model do you use?</b> <span class="muted">Optional, for example "Sonnet, medium effort". The bridge cannot see it.</span></label>
      <input type="text" id="model" maxlength="60" value="${esc(localStorage.getItem('model') || '')}">
      <div class="actions"><button class="btn main" id="save">1. Save the report</button><a class="btn" id="issue" href="${ISSUE}" target="_blank" rel="noreferrer">2. Open a GitHub issue and attach it</a><button class="btn" id="copy">Copy as text</button><span class="muted" id="said" role="status"></span></div>
      <p class="muted">GitHub issues are public. You need a GitHub account to post one.</p>
      <details class="panel pad"><summary><b>See everything that is in the report</b></summary><pre class="raw"></pre></details>
      <h2>How it looks to the developer</h2>${perfHtml(r)}
      <p class="muted">Did someone send you such a report? <a href="#/reports">Open received reports</a></p>`;
    const draw = () => { $('.raw').textContent = text(); };
    draw();
    $('#note').oninput = draw;
    $('#model').oninput = () => { localStorage.setItem('model', $('#model').value.trim()); draw(); };
    $('#save').onclick = () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text()], { type: 'application/json' }));
      a.download = `sf-test-bridge-report-${r.made}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      $('#said').textContent = `Saved as ${a.download} in your downloads.`;
    };
    $('#copy').onclick = async () => { try { await navigator.clipboard.writeText(text()); $('#said').textContent = 'Copied.'; } catch { $('#said').textContent = 'Could not copy: use Save instead.'; } };
  }

  // ---------- reports received from users (developer): read in this page only ----------
  const num = (x) => (Number.isFinite(x) ? x : 0);
  // A file from someone else: only the expected fields, in the expected types.
  function cleanReport(d) {
    if (d?.kind !== 'sf-test-bridge-diagnosis') throw new Error('not a report of the bridge');
    const list = (x) => (Array.isArray(x) ? x : []).filter((y) => y && typeof y === 'object').slice(0, 50);
    const str = (x) => String(x ?? '').slice(0, 2000);
    const part = (x) => ({ ms: num(x.ms), agent: num(x.agent), salesforce: num(x.salesforce), check: num(x.check), shots: num(x.shots), bridge: num(x.bridge), calls: num(x.calls), errors: num(x.errors) });
    return {
      kind: d.kind, made: str(d.made), note: str(d.note), model: str(d.model).slice(0, 60), days: num(d.days), setup: Object.fromEntries(['version', 'node', 'system', 'cores', 'memoryGB'].map((k) => [k, str(d.setup?.[k])])),
      total: { ...part(d.total || {}), sessions: num(d.total?.sessions) },
      findings: list(d.findings).map((f) => ({ level: str(f.level), text: str(f.text), advice: str(f.advice) })),
      verdicts: list(d.verdicts).map((v) => ({ area: str(v.area), level: /^(good|ok|bad)$/.test(v.level) ? v.level : 'ok', word: str(v.word), value: str(v.value), normal: str(v.normal), advice: str(v.advice) })),
      usage: Object.fromEntries(['sessions', 'calls', 'ms', 'think', 'single', 'grouped', 'stepErrors', 'passed', 'failed', 'unchecked', 'withResult', 'noResult', 'callsPerCheck', 'msPerCheck'].map((k) => [k, num(d.usage?.[k])])),
      setups: Object.fromEntries(['app', 'browser', 'extension'].map((k) => [k, list(d.setups?.[k]).map((x) => ({ what: str(x.what), sessions: num(x.sessions) }))])),
      orgs: list(d.orgs).map((o) => ({ org: str(o.org), pages: num(o.pages), typical: num(o.typical), slow: num(o.slow) })),
      tools: list(d.tools).map((x) => ({ tool: str(x.tool), calls: num(x.calls), typical: num(x.typical), slow: num(x.slow), total: num(x.total), errors: num(x.errors), chars: num(x.chars), steps: num(x.steps), stepErrors: num(x.stepErrors) })),
      problems: list(d.problems).map((p) => ({ title: str(p.title), advice: str(p.advice), count: num(p.count), last: str(p.last), example: str(p.example) })),
      sessions: list(d.sessions).map((x) => ({ ...part(x), org: str(x.org), at: str(x.at) })),
      messages: list(d.messages).map((m) => ({ text: str(m.text), times: num(m.times) })), steps: list(d.steps).map((x) => ({ step: str(x.step), times: num(x.times), total: num(x.total) })),
    };
  }
  let received = [];
  function reportsView() {
    top('performance', '', [['Performance', '#/performance'], ['Received reports']]);
    const pct = (r, k) => `${Math.round((100 * (k === 'own' ? r.total.check + r.total.shots + r.total.bridge : r.total[k])) / (r.total.ms || 1))}%`;
    app.innerHTML = `<h1>Received reports</h1><p class="muted">Open report files that users sent you. They are read in this page only and not stored.</p>
      <p><label class="btn main">Open report files<input type="file" id="files" accept=".json,.txt" multiple hidden></label> <span id="said" role="status" class="fail-text"></span></p>
      ${received.length ? `<div class="panel scroll"><table class="perf"><thead><tr><th>Report</th><th>Version</th><th>System</th><th class="num">Sessions</th><th class="num">Agent</th><th class="num">Salesforce</th><th class="num">Bridge</th><th class="num">Page opens</th><th class="num">Failed calls</th><th>Verdict</th></tr></thead>
        <tbody>${received.map((r, k) => `<tr><td><button class="link" data-r="${k}">${esc(r.file)}</button><div class="muted">${esc(r.made)}</div></td><td>${esc(r.setup.version)}</td><td>${esc(r.setup.system)}</td><td class="num">${r.total.sessions}</td><td class="num">${pct(r, 'agent')}</td><td class="num">${pct(r, 'salesforce')}</td><td class="num">${pct(r, 'own')}</td><td class="num">${r.orgs[0] ? dur(r.orgs[0].typical) : ''}</td><td class="num">${r.total.calls ? `${Math.round((100 * r.total.errors) / r.total.calls)}%` : ''}</td><td>${r.verdicts.filter((v) => v.level === 'bad').map((v) => `<span class="rate v-bad">${esc(v.area)}: ${esc(v.word)}</span>`).join('<br>') || (r.verdicts.length ? '<span class="rate v-good">Nothing stands out</span>' : '')}</td></tr>`).join('')}</tbody></table></div><div id="one"></div>` : ''}`;
    const one = (k) => {
      const r = received[k];
      $('#one').innerHTML = `<h2>${esc(r.file)}</h2>${r.note ? `<div class="panel pad"><b>The user wrote</b><p>${esc(r.note)}</p></div>` : ''}<p class="muted">Version ${esc(r.setup.version)}, Node ${esc(r.setup.node)}, ${esc(r.setup.system)}, ${esc(r.setup.cores)} cores, ${esc(r.setup.memoryGB)} GB${[['Agent', r.setups.app], ['Browser', r.setups.browser], ['Extension', r.setups.extension]].filter(([, l]) => l.length).map(([k, l]) => `. ${k}: ${l.map((x) => `${esc(x.what)} (${x.sessions})`).join(', ')}`).join('')}${r.model ? `. Model, as the user wrote it: ${esc(r.model)}` : ''}</p>${perfHtml(r)}
        ${r.messages.length ? `<h2>Error messages</h2><div class="panel"><table class="perf"><tbody>${r.messages.map((m) => `<tr><td>${esc(m.text)}</td><td class="num">${m.times}</td></tr>`).join('')}</tbody></table></div>` : ''}
        ${r.steps.length ? `<h2>Inside the bridge</h2><div class="panel"><table class="perf"><thead><tr><th>Step</th><th class="num">Times</th><th class="num">Average</th><th class="num">Total</th></tr></thead><tbody>${r.steps.map((x) => `<tr><td>${esc(x.step)}</td><td class="num">${x.times}</td><td class="num">${dur(x.total / (x.times || 1))}</td><td class="num">${dur(x.total)}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
    };
    if (received.length) one(0);
    app.querySelectorAll('[data-r]').forEach((b) => { b.onclick = () => { one(Number(b.dataset.r)); $('#one').scrollIntoView(); }; });
    $('#files').onchange = async (e) => {
      const bad = [];
      const read = [];
      for (const f of e.target.files) { try { if (f.size > 2e6) throw new Error('too large'); read.push({ file: f.name, ...cleanReport(JSON.parse(await f.text())) }); } catch { bad.push(f.name); } }
      received = [...read, ...received];
      reportsView();
      if (bad.length) $('#said').textContent = `Not a report: ${bad.join(', ')}`;
    };
  }

  // ---------- lightbox ----------
  const lb = $('#lightbox');
  let lbi = 0;
  function openLb(i) {
    lbi = (i + gallery.length) % gallery.length;
    $('img', lb).src = gallery[lbi].src;
    $('figcaption', lb).textContent = `${gallery[lbi].cap}  (${lbi + 1}/${gallery.length})`;
    lb.hidden = false;
  }
  $('.lb-close', lb).onclick = () => { lb.hidden = true; };
  $('.lb-prev', lb).onclick = () => openLb(lbi - 1);
  $('.lb-next', lb).onclick = () => openLb(lbi + 1);
  onSwipe(lb, (d) => { if (gallery[lbi + d]) openLb(lbi + d); });
  lb.addEventListener('click', (e) => { if (e.target === lb) lb.hidden = true; });
  document.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey || $('#ask').open) return; // the browser's own (Alt+Left: back)
    if (lb.hidden) {
      const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (d && slide && !/INPUT|TEXTAREA/.test(e.target.tagName)) { e.preventDefault(); if (e.shiftKey) slide.run(d); else slide.step(d); }
      return;
    }
    if (e.key === 'Escape') lb.hidden = true;
    if (e.key === 'ArrowLeft') openLb(lbi - 1);
    if (e.key === 'ArrowRight') openLb(lbi + 1);
  });
  app.addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-href]');
    if (tr && !e.target.closest('a, button')) location.hash = tr.dataset.href;
    // from run to run: Back still returns to the list
    const a = e.target.closest('a[data-replace]');
    if (a && !e.ctrlKey && !e.metaKey && !e.shiftKey) { e.preventDefault(); location.replace(a.getAttribute('href')); }
  });

  // ---------- routing ----------
  let home = false; // the list of runs is on screen
  history.scrollRestoration = 'manual';
  async function route() {
    page++;
    if (home) look.y = window.scrollY;
    home = false;
    lb.hidden = true;
    const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
    try {
      slide = null;
      app.classList.toggle('wide', parts[0] === 'run');
      if (parts[0] === 'plan' && parts.length === 3) await planView(parts[1], parts[2]);
      else if (parts[0] === 'run' && parts.length >= 3) await runView(parts[1], parts[2], Number(parts[3]) || 0);
      else if (parts[0] === 'case' && parts.length === 4) await caseView(parts[1], parts[2], parts[3]);
      else if (parts[0] === 'plans') await plansView();
      else if (parts[0] === 'performance') await performanceView();
      else if (parts[0] === 'report') await reportView();
      else if (parts[0] === 'reports') reportsView();
      else if (parts[0] === 'settings') await settingsView();
      else { const g = parts[0] === 'guided'; if (look.guided !== g) look.y = 0; await runsView(g); home = true; window.scrollTo(0, look.y); return; } // back where you were
    } catch (e) {
      app.innerHTML = `<div class="panel empty">${/not found|no plan/.test(e.message) ? 'This is not here any more. It may have been deleted; Settings has the trash.' : `Could not load: ${esc(e.message)}`}</div>`;
    }
    window.scrollTo(0, 0);
  }
  window.addEventListener('hashchange', route);
  // new results appear on the home page by themselves
  const refresh = async () => {
    if (!home || document.hidden || document.activeElement?.type === 'search') return;
    const r = await api('runs').catch(() => null);
    if (!r || !home || stamp(r.runs) === seen) return;
    const y = window.scrollY;
    await runsView(look.guided);
    window.scrollTo(0, y);
  };
  setInterval(refresh, 10_000);
  document.addEventListener('visibilitychange', refresh);
  route();
})();
