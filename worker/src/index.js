// Moroccan live TV helper for OTT Player on the MINIX U8K.
//
// SNRT (EasyBroadcast) checks a 1-hour token on every .m3u8 request; the .ts segments are open.
// The master's variant paths are relative, so a token appended once is lost on the variant
// request. This Worker mints and caches the token, serves the master and variant playlists
// itself, and rewrites segment URIs to absolute CDN URLs, so video goes straight from the
// CDN to the box and only the small playlists pass through here. It talks to EasyBroadcast
// the way EasyBroadcast's own player does (see "The EasyBroadcast player" below): the token
// service turns away anything that does not.
//
// Télé Maroc's Cloudflare Stream URL is signed (JWT in the path, ~12 h). /telemaroc.m3u8
// resolves it from telemaroc.tv the same way the Catch-up TV & More add-on does and returns
// an edge-cached 302 redirect (bounded by JWT exp - 1 h, capped at 1 h).
//
// Aloula (Saudi Broadcasting Authority, aloula.sba.sa) signs its master playlist with an
// Akamai token that lives about 12 seconds. /aloula/<slug>.m3u8 asks the site's own player
// API for a fresh one on every tune-in and redirects to the signed master.

const CDN = 'https://cdn.live.easybroadcast.io/abr_corp/';
const FEEDS_API = 'https://snrtlive.atlashoster.net/api/feeds-by-category?lang=fr&category=3';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// ---- The EasyBroadcast player ------------------------------------------------------------
//
// snrtlive.ma has no player of its own: every channel page is an iframe onto EasyBroadcast's
// hosted one, https://snrt.player.easybroadcast.io/events/<event>, an hls.js build with a CDN
// token manager set to token type `easy_b`. It is the one client the token service and the
// CDN were made for, so the SNRT code below does what it does, headers included. Read from
// its source and measured against the live services on 2026-12-03:
//
//  1. It gets a token with a plain browser fetch,
//       GET https://token.easybroadcast.io/all?url=<encoded event.stream>
//     so the request carries the iframe's Origin and Referer. The service keeps a Referer
//     allow-list (hotlink protection): the player's and snrtlive.ma's pass; no Referer, an
//     unknown site's, or an Origin on its own, get a 403 bunny.net block page. This Worker
//     used to send a User-Agent and nothing else, and on 2026-12-03 every /snrt/ route
//     answered `502 token service 403`. The reply is `token=..&token_path=/abr_corp/<event>
//     &expires=<unix>`. event.stream is the DVR master (playlist_dvr.m3u8); token_path is the
//     event's directory, so that token is good for playlist.m3u8 and every variant as well.
//  2. Every .m3u8 it loads - master, variant, each reload of the media playlist - goes through
//     the token manager, which sets token, expires and token_path on the URL, in that order.
//     Segments are not signed (easy_b leaves signSegmentsWithCdnToken off). The CDN checks the
//     token and nothing else - no Origin, no Referer - but the player sends both, so do we.
//  3. A token is reused until 30 s before it expires.
//  4. A 403 from the token service is retried, three attempts in all. The player waits 10 s
//     between them; a box is waiting on this answer, so TOKEN_RETRY_MS is shorter.
//  5. A 403 from the CDN on a playlist drops the token and mints a new one, at most three
//     times running.
//
// What the player does that this Worker deliberately does not:
//
//  - Skip the token when its event API says `token_authentication: false`. arryadia-tnt says
//    exactly that and its CDN answers 403 without a token all the same (2026-12-03), so the
//    original player cannot play it and this Worker, which always sends one, can.
//  - Share one in-flight token request between callers. Fine inside one tab; in a Worker a
//    pending promise belongs to the request that began it, and awaiting it from another can
//    hang or throw. Only settled tokens are shared, through the `tokens` map.
//  - Talk to the stats host and the manager websocket (manager.kube.easybroadcast.fr) that it
//    is configured with. Measured: the token, the playlists and the segments are all served
//    without them.
//
// The headers are what a browser sends for a request from that iframe to
// token.easybroadcast.io or cdn.live.easybroadcast.io: same site, different origin. Only the
// Referer is enforced; the rest keeps the profile in one piece, client hints agreeing with
// the User-Agent.
const PLAYER_ORIGIN = 'https://snrt.player.easybroadcast.io';
const PLAYER_HEADERS = {
  'User-Agent': UA,
  'Accept': '*/*',
  'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8',
  'Origin': PLAYER_ORIGIN,
  'Referer': PLAYER_ORIGIN + '/',
  'Sec-Fetch-Dest': 'empty',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Site': 'same-site',
  'sec-ch-ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
};
const TOKEN_API = 'https://token.easybroadcast.io/all';
const TOKEN_MARGIN_S = 30;   // the player's expirationMarginInSeconds
const TOKEN_ATTEMPTS = 3;    // its maxRetries
const TOKEN_RETRY_MS = 2000; // its retryInterval, 10000

