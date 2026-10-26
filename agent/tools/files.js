'use strict';
// Filesystem, spreadsheet (CSV) and document (Markdown) tools. All paths go through ctx.perms (granted folders only).
const fs = require('fs');
const path = require('path');
const { sha256, isSensitivePath } = require('../security');
const { parseCsv } = require('../../verify');

const MAX_READ = 200 * 1024;
const chk = (name, pass, detail) => ({ name, pass: !!pass, detail: String(detail ?? '') });
const verdict = checks => ({ status: checks.every(c => c.pass) ? 'VERIFIED' : 'FAILED', checks });
const art = p => { const b = fs.readFileSync(p); return { path: p, sha256: sha256(b), bytes: b.length }; };

// Resolve at EXECUTION time inside the granted folders, and refuse when the final component is itself a symlink/junction
// (a dangling or swapped link could otherwise redirect a write outside the root). Parent links are handled by realpath in perms.resolve.
function safe(ctx, p) {
  const abs = ctx.perms.resolve(p);
  let st = null; try { st = fs.lstatSync(abs); } catch {}
  if (st && st.isSymbolicLink()) throw new Error('Access denied: symbolic links are not followed');
  return abs;
}
const isText = buf => !buf.subarray(0, 8000).includes(0); // NUL byte => binary, not a supported text file
const MAX_WRITE = 500000;
const overwriteRisk = a => (a && a.overwrite === true ? 'destructive' : 'write'); // replacing existing data needs separate step approval
function writeNew(ctx, p, content, overwrite) {
  const abs = safe(ctx, p);
  if (isSensitivePath(abs)) throw new Error('Refusing to write to a credential-like file name');
  if (fs.existsSync(abs) && !overwrite) throw new Error(`File already exists: ${path.basename(abs)} (ask explicitly to overwrite)`);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  safe(ctx, p); // re-validate after directories were created (a link swapped in meanwhile is caught here)
  if (overwrite && fs.existsSync(abs)) { // keep the replaced version recoverable
    const trash = path.join(ctx.perms.workspace, '.trash'); fs.mkdirSync(trash, { recursive: true });
    fs.copyFileSync(abs, path.join(trash, `${Date.now()}-overwritten-${path.basename(abs)}`));
  }
  // 'wx' = atomic "create only": fails if the file appeared meanwhile, so a race cannot cause a silent overwrite.
  fs.writeFileSync(abs, content, overwrite ? 'utf8' : { encoding: 'utf8', flag: 'wx' });
  return abs;
}
const csvCell = v => '"' + String(v ?? '').replace(/"/g, '""').replace(/\r?\n/g, ' ') + '"';
const flat = v => String(v ?? '').replace(/\r?\n/g, ' ');

const tools = [
  {
    name: 'fs.list', category: 'filesystem', risk: 'read', description: 'List files in a granted folder.',
    args: { path: { type: 'string' } },
    describe: a => `List files in ${a.path || 'the workspace'}`,
    async run(a, ctx) {
      const dir = ctx.perms.resolve(a.path || '.');
      const entries = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.name !== '.trash')
        .map(e => ({ name: e.name, type: e.isSymbolicLink() ? 'symlink' : e.isDirectory() ? 'dir' : 'file', bytes: e.isFile() ? fs.lstatSync(path.join(dir, e.name)).size : null }));
      return { summary: `${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} in ${dir}`, data: { dir, entries } };
    },
    async verify(a, r, ctx) {
      const again = fs.readdirSync(r.data.dir).filter(n => n !== '.trash').sort();
      return verdict([chk('Fresh directory read matches listing', JSON.stringify(again) === JSON.stringify(r.data.entries.map(e => e.name).sort()), `${again.length} entries`)]);
    },
  },
  {
    name: 'fs.read', category: 'filesystem', risk: 'read', description: 'Read a text file from a granted folder (credential-like files are refused).',
    args: { path: { type: 'string', required: true } },
    describe: a => `Read ${a.path}`,
    async run(a, ctx) {
      const abs = safe(ctx, a.path);
      if (isSensitivePath(abs)) throw new Error('Refusing to read a credential-like file');
      const st = fs.statSync(abs); if (!st.isFile()) throw new Error('Not a file');
      const buf = fs.readFileSync(abs);
      if (!isText(buf)) throw new Error('Not a supported text file (binary content)'); const text = buf.subarray(0, MAX_READ).toString('utf8');
      return { summary: `Read ${buf.length} bytes from ${path.basename(abs)}${buf.length > MAX_READ ? ' (truncated to 200KB)' : ''}`, data: { path: abs, text, bytes: buf.length, sha256: sha256(buf) }, artifacts: [{ path: abs, sha256: sha256(buf), bytes: buf.length }], untrusted: true };
    },
    async verify(a, r) {
      const b = fs.readFileSync(r.data.path);
      return verdict([chk('Re-read file has the same SHA-256', sha256(b) === r.data.sha256, r.data.sha256.slice(0, 16) + '…')]);
    },
  },
  {
    name: 'fs.stat', category: 'filesystem', risk: 'read', description: 'Inspect metadata of a file or folder in a granted folder (type, size, modified time, SHA-256, line count).',
    args: { path: { type: 'string', required: true } },
    describe: a => `Inspect ${a.path}`,
    async run(a, ctx) {
      const abs = safe(ctx, a.path);
      if (!fs.existsSync(abs)) throw new Error('Path not found');
      const st = fs.statSync(abs), d = { path: abs, type: st.isDirectory() ? 'dir' : 'file', bytes: st.isFile() ? st.size : null, modified: st.mtime.toISOString() };
      if (st.isFile() && !isSensitivePath(abs)) { const b = fs.readFileSync(abs); d.sha256 = sha256(b); if (isText(b)) d.lines = b.toString('utf8').split('\n').length; }
      return { summary: `${d.type} ${path.basename(abs)}${d.bytes != null ? `, ${d.bytes} bytes` : ''}`, data: d };
    },
    async verify(a, r) {
      const st = fs.statSync(r.data.path);
      return verdict([chk('Fresh stat agrees on type and size', (st.isDirectory() ? 'dir' : 'file') === r.data.type && (st.isFile() ? st.size : null) === r.data.bytes, `${r.data.type} ${r.data.bytes ?? ''}`)]);
    },
  },
  {
    name: 'fs.mkdir', category: 'filesystem', risk: 'write', description: 'Create a folder (and parents) inside a granted folder.',
    args: { path: { type: 'string', required: true } },
    describe: a => `Create folder ${a.path}`,
    async run(a, ctx) {
      const abs = safe(ctx, a.path);
      if (fs.existsSync(abs)) throw new Error(fs.statSync(abs).isDirectory() ? 'Folder already exists' : 'A file with that name already exists');
      fs.mkdirSync(abs, { recursive: true }); safe(ctx, a.path);
      return { summary: `Created folder ${abs}`, data: { path: abs } };
    },
    async verify(a, r) { return verdict([chk('Folder exists on disk', fs.existsSync(r.data.path) && fs.statSync(r.data.path).isDirectory(), r.data.path)]); },
  },
  {
    name: 'fs.edit', category: 'filesystem', risk: 'write', description: 'Edit a text file by replacing one exact piece of text with another. The text to replace must occur exactly once; the previous version is kept in .trash.',
    args: { path: { type: 'string', required: true }, find: { type: 'string', required: true, max: 20000 }, replace: { type: 'string', max: MAX_WRITE } },
    describe: a => `Edit ${a.path}: replace "${String(a.find).slice(0, 60)}" with "${String(a.replace ?? '').slice(0, 60)}"`,
    async run(a, ctx) {
      const abs = safe(ctx, a.path);
      if (isSensitivePath(abs)) throw new Error('Refusing to edit a credential-like file');
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error('File not found');
      const buf = fs.readFileSync(abs); if (!isText(buf)) throw new Error('Not a supported text file (binary content)');
      const old = buf.toString('utf8'), rep = a.replace ?? '';
      const n = old.split(a.find).length - 1;
      if (n !== 1) throw new Error(n === 0 ? 'The text to replace was not found' : `The text to replace occurs ${n} times; give a more specific piece of text`);
      const next = old.replace(a.find, () => rep);
      if (/\.json$/i.test(abs)) { try { JSON.parse(next); } catch { throw new Error('Edit would make this JSON file invalid; nothing changed'); } }
      const trash = path.join(ctx.perms.workspace, '.trash'); fs.mkdirSync(trash, { recursive: true });
      const backup = path.join(trash, `${Date.now()}-edit-${path.basename(abs)}`); fs.writeFileSync(backup, buf);
      fs.writeFileSync(abs, next, 'utf8');
      return { summary: `Edited ${path.basename(abs)} (1 replacement; previous version kept in .trash)`, data: { path: abs, expectedSha256: sha256(Buffer.from(next, 'utf8')), before: sha256(buf), backup, replace: rep }, artifacts: [art(abs)] };
    },
    async verify(a, r) {
      const b = fs.readFileSync(r.data.path), t = b.toString('utf8');
      return verdict([chk('Content on disk matches the intended edit (SHA-256)', sha256(b) === r.data.expectedSha256, `${b.length} bytes`), chk('Replacement text is present', t.includes(r.data.replace), 'checked'), chk('Previous version recoverable in .trash', fs.existsSync(r.data.backup) && sha256(fs.readFileSync(r.data.backup)) === r.data.before, r.data.backup)]);
    },
  },
  {
    name: 'fs.write', category: 'filesystem', risk: overwriteRisk, description: 'Create a text file in a granted folder. Never overwrites unless overwrite=true.',
    args: { path: { type: 'string', required: true }, content: { type: 'string', required: true, max: 500000 }, overwrite: { type: 'boolean' } },
    describe: a => ` file ${a.path}`,
    async run(a, ctx) {
      const abs = writeNew(ctx, a.path, a.content, a.overwrite);
      return { summary: `Wrote ${a.content.length} characters to ${abs}`, data: { path: abs, expectedSha256: sha256(Buffer.from(a.content, 'utf8')) }, artifacts: [art(abs)] };
    },
    async verify(a, r) {
      const exists = fs.existsSync(r.data.path); let same = false, bytes = 0;
      if (exists) { const b = fs.readFileSync(r.data.path); same = sha256(b) === r.data.expectedSha256; bytes = b.length; }
      return verdict([chk('File exists on disk', exists, r.data.path), chk('Content on disk matches what was intended (SHA-256)', same, `${bytes} bytes`)]);
    },
  },
  {
    name: 'fs.move', category: 'filesystem', risk: 'write', description: 'Move or rename a file inside granted folders (never overwrites).',
    args: { from: { type: 'string', required: true }, to: { type: 'string', required: true } },
    describe: a => `Move ${a.from} → ${a.to}`,
    async run(a, ctx) {
      const src = safe(ctx, a.from), dst = safe(ctx, a.to);
      if (!fs.existsSync(src) || !fs.statSync(src).isFile()) throw new Error('Source file not found');
      if (fs.existsSync(dst)) throw new Error('Destination already exists');
      if (isSensitivePath(src) || isSensitivePath(dst)) throw new Error('Refusing to move credential-like files');
      const before = sha256(fs.readFileSync(src));
      fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.renameSync(src, dst);
      return { summary: `Moved to ${dst}`, data: { src, dst, sha256: before }, artifacts: [art(dst)] };
    },
    async verify(a, r) {
      const there = fs.existsSync(r.data.dst);
      return verdict([chk('Source no longer exists', !fs.existsSync(r.data.src), r.data.src), chk('Destination exists with identical content', there && sha256(fs.readFileSync(r.data.dst)) === r.data.sha256, r.data.dst)]);
    },
  },
  {
    name: 'fs.delete', category: 'filesystem', risk: 'destructive', description: 'Delete a file by moving it to the workspace .trash folder (recoverable). Always needs separate approval.',
    args: { path: { type: 'string', required: true } },
    describe: a => `Delete ${a.path} (moved to .trash)`,
    async run(a, ctx) {
      const abs = safe(ctx, a.path);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error('File not found (only files can be deleted)');
      const trash = path.join(ctx.perms.workspace, '.trash'); fs.mkdirSync(trash, { recursive: true });
      const dest = path.join(trash, `${Date.now()}-${path.basename(abs)}`);
      const h = sha256(fs.readFileSync(abs)); fs.renameSync(abs, dest);
      return { summary: `Moved ${path.basename(abs)} to .trash`, data: { path: abs, trashed: dest, sha256: h } };
    },
    async verify(a, r) {
      return verdict([chk('Original path no longer exists', !fs.existsSync(r.data.path), r.data.path), chk('Recoverable copy exists in .trash', fs.existsSync(r.data.trashed) && sha256(fs.readFileSync(r.data.trashed)) === r.data.sha256, r.data.trashed)]);
    },
  },
  {
    name: 'sheet.write_csv', category: 'spreadsheet', risk: overwriteRisk, description: 'Write rows (array of objects) to a CSV spreadsheet file.',
    args: { path: { type: 'string', required: true }, rows: { type: 'array', required: true }, columns: { type: 'array' }, overwrite: { type: 'boolean' } },
    describe: a => `Write spreadsheet ${a.path}`,
    async run(a, ctx) {
      if (!a.rows.length) throw new Error('No rows to write');
      const cols = a.columns && a.columns.length ? a.columns.map(String) : Object.keys(a.rows[0]);
      const lines = [cols.map(csvCell).join(',')].concat(a.rows.map(r => cols.map(c => csvCell(r[c])).join(',')));
      const abs = writeNew(ctx, a.path, lines.join('\n') + '\n', a.overwrite);
      return { summary: `Wrote ${a.rows.length} rows × ${cols.length} columns to ${abs}`, data: { path: abs, cols, expected: a.rows.map(r => cols.map(c => flat(r[c]))) }, artifacts: [art(abs)] };
    },
    async verify(a, r) {
      const rows = parseCsv(fs.readFileSync(r.data.path, 'utf8')).filter(x => x.some(c => c !== ''));
      const data = rows.slice(1);
      return verdict([
        chk('Header row matches', JSON.stringify(rows[0]) === JSON.stringify(r.data.cols), (rows[0] || []).join(', ')),
        chk('Row count matches', data.length === r.data.expected.length, `${data.length}/${r.data.expected.length}`),
        chk('Every cell matches the source data', JSON.stringify(data) === JSON.stringify(r.data.expected), 'compared cell-by-cell'),
      ]);
    },
  },
  {
    name: 'sheet.summarize_csv', category: 'spreadsheet', risk: 'read', description: 'Summarize a CSV file: headers, row count, per-column fill and numeric stats.',
    args: { path: { type: 'string', required: true } },
    describe: a => `Summarize ${a.path}`,
    async run(a, ctx) {
      const abs = ctx.perms.resolve(a.path);
      if (isSensitivePath(abs)) throw new Error('Refusing to read a credential-like file');
      const rows = parseCsv(fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '')).filter(x => x.some(c => c !== ''));
      if (!rows.length) throw new Error('CSV is empty');
      const [head, ...data] = rows;
      const columns = head.map((h, i) => {
        const vals = data.map(r => r[i] ?? '').filter(v => v !== '');
        const nums = vals.map(Number).filter(n => Number.isFinite(n));
        const c = { name: h, filled: vals.length };
        if (vals.length && nums.length === vals.length) Object.assign(c, { min: Math.min(...nums), max: Math.max(...nums), sum: nums.reduce((s, n) => s + n, 0) });
        return c;
      });
      return { summary: `${data.length} data rows, ${head.length} columns`, data: { path: abs, headers: head, rowCount: data.length, columns }, untrusted: true };
    },
    async verify(a, r) {
      const text = fs.readFileSync(r.data.path, 'utf8');
      const again = parseCsv(text.replace(/^\uFEFF/, '')).filter(x => x.some(c => c !== ''));
      return verdict([chk('Row count reproduced from a fresh read', again.length - 1 === r.data.rowCount, `${again.length - 1} rows`)]);
    },
  },
  {
    name: 'doc.write_markdown', category: 'document', risk: overwriteRisk, description: 'Write a Markdown report (title, optional text, optional list of sourced items).',
    args: { path: { type: 'string', required: true }, title: { type: 'string', required: true, max: 200 }, text: { type: 'string', max: 100000 }, items: { type: 'array' }, overwrite: { type: 'boolean' } },
    describe: a => `Write document ${a.path}`,
    async run(a, ctx) {
      const items = (a.items || []).map(i => ({ title: flat(i.title ?? i.name), summary: flat(i.summary ?? (i.type ? `` : '')), url: flat(i.source_url || i.url || '') }));
      const md = [`# ${flat(a.title)}`, '', a.text ? a.text + '\n' : '', ...items.flatMap(i => [`## ${i.title}`, '', i.summary, '', i.url ? `Source: ${i.url}` : '', ''])].join('\n').replace(/\n{3,}/g, '\n\n');
      const abs = writeNew(ctx, a.path, md, a.overwrite);
      return { summary: `Wrote document with ${items.length} section(s) to ${abs}`, data: { path: abs, title: flat(a.title), items }, artifacts: [art(abs)] };
    },
    async verify(a, r) {
      const t = fs.readFileSync(r.data.path, 'utf8');
      return verdict([
        chk('Document title present', t.startsWith(`# ${r.data.title}`), r.data.title),
        chk('Every section heading present', r.data.items.every(i => t.includes(`## ${i.title}`)), `${r.data.items.length} section(s)`),
        chk('Every source URL present', r.data.items.every(i => !i.url || t.includes(i.url)), 'checked'),
        ...(a.text ? [chk('Body text written verbatim', t.includes(a.text), `${a.text.length} chars`)] : []),
      ]);
    },
  },
];
module.exports = { tools };
