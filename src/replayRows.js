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
  return kind === 'phone' ? all.filter((m) => { const n = m.replace(/\D/g, '').length; return n >= 8 && n <= 15 && !/^(?:\d{4}-\d\d-\d\d|\d{1,2}[./-]\d{1,2}[./-]\d{4})$/.test(m.trim()); }) : all;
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
const DOTS = /\s*(?:\.{3}|…)$/;
/**
 * THE LINES AS THEY READ, NOT AS THEY WRAP (Facebook on the phone, 2026-12-30). A long group name stands on two lines
 * and its details end in "10+ posts a...", so a column got half a name. The label of the row's own button has the whole
 * text ("Ondernemers Weert, Roermond, Eindhoven en omgeving, Public · 1.1K members · 2 posts a day"): lines that
 * together begin such a label are one line, and a cut line is finished from the label that starts with the line above.
 */
function wholeLines(page) {
  const lines = linesOf(page.text);
  const labels = (page.labels || []).map((l) => String(l).replace(/\s+/g, ' ').trim()).filter((l) => l.length > 3);
  if (!labels.length) return lines;
  const low = labels.map((l) => l.toLowerCase());
  const begins = (t) => { const x = t.toLowerCase(); return low.some((l) => l.startsWith(x) && (l.length === x.length || /^\s?[,·•]/.test(l.slice(x.length)))); };
  /* A name that wraps AND is cut ("Amazon, Ebay, Etsy, skle..."): the label up to where the next line of the row begins. */
  const uncut = (t, next) => {
    if (!DOTS.test(t) || !next) return '';
    const stem = t.replace(DOTS, '').toLowerCase(); const then = next.replace(DOTS, '').toLowerCase(); if (stem.length < 6 || then.length < 4) return '';
    const at = low.findIndex((l) => l.startsWith(stem) && l.indexOf(then, stem.length) > 0);
    return at < 0 ? '' : labels[at].slice(0, low[at].indexOf(then, stem.length)).replace(/[\s,·•|]+$/, '');
  };
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i]; let used = 0;
    if (!begins(line)) for (let k = 1; k <= 2 && i + k < lines.length; k += 1) { const t = lines.slice(i, i + k + 1).join(' '); const all = begins(t) ? t : uncut(t, lines[i + k + 1]); if (all) { line = all; used = k; break; } }
    if (!used) line = uncut(line, lines[i + 1]) || line;
    if (DOTS.test(line) && out.length) {
      const stem = line.replace(DOTS, '').toLowerCase(); const above = out[out.length - 1].toLowerCase();
      const at = low.findIndex((l) => l.startsWith(above) && l.includes(stem, above.length));
      if (stem.length > 5 && at >= 0) line = labels[at].slice(low[at].indexOf(stem, above.length)).trim();
    }
    out.push(line); i += used;
  }
  return out;
}

/*
 * ROW BY ROW, FROM ONE NAME TO THE NEXT (a Polish business directory, live 2026-12-30). Rows are not equally high:
 * one has a rating, the next has none, an advert stands between them, so "the address is three lines below the name"
 * pairs a name with the wrong line. Where the names are links, the names cut the page into rows, and a value is looked
 * for inside its own row: by its kind, its label, the line above it, or the link that carries it (a website).
 */
