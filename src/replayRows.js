'use strict';
/*
 * ROWS INSTEAD OF PAGE TEXT (owner 2026-12-30): "name, phone and website as a table".
 *
 * Nothing here knows a site. Claude names the values it saw on the recorded page (phone = "012-345678"), and
 * WHERE such a value stands is learned from that: after a label, before a word ("21K members"), the heading, a
 * link called "Website", the first telephone number. What is learned must give back the example on the recorded
 * page, or the replay is not saved: a table with the wrong column filled is worse than none.
 */
const { norm, shape } = require('./replayMatch');

const linesOf = (text) => String(text || '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const KINDS = {
  email: /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/giu,
  price: /(?:€|\$|£|EUR|USD|GBP|PLN)\s?\d[\d.,\s]*\d(?:,-)?|(?:€|\$|£)\s?\d|\d[\d.,\s]*\s?(?:€|zł|PLN|EUR|USD)/giu,
  phone: /(?:\+|\b00|\(0|\b)\d[\d\s().\-/]{6,18}\d\b/g,
};
function matches(kind, text) {
  const all = String(text || '').match(KINDS[kind]) || [];
  return kind === 'phone' ? all.filter((m) => { const n = m.replace(/\D/g, '').length; return n >= 8 && n <= 15 && !/^\d{4}-\d\d-\d\d$/.test(m.trim()); }) : all;
}
const kindOf = (v) => Object.keys(KINDS).find((k) => { const m = matches(k, v); return m.length === 1 && m[0].trim().length >= v.length - 1; }) || '';
const bareUrl = (u) => String(u || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
const isUrl = (v) => /^https?:\/\//i.test(v) || /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/\S*)?$/i.test(v);
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^(www|m)\./, ''); } catch { return ''; } };
/* Google wraps an outgoing link; the address the visitor ends at is the one that counts. */
function realHref(h) { try { const u = new URL(h); const q = u.searchParams.get('url') || u.searchParams.get('q'); if (/(^|\.)google\./.test(u.hostname) && /^\/(url|goto)$/.test(u.pathname) && /^https?:/.test(q || '')) return q; if (/^lm?\.facebook\.com$/.test(u.hostname) && u.searchParams.get('u')) return u.searchParams.get('u'); } catch { /* as it is */ } return h; }

const VALUE = '([^|·•\\n]{1,200}?)';
/** The value of one locator on one page, or ''. */
function get(loc, page) {
  const lines = linesOf(page.text);
  switch (loc.by) {
    case 'h1': return String(page.h1 || '').replace(/\s+/g, ' ').trim();
    case 'title': { const t = String(page.title || '').trim(); return loc.tail && t.endsWith(loc.tail) ? t.slice(0, -loc.tail.length).trim() : loc.tail ? '' : t; }
    case 'link': {
      const here = hostOf(page.url);
      const c = (page.links || []).filter((l) => (loc.pre ? norm(l.t).startsWith(loc.pre) || norm(l.l).startsWith(loc.pre) : loc.text ? norm(l.t) === loc.text || norm(l.l) === loc.text : (hostOf(realHref(l.h)) !== here) === !!loc.outside));
      return c[loc.nth] ? realHref(c[loc.nth].h) : '';
    }
    case 'kind': return (matches(loc.kind, page.text)[loc.nth] || '').trim();
    case 'prefix': { const re = new RegExp(`(?:^|[\\s|·•(])${esc(loc.label)}\\s*${VALUE}\\s*(?:[|·•]|$)`, 'iu'); for (const l of lines) { const m = re.exec(l); if (m) return m[1].trim(); } return ''; }
    case 'suffix': { const re = new RegExp(`(\\S*\\d\\S*)\\s*${esc(loc.label)}(?![\\p{L}\\p{N}])`, 'iu'); for (const l of lines) { const m = re.exec(l); if (m) return m[1].trim(); } return ''; }
    case 'after': { const i = lines.findIndex((l) => norm(l) === loc.label); return i >= 0 ? lines[i + 1] || '' : ''; }
    case 'line': return lines[loc.n] || '';
    default: return '';
  }
}

const same = (a, b) => norm(a) === norm(b) || (isUrl(b) && !!a && bareUrl(a) === bareUrl(b));

/** Where does this example stand? The ways that give it back on this page, best first. */
function learn(example, page) {
  const ex = String(example).replace(/\s+/g, ' ').trim();
  const lines = linesOf(page.text);
  const out = [];
  if (isUrl(ex)) {
    const all = (page.links || []).filter((x) => bareUrl(realHref(x.h)) === bareUrl(ex));
    if (!all.length) all.push(...(page.links || []).filter((x) => bareUrl(realHref(x.h)).startsWith(bareUrl(ex))));
    const site = bareUrl(ex).split('/')[0];
    for (const l of all) {
      for (const label of [norm(l.t), norm(l.l)].filter(Boolean)) {
        if (!label.includes(site)) out.push({ by: 'link', text: label, nth: page.links.filter((x) => norm(x.t) === label || norm(x.l) === label).indexOf(l) });
        else { const pre = label.slice(0, label.indexOf(site)).trim(); if (pre.length > 2) out.push({ by: 'link', pre, nth: page.links.filter((x) => norm(x.t).startsWith(pre) || norm(x.l).startsWith(pre)).indexOf(l) }); }
      }
    }
    if (all.length) {
      const l = all[0];
      const outside = hostOf(realHref(l.h)) !== hostOf(page.url);
      out.push({ by: 'link', outside, nth: page.links.filter((x) => (hostOf(realHref(x.h)) !== hostOf(page.url)) === outside).indexOf(l) });
    }
  }
  if (page.h1) out.push({ by: 'h1' });
  if (page.title && String(page.title).trim().startsWith(ex)) out.push({ by: 'title', tail: String(page.title).trim().slice(ex.length) });
  const kind = kindOf(ex);
  for (const l of lines) {
    const i = norm(l).indexOf(norm(ex)); if (i < 0) continue;
    const before = l.slice(0, i).split(/[|·•]/).pop().trim(); const rest = l.slice(i + ex.length).split(/[|·•]/)[0].trim();
    if (/\p{L}/u.test(before) && before.length <= 40) out.push({ by: 'prefix', label: before });
    const word = /^[\p{L}][\p{L}-]*/u.exec(rest);
    if (/\d/.test(ex) && word) out.push({ by: 'suffix', label: word[0] });
    break;
  }
  if (kind) out.push({ by: 'kind', kind, nth: matches(kind, page.text).findIndex((m) => same(m, ex)) });
  const at = lines.findIndex((l) => norm(l) === norm(ex));
  if (at > 0 && lines[at - 1].length <= 40 && !/\d/.test(lines[at - 1]) && (/:$/.test(lines[at - 1]) || kind)) out.push({ by: 'after', label: norm(lines[at - 1]) });
  if (at >= 0 && at < 12) out.push({ by: 'line', n: at });
  return out.filter((loc) => (loc.nth == null || loc.nth >= 0) && same(get(loc, page), ex)).slice(0, 4);
}

