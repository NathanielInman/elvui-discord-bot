import { ADDON_PAGE, isTukui, isValidZip, isVersion, parseAddon, parseChangelog, plan, releaseMessage, verdict } from './elvui.js';

const TUKUI_ADDON_URL = 'https://api.tukui.org/v1/addon/elvui';
const TUKUI_CHANGELOG_URL = 'https://api.tukui.org/v1/changelog/elvui';
/** { posted: [versions], pending, waited }: what has been announced. */
const KV_STATE_KEY = 'elvui_state';
const KV_HEALTH_KEY = 'elvui_health';
/** Only the last version posted: what earlier versions of this bot kept. */
const KV_VERSION_KEY = 'elvui_version';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const TIMEOUT = 15 * SECOND;
/** How long /elvui trusts the version it last saw, and how soon a link for another version may ask again. */
const VERSION_FRESH = 10 * MINUTE;
const VERSION_RECHECK = MINUTE;
/** How long a zip and the version it belongs to are kept, for days when Tukui is down. */
const KEEP_SECONDS = 3 * 24 * 60 * 60;
/** After Tukui fails, how long /elvui answers so without asking again. */
const FAILED_SECONDS = 30;
const ADDON_LIMIT = 1_000_000;
const CHANGELOG_LIMIT = 2_000_000;
/** The zip is about 3 MB and is held whole in memory, which a Worker has 128 MB of. */
const ZIP_LIMIT = 20_000_000;
/** How long a cold request waits for another that is already fetching the zip. */
const WAIT_FOR_FETCH = 46 * SECOND;
const WAIT_POLL = 200;
/** The check runs every six hours; two missed runs and /status says so. */
const STALE_AFTER = 13 * HOUR;

/** Link previews fetch what they preview: they get a line of text instead of the zip. */
const PREVIEW_BOTS = /Discordbot|Slackbot|facebookexternalhit|Twitterbot|TelegramBot|WhatsApp|SkypeUriPreview|LinkedInBot/i;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, '');
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    if (path === '/status') return status(request, env, ctx);
    if (path === '/elvui') return download(request, url, env, ctx);
    return new Response('Not Found', { status: 404 });
  },

  // Awaited, so a failed check is a failed run in Cloudflare's metrics. The watchdog
  // (the author's own `watchdog` Worker) hears after every run, whatever its outcome, so a
  // cron that stops firing reaches Discord #alerts.
  async scheduled(event, env) {
    try {
      await checkForUpdate(env);
    } finally {
      await beat(env.WATCHDOG);
    }
  }
};

/** One beat to the watchdog through its service binding: never retried and never thrown, so it cannot break the check. */
async function beat(watchdog) {
  if (!watchdog) return;
  try {
    const response = await watchdog.fetch('https://watchdog/beat/elvui-discord-bot', { method: 'POST', signal: AbortSignal.timeout(10 * SECOND) });
    await response.body?.cancel();
    if (response.status !== 204) console.error(JSON.stringify({ msg: 'watchdog beat', status: response.status }));
  } catch (err) {
    console.error(JSON.stringify({ msg: 'watchdog beat', error: message(err) }));
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const message = (err) => String(err?.message ?? err).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200);

/* ---------- Tukui ---------- */

const USER_AGENT = { 'User-Agent': 'elvui-discord-bot (+https://github.com/NathanielInman/elvui-discord-bot)' };

/** Follow up to three hops, ensuring no redirect leaves Tukui. */
async function fetchTukui(url, signal) {
  for (let hop = 0; hop < 3; hop++) {
    if (!isTukui(url)) throw new Error('the link leads away from Tukui');
    const response = await fetch(url, { headers: USER_AGENT, redirect: 'manual', signal });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      const location = response.headers.get('Location');
      if (!location) throw new Error('Tukui redirected without a target');
      url = new URL(location, url).href;
      continue;
    }
    return response;
  }
  throw new Error('Tukui redirected too often');
}

