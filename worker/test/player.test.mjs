// The Worker's SNRT routes against a stand-in for EasyBroadcast that enforces what was measured
// on the real services (2026-12-03, see "The EasyBroadcast player" in src/index.js):
//
//   token service  403 unless the Referer is the player's (or snrtlive.ma's); otherwise 200
//   CDN            403 unless the URL carries a token; Origin and Referer are not checked
//
// so a Worker that stops looking like the player fails here the way it fails in production.
//
//   node --test worker/test/player.test.mjs
//
// No network, no dependencies. Needs node 20+ for the test runner.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// The Worker is a .js file with ESM syntax and no package.json to say so; load a copy as .mjs.
// Each load carries its own query string, which gives it its own module state (token cache).
const copy = join(mkdtempSync(join(tmpdir(), 'ma-tv-worker-')), 'worker.mjs');
writeFileSync(copy, readFileSync(new URL('../src/index.js', import.meta.url)));
let loads = 0;
const load = async () => (await import(pathToFileURL(copy).href + '?' + loads++)).default;

const EVENT = '73_aloula_w1dqfwm';
const TOKEN_API = 'https://token.easybroadcast.io/all';
const CDN = 'https://cdn.live.easybroadcast.io/abr_corp/';
const PLAYER = 'https://snrt.player.easybroadcast.io';
const VARIANT = `corp/${EVENT}_480p/chunks.m3u8`;

