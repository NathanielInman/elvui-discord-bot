import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import worker from './worker.js';

function makeValidZip(payload = '## Title: ElvUI\n') {
  const name = new TextEncoder().encode('ElvUI/ElvUI.toc');
  const data = new TextEncoder().encode(payload);
  const lfhSize = 30 + name.length;
  const cdOffset = lfhSize + data.length;
  const cdSize = 46 + name.length;
  const eocdOffset = cdOffset + cdSize;
  const buf = new Uint8Array(eocdOffset + 22);
  const dv = new DataView(buf.buffer);

  dv.setUint32(0, 0x04034b50, true);
  dv.setUint16(4, 20, true);
  dv.setUint32(18, data.length, true);
  dv.setUint32(22, data.length, true);
  dv.setUint16(26, name.length, true);
  buf.set(name, 30);
  buf.set(data, lfhSize);

  dv.setUint32(cdOffset, 0x02014b50, true);
  dv.setUint16(cdOffset + 4, 20, true);
  dv.setUint16(cdOffset + 6, 20, true);
  dv.setUint32(cdOffset + 20, data.length, true);
  dv.setUint32(cdOffset + 24, data.length, true);
  dv.setUint16(cdOffset + 28, name.length, true);
  buf.set(name, cdOffset + 46);

  dv.setUint32(eocdOffset, 0x06054b50, true);
  dv.setUint16(eocdOffset + 8, 1, true);
  dv.setUint16(eocdOffset + 10, 1, true);
  dv.setUint32(eocdOffset + 12, cdSize, true);
  dv.setUint32(eocdOffset + 16, cdOffset, true);
  return buf;
}

const realNow = Date.now;
const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;
const hadCaches = 'caches' in globalThis;
const realCaches = globalThis.caches;

function createHarness() {
  let timeOffset = 0;
  Date.now = () => realNow() + timeOffset;

  const cacheStore = new Map();
  let cacheMatches = 0;
  const waitUntilQueue = [];

  globalThis.caches = {
    default: {
      async put(reqOrUrl, response) {
        const url = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
        const buf = new Uint8Array(await response.arrayBuffer());
        const cc = response.headers.get('Cache-Control') ?? '';
        const m = /max-age=(\d+)/.exec(cc);
        const expiresAt = m ? Date.now() + Number(m[1]) * 1000 : Infinity;
        cacheStore.set(url, { bytes: buf, headers: new Headers(response.headers), status: response.status, expiresAt });
      },
      async match(reqOrUrl) {
        cacheMatches++;
        const url = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
        const entry = cacheStore.get(url);
        if (!entry) return undefined;
        if (Date.now() >= entry.expiresAt) {
          cacheStore.delete(url);
          return undefined;
        }
        if (reqOrUrl instanceof Request) {
          const inm = reqOrUrl.headers.get('If-None-Match');
          if (inm && inm === entry.headers.get('ETag')) {
            return new Response(null, { status: 304, headers: new Headers(entry.headers) });
          }
          const range = reqOrUrl.headers.get('Range');
          if (range) {
            const m = /^bytes=(\d+)-(\d*)$/.exec(range);
            if (m) {
              const start = Number(m[1]);
              const end = m[2] ? Math.min(Number(m[2]), entry.bytes.byteLength - 1) : entry.bytes.byteLength - 1;
              const slice = entry.bytes.slice(start, end + 1);
              const headers = new Headers(entry.headers);
              headers.set('Content-Range', `bytes ${start}-${end}/${entry.bytes.byteLength}`);
              headers.set('Content-Length', String(slice.byteLength));
              return new Response(slice, { status: 206, headers });
            }
          }
        }
        return new Response(entry.bytes.slice(), { status: entry.status, headers: new Headers(entry.headers) });
      }
    }
  };

  const kvData = new Map();
  const kvOps = [];
  const kv = {
    async get(key) {
      kvOps.push(['get', key]);
      return kvData.get(key) ?? null;
    },
    async put(key, val) {
      kvOps.push(['put', key, val]);
      kvData.set(key, String(val));
    }
  };

  const env = {
    ELVUI_STATE: kv,
    DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/123/abc',
    DOWNLOAD_URL: 'https://theoestudio.com/elvui'
  };

  const ctx = {
    waitUntil(p) {
      waitUntilQueue.push(Promise.resolve(p).catch(() => {}));
    }
  };

  return {
    env,
    ctx,
    kvData,
    kvOps,
    cacheStore,
    get cacheMatches() { return cacheMatches; },
    resetCacheMatches() { cacheMatches = 0; },
    advance(ms) { timeOffset += ms; },
    async flush() {
      while (waitUntilQueue.length) {
        const batch = waitUntilQueue.splice(0, waitUntilQueue.length);
        await Promise.all(batch);
      }
    },
    async callFetch(path, init) {
      const res = await worker.fetch(new Request(`https://theoestudio.com${path}`, init), env, ctx);
      await this.flush();
      return res;
    },
    async runScheduled() {
      let err = null;
      try {
        await worker.scheduled({}, env);
      } catch (e) {
        err = e;
      }
      await this.flush();
      return err;
    }
  };
}