async function readBytes(response, limit, label) {
  if (!response.headers.has('Content-Encoding')) {
    const cl = response.headers.get('Content-Length');
    if (cl !== null && Number(cl) > limit) {
      await response.body?.cancel();
      throw new Error(`${label} is too large: ${cl}`);
    }
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error(`${label} exceeded ${limit} bytes`);
    }
    chunks.push(value);
  }
  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function tukuiText(url, limit) {
  const response = await fetchTukui(url, AbortSignal.timeout(TIMEOUT));
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Tukui answered ${response.status} for ${new URL(url).pathname}`);
  }
  return new TextDecoder().decode(await readBytes(response, limit, new URL(url).pathname));
}

const getAddon = async () => parseAddon(JSON.parse(await tukuiText(TUKUI_ADDON_URL, ADDON_LIMIT)));

/** Download the whole zip, enforce the byte cap even when compressed, and validate zip structure. */
async function fetchVerifiedZip(url, signal) {
  const response = await fetchTukui(url, signal);
  const type = response.headers.get('Content-Type') ?? '';
  if (response.status !== 200 || !/zip|octet-stream/i.test(type)) {
    await response.body?.cancel();
    throw new Error(`Tukui answered ${response.status} ${type.slice(0, 40)} for the zip`);
  }
  const encoded = response.headers.has('Content-Encoding');
  const clHeader = response.headers.get('Content-Length');
  const size = Number(clHeader);
  if (!encoded && !(size > 0 && size <= ZIP_LIMIT)) {
    await response.body?.cancel();
    throw new Error(`the zip's size is not usable: ${clHeader}`);
  }
  const bytes = await readBytes(response, ZIP_LIMIT, 'the zip');
  if (!encoded && bytes.byteLength !== size) throw new Error(`${bytes.byteLength} of the zip's ${size} bytes arrived`);
  if (!isValidZip(bytes)) throw new Error('Tukui sent something that is not a valid zip');
  return { bytes, response };
}

/* ---------- The check ---------- */

async function checkForUpdate(env) {
  const at = new Date().toISOString();
  let before = null;
  let readHealthFailed = false;
  try {
    before = await readHealth(env);
  } catch (err) {
    readHealthFailed = true;
    console.warn('health:', message(err));
  }

  const problems = [];
  let result = null;
  try { result = await announce(env, problems); } catch (err) { problems.push(message(err)); }

  const ok = problems.length === 0;
  if (ok || !readHealthFailed) {
    const health = {
      at, ok, result, problems,
      lastOk: ok ? at : before?.lastOk ?? null,
      since: before?.since ?? at,
      fails: ok ? 0 : (before?.fails ?? 0) + 1
    };
    try {
      await env.ELVUI_STATE.put(KV_HEALTH_KEY, JSON.stringify(health));
    } catch (err) {
      problems.push(`health not saved: ${message(err)}`);
    }
  } else {
    problems.push('health read failed: keeping previous status');
  }
  console.log(JSON.stringify({ result, problems }));
  if (problems.length) throw new Error(problems.join('; '));
}