const MASTER = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-STREAM-INF:BANDWIDTH=1631208,RESOLUTION=854x480\n${VARIANT}\n`;
const MEDIA = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXTINF:3.0,\nseg_1.ts\n#EXTINF:3.0,\nseg_2.ts\n';
const BLOCK_PAGE = "<html><head><title>403 Forbidden</title></head><body><h1>403</h1></body></html>";

const unix = (secondsFromNow) => Math.floor(Date.now() / 1000) + secondsFromNow;
const tokenReply = (n, ttl = 3600) => `token=TKN${n}&token_path=%2Fabr_corp%2F${EVENT}&expires=${unix(ttl)}`;
const forbidden = () => new Response(BLOCK_PAGE, { status: 403, headers: { 'content-type': 'text/html' } });

// Replace fetch with the stand-in. `token(n, headers)` and `cdn(n, url, headers)` can override
// either service; n counts that service's calls, from 1.
function easybroadcast(t, { token, cdn } = {}) {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const calls = { token: [], cdn: [] };

  const tokenService = (n, headers) => {
    const referer = headers.get('referer') || '';
    return referer.startsWith(PLAYER + '/') || referer.startsWith('https://snrtlive.ma/')
      ? new Response(tokenReply(n)) : forbidden();
  };
  const cdnServer = (n, url) => {
    if (!url.searchParams.get('token')) return forbidden();
    return new Response(url.pathname.endsWith('chunks.m3u8') ? MEDIA : MASTER);
  };

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    if (url.origin + url.pathname === TOKEN_API) {
      calls.token.push({ url, headers, init });
      return (token || tokenService)(calls.token.length, headers);
    }
    if (url.href.startsWith(CDN)) {
      calls.cdn.push({ url, headers, init });
      return (cdn || cdnServer)(calls.cdn.length, url, headers);
    }
    throw new Error('unexpected request to ' + url.href);
  };
  return calls;
}

// A retry that waits 2 s would make these slow; run it at once and remember what was asked for.
function noWaiting(t) {
  const real = globalThis.setTimeout;
  const waits = [];
  globalThis.setTimeout = (fn, ms) => { waits.push(ms); fn(); return 0; };
  t.after(() => { globalThis.setTimeout = real; });
  return waits;
}

const get = (worker, path) => worker.fetch(new Request('https://ma-tv.test' + path));

test('asks the token service the way the player does', async (t) => {
  const calls = easybroadcast(t);
  const res = await get(await load(), '/snrt/aloula.m3u8');
  assert.equal(res.status, 200);

  const [call] = calls.token;
  assert.equal(calls.token.length, 1);
  assert.equal(call.url.searchParams.get('url'), `${CDN}${EVENT}/playlist_dvr.m3u8`, 'asks for event.stream, the DVR master');
  assert.ok((call.init.method ?? 'GET') === 'GET');
  assert.equal(call.headers.get('referer'), PLAYER + '/');
  assert.equal(call.headers.get('origin'), PLAYER);
  assert.equal(call.headers.get('accept'), '*/*');
  assert.match(call.headers.get('user-agent'), /Chrome\/124/);
  assert.equal(call.headers.get('sec-fetch-mode'), 'cors');
  assert.equal(call.headers.get('sec-fetch-site'), 'same-site');
  assert.match(call.headers.get('sec-ch-ua'), /Chrome";v="124"/, 'client hints agree with the User-Agent');
});

test('sets token, expires and token_path on every playlist, in the player\'s order, with its headers', async (t) => {
  const calls = easybroadcast(t);
  const worker = await load();
  assert.equal((await get(worker, '/snrt/aloula.m3u8')).status, 200);
  assert.equal((await get(worker, '/snrt/aloula/' + VARIANT)).status, 200);

  assert.equal(calls.cdn.length, 2);
  for (const { url, headers } of calls.cdn) {
    assert.deepEqual([...url.searchParams.keys()], ['token', 'expires', 'token_path']);
    assert.equal(url.searchParams.get('token'), 'TKN1');
    assert.equal(url.searchParams.get('token_path'), `/abr_corp/${EVENT}`);
    assert.equal(headers.get('referer'), PLAYER + '/');
    assert.equal(headers.get('origin'), PLAYER);
  }
  assert.equal(calls.cdn[0].url.pathname, `/abr_corp/${EVENT}/playlist.m3u8`, 'serves the live-edge playlist, not the DVR one');
  assert.equal(calls.cdn[1].url.pathname, `/abr_corp/${EVENT}/${VARIANT}`);
});

test('keeps serving playlists the box can follow: variants via the Worker, segments straight from the CDN', async (t) => {
  easybroadcast(t);
  const worker = await load();
  const master = await (await get(worker, '/snrt/aloula.m3u8')).text();
  assert.ok(master.includes(`\naloula/${VARIANT}\n`), master);

  const media = await (await get(worker, '/snrt/aloula/' + VARIANT)).text();
  assert.ok(media.includes(`\n${CDN}${EVENT}/corp/${EVENT}_480p/seg_1.ts\n`), media);
  assert.ok(!media.includes('token='), 'segments are not signed');
});

test('reuses a token until 30 s before it expires', async (t) => {
  const calls = easybroadcast(t);
  const worker = await load();
  await get(worker, '/snrt/aloula.m3u8');
  await get(worker, '/snrt/aloula/' + VARIANT);
  assert.equal(calls.token.length, 1, 'one token for master and variant');

  const short = easybroadcast(t, { token: (n) => new Response(tokenReply(n, 20)) }); // inside the margin
  const other = await load();
  await get(other, '/snrt/aloula.m3u8');
  await get(other, '/snrt/aloula/' + VARIANT);
  assert.equal(short.token.length, 2, 'a token that expires in 20 s is not worth keeping');
});

test('retries a 403 from the token service, three attempts in all', async (t) => {
  const waits = noWaiting(t);
  const calls = easybroadcast(t, { token: (n) => (n < 3 ? forbidden() : new Response(tokenReply(n))) });
  const res = await get(await load(), '/snrt/aloula.m3u8');
  assert.equal(res.status, 200);
  assert.equal(calls.token.length, 3);
  assert.equal(waits.length, 2);
  assert.ok(waits.every((ms) => ms > 0 && ms < 10000), 'waits, but less than the player\'s 10 s: a box is waiting');
  assert.equal(calls.cdn[0].url.searchParams.get('token'), 'TKN3');
});

test('gives up after three 403s from the token service and says why', async (t) => {
  noWaiting(t);
  const calls = easybroadcast(t, { token: () => forbidden() });
  const res = await get(await load(), '/snrt/aloula.m3u8');
  assert.equal(res.status, 502);
  assert.equal(await res.text(), 'token service 403 after 3 tries\n');
  assert.equal(calls.token.length, 3);
  assert.equal(calls.cdn.length, 0);
});

test('does not retry other token service errors', async (t) => {
  noWaiting(t);
  const calls = easybroadcast(t, { token: () => new Response('nope', { status: 500 }) });
  const res = await get(await load(), '/snrt/aloula.m3u8');
  assert.equal(res.status, 502);
  assert.equal(await res.text(), 'token service 500\n');
  assert.equal(calls.token.length, 1);
});

test('a 403 from the CDN drops the token and mints a new one', async (t) => {
  noWaiting(t);
  const calls = easybroadcast(t, { cdn: (n, url) => (n === 1 ? forbidden() : new Response(url.pathname.endsWith('chunks.m3u8') ? MEDIA : MASTER)) });
  const res = await get(await load(), '/snrt/aloula.m3u8');
  assert.equal(res.status, 200);
  assert.equal(calls.token.length, 2);
  assert.equal(calls.cdn[0].url.searchParams.get('token'), 'TKN1');
  assert.equal(calls.cdn[1].url.searchParams.get('token'), 'TKN2');
});

test('reads a JSON token reply, as the player does', async (t) => {
  const calls = easybroadcast(t, {
    token: () => new Response(JSON.stringify({ token: 'J', expires: unix(3600), token_path: `/abr_corp/${EVENT}` })),
  });
  assert.equal((await get(await load(), '/snrt/aloula.m3u8')).status, 200);
  assert.deepEqual([...calls.cdn[0].url.searchParams.entries()].map(([k]) => k), ['token', 'expires', 'token_path']);
  assert.equal(calls.cdn[0].url.searchParams.get('token'), 'J');
});

test('says what the token service said when it sends no token', async (t) => {
  easybroadcast(t, { token: () => new Response('maintenance') });
  const res = await get(await load(), '/snrt/aloula.m3u8');
  assert.equal(res.status, 502);
  assert.equal(await res.text(), 'token service said "maintenance"\n');
});

test('the fallback master sends the box to the CDN with a token laid out like the player\'s', async (t) => {
  noWaiting(t);
  easybroadcast(t, { cdn: () => forbidden() }); // the CDN refuses this Worker outright
  const worker = await load();
  const master = await get(worker, '/snrt/aloula.m3u8');
  assert.equal(master.status, 200);
  assert.ok((await master.text()).includes('\naloula/v/480p.m3u8\n'));

  const hop = await get(worker, '/snrt/aloula/v/480p.m3u8');
  assert.equal(hop.status, 302);
  const to = new URL(hop.headers.get('location'));
  assert.equal(to.pathname, `/abr_corp/${EVENT}/corp/${EVENT}_480p/chunks.m3u8`);
  assert.deepEqual([...to.searchParams.keys()], ['token', 'expires', 'token_path']);
});

const ORIGINAL_FETCH = globalThis.fetch;

function mockFetch(t, handler) {
  t.after(() => { globalThis.fetch = ORIGINAL_FETCH; });
  globalThis.fetch = handler;
}

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const teleMarocStreamUrl = (exp) =>
  `https://customer-test.cloudflarestream.com/hdr.${b64url({ exp })}.sig/manifest/video.m3u8`;