const nameText = (l) => norm(l.t || l.l);
const segments = (h) => { try { return new URL(h).pathname.split('/').filter(Boolean).length; } catch { return -1; } };
/* "See details of <name>": what the label of a name link begins with, when that is not the name itself. */
const lead = (l) => (l.t && l.l && !norm(l.l).startsWith(norm(l.t)) ? norm(l.l).split(' ').slice(0, 2).join(' ') : '');
function nameLinks(a, page) {
  const links = page.links || []; const times = new Map();
  for (const l of links) times.set(nameText(l), (times.get(nameText(l)) || 0) + 1);
  return links.map((l, at) => ({ l, at, name: nameText(l) })).filter(({ l, name }) => name.length > 1 && (a.shape ? shape(l.h) === a.shape
    : hostOf(l.h) === a.host && segments(l.h) === a.segments && lead(l) === a.lead && times.get(name) <= 2));   // "phone" and "details" stand in every row
}
function rowsOf(a, page, lines) {
  const names = nameLinks(a, page); const at = new Map(); for (const x of names) if (!at.has(x.name)) at.set(x.name, []); for (const x of names) at.get(x.name).push(x);
  const rows = [];
  for (const line of lines) {
    const mine = at.get(norm(line)); const cur = rows[rows.length - 1];
    if (mine && !(cur && cur.lines.length <= 2 && norm(cur.lines[0]) === norm(line))) rows.push({ lines: [line], link: mine.length > 1 ? mine.shift() : mine[0] });   // a name shown twice is one row
    else if (cur && cur.lines.length < 60) cur.lines.push(line);
  }
  const starts = names.map((x) => x.at);
  for (const r of rows) { const next = starts.find((n) => n > r.link.at && nameText(page.links[n]) !== r.link.name); r.links = page.links.slice(r.link.at + 1, next === undefined ? undefined : next); }
  return rows;
}
/* A postcode is what an address keeps in every town and every trade: "11-200", "1211 AB", "10115". */
const CODE = /(?<![\d-])(?:\d{2}-\d{3}|\d{4}\s?[A-Z]{2}|\d{5})(?![\d\p{L}-])/u;
const codeForm = (l) => { const m = CODE.exec(String(l || '')); return m ? m[0].replace(/\d/g, '9').replace(/[A-Z]/g, 'A').replace(/\s/g, '') : ''; };
const inRow = (c, row) => {
  if (c.code) return row.lines.slice(1).find((l) => codeForm(l) === c.code) || '';
  if (c.name0) return row.lines[0];
  if (c.site) { const l = row.links.find((x) => (c.site.text ? norm(x.t) === c.site.text || norm(x.l) === c.site.text : hostOf(realHref(x.h)) !== hostOf(row.link.l.h))); return l ? realHref(l.h) : ''; }
  if (c.below) { const i = row.lines.findIndex((l) => norm(l) === c.below); return i >= 0 ? row.lines[i + 1] || '' : ''; }
  if (c.in) { for (const l of row.lines.slice(1)) { const v = get(c.in, { text: l }); if (v) return c.whole ? l : v; } return ''; }
  return row.lines[c.off] || '';
};
function learnRows(fields, page, lines) {
  const first = norm(fields[0].example);
  const named = (page.links || []).filter((l) => nameText(l) === first);
  for (const link of named) {
    for (const a of [{ by: 'rows', shape: shape(link.h) }, { by: 'rows', host: hostOf(link.h), segments: segments(link.h), lead: lead(link) }]) {
      const rows = rowsOf(a, page, lines); if (new Set(rows.map((r) => norm(r.lines[0]))).size < 2) continue;
      if (new Set(rows.map((r) => r.link.l.h)).size < 2) continue;   // the name, "phone" and "map" of ONE business are not rows
      const row = rows.find((r) => norm(r.lines[0]) === first && fields.slice(1).every((f) => (isUrl(f.example) ? r.links.some((l) => bareUrl(realHref(l.h)) === bareUrl(f.example)) : r.lines.some((l) => norm(l).includes(norm(f.example))))));
      if (!row) continue;
      const cols = fields.map((f, i) => {
        if (!i) return { name: f.name, name0: true };
        if (isUrl(f.example)) { const l = row.links.find((x) => bareUrl(realHref(x.h)) === bareUrl(f.example)); const text = norm(l.t) || norm(l.l); return { name: f.name, site: text && !text.includes(bareUrl(f.example).split('/')[0]) ? { text } : {} }; }
        let n = row.lines.findIndex((l, k) => k && norm(l) === norm(f.example)); if (n < 0) n = row.lines.findIndex((l, k) => k && norm(l).includes(norm(f.example)));
        if (n < 0) return null;
        const line = row.lines[n]; const whole = norm(line) === norm(f.example); const ways = [];
        if (!whole || kindOf(f.example)) for (const loc of learn(f.example, { text: line })) if (['prefix', 'suffix', 'kind'].includes(loc.by)) ways.push({ name: f.name, in: loc });
        if (whole) {
          if (codeForm(line)) ways.push({ name: f.name, code: codeForm(line) });
          for (const m of line.matchAll(/\S*\d\S*\s+(\p{L}[\p{L}-]*)/gu)) ways.push({ name: f.name, in: { by: 'suffix', label: m[1] }, whole: true });
          if (n > 1) ways.push({ name: f.name, below: norm(row.lines[n - 1]) });
          ways.push({ name: f.name, off: n });
        }
        /* The way that gives the example here and fills the most other rows. A postcode counts for more: the words around an
           address ("Hairdressers", the town) are gone as soon as the input is another trade or town. */
        return ways.filter((w) => same(inRow(w, row), f.example)).map((w) => [rows.filter((r) => w.off == null && inRow(w, r)).length * (w.code ? 1.25 : 1), w]).sort((x, y) => y[0] - x[0]).map((x) => x[1])[0] || null;
      });
      if (cols.every(Boolean)) return { anchor: a, cols };
    }
  }
  return null;
}