// slug -> EasyBroadcast event. Re-read from the SNRT API if an event stops resolving.
const SNRT = {
  'aloula': '73_aloula_w1dqfwm',
  'laayoune': '73_laayoune_pgagr52',
  'arryadia': '73_arryadia_k2tgcj0',
  'arryadia-tnt': '73_arryadia-tnt_zcmwjdc',
  'arryadia-hd1': '133_arryadia-hd1_gmrvdlq',
  'athaqafia': '73_arrabia_hthcj4p',
  'almaghribia': '73_almaghribia_83tz85q',
  'assadissa': '73_assadissa_7b7u5n1',
  'tamazight': '73_tamazight_tccybxt',
};

// Channels whose CDN checks a Referer or User-Agent on *every* request, segments
// included. XCIPTV does worse than ignore #EXTVLCOPT: it hands the line to Cronet in
// place of the URL and the tune-in dies with net::ERR_INVALID_URL, so a playlist that
// carries the header breaks the channel outright. This Worker attaches it instead and
// the player sees plain URLs.
//
// Re-measured 2026-10-12, every header-carrying entry fetched with and without its
// header: the BFM channels, Rai Italia, Tele 7 and S Play Event answer identically bare
// and stay direct (their #EXTVLCOPT lines are now stripped in the playlist). AXN CEE
// does NOT - bare it serves an HTML 301. Of the four only TV3 Ghana could actually be
// proxied; the other three are here as a warning, because two distinct things make a
// channel unproxyable and both were met on 2026-10-12:
//
//   AXN CEE (cronos.mangora1.cfd) sits behind Cloudflare's own bot protection, which
//   answers a Worker subrequest with "Attention Required!" and a 403 however often it
//   is asked - Cloudflare will not let a Worker through to a Cloudflare-protected origin.
//
//   Universal Comedy and Universal Crime (bantel-cdn1.iptvperu.tv, Nimble) hand back a
//   ?nimblesessionid= on the master that is bound to the IP that asked: minted on the LAN
//   it serves 200 there and 403 from the Worker, and the variant and segments all need
//   it. Only the master checks the User-Agent, so the box cannot fetch the master itself
//   and the Worker cannot pass its session to the box. Nothing can stand in the middle.
//
// All three therefore stay direct carrying their #EXTVLCOPT: working in Kodi and OTT,
// which honour it, and knowingly broken in XCIPTV, which does not.
//
// Unlike the SNRT routes, segments can't be handed straight to the CDN here: they are
// protected too, so the video itself passes through the Worker. Checked 2026-10-11.
const PROXY = {
  '2m-monde': {
    url: 'https://cdn-globecast.akamaized.net/live/eds/2m_monde/hls_video_ts_tuhawxpiemz257adfc/2m_monde.m3u8',
    ref: 'http://www.radio2m.ma/',
    hosts: ['cdn-globecast.akamaized.net'],
  },
  'military-history': {
    url: 'https://frndly.keralive.workers.dev/v1/master/840a24ccd7c75076211d060179b3ad0c64fdc6ca/militaryhistory_live_nr/ab44a8245afe413db1169317ee5cda08/index.m3u8?type=ae2',
    ref: 'https://bhoomtv.org/',
    ua: 'Mozilla/5.0 (Windows NT 10.0 Win64 x64) AppleWebKit/537.36 (KHTML like Gecko) Chrome/154.0.0.0 Safari/537.36',
    hosts: ['frndly.keralive.workers.dev', 'sr-live-ae2.akamaized.net'],
  },
  'press-tv': {
    url: 'https://cloud.odysee.live/content/26bcbcc342a5b143578f27dbfaf000201f06e417/master.m3u8',
    ref: 'https://odysee.com/',
    hosts: ['cloud.odysee.live'],
  },
  'music-box': {
    url: 'http://777905.live.tvstitch.com/playlist.m3u8?source=aHR0cHM6Ly9obHMtY2RuMS5keXZ5YXBwLmNvbS9NdXNpYy1Cb3gvdHJhY2tzLXYxYTEvbW9uby50cy5tM3U4P3Rva2VuPWV5SmhiR2NpT2lKSVV6STFOaUlzSW5SNWNDSTZJa3BYVkNKOS5leUpqYUdGdWJtVnNYMmxrSWpvMU55d2lZMmhoYm01bGJGOXVZVzFsSWpvaVRYVnphV01nUW05NElpd2lhWEFpT2lJeE56Z3VNVE0yTGpReUxqSXlNQ0lzSW1OdmRXNTBjbmtpT2lKVmEzSmhhVzVsSWl3aWRYTmxjbDlwWkNJNk56UXdOeXdpZFhObGNsOXdhRzl1WlNJNklpc3pPREE1TXpBNU5qYzBNak1pTENKMWMyVnlYM0p2YkdWeklqcGJJbU5zYVdWdWRDSmRMQ0p3Y205bWFXeGxYMmxrSWpvMk5EY3hMQ0p6WlhOemFXOXVYMmxrSWpvaVpEQXdPVFppWmpndE1qTmxOUzAwWldVMkxXSmxNelV0Wmpnd09ETTVaV1k1WkRnMElpd2laVzUyYVhKdmJtMWxiblFpT2lKd2NtOWtkV04wYVc5dUlpd2ljR3hoZEdadmNtMGlPaUpFWlhOcmRHOXdJaXdpZFhObGNsOWhaMlZ1ZENJNklrMXZlbWxzYkdGY0x6VXVNQ0FvVjJsdVpHOTNjeUJPVkNBeE1DNHdPeUJYYVc0Mk5Ec2dlRFkwS1NCQmNIQnNaVmRsWWt0cGRGd3ZOVE0zTGpNMklDaExTRlJOVEN3Z2JHbHJaU0JIWldOcmJ5a2dRMmh5YjIxbFhDOHhOVEl1TUM0d0xqQWdVMkZtWVhKcFhDODFNemN1TXpZaUxDSmxlSEFpT2pFM09EZ3hPRFV4TmpkOS5nYUo1WGRxTjJ3djY2SnFxYldnX0dGUzY3V3lZVEVOc0JQa3VpcU1sNTVN&master=57',
    ref: 'http://live.tvstitch.com/',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
    hosts: ['777905.live.tvstitch.com', 'hls-cdn1.dyvyapp.com'],
  },
  'tv3-ghana': {
    url: 'https://g2qd3exjy7an-hls-live.5centscdn.com/webtv3/ghanatv.stream/playlist.m3u8',
    ref: 'https://liveghanatv.com/',
    hosts: ['g2qd3exjy7an-hls-live.5centscdn.com'],
  },
};

