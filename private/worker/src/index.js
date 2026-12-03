// PIP POPPER PRIVATE — Cloudflare Worker (invitation-only audio library + administrator screen)
//
// Never written in code or GitHub (Worker secrets only):
//   PRIVATE_PASSWORD  the shared password for invitees (used until the first change from the manager tool;
//                     after that the check value in R2 auth/private-password.json is used — see credential.js)
//   SESSION_KEY       random string (32+ chars) used to sign the entry cookies
//   ADMIN_PASSWORD    administrator password (12+ chars, different from PRIVATE_PASSWORD); without it /admin stays closed
// Bindings (wrangler.toml): BUCKET = private R2 bucket, ASSETS = ./public, LOGIN_GUARD = login lockout (Durable Object).
// R2 layout: catalog.json (see catalog.js) and audio/*.mp3. The bucket has no public URL;
// every audio byte goes through this Worker, which checks a signed cookie on every request.
import { publicListening, approvedSongs } from '../../../public-listening/worker.mjs';
import { countPlay, optoutApi, analyticsApi } from './analytics.js';
import { MAX_PASSWORD, html, text, redirect, secure, sameOrigin, signValue, readSigned,
  guard, connection, lockMessage, wait } from './common.js';
import { loadCredential, memberPasswordMatches, memberVersion } from './credential.js';
import { loadCatalog } from './catalog.js';
import { serveAudio } from './audio.js';
import { adminRoute } from './admin.js';
import { loginPage, libraryPage, messagePage, optoutPage } from './pages.js';

export { LoginGuard, clientKey } from './common.js';
export { AnalyticsStore } from './analytics.js';
export { parseRange } from './audio.js';