/** One line of a result repeats with other numbers ("21K members", "€ 12,95"): that line is what is counted. */
function learnList(asked, page) {
  const lines = wholeLines(page);
  /* An example copied from the page as it was shown may still be cut off. */
  const fields = asked.map((f) => { if (!DOTS.test(f.example)) return f; const stem = norm(f.example.replace(DOTS, '')); const l = lines.find((x) => norm(x).startsWith(stem)); return l ? { ...f, example: l } : f; });
  const byRow = learnRows(fields, page, lines); if (byRow) return { list: byRow };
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
  /* A line taken whole ("Public · 38K members · 3 posts a day") still repeats: by the number and its word that stand in
     the same line of the other rows. The commonest one counts; "posts a day" is missing where nobody posts. */
  const counted = [];
  if (!anchor && !link) for (const p of parts.filter((x) => x.whole && /\d/.test(x.example))) {
    for (const m of lines[p.line].matchAll(/\S*\d\S*\s+(\p{L}[\p{L}-]*)/gu)) {
      const loc = { by: 'suffix', label: m[1] }; const n = lines.filter((l) => get(loc, { text: l })).length;
      if (n >= 2) counted.push({ n, line: p.line, loc: { ...loc, col: p.name } });
    }
  }
  counted.sort((x, y) => y.n - x.n);
  const a = anchor ? { ...anchor.in, col: anchor.name } : link ? { by: 'links', shape: shape(link.h) } : counted.length ? counted[0].loc : null;
  if (!a) return { error: 'Nothing on this page repeats per result that can be recognised (a number with a word, a price, a phone number or a link). Name one such value as a field too.' };
  const base = anchor ? anchor.line : link ? firstAt : counted[0].line;
  const list = { anchor: a, cols: cols.map((c) => ({ name: c.name, off: c.line - base, ...(c.in ? { in: c.in } : {}) })) };
  const first = readList(list, page).find((r) => fields.every((f) => same(r[f.name], f.example)));
  return first ? { list } : { error: 'The rows found on the recorded page do not include the example values.' };
}

function readList(list, page) {
  const lines = wholeLines(page);
  if (list.anchor.by === 'rows') {
    const out = new Map();
    for (const r of rowsOf(list.anchor, page, lines)) { const row = Object.fromEntries(list.cols.map((c) => [c.name, inRow(c, r).slice(0, 500)])); row.link = realHref(r.link.l.h); out.set(JSON.stringify(row), row); }
    return [...out.values()];
  }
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

/**
 * The same business twice is one row; the first field and the address decide. Without an address two different groups
 * can carry one name, so with `cols` all columns decide then. A schedule leaves `cols` out: a group that gained a
 * member is not a new group.
 */
function rowKey(row, first, cols) {
  const at = bareUrl(row.link || row.website || row.url || '');
  return `${norm(row[first] || Object.values(row)[0])}|${at || (cols || []).map((c) => norm(row[c])).join('|')}`;
}

module.exports = { learn, readRow, learnList, readList, rowKey, kindOf, linesOf, realHref };
