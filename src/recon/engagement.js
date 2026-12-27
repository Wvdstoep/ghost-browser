'use strict';
/*
 * CLIENT ENGAGEMENTS (the audit-as-a-service layer; 2026-12-27).
 *
 * A paid audit is not a scan: it is a named client, a signed permission to test named domains in a window, and a
 * report. This holds that record on the profiles volume (engagements.json), owner-only, and nothing in it is a
 * credential: the rules of engagement, the authorised domains (which also enter the recon scope so nothing off-scope
 * is ever touched), the test window and a contact. Test-account LOGINS are deliberately NOT stored here — they are
 * passed to each audit call and never written to disk (see the auditors). An engagement is the thing a report and a
 * retest are built against.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const scope = require('./scope');

const file = () => path.join(process.env.PROFILE_DIR || '/profiles', 'engagements.json');
function load() { try { const d = JSON.parse(fs.readFileSync(file(), 'utf8')); return Array.isArray(d.engagements) ? d.engagements : []; } catch { return []; } }
function save(list) { fs.mkdirSync(path.dirname(file()), { recursive: true }); const t = file() + '.tmp'; fs.writeFileSync(t, JSON.stringify({ engagements: list }, null, 2), { mode: 0o600 }); fs.renameSync(t, file()); }

const TEST_TYPES = ['read-only-recon', 'authenticated', 'state-changing', 'destructive-never'];

/** Open an engagement. domains enter the recon scope so every audit is held to them. No credentials are stored. */
function open({ client, domains = [], authorisedBy = '', window = '', contact = '', allowedTests = ['read-only-recon', 'authenticated'], notes = '' } = {}, by = 'owner') {
  if (!client) { const e = new Error('a client name is required'); e.status = 400; throw e; }
  const hosts = [].concat(domains).map((d) => scope.hostOf(d)).filter(Boolean);
  if (!hosts.length) { const e = new Error('at least one authorised domain is required'); e.status = 400; throw e; }
  const id = 'eng_' + crypto.randomBytes(5).toString('hex');
  const rec = {
    id, client: String(client).slice(0, 120), domains: hosts,
    authorisedBy: String(authorisedBy).slice(0, 200), window: String(window).slice(0, 120), contact: String(contact).slice(0, 200),
    allowedTests: allowedTests.filter((t) => TEST_TYPES.includes(t)), notes: String(notes).slice(0, 2000),
    openedAt: new Date().toISOString(), openedBy: by, status: 'open',
  };
  const list = load(); list.push(rec); save(list);
  for (const h of hosts) { try { scope.add(h, { note: `engagement ${id} (${rec.client})`, by }); } catch { /* already in scope */ } }
  return rec;
}

function list() { return load().map((e) => ({ ...e })); }
function get(id) { return load().find((e) => e.id === id) || null; }

/** Close an engagement and take its domains back out of the recon scope (unless another open engagement still needs them). */
function close(id) {
  const all = load(); const e = all.find((x) => x.id === id); if (!e) { const err = new Error('no such engagement'); err.status = 404; throw err; }
  e.status = 'closed'; e.closedAt = new Date().toISOString(); save(all);
  const stillNeeded = new Set(all.filter((x) => x.status === 'open').flatMap((x) => x.domains));
  for (const h of e.domains) if (!stillNeeded.has(h)) { try { scope.remove(h); } catch { /* fine */ } }
  return e;
}

/** Which engagement (if any) authorises a host, and whether the allowed-tests cover a kind of test. */
function authorises(host, testType = 'read-only-recon') {
  const h = scope.hostOf(host);
  const e = load().find((x) => x.status === 'open' && x.domains.some((d) => h === d || h.endsWith('.' + d)));
  if (!e) return { ok: false, why: `no open engagement authorises ${h}` };
  if (testType && !e.allowedTests.includes(testType)) return { ok: false, engagement: e.id, why: `engagement ${e.id} does not allow ${testType} tests` };
  return { ok: true, engagement: e.id, client: e.client };
}

module.exports = { open, list, get, close, authorises, TEST_TYPES, file };
