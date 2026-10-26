// Focused tests for local CSV / JSON data workflows (agent/tools/data.js + planner + reference rules).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAgent } = require('./agent');
const sales = require('./sales');
let fails = 0;
const ok = (c, m, extra) => { console.log((c ? 'PASS ' : 'FAIL ') + m + (!c && extra !== undefined ? '  -> ' + extra : '')); if (!c) fails++; };
const wait = ms => new Promise(r => setTimeout(r, ms));
const TERMINAL = ['completed', 'failed', 'cancelled', 'unsupported'];
const until = async (t, ms = 20000) => { const s = Date.now(); while (!TERMINAL.includes(t.status) && Date.now() - s < ms) await wait(30); return t.status; };
const roots = [];
const mk = () => { const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-dws-')), data = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-ddata-')); roots.push(ws, data); return { ...createAgent({ researchExecute: async () => {}, sales, dataDir: data, workspace: ws }), ws }; };

(async () => {
  const A = mk(), W = n => path.join(A.ws, n);
  const w = (n, c) => fs.writeFileSync(W(n), c);
  const rd = n => fs.readFileSync(W(n), 'utf8');
  const goal = async g => { const t = await A.engine.plan(g); if (t.status === 'awaiting_approval') A.engine.approve(t); await until(t); return t; };
  const custom = async steps => { const old = A.engine.planner; A.engine.planner = () => ({ steps, planner: { name: 'test-plan', note: 'test' } }); let t; try { t = await A.engine.plan('custom data plan'); } finally { A.engine.planner = old; } if (t.status === 'awaiting_approval') A.engine.approve(t); await until(t); return t; };

  w('sales.csv', 'region,amount,note\nnorth,10,a\nsouth,20.5,\nnorth,30,"x|y"\n');
  const srcBefore = rd('sales.csv');

  // ---- CSV summary end to end ----
  let t = await goal('Summarize sales.csv into summary.md');
  ok(t.plan.map(s => s.tool).join() === 'sheet.read_csv,data.describe,doc.write_markdown,fs.read', 'CSV summary plan: read -> describe -> write -> read back', t.plan.map(s => s.tool));
  ok(t.status === 'completed' && t.verdict === 'VERIFIED', 'CSV summary completes VERIFIED', t.status + ' ' + t.verdict + ' ' + t.error);
  const md = fs.existsSync(W('summary.md')) ? rd('summary.md') : '';
  ok(/# Summary of sales\.csv/.test(md) && /Data rows: 3/.test(md) && /\| amount \| 3 \| 0 \| 3 \| 10 \| 30 \| 60.5 \| 20.167 \|/.test(md), 'saved Markdown contains the real statistics', md);
  ok(/\| note \| 2 \| 1 \| 2 \|/.test(md), 'empty cells are counted');
  ok(rd('sales.csv') === srcBefore, 'source CSV unchanged');
  ok(t.results[4] && /Data rows: 3/.test(t.results[4].data.text), 'read-back step returned the saved report content', Object.keys(t.results || {}));

  // ---- JSON summary end to end ----
  w('cfg.json', JSON.stringify({ name: 'x', items: [1, 2], nested: { a: 1 } }));
  w('arr.json', JSON.stringify([{ a: 1, b: 'x' }, { a: 2 }]));
  t = await goal('Summarize cfg.json in cfg-summary.md');
  ok(t.plan.map(s => s.tool).join() === 'data.read_json,doc.write_markdown,fs.read' && t.status === 'completed' && t.verdict === 'VERIFIED', 'JSON summary completes VERIFIED', t.status + ' ' + t.error);
  ok(/Top-level keys \(3\): name, items, nested/.test(rd('cfg-summary.md')) && /Top-level keys/.test(t.results[3].data.text), 'JSON report saved and read back with the structure description');
  t = await goal('Describe arr.json and write a report arr-summary.md');
  ok(t.status === 'completed' && /Items: 2/.test(rd('arr-summary.md')), 'JSON array summary works');

  // ---- data.describe consumes the previous step's rows and columns ----
  t = await custom([{ tool: 'sheet.read_csv', args: { path: 'sales.csv' } }, { tool: 'data.describe', args: { rows: '$1.rows', columns: '$1.columns', name: 'sales.csv' } }]);
  ok(t.status === 'completed' && t.results[2].data.rowCount === 3 && t.results[2].data.columns.join() === 'region,amount,note', 'describe takes rows+columns from the previous step', t.error);
  ok(t.steps[2].verdict === 'VERIFIED', 'describe is independently verified');
  t = await custom([{ tool: 'data.read_json', args: { path: 'cfg.json' } }, { tool: 'data.describe', args: { rows: '$1.rows' } }]);
  ok(t.status === 'failed' && /did not produce that field/.test(t.error), 'reference to a field the step did not produce fails cleanly (object JSON has no rows)', t.error);

  // ---- transform workflow: refs to where/sortBy/limit are allowed, data flows from earlier steps ----
  t = await goal('Filter sales.csv where region is "north" sort by amount desc top 1 and save to north.csv');
  ok(t.status === 'completed' && t.verdict === 'VERIFIED' && rd('north.csv').trim().split('\n').length === 2 && /30/.test(rd('north.csv')), 'filter/sort/limit saves a new verified CSV', t.status + ' ' + t.error);
  t = await custom([{ tool: 'sheet.read_csv', args: { path: 'sales.csv' } }, { tool: 'sheet.transform', args: { rows: '$1.rows', where: { column: 'region', equals: 'south' } } }]);
  ok(t.status === 'completed' && t.results[2].data.rowCount === 1, 'transform where/equals works');
  t = await custom([{ tool: 'sheet.read_csv', args: { path: 'sales.csv' } }, { tool: 'sheet.transform', args: { rows: '$1.rows', sortBy: 'nope' } }]);
  ok(t.status === 'failed' && /Column "nope" not found/.test(t.error), 'unknown sort column fails with available columns');
  t = await custom([{ tool: 'sheet.read_csv', args: { path: 'sales.csv' } }, { tool: 'sheet.transform', args: { rows: '$1.rows', limit: 0 } }]);
  ok(t.status === 'failed' && /limit/.test(t.error), 'invalid limit fails');

  // ---- unsafe references ----
  for (const [k, v] of [['path', '$1.path'], ['overwrite', '$1.rowCount']]) {
    t = await custom([{ tool: 'sheet.read_csv', args: { path: 'sales.csv' } }, { tool: 'doc.write_markdown', args: { path: k === 'path' ? v : 'z.md', title: 't', ...(k === 'overwrite' ? { overwrite: v } : {}) } }]).catch(e => ({ status: 'rejected', error: e.message }));
    ok(t.status === 'rejected' || t.status === 'unsupported' || t.status === 'failed', `reference in "${k}" is refused`, t.status + ' ' + t.error);
  }
  ok(!fs.existsSync(W('z.md')), 'nothing was written by a refused reference plan');
  t = await custom([{ tool: 'sheet.read_csv', args: { path: 'sales.csv' } }, { tool: 'sheet.read_csv', args: { path: '$1.path' } }]).catch(e => ({ status: 'rejected', error: e.message }));
  ok(t.status !== 'completed', 'a read path cannot come from another step');

  // ---- bad inputs fail cleanly ----
  const bad = async (name, content, rx, what) => { w(name, content); const r = await custom([{ tool: name.endsWith('.json') ? 'data.read_json' : 'sheet.read_csv', args: { path: name } }]); ok(r.status === 'failed' && rx.test(r.error), what, r.status + ' ' + r.error); };
  await bad('ragged.csv', 'a,b\n1,2\n3\n', /Malformed CSV: data row 2/, 'ragged CSV fails');
  await bad('empty.csv', '', /CSV is empty/, 'empty CSV fails');
  await bad('dup.csv', 'a,a\n1,2\n', /duplicate column/, 'duplicate header fails');
  await bad('blankhdr.csv', 'a,\n1,2\n', /empty column name/, 'blank header name fails');
  await bad('bad.json', '{"a": ', /Malformed JSON/, 'malformed JSON fails');
  await bad('empty.json', '', /Malformed JSON/, 'empty JSON fails');
  w('bin.csv', Buffer.from([97, 44, 98, 10, 0, 1, 2])); t = await custom([{ tool: 'sheet.read_csv', args: { path: 'bin.csv' } }]);
  ok(t.status === 'failed' && /binary/.test(t.error), 'binary file refused');
  await bad('rows.csv', 'a\n' + '1\n'.repeat(5001), /limit is 5000/, 'too many rows fails');
  fs.writeFileSync(W('big.csv'), 'a\n' + 'x'.repeat(2 * 1024 * 1024 + 10)); t = await custom([{ tool: 'sheet.read_csv', args: { path: 'big.csv' } }]);
  ok(t.status === 'failed' && /too large/.test(t.error), 'oversized CSV fails before reading');
  fs.writeFileSync(W('big.json'), '"' + 'x'.repeat(1024 * 1024 + 10) + '"'); t = await custom([{ tool: 'data.read_json', args: { path: 'big.json' } }]);
  ok(t.status === 'failed' && /too large/.test(t.error), 'oversized JSON fails before reading');
  t = await custom([{ tool: 'sheet.read_csv', args: { path: 'missing.csv' } }]);
  ok(t.status === 'failed' && /not found/i.test(t.error), 'missing file fails');
  t = await custom([{ tool: 'sheet.read_csv', args: { path: '../outside.csv' } }]);
  ok(t.status === 'failed', 'reading outside the workspace is refused', t.status + ' ' + t.error);
  w('.env', 'a,b\n1,2\n'); t = await custom([{ tool: 'sheet.read_csv', args: { path: '.env' } }]);
  ok(t.status === 'failed' && /credential/.test(t.error), 'credential-like file refused');

  // ---- header-only CSV: reports honestly, no crash ----
  w('hdr.csv', 'a,b\n');
  t = await goal('Summarize hdr.csv into hdr-summary.md');
  ok(t.status === 'completed' && /Data rows: 0/.test(rd('hdr-summary.md')) && /no data rows/.test(rd('hdr-summary.md')), 'header-only CSV is summarized as empty', t.status + ' ' + t.error);
  w('none.csv', 'a,b\n1,2\n');
  t = await goal('Filter none.csv where a is "zzz" and save to none-out.csv');
  ok(t.status === 'failed' && !fs.existsSync(W('none-out.csv')), 'filter matching nothing fails instead of writing an empty file', t.status);

  // ---- output policy ----
  t = await goal('Summarize sales.csv into summary.md');
  ok(t.status === 'failed' && /already exists/.test(t.error) && rd('summary.md') === md, 'existing output is not overwritten');
  t = await A.engine.plan('Summarize sales.csv into sales.csv as a markdown report');
  ok(t.status === 'unsupported' && /\.md/.test(t.error || t.unsupported || JSON.stringify(t)) && rd('sales.csv') === srcBefore, 'a non-.md output (even the source itself) is refused at planning');
  t = await goal('Summarize sales.csv into ../escape.md');
  ok(t.status !== 'completed' && !fs.existsSync(path.join(A.ws, '..', 'escape.md')), 'output path cannot escape the workspace', t.status + ' ' + t.error);
  t = await goal('Filter sales.csv where region is "north" and save to sales.csv');
  ok(t.status === 'unsupported' && rd('sales.csv') === srcBefore, 'filter output equal to source is refused');

  // ---- verifier checks the real saved content ----
  const reg = A.registry.get('doc.write_markdown'), realRun = reg.run;
  reg.run = async (a, ctx) => { const r = await realRun(a, ctx); fs.writeFileSync(r.data.path, '# tampered'); return r; };
  w('v.csv', 'a\n1\n');
  t = await goal('Summarize v.csv into v.md');
  reg.run = realRun;
  ok(t.status === 'failed' && t.verdict === 'FAILED', 'content changed after writing -> FAILED, not done', t.status + ' ' + t.verdict);
  const rc = A.registry.get('sheet.read_csv'), realRc = rc.run;
  t = await custom([{ tool: 'sheet.read_csv', args: { path: 'v.csv' } }]);
  rc.run = async (a, ctx) => { const r = await realRc(a, ctx); fs.writeFileSync(r.data.path, 'a\n2\n'); return r; };
  t = await custom([{ tool: 'sheet.read_csv', args: { path: 'v.csv' } }]);
  rc.run = realRc;
  ok(t.status === 'failed' && t.verdict === 'FAILED', 'source changing during read is detected');

  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
  console.log(fails ? `\n${fails} DATA TEST(S) FAILED` : '\nALL DATA TESTS PASSED');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
