import { ADDON_PAGE, isTukui, isVersion, parseAddon, parseChangelog, plan, releaseMessage, verdict } from './elvui.js';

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
/** The zip is about 3 MB and is held whole in memory, which a Worker has 128 MB of. */
const ZIP_LIMIT = 20_000_000;
/** How long a cold request waits for another that is already fetching the zip. */
const WAIT_FOR_FETCH = 6 * SECOND;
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

  // Awaited, so a failed check is a failed run in Cloudflare's metrics.
  async scheduled(event, env) {
    await checkForUpdate(env);
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const message = (err) => String(err?.message ?? err).slice(0, 200);

/* ---------- Tukui ---------- */

const USER_AGENT = { 'User-Agent': 'elvui-discord-bot (+https://github.com/NathanielInman/elvui-discord-bot)' };

async function tukui(url) {
  const response = await fetch(url, { headers: USER_AGENT, signal: AbortSignal.timeout(TIMEOUT) });
  if (!response.ok) throw new Error(`Tukui answered ${response.status} for ${new URL(url).pathname}`);
  return response;
}

const getAddon = async () => parseAddon(await (await tukui(TUKUI_ADDON_URL)).json());

/** The zip's answer, body unread. Redirects are followed by hand so that none leaves Tukui. */
async function openZip(url, signal) {
  for (let hop = 0; hop < 3; hop++) {
    if (!isTukui(url)) throw new Error('the zip link leads away from Tukui');
    const response = await fetch(url, { headers: USER_AGENT, redirect: 'manual', signal });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      url = new URL(response.headers.get('Location') ?? '', url).href;
      continue;
    }
    const type = response.headers.get('Content-Type') ?? '';
    if (response.status !== 200 || !/zip|octet-stream/i.test(type)) {
      await response.body?.cancel();
      throw new Error(`Tukui answered ${response.status} ${type.slice(0, 40)} for the zip`);
    }
    return response;
  }
  throw new Error('the zip link redirects too often');
}

/* ---------- The check ---------- */

async function checkForUpdate(env) {
  const at = new Date().toISOString();
  let before = null;
  try { before = await readHealth(env); } catch (err) { console.warn('health:', message(err)); }

  const problems = [];
  let result = null;
  try { result = await announce(env, problems); } catch (err) { problems.push(message(err)); }

  const ok = problems.length === 0;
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
  console.log(JSON.stringify({ result, problems }));
  if (problems.length) throw new Error(problems.join('; '));
}

