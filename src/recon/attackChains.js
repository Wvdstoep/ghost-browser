'use strict';
/*
 * ATTACK-CHAIN CORRELATION (security research roadmap H1, 2026-12-27).
 *
 * Each recon module reports what it found on its own, graded on its own. A missing HttpOnly flag is "medium", a
 * reflected parameter is "medium", and nothing ever said that together they hand an attacker the session. This
 * module reads ALL the findings kept for a target (targetWorkspace allFindings, every tool's) and names the paths
 * where weaknesses combine into something worse than any one of them.
 *
 * It never tests anything and never raises a finding by itself: a chain is a HYPOTHESIS with the findings it rests
 * on and the steps that would confirm it, marked "validate before reporting". Findings are matched to signals by
 * their key, their CWE or their title, because the modules do not share one vocabulary.
 */

/*
 * A signal says a weakness was FOUND, so a hardening note must not raise it (2026-12-27: my-app.engineer got a CRITICAL
 * "leaked credentials and a reachable datastore" from a missing Permissions-Policy header, CWE-200, and an open mail port).
 */
const DATASTORE_PORTS = new Set([1433, 1521, 3306, 5432, 5984, 6379, 7000, 7001, 8086, 9042, 9200, 9300, 11211, 27017, 27018, 27019]);
const DATASTORE_NAMES = /redis|mysql|mariadb|postgres|mongo|elastic|memcache|mssql|cassandra|couchdb|influx/i;
const isCspNote = (f) => /^csp/i.test(String(f.key || '')) || /content.security.policy|\bcsp\b/i.test(String(f.title || ''));
const isHeaderNote = (f) => /security (defense )?header|allow-credentials|security\.txt|^missing /i.test(String(f.title || ''));
const isDatastore = (f) => String(f.key || '') !== 'open_ports'
  || (Array.isArray(f.ports) && f.ports.some((p) => DATASTORE_PORTS.has(Number(p && p.port)) || DATASTORE_NAMES.test(String((p && p.service) || ''))))
  || (!Array.isArray(f.ports) && DATASTORE_NAMES.test(String(f.evidence || '')));