// Channels with more than one place to get them. /f/<slug>.m3u8 probes all sources in
// parallel (2 s timeout) and picks the first healthy one in preference order, so a provider
// rotating a hostname does not take the channel off air and the viewer sees nothing happen.
// For medi1-* (EasyBroadcast masters with static relative variant paths and no session
// tokens), a winning master playlist is rewritten to absolute CDN URLs, ordered highest
// BANDWIDTH first, and served directly with edge caching; video still goes straight from the
// CDN to the box. For chada (whose master carries a Wowza session filename chunklist_w...),
// or if a medi1-* source returns a non-master media playlist, it returns a cached 302.
//
// These are the Moroccan channels that were pinned to a single CDN URL, which is how
// Canal+ Sport, Golf + and TMC died unnoticed on 2026-10-12. Second sources checked the
// same day. 2M (chid_218), Al Maghribia HD (chid_205), 2M Monde HD and StoryChannel have
// no second source anywhere I could find - they stay direct, and the health check in
// watch_playlist.py is what will catch them.
const FAILOVER = {
  'chada': [
    'https://edge13.vedge.infomaniak.com/livecast/ik:chadatv/manifest.m3u8',
    'https://edge19.vedge.infomaniak.com/livecast/ik:chadatv/playlist.m3u8',
  ],
  'medi1-maghreb': [
    'https://cdn.live.easybroadcast.io/abr_corp/83_medi1tv-maghreb_jnbspmg/playlist.m3u8',
    'https://cdn.live.easybroadcast.io/abr_corp/83_medi1tv-maghreb_jnbspmg/playlist_dvr.m3u8',
  ],
  'medi1-arabic': [
    'https://cdn.live.easybroadcast.io/abr_corp/83_medi1tv-arabic_g90v4ec/playlist.m3u8',
    'https://cdn.live.easybroadcast.io/abr_corp/83_medi1tv-arabic_g90v4ec/playlist_dvr.m3u8',
  ],
  'medi1-afrique': [
    'https://cdn.live.easybroadcast.io/abr_corp/83_medi1tv-afrique_tm7tu45/playlist.m3u8',
    'https://cdn.live.easybroadcast.io/abr_corp/83_medi1tv-afrique_tm7tu45/playlist_dvr.m3u8',
  ],
};
const FAILOVER_INLINE = new Set(['medi1-maghreb', 'medi1-arabic', 'medi1-afrique']);
const FAILOVER_PROBE_MS = 2000;
const TELEMAROC_TIMEOUT_MS = 8000;

