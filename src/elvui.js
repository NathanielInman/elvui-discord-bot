// What comes from Tukui and what goes to Discord, with no network in it.

// Discord refuses a message over 2000 characters.
const MESSAGE_LIMIT = 2000;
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

/** A changelog line as Discord text that can't change what comes after it. */
export function tidyLine(line) {
  const indent = line.match(/^\s*/)[0].replace(/\t/g, '    ').length;
  const bullet = /^\s*[*+-]\s+/.test(line);
  let text = line.replace(/^\s*[*+-]\s+/, '').trim();
  text = text.replace(/^(?:>{1,3}|#{1,6}|-#)\s*/, '').replace(/\\+$/, '');
  // A link shows where it goes, and opens nothing by itself.
  text = text.replace(/\[([^\]\n]*)\]\(<?(https?:\/\/[^\s)>]+)>?[^)]*\)/g, '$1 (<$2>)').replace(/\]\(/g, '] (');
  text = text.replace(/`{3,}/g, '');
  // An unclosed mark would run on into the lines below.
  for (const mark of ['`', '||', '~~', '**', '__']) {
    if ((text.split(mark).length - 1) % 2) text = text.split(mark).join('');
  }
  if (text.length > 400) text = `${text.slice(0, 400).replace(/[`|~*_<]+/g, '').trimEnd()}...`;
  return bullet || indent ? `${'  '.repeat(Math.min(3, Math.floor(indent / 4)))}- ${text}` : text;
}

const depth = (line) => line.match(/^ */)[0].length;

/** The Discord message for one or more releases, newest first. Whole lines only, and it says when some are left out. */
export function releaseMessage(version, sections, downloadUrl) {
  const foot = `[Download ElvUI ${version}](${downloadUrl})`;
  const lines = [];
  for (const s of sections) {
    const heading = s.heading.replace(/[`*_~|<>@]/g, '').slice(0, 100).trim();
    lines.push(`### ElvUI ${heading}`, ...s.lines.map(tidyLine).filter((l) => l.replace(/^\s*-\s*/, '')));
  }
  if (!sections.length) lines.push(`### ElvUI Version ${version}`);
  if (!sections.some((s) => s.lines.length)) lines.push(`Changelog: <${ADDON_PAGE}>`);

  const size = (list) => list.join('\n').length;
  if (size([...lines, foot]) <= MESSAGE_LIMIT) return [...lines, foot].join('\n');
  const more = (n) => `*...and ${n} more line${n === 1 ? '' : 's'}: <${ADDON_PAGE}>*`;
  let n = lines.length;
  while (n > 0 && size([...lines.slice(0, n), more(lines.length - n), foot]) > MESSAGE_LIMIT) n--;
  // Don't end on a heading, or on a bullet whose own points were all cut.
  while (n > 1 && (lines[n - 1].startsWith('### ') || (/^\s*- /.test(lines[n]) && depth(lines[n]) > depth(lines[n - 1])))) n--;
  return [...lines.slice(0, n), more(lines.length - n), foot].join('\n');
}

/** The first line and HTTP code of /status. `health` is null before the first check. */
export function verdict(health, now, staleAfter) {
  if (!health) return { code: 503, word: 'Waiting' };
  const last = Date.parse(health.lastOk ?? health.since);
  return !(now - last <= staleAfter) ? { code: 503, word: 'Failing' } : { code: 200, word: 'Online' };
}
