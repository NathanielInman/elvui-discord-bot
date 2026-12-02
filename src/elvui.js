// What comes from Tukui and what goes to Discord, with no network in it.

// Discord refuses a message over 2000 characters.
const MESSAGE_LIMIT = 2000;
const MAX_LINES = 400;
export const ADDON_PAGE = 'https://tukui.org/elvui';

/** A version is part of a file name, a cache key, a link and the message. */
const VERSION = /^[0-9][0-9A-Za-z._-]{0,31}$/;
export const isVersion = (v) => typeof v === 'string' && VERSION.test(v);

/** Whether a link is one of Tukui's own, over HTTPS on the usual port. */
export function isTukui(link) {
  let url;
  try { url = new URL(link); } catch { return false; }
  return url.protocol === 'https:' && url.port === '' && (url.hostname === 'tukui.org' || url.hostname.endsWith('.tukui.org'));
}

/** Structural check of a whole zip buffer: local file header, EOCD, and central directory. */
export function isValidZip(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 22) return false;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== 0x04034b50) return false;
  const min = Math.max(0, bytes.byteLength - 65557);
  let eocd = -1;
  for (let i = bytes.byteLength - 22; i >= min; i--) {
    if (dv.getUint32(i, true) === 0x06054b50 && i + 22 + dv.getUint16(i + 20, true) === bytes.byteLength) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) return false;
  const entries = dv.getUint16(eocd + 10, true);
  const cdSize = dv.getUint32(eocd + 12, true);
  const cdOff = dv.getUint32(eocd + 16, true);
  return entries > 0 && cdSize >= 46 && cdOff >= 30 && cdOff + cdSize <= eocd && dv.getUint32(cdOff, true) === 0x02014b50;
}

/** The version, its date and the download link from Tukui's addon answer, or an error saying what is wrong with it. */
export function parseAddon(data) {
  const version = String(data?.version ?? '').trim();
  if (!isVersion(version)) throw new Error('Tukui sent no usable version');
  if (!isTukui(data.url)) throw new Error('Tukui sent no usable download link');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(data.last_update ?? '') ? data.last_update : '';
  return { version, date, url: new URL(data.url).href };
}

/** The changelog's releases, newest first: { version, heading, lines }. */
export function parseChangelog(text) {
  const out = [];
  for (const section of String(text ?? '').split(/^###(?!#)/m).slice(1)) {
    const [heading = '', ...lines] = section.trim().split(/\r?\n/);
    const version = heading.match(/\d[\w.-]*/)?.[0];
    if (isVersion(version)) out.push({ version, heading: heading.trim(), lines: lines.filter((l) => l.trim()) });
  }
  return out;
}

/**
 * What a check should do, given the version Tukui offers, its changelog and what was posted before.
 *
 * Versions are never compared: ElvUI has gone from 11.372 to 11.38. A version is news when it was
 * not posted and is not older, in the changelog's own order, than one that was.
 *
 *   { do: 'nothing' }  already posted, or older than something posted
 *   { do: 'wait' }     the changelog doesn't know it: a slip, or a release whose changelog is late
 *   { do: 'post', sections, settled }  the releases to announce, newest first, and every version
 *                                      to remember so that none of them is news again
 */
export function plan(version, releases, posted, waited) {
  const known = new Set(posted);
  if (known.has(version)) return { do: 'nothing' };
  const at = releases.findIndex((r) => r.version === version);
  if (at === -1) return waited === version ? { do: 'post', sections: [], settled: [version] } : { do: 'wait' };
  const after = releases.findIndex((r) => known.has(r.version));
  if (after !== -1 && at > after) return { do: 'nothing' };
  // Nothing posted yet, or nothing the changelog still lists: announce this release, not its whole history.
  const end = after === -1 ? at + 1 : after;
  return { do: 'post', sections: releases.slice(at, end), settled: releases.slice(at).map((r) => r.version) };
}

const stripControl = (s) => String(s ?? '').replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '');

const unwrapLinks = (s) => s.replace(
  /\[([^\][\n]*)\]\(<?(https?:\/\/[^\s)>]+)>?[^)\n]*\)/g,
  (_, label, href) => {
    const t = label.trim();
    return t && t !== href ? `${t} (${href})` : href;
  }
);

