// WorkPilot sales teammate — LOCAL DEMO ONLY. The "CRM" and "inbox" below are simulated pages served by this
// app on localhost. There is no Gmail, Outlook, or commercial CRM integration, and no real email is ever sent.
const express = require('express');
const crypto = require('crypto');

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const now = () => new Date().toISOString();

const store = {
  contacts: [
    { id: 'c1', name: 'Ava Chen', company: 'Acme Robotics', email: 'ava.chen@acme.example', stage: 'Qualified', activity: [] },
    { id: 'c2', name: 'Ben Ortiz', company: 'Northwind Foods', email: 'ben.ortiz@northwind.example', stage: 'New lead', activity: [] },
  ],
  sent: [],
  faults: { dropSend: false }, // demo fault injection: UI says "sent" but nothing is persisted
};
const resetStore = () => { store.sent = []; store.contacts.forEach(c => (c.activity = [])); store.faults.dropSend = false; };

const layout = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font:15px system-ui;max-width:720px;margin:24px auto;padding:0 16px}.banner{background:#fff3cd;border:1px solid #e0c36a;padding:8px 12px;border-radius:6px;margin-bottom:16px}
label{display:block;margin:10px 0 4px}input,textarea{width:100%;padding:6px;box-sizing:border-box}li{margin:6px 0}</style></head><body>
<div class="banner" id="demo-banner"><b>LOCAL DEMO</b> — simulated CRM &amp; inbox. Not Gmail or a commercial CRM. Nothing leaves this machine.</div>
<nav><a href="/demo/crm">CRM</a> · <a href="/demo/inbox/compose">Compose</a> · <a href="/demo/sent">Sent</a></nav>${body}</body></html>`;

const demo = express.Router();
demo.use(express.urlencoded({ extended: false, limit: '20kb' }));

demo.get('/crm', (req, res) => res.send(layout('Demo CRM', `<h1>Demo CRM — Contacts</h1><ul>${store.contacts.map(c =>
  `<li><a class="contact-link" href="/demo/crm/${c.id}">${esc(c.name)}</a> — ${esc(c.company)} (${esc(c.stage)})</li>`).join('')}</ul>`)));

demo.get('/crm/:id', (req, res) => {
  const c = store.contacts.find(x => x.id === req.params.id);
  if (!c) return res.status(404).send(layout('Not found', '<p>Unknown contact</p>'));
  res.send(layout(c.name, `<h1 id="contact-name">${esc(c.name)}</h1><p>${esc(c.company)} · stage: ${esc(c.stage)}</p>
<p>Email: <span id="contact-email">${esc(c.email)}</span></p>
<p><a id="compose-link" href="/demo/inbox/compose?to=${encodeURIComponent(c.email)}">Write email</a></p>
<h2>Activity</h2><ul id="activity">${c.activity.map(a => `<li class="activity-item">${esc(a)}</li>`).join('') || '<li>None</li>'}</ul>`));
});

demo.get('/inbox/compose', (req, res) => res.send(layout('Compose', `<h1>Compose email</h1>
<form id="compose" method="POST" action="/demo/inbox/send">
<label for="to">To</label><input id="to" name="to" value="${esc(req.query.to || '')}">
<label for="subject">Subject</label><input id="subject" name="subject">
<label for="body">Message</label><textarea id="body" name="body" rows="6"></textarea>
<p><button id="send" type="submit">Send</button></p></form>`)));

demo.post('/inbox/send', (req, res) => {
  const { to = '', subject = '', body = '' } = req.body;
  const contact = store.contacts.find(c => c.email === to);
  if (!store.faults.dropSend) { // fault mode skips persistence but still shows the success page
    store.sent.push({ to, subject, body, sent_at: now() });
    if (contact) contact.activity.push(`Email sent: ${subject}`);
  }
  res.send(layout('Sent', '<h1 id="send-result">Message sent ✓</h1><p><a href="/demo/sent">View sent folder</a></p>'));
});

demo.get('/sent', (req, res) => res.send(layout('Sent', `<h1>Sent folder</h1><ul id="sent-list">${store.sent.map(m =>
  `<li class="sent-item"><b class="s-to">${esc(m.to)}</b> — <span class="s-subject">${esc(m.subject)}</span><pre class="s-body">${esc(m.body)}</pre></li>`).join('') || '<li>Empty</li>'}</ul>`)));

// ---- Sales workflow API (Intent -> Plan -> Approve -> Act -> Verify -> Report) ----
const api = express.Router();
const runs = new Map();
const pub = r => ({ id: r.id, kind: 'sales', task: r.task, status: r.status, plan: r.plan, draft: r.draft, steps: r.steps, verification: r.verification, error: r.error, log: r.log, sources: [], demo: true, demoNotice: 'Local demo environment. Not Gmail or a commercial CRM.' });
const setStep = (r, id, state, note) => { r.steps[id] = { state, note: note || '' }; r.log.push(`${now()} [step ${id}] ${state}${note ? ': ' + note : ''}`); };

// Shared by the /plan endpoint and the general agent's sales.email_demo tool. Returns null for an unknown contact.
function buildSalesRun(contactId, message, demoFault) {
  const req = { body: { contactId, message, demoFault } };
  const contact = store.contacts.find(c => c.id === req.body.contactId);
  if (!contact) return null;
  const id = crypto.randomUUID();
  const tag = id.slice(0, 8);
  const draft = {
    to: contact.email,
    subject: `Follow-up for ${contact.company} [WP-${tag}]`,
    body: String(req.body.message || `Hi ${contact.name.split(' ')[0]},\n\nThanks for your interest in WorkPilot. Would a short demo this week work for you?\n\nBest,\nWorkPilot demo`).slice(0, 1000),
  };
  const plan = [
    { id: 1, title: 'Open CRM', detail: `Open the local demo CRM and locate ${contact.name}.` },
    { id: 2, title: 'Compose', detail: 'Fill the compose form with the draft below (not sent yet).' },
    { id: 3, title: 'SEND — needs your approval', detail: `Click Send to deliver this email to ${contact.email} (local demo inbox).` },
    { id: 4, title: 'Verify', detail: 'In a fresh browser session, read back the Sent folder and the CRM activity log.' },
  ];
  const run = { id, contactId: contact.id, task: `Email ${contact.name}`, status: 'awaiting_approval', plan, draft, steps: {}, verification: null, error: null, log: [], fault: req.body.demoFault === 'drop_send' };
  return run;
}
api.post('/plan', (req, res) => {
  const run = buildSalesRun(req.body.contactId, req.body.message, req.body.demoFault);
  if (!run) return res.status(400).json({ error: 'Unknown contact id (try c1 or c2).' });
  runs.set(run.id, run);
  res.json(pub(run));
});

api.get('/run/:id', (req, res) => { const r = runs.get(req.params.id); r ? res.json(pub(r)) : res.status(404).json({ error: 'Unknown run' }); });
api.post('/run/:id/cancel', (req, res) => {
  const r = runs.get(req.params.id); if (!r) return res.status(404).json({ error: 'Unknown run' });
  if (r.status === 'awaiting_approval') { r.status = 'cancelled'; r.log.push(`${now()} Cancelled by user`); }
  res.json(pub(r));
});
api.post('/run/:id/approve', (req, res) => {
  const r = runs.get(req.params.id); if (!r) return res.status(404).json({ error: 'Unknown run' });
  if (r.status !== 'awaiting_approval') return res.status(409).json({ error: `Run is ${r.status}` });
  r.status = 'running';
  const base = `http://${/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '') ? req.headers.host : '127.0.0.1:' + (process.env.PORT || 3000)}`;
  executeSales(r, base).catch(e => { r.status = 'failed'; r.error = e.message; });
  res.json(pub(r));
});