const SITE_URL = 'https://pip-popper.github.io/';
const COOKIE = 'pp_private';
const SESSION_DAYS = 30;
const cookie = (value, maxAge) => `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
// The cookie's version follows the current password (R2 check value if set, else PRIVATE_PASSWORD): read every time.
async function hasSession(request, env) {
  const data = await readSigned(request, env, COOKIE, 'session');
  return !!data && data.exp > Date.now() && data.v === await memberVersion(env, await loadCredential(env));
}

async function route(request, env, url) {
  const { pathname } = url;
  const method = request.method;
  if (pathname === '/robots.txt') return text(200, 'User-agent: *\nDisallow: /\n');
  if ((pathname.startsWith('/assets/') || pathname === '/favicon.ico') && (method === 'GET' || method === 'HEAD')) return env.ASSETS.fetch(request);
  // Fail closed: without both secrets nobody can enter.
  if (!env.PRIVATE_PASSWORD || !env.SESSION_KEY || env.SESSION_KEY.length < 32 || !env.LOGIN_GUARD) return html(503, messagePage('準備中です。しばらくしてからお越しください。'));
  if (pathname === '/admin' || pathname.startsWith('/admin/')) return adminRoute(request, env, url);

  // General listening (2026-11-24): no password. It is handed a bucket that can only read the public catalog
  // and the approved public copies (public-catalog.json, public-audio/, public-jackets/). PRIVATE audio,
  // the PRIVATE catalog, credentials and the admin API are out of its reach.
  // アクセス解析 (2026-12-03): play counts (listen: anyone on the page; private: invitees only), the Producer's
  // device exclusion, and the manager tool's read API (read key). See analytics.js.
  if (pathname === '/listen/api/play') return countPlay(request, env, 'listen', async () => {
    const o = await publicOnly(env.BUCKET).get('public-catalog.json');
    return o ? approvedSongs(await o.json()).map(s => s.id) : [];
  });
  if (pathname === '/listen/api/optout') return optoutApi(request, env);
  if (pathname === '/listen/optout' && method === 'GET') return html(200, optoutPage({ siteUrl: SITE_URL }));
  if (pathname.startsWith('/analytics/api/')) return analyticsApi(request, env, url);
  if (pathname === '/api/play') {
    if (!await hasSession(request, env)) return new Response(null, { status: 204 });
    return countPlay(request, env, 'private', async () => (await loadCatalog(env)).cat.songs.map(s => s.id));
  }

  if (pathname === '/listen') return redirect('/listen/');
  if (pathname.startsWith('/listen/')) {
    const inner = new URL(request.url);
    inner.pathname = pathname.slice('/listen'.length);
    return publicListening(new Request(inner, { method, headers: request.headers }), { ASSETS: env.ASSETS, PUBLIC_BUCKET: publicOnly(env.BUCKET) }, { base: '/listen', webAnalyticsToken: env.WA_LISTEN_TOKEN });
  }

  if (pathname === '/login' && method === 'POST') {
    if (!sameOrigin(request, url)) return text(403, '受け付けられないリクエストです。');
    const ask = guard(env, connection(request), 'member');
    const before = await ask('check');                        // locked = refused before the password is even looked at
    if (before.locked) return html(429, loginPage({ error: lockMessage(before.retryAfter) }), { 'Retry-After': String(before.retryAfter) });
    const form = await request.formData().catch(() => null);
    const input = String(form?.get('password') ?? '');
    const cred = await loadCredential(env);
    if (!input || input.length > MAX_PASSWORD || !await memberPasswordMatches(env, input, cred)) {
      const after = await ask('fail');
      await wait(1000);                                       // slows guessing (wait time is not CPU time)
      if (after.locked) return html(429, loginPage({ error: lockMessage(after.retryAfter) }), { 'Retry-After': String(after.retryAfter) });
      return html(401, loginPage({ error: 'パスワードが違います。' }));
    }
    await ask('success');
    const value = await signValue(env, 'session', { exp: Date.now() + SESSION_DAYS * 864e5, v: await memberVersion(env, cred) });
    return redirect('/', { 'Set-Cookie': cookie(value, SESSION_DAYS * 86400) });
  }
  if (pathname === '/logout' && method === 'POST') {
    if (!sameOrigin(request, url)) return text(403, '受け付けられないリクエストです。');
    return redirect('/', { 'Set-Cookie': cookie('', 0) });
  }

  const audio = /^\/audio\/([a-z0-9-]+)(?:\.(mp3|wav))?$/.exec(pathname);
  if (audio) {
    if (method !== 'GET') return text(405, '受け付けられないリクエストです。');
    if (!await hasSession(request, env)) return text(401, '入室が必要です。');
    return serveAudio(request, env, audio[1], url, audio[2]);
  }
  const jacket = /^\/jacket\/([a-z0-9-]+)$/.exec(pathname);
  if (jacket) {
    if (method !== 'GET') return text(405, '受け付けられないリクエストです。');
    if (!await hasSession(request, env)) return text(401, '入室が必要です。');
    const { cat } = await loadCatalog(env);
    const song = cat.songs.find(s => s.id === jacket[1]);
    // Only the jacket object assigned to this song is eligible for delivery.
    const types = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
    const extension = ['jpg', 'png', 'webp'].find(ext => song?.coverKey === `jackets/${jacket[1]}.${ext}`);
    if (!extension) return text(404, 'ジャケットが見つかりません。');
    const object = await env.BUCKET.get(song.coverKey);
    if (!object || object.httpMetadata?.contentType !== types[extension]) return text(404, 'ジャケットが見つかりません。');
    return new Response(object.body, { headers: { 'Content-Type': types[extension], 'Cache-Control': 'no-store' } });
  }
  if (pathname === '/' && method === 'GET') {
    if (!await hasSession(request, env)) return html(200, loginPage({}));
    return html(200, libraryPage((await loadCatalog(env)).cat));
  }
  return html(404, messagePage('ページが見つかりません。'));
}

const PUBLIC_KEY = /^(?:public-catalog\.json|public-audio\/[a-z0-9-]+\.(?:mp3|wav)|public-jackets\/[a-z0-9-]+\.(?:jpg|png|webp))$/;
// read-only view of the bucket limited to the public objects
export const publicOnly = bucket => ({ get: (key, options) => PUBLIC_KEY.test(key) ? bucket.get(key, options) : Promise.resolve(null) });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Always encrypted: plain http is sent to https (except the local test server).
    if (url.protocol === 'http:' && url.hostname !== 'localhost') { url.protocol = 'https:'; return Response.redirect(url.href, 301); }
    // the general listening pages may load Cloudflare Web Analytics (2026-12-03); PRIVATE and admin never do
    const listen = url.pathname === '/listen' || url.pathname.startsWith('/listen/');
    try { return secure(await route(request, env, url), { webAnalytics: listen }); }
    catch (error) { console.error(error); return secure(html(500, messagePage('エラーが発生しました。時間をおいてもう一度お試しください。'))); }
  },
};
