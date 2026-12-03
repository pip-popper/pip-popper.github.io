// PIP POPPER 管理ツール — アクセス解析 (2026-12-03, Claude Code).
//
// Collects, keeps and summarises, for the Producer only:
//   ・Cloudflare Web Analytics (official site and the general listening page): page views and visits (estimates)
//   ・play counts from the PRIVATE Worker (general listening and PRIVATE, counted separately)
//   ・Workers Free usage (requests per day against the free 100,000)
//
// Kept on this PC only, in <tool folder>/.manager/analytics/ (never in Git, never published):
//   days/<YYYY-MM-DD>.json  one file per Japan-time day. A day is written again only until it is final, so
//                           running the sync any number of times never counts anything twice.
//   config.json             dates of setup and of the last sync (no secrets)
//   secrets.dpapi           the Cloudflare API token (read-only analytics), account ID and the play-count read key,
//                           encrypted with Windows DPAPI for this Windows user (no password is ever kept)
//
// Cloudflare keeps Web Analytics for 6 months, exact for 7 days and then thinned out (about 10%). So the newest days
// are fetched first, and a day fetched within 6 days is marked exact and is never replaced by a thinned-out copy.
// Days that could not be fetched any more (tool not opened for over 6 months) are listed as missing, not as 0.
import { readFile, writeFile, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import path from 'node:path';
import { withAdmin } from './listen-admin.mjs';

export const SITE_HOST = 'pip-popper.github.io';
export const SCRIPT_NAME = 'pip-popper-private';
export const WORKERS_FREE_REQUESTS = 100000;
const GRAPHQL = 'https://api.cloudflare.com/client/v4/graphql';
const KEEP_DAYS = 180;              // Cloudflare keeps Web Analytics for about 6 months
const EXACT_DAYS = 6;               // fetched within this many days after the day ended = not thinned out (Cloudflare: 7)
const FINAL_HOURS = 3;              // a day is complete this many hours after it ended (late reports)
const PER_SYNC = 40;                // Cloudflare questions per sync (its limit is 300 per 5 minutes)
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ACCOUNT = /^[0-9a-f]{32}$/;
const CF_TOKEN = /^[A-Za-z0-9_-]{30,100}$/;
const READ_KEY = /^[A-Za-z0-9_-]{43}$/;

export const jstDay = (t = Date.now()) => new Date(t + 9 * 3600e3).toISOString().slice(0, 10);
const dayStart = d => Date.parse(`${d}T00:00:00+09:00`);
const addDays = (d, n) => jstDay(dayStart(d) + n * 86400e3);
const error = (status, message) => ({ status, body: { error: message } });

// ── Windows DPAPI (this Windows user only) through PowerShell; both sides are base64 text ──
function dpapi(mode, b64) {
  const fn = mode === 'protect' ? 'Protect' : 'Unprotect';
  const ps = `$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;$i=[Console]::In.ReadToEnd().Trim();` +
    `[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${fn}([Convert]::FromBase64String($i),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
    { input: b64, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  const out = (r.stdout ?? '').trim();
  if (r.status !== 0 || !/^[A-Za-z0-9+/=]+$/.test(out)) throw new Error('dpapi');
  return out;
}
export const windowsVault = {
  protect: text => dpapi('protect', Buffer.from(text, 'utf8').toString('base64')),
  unprotect: b64 => Buffer.from(dpapi('unprotect', b64), 'base64').toString('utf8'),
};

export function createAnalytics({ root, privateUrl, request = fetch, vault = windowsVault, now = () => Date.now() }) {
  const DIR = path.join(root, '.manager', 'analytics'), DAYS = path.join(DIR, 'days');
  const file = name => path.join(DIR, name);
  const writeSafe = async (f, text) => { await mkdir(path.dirname(f), { recursive: true }); const t = `${f}.tmp`; await writeFile(t, text); await rename(t, f); };
  const readJsonOr = async (f, fallback) => { try { return JSON.parse(await readFile(f, 'utf8')); } catch { return fallback; } };
  const config = () => readJsonOr(file('config.json'), {});
  const saveConfig = async c => writeSafe(file('config.json'), JSON.stringify(c, null, 1) + '\n');
  async function secrets() {
    let raw; try { raw = (await readFile(file('secrets.dpapi'), 'utf8')).trim(); } catch { return {}; }
    try { return JSON.parse(vault.unprotect(raw)); } catch { return { unreadable: true }; }
  }
  const saveSecrets = async s => writeSafe(file('secrets.dpapi'), vault.protect(JSON.stringify(s)));
  const dayFile = d => path.join(DAYS, `${d}.json`);
  const readDay = d => readJsonOr(dayFile(d), null);
  const writeDay = (d, data) => writeSafe(dayFile(d), JSON.stringify(data) + '\n');

  // ── Cloudflare GraphQL (read only) ──
  async function cf(token, query) {
    let r;
    try { r = await request(GRAPHQL, { method: 'POST', signal: AbortSignal.timeout(30000), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) }); }
    catch { throw new Error('Cloudflareに接続できませんでした（インターネット接続を確認してください）。'); }
    let data = null; try { data = await r.json(); } catch {}
    if (r.status === 401 || r.status === 403) throw new Error('Cloudflareのトークンが使えません（権限「Account Analytics：Read」と有効期限を確認してください）。');
    if (!r.ok || !data) throw new Error(`Cloudflareから応答を受け取れませんでした（${r.status}）。`);
    if (data.errors?.length) throw new Error(`Cloudflareの解析データを取得できませんでした：${String(data.errors[0]?.message ?? '').slice(0, 200)}`);
    return data.data;
  }
  // page loads of one Japan-time day (both hosts). Field names follow Cloudflare's Web Analytics (RUM) dataset.
  const webQuery = (account, d) => `{viewer{accounts(filter:{accountTag:"${account}"}){rumPageloadEventsAdaptiveGroups(limit:5000,filter:{datetime_geq:"${new Date(dayStart(d)).toISOString()}",datetime_lt:"${new Date(dayStart(d) + 86400e3).toISOString()}"}){count sum{visits} dimensions{requestHost requestPath refererHost deviceType countryName}}}}}`;
  // Workers requests per UTC day (the free allowance resets at 00:00 UTC)
  const usageQuery = (account, days) => `{viewer{accounts(filter:{accountTag:"${account}"}){${days.map((d, i) => `d${i}:workersInvocationsAdaptive(limit:10,filter:{scriptName:"${SCRIPT_NAME}",datetime_geq:"${d}T00:00:00Z",datetime_leq:"${d}T23:59:59Z"}){sum{requests}}`).join(' ')}}}}`;
  const webRows = data => (data?.viewer?.accounts?.[0]?.rumPageloadEventsAdaptiveGroups ?? []).map(g => ({
    host: String(g.dimensions?.requestHost ?? ''), path: String(g.dimensions?.requestPath ?? '').slice(0, 300), referer: String(g.dimensions?.refererHost ?? '').slice(0, 200),
    device: String(g.dimensions?.deviceType ?? ''), country: String(g.dimensions?.countryName ?? ''), views: Number(g.count) || 0, visits: Number(g.sum?.visits) || 0 }));

  // ── the PRIVATE Worker (read key) ──
  async function worker(key, route, init = {}) {
    let r;
    try { r = await request(new URL(`analytics/api/${route}`, privateUrl), { redirect: 'error', signal: AbortSignal.timeout(30000), ...init, headers: { Authorization: `Bearer ${key}`, ...(init.headers ?? {}) } }); }
    catch { throw Object.assign(new Error('PRIVATEに接続できませんでした。'), { status: 502 }); }
    let data = null; try { data = await r.json(); } catch {}
    if (!r.ok) throw Object.assign(new Error(data?.error ?? (r.status === 404 ? 'PRIVATE側がまだアクセス解析に対応していません（Workerの更新前）。' : 'PRIVATEで処理できませんでした。')), { status: r.status });
    return data;
  }

  // ── setup ──
  async function setupCloudflare(body) {
    const token = String(body?.cfToken ?? '').trim(), account = String(body?.accountId ?? '').trim().toLowerCase();
    if (!CF_TOKEN.test(token)) return error(400, 'Cloudflareの APIトークンを貼り付けてください（英数字のみ）。');
    if (!ACCOUNT.test(account)) return error(400, 'アカウントID（32文字の英数字）を貼り付けてください。');
    try { await cf(token, webQuery(account, jstDay(now()))); } catch (e) { return error(400, e.message); }
    const s = await secrets(); if (s.unreadable) return error(500, '保存済みの設定を読み取れませんでした。');
    await saveSecrets({ ...s, cfToken: token, accountId: account });
    const c = await config(); await saveConfig({ ...c, setupAt: c.setupAt ?? new Date(now()).toISOString(), cloudflareAt: new Date(now()).toISOString() });
    return { status: 200, body: { ok: true, message: 'Cloudflareの解析データを読み取れることを確認し、このパソコンに暗号化して保存しました。' } };
  }
  async function setupPrivate(body) {
    const key = randomBytes(32).toString('base64url');
    const sha256 = createHash('sha256').update(key).digest('hex');
    const r = await withAdmin(privateUrl, body?.adminPassword, async call => {
      const res = await call('analytics-key', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sha256 }) });
      let data = null; try { data = await res.json(); } catch {}
      return res.ok ? { status: 200, body: data } : error(res.status, res.status === 404 ? 'PRIVATE側がまだアクセス解析に対応していません（Workerの更新前）。' : data?.error ?? 'PRIVATEで処理できませんでした。');
    }, request);
    if (r.status !== 200) return r;
    const s = await secrets(); if (s.unreadable) return error(500, '保存済みの設定を読み取れませんでした。');
    await saveSecrets({ ...s, readKey: key });
    const c = await config(); await saveConfig({ ...c, setupAt: c.setupAt ?? new Date(now()).toISOString(), privateAt: new Date(now()).toISOString() });
    return { status: 200, body: { ok: true, message: '再生回数の読み取りを設定しました（読み取り専用の鍵をこのパソコンに暗号化して保存）。' } };
  }
  async function forget(body) {
    if (body?.confirm !== true) return error(400, '確認が必要です。');
    const which = body.which === 'cloudflare' ? ['cfToken', 'accountId'] : body.which === 'private' ? ['readKey'] : null;
    if (!which) return error(400, '対象を確認してください。');
    const s = await secrets(); for (const k of which) delete s[k];
    if (Object.keys(s).filter(k => k !== 'unreadable').length) await saveSecrets(s); else await rm(file('secrets.dpapi'), { force: true });
    return { status: 200, body: { ok: true, message: 'このパソコンに保存していた接続情報を削除しました（集計済みのデータは残ります）。' } };
  }

  // ── sync: newest days first; each day file is replaced only while it is not final ──
  let syncing = null;
  function sync() { return syncing ??= runSync().finally(() => { syncing = null; }); }
  async function runSync() {
    const s = await secrets(), c = await config(), t = now(), today = jstDay(t), report = { web: 0, plays: 0, errors: [] };
    if (!s.cfToken && !s.readKey && !s.unreadable) return report;     // not set up: nothing is written
    if (s.unreadable) { report.errors.push('保存済みの接続情報を読み取れません（別のWindowsユーザー・別のパソコンでは使えません）。接続をやり直してください。'); }
    const isFinal = d => t >= dayStart(d) + 86400e3 + FINAL_HOURS * 3600e3;
    const isExact = d => t < dayStart(d) + 86400e3 + EXACT_DAYS * 86400e3;
    const oldest = addDays(today, -KEEP_DAYS + 1);
    if (s.cfToken && s.accountId) {
      let asked = 0;
      for (let d = today; d >= oldest && asked < PER_SYNC; d = addDays(d, -1)) {
        const have = await readDay(d);
        if (have?.web?.final) continue;
        asked++;
        try {
          const rows = webRows(await cf(s.cfToken, webQuery(s.accountId, d)));
          const latest = await readDay(d) ?? {};
          await writeDay(d, { ...latest, day: d, web: { rows, fetchedAt: new Date(t).toISOString(), final: isFinal(d), exact: isExact(d) } });
          report.web++;
        } catch (e) { report.errors.push(e.message); break; }
      }
      try {
        const utc = [...Array(7)].map((_, i) => new Date(t - i * 86400e3).toISOString().slice(0, 10));
        const data = await cf(s.cfToken, usageQuery(s.accountId, utc));
        const acc = data?.viewer?.accounts?.[0] ?? {};
        c.usage = { fetchedAt: new Date(t).toISOString(), days: utc.map((d, i) => ({ day: d, requests: (acc[`d${i}`] ?? []).reduce((n, g) => n + (Number(g.sum?.requests) || 0), 0) })) };
      } catch (e) { if (!report.errors.includes(e.message)) report.errors.push(e.message); }
    }
    if (s.readKey) {
      try {
        // from the day after the last final one (or from setup); the Worker keeps every day, so nothing is lost
        const files = (await readdir(DAYS).catch(() => [])).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
        let from = c.playsFrom ?? jstDay(Date.parse(c.privateAt ?? new Date(t).toISOString()));
        for (const f of files) { const d = f.slice(0, 10); if (d >= from && (await readDay(d))?.plays?.final) from = addDays(d, 1); else if (d >= from) break; }
        if (from > today) from = today;
        const data = await worker(s.readKey, `plays?from=${from}&to=${today}`);
        for (let d = from; d <= today; d = addDays(d, 1)) {
          const v = data.days?.[d] ?? { total: 0, counts: {} };
          const latest = await readDay(d) ?? {};
          if (latest.plays?.final) continue;
          await writeDay(d, { ...latest, day: d, plays: { counts: v.counts ?? {}, total: Number(v.total) || 0, capped: !!v.capped, final: d < today && isFinal(d), fetchedAt: new Date(t).toISOString() } });
          report.plays++;
        }
        c.playsFrom ??= from;
      } catch (e) { report.errors.push(e.message); }
    }
    c.lastSync = { at: new Date(t).toISOString(), errors: report.errors };
    await saveConfig(c);
    return report;
  }

  // ── summary for the screen ──
  async function titles() {
    const out = {};
    for (const id of await readdir(path.join(root, 'tracks')).catch(() => [])) {
      try { out[id] = JSON.parse(await readFile(path.join(root, 'tracks', id, 'track.json'), 'utf8')).title; } catch {}
    }
    return out;
  }
  const PAGE_LABEL = { '/': 'トップページ', '/history/': 'ヒストリー', '/other-works/': 'その他の作品', '/about/': 'アーティスト紹介', '/listen/': '一般視聴ページ' };
  async function summary(range = '30') {
    const s = await secrets(), c = await config(), t = now(), today = jstDay(t);
    const files = (await readdir(DAYS).catch(() => [])).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    const days = []; for (const f of files) { const d = await readDay(f.slice(0, 10)); if (d && DAY.test(d.day)) days.push(d); }
    const names = await titles();
    const listenHost = new URL(privateUrl).host;
    const isSite = r => r.host === SITE_HOST, isListen = r => r.host === listenHost && /^\/listen\/?$/.test(r.path);
    const songOfPath = p => /^\/tracks\/([a-z0-9-]+)\/?(index\.html)?$/.exec(p)?.[1] ?? null;
    const sum = (list, pick) => list.reduce((n, d) => n + pick(d), 0);
    const webOf = (d, f) => (d.web?.rows ?? []).filter(f);
    const totals = list => ({
      siteViews: sum(list, d => webOf(d, isSite).reduce((n, r) => n + r.views, 0)),
      siteVisits: sum(list, d => webOf(d, isSite).reduce((n, r) => n + r.visits, 0)),
      listenViews: sum(list, d => webOf(d, isListen).reduce((n, r) => n + r.views, 0)),
      listenPlays: sum(list, d => Object.entries(d.plays?.counts ?? {}).filter(([k]) => k.split('|')[1] === 'listen').reduce((n, [, v]) => n + v, 0)),
      privatePlays: sum(list, d => Object.entries(d.plays?.counts ?? {}).filter(([k]) => k.split('|')[1] === 'private').reduce((n, [, v]) => n + v, 0)),
      thinned: list.some(d => d.web && !d.web.exact),
      partial: list.some(d => (d.web && !d.web.final) || (d.plays && !d.plays.final)),
    });
    const within = (from, to = today) => days.filter(d => d.day >= from && d.day <= to);
    const periods = {
      today: totals(within(today)), yesterday: totals(within(addDays(today, -1), addDays(today, -1))),
      week: totals(within(addDays(today, -6))), month: totals(within(addDays(today, -29))), all: totals(days),
    };
    const daily = [...Array(30)].map((_, i) => addDays(today, i - 29)).map(day => ({ day, ...totals(days.filter(d => d.day === day)), fetched: days.some(d => d.day === day && d.web) }));
    const monthly = [...new Set(days.map(d => d.day.slice(0, 7)))].sort().map(month => ({ month, ...totals(days.filter(d => d.day.startsWith(month))) }));
    const sel = range === 'all' ? days : range === '7' ? within(addDays(today, -6)) : within(addDays(today, -29));
    const songs = {};
    const song = id => songs[id] ??= { id, title: names[id] ?? id, views: 0, listenPlays: 0, privatePlays: 0 };
    for (const d of sel) {
      for (const r of webOf(d, isSite)) { const id = songOfPath(r.path); if (id) song(id).views += r.views; }
      for (const [k, v] of Object.entries(d.plays?.counts ?? {})) { const [id, place] = k.split('|'); if (place === 'listen') song(id).listenPlays += v; else if (place === 'private') song(id).privatePlays += v; }
    }
    const count = (rows, key) => { const m = new Map(); for (const r of rows) m.set(key(r), (m.get(key(r)) ?? 0) + r.views); return [...m].sort((a, b) => b[1] - a[1]); };
    const selRows = sel.flatMap(d => (d.web?.rows ?? []).filter(r => isSite(r) || isListen(r)));
    const external = r => r.referer && r.referer !== SITE_HOST && r.referer !== listenHost;
    const pages = count(selRows, r => isListen(r) ? '/listen/' : r.path.replace(/index\.html$/, '')).slice(0, 15)
      .map(([p, views]) => ({ path: p, label: PAGE_LABEL[p] ?? (songOfPath(p) ? `曲：${names[songOfPath(p)] ?? songOfPath(p)}` : p), views }));
    const sources = count(selRows.filter(r => !r.referer || external(r)), r => r.referer || '').slice(0, 15).map(([host, views]) => ({ host: host || '直接・ブックマーク・不明', views }));
    const devicesWeb = count(selRows, r => r.device || 'unknown').map(([device, views]) => ({ device, views }));
    const devicesPlays = {}; for (const d of sel) for (const [k, v] of Object.entries(d.plays?.counts ?? {})) { const dv = k.split('|')[2]; devicesPlays[dv] = (devicesPlays[dv] ?? 0) + v; }
    // days that can no longer be fetched (more than 6 months ago and never saved), counted from the setup date
    const since = c.setupAt ? jstDay(Date.parse(c.setupAt)) : null;
    let missing = 0; if (since && s.cfToken) for (let d = since; d < addDays(today, -KEEP_DAYS + 1); d = addDays(d, 1)) if (!days.some(x => x.day === d && x.web)) missing++;
    return { status: 200, body: {
      connected: { cloudflare: !!(s.cfToken && s.accountId), private: !!s.readKey, unreadable: !!s.unreadable },
      setupAt: c.setupAt ?? null, lastSync: c.lastSync ?? null, usage: c.usage ?? null, freeRequests: WORKERS_FREE_REQUESTS,
      today, range: ['7', '30', 'all'].includes(range) ? range : '30', periods, daily, monthly,
      songs: Object.values(songs), pages, sources, devicesWeb, devicesPlays, missingDays: missing,
      cappedDays: days.filter(d => d.plays?.capped).map(d => d.day) } };
  }

  // ── the Producer's excluded devices (live from the Worker) ──
  async function devices() {
    const s = await secrets(); if (!s.readKey) return error(409, '先に「再生回数の読み取り」を設定してください。');
    try { return { status: 200, body: await worker(s.readKey, 'devices') }; } catch (e) { return error(e.status ?? 502, e.message); }
  }
  async function deviceCode(body) {
    const s = await secrets(); if (!s.readKey) return error(409, '先に「再生回数の読み取り」を設定してください。');
    const label = String(body?.label ?? '').trim();
    if (!label || label.length > 30) return error(400, '端末の名前を30文字以内で入力してください（例：自宅のPC、iPhone）。');
    try {
      const r = await worker(s.readKey, 'device-code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label }) });
      return { status: 200, body: { ...r, url: `https://${SITE_HOST}/optout/?c=${encodeURIComponent(r.code)}` } };
    } catch (e) { return error(e.status ?? 502, e.message); }
  }
  async function deviceDelete(body) {
    const s = await secrets(); if (!s.readKey) return error(409, '先に「再生回数の読み取り」を設定してください。');
    if (body?.confirm !== true) return error(400, '確認が必要です。');
    try { return { status: 200, body: await worker(s.readKey, 'devices/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: String(body.id ?? '') }) }) }; }
    catch (e) { return error(e.status ?? 502, e.message); }
  }

  return { sync, summary, setupCloudflare, setupPrivate, forget, devices, deviceCode, deviceDelete, dir: DIR };
}
