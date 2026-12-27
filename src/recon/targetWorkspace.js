'use strict';
/**
 * targetWorkspace.js — Persistent Living App Map & Continuous Target Workspace
 *
 * Maintains a persistent, living dossier and architecture attack surface map for every
 * audited target application. Accumulates discoveries across reconnaissance runs:
 *   - Perimeter & DNS posture
 *   - Verified subdomains (Certificate Transparency & SANs)
 *   - Open ports, daemon banners & CVE status
 *   - Discovered client-side SPA routes & sensitive forms
 *   - Harvested backend API endpoints
 *   - Dual-scorecard security evolution & historical audit timeline
 *   - Scheduled continuous watch settings
 */

const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { calculateGrade } = require('./advisory');

const DATA_DIR = process.env.DATA_DIR 
  ? path.join(process.env.DATA_DIR, 'targets') 
  : fs.existsSync('/profiles')
    ? '/profiles/targets'
    : path.join(__dirname, '..', '..', 'data', 'targets');

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function normalizeDomain(targetUrl) {
  if (!targetUrl) return '';
  let clean = targetUrl.trim().toLowerCase();
  if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
    clean = 'https://' + clean;
  }
  try {
    const u = new URL(clean);
    return u.hostname;
  } catch (e) {
    return clean.replace(/[^a-z0-9.-]/gi, '');
  }
}

function getFilePath(domain) {
  ensureDir();
  const safeName = domain.replace(/[^a-z0-9.-]/gi, '_');
  return path.join(DATA_DIR, `${safeName}.json`);
}

/**
 * Reads the living app map for a target domain
 */
function getTargetWorkspace(targetUrl) {
  const domain = normalizeDomain(targetUrl);
  if (!domain) return null;

  const fp = getFilePath(domain);
  if (fs.existsSync(fp)) {
    try {
      const raw = fs.readFileSync(fp, 'utf8');
      return JSON.parse(raw);
    } catch (e) {
      console.error(`[targetWorkspace] Failed reading ${fp}:`, e.message);
    }
  }

  // Initial scaffold for a newly tracked application
  return {
    targetUrl: targetUrl.startsWith('http') ? targetUrl : `https://${domain}`,
    domain: domain,
    apexDomain: domain,
    title: domain,
    firstSeen: new Date().toISOString(),
    lastAudited: null,
    watchEnabled: false,
    scheduleInterval: 'daily',
    scores: {
      postureScore: 100,
      postureGrade: 'A+',
      exploitabilityScore: 100,
      exploitabilityGrade: 'A+',
      status: 'Ready for Initial Baseline Scan'
    },
    perimeter: {
      apexIp: null,
      wildcardDns: false,
      dnsHygiene: { spf: null, dmarc: null, caa: null },
      tlsGrade: null,
      waf: null
    },
    subdomains: [],
    services: [],
    spaRoutes: [],
    apiEndpoints: [],
    findings: [],
    history: []
  };
}

/**
 * Saves or updates a target workspace
 */
function saveTargetWorkspace(workspace) {
  if (!workspace || !workspace.apexDomain) return null;
  const domain = normalizeDomain(workspace.apexDomain);
  ensureDir();
  const fp = getFilePath(domain);

  workspace.updatedAt = new Date().toISOString();
  fs.writeFileSync(fp, JSON.stringify(workspace, null, 2), 'utf8');
  return workspace;
}

/**
 * Ingests discoveries from a recon audit run and updates the living app map
 */
/*
 * EVERY TOOL'S FINDINGS, KEPT TOGETHER (security research roadmap H1/H2, 2026-12-27).
 *
 * `findings` is replaced by whatever the latest tool returned, so a target's record only ever showed one tool's
 * view, and nothing could combine a weakness found by one module with one found by another. `allFindings` keeps
 * every finding ever reported for the target, merged by fingerprint, with where it came from and when it was first
 * and last seen. Each history entry now also keeps its source and the fingerprints it found, so two runs of the
 * SAME source can be compared (diffScans): what is new, what was fixed, what came back.
 */