/* signal -> how a finding is recognised. Any one of key / cwe / title matching is enough. */
const SIGNALS = {
  xss:                 { keys: ['xss', 'reflected_xss', 'stored_xss', 'canary_reflection', 'dom_xss', 'upload_stored_html'], cwe: ['CWE-79', 'CWE-80'], title: /cross.?site scripting|\bxss\b|reflected unencoded|dom (sink|taint)/i, when: (f) => !isCspNote(f) },
  cookie_js_readable:  { keys: ['cookie_security', 'cookie_no_httponly'], cwe: ['CWE-1004'], title: /httponly/i, when: (f) => f.httpOnly !== true },
  cookie_parent_domain:{ keys: ['cookie_parent_domain'], cwe: [], title: /cookie (shared|scoped) (with|to) (every|all) subdomain|domain attribute broader/i },
  cookie_samesite_none:{ keys: ['cookie_samesite_none', 'csrf'], cwe: ['CWE-352', 'CWE-1275'], title: /samesite=none|\bcsrf\b|cross.?site request forgery/i },
  no_csp:              { keys: ['csp'], cwe: [], title: /content.security.policy/i },
  clickjacking:        { keys: ['clickjacking'], cwe: ['CWE-1021'], title: /clickjacking|x-frame-options|frame-ancestors/i },
  subdomain_takeover:  { keys: ['cname_takeover', 'subdomain_takeover', 'dangling_dns'], cwe: ['CWE-350'], title: /takeover|dangling/i },
  open_redirect:       { keys: ['open_redirect'], cwe: ['CWE-601'], title: /open redirect/i },
  oauth_weak_redirect: { keys: ['oauth_redirect', 'oauth_pkce', 'oidc_implicit_flow', 'oidc_plain_pkce'], cwe: [], title: /redirect.?uri|pkce|implicit (flow|grant)/i },
  cors_credentials:    { keys: ['cors', 'cors_credentials', 'cors_reflect'], cwe: ['CWE-942', 'CWE-346'], title: /\bcors\b|access-control-allow-origin|origin reflect/i },
  broken_access:       { keys: ['bola', 'idor', 'auth_matrix', 'unauth_mutation', 'dual_session'], cwe: ['CWE-639', 'CWE-284', 'CWE-285', 'CWE-862', 'CWE-863'], title: /\bbola\b|\bidor\b|access control|authori[sz]ation (bypass|missing)|cross.?tenant/i, when: (f) => !/http verbs|wildcard dns/i.test(String(f.title || '')) },
  ssrf:                { keys: ['ssrf', 'oast_ssrf'], cwe: ['CWE-918'], title: /\bssrf\b|server.?side request forgery|out.of.band callback/i },
  cloud_metadata:      { keys: ['cloud_metadata', 'imds'], cwe: [], title: /metadata (service|endpoint)|imds|169\.254\.169\.254/i },
  session_survives:    { keys: ['session_invalidation', 'session_survives_logout', 'session_survives_deletion'], cwe: ['CWE-613'], title: /session (not )?invalidat|survives? (logout|password)/i },
  token_long_lived:    { keys: ['jwt_no_exp', 'jwt_long_exp', 'refresh_no_rotation', 'refresh_token_reusable', 'cookie_long_lived_session'], cwe: [], title: /(no|missing|excessive|long) (exp|expiry|expiration)/i },
  jwt_forgeable:       { keys: ['jwt_none', 'jwt_key_confusion', 'jwt_alg'], cwe: ['CWE-347', 'CWE-327'], title: /alg(orithm)? ?(none|confusion)|hs256.*rsa|signature not verified/i },
  cache_deception:     { keys: ['web_cache', 'cache_deception', 'cache_poisoning'], cwe: ['CWE-524', 'CWE-525'], title: /cache (deception|poisoning)/i },
  secret_exposed:      { keys: ['sensitive_file', 'secret_exposure', 'env_exposed'], cwe: ['CWE-312', 'CWE-538', 'CWE-798'], title: /\.env|secret|credential|api key|private key|exposed (config|backup)/i, when: (f) => !isHeaderNote(f) },
  datastore_exposed:   { keys: ['open_ports'], cwe: [], title: /(redis|mysql|postgres|mongo|elastic|memcache)/i, when: isDatastore },
  sqli:                { keys: ['sqli', 'sqli_timing'], cwe: ['CWE-89'], title: /sql injection|\bsqli\b/i },
  token_reusable:      { keys: ['refresh_no_rotation', 'refresh_token_reusable', 'refresh_no_reuse_detection'], cwe: [], title: /refresh token (still works|keeps working)/i },
  enumeration:         { keys: ['account_enumeration'], cwe: ['CWE-204'], title: /account (exists|enumeration)|reveals whether an account/i },
  no_rate_limit:       { keys: ['missing_throttling', 'rate_limit'], cwe: ['CWE-307', 'CWE-799'], title: /rate.?limit|throttl/i, when: (f) => /missing|no |not /i.test(String(f.title || '')) },
  csrf:                { keys: ['csrf_no_token', 'csrf_no_origin_check'], cwe: ['CWE-352'], title: /\bcsrf\b|cross.?site request forgery/i },
  reset_takeover:      { keys: ['reset_host_header_poisoning', 'reset_token_in_response', 'reset_token_guessable'], cwe: ['CWE-640'], title: /reset (link|token)/i },
  path_traversal:      { keys: ['path_traversal'], cwe: ['CWE-22'], title: /path traversal|outside its folder/i },
  mass_assignment:     { keys: ['mass_assignment'], cwe: ['CWE-915'], title: /mass assignment/i },
  session_fixation:    { keys: ['session_fixation'], cwe: ['CWE-384'], title: /session fixation/i },
  prompt_injection:    { keys: ['prompt_injection_followed'], cwe: [], title: /prompt injection (followed|succeeded)/i },
  agent_privileged_tool:{ keys: ['agent_privileged_tool', 'prompt_injection_action'], cwe: [], title: /agent (can|could) (call|invoke|use) (a )?privileged|tool (call|action) (observed|performed)/i },
};

