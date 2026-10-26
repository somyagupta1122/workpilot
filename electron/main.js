'use strict';
/**
 * WorkPilot desktop shell (Electron + Chromium).
 *
 *  BaseWindow
 *   ├─ chromeView : tabs + address bar + nav buttons   (local file, tiny preload)
 *   ├─ tab views  : the real web pages                 (sandboxed, NO preload, own session)
 *   └─ panelView  : WorkPilot AI companion             (local http page, own session, API token injected by main)
 *
 * The existing Express app (../server.js) is reused unchanged: it is wrapped in an outer app that adds
 * a Host/Origin/token guard, then listens on 127.0.0.1 with a random free port.
 */
const { app, BaseWindow, WebContentsView, session, ipcMain } = require('electron');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { normalizeAddress, isSafeWebUrl } = require('./urls');

const SMOKE = process.env.WORKPILOT_SMOKE === '1';
const START = process.env.WORKPILOT_START || 'https://en.wikipedia.org/wiki/Main_Page';
const NEWTAB_FILE = path.join(__dirname, 'newtab.html');
const API_TOKEN = crypto.randomBytes(32).toString('hex'); // per launch, held only by the main process
const CHROME_H = 88;
const PANEL_W = 400;

let win = null, chromeView = null, panelView = null, httpServer = null, serverPort = 0;
let panelOpen = true;
const tabs = [];
let activeId = null, nextId = 1;
let browseSession = null, panelSession = null, chromeSession = null;
let resolveChromeReady, resolvePanelReady;
const chromeReady = new Promise(r => { resolveChromeReady = r; });
const panelReady = new Promise(r => { resolvePanelReady = r; });

const origin = () => `http://127.0.0.1:${serverPort}`;