const crypto = require('crypto');
const MAX_ALL = 500, MAX_PRINTS = 300;
function fingerprint(f) {
  if (!f || typeof f !== 'object') return '';
  const t = String(f.title || f.name || '').toLowerCase().replace(/\s+/g, ' ').replace(/\d{2,}/g, '#').trim();
  const where = String(f.cookie || f.endpoint || f.url || f.path || f.parameter || f.host || '').toLowerCase();
  return crypto.createHash('sha1').update(`${String(f.key || f.id || '').toLowerCase()}|${String(f.cwe || '').toUpperCase()}|${t}|${where}`).digest('hex').slice(0, 16);
}
function mergeFindings(ws, findings, source, now) {
  ws.allFindings = Array.isArray(ws.allFindings) ? ws.allFindings : [];
  const byPrint = new Map(ws.allFindings.map((e) => [e.fingerprint, e]));
  for (const f of findings) {
    const fp = fingerprint(f); if (!fp) continue;
    const e = byPrint.get(fp);
    if (e) { e.finding = f; e.lastSeen = now; e.seenCount = (e.seenCount || 1) + 1; e.source = source || e.source; }
    else { const n = { fingerprint: fp, finding: f, source: source || 'unknown', firstSeen: now, lastSeen: now, seenCount: 1 }; ws.allFindings.push(n); byPrint.set(fp, n); }
  }
  if (ws.allFindings.length > MAX_ALL) ws.allFindings = ws.allFindings.sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen))).slice(0, MAX_ALL);
}

// The agent's tools and the director name the same check differently (gb_audit_http_headers / headers).
const CHECK_ALIAS = { gb_recon: 'perimeter', http_headers: 'headers', tls_health: 'tls', openapi_fuzz: 'openapi', graphql_resilience: 'graphql', graphql_batch: 'graphql' };
function checkName(source) { const s = String(source || ''); const n = s.replace(/^gb_audit_/, ''); return CHECK_ALIAS[s] || CHECK_ALIAS[n] || n; }

/** A whole recon finished: kept per run (history is per check, and one recon has more checks than history keeps). */
function recordRun(targetUrl, { at, modules = 0, failed = 0, durationMs = 0 } = {}) {
  const ws = getTargetWorkspace(targetUrl); if (!ws) return null;
  const found = (ws.allFindings || []).filter((e) => e.lastSeen >= at).map((e) => e.finding);
  const counts = {}; for (const f of found) { const s = String(f.severity || 'INFO').toUpperCase(); counts[s] = (counts[s] || 0) + 1; }
  const g = calculateGrade(found);
  // after each check the scores were computed from that one check's findings: the run's are the true ones
  ws.scores = { postureScore: g.postureScore, postureGrade: g.postureGrade, exploitabilityScore: g.exploitabilityScore, exploitabilityGrade: g.exploitabilityGrade, status: `Audited (${found.length} findings)` };
  ws.runs = [{ at, modules, failed, durationMs, findings: found.length, counts, scores: ws.scores }, ...(ws.runs || [])].slice(0, 30);
  return saveTargetWorkspace(ws);
}