const escapeDiscord = (s) => {
  const escaped = s.replace(
    /(https?:\/\/[A-Za-z0-9._:/?#@!$&+,;=%-]+)|([\\*_~|`[\]<>])/g,
    (_, url, ch) => (url ? `<${url}>` : `\\${ch}`)
  );
  return escaped.replace(/^(?=#|-#)/, '\\');
};

function sanitizeText(raw) {
  let text = unwrapLinks(raw);
  text = text.replace(/`+/g, '').replace(/\*\*|__|~~|\|\|/g, '');
  return text.replace(/^(?:(?:>{1,3}|#{1,6}|-#)\s*)+/, '').trim();
}

/** A changelog line as Discord text that can't change what comes after it. */
export function tidyLine(line) {
  const raw = stripControl(line).slice(0, 2000);
  const indent = raw.match(/^\s*/)[0].replace(/\t/g, '    ').length;
  const bullet = /^\s*[*+-]\s+/.test(raw);
  let text = sanitizeText(raw.replace(/^\s*[*+-]\s+/, '').trim());
  if (!text) return '';
  if (text.length > 400) text = `${text.slice(0, 400).trimEnd()}...`;
  text = escapeDiscord(text);
  return bullet || indent ? `${'  '.repeat(Math.min(3, Math.floor(indent / 4)))}- ${text}` : text;
}

const depth = (line) => line.match(/^ */)[0].length;

/** The Discord message for one or more releases, newest first. Whole lines only, and it says when some are left out. */
export function releaseMessage(version, sections, downloadUrl) {
  const foot = `[Download ElvUI ${version}](${downloadUrl})`;
  const lines = [];
  let overflow = 0;
  for (const s of sections) {
    const heading = escapeDiscord(sanitizeText(stripControl(s.heading).slice(0, 500)).slice(0, 100).trim());
    if (lines.length < MAX_LINES) lines.push(`### ElvUI ${heading}`);
    else overflow++;
    for (const rawLine of s.lines) {
      if (lines.length >= MAX_LINES) {
        if (stripControl(rawLine).trim()) overflow++;
        continue;
      }
      const cleaned = tidyLine(rawLine);
      if (cleaned.replace(/^\s*-\s*/, '')) lines.push(cleaned);
    }
  }
  if (!sections.length) lines.push(`### ElvUI Version ${escapeDiscord(version)}`);
  if (!sections.some((s) => s.lines.length)) lines.push(`Changelog: <${ADDON_PAGE}>`);

  const cum = [0];
  for (let i = 0; i < lines.length; i++) {
    cum.push(cum[i] + (i > 0 ? 1 : 0) + lines[i].length);
  }
  if (overflow === 0 && cum[lines.length] + 1 + foot.length <= MESSAGE_LIMIT) {
    return [...lines, foot].join('\n');
  }
  const more = (n) => `*...and ${n} more line${n === 1 ? '' : 's'}: <${ADDON_PAGE}>*`;
  const fits = (n) => (n > 0 ? cum[n] + 1 : 0) + more(lines.length - n + overflow).length + 1 + foot.length <= MESSAGE_LIMIT;
  let n = lines.length;
  while (n > 0 && !fits(n)) n--;
  // Don't end on a heading, or on a bullet whose own points were all cut.
  while (n > 1 && (lines[n - 1].startsWith('### ') || (n < lines.length && /^\s*- /.test(lines[n]) && depth(lines[n]) > depth(lines[n - 1])))) n--;
  while (n > 0 && !fits(n)) n--;
  return [...lines.slice(0, n), more(lines.length - n + overflow), foot].join('\n');
}

/** The first line and HTTP code of /status. `health` is null before the first check. */
export function verdict(health, now, staleAfter) {
  if (!health) return { code: 503, word: 'Waiting' };
  if ((health.fails ?? 0) >= 2) return { code: 503, word: 'Failing' };
  const last = Date.parse(health.lastOk ?? health.since);
  return !(now - last <= staleAfter) ? { code: 503, word: 'Failing' } : { code: 200, word: 'Online' };
}