// slug -> channel id on aloula.faulio.com (GET /api/v1/channels lists them; `url` is the
// slug in https://aloula.sba.sa/en/live/<slug>). The other Aloula TV channels in the
// playlist come from Shahid's CDN on fixed URLs and do not need this.
const ALOULA_API = 'https://aloula.faulio.com/api/v1.1/channels/';
const ALOULA = {
  'quran': 7, // Al Quran Al Kareem TV - Masjid al-Haram, Makkah, live 24 h
  'sunna': 6, // Al Sunnah Al Nabawiyah TV - Masjid an-Nabawi, Madinah, live 24 h
};

const tokens = new Map(); // event -> { token, expires, tokenPath, until }
const events = new Map(); // slug -> event, overrides SNRT after an API refresh
let teleMaroc = null;     // { url, until }

// Workers Cache ([cache] enabled = true) applies RFC 9111 heuristic freshness when
// Cache-Control is omitted, so every non-cacheable route and error response sends no-store.
const NO_STORE = { 'cache-control': 'no-store' };
const HLS = { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store' };
const HLS_CACHE = 'public, max-age=300, stale-while-revalidate=600';
const HLS_CACHED = { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': HLS_CACHE };
const redirect = (location, cacheControl = 'no-store') => new Response(null, {
  status: 302,
  headers: { location, 'cache-control': cacheControl },
});
const middle = (event) => event.split('_').slice(1, -1).join('_'); // 73_arryadia-tnt_zcmwjdc -> arryadia-tnt

// The replies the player's token manager reads: a query string (what the service sends today)
// or JSON. It also accepts a bare URL; this service does not send one, and handling it would
// mean the player's path-rewriting too, so that stays an error with the body in it.
function parseToken(text) {
  const body = text.trim();
  let p = null;
  if (body.startsWith('{')) {
    try { p = JSON.parse(body); } catch { /* reported below */ }
  } else {
    p = Object.fromEntries(new URLSearchParams(body.replace(/^\?/, '')));
  }
  const get = (k) => (p && p[k] != null && p[k] !== '' ? String(p[k]) : null);
  const token = get('token');
  if (!token) throw new Error('token service said ' + JSON.stringify(body.slice(0, 120)));
  const unix = Number(get('expires'));
  const expires = Number.isFinite(unix) && unix > 0 ? unix : null;
  // No expiry given: the old hour, but not announced to the CDN in a made-up `expires`.
  const until = ((expires ?? Date.now() / 1000 + 3600) - TOKEN_MARGIN_S) * 1000;
  return { token, expires, tokenPath: get('token_path'), until };
}

// Q.appendTokenParams in the player: stale token parameters out, the fresh ones in, in the
// order the player sets them.
function withToken(url, t) {
  const u = new URL(url);
  for (const k of ['token', 'expires', 'token_path']) u.searchParams.delete(k);
  u.searchParams.set('token', t.token);
  if (t.expires !== null) u.searchParams.set('expires', String(t.expires));
  if (t.tokenPath) u.searchParams.set('token_path', t.tokenPath);
  return u.href;
}

async function token(event) {
  const cached = tokens.get(event);
  if (cached && cached.until > Date.now()) return cached;

  const stream = CDN + event + '/playlist_dvr.m3u8'; // what the player calls event.stream
  let r;
  for (let attempt = 1; ; attempt++) {
    r = await fetch(TOKEN_API + '?url=' + encodeURIComponent(stream), { headers: PLAYER_HEADERS });
    if (r.status !== 403 || attempt >= TOKEN_ATTEMPTS) break;
    await r.text().catch(() => '');
    await new Promise((done) => setTimeout(done, TOKEN_RETRY_MS));
  }
  if (!r.ok) throw new Error('token service ' + r.status + (r.status === 403 ? ' after ' + TOKEN_ATTEMPTS + ' tries' : ''));
  const fresh = parseToken(await r.text());
  tokens.set(event, fresh);
  return fresh;
}

async function refreshEvents() {
  const text = await (await fetch(FEEDS_API, { headers: { 'User-Agent': UA } })).text();
  const found = [...text.replace(/\\\//g, '/').matchAll(/abr_corp\/(\d+_[a-z0-9-]+_[a-z0-9]+)\//g)].map((m) => m[1]);
  for (const [slug, event] of Object.entries(SNRT)) {
    const fresh = found.find((e) => middle(e) === middle(event));
    if (fresh) events.set(slug, fresh);
  }
}

// Every SNRT event serves the same three renditions - checked across aloula, arryadia-tnt,
// arrabia and arryadia-hd1 on 2026-10-12, identical resolutions, frame rate and codecs, only
// the bandwidths differ (and those are advisory). That makes a master playlist reproducible
// without fetching one, which is what fallbackMaster below relies on.
const LADDER = [
  { h: 480, resolution: '854x480', codecs: 'avc1.4d401f,mp4a.40.2', bandwidth: 2000000 },
  { h: 360, resolution: '640x360', codecs: 'avc1.4d401f,mp4a.40.2', bandwidth: 1100000 },
  { h: 240, resolution: '426x240', codecs: 'avc1.4d4016,mp4a.40.2', bandwidth: 600000 },
];

async function upstream(event, path) {
  return fetch(withToken(CDN + event + '/' + path, await token(event)), { headers: PLAYER_HEADERS });
}

async function snrt(slug, variant) {
  const path = variant || 'playlist.m3u8';
  let event = events.get(slug) || SNRT[slug];

  // Judge the answer by what is in it, not only by its status. The CDN has been seen
  // returning a perfectly good playlist under a 403 (athaqafia, 2026-10-12), and a 403
  // HTML block page for an event that serves fine from everywhere else (arryadia-tnt).
  const attempt = async () => {
    const r = await upstream(event, path);
    const text = await r.text();
    return { status: r.status, text, usable: r.ok || text.startsWith('#EXTM3U') };
  };

  let res = await attempt();
  for (let i = 0; i < 3 && !res.usable && res.status === 403; i++) {
    tokens.delete(event); // the player's answer to a CDN 403: a fresh token, at most three times
    res = await attempt();
  }
  if (!variant && !res.usable && (res.status === 404 || res.status === 410)) { // event renamed
    await refreshEvents();
    event = events.get(slug) || event;
    res = await attempt();
  }

  if (!res.usable) {
    // The CDN refuses some Cloudflare egress outright, so no number of retries from this
    // colo will get the master. The player's own network is not blocked, so hand it a
    // master it can follow by itself: the standard ladder pointing back to /snrt/<slug>/v/,
    // which redirects to the CDN with a fresh token on every reload. Always no-store so a
    // blocked Cloudflare colo never poisons edge/tiered cache with the fallback master.
    if (!variant) return new Response(await fallbackMaster(slug), { headers: HLS });
    const why = res.text.trim().slice(0, 200);
    return new Response('upstream ' + res.status + (why ? ': ' + why : '') + '\n', {
      status: 502,
      headers: NO_STORE,
    });
  }

  const base = CDN + event + '/' + path;
  const lines = res.text.split('\n').map((line) => {
    if (!line || line.startsWith('#')) return line;
    // master: variant -> this Worker (relative to /snrt/<slug>.m3u8); media: segment -> CDN
    return variant ? new URL(line.trim(), base).href : slug + '/' + line.trim();
  });
  // Normal master contains only relative Worker paths and no token, so it can be cached at
  // the edge; live media playlists (chunks.m3u8) stay no-store.
  return new Response(lines.join('\n'), { headers: variant ? HLS : HLS_CACHED });
}

// The variants point back here rather than carrying a token of their own: a token pasted
// into the master would be stale within the hour and the stream would stop mid-programme.
// /snrt/<slug>/v/<h>p.m3u8 answers with a 302 to the CDN and a token minted right then, so
// every reload of the media playlist - every few seconds on a live stream - renews it. The
// redirect costs no subrequest, which is the point: this path exists precisely because the
// CDN will not answer this Worker.
async function fallbackMaster(slug) {
  const out = ['#EXTM3U', '#EXT-X-VERSION:3'];
  for (const v of LADDER) {
    out.push('#EXT-X-STREAM-INF:BANDWIDTH=' + v.bandwidth + ',FRAME-RATE=50,RESOLUTION='
      + v.resolution + ',CODECS="' + v.codecs + '"');
    out.push(slug + '/v/' + v.h + 'p.m3u8'); // relative to /snrt/<slug>.m3u8
  }
  return out.join('\n') + '\n';
}

const absUri = (u, base) => {
  try { return new URL(u, base).href; } catch { return u; }
};

// Rewrite relative URIs (variant lines and URI="..." attributes such as #EXT-X-MEDIA)
// against `base` and order #EXT-X-STREAM-INF blocks highest BANDWIDTH first.
function rewriteMaster(text, base) {
  const raw = text.split(/\r?\n/);
  const header = [];
  const variants = [];
  const trailer = [];
  let seenVariant = false;

  const rewriteLine = (t) => (t.startsWith('#')
    ? t.replace(/URI="([^"]+)"/g, (_m, u) => 'URI="' + absUri(u, base) + '"')
    : absUri(t, base));

  for (let i = 0; i < raw.length; i++) {
    const t = raw[i].trim();
    if (!t) continue;
    if (t.startsWith('#EXT-X-STREAM-INF:')) {
      seenVariant = true;
      const m = t.match(/(?:^|[,:])BANDWIDTH=(\d+)/i);
      const bandwidth = m ? Number(m[1]) : -1;
      const block = [rewriteLine(t)];
      while (i + 1 < raw.length) {
        const next = raw[i + 1].trim();
        if (!next) { i++; continue; }
        if (next.startsWith('#EXT-X-STREAM-INF:')) break;
        i++;
        block.push(rewriteLine(next));
        if (!next.startsWith('#')) break;
      }
      variants.push({ bandwidth, index: variants.length, lines: block });
    } else if (!seenVariant || t.startsWith('#EXT-X-MEDIA:')) {
      header.push(rewriteLine(t));
    } else {
      trailer.push(rewriteLine(t));
    }
  }

  variants.sort((a, b) => b.bandwidth - a.bandwidth || a.index - b.index);
  const out = [...header];
  for (const v of variants) out.push(...v.lines);
  out.push(...trailer);
  return out.join('\n') + '\n';
}

async function failover(slug) {
  const sources = FAILOVER[slug];
  let decided = false;
  const controllers = sources.map(() => new AbortController());
  const probes = sources.map(async (url, idx) => {
    const timeout = AbortSignal.timeout(FAILOVER_PROBE_MS);
    const signal = typeof AbortSignal.any === 'function'
      ? AbortSignal.any([controllers[idx].signal, timeout])
      : timeout;
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA }, signal });
      if (decided || !r.ok) {
        await r.body?.cancel().catch(() => {});
        return null;
      }
      const text = await r.text();
      if (!text.slice(0, 200).includes('#EXTM3U')) return null;
      return { url, base: r.url || url, text };
    } catch {
      return null;
    }
  });

  for (let i = 0; i < probes.length; i++) {
    const hit = await probes[i];
    if (hit) {
      decided = true;
      for (let j = i + 1; j < controllers.length; j++) controllers[j].abort();
      if (FAILOVER_INLINE.has(slug) && /^[ \t]*#EXT-X-STREAM-INF:/m.test(hit.text)) {
        return new Response(rewriteMaster(hit.text, hit.base), { headers: HLS_CACHED });
      }
      return redirect(hit.url, HLS_CACHE);
    }
  }
  // None of them answered *here*. That is not the same as none of them working: a CDN can
  // refuse this Worker and serve the box perfectly well (arryadia-tnt, 2026-10-12). So the
  // box gets the primary anyway and decides for itself.
  return redirect(sources[0], 'public, max-age=60, stale-while-revalidate=120');
}

