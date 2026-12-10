/**
 * Threads the owner STARTED on someone else's post get the post-watcher treatment: only branches the
 * owner is in count, a reply to the owner waits on them, other people's root comments are not the
 * owner's business there, and the items say whose post it is. Pure: in-memory feed, no browser.
 */
import { describe, it, expect } from 'vitest';
import { ingest, cleanName } from '../src/postWatch.js';

function fakeFeed() {
  const items = {};
  return {
    items,
    upsert(wid, item) { const k = item.url; if (!items[k]) items[k] = { key: k, handled: false, fields: {}, ...item }; return { item: items[k], isNew: true }; },
    mark(wid, key, patch) { Object.assign(items[key], patch); return true; },
    list() { return Object.values(items); },
  };
}
const N = (i, author, text, o = {}) => { const r = o.root !== undefined; return { i, id: String(o.id !== undefined ? o.id : i), cid: r ? String(o.root) : String(i), rid: r ? String(i) : null, isReply: r, author, replyTo: o.to || '', reactedByMe: !!o.reacted, text, when: '1 u', parentId: r ? String(o.root) : null }; };
const theirPost = (nodes) => ({ postId: 'Q', group: 'g', postText: 'Nora: my auth stack is entra + supabase', postAuthor: 'Nora Lind', me: '', nodes });
const cfg = { meName: 'Sam Rivers' };
const item = (feed, author, text) => Object.values(feed.items).find((it) => it.fields.author === author && it.fields.said === text);

