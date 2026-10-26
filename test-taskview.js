// Milestone 5: task experience. Presentation helpers (public/taskview.js), the companion wiring, and the real HTTP lifecycle they sit on.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const TV = require('./public/taskview');
const { createAgent, createRouter } = require('./agent');
const sales = require('./sales');
let fails = 0;
const ok = (c, m, extra) => { console.log((c ? 'PASS ' : 'FAIL ') + m + (!c && extra !== undefined ? '  -> ' + extra : '')); if (!c) fails++; };
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  // ---- pure helpers ----
  const P = s => TV.pillInfo(s).join('/');
  ok(P({ status: 'awaiting_approval' }) === 'Awaiting approval/wait' && P({ status: 'awaiting_step_approval' }) === 'Approval needed/wait' && P({ status: 'running' }) === 'Running/run', 'pill: awaiting / approval needed / running');
  ok(P({ status: 'failed' }) === 'Failed/bad' && P({ status: 'cancelled' }) === 'Cancelled/bad' && P({ status: 'unsupported' }) === 'Not supported/bad', 'pill: failed / cancelled / unsupported');
  ok(P({ status: 'completed', verdict: 'VERIFIED' }) === 'Verified/ok' && P({ status: 'completed', verdict: 'UNVERIFIED' }) === 'Unverified/unv', 'pill: completed shows the backend verdict');
  ok(P({ status: 'completed', verdict: 'FAILED' }) === 'Failed/bad', 'pill: a completed task with FAILED verdict is never shown as verified');
  ok(P({ status: 'completed' }) === 'Unverified/unv', 'pill: completed with no verdict is NOT shown as Verified');
  ok(P({ status: 'completed', verification: { passed: true } }) === 'Verified/ok' && P({ status: 'completed', verification: { passed: false } }) === 'Failed/bad', 'pill: classic runs use their verification result');
  const plan = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const run = (status, steps, extra) => ({ kind: 'agent', task: 'do <b>x</b>', status, plan, steps, ...extra });
  ok(TV.stepState(run('running', { 1: { state: 'done' } }), plan[1]) === 'pending' && TV.stepLabel('pending') === 'waiting', 'steps not yet reached are "waiting", not invented progress');
  ok(TV.stepLabel('blocked') === 'not run', 'blocked steps are labelled "not run"');
  ok(/VERIFIED/.test(TV.outcome(run('completed', { 1: { state: 'done' }, 2: { state: 'done' }, 3: { state: 'done' } }, { verdict: 'VERIFIED' })).text) && /3\/3/.test(TV.outcome(run('completed', { 1: { state: 'done' }, 2: { state: 'done' }, 3: { state: 'done' } }, { verdict: 'VERIFIED' })).text), 'outcome: verified count comes from real step states');
  ok(/NOT verified/.test(TV.outcome(run('failed', { 1: { state: 'done' }, 2: { state: 'failed' } })).text) && /1\/3/.test(TV.outcome(run('failed', { 1: { state: 'done' }, 2: { state: 'failed' } })).text), 'outcome: failed says not verified and counts only done steps');
  ok(/Cancelled/.test(TV.outcome(run('cancelled', {})).text) && /nothing was run/.test(TV.outcome(run('unsupported', {})).text) && TV.outcome(run('running', {})) === null, 'outcome: cancelled / unsupported / none while active');
  ok(TV.canRetry(run('failed', {})) && TV.canRetry(run('cancelled', {})), 'retry offered after failed / cancelled');
  ok(!TV.canRetry(run('running', {})) && !TV.canRetry(run('unsupported', {})) && !TV.canRetry(run('completed', {})) && !TV.canRetry(run('awaiting_approval', {})) && !TV.canRetry({ ...run('failed', {}), kind: 'sales' }), 'retry NOT offered while active, unsupported, completed, or for sales/classic runs');
  ok(TV.goalHtml(run('running', {})).includes('do &lt;b&gt;x&lt;/b&gt;') && !TV.goalHtml(run('running', {})).includes('<b>x</b>') && TV.goalHtml({}) === '', 'goal is shown HTML-escaped');

  // ---- companion wiring (static) ----
  const html = fs.readFileSync('public/companion.html', 'utf8'), js = fs.readFileSync('public/companion.js', 'utf8');
  ok(html.indexOf('/taskview.js') > -1 && html.indexOf('/taskview.js') < html.indexOf('/companion.js'), 'taskview.js loads before companion.js');
  ok(/script-src 'self'/.test(html) && !/unsafe-inline|unsafe-eval/.test(html) && !/<script>[^<]/.test(html), 'CSP unchanged: self-only scripts, no inline');
  ok(!/require\(|process\.|ipcRenderer|electron/.test(js + fs.readFileSync('public/taskview.js', 'utf8').replace(/typeof module[^\n]*/, '')), 'renderer code has no Node/Electron access');
  const acts = [...js.matchAll(/data-act="(\w+)"/g)].map(m => m[1]);
  const handled = new Set(['approve', 'cancel', 'pause', 'resume', 'retry']);
  ok(acts.length >= 5 && acts.every(a => handled.has(a)), 'every button in the panel has a backend action', acts.join());
  ok(/act === 'retry'/.test(js) && /\/api\/agent\/plan/.test(js), 'retry goes through the normal plan endpoint (new plan, approval required)');

  // ---- real HTTP lifecycle the panel uses ----
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-tv-')), dd = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-tvd-'));
  const agent = createAgent({ researchExecute: async () => {}, sales, dataDir: dd, workspace: ws });
  const app = express(); app.use(express.json()); app.use('/api/agent', createRouter(agent));
  const srv = await new Promise(r => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}/api/agent`;
  const call = async (p, m = 'GET', b) => { const r = await fetch(base + p, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return { code: r.status, body: await r.json() }; };
  const until = async (id, states) => { for (let i = 0; i < 400; i++) { const v = (await call('/run/' + id)).body; if (states.includes(v.status)) return v; await wait(30); } return (await call('/run/' + id)).body; };

  let { body: v } = await call('/plan', 'POST', { goal: 'create notes.txt with "hello"' });
  ok(v.task === 'create notes.txt with "hello"' && v.status === 'awaiting_approval' && v.plan.length === 1 && v.kind === 'agent', 'API returns the submitted goal and plan awaiting approval');
  ok(!fs.existsSync(path.join(ws, 'notes.txt')), 'nothing ran before approval');
  v = (await call(`/run/${v.id}/approve`, 'POST')).body; v = await until(v.id, ['completed', 'failed']);
  ok(v.status === 'completed' && v.verdict === 'VERIFIED' && v.steps[1].state === 'done' && P(v) === 'Verified/ok', 'approved task completes VERIFIED; the panel would show Verified');
  ok((await call(`/run/${v.id}/approve`, 'POST')).code === 409, 'approving a finished task is rejected (409), so the panel cannot fake it');

  // failed -> retry produces a NEW awaiting-approval task (same goal), old task untouched
  let f = (await call('/plan', 'POST', { goal: 'create notes.txt with "again"' })).body;
  f = (await call(`/run/${f.id}/approve`, 'POST')).body; f = await until(f.id, ['completed', 'failed']);
  ok(f.status === 'failed' && TV.canRetry(f) && /already exists/.test(f.error) && /NOT verified/.test(TV.outcome(f).text), 'existing-file write fails with a clear error and offers retry');
  const re = (await call('/plan', 'POST', { goal: f.task })).body;
  ok(re.id !== f.id && re.status === 'awaiting_approval' && re.task === f.task && (await call('/run/' + f.id)).body.status === 'failed', 'retry = new plan from the same goal awaiting approval; old task stays failed');
  await call(`/run/${re.id}/cancel`, 'POST');
  ok((await call('/run/' + re.id)).body.status === 'cancelled' && TV.canRetry((await call('/run/' + re.id)).body), 'cancel before approval -> cancelled (retry offered)');

  // unsupported
  const u = (await call('/plan', 'POST', { goal: 'teleport me to the moon' })).body;
  ok(u.status === 'unsupported' && u.error && u.task === 'teleport me to the moon' && !TV.canRetry(u), 'unsupported request keeps the goal, explains why, offers no retry');

  // step approval gate (dev.run is gated) shows pending info and can be cancelled
  const g = (await call('/plan', 'POST', { goal: 'what is the node version' })).body;
  await call(`/run/${g.id}/approve`, 'POST');
  const gv = await until(g.id, ['awaiting_step_approval', 'completed', 'failed']);
  ok(gv.status === 'awaiting_step_approval' && gv.pending && gv.pending.reason && P(gv) === 'Approval needed/wait', 'gated step pauses with a reason and the "Approval needed" state');
  await call(`/run/${g.id}/cancel`, 'POST'); const gc = await until(g.id, ['cancelled']);
  ok(gc.status === 'cancelled' && gc.steps[1] === undefined || (gc.steps[1] && gc.steps[1].state !== 'done'), 'cancelling at the gate runs nothing');

  srv.close();
  for (const r of [ws, dd]) fs.rmSync(r, { recursive: true, force: true });
  console.log(fails ? `\n${fails} TASKVIEW TEST(S) FAILED` : '\nALL TASKVIEW TESTS PASSED');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
