'use strict';
/*
 * COOKIE ISOLATION AUDIT (security research roadmap B, item 27; 2026-12-27).
 *
 * perimeter.auditCookies asks three questions of each cookie: HttpOnly, Secure, SameSite. Isolation is about
 * WHERE a cookie goes: a Domain attribute sends it to every subdomain (so one taken-over or user-content subdomain
 * receives the session), SameSite=None sends it in every cross-site request and must be Secure, a session cookie
 * without the __Host- prefix can be overwritten from a sibling subdomain, a session that lives for months outlasts
 * the person's attention. These findings feed attack-chain correlation (cookie_parent_domain, cookie_samesite_none).
 *
 * evaluateSetCookies() is pure (tested); auditCookieIsolation() reads the Set-Cookie headers of one GET.
 */

const SESSIONISH = /sess|sid|auth|token|login|jwt|remember|connect\.sid|_identity|access|refresh/i;
const DAY = 24 * 3600;

function parse(raw) {
  const parts = String(raw).split(';').map((s) => s.trim()).filter(Boolean);
  const [nv, ...attrs] = parts;
  const eq = nv ? nv.indexOf('=') : -1;
  const c = { name: eq > 0 ? nv.slice(0, eq).trim() : String(nv || '').trim(), attrs: {} };
  for (const a of attrs) {
    const i = a.indexOf('=');
    const k = (i > 0 ? a.slice(0, i) : a).trim().toLowerCase();
    c.attrs[k] = i > 0 ? a.slice(i + 1).trim() : true;
  }
  return c;
}

const finding = (key, title, severity, cookie, detail = {}, cwe = '') => ({ key, title, severity, category: severity === 'LOW' || severity === 'INFO' ? 'POSTURE_HARDENING' : 'EXPLOITABLE_VULNERABILITY', cwe, cookie, detail, source: 'cookieIsolationAuditor', ...(key === 'cookie_no_httponly' ? { httpOnly: false } : {}) });

/**
 * Judge the Set-Cookie headers one response sent, for a page on `host`.
 * → [finding]
 */
function evaluateSetCookies(setCookies = [], host = '') {
  const out = [];
  const h = String(host || '').toLowerCase();
  for (const raw of setCookies) {
    const c = parse(raw);
    if (!c.name) continue;
    const a = c.attrs;
    const session = SESSIONISH.test(c.name);
    const domain = typeof a.domain === 'string' ? a.domain.replace(/^\./, '').toLowerCase() : '';
    if (domain && domain !== h) {
      out.push(finding('cookie_parent_domain', `Cookie "${c.name}" is shared with every subdomain of ${domain} (domain attribute broader than the host)`, session ? 'MEDIUM' : 'LOW', c.name, { domain, host: h }));
    }
    const sameSite = typeof a.samesite === 'string' ? a.samesite.toLowerCase() : '';
    if (sameSite === 'none') {
      if (!a.secure) out.push(finding('cookie_samesite_none_insecure', `Cookie "${c.name}" is SameSite=None without Secure (browsers reject it or send it over http)`, 'MEDIUM', c.name, {}, 'CWE-614'));
      else if (session) out.push(finding('cookie_samesite_none', `Session cookie "${c.name}" is sent in cross-site requests (SameSite=None)`, 'MEDIUM', c.name, { partitioned: !!a.partitioned }, 'CWE-1275'));
    }
    if (session) {
      if (!a.httponly) out.push(finding('cookie_no_httponly', `Session cookie "${c.name}" is readable by scripts (no HttpOnly)`, 'MEDIUM', c.name, {}, 'CWE-1004'));
      if (!/^__Host-/.test(c.name) && !domain && a.secure && (a.path === '/' || a.path === undefined)) {
        out.push(finding('cookie_no_host_prefix', `Session cookie "${c.name}" could use the __Host- prefix (it would then be impossible to set from a subdomain)`, 'INFO', c.name));
      }
      const maxAge = Number(a['max-age']);
      const expires = typeof a.expires === 'string' ? Date.parse(a.expires) : NaN;
      const lifetime = Number.isFinite(maxAge) ? maxAge : (Number.isFinite(expires) ? Math.round((expires - Date.now()) / 1000) : 0);
      if (lifetime > 90 * DAY) out.push(finding('cookie_long_lived_session', `Session cookie "${c.name}" lives ${Math.round(lifetime / DAY)} days`, 'LOW', c.name, { days: Math.round(lifetime / DAY) }, 'CWE-613'));
    }
    if (/^__Host-/.test(c.name) && (domain || !a.secure || (a.path && a.path !== '/'))) {
      out.push(finding('cookie_bad_host_prefix', `Cookie "${c.name}" breaks the __Host- prefix rules (browsers will reject it)`, 'LOW', c.name));
    }
  }
  return out;
}

/** One GET of a page; its Set-Cookie headers judged. Redirects are not followed. */
async function auditCookieIsolation(target, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  let url;
  try { url = new URL(/^https?:\/\//i.test(String(target)) ? String(target) : 'https://' + String(target)); }
  catch { return { target, error: 'not a URL or domain', findings: [] }; }
  try {
    const r = await fetchImpl(url.href, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    const list = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : (r.headers.get('set-cookie') ? [r.headers.get('set-cookie')] : []);
    return { target: url.href, status: r.status, cookies: list.map((x) => parse(x).name), findings: evaluateSetCookies(list, url.hostname) };
  } catch (e) { return { target: url.href, error: String(e && e.message || e).slice(0, 120), findings: [] }; }
}

module.exports = { evaluateSetCookies, auditCookieIsolation, parse };
