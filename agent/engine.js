'use strict';
// Task engine: PLAN -> APPROVE -> (OBSERVE/ACT per step) -> VERIFY -> ADAPT(retry/stop) -> REPORT.
// Generic over the tool registry; knows nothing about Wikipedia, CSV or sales.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { validateArgs, resolveRefs, STEP_APPROVAL } = require('./registry');
const { validatePlan, checkExpects } = require('./plan');
const { redact } = require('./security');

const now = () => new Date().toISOString();
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };

class Engine {
  constructor({ registry, perms, dataDir, planner, llmPlanner, getContext, deps = {} }) {
    Object.assign(this, { registry, perms, dataDir, planner, llm: llmPlanner || null, getContext: getContext || (() => ({})), deps });
    this.tasks = new Map();
    this.taskDir = path.join(dataDir, 'tasks');
    fs.mkdirSync(this.taskDir, { recursive: true });
  }

  // ---------- planning ----------
  async plan(goal, { baseUrl = null } = {}) {
    const pctx = { registry: this.registry, ...this.getContext() };
    // Policy: the deterministic rule-based planner goes first. A model is consulted ONLY when the rules found nothing to do AND
    // gave an open-ended "no match" (never to override a specific refusal such as "cannot log in"). If the model is unavailable,
    // times out or answers badly, nothing runs and the rule-based message is shown. A rejected model plan is never replaced by a
    // different rule-based plan, so a task cannot silently turn into another action.
    let proposal;
    try { proposal = typeof this.planner === 'function' ? this.planner(goal, pctx) : await this.planner.plan(goal, pctx); } catch (e) { proposal = { steps: [], unsupported: 'The planner failed (' + clip(e.message, 120) + '), so nothing was run.' }; }
    if (!proposal || typeof proposal !== 'object') proposal = { steps: [], unsupported: 'The planner returned no plan.' };
    proposal.planner = proposal.planner || this.planner.meta || { name: 'custom', kind: 'custom' };
    let built = this.build(proposal), fallback = null;
    if (this.llm && !built.error && !(proposal.steps || []).length && proposal.open) {
      try {
        const mp = await this.llm.plan(goal, pctx);
        if (mp && mp.steps) { proposal = mp; built = this.build(mp); if (built.error) built.error = 'The model proposed a plan that failed validation, so nothing was run: ' + clip(built.error, 200); }
      } catch (e) { fallback = 'Model planner ' + (e.kind === 'malformed' ? 'gave an unusable answer' : 'unavailable') + ' (' + clip(e.message, 120) + '); nothing was run'; }
    }

    const t = {
      id: crypto.randomUUID(), kind: 'agent', goal, created: now(), finished: null,
      planner: { ...proposal.planner, ...(fallback ? { fallback } : {}) },
      plan: built.plan || [], steps: {}, results: {}, evidence: [], sources: [], verification: null, verdict: null,
      status: 'awaiting_approval', pending: null, error: null, log: [], approvedSteps: new Set(), planApproved: false,
      cancelled: false, pauseRequested: false, _driving: false, abort: new AbortController(), baseUrl, // baseUrl must be set before drive() starts (read-only plans run immediately)
    };
    if (built.error) { t.status = 'unsupported'; t.error = built.error; this.logLine(t, 'Plan rejected: ' + built.error); }
    else if (!t.plan.length) {
      t.status = 'unsupported';
      t.error = (proposal.unsupported || 'No implemented tool matches this request.') + (fallback ? ` (${fallback}.)` : '') + ` Implemented tools: ${this.registry.list().map(x => x.name).join(', ')}.`;
      this.logLine(t, 'Unsupported request: ' + t.error);
    } else {
      t.needsApproval = t.plan.some(s => s.risk !== 'read');
      this.logLine(t, `Planned ${t.plan.length} step(s) with ${t.planner.name}`);
      if (!t.needsApproval) { t.planApproved = true; t.status = 'running'; }
    }
    this.tasks.set(t.id, t);
    this.save(t);
    if (t.status === 'running') this.drive(t);
    return t;
  }

  // Single validation path for EVERY planner (rule-based, LLM, or a future adapter). See agent/plan.js for the contract.
  build(proposal) { return validatePlan(proposal, this.registry, { allowedCategories: this.deps.allowedCategories }); }