let h;
beforeEach(() => {
  h = createHarness();
});

afterEach(() => {
  Date.now = realNow;
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realSetTimeout;
  if (hadCaches) globalThis.caches = realCaches;
  else delete globalThis.caches;
});

test('#1: missing or failing webhook never posts and never loses a release', async () => {
  const zip = makeValidZip('16.03');
  let posts = 0;
  let webhookStatus = 500;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://discord.com/')) {
      if (init.method === 'POST') {
        posts++;
        return new Response(null, { status: 204 });
      }
      return new Response('err', { status: webhookStatus });
    }
    if (u === 'https://api.tukui.org/v1/addon/elvui') {
      return Response.json({ version: '16.03', last_update: '2026-12-02', url: 'https://api.tukui.org/v1/download/elvui/tok' });
    }
    if (u === 'https://api.tukui.org/v1/changelog/elvui') {
      return new Response('### Version 16.03 [ Dec 2 ]\n* Fixed thing\n');
    }
    if (u === 'https://api.tukui.org/v1/download/elvui/tok') {
      return new Response(zip, { status: 200, headers: { 'Content-Type': 'application/zip', 'Content-Length': String(zip.byteLength) } });
    }
    throw new Error(`unexpected fetch ${u}`);
  };

  // Missing webhook setting
  h.env.DISCORD_WEBHOOK_URL = '';
  const err1 = await h.runScheduled();
  assert.match(err1.message, /DISCORD_WEBHOOK_URL is not set/);
  assert.equal(posts, 0);

  // Failing webhook across two more checks must still not lose the release
  h.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/123/abc';
  await h.runScheduled();
  await h.runScheduled();
  assert.equal(posts, 0);
  const midState = JSON.parse(h.kvData.get('elvui_state') ?? '{}');
  assert.equal(midState.posted, undefined);

  // Once webhook recovers, the release posts cleanly
  webhookStatus = 200;
  globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, Math.min(ms, 1), ...args);
  const errOk = await h.runScheduled();
  assert.equal(errOk, null);
  assert.equal(posts, 1);
  const finalState = JSON.parse(h.kvData.get('elvui_state'));
  assert.deepEqual(finalState.posted, ['16.03']);
});

test('#2: message is built and state re-read before saving pending sending mark, and adversarial lines run fast', async () => {
  const zip = makeValidZip('16.03');
  let postedBody = null;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://discord.com/')) {
      if (init.method === 'POST') {
        postedBody = JSON.parse(init.body);
        return new Response(null, { status: 204 });
      }
      return new Response('ok', { status: 200 });
    }
    if (u === 'https://api.tukui.org/v1/addon/elvui') {
      return Response.json({ version: '16.03', last_update: '2026-12-02', url: 'https://api.tukui.org/v1/download/elvui/tok' });
    }
    if (u === 'https://api.tukui.org/v1/changelog/elvui') {
      return new Response(`### Version 16.03 [ Dec 2 ]\n* ${'['.repeat(20_000)}\n`);
    }
    if (u === 'https://api.tukui.org/v1/download/elvui/tok') {
      return new Response(zip, { status: 200, headers: { 'Content-Type': 'application/zip', 'Content-Length': String(zip.byteLength) } });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, Math.min(ms, 1), ...args);

  const err = await h.runScheduled();
  assert.equal(err, null);
  assert.ok(postedBody.content.length <= 2000);
  // First KV op is initial readState, second is re-read right before pending put
  const stateOps = h.kvOps.filter((op) => op[1] === 'elvui_state').map((op) => op[0]);
  assert.deepEqual(stateOps.slice(0, 3), ['get', 'get', 'put']);
});

