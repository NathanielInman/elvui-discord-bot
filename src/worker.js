import { isNewer, parseAddon, releaseMessage } from './elvui.js';

const TUKUI_ADDON_URL = 'https://api.tukui.org/v1/addon/elvui';
const TUKUI_CHANGELOG_URL = 'https://api.tukui.org/v1/changelog/elvui';
const KV_VERSION_KEY = 'elvui_version';
const KV_HEALTH_KEY = 'elvui_health';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TIMEOUT = 15_000;
/** How long /elvui trusts the version it last saw before asking Tukui again. */
const VERSION_FRESH = 10 * MINUTE;
/** How long a zip stays cached, and how old a version may be when Tukui doesn't answer. */
const ZIP_SECONDS = 6 * 60 * 60;
/** The zip is about 3 MB. Anything past this is passed on without being cached. */
const CACHE_LIMIT = 25_000_000;
/** The check runs every six hours; two missed runs and /status says so. */
const STALE_AFTER = 13 * HOUR;

/** Link previews fetch what they preview: they get a line of text instead of the zip. */
const PREVIEW_BOTS = /Discordbot|Slackbot|facebookexternalhit|Twitterbot|TelegramBot|WhatsApp|SkypeUriPreview|LinkedInBot/i;

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    if (pathname === '/status') return status(request, env, ctx);
    if (pathname === '/elvui') return download(request, ctx);
    return new Response('Not Found', { status: 404 });
  },

  // Awaited, so a failed check is a failed run in Cloudflare's metrics.
  async scheduled(event, env) {
    await checkForUpdate(env);
  }
};

async function tukui(url) {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'elvui-discord-bot (+https://github.com/NathanielInman/elvui-discord-bot)' },
    signal: AbortSignal.timeout(TIMEOUT)
  });
  if (!response.ok) throw new Error(`Tukui answered ${response.status} for ${url}`);
  return response;
}

const getAddon = async () => parseAddon(await (await tukui(TUKUI_ADDON_URL)).json());

/* ---------- The check ---------- */

async function checkForUpdate(env) {
  const at = new Date().toISOString();
  const before = await readHealth(env);
  try {
    const result = await announce(env);
    await env.ELVUI_STATE.put(KV_HEALTH_KEY, JSON.stringify({ at, ok: true, lastOk: at, fails: 0, result }));
    console.log(result);
  } catch (err) {
    const error = String(err?.message ?? err).slice(0, 300);
    await env.ELVUI_STATE.put(KV_HEALTH_KEY, JSON.stringify({ at, ok: false, lastOk: before?.lastOk ?? null, fails: (before?.fails ?? 0) + 1, error }));
    throw err;
  }
}

async function announce(env) {
  const { version } = await getAddon();
  const stored = await env.ELVUI_STATE.get(KV_VERSION_KEY);
  // An older version than the one posted is Tukui answering from a stale copy, not a release.
  if (stored && !isNewer(version, stored)) return `no update: Tukui has ${version}, posted ${stored}`;

  // A release is worth announcing even when its changelog can't be read.
  let changelog = '';
  try {
    changelog = await (await tukui(TUKUI_CHANGELOG_URL)).text();
  } catch (err) {
    console.warn('changelog:', err.message);
  }
  await postToDiscord(env, releaseMessage(version, changelog, env.DOWNLOAD_URL));
  await env.ELVUI_STATE.put(KV_VERSION_KEY, version);
  return `posted ${version}`;
}

