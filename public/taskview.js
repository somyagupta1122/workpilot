'use strict';
// Pure presentation helpers for the companion panel (no DOM, no network, no storage). Loaded by companion.html and unit-tested in Node.
// They only translate the backend's own task state into labels; nothing here invents progress or verification.
(function (root) {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ACTIVE = ['awaiting_approval', 'awaiting_step_approval', 'running', 'paused'];

  // Overall verdict of a finished task, taken from the backend (agent: run.verdict; classic/sales: run.verification).
  function verdictOf(run) {
    if (run.verdict) return run.verdict;
    if (run.verification) return run.verification.verdict || (run.verification.passed ? 'VERIFIED' : 'FAILED');
    return null;
  }

  function pillInfo(run) {
    const s = run.status, v = verdictOf(run);
    const map = {
      awaiting_approval: ['Awaiting approval', 'wait'], awaiting_step_approval: ['Approval needed', 'wait'], running: ['Running', 'run'], paused: ['Paused', 'wait'],
      failed: ['Failed', 'bad'], cancelled: ['Cancelled', 'bad'], unsupported: ['Not supported', 'bad'],
    };
    if (s === 'completed') return v === 'VERIFIED' ? ['Verified', 'ok'] : v === 'FAILED' ? ['Failed', 'bad'] : ['Unverified', 'unv'];
    return map[s] || ['Idle', 'idle'];
  }

  const STEP_LABEL = { running: 'running', done: 'done', failed: 'failed', blocked: 'not run', pending: 'waiting' };
  function stepState(run, p) {
    const st = run.steps && run.steps[p.id];
    if (st) return st.state;
    return 'pending';
  }
  const stepLabel = state => STEP_LABEL[state] || state;

  // One-line, honest summary of how the task ended (null while it is still active).
  function outcome(run) {
    const v = verdictOf(run), total = run.plan ? run.plan.length : 0;
    const done = run.plan ? run.plan.filter(p => stepState(run, p) === 'done').length : 0;
    switch (run.status) {
      case 'completed': return { cls: v === 'VERIFIED' ? 'ok' : 'unv', text: v === 'VERIFIED' ? `Completed and VERIFIED independently (${done}/${total} steps).` : `Completed but ${v || 'UNVERIFIED'}: some steps have no independent verification.` };
      case 'failed': return { cls: 'bad', text: `Failed (${done}/${total} steps completed). Result is NOT verified.` };
      case 'cancelled': return { cls: 'bad', text: `Cancelled by you (${done}/${total} steps had completed). Anything already written stays on disk.` };
      case 'unsupported': return { cls: 'bad', text: 'Not supported: nothing was run.' };
      default: return null;
    }
  }

  // Retrying never re-runs the old task: it asks the planner for a NEW plan from the same goal, which needs approval again.
  const canRetry = run => run.kind === 'agent' && ['failed', 'cancelled'].includes(run.status) && !!run.task;

  const goalHtml = run => run.task ? `<div class="goal"><span class="gl">Your goal</span>${esc(run.task)}</div>` : '';
  const api = { esc, ACTIVE, verdictOf, pillInfo, stepState, stepLabel, outcome, canRetry, goalHtml };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.TaskView = api;
})(typeof window !== 'undefined' ? window : globalThis);
