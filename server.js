const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { verifyCsv, HEADERS } = require('./verify');

const app = express();
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const sales = require('./sales'); // local CRM/inbox demo (additive)
app.use('/demo', sales.demo);
app.use('/api/sales', sales.api);

const OUT_DIR = path.join(__dirname, 'output');
const MAX_SOURCES = 4;
const runs = new Map();

const csvCell = v => '"' + String(v ?? '').replace(/"/g, '""').replace(/\r?\n/g, ' ') + '"';
const now = () => new Date().toISOString();

function buildPlan(task) {
  return [
    { id: 1, title: 'Open browser', detail: 'Launch a headless Chromium browser (Playwright).' },
    { id: 2, title: 'Find sources', detail: `Search Wikipedia for "${task}" and pick the top ${MAX_SOURCES} article results.` },
    { id: 3, title: 'Read pages', detail: 'Visit each page and extract title, lead summary, and URL.' },
    { id: 4, title: 'Write CSV', detail: 'Save findings to output/report.csv.' },
    { id: 5, title: 'Verify', detail: 'Re-open the CSV from disk and validate existence, headers, rows, and source URLs.' },
  ];
}

app.post('/api/plan', (req, res) => {
  const task = String(req.body.task || '').trim().slice(0, 200);
  if (task.length < 3) return res.status(400).json({ error: 'Please enter a research task (3+ characters).' });
  const id = crypto.randomUUID();
  const run = { id, task, status: 'awaiting_approval', plan: buildPlan(task), steps: {}, sources: [], verification: null, error: null, csv: null, log: [] };
  runs.set(id, run);
  res.json(publicRun(run));
});

const publicRun = r => ({ id: r.id, task: r.task, status: r.status, plan: r.plan, steps: r.steps, sources: r.sources, verification: r.verification, error: r.error, csv: r.csv, log: r.log });

app.get('/api/run/:id', (req, res) => {
  const r = runs.get(req.params.id);
  r ? res.json(publicRun(r)) : res.status(404).json({ error: 'Unknown run' });
});

app.post('/api/run/:id/cancel', (req, res) => {
  const r = runs.get(req.params.id);
  if (!r) return res.status(404).json({ error: 'Unknown run' });
  if (['awaiting_approval', 'running'].includes(r.status)) { r.status = 'cancelled'; r.log.push(`${now()} Cancelled by user`); }
  res.json(publicRun(r));
});

app.post('/api/run/:id/approve', (req, res) => {
  const r = runs.get(req.params.id);
  if (!r) return res.status(404).json({ error: 'Unknown run' });
  if (r.status !== 'awaiting_approval') return res.status(409).json({ error: `Run is ${r.status}` });
  r.status = 'running';
  execute(r).catch(e => { r.status = 'failed'; r.error = e.message; });
  res.json(publicRun(r));
});

app.get('/api/report.csv', (req, res) => {
  const f = path.join(OUT_DIR, 'report.csv');
  fs.existsSync(f) ? res.download(f) : res.status(404).send('No report yet');
});

const cancelled = r => r.status === 'cancelled';
const setStep = (r, id, state, note) => { r.steps[id] = { state, note: note || '' }; r.log.push(`${now()} [step ${id}] ${state}${note ? ': ' + note : ''}`); };

async function execute(r) {
  let browser;
  try {
    const { chromium } = require('playwright');
    setStep(r, 1, 'running');
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext({ userAgent: 'WorkPilot/0.1 (hackathon research prototype)' });
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    setStep(r, 1, 'done', 'Chromium ' + browser.version());
    if (cancelled(r)) return;

    setStep(r, 2, 'running');
    const searchUrl = 'https://en.wikipedia.org/w/index.php?fulltext=1&ns0=1&search=' + encodeURIComponent(r.task);
    await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
    const links = await page.$$eval('.mw-search-result-heading a', as => as.map(a => a.href));
    let urls = [...new Set(links)].slice(0, MAX_SOURCES);
    if (!urls.length) {
      // Search may redirect straight to an article
      if (/\/wiki\//.test(page.url())) urls = [page.url()];
      else throw new Error('No search results found for this task.');
    }
    setStep(r, 2, 'done', `${urls.length} page(s) found`);

    setStep(r, 3, 'running');
    for (const url of urls) {
      if (cancelled(r)) return;
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        const data = await page.evaluate(() => {
          const title = document.querySelector('#firstHeading')?.innerText || document.title;
          const ps = [...document.querySelectorAll('#mw-content-text p')]
            .filter(p => !p.closest('table, .infobox, .navbox, .hatnote, .mw-empty-elt'))
            .map(p => p.innerText.replace(/\[\d+\]/g, '').trim()).filter(t => t.length > 60);
          return { title, summary: (ps[0] || '').slice(0, 600) };
        });
        if (!data.summary) throw new Error('no summary text found');
        r.sources.push({ rank: r.sources.length + 1, title: data.title, summary: data.summary, source_url: page.url(), retrieved_at: now() });
        r.log.push(`${now()} Extracted: ${data.title}`);
      } catch (e) {
        r.log.push(`${now()} Skipped ${url}: ${e.message}`);
      }
    }
    if (!r.sources.length) throw new Error('Could not extract content from any page.');
    setStep(r, 3, 'done', `${r.sources.length} page(s) extracted`);
    await browser.close(); browser = null;
    if (cancelled(r)) return;

    setStep(r, 4, 'running');
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const file = path.join(OUT_DIR, 'report.csv');
    if (fs.existsSync(file)) fs.unlinkSync(file); // never let a stale file pass verification
    const lines = [HEADERS.join(',')].concat(r.sources.map(s => HEADERS.map(h => csvCell(s[h])).join(',')));
    fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
    r.csv = file;
    setStep(r, 4, 'done', file);

    setStep(r, 5, 'running');
    r.verification = verifyCsv(file); // independent re-read from disk
    setStep(r, 5, r.verification.passed ? 'done' : 'failed', r.verification.passed ? 'All checks passed' : 'One or more checks FAILED');
    r.status = r.verification.passed ? 'completed' : 'failed';
    if (!r.verification.passed) r.error = 'Verification failed — report should not be trusted.';
  } catch (e) {
    const running = Object.entries(r.steps).find(([, s]) => s.state === 'running');
    if (running) setStep(r, running[0], 'failed', e.message);
    r.status = 'failed';
    r.error = e.message;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

if (require.main === module) {
  const port = process.env.PORT || 3000;
  app.listen(port, '127.0.0.1', () => console.log(`WorkPilot running at http://localhost:${port}`));
}
// General-purpose agent: task engine + tool registry + permissions. The research and sales workflows above are registered as tools.
const { createAgent, createRouter } = require('./agent');
const agent = createAgent({ researchExecute: execute, sales, dataDir: OUT_DIR, allowLocalNetwork: process.env.WORKPILOT_ALLOW_LOCAL === '1' });
app.use('/api/agent', createRouter(agent));
module.exports = app;
module.exports.agent = agent;
