'use strict';
// Data tools for local CSV / JSON workflows: strict readers, a pure filter/sort transform, and a deterministic describer.
// They only READ or compute; writing is done by the existing doc.write_markdown / sheet.write_csv (with their verify + approvals).
// Honest limits: malformed or oversized input FAILS with a reason; nothing is silently truncated or repaired.
const fs = require('fs');
const path = require('path');
const { sha256, isSensitivePath } = require('../security');
const { parseCsv } = require('../../verify');

const MAX_CSV_BYTES = 2 * 1024 * 1024, MAX_ROWS = 5000, MAX_JSON_BYTES = 1024 * 1024;
const chk = (name, pass, detail) => ({ name, pass: !!pass, detail: String(detail ?? '') });
const verdict = checks => ({ status: checks.every(c => c.pass) ? 'VERIFIED' : 'FAILED', checks });
const cell = v => String(v ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
const num = v => (v !== '' && v != null && Number.isFinite(Number(v)) ? Number(v) : null);

function readTextFile(ctx, p, maxBytes, label) {
  const abs = ctx.perms.resolve(p);
  let st; try { st = fs.lstatSync(abs); } catch { throw new Error('File not found: ' + path.basename(String(p))); }
  if (st.isSymbolicLink()) throw new Error('Access denied: symbolic links are not followed');
  if (!st.isFile()) throw new Error('Not a file');
  if (isSensitivePath(abs)) throw new Error('Refusing to read a credential-like file');
  if (st.size > maxBytes) throw new Error(`${label} is too large (${st.size} bytes; limit ${maxBytes}). Nothing was read.`);
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 8000).includes(0)) throw new Error('Not a supported text file (binary content)');
  return { abs, buf, text: buf.toString('utf8').replace(/^\uFEFF/, '') };
}

function parseStrictCsv(text) {
  const all = parseCsv(text).filter(r => r.some(c => c !== ''));
  if (!all.length) throw new Error('CSV is empty (no header row)');
  const header = all[0].map(h => h.trim());
  if (header.some(h => !h)) throw new Error('CSV header has an empty column name');
  const dup = header.find((h, i) => header.indexOf(h) !== i);
  if (dup) throw new Error(`CSV header has a duplicate column name "${dup}"`);
  const data = all.slice(1);
  if (data.length > MAX_ROWS) throw new Error(`CSV has ${data.length} data rows; the limit is ${MAX_ROWS}. Nothing was read.`);
  data.forEach((r, i) => { if (r.length !== header.length) throw new Error(`Malformed CSV: data row ${i + 1} has ${r.length} fields but the header has ${header.length}`); });
  return { header, rows: data.map(r => Object.fromEntries(header.map((h, i) => [h, r[i]]))) };
}

