import { describe, it, expect } from 'vitest';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const gb = fs.readFileSync(path.join(__dirname, '..', 'mobile', 'app', 'src', 'main', 'assets', 'gb.js'), 'utf8');
/* 2026-12-31, Gemma job test: a directory's flat text runs one business's number into the next one's name, and the model gave
   restaurant 1's number to restaurant 2. entries() writes the list with one entry per line. */
const read = (html) => { const d = new JSDOM(`<body>${html}</body>`, { url: 'https://dir.pl/x', runScripts: 'outside-only' }); d.window.eval(gb); return d.window.eval('window.__gb.entries()'); };
const firm = (n, a, t) => `<li class="box"><div><h2><a href="/f">${n}</a></h2><div>Restauracje</div><span>0,0</span> <span>0 opinii</span></div><div>${a}</div>${t ? `<div>telefon <b>${t}</b></div>` : ''}<div><a href="/e">Aktualizuj dane</a></div></li>`;
const list = '<ul>' + [['Chicken', 'Krasickiego 13', '506 466 937'], ['Agros Klub', 'Kołłątaja 20', '89 527 43 21'], ['Alfa', 'Wyszyńskiego 4', ''], ['Anrest', 'Targ Rybny 16', '602 770 733'], ['Arton', 'Pstrowskiego 31', '601 613 278']].map((x) => firm(...x)).join('') + '</ul>';
describe('the phone reads a list one entry per line', () => {
  it('keeps each number on the line of its own business, and one without a number stays without', () => {
    const l = read(`<nav><ul>${'<li><a>Menu</a><div>x</div></li>'.repeat(9)}</ul></nav><h1>Restauracje Olsztyn</h1>${list}`).split('\n');
    expect(l).toEqual(['1. Chicken | Krasickiego 13 | telefon 506 466 937', '2. Agros Klub | Kołłątaja 20 | telefon 89 527 43 21', '3. Alfa | Wyszyńskiego 4', '4. Anrest | Targ Rybny 16 | telefon 602 770 733', '5. Arton | Pstrowskiego 31 | telefon 601 613 278']);
  });
  it('leaves out what every entry repeats and what is hidden', () => {
    const t = read(list.replace('</h2>', '</h2><p style="display:none">secret words</p>'));
    expect(t).not.toMatch(/Aktualizuj|opinii|secret/);
  });
  it('an article with a few side blocks is not a list', () => {
    expect(read(`<p>${'A long story about a town. '.repeat(120)}</p>${list}`)).toBe('');
    expect(read('<p>Hello</p>')).toBe('');
  });
  it('a long entry keeps its phone number', () => {
    const long = list.replace(/<div>Restauracje<\/div>/g, () => `<div>${'Opis firmy '.repeat(9)}${Math.random()}</div><div>${'Oferta i dojazd '.repeat(6)}${Math.random()}</div><div>${'Wiecej o nas '.repeat(7)}${Math.random()}</div>`);
    expect(read(long).split('\n')[0]).toMatch(/506 466 937$/);
  });
});