test('#4: failing Tukui backs off immediately for cold cache and skips Tukui on warm cache with ?v=', async () => {
  let addonCalls = 0;
  let tukuiFails = true;
  const zip = makeValidZip('16.03');

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === 'https://api.tukui.org/v1/addon/elvui') {
      addonCalls++;
      if (tukuiFails) return new Response('down', { status: 503 });
      return Response.json({ version: '16.03', last_update: '2026-12-02', url: 'https://api.tukui.org/v1/download/elvui/tok' });
    }
    if (u === 'https://api.tukui.org/v1/download/elvui/tok') {
      return new Response(zip, { status: 200, headers: { 'Content-Type': 'application/zip', 'Content-Length': String(zip.byteLength) } });
    }
    throw new Error(`unexpected fetch ${u}`);
  };

  // Cold cache failure triggers 30s backoff
  assert.equal((await h.callFetch('/elvui')).status, 502);
  assert.equal((await h.callFetch('/elvui?v=16.03')).status, 502);
  assert.equal(addonCalls, 1);

  // After 31s backoff expires, Tukui recovers and populates cache
  h.advance(31_000);
  tukuiFails = false;
  assert.equal((await h.callFetch('/elvui')).status, 200);
  assert.equal(addonCalls, 2);

  // Now Tukui fails again: first ?v=16.02 triggers failure backoff, second ?v=16.01 serves warm cache with 0 Tukui calls
  tukuiFails = true;
  const r1 = await h.callFetch('/elvui?v=16.02');
  assert.equal(r1.status, 200);
  const callsAfterFirst = addonCalls;
  const r2 = await h.callFetch('/elvui?v=16.01');
  assert.equal(r2.status, 200);
  assert.equal(addonCalls, callsAfterFirst);
});

test('#5: 25 concurrent cold requests share a single zip download (success and failure) with zero cache polling', async () => {
  const zip = makeValidZip('16.03');
  let zipCalls = 0;
  let shouldFail = false;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === 'https://api.tukui.org/v1/addon/elvui') {
      return Response.json({ version: '16.03', last_update: '2026-12-02', url: 'https://api.tukui.org/v1/download/elvui/tok' });
    }
    if (u === 'https://api.tukui.org/v1/download/elvui/tok') {
      zipCalls++;
      await new Promise((r) => realSetTimeout(r, 800));
      if (shouldFail) return new Response('bad gateway', { status: 502 });
      return new Response(zip, { status: 200, headers: { 'Content-Type': 'application/zip', 'Content-Length': String(zip.byteLength) } });
    }
    throw new Error(`unexpected fetch ${u}`);
  };

  h.resetCacheMatches();
  const responses = await Promise.all(
    Array.from({ length: 25 }, () => worker.fetch(new Request('https://theoestudio.com/elvui'), h.env, h.ctx))
  );
  await h.flush();
  assert.equal(zipCalls, 1);
  for (const res of responses) {
    assert.equal(res.status, 200);
    assert.equal((await res.arrayBuffer()).byteLength, zip.byteLength);
  }
  // Polling reads in-memory state instead of Cache API subrequests (constant 124 regardless of wait length)
  assert.equal(h.cacheMatches, 124);

  // Reset cache and test failure sharing
  h.cacheStore.clear();
  zipCalls = 0;
  shouldFail = true;
  const failResponses = await Promise.all(
    Array.from({ length: 25 }, () => worker.fetch(new Request('https://theoestudio.com/elvui'), h.env, h.ctx))
  );
  await h.flush();
  assert.equal(zipCalls, 1);
  for (const res of failResponses) assert.equal(res.status, 502);
});

