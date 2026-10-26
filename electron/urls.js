'use strict';
// Pure address-bar logic (no Electron imports) so it can be unit-tested with plain Node.

const SEARCH_URL = 'https://duckduckgo.com/?q='; // free, no account or API key

function isSafeWebUrl(u) {
  try { const p = new URL(String(u)).protocol; return p === 'http:' || p === 'https:'; } catch { return false; }
}

// Turn whatever the user typed into a safe http(s) URL, or explain why not.
function normalizeAddress(input) {
  const s = String(input ?? '').trim();
  if (!s) return { ok: false, reason: 'Enter a web address or a search term.' };
  if (s.length > 2048) return { ok: false, reason: 'That address is too long.' };

  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(s);
  const hostPort = /^[^\s/:@]+:\d+(\/|$)/.test(s); // "localhost:3000", "example.com:8080/x"
  let candidate = null;

  if (hasScheme && !hostPort) {
    // Explicit scheme: only http(s):// is allowed (blocks javascript:, data:, file:, about:, blob:, view-source:, ...)
    if (!/^https?:\/\//i.test(s)) return { ok: false, reason: 'Only http and https addresses can be opened.' };
    candidate = s;
  } else if (!/\s/.test(s) && (/^localhost(:|\/|$)/i.test(s) || /^\[[0-9a-f:]+\]/i.test(s) || /^[^\s/]+\.[^\s/]+/.test(s) || hostPort)) {
    const local = /^(localhost|127\.|\[::1\])/i.test(s);
    candidate = (local ? 'http://' : 'https://') + s;
  }

  if (candidate) {
    let u;
    try { u = new URL(candidate); } catch { return { ok: false, reason: 'That does not look like a valid address.' }; }
    if (!u.hostname) return { ok: false, reason: 'That does not look like a valid address.' };
    if (u.username || u.password) return { ok: false, reason: 'Addresses containing credentials are blocked.' };
    return { ok: true, url: u.href, kind: 'url' };
  }
  return { ok: true, url: SEARCH_URL + encodeURIComponent(s), kind: 'search' };
}

module.exports = { normalizeAddress, isSafeWebUrl, SEARCH_URL };
