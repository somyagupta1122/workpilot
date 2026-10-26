'use strict';
// Structured plan representation + validator. This is the ONLY door between "task interpretation" and "execution".
//
// PLANNER INTERFACE (documented contract)
//   A planner is either a function `(goal, ctx) => proposal` or an object `{ meta, plan(goal, ctx) => proposal | Promise<proposal> }`.
//   ctx = { registry, contacts, ... } (read-only view of what exists). A planner sees ONLY the user's goal, never tool output or web content.
//   proposal = {
//     steps: [ ProposedStep ],          // empty + `unsupported` = ask the user / report a limitation (never invent a plan)
//     unsupported?: string,             // human-readable clarification request or limitation
//     planner: { name, kind?, note? },
//   }
//   ProposedStep = {
//     tool: string,                     // must be registered
//     args: object,                     // validated against the tool's schema; "$N.field" strings are data references (see below)
//     dependsOn?: number[],             // optional extra ordering constraints (1-based ids of EARLIER steps)
//     expects?: { field: type }[]|object// optional: names/types of output fields later steps consume; checked when the step finishes
//   }
//   Anything else on a step (risk, approved, approval, permissions, ...) is rejected: approval and risk are decided by the
//   registry + user, never by the proposal.
//
// DATA REFERENCES: a string exactly of the form "$N.field" (N = earlier step id) is replaced by that step's result.data.field.
//   Allowed only in data arguments; forbidden in control arguments (see NO_REF_ARGS in registry.js) so tool output / web content
//   can never become a URL, path, tool name, browser action, approval flag or permission.
//
// NORMALISED STEP (what the engine stores & executes):
//   { id, tool, category, risk, dependsOn[], inputs[], args, expects, title, detail, checkpoint }
//   Runtime state lives in task.steps[id] = { state: running|done|failed|blocked, verdict, note }, results in task.results[id],
//   evidence in task.evidence[].
const { validateArgs, collectRefs, STEP_APPROVAL } = require('./registry');
const { redact } = require('./security');

const MAX_STEPS = 12;
const STEP_KEYS = new Set(['tool', 'args', 'dependsOn', 'expects']);
// Fields the validator always recomputes itself. A proposal may mention them (legacy planners do) but they are IGNORED, never trusted.
const DERIVED_KEYS = new Set(['id', 'risk', 'checkpoint', 'category', 'title', 'detail', 'inputs']);
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };
const TYPES = new Set(['string', 'number', 'boolean', 'array', 'object']);

function findCycle(deps) { // deps: Map id -> [ids]
  const state = new Map();
  const visit = id => {
    if (state.get(id) === 1) return true;
    if (state.get(id) === 2) return false;
    state.set(id, 1);
    for (const d of deps.get(id) || []) if (deps.has(d) && visit(d)) return true;
    state.set(id, 2); return false;
  };
  return [...deps.keys()].some(visit);
}

// Returns { plan } or { error }. `opts.allowedCategories` (optional Set/array) restricts capabilities.
function validatePlan(proposal, registry, opts = {}) {
  try {
    if (!proposal || !Array.isArray(proposal.steps)) throw new Error('plan has no steps array');
    const steps = proposal.steps;
    if (steps.length > MAX_STEPS) throw new Error(`plan has ${steps.length} steps; the maximum is ${MAX_STEPS}`);
    const allowed = opts.allowedCategories ? new Set(opts.allowedCategories) : null;
    const total = steps.length;
    const deps = new Map();
    const normalised = steps.map((s, i) => {
      const id = i + 1;
      if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error(`step ${id} is malformed`);
      for (const k of Object.keys(s)) if (!STEP_KEYS.has(k) && !DERIVED_KEYS.has(k)) throw new Error(`step ${id}: unexpected field "${k}" (risk, approvals and permissions are decided by the registry and the user, not by a plan)`);
      if (typeof s.tool !== 'string') throw new Error(`step ${id}: tool must be a string naming a registered tool`);
      const tool = registry.get(s.tool);
      if (!tool) throw new Error(`unknown tool "${clip(s.tool, 60)}"`);
      if (allowed && !allowed.has(tool.category)) throw new Error(`step ${id}: capability "${tool.category}" is not permitted for this task`);
      const args = s.args === undefined ? {} : s.args;
      validateArgs(tool, args, id);
      const refs = collectRefs(args);
      for (const r of refs) {
        if (!Number.isInteger(r.step) || r.step < 1 || r.step > total) throw new Error(`step ${id}: reference ${r.ref} points to a step that does not exist`);
      }
      let extra = [];
      if (s.dependsOn !== undefined) {
        if (!Array.isArray(s.dependsOn) || !s.dependsOn.every(Number.isInteger)) throw new Error(`step ${id}: dependsOn must be an array of step numbers`);
        for (const d of s.dependsOn) if (d < 1 || d > total) throw new Error(`step ${id}: dependsOn ${d} refers to a step that does not exist`);
        extra = s.dependsOn;
      }
      let expects = null;
      if (s.expects !== undefined) {
        if (!s.expects || typeof s.expects !== 'object' || Array.isArray(s.expects) || !Object.values(s.expects).every(v => TYPES.has(v))) throw new Error(`step ${id}: expects must map field names to one of ${[...TYPES].join('/')}`);
        expects = s.expects;
      }
      const dependsOn = [...new Set([...refs.map(r => r.step), ...extra])].sort((a, b) => a - b);
      deps.set(id, dependsOn);
      const risk = registry.riskOf(tool, args); // never taken from the proposal
      let detail;
      try { detail = tool.describe ? tool.describe(args) : JSON.stringify(args); } catch (e) { throw new Error(`step ${id}: ${e.message}`); }
      return { id, tool: tool.name, category: tool.category, risk, dependsOn, inputs: refs.map(r => r.ref), args, expects, title: tool.name, detail: redact(clip(detail, 300)), checkpoint: STEP_APPROVAL.has(risk) };
    });
    for (const [id, d] of deps) {
      if (d.includes(id)) throw new Error(`step ${id} depends on itself (cyclic plan)`);
    }
    if (findCycle(deps)) throw new Error('plan has cyclic dependencies');
    for (const [id, d] of deps) for (const x of d) if (x > id) throw new Error(`step ${id} depends on later step ${x}; steps run in order, so inputs must come from earlier steps`);
    return { plan: normalised };
  } catch (e) { return { error: e.message }; }
}

// Checks a finished step's declared `expects` against its actual output. Returns an error string or null.
function checkExpects(step, result) {
  if (!step.expects) return null;
  const data = (result && result.data) || {};
  for (const [field, type] of Object.entries(step.expects)) {
    const v = data[field];
    const okType = type === 'array' ? Array.isArray(v) : v !== undefined && v !== null && typeof v === type && !Array.isArray(v);
    if (!okType) return `Step ${step.id} (${step.tool}) did not produce expected output "${field}" of type ${type}`;
  }
  return null;
}

module.exports = { validatePlan, checkExpects, MAX_STEPS };
