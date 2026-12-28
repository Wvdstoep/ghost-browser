/*
 * mcp-capture.test.js (owner 2026-12-28).
 *
 * TEACHER DEMONSTRATIONS ARE TRAINING DATA. When Claude (or the owner) drives the Ghost Browser over the MCP
 * connector, every call used to forward to a session endpoint and record NOTHING — so expert (page → action)
 * pairs, made by a far stronger model than the local student, were thrown away. mcpCapture now writes them as
 * ordinary jobs so the corpus, verifiers and traceset pick them up unchanged.
 *
 * The two ways that capture silently ruins the data, each a test here:
 *   1. a captured decision is written in a tool the student does not have (browser_navigate instead of open),
 *      so training teaches a tool that cannot be called;
 *   2. a captured decision carries no page it was made from, so it is dropped as unsighted — the exact loss
 *      that gutted the old corpus. MCP use reads/looks before it acts, so these turns MUST come out sighted.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import mcpCapture from '../src/mcpCapture.js';
import { turnsOf } from '../src/traceset.js';
import { outcomeOf } from '../src/verify.js';

const sighted = (t) => (t.observed || []).some((o) => o.content || o.marks);

/* Drive one MCP session end to end, as the /mcp handler would after each successful call. */
function drive(sid) {
  mcpCapture.record({ tool: 'browser_open', data: { sessionId: sid, profile: 'recon-shop' }, ok: true, owner: 'alice' });
  mcpCapture.record({ tool: 'browser_navigate', args: { url: 'https://shop.example.com/cart' }, data: { ok: true }, ok: true, owner: 'alice', sessionId: sid });
  mcpCapture.record({ tool: 'browser_read', data: { url: 'https://shop.example.com/cart', content: 'Your cart — 1 item, total €42.00. Proceed to checkout.' }, ok: true, owner: 'alice', sessionId: sid });
  mcpCapture.record({ tool: 'browser_click', args: { index: 7 }, data: { ok: true }, ok: true, owner: 'alice', sessionId: sid });
  mcpCapture.record({ tool: 'browser_analyze', data: { url: 'https://shop.example.com/checkout', title: 'Checkout', elementCount: 1, elements: [{ index: 3, role: 'button', text: 'Pay now' }], summary: '[3] button — "Pay now"' }, ok: true, owner: 'alice', sessionId: sid });
  mcpCapture.record({ tool: 'browser_click', args: { text: 'Pay now' }, data: { ok: true }, ok: true, owner: 'alice', sessionId: sid });
  return mcpCapture._open.get(sid).job;
}

beforeEach(() => { mcpCapture._open.clear(); });

describe('MCP-driven browser runs become training data', () => {
  it('turns a session into a job the agent would have written: owner, a real goal, the mcp role', () => {
    const job = drive('sess-a');
    expect(job.owner).toBe('alice');
    expect(job.role).toBe('mcp');
    expect(job.goal).toMatch(/shop\.example\.com/);     // the host, so turnsOf keeps it (an empty goal drops the job)
    expect(job.status).toBe('done');                    // finished after each step: an unclosed session is not a void "still running"
    expect(job.report).toBeTruthy();
  });

  it('every captured decision is in the STUDENT vocabulary, never a browser_* name', () => {
    const turns = turnsOf(drive('sess-b'));
    const tools = turns.map((t) => t.action.tool);
    expect(tools).toContain('open');
    expect(tools).toContain('click');       // click by index
    expect(tools).toContain('click_text');  // click by text
    for (const name of tools) expect(name.startsWith('browser_')).toBe(false);
  });

  it('a decision carries the page it was made from — the turn comes out SIGHTED', () => {
    const turns = turnsOf(drive('sess-c'));
    const byContent = turns.find((t) => t.action.tool === 'click' && t.action.args.index === 7);
    const byMarks = turns.find((t) => t.action.tool === 'click_text' && t.action.args.text === 'Pay now');
    expect(byContent, 'the index click should exist').toBeTruthy();
    expect(byMarks, 'the text click should exist').toBeTruthy();
    expect(sighted(byContent)).toBe(true);   // a read (page content) preceded it
    expect(sighted(byMarks)).toBe(true);     // an analyze (numbered list) preceded it
    expect(turns.some(sighted)).toBe(true);
    // the numbered list travels in the SAME [N] format the agent's look records (perceive.js)
    const marks = (byMarks.observed || []).map((o) => o.marks).filter(Boolean).join('\n');
    expect(marks).toMatch(/^\[3\] /m);
  });

  it('the captured job is trainable, not void — silver, because there is nothing external to fake as gold', () => {
    const out = outcomeOf(drive('sess-d'));
    expect(out.tier).not.toBe('void');
    expect(out.tier).toBe('silver');
  });

  it('a refused call is never taught', () => {
    const sid = 'sess-e';
    mcpCapture.record({ tool: 'browser_open', data: { sessionId: sid }, ok: true, owner: 'alice' });
    mcpCapture.record({ tool: 'browser_navigate', args: { url: 'https://x.test' }, ok: true, owner: 'alice', sessionId: sid });
    const before = mcpCapture._open.get(sid).job.steps.length;
    mcpCapture.record({ tool: 'browser_click', args: { index: 2 }, ok: false, owner: 'alice', sessionId: sid });  // the call failed
    expect(mcpCapture._open.get(sid).job.steps.length).toBe(before);
  });

  it('closing the session ends its capture', () => {
    const sid = 'sess-f';
    drive(sid);
    expect(mcpCapture._open.has(sid)).toBe(true);
    mcpCapture.record({ tool: 'browser_close', ok: true, owner: 'alice', sessionId: sid });
    expect(mcpCapture._open.has(sid)).toBe(false);
  });

  it('non-browser tools (screenshot, images, console) are not recorded as decisions', () => {
    const sid = 'sess-g';
    drive(sid);
    const n = mcpCapture._open.get(sid).job.steps.filter((s) => s.kind === 'tool').length;
    mcpCapture.record({ tool: 'browser_screenshot', data: 'x', ok: true, owner: 'alice', sessionId: sid });
    mcpCapture.record({ tool: 'browser_images', data: { images: [] }, ok: true, owner: 'alice', sessionId: sid });
    mcpCapture.record({ tool: 'maps_search', data: {}, ok: true, owner: 'alice', sessionId: sid });
    expect(mcpCapture._open.get(sid).job.steps.filter((s) => s.kind === 'tool').length).toBe(n);
  });
});