/** Post what is new. Throws when the check can't go on; `problems` takes what doesn't stop it. */
async function announce(env, problems) {
  const state = await readState(env);
  const addon = await getAddon();
  await Promise.all([
    checkWebhook(env).catch((err) => problems.push(message(err))),
    checkZip(addon).catch((err) => problems.push(message(err)))
  ]);

  // A post may have gone out without its outcome being saved: it counts as sent, or a failing
  // save would post it again every six hours.
  if (state.pending?.outcome === 'sending') {
    if (Date.now() - Date.parse(state.pending.at) < 10 * MINUTE) return 'another check is posting';
    await settle(env, state, state.pending.settled);
    return `${state.pending.version} was being posted when a check stopped: counted as sent`;
  }

  let releases = [];
  try {
    releases = parseChangelog(await (await tukui(TUKUI_CHANGELOG_URL)).text());
  } catch (err) {
    problems.push(`changelog: ${message(err)}`);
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

  const unclear = state.pending?.version === addon.version ? state.pending.unclear ?? 0 : 0;
  const pending = { version: addon.version, settled: next.settled, at: new Date().toISOString(), outcome: 'sending', unclear };
  await saveState(env, { ...state, pending });
  const link = `${env.DOWNLOAD_URL}?v=${encodeURIComponent(addon.version)}`;
  const sent = await postToDiscord(env, releaseMessage(addon.version, next.sections, link));

  if (sent.outcome === 'sent') {
    await settle(env, state, next.settled);
    return `posted ${addon.version}`;
  }
  // Refused is tried again every check. Unclear (Discord may have posted it) is tried once more, then counted as sent.
  if (sent.outcome === 'unclear' && unclear >= 1) {
    await settle(env, state, next.settled);
    throw new Error(`Discord's answer for ${addon.version} was unclear twice (${sent.why}): counted as sent`);
  }
  await saveState(env, { ...state, pending: { ...pending, outcome: sent.outcome, unclear: unclear + (sent.outcome === 'unclear' ? 1 : 0) } });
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

/** A webhook answers a GET without posting anything: a deleted one is noticed now, not at the next release. */
async function checkWebhook(env) {
  let status;
  try {
    const response = await fetch(env.DISCORD_WEBHOOK_URL, { signal: AbortSignal.timeout(TIMEOUT) });
    status = response.status;
    await response.body?.cancel();
  } catch {
    // Never the error itself: it can quote the webhook's address.
    throw new Error('the Discord webhook could not be reached');
  }
  if (status !== 200) throw new Error(`the Discord webhook answered ${status}`);
}

async function checkZip({ url }) {
  const response = await openZip(url, AbortSignal.timeout(TIMEOUT));
  await response.body?.cancel();
}

/** { outcome: 'sent' | 'refused' | 'unclear', why }. Only "too busy" is tried again at once: anything else may have been posted. */
async function postToDiscord(env, content) {
  for (let waited = 0; ;) {
    let response;
    try {
      // The changelog is someone else's text: it can't ping anyone. No preview of the download link.
      response = await fetch(`${env.DISCORD_WEBHOOK_URL}?wait=true`, {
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
    if (response.status !== 429 || waited + wait > 120) return { outcome: 'refused', why: `answered ${response.status}` };
    waited += wait;
    await sleep(wait * SECOND);
  }
}

/* ---------- /elvui ---------- */

// One origin for every key, whatever port or host was asked. Cloudflare's redirect rules apply to
// cache keys too: on a path the domain redirects, a put works and the match never finds it.
const cacheKey = (env, path, name) => new Request(new URL(`${path}?cache=${encodeURIComponent(name)}`, env.DOWNLOAD_URL).href);
const zipKey = (env, { version, date }) => cacheKey(env, '/elvui', `${version}@${date}.zip`);

/** Tukui ties its links to the address that asked, so the zip has to pass through here. */
async function download(request, url, env, ctx) {
  if (PREVIEW_BOTS.test(request.headers.get('User-Agent') ?? '')) {
    return new Response('ElvUI download', { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Robots-Tag': 'noindex' } });
  }
  const failedKey = cacheKey(env, '/elvui', 'failed');
  try {
    const release = await currentRelease(env, ctx, url.searchParams.get('v'));
    const cached = await cachedZip(request, env, release);
    if (cached) return cached;
    if (await caches.default.match(failedKey)) throw new Error('Tukui failed a moment ago');
    const arrived = await waitForZip(env, release);
    if (arrived) return (await cachedZip(request, env, release)) ?? arrived;
    return await freshZip(request, env, ctx, release);
  } catch (err) {
    console.error('download:', message(err));
    if (!/a moment ago/.test(message(err))) {
      ctx.waitUntil(caches.default.put(failedKey, new Response('x', { headers: { 'Cache-Control': `public, max-age=${FAILED_SECONDS}` } })));
    }
    return new Response(`Tukui isn't answering right now. Try again in a minute, or get ElvUI from ${ADDON_PAGE}\n`, {
      status: 502,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '60' }
    });
  }
}

/**
 * The current release: from the cache while fresh, from Tukui (with its link) after, from the cache
 * again if Tukui fails. A link for a version the cache doesn't have yet may ask sooner.
 */
async function currentRelease(env, ctx, wanted) {
  const key = cacheKey(env, '/elvui', 'version');
  const hit = await caches.default.match(key);
  const seen = hit ? await hit.json() : null;
  const trust = isVersion(wanted) && wanted !== seen?.version ? VERSION_RECHECK : VERSION_FRESH;
  if (seen && Date.now() - seen.at < trust) return { version: seen.version, date: seen.date };
  const keep = (release) => ctx.waitUntil(caches.default.put(key, Response.json(release, { headers: { 'Cache-Control': `public, max-age=${KEEP_SECONDS}` } })));
  try {
    const addon = await getAddon();
    keep({ version: addon.version, date: addon.date, at: Date.now() });
    return addon;
  } catch (err) {
    if (!seen) throw err;
    console.warn('using the cached version:', message(err));
    // Trusted for a minute more, so a Tukui that hangs doesn't hold up every download.
    keep({ ...seen, at: Date.now() - VERSION_FRESH + MINUTE });
    return { version: seen.version, date: seen.date };
  }
}

/** The cached zip, answering HEAD, ranges and If-None-Match, or null. */
async function cachedZip(request, env, release) {
  const key = zipKey(env, release);
  const headers = new Headers();
  if (request.headers.has('If-None-Match')) headers.set('If-None-Match', request.headers.get('If-None-Match'));
  if (request.method === 'GET' && request.headers.has('Range')) {
    // A download resumed across releases must start again, or it becomes two zips in one file.
    const condition = request.headers.get('If-Range');
    const whole = condition === null ? null : await caches.default.match(key);
    await whole?.body?.cancel();
    if (condition === null || condition === whole?.headers.get('ETag')) headers.set('Range', request.headers.get('Range'));
  }
  const hit = await caches.default.match(new Request(key, { headers }));
  if (!hit) return null;
  const out = new Response(request.method === 'HEAD' ? null : hit.body, hit);
  out.headers.set('Cache-Control', 'no-cache');
  return out;
}

/** Zips being fetched by this isolate, and since when: others wait for the cache instead of asking Tukui too. */
const fetching = new Map();

async function waitForZip(env, release) {
  const name = zipKey(env, release).url;
  const until = Date.now() + WAIT_FOR_FETCH;
  while (Date.now() < until && Date.now() - (fetching.get(name) ?? 0) < WAIT_FOR_FETCH) {
    await sleep(300);
    const hit = await caches.default.match(zipKey(env, release));
    if (hit) return hit;
  }
  return null;
}

async function freshZip(request, env, ctx, release) {
  const name = zipKey(env, release).url;
  fetching.set(name, Date.now());
  // Kept going if the person asking leaves, so the next one finds it cached.
  const work = loadZip(env, release).finally(() => fetching.delete(name));
  ctx.waitUntil(work.catch(() => {}));
  const { bytes, headers } = await work;
  return new Response(request.method === 'HEAD' ? null : bytes, { headers: { ...headers, 'Content-Length': String(bytes.byteLength), 'Cache-Control': 'no-cache' } });
}

/** The whole zip, checked, and cached. Nothing that is cut short or isn't a zip gets any further. */
async function loadZip(env, release) {
  // A release that came from the cache has no link, and links expire: ask for one.
  const addon = release.url ? release : await getAddon();
  const response = await openZip(addon.url, AbortSignal.timeout(2 * TIMEOUT));
  const size = Number(response.headers.get('Content-Length'));
  const encoded = response.headers.has('Content-Encoding');
  if (!encoded && !(size > 0 && size <= ZIP_LIMIT)) {
    await response.body?.cancel();
    throw new Error(`the zip's size is not usable: ${response.headers.get('Content-Length')}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!encoded && bytes.byteLength !== size) throw new Error(`${bytes.byteLength} of the zip's ${size} bytes arrived`);
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error('Tukui sent something that is not a zip');

  const headers = {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="elvui-${addon.version}.zip"`,
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex'
  };
  const etag = response.headers.get('ETag');
  if (etag) headers.ETag = etag;
  await caches.default.put(zipKey(env, addon), new Response(bytes, {
    headers: { ...headers, 'Content-Length': String(bytes.byteLength), 'Cache-Control': `public, max-age=${KEEP_SECONDS}` }
  })).catch((err) => console.warn('caching the zip:', message(err)));
  return { bytes, headers };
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
    ctx.waitUntil(caches.default.put(key, Response.json(answer, { headers: { 'Cache-Control': 'public, max-age=60' } })));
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
  const { code, word } = verdict(health, Date.now(), STALE_AFTER);
  const lines = [word];
  if (!health) lines.push('no check recorded yet: the first runs within six hours of deploying');
  else {
    lines.push(`last check ${health.at}: ${health.result ?? 'stopped early'}`);
    for (const problem of health.problems ?? []) lines.push(`problem: ${problem}`);
    if (!health.ok) lines.push(`failed ${health.fails} in a row, last success ${health.lastOk ?? 'never'}`);
  }
  return { code, body: `${lines.join('\n')}\n` };
}
