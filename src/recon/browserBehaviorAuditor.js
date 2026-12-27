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
  // 2026-12-27 (roadmap C34/C33, E51/E52/E54): downloads, clipboard, WebAssembly, WebTransport, event streams
  for (const d of observed.downloads || []) {
    const name = String(d.filename || '');
    const deceptive = /\.(pdf|docx?|xlsx?|jpe?g|png|txt|zip)\.(exe|scr|bat|cmd|com|js|jse|vbs|ps1|msi|apk|dmg|pkg|hta|lnk)$/i.test(name) || /\u202e/.test(name);
    const executable = /\.(exe|scr|bat|cmd|com|js|jse|vbs|ps1|msi|apk|dmg|pkg|hta|lnk|jar)$/i.test(name);
    out.push(finding(deceptive ? 'deceptive_download' : 'auto_download', deceptive ? `The page started a download disguised as a document: "${name}"` : `The page started a download by itself: "${name}"`, deceptive ? 'HIGH' : executable ? 'MEDIUM' : 'LOW', { filename: name, url: d.url || '' }, deceptive ? 'CWE-451' : 'CWE-494'));
  }
  if (observed.clipboardWrites > 0) out.push(finding('clipboard_write_unprompted', `The page wrote to the clipboard ${observed.clipboardWrites} time(s) without anyone clicking (pastejacking)`, 'MEDIUM', { writes: observed.clipboardWrites, sample: String(observed.clipboardSample || '').slice(0, 80) }, 'CWE-451'));
  if ((observed.wasm || []).length) out.push(finding('wasm_in_use', `The page runs WebAssembly (${observed.wasm.length} module(s)): its code is not readable like scripts and is outside script-content inspection`, 'INFO', { modules: observed.wasm.slice(0, 10) }));
  if ((observed.webtransport || []).length) out.push(finding('webtransport_in_use', `The page opens WebTransport sessions (${observed.webtransport.length}): check they require the session`, 'INFO', { urls: observed.webtransport.slice(0, 10) }));
  if ((observed.eventSources || []).length) out.push(finding('sse_streams', `The page listens to ${observed.eventSources.length} event stream(s); check each answers only to a signed-in visitor (gb_audit_sse)`, 'INFO', { urls: observed.eventSources.slice(0, 10) }));
  return out;
}

/* Counts RTCPeerConnection construction, clipboard writes, WebAssembly, WebTransport and EventSource, before the
   page's own scripts run. Each hook calls through to the original: the page behaves exactly as without it. */
const WEBRTC_PROBE = `(() => { try { if (window.__gbProbe) return; window.__gbProbe = { rtc: 0, clip: 0, clipSample: '', wasm: [], wt: [], es: [] }; const P = window.__gbProbe;
  const R = window.RTCPeerConnection; if (R) { window.RTCPeerConnection = function (...a) { P.rtc++; return new R(...a); }; window.RTCPeerConnection.prototype = R.prototype; }
  if (navigator.clipboard && navigator.clipboard.writeText) { const w = navigator.clipboard.writeText.bind(navigator.clipboard); navigator.clipboard.writeText = (t) => { if (!(navigator.userActivation && navigator.userActivation.isActive)) { P.clip++; P.clipSample = String(t).slice(0, 80); } return w(t); }; }
  const ex = document.execCommand && document.execCommand.bind(document); if (ex) document.execCommand = (c, ...r) => { if (String(c).toLowerCase() === 'copy' && !(navigator.userActivation && navigator.userActivation.isActive)) P.clip++; return ex(c, ...r); };
  if (window.WebAssembly) { for (const k of ['instantiateStreaming', 'compileStreaming']) { const f = WebAssembly[k]; if (f) WebAssembly[k] = function (src, ...r) { try { P.wasm.push(String((src && src.url) || 'stream')); } catch (e) {} return f.call(this, src, ...r); }; }
    for (const k of ['instantiate', 'compile']) { const f = WebAssembly[k]; if (f) WebAssembly[k] = function (...a) { P.wasm.push('inline'); return f.apply(this, a); }; } }
  const WT = window.WebTransport; if (WT) { window.WebTransport = function (u, o) { P.wt.push(String(u)); return new WT(u, o); }; window.WebTransport.prototype = WT.prototype; }
  const ES = window.EventSource; if (ES) { window.EventSource = function (u, o) { try { P.es.push(new URL(u, location.href).href); } catch (e) {} return new ES(u, o); }; window.EventSource.prototype = ES.prototype; }
} catch (e) {} })();`;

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
  const downloads = [];
  const onDownload = (d) => { try { downloads.push({ filename: d.suggestedFilename(), url: d.url() }); d.cancel().catch(() => {}); } catch (e) { /* gone */ } };
  page.on('download', onDownload);
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(settleMs);
    const extra = await page.evaluate(async () => {
      let sws = [];
      try { sws = ((await (navigator.serviceWorker && navigator.serviceWorker.getRegistrations())) || []).map((r) => ({ scope: r.scope, scriptURL: (r.active || r.installing || r.waiting || {}).scriptURL || '' })); } catch (e) { sws = []; }
      const P = window.__gbProbe || {};
      return { serviceWorkers: sws, webrtc: Number(P.rtc || 0), clipboardWrites: Number(P.clip || 0), clipboardSample: P.clipSample || '', wasm: P.wasm || [], webtransport: P.wt || [], eventSources: P.es || [] };
    }).catch(() => ({ serviceWorkers: [], webrtc: 0 }));
    const observed = { pageUrl: page.url(), requests, downloads, ...extra };
    return { target: url, requests: requests.length, findings: evaluate(observed), observed: { ...observed, requests: requests.slice(0, 50) } };
  } finally {
    await page.unroute('**/*', onRoute).catch(() => {});
    page.off('download', onDownload);
  }
}

module.exports = { evaluate, auditBrowserBehavior, PRIVATE_HOST };