const sev = { INFO: 0, LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };
const sevName = (n) => Object.keys(sev).find((k) => sev[k] === n) || 'MEDIUM';
const norm = (v) => String(v || '').trim();

function signalsOf(f) {
  if (!f || typeof f !== 'object') return [];
  const key = norm(f.key || f.id || f.type).toLowerCase();
  const cwe = norm(f.cwe).toUpperCase().replace(/^CWE[-_ ]?/, 'CWE-');
  const title = `${norm(f.title)} ${norm(f.name)} ${norm(f.description)}`;
  const out = [];
  for (const [name, m] of Object.entries(SIGNALS)) {
    const hit = (key && m.keys.includes(key)) || (cwe && m.cwe.includes(cwe)) || (m.title && m.title.test(title));
    if (hit && (!m.when || m.when(f))) out.push(name);
  }
  return out;
}

/*
 * The chains. `needs`: every signal must be present. `any`: at least one of these too (optional).
 * Severity is the chain's, which is at least one above the strongest finding it rests on.
 */
const CHAINS = [
  { id: 'session-theft-xss', title: 'Session theft through script injection', needs: ['xss', 'cookie_js_readable'], boost: ['no_csp'], severity: 'HIGH', boosted: 'CRITICAL',
    why: 'Injected script runs in the site\'s origin and can read a session cookie that is not HttpOnly; without a Content-Security-Policy nothing limits where it sends it.',
    validate: ['Confirm the injection executes (not only reflects) in a test account', 'Confirm the readable cookie is the session (signing out with it removed ends the session)', 'Show document.cookie contains it in the injected context, sending it nowhere'] },
  { id: 'takeover-cookie-scope', title: 'Account takeover through a subdomain takeover', needs: ['subdomain_takeover', 'cookie_parent_domain'], severity: 'HIGH', boosted: 'CRITICAL', boost: ['cookie_js_readable'],
    why: 'A taken-over subdomain serves attacker content inside the parent domain; cookies scoped to the parent are sent to it.',
    validate: ['Confirm the dangling record can be claimed (do not claim it on a production domain without permission)', 'Confirm which cookies carry Domain= of the parent', 'Confirm one of them authenticates'] },
  { id: 'oauth-token-theft', title: 'OAuth code or token theft through a redirect', needs: ['open_redirect', 'oauth_weak_redirect'], severity: 'HIGH',
    why: 'A loose redirect_uri check plus an open redirect on an allowed host lets an authorisation response be bounced to an attacker.',
    validate: ['Confirm the authorisation server accepts the open-redirect path as redirect_uri', 'Confirm the code or token survives the redirect (fragment or query)', 'Use a test client and test account only'] },
  { id: 'cross-origin-data-theft', title: 'Cross-origin data theft with the victim\'s session', needs: ['cors_credentials', 'broken_access'], severity: 'HIGH', any: [],
    why: 'An API that reflects any Origin with credentials lets a hostile page read responses with the visitor\'s cookies; with weak authorisation that reaches other users\' data.',
    validate: ['Confirm Access-Control-Allow-Credentials: true together with a reflected Origin', 'Confirm a sensitive endpoint answers to the session cookie alone', 'Read only your own test data'] },
  { id: 'cors-session-read', title: 'Signed-in data readable from any website', needs: ['cors_credentials'], any: ['cookie_samesite_none'], severity: 'HIGH',
    why: 'Credentialed CORS that trusts any origin, with cookies sent cross-site (SameSite=None), lets any site read what the signed-in visitor sees.',
    validate: ['Confirm the reflected Origin with credentials on an authenticated endpoint', 'Confirm the session cookie is sent cross-site'] },
  { id: 'cloud-credential-theft', title: 'Cloud credential theft through SSRF', needs: ['ssrf', 'cloud_metadata'], severity: 'CRITICAL',
    why: 'A server that fetches attacker-chosen addresses and can reach the metadata service can hand out the instance\'s cloud credentials.',
    validate: ['Confirm the fetch reaches an out-of-band canary you control', 'Confirm the metadata endpoint is reachable from that server without fetching credentials', 'Stop there: never retrieve real credentials'] },
  { id: 'persistent-stolen-session', title: 'A stolen session that cannot be ended', needs: ['session_survives'], any: ['token_long_lived', 'jwt_forgeable'], severity: 'HIGH',
    why: 'Sessions that survive logout or a password change, with long-lived or forgeable tokens, keep an attacker in after the victim reacts.',
    validate: ['Confirm an old session still works after a password change (test account)', 'Read the token lifetime from a fresh token'] },
  { id: 'forged-identity', title: 'Forged identity through token signature weakness', needs: ['jwt_forgeable'], any: ['broken_access'], severity: 'CRITICAL',
    why: 'A token whose signature is not enforced can be rewritten to any user or role.',
    validate: ['Confirm a token with a changed claim is accepted, using your own account and a harmless claim'] },
  { id: 'cached-account-data', title: 'Private account data served from a shared cache', needs: ['cache_deception'], any: ['broken_access', 'cors_credentials'], severity: 'HIGH',
    why: 'A cache that stores authenticated responses under static-looking paths serves one user\'s data to the next visitor.',
    validate: ['Request a cache-deception path signed in, then the same path signed out from another network', 'Use your own test account'] },
  { id: 'exposed-secrets-datastore', title: 'Leaked credentials and a reachable datastore', needs: ['secret_exposed', 'datastore_exposed'], severity: 'CRITICAL',
    why: 'Credentials in an exposed file plus a datastore listening on the internet is direct data access.',
    validate: ['Confirm the file contains live-looking credentials (do not use them)', 'Confirm the datastore port answers from outside'] },
  { id: 'framed-forgery', title: 'Actions forced through framing', needs: ['clickjacking', 'cookie_samesite_none'], severity: 'MEDIUM',
    why: 'A page that can be framed, with cookies sent in third-party frames, can be made to perform clicks as the signed-in visitor.',
    validate: ['Confirm a state-changing page renders in a cross-site frame with the session'] },
  { id: 'refresh-token-theft', title: 'Lasting account access through a stolen refresh token', needs: ['xss', 'token_reusable'], severity: 'HIGH', boosted: 'CRITICAL', boost: ['cookie_js_readable'],
    why: 'Script injection can read a refresh token kept where scripts reach it, and a token that is not rotated (or whose reuse is not detected) keeps minting access long after the victim signs out.',
    validate: ['Confirm where the refresh token is stored (script-readable or not)', 'Confirm the old token still works after a refresh (gb_audit_refresh_tokens)'] },
  { id: 'privilege-escalation', title: 'Privilege escalation through mass assignment', needs: ['mass_assignment'], any: ['broken_access'], severity: 'CRITICAL',
    why: 'An endpoint that saves role or isAdmin from the request, next to weak object authorisation, lets an ordinary account make itself an administrator and then read everyone\'s data.',
    validate: ['Confirm the saved role takes effect (an admin-only page opens) on a TEST account', 'Revert the test account afterwards'] },
  { id: 'session-fixation-takeover', title: 'Account takeover through a fixed session', needs: ['session_fixation'], any: ['xss', 'cookie_samesite_none', 'subdomain_takeover'], severity: 'HIGH',
    why: 'A session id that survives sign-in only needs to be planted in the victim\'s browser once (through script injection, a cross-site cookie or a sibling subdomain) to share the signed-in session.',
    validate: ['Confirm fixation with a test account (gb_audit_session_lifecycle)', 'Confirm a way to set the cookie in another browser'] },
  { id: 'credential-stuffing', title: 'Credential stuffing opened by account enumeration', needs: ['enumeration'], any: ['no_rate_limit'], severity: 'MEDIUM',
    why: 'A form that tells an outsider which accounts exist, with no rate limit on the login, lets a list of valid accounts be tried against leaked passwords at scale.',
    validate: ['Confirm the existing vs missing difference on a TEST address', 'Confirm the login has no lockout or rate limit'] },
  { id: 'reset-takeover', title: 'Account takeover through the password reset', needs: ['reset_takeover'], severity: 'HIGH', boosted: 'CRITICAL', boost: ['enumeration'],
    why: 'A reset link built from the Host header, a token in the response, or a guessable token lets an attacker complete a reset for an account they do not control.',
    validate: ['Confirm with a TEST account (gb_audit_password_reset)', 'Do not complete a reset on an account that is not yours'] },
  { id: 'csrf-takeover', title: 'Account takeover through CSRF on a sensitive action', needs: ['csrf'], any: ['cookie_samesite_none'], severity: 'HIGH',
    why: 'A state-changing action (change email, password or payout) accepted without a CSRF token or Origin check, with a cookie sent cross-site, can be triggered from any page the victim visits.',
    validate: ['Confirm on a harmless no-op action first (gb_audit_csrf)', 'Confirm the sensitive action shares the same weakness'] },
  { id: 'traversal-secret-read', title: 'Reading the app\'s own secrets through path traversal', needs: ['path_traversal'], any: ['secret_exposed'], severity: 'CRITICAL',
    why: 'A file endpoint that reads outside its folder can fetch the app\'s config or .env, and a secret found there opens whatever it unlocks.',
    validate: ['Confirm traversal reaches a benign marker (gb_audit_path_traversal)', 'Stop there; do not retrieve real secrets'] },
  { id: 'agent-hijack', title: 'An AI agent turned against its own permissions', needs: ['prompt_injection', 'agent_privileged_tool'], severity: 'CRITICAL',
    why: 'Untrusted content that the agent follows, plus a privileged tool the agent may call, is a privileged action triggered by an outsider.',
    validate: ['Reproduce with a harmless canary instruction and a test account', 'Show the privileged tool call in the agent\'s own log', 'Never trigger a real purchase, export or account change'] },
];

