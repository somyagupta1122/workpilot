'use strict';
// Adapters that expose the pre-existing WorkPilot workflows as ordinary tools in the registry.
const fs = require('fs');
const { verifyCsv, parseCsv } = require('../../verify');
const { sha256 } = require('../security');

const chk = (name, pass, detail) => ({ name, pass: !!pass, detail: String(detail ?? '') });

function legacyTools(deps) {
  return [
    {
      name: 'research.wikipedia', category: 'research', risk: 'write', retryable: false,
      description: 'Existing research workflow: search English Wikipedia in headless Chromium, extract up to 4 article summaries, write the app-owned file output/report.csv. Wikipedia only (not general web search).',
      args: { topic: { type: 'string', required: true, max: 200 } },
      describe: a => `Research "${a.topic}" on Wikipedia → output/report.csv`,
      async run(a, ctx) {
        const run = { task: a.topic, status: 'running', steps: {}, sources: [], log: [], csv: null, error: null };
        await deps.researchExecute(run);
        if (run.status === 'failed' || !run.sources.length) throw new Error(run.error || 'Research produced no sources');
        const b = fs.readFileSync(run.csv);
        return { summary: `${run.sources.length} Wikipedia page(s) extracted → ${run.csv}`, data: { sources: run.sources, csv: run.csv }, artifacts: [{ path: run.csv, sha256: sha256(b), bytes: b.length }], untrusted: true };
      },
      async verify(a, r) {
        const v = verifyCsv(r.data.csv);
        const rows = parseCsv(fs.readFileSync(r.data.csv, 'utf8')).filter(x => x.some(c => c !== '')).length - 1;
        const checks = [...v.checks, chk('CSV row count equals extracted sources', rows === r.data.sources.length, `${rows}/${r.data.sources.length}`)];
        // Structure is verified independently; the factual accuracy of Wikipedia text is not.
        return { status: checks.every(c => c.pass) ? 'VERIFIED' : 'FAILED', checks, note: 'File structure verified from disk; factual accuracy of the extracted text is not verified.' };
      },
    },
    {
      name: 'sales.email_demo', category: 'business-app', risk: 'external',
      description: 'LOCAL DEMO ONLY: send an email through the simulated CRM/inbox served by this app, then read the Sent folder and CRM activity back in a fresh browser session. Not Gmail/Outlook/real CRM; nothing leaves this machine.',
      args: { contactId: { type: 'string', required: true, max: 20 }, message: { type: 'string', max: 1000 }, simulateFailure: { type: 'boolean' } },
      describe: a => `Send demo email to contact ${a.contactId} via the LOCAL simulated inbox${a.simulateFailure ? ' (fault injection: send will be silently dropped)' : ''}`,
      async run(a, ctx) {
        const run = deps.sales.buildSalesRun(a.contactId, a.message, a.simulateFailure ? 'drop_send' : undefined);
        if (!run) throw new Error('Unknown demo contact (c1 or c2)');
        await deps.sales.executeSales(run, ctx.baseUrl);
        if (!run.verification) throw new Error(run.error || 'Sales run did not reach verification');
        return { summary: `Demo email to ${run.draft.to}; UI said: ${(run.steps[3] || {}).note || 'n/a'}`, data: { draft: run.draft, verification: run.verification, salesStatus: run.status } };
      },
      // The read-back was performed by the sales workflow in a fresh browser context (separate from the acting session).
      async verify(a, r) {
        return { status: r.data.verification.passed ? 'VERIFIED' : 'FAILED', checks: r.data.verification.checks.map(c => chk(c.name, c.passed ?? c.pass, c.detail)) };
      },
    },
  ];
}
module.exports = { legacyTools };
