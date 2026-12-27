'use strict';
/*
 * DATA KEPT AFTER DELETION (security research roadmap F, item 63; 2026-12-27).
 *
 * "Delete my account" and "delete this file" are promises (GDPR art. 17 among others). What usually breaks them:
 * the session or API token outlives the account, a file stays reachable at its storage/CDN URL, an export endpoint
 * still assembles the data, the record is only flagged and still served by id, or the same credentials sign in again.
 * This checks all five with a TEST account the owner provides and EXPLICITLY allows to be deleted: it calls the app's
 * own delete endpoint once, then looks. Nothing else is changed. Credentials and tokens are used for these requests
 * only, never stored or reported.
 *
 * evaluate() is pure (tested); auditDataRetention() performs the requests.
 */

/**
 * o: { deleted: {ok,status}, recordAfter: [{url,status,stillHasMarker}], filesAfter: [{url,status}],
 *      exportAfter: {status, stillHasMarker}, reloginAfter: {ok}, sessionAfter: {status} }
 * → { findings, concluded, why? }
 */
function evaluate(o = {}) {
  const findings = [];
  if (!o.deleted || !o.deleted.ok) return { findings, concluded: false, why: `the delete call did not succeed (HTTP ${o.deleted && o.deleted.status}): nothing was concluded` };
  const f = (key, title, severity, detail, cwe = 'CWE-212') => findings.push({ key, title, severity, cwe, category: 'EXPLOITABLE_VULNERABILITY', detail, source: 'dataRetentionAuditor' });
  const live = (s) => s >= 200 && s < 300;
  if (o.sessionAfter && live(o.sessionAfter.status)) f('session_survives_deletion', 'The session or token of a deleted account still works', 'HIGH', { status: o.sessionAfter.status }, 'CWE-613');
  for (const r of o.recordAfter || []) if (live(r.status) && r.stillHasMarker !== false) f('record_served_after_deletion', `A deleted record is still served: ${r.url}`, 'HIGH', { url: r.url, status: r.status });
  for (const x of o.filesAfter || []) if (live(x.status)) f('file_served_after_deletion', `A deleted account's file is still downloadable: ${x.url}`, 'HIGH', { url: x.url, status: x.status });
  if (o.exportAfter && live(o.exportAfter.status) && o.exportAfter.stillHasMarker) f('export_after_deletion', "The data export still returns the deleted account's data", 'HIGH', { status: o.exportAfter.status });
  if (o.reloginAfter && o.reloginAfter.ok) f('relogin_after_deletion', 'The deleted account can sign in again with the same credentials (soft delete only)', 'MEDIUM', {});
  return { findings, concluded: true };
}

async function auditDataRetention({
  deleteUrl, deleteMethod = 'DELETE', deleteBody = null,
  session = '',                 // the TEST account's cookie header or "Bearer …" token
  recordUrls = [], fileUrls = [], exportUrl = '', marker = '',
  loginUrl = '', username = '', password = '', usernameField = 'email', passwordField = 'password',
  confirmDeleteTestAccount = false,
} = {}, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  if (!confirmDeleteTestAccount) return { error: 'this deletes the TEST account or record at deleteUrl: set confirmDeleteTestAccount true only for a test account', findings: [] };
  if (!deleteUrl || !session) return { error: 'deleteUrl and the test account session are required', findings: [] };
  const auth = /^bearer /i.test(session) ? { authorization: session } : { cookie: session };
  const req = async (url, opts = {}) => {
    try { const r = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), ...opts }); const text = await r.text().catch(() => ''); return { status: r.status, text }; }
    catch (e) { return { status: 0, text: '', error: String(e && e.message || e).slice(0, 80) }; }
  };
  const del = await req(deleteUrl, { method: deleteMethod, headers: { ...auth, ...(deleteBody ? { 'content-type': 'application/json' } : {}) }, body: deleteBody ? JSON.stringify(deleteBody) : undefined });
  const deleted = { ok: del.status >= 200 && del.status < 300, status: del.status };
  const o = { deleted };
  if (deleted.ok) {
    // the OLD session, as anyone who kept it would use it
    const probeUrl = recordUrls[0] || exportUrl;
    if (probeUrl) o.sessionAfter = { status: (await req(probeUrl, { headers: auth })).status };
    o.recordAfter = [];
    for (const u of recordUrls.slice(0, 10)) { const r = await req(u, { headers: auth }); o.recordAfter.push({ url: u, status: r.status, stillHasMarker: marker ? r.text.includes(marker) : undefined }); }
    o.filesAfter = [];
    for (const u of fileUrls.slice(0, 10)) { const r = await req(u); o.filesAfter.push({ url: u, status: r.status }); }   // files: without the session (a storage/CDN link)
    if (exportUrl) { const r = await req(exportUrl, { headers: auth }); o.exportAfter = { status: r.status, stillHasMarker: marker ? r.text.includes(marker) : r.status === 200 && r.text.length > 2 }; }
    if (loginUrl && username && password) {
      const r = await req(loginUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ [usernameField]: username, [passwordField]: password }) });
      o.reloginAfter = { ok: r.status >= 200 && r.status < 300 && !/invalid|incorrect|not found|no such|deleted|disabled/i.test(r.text) };
    }
  }
  const verdict = evaluate(o);
  return { target: deleteUrl, deleted, checked: { records: (o.recordAfter || []).length, files: (o.filesAfter || []).length, export: !!exportUrl, relogin: !!(loginUrl && username) }, ...verdict };
}

module.exports = { evaluate, auditDataRetention };
