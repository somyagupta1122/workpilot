// Desktop shell tests: (1) pure address-bar unit tests, (2) a real Electron smoke test (window, tabs, nav, security, panel).
// Run with: npm run test:desktop   (the existing `npm test` is unchanged)
const assert = require('assert');
const path = require('path');
const { spawn } = require('child_process');
const { normalizeAddress, isSafeWebUrl } = require('./electron/urls');

let fails = 0;
const t = (name, fn) => { try { fn(); console.log('PASS', name); } catch (e) { fails++; console.log('FAIL', name, '-', e.message); } };

// ---- 1. address-bar normalisation
t('empty input rejected', () => assert.equal(normalizeAddress('  ').ok, false));
t('plain host -> https', () => assert.equal(normalizeAddress('example.com').url, 'https://example.com/'));
t('host with path -> https', () => assert.equal(normalizeAddress('en.wikipedia.org/wiki/Solar_panel').url, 'https://en.wikipedia.org/wiki/Solar_panel'));
t('explicit https kept', () => assert.equal(normalizeAddress('https://example.com/a?b=1').url, 'https://example.com/a?b=1'));
t('explicit http kept', () => assert.equal(normalizeAddress('http://example.com').url, 'http://example.com/'));
t('localhost:port -> http', () => assert.equal(normalizeAddress('localhost:3000').url, 'http://localhost:3000/'));
t('127.0.0.1:port/path -> http', () => assert.equal(normalizeAddress('127.0.0.1:8080/demo').url, 'http://127.0.0.1:8080/demo'));
t('words -> search URL', () => { const r = normalizeAddress('solar panels history'); assert.equal(r.kind, 'search'); assert(r.url.startsWith('https://duckduckgo.com/?q=solar%20panels')); });
t('single word -> search', () => assert.equal(normalizeAddress('wikipedia').kind, 'search'));
for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>1</script>', 'file:///C:/Windows/win.ini', 'about:blank', 'blob:https://x/1', 'chrome://gpu', 'view-source:https://example.com', 'ftp://example.com', 'http://user:pw@example.com/'])
  t('blocked: ' + bad, () => assert.equal(normalizeAddress(bad).ok, false));
t('isSafeWebUrl accepts http(s) only', () => {
  assert(isSafeWebUrl('https://a.com')); assert(isSafeWebUrl('http://a.com'));
  for (const u of ['file:///x', 'javascript:1', 'data:text/plain,1', 'nope', '']) assert(!isSafeWebUrl(u), u);
});

// ---- 2. Electron smoke test
function smoke() {
  return new Promise(resolve => {
    const env = { ...process.env, WORKPILOT_SMOKE: '1', WORKPILOT_START: 'newtab' };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(require('electron'), [path.join(__dirname, 'electron', 'main.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => { console.log('FAIL desktop smoke - timed out after 120s'); child.kill(); }, 120000);
    child.stdout.on('data', d => { out += d; process.stdout.write(d); });
    child.stderr.on('data', d => { const s = String(d); if (/error|fail/i.test(s) && !/GPU|gpu|dxgi|DevTools|dbus|ssl_client|cache|Autofill/i.test(s)) process.stderr.write(s); });
    child.on('exit', code => { clearTimeout(timer); resolve({ code, out }); });
  });
}

(async () => {
  console.log('\n--- Electron smoke test (opens a real window briefly) ---');
  const { code, out } = await smoke();
  if (code !== 0 || !/SMOKE RESULT: \d+ passed, 0 failed/.test(out)) fails++;
  console.log(fails ? `\n${fails} FAILED (electron exit code ${code})` : '\nALL DESKTOP TESTS PASSED');
  process.exit(fails ? 1 : 0);
})();