function mockTeleMaroc(t, streamUrl) {
  const signals = [];
  mockFetch(t, async (input, init = {}) => {
    const url = String(input);
    signals.push(init.signal);
    if (url === 'https://www.telemaroc.tv/liveTV') {
      return new Response('<iframe src="https://player.restream.io/?token=deadbeef01"></iframe>');
    }
    if (url === 'https://player-backend.restream.io/public/videos/deadbeef01') {
      return new Response(JSON.stringify({ videoUrlHls: streamUrl }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error('unexpected request to ' + url);
  });
  return signals;
}

test('/telemaroc.m3u8 caches 302 capped at 3600 s and bounded by JWT until', async (t) => {
  const longUrl = teleMarocStreamUrl(unix(12 * 3600));
  const signals = mockTeleMaroc(t, longUrl);
  const longRes = await get(await load(), '/telemaroc.m3u8');
  assert.equal(longRes.status, 302);
  assert.equal(longRes.headers.get('location'), longUrl);
  assert.equal(longRes.headers.get('cache-control'), 'public, max-age=3600, stale-while-revalidate=3600');
  assert.equal(signals.length, 2);
  assert.ok(signals.every((s) => s instanceof AbortSignal), 'passes timeout signal on both scrape requests');

  // exp - 1 h = 900 s from now -> max-age and stale-while-revalidate bounded by JWT until (< 3600)
  const boundedUrl = teleMarocStreamUrl(unix(3600 + 900));
  mockTeleMaroc(t, boundedUrl);
  const boundedRes = await get(await load(), '/telemaroc.m3u8');
  assert.equal(boundedRes.status, 302);
  assert.equal(boundedRes.headers.get('location'), boundedUrl);
  const m = boundedRes.headers.get('cache-control').match(/^public, max-age=(\d+), stale-while-revalidate=(\d+)$/);
  assert.ok(m, boundedRes.headers.get('cache-control'));
  const maxAge = Number(m[1]);
  const swr = Number(m[2]);
  assert.ok(maxAge >= 895 && maxAge <= 900, `expected max-age near 900, got ${maxAge}`);
  assert.equal(swr, maxAge, `expected stale-while-revalidate to match remaining margin (${maxAge}), got ${swr}`);

  // exp - 1 h in the past -> max-age floored at 60 s with no stale-while-revalidate
  const nearExpiryUrl = teleMarocStreamUrl(unix(1800));
  mockTeleMaroc(t, nearExpiryUrl);
  const floorRes = await get(await load(), '/telemaroc.m3u8');
  assert.equal(floorRes.status, 302);
  assert.equal(floorRes.headers.get('cache-control'), 'public, max-age=60');
});

const MEDI1_BASE = 'https://cdn.live.easybroadcast.io/abr_corp/83_medi1tv-afrique_tm7tu45/';
const MEDI1_PRIMARY = MEDI1_BASE + 'playlist.m3u8';
const MEDI1_BACKUP = MEDI1_BASE + 'playlist_dvr.m3u8';
const MEDI1_MASTER = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="French",URI="audio/fr/chunks.m3u8"',
  '#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=500000,BANDWIDTH=600000,RESOLUTION=426x240',
  'corp/240p/chunks.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=854x480',
  'corp/480p/chunks.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=1100000,RESOLUTION=640x360',
  'corp/360p/chunks.m3u8',
  '',
].join('\n');

test('/f/medi1-afrique.m3u8 probes in parallel, keeps preference order, rewrites URIs, and orders highest BANDWIDTH first', async (t) => {
  let releasePrimary;
  const primaryReady = new Promise((resolve) => { releasePrimary = resolve; });
  const started = [];

  mockFetch(t, async (input, init = {}) => {
    const url = String(input);
    started.push(url);
    assert.ok(init.signal instanceof AbortSignal);
    if (started.length === 2) releasePrimary();
    if (url === MEDI1_PRIMARY) {
      await primaryReady; // finishes after backup, proving parallel start + preference order
      return new Response(MEDI1_MASTER);
    }
    if (url === MEDI1_BACKUP) {
      return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000\ncorp/backup/chunks.m3u8\n');
    }
    throw new Error('unexpected request to ' + url);
  });

  const res = await get(await load(), '/f/medi1-afrique.m3u8');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/vnd.apple.mpegurl');
  assert.equal(res.headers.get('cache-control'), 'public, max-age=300, stale-while-revalidate=600');
  assert.deepEqual(started, [MEDI1_PRIMARY, MEDI1_BACKUP]);

  const body = await res.text();
  assert.ok(!body.includes('corp/backup/'), 'primary wins over faster backup');
  assert.ok(body.includes(`URI="${MEDI1_BASE}audio/fr/chunks.m3u8"`), 'rewrites #EXT-X-MEDIA URI attribute');
  const lines = body.trim().split('\n');
  assert.deepEqual(lines, [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="French",URI="${MEDI1_BASE}audio/fr/chunks.m3u8"`,
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=854x480',
    `${MEDI1_BASE}corp/480p/chunks.m3u8`,
    '#EXT-X-STREAM-INF:BANDWIDTH=1100000,RESOLUTION=640x360',
    `${MEDI1_BASE}corp/360p/chunks.m3u8`,
    '#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=500000,BANDWIDTH=600000,RESOLUTION=426x240',
    `${MEDI1_BASE}corp/240p/chunks.m3u8`,
  ]);
});

test('/f/medi1-afrique.m3u8 fails over on primary timeout/failure and redirects if winner is a media playlist', async (t) => {
  mockFetch(t, async (input) => {
    const url = String(input);
    if (url === MEDI1_PRIMARY) {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }
    if (url === MEDI1_BACKUP) {
      const r = new Response(MEDI1_MASTER);
      Object.defineProperty(r, 'url', { value: 'https://edge2.easybroadcast.test/alt/playlist_dvr.m3u8' });
      return r;
    }
    throw new Error('unexpected request to ' + url);
  });

  const res = await get(await load(), '/f/medi1-afrique.m3u8');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=300, stale-while-revalidate=600');
  const body = await res.text();
  assert.ok(body.includes('https://edge2.easybroadcast.test/alt/corp/480p/chunks.m3u8'), 'resolves against r.url');
  assert.ok(body.indexOf('480p') < body.indexOf('360p') && body.indexOf('360p') < body.indexOf('240p'));

  let cancelled = false;
  mockFetch(t, async (input) => {
    const url = String(input);
    if (url === MEDI1_PRIMARY) {
      const stream = new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode('error')); },
        cancel() { cancelled = true; },
      });
      return new Response(stream, { status: 503 });
    }
    if (url === MEDI1_BACKUP) return new Response(MEDIA); // non-master media playlist
    throw new Error('unexpected request to ' + url);
  });

  const mediaRes = await get(await load(), '/f/medi1-afrique.m3u8');
  assert.equal(cancelled, true, 'cancels unused non-ok probe body');
  assert.equal(mediaRes.status, 302);
  assert.equal(mediaRes.headers.get('location'), MEDI1_BACKUP);
  assert.equal(mediaRes.headers.get('cache-control'), 'public, max-age=300, stale-while-revalidate=600');
});

test('/f/medi1-afrique.m3u8 falls back to a short-cached 302 when all probes fail', async (t) => {
  mockFetch(t, async () => forbidden());
  const res = await get(await load(), '/f/medi1-afrique.m3u8');
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), MEDI1_PRIMARY);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=60, stale-while-revalidate=120');
});

test('/f/chada.m3u8 stays a cached 302 redirect and never inlines its Wowza master', async (t) => {
  const CHADA_PRIMARY = 'https://edge13.vedge.infomaniak.com/livecast/ik:chadatv/manifest.m3u8';
  const CHADA_BACKUP = 'https://edge19.vedge.infomaniak.com/livecast/ik:chadatv/playlist.m3u8';
  mockFetch(t, async (input) => {
    const url = String(input);
    if (url === CHADA_PRIMARY || url === CHADA_BACKUP) {
      return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1500000\nchunklist_w123456.m3u8\n');
    }
    throw new Error('unexpected request to ' + url);
  });

  const res = await get(await load(), '/f/chada.m3u8');
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), CHADA_PRIMARY);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=300, stale-while-revalidate=600');
});

test('/snrt caches only the normal master; fallback master, media, and fallback variant hop are no-store', async (t) => {
  await t.test('normal master is cached, live media playlist is no-store', async (t) => {
    easybroadcast(t);
    const worker = await load();
    const master = await get(worker, '/snrt/aloula.m3u8');
    assert.equal(master.status, 200);
    assert.equal(master.headers.get('content-type'), 'application/vnd.apple.mpegurl');
    assert.equal(master.headers.get('cache-control'), 'public, max-age=300, stale-while-revalidate=600');

    const media = await get(worker, '/snrt/aloula/' + VARIANT);
    assert.equal(media.status, 200);
    assert.equal(media.headers.get('cache-control'), 'no-store');
  });

  await t.test('blocked CDN fallback master, fallback variant hop, and media 502 are no-store', async (t) => {
    noWaiting(t);
    easybroadcast(t, { cdn: () => forbidden() });
    const blocked = await load();
    const fbMaster = await get(blocked, '/snrt/aloula.m3u8');
    assert.equal(fbMaster.status, 200);
    assert.equal(fbMaster.headers.get('cache-control'), 'no-store');

    const fbHop = await get(blocked, '/snrt/aloula/v/480p.m3u8');
    assert.equal(fbHop.status, 302);
    assert.equal(fbHop.headers.get('cache-control'), 'no-store');

    const mediaErr = await get(blocked, '/snrt/aloula/' + VARIANT);
    assert.equal(mediaErr.status, 502);
    assert.equal(mediaErr.headers.get('cache-control'), 'no-store');
  });
});

test('/aloula, index, and error responses strictly send Cache-Control: no-store', async (t) => {
  await t.test('/aloula, /, 400, 403, and 404 send no-store', async (t) => {
    mockFetch(t, async (input) => {
      if (String(input) === 'https://aloula.faulio.com/api/v1.1/channels/7/player') {
        return new Response(JSON.stringify({
          streams: { hls: 'https://aloula.cdn.test/live/playlist_dvr.m3u8?hdnts=exp=999~hmac=abc' },
        }), { headers: { 'content-type': 'application/json' } });
      }
      throw new Error('unexpected request to ' + input);
    });

    const worker = await load();
    const aloulaRes = await get(worker, '/aloula/quran.m3u8');
    assert.equal(aloulaRes.status, 302);
    assert.equal(aloulaRes.headers.get('location'), 'https://aloula.cdn.test/live/playlist.m3u8?hdnts=exp=999~hmac=abc');
    assert.equal(aloulaRes.headers.get('cache-control'), 'no-store');

    const indexRes = await get(worker, '/');
    assert.equal(indexRes.status, 200);
    assert.equal(indexRes.headers.get('cache-control'), 'no-store');

    const notFound = await get(worker, '/no-such-route.m3u8');
    assert.equal(notFound.status, 404);
    assert.equal(notFound.headers.get('cache-control'), 'no-store');

    const badReq = await get(worker, '/h/2m-monde/r');
    assert.equal(badReq.status, 400);
    assert.equal(badReq.headers.get('cache-control'), 'no-store');

    const badHost = await get(worker, '/h/2m-monde/r?u=' + encodeURIComponent('https://evil.test/x.m3u8'));
    assert.equal(badHost.status, 403);
    assert.equal(badHost.headers.get('cache-control'), 'no-store');
  });

  await t.test('502 error response sends no-store', async (t) => {
    easybroadcast(t, { token: () => new Response('boom', { status: 500 }) });
    const err502 = await get(await load(), '/snrt/aloula.m3u8');
    assert.equal(err502.status, 502);
    assert.equal(err502.headers.get('cache-control'), 'no-store');
  });
});