/** Post what is new. Throws when the check can't go on; `problems` takes what doesn't stop it. */
async function announce(env, problems) {
  const state = await readState(env);
  const addon = await getAddon();
  let webhookOk = true;
  await Promise.all([
    checkWebhook(env).catch((err) => { webhookOk = false; problems.push(message(err)); }),
    checkZip(addon).catch((err) => problems.push(message(err)))
  ]);

  // A post may have gone out without its outcome being saved: it counts as sent, or a failing
  // save would post it again every six hours.
  if (state.pending?.outcome === 'sending') {
    if (Date.now() - Date.parse(state.pending.at) < 10 * MINUTE) return 'another check is posting';
    await settle(env, state, state.pending.settled);
    const note = `${state.pending.version} was being posted when a check stopped: counted as sent`;
    problems.push(note);
    return note;
  }

  let releases = null;
  try {
    const parsed = parseChangelog(await tukuiText(TUKUI_CHANGELOG_URL, CHANGELOG_LIMIT));
    if (!parsed.length) throw new Error('changelog had no releases');
    releases = parsed;
  } catch (err) {
    problems.push(`changelog: ${message(err)}`);
  }
  if (!releases) {
    if (state.posted.includes(addon.version)) return `no update: Tukui has ${addon.version}`;
    return `waiting for changelog: ${addon.version}`;
  }

  const next = plan(addon.version, releases, state.posted, state.waited);
  if (next.do === 'nothing') {
    if (state.waited) await saveState(env, { ...state, waited: null });
    return `no update: Tukui has ${addon.version}`;
  }
  if (next.do === 'wait') {
    await saveState(env, { ...state, waited: addon.version });
    return `${addon.version} is not in the changelog yet: announcing it at the next check`;
  }
  if (!webhookOk) return `waiting for webhook: ${addon.version}`;

  const link = `${env.DOWNLOAD_URL}?v=${encodeURIComponent(addon.version)}`;
  const content = releaseMessage(addon.version, next.sections, link);

  // Read state again just before writing the pending mark to narrow concurrent cron overlap.
  const latest = await readState(env);
  if (latest.pending?.outcome === 'sending' && Date.now() - Date.parse(latest.pending.at) < 10 * MINUTE) {
    return 'another check is posting';
  }
  if (latest.posted.includes(addon.version)) return `no update: Tukui has ${addon.version}`;

  const unclear = latest.pending?.version === addon.version ? latest.pending.unclear ?? 0 : 0;
  const pending = { version: addon.version, settled: next.settled, at: new Date().toISOString(), outcome: 'sending', unclear };
  await saveState(env, { ...latest, pending });
  const sent = await postToDiscord(env, content);

  if (sent.outcome === 'sent') {
    await settle(env, latest, next.settled);
    return `posted ${addon.version}`;
  }
  // Refused is tried again every check. Unclear (Discord may have posted it) is tried once more, then counted as sent.
  if (sent.outcome === 'unclear' && unclear >= 1) {
    await settle(env, latest, next.settled);
    throw new Error(`Discord's answer for ${addon.version} was unclear twice (${sent.why}): counted as sent`);
  }
  await saveState(env, { ...latest, pending: { ...pending, outcome: sent.outcome, unclear: unclear + (sent.outcome === 'unclear' ? 1 : 0) } });
  throw new Error(`Discord: ${sent.why}`);
}

/** Read what was posted. A failed or unreadable read stops the check: guessing here means posting twice. */
async function readState(env) {
  const raw = await env.ELVUI_STATE.get(KV_STATE_KEY);
  if (raw) {
    const state = JSON.parse(raw);
    if (!Array.isArray(state.posted)) throw new Error('the stored state is unreadable');
    return state;
  }
  const last = await env.ELVUI_STATE.get(KV_VERSION_KEY);
  return { posted: last ? [last] : [], pending: null, waited: null };
}

async function saveState(env, state) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await env.ELVUI_STATE.put(KV_STATE_KEY, JSON.stringify(state));
    } catch (err) {
      if (attempt === 3) throw new Error(`state not saved: ${message(err)}`);
      // KV takes one write a second to a key.
      await sleep(attempt * 1500);
    }
  }
}

async function settle(env, state, settled) {
  const posted = [...new Set([...settled, ...state.posted])].slice(0, 2000);
  // KV takes one write a second to a key, and the pending mark was just written.
  await sleep(1100);
  await saveState(env, { posted, pending: null, waited: null });
  await env.ELVUI_STATE.put(KV_VERSION_KEY, settled[0]).catch((err) => console.warn('last version:', message(err)));
}

function webhookUrl(env) {
  if (!env.DISCORD_WEBHOOK_URL) throw new Error('DISCORD_WEBHOOK_URL is not set');
  let url;
  try { url = new URL(env.DISCORD_WEBHOOK_URL); } catch { throw new Error('DISCORD_WEBHOOK_URL is invalid'); }
  if (url.protocol !== 'https:') throw new Error('DISCORD_WEBHOOK_URL must use https');
  return url;
}

