/*
 * WHAT browser_save_image / browser_save_file MAY KEEP.
 *
 * 2026-12-01: the shelf took pictures only, up to 10 MB, so no video could ever be posted; videos
 * (mp4, webm, mov) were added, up to 64 MB.
 *
 * 2026-12-03, owner: "make it possible to upload all files to not everytime this problem with
 * different files". A notebook for Colab, a PDF, a zip, a CSV for an import form: each was refused as
 * "not a picture or a video", one file type at a time. Now ANY file is kept, up to 64 MB; a picture
 * keeps its own 10 MB limit (it is also shown and imported as an image). One thing is still refused:
 * an address that answers with a web page when no .html file was asked for — that is a login wall or
 * an error page, not the file, and keeping it would upload the wrong thing without a word.
 * A server that labels the file octet-stream is read by its first bytes.
 */
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const VIDEO_MAX_BYTES = 64 * 1024 * 1024;
const FILE_MAX_BYTES = 64 * 1024 * 1024;
const VIDEO_TYPES = ['video/mp4', 'video/webm', 'video/quicktime'];

const sniffImage = (b) => (b[0] === 0x89 && b[1] === 0x50 ? 'image/png' : b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg'
  : b.slice(0, 3).toString() === 'GIF' ? 'image/gif' : b.slice(8, 12).toString() === 'WEBP' ? 'image/webp' : '');
const sniffVideo = (b) => {
  if (b.length >= 12 && b.slice(4, 8).toString() === 'ftyp') return b.slice(8, 10).toString() === 'qt' ? 'video/quicktime' : 'video/mp4';
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  return '';
};
const looksLikeHtml = (b) => /^\s*(<!doctype html|<html[\s>])/i.test(b.slice(0, 512).toString('utf8'));

/** Decide what a fetched file is. Returns { kind, mime } or { status, error } for the route to send.
 *  `name` (optional) is the file name asked for or found; a .html/.htm name allows a web page. */
function keepFile(bytes, mime, { name = '' } = {}) {
  if (!bytes || !bytes.length) return { status: 502, error: 'the file came back empty' };
  let m = String(mime || '').split(';')[0].trim().toLowerCase();
  if (!/^image\//.test(m) && !VIDEO_TYPES.includes(m)) m = sniffImage(bytes) || sniffVideo(bytes) || m;
  if (VIDEO_TYPES.includes(m)) {
    if (bytes.length > VIDEO_MAX_BYTES) return { status: 413, error: 'that video is over 64 MB' };
    return { kind: 'video', mime: m };
  }
  if (/^image\//.test(m)) {
    if (bytes.length > IMAGE_MAX_BYTES) return { status: 413, error: 'that picture is over 10 MB' };
    return { kind: 'image', mime: m };
  }
  const wantsHtml = /\.html?$/i.test(String(name || ''));
  if ((m === 'text/html' || looksLikeHtml(bytes)) && !wantsHtml) {
    return { status: 415, error: 'that address answered with a web page, not a file (a sign-in or error page?) — open it with browser_navigate to see, or give name ending in .html if the page itself is the file' };
  }
  if (bytes.length > FILE_MAX_BYTES) return { status: 413, error: 'that file is over 64 MB' };
  return { kind: 'file', mime: m || 'application/octet-stream' };
}

/** The file's own name: the one asked for, else the server's download name, else the address's last part. */
function fileNameFor({ asked = '', disposition = '', src = '' } = {}) {
  // only the last part of anything path-like, then no characters a file system or a header would choke on
  const clean = (s) => (String(s || '').split(/[\\/]/).pop() || '').replace(/[:*?"<>|\x00-\x1f]+/g, '_').replace(/^[.\s]+/, '').slice(0, 120);
  if (asked) return clean(asked) || null;
  const d = /filename\*=(?:UTF-8'')?([^;]+)|filename="?([^";]+)"?/i.exec(String(disposition || ''));
  if (d) { try { return clean(decodeURIComponent((d[1] || d[2]).trim())) || null; } catch { return clean(d[1] || d[2]) || null; } }
  try {
    const last = decodeURIComponent(new URL(src).pathname.split('/').filter(Boolean).pop() || '');
    return /\.[a-z0-9]{1,8}$/i.test(last) ? clean(last) : null;
  } catch { return null; }
}

module.exports = { keepFile, fileNameFor, sniffImage, sniffVideo, IMAGE_MAX_BYTES, VIDEO_MAX_BYTES, FILE_MAX_BYTES };
