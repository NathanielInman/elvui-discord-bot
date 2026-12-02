// What comes from Tukui and what goes to Discord, with no network in it.

// Discord refuses a message over 2000 characters.
const MESSAGE_LIMIT = 2000;
const ADDON_PAGE = 'https://tukui.org/elvui';

/** The version and download link from Tukui's addon answer, or an error saying what is wrong with it. */
export function parseAddon(data) {
  const version = String(data?.version ?? '').trim();
  // It becomes part of a file name, a cache key and the message.
  if (!/^[0-9][\w.-]{0,31}$/.test(version)) throw new Error(`Tukui sent no usable version: ${JSON.stringify(data?.version)?.slice(0, 80)}`);
  let url = null;
  try { url = new URL(data.url); } catch { /* reported below */ }
  if (url?.protocol !== 'https:' || !(url.hostname === 'tukui.org' || url.hostname.endsWith('.tukui.org'))) {
    throw new Error('Tukui sent no usable download link');
  }
  return { version, url: url.href };
}

/** Whether version a comes after b, number by number: 16.10 is after 16.9. */
export function isNewer(a, b) {
  const parts = (v) => String(v).split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  }
  return false;
}

/** The changelog's section for a version: its heading and lines, or null when it has none. */
export function changelogSection(changelog, version) {
  for (const section of String(changelog ?? '').split(/^###(?!#)/m).slice(1)) {
    const [heading = '', ...lines] = section.trim().split(/\r?\n/);
    if (heading.match(/\d[\w.-]*/)?.[0] !== version) continue;
    return { heading: heading.trim(), lines: lines.map((l) => l.trimEnd()).filter((l) => l.trim()) };
  }
  return null;
}

/** The Discord message for a release. Whole changelog lines only, and it says when some are left out. */
export function releaseMessage(version, changelog, downloadUrl) {
  const section = changelogSection(changelog, version);
  const head = `### ElvUI ${section?.heading || `Version ${version}`}`;
  const foot = `[Download](${downloadUrl})`;
  if (!section?.lines.length) return `${head}\nChangelog: <${ADDON_PAGE}>\n${foot}`.slice(0, MESSAGE_LIMIT);

  const more = (n) => `*...and ${n} more line${n === 1 ? '' : 's'}: <${ADDON_PAGE}>*`;
  const length = (lines) => lines.join('\n').length;
  if (length([head, ...section.lines, foot]) <= MESSAGE_LIMIT) return [head, ...section.lines, foot].join('\n');
  const kept = [];
  for (const line of section.lines) {
    if (length([head, ...kept, line, more(section.lines.length), foot]) > MESSAGE_LIMIT) break;
    kept.push(line);
  }
  return [head, ...kept, more(section.lines.length - kept.length), foot].join('\n').slice(0, MESSAGE_LIMIT);
}
