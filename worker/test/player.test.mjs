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
