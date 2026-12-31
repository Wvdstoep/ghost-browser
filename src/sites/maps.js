'use strict';

function inputs(value) {
  const business = String(value.business || '').trim();
  const city = String(value.city || '').trim();
  const language = String(value.language || 'en').trim();
  if (!/^[a-z]{2,3}(?:-[a-zA-Z]{2,4})?$/.test(language)) throw new Error('Use a Maps display language such as en or nl.');
  const categoryTerms = (Array.isArray(value.categoryTerms) ? value.categoryTerms : [business]).map(x => String(x).trim()).filter(Boolean).slice(0, 12);
  if (!business || !city || business.length > 160 || city.length > 160 || !categoryTerms.length) throw new Error('Business type, city and category terms are required.');
  // the market to search in ("nl"): a browser whose address is elsewhere (the owner's phone reads as Płońsk) still gets that country
  const country = /^[a-z]{2}$/i.test(String(value.country || '')) ? String(value.country).toLowerCase() : '';
  return { business, city, language, country, categoryTerms, limit: Math.min(25, Math.max(1, Math.floor(Number(value.limit) || 10))) };
}
function canReuseMapsCard(card) {
  return !!(card && card._persisted !== false && card.kind === 'browser-routine' && card.routine === 'google.maps.search' && card.routineVersion === 1 && card.lastVerified && !card.quarantined);
}
const fold = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const contains = (value, term) => (' ' + fold(value) + ' ').includes(' ' + fold(term) + ' ');

// DOM contracts rather than pixel coordinates or opaque Maps RPC bodies.
// These functions are serialized by Playwright and must have no external dependencies.
function readSearch() {
  const text = document.body.innerText || '';
  const url = location.href;
  if (/consent\.google\./.test(location.hostname) || /before you continue|voordat je verdergaat|voordat u verdergaat/i.test(text)) return { kind: 'consent_required' };
  if (/\/sorry\/|unusual traffic|ongebruikelijk verkeer|captcha/i.test(url + ' ' + text)) return { kind: 'challenge_required' };
  if (/accounts\.google\./.test(location.hostname)) return { kind: 'login_required' };
  const box = document.querySelector('#searchboxinput, input[name="q"], input[role="combobox"]');
  const links = [...document.querySelectorAll('[role="feed"] a[href*="/maps/place/"]')].map(a => ({ url: a.href, name: a.getAttribute('aria-label') || a.innerText || '' }));
  return { kind: 'results', query: box && box.value || new URL(url).searchParams.get('query') || '', links };
}
function readPlace() {
  const main = document.querySelector('[role="main"]') || document;
  const name = (main.querySelector('h1')?.innerText || '').trim();
  const category = (main.querySelector('button[jsaction*="category"], button[data-category]')?.innerText || '').trim();
  const read = selector => {
    const el = main.querySelector(selector);
    return el ? (el.getAttribute('aria-label') || el.innerText || '').replace(/^(address|adres|phone|telefoon):\s*/i, '').trim() : '';
  };
  return { name, category, address: read('[data-item-id="address"]'), phone: read('[data-item-id^="phone:tel:"]'),
    website: main.querySelector('a[data-item-id="authority"]')?.href || '', mapsUrl: location.href };
}

/*
 * THE PLACES LIST, READ AS A PERSON SEES IT (2026-11-21). Web Google Maps stops at six places and then says
 * "You're seeing a limited view of Google Maps" — measured in the cloud browser and on the owner's phone alike, so
 * every search here found at most six. Google Search's Places tab (udm=1) lists ten a page, page after page. Its
 * markup differs between the phone and desktop layouts, so this reads what both SHOW: every place has a "Route"
 * link; the block around one such link is one place; its first line is the name, then rating, (count), " · category",
 * a status line that on desktop ends with the phone number, "N+ jaar actief", and the Website / booking / WhatsApp
 * links. Sponsored places (ad links, "Gesponsord") are left out. Runs in the page; no external dependencies.
 */