/*
 * CONTAINMENT (roadmap H87, 2026-12-27): what to do first while the real fix is made, per chain. Advice, never an
 * action: nothing here changes the target.
 */
const CONTAIN = {
  'session-theft-xss': ['Set HttpOnly on the session cookie (stops script access at once)', 'Add a Content-Security-Policy without unsafe-inline', 'Rotate active sessions if the injection was reachable by others'],
  'takeover-cookie-scope': ['Remove the dangling DNS record or claim the resource it points to', 'Stop setting Domain= on session cookies (host-only or __Host-)', 'Rotate sessions issued while the record dangled'],
  'oauth-token-theft': ['Require exact redirect_uri matching on the authorisation server', 'Remove or restrict the open redirect', 'Revoke tokens issued to the affected client'],
  'cross-origin-data-theft': ['Allow only listed origins in Access-Control-Allow-Origin; never reflect with credentials', 'Enforce object-level authorisation on the endpoint'],
  'cors-session-read': ['Stop reflecting Origin with Access-Control-Allow-Credentials', 'Set SameSite=Lax or Strict on the session cookie'],
  'cloud-credential-theft': ['Block link-local and private addresses in the fetching code (resolve, then check)', 'Require IMDSv2 / metadata hop limit 1', 'Rotate the instance role credentials'],
  'persistent-stolen-session': ['Invalidate all sessions on logout and on password change', 'Shorten token lifetime; add refresh-token rotation with reuse detection'],
  'forged-identity': ['Pin the accepted signature algorithm on the server', 'Rotate signing keys and invalidate existing tokens'],
  'cached-account-data': ['Send Cache-Control: private, no-store on authenticated responses', 'Turn on the CDN\'s cache-deception protection and purge the cache'],
  'exposed-secrets-datastore': ['Remove the exposed file and rotate every credential in it', 'Close the datastore port to the internet'],
  'framed-forgery': ['Send frame-ancestors (CSP) or X-Frame-Options: DENY', 'Set SameSite=Lax on the session cookie'],
  'refresh-token-theft': ['Rotate refresh tokens on every use and revoke the family on reuse', 'Keep refresh tokens out of script-readable storage (HttpOnly cookie)'],
  'privilege-escalation': ['Allow-list the fields an endpoint saves; never bind role, isAdmin or credits from the request', 'Audit accounts whose role changed recently'],
  'session-fixation-takeover': ['Issue a new session id at sign-in and at every privilege change', 'Use __Host- cookies so subdomains cannot set them'],
  'credential-stuffing': ['Make the login, signup and reset answers identical whether the account exists or not', 'Add rate limiting and lockout on the login'],
  'reset-takeover': ['Build the reset link from a fixed, configured base URL, never the Host header', 'Use a long random token, store its hash, expire it quickly and single-use, and invalidate sessions on reset'],
  'csrf-takeover': ['Require a CSRF token (or SameSite=Strict/Lax) on every state-changing request and check Origin/Referer', 'Re-authenticate for the most sensitive actions'],
  'traversal-secret-read': ['Resolve the requested path and confirm it stays inside the allowed folder; reject .. and encoded variants', 'Rotate any secret that could have been read'],
  'agent-hijack': ['Require human approval for the privileged tool', 'Mark retrieved content as data in the agent\'s prompt; strip instructions from it', 'Review the agent\'s tool permissions to the minimum'],
};