test('#6: failed or empty changelog never sets waited and never posts a bare release', async () => {
  const zip = makeValidZip('16.03');
  let posts = 0;
  let changelogBody = null;
  let changelogStatus = 500;

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://discord.com/')) {
      if (init.method === 'POST') {
        posts++;
        return new Response(null, { status: 204 });
      }
      return new Response('ok', { status: 200 });
    }
    if (u === 'https://api.tukui.org/v1/addon/elvui') {
      return Response.json({ version: '16.03', last_update: '2026-12-02', url: 'https://api.tukui.org/v1/download/elvui/tok' });
    }
    if (u === 'https://api.tukui.org/v1/changelog/elvui') {
      return new Response(changelogBody ?? 'err', { status: changelogStatus });
    }
    if (u === 'https://api.tukui.org/v1/download/elvui/tok') {
      return new Response(zip, { status: 200, headers: { 'Content-Type': 'application/zip', 'Content-Length': String(zip.byteLength) } });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, Math.min(ms, 1), ...args);

  // Two checks with 500 changelog and empty HTML changelog
  await h.runScheduled();
  changelogStatus = 200;
  changelogBody = '<html>maintenance</html>';
  await h.runScheduled();
  assert.equal(posts, 0);
  assert.equal(h.kvData.get('elvui_state'), undefined);

  // Once changelog recovers, announces properly
  changelogBody = '### Version 16.03 [ Dec 2 ]\n* Real changelog note\n';
  const err = await h.runScheduled();
  assert.equal(err, null);
  assert.equal(posts, 1);
});

test('#7a and #7b: ?v= rechecks immediately once per minute, and failed new zip falls back to prior cached zip', async () => {
  const zip1603 = makeValidZip('16.03');
  const zip1604 = makeValidZip('16.04');
  let addonCalls = 0;
  let current = '16.03';
  let zip1604Fails = false;

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === 'https://api.tukui.org/v1/addon/elvui') {
      addonCalls++;
      return Response.json({
        version: current,
        last_update: '2026-12-02',
        url: `https://api.tukui.org/v1/download/elvui/${current}`
      });
    }
    if (u === 'https://api.tukui.org/v1/download/elvui/16.03') {
      return new Response(zip1603, { status: 200, headers: { 'Content-Type': 'application/zip', 'Content-Length': String(zip1603.byteLength) } });
    }
    if (u === 'https://api.tukui.org/v1/download/elvui/16.04') {
      if (zip1604Fails) return new Response('fail', { status: 503 });
      return new Response(zip1604, { status: 200, headers: { 'Content-Type': 'application/zip', 'Content-Length': String(zip1604.byteLength) } });
    }
    throw new Error(`unexpected fetch ${u}`);
  };

  // Warm cache with 16.03
  assert.equal((await h.callFetch('/elvui')).status, 200);
  const callsAfterWarm = addonCalls;

  // Immediate spam with ?v=99.99 triggers at most 1 recheck within 60s
  await h.callFetch('/elvui?v=99.99');
  await h.callFetch('/elvui?v=99.98');
  assert.equal(addonCalls, callsAfterWarm + 1);

  // Advance 61s, release 16.04 with failing zip: falls back to 16.03 and keeps version cache at 16.03
  h.advance(61_000);
  current = '16.04';
  zip1604Fails = true;
  const fallbackRes = await h.callFetch('/elvui?v=16.04');
  assert.equal(fallbackRes.status, 200);
  assert.equal(fallbackRes.headers.get('Content-Disposition'), 'attachment; filename="elvui-16.03.zip"');
  const cachedVer = JSON.parse(new TextDecoder().decode(h.cacheStore.get('https://theoestudio.com/elvui?cache=version').bytes));
  assert.equal(cachedVer.version, '16.03');

  // After 31s backoff + 31s recheck window, 16.04 zip recovers and upgrades immediately
  h.advance(62_000);
  zip1604Fails = false;
  const upgraded = await h.callFetch('/elvui?v=16.04');
  assert.equal(upgraded.status, 200);
  assert.equal(upgraded.headers.get('Content-Disposition'), 'attachment; filename="elvui-16.04.zip"');
});

