// Sales demo tests: success path, deliberate "fake send" failure path, cancel path.
const app = require('./server');
const sales = require('./sales');
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const srv = app.listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  process.env.PORT = srv.address().port;
  const call = async (p, method = 'GET', body) => (await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) })).json();
  const runToEnd = async id => { for (let i = 0; i < 80; i++) { const r = await call('/api/sales/run/' + id); if (!['running', 'awaiting_approval'].includes(r.status)) return r; await wait(500); } throw new Error('timeout'); };

  // 1. Happy path
  sales.resetStore();
  let run = await call('/api/sales/plan', 'POST', { contactId: 'c1' });
  ok(run.status === 'awaiting_approval' && run.demo === true, 'plan waits for approval and is labelled demo');
  await wait(1000);
  ok(sales.store.sent.length === 0, 'nothing sent before approval');
  await call(`/api/sales/run/${run.id}/approve`, 'POST');
  run = await runToEnd(run.id);
  ok(run.status === 'completed' && run.verification.passed, 'approved send completes and read-back verification passes');
  ok(sales.store.sent.length === 1 && sales.store.contacts[0].activity.length === 1, 'message persisted + CRM activity logged');

  // 2. Deliberate failure: UI claims sent but nothing persists
  sales.resetStore();
  run = await call('/api/sales/plan', 'POST', { contactId: 'c2', demoFault: 'drop_send' });
  await call(`/api/sales/run/${run.id}/approve`, 'POST');
  run = await runToEnd(run.id);
  ok(run.steps[3].note.includes('Message sent'), 'fault run: UI claimed the message was sent');
  ok(sales.store.sent.length === 0, 'fault run: nothing actually persisted');
  ok(run.status === 'failed' && run.verification && run.verification.passed === false, 'fault run: verification reports FAILURE, not success');
  ok(/not.*delivered/i.test(run.error || ''), 'fault run: report says do not treat as delivered');

  // 3. Cancel + double approval + bad input
  sales.resetStore();
  run = await call('/api/sales/plan', 'POST', { contactId: 'c1' });
  await call(`/api/sales/run/${run.id}/cancel`, 'POST');
  const again = await fetch(`${base}/api/sales/run/${run.id}/approve`, { method: 'POST' });
  ok(again.status === 409 && sales.store.sent.length === 0, 'cancelled run cannot be approved; nothing sent');
  ok((await fetch(base + '/api/sales/plan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"contactId":"zz"}' })).status === 400, 'unknown contact rejected');

  srv.close();
  console.log(fails ? `\n${fails} FAILED` : '\nALL SALES TESTS PASSED');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
