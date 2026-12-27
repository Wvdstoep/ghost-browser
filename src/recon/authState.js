'use strict';
/*
 * IS THIS SESSION ACTUALLY SIGNED IN? (2026-12-27)
 *
 * An authenticated recon opens a browser session on a profile the owner signed a test account into. But "a profile was
 * named" is not "a login happened": the owner may not have finished signing in, or the login may not have synced, and
 * then the profile holds only a cosmetic cookie (a language or consent preference). Claiming "signed in — reached pages
 * a visitor never sees" for a crawl that actually ran as a visitor is a false statement in a security report, so the
 * run must VERIFY a login before it claims one.
 *
 * A login, on this platform and most others, is a real session cookie: it is httpOnly (script cannot read it) or its
 * name is plainly a session/auth token, and it carries a long signed value — never a language, consent or analytics
 * cookie. This keys on cookies (my-app.engineer mints a signed session cookie); a purely cookieless token login would
 * read as not-verified, which is the safe direction to err.
 */

// Names that are never a login, however they are set.
const COSMETIC = /^(lng|lang|language|locale|i18n|tz|timezone|theme|mode|color|currency|consent|cookie[-_]?consent|gdpr|_ga|_gid|_gat|_gcl|__utm|_fbp|ajs_)/i;
// Names that plainly ARE a session/auth token.
const AUTHY = /(^|[_.\-])(sess|session|sid|ssid|auth|authz|token|jwt|login|identity|ident|remember|rememberme|access|refresh|connect\.sid|csrf_session)/i;

/** true when at least one cookie for the host looks like a genuine login (not a cosmetic/analytics cookie). */
function sessionLooksAuthed(cookies = [], host = '') {
  for (const c of cookies || []) {
    const name = String((c && c.name) || '');
    if (!name || COSMETIC.test(name)) continue;
    const value = String((c && c.value) || '');
    if (AUTHY.test(name) && value.length >= 8) return true;         // a named session/auth cookie with a real value
    if ((c && c.httpOnly) && value.length >= 20) return true;        // an httpOnly cookie with a long (signed) value
  }
  return false;
}

module.exports = { sessionLooksAuthed, COSMETIC, AUTHY };
