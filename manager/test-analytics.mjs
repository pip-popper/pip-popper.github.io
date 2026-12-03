// node manager/test-analytics.mjs — 管理ツールのアクセス解析 (2026-12-03).
// Cloudflare GraphQL is imitated; PRIVATE is the real Worker code on the local imitation (private/dev/mock-env.mjs).
// Temporary folders only: the real tool folder, Cloudflare and real passwords are never touched.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAnalytics, windowsVault, jstDay } from './analytics.mjs';
import worker from '../private/worker/src/index.js';
import { mockEnv } from '../private/dev/mock-env.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'pp-manager-analytics-'));
let fail = 0;
const ok = (c, name) => { console.log(`${c ? 'OK ' : 'NG '} ${name}`); if (!c) fail++; };
const PRIVATE = new URL('https://pip-popper-private.pip-popper-private.workers.dev/');
const ADMIN = 'admin-pass-123456';
const TOKEN = 'cf_test_token_0123456789abcdefghijklmnop', ACCOUNT = '0123456789abcdef0123456789abcdef';

// tool folder copy: two songs
const root = path.join(tmp, 'tool');
for (const [id, title] of [['manner', 'マナー'], ['anniversary', 'Anniversary']]) { mkdirSync(path.join(root, 'tracks', id), { recursive: true }); writeFileSync(path.join(root, 'tracks', id, 'track.json'), JSON.stringify({ title })); }
const r2 = path.join(tmp, 'r2'); mkdirSync(r2, { recursive: true });
const env = mockEnv({ r2Dir: r2, publicDir: path.join(here, '..', 'private', 'worker', 'public'), vars: { PRIVATE_PASSWORD: 'member-pass-1', SESSION_KEY: 'k'.repeat(48), ADMIN_PASSWORD: ADMIN } });
const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(997, 1)]);
await env.BUCKET.put('public-audio/manner.mp3', mp3, {});
await env.BUCKET.put('public-catalog.json', JSON.stringify({ version: 1, songs: [{ id: 'manner', title: 'Manner', classification: 'general', publicAudioApproved: true, audioKey: 'public-audio/manner.mp3', size: mp3.length }] }), {});

// Cloudflare imitation: one row set per Japan day; asked days are recorded
let T = Date.parse('2026-12-03T12:00:00+09:00');
const asked = [];
let cfFail = null, cfTokenSeen = null;
const rowsFor = day => [
  { count: 10, sum: { visits: 4 }, dimensions: { requestHost: 'pip-popper.github.io', requestPath: '/', refererHost: 'www.google.com', deviceType: 'desktop', countryName: 'JP' } },
  { count: 5, sum: { visits: 1 }, dimensions: { requestHost: 'pip-popper.github.io', requestPath: '/tracks/manner/', refererHost: 'pip-popper.github.io', deviceType: 'mobile', countryName: 'JP' } },
  { count: 3, sum: { visits: 3 }, dimensions: { requestHost: 'pip-popper-private.pip-popper-private.workers.dev', requestPath: '/listen/', refererHost: '', deviceType: 'mobile', countryName: 'JP' } },
  { count: 7, sum: { visits: 0 }, dimensions: { requestHost: 'pip-popper-private.pip-popper-private.workers.dev', requestPath: '/', refererHost: '', deviceType: 'desktop', countryName: 'JP' } },   // PRIVATE: never counted
];
async function cloudflare(init) {
  cfTokenSeen = init.headers.Authorization;
  if (cfFail) return Response.json({ data: null, errors: [{ message: cfFail }] });
  const q = JSON.parse(init.body).query;
  if (q.includes('rumPageloadEventsAdaptiveGroups')) {
    const from = /datetime_geq:"([^"]+)"/.exec(q)[1], day = jstDay(Date.parse(from));
    asked.push(day);
    return Response.json({ data: { viewer: { accounts: [{ rumPageloadEventsAdaptiveGroups: Date.parse(from) > T ? [] : rowsFor(day) }] } } });
  }
  const acc = {}; for (const m of q.matchAll(/(d\d+):workersInvocationsAdaptive/g)) acc[m[1]] = [{ sum: { requests: 1200 } }];
  return Response.json({ data: { viewer: { accounts: [acc] } } });
}
const request = async (url, init = {}) => {
  if (String(url) === 'https://api.cloudflare.com/client/v4/graphql') return cloudflare(init);
  const headers = new Headers(init.headers ?? {}); headers.set('CF-Connecting-IP', '203.0.113.7');
  return worker.fetch(new Request(String(url), { ...init, headers }), env);
};
const vault = { protect: t => Buffer.from(`v1:${[...t].reverse().join('')}`).toString('base64'), unprotect: b => [...Buffer.from(b, 'base64').toString('utf8').slice(3)].reverse().join('') };
const A = createAnalytics({ root, privateUrl: PRIVATE, request, vault, now: () => T });
const dayFile = d => path.join(A.dir, 'days', `${d}.json`);
const readDay = d => JSON.parse(readFileSync(dayFile(d), 'utf8'));
const shift = (d, n) => jstDay(Date.parse(`${d}T00:00:00+09:00`) + n * 86400e3);

