import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isValidZip, parseChangelog, releaseMessage, tidyLine, verdict } from './elvui.js';

function makeValidZip(comment = '') {
  const name = new TextEncoder().encode('ElvUI/ElvUI.toc');
  const data = new TextEncoder().encode('## Title: ElvUI\n');
  const cmt = new TextEncoder().encode(comment);
  const lfhSize = 30 + name.length;
  const cdOffset = lfhSize + data.length;
  const cdSize = 46 + name.length;
  const eocdOffset = cdOffset + cdSize;
  const buf = new Uint8Array(eocdOffset + 22 + cmt.length);
  const dv = new DataView(buf.buffer);

  // Local file header
  dv.setUint32(0, 0x04034b50, true);
  dv.setUint16(4, 20, true);
  dv.setUint32(18, data.length, true);
  dv.setUint32(22, data.length, true);
  dv.setUint16(26, name.length, true);
  buf.set(name, 30);
  buf.set(data, lfhSize);

  // Central directory header
  dv.setUint32(cdOffset, 0x02014b50, true);
  dv.setUint16(cdOffset + 4, 20, true);
  dv.setUint16(cdOffset + 6, 20, true);
  dv.setUint32(cdOffset + 20, data.length, true);
  dv.setUint32(cdOffset + 24, data.length, true);
  dv.setUint16(cdOffset + 28, name.length, true);
  buf.set(name, cdOffset + 46);

  // End of central directory
  dv.setUint32(eocdOffset, 0x06054b50, true);
  dv.setUint16(eocdOffset + 8, 1, true);
  dv.setUint16(eocdOffset + 10, 1, true);
  dv.setUint32(eocdOffset + 12, cdSize, true);
  dv.setUint32(eocdOffset + 16, cdOffset, true);
  dv.setUint16(eocdOffset + 20, cmt.length, true);
  buf.set(cmt, eocdOffset + 22);
  return buf;
}

test('isValidZip validates structural headers and rejects malformed buffers', () => {
  const valid = makeValidZip();
  assert.equal(isValidZip(valid), true);
  assert.equal(isValidZip(makeValidZip('release 16.03')), true);

  assert.equal(isValidZip(new Uint8Array([0x50, 0x4b])), false);
  assert.equal(isValidZip(valid.slice(0, valid.length - 5)), false);
  assert.equal(isValidZip('not bytes'), false);

  // Zero-entry zip
  const zeroEntries = valid.slice();
  const dvZero = new DataView(zeroEntries.buffer);
  const eocdAt = zeroEntries.length - 22;
  dvZero.setUint16(eocdAt + 8, 0, true);
  dvZero.setUint16(eocdAt + 10, 0, true);
  assert.equal(isValidZip(zeroEntries), false);

  // Corrupted central directory magic
  const badCd = valid.slice();
  const dvCd = new DataView(badCd.buffer);
  const cdOff = dvCd.getUint32(eocdAt + 16, true);
  dvCd.setUint32(cdOff, 0xdeadbeef, true);
  assert.equal(isValidZip(badCd), false);

  // Corrupted local file header magic
  const badLfh = valid.slice();
  badLfh[0] = 0x00;
  assert.equal(isValidZip(badLfh), false);
});

test('tidyLine and releaseMessage prevent hidden links, formatting bleed, and control chars', () => {
  const splitLink = tidyLine('*   [x]**(https://evil.com)');
  assert.equal(splitLink, '- \\[x\\](<https://evil.com>)');
  assert.doesNotMatch(splitLink, /(^|[^\\])\]\(/);

  const nestedLink = tidyLine('*   [[a]](https://evil.com)');
  assert.doesNotMatch(nestedLink, /(^|[^\\])\]\(/);

  const chainedPrefixes = tidyLine('**> >>> ### -# [evil]**(https://evil.com)');
  assert.equal(chainedPrefixes, '\\[evil\\](<https://evil.com>)');

  const unclosedMarks = tidyLine('*   _unclosed *bold `code ~~strike ||spoiler');
  assert.equal(unclosedMarks, '- \\_unclosed \\*bold code strike spoiler');

  // Real ElvUI changelog formatting remains legible and safe
  assert.equal(tidyLine('*   **Chat:** Fixed editbox.'), '- Chat: Fixed editbox.');
  assert.equal(tidyLine('*   Support for CUSTOM_CLASS_COLORS directly.'), '- Support for CUSTOM\\_CLASS\\_COLORS directly.');
  assert.equal(
    tidyLine('*   See [the post](https://www.tukui.org/news.php).'),
    '- See the post (<https://www.tukui.org/news.php>).'
  );
  assert.equal(tidyLine('*   Bad\x1b[31m\u202eText'), '- Bad\\[31mText');

  const msg = releaseMessage('16.03', [
    {
      heading: 'Version 16.03 [click](https://evil.com) [x]**(https://evil.com)',
      lines: ['*   Normal line']
    }
  ], 'https://theoestudio.com/elvui?v=16.03');
  const bodyWithoutFooter = msg.split('\n').slice(0, -1).join('\n');
  assert.doesNotMatch(bodyWithoutFooter, /(^|[^\\])\]\(/);
  assert.match(msg, /\[Download ElvUI 16\.03\]\(https:\/\/theoestudio\.com\/elvui\?v=16\.03\)$/);
});

test('tidyLine and releaseMessage handle adversarial sizes linearly within 2000 chars', () => {
  const start = performance.now();
  const brackets = '['.repeat(20_000);
  const cleaned = tidyLine(`*   ${brackets}`);
  assert.ok(cleaned.length <= 900);

  const hugeSection = {
    heading: 'Version 16.03',
    lines: Array.from({ length: 2000 }, (_, i) => `*   Change item ${i} with enough text to test truncation`)
  };
  const msg = releaseMessage('16.03', [hugeSection], 'https://theoestudio.com/elvui?v=16.03');
  const elapsed = performance.now() - start;

  assert.ok(elapsed < 100, `expected <100ms, got ${elapsed.toFixed(1)}ms`);
  assert.ok(msg.length <= 2000, `length was ${msg.length}`);
  assert.match(msg, /\*\.\.\.and \d+ more lines: <https:\/\/tukui\.org\/elvui>\*/);
});

test('verdict reports Waiting, Online, and Failing on consecutive failures or staleness', () => {
  const now = Date.parse('2026-12-02T12:00:00Z');
  const staleAfter = 13 * 60 * 60 * 1000;

  assert.deepEqual(verdict(null, now, staleAfter), { code: 503, word: 'Waiting' });
  assert.deepEqual(verdict({ fails: 0, lastOk: '2026-12-02T06:00:00Z' }, now, staleAfter), { code: 200, word: 'Online' });
  assert.deepEqual(verdict({ fails: 1, lastOk: '2026-12-02T06:00:00Z' }, now, staleAfter), { code: 200, word: 'Online' });
  assert.deepEqual(verdict({ fails: 2, lastOk: '2026-12-02T00:00:00Z' }, now, staleAfter), { code: 503, word: 'Failing' });
  assert.deepEqual(verdict({ fails: 0, lastOk: '2026-12-01T22:00:00Z' }, now, staleAfter), { code: 503, word: 'Failing' });
});

test('parseChangelog ignores subheadings beyond level 3 and parses releases', () => {
  const parsed = parseChangelog('### Version 16.03 [ Dec 1 ]\n* One\n#### Subheading\n* Two\n');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].version, '16.03');
  assert.deepEqual(parsed[0].lines, ['* One', '#### Subheading', '* Two']);
});