/** A webhook answers a GET without posting anything: a deleted one is noticed now, not at the next release. */
async function checkWebhook(env) {
  const url = webhookUrl(env);
  let status;
  try {
    const response = await fetch(url.href, { signal: AbortSignal.timeout(TIMEOUT) });
    status = response.status;
    await response.body?.cancel();
  } catch {
    // Never the error itself: it can quote the webhook's address.
    throw new Error('the Discord webhook could not be reached');
  }
  if (status !== 200) throw new Error(`the Discord webhook answered ${status}`);
}

async function checkZip({ url }) {
  await fetchVerifiedZip(url, AbortSignal.timeout(2 * TIMEOUT));
}

/** { outcome: 'sent' | 'refused' | 'unclear', why }. Only "too busy" is tried again at once: anything else may have been posted. */
async function postToDiscord(env, content) {
  const url = webhookUrl(env);
  url.searchParams.set('wait', 'true');
  for (let attempt = 0, waited = 0; ; attempt++) {
    let response;
    try {
      // The changelog is someone else's text: it can't ping anyone. No preview of the download link.
      response = await fetch(url.href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, allowed_mentions: { parse: [] }, flags: 4 }),
        signal: AbortSignal.timeout(TIMEOUT)
      });
    } catch {
      return { outcome: 'unclear', why: 'no answer' };
    }
    const wait = Math.max(1, Number(response.headers.get('Retry-After')) || 2);
    await response.body?.cancel();
    if (response.ok) return { outcome: 'sent' };
    if (response.status >= 500) return { outcome: 'unclear', why: `answered ${response.status}` };
    if (response.status !== 429 || attempt >= 5 || waited + wait > 120) return { outcome: 'refused', why: `answered ${response.status}` };
    waited += wait;
    await sleep(wait * SECOND);
  }
}

/* ---------- /elvui ---------- */

// One origin for every key, whatever port or host was asked. Cloudflare's redirect rules apply to
// cache keys too: on a path the domain redirects, a put works and the match never finds it.
const cacheKey = (env, path, name) => new Request(new URL(`${path}?cache=${encodeURIComponent(name)}`, env.DOWNLOAD_URL).href);
const zipKey = (env, { version, date }) => cacheKey(env, '/elvui', `${version}@${date}.zip`);
const markFailed = (ctx, failedKey) => ctx.waitUntil(
  caches.default.put(failedKey, new Response('x', { headers: { 'Cache-Control': `public, max-age=${FAILED_SECONDS}` } }))
    .catch((err) => console.warn('caching failure mark:', message(err)))
);
const saveVersion = (ctx, versionKey, release) => ctx.waitUntil(
  caches.default.put(versionKey, Response.json(release, { headers: { 'Cache-Control': `public, max-age=${KEEP_SECONDS}` } }))
    .catch((err) => console.warn('caching version:', message(err)))
);

async function strongEtag(raw, bytes) {
  if (raw && /^"[^"]+"$/.test(raw.trim())) return raw.trim();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
  return `"${hex}"`;
}

