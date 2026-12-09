// backend/src/modules/assets/meshRemote.js
/**
 * Remote screen view INSIDE Pulse (9 Dec 26).
 *
 * Owner: "I want everything to be in Pulse only" — no second website, no
 * second login. MeshCentral (the remote-access server) is reached THROUGH
 * Pulse's own address:
 *
 *   browser ── /remote/* ──► Pulse backend ── proxy (http + websockets) ──► MeshCentral
 *
 * MeshCentral runs its "remote" domain at /remote/, so every URL it emits stays
 * under that prefix. The Laptops & Desktops page shows it in a frame.
 *
 * Login: Pulse signs a ONE-TIME login cookie with MeshCentral's
 * loginCookieEncryptionKey (AES-256-GCM, the exact format of MeshCentral's
 * encodeCookie) and opens /remote/?login=<cookie>. MeshCentral accepts it once
 * (the `once` field) and within 60 minutes. Two MeshCentral users exist for
 * Pulse: VIEW (group rights: remote desktop view-only, no files / terminal)
 * and CONTROL (remote control). Which one is used follows the button pressed.
 *
 * Environment (backend/.env, never committed):
 *   MESHCENTRAL_INTERNAL_URL   https://127.0.0.1:4430  (backend → MeshCentral)
 *   MESHCENTRAL_DOMAIN         remote
 *   MESHCENTRAL_VIEW_USER      pulseview
 *   MESHCENTRAL_CONTROL_USER   pulsecontrol
 *   MESHCENTRAL_LOGIN_KEY      160 hex chars = config.json loginCookieEncryptionKey
 * Unset → the proxy is not mounted and the page falls back to opening the
 * configured server address in a new tab.
 */
import crypto from 'crypto';
import { createProxyMiddleware } from 'http-proxy-middleware';

const env = () => ({
  url: (process.env.MESHCENTRAL_INTERNAL_URL || '').replace(/\/+$/, ''),
  domain: (process.env.MESHCENTRAL_DOMAIN || 'remote').replace(/[^a-z0-9_-]/gi, ''),
  viewUser: process.env.MESHCENTRAL_VIEW_USER || '',
  controlUser: process.env.MESHCENTRAL_CONTROL_USER || '',
  key: process.env.MESHCENTRAL_LOGIN_KEY || '',
});

export function meshEmbedEnabled() {
  const e = env();
  return !!(e.url && e.domain && e.viewUser && e.controlUser && /^[0-9a-f]{160}$/i.test(e.key));
}

/** MeshCentral encodeCookie(): base64(iv[12] | tag[16] | AES-256-GCM(json)), '+'→'@', '/'→'$'. */
export function encodeMeshCookie(obj, keyHex) {
  const key = Buffer.from(keyHex, 'hex');
  const o = { ...obj, time: Math.floor(Date.now() / 1000) };
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key.subarray(0, 32), iv);
  const crypted = Buffer.concat([cipher.update(JSON.stringify(o), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), crypted]).toString('base64').replace(/\+/g, '@').replace(/\//g, '$');
}

/** Inverse of encodeMeshCookie (tests use it to prove the format round-trips). */
export function decodeMeshCookie(cookie, keyHex) {
  const buf = Buffer.from(cookie.replace(/@/g, '+').replace(/\$/g, '/'), 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex').subarray(0, 32), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8'));
}

/**
 * Path (on Pulse's own origin) that opens one computer's Desktop tab, signed
 * in as the view-only or the control user. hide=5: MeshCentral's own header
 * and footer are hidden; Pulse shows the computer name around the frame.
 */
export function meshEmbedPath(hostname, mode) {
  const e = env();
  const user = mode === 'control' ? e.controlUser : e.viewUser;
  const login = encodeMeshCookie({ u: `user/${e.domain}/${user.toLowerCase()}`, a: 3, once: crypto.randomBytes(12).toString('hex') }, e.key);
  const q = new URLSearchParams({ login, gotodevicename: hostname, viewmode: '11', hide: '5' });
  return `/${e.domain}/?${q}`;
}

/** Express middleware passing /<domain>/* (and its websockets) to MeshCentral; a no-op when not configured. */
export function meshProxy() {
  if (!meshEmbedEnabled()) return (_req, _res, next) => next();
  const e = env();
  return createProxyMiddleware({
    target: e.url,
    pathFilter: (path) => path === `/${e.domain}` || path.startsWith(`/${e.domain}/`),
    changeOrigin: false,
    secure: false,   // MeshCentral's own self-signed certificate on the loopback hop
    ws: true,
    // NOT xfwd: its X-Forwarded-Proto "http" makes MeshCentral redirect to its
    // own https address, i.e. out of Pulse. Only the client address is passed
    // (MeshCentral trusts X-Forwarded-For from 127.0.0.1, settings.trustedProxy).
    xfwd: false,
    on: {
      proxyReq: (proxyReq, req) => proxyReq.setHeader('X-Forwarded-For', req.socket?.remoteAddress || ''),
      proxyReqWs: (proxyReq, req) => proxyReq.setHeader('X-Forwarded-For', req.socket?.remoteAddress || ''),
    },
  });
}
