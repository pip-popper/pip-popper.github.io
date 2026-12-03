// PIP POPPER アクセス解析 (2026-12-03, Claude Code) — play counts and the Producer's "do not count this device" list.
//
// What is stored (Durable Object "ANALYTICS", one instance): per Japan-time day, per song × place (listen | private)
// × device kind (pc | mobile | tablet), a number. Nothing about the listener: no IP address, no browser text, no
// cookie, no device ID. The only device records are the Producer's own excluded devices (a label the Producer typed,
// a random ID made on that device, and dates).
//
// Who can read: only the manager tool, with a read key whose SHA-256 is in the private R2 (auth/analytics-key.json).
// The key is made by the manager and set through the admin API (administrator password). It can read counts and
// manage the excluded-device list; it cannot touch audio, catalogs, passwords or anything else.
//
// Never a reason to stop listening: the page sends the count after playback has started and ignores the answer;
// any failure here answers 204. A daily cap keeps counting far inside the Workers Free allowance.
import { json, text, sameOrigin, sameBytes, enc, guard, connection, wait, lockMessage } from './common.js';

export const PLAY_DAILY_CAP = 5000;            // plays counted per day (all songs); more are ignored that day
export const ANALYTICS_KEY = 'auth/analytics-key.json';
const ID = /^[a-z0-9-]{1,128}$/;
const DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE = /^[A-HJ-NP-Z2-9]{8}$/;              // no 0/O/1/I: easy to type on a phone
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CODE_MINUTES = 30;
const MAX_DEVICES = 20;

export const jstDay = (t = Date.now()) => new Date(t + 9 * 3600e3).toISOString().slice(0, 10);
// device kind only (the browser text itself is never stored). iPadOS Safari presents itself as a Mac: counted as pc.
export const deviceOf = ua => /iPad|Tablet|PlayBook|Silk|Android(?!.*Mobile)/i.test(ua ?? '') ? 'tablet'
  : /Mobi|iPhone|iPod|Android/i.test(ua ?? '') ? 'mobile' : 'pc';
const sha256hex = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');

// ── Durable Object: all writes of one kind go through this single instance (no two writers at once) ──
export class AnalyticsStore {
  constructor(ctx) { this.storage = ctx.storage; }
  async fetch(request) {
    const op = new URL(request.url).pathname.slice(1);
    const d = await request.json().catch(() => ({}));
    const s = this.storage, now = Date.now();
    if (op === 'play') {
      const key = `d:${d.day}`, day = (await s.get(key)) ?? { total: 0, counts: {} };
      if (day.total >= PLAY_DAILY_CAP) {
        if (!day.capped) { day.capped = true; await s.put(key, day); }    // written once; the rest of the day costs no writes
        return Response.json({ counted: false });
      }
      const k = `${d.track}|${d.place}|${d.device}`;
      day.counts[k] = (day.counts[k] ?? 0) + 1; day.total++;
      await s.put(key, day);
      return Response.json({ counted: true });
    }
    if (op === 'plays') {
      const m = await s.list({ start: `d:${d.from}`, end: `d:${d.to}~` });
      return Response.json({ days: Object.fromEntries([...m].map(([k, v]) => [k.slice(2), v])) });
    }
    if (op === 'today') return Response.json({ day: d.day, ...((await s.get(`d:${d.day}`)) ?? { total: 0, counts: {} }) });
    if (op === 'code') {
      for (const [k, v] of await s.list({ prefix: 'c:' })) if (v.exp < now) await s.delete(k);
      if ((await s.list({ prefix: 'v:' })).size >= MAX_DEVICES) return Response.json({ error: 'full' });
      await s.put(`c:${d.code}`, { label: d.label, exp: now + CODE_MINUTES * 60e3 });
      return Response.json({ ok: true, expiresAt: new Date(now + CODE_MINUTES * 60e3).toISOString() });
    }
    if (op === 'optout') {
      const vk = `v:${d.deviceId}`;
      if (d.off === false) { const had = await s.get(vk); if (had) await s.delete(vk); return Response.json({ registered: false, removed: !!had }); }
      if (d.code) {
        const c = await s.get(`c:${d.code}`);
        if (!c || c.exp < now) return Response.json({ registered: !!await s.get(vk), badCode: true });
        await s.delete(`c:${d.code}`);
        const was = await s.get(vk);
        const dev = { label: c.label, registeredAt: was?.registeredAt ?? new Date(now).toISOString(), confirmedAt: new Date(now).toISOString() };
        await s.put(vk, dev);
        return Response.json({ registered: true, ...dev });
      }
      const dev = await s.get(vk);
      if (!dev) return Response.json({ registered: false });            // unknown devices are never added without a code
      dev.confirmedAt = new Date(now).toISOString(); await s.put(vk, dev);
      return Response.json({ registered: true, ...dev });
    }
    if (op === 'devices') return Response.json({ devices: [...await s.list({ prefix: 'v:' })].map(([k, v]) => ({ id: k.slice(2), ...v })) });
    if (op === 'delete-device') { const had = await s.get(`v:${d.id}`); if (had) await s.delete(`v:${d.id}`); return Response.json({ ok: !!had }); }
    return new Response('not found', { status: 404 });
  }
}
const store = (env, op, data) => env.ANALYTICS.get(env.ANALYTICS.idFromName('pip-popper'))
  .fetch(`https://analytics/${op}`, { method: 'POST', body: JSON.stringify(data ?? {}) }).then(r => r.json());

