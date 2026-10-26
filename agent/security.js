'use strict';
// Permission model + secret hygiene for the WorkPilot agent. No network, no Electron dependency.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const isWin = process.platform === 'win32';
const norm = p => (isWin ? p.toLowerCase() : p);
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

// realpath of the nearest existing ancestor + the not-yet-existing remainder (defeats symlink / junction escapes).
function realish(p) {
  let cur = path.resolve(p); const rest = [];
  while (!fs.existsSync(cur)) { const parent = path.dirname(cur); if (parent === cur) break; rest.unshift(path.basename(cur)); cur = parent; }
  return path.join(fs.realpathSync(cur), ...rest);
}

class Permissions {
  /** roots: folders the user has granted. The first is the default workspace for relative paths. */
  constructor(roots) {
    if (!roots || !roots.length) throw new Error('At least one granted folder is required');
    roots.forEach(r => fs.mkdirSync(r, { recursive: true }));
    this.roots = roots.map(realish);
    this.workspace = this.roots[0];
  }
  resolve(p) {
    if (typeof p !== 'string' || !p.trim() || p.includes('\0')) throw new Error('Invalid path');
    const abs = path.isAbsolute(p) ? p : path.join(this.workspace, p);
    const real = realish(abs);
    for (const root of this.roots) {
      const rel = path.relative(norm(root), norm(real));
      if (rel === '' || (rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel))) return real;
    }
    throw new Error('Access denied: path is outside the folders you granted to WorkPilot');
  }
  describe() { return { workspace: this.workspace, grantedFolders: this.roots }; }
}

// Files that commonly hold credentials are never read by the agent.
const SENSITIVE = /(^|[\\/])(\.env(\..*)?|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|\.npmrc|\.netrc|.*\.(pem|key|pfx|p12|kdbx)|.*credentials.*|.*secrets?\..*)$/i;
const isSensitivePath = p => SENSITIVE.test(p);

const SECRET_PATTERNS = [
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, '[REDACTED_KEY]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [REDACTED]'],
  [/\b(api[_-]?key|token|secret|password|passwd|authorization)(["']?\s*[:=]\s*["']?)[^\s"',;]{4,}/gi, '$1$2[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
];
function redact(text) {
  let s = String(text ?? '');
  for (const [re, rep] of SECRET_PATTERNS) s = s.replace(re, rep);
  return s;
}

// Network guard for agent-initiated fetches: public http(s) only unless explicitly allowed (tests / local demo).
// ::ffff:127.0.0.1 and ::ffff:7f00:1 are IPv4 in disguise.
function unmapIPv4(h) {
  let m = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/); if (m) return m[1];
  m = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (m) { const a = parseInt(m[1], 16), b = parseInt(m[2], 16); return [a >> 8, a & 255, b >> 8, b & 255].join('.'); }
  return h;
}
// Cloud metadata / link-local endpoints: blocked ALWAYS, even when local-network access is enabled for a controlled test.
function isMetadataHost(host) {
  const h = unmapIPv4(String(host).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, ''));
  return /^169\.254\./.test(h) || h === '100.100.100.200' || h === 'fd00:ec2::254' || /^fe80:/.test(h) ||
    h === 'metadata' || h === 'metadata.google.internal' || h.endsWith('.internal');
}
function isPrivateHost(host) {
  const h = unmapIPv4(host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, ''));
  return h === '::' || h === '0.0.0.0' || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) || /^fe80:/.test(h) || h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) || /^169\.254\./.test(h) || /^0\./.test(h) || /^f[cd][0-9a-f]{2}:/.test(h) || h.endsWith('.local');
}
function checkUrl(u, allowLocal) {
  let url;
  try { url = new URL(u); } catch { throw new Error('Invalid URL'); }
  if (!/^https?:$/.test(url.protocol)) throw new Error('Only http(s) URLs are allowed');
  if (url.username || url.password) throw new Error('URLs with embedded credentials are not allowed');
  if (isMetadataHost(url.hostname)) throw new Error('Cloud-metadata / link-local addresses are always blocked');
  if (!allowLocal && isPrivateHost(url.hostname)) throw new Error('Local/private network addresses are blocked for agent fetches');
  return url;
}

// Resolve a hostname and refuse if ANY address is private/metadata (unless local access is allowed; metadata is never allowed).
// Fails closed when the name cannot be resolved. This narrows, but cannot close, the DNS-rebinding window: the browser resolves again
// itself, so browser.run additionally checks the IP each response was actually served from (Playwright serverAddr).
async function assertPublicResolution(host, allowLocal, lookup) {
  const h = host.replace(/^\[|\]$/g, '');
  if (/^[\d.]+$/.test(h) || h.includes(':')) return; // IP literal: already judged by checkUrl
  const look = lookup || (n => require('dns').promises.lookup(n, { all: true }));
  let addrs;
  try { addrs = await look(h); } catch (e) { throw new Error(`Could not resolve ${h} (blocked: fail-closed)`); }
  if (!addrs || !addrs.length) throw new Error(`Could not resolve ${h} (blocked: fail-closed)`);
  for (const a of addrs) {
    const ip = typeof a === 'string' ? a : a.address;
    if (isMetadataHost(ip)) throw new Error(`${h} resolves to a cloud-metadata/link-local address: blocked`);
    if (!allowLocal && isPrivateHost(ip)) throw new Error(`${h} resolves to a private address (${ip}): blocked (DNS-rebinding guard)`);
  }
}
const addressAllowed = (ip, allowLocal) => !isMetadataHost(ip) && (allowLocal || !isPrivateHost(ip));

module.exports = { assertPublicResolution, addressAllowed, isMetadataHost, Permissions, sha256, redact, isSensitivePath, checkUrl, isPrivateHost, realish };