// ---------------------------------------------------------------- local backend (existing Express app, guarded)
function tokenOk(given) {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given), b = Buffer.from(API_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function startBackend() {
  const inner = require('../server'); // exports the Express app; does not listen when required
  const outer = express();
  outer.disable('x-powered-by');
  outer.use((req, res, next) => {
    // 1) DNS-rebinding defence: only our exact loopback host is accepted.
    if (req.headers.host !== `127.0.0.1:${serverPort}`) return res.status(403).type('text/plain').send('Forbidden host');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (req.path.startsWith('/api/')) {
      // 2) Cross-site pages are rejected, 3) and the API needs the per-launch token that only the panel session carries.
      const o = req.headers.origin;
      if (o && o !== origin()) return res.status(403).json({ error: 'Cross-origin request blocked' });
      if (!tokenOk(req.headers['x-workpilot-token'])) return res.status(401).json({ error: 'Missing or invalid API token' });
    }
    else if (req.path.startsWith('/demo/') && req.method !== 'GET') {
      // Demo forms are driven by our own Playwright session; reject cross-site form posts from remote tabs.
      const o = req.headers.origin;
      if (o && o !== origin()) return res.status(403).type('text/plain').send('Cross-origin request blocked');
    }
    next();
  });
  outer.use(inner);
  return new Promise((resolve, reject) => {
    httpServer = outer.listen(0, '127.0.0.1', () => { serverPort = httpServer.address().port; resolve(); });
    httpServer.on('error', reject);
  });
}

// ---------------------------------------------------------------- sessions
function hardenSession(s) {
  s.setPermissionRequestHandler((_wc, _perm, cb) => cb(false)); // no camera, mic, geolocation, notifications...
  s.setPermissionCheckHandler(() => false);
}

function setupSessions() {
  browseSession = session.fromPartition('persist:browse'); // remote websites live here
  panelSession = session.fromPartition('workpilot-panel');  // in-memory, local companion only
  chromeSession = session.fromPartition('workpilot-chrome');
  [browseSession, panelSession, chromeSession].forEach(hardenSession);
  // Look like a normal Chromium browser to websites.
  browseSession.setUserAgent(browseSession.getUserAgent().replace(/\s?Electron\/\S+/i, '').replace(/\s?workpilot\/\S+/i, ''));
  // Only the panel's session gets the API token, attached here so page scripts never see it.
  panelSession.webRequest.onBeforeSendHeaders({ urls: [`${origin()}/*`] }, (details, cb) => {
    details.requestHeaders['X-WorkPilot-Token'] = API_TOKEN;
    cb({ requestHeaders: details.requestHeaders });
  });
}

// ---------------------------------------------------------------- tabs
const activeTab = () => tabs.find(t => t.id === activeId) || null;

function pushState() {
  if (!chromeView || chromeView.webContents.isDestroyed()) return;
  const t = activeTab();
  const nh = t && !t.view.webContents.isDestroyed() ? t.view.webContents.navigationHistory : null;
  chromeView.webContents.send('state', {
    tabs: tabs.map(x => ({ id: x.id, title: x.title, url: x.url, loading: x.loading })),
    activeId,
    canBack: !!(nh && nh.canGoBack()),
    canForward: !!(nh && nh.canGoForward()),
    panelOpen,
  });
}

function toast(msg) {
  if (chromeView && !chromeView.webContents.isDestroyed()) chromeView.webContents.send('toast', msg);
}

function layout() {
  if (!win || win.isDestroyed()) return;
  const [w, h] = win.getContentSize();
  const pw = panelOpen ? Math.min(PANEL_W, Math.max(0, w - 360)) : 0;
  const mainW = w - pw;
  chromeView.setBounds({ x: 0, y: 0, width: mainW, height: CHROME_H });
  for (const t of tabs) {
    const show = t.id === activeId;
    t.view.setVisible(show);
    t.view.setBounds({ x: 0, y: CHROME_H, width: mainW, height: Math.max(0, h - CHROME_H) });
  }
  panelView.setBounds({ x: mainW, y: 0, width: pw, height: h });
  panelView.setVisible(pw > 0);
}

function activate(id) {
  activeId = id;
  const t = activeTab();
  layout();
  if (t) t.view.webContents.focus();
  pushState();
}

function loadInto(tab, target) {
  const wc = tab.view.webContents;
  if (!target || target === 'newtab') return wc.loadFile(NEWTAB_FILE).catch(() => {});
  return wc.loadURL(target).catch(() => {}); // failures are reported via did-fail-load
}

function createTab(target) {
  const view = new WebContentsView({
    webPreferences: {
      session: browseSession,
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, allowRunningInsecureContent: false, spellcheck: false,
      // deliberately NO preload: remote pages get zero bridge into the app
    },
  });
  const tab = { id: nextId++, view, title: 'New Tab', url: '', loading: false };
  const wc = view.webContents;

  const refresh = () => {
    if (wc.isDestroyed()) return;
    const u = wc.getURL();
    tab.url = u.startsWith('file:') ? '' : u;
    tab.title = wc.getTitle() || tab.url || 'New Tab';
    tab.loading = wc.isLoading();
    pushState();
  };
  for (const ev of ['page-title-updated', 'did-navigate', 'did-navigate-in-page', 'did-start-loading', 'did-stop-loading']) wc.on(ev, refresh);
  wc.on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (isMain && code !== -3) toast(`Could not load ${url || 'page'} (${desc}).`);
  });
  wc.on('render-process-gone', () => toast('A tab crashed. Reload it or close it.'));

  // Remote content can only ever navigate to http(s); everything else is blocked.
  const guardNav = (e, url) => { if (!isSafeWebUrl(url)) { e.preventDefault(); toast('Blocked a non-web address.'); } };
  wc.on('will-navigate', guardNav);
  wc.on('will-redirect', guardNav);
  wc.setWindowOpenHandler(({ url }) => { if (isSafeWebUrl(url)) createTab(url); return { action: 'deny' }; });
  wc.on('before-input-event', onShortcut);

  tabs.push(tab);
  win.contentView.addChildView(view);
  activate(tab.id);
  loadInto(tab, target);
  return tab;
}

function closeTab(id) {
  const i = tabs.findIndex(t => t.id === id);
  if (i < 0) return;
  const [tab] = tabs.splice(i, 1);
  win.contentView.removeChildView(tab.view);
  if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
  if (!tabs.length) { createTab('newtab'); return; }
  if (activeId === id) activate(tabs[Math.min(i, tabs.length - 1)].id); else pushState();
}

function navigateActive(input) {
  const r = normalizeAddress(input);
  if (!r.ok) { toast(r.reason); return r; }
  const t = activeTab();
  if (t) t.view.webContents.loadURL(r.url).catch(() => {});
  return r;
}

function focusAddress() {
  chromeView.webContents.focus();
  chromeView.webContents.send('focus-address');
}

function onShortcut(event, input) {
  if (input.type !== 'keyDown') return;
  const ctrl = input.control || input.meta;
  const k = (input.key || '').toLowerCase();
  const t = activeTab();
  if (ctrl && k === 'l') { event.preventDefault(); focusAddress(); }
  else if (ctrl && k === 't') { event.preventDefault(); createTab('newtab'); }
  else if (ctrl && k === 'w') { event.preventDefault(); if (t) closeTab(t.id); }
  else if ((ctrl && k === 'r') || k === 'f5') { event.preventDefault(); if (t) t.view.webContents.reload(); }
  else if (input.alt && k === 'arrowleft') { event.preventDefault(); if (t) t.view.webContents.navigationHistory.goBack(); }
  else if (input.alt && k === 'arrowright') { event.preventDefault(); if (t) t.view.webContents.navigationHistory.goForward(); }
}