describe("threads the owner started on other people's posts", () => {
  it('a reply to the owner\'s comment waits on the owner; the post author\'s and a stranger\'s alike', () => {
    const feed = fakeFeed();
    const out = ingest('w', theirPost([
      N(0, 'Sam Rivers', 'super clean stack'),
      N(1, 'Nora Lind', 'i was so angry at entra lol', { root: 0, to: 'Sam Rivers' }),
      N(2, 'Dennis', 'same here, 7 keys per app', { root: 0, to: 'Sam Rivers' }),
    ]), cfg, feed);
    expect(item(feed, 'Nora Lind', 'i was so angry at entra lol').fields.status).toBe('waiting on you');
    expect(item(feed, 'Dennis', 'same here, 7 keys per app').fields.status).toBe('waiting on you');
    expect(out.filter((e) => e.needsReply).map((e) => e.node.author)).toEqual(['Nora Lind', 'Dennis']);
    const it_ = item(feed, 'Nora Lind', 'i was so angry at entra lol');
    expect(it_.title).toBe("Nora Lind replied to you on Nora Lind's post");
    expect(it_.fields.theirs).toBe(true); expect(it_.fields.postAuthor).toBe('Nora Lind'); expect(it_.fields.postTitle).toMatch(/^Nora Lind: /);
  });

  it('root comments by other people on their post are not the owner\'s; branches without the owner are left out entirely', () => {
    const feed = fakeFeed();
    ingest('w', theirPost([
      N(0, 'Sam Rivers', 'super clean stack'),
      N(1, 'Peter', 'nice post Nora'),
      N(2, 'Nora Lind', 'thanks Peter', { root: 1, to: 'Peter' }),
      N(3, 'Nora Lind', 'glad you like it Sam', { root: 0, to: 'Sam Rivers' }),
    ]), cfg, feed);
    expect(item(feed, 'Peter', 'nice post Nora')).toBeUndefined();
    expect(item(feed, 'Nora Lind', 'thanks Peter')).toBeUndefined();
    expect(item(feed, 'Nora Lind', 'glad you like it Sam').fields.status).toBe('waiting on you');
  });

  it('answered once the owner replies back to that person; the owner\'s own comment is never waiting', () => {
    const feed = fakeFeed();
    ingest('w', theirPost([
      N(0, 'Sam Rivers', 'super clean stack'),
      N(1, 'Nora Lind', 'i was so angry at entra lol', { root: 0, to: 'Sam Rivers' }),
      N(2, 'Sam Rivers', 'haha the policy maze is unreal', { root: 0, to: 'Nora Lind' }),
    ]), cfg, feed);
    expect(item(feed, 'Nora Lind', 'i was so angry at entra lol').fields.status).toBe('answered');
    expect(item(feed, 'Sam Rivers', 'super clean stack').fields.status).toBe('you');
    expect(item(feed, 'Sam Rivers', 'super clean stack').handled).toBe(true);
  });

  it('when the page gives no post author, the discovery\'s list of "their" posts still marks the thread as theirs', () => {
    const feed = fakeFeed();
    ingest('w', { postId: 'R', group: 'g', postText: 'Day 9 of vibe coding a game', postAuthor: '', me: '', nodes: [
      N(0, 'Sam Rivers', 'Looks good, is there a reason for 2d'),
      N(1, 'Leo Park', 'save cost lol', { root: 0, to: 'Sam Rivers' }),
      N(2, 'Someone', 'nice game'),
    ] }, { meName: 'Sam Rivers', theirsIds: ['R'] }, feed);
    const it_ = item(feed, 'Leo Park', 'save cost lol');
    expect(it_.fields.status).toBe('waiting on you'); expect(it_.fields.theirs).toBe(true); expect(it_.title).toBe('Leo Park replied to you on their post');
    expect(it_.fields.postTitle).toBe('Day 9 of vibe coding a game');
    expect(item(feed, 'Someone', 'nice game')).toBeUndefined();   // not the owner's business on their post
  });

  it('a "your post" row wins over a "your comment" row: the owner\'s own post is never theirs', () => {
    const feed = fakeFeed();
    ingest('w', { postId: 'P', group: 'g', postText: 'my post', postAuthor: '', me: '', nodes: [N(0, 'Adam', 'nice'), N(1, 'Sam Rivers', 'thanks', { root: 0, to: 'Adam' })] }, { meName: 'Sam Rivers', theirsIds: ['P'], mineIds: ['P'] }, feed);
    expect(item(feed, 'Adam', 'nice').fields.status).toBe('answered'); expect(item(feed, 'Adam', 'nice').fields.theirs).toBe(false);
  });

  it('with no author and no discovery, an owner who wrote a ROOT comment there is a guest; names lose their time suffix', () => {
    expect(cleanName('Sam Rivers 2 weken geleden')).toBe('Sam Rivers'); expect(cleanName('Tom Bakker about an hour ago')).toBe('Tom Bakker'); expect(cleanName('Finn Mulder')).toBe('Finn Mulder'); expect(cleanName('Nora Lind 3 h')).toBe('Nora Lind');
    const feed = fakeFeed();
    // a stale item from a pass that took the post for the owner's: a stranger's root comment, waiting
    feed.upsert('w', { url: 'https://fb/old', title: 'Sander commented on your post', fields: { postId: 'D', author: 'Lars Visser', said: 'ik snap het', status: 'waiting on you' } });
    ingest('w', { postId: 'D', group: 'g', postText: 'Trap niet in de verkoop praatjes', postAuthor: '', me: '', nodes: [
      N(0, 'Sam Rivers 2 weken geleden', 'goed punt'),
      N(1, 'Tom Bakker 2 weken geleden', 'eens!', { root: 0, to: 'Sam Rivers 2 weken geleden' }),
      N(2, 'Lars Visser', 'ik snap het'),
    ] }, { meName: 'Sam Rivers' }, feed);
    expect(item(feed, 'Tom Bakker', 'eens!').fields.status).toBe('waiting on you'); expect(item(feed, 'Tom Bakker', 'eens!').fields.theirs).toBe(true);
    expect(item(feed, 'Sam Rivers', 'goed punt').fields.status).toBe('you');
    // Sander's root comment is not produced again — only the stale item remains, and it is folded away
    expect(Object.values(feed.items).filter((it) => it.fields.author === 'Lars Visser').map((it) => it.key)).toEqual(['https://fb/old']);
    const stale = feed.items['https://fb/old']; expect(stale.handled).toBe(true); expect(stale.fields.status).toBe('side conversation');
  });

  it('the owner\'s own post still works as before (root comments wait)', () => {
    const feed = fakeFeed();
    ingest('w', { postId: 'P', group: 'g', postText: 'my post', postAuthor: 'Sam Rivers', me: '', nodes: [N(0, 'Adam', 'nice')] }, cfg, feed);
    expect(item(feed, 'Adam', 'nice').fields.status).toBe('waiting on you'); expect(item(feed, 'Adam', 'nice').fields.theirs).toBe(false);
  });
});
