'use strict';
/*
 * SERVER-SENT EVENT STREAMS WITHOUT A LOGIN (security research roadmap E, item 54; 2026-12-27).
 *
 * A live feed (notifications, order status, chat) is often an EventSource stream that the page opens with the
 * visitor's cookies. If the stream also answers WITHOUT cookies, anyone who knows its address can listen. The page
 * behaviour audit lists the streams a page opens; this asks each one without credentials, reads at most a few
 * kilobytes for a few seconds, and closes. evaluate() is pure (tested).
 */

function evaluate(endpoint, observed = {}) {
  const ok = observed.status === 200 && /text\/event-stream/i.test(String(observed.contentType || ''));
  if (!ok) return null;
  const events = (String(observed.sample || '').match(/^data:/gm) || []).length;
  if (!events) return { key: 'sse_open_stream', title: `The event stream ${endpoint} accepts a connection without a login (no events seen yet)`, severity: 'LOW', cwe: 'CWE-306', category: 'POSTURE_HARDENING', endpoint, source: 'sseAuditor' };
  return { key: 'sse_unauthenticated', title: `The event stream ${endpoint} sends events to a visitor who is not signed in`, severity: 'MEDIUM', cwe: 'CWE-306', category: 'EXPLOITABLE_VULNERABILITY', endpoint, detail: { eventsSeen: events, note: 'Intended for a public feed? Then this is fine; otherwise the stream needs the session.' }, source: 'sseAuditor' };
}

async function listen(url, { fetchImpl, readMs, maxBytes }) {
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), readMs);
  try {
    const r = await fetchImpl(url, { redirect: 'manual', signal: ctl.signal, headers: { accept: 'text/event-stream' } });
    let sample = '';
    if (r.body && typeof r.body.getReader === 'function') {
      const reader = r.body.getReader(); const dec = new TextDecoder();
      try { while (sample.length < maxBytes) { const { value, done } = await reader.read(); if (done) break; sample += dec.decode(value, { stream: true }); if ((sample.match(/^data:/gm) || []).length >= 2) break; } } catch { /* stopped by the timer */ }
      try { await reader.cancel(); } catch { /* closed */ }
    }
    return { status: r.status, contentType: r.headers.get('content-type'), sample: sample.slice(0, maxBytes) };
  } catch (e) { return { status: 0, error: String(e && e.message || e).slice(0, 80) }; } finally { clearTimeout(timer); }
}

/** endpoints: stream URLs (e.g. from the page behaviour audit). No cookies are sent. */
async function auditSseStreams(endpoints = [], { fetchImpl = fetch, readMs = 3000, maxBytes = 4096, max = 10 } = {}) {
  const findings = []; const checked = [];
  for (const ep of [...new Set([].concat(endpoints).map(String))].slice(0, max)) {
    const o = await listen(ep, { fetchImpl, readMs, maxBytes });
    checked.push({ endpoint: ep, status: o.status });
    const f = evaluate(ep, o); if (f) findings.push(f);
  }
  return { checked, findings };
}

module.exports = { evaluate, auditSseStreams };
