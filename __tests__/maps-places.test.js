/**
 * maps-places.test.js — the business list comes from Google's Places tab, read as a person sees it (2026-11-21).
 *
 * Measured live with the Ghost Browser: web Google Maps showed six salons for "kapper Hilversum" and then "You're
 * seeing a limited view of Google Maps", in the cloud and on the owner's phone alike. Every LeadFlow search ran
 * through maps_search, so none could find more than six. Google Search's Places tab (udm=1) gave thirty over three
 * pages. places-mobile.html.gz is that page as the owner's phone showed it (probe on SM-F926B, scripts stripped).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import { readPlacesList, placesUrl, inputs, searchPlaces } from '../src/sites/maps.js';

const FIX = path.join(__dirname, 'fixtures', 'places-mobile.html.gz');
const URL_ = 'https://www.google.com/search?q=kapper+Hilversum&udm=1&hl=nl&gl=nl';
let chromium = null, browser = null;
try { chromium = (await import('playwright')).chromium; } catch { chromium = null; }
if (chromium && fs.existsSync(FIX)) {
  try { browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] }); }
  catch (e) { browser = null; console.warn(`[maps-places] no launchable Chromium here (${String(e.message).split('\n')[0]}) — skipping`); }
}

describe('the Places tab address', () => {
  it('ten a page in the market of the search, whatever the browser\'s own address', () => {
    const input = inputs({ business: 'kapper', city: 'Hilversum', language: 'nl', country: 'NL' });
    expect(placesUrl(input)).toBe(URL_);
    expect(placesUrl(input, 10)).toBe(URL_ + '&start=10');
    expect(placesUrl(inputs({ business: 'fryzjer', city: 'Bartoszyce', language: 'pl' }))).toBe('https://www.google.com/search?q=fryzjer+Bartoszyce&udm=1&hl=pl');
    expect(inputs({ business: 'x', city: 'y', language: 'nl', country: 'nl&x=1' }).country).toBe('');
  });
  it('a Google block on the list stops the search with the blocker, nothing saved', async () => {
    let saved = false;
    const page = { goto: async () => {}, waitForFunction: async () => {}, url: () => 'https://www.google.com/sorry/index', evaluate: async () => ({ kind: 'challenge_required' }) };
    const r = await searchPlaces(page, { business: 'kapper', city: 'Hilversum', language: 'nl' }, { store: { get: () => null, put: () => { saved = true; } } });
    expect(r.kind).toBe('challenge_required');
    expect(r.leads).toEqual([]);
    expect(saved).toBe(false);
  });
});

describe.skipIf(!browser)('the Places list on the phone layout', () => {
  let page;
  beforeAll(async () => {
    page = await browser.newPage({ viewport: { width: 412, height: 915 } });
    const html = zlib.gunzipSync(fs.readFileSync(FIX)).toString('utf8');
    await page.route('**/*', (r) => (r.request().url() === URL_ ? r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }) : r.abort()));
    await page.goto(URL_, { waitUntil: 'domcontentloaded' });
  }, 60000);
  afterAll(async () => { try { await browser.close(); } catch { /* gone */ } });

  it('every place on the page, in order, without the sponsored one', async () => {
    const rows = await page.evaluate(readPlacesList);
    expect(rows).toHaveLength(10);
    expect(rows.map((r) => r.name)).not.toContain('Barber Akkad');            // "Gesponsord", an ad link
    expect(rows.map((r) => r.name)).toEqual(['Magic in the Hair', 'A2Z Hair Salon', 'FreshAgain Barbers | Barbershop Hilversum', 'Hizi Hair Hilversum', 'Barbershop Lavend', 'Hairsalon Lux', 'Bekr The Barber ~ Kapper & Barber Hilversum', 'Twenty1Barber', 'Marie-Lou house of beauty', 'Rochelle Hairsalon']);
  }, 60000);

  it('what each one shows: rating, count, category, years, and where its Website and booking buttons go', async () => {
    const rows = await page.evaluate(readPlacesList);
    const magic = rows.find((r) => r.name === 'Magic in the Hair');
    expect(magic).toMatchObject({ rating: 5, ratingsCount: 259, category: 'Kapper', yearsActive: 3 });
    expect(magic.website).toMatch(/^https:\/\/www\.treatwell\.nl\/salon\/magic-in-the-hair/);   // no site of its own
    expect(magic.booking).toMatch(/treatwell\.nl/);
    expect(magic.mapsUrl).toMatch(/^https:\/\/maps\.google\.com\/maps\?/);
    const a2z = rows.find((r) => r.name === 'A2Z Hair Salon');
    expect(a2z).toMatchObject({ rating: 4.9, ratingsCount: 380, website: 'https://booking.a2zhairsalon.com/', whatsapp: true, phone: '+31627923336' });
    for (const r of rows) { expect(r.name).not.toMatch(/^(alles bekijken|\d+:\d\d)$/i); expect(r.rating).toBeGreaterThan(0); }
  }, 60000);
});

describe('the search is a call of its own, for LeadFlow and for Claude over MCP', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', 'src', p), 'utf8').replace(/\r\n/g, '\n');
  it('POST /v1/maps/search runs the routine in a short-lived session, no model, and hands the session back', () => {
    const s = read('server.js');
    const route = s.slice(s.indexOf("app.post('/v1/maps/search', authed"), s.indexOf("app.post('/v1/watchers/:id/probe'"));
    expect(route).toMatch(/const r = await searchPlaces\(s\.page, args, \{ store: agent\.cardStore \}\);/);
    expect(route).toMatch(/finally \{\n\s+if \(keep\) clearInterval\(keep\);\n\s+if \(sessionId\) \{ try \{ await pool\.close\(sessionId, 'maps search finished'\)/);
    expect(route).not.toMatch(/llm|chat\(|agent\.run/);
  });
  it('maps_search is an MCP tool, read only, at most ten a call, on that endpoint', () => {
    const m = read('mcp.js');
    expect(m).toMatch(/\['maps_search', 'Find local businesses of one kind in one town/);
    expect(m).toMatch(/maps_search: \['POST', '\/v1\/maps\/search', \{ business: args\.business, city: args\.city, country: args\.country, language: args\.language, categoryTerms: args\.categoryTerms, limit: Math\.min\(10, Number\(args\.limit\) \|\| 10\) \}\]/);
    expect(m).toMatch(/readOnlyHint: \['maps_search',/);
  });
});

describe('maps_search arguments over MCP', () => {
  const { tools, validate } = require('../src/mcp.js');
  const tool = tools.find((t) => t.name === 'maps_search');
  /* 2026-11-21, live: categoryTerms ["kapper","kapsalon","barbier"] answered "Invalid categoryTerms" — the check
     knew text and numbers only, and a list is typeof "object". */
  it('a list of words is a list, not refused', () => {
    expect(() => validate(tool, { business: 'kapper', city: 'Hilversum', country: 'NL', categoryTerms: ['kapper', 'kapsalon', 'barbier'], limit: 10 })).not.toThrow();
  });
  it('still refuses what does not fit: a list of numbers, a string for the list, more than ten', () => {
    expect(() => validate(tool, { business: 'kapper', city: 'Hilversum', categoryTerms: [1, 2] })).toThrow(/Invalid categoryTerms/);
    expect(() => validate(tool, { business: 'kapper', city: 'Hilversum', categoryTerms: 'kapper' })).toThrow(/Invalid categoryTerms/);
    expect(() => validate(tool, { business: 'kapper', city: 'Hilversum', limit: 50 })).toThrow(/Invalid limit/);
    expect(() => validate(tool, { business: 'kapper' })).toThrow(/Missing city/);
  });
});
