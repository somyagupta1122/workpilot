'use strict';
// WorkPilot companion panel. Talks only to the existing same-origin research API.
// In the desktop app the API token is attached by the Electron main process, never exposed to this script.
const $ = id => document.getElementById(id);
const { esc, ACTIVE, pillInfo, stepState, stepLabel, outcome, canRetry, goalHtml } = window.TaskView; // pure presentation helpers (taskview.js)
let current = null; // { run, card }
let timer = null;

async function api(url, method = 'GET', body) {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  let j = {};
  try { j = await r.json(); } catch { /* non-JSON error */ }
  if (!r.ok) throw new Error(j.error || `Request failed (${r.status})`);
  return j;
}

function addMsg(kind, text) {
  const d = document.createElement('div');
  d.className = 'msg ' + kind; d.textContent = text;
  $('feed').appendChild(d); scroll();
  return d;
}
const scroll = () => { const f = $('feed'); f.scrollTop = f.scrollHeight; };

function setPill(run) {
  const [label, cls] = run ? pillInfo(run) : ['Idle', 'idle'];
  const p = $('pill'); p.textContent = label; p.className = 'pill ' + cls;
}

const base = run => (run.kind === 'sales' ? '/api/sales' : run.kind === 'agent' ? '/api/agent' : '/api');

function render() {
  const { run, card } = current;
  const s = run.status;
  const agent = run.kind === 'agent';
  setPill(run);
  const steps = run.plan.map(p => {
    const st = run.steps[p.id]; const state = stepState(run, p);
    const verdict = st && st.verdict ? ` <em class="rk">${esc(st.verdict)}</em>` : '';
    return `<div class="step"><div class="dot ${state}">${state === 'done' ? '\u2713' : state === 'failed' ? '!' : state === 'blocked' ? '\u2013' : ''}</div>` +
      `<div class="st"><b>${p.id}. ${esc(p.title)}${p.risk ? ` <em class="rk r-${esc(p.risk)}">${esc(p.risk)}</em>` : ''}<em class="rk s-${esc(state)}">${esc(stepLabel(state))}</em>${verdict}</b><span>${esc(st && st.note ? st.note : p.detail)}</span></div></div>`;
  }).join('');
  const canAct = s === 'awaiting_approval';
  let actions = ['awaiting_approval', 'running'].includes(s)
    ? `<div class="actions"><button class="primary" data-act="approve" ${canAct ? '' : 'disabled'}>Approve &amp; run</button>${agent && s === 'running' ? '<button data-act="pause">Pause</button>' : ''}<button data-act="cancel">Cancel</button></div>` : '';
  if (agent && s === 'paused') actions = '<div class="actions"><button class="primary" data-act="resume">Resume</button><button data-act="cancel">Cancel</button></div>';
  if (agent && s === 'awaiting_step_approval') actions = '<div class="actions"><button class="primary" data-act="approve">Approve this step</button><button data-act="cancel">Cancel task</button></div>';
  let html = goalHtml(run);
  const oc = outcome(run);
  if (oc) html += `<div class="outcome ${oc.cls}">${esc(oc.text)}</div>`;
  if (agent && canRetry(run)) html += '<div class="actions"><button data-act="retry">Retry as a new plan</button></div><div class="plannote">Retry asks for a fresh plan from the same goal; nothing runs until you approve it.</div>';
  if (agent) html += `<div class="plannote">Planner: ${esc(run.planner.name)} \u2014 ${esc(run.planner.note || '')}${run.planner.fallback ? ' ' + esc(run.planner.fallback) : ''}</div>`;
  if (agent && s === 'awaiting_step_approval' && run.pending) html += `<div class="checkpoint"><b>Approval checkpoint</b><br>${esc(run.pending.reason)}<br><span class="d">${esc(run.pending.detail)}</span></div>`;
  if (!(agent && s === 'unsupported')) html += `<div class="card"><h3>${s === 'awaiting_approval' ? 'Plan \u2014 needs your approval' : 'Plan'}</h3>${steps}${actions}</div>`;

  if (run.kind === 'sales') {
    const d = run.draft;
    html = `<div class="notice">LOCAL DEMO &mdash; simulated CRM &amp; inbox. Not Gmail or a commercial CRM.</div>` + html +
      `<div class="card"><h3>Draft email ${run.status === 'awaiting_approval' ? '(will NOT send until you approve)' : ''}</h3>` +
      `<div><b>To:</b> ${esc(d.to)}</div><div><b>Subject:</b> ${esc(d.subject)}</div><pre>${esc(d.body)}</pre></div>`;
  }
  if (run.sources.length) {
    html += `<div class="card"><h3>Source evidence</h3>${run.sources.map(x =>
      `<div class="src"><b>${esc(x.title)}</b><p>${esc(x.summary)}</p><a href="${esc(x.source_url)}" target="_blank" rel="noopener">${esc(x.source_url)}</a></div>`).join('')}</div>`;
  }
  if (run.verification) {
    const v = run.verification;
    const unv = v.verdict === 'UNVERIFIED';
    html += `<div class="card"><h3>Independent verification</h3><span class="vb ${v.passed ? 'pass' : unv ? 'unv' : 'fail'}">${v.passed ? 'VERIFIED \u2014 all checks passed' : unv ? 'UNVERIFIED \u2014 checks passed but evidence is insufficient for full verification' : 'VERIFICATION FAILED'}</span>` +
      v.checks.map(c => `<div class="chk"><span class="${c.pass ? 'ok' : 'no'}">${c.pass ? '\u2713' : '\u2717'}</span><div>${esc(c.name)}<br><span class="d">${esc(c.detail)}</span></div></div>`).join('') +
      (v.passed && run.kind !== 'sales' ? `<div style="margin-top:8px"><a href="/api/report.csv" download="report.csv">\u2B07 Download report.csv</a></div>` : '') + `</div>`;
  }
  if (agent && run.evidence && run.evidence.length) {
    html += `<div class="card"><h3>Evidence</h3>${run.evidence.map(e =>
      `<div class="ev"><span class="h">Step ${e.step} \u00B7 ${esc(e.tool)}</span> <em class="rk">${esc(e.verdict || '')}</em>${e.untrusted ? ' <em class="rk">untrusted content</em>' : ''}<br>${esc(e.summary)}` +
      (e.preview ? `<br><span class="m">${esc(e.preview)}</span>` : '') + (e.warning ? `<br><span class="w">${esc(e.warning)}</span>` : '') +
      e.artifacts.map(a => `<br><span class="m">${esc(a.path)} \u00B7 ${a.bytes} B \u00B7 sha256 ${esc(a.sha256.slice(0, 16))}\u2026</span>`).join('') + '</div>').join('')}</div>`;
  }
  if (run.error) html += `<div class="msg error"><b>${run.status === 'unsupported' ? 'Why this was not run' : 'What went wrong'}</b><br>${esc(run.error)}</div>`;
  html += `<div class="card"><h3>Activity</h3><pre>${esc(run.log.join('\n') || 'No activity yet.')}</pre></div>`;
  card.innerHTML = html;
  scroll();
}