// Keep /telemaroc.m3u8 as a 302 rather than inlining Cloudflare Stream's inner master: its
// variant URLs carry short-lived lps/rcu session parameters that must not be edge-cached.
async function teleMarocInfo() {
  if (teleMaroc && teleMaroc.until > Date.now()) return teleMaroc;
  const headers = { 'User-Agent': UA };
  const page = await fetch('https://www.telemaroc.tv/liveTV', {
    headers,
    signal: AbortSignal.timeout(TELEMAROC_TIMEOUT_MS),
  });
  if (!page.ok) throw new Error('telemaroc.tv ' + page.status);
  const html = await page.text();
  const m = html.match(/player\.restream\.io\/\?token=([0-9a-f]+)/);
  if (!m) throw new Error('telemaroc.tv: player not found');
  const api = await fetch('https://player-backend.restream.io/public/videos/' + m[1], {
    headers,
    signal: AbortSignal.timeout(TELEMAROC_TIMEOUT_MS),
  });
  if (!api.ok) throw new Error('restream ' + api.status);
  const video = await api.json();
  const url = video.videoUrlHls || video.videoUrl;
  if (!url) throw new Error('restream: no video URL');
  let until = Date.now() + 3600e3;
  try { // refresh an hour before the signed URL's own expiry
    const jwt = new URL(url).pathname.split('/')[1].split('.')[1];
    const exp = JSON.parse(atob(jwt.replace(/-/g, '+').replace(/_/g, '/'))).exp;
    if (Number.isFinite(exp)) until = exp * 1000 - 3600e3;
  } catch { /* keep the 1 h default */ }
  teleMaroc = { url, until };
  return teleMaroc;
}