/** Tukui ties its links to the address that asked, so the zip has to pass through here. */
async function download(request, url, env, ctx) {
  if (PREVIEW_BOTS.test(request.headers.get('User-Agent') ?? '')) {
    return new Response('ElvUI download', { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Robots-Tag': 'noindex' } });
  }
  const versionKey = cacheKey(env, '/elvui', 'version');
  const failedKey = cacheKey(env, '/elvui', 'failed');
  let fallback = null;
  try {
    const current = await currentRelease(env, ctx, url.searchParams.get('v'), versionKey, failedKey);
    fallback = current.fallback;
    const cached = await cachedZip(request, env, current.release);
    if (cached) {
      if (current.saveVersionNeeded) {
        saveVersion(ctx, versionKey, { version: current.release.version, date: current.release.date, at: Date.now(), recheckedAt: 0 });
      }
      return cached;
    }
    if (await caches.default.match(failedKey)) {
      if (fallback) {
        const old = await cachedZip(request, env, fallback);
        if (old) return old;
      }
      throw new Error('Tukui failed a moment ago');
    }
    return await fetchOrWaitZip(request, env, ctx, current.release, versionKey);
  } catch (err) {
    console.error('download:', message(err));
    if (!/a moment ago/.test(message(err))) markFailed(ctx, failedKey);
    if (fallback) {
      const old = await cachedZip(request, env, fallback);
      if (old) return old;
    }
    return new Response(`Tukui isn't answering right now. Try again in a minute, or get ElvUI from ${ADDON_PAGE}\n`, {
      status: 502,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '60' }
    });
  }
}

/**
 * The current release: from the cache while fresh, from Tukui (with its link) after, from the cache
 * again if Tukui fails. A link for another version may recheck immediately, at most once per minute.
 */
async function currentRelease(env, ctx, wanted, versionKey, failedKey) {
  const hit = await caches.default.match(versionKey);
  const seen = hit ? await hit.json() : null;
  const fresh = Boolean(seen && Date.now() - seen.at < VERSION_FRESH);
  const mismatch = isVersion(wanted) && wanted !== seen?.version;
  const recheckBlocked = Boolean(seen && Date.now() - (seen.recheckedAt ?? 0) < VERSION_RECHECK);
  if (fresh && (!mismatch || recheckBlocked)) {
    return { release: { version: seen.version, date: seen.date }, fallback: null, saveVersionNeeded: false };
  }

  if (await caches.default.match(failedKey)) {
    if (seen) return { release: { version: seen.version, date: seen.date }, fallback: null, saveVersionNeeded: false };
    throw new Error('Tukui failed a moment ago');
  }

  try {
    const addon = await getAddon();
    if (seen && addon.version === seen.version && addon.date === seen.date) {
      saveVersion(ctx, versionKey, {
        version: addon.version,
        date: addon.date,
        at: Date.now(),
        recheckedAt: mismatch ? Date.now() : (seen.recheckedAt ?? 0)
      });
      return { release: addon, fallback: null, saveVersionNeeded: false };
    }
    // Keep the previous version in cache until the new zip has been verified and cached.
    return {
      release: addon,
      fallback: seen ? { version: seen.version, date: seen.date } : null,
      saveVersionNeeded: true
    };
  } catch (err) {
    markFailed(ctx, failedKey);
    if (!seen) throw err;
    console.warn('using the cached version:', message(err));
    return { release: { version: seen.version, date: seen.date }, fallback: null, saveVersionNeeded: false };
  }
}

/** The cached zip, answering HEAD, ranges (with matching If-Range) and If-None-Match, or null. */
async function cachedZip(request, env, release) {
  const key = zipKey(env, release);
  const headers = new Headers();
  if (request.headers.has('If-None-Match')) headers.set('If-None-Match', request.headers.get('If-None-Match'));
  if (request.method === 'GET' && request.headers.has('Range')) {
    // A download resumed across releases must start again, or it becomes two zips in one file.
    const condition = request.headers.get('If-Range');
    if (condition) {
      const whole = await caches.default.match(key);
      await whole?.body?.cancel();
      const etag = whole?.headers.get('ETag');
      if (etag && condition === etag) headers.set('Range', request.headers.get('Range'));
    }
  }
  const hit = await caches.default.match(new Request(key, { headers }));
  if (!hit) return null;
  const body = request.method === 'HEAD' ? (await hit.body?.cancel(), null) : hit.body;
  const out = new Response(body, hit);
  out.headers.set('Cache-Control', 'no-cache');
  return out;
}

/** Zips being fetched by this isolate: others poll in-memory state instead of hitting Tukui or Cache API. */
const fetching = new Map();

async function fetchOrWaitZip(request, env, ctx, release, versionKey) {
  const name = zipKey(env, release).url;
  const inflight = fetching.get(name);
  if (inflight) {
    const deadline = Math.min(inflight.started + WAIT_FOR_FETCH, Date.now() + WAIT_FOR_FETCH);
    while (!inflight.done && Date.now() < deadline) await sleep(WAIT_POLL);
    if (inflight.failed) throw new Error('Tukui failed a moment ago');
    const hit = await cachedZip(request, env, inflight.release ?? release);
    if (hit) return hit;
    throw new Error(inflight.done ? 'Tukui failed a moment ago' : 'Tukui took too long to send the zip');
  }

  const entry = { started: Date.now(), done: false, failed: false, release: null };
  fetching.set(name, entry);
  // Kept going if the person asking leaves, so the next one finds it cached.
  const work = loadZip(env, release, versionKey)
    .then((res) => { entry.release = res.release; return res; })
    .catch((err) => { entry.failed = true; throw err; })
    .finally(() => { entry.done = true; fetching.delete(name); });
  ctx.waitUntil(work.catch(() => {}));
  const { bytes, headers } = await work;
  return new Response(request.method === 'HEAD' ? null : bytes, {
    headers: { ...headers, 'Content-Length': String(bytes.byteLength), 'Cache-Control': 'no-cache' }
  });
}

/** The whole zip, checked, and cached. Nothing that is cut short or isn't a zip gets any further. */
async function loadZip(env, release, versionKey) {
  // A release that came from the cache has no link, and links expire: ask for one.
  const addon = release.url ? release : await getAddon();
  const { bytes, response } = await fetchVerifiedZip(addon.url, AbortSignal.timeout(2 * TIMEOUT));
  const etag = await strongEtag(response.headers.get('ETag'), bytes);

  const headers = {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="elvui-${addon.version}.zip"`,
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex',
    ETag: etag
  };
  await caches.default.put(zipKey(env, addon), new Response(bytes, {
    headers: { ...headers, 'Content-Length': String(bytes.byteLength), 'Cache-Control': `public, max-age=${KEEP_SECONDS}` }
  })).catch((err) => console.warn('caching the zip:', message(err)));

  const resolved = { version: addon.version, date: addon.date };
  await caches.default.put(versionKey, Response.json({ ...resolved, at: Date.now(), recheckedAt: 0 }, {
    headers: { 'Cache-Control': `public, max-age=${KEEP_SECONDS}` }
  })).catch((err) => console.warn('caching version:', message(err)));

  return { bytes, headers, release: resolved };
}

/* ---------- /status ---------- */

/** The last check, null before the first. Throws when storage can't be read: that is not the same thing. */
async function readHealth(env) {
  const raw = await env.ELVUI_STATE.get(KV_HEALTH_KEY);
  return raw ? JSON.parse(raw) : null;
}

// Kept for a minute, so asking often doesn't spend KV reads. Never kept by whoever asks.
async function status(request, env, ctx) {
  const key = cacheKey(env, '/status', 'status');
  const hit = await caches.default.match(key);
  let answer = hit ? await hit.json() : null;
  if (!answer) {
    answer = await describe(env);
    ctx.waitUntil(
      caches.default.put(key, Response.json(answer, { headers: { 'Cache-Control': 'public, max-age=60' } }))
        .catch((err) => console.warn('caching status:', message(err)))
    );
  }
  return new Response(request.method === 'HEAD' ? null : answer.body, {
    status: answer.code,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

async function describe(env) {
  let health;
  try {
    health = await readHealth(env);
  } catch {
    return { code: 503, body: 'Failing\nthe stored state could not be read\n' };
  }
  const now = Date.now();
  const { code, word } = verdict(health, now, STALE_AFTER);
  const lines = [word];
  if (!health) lines.push('no check recorded yet: the first runs within six hours of deploying');
  else {
    lines.push(`last check ${health.at}: ${health.result ?? 'stopped early'}`);
    for (const problem of health.problems ?? []) lines.push(`problem: ${problem}`);
    const age = now - Date.parse(health.at);
    if (Number.isFinite(age) && age > STALE_AFTER) {
      lines.push(`problem: no check has run in ${Math.round(age / HOUR)} hours`);
    }
    if (!health.ok) lines.push(`failed ${health.fails} in a row, last success ${health.lastOk ?? 'never'}`);
  }
  return { code, body: `${lines.join('\n')}\n` };
}