// ---------------------------------------------------------------- IPC (accepted only from the chrome view)
function setupIpc() {
  const fromChrome = e => !!chromeView && e.sender === chromeView.webContents;
  const on = (ch, fn) => ipcMain.on(ch, (e, ...a) => { if (fromChrome(e)) fn(...a); });
  on('nav:go', u => { if (typeof u === 'string') navigateActive(u); });
  on('nav:back', () => { const t = activeTab(); if (t) t.view.webContents.navigationHistory.goBack(); });
  on('nav:forward', () => { const t = activeTab(); if (t) t.view.webContents.navigationHistory.goForward(); });
  on('nav:reload', () => { const t = activeTab(); if (t) t.view.webContents.reload(); });
  on('nav:stop', () => { const t = activeTab(); if (t) t.view.webContents.stop(); });
  on('tab:new', () => createTab('newtab'));
  on('tab:close', id => { if (Number.isInteger(id)) closeTab(id); });
  on('tab:switch', id => { if (Number.isInteger(id) && tabs.some(t => t.id === id)) activate(id); });
  on('panel:toggle', () => { panelOpen = !panelOpen; layout(); pushState(); });
  ipcMain.handle('state:get', e => {
    if (!fromChrome(e)) return null;
    const t = activeTab();
    const nh = t ? t.view.webContents.navigationHistory : null;
    return {
      tabs: tabs.map(x => ({ id: x.id, title: x.title, url: x.url, loading: x.loading })), activeId,
      canBack: !!(nh && nh.canGoBack()), canForward: !!(nh && nh.canGoForward()), panelOpen,
    };
  });
}

// ---------------------------------------------------------------- window
function createWindow() {
  win = new BaseWindow({ width: 1440, height: 900, minWidth: 900, minHeight: 600, title: 'WorkPilot', backgroundColor: '#0b0d0c', show: !SMOKE || process.env.WORKPILOT_SHOW === '1' });
  win.setMenu && win.setMenu(null);

  chromeView = new WebContentsView({
    webPreferences: {
      session: chromeSession, preload: path.join(__dirname, 'preload-chrome.js'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
    },
  });
  panelView = new WebContentsView({
    webPreferences: {
      session: panelSession, // no preload: the panel only needs fetch() to its own origin
      sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
    },
  });
  win.contentView.addChildView(panelView);
  win.contentView.addChildView(chromeView);

  // The chrome view must never navigate anywhere; the panel may only stay on our local origin.
  const lock = (wc, allowed) => {
    wc.on('will-navigate', (e, url) => { if (!allowed(url)) { e.preventDefault(); if (isSafeWebUrl(url)) createTab(url); } });
    wc.setWindowOpenHandler(({ url }) => { if (isSafeWebUrl(url)) createTab(url); return { action: 'deny' }; });
    wc.on('before-input-event', onShortcut);
  };
  lock(chromeView.webContents, () => false);
  lock(panelView.webContents, url => url.startsWith(origin() + '/'));

  chromeView.webContents.once('did-finish-load', () => { resolveChromeReady(); pushState(); });
  panelView.webContents.once('did-finish-load', resolvePanelReady);
  chromeView.webContents.loadFile(path.join(__dirname, 'chrome.html'));
  panelView.webContents.loadURL(`${origin()}/companion.html`);

  win.on('resize', layout);
  win.on('closed', () => { win = null; app.quit(); });
  layout();
  createTab(START);
}

// ---------------------------------------------------------------- app lifecycle
app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', e => e.preventDefault()); // <webview> is never allowed
});

app.whenReady().then(async () => {
  try {
    await startBackend();
    setupSessions();
    setupIpc();
    createWindow();
    if (SMOKE) {
      const ctx = {
        app, win, chromeView, panelView, tabs, createTab, closeTab, navigateActive, activeTab, origin, layout,
        chromeReady, panelReady, getPort: () => serverPort, isPanelOpen: () => panelOpen, normalizeAddress,
      };
      require('./smoke').run(ctx).catch(err => { console.log('FAIL smoke crashed - ' + (err && err.stack || err)); app.exit(1); });
    }
  } catch (err) {
    console.error('WorkPilot failed to start:', err);
    app.exit(1);
  }
});

app.on('before-quit', () => { if (httpServer) httpServer.close(); });
app.on('window-all-closed', () => app.quit());
