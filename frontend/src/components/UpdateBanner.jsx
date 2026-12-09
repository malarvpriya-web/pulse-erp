// frontend/src/components/UpdateBanner.jsx
/**
 * "A new version of Pulse is ready — Update now" (owner, 9 Dec 26).
 *
 * Every production build is stamped with a build id (vite.config.js
 * pulseBuildStamp): baked into the bundle as __PULSE_BUILD__ and published
 * next to it as /version.json. While Pulse is open — in a browser or in the
 * desktop app, which loads the same site — this checks /version.json every
 * few minutes and whenever the window comes back into focus. When the server
 * has a different build, a bar appears at the top of every page; Update now
 * reloads onto the new version. "Later" hides it for 30 minutes.
 *
 * Dev builds have no stamp (__PULSE_BUILD__ === 'dev') and never check.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';

/* global __PULSE_BUILD__ */
const CURRENT = typeof __PULSE_BUILD__ !== 'undefined' ? __PULSE_BUILD__ : 'dev';
const CHECK_EVERY_MS = 5 * 60 * 1000;
const SNOOZE_MS = 30 * 60 * 1000;

async function fetchServerBuild(url = '/version.json') {
  const res = await fetch(`${url}?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) return null;
  const j = await res.json().catch(() => null);
  return typeof j?.build === 'string' && j.build ? j.build : null;
}

export default function UpdateBanner({ currentBuild = CURRENT, checkEveryMs = CHECK_EVERY_MS, versionUrl = '/version.json' }) {
  const [available, setAvailable] = useState(false);
  const [updating, setUpdating] = useState(false);
  const snoozedUntil = useRef(0);
  const enabled = currentBuild && currentBuild !== 'dev';

  const check = useCallback(async () => {
    if (!enabled || Date.now() < snoozedUntil.current) return;
    try {
      const server = await fetchServerBuild(versionUrl);
      if (server && server !== currentBuild) setAvailable(true);
    } catch { /* offline or server busy: try again at the next check */ }
  }, [enabled, currentBuild, versionUrl]);

  useEffect(() => {
    if (!enabled) return undefined;
    check();
    const t = setInterval(check, checkEveryMs);
    const onVisible = () => { if (document.visibilityState === 'visible') check(); };
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(t);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled, check, checkEveryMs]);

  const update = async () => {
    setUpdating(true);
    // Drop anything an older Pulse may have cached, then load the new version.
    try {
      if (window.caches?.keys) for (const k of await window.caches.keys()) await window.caches.delete(k);
    } catch { /* nothing cached */ }
    window.location.reload();
  };

  if (!available) return null;
  return (
    <div role="status" aria-live="polite"
      style={{ position: 'fixed', top: 12, left: '50%', transform: 'translateX(-50%)', zIndex: 20000, maxWidth: 'calc(100vw - 32px)',
        display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '10px 14px', borderRadius: 12,
        background: 'var(--color-primary, #6B3FDB)', color: '#fff', boxShadow: '0 8px 24px rgba(0,0,0,.18)', fontSize: 14 }}>
      <RefreshCw size={16} aria-hidden="true" />
      <span style={{ fontWeight: 600 }}>A new version of Pulse is ready.</span>
      <button onClick={update} disabled={updating}
        style={{ background: '#fff', color: 'var(--color-primary, #6B3FDB)', border: 'none', borderRadius: 8, padding: '6px 14px', fontWeight: 700, cursor: 'pointer' }}>
        {updating ? 'Updating…' : 'Update now'}
      </button>
      <button onClick={() => { snoozedUntil.current = Date.now() + SNOOZE_MS; setAvailable(false); }} aria-label="Later"
        style={{ background: 'transparent', color: '#fff', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4, padding: 4 }}>
        <X size={16} aria-hidden="true" /> Later
      </button>
    </div>
  );
}