function ingestAuditData(targetUrl, auditResult = {}, { source = 'unknown' } = {}) {
  const ws = getTargetWorkspace(targetUrl) || {
    targetUrl: targetUrl.startsWith('http') ? targetUrl : `https://${normalizeDomain(targetUrl)}`,
    apexDomain: normalizeDomain(targetUrl)
  };

  const now = new Date().toISOString();
  ws.lastAudited = now;

  // 1. Merge Perimeter & DNS
  if (auditResult.perimeter) {
    ws.perimeter = {
      ...ws.perimeter,
      ...auditResult.perimeter
    };
  }
  if (auditResult.wildcardDns !== undefined) {
    ws.perimeter.wildcardDns = auditResult.wildcardDns;
  }

  // 2. Merge Subdomains
  if (Array.isArray(auditResult.subdomains) || Array.isArray(auditResult.liveSubdomains)) {
    const subs = auditResult.subdomains || auditResult.liveSubdomains;
    const existing = new Set(ws.subdomains.map(s => typeof s === 'string' ? s : s.subdomain));
    for (const sub of subs) {
      const subName = typeof sub === 'string' ? sub : sub.subdomain;
      if (subName && !existing.has(subName)) {
        existing.add(subName);
        ws.subdomains.push(typeof sub === 'string' ? { subdomain: subName, firstSeen: now } : sub);
      }
    }
  }

  // 1b. Merge DNS Hygiene & Apex IP
  if (auditResult.dns || auditResult.dnsRecords) {
    const dnsObj = auditResult.dns || {};
    ws.perimeter = {
      ...ws.perimeter,
      apexIp: dnsObj.a || dnsObj.ip || (Array.isArray(auditResult.dnsRecords) && auditResult.dnsRecords.find(r => r.type === 'A')?.value) || ws.perimeter.apexIp,
      mx: dnsObj.mx || ws.perimeter.mx,
      dnsHygiene: {
        ...(ws.perimeter.dnsHygiene || {}),
        spf: dnsObj.spf || ws.perimeter.dnsHygiene?.spf,
        dmarc: dnsObj.dmarc || ws.perimeter.dnsHygiene?.dmarc,
        caa: dnsObj.caa || ws.perimeter.dnsHygiene?.caa
      }
    };
  }

  // 3. Merge Services, Banners & Open Ports
  const portList = auditResult.banners || auditResult.services || auditResult.ports || auditResult.openPorts || (auditResult.network && auditResult.network.openPorts);
  if (Array.isArray(portList)) {
    const existingPorts = new Set(ws.services.map(s => s.port));
    for (const svc of portList) {
      const portNum = typeof svc === 'number' ? svc : (svc && svc.port);
      if (portNum && !existingPorts.has(portNum)) {
        existingPorts.add(portNum);
        const defaultSvc = portNum === 443 ? 'https' : portNum === 80 ? 'http' : portNum === 25 ? 'smtp' : portNum === 22 ? 'ssh' : portNum === 3306 ? 'mysql' : 'tcp';
        ws.services.push(typeof svc === 'number' ? { port: portNum, service: defaultSvc, banner: null } : svc);
      }
    }
  }

  // 4. Merge Client Routes (SPA)
  if (Array.isArray(auditResult.routes) || Array.isArray(auditResult.spaRoutes)) {
    const routes = auditResult.routes || auditResult.spaRoutes;
    const existingRoutes = new Set(ws.spaRoutes);
    for (const r of routes) {
      if (r && !existingRoutes.has(r)) {
        existingRoutes.add(r);
        ws.spaRoutes.push(r);
      }
    }
  }

  // 5. Merge API Endpoints
  if (Array.isArray(auditResult.endpoints) || Array.isArray(auditResult.apiEndpoints)) {
    const eps = auditResult.endpoints || auditResult.apiEndpoints;
    const existingEps = new Set(ws.apiEndpoints);
    for (const ep of eps) {
      if (ep && !existingEps.has(ep)) {
        existingEps.add(ep);
        ws.apiEndpoints.push(ep);
      }
    }
  }

  // 5b. Merge Probed Endpoints (with active security verification status)
  if (Array.isArray(auditResult.probedEndpoints)) {
    ws.probedEndpoints = ws.probedEndpoints || [];
    const existingMap = new Map(ws.probedEndpoints.map(p => [p.path, p]));
    for (const p of auditResult.probedEndpoints) {
      if (p && p.path) {
        existingMap.set(p.path, p);
      }
    }
    ws.probedEndpoints = Array.from(existingMap.values());
  }

  // 6. Update Scorecards & Findings
  if (Array.isArray(auditResult.findings)) {
    ws.findings = auditResult.findings;
    mergeFindings(ws, auditResult.findings, source, now);
    ws.checks = { ...(ws.checks || {}), [checkName(source)]: { at: now, findings: auditResult.findings.length, ok: !auditResult.error } };
  }

  if (auditResult.scores) {
    ws.scores = auditResult.scores;
  } else if (auditResult.postureScore !== undefined) {
    ws.scores = {
      postureScore: auditResult.postureScore,
      postureGrade: auditResult.postureGrade,
      exploitabilityScore: auditResult.exploitabilityScore || 100,
      exploitabilityGrade: auditResult.exploitabilityGrade || 'A+',
      status: auditResult.status || 'Audited'
    };
  } else if (ws.findings && ws.findings.length > 0) {
    const computed = calculateGrade(ws.findings);
    ws.scores = {
      postureScore: computed.postureScore || 100,
      postureGrade: computed.postureGrade || 'A+',
      exploitabilityScore: computed.exploitabilityScore,
      exploitabilityGrade: computed.exploitabilityGrade,
      status: `Audited (${ws.findings.length} findings)`
    };
  }

  // 7. Append to History Timeline
  ws.history = ws.history || [];
  ws.history.unshift({
    timestamp: now,
    source,
    ...(Array.isArray(auditResult.findings) ? { fingerprints: auditResult.findings.map(fingerprint).filter(Boolean).slice(0, MAX_PRINTS) } : {}),
    scores: ws.scores,
    findingsCount: ws.findings.length,
    subdomainCount: ws.subdomains.length,
    serviceCount: ws.services.length
  });

  // Keep last 30 runs in history
  if (ws.history.length > 30) {
    ws.history = ws.history.slice(0, 30);
  }

  return saveTargetWorkspace(ws);
}

