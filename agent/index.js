'use strict';
// Assembles the general-purpose agent: registry + permissions + planner + engine + HTTP router.
const express = require('express');
const path = require('path');
const { Registry } = require('./registry');
const { Permissions } = require('./security');
const { Engine } = require('./engine');
const { rulePlanner } = require('./planner');
const { modelPlanner, resolveConfig } = require('./llm');
const { tools: fileTools } = require('./tools/files');
const { tools: dataTools } = require('./tools/data');
const { tools: webTools } = require('./tools/web');
const { tools: browserTools } = require('./tools/browser');
const { tools: sysTools } = require('./tools/system');
const { legacyTools } = require('./tools/legacy');

function createAgent(opts) {
  const { researchExecute, sales, dataDir } = opts;
  const workspace = opts.workspace || process.env.WORKPILOT_WORKSPACE || path.join(__dirname, '..', 'workspace');
  const extra = opts.grants || (process.env.WORKPILOT_GRANTS ? process.env.WORKPILOT_GRANTS.split(path.delimiter).filter(Boolean) : []);
  const perms = new Permissions([workspace, ...extra]);

  const registry = new Registry();
  [...fileTools, ...dataTools, ...webTools, ...browserTools, ...sysTools, ...legacyTools({ researchExecute, sales })].forEach(t => registry.register(t));

  // Optional free/local reasoning model (see agent/llm.js for exact requirements). Misconfiguration disables it with a visible reason.
  const llmCfg = resolveConfig(opts);
  const llm = llmCfg && !llmCfg.error ? modelPlanner({ ...llmCfg, fetchImpl: opts.fetchImpl }) : null;
  const llmStatus = llmCfg ? (llmCfg.error ? { enabled: false, reason: llmCfg.error } : { enabled: true, provider: llmCfg.provider, model: llmCfg.model }) : { enabled: false, reason: 'No model configured (rule-based planner only)' };

  const engine = new Engine({
    registry, perms, dataDir, planner: rulePlanner, llmPlanner: llm,
    getContext: () => ({ contacts: sales ? sales.store.contacts : [] }),
    deps: { allowLocalNetwork: !!opts.allowLocalNetwork, browserTestHooks: opts.browserTestHooks }, // hooks are for tests only
  });
  return { engine, registry, perms, llmStatus };
}

function createRouter(agent, opts = {}) {
  const { engine, registry, perms } = agent;
  const r = express.Router();
  const find = (req, res) => { const t = engine.get(req.params.id); if (!t) res.status(404).json({ error: 'Unknown task' }); return t; };
  const localBase = req => `http://${/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '') ? req.headers.host : '127.0.0.1:' + (process.env.PORT || 3000)}`;

  r.get('/tools', (req, res) => res.json({ planner: engine.llm ? engine.llm.meta : { name: 'rule-based-v1', kind: 'rule-based' }, model: agent.llmStatus, tools: registry.list() }));
  r.get('/permissions', (req, res) => res.json({ ...perms.describe(), note: 'WorkPilot can only touch these folders. Configure extra folders with WORKPILOT_GRANTS.' }));
  r.get('/tasks', (req, res) => res.json({ tasks: engine.history() }));
  r.post('/plan', async (req, res) => {
    const goal = String((req.body || {}).goal || '').trim();
    if (goal.length < 3 || goal.length > 600) return res.status(400).json({ error: 'Describe your goal in 3–600 characters.' });
    const t = await engine.plan(goal, { baseUrl: localBase(req) });
    res.json(engine.view(t));
  });
  r.get('/run/:id', (req, res) => { const t = find(req, res); if (t) res.json(engine.view(t)); });
  for (const act of ['approve', 'cancel', 'pause', 'resume']) {
    r.post(`/run/:id/${act}`, (req, res) => {
      const t = find(req, res); if (!t) return;
      if (act === 'approve') t.baseUrl = localBase(req);
      try { engine[act](t); } catch (e) { return res.status(e.code === 409 ? 409 : 500).json({ error: e.message }); }
      res.json(engine.view(t));
    });
  }
  return r;
}

module.exports = { createAgent, createRouter };