// ── from the listening pages: "this song started playing" (place: listen | private) ──
// ids(): the songs that page can play right now. The answer is always 204 and says nothing.
export async function countPlay(request, env, place, ids) {
  const done = new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  try {
    if (request.method !== 'POST' || !env.ANALYTICS || !sameOrigin(request, new URL(request.url))) return done;
    const body = await request.text();
    if (body.length > 300) return done;
    const id = JSON.parse(body)?.id;
    if (typeof id !== 'string' || !ID.test(id) || !(await ids()).includes(id)) return done;
    await store(env, 'play', { day: jstDay(), track: id, place, device: deviceOf(request.headers.get('User-Agent')) });
  } catch (error) { console.error('play count skipped'); }
  return done;
}

// ── the Producer's own device: /listen/optout (page) and /listen/api/optout ──
export async function optoutApi(request, env) {
  if (request.method !== 'POST' || !sameOrigin(request, new URL(request.url))) return text(403, '受け付けられないリクエストです。');
  if (!env.ANALYTICS) return json(503, { error: '準備中です。' });
  const body = await request.json().catch(() => ({}));
  if (!DEVICE_ID.test(body?.deviceId ?? '')) return json(400, { error: '形式が正しくありません。' });
  const code = typeof body.code === 'string' && body.code ? body.code.toUpperCase() : null;
  if (code && !CODE.test(code)) return json(400, { error: 'コードの形式が正しくありません。' });
  // wrong codes are counted per connection like a password (5 in 10 minutes → 15 minutes lock)
  const ask = code ? guard(env, `optout:${connection(request)}`, 'member') : null;
  if (ask) { const st = await ask('check'); if (st.locked) return json(429, { error: lockMessage(st.retryAfter) }); }
  const r = await store(env, 'optout', { deviceId: body.deviceId, code, off: body.off === false ? false : true });
  if (ask && r.badCode) { await ask('fail'); await wait(500); }
  return json(200, { registered: !!r.registered, label: r.label ?? null, registeredAt: r.registeredAt ?? null, confirmedAt: r.confirmedAt ?? null, badCode: !!r.badCode, removed: !!r.removed });
}

// ── manager tool: /analytics/api/... with "Authorization: Bearer <read key>" ──
async function keyOk(request, env) {
  const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get('Authorization') ?? '');
  let saved = null;
  try { saved = await (await env.BUCKET.get(ANALYTICS_KEY))?.json(); } catch {}
  if (!saved || !/^[0-9a-f]{64}$/.test(saved.sha256 ?? '')) return 'unset';
  if (!m) return false;
  return sameBytes(enc.encode(await sha256hex(m[1])), enc.encode(saved.sha256));
}
export async function analyticsApi(request, env, url) {
  const mine = guard(env, `analytics:${connection(request)}`, 'admin');
  const st = await mine('check');
  if (st.locked) return json(429, { error: lockMessage(st.retryAfter) });
  const ok = await keyOk(request, env);
  if (ok === 'unset') return json(409, { error: 'アクセス解析の読み取り用の鍵がまだ設定されていません。' });
  if (!ok) { await mine('fail'); await wait(1000); return json(401, { error: '読み取り用の鍵が違います。' }); }
  if (!env.ANALYTICS) return json(503, { error: '再生回数の記録はまだ準備されていません（Workerの更新前）。' });
  const path = url.pathname.slice('/analytics/api/'.length), method = request.method;
  if (path === 'plays' && method === 'GET') {
    const from = url.searchParams.get('from') ?? '2026-01-01', to = url.searchParams.get('to') ?? jstDay();
    if (!DAY.test(from) || !DAY.test(to) || from > to) return json(400, { error: '期間の形式が正しくありません。' });
    return json(200, { ...(await store(env, 'plays', { from, to })), today: jstDay(), cap: PLAY_DAILY_CAP });
  }
  if (path === 'status' && method === 'GET') return json(200, { today: await store(env, 'today', { day: jstDay() }), cap: PLAY_DAILY_CAP });
  if (path === 'devices' && method === 'GET') return json(200, await store(env, 'devices'));
  if (path === 'device-code' && method === 'POST') {
    const label = String((await request.json().catch(() => ({})))?.label ?? '').trim();
    if (!label || label.length > 30) return json(400, { error: '端末の名前を30文字以内で入力してください。' });
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', bytes = crypto.getRandomValues(new Uint8Array(8));
    const code = [...bytes].map(b => alphabet[b % alphabet.length]).join('');
    const r = await store(env, 'code', { code, label });
    if (r.error === 'full') return json(409, { error: `登録できる端末は${MAX_DEVICES}台までです。使わない端末を削除してください。` });
    return json(200, { code, expiresAt: r.expiresAt });
  }
  if (path === 'devices/delete' && method === 'POST') {
    const id = (await request.json().catch(() => ({})))?.id;
    if (!DEVICE_ID.test(id ?? '')) return json(400, { error: '形式が正しくありません。' });
    return json(200, await store(env, 'delete-device', { id }));
  }
  return json(404, { error: '見つかりません。' });
}

// admin API (admin cookie + X-PP-Admin): the manager sets the SHA-256 of its read key (replacing any earlier one)
export async function setAnalyticsKey(request, env) {
  const body = await request.json().catch(() => ({}));
  if (!/^[0-9a-f]{64}$/.test(body?.sha256 ?? '')) return json(400, { error: '形式が正しくありません。' });
  await env.BUCKET.put(ANALYTICS_KEY, JSON.stringify({ sha256: body.sha256, setAt: new Date().toISOString() }), { httpMetadata: { contentType: 'application/json' } });
  return json(200, { ok: true, message: 'アクセス解析の読み取り用の鍵を設定しました。' });
}
