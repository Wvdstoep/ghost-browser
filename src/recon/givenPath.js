'use strict';
/*
 * THE PAGE IT WAS ASKED ABOUT COMES FIRST (2026-12-27, found by the labelled corpus, recon-corpus.test.js).
 *
 * Seven auditors took a URL, kept only its origin, and tested a harvested or built-in list of paths (/api/me,
 * /api/users, /ws, ...). Given https://shop.example/account/profile they never tested /account/profile: a real
 * weakness on the exact page the operator pointed at was missed. Every such auditor now puts the given path first.
 */
function withGivenPath(u, list) {
  const items = Array.isArray(list) ? list : [];
  const p = u && typeof u.pathname === 'string' ? u.pathname : '/';
  if (!p || p === '/') return items;
  return [p, ...items.filter((x) => String(x).split('?')[0] !== p)];
}
module.exports = { withGivenPath };
