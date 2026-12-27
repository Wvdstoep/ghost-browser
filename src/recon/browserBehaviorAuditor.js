'use strict';
/*
 * WHAT A PAGE DOES IN THE BROWSER (security research roadmap C, items 36, 38, 39; 2026-12-27).
 *
 * Some risks are only visible from inside a real browser: a public page that quietly makes requests to the visitor's
 * own network (192.168.x.x, localhost services: router admin pages, local dev servers, printers), a service worker
 * registered for the whole site that keeps running after the page is gone, a page that opens WebRTC connections
 * (which can reveal the visitor's network addresses). This opens the page in Ghost Browser, watches, and reports.
 *
 * The page's requests are OBSERVED, never sent by us: a request to a private address is aborted before it leaves,
 * so a scan cannot be used to reach the scanning browser's own network. evaluate() is pure (tested).
 */

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.0\.0\.0|\[?::1\]?|\[?f[cd][0-9a-f]{2}:|[a-z0-9-]+\.(local|internal|lan|home\.arpa))/i;

const finding = (key, title, severity, detail = {}, cwe = '') => ({ key, title, severity, category: severity === 'INFO' || severity === 'LOW' ? 'POSTURE_HARDENING' : 'EXPLOITABLE_VULNERABILITY', cwe, detail, source: 'browserBehaviorAuditor' });

/**
 * observed = { pageUrl, requests: [url], serviceWorkers: [{ scope, scriptURL }], webrtc: number }
 * → [finding]
 */
function evaluate(observed = {}) {
  const out = [];
  let pageHost = ''; try { pageHost = new URL(observed.pageUrl).hostname; } catch { pageHost = ''; }
  const pagePrivate = PRIVATE_HOST.test(pageHost);
  const local = [...new Set((observed.requests || []).filter((u) => { try { return PRIVATE_HOST.test(new URL(u).hostname); } catch { return false; } }))];
  if (local.length && !pagePrivate) out.push(finding('local_network_access', `The page tries to reach the visitor's own network (${local.length} address(es))`, 'MEDIUM', { addresses: local.slice(0, 20) }, 'CWE-918'));
  for (const sw of observed.serviceWorkers || []) {
    let scopePath = '/'; try { scopePath = new URL(sw.scope).pathname; } catch { /* keep / */ }
    out.push(finding('service_worker_site_wide', `A service worker controls ${scopePath === '/' ? 'the whole site' : scopePath} and keeps running between visits`, scopePath === '/' ? 'LOW' : 'INFO', { scope: sw.scope, script: sw.scriptURL }));
  }
  if (observed.webrtc > 0) out.push(finding('webrtc_in_use', `The page opened ${observed.webrtc} WebRTC connection(s) without a call being started (can reveal network addresses)`, 'LOW', { connections: observed.webrtc }));
  return out;
}

/* Counts RTCPeerConnection construction before the page's own scripts run. */
const WEBRTC_PROBE = `(() => { try { const R = window.RTCPeerConnection; if (!R || window.__gbRtc) return; window.__gbRtc = 0;
  window.RTCPeerConnection = function (...a) { window.__gbRtc++; return new R(...a); }; window.RTCPeerConnection.prototype = R.prototype; } catch (e) {} })();`;

/**
 * Open `target` in a page of a Ghost Browser session and watch for `settleMs`.
 * page: a Playwright page (the caller provides a session; a fresh throwaway context is best).
 */
async function auditBrowserBehavior(page, target, { settleMs = 6000 } = {}) {
  const url = /^https?:\/\//i.test(String(target)) ? String(target) : 'https://' + String(target);
  const requests = [];
  const context = page.context();
  await context.addInitScript(WEBRTC_PROBE).catch(() => {});
  /* every request is seen here; one to a private address is aborted before it leaves */
  const onRoute = async (route) => {
    const u = route.request().url();
    requests.push(u);
    let host = ''; try { host = new URL(u).hostname; } catch { host = ''; }
    if (PRIVATE_HOST.test(host)) return route.abort('blockedbyclient').catch(() => {});
    return route.continue().catch(() => {});
  };
  await page.route('**/*', onRoute);
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(settleMs);
    const extra = await page.evaluate(async () => {
      let sws = [];
      try { sws = ((await (navigator.serviceWorker && navigator.serviceWorker.getRegistrations())) || []).map((r) => ({ scope: r.scope, scriptURL: (r.active || r.installing || r.waiting || {}).scriptURL || '' })); } catch (e) { sws = []; }
      return { serviceWorkers: sws, webrtc: Number(window.__gbRtc || 0) };
    }).catch(() => ({ serviceWorkers: [], webrtc: 0 }));
    const observed = { pageUrl: page.url(), requests, ...extra };
    return { target: url, requests: requests.length, findings: evaluate(observed), observed: { ...observed, requests: requests.slice(0, 50) } };
  } finally {
    await page.unroute('**/*', onRoute).catch(() => {});
  }
}

module.exports = { evaluate, auditBrowserBehavior, PRIVATE_HOST };