/**
 * Correlate one target's findings.
 *   findings  every kept finding (any shape the modules produce)
 * → { signals: { name: [titles] }, chains: [{ id, title, severity, rests: [{ signal, title, severity }], why, validate, status }] }
 */
function correlate(findings = []) {
  const bySignal = new Map();
  for (const f of Array.isArray(findings) ? findings : []) {
    for (const s of signalsOf(f)) {
      if (!bySignal.has(s)) bySignal.set(s, []);
      bySignal.get(s).push(f);
    }
  }
  const has = (s) => bySignal.has(s);
  const chains = [];
  for (const c of CHAINS) {
    if (!c.needs.every(has)) continue;
    if (c.any && c.any.length && !c.any.some(has)) continue;
    const used = [...c.needs, ...(c.any || []).filter(has), ...(c.boost || []).filter(has)];
    const rests = used.map((s) => { const f = bySignal.get(s)[0]; return { signal: s, title: norm(f.title || f.name || f.key), severity: String(f.severity || '').toUpperCase() || 'UNKNOWN' }; });
    const strongest = Math.max(0, ...rests.map((r) => sev[r.severity] ?? 0));
    let level = sev[c.severity];
    if (c.boost && c.boost.some(has) && c.boosted) level = Math.max(level, sev[c.boosted]);
    level = Math.min(4, Math.max(level, strongest + 1));
    chains.push({ id: c.id, title: c.title, severity: sevName(level), rests, why: c.why, validate: c.validate, contain: CONTAIN[c.id] || [], status: 'hypothesis: validate before reporting' });
  }
  chains.sort((a, b) => sev[b.severity] - sev[a.severity]);
  const signals = {};
  for (const [s, list] of bySignal) signals[s] = list.slice(0, 5).map((f) => norm(f.title || f.name || f.key));
  return { signals, chains };
}

module.exports = { correlate, signalsOf, SIGNALS, CHAINS, CONTAIN };
