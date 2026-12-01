/*
 * WHAT browser_save_image MAY KEEP (2026-12-01).
 *
 * The shelf took pictures only, up to 10 MB. Posting a video on a Facebook page needs the video in the
 * page's upload button, and browser_upload_file reads only what browser_save_image kept: a 2.6 MB mp4
 * was refused as "not a picture" and a 26 MB one as "over 10 MB", so no video could ever be posted.
 * A video (mp4, webm, mov) is now kept too, up to 64 MB; a picture keeps its 10 MB limit. Anything
 * else is still refused. A server that labels the file octet-stream is read by its first bytes.
 */
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const VIDEO_MAX_BYTES = 64 * 1024 * 1024;
const VIDEO_TYPES = ['video/mp4', 'video/webm', 'video/quicktime'];

const sniffImage = (b) => (b[0] === 0x89 && b[1] === 0x50 ? 'image/png' : b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg'
  : b.slice(0, 3).toString() === 'GIF' ? 'image/gif' : b.slice(8, 12).toString() === 'WEBP' ? 'image/webp' : '');
const sniffVideo = (b) => {
  if (b.length >= 12 && b.slice(4, 8).toString() === 'ftyp') return b.slice(8, 10).toString() === 'qt' ? 'video/quicktime' : 'video/mp4';
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  return '';
};

/** Decide what a fetched file is. Returns { kind, mime } or { status, error } for the route to send. */
function keepFile(bytes, mime) {
  if (!bytes || !bytes.length) return { status: 502, error: 'the file came back empty' };
  let m = String(mime || '').split(';')[0].trim().toLowerCase();
  if (!/^image\//.test(m) && !VIDEO_TYPES.includes(m)) m = sniffImage(bytes) || sniffVideo(bytes) || m;
  if (VIDEO_TYPES.includes(m)) {
    if (bytes.length > VIDEO_MAX_BYTES) return { status: 413, error: 'that video is over 64 MB' };
    return { kind: 'video', mime: m };
  }
  if (!/^image\//.test(m)) return { status: 415, error: `that is not a picture or a video (${m || 'unknown type'})` };
  if (bytes.length > IMAGE_MAX_BYTES) return { status: 413, error: 'that picture is over 10 MB' };
  return { kind: 'image', mime: m };
}

module.exports = { keepFile, sniffImage, sniffVideo, IMAGE_MAX_BYTES, VIDEO_MAX_BYTES };