/** One row from one page. A value of the wrong kind (a phone where a price was) counts as not found. */
function readRow(fields, page) {
  const row = {};
  for (const f of fields) {
    row[f.name] = '';
    for (const loc of f.at) { const v = get(loc, page); if (v && (!f.kind || loc.by === 'link' || matches(f.kind, v).length)) { row[f.name] = v.slice(0, 500); break; } }
  }
  return row;
}

/* ── A list: many rows on one page ── */
/** One line of a result repeats with other numbers ("21K members", "€ 12,95"): that line is what is counted. */
function learnList(fields, page) {
  const lines = linesOf(page.text);
  const firstAt = lines.findIndex((l) => norm(l) === norm(fields[0].example));
  if (firstAt < 0) return { error: `"${fields[0].example}" (${fields[0].name}) is not a line of its own on the page that was read.` };
  const parts = fields.map((f) => {
    let best = -1;
    lines.forEach((l, i) => { if (norm(l).includes(norm(f.example)) && (best < 0 || Math.abs(i - firstAt) < Math.abs(best - firstAt))) best = i; });
    return { name: f.name, example: f.example, line: best, whole: best >= 0 && norm(lines[best]) === norm(f.example) };
  });
  const far = parts.find((p) => p.line < 0 || Math.abs(p.line - firstAt) > 12);
  if (far) {
    const link = isUrl(far.example) && (page.links || []).some((l) => bareUrl(realHref(l.h)) === bareUrl(far.example));
    return { error: link ? `Leave out ${far.name}: the link of each row is added by itself (as "link").` : `"${far.example}" (${far.name}) does not stand near "${fields[0].example}" on the page that was read.` };
  }
  const inLine = (p) => {
    const l = lines[p.line]; if (p.whole && !kindOf(p.example)) return null;
    return learn(p.example, { text: l, url: page.url }).find((x) => ['prefix', 'suffix', 'kind'].includes(x.by)) || (p.whole ? null : undefined);
  };
  const cols = parts.map((p) => ({ name: p.name, in: inLine(p), line: p.line }));
  const lost = cols.find((c) => c.in === undefined);
  if (lost) return { error: `It is not clear which part of its line ${lost.name} is. Give the whole line as example.` };
  const link = (page.links || []).find((l) => norm(l.t) === norm(fields[0].example) || norm(l.t).startsWith(norm(fields[0].example)));
  const anchor = cols.find((c) => c.in);
  const a = anchor ? { ...anchor.in, col: anchor.name } : link ? { by: 'links', shape: shape(link.h) } : null;
  if (!a) return { error: 'Nothing on this page repeats per result that can be recognised (a number with a word, a price, a phone number or a link). Name one such value as a field too.' };
  const base = anchor ? anchor.line : firstAt;
  const list = { anchor: a, cols: cols.map((c) => ({ name: c.name, off: c.line - base, ...(c.in ? { in: c.in } : {}) })) };
  const first = readList(list, page).find((r) => fields.every((f) => same(r[f.name], f.example)));
  return first ? { list } : { error: 'The rows found on the recorded page do not include the example values.' };
}

function readList(list, page) {
  const lines = linesOf(page.text);
  const names = new Set(list.anchor.by === 'links' ? (page.links || []).filter((l) => l.t && shape(l.h) === list.anchor.shape).map((l) => norm(l.t)) : []);
  const rows = []; const seen = new Set();
  lines.forEach((l, i) => {
    if (list.anchor.by === 'links' ? !names.has(norm(l)) : !get(list.anchor, { text: l })) return;
    const row = {};
    for (const c of list.cols) { const line = lines[i + c.off] || ''; row[c.name] = (c.in ? get(c.in, { text: line }) : line).slice(0, 500); }
    const first = row[list.cols[0].name]; if (!first) return;
    const link = (page.links || []).find((x) => norm(x.t) === norm(first)) || (page.links || []).find((x) => first.length > 6 && norm(x.t).startsWith(norm(first)));
    if (link) row.link = realHref(link.h);
    const key = JSON.stringify(row); if (seen.has(key)) return;
    seen.add(key); rows.push(row);
  });
  return rows;
}

/** The same business twice is one row; the first field and the address decide. */
const rowKey = (row, first) => `${norm(row[first] || Object.values(row)[0])}|${bareUrl(row.link || row.website || row.url || '')}`;

module.exports = { learn, readRow, learnList, readList, rowKey, kindOf, linesOf, realHref };