/*
 * THE REAL ENTRY POINT is the /v1/sessions REST layer (server.js), because the my-app connector drives
 * the browser over HTTP — not through the GB's own /mcp. recordRest maps a REST call to the same capture.
 * subpath is req.path under the /v1/sessions mount.
 */
function driveRest(sid, { isConsole = false, owner = 'alice' } = {}) {
  const R = (method, subpath, reqBody, resBody) => mcpCapture.recordRest({ method, subpath, reqBody, resBody, owner, isConsole });
  R('POST', '/', {}, { sessionId: sid, plan: 'team', reused: false });                                   // open
  R('POST', `/${sid}/navigate`, { url: 'https://shop.example.com/cart' }, { url: 'https://shop.example.com/cart', status: 200, title: 'Cart' });
  R('GET', `/${sid}/content`, {}, { url: 'https://shop.example.com/cart', content: 'Your cart — 1 item, total €42.00. Proceed to checkout.' });
  R('GET', `/${sid}/analyze`, {}, { url: 'https://shop.example.com/checkout', title: 'Checkout', elementCount: 1, elements: [{ index: 3, role: 'button', text: 'Pay now' }], summary: '[3] button — "Pay now"' });
  R('POST', `/${sid}/click`, { text: 'Pay now' }, { clicked: { text: 'Pay now' } });
  return mcpCapture._open.get(sid);
}

describe('REST-layer capture (how the connector actually drives the browser)', () => {
  it('a REST session becomes the same sighted, student-vocabulary job as an MCP one', () => {
    const e = driveRest('rest-a');
    expect(e, 'a job should exist').toBeTruthy();
    expect(e.job.role).toBe('mcp');
    expect(e.job.goal).toMatch(/shop\.example\.com/);
    const turns = turnsOf(e.job);
    const tools = turns.map((t) => t.action.tool);
    expect(tools).toContain('open');
    expect(tools).toContain('click_text');
    for (const n of tools) expect(n.startsWith('browser_')).toBe(false);
    const byTxt = turns.find((t) => t.action.tool === 'click_text' && t.action.args.text === 'Pay now');
    expect(sighted(byTxt)).toBe(true);          // the analyze marks + the read content precede it
    expect(outcomeOf(e.job).tier).toBe('silver');
  });

  it("the owner's own manual console browsing is NOT captured", () => {
    const before = mcpCapture._open.size;
    driveRest('rest-console', { isConsole: true });
    expect(mcpCapture._open.has('rest-console')).toBe(false);
    expect(mcpCapture._open.size).toBe(before);
  });

  it('closing over REST ends the capture', () => {
    const sid = 'rest-b';
    driveRest(sid);
    expect(mcpCapture._open.has(sid)).toBe(true);
    mcpCapture.recordRest({ method: 'DELETE', subpath: `/${sid}`, owner: 'alice' });
    expect(mcpCapture._open.has(sid)).toBe(false);
  });

  it('list/status and other non-action routes are ignored', () => {
    const sid = 'rest-c';
    driveRest(sid);
    const n = mcpCapture._open.get(sid).job.steps.length;
    mcpCapture.recordRest({ method: 'GET', subpath: '/', owner: 'alice' });                 // list
    mcpCapture.recordRest({ method: 'GET', subpath: `/${sid}/status`, owner: 'alice' });    // status
    mcpCapture.recordRest({ method: 'GET', subpath: `/${sid}/screenshot`, owner: 'alice' });// screenshot
    expect(mcpCapture._open.get(sid).job.steps.length).toBe(n);
  });
});