let pollErrors = 0;
const keep = run => { try { sessionStorage.setItem('wp.run', JSON.stringify({ id: run.id, kind: run.kind })); } catch { /* storage unavailable */ } };
const forget = () => { try { sessionStorage.removeItem('wp.run'); } catch { /* ignore */ } };
function stopPoll() { clearInterval(timer); timer = null; }
async function poll() {
  try {
    current.run = await api(base(current.run) + '/run/' + current.run.id);
    pollErrors = 0; render();
    if (!ACTIVE.includes(current.run.status)) forget();
    if (current.run.status !== 'running' && !(current.run.kind === 'agent' && current.run.pauseRequested)) stopPoll();
  } catch (e) {
    // Tolerate brief backend hiccups; give up visibly after 5 consecutive failures.
    if (++pollErrors >= 5) { stopPoll(); pollErrors = 0; addMsg('error', 'Lost contact with the task: ' + e.message); }
  }
}

// Restore an in-flight task after the panel reloads (state and approvals live in the backend).
(async () => {
  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem('wp.run') || 'null'); } catch { /* ignore */ }
  if (!saved || !/^[\w-]+$/.test(String(saved.id))) return;
  try {
    const run = await api(base(saved) + '/run/' + saved.id);
    if (!ACTIVE.includes(run.status)) { forget(); return; }
    const card = document.createElement('div'); $('feed').appendChild(card);
    current = { run, card }; render();
    if (run.status === 'running' && !timer) timer = setInterval(poll, 800);
  } catch { forget(); }
})();

$('form').addEventListener('submit', async ev => {
  ev.preventDefault();
  const task = $('task').value.trim();
  const mode = $('mode').value;
  const agent = mode === 'agent';
  const sales = mode !== 'research' && !agent;
  if (!sales && task.length < 3) { addMsg('error', 'Please enter a research task (3+ characters).'); return; }
  if (current && ACTIVE.includes(current.run.status)) {
    addMsg('error', 'Finish, approve or cancel the current plan first.'); return;
  }
  try {
    const run = agent ? await api('/api/agent/plan', 'POST', { goal: task }) : sales
      ? await api('/api/sales/plan', 'POST', { contactId: mode.split(':')[0], message: task || undefined, demoFault: mode.endsWith(':drop') ? 'drop_send' : undefined })
      : await api('/api/plan', 'POST', { task });
    addMsg('user', sales ? $('mode').selectedOptions[0].textContent + (task ? ': ' + task : '') : task); $('task').value = '';
    const card = document.createElement('div'); $('feed').appendChild(card);
    current = { run, card }; keep(run); render();
    if (run.status === 'running' && !timer) timer = setInterval(poll, 800); // read-only agent plans start immediately
  } catch (e) { addMsg('error', e.message); }
});

$('feed').addEventListener('click', async ev => {
  const b = ev.target.closest('button[data-act]');
  if (!b || !current) return;
  const act = b.dataset.act; b.disabled = true;
  try {
    if (act === 'retry') { // a NEW plan from the same goal; goes through planning and approval again
      if (!canRetry(current.run) || ACTIVE.includes(current.run.status)) return;
      const run = await api('/api/agent/plan', 'POST', { goal: current.run.task });
      addMsg('user', 'Retry: ' + run.task);
      const card = document.createElement('div'); $('feed').appendChild(card);
      current = { run, card }; keep(run); render();
      if (run.status === 'running' && !timer) timer = setInterval(poll, 800);
      return;
    }
    current.run = await api(`${base(current.run)}/run/${current.run.id}/${act}`, 'POST');
    render();
    if (!ACTIVE.includes(current.run.status)) forget();
    if (['approve', 'resume', 'pause'].includes(act) && !timer && ['running', 'paused'].includes(current.run.status)) timer = setInterval(poll, 800);
  } catch (e) { addMsg('error', e.message); }
});

setPill(null);