  // ---------- user controls ----------
  approve(t) {
    if (t.status === 'awaiting_approval') { t.planApproved = true; this.logLine(t, 'Plan approved by user'); }
    else if (t.status === 'awaiting_step_approval') { t.approvedSteps.add(t.pending.stepId); this.logLine(t, `Step ${t.pending.stepId} approved by user`); }
    else throw Object.assign(new Error(`Task is ${t.status}`), { code: 409 });
    t.status = 'running'; t.pending = null; this.drive(t);
  }
  cancel(t) {
    if (!['awaiting_approval', 'awaiting_step_approval', 'running', 'paused'].includes(t.status)) return;
    t.cancelled = true; t.abort.abort();
    if (!t._driving) this.finish(t, 'cancelled'); // otherwise the drive loop stops at the next step boundary
    this.logLine(t, 'Cancelled by user');
  }
  pause(t) { if (t.status === 'running') { t.pauseRequested = true; this.logLine(t, 'Pause requested (takes effect between steps)'); } }
  resume(t) {
    if (t.status === 'paused') { t.pauseRequested = false; t.status = 'running'; this.logLine(t, 'Resumed'); this.drive(t); }
    else if (t.pauseRequested) { t.pauseRequested = false; this.logLine(t, 'Pause request withdrawn'); }
    else throw Object.assign(new Error(`Task is ${t.status}`), { code: 409 });
  }

  // ---------- execution ----------
  async drive(t) {
    if (t._driving || !t.planApproved) return;
    t._driving = true;
    try {
      for (;;) {
        if (t.cancelled) return this.finish(t, 'cancelled');
        const step = t.plan.find(s => !t.steps[s.id] || t.steps[s.id].state === 'running');
        if (!step) return this.finalize(t);
        if (t.pauseRequested) { t.status = 'paused'; this.logLine(t, 'Paused'); this.save(t); return; }
        const tool = this.registry.get(step.tool);
        const badDep = (step.dependsOn || []).find(d => !t.steps[d] || t.steps[d].state !== 'done'); // a failed / blocked / unrun input blocks this step
        if (badDep !== undefined) { this.setStep(t, step.id, 'blocked', `Blocked: input step ${badDep} did not complete successfully`); t.error = t.error || `Step ${step.id} blocked by step ${badDep}`; return this.finalize(t); }
        let args;
        try { args = resolveRefs(step.args, t.results); } catch (e) { this.failStep(t, step, e); return this.finalize(t); }
        try { validateArgs(tool, args, Infinity); } catch (e) { this.failStep(t, step, new Error('Resolved input is not valid for this tool: ' + e.message)); return this.finalize(t); } // typed data flow: a referenced output must fit the argument type
        const risk = this.registry.riskOf(tool, args); // re-evaluated at execution time
        if (STEP_APPROVAL.has(risk) && !t.approvedSteps.has(step.id)) {
          t.status = 'awaiting_step_approval';
          t.pending = { stepId: step.id, risk, tool: step.tool, reason: `Step ${step.id} (${step.tool}) is ${risk === 'external' ? 'an external action' : risk === 'exec' ? 'a command execution' : 'destructive'} and needs your explicit approval before it runs.`, detail: step.detail };
          this.logLine(t, t.pending.reason); this.save(t); return;
        }
        t.status = 'running';
        const ok = await this.runStep(t, step, tool, args);
        if (!ok) return this.finalize(t);
      }
    } catch (e) { t.error = e.message; this.finish(t, 'failed', 'FAILED'); }
    finally { t._driving = false; }
  }

  setStep(t, id, state, note, verdict) {
    t.steps[id] = { state, note: redact(clip(note, 400)), ...(verdict ? { verdict } : {}) };
    this.logLine(t, `[step ${id}] ${state}${verdict ? ' ' + verdict : ''}${note ? ': ' + clip(note, 200) : ''}`);
  }
  failStep(t, step, e) { this.setStep(t, step.id, 'failed', e.message, 'FAILED'); t.error = `Step ${step.id} (${step.tool}) failed: ${redact(e.message)}`; }