// The player API returns .../playlist_dvr.m3u8?hdnts=exp=<now + 9..12 s>~acl=/<path>/*~hmac=...
// Fetched with that short token, the master lists its variants with a second token in the
// *path* (hdntl=exp=<now + 24 h>), and the variant and its segments need nothing else.
//
// A redirect, not a proxy, and it has to be: that 24 h token is bound to the User-Agent
// that asked for the master. Measured 2026-11-12 - master and variant fetched with the
// same UA 200, with different UAs 403, both ways round. A master fetched here would hand
// the box variant URLs only this Worker's UA can open. So the box is sent to the signed
// master and fetches it itself, well inside the short token's life, and playlists and
// video go straight from the CDN to the box; this Worker is not asked again until the
// next tune-in. Each tune-in mints its own 24 h, so nothing is cached. A box left on the
// channel past 24 h gets a 403 on the variant and has to re-open the channel.
//
// playlist.m3u8 rather than the API's playlist_dvr.m3u8: same renditions under the same
// acl (1080p/480p/360p), without the hours-long rewind window the box would re-download
// every 4 seconds. Master -> variant -> segment all 200 on 2026-11-12.
async function aloula(slug) {
  const api = await fetch(ALOULA_API + ALOULA[slug] + '/player', { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (!api.ok) throw new Error('aloula player API ' + api.status);
  const hls = ((await api.json()).streams || {}).hls;
  if (!hls || typeof hls !== 'string') throw new Error('aloula player API: no hls stream');
  return new Response(null, { // not Response.redirect: this must never be cached
    status: 302,
    headers: { location: hls.replace('/playlist_dvr.m3u8', '/playlist.m3u8'), 'cache-control': 'no-store' },
  });
}

// Every URI in a proxied channel's playlists is routed back through here, because the
// CDN checks the header on segments too. `u` is restricted to the channel's own hosts
// so this can't be used as an open proxy.
const proxyUri = (slug, abs) => '/h/' + slug + '/r?u=' + encodeURIComponent(abs);

function rewritePlaylist(text, base, slug) {
  return text.split('\n').map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) { // EXT-X-KEY / EXT-X-MAP / EXT-X-MEDIA carry URI="..."
      return line.replace(/URI="([^"]+)"/g, (_m, u) => 'URI="' + proxyUri(slug, new URL(u, base).href) + '"');
    }
    return proxyUri(slug, new URL(t, base).href);
  }).join('\n');
}