/**
 * Retrieves discovered deployed applications from the user's cluster workspace
 */
function getDeployedClusterApps() {
  const p = path.join(process.env.PROFILE_DIR || '/profiles', 'cluster-apps.json');
  if (fs.existsSync(p)) {
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (e) {
      console.error('[targetWorkspace] Failed reading cluster-apps.json:', e.message);
    }
  }
  return [];
}

/**
 * Deletes a registered target application workspace
 */
function deleteTargetWorkspace(targetUrl) {
  const domain = normalizeDomain(targetUrl);
  if (!domain) return false;
  const fp = getFilePath(domain);
  if (fs.existsSync(fp)) {
    try {
      fs.unlinkSync(fp);
      return true;
    } catch (e) {
      console.error(`[targetWorkspace] Failed unlinking ${fp}:`, e.message);
    }
  }
  return false;
}

/**
 * Lists all registered target applications (including deployed cluster applications)
 */
function listTargetWorkspaces() {
  ensureDir();
  const files = fs.readdirSync(DATA_DIR).filter(f => f.endsWith('.json'));
  const targets = [];
  const seenDomains = new Set();

  for (const f of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8'));
      const dom = data.domain || data.apexDomain;
      seenDomains.add(dom);
      targets.push({
        apexDomain: data.apexDomain,
        domain: dom,
        targetUrl: data.targetUrl,
        title: data.title || data.apexDomain,
        type: data.type || (data.targetUrl && data.targetUrl.includes('my-app.engineer') ? 'cluster' : 'custom'),
        lastAudited: data.lastAudited,
        watchEnabled: data.watchEnabled || false,
        scores: data.scores || null,
        findingsCount: (data.findings || []).length,
        subdomainCount: (data.subdomains || []).length,
        serviceCount: (data.services || []).length,
        isCluster: data.isCluster !== undefined ? data.isCluster : (data.targetUrl && data.targetUrl.includes('my-app.engineer')),
        subdomains: data.subdomains || [],
        services: data.services || [],
        spaRoutes: data.spaRoutes || [],
        perimeter: data.perimeter || {},
        findings: data.findings || []
      });
    } catch (e) {}
  }

  // Also include deployed cluster apps so the user sees all platform applications
  const clusterApps = getDeployedClusterApps();
  for (const ca of clusterApps) {
    const dom = normalizeDomain(ca.host || ca.targetUrl);
    if (dom && !seenDomains.has(dom)) {
      seenDomains.add(dom);
      targets.push({
        apexDomain: dom,
        domain: dom,
        targetUrl: ca.targetUrl,
        title: ca.name || dom,
        type: 'cluster',
        lastAudited: null,
        watchEnabled: false,
        scores: { postureScore: 100, postureGrade: 'A+', exploitabilityScore: 100, exploitabilityGrade: 'A+', status: 'Cluster Deployed (Ready for Audit)' },
        findingsCount: 0,
        subdomainCount: 1,
        serviceCount: 0,
        isCluster: true,
        subdomains: [dom],
        services: [],
        spaRoutes: [],
        perimeter: {},
        findings: []
      });
    }
  }

  return targets;
}

/**
 * Compare the two latest runs of one source for a target (roadmap H2). A finding is
 *   new         in the latest run, not in the one before
 *   regressed   new, but seen in an earlier run of that source (it was fixed and came back)
 *   fixed       in the run before, not in the latest
 *   persisting  in both
 * → { source, latest, previous, new, regressed, fixed, persisting } (findings resolved from allFindings) or { error }
 */
