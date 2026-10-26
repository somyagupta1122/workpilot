'use strict';
// Automated smoke test, only loaded when WORKPILOT_SMOKE=1 (see ../test-desktop.js).
// Runs inside the real Electron process against the real window, views, sessions and Express backend.
const http = require('http');
const fs = require('fs');
const path = require('path');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function waitStop(wc, ms = 20000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('load timeout')), ms);
    wc.once('did-stop-loading', () => { clearTimeout(t); resolve(); });
  });
}
async function settle(wc) { if (wc.isLoading()) await waitStop(wc); await sleep(150); }

function rawRequest({ method = 'GET', pathname, headers = {}, port }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, res => {
      let body = ''; res.on('data', d => { body += d; }); res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject); req.end(method === 'POST' ? '{}' : undefined);
  });
}

async function run(ctx) {
  let fails = 0, passes = 0;
  const check = (name, ok, detail) => {
    if (ok) { passes++; console.log('PASS ' + name); } else { fails++; console.log('FAIL ' + name + (detail ? ' - ' + detail : '')); }
  };
  const step = async (name, fn) => { try { await fn(); } catch (e) { fails++; console.log('FAIL ' + name + ' - ' + e.message); } };

  await Promise.race([Promise.all([ctx.chromeReady, ctx.panelReady]), sleep(20000).then(() => { throw new Error('UI did not load in 20s'); })]);
  const chromeWc = ctx.chromeView.webContents, panelWc = ctx.panelView.webContents;
  const origin = ctx.origin();
  const port = ctx.getPort();

  // ---- 1. UI is really there
  await step('ui', async () => {
    check('browser chrome renders address bar', await chromeWc.executeJavaScript("!!document.getElementById('address')"));
    check('browser chrome exposes nav bridge (window.wp)', await chromeWc.executeJavaScript("typeof window.wp === 'object' && typeof window.wp.go === 'function'"));
    check('companion panel renders task input', await panelWc.executeJavaScript("!!document.getElementById('task') && !!document.getElementById('feed')"));
    check('panel is served from local backend', panelWc.getURL() === origin + '/companion.html', panelWc.getURL());
    const pb = ctx.panelView.getBounds(), cb = ctx.chromeView.getBounds();
    check('layout: panel on the right (400px), chrome on the left', pb.width === 400 && pb.x === cb.width && cb.height === 88, JSON.stringify({ pb, cb }));
  });

  // ---- 2. Browsing: navigate, new tab, back/forward, close tab
  await step('browsing', async () => {
    const first = ctx.activeTab();
    await settle(first.view.webContents);
    check('first tab opens (new-tab page)', first.view.webContents.getTitle() === 'New Tab', first.view.webContents.getTitle());

    let p = waitStop(first.view.webContents);
    ctx.navigateActive(origin + '/');
    await p; await sleep(200);
    check('address-bar navigation loads a page', first.view.webContents.getTitle() === 'WorkPilot' && first.view.webContents.getURL() === origin + '/', first.view.webContents.getURL());

    p = waitStop(first.view.webContents);
    ctx.navigateActive(origin + '/companion.html');
    await p; await sleep(200);
    check('second navigation works', first.view.webContents.getURL().endsWith('/companion.html'));
    check('back is available', first.view.webContents.navigationHistory.canGoBack());

    p = waitStop(first.view.webContents);
    first.view.webContents.navigationHistory.goBack();
    await p; await sleep(200);
    check('back returns to previous page', first.view.webContents.getURL() === origin + '/', first.view.webContents.getURL());
    check('forward is available after back', first.view.webContents.navigationHistory.canGoForward());

    p = waitStop(first.view.webContents);
    first.view.webContents.navigationHistory.goForward();
    await p; await sleep(200);
    check('forward works', first.view.webContents.getURL().endsWith('/companion.html'));

    p = waitStop(first.view.webContents);
    first.view.webContents.reload();
    await p;
    check('reload works', first.view.webContents.getURL().endsWith('/companion.html'));

    const before = ctx.tabs.length;
    const t2 = ctx.createTab(origin + '/');
    await settle(t2.view.webContents);
    check('new tab opens and becomes active', ctx.tabs.length === before + 1 && ctx.activeTab().id === t2.id);
    check('only the active tab is visible', first.view.getVisible() === false && t2.view.getVisible() === true);
    ctx.closeTab(t2.id);
    check('closing a tab removes it and re-activates another', ctx.tabs.length === before && ctx.activeTab().id === first.id);

    const urlBefore = ctx.activeTab().view.webContents.getURL();
    for (const bad of ['javascript:alert(1)', 'file:///C:/Windows/win.ini', 'data:text/html,<h1>x</h1>', 'about:blank', 'chrome://gpu', 'http://user:pw@example.com/']) {
      const r = ctx.navigateActive(bad);
      check('address bar rejects ' + bad, r.ok === false);
    }
    await sleep(200);
    check('rejected addresses do not navigate the tab', ctx.activeTab().view.webContents.getURL() === urlBefore);
  });

  // ---- 3. Security isolation
  await step('security', async () => {
    const tab = ctx.activeTab();
    const twc = tab.view.webContents;
    const tabProbe = JSON.parse(await twc.executeJavaScript("JSON.stringify({req:typeof require,proc:typeof process,mod:typeof module,wp:typeof window.wp,ipc:typeof ipcRenderer})"));
    check('remote tab: no Node (require/process/module)', tabProbe.req === 'undefined' && tabProbe.proc === 'undefined' && tabProbe.mod === 'undefined', JSON.stringify(tabProbe));
    check('remote tab: no preload bridge (window.wp / ipcRenderer)', tabProbe.wp === 'undefined' && tabProbe.ipc === 'undefined');

    const panelProbe = JSON.parse(await panelWc.executeJavaScript("JSON.stringify({req:typeof require,proc:typeof process,wp:typeof window.wp})"));
    check('companion panel: no Node and no bridge', panelProbe.req === 'undefined' && panelProbe.proc === 'undefined' && panelProbe.wp === 'undefined', JSON.stringify(panelProbe));
    const chromeProbe = JSON.parse(await chromeWc.executeJavaScript("JSON.stringify({req:typeof require,proc:typeof process,ipc:typeof ipcRenderer})"));
    check('browser chrome: no Node, no raw ipcRenderer', chromeProbe.req === 'undefined' && chromeProbe.proc === 'undefined' && chromeProbe.ipc === 'undefined', JSON.stringify(chromeProbe));

    for (const [label, wc, expectSandbox] of [['tab', twc, true], ['panel', panelWc, true], ['chrome', chromeWc, true]]) {
      const p = wc.getLastWebPreferences();
      check(`webPreferences (${label}): contextIsolation on, nodeIntegration off, sandbox on`,
        p.contextIsolation === true && p.nodeIntegration === false && p.sandbox === expectSandbox, JSON.stringify({ ci: p.contextIsolation, ni: p.nodeIntegration, sb: p.sandbox }));
    }
    check('tab and panel use different sessions', twc.session !== panelWc.session);

    // A page in a tab (same origin, no token) must not reach the API.
    const tabStatus = await twc.executeJavaScript("fetch('/api/plan',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({task:'abc def'})}).then(r=>r.status)");
    check('tab page calling /api/plan without token -> 401', tabStatus === 401, String(tabStatus));
    const tabCsv = await twc.executeJavaScript("fetch('/api/report.csv').then(r=>r.status)");
    check('tab page reading /api/report.csv without token -> 401', tabCsv === 401, String(tabCsv));

    // The panel (token injected by main) is accepted: an empty task reaches validation and gets 400 (no run is created).
    const panelStatus = await panelWc.executeJavaScript("fetch('/api/plan',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({task:''})}).then(r=>r.status)");
    check('panel calling /api/plan is accepted by the guard (400 = validation)', panelStatus === 400, String(panelStatus));

    // Raw HTTP checks from outside any browser session.
    let r = await rawRequest({ port, pathname: '/api/plan', method: 'POST', headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' } });
    check('raw API call without token -> 401', r.status === 401, String(r.status));
    r = await rawRequest({ port, pathname: '/api/plan', method: 'POST', headers: { Host: `127.0.0.1:${port}`, 'x-workpilot-token': 'wrong' } });
    check('raw API call with wrong token -> 401', r.status === 401, String(r.status));
    r = await rawRequest({ port, pathname: '/api/plan', method: 'POST', headers: { Host: 'evil.example' } });
    check('foreign Host header (DNS rebinding) -> 403', r.status === 403, String(r.status));
    r = await rawRequest({ port, pathname: '/api/plan', method: 'POST', headers: { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example' } });
    check('foreign Origin -> 403', r.status === 403, String(r.status));
    r = await rawRequest({ port, pathname: '/companion.html', headers: { Host: `127.0.0.1:${port}` } });
    check('static companion page served without token (200)', r.status === 200, String(r.status));
    r = await rawRequest({ port, pathname: '/', headers: { Host: `127.0.0.1:${port}` } });
    check('existing research UI (public/index.html) still served', r.status === 200 && r.body.includes('<title>WorkPilot</title>'), String(r.status));

    // Permissions are denied.
    const granted = await twc.executeJavaScript("navigator.permissions.query({name:'geolocation'}).then(p=>p.state)");
    check('geolocation permission is not granted to tabs', granted !== 'granted', granted);
  });

  // ---- 4. Companion panel is functional (UI -> guarded API -> back to UI), without starting a browser run
  await step('companion', async () => {
    // Unsupported goals must be reported honestly in the default General task mode (no fake plan).
    await panelWc.executeJavaScript("document.getElementById('task').value='book me a flight to Paris'; document.getElementById('form').requestSubmit();");
    await sleep(800);
    const uns = await panelWc.executeJavaScript("document.getElementById('pill').textContent");
    check('general mode: unsupported goal shown as Not supported (no approve button)', uns === 'Not supported' && await panelWc.executeJavaScript("!document.querySelector('button[data-act=approve]')"), uns);
    // Terminal states must not block the next task.
    await panelWc.executeJavaScript("document.getElementById('mode').value='research'; document.getElementById('task').value='history of solar panels'; document.getElementById('form').requestSubmit();");
    await sleep(800);
    const out = JSON.parse(await panelWc.executeJavaScript("JSON.stringify({pill:document.getElementById('pill').textContent,approve:!!document.querySelector('button[data-act=approve]'),steps:document.querySelectorAll('.step').length,user:!!document.querySelector('.msg.user')})"));
    check('submitting a task shows a plan awaiting approval', out.pill === 'Awaiting approval' && out.approve && out.steps === 5 && out.user, JSON.stringify(out));
    await panelWc.executeJavaScript("document.querySelector('button[data-act=cancel]').click()");
    await sleep(600);
    const pill = await panelWc.executeJavaScript("document.getElementById('pill').textContent");
    check('cancelling from the panel works (nothing was run)', pill === 'Cancelled', pill);
  });

  // ---- 4b. Sales demo through the panel UI: approval gate, real send, read-back; then the fake-send failure
  await step('sales', async () => {
    const js = s => panelWc.executeJavaScript(s);
    const submit = mode => js(`document.getElementById('mode').value='${mode}'; document.getElementById('task').value=''; document.getElementById('form').requestSubmit();`);
    const waitPill = async (want, ms = 60000) => { const t = Date.now(); let p = ''; while (Date.now() - t < ms) { p = await js("document.getElementById('pill').textContent"); if (want.includes(p)) return p; await sleep(500); } return p; };
    const sentCount = () => js("fetch('/demo/sent').then(r=>r.text()).then(t=>(t.match(/class=\"sent-item\"/g)||[]).length)");

    await submit('c1'); await sleep(800);
    const plan = JSON.parse(await js("JSON.stringify({pill:document.getElementById('pill').textContent,approve:!!document.querySelector('button[data-act=approve]'),demo:document.body.innerText.includes('LOCAL DEMO'),draft:document.body.innerText.includes('ava.chen@acme.example')})"));
    check('sales: plan + draft shown, awaiting approval, labelled local demo', plan.pill === 'Awaiting approval' && plan.approve && plan.demo && plan.draft, JSON.stringify(plan));
    await sleep(1500);
    check('sales: nothing sent before approval', (await sentCount()) === 0);
    await js("document.querySelector('button[data-act=approve]').click()");
    const p1 = await waitPill(['Verified', 'Failed']);
    const v1 = await js("document.body.innerText.includes('VERIFIED')");
    check('sales: approved send -> Verified in panel', p1 === 'Verified' && v1 && (await sentCount()) === 1, p1);

    await submit('c2:drop'); await sleep(800);
    await js("document.querySelector('button[data-act=approve]:not([disabled])').click()");
    const p2 = await waitPill(['Verified', 'Failed']);
    const f2 = await js("document.body.innerText.includes('VERIFICATION FAILED')");
    check('sales: fake send -> panel shows FAILED / VERIFICATION FAILED', p2 === 'Failed' && f2 && (await sentCount()) === 1, p2);
  });

  // ---- 5. Optional real-internet check (WORKPILOT_ONLINE=1) and screenshots (WORKPILOT_SHOT_DIR)
  if (process.env.WORKPILOT_ONLINE === '1') {
    await step('online', async () => {
      const tab = ctx.activeTab();
      const p = waitStop(tab.view.webContents, 30000);
      ctx.navigateActive('en.wikipedia.org/wiki/Solar_panel');
      await p; await sleep(800);
      const title = tab.view.webContents.getTitle();
      check('real website renders in a tab (Wikipedia)', /Solar panel/i.test(title) && tab.view.webContents.getURL().startsWith('https://en.wikipedia.org/'), title + ' | ' + tab.view.webContents.getURL());
    });
  }
  if (process.env.WORKPILOT_SHOT_DIR) {
    await step('shots', async () => {
      fs.mkdirSync(process.env.WORKPILOT_SHOT_DIR, { recursive: true });
      for (const [n, v] of [['chrome', ctx.chromeView], ['panel', ctx.panelView], ['tab', ctx.activeTab().view]]) {
        const img = await v.webContents.capturePage();
        fs.writeFileSync(path.join(process.env.WORKPILOT_SHOT_DIR, n + '.png'), img.toPNG());
      }
      console.log('INFO screenshots saved to ' + process.env.WORKPILOT_SHOT_DIR);
    });
  }

  console.log(`\nSMOKE RESULT: ${passes} passed, ${fails} failed`);
  ctx.app.exit(fails ? 1 : 0);
}

module.exports = { run };
