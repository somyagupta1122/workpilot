// Independent CSV validator: reads the file fresh from disk, shares no state with the writer.
const fs = require('fs');

const HEADERS = ['rank', 'title', 'summary', 'source_url', 'retrieved_at'];

function parseCsv(text) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(f); f = ''; rows.push(row); row = [];
    } else f += c;
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return rows;
}

function verifyCsv(path) {
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass: !!pass, detail });
  let text = null;
  const exists = fs.existsSync(path);
  add('File exists on disk', exists, exists ? `${path} (${fs.statSync(path).size} bytes)` : `Not found: ${path}`);
  if (exists) { try { text = fs.readFileSync(path, 'utf8').replace(/^\uFEFF/, ''); } catch (e) { add('File readable', false, e.message); } }
  if (text !== null) {
    const rows = parseCsv(text).filter(r => r.some(x => x !== ''));
    const header = rows[0] || [];
    add('Expected headers', JSON.stringify(header) === JSON.stringify(HEADERS), `Found: ${header.join(', ') || '(none)'}`);
    const data = rows.slice(1);
    add('Contains data rows', data.length > 0, `${data.length} data row(s)`);
    add('Consistent column count', data.every(r => r.length === HEADERS.length), `expected ${HEADERS.length} per row`);
    const si = HEADERS.indexOf('source_url');
    const bad = data.filter(r => { try { const u = new URL(r[si]); return !/^https?:$/.test(u.protocol); } catch { return true; } });
    add('Every row has a valid source URL', data.length > 0 && bad.length === 0, bad.length ? `${bad.length} invalid` : `${data.length}/${data.length} valid http(s) URLs`);
    const ti = HEADERS.indexOf('summary');
    const empty = data.filter(r => !(r[ti] || '').trim());
    add('Every row has a non-empty summary', data.length > 0 && empty.length === 0, empty.length ? `${empty.length} empty` : 'all populated');
  }
  return { passed: checks.length > 0 && checks.every(c => c.pass), checks };
}

module.exports = { verifyCsv, HEADERS, parseCsv };
