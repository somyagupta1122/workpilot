'use strict';
// Model-backed planner adapter (OpenAI-compatible chat endpoint). It only PROPOSES a structured plan from the user's goal;
// agent/plan.js validates it and the normal executor runs it. The model never sees tool output or web content.
//
// FREE / LOCAL REQUIREMENTS (nothing is bundled or downloaded by WorkPilot):
//   Run any local OpenAI-compatible server yourself, then point WorkPilot at it:
//     Ollama     : install from ollama.com, `ollama pull <small-instruct-model>`, then
//                  WORKPILOT_LLM_PROVIDER=ollama  WORKPILOT_LLM_MODEL=<model>          (url defaults to http://127.0.0.1:11434/v1/chat/completions)
//     LM Studio  : start its local server, WORKPILOT_LLM_PROVIDER=lmstudio WORKPILOT_LLM_MODEL=<model>   (http://127.0.0.1:1234/v1/...)
//     llama.cpp  : `llama-server -m model.gguf`, WORKPILOT_LLM_PROVIDER=llamacpp                         (http://127.0.0.1:8080/v1/...)
//     Custom     : WORKPILOT_LLM_URL=<full chat-completions URL>
//   Optional: WORKPILOT_LLM_TIMEOUT_MS (default 60000), WORKPILOT_LLM_KEY (only if your local server requires one; never logged).
//   Only loopback addresses are accepted by default so a hosted (possibly metered/paid) API is never used by accident.
//   Set WORKPILOT_LLM_ALLOW_REMOTE=1 to deliberately use another host; WorkPilot cannot know whether that is free.
const PRESETS = {
  ollama: 'http://127.0.0.1:11434/v1/chat/completions',
  lmstudio: 'http://127.0.0.1:1234/v1/chat/completions',
  llamacpp: 'http://127.0.0.1:8080/v1/chat/completions',
};
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const MAX_PROPOSED_STEPS = 13; // validator allows 12; one extra lets an oversized plan be rejected rather than silently truncated
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };

// Reasons a model could not give a usable answer. `unavailable` = nothing was proposed (safe to fall back); `malformed` = it answered badly.
class ModelError extends Error { constructor(kind, msg) { super(msg); this.kind = kind; } }

function resolveConfig(opts = {}, env = process.env) {
  const provider = (opts.llmProvider || env.WORKPILOT_LLM_PROVIDER || '').toLowerCase();
  const url = opts.llmUrl || env.WORKPILOT_LLM_URL || PRESETS[provider];
  if (!url) return null; // no model configured: rule-based only
  let host;
  try { const u = new URL(url); if (!/^https?:$/.test(u.protocol)) throw new Error(); host = u.hostname; } catch { return { error: 'WORKPILOT_LLM_URL is not a valid http(s) URL' }; }
  const allowRemote = opts.llmAllowRemote ?? env.WORKPILOT_LLM_ALLOW_REMOTE === '1';
  if (!LOOPBACK.has(host) && !allowRemote) return { error: `Model host "${host}" is not local. Hosted APIs may be paid; set WORKPILOT_LLM_ALLOW_REMOTE=1 to use it deliberately.` };
  const model = opts.llmModel || env.WORKPILOT_LLM_MODEL;
  if (!model) return { error: 'WORKPILOT_LLM_MODEL is required (the name of the model your local server should use)' };
  return { url, model, key: env.WORKPILOT_LLM_KEY || null, timeoutMs: Number(opts.llmTimeoutMs || env.WORKPILOT_LLM_TIMEOUT_MS) || 60000, provider: provider || 'custom' };
}

function systemPrompt(registry) {
  const catalog = registry.list().map(t => `- ${t.name} [${t.category}]: ${t.description}\n    args: ${Object.entries(t.args).map(([k, v]) => `${k}:${v.type}${v.required ? '*' : ''}`).join(', ') || '(none)'}`).join('\n');
  return 'You are the planning component of a desktop agent. Convert the user\'s goal into a JSON plan using ONLY these tools:\n' + catalog + '\n\n' +
    'Reply with JSON only, no prose: {"steps":[{"tool":"name","args":{...},"dependsOn":[1]?,"expects":{"field":"string|array|object|number|boolean"}?}]}\n' +
    'If the goal cannot be done with these tools, or is ambiguous, reply {"steps":[],"unsupported":"short reason or clarifying question"}. Never invent tools or arguments.\n' +
    'A later step may use an earlier step\'s output ONLY as an entire string "$N.field" (N = earlier step number) in data arguments such as content, text, rows, items. ' +
    'Paths, URLs, commands, browser actions and flags (overwrite) must be literal values written by you from the user\'s goal. ' +
    'Do not include risk, approval, permission or "approved" fields: the user approves steps, not you. Use at most 12 steps.';
}

function extractJson(content) {
  const s = String(content || '').replace(/```(?:json)?/gi, '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new ModelError('malformed', 'model reply contained no JSON object');
  try { return JSON.parse(s.slice(a, b + 1)); } catch { throw new ModelError('malformed', 'model reply was not valid JSON'); }
}

function modelPlanner({ url, model, key, timeoutMs = 60000, provider = 'custom', fetchImpl = fetch }) {
  const meta = { name: `llm:${model}`, kind: 'llm', provider, note: 'Plan PROPOSED by a model; validated by the plan validator and run by the normal executor with the same approvals.' };
  return {
    meta,
    async plan(goal, ctx) {
      let res;
      try {
        res = await fetchImpl(url, {
          method: 'POST', signal: AbortSignal.timeout(timeoutMs),
          headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
          body: JSON.stringify({ model, temperature: 0, stream: false, messages: [{ role: 'system', content: systemPrompt(ctx.registry) }, { role: 'user', content: String(goal).slice(0, 2000) }] }),
        });
      } catch (e) { throw new ModelError('unavailable', e && e.name === 'TimeoutError' ? `model timed out after ${timeoutMs} ms` : 'model endpoint unreachable'); }
      if (!res.ok) throw new ModelError('unavailable', 'model endpoint returned HTTP ' + res.status);
      let body; try { body = await res.json(); } catch { throw new ModelError('malformed', 'model endpoint returned non-JSON'); }
      const parsed = extractJson((((body && body.choices && body.choices[0]) || {}).message || {}).content);
      if (!Array.isArray(parsed.steps)) throw new ModelError('malformed', 'model reply had no steps array');
      // Steps are passed through UNCHANGED (including any bogus extra fields) so the validator can reject self-approval attempts.
      return { steps: parsed.steps.slice(0, MAX_PROPOSED_STEPS), unsupported: typeof parsed.unsupported === 'string' ? clip(parsed.unsupported, 300) : undefined, planner: meta };
    },
  };
}

// Cheap reachability probe for diagnostics (GET base /models). Never throws.
async function probe(cfg, fetchImpl = fetch) {
  try { const r = await fetchImpl(cfg.url.replace(/\/chat\/completions\/?$/, '/models'), { signal: AbortSignal.timeout(3000) }); return r.ok; } catch { return false; }
}

module.exports = { modelPlanner, resolveConfig, probe, ModelError, PRESETS, systemPrompt, extractJson };