const tools = [
  {
    name: 'sheet.read_csv', category: 'spreadsheet', risk: 'read',
    description: 'Read a CSV file into rows (objects keyed by header). Fails on empty, malformed (ragged rows, bad headers) or oversized files (2MB / 5000 rows).',
    args: { path: { type: 'string', required: true } },
    describe: a => `Read spreadsheet ${a.path}`,
    async run(a, ctx) {
      const { abs, buf, text } = readTextFile(ctx, a.path, MAX_CSV_BYTES, 'CSV');
      const { header, rows } = parseStrictCsv(text);
      return { summary: `${rows.length} data row(s), ${header.length} column(s) from ${path.basename(abs)}${rows.length ? '' : ' (header only: no data rows)'}`, data: { path: abs, name: path.basename(abs), columns: header, rows, rowCount: rows.length, sha256: sha256(buf) }, untrusted: true };
    },
    async verify(a, r) {
      const b = fs.readFileSync(r.data.path);
      const again = parseStrictCsv(b.toString('utf8').replace(/^\uFEFF/, ''));
      return verdict([chk('File unchanged since it was read (SHA-256)', sha256(b) === r.data.sha256, r.data.sha256.slice(0, 16) + '…'),
        chk('Fresh parse reproduces the same rows', JSON.stringify(again.rows) === JSON.stringify(r.data.rows), `${again.rows.length} row(s)`)]);
    },
  },
  {
    name: 'data.read_json', category: 'filesystem', risk: 'read',
    description: 'Read and validate a JSON file (1MB limit). Returns a structure description and a pretty-printed preview; arrays of objects also return rows.',
    args: { path: { type: 'string', required: true } },
    describe: a => `Read JSON ${a.path}`,
    async run(a, ctx) {
      const { abs, buf, text } = readTextFile(ctx, a.path, MAX_JSON_BYTES, 'JSON file');
      let v; try { v = JSON.parse(text); } catch (e) { throw new Error('Malformed JSON: ' + e.message); }
      const kind = Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;
      const objRows = Array.isArray(v) && v.length && v.every(x => x && typeof x === 'object' && !Array.isArray(x));
      const lines = [`JSON ${kind}`];
      if (kind === 'array') lines.push(`Items: ${v.length}`);
      if (kind === 'object') lines.push(`Top-level keys (${Object.keys(v).length}): ${Object.keys(v).slice(0, 30).join(', ')}`);
      const pretty = JSON.stringify(v, null, 2), preview = pretty.length > 4000 ? pretty.slice(0, 4000) + '\n… (preview truncated)' : pretty;
      const data = { path: abs, name: path.basename(abs), kind, text: lines.join('\n') + '\n\n```json\n' + preview + '\n```', sha256: sha256(buf), itemCount: kind === 'array' ? v.length : kind === 'object' ? Object.keys(v).length : 1 };
      if (objRows) {
        if (v.length > MAX_ROWS) throw new Error(`JSON array has ${v.length} items; the limit is ${MAX_ROWS}. Nothing was read.`);
        data.columns = [...new Set(v.flatMap(o => Object.keys(o)))];
        data.rows = v.map(o => Object.fromEntries(data.columns.map(c => [c, o[c] == null ? '' : typeof o[c] === 'object' ? JSON.stringify(o[c]) : String(o[c])])));
        data.rowCount = v.length;
      }
      return { summary: `Valid JSON ${kind} (${data.itemCount} item(s)) from ${path.basename(abs)}`, data, untrusted: true };
    },
    async verify(a, r) {
      const b = fs.readFileSync(r.data.path); let ok = true; try { JSON.parse(b.toString('utf8').replace(/^\uFEFF/, '')); } catch { ok = false; }
      return verdict([chk('File unchanged since it was read (SHA-256)', sha256(b) === r.data.sha256, r.data.sha256.slice(0, 16) + '…'), chk('Fresh read still parses as JSON', ok, '')]);
    },
  },
  {
    name: 'sheet.transform', category: 'spreadsheet', risk: 'read',
    description: 'Filter (column equals value), sort and limit rows. Pure computation on rows from an earlier step; writes nothing.',
    args: { rows: { type: 'array', required: true }, where: { type: 'object' }, sortBy: { type: 'string', max: 200 }, descending: { type: 'boolean' }, limit: { type: 'number' } },
    describe: a => `Transform rows${a.where ? ` where ${a.where.column} = "${a.where.equals}"` : ''}${a.sortBy ? `, sort by ${a.sortBy}${a.descending ? ' desc' : ''}` : ''}${a.limit ? `, first ${a.limit}` : ''}`,
    async run(a) {
      const input = a.rows, cols = [...new Set(input.flatMap(r => Object.keys(r || {})))];
      const need = c => { if (!cols.includes(c)) throw new Error(`Column "${c}" not found. Available: ${cols.join(', ') || '(none)'}`); };
      if (a.limit !== undefined && !(Number.isInteger(a.limit) && a.limit >= 1)) throw new Error('limit must be a whole number of at least 1');
      let rows = input.slice();
      if (a.where) {
        if (typeof a.where.column !== 'string' || a.where.equals === undefined) throw new Error('where needs {column, equals}');
        need(a.where.column); rows = rows.filter(r => String(r[a.where.column] ?? '') === String(a.where.equals));
      }
      if (a.sortBy) {
        need(a.sortBy); const d = a.descending ? -1 : 1;
        rows = rows.map((r, i) => [r, i]).sort(([x, i], [y, j]) => {
          const p = num(x[a.sortBy]), q = num(y[a.sortBy]);
          const c = p !== null && q !== null ? p - q : String(x[a.sortBy] ?? '').localeCompare(String(y[a.sortBy] ?? ''));
          return c * d || i - j;
        }).map(([r]) => r);
      }
      if (a.limit) rows = rows.slice(0, a.limit);
      return { summary: `${rows.length} of ${input.length} row(s) kept`, data: { rows, rowCount: rows.length, inputCount: input.length, columns: cols } };
    },
    async verify(a, r) {
      const rows = r.data.rows, cs = [];
      cs.push(chk('Output is a subset of the input rows', rows.every(x => a.rows.includes(x)) && rows.length <= a.rows.length, `${rows.length}/${a.rows.length}`));
      if (a.where) cs.push(chk('Every kept row matches the filter', rows.every(x => String(x[a.where.column] ?? '') === String(a.where.equals)), `${a.where.column} = ${a.where.equals}`));
      if (a.where) cs.push(chk('No matching row was dropped (when not limited)', a.limit || a.rows.filter(x => String(x[a.where.column] ?? '') === String(a.where.equals)).length === rows.length, ''));
      if (a.limit) cs.push(chk('Limit respected', rows.length <= a.limit, `${rows.length} <= ${a.limit}`));
      if (a.sortBy) {
        const d = a.descending ? -1 : 1;
        cs.push(chk('Rows are in the requested order', rows.every((x, i) => { if (!i) return true; const p = num(rows[i - 1][a.sortBy]), q = num(x[a.sortBy]); const c = p !== null && q !== null ? p - q : String(rows[i - 1][a.sortBy] ?? '').localeCompare(String(x[a.sortBy] ?? '')); return c * d <= 0; }), a.sortBy));
      }
      return verdict(cs);
    },
  },
  {
    name: 'data.describe', category: 'document', risk: 'read',
    description: 'Produce a Markdown description of tabular rows (row count, per-column fill, numeric min/max/sum/mean, distinct values). Pure computation; use its "text" output with doc.write_markdown.',
    args: { rows: { type: 'array', required: true }, columns: { type: 'array' }, name: { type: 'string', max: 200 } },
    describe: a => `Describe ${a.name || 'the data'}`,
    async run(a) {
      const cols = (a.columns && a.columns.length ? a.columns : [...new Set(a.rows.flatMap(r => Object.keys(r || {})))]).map(String);
      const L = [a.name ? `Source: ${cell(a.name)}` : '', '', `- Data rows: ${a.rows.length}`, `- Columns: ${cols.length}`, ''];
      if (!a.rows.length) L.push('The dataset has no data rows, so there are no statistics.');
      else {
        L.push('| Column | Filled | Empty | Distinct | Min | Max | Sum | Mean |', '|---|---|---|---|---|---|---|---|');
        for (const c of cols) {
          const vals = a.rows.map(r => String((r || {})[c] ?? '')), filled = vals.filter(v => v !== '');
          const nums = filled.map(num).filter(n => n !== null), numeric = filled.length > 0 && nums.length === filled.length;
          const f = n => Number.isInteger(n) ? String(n) : String(Math.round(n * 1000) / 1000);
          L.push(`| ${cell(c)} | ${filled.length} | ${vals.length - filled.length} | ${new Set(filled).size} | ${numeric ? f(Math.min(...nums)) : '–'} | ${numeric ? f(Math.max(...nums)) : '–'} | ${numeric ? f(nums.reduce((s, n) => s + n, 0)) : '–'} | ${numeric ? f(nums.reduce((s, n) => s + n, 0) / nums.length) : '–'} |`);
        }
      }
      return { summary: `Described ${a.rows.length} row(s) × ${cols.length} column(s)`, data: { text: L.join('\n'), rowCount: a.rows.length, columns: cols } };
    },
    async verify(a, r) {
      const m = r.data.text.match(/- Data rows: (\d+)/);
      return verdict([chk('Reported row count equals the input row count', m && +m[1] === a.rows.length, `${m ? m[1] : '?'} vs ${a.rows.length}`),
        chk('Every column is described', r.data.columns.every(c => a.rows.length === 0 || r.data.text.includes('| ' + cell(c) + ' |')), `${r.data.columns.length} column(s)`)]);
    },
  },
];
module.exports = { tools, MAX_CSV_BYTES, MAX_ROWS, MAX_JSON_BYTES };