  async runStep(t, step, tool, args) {
    const ctx = { ...this.getContext(), perms: this.perms, signal: t.abort.signal, baseUrl: t.baseUrl, deps: this.deps, allowLocalNetwork: !!this.deps.allowLocalNetwork };
    this.setStep(t, step.id, 'running', step.detail);
    let result;
    const attempts = tool.retryable ? 2 : 1;
    for (let a = 1; a <= attempts; a++) {
      try { result = await tool.run(args, ctx); break; }
      catch (e) {
        if (a < attempts && !t.cancelled) { this.logLine(t, `[step ${step.id}] attempt ${a} failed (${clip(e.message, 120)}); retrying once`); continue; }
        this.failStep(t, step, e); return false;
      }
    }
    const expErr = checkExpects(step, result);
    if (expErr) { this.failStep(t, step, new Error(expErr)); return false; }
    t.results[step.id] = result;
    if (result.data && Array.isArray(result.data.sources)) t.sources.push(...result.data.sources.map(s => ({ ...s, summary: redact(s.summary) })));
    t.evidence.push({
      step: step.id, tool: step.tool, at: now(), summary: redact(clip(result.summary, 400)), untrusted: !!result.untrusted,
      ...(result.data && typeof result.data.text === 'string' ? { preview: redact(clip(result.data.text, 300)) } : {}),
      ...(result.data && result.data.instructionLikeContent ? { warning: 'Content contained instruction-like text. It was treated as data and did not alter the plan.' } : {}),
      artifacts: result.artifacts || [],
    });

    let v;
    if (!tool.verify) v = { status: 'UNVERIFIED', checks: [], note: 'This tool has no independent verification.' };
    else { try { v = await tool.verify(args, result, ctx); } catch (e) { v = { status: 'FAILED', checks: [{ name: 'Verification could run', pass: false, detail: e.message }] }; } }
    t.evidence[t.evidence.length - 1].verdict = v.status;
    (t.checks = t.checks || []).push(...v.checks.map(c => ({ name: `Step ${step.id} · ${c.name}`, pass: !!c.pass, detail: redact(c.detail) })));
    this.setStep(t, step.id, v.status === 'FAILED' ? 'failed' : 'done', (v.note ? v.note + ' ' : '') + result.summary, v.status);
    if (v.status === 'FAILED') { t.error = `Verification failed at step ${step.id} (${step.tool}). Do not trust this result.`; return false; }
    return true;
  }

  finalize(t) {
    if (t.cancelled) return this.finish(t, 'cancelled');
    // Steps that never ran are recorded as blocked (never silently dropped, never counted as success).
    const bad = new Set(t.plan.filter(s => t.steps[s.id] && t.steps[s.id].state !== 'done').map(s => s.id));
    for (const s of t.plan) if (!t.steps[s.id]) {
      const dep = (s.dependsOn || []).find(d => bad.has(d));
      this.setStep(t, s.id, 'blocked', dep !== undefined ? `Blocked: depends on step ${dep}, which did not complete` : 'Not run: an earlier step failed or the task stopped');
      bad.add(s.id);
    }
    const states = t.plan.map(s => (t.steps[s.id] || {}).verdict || 'NOT_RUN');
    const verdict = states.includes('FAILED') || states.includes('NOT_RUN') ? 'FAILED' : states.every(s => s === 'VERIFIED') ? 'VERIFIED' : 'UNVERIFIED';
    if (verdict === 'FAILED' && !t.error) t.error = 'One or more steps failed.';
    if (verdict === 'UNVERIFIED' && states.includes('NOT_RUN')) t.error = t.error || 'Not all steps ran.';
    t.verification = { passed: verdict === 'VERIFIED', verdict, checks: t.checks || [] };
    this.finish(t, verdict === 'FAILED' ? 'failed' : 'completed', verdict);
  }
  finish(t, status, verdict) {
    t.status = status; t.verdict = verdict || null; t.pending = null; t.finished = now();
    if (status === 'cancelled') t.error = t.error || null;
    this.logLine(t, `Task ${status}${verdict ? ' — ' + verdict : ''}`);
    this.save(t);
  }

  // ---------- views & persistence ----------
  logLine(t, msg) { t.log.push(`${now()} ${redact(msg)}`); }
  view(t) {
    return {
      id: t.id, kind: 'agent', task: t.goal, status: t.status, verdict: t.verdict, planner: t.planner, needsApproval: !!t.needsApproval,
      plan: t.plan.map(({ args, ...p }) => p), steps: t.steps, sources: t.sources, verification: t.verification, evidence: t.evidence,
      pending: t.pending, error: t.error ? redact(t.error) : null, log: t.log, created: t.created, finished: t.finished,
    };
  }
  save(t) { try { fs.writeFileSync(path.join(this.taskDir, t.id + '.json'), redact(JSON.stringify(this.view(t), null, 2))); } catch { /* history is best-effort */ } }
  get(id) { return this.tasks.get(id); }
  history(limit = 30) {
    let files = [];
    try { files = fs.readdirSync(this.taskDir).filter(f => f.endsWith('.json')); } catch { /* none */ }
    return files.map(f => { try { const j = JSON.parse(fs.readFileSync(path.join(this.taskDir, f), 'utf8')); return { id: j.id, task: j.task, status: j.status, verdict: j.verdict, created: j.created, steps: j.plan.length }; } catch { return null; } })
      .filter(Boolean).sort((a, b) => (a.created < b.created ? 1 : -1)).slice(0, limit);
  }
}
module.exports = { Engine };