async function postToDiscord(env, content) {
  for (let attempt = 1; ; attempt++) {
    // The changelog is someone else's text: it can't ping anyone. No preview of the download link.
    const response = await fetch(`${env.DISCORD_WEBHOOK_URL}?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, allowed_mentions: { parse: [] }, flags: 4 }),
      signal: AbortSignal.timeout(TIMEOUT)
    });
    if (response.ok) return;
    const busy = response.status === 429 || response.status >= 500;
    if (!busy || attempt === 3) throw new Error(`Discord webhook failed: ${response.status}`);
    const wait = Number(response.headers.get('Retry-After')) || attempt * 2;
    await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 20) * 1000));
  }
}

/* ---------- /elvui ---------- */

// Cloudflare's redirect rules apply to cache keys too: on any path but /elvui and /status, which the
// domain's redirect leaves alone, a put works and the match never finds it.
const cacheKey = (request, name) => new Request(new URL(`/elvui?cache=${name}`, request.url).href);

const zipHeaders = (version) => ({
  'Content-Type': 'application/zip',
  'Content-Disposition': `attachment; filename="elvui-${version}.zip"`,
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex'
});

// Tukui's link only works for the address that asked for it, so the zip has to pass through here.
async function download(request, ctx) {
  try {
    if (PREVIEW_BOTS.test(request.headers.get('User-Agent') ?? '')) {
      return new Response('ElvUI download', { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Robots-Tag': 'noindex' } });
    }
    const { version, url } = await currentVersion(request, ctx);
    const cached = await cachedZip(request, version);
    if (cached) return cached;
    if (request.method === 'HEAD') return new Response(null, { headers: zipHeaders(version) });
    // The version came from the cache but its zip is gone, so its link is too: ask again.
    const addon = url ? { version, url } : await getAddon();
    return await freshZip(request, ctx, addon);
  } catch (err) {
    console.error('download:', err);
    return new Response("Tukui isn't answering right now. Try again in a few minutes, or get ElvUI from https://tukui.org/elvui\n", {
      status: 502,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '120' }
    });
  }
}

/** The current version: from the cache while fresh, from Tukui (with its link) after, from the cache again if Tukui fails. */
async function currentVersion(request, ctx) {
  const key = cacheKey(request, 'version');
  const hit = await caches.default.match(key);
  const seen = hit ? await hit.json() : null;
  if (seen && Date.now() - seen.at < VERSION_FRESH) return { version: seen.version, url: null };
  try {
    const addon = await getAddon();
    ctx.waitUntil(caches.default.put(key, Response.json({ version: addon.version, at: Date.now() }, { headers: { 'Cache-Control': `public, max-age=${ZIP_SECONDS}` } })));
    return addon;
  } catch (err) {
    if (!seen) throw err;
    console.warn('using the cached version:', err.message);
    return { version: seen.version, url: null };
  }
}

/** The cached zip, answering HEAD, ranges and If-None-Match, or null. */
async function cachedZip(request, version) {
  const headers = new Headers();
  for (const name of ['Range', 'If-None-Match']) {
    if (request.headers.has(name)) headers.set(name, request.headers.get(name));
  }
  const hit = await caches.default.match(new Request(cacheKey(request, `${version}.zip`), { headers }));
  if (!hit) return null;
  const out = new Response(request.method === 'HEAD' ? null : hit.body, hit);
  out.headers.set('Cache-Control', 'public, max-age=300');
  return out;
}

async function freshZip(request, ctx, { version, url }) {
  const upstream = await fetch(url);
  const type = upstream.headers.get('Content-Type') ?? '';
  const size = Number(upstream.headers.get('Content-Length'));
  if (!upstream.ok || !/zip|octet-stream/i.test(type)) throw new Error(`Tukui answered ${upstream.status} ${type} for the zip`);
  const headers = { ...zipHeaders(version), 'Cache-Control': 'public, max-age=300' };
  const etag = upstream.headers.get('ETag');
  if (etag) headers.ETag = etag;
  if (!(size > 0 && size <= CACHE_LIMIT)) return new Response(upstream.body, { headers });

  const [toUser, toCache] = upstream.body.tee();
  ctx.waitUntil(keepZip(cacheKey(request, `${version}.zip`), toCache, size, headers).catch((err) => console.warn('caching the zip:', err.message)));
  return new Response(toUser.pipeThrough(new FixedLengthStream(size)), { headers });
}

/** Cache the zip once all of it has arrived: a copy cut short must never be served again. */
async function keepZip(key, stream, size, headers) {
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  if (bytes.byteLength !== size) throw new Error(`${bytes.byteLength} of ${size} bytes arrived`);
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error('not a zip');
  await caches.default.put(key, new Response(bytes, { headers: { ...headers, 'Content-Length': String(size), 'Cache-Control': `public, max-age=${ZIP_SECONDS}` } }));
}

/* ---------- /status ---------- */

async function readHealth(env) {
  try {
    return JSON.parse(await env.ELVUI_STATE.get(KV_HEALTH_KEY));
  } catch {
    return null;
  }
}

// Cached for a minute, so asking often doesn't spend KV reads.
async function status(request, env, ctx) {
  const key = new Request(new URL('/status', request.url).href);
  const hit = await caches.default.match(key);
  if (hit) return new Response(request.method === 'HEAD' ? null : hit.body, { status: Number(hit.headers.get('X-Status')), headers: hit.headers });

  const health = await readHealth(env);
  const stale = health && (!health.lastOk || Date.now() - Date.parse(health.lastOk) > STALE_AFTER);
  const lines = [stale ? 'Failing' : 'Online'];
  if (!health) lines.push('no check recorded yet');
  else {
    lines.push(`last check ${health.at}: ${health.ok ? health.result : `failed (${health.fails} in a row)`}`);
    if (!health.ok) lines.push(`last success ${health.lastOk ?? 'never'}`);
  }
  const code = stale ? 503 : 200;
  const headers = { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=60', 'X-Status': String(code) };
  const body = `${lines.join('\n')}\n`;
  ctx.waitUntil(caches.default.put(key, new Response(body, { headers })));
  return new Response(request.method === 'HEAD' ? null : body, { status: code, headers });
}