function diffScans(targetUrl, { source = '' } = {}) {
  const ws = getTargetWorkspace(targetUrl);
  if (!ws || !Array.isArray(ws.history)) return { error: 'no runs recorded for this target' };
  const runs = ws.history.filter((h) => Array.isArray(h.fingerprints) && (!source || h.source === source));
  const src = source || (runs[0] && runs[0].source) || '';
  const same = runs.filter((h) => h.source === src);
  if (same.length < 2) return { error: `fewer than two recorded runs of source "${src || 'any'}" for this target`, runs: same.length };
  const [latest, previous, ...older] = same;
  const L = new Set(latest.fingerprints), P = new Set(previous.fingerprints), O = new Set(older.flatMap((h) => h.fingerprints));
  const all = new Map((ws.allFindings || []).map((e) => [e.fingerprint, e.finding]));
  const show = (fps) => fps.map((fp) => ({ fingerprint: fp, ...(all.get(fp) ? { title: all.get(fp).title || all.get(fp).key, severity: all.get(fp).severity } : {}) }));
  const added = [...L].filter((x) => !P.has(x));
  return {
    source: src, latest: latest.timestamp, previous: previous.timestamp,
    new: show(added.filter((x) => !O.has(x))), regressed: show(added.filter((x) => O.has(x))),
    fixed: show([...P].filter((x) => !L.has(x))), persisting: show([...L].filter((x) => P.has(x))),
  };
}

/**
 * RECOVERY VERIFICATION (roadmap H88, 2026-12-27): did a fix hold? After the fix, run the same tool again; then this
 * says, for one finding (by fingerprint or a title fragment), whether that latest run still found it.
 * → { status: 'verified-fixed' | 'still-present' | 'came-back' | 'not-rescanned', ... }
 */
function verifyFix(targetUrl, { finding = '', source = '' } = {}) {
  const ws = getTargetWorkspace(targetUrl);
  if (!ws) return { status: 'not-rescanned', why: 'no runs recorded for this target' };
  const want = String(finding || '').toLowerCase();
  const entry = (ws.allFindings || []).find((e) => e.fingerprint === finding || String((e.finding && (e.finding.title || e.finding.key)) || '').toLowerCase().includes(want));
  if (!entry) return { status: 'not-rescanned', why: 'no such finding recorded for this target' };
  const src = source || entry.source;
  const d = diffScans(targetUrl, { source: src });
  if (d.error) return { status: 'not-rescanned', source: src, why: `run ${src} again after the fix: ${d.error}` };
  const has = (list) => list.some((x) => x.fingerprint === entry.fingerprint);
  const title = (entry.finding && (entry.finding.title || entry.finding.key)) || '';
  if (has(d.fixed)) return { status: 'verified-fixed', finding: title, source: src, latest: d.latest };
  if (has(d.regressed)) return { status: 'came-back', finding: title, source: src, latest: d.latest };
  if (has(d.persisting) || has(d.new)) return { status: 'still-present', finding: title, source: src, latest: d.latest };
  return { status: 'not-rescanned', finding: title, source: src, why: 'the last two runs of this source did not include it' };
}

/** Attack chains over every finding kept for a target and seen in the last `days` (roadmap H1). */
function correlateTarget(targetUrl, { days = 30 } = {}) {
  const ws = getTargetWorkspace(targetUrl);
  if (!ws) return { error: 'not a domain or URL' };
  const since = Date.now() - days * 24 * 3600 * 1000;
  const fresh = (ws.allFindings || []).filter((e) => Date.parse(e.lastSeen) >= since).map((e) => e.finding);
  return { target: ws.domain || targetUrl, findingsConsidered: fresh.length, ...require('./attackChains').correlate(fresh) };
}

module.exports = {
  verifyFix,
  fingerprint,
  diffScans,
  correlateTarget,
  getTargetWorkspace,
  saveTargetWorkspace,
  deleteTargetWorkspace,
  getDeployedClusterApps,
  ingestAuditData,
  recordRun,
  checkName,
  listTargetWorkspaces,
  normalizeDomain
};
