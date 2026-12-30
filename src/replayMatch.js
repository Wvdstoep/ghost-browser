'use strict';
/*
 * FINDING THE SAME CONTROL AGAIN (replays, owner 2026-12-30).
 *
 * A recorded click is a number in a list that no longer exists. What survives is what the control WAS: its
 * name, what kind of thing it is, and which one of several it was. Facebook decides the design: its mobile
 * pages are div(button) with no links, no usable ids, "Join" twenty times over and icons for names. So nothing
 * here depends on a link or a CSS path; those only help where a site has them.
 *
 * A control that SENDS something (Post, Send, Join) is only ever matched by its own name. Guessing is for
 * looking around, never for posting.
 */

const norm = (s) => String(s == null ? '' : s).normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
/* "3 comments" and "15+" change every visit; what is left after the digits is the name. */
const bare = (s) => norm(s).replace(/[\d.,+]+/g, ' ').replace(/\s+/g, ' ').trim();

const isField = (e) => !!(e.editable
  || e.tag === 'textarea'
  || (e.tag === 'input' && !/^(button|submit|checkbox|radio|file|image|reset)$/i.test(e.type || ''))
  || /^(textbox|searchbox|combobox|spinbutton)$/.test(e.role || ''));

/** A field is named by its label, never by what happens to be typed in it. */
const nameOf = (e) => String((isField(e)
  ? (e.label || e.ariaLabel || e.placeholder || e.text)
  : (e.text || e.label || e.ariaLabel || e.placeholder)) || '').replace(/\s+/g, ' ').trim().slice(0, 200);

/* ":r1a:" and "u_0_4x" are minted per visit; "searchboxinput" is written by a person. */
const humanId = (id) => (/^[a-z][a-z]{2,}(?:[-_][a-z]{2,})*$/i.test(String(id || '')) ? String(id) : '');

/** The kind of address a link has: its site and first path part ("/groups/…", "/maps/…"), not which one. */
function shape(href) {
  if (!href) return '';
  try { const u = new URL(href, 'https://same.site'); return `${u.hostname === 'same.site' ? '' : u.hostname.replace(/^(www|m)\./, '')}/${u.pathname.split('/')[1] || ''}`; } catch { return ''; }
}

const sameSort = (a, b) => isField(a) === isField(b) && (a.tag || '') === (b.tag || '') && (a.role || '') === (b.role || '') && shape(a.href) === shape(b.href);

/** What to remember of an element so it can be found again: identity, and its place among its likes. */
function describe(e, elements) {
  const name = nameOf(e);
  const twins = elements.filter((x) => isField(x) === isField(e) && norm(nameOf(x)) === norm(name));
  const row = elements.filter((x) => sameSort(x, e) && Math.abs((x.left || 0) - (e.left || 0)) <= 12);
  return {
    name, field: isField(e), tag: e.tag || '', role: e.role || '', id: humanId(e.id), shape: shape(e.href),
    nth: Math.max(0, twins.indexOf(e)), of: twins.length,
    rowNth: Math.max(0, row.indexOf(e)), rowOf: row.length, left: e.left || 0,
  };
}

/* The two readers cut a name at 60 and at 200 characters; a cut name matches the start of the whole one. */
const sameName = (a, b) => a === b || (Math.min(a.length, b.length) >= 55 && (a.startsWith(b) || b.startsWith(a)));

/** The list a recorded pick came from: same sort of thing, in one column. */
function rowsLike(t, elements) {
  const pool = elements.filter((e) => isField(e) === !!t.field && (e.tag || '') === (t.tag || '') && (e.role || '') === (t.role || '') && shape(e.href) === (t.shape || ''));
  const cols = [];
  for (const e of pool) {
    const c = cols.find((k) => Math.abs(k.left - (e.left || 0)) <= 12);
    if (c) c.items.push(e); else cols.push({ left: e.left || 0, items: [e] });
  }
  cols.sort((a, b) => (Math.abs(a.left - t.left) > 40) - (Math.abs(b.left - t.left) > 40) || b.items.length - a.items.length);
  return cols.length ? cols[0].items : [];
}