// Independent verification: fresh browser context, no shared state with the acting session.
async function verifySent(browser, base, r) {
  const ctx = await browser.newContext(); const page = await ctx.newPage();
  const checks = [];
  const add = (name, passed, detail) => checks.push({ name, passed, pass: passed, detail });
  await page.goto(base + '/demo/sent');
  const items = await page.$$eval('.sent-item', els => els.map(e => ({ to: e.querySelector('.s-to').innerText, subject: e.querySelector('.s-subject').innerText, body: e.querySelector('.s-body').innerText })));
  const hit = items.filter(i => i.subject === r.draft.subject);
  add('Message appears in Sent folder', hit.length === 1, `${hit.length} matching message(s)`);
  add('Recipient matches', hit.length === 1 && hit[0].to === r.draft.to, hit[0] ? hit[0].to : 'n/a');
  add('Body matches approved draft', hit.length === 1 && hit[0].body.trim() === r.draft.body.trim(), hit.length ? 'compared' : 'n/a');
  await page.goto(`${base}/demo/crm/${r.contactId}`);
  const acts = await page.$$eval('.activity-item', els => els.map(e => e.innerText));
  add('CRM activity logged', acts.includes(`Email sent: ${r.draft.subject}`), `${acts.length} activity item(s)`);
  await ctx.close();
  return { passed: checks.every(c => c.passed), checks };
}

async function executeSales(r, base) {
  let browser;
  try {
    const { chromium } = require('playwright');
    store.faults.dropSend = r.fault;
    setStep(r, 1, 'running');
    browser = await chromium.launch({ headless: true });
    const page = await (await browser.newContext()).newPage();
    page.setDefaultTimeout(15000);
    await page.goto(base + '/demo/crm');
    await page.click(`a.contact-link[href="/demo/crm/${r.contactId}"]`);
    const email = await page.innerText('#contact-email');
    if (email !== r.draft.to) throw new Error(`CRM email ${email} does not match draft recipient`);
    setStep(r, 1, 'done', 'Contact located');

    setStep(r, 2, 'running');
    await page.click('#compose-link');
    await page.fill('#subject', r.draft.subject);
    await page.fill('#body', r.draft.body);
    setStep(r, 2, 'done', 'Form filled');

    setStep(r, 3, 'running'); // approval was granted at /approve, before this function started
    await page.click('#send');
    await page.waitForSelector('#send-result');
    setStep(r, 3, 'done', 'UI reported: ' + (await page.innerText('#send-result')));

    setStep(r, 4, 'running');
    r.verification = await verifySent(browser, base, r);
    setStep(r, 4, r.verification.passed ? 'done' : 'failed', r.verification.passed ? 'All checks passed' : 'Read-back FAILED');
    r.status = r.verification.passed ? 'completed' : 'failed';
    if (!r.verification.passed) r.error = 'The page said "sent" but read-back did not find the message. Do NOT treat this email as delivered.';
  } catch (e) {
    const running = Object.entries(r.steps).find(([, s]) => s.state === 'running');
    if (running) setStep(r, running[0], 'failed', e.message);
    r.status = 'failed'; r.error = e.message;
  } finally {
    store.faults.dropSend = false;
    if (browser) await browser.close().catch(() => {});
  }
}

module.exports = { demo, api, store, resetStore, buildSalesRun, executeSales };
