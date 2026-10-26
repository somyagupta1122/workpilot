// End-to-end test: starts the real server, runs the real workflow, then re-validates the file itself.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const app = require('./server');
const { verifyCsv } = require('./verify');

(async () => {
  const srv = await new Promise(res => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const j = async (u, m = 'GET', b) => { const r = await fetch(base + u, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return { s: r.status, j: await r.json() }; };
  let fails = 0; const t = (n, f) => { try { f(); console.log('PASS', n); } catch (e) { fails++; console.log('FAIL', n, '-', e.message); } };

  // 1. input validation
  const bad = await j('/api/plan', 'POST', { task: '' }); t('empty task -> 400', () => assert.equal(bad.s, 400));

  // 2. plan requires approval; nothing runs before it
  const plan = (await j('/api/plan', 'POST', { task: 'history of solar panels' })).j;
  t('plan awaits approval', () => assert.equal(plan.status, 'awaiting_approval'));
  await new Promise(r => setTimeout(r, 1000));
  const still = (await j('/api/run/' + plan.id)).j;
  t('no steps executed before approval', () => assert.deepEqual(still.steps, {}));

  // 3. approve and wait for the real run
  await j(`/api/run/${plan.id}/approve`, 'POST');
  let run; for (let i = 0; i < 120; i++) { await new Promise(r => setTimeout(r, 1000)); run = (await j('/api/run/' + plan.id)).j; if (run.status !== 'running') break; }
  console.log('final status:', run.status, '| sources:', run.sources.length);
  t('run completed', () => assert.equal(run.status, 'completed', run.error));
  t('has sources', () => assert(run.sources.length > 0));

  // 4. independent check of the file
  const file = path.join(__dirname, 'output', 'report.csv');
  const v = verifyCsv(file);
  v.checks.forEach(c => console.log(' ', c.pass ? '✓' : '✗', c.name, '-', c.detail));
  t('independent verification passes', () => assert(v.passed));

  // 5. negative tests: verifier must fail honestly
  t('verifier fails on missing file', () => assert.equal(verifyCsv('nope.csv').passed, false));
  const tmp = path.join(__dirname, 'output', 'bad.csv');
  fs.writeFileSync(tmp, 'a,b\n1,2\n'); t('verifier fails on wrong headers', () => assert.equal(verifyCsv(tmp).passed, false));
  fs.writeFileSync(tmp, 'rank,title,summary,source_url,retrieved_at\n'); t('verifier fails on zero rows', () => assert.equal(verifyCsv(tmp).passed, false));
  fs.writeFileSync(tmp, 'rank,title,summary,source_url,retrieved_at\n1,t,s,notaurl,x\n'); t('verifier fails on bad URL', () => assert.equal(verifyCsv(tmp).passed, false));
  fs.unlinkSync(tmp);

  console.log(fails ? `\n${fails} FAILED` : '\nALL TESTS PASSED');
  srv.close(); process.exit(fails ? 1 : 0);
})();
