// File-tools tests: every operation runs through the real engine (plan -> approval -> run -> independent verify) in a temp workspace.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAgent } = require('./agent');
const sales = require('./sales');

let fails = 0;
const ok = (c, m, extra) => { console.log((c ? 'PASS ' : 'FAIL ') + m + (!c && extra !== undefined ? '  -> ' + extra : '')); if (!c) fails++; };
const wait = ms => new Promise(r => setTimeout(r, ms));
const tmp = n => fs.mkdtempSync(path.join(os.tmpdir(), 'wp-' + n + '-'));
const TERMINAL = ['completed', 'failed', 'cancelled', 'unsupported'];
const until = async (t, states, ms = 20000) => { const s = Date.now(); while (!states.includes(t.status) && Date.now() - s < ms) await wait(30); return t.status; };
const roots = [];
const mk = () => { const ws = tmp('fws'), data = tmp('fdata'); roots.push(ws, data); return { ...createAgent({ researchExecute: async () => {}, sales, dataDir: data, workspace: ws }), ws }; };

(async () => {
  const A = mk(), ws = A.ws, W = (...p) => path.join(ws, ...p);
  const outside = tmp('outside'); roots.push(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP SECRET');

  // Hand-built plans go through the same build / validation / approval path as any planner.
  const plan = async (steps, { approve = true, stepApprove = false } = {}) => {
    const old = A.engine.planner; A.engine.planner = () => ({ steps, planner: { name: 'test-plan', note: 'test' } });
    let t; try { t = await A.engine.plan('custom file plan'); } finally { A.engine.planner = old; }
    if (approve && t.status === 'awaiting_approval') A.engine.approve(t);
    for (;;) { const s = await until(t, ['awaiting_step_approval', ...TERMINAL]); if (s === 'awaiting_step_approval' && stepApprove) { A.engine.approve(t); await wait(50); } else return t; }
  };
  const one = (tool, args, o) => plan([{ tool, args }], o);
  const res = t => t.results[1] && t.results[1].data;

  // ---- registry ----
  const names = A.registry.list().map(x => x.name);
  ok(['fs.list', 'fs.read', 'fs.write', 'fs.edit', 'fs.mkdir', 'fs.move', 'fs.delete', 'fs.stat', 'doc.write_markdown', 'sheet.write_csv'].every(n => names.includes(n)), 'file tools registered');
  ok(!names.some(n => /xlsx|pdf|docx|excel/i.test(n)), 'no Excel/PDF/Word capability advertised');

  // ---- mkdir / write / list / read / stat ----
  let t = await one('fs.mkdir', { path: 'docs/sub' });
  ok(t.status === 'completed' && t.verdict === 'VERIFIED' && fs.statSync(W('docs', 'sub')).isDirectory(), 'create folder (nested) -> VERIFIED', t.error);
  t = await one('fs.mkdir', { path: 'docs/sub' });
  ok(t.status === 'failed' && /already exists/.test(t.error), 'creating an existing folder fails');
  t = await one('fs.write', { path: 'docs/a.txt', content: 'alpha\nbeta\n' });
  ok(t.status === 'completed' && t.verdict === 'VERIFIED' && fs.readFileSync(W('docs', 'a.txt'), 'utf8') === 'alpha\nbeta\n', 'create text file -> on disk, VERIFIED');
  fs.writeFileSync(W('data.json'), '{"n":1}'); fs.writeFileSync(W('rows.csv'), 'a,b\n1,2\n');
  t = await one('fs.list', {}, { approve: false });
  ok(t.status !== 'awaiting_approval' && (await until(t, TERMINAL)) === 'completed', 'list runs without approval');
  ok(res(t).entries.some(e => e.name === 'docs' && e.type === 'dir') && res(t).entries.some(e => e.name === 'data.json' && e.type === 'file' && e.bytes === 7), 'listing shows folders and files with sizes');
  t = await one('fs.list', { path: 'docs' });
  ok(res(t).entries.map(e => e.name).sort().join() === 'a.txt,sub', 'list a sub folder');
  for (const [f, re] of [['docs/a.txt', /alpha/], ['data.json', /"n":1/], ['rows.csv', /a,b/]]) {
    t = await one('fs.read', { path: f }, { approve: false });
    ok((await until(t, TERMINAL)) === 'completed' && t.verdict === 'VERIFIED' && re.test(res(t).text), 'read ' + f);
  }
  fs.writeFileSync(W('bin.dat'), Buffer.from([1, 2, 0, 3]));
  t = await one('fs.read', { path: 'bin.dat' }); ok(t.status === 'failed' && /binary/.test(t.error), 'binary file is not read as text');
  t = await one('fs.read', { path: 'nope.txt' }); ok(t.status === 'failed', 'reading a missing file fails cleanly', t.error);
  t = await one('fs.stat', { path: 'docs/a.txt' });
  ok(t.status === 'completed' && t.verdict === 'VERIFIED' && res(t).bytes === 11 && res(t).lines === 3 && res(t).sha256.length === 64, 'stat: size, lines, SHA-256 (VERIFIED)');
  t = await one('fs.stat', { path: 'nope' }); ok(t.status === 'failed', 'stat of a missing path fails');

  // ---- overwrite protection ----
  t = await one('fs.write', { path: 'docs/a.txt', content: 'REPLACED' });
  ok(t.status === 'failed' && fs.readFileSync(W('docs', 'a.txt'), 'utf8') === 'alpha\nbeta\n', 'existing file is not silently overwritten');
  t = await one('fs.write', { path: 'docs/a.txt', content: 'REPLACED', overwrite: true }, { approve: true });
  ok(t.plan[0].risk === 'destructive' && t.plan[0].checkpoint && t.status === 'awaiting_step_approval', 'overwrite=true is destructive: needs a separate step approval');
  await wait(200); ok(fs.readFileSync(W('docs', 'a.txt'), 'utf8') === 'alpha\nbeta\n', 'nothing overwritten before step approval');
  A.engine.approve(t); await until(t, TERMINAL);
  ok(t.status === 'completed' && fs.readFileSync(W('docs', 'a.txt'), 'utf8') === 'REPLACED' && fs.readdirSync(W('.trash')).some(n => /overwritten-a\.txt/.test(n)), 'approved overwrite works and keeps the old version in .trash');

  // ---- edit ----
  fs.writeFileSync(W('e.txt', ), 'one two three two'); fs.writeFileSync(W('c.json'), '{"a":1}');
  t = await one('fs.edit', { path: 'e.txt', find: 'three', replace: '3' });
  ok(t.status === 'completed' && t.verdict === 'VERIFIED' && fs.readFileSync(W('e.txt'), 'utf8') === 'one two 3 two', 'edit replaces exactly once, VERIFIED');
  ok(fs.readdirSync(W('.trash')).some(n => /edit-e\.txt/.test(n)), 'edit keeps the previous version');
  t = await one('fs.edit', { path: 'e.txt', find: 'two', replace: '2' });
  ok(t.status === 'failed' && /occurs 2 times/.test(t.error) && fs.readFileSync(W('e.txt'), 'utf8') === 'one two 3 two', 'ambiguous edit refused, file unchanged');
  t = await one('fs.edit', { path: 'e.txt', find: 'zzz', replace: 'x' }); ok(t.status === 'failed' && /not found/.test(t.error), 'edit with missing text fails');
  t = await one('fs.edit', { path: 'c.json', find: '1', replace: '{' });
  ok(t.status === 'failed' && /invalid/.test(t.error) && fs.readFileSync(W('c.json'), 'utf8') === '{"a":1}', 'edit that breaks JSON is refused');
  t = await one('fs.edit', { path: 'missing.txt', find: 'a', replace: 'b' }); ok(t.status === 'failed', 'edit of a missing file fails');

  // ---- move / rename ----
  t = await one('fs.move', { from: 'e.txt', to: 'docs/sub/e2.txt' });
  ok(t.status === 'completed' && t.verdict === 'VERIFIED' && !fs.existsSync(W('e.txt')) && fs.existsSync(W('docs', 'sub', 'e2.txt')), 'move/rename within workspace, VERIFIED');
  t = await one('fs.move', { from: 'rows.csv', to: 'data.json' }); ok(t.status === 'failed' && /already exists/.test(t.error), 'move never overwrites');
  t = await one('fs.move', { from: 'nope.txt', to: 'x.txt' }); ok(t.status === 'failed', 'moving a missing file fails');

  // ---- delete needs explicit step approval ----
  t = await one('fs.delete', { path: 'rows.csv' });
  ok(t.plan[0].risk === 'destructive' && t.status === 'awaiting_step_approval', 'delete waits for separate approval after plan approval');
  await wait(200); ok(fs.existsSync(W('rows.csv')), 'file still present before step approval');
  A.engine.cancel(t); await wait(100); ok(fs.existsSync(W('rows.csv')), 'cancelling at the checkpoint deletes nothing');
  t = await one('fs.delete', { path: 'rows.csv' }, { stepApprove: true });
  ok(t.status === 'completed' && t.verdict === 'VERIFIED' && !fs.existsSync(W('rows.csv')) && fs.readdirSync(W('.trash')).some(n => /rows\.csv/.test(n)), 'approved delete -> gone, recoverable in .trash, VERIFIED');
  t = await one('fs.delete', { path: 'nope.txt' }, { stepApprove: true }); ok(t.status === 'failed', 'deleting a missing file fails');
  t = await one('fs.delete', { path: 'docs' }, { stepApprove: true }); ok(t.status === 'failed' && fs.existsSync(W('docs')), 'folders cannot be deleted by fs.delete');
  t = await plan([{ tool: 'fs.delete', risk: 'read', checkpoint: false, args: { path: 'data.json' } }], { approve: false });
  ok(t.plan[0].risk === 'destructive' && t.plan[0].checkpoint, 'a planner cannot self-declare delete as read-only');
  await wait(100); ok(fs.existsSync(W('data.json')), 'unapproved delete does nothing');
  A.engine.cancel(t);

  // ---- confinement ----
  const bad = ['../x.txt', '..\\x.txt', 'docs/../../x.txt', path.join(outside, 'secret.txt'), path.join(outside, 'new.txt'), 'C:\\Windows\\win.ini', '/etc/passwd'];
  for (const p of bad) {
    t = await one('fs.write', { path: p, content: 'x' });
    ok(t.status === 'failed' && /outside the folders|Access denied|Invalid/.test(t.error), 'write blocked: ' + p, t.status + ' ' + t.error);
  }
  ok(!fs.existsSync(path.join(outside, 'new.txt')) && !fs.existsSync(path.join(ws, '..', 'x.txt')), 'nothing was written outside the workspace');
  for (const [tool, args] of [['fs.read', { path: path.join(outside, 'secret.txt') }], ['fs.list', { path: outside }], ['fs.stat', { path: outside }], ['fs.edit', { path: path.join(outside, 'secret.txt'), find: 'TOP', replace: 'X' }], ['fs.move', { from: path.join(outside, 'secret.txt'), to: 'got.txt' }], ['fs.move', { from: 'docs/a.txt', to: path.join(outside, 'o.txt') }], ['fs.mkdir', { path: path.join(outside, 'd') }]]) {
    t = await one(tool, args, { stepApprove: true });
    ok(t.status === 'failed' && /outside the folders/.test(t.error), `${tool} outside the workspace blocked`, t.error);
  }
  t = await one('fs.delete', { path: path.join(outside, 'secret.txt') }, { stepApprove: true });
  ok(t.status === 'failed' && fs.existsSync(path.join(outside, 'secret.txt')), 'delete outside the workspace blocked, file intact');
  t = await one('fs.write', { path: '.env', content: 'K=1' }); ok(t.status === 'failed' && /credential/.test(t.error), 'credential-like file names refused for writing');
  fs.writeFileSync(W('creds.pem'), 'x'); t = await one('fs.read', { path: 'creds.pem' }); ok(t.status === 'failed' && /credential/.test(t.error), 'credential-like files refused for reading');
  t = await one('fs.write', { path: 'a\0b.txt', content: 'x' }); ok(t.status === 'failed', 'NUL byte in path rejected');

  // ---- symlinks (skipped honestly if the OS/user cannot create them) ----
  let linked = false;
  try { fs.symlinkSync(outside, W('linkdir'), 'junction'); linked = true; } catch {}
  if (linked) {
    t = await one('fs.read', { path: 'linkdir/secret.txt' }); ok(t.status === 'failed' && /outside the folders/.test(t.error), 'read through a directory link that escapes is blocked');
    t = await one('fs.write', { path: 'linkdir/pwn.txt', content: 'x' }); ok(t.status === 'failed' && !fs.existsSync(path.join(outside, 'pwn.txt')), 'write through an escaping directory link is blocked');
    t = await one('fs.list', { path: 'linkdir' }); ok(t.status === 'failed', 'listing through an escaping link is blocked');
  } else console.log('SKIP directory symlink/junction tests (cannot create links here)');
  let flink = false;
  try { fs.symlinkSync(path.join(outside, 'secret.txt'), W('flink.txt'), 'file'); flink = true; } catch {}
  if (flink) {
    t = await one('fs.read', { path: 'flink.txt' }); ok(t.status === 'failed', 'file symlink to an outside file cannot be read');
    t = await one('fs.write', { path: 'flink.txt', content: 'pwn', overwrite: true }, { stepApprove: true }); ok(t.status === 'failed' && fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8') === 'TOP SECRET', 'overwrite through a file symlink blocked, target intact');
    fs.symlinkSync(path.join(outside, 'ghost.txt'), W('dangling.txt'), 'file');
    t = await one('fs.write', { path: 'dangling.txt', content: 'pwn' }); ok(t.status === 'failed' && !fs.existsSync(path.join(outside, 'ghost.txt')), 'write through a dangling symlink blocked');
  } else console.log('SKIP file symlink tests (cannot create file symlinks here; needs privilege on Windows)');

  // ---- malformed inputs ----
  for (const [tool, args, label] of [['fs.write', { path: 'x.txt' }, 'missing content'], ['fs.write', { path: 5, content: 'x' }, 'non-string path'], ['fs.write', { path: 'x.txt', content: 'y', bogus: 1 }, 'unknown argument'], ['fs.edit', { path: 'x.txt' }, 'edit without find'], ['fs.mkdir', {}, 'mkdir without path'], ['fs.move', { from: 'a' }, 'move without destination'], ['sheet.write_csv', { path: 'z.csv', rows: 'nope' }, 'rows not an array']]) {
    t = await one(tool, args); ok(t.status === 'unsupported' || t.status === 'failed', 'malformed input rejected: ' + label, t.status);
  }
  t = await one('sheet.write_csv', { path: 'empty.csv', rows: [] }); ok(t.status === 'failed' && !fs.existsSync(W('empty.csv')), 'empty CSV refused');

  // ---- deliverables: Markdown + CSV, read back ----
  const rows = [{ name: 'a, "quoted"', n: 1 }, { name: 'line\nbreak', n: 2 }];
  t = await one('sheet.write_csv', { path: 'out/r.csv', rows, columns: ['name', 'n'] });
  ok(t.status === 'completed' && t.verdict === 'VERIFIED' && /^"name","n"/.test(fs.readFileSync(W('out', 'r.csv'), 'utf8')), 'CSV deliverable written and verified cell-by-cell (commas/quotes/newlines)');
  t = await one('doc.write_markdown', { path: 'out/r.md', title: 'Report', text: 'Intro', items: [{ title: 'One', summary: 'First', url: 'https://example.org/1' }] });
  ok(t.status === 'completed' && t.verdict === 'VERIFIED' && /^# Report/.test(fs.readFileSync(W('out', 'r.md'), 'utf8')), 'Markdown deliverable written and verified');
  t = await one('sheet.write_csv', { path: 'out/r.csv', rows }); ok(t.status === 'failed', 'deliverables are not overwritten silently');
  t = await one('sheet.write_csv', { path: 'out/r.csv', rows, overwrite: true }); ok(t.plan[0].risk === 'destructive' && t.status === 'awaiting_step_approval', 'CSV overwrite needs step approval'); A.engine.cancel(t);

  // ---- tamper detection: verification is independent of the tool's own claim ----
  const reg = A.registry.get('fs.write');
  const realRun = reg.run;
  reg.run = async (a, ctx) => { const r = await realRun(a, ctx); fs.writeFileSync(r.data.path, 'TAMPERED'); return r; };
  t = await one('fs.write', { path: 'tamper.txt', content: 'honest' });
  reg.run = realRun;
  ok(t.status === 'failed' && t.verdict === 'FAILED', 'content changed after writing -> verification FAILED, not "done"');

  // ---- end-to-end via the rule planner: list -> summary.md + csv -> reopen both ----
  const B = mk();
  fs.writeFileSync(path.join(B.ws, 'notes.txt'), 'hello'); fs.mkdirSync(path.join(B.ws, 'proj'));
  t = await B.engine.plan('List the files in my workspace, create a summary in summary.md, save a csv listing.csv, then reopen both files and verify');
  ok(t.status === 'awaiting_approval' && t.plan.map(s => s.tool).join() === 'fs.list,doc.write_markdown,sheet.write_csv,fs.read,fs.read', 'planner composes list -> markdown -> csv -> read-back', t.status + ' ' + (t.plan || []).map(s => s.tool));
  B.engine.approve(t); await until(t, TERMINAL);
  const md = fs.existsSync(path.join(B.ws, 'summary.md')) && fs.readFileSync(path.join(B.ws, 'summary.md'), 'utf8');
  const csv = fs.existsSync(path.join(B.ws, 'listing.csv')) && fs.readFileSync(path.join(B.ws, 'listing.csv'), 'utf8');
  ok(t.status === 'completed' && t.verdict === 'VERIFIED' && /notes\.txt/.test(md) && /proj/.test(md) && /"notes\.txt","file","5"/.test(csv), 'end-to-end workflow: both deliverables exist with the listed entries, all steps VERIFIED', t.status + ' ' + t.verdict + ' ' + t.error);
  ok(/notes\.txt/.test(t.results[4].data.text) && /"proj","dir"/.test(t.results[5].data.text), 'both files were reopened and their content read back');
  t = await B.engine.plan('create folder reports2'); B.engine.approve(t); await until(t, TERMINAL);
  ok(t.plan[0].tool === 'fs.mkdir' && fs.existsSync(path.join(B.ws, 'reports2')), 'planner: create folder');
  t = await B.engine.plan('replace "hello" with "bye" in notes.txt'); B.engine.approve(t); await until(t, TERMINAL);
  ok(t.plan[0].tool === 'fs.edit' && fs.readFileSync(path.join(B.ws, 'notes.txt'), 'utf8') === 'bye', 'planner: edit file');

  // ---- evidence hygiene ----
  fs.writeFileSync(W('sec.txt'), 'api_key=sk-abcdefghijklmnopqrstuvwxyz123456');
  t = await one('fs.read', { path: 'sec.txt' });
  ok(!JSON.stringify(A.engine.view(t)).includes('sk-abcdefghijklmnopqrstuvwxyz123456'), 'secrets inside read files are redacted from the task view');

  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
  console.log(fails ? `\n${fails} FILE TEST(S) FAILED` : '\nALL FILE TESTS PASSED');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