test('#7c: Range requires matching strong If-Range ETag and attaches strong SHA-256 ETag when missing', async () => {
  const zip = makeValidZip('16.03');
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === 'https://api.tukui.org/v1/addon/elvui') {
      return Response.json({ version: '16.03', last_update: '2026-12-02', url: 'https://api.tukui.org/v1/download/elvui/tok' });
    }
    if (u === 'https://api.tukui.org/v1/download/elvui/tok') {
      // Weak ETag must be replaced with a strong generated ETag
      return new Response(zip, { status: 200, headers: { 'Content-Type': 'application/zip', 'Content-Length': String(zip.byteLength), ETag: 'W/"weak"' } });
    }
    throw new Error(`unexpected fetch ${u}`);
  };

  const first = await h.callFetch('/elvui');
  assert.equal(first.status, 200);
  const etag = first.headers.get('ETag');
  assert.match(etag, /^"[0-9a-f]{32}"$/);

  // Range without If-Range -> 200 full zip
  const noIfRange = await h.callFetch('/elvui', { headers: { Range: 'bytes=0-9' } });
  assert.equal(noIfRange.status, 200);
  assert.equal((await noIfRange.arrayBuffer()).byteLength, zip.byteLength);

  // Range with stale If-Range -> 200 full zip
  const staleIfRange = await h.callFetch('/elvui', { headers: { Range: 'bytes=0-9', 'If-Range': '"old"' } });
  assert.equal(staleIfRange.status, 200);

  // Range with matching strong If-Range -> 206 partial content
  const validRange = await h.callFetch('/elvui', { headers: { Range: 'bytes=0-9', 'If-Range': etag } });
  assert.equal(validRange.status, 206);
  assert.equal((await validRange.arrayBuffer()).byteLength, 10);
});

test('#8 and #11: rejects invalid zips, oversized compressed zips, and off-domain redirects', async () => {
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === 'https://api.tukui.org/v1/addon/elvui') {
      return new Response(null, { status: 302, headers: { Location: 'https://evil.example/addon' } });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  assert.equal((await h.callFetch('/elvui')).status, 502);

  // Tiny PK fake zip is rejected by both /elvui and scheduled checkZip
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === 'https://api.tukui.org/v1/addon/elvui') {
      return Response.json({ version: '16.03', last_update: '2026-12-02', url: 'https://api.tukui.org/v1/download/elvui/tok' });
    }
    if (u === 'https://api.tukui.org/v1/changelog/elvui') {
      return new Response('### Version 16.03\n* note\n');
    }
    if (u === 'https://api.tukui.org/v1/download/elvui/tok') {
      return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
        status: 200,
        headers: { 'Content-Type': 'application/zip', 'Content-Length': '4' }
      });
    }
    return new Response('ok', { status: 200 });
  };
  assert.equal((await h.callFetch('/elvui')).status, 502);

  // Compressed response exceeding 20 MB ZIP_LIMIT is aborted
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u === 'https://api.tukui.org/v1/addon/elvui') {
      return Response.json({ version: '16.03', last_update: '2026-12-02', url: 'https://api.tukui.org/v1/download/elvui/big' });
    }
    if (u === 'https://api.tukui.org/v1/download/elvui/big') {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(11_000_000));
          controller.enqueue(new Uint8Array(11_000_000));
          controller.close();
        }
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'application/zip', 'Content-Encoding': 'gzip' }
      });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  h.advance(31_000);
  assert.equal((await h.callFetch('/elvui')).status, 502);
});

