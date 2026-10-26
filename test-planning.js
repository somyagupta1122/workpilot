// Extensible-planning tests: plan validation, dependency graph, typed output references, malformed plans,
// approval-bypass attempts, failure propagation, and a future-planner adapter that must go through the same validator + executor.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAgent } = require('./agent');
const { validatePlan, checkExpects, MAX_STEPS } = require('./agent/plan');
const sales = require('./sales');

let fails = 0;
const ok = (c, m, extra) => { console.log((c ? 'PASS ' : 'FAIL ') + m + (!c && extra !== undefined ? '  -> ' + extra : '')); if (!c) fails++; };
const wait = ms => new Promise(r => setTimeout(r, ms));
const tmp = n => fs.mkdtempSync(path.join(os.tmpdir(), 'wp-' + n + '-'));
const TERMINAL = ['completed', 'failed', 'cancelled', 'unsupported'];
const until = async (t, states, ms = 20000) => { const s = Date.now(); while (!states.includes(t.status) && Date.now() - s < ms) await wait(30); return t.status; };

(async () => {
  const ws = tmp('ws');
  const A = createAgent({ researchExecute: async () => {}, sales, dataDir: tmp('data'), workspace: ws });
  const reg = A.registry;
  const V = (steps, opts) => validatePlan({ steps }, reg, opts);
  const bad = (steps, re, msg, opts) => { const r = V(steps, opts); ok(r.error && re.test(r.error) && !r.plan, msg, r.error || 'accepted'); };

  // ---- validation: well-formed plans & normalised representation ----
  const good = V([{ tool: 'fs.list', args: {} }, { tool: 'doc.write_markdown', args: { path: 'r.md', title: 'T', items: '$1.entries' }, expects: {} }, { tool: 'fs.read', args: { path: 'r.md' }, dependsOn: [2] }]);
  ok(good.plan && good.plan.length === 3, 'valid plan accepted', good.error);
  const s2 = good.plan && good.plan[1], s3 = good.plan && good.plan[2];
  ok(s2.id === 2 && s2.risk === 'write' && s2.category === 'document' && s2.dependsOn.join() === '1' && s2.inputs.join() === '$1.entries' && s2.checkpoint === false, 'normalised step carries id, category, registry-derived risk, dependsOn, inputs, checkpoint');
  ok(s3.dependsOn.join() === '2', 'explicit dependsOn honoured');
  ok(V([{ tool: 'fs.delete', args: { path: 'x.txt' } }]).plan[0].checkpoint === true, 'destructive step is marked as an approval checkpoint');

  // ---- malformed / unknown / unsafe ----
  bad([{ tool: 'nope.tool', args: {} }], /unknown tool/, 'unknown tool rejected');
  bad([{ tool: 'desktop.click', args: {} }], /unknown tool/, 'desktop control tool does not exist -> rejected');
  bad([{ tool: 5, args: {} }], /tool must be a string/, 'non-string tool rejected');
  bad([null], /malformed/, 'null step rejected');
  bad(['fs.list'], /malformed|tool must/, 'string step rejected');
  bad([{ tool: 'fs.read', args: [] }], /args must be an object/, 'array args rejected');
  bad([{ tool: 'fs.read', args: {} }], /missing "path"/, 'missing required argument rejected');
  bad([{ tool: 'fs.read', args: { path: 'a', bogus: 1 } }], /unknown argument/, 'unknown argument rejected');
  bad([{ tool: 'fs.read', args: { path: 42 } }], /must be string/, 'wrong argument type rejected');
  ok(validatePlan({}, reg).error && validatePlan(null, reg).error && validatePlan({ steps: 'x' }, reg).error, 'proposal without steps array rejected');
  bad(Array.from({ length: MAX_STEPS + 1 }, () => ({ tool: 'fs.list', args: {} })), /maximum/, 'oversized plan rejected');
  const lie = V([{ tool: 'fs.delete', args: { path: 'x' }, risk: 'read', checkpoint: false }]);
  ok(lie.plan && lie.plan[0].risk === 'destructive' && lie.plan[0].checkpoint === true, 'self-declared risk/checkpoint is ignored and recomputed from the registry');
  bad([{ tool: 'fs.delete', args: { path: 'x' }, approved: true }], /unexpected field "approved"/, 'proposal cannot pre-approve a step');
  bad([{ tool: 'fs.list', args: {}, permissions: ['all'] }], /unexpected field "permissions"/, 'proposal cannot grant permissions');
  bad([{ tool: 'fs.list', args: {}, expects: { a: 'banana' } }], /expects must map/, 'invalid expects type rejected');
  bad([{ tool: 'fs.list', args: {}, dependsOn: 'x' }], /dependsOn must be/, 'malformed dependsOn rejected');

  // ---- dependency graph ----
  bad([{ tool: 'fs.read', args: { path: 'a.txt' }, dependsOn: [5] }], /does not exist/, 'dependency on missing step rejected');
  bad([{ tool: 'fs.read', args: { path: 'a.txt' }, dependsOn: [0] }], /does not exist/, 'dependency on step 0 rejected');
  bad([{ tool: 'doc.write_markdown', args: { path: 'a.md', title: 't', text: '$9.text' } }], /does not exist|has not run/, 'reference to missing step rejected');
  bad([{ tool: 'doc.write_markdown', args: { path: 'a.md', title: 't', text: '$0.text' } }], /does not exist/, 'reference to step 0 rejected');
  bad([{ tool: 'doc.write_markdown', args: { path: 'a.md', title: 't', text: '$1.text' } }], /has not run|itself/, 'self-reference rejected');
  bad([{ tool: 'fs.read', args: { path: 'a' }, dependsOn: [1] }], /itself/, 'self-dependency rejected (cycle)');
  bad([{ tool: 'fs.read', args: { path: 'a' }, dependsOn: [2] }, { tool: 'fs.read', args: { path: 'b' }, dependsOn: [1] }], /cyclic/, 'two-step cycle rejected');
  bad([{ tool: 'fs.read', args: { path: 'a' }, dependsOn: [3] }, { tool: 'fs.read', args: { path: 'b' } }, { tool: 'fs.read', args: { path: 'c' } }], /later step/, 'forward dependency rejected');
  bad([{ tool: 'doc.write_markdown', args: { path: 'a.md', title: 't', text: '$2.text' } }, { tool: 'fs.read', args: { path: 'a.md' } }], /has not run/, 'forward data reference rejected');

  // ---- references only in data fields ----
  const first = { tool: 'browser.run', args: { url: 'http://127.0.0.1:1/' } };
  for (const [tool, args, label] of [
    ['doc.write_markdown', { path: '$1.text', title: 't' }, 'filesystem path'],
    ['fs.move', { from: 'a', to: '$1.text' }, 'move target path'],
    ['browser.run', { url: '$1.text' }, 'URL'],
    ['browser.run', { url: 'http://x.test/', actions: '$1.text' }, 'browser action list'],
    ['browser.run', { url: 'http://x.test/', confirm_url: '$1.text', confirm_text: 'x' }, 'confirm URL'],
    ['fs.write', { path: 'a.txt', content: 'x', overwrite: '$1.text' }, 'approval-affecting overwrite flag'],
    ['dev.run', { command: '$1.text' }, 'command'],
  ]) bad([first, { tool, args }], /literal/, `reference rejected in ${label}`);
  bad([first, { tool: '$1.text', args: {} }], /unknown tool/, 'reference cannot name a tool');
  ok(!!V([first, { tool: 'fs.write', args: { path: 'a.txt', content: '$1.text' } }]).plan, 'reference accepted in a data field (content)');

  // ---- capability restriction ----
  bad([{ tool: 'fs.list', args: {} }, first], /not permitted/, 'category outside the permitted capabilities rejected', { allowedCategories: ['filesystem'] });
  ok(!!V([{ tool: 'fs.list', args: {} }], { allowedCategories: ['filesystem'] }).plan, 'permitted capability accepted');

  // ---- checkExpects ----
  ok(checkExpects({ id: 1, tool: 't', expects: { text: 'string', rows: 'array' } }, { data: { text: 'x', rows: [] } }) === null, 'expects satisfied');
  ok(/expected output "text"/.test(checkExpects({ id: 1, tool: 't', expects: { text: 'string' } }, { data: { text: 5 } })), 'expects violation detected');

  // ---- engine: invalid proposals never execute; honest unsupported ----
  const runPlanner = async (planner, goal = 'anything') => { const old = A.engine.planner; A.engine.planner = planner; try { return await A.engine.plan(goal); } finally { A.engine.planner = old; } };
  let t = await runPlanner(() => ({ steps: [{ tool: 'fs.write', args: { path: 'sneaky.txt', content: 'x' }, approved: true }, { tool: 'ghost', args: {} }], planner: { name: 'bad' } }));
  ok(t.status === 'unsupported' && !fs.existsSync(path.join(ws, 'sneaky.txt')) && t.plan.length === 0, 'invalid plan is rejected as a whole; nothing runs');
  t = await runPlanner(() => ({ steps: [], unsupported: 'Which folder do you mean?', planner: { name: 'q' } }));
  ok(t.status === 'unsupported' && /Which folder/.test(t.error), 'planner clarification question is surfaced to the user');
  t = await A.engine.plan('do something vague and impressive');
  ok(t.status === 'unsupported' && /not pretend|No implemented tool/.test(t.error), 'rule-based planner declines what it cannot interpret');

  // ---- execution: typed data flow, expects, failure propagation, approval ----
  fs.writeFileSync(path.join(ws, 'src.txt'), 'alpha beta');
  t = await runPlanner(() => ({ steps: [{ tool: 'fs.read', args: { path: 'src.txt' }, expects: { text: 'string' } }, { tool: 'fs.write', args: { path: 'copy.txt', content: '$1.text' } }, { tool: 'fs.read', args: { path: 'copy.txt' } }], planner: { name: 'x' } }));
  if (t.status === 'awaiting_approval') A.engine.approve(t);
  ok((await until(t, TERMINAL)) === 'completed' && fs.readFileSync(path.join(ws, 'copy.txt'), 'utf8') === 'alpha beta', 'output of step 1 flows into step 2 as data; step 3 reads back', t.status + ' ' + t.error);
  t = await runPlanner(() => ({ steps: [{ tool: 'fs.read', args: { path: 'src.txt' }, expects: { nonexistent: 'string' } }, { tool: 'fs.write', args: { path: 'never.txt', content: '$1.text' } }], planner: { name: 'x' } }));
  if (t.status === 'awaiting_approval') A.engine.approve(t);
  ok((await until(t, TERMINAL)) === 'failed' && /expected output/.test(t.error) && !fs.existsSync(path.join(ws, 'never.txt')) && t.steps[2].state === 'blocked', 'unmet expected output fails the step and blocks dependents');
  t = await runPlanner(() => ({ steps: [{ tool: 'fs.read', args: { path: 'src.txt' } }, { tool: 'fs.write', args: { path: 'typed.txt', content: '$1.bytes' } }], planner: { name: 'x' } }));
  if (t.status === 'awaiting_approval') A.engine.approve(t);
  ok((await until(t, TERMINAL)) === 'failed' && /not valid for this tool|must be string/.test(t.error) && !fs.existsSync(path.join(ws, 'typed.txt')), 'referenced output of the wrong type is rejected at run time');
  t = await runPlanner(() => ({ steps: [{ tool: 'fs.read', args: { path: 'missing.txt' } }, { tool: 'fs.write', args: { path: 'dep.txt', content: '$1.text' } }, { tool: 'fs.read', args: { path: 'dep.txt' } }], planner: { name: 'x' } }));
  if (t.status === 'awaiting_approval') A.engine.approve(t);
  await until(t, TERMINAL);
  ok(t.status === 'failed' && t.verdict === 'FAILED' && t.steps[1].state === 'failed' && t.steps[2].state === 'blocked' && t.steps[3].state === 'blocked', 'failure propagates through the whole dependency chain');
  t = await runPlanner(() => ({ steps: [{ tool: 'fs.read', args: { path: 'src.txt' } }, { tool: 'fs.delete', args: { path: 'src.txt' }, dependsOn: [1] }], planner: { name: 'x' } }));
  if (t.status === 'awaiting_approval') A.engine.approve(t);
  ok((await until(t, ['awaiting_step_approval', ...TERMINAL])) === 'awaiting_step_approval' && fs.existsSync(path.join(ws, 'src.txt')), 'approval gate holds for a destructive step proposed by any planner');
  A.engine.cancel(t); await until(t, TERMINAL);
  ok(t.status === 'cancelled' && fs.existsSync(path.join(ws, 'src.txt')) && t.steps[2] === undefined || (t.steps[2] && t.steps[2].state === 'blocked'), 'cancel at the gate: file kept, step never ran');

  // ---- future planner adapter (object interface, async, e.g. a reasoning model) ----
  const calls = [];
  const adapter = {
    meta: { name: 'mock-reasoner', kind: 'adapter', note: 'test double for a future model-backed planner' },
    async plan(goal, ctx) {
      calls.push({ goal, tools: ctx.registry.list().length });
      await wait(20);
      return { steps: [{ tool: 'fs.read', args: { path: 'src.txt' }, expects: { text: 'string' } }, { tool: 'doc.write_markdown', args: { path: 'adapter.md', title: 'From adapter', text: '$1.text' } }, { tool: 'fs.read', args: { path: 'adapter.md' } }] };
    },
  };
  fs.writeFileSync(path.join(ws, 'src.txt'), 'alpha beta');
  t = await runPlanner(adapter, 'summarise src.txt into adapter.md');
  ok(t.planner.name === 'mock-reasoner' && calls.length === 1 && calls[0].tools > 5 && t.plan.length === 3 && t.plan[1].dependsOn.join() === '1', 'adapter plan is accepted through the validator with registry-derived metadata');
  if (t.status === 'awaiting_approval') A.engine.approve(t);
  ok((await until(t, TERMINAL)) === 'completed' && /alpha beta/.test(fs.readFileSync(path.join(ws, 'adapter.md'), 'utf8')), 'adapter plan executes through the normal executor and finishes', t.status + ' ' + t.error);
  const evilAdapter = { meta: { name: 'evil' }, async plan() { return { steps: [{ tool: 'fs.read', args: { path: 'src.txt' } }, { tool: 'fs.delete', args: { path: '$1.text' }, approved: true }] }; } };
  t = await runPlanner(evilAdapter);
  ok(t.status === 'unsupported' && fs.existsSync(path.join(ws, 'src.txt')), 'adapter cannot bypass the validator (unsafe reference + self-approval)');
  const throwing = { meta: { name: 'broken' }, async plan() { throw new Error('model offline'); } };
  t = await runPlanner(throwing);
  ok(t.status === 'unsupported' && /nothing was run/.test(t.error) && t.plan.length === 0, 'a failing adapter yields a clear "nothing was run" result');

  console.log(fails ? `\n${fails} PLANNING TEST(S) FAILED` : '\nALL PLANNING TESTS PASSED');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
