import { describe, it, expect } from 'vitest';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const gb = fs.readFileSync(path.join(__dirname, '..', 'mobile', 'app', 'src', 'main', 'assets', 'gb.js'), 'utf8');
/* 2026-12-30: the phone said "0 result(s)" for every search. It looked for <a><h3>, the desktop page; the mobile page titles
   a result with role=heading and links through /goto. Shapes below are copied from a real mobile results page. */
const read = (html, url = 'https://www.google.com/search?q=x') => {
  const d = new JSDOM(`<body>${html}</body>`, { url, runScripts: 'outside-only' });
  d.window.eval(gb);
  return d.window.eval('window.__gb.google()');
};
const mobile = (t, site, src) => `<div data-hveid="1"><div><div><a href="https://www.google.com/goto?url=CAES_${t.length}"><span>${src} </span><span>${site} </span><div role="heading">${t}</div></a></div><div>Oficjalny portal miasta Bartoszyce, aktualności i kontakt.</div></div></div>`;
describe('the phone reads Google results', () => {
  it('from the mobile page: title, printed site, wrapped link, snippet', () => {
    const r = read(mobile('Katalog Firm Bartoszyce', 'https://24bartoszyce.pl', '24bartoszyce.pl') + mobile('Portal UM', 'https://bartoszyce.pl', 'Bartoszyce.pl'));
    expect(r.results).toHaveLength(2);
    expect(r.results[0]).toMatchObject({ title: 'Katalog Firm Bartoszyce', site: 'https://24bartoszyce.pl', url: '', source: '24bartoszyce.pl' });
    expect(r.results[0].via).toMatch(/\/goto\?url=/);
    expect(r.results[0].snippet).toMatch(/Oficjalny portal/);
  });
  it('from the desktop page, with the old /url wrapper opened', () => {
    const r = read('<div><a href="/url?q=https://example.com/a&sa=U"><h3>Example</h3></a></div>');
    expect(r.results[0]).toMatchObject({ title: 'Example', url: 'https://example.com/a', via: '' });
  });
  it("skips Google's own links and duplicates", () => {
    expect(read('<a href="https://maps.google.com/x"><h3>Maps</h3></a><a href="https://e.com/"><h3>E</h3></a><a href="https://e.com/"><h3>E</h3></a>').results).toHaveLength(1);
  });
  it('calls a consent page consent, but only when there are no results behind it', () => {
    expect(read('<p>Before you continue to Google</p>').consent).toBe(true);
    expect(read('<p>Before you continue to Google</p>' + mobile('A', 'https://a.pl', 'A')).consent).toBe(false);
  });
});