/**
 * Find the control. Returns { element, how } or null. `values` are this run's inputs that appear in the
 * recorded name (a suggestion "Bartoszyce, Poland" becomes "{{city}}, Poland"). `strict` = this click sends.
 * `avoid(name)` = that name sends something: a click that did not send in the recording never lands on it by a
 * guess ("Visit" missing from a list that was still loading once became the "Join" at the same height).
 */
function findTarget(t, elements, { values = [], strict = false, byPosition = false, allowPosition = true, avoid = () => false, picks = false } = {}) {
  const list = (elements || []).filter((e) => !e.disabled);
  const want = norm(t.name);
  const kind = list.filter((e) => t.kind === 'text' || isField(e) === !!t.field);
  const at = (arr, how) => (arr.length ? { element: arr[Math.min(t.nth || 0, arr.length - 1)], how } : null);
  const guess = (hit) => (hit && !avoid(nameOf(hit.element)) ? hit : null);
  const position = () => {
    if (strict || !(t.rowOf >= 3 || byPosition)) return null;
    /* Results each have their own name; a column of twenty times "Join" is not a list of results. */
    const row = rowsLike(t, list); const e = row[t.rowNth || 0];
    if (!e || (!byPosition && row.filter((x) => norm(nameOf(x)) === norm(nameOf(e))).length > 1)) return null;
    return guess({ element: e, how: 'position' });
  };
  if (byPosition) return position();
  /* The input IS the name that is clicked (a person in a chat list). Another one is the wrong person: only the
     name itself, or the one item that starts with it ("Anna, see you tomorrow, 12:30"). */
  if (picks) {
    const whole = kind.filter((e) => norm(nameOf(e)) === want);
    if (whole.length) return { element: whole[0], how: 'name' };
    const starts = kind.filter((e) => { const n = norm(nameOf(e)); return n.startsWith(want) && /^[,.:;·|\n]/.test(n.slice(want.length).trim()); });
    return starts.length === 1 ? { element: starts[0], how: 'name' } : null;
  }

  if (want) {
    const exact = kind.filter((e) => sameName(norm(nameOf(e)), want));
    /* "Join" number 3 of 8 when only 2 are left is a different group: a sending click does not settle for it. */
    if (exact.length && !(strict && (t.nth || 0) >= exact.length)) return at(exact, 'name');
    if (exact.length) return null;
  }
  if (t.id) { const byId = kind.filter((e) => e.id === t.id); if (byId.length === 1 && (!strict || !want)) return { element: byId[0], how: 'id' }; }
  if (strict) return null;
  if (want && bare(want).length >= 3) { const loose = kind.filter((e) => bare(nameOf(e)) === bare(want)); const hit = guess(at(loose, 'name')); if (hit) return hit; }
  const vals = values.map(norm).filter((v) => v.length > 1);
  if (vals.length) {
    const has = kind.filter((e) => !isField(e) && !avoid(nameOf(e)) && vals.every((v) => norm(nameOf(e)).includes(v)));
    if (has.length) return { element: has.find((e) => norm(nameOf(e)).startsWith(vals[0])) || has[0], how: 'input' };
  }
  if (want.length >= 5) { const part = kind.filter((e) => { const n = norm(nameOf(e)); return n.length >= 5 && (n.includes(want) || want.includes(n)); }); const hit = part.length === 1 && guess({ element: part[0], how: 'part of the name' }); if (hit) return hit; }
  if (t.field) { const fields = list.filter(isField); if (fields.length === 1) return { element: fields[0], how: 'only field' }; }
  return allowPosition ? position() : null;
}

module.exports = { norm, bare, isField, nameOf, shape, describe, findTarget, rowsLike };