try {
  console.log('1. 設定前');
  let rep = await A.sync();
  ok(!existsSync(A.dir) && !rep.errors.length, '未設定のときは何も取りに行かず、何も書かない');
  let s = (await A.summary()).body;
  ok(!s.connected.cloudflare && !s.connected.private && s.periods.all.siteViews === 0, '未設定の画面用データ（接続なし・0件）');

  console.log('2. Cloudflareの接続');
  ok((await A.setupCloudflare({ cfToken: 'short', accountId: ACCOUNT })).status === 400, '形式の違うトークンは受け付けない');
  ok((await A.setupCloudflare({ cfToken: TOKEN, accountId: 'xyz' })).status === 400, '形式の違うアカウントIDは受け付けない');
  cfFail = 'not authorized for that account';
  let r = await A.setupCloudflare({ cfToken: TOKEN, accountId: ACCOUNT });
  ok(r.status === 400 && r.body.error.includes('not authorized') && !existsSync(path.join(A.dir, 'secrets.dpapi')), '読み取れないトークンは保存しない（Cloudflareの理由を表示）');
  cfFail = null; asked.length = 0;
  r = await A.setupCloudflare({ cfToken: TOKEN, accountId: ACCOUNT });
  ok(r.status === 200 && cfTokenSeen === `Bearer ${TOKEN}`, '読み取りを確認してから保存する');
  const stored = readFileSync(path.join(A.dir, 'secrets.dpapi'), 'utf8');
  ok(!stored.includes(TOKEN) && !Buffer.from(stored, 'base64').toString().includes(TOKEN), 'トークンは平文で保存しない（暗号化して保存）');
  ok(!readFileSync(path.join(A.dir, 'config.json'), 'utf8').includes(TOKEN), '設定ファイルにトークンを書かない');

  console.log('3. 取り込み（新しい日から・確定・正確さ）');
  asked.length = 0;
  rep = await A.sync();
  const today = jstDay(T);
  ok(asked[0] === today && asked.length === 40 && rep.web === 40, '新しい日から順に、1回の取り込みは40日分まで（Cloudflareの回数制限より十分少ない）');
  ok(readDay(today).web.final === false && readDay(shift(today, -1)).web.final === true, '今日は集計途中、昨日以前は確定');
  ok(readDay(shift(today, -5)).web.exact === true && readDay(shift(today, -8)).web.exact === false, '6日以内に取り込んだ日は「正確」、それより古い日は「間引き後の推計」');
  asked.length = 0;
  await A.sync();
  ok(asked[0] === today && !asked.includes(shift(today, -1)) && asked.includes(shift(today, -40)), '確定した日は取り直さない（重複集計なし）。続きの古い日を取り込む');
  for (let i = 0; i < 4; i++) await A.sync();
  asked.length = 0; await A.sync();
  ok(asked.length === 1 && asked[0] === today, '保存期間（180日）を取り込み終えたら、今日だけを取り直す');
  ok(readdirSync(path.join(A.dir, 'days')).length === 180, '1日1ファイル・180日分');

  console.log('4. 集計');
  s = (await A.summary('30')).body;
  ok(s.periods.today.siteViews === 15 && s.periods.today.siteVisits === 5 && s.periods.today.listenViews === 3, '今日：公式サイト表示15・訪問5・一般視聴ページ表示3（PRIVATEのページは数えない）');
  ok(s.periods.week.siteViews === 105 && s.periods.month.siteViews === 450 && s.periods.all.siteViews === 180 * 15, '週間・月間・累計');
  ok(s.periods.all.thinned && !s.periods.week.thinned, '間引き後の日を含む期間には印が付く');
  ok(s.daily.length === 30 && s.daily[29].day === today && s.monthly.length >= 6, '日別30日・月別の推移');
  ok(s.songs.find(x => x.id === 'manner')?.views === 150 && s.songs.find(x => x.id === 'manner')?.title === 'マナー', '曲ページの表示を曲ごとに集計（曲名つき）');
  ok(s.sources[0].host === 'www.google.com' && !s.sources.some(x => x.host === 'pip-popper.github.io'), 'アクセス元：外部サイトと直接アクセス（サイト内の移動は除く）');
  ok(s.devicesWeb.find(d => d.device === 'mobile')?.views === 240 && s.devicesWeb.find(d => d.device === 'desktop')?.views === 300, 'PC・スマホの割合（PRIVATEのページは含まない）');
  ok(s.usage?.days.length === 7 && s.usage.days[0].requests === 1200 && s.freeRequests === 100000, '無料枠の使用量（直近7日の1日あたりのリクエスト数）');

  console.log('5. 長期間起動しなかった場合');
  const before = readFileSync(dayFile(shift(today, -2)), 'utf8');
  T += 20 * 86400e3;
  const later = jstDay(T);
  asked.length = 0; rep = await A.sync();
  ok(asked.includes(shift(later, -10)) && !asked.includes(shift(today, -2)), '起動しなかった20日間を取り込み、確定済みの日は取り直さない');
  ok(readFileSync(dayFile(shift(today, -2)), 'utf8') === before, '正確な日の記録は、後から間引き後の値で上書きしない');
  ok(readDay(shift(later, -15)).web.exact === false && readDay(shift(later, -3)).web.exact === true, '7日を過ぎた日は推計として記録');
  cfFail = 'rate limited';
  const keep = readFileSync(dayFile(later), 'utf8');
  rep = await A.sync();
  ok(rep.errors.some(e => e.includes('rate limited')) && readFileSync(dayFile(later), 'utf8') === keep, 'Cloudflareが失敗しても、保存済みの記録は変えない（理由を表示）');
  cfFail = null;
  s = (await A.summary()).body;
  ok(s.lastSync.errors.length === 1, '前回の取り込みの問題を画面に出せる');

  console.log('6. 再生回数（PRIVATE）');
  T = Date.now();                 // the Worker counts by the real clock
  ok((await A.setupPrivate({ adminPassword: 'wrong-password-x' })).status === 403, '管理者パスワードが違うと設定しない');
  ok((await A.devices()).status === 409, '設定前は端末の管理を使えない');
  r = await A.setupPrivate({ adminPassword: ADMIN });
  ok(r.status === 200 && existsSync(path.join(r2, 'auth', 'analytics-key.json')), '管理者パスワードで、読み取り用の鍵（の照合値）をPRIVATEに設定');
  const sec = vault.unprotect(readFileSync(path.join(A.dir, 'secrets.dpapi'), 'utf8'));
  ok(JSON.parse(sec).readKey?.length === 43 && JSON.parse(sec).cfToken === TOKEN && !sec.includes(ADMIN), '読み取り用の鍵を暗号化して保存。管理者パスワードは保存しない');
  const O = PRIVATE.origin;
  for (let i = 0; i < 3; i++) await worker.fetch(new Request(`${O}/listen/api/play`, { method: 'POST', headers: { Origin: O, 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (iPhone) Mobile' }, body: JSON.stringify({ id: 'manner' }) }), env);
  rep = await A.sync();
  const realToday = jstDay();     // the Worker counts by the real clock
  ok(existsSync(dayFile(realToday)) && readDay(realToday).plays.total === 3, '再生回数を日ごとに取り込む');
  s = (await A.summary('all')).body;
  ok(s.periods.all.listenPlays === 3 && s.periods.all.privatePlays === 0 && s.devicesPlays.mobile === 3, '一般視聴とPRIVATEを分けて集計・再生の端末区分');
  ok(s.songs.find(x => x.id === 'manner').listenPlays === 3, '曲ごとの再生回数');

  console.log('7. Producerの端末を数えない設定');
  ok((await A.deviceCode({ label: '' })).status === 400, '端末の名前は必須');
  r = await A.deviceCode({ label: '自宅のPC' });
  ok(r.status === 200 && r.body.url === `https://pip-popper.github.io/optout/?c=${r.body.code}`, '登録用のアドレス（公式サイトのoptout、コードつき）');
  const deviceId = crypto.randomUUID();
  const opt = await worker.fetch(new Request(`${O}/listen/api/optout`, { method: 'POST', headers: { Origin: O, 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.8' }, body: JSON.stringify({ deviceId, code: r.body.code }) }), env);
  ok((await opt.json()).registered === true, 'その端末で開くと登録される');
  let list = (await A.devices()).body.devices;
  ok(list.length === 1 && list[0].label === '自宅のPC' && list[0].id === deviceId, '管理ツールの一覧に表示');
  ok((await A.deviceDelete({ id: deviceId })).status === 400, '削除は確認が必要');
  ok((await A.deviceDelete({ id: deviceId, confirm: true })).body.ok === true && (await A.devices()).body.devices.length === 0, '一覧から削除');

  console.log('8. 接続情報の削除');
  ok((await A.forget({ which: 'cloudflare' })).status === 400, '確認が必要');
  await A.forget({ which: 'cloudflare', confirm: true });
  s = (await A.summary()).body;
  ok(!s.connected.cloudflare && s.connected.private && s.periods.all.siteViews > 0, 'Cloudflareの接続情報だけを削除し、取り込み済みの数値は残る');
  await A.forget({ which: 'private', confirm: true });
  ok(!existsSync(path.join(A.dir, 'secrets.dpapi')), 'すべて削除すると暗号化ファイルも消える');

  console.log('9. 取り込めなかった期間');
  writeFileSync(path.join(A.dir, 'config.json'), JSON.stringify({ setupAt: new Date(T - 400 * 86400e3).toISOString() }));
  await A.setupCloudflare({ cfToken: TOKEN, accountId: ACCOUNT });
  s = (await A.summary()).body;
  ok(s.missingDays > 0, '保存期間を過ぎて取り込めなかった日数を「不明」として示す（0とは扱わない）');

  if (process.platform === 'win32') {
    console.log('10. Windowsの暗号化（DPAPI）');
    const c = windowsVault.protect('秘密の値 abc');
    ok(!Buffer.from(c, 'base64').toString('utf8').includes('abc') && windowsVault.unprotect(c) === '秘密の値 abc', 'このWindowsユーザーで暗号化・復号できる');
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(fail ? `不合格 ${fail} 件` : 'すべて合格');
process.exit(fail ? 1 : 0);
