'use strict';
/**
 * publicAddress.js — the address the OUTSIDE reaches this browser at, for links handed to something
 * that fetches by itself (a film's mp4Url taken by a workspace's fetch_to_file).
 *
 * WHY IT IS NOT JUST THE REQUEST'S HOST. A connector call arrives two ways, and neither carries the
 * public host: the browser's own /mcp calls its routes on 127.0.0.1, and my-app.engineer's connector
 * calls the in-cluster service (ghost-browser.<ns>.svc.cluster.local). A link built from either is a
 * link nobody outside can open. So the public host is REMEMBERED from the requests that do carry it
 * (the console, the phone app, the connector's own sign-in all come through the ingress) and kept in
 * the settings, so it is still known after a restart.
 *
 * Order: GHOST_PUBLIC_URL, this request's own host when it is public, the remembered one, the address
 * saved with the GPU key, and last this request's host as it is.
 */

function hostOf(req) {
  return String((req.get && (req.get('x-forwarded-host') || req.get('host'))) || '').split(',')[0].trim().toLowerCase();
}

/** A host the outside can reach: a real name, not this machine, the cluster's inside, or a bare address. */
function isPublicHost(host) {
  const h = String(host || '').toLowerCase().replace(/:\d+$/, '');
  if (!h || !h.includes('.')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.startsWith('[')) return false;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return false;
  if (/\.svc(\.|$)/.test(h)) return false;
  return true;
}

function protoOf(req) {
  const p = String((req.get && req.get('x-forwarded-proto')) || req.protocol || 'https').split(',')[0].trim();
  return p === 'http' ? 'http' : 'https';
}

function makePublicAddress({ env = () => process.env.GHOST_PUBLIC_URL, read = () => ({}), write = () => {}, log = { warn() {} } } = {}) {
  let seen = '';
  const clean = (u) => String(u || '').trim().replace(/\/+$/, '');

  /** Remember the public host of a request that came through the front door. Cheap: writes only on a change. */
  function note(req) {
    const h = hostOf(req);
    if (!isPublicHost(h)) return;
    /* a public name always has TLS in front of it here; a forwarded "http" is the hop inside */
    const url = `https://${h}`;
    if (url === seen) return;
    seen = url;
    try { const cfg = read() || {}; if (cfg.publicUrl !== url) write({ publicUrl: url }); }
    catch (e) { log.warn(`[public-address] not saved: ${e.message}`); }
  }

  function of(req) {
    const fixed = clean(env());
    if (fixed) return fixed;
    const h = hostOf(req);
    if (isPublicHost(h)) return `https://${h}`;
    if (seen) return seen;
    let cfg = {};
    try { cfg = read() || {}; } catch { /* no settings: fall through */ }
    if (clean(cfg.publicUrl)) return clean(cfg.publicUrl);
    if (clean(cfg.gpuHub)) return clean(cfg.gpuHub);
    return `${protoOf(req)}://${h}`;
  }

  /** True when `of` could only answer with an address the outside cannot open. */
  const unknown = (req) => { try { return !isPublicHost(new URL(of(req)).host); } catch { return true; } };

  return { note, of, unknown };
}

module.exports = { makePublicAddress, isPublicHost };