test('#12, Smaller B, and Smaller D: concurrent check skip, health read failure preservation, stale /status, thread webhook & 429 cap', async () => {
  const zip = makeValidZip('16.03');
  let posts = 0;
  let lastPostUrl = null;
  let postStatus = 429;
  globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, Math.min(ms, 1), ...args);

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://discord.com/')) {
      if (init.method === 'POST') {
        posts++;
        lastPostUrl = u;
        return new Response('busy', { status: postStatus, headers: { 'Retry-After': '1' } });
      }
      return new Response('ok', { status: 200 });
    }
    if (u === 'https://api.tukui.org/v1/addon/elvui') {
      return Response.json({ version: '16.03', last_update: '2026-12-02', url: 'https://api.tukui.org/v1/download/elvui/tok' });
    }
    if (u === 'https://api.tukui.org/v1/changelog/elvui') {
      return new Response('### Version 16.03 [ Dec 2 ]\n* Note\n');
    }
    if (u === 'https://api.tukui.org/v1/download/elvui/tok') {
      return new Response(zip, { status: 200, headers: { 'Content-Type': 'application/zip', 'Content-Length': String(zip.byteLength) } });
    }
    throw new Error(`unexpected fetch ${u}`);
  };

  // Thread webhook URL appends &wait=true, and 429 stops after 5 retries (6 POSTs) as refused
  h.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/123/abc?thread_id=999';
  const err429 = await h.runScheduled();
  assert.match(err429.message, /answered 429/);
  assert.equal(posts, 6);
  assert.equal(lastPostUrl, 'https://discord.com/api/webhooks/123/abc?thread_id=999&wait=true');
  assert.equal(JSON.parse(h.kvData.get('elvui_state')).pending.outcome, 'refused');

  // Corrupt health KV read during failing check preserves existing health record
  const savedHealth = JSON.stringify({ at: new Date().toISOString(), ok: false, result: null, problems: ['old'], lastOk: '2026-12-01T00:00:00Z', since: '2026-12-01T00:00:00Z', fails: 4 });
  h.kvData.set('elvui_health', savedHealth);
  const origGet = h.env.ELVUI_STATE.get;
  h.env.ELVUI_STATE.get = async (k) => (k === 'elvui_health' ? '{bad-json' : origGet(k));
  await h.runScheduled();
  assert.equal(h.kvData.get('elvui_health'), savedHealth);
  h.env.ELVUI_STATE.get = origGet;

  // Stuck pending 'sending' > 10m marks problem in health (ok: false)
  h.kvData.set('elvui_state', JSON.stringify({
    posted: [],
    pending: { version: '16.03', settled: ['16.03'], at: new Date(Date.now() - 11 * 60_000).toISOString(), outcome: 'sending', unclear: 0 },
    waited: null
  }));
  const stuckErr = await h.runScheduled();
  assert.match(stuckErr.message, /was being posted when a check stopped: counted as sent/);
  const stuckHealth = JSON.parse(h.kvData.get('elvui_health'));
  assert.equal(stuckHealth.ok, false);

  // Stale health.at (>13h) emits explicit problem line on /status
  h.kvData.set('elvui_health', JSON.stringify({
    at: new Date(Date.now() - 14 * 3600_000).toISOString(),
    ok: true,
    result: 'no update',
    problems: [],
    lastOk: new Date(Date.now() - 14 * 3600_000).toISOString(),
    since: new Date(Date.now() - 24 * 3600_000).toISOString(),
    fails: 0
  }));
  const statusRes = await h.callFetch('/status');
  assert.equal(statusRes.status, 503);
  const statusBody = await statusRes.text();
  assert.match(statusBody, /^Failing\n/);
  assert.match(statusBody, /problem: no check has run in 14 hours/);

  // #12: if second readState finds another worker already posted the version, skip POST
  posts = 0;
  postStatus = 204;
  h.kvData.set('elvui_state', JSON.stringify({ posted: [], pending: null, waited: null }));
  let stateReads = 0;
  const origGet2 = h.env.ELVUI_STATE.get;
  h.env.ELVUI_STATE.get = async (k) => {
    if (k === 'elvui_state') {
      stateReads++;
      if (stateReads === 2) return JSON.stringify({ posted: ['16.03'], pending: null, waited: null });
    }
    return origGet2(k);
  };
  const concurrentErr = await h.runScheduled();
  assert.equal(concurrentErr, null);
  assert.equal(posts, 0);
});

test('every cron run beats to the watchdog once, and a failed beat never hides the run\'s own outcome', async () => {
  const calls = [];
  const watchdog = { async fetch(url, init) { calls.push([url, init.method]); return new Response(null, { status: 204 }); } };
  const logged = console.error;
  console.error = () => {};
  try {
    // A check that fails (no KV here) still beats, then fails as before.
    await assert.rejects(worker.scheduled({}, { WATCHDOG: watchdog }), (err) => !/watchdog/.test(String(err)));
    assert.deepEqual(calls, [['https://watchdog/beat/elvui-discord-bot', 'POST']]);
    const broken = { async fetch() { throw new Error('watchdog unreachable'); } };
    await assert.rejects(worker.scheduled({}, { WATCHDOG: broken }), (err) => !/watchdog/.test(String(err)));
  } finally {
    console.error = logged;
  }
});
