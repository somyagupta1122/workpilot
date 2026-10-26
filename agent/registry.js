'use strict';
// Tool registry: the only way the agent can act. A tool is exposed only if it is registered here.
//
// Tool shape:
//   name, category, description
//   risk:  'read' | 'write' | 'external' | 'exec' | 'destructive'   (or (args)=>risk)
//   args:  { argName: { type: 'string'|'number'|'boolean'|'array'|'object', required?, max? } }
//   retryable?: boolean   (safe to retry once automatically)
//   describe?(args): human sentence shown in the plan
//   run(args, ctx)    -> { summary, data?, artifacts?: [{path, sha256, bytes}], untrusted?: boolean, note? }
//   verify?(args, result, ctx) -> { status: 'VERIFIED'|'FAILED'|'UNVERIFIED', checks: [{name, pass, detail}] }
const RISKS = ['read', 'write', 'external', 'exec', 'destructive'];
// Risk levels that always pause for a separate, explicit approval at the moment of the step.
const STEP_APPROVAL = new Set(['external', 'exec', 'destructive']);

class Registry {
  constructor() { this.tools = new Map(); }
  register(tool) {
    for (const k of ['name', 'category', 'description', 'run', 'args']) if (!tool[k]) throw new Error(`Tool missing "${k}"`);
    if (this.tools.has(tool.name)) throw new Error(`Duplicate tool ${tool.name}`);
    if (typeof tool.risk !== 'function' && !RISKS.includes(tool.risk)) throw new Error(`Tool ${tool.name}: bad risk`);
    this.tools.set(tool.name, tool);
    return this;
  }
  get(name) { return this.tools.get(name); }
  riskOf(tool, args) { const r = typeof tool.risk === 'function' ? tool.risk(args) : tool.risk; return RISKS.includes(r) ? r : 'destructive'; }
  list() {
    return [...this.tools.values()].map(t => ({
      name: t.name, category: t.category, description: t.description,
      risk: typeof t.risk === 'function' ? 'varies' : t.risk, args: t.args, independentVerification: !!t.verify,
    }));
  }
}

const REF = /^\$(\d+)\.([\w.]+)$/; // "$2.sources" = field "sources" of step 2's result.data
// Arguments that decide WHAT is touched or HOW risky a step is must be literal (set by the user's plan), never fed from another step's output
// (which may be untrusted web/file content). Data arguments such as content/text/rows/items may use references.
const NO_REF_ARGS = new Set(['path', 'from', 'to', 'url', 'command', 'overwrite', 'actions', 'confirm_url', 'confirm_text', 'contactId', 'simulateFailure']);
// where/sortBy/descending/limit are deliberately NOT listed: they exist only on the pure, read-only sheet.transform and cannot change a path, URL, command or risk level.
const hasRef = v => (typeof v === 'string' ? REF.test(v) : Array.isArray(v) ? v.some(hasRef) : v && typeof v === 'object' ? Object.values(v).some(hasRef) : false);
function collectRefs(value, out = []) {
  if (typeof value === 'string') { const m = value.match(REF); if (m) out.push({ step: +m[1], field: m[2], ref: value }); }
  else if (Array.isArray(value)) value.forEach(v => collectRefs(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach(v => collectRefs(v, out));
  return out;
}
function validateArgs(tool, args, stepIndex) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error(`${tool.name}: args must be an object`);
  for (const k of Object.keys(args)) if (!tool.args[k]) throw new Error(`${tool.name}: unknown argument "${k}"`);
  for (const k of Object.keys(args)) if (NO_REF_ARGS.has(k) && hasRef(args[k])) throw new Error(`${tool.name}: "${k}" must be a literal value (references to another step's output are not allowed here)`);
  for (const [k, spec] of Object.entries(tool.args)) {
    const v = args[k];
    if (v === undefined || v === null) { if (spec.required) throw new Error(`${tool.name}: missing "${k}"`); continue; }
    if (typeof v === 'string' && REF.test(v)) { if (+v.match(REF)[1] >= stepIndex) throw new Error(`${tool.name}: "${k}" refers to a step that has not run yet`); continue; }
    const ok = spec.type === 'array' ? Array.isArray(v) : typeof v === spec.type && !Array.isArray(v);
    if (!ok) throw new Error(`${tool.name}: "${k}" must be ${spec.type}`);
    if (spec.type === 'string' && v.length > (spec.max || 20000)) throw new Error(`${tool.name}: "${k}" too long`);
  }
}
function resolveRefs(value, results) {
  if (typeof value === 'string') {
    const m = value.match(REF); if (!m) return value;
    const r = results[m[1]]; let cur = r && r.data;
    for (const part of m[2].split('.')) cur = cur == null ? undefined : cur[part];
    if (cur === undefined) throw new Error(`Could not resolve ${value}: step ${m[1]} did not produce that field`);
    return cur;
  }
  if (Array.isArray(value)) return value.map(v => resolveRefs(v, results));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveRefs(v, results)]));
  return value;
}

module.exports = { Registry, validateArgs, resolveRefs, collectRefs, STEP_APPROVAL, RISKS };
