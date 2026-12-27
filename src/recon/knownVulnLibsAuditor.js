'use strict';
/*
 * KNOWN-VULNERABLE CLIENT-SIDE LIBRARIES (security research roadmap, web application; 2026-12-27).
 *
 * A page that ships an old jQuery, Angular, Lodash or Bootstrap carries that library's known flaws. This reads the
 * library versions a page actually loaded (from script URLs and from the globals the page exposes) and compares them
 * with a small, dated table of "fixed in" versions for well-known advisories. It is purely informational: it reads
 * versions, changes nothing, and names the advisory so the finding can be checked. The table is deliberately short and
 * will date; it says so. evaluate() and detectFromUrls() are pure (tested).
 */

// library -> [{ below: "fixed-in version", id, severity, note }]. Kept short on purpose; extend as advisories land.
const ADVISORIES = {
  jquery: [{ below: '3.5.0', id: 'CVE-2020-11022/23', severity: 'MEDIUM', note: 'jQuery.htmlPrefilter XSS via crafted HTML' }, { below: '1.9.0', id: 'CVE-2012-6708', severity: 'MEDIUM', note: 'selector-as-HTML XSS' }],
  angular: [{ below: '1.8.0', id: 'multiple', severity: 'MEDIUM', note: 'AngularJS 1.x is end-of-life; sandbox-escape and template XSS classes' }],
  lodash: [{ below: '4.17.21', id: 'CVE-2021-23337', severity: 'HIGH', note: 'command injection via template / prototype pollution' }],
  bootstrap: [{ below: '3.4.0', id: 'CVE-2018-14041', severity: 'MEDIUM', note: 'XSS in data-target / tooltip' }],
  moment: [{ below: '2.29.2', id: 'CVE-2022-24785', severity: 'MEDIUM', note: 'path traversal in locale loading' }],
  dompurify: [{ below: '2.4.0', id: 'multiple', severity: 'MEDIUM', note: 'several sanitiser-bypass fixes' }],
};

function cmp(a, b) { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); } return 0; }

/** libs: { name: version } → [finding] */
function evaluate(libs = {}) {
  const out = [];
  for (const [name, version] of Object.entries(libs)) {
    const v = String(version || '').match(/\d+\.\d+(\.\d+)?/); if (!v) continue;
    for (const a of ADVISORIES[name.toLowerCase()] || []) {
      if (cmp(v[0], a.below) < 0) { out.push({ key: 'known_vuln_library', title: `${name} ${v[0]} is below ${a.below} (${a.id}): ${a.note}`, severity: a.severity, cwe: 'CWE-1104', category: 'EXPLOITABLE_VULNERABILITY', detail: { library: name, version: v[0], fixedIn: a.below, advisory: a.id }, source: 'knownVulnLibsAuditor' }); break; }
    }
  }
  return out;
}

/** Pull "lib@version" from script URLs: /jquery-3.4.1.min.js, /lodash@4.17.11/, cdn .../angular/1.7.9/... */
function detectFromUrls(urls = []) {
  const libs = {};
  for (const u of urls) {
    const s = String(u).toLowerCase();
    for (const name of Object.keys(ADVISORIES)) {
      const m = s.match(new RegExp(name + '[@/-](\\d+\\.\\d+(?:\\.\\d+)?)')) || s.match(new RegExp(name + '[^0-9]*?(\\d+\\.\\d+(?:\\.\\d+)?)\\.min'));
      if (m && (!libs[name] || cmp(m[1], libs[name]) < 0)) libs[name] = m[1];
    }
  }
  return libs;
}

/* Read versions the page exposes as globals (jQuery.fn.jquery, angular.version.full, _.VERSION, ...). */
const VERSION_PROBE = `(() => { const v = {};
  try { if (window.jQuery && window.jQuery.fn && window.jQuery.fn.jquery) v.jquery = window.jQuery.fn.jquery; } catch (e) {}
  try { if (window.angular && window.angular.version) v.angular = window.angular.version.full; } catch (e) {}
  try { if (window._ && window._.VERSION) v.lodash = window._.VERSION; } catch (e) {}
  try { if (window.moment && window.moment.version) v.moment = window.moment.version; } catch (e) {}
  try { if (window.DOMPurify && window.DOMPurify.version) v.dompurify = window.DOMPurify.version; } catch (e) {}
  try { if (window.bootstrap && window.bootstrap.Tooltip && window.bootstrap.Tooltip.VERSION) v.bootstrap = window.bootstrap.Tooltip.VERSION; } catch (e) {}
  return v; })();`;

/** Open a page in a Ghost Browser session, read its library versions, and judge them. */
async function auditKnownVulnLibs(page, target, { settleMs = 2500 } = {}) {
  const url = /^https?:\/\//i.test(String(target)) ? String(target) : 'https://' + String(target);
  const urls = [];
  const onResp = (r) => { try { const u = r.url(); if (/\.js(\?|$)/i.test(u)) urls.push(u); } catch (e) { /* ignore */ } };
  page.on('response', onResp);
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(settleMs);
    const globals = await page.evaluate(VERSION_PROBE).catch(() => ({}));
    const libs = { ...detectFromUrls(urls), ...globals };   // a global version wins over the URL guess
    return { target: url, libraries: libs, note: 'Advisory table is short and dated; absence here is not a clean bill.', findings: evaluate(libs) };
  } finally { page.off('response', onResp); }
}

module.exports = { evaluate, detectFromUrls, auditKnownVulnLibs, ADVISORIES };
