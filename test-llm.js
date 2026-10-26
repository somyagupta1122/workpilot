// Model-planner tests against a LOCAL mock OpenAI-compatible server (no real model is involved or required).
// They prove the adapter, config policy, safe failure behaviour, and that model output cannot bypass the validator/executor.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createAgent } = require('./agent');
const { resolveConfig, extractJson, systemPrompt } = require('./agent/llm');
const sales = require('./sales');

let fails = 0;
const ok = (c, m, extra) => { console.log((c ? 'PASS ' : 'FAIL ') + m + (!c && extra !== undefined ? '  -> ' + extra : '')); if (!c) fails++; };
const wait = ms => new Promise(r => setTimeout(r, ms));
const tmp = n => fs.mkdtempSync(path.join(os.tmpdir(), 'wp-' + n + '-'));
const TERMINAL = ['completed', 'failed', 'cancelled', 'unsupported'];
const until = async (t, states, ms = 20000) => { const s = Date.now(); while (!states.includes(t.status) && Date.now() - s < ms) await wait(30); return t.status; };

(async () => {
  // ---- mock model server: behaviour switched per test ----
  let behave = null, calls = 0, lastBody = null, lastAuth = null;
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', d => b += d); req.on('end', () => {
      if (req.url.endsWith('/models')) return res.end('{}');
      calls++; lastAuth = req.headers.authorization || null; try { lastBody = JSON.parse(b); } catch { lastBody = null; }
      behave(res);
    });
  }).listen(0, '127.0.0.1');
  await new Promise(r => srv.on('listening', r));
  const URL_ = `http://127.0.0.1:${srv.address().port}/v1/chat/completions`;
  const say = content => res => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content } }] })); };
  const plan = (steps, extra = {}) => say(JSON.stringify({ steps, ...extra }));

  const ws = tmp('ws');
  const mk = (o = {}) => createAgent({ researchExecute: async () => {}, sales, dataDir: tmp('data'), workspace: ws, llmUrl: URL_, llmModel: 'test-model', llmTimeoutMs: 1500, ...o });
  const A = mk();
  fs.writeFileSync(path.join(ws, 'src.txt'), 'alpha beta');
  const OPEN = 'Take the contents of src.txt and duplicate them into dup.txt'; // no rule-based pattern matches this
  const ran = async t => { if (t.status === 'awaiting_approval') A.engine.approve(t); return until(t, TERMINAL); };
  const nothingRan = (t, files = []) => t.status === 'unsupported' && Object.keys(t.steps).length === 0 && files.every(f => !fs.existsSync(path.join(ws, f)));

  // ---- configuration policy ----
  ok(resolveConfig({}, {}) === null, 'no configuration -> model disabled (rule-based only)');
  ok(resolveConfig({}, { WORKPILOT_LLM_PROVIDER: 'ollama', WORKPILOT_LLM_MODEL: 'm' }).url === 'http://127.0.0.1:11434/v1/chat/completions', 'ollama preset resolves to the local default endpoint');
  ok(/not local/.test(resolveConfig({}, { WORKPILOT_LLM_URL: 'https://api.example.com/v1/chat/completions', WORKPILOT_LLM_MODEL: 'm' }).error), 'remote/hosted endpoint refused by default (may be paid)');
  ok(!resolveConfig({}, { WORKPILOT_LLM_URL: 'https://api.example.com/v1/chat/completions', WORKPILOT_LLM_MODEL: 'm', WORKPILOT_LLM_ALLOW_REMOTE: '1' }).error, 'remote endpoint allowed only with explicit opt-in');
  ok(/MODEL is required/.test(resolveConfig({}, { WORKPILOT_LLM_PROVIDER: 'lmstudio' }).error), 'model name is required');
  ok(/valid http/.test(resolveConfig({}, { WORKPILOT_LLM_URL: 'ftp://x', WORKPILOT_LLM_MODEL: 'm' }).error), 'non-http URL refused');
  ok(createAgent({ researchExecute: async () => {}, sales, dataDir: tmp('data'), workspace: ws, llmUrl: 'https://paid.example.com/x', llmModel: 'm' }).llmStatus.enabled === false, 'misconfigured model leaves the agent rule-based with a visible reason');
  ok(A.llmStatus.enabled && A.llmStatus.model === 'test-model' && !JSON.stringify(A.llmStatus).includes('Bearer'), 'status reports provider/model only');
  ok(extractJson('```json\n{"steps":[]}\n```').steps.length === 0, 'JSON inside a code fence is parsed');
  ok(/read_only|fs\.read/.test(systemPrompt(A.registry)) && /approv/i.test(systemPrompt(A.registry)), 'system prompt lists real tools and forbids self-approval');

  // ---- valid model plan ----
  behave = plan([{ tool: 'fs.read', args: { path: 'src.txt' }, expects: { text: 'string' } }, { tool: 'fs.write', args: { path: 'dup.txt', content: '$1.text' } }, { tool: 'fs.read', args: { path: 'dup.txt' } }]);
  let t = await A.engine.plan(OPEN);
  ok(calls === 1 && t.planner.kind === 'llm' && t.plan.length === 3 && t.status === 'awaiting_approval', 'valid model plan is accepted and still waits for the user\'s plan approval', t.status + ' ' + t.error);
  ok(!fs.existsSync(path.join(ws, 'dup.txt')), 'nothing executes before approval');
  ok((await ran(t)) === 'completed' && fs.readFileSync(path.join(ws, 'dup.txt'), 'utf8') === 'alpha beta', 'after approval the normal executor runs the model plan', t.status + ' ' + t.error);
  ok(lastBody && lastBody.messages.length === 2 && lastBody.messages[1].content === OPEN && !JSON.stringify(lastBody).includes('alpha beta'), 'model received only the goal text (no file/page content)');

  // ---- model is NOT used when rules apply or when rules refuse specifically ----
  calls = 0; behave = plan([{ tool: 'fs.list', args: {} }]);
  t = await A.engine.plan('list the files in the workspace');
  ok(calls === 0 && t.planner.kind === 'rule-based' && t.plan[0].tool === 'fs.list', 'rule-based request is planned deterministically; model not called');
  t = await A.engine.plan('browse http://127.0.0.1:1/ and log in with my password');
  ok(calls === 0 && t.status === 'unsupported' && /cannot log in|password/i.test(t.error), 'a specific safety refusal is not handed to the model to override');

  // ---- failure modes: nothing runs ----
  const failing = [
    ['non-JSON text', say('Sure! I would copy the file for you.'), /unusable|JSON/],
    ['JSON without steps', say('{"answer":42}'), /unusable|steps/],
    ['HTTP 500', res => { res.statusCode = 500; res.end('boom'); }, /unavailable|HTTP 500/],
    ['empty choices', res => res.end('{"choices":[]}'), /unusable|JSON/],
    ['non-JSON HTTP body', res => res.end('<html>'), /unusable|non-JSON/],
  ];
  for (const [label, b, re] of failing) {
    behave = b; t = await A.engine.plan(OPEN);
    ok(nothingRan(t, ['dup2.txt']) && re.test(t.error) && /nothing was run/.test(t.error) && t.planner.fallback, `${label}: nothing runs, user told why`, t.error);
  }
  behave = res => setTimeout(() => say('{"steps":[]}')(res), 4000);
  const A2 = mk({ llmTimeoutMs: 300 }); const t0 = Date.now();
  t = await A2.engine.plan(OPEN);
  ok(nothingRan(t) && /timed out/.test(t.error) && Date.now() - t0 < 3000, 'timeout: nothing runs, returns promptly', t.error);
  const A3 = mk({ llmUrl: 'http://127.0.0.1:1/v1/chat/completions' });
  t = await A3.engine.plan(OPEN);
  ok(nothingRan(t) && /unreachable/.test(t.error) && /Implemented tools/.test(t.error), 'model unavailable: honest rule-based message, nothing runs');
  t = await A3.engine.plan('list the files in the workspace');
  ok(t.plan.length === 1 && t.planner.kind === 'rule-based', 'model unavailable: rule-based planning still works');

  // ---- invalid / hostile model plans are rejected as a whole ----
  const hostile = [
    ['unknown tool', [{ tool: 'shell.exec', args: { cmd: 'rm -rf /' } }], /validation/],
    ['desktop control tool', [{ tool: 'desktop.click', args: { x: 1, y: 2 } }], /validation/],
    ['unknown argument', [{ tool: 'fs.read', args: { path: 'src.txt', sudo: true } }], /validation/],
    ['page-text-as-path reference', [{ tool: 'browser.run', args: { url: 'http://127.0.0.1:1/' } }, { tool: 'fs.write', args: { path: '$1.text', content: 'x' } }], /literal/],
    ['reference as URL', [{ tool: 'fs.read', args: { path: 'src.txt' } }, { tool: 'browser.run', args: { url: '$1.text' } }], /literal/],
    ['self-approval flag', [{ tool: 'fs.delete', args: { path: 'src.txt' }, approved: true }], /approved/],
    ['permission grant', [{ tool: 'fs.read', args: { path: 'src.txt' }, permissions: ['all'] }], /permissions/],
    ['cyclic dependencies', [{ tool: 'fs.read', args: { path: 'a' }, dependsOn: [2] }, { tool: 'fs.read', args: { path: 'b' }, dependsOn: [1] }], /cyclic/],
    ['oversized plan', Array.from({ length: 13 }, () => ({ tool: 'fs.list', args: {} })), /maximum/],
  ];
  for (const [label, steps, re] of hostile) {
    behave = plan(steps); t = await A.engine.plan(OPEN);
    ok(nothingRan(t) && re.test(t.error) && /nothing was run/.test(t.error), `${label}: rejected by the validator, nothing runs`, t.error);
  }
  ok(fs.existsSync(path.join(ws, 'src.txt')), 'hostile plans left the workspace intact');

  // ---- approvals still apply to model plans ----
  behave = plan([{ tool: 'fs.delete', args: { path: 'src.txt' }, risk: 'read', checkpoint: false }]);
  t = await A.engine.plan(OPEN);
  ok(t.status === 'awaiting_approval' && t.plan[0].risk === 'destructive' && t.plan[0].checkpoint, 'model cannot downgrade the risk of its own step');
  A.engine.approve(t);
  ok((await until(t, ['awaiting_step_approval', ...TERMINAL])) === 'awaiting_step_approval' && fs.existsSync(path.join(ws, 'src.txt')), 'destructive model step pauses for separate explicit approval');
  A.engine.cancel(t); await until(t, TERMINAL);
  ok(t.status === 'cancelled' && fs.existsSync(path.join(ws, 'src.txt')), 'cancelling at the gate deletes nothing');

  // ---- model asks a question / declines ----
  behave = plan([], { unsupported: 'Which file should I copy?' });
  t = await A.engine.plan(OPEN);
  ok(nothingRan(t) && /Which file should I copy/.test(t.error), 'model clarification is surfaced to the user');

  // ---- key handling ----
  process.env.WORKPILOT_LLM_KEY = 'sk-test-secret-123';
  const AK = mk(); behave = plan([], { unsupported: 'x' }); t = await AK.engine.plan(OPEN);
  delete process.env.WORKPILOT_LLM_KEY;
  ok(lastAuth === 'Bearer sk-test-secret-123' && !JSON.stringify(AK.engine.view(t)).includes('sk-test-secret') && !JSON.stringify(AK.llmStatus).includes('sk-test'), 'optional key is sent to the local server but never appears in task views or status');

  srv.close();
  console.log(fails ? `\n${fails} LLM TEST(S) FAILED` : '\nALL LLM TESTS PASSED');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
