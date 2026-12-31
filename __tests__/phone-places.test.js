/**
 * phone-places.test.js: the phone reads Google's business list with the reader of the hub (2026-12-31).
 * The first job on the owner's phone asked for businesses on Google Maps without a website. The on-device model had no tool for
 * that list: it searched the web for hairdressers and answered with those.
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { readPlacesList } from '../src/sites/maps.js';

const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8').replace(/\r\n/g, '\n');
const gb = read('mobile', 'app', 'src', 'main', 'assets', 'gb.js');
const main = read('mobile', 'app', 'src', 'main', 'java', 'engineer', 'myapp', 'gbmobile', 'MainActivity.kt');
let browser = null;
try { browser = await (await import('playwright')).chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] }); } catch { browser = null; }
afterAll(async () => { try { await browser.close(); } catch { /* none */ } });

describe('one reader for the business list', () => {
  it('gb.js places() is word for word readPlacesList of the hub', () => {
    const hub = read('src', 'sites', 'maps.js').match(/function readPlacesList\(\) \{\n([\s\S]*?)\n\}\n/)[1];
    expect(gb).toContain('places: function () {\n' + hub + '\n    },');
  });
  it('the phone answers a job for businesses without a website from that list, not from the words of the model', () => {
    expect(main).toMatch(/"find_businesses" -> gemmaPlaces\(a\)/);
    expect(main).toMatch(/window\.__gb\.places\(\)/);
    expect(main).toMatch(/chat\.say\(task\)/);
    expect(main.match(/if \(anyLead\(\)\) leads\(\) else/g).length).toBeGreaterThanOrEqual(4);
  });
});

/* The list as the owner's phone showed it on 2026-12-31: "mechanik samochodowy Bartoszyce", in English. */
const card = (n, r, c, cat, hours, years, tel, site) => `<div role="listitem"><div><a href="/x">View All</a></div><div>${n}</div><div>${r}</div><div>(${c})</div><div> · ${cat}</div><div>${hours}</div>${years ? `<div>${years}+ years in business</div>` : ''}
  <div><a href="#" data-phone-number="${tel}">Call</a></div><div><a href="https://maps.google.com/maps?daddr=x">Directions</a></div>${site ? `<div><a href="${site}">Website</a></div>` : ''}<div><a href="#">Share</a></div></div>`;
const LIST = [
  ['Auto Serwis Open Road', '4,5', 87, 'Auto repair shop', 'Open · Closes 4 pm · Kętrzyńska 43', 10, '+48111111111', ''],
  ['Autoserwis Dwa', '4,4', 47, 'Mechanic', 'Open · Closes 4 pm · Struga 15', 15, '+48222222222', 'https://www.dwa.pl/'],
  ['Pomoc drogowa Trzy', '4,8', 43, 'Roadside assistance', 'Open 24 hours · Przemysłowa 2B', 3, '+48333333333', ''],
  ['Hydraulik Cztery', '5,0', 7, 'Plumber', 'Bartoszyce', 15, '+48444444444', ''],
];
describe.skipIf(!browser)('the list on the phone layout', () => {
  const rowsOf = async (html) => { const p = await browser.newPage({ viewport: { width: 412, height: 915 } }); await p.setContent(html); await p.evaluate(gb); const out = [await p.evaluate(() => window.__gb.places()), await p.evaluate(readPlacesList)]; await p.close(); return out; };
  it('name, street, phone number and website of every business', async () => {
    const [phone, hub] = await rowsOf('<div role="list">' + LIST.map((x) => card(...x)).join('') + '</div>');
    expect(phone).toEqual(hub);
    expect(phone.map((r) => [r.name, r.category, r.address, r.phone, r.website, r.rating, r.ratingsCount])).toEqual([
      ['Auto Serwis Open Road', 'Auto repair shop', 'Kętrzyńska 43', '+48111111111', '', 4.5, 87],
      ['Autoserwis Dwa', 'Mechanic', 'Struga 15', '+48222222222', 'https://www.dwa.pl/', 4.4, 47],
      ['Pomoc drogowa Trzy', 'Roadside assistance', 'Przemysłowa 2B', '+48333333333', '', 4.8, 43],
      ['Hydraulik Cztery', 'Plumber', 'Bartoszyce', '+48444444444', '', 5, 7],
    ]);
  }, 60000);
  it('the only business Google finds keeps its own name, not that of a menu button', async () => {
    const menu = '<div>AI Mode</div><div>All</div><div>Places</div><div>Open now</div><div>Top rated</div><div>Search Results</div><div>Map data ©2026 Google</div>';
    const foot = '<div>It looks like there aren’t many Places matches on this topic</div><div>80-254, Gdańsk - Based on your places (Home)</div><div>Update location</div>';
    const [phone, hub] = await rowsOf('<main>' + menu + card(...LIST[3]) + foot + '</main>');
    expect(phone).toEqual(hub);
    expect(phone.map((r) => [r.name, r.category, r.address, r.phone, r.rating, r.ratingsCount])).toEqual([['Hydraulik Cztery', 'Plumber', 'Bartoszyce', '+48444444444', 5, 7]]);
    const [noStars] = await rowsOf('<main>' + menu + card(...LIST[2]).replace('<div>4,8</div><div>(43)</div>', '') + foot + '</main>');
    expect(noStars.map((r) => [r.name, r.address, r.rating])).toEqual([['Pomoc drogowa Trzy', 'Przemysłowa 2B', null]]);
  }, 60000);
  it('the recorded page of the phone: ten businesses, every one with the number of its own Call button', async () => {
    const [phone] = await rowsOf(zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'fixtures', 'places-mobile.html.gz'))).toString('utf8'));
    expect(phone).toHaveLength(10);
    expect(phone.filter((r) => /^\+31\d{9}$/.test(r.phone)).length).toBeGreaterThanOrEqual(9);
    expect(new Set(phone.map((r) => r.phone)).size).toBeGreaterThanOrEqual(9);
    for (const r of phone) expect(r.address).not.toMatch(/open|gesloten|sluit|jaar|\+31/i);
  }, 60000);
});
