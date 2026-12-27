/*
 * recon-auth-state.test.js (2026-12-27): a signed-in recon must PROVE a login before it claims one. A profile that
 * holds only a cosmetic cookie (the live my-app.engineer run that first exposed this: a lone `lng=en`) is not a login,
 * and the report must say the crawl ran as a visitor instead of claiming it reached pages a visitor never sees.
 */
import { describe, it, expect } from 'vitest';
const { sessionLooksAuthed } = require('../src/recon/authState');
const { toChat } = require('../src/recon/report');

describe('sessionLooksAuthed', () => {
  it('a lone cosmetic cookie is NOT a login (the lng=en case from the live run)', () => {
    expect(sessionLooksAuthed([{ name: 'lng', value: 'en', httpOnly: false }], 'my-app.engineer')).toBe(false);
  });
  it('language / consent / analytics cookies are never a login', () => {
    expect(sessionLooksAuthed([
      { name: 'locale', value: 'en-GB' }, { name: 'cookie_consent', value: 'yes' },
      { name: '_ga', value: 'GA1.2.1234567890.1680000000', httpOnly: false }, { name: 'theme', value: 'dark' },
    ], 'shop.example')).toBe(false);
  });
  it('a named session cookie with a real value IS a login', () => {
    expect(sessionLooksAuthed([{ name: 'connect.sid', value: 's%3Aabcdef123456', httpOnly: true }], 'shop.example')).toBe(true);
    expect(sessionLooksAuthed([{ name: 'app_session', value: 'x9y8z7w6', httpOnly: false }], 'shop.example')).toBe(true);
  });
  it('an httpOnly cookie with a long signed value IS a login even with an unguessable name', () => {
    expect(sessionLooksAuthed([{ name: 'myapp', value: 'a'.repeat(40) + '.signedpart', httpOnly: true }], 'shop.example')).toBe(true);
  });
  it('an httpOnly cookie with a short value is not enough', () => {
    expect(sessionLooksAuthed([{ name: 'x', value: 'ab', httpOnly: true }], 'shop.example')).toBe(false);
  });
});

describe('the chat answer tells the truth about being signed in', () => {
  const base = { target: 'https://shop.example', startedAt: '2026-12-27T19:00:00Z', durationMs: 5000, ran: [{ module: 'auditHttpHeaders', source: 'headers', findings: 0 }], failed: [], skipped: [], report: { chains: [], findings: [] } };
  it('claims "Signed in" only when the login was verified', () => {
    const t = toChat({ ...base, authed: true, authedRequested: true, profile: 'recon-shop' });
    expect(t).toContain('🔓 **Signed in**');
    expect(t).not.toContain('ran as a visitor');
  });
  it('a requested-but-unverified run says it ran as a visitor, and never claims it was signed in', () => {
    const t = toChat({ ...base, authed: false, authedRequested: true, profile: 'recon-shop' });
    expect(t).toContain('no active login was found');
    expect(t).toContain('ran as a visitor');
    expect(t).not.toContain('reached pages a visitor never sees');
  });
  it('a plain anonymous run claims nothing about sign-in', () => {
    const t = toChat(base);
    expect(t).not.toContain('Signed in');
    expect(t).not.toContain('no active login');
  });
});