function readPlacesList() {
  const ROUTE = /^(route|directions|routebeschrijving|wegbeschrijving|trasa|dojazd|itinéraire|itinerario|route berechnen)$/i;
  const NOISE = /^(alles bekijken|see all|view all|zobacz wszystko|\d+:\d\d|\t|)$/i;
  const clean = (t) => String(t || '').replace(/[⁦-⁩‎‏‪-‮]/g, '').replace(/\s+/g, ' ').trim();
  const text = (a) => clean(a.textContent || a.getAttribute('aria-label') || '');
  const routes = [...document.querySelectorAll('a')].filter((a) => ROUTE.test(text(a)) && a.getClientRects().length);
  const countRoutes = (el) => routes.filter((r) => el.contains(r)).length;
  const out = [];
  for (const r of routes) {
    let blk = r.parentElement;
    while (blk && blk.parentElement && blk.parentElement !== document.body && countRoutes(blk.parentElement) === 1) blk = blk.parentElement;
    if (!blk) continue;
    const links = [...blk.querySelectorAll('a')];
    const raw = String(blk.innerText || '').split('\n').map(clean);
    if (raw.some((l) => /^(gesponsord|sponsored|sponsorowane|anzeige|annonce)$/i.test(l)) || links.some((a) => /\/aclk\?/.test(a.getAttribute('href') || ''))) continue;
    let lines = raw.filter((l) => !NOISE.test(l));
    // One place on the page: nothing marks where its block ends, so it is the whole page, menu included ("AI Mode" was
    // read as a plumber's name, 2026-12-31). The name stands right above the rating, or above the category without one.
    if (routes.length === 1) {
      const cat = lines.findIndex((l) => /^·\s*\S/.test(l) || /^\d[.,]\d\s*\(\d[\d.,]*\)\s*·/.test(l));
      const stars = lines.findIndex((l) => /^\d[.,]\d(\s|\(|$)/.test(l));
      const at = stars > 0 && stars < cat ? stars : cat;
      if (at > 0) lines = lines.slice(at - 1);
    }
    const name = lines[0] || '';
    if (!name || /^\d/.test(name)) continue;
    const joined = lines.join('\n');
    const rating = (joined.match(/(?:^|\n)(\d[.,]\d)(?=\s*(?:\(|\n|$))/) || [])[1];
    const count = (joined.match(/\((\d[\d.,\s]*)\)/) || [])[1];
    const catLine = lines.find((l) => /^·\s*\S/.test(l) || /^\d[.,]\d\s*\(\d[\d.,]*\)\s*·/.test(l)) || '';
    const category = clean(catLine.split('·').pop());
    const years = (joined.match(/(\d+)\+?\s*(?:jaar actief|years in business|lat w branży|lat działalności)/i) || [])[1];
    const HOURS = /(open|gesloten|closed|closes|otwarte|zamknięte|sluit|opens)/i;
    const status = lines.slice(1).find((l) => HOURS.test(l)) || '';
    const call = blk.querySelector('[data-phone-number]');   // the Call button of the phone layout
    const phone = (status.match(/·\s*(\+?\d[\d\s-]{7,}\d)\s*$/) || [])[1] || '';
    // The street stands after the hours ("Open · Closes 4 pm · Struga 15"), or alone under the category when there are no hours.
    const last = clean(status.split('·').pop()), under = status ? '' : (lines[lines.indexOf(catLine) + 1] || '');
    const street = [status.includes('·') ? last : '', catLine ? under : ''].find((t) => /\p{L}{3}/u.test(t) && !HOURS.test(t) && !/^\+?[\d\s-]+$/.test(t) && !/\d\+? ?(jaar|years?|lat)\b|^(call|bellen|zadzwoń|website|share|delen)$|[:"“]/i.test(t)) || '';
    const href = (re) => { const a = links.find((x) => re.test(text(x))); return a ? a.href : ''; };
    const wa = links.find((a) => /wa\.me\//.test(a.href));
    const sms = links.find((a) => /^sms:/.test(a.getAttribute('href') || ''));
    out.push({
      name, category, address: street, rating: rating ? Number(rating.replace(',', '.')) : null,
      ratingsCount: count ? Number(count.replace(/[.,\s]/g, '')) : null, yearsActive: years ? Number(years) : null,
      phone: phone || (sms ? sms.getAttribute('href').slice(4) : '') || (wa ? '+' + (wa.href.match(/wa\.me\/(\d+)/) || [])[1] : '') || (call && call.getAttribute('data-phone-number')) || '',
      website: href(/^(website|witryna|site web|webseite)$/i),
      booking: href(/^(online boeken|afspraak maken|book online|boek online|book|zarezerwuj|umów wizytę|reserveren|reserve a table)$/i),
      whatsapp: !!wa, mapsUrl: r.href,
    });
  }
  return out;
}

/** The Places tab for this search, in the market of the search when a country is given. */
function placesUrl(input, start = 0, baseUrl = 'https://www.google.com') {
  const q = encodeURIComponent(input.business + ' ' + input.city).replace(/%20/g, '+');
  return `${baseUrl}/search?q=${q}&udm=1&hl=${encodeURIComponent(input.language)}${input.country ? '&gl=' + input.country.toLowerCase() : ''}${start ? '&start=' + start : ''}`;
}

async function rejectOptionalConsent(page) {
  if (!/^https:\/\/consent\.google\.[a-z.]+\//i.test(page.url())) return false;
  const button = page.getByRole('button', { name: /^(Alles afwijzen|Reject all|Alle ablehnen|Tout refuser|Rechazar todo|Rifiuta tutto)$/i });
  if (await button.count() !== 1) return false;
  await button.click();
  await page.waitForURL(url => !/^consent\.google\./.test(url.hostname), { timeout: 15000 }).catch(() => {});
  return !/^https:\/\/consent\.google\./.test(page.url());
}

async function searchPlaces(page, raw, { store = null, timeout = 20000, baseUrl = 'https://www.google.com' } = {}) {
  const input = inputs(raw);
  // baseUrl is injectable for fixture tests, not accepted from the agent's tool arguments.
  const query = input.business + ' ' + input.city;
  const intent = 'routine.google.maps.search.v1';
  const previous = store && store.get('https://www.google.com', intent);
  /* THE PLACES LIST FIRST: ten a page, page after page, where web Maps stops at six. */
  const fromList = new Map();
  for (let start = 0; start <= 40 && fromList.size < input.limit * 2; start += 10) {
    const resp = await page.goto(placesUrl(input, start, baseUrl), { waitUntil: 'domcontentloaded', timeout: 45000 });
    // an error page has no list: straight to the Maps fallback (a Google block is a 429 on /sorry/, handled below)
    if (resp && typeof resp.ok === 'function' && !resp.ok() && !/\/sorry\//.test(String(typeof resp.url === 'function' ? resp.url() : ''))) break;
    if (await rejectOptionalConsent(page).catch(() => false)) await page.goto(placesUrl(input, start, baseUrl), { waitUntil: 'domcontentloaded', timeout: 45000 });
    // the list comes with the page: never wait long for one that is not there
    await page.waitForFunction(() => /\/sorry\//.test(location.href) || [...document.querySelectorAll('a')].some((a) => /^(route|directions|routebeschrijving|wegbeschrijving|trasa|dojazd)$/i.test((a.textContent || '').trim())), null, { timeout: Math.min(timeout, 8000) }).catch(() => {});
    const gate = await page.evaluate(readSearch);
    if (gate.kind === 'challenge_required' || gate.kind === 'login_required') return { ...gate, input, leads: [], complete: false };
    const before = fromList.size;
    const rows = await page.evaluate(readPlacesList).catch(() => []);
    for (const row of Array.isArray(rows) ? rows : []) if (row && row.name && !fromList.has(fold(row.name))) fromList.set(fold(row.name), row);
    if (fromList.size === before) break;
  }
  if (fromList.size) {
    const leads = [], rejected = [], seen = new Set();
    for (const row of [...fromList.values()].slice(0, 50)) {
      if (leads.length >= input.limit) break;
      // its own Maps card: the address, and the category Maps prints, which is the check
      await page.goto(baseUrl + '/maps/search/?api=1&query=' + encodeURIComponent(row.name + ' ' + input.city) + '&hl=' + encodeURIComponent(input.language), { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForFunction(() => !!document.querySelector('[data-item-id="address"]') || !!document.querySelector('[role="feed"] a[href*="/maps/place/"]') || /\/sorry\//.test(location.href), null, { timeout }).catch(() => {});
      const gate = await page.evaluate(readSearch);
      if (gate.kind !== 'results') return { ...gate, input, leads, rejected, complete: false };
      if (!(await page.evaluate(() => !!document.querySelector('[data-item-id="address"]'))) && gate.links[0]) {
        await page.goto(gate.links[0].url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await page.waitForFunction(() => !!document.querySelector('[data-item-id="address"]'), null, { timeout }).catch(() => {});
      }
      const place = await page.evaluate(readPlace);
      const category = place.category || row.category;
      const inCity = place.address ? contains(place.address, input.city) : true;
      if (!place.name || !category || !inCity || !input.categoryTerms.some(term => contains(category, term))) {
        rejected.push({ name: place.name || row.name, category, address: place.address, reason: 'Missing details or category/city does not match.' });
        continue;
      }
      const key = fold(place.name + ' ' + place.address);
      if (seen.has(key)) continue;
      seen.add(key);
      leads.push({ ...place, category, phone: place.phone || row.phone, website: place.website || row.website,
        rating: row.rating, ratingsCount: row.ratingsCount, yearsActive: row.yearsActive, booking: row.booking || '', whatsapp: row.whatsapp,
        city: input.city, kind: 'place', platform: 'google', url: place.mapsUrl, postUrl: place.mapsUrl,
        why: 'Found in Google\'s Places list for ' + query + '; category and address read from its Maps card', sourceQuery: query });
    }
    return finish(leads, rejected);
  }
  /* FALLBACK: web Maps' own list (at most six; "limited view"). */
  const url = baseUrl + '/maps/search/?api=1&query=' + encodeURIComponent(query) + '&hl=' + encodeURIComponent(input.language);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForFunction(() => document.querySelector('[role="feed"], h1, form[action*="consent"]') || /consent\.google\.|accounts\.google\./.test(location.hostname), null, { timeout }).catch(() => {});
  let state = await page.evaluate(readSearch);
  if (state.kind === 'consent_required' && await rejectOptionalConsent(page)) {
    await page.waitForFunction(() => !!document.querySelector('[role="feed"] a[href*="/maps/place/"], h1'), null, { timeout }).catch(() => {});
    state = await page.evaluate(readSearch);
  }
  if (state.kind !== 'results') return { ...state, input, leads: [], complete: false };
  // An old list left visible by a failed SPA navigation is not the new search.
  if (fold(state.query) !== fold(query)) return { kind: 'unconfirmed', reason: 'The visible search does not match this request.', input, leads: [], complete: false };
  const links = new Map();
  for (let round = 0; round < 5; round++) {
    for (const row of state.links) {
      try {
        const u = new URL(row.url);
        if (u.origin === new URL(baseUrl).origin && u.pathname.startsWith('/maps/place/')) links.set(u.href, row);
      } catch {}
    }
    if (links.size >= input.limit * 2) break;
    const before = links.size;
    await page.evaluate(() => { const feed = document.querySelector('[role="feed"]'); if (feed) feed.scrollTop = feed.scrollHeight; });
    await page.waitForTimeout(500);
    state = await page.evaluate(readSearch);
    if (state.kind !== 'results') return { ...state, input, leads: [], complete: false };
    if (state.links.every(row => links.has(row.url)) && before === links.size) break;
  }
  const leads = [], rejected = [], seen = new Set();
  for (const row of [...links.values()].slice(0, 50)) {
    if (leads.length >= input.limit) break;
    const detailUrl = new URL(row.url);
    detailUrl.searchParams.set('hl', input.language);
    await page.goto(detailUrl.href, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForFunction(() => !!document.querySelector('h1') && !!document.querySelector('[data-item-id="address"]') && !!document.querySelector('button[jsaction*="category"],button[data-category]'), null, { timeout }).catch(() => {});
    const gate = await page.evaluate(readSearch);
    if (gate.kind !== 'results') return { ...gate, input, leads, rejected, complete: false };
    const place = await page.evaluate(readPlace);
    if (!place.name || !place.category || !contains(place.address, input.city) || !input.categoryTerms.some(term => contains(place.category, term))) {
      rejected.push({ name: place.name, category: place.category, address: place.address, reason: 'Missing details or category/city does not match.' });
      continue;
    }
    const key = fold(place.name + ' ' + place.address);
    if (seen.has(key)) continue;
    seen.add(key);
    leads.push({ ...place, city: input.city, kind: 'place', platform: 'google', url: place.mapsUrl, postUrl: place.mapsUrl,
      why: 'Category and address read from Maps match ' + query, sourceQuery: query });
  }
  return finish(leads, rejected);

  function finish(leads, rejected) {
    const result = { kind: leads.length ? 'success' : 'unconfirmed', input, query, leads, rejected,
      complete: leads.length >= input.limit, mode: canReuseMapsCard(previous) ? 'replay' : 'record' };
    // The card contains a reusable contract only. Never retain the old query, businesses or results.
    result.recordingSaved = false;
    if (store && leads.length) result.recordingSaved = !!store.put({ origin: 'https://www.google.com', intent, kind: 'browser-routine',
      routine: 'google.maps.search', routineVersion: 1, inputKeys: ['business','city','language','country','categoryTerms','limit'],
      uses: (previous?.uses || 0) + (result.mode === 'replay' ? 1 : 0), lastUsed: Date.now(),
      learnedAt: previous?.learnedAt || Date.now(), lastVerified: Date.now(), confidence: Math.min(5, (previous?.confidence || 0) + 1) });
    return result;
  }
}
module.exports = { canReuseMapsCard, inputs, contains, readSearch, readPlace, readPlacesList, placesUrl, searchPlaces, rejectOptionalConsent };