async function headerProxy(slug, target) {
  const cfg = PROXY[slug];
  if (!cfg) return new Response('not found\n', { status: 404, headers: NO_STORE });
  let url;
  try { url = new URL(target); } catch { return new Response('bad url\n', { status: 400, headers: NO_STORE }); }
  if (!cfg.hosts.includes(url.hostname)) return new Response('host not allowed\n', { status: 403, headers: NO_STORE });

  const headers = { 'User-Agent': cfg.ua || UA };
  if (cfg.ref) headers.Referer = cfg.ref;
  let r = await fetch(target, { headers, redirect: 'follow' });
  for (let i = 0; i < 2 && r.status === 403; i++) r = await fetch(target, { headers, redirect: 'follow' });
  if (!r.ok) { // say what the host said, so a 502 here names its own cause
    const why = (await r.text().catch(() => '')).trim().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 160);
    return new Response('upstream ' + r.status + (why ? ': ' + why : '') + '\n', { status: 502, headers: NO_STORE });
  }

  const type = r.headers.get('content-type') || '';
  const base = r.url || target;
  if (/mpegurl|x-mpegurl/i.test(type) || /\.m3u8$/i.test(new URL(base).pathname)) {
    return new Response(rewritePlaylist(await r.text(), base, slug), { headers: HLS });
  }
  return new Response(r.body, { // segment: stream straight through
    headers: { 'content-type': type || 'video/mp2t', 'cache-control': 'public, max-age=10' },
  });
}

