'use strict';
// Planners turn the USER'S goal text into tool steps. They never see tool output or web content.
//
// 1. rulePlanner  — deterministic pattern matching. It is NOT an LLM and does not reason; it recognises a fixed set of
//                   request shapes and composes registered tools. Anything else is reported as unsupported.
// 2. llmPlanner   — optional. Any OpenAI-compatible chat endpoint (e.g. a local Ollama) via WORKPILOT_LLM_URL.
//                   Its output is validated against the registry; risk levels always come from the registry, never the model.

const URL_RE = /https?:\/\/[^\s"'<>)]+/i;
const FILE_RE = /(?:^|[\s"'`(])((?:[\w.-]+[\\/])*[\w.-]+\.[A-Za-z0-9]{1,6})(?=$|[\s"'`),;:!?.])/g;
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'report';
const files = text => [...text.replace(URL_RE, ' ').matchAll(FILE_RE)].map(m => m[1]);
const quoted = text => { const m = text.match(/["“']([^"”']{1,2000})["”']/); return m ? m[1] : null; };

const RULE_META = { name: 'rule-based-v1', kind: 'rule-based', note: 'Deterministic pattern-matching planner. Not an LLM; it does not reason about unfamiliar requests.' };

function rulePlanner(goal, ctx) {
  const g = goal.trim(), l = g.toLowerCase();
  const url = (g.match(URL_RE) || [])[0];
  const fl = files(g);
  const contacts = ctx.contacts || [];
  const done = steps => ({ steps, planner: RULE_META });
  const nope = reason => ({ steps: [], unsupported: reason, planner: RULE_META });

  // Interactive browsing: only when the user explicitly asks for browser actions on a URL.
  if (url && /\b(click|fill|submit|browse|in the browser|with the browser|links|mouse|drag|desktop app\w*|keyboard)\b/.test(l)) {
    if (/\b(log ?in|sign ?in|password|captcha|mouse|drag|keyboard|desktop app\w*|calculator|upload|download|pay|purchase|buy|checkout)\b/.test(l))
      return nope('The browser tool cannot log in, enter passwords, solve CAPTCHAs, upload/download files, make purchases, or drive the mouse. It supports: read text, extract, list links, click a named link, fill plain fields, and (with approval) submit.');
    const Q = '["“\']([^"”\']{1,500})["”\']';
    const actions = [];
    for (const m of g.matchAll(new RegExp(`fill(?: in)?(?: the)?(?: field)? ${Q} with ${Q}`, 'gi'))) actions.push({ type: 'fill', field: m[1], value: m[2] });
    const link = g.match(new RegExp(`click(?: on)?(?: the)? link ${Q}`, 'i')); if (link) actions.push({ type: 'click_link', text: link[1] });
    const btn = g.match(new RegExp(`click(?: on)?(?: the)? button ${Q}`, 'i')); if (btn) actions.push({ type: 'click_button', text: btn[1] });
    else if (/\bsubmit\b/.test(l)) actions.push({ type: 'submit' });
    if (/\b(list|extract|show)\b.*\blinks\b/.test(l)) actions.push({ type: 'extract_links' });
    const sel = g.match(new RegExp(`extract(?: the)? text of ${Q}`, 'i')); if (sel) actions.push({ type: 'extract', selector: sel[1] });
    if (!actions.length || actions.every(a => a.type === 'fill' || a.type === 'click_link')) actions.push({ type: 'read_text' });
    const exp = g.match(new RegExp(`(?:expect(?:ing)?(?: to see)?|verify (?:that )?(?:the )?page (?:contains|shows)) ${Q}`, 'i'));
    const conf = g.match(new RegExp(`confirm(?:ed)?(?: persistence)? (?:at|via|on) (https?:\\/\\/[^\\s"'<>)]+) (?:shows|contains|lists) ${Q}`, 'i'));
    const browse = { tool: 'browser.run', args: { url, actions, ...(exp ? { expect: exp[1] } : {}), ...(conf ? { confirm_url: conf[1], confirm_text: conf[2] } : {}) } };
    // Browse -> Markdown report -> reopen it. Only for read-only browsing; the page text is passed as DATA (never as a path/URL/action).
    const wantsDoc = /\b(report|summary|summari[sz]e|write|save|document)\b/.test(l);
    const md = fl.find(f => /\.md$/i.test(f));
    if (wantsDoc && !md) return nope('I can browse that page and save a Markdown report, but I need a file name ending in .md (for example: report.md). Which file should I write?');
    if (wantsDoc && actions.some(a => a.type !== 'read_text' && a.type !== 'extract' && a.type !== 'extract_links'))
      return nope('I can only combine read-only browsing (read text / extract / list links) with a saved report. Clicking, filling or submitting must be a separate request.');
    if (wantsDoc) return done([browse, { tool: 'doc.write_markdown', args: { path: md, title: `Browser report: ${new URL(url).hostname}`, text: '$1.text' } }, { tool: 'fs.read', args: { path: md } }]);
    return done([browse]);
  }
  // Workspace deliverables: list -> Markdown summary + CSV of the listing -> reopen both (each step independently verified).
  if (/\blist\b.*\bfiles\b/.test(l) && /\b(summary|markdown|\.md)\b/.test(l) && /\b(csv|spreadsheet)\b/.test(l)) {
    const md = fl.find(f => /\.md$/i.test(f)) || 'reports/workspace-summary.md', csv = fl.find(f => /\.csv$/i.test(f)) || 'reports/workspace-listing.csv';
    return done([
      { tool: 'fs.list', args: {} },
      { tool: 'doc.write_markdown', args: { path: md, title: 'Workspace summary', text: 'Entries found in the approved workspace when this report was created.', items: '$1.entries' } },
      { tool: 'sheet.write_csv', args: { path: csv, rows: '$1.entries', columns: ['name', 'type', 'bytes'] } },
      { tool: 'fs.read', args: { path: md } }, { tool: 'fs.read', args: { path: csv } },
    ]);
  }
  // Local data workflows (CSV / JSON). Source files are only READ; outputs are NEW files (existing files are never overwritten here).
  const srcCsv = fl.find(f => /\.csv$/i.test(f)), srcJson = fl.find(f => /\.json$/i.test(f)), outMd = fl.find(f => /\.md$/i.test(f));
  const base = f => f.split(/[\\/]/).pop();
  const readBack = (n, p) => ({ tool: p.endsWith('.csv') ? 'sheet.read_csv' : 'fs.read', args: { path: p }, dependsOn: [n] });
  if (!url && (srcCsv || srcJson) && /\b(summari[sz]e|analy[sz]e|describe|overview|report)\b/.test(l) && (outMd || /\b(markdown|report|document)\b/.test(l))) {
    if (!outMd) return nope('Which Markdown file should I write the summary to? Give a name ending in .md (for example: summary.md).');
    const src = srcCsv || srcJson;
    if (outMd.toLowerCase() === src.toLowerCase()) return nope('The output file must be different from the source file; I do not modify source data.');
    if (srcCsv) return done([
      { tool: 'sheet.read_csv', args: { path: srcCsv }, expects: { rows: 'array', columns: 'array' } },
      { tool: 'data.describe', args: { rows: '$1.rows', columns: '$1.columns', name: base(srcCsv) }, expects: { text: 'string' } },
      { tool: 'doc.write_markdown', args: { path: outMd, title: `Summary of ${base(srcCsv)}`, text: '$2.text' } },
      readBack(3, outMd)]);
    return done([
      { tool: 'data.read_json', args: { path: srcJson }, expects: { text: 'string' } },
      { tool: 'doc.write_markdown', args: { path: outMd, title: `Summary of ${base(srcJson)}`, text: '$1.text' } },
      readBack(2, outMd)]);
  }
  if (!url && srcCsv && /\b(filter|sort(?:ed)?|where|top\s+\d+|first\s+\d+)\b/.test(l) && /\b(save|write|export|output|to|into)\b/.test(l)) {
    const outCsv = fl.filter(f => /\.csv$/i.test(f))[1];
    if (!outCsv) return nope('Which new CSV file should I save the result to? Give a second file name ending in .csv (for example: result.csv). I never overwrite the source.');
    if (outCsv.toLowerCase() === srcCsv.toLowerCase()) return nope('The output CSV must be different from the source CSV.');
    const args = {};
    const w = g.match(/where\s+["'`]?([\w.-]+)["'`]?\s+(?:is|=|==|equals)\s+["“']([^"”']{1,300})["”']/i); if (w) args.where = { column: w[1], equals: w[2] };
    const so = g.match(/sort(?:ed)?\s+by\s+["'`]?([\w.-]+)["'`]?\s*(descending|desc|ascending|asc)?/i); if (so) { args.sortBy = so[1]; if (/^desc/i.test(so[2] || '')) args.descending = true; }
    const tp = l.match(/\b(?:top|first)\s+(\d{1,4})\b/); if (tp) args.limit = +tp[1];
    if (!Object.keys(args).length) return nope('I could not tell how to filter or sort. Use for example: filter data.csv where status is "open" sort by amount desc top 10 and save to result.csv. Filter values must be in quotes.');
    return done([
      { tool: 'sheet.read_csv', args: { path: srcCsv }, expects: { rows: 'array' } },
      { tool: 'sheet.transform', args: { rows: '$1.rows', ...args }, expects: { rows: 'array' } },
      { tool: 'sheet.write_csv', args: { path: outCsv, rows: '$2.rows' } },
      readBack(3, outCsv)]);
  }
  const dirName = (l.match(/\b(?:create|make|add)\b.*\b(?:folder|directory)\s+(?:called\s+|named\s+)?["'`]?([\w./\\-]+)/) || [])[1];
  if (dirName) return done([{ tool: 'fs.mkdir', args: { path: dirName } }]);
  const ed = g.match(/\b(?:replace|change)\s+["“']([^"”']{1,2000})["”']\s+(?:with|to)\s+["“']([^"”']{0,2000})["”']\s+in\s+(?:the file\s+)?["'`]?([\w./\\-]+\.\w{1,6})/i);
  if (ed) return done([{ tool: 'fs.edit', args: { path: ed[3], find: ed[1], replace: ed[2] } }]);
  if (/\b(metadata|file info|stat|size of|inspect)\b/.test(l) && fl[0]) return done([{ tool: 'fs.stat', args: { path: fl[0] } }]);
  if (/\b(delete|remove|trash)\b/.test(l) && fl[0]) return done([{ tool: 'fs.delete', args: { path: fl[0] } }]);
  if (/\b(move|rename)\b/.test(l) && fl.length >= 2) return done([{ tool: 'fs.move', args: { from: fl[0], to: fl[1] } }]);
  if (/\b(e-?mail|write to|message)\b/.test(l)) {
    const c = contacts.find(x => l.includes(x.name.toLowerCase()) || l.includes(x.name.split(' ')[0].toLowerCase()) || l.includes(x.company.toLowerCase()));
    if (c) return done([{ tool: 'sales.email_demo', args: { contactId: c.id, ...(/simulate.*(fail|drop)|silently drop|fake send/.test(l) ? { simulateFailure: true } : {}) } }]);
    return nope('I only have a local demo inbox with two demo contacts (Ava Chen, Ben Ortiz). No real email account is connected.');
  }
  if (/\bscreenshot\b/.test(l) && url) return done([{ tool: 'web.screenshot', args: { url, path: fl.find(f => /\.png$/i.test(f)) || `screenshots/${slug(new URL(url).hostname)}-${Date.now()}.png` } }]);
  if (/\bnode (--version|version)\b|\bnode\.?js version\b/.test(l)) return done([{ tool: 'dev.run', args: { command: 'node --version' } }]);
  if (/\b(syntax|node --check|lint)\b/.test(l) && fl.find(f => /\.(c|m)?js$/i.test(f))) return done([{ tool: 'dev.run', args: { command: 'node --check ' + fl.find(f => /\.(c|m)?js$/i.test(f)) } }]);
  if (/\b(summari[sz]e|analy[sz]e|stats|statistics|describe)\b/.test(l) && fl.find(f => /\.csv$/i.test(f))) return done([{ tool: 'sheet.summarize_csv', args: { path: fl.find(f => /\.csv$/i.test(f)) } }]);
  if (/\b(list|show|what)\b.*\b(files|folder|directory|workspace)\b/.test(l)) return done([{ tool: 'fs.list', args: {} }]);

  if (url && /\b(fetch|read|open|get|download|summari[sz]e|extract|save|grab)\b/.test(l)) {
    const steps = [{ tool: 'web.fetch_text', args: { url } }];
    if (/\b(save|write|store)\b/.test(l) && fl[0]) steps.push({ tool: 'fs.write', args: { path: fl[0], content: '$1.text' } });
    return done(steps);
  }
  if (/\b(write|create|save|make)\b/.test(l) && fl[0] && !/\b(research|report on)\b/.test(l)) {
    const content = quoted(g) ?? (g.match(/\b(?:with|containing|content[: ]+|that says)\s+(.+)$/i) || [])[1];
    if (content) return done([{ tool: 'fs.write', args: { path: fl[0], content, ...(/\boverwrite\b/.test(l) ? { overwrite: true } : {}) } }]);
    return nope('To create a file I need its content, e.g.: create notes.txt with "hello".');
  }
  if (/\b(read|open|show|view|cat|display)\b/.test(l) && fl[0]) return done([{ tool: 'fs.read', args: { path: fl[0] } }]);

  const m = g.match(/\b(research|find out(?: about)?|look up|investigate|report on|learn about)\b\s*(.*)$/i);
  if (m) {
    let topic = m[2].split(/\s+(?:and|then|,)\s+(?:write|save|create|make|produce|put|export|generate|build)\b/i)[0].replace(/^(about|on|into|up)\s+/i, '').replace(/[.?!]+$/, '').trim();
    if (topic.length < 3) return nope('What should I research? Give me a topic, e.g. "research history of solar panels".');
    const steps = [{ tool: 'research.wikipedia', args: { topic } }];
    if (/\b(report|document|markdown|\.md)\b/.test(l.replace(/^.*?\b(research|report on)\b/, '')) || fl.some(f => /\.md$/i.test(f)))
      steps.push({ tool: 'doc.write_markdown', args: { path: fl.find(f => /\.md$/i.test(f)) || `reports/${slug(topic)}-${Date.now()}.md`, title: `Research: ${topic}`, items: '$1.sources' } });
    if (/\b(csv|spreadsheet|table)\b/.test(l.replace(/^.*?\b(research|report on)\b/, '')) || fl.some(f => /\.csv$/i.test(f)))
      steps.push({ tool: 'sheet.write_csv', args: { path: fl.find(f => /\.csv$/i.test(f)) || `reports/${slug(topic)}-${Date.now()}.csv`, rows: '$1.sources', columns: ['rank', 'title', 'summary', 'source_url', 'retrieved_at'] } });
    return done(steps);
  }
  return { ...nope('No implemented tool matches this request. I will not pretend otherwise.'), open: true }; // open: a reasoning model may be asked (see Engine.plan)
}

// Model-backed planning lives in ./llm.js (provider adapter). Re-exported here for compatibility.
const { modelPlanner: llmPlanner } = require('./llm');

module.exports = { rulePlanner, llmPlanner, RULE_META };