export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    try {
      let m = pathname.match(/^\/snrt\/([a-z0-9-]+)\.m3u8$/);
      if (m && SNRT[m[1]]) return await snrt(m[1]);
      m = pathname.match(/^\/snrt\/([a-z0-9-]+)\/(corp\/[\w-]+\/chunks\.m3u8)$/);
      if (m && SNRT[m[1]]) return await snrt(m[1], m[2]);
      m = pathname.match(/^\/snrt\/([a-z0-9-]+)\/v\/(\d+)p\.m3u8$/); // fallback variant
      if (m && SNRT[m[1]]) {
        const event = events.get(m[1]) || SNRT[m[1]];
        return redirect(withToken(CDN + event + '/corp/' + event + '_' + m[2]
          + 'p/chunks.m3u8', await token(event)));
      }
      if (pathname === '/telemaroc.m3u8') {
        const { url, until } = await teleMarocInfo();
        const remaining = Math.floor((until - Date.now()) / 1000);
        const maxAge = Math.max(60, Math.min(3600, remaining));
        const swr = Math.max(0, Math.min(3600, remaining));
        const cc = swr > 0
          ? `public, max-age=${maxAge}, stale-while-revalidate=${swr}`
          : `public, max-age=${maxAge}`;
        return redirect(url, cc);
      }
      m = pathname.match(/^\/aloula\/([a-z0-9-]+)\.m3u8$/);
      if (m && ALOULA[m[1]]) return await aloula(m[1]);
      m = pathname.match(/^\/f\/([a-z0-9-]+)\.m3u8$/);
      if (m && FAILOVER[m[1]]) return await failover(m[1]);
      m = pathname.match(/^\/h\/([a-z0-9-]+)\.m3u8$/);
      if (m && PROXY[m[1]]) return await headerProxy(m[1], PROXY[m[1]].url);
      m = pathname.match(/^\/h\/([a-z0-9-]+)\/r$/);
      if (m && PROXY[m[1]]) {
        const u = new URL(request.url).searchParams.get('u');
        if (!u) return new Response('missing u\n', { status: 400, headers: NO_STORE });
        return await headerProxy(m[1], u);
      }
      if (pathname === '/') {
        const list = Object.keys(SNRT).map((s) => `/snrt/${s}.m3u8`).concat('/telemaroc.m3u8')
          .concat(Object.keys(PROXY).map((s) => `/h/${s}.m3u8`))
          .concat(Object.keys(FAILOVER).map((s) => `/f/${s}.m3u8`))
          .concat(Object.keys(ALOULA).map((s) => `/aloula/${s}.m3u8`));
        return new Response(list.join('\n') + '\n', {
          headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' },
        });
      }
      return new Response('not found\n', { status: 404, headers: NO_STORE });
    } catch (e) {
      return new Response(String(e && e.message || e) + '\n', { status: 502, headers: NO_STORE });
    }
  },
};
