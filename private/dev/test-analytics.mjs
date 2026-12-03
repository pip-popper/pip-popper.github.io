// node private/dev/test-analytics.mjs — アクセス解析 (2026-12-03): play counts, excluded devices, the read key.
// Local imitation only (temporary folder); Cloudflare, real R2 and real passwords are never touched.
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../worker/src/index.js';
import { PLAY_DAILY_CAP, jstDay, deviceOf } from '../worker/src/analytics.js';
import { mockEnv } from './mock-env.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'pp-analytics-'));
const r2 = path.join(tmp, 'r2');
mkdirSync(r2, { recursive: true });
let fail = 0;
const ok = (c, name) => { console.log(`${c ? 'OK ' : 'NG '} ${name}`); if (!c) fail++; };
const O = 'https://pip-popper-private.pip-popper-private.workers.dev';
const ADMIN = 'admin-pass-123456', MEMBER = 'member-pass-1';
const mk = ({ vars = {}, ...extra } = {}) => mockEnv({ r2Dir: r2, publicDir: path.join(here, '..', 'worker', 'public'), vars: { PRIVATE_PASSWORD: MEMBER, SESSION_KEY: 'k'.repeat(48), ADMIN_PASSWORD: ADMIN, ...vars }, ...extra });
let env = mk({ vars: { WA_LISTEN_TOKEN: '0123456789abcdef0123456789abcdef' } });
const call = (method, p, { headers = {}, body, ip = '198.51.100.9', origin = O, ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } = {}) => worker.fetch(new Request(O + p, { method, body,
  headers: { ...(origin ? { Origin: origin } : {}), 'CF-Connecting-IP': ip, 'User-Agent': ua, ...headers } }), env);
const play = (p, id, opts = {}) => call('POST', p, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers ?? {}) }, body: JSON.stringify({ id }) });
const cookieOf = res => (res.headers.get('set-cookie') ?? '').split(';')[0];
const put = (key, body, type) => env.BUCKET.put(key, body, { httpMetadata: { contentType: type } });
const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(997, 1)]);
const day = () => env.ANALYTICS_STORAGE.data.get(`d:${jstDay()}`) ?? { total: 0, counts: {} };

try {
  await put('audio/secret-song-1.mp3', mp3, 'audio/mpeg');
  await put('catalog.json', JSON.stringify({ version: 2, rev: 1, songs: [{ id: 'secret-song', title: 'Secret', file: 'audio/secret-song-1.mp3', size: mp3.length, type: 'audio/mpeg', cover: null }], retired: [] }), 'application/json');
  await put('public-audio/manner.mp3', mp3, 'audio/mpeg');
  await put('public-catalog.json', JSON.stringify({ version: 1, songs: [{ id: 'manner', title: 'Manner', classification: 'general', publicAudioApproved: true, audioKey: 'public-audio/manner.mp3', size: mp3.length }] }), 'application/json');

  console.log('1. 一般視聴の再生回数');
  let r = await play('/listen/api/play', 'manner');
  ok(r.status === 204 && day().counts['manner|listen|pc'] === 1 && day().total === 1, '公開中の曲の再生開始を1回数える（日本時間の日付・一般視聴・PC）');
  await play('/listen/api/play', 'manner', { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148' });
  ok(day().counts['manner|listen|mobile'] === 1, 'スマホは別に数える（端末の種類だけ）');
  ok(deviceOf('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)') === 'tablet' && deviceOf('Mozilla/5.0 (Linux; Android 14; SM-X200)') === 'tablet' && deviceOf('Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile') === 'mobile', '端末の区分：タブレット・スマホ');
  for (const [name, res] of [['公開していない曲', await play('/listen/api/play', 'secret-song')], ['存在しない曲', await play('/listen/api/play', 'nope')],
    ['ほかのサイトからの送信', await play('/listen/api/play', 'manner', { origin: 'https://evil.example' })], ['GETでの呼び出し', await call('GET', '/listen/api/play')],
    ['大きすぎる本文', await call('POST', '/listen/api/play', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'manner', pad: 'x'.repeat(400) }) })],
    ['壊れた本文', await call('POST', '/listen/api/play', { headers: { 'Content-Type': 'application/json' }, body: '{' })]])
    ok(res.status === 204, `${name}も204（何も答えない）`);
  ok(day().total === 2, '上の不正な送信は1件も数えていない');
  const stored = JSON.stringify([...env.ANALYTICS_STORAGE.data]);
  ok(!stored.includes('198.51.100') && !/Mozilla|Windows|iPhone/.test(stored), '保存内容にIPアドレス・ブラウザ情報がない（件数だけ）');

  console.log('2. PRIVATEの再生回数（入室中だけ）');
  ok((await play('/api/play', 'secret-song')).status === 204 && day().counts['secret-song|private|pc'] === undefined, '入室していないと数えない');
  const member = cookieOf(await call('POST', '/login', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password: MEMBER }) }));
  await play('/api/play', 'secret-song', { headers: { Cookie: member } });
  ok(day().counts['secret-song|private|pc'] === 1, '入室中の再生はPRIVATEとして別に数える');
  await play('/api/play', 'manner', { headers: { Cookie: member } });
  ok(day().counts['manner|private|pc'] === undefined, 'PRIVATEにない曲は数えない');

  console.log('3. ページ・解析の読み込み');
  let page = await (r = await call('GET', '/listen/', { origin: null })).text();
  ok(page.includes('data-play-url="/listen/api/play"') && page.includes('data-song-id="manner"'), '一般視聴ページ：再生回数の送り先と曲IDがある');
  ok(page.includes('src="/assets/analytics.js" data-token="0123456789abcdef0123456789abcdef"'), '一般視聴ページ：Web Analytics の読み込みがある（設定した番号）');
  ok(/script-src 'self' https:\/\/static\.cloudflareinsights\.com/.test(r.headers.get('Content-Security-Policy')) && /connect-src 'self' https:\/\/cloudflareinsights\.com/.test(r.headers.get('Content-Security-Policy')), '一般視聴ページだけ解析用の2つのドメインを許可');
  page = await (r = await call('GET', '/', { origin: null, headers: { Cookie: member } })).text();
  ok(!page.includes('analytics.js') && page.includes('data-play-url="/api/play"') && !/cloudflareinsights/.test(r.headers.get('Content-Security-Policy')), 'PRIVATEのページは解析を読み込まない（再生回数だけ）');
  ok(!/cloudflareinsights/.test((await call('GET', '/admin', { origin: null })).headers.get('Content-Security-Policy')), '管理画面も解析を許可しない');
  env = mk(); page = await (await call('GET', '/listen/', { origin: null })).text();
  ok(!page.includes('analytics.js'), '番号が未設定なら読み込まない');
  ok(readFileSync(path.join(here, '..', 'worker', 'public', 'assets', 'analytics.js'), 'utf8') === readFileSync(path.join(here, '..', '..', 'src', 'analytics.js'), 'utf8'), '読み込み用スクリプトは公式サイトと同じ内容');
  const opt = await call('GET', '/listen/optout', { origin: null });
  ok(opt.status === 200 && (await opt.text()).includes('/assets/optout.js') && /noindex/.test(opt.headers.get('X-Robots-Tag')), '計測の対象外設定ページがある（検索されない）');

  console.log('4. 読み取り用の鍵（管理ツール）');
  const key = randomBytes(32).toString('base64url'), sha = createHash('sha256').update(key).digest('hex');
  const ana = (method, p, k = key, body, ip = '198.51.100.70') => call(method, `/analytics/api/${p}`, { origin: null, ip, headers: { ...(k ? { Authorization: `Bearer ${k}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  ok((await ana('GET', 'plays')).status === 409, '鍵の設定前は読めない（409）');
  const admin = cookieOf(await call('POST', '/admin/login', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password: ADMIN }), ip: '198.51.100.30' }));
  const setKey = (c, body, h = { 'X-PP-Admin': '1' }) => call('POST', '/admin/api/analytics-key', { headers: { Cookie: c, 'Content-Type': 'application/json', ...h }, body: JSON.stringify(body) });
  ok((await setKey('', { sha256: sha })).status === 401 && (await setKey(member, { sha256: sha })).status === 401, '鍵の設定：管理者でないと拒否');
  ok((await setKey(admin, { sha256: sha }, {})).status === 403, '鍵の設定：画面の専用ヘッダーがないと拒否');
  ok((await setKey(admin, { sha256: 'x' })).status === 400, '鍵の設定：形式違いは拒否');
  ok((await setKey(admin, { sha256: sha })).status === 200, '鍵の設定：管理者として設定できる');
  const saved = readFileSync(path.join(r2, 'auth', 'analytics-key.json'), 'utf8');
  ok(saved.includes(sha) && !saved.includes(key), 'R2には鍵そのものではなく照合値（SHA-256）だけ');
  ok((await ana('GET', 'plays', null)).status === 401 && (await ana('GET', 'plays', randomBytes(32).toString('base64url'))).status === 401, '鍵なし・違う鍵は401');
  for (let i = 0; i < 5; i++) await ana('GET', 'plays', randomBytes(32).toString('base64url'), null, '198.51.100.71');
  ok((await ana('GET', 'plays', key, null, '198.51.100.71')).status === 429, '違う鍵を5回でその接続を一時ロック');
  await play('/listen/api/play', 'manner', { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148' });
  r = await ana('GET', `plays?from=${jstDay()}&to=${jstDay()}`);
  const plays = await r.json();
  ok(r.status === 200 && plays.days[jstDay()].counts['manner|listen|mobile'] === 1 && plays.cap === PLAY_DAILY_CAP, '鍵で日別の再生回数を読める');
  ok((await ana('GET', 'plays?from=2026-13-99')).status === 400, '期間の形式違いは400');
  ok((await ana('GET', 'status')).status === 200, '今日の状況を読める');
  ok((await ana('POST', 'plays', key, {})).status === 404 && (await ana('GET', '../admin', key)).status === 404, '読み取り以外の操作はできない');

  console.log('5. Producerの端末の除外（一般の閲覧者の情報は増えない）');
  const dev1 = crypto.randomUUID(), optout = (body, ip = '198.51.100.80', origin = O) => call('POST', '/listen/api/optout', { ip, origin, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  r = await optout({ deviceId: dev1 });
  ok(r.status === 200 && (await r.json()).registered === false && ![...env.ANALYTICS_STORAGE.data.keys()].some(k => k.startsWith('v:')), 'コードなしで開いても一覧には何も追加されない');
  ok((await optout({ deviceId: dev1 }, '198.51.100.80', 'https://evil.example')).status === 403, 'ほかのサイトからは拒否');
  ok((await ana('POST', 'device-code', key, { label: '' })).status === 400 && (await ana('POST', 'device-code', key, { label: 'x'.repeat(31) })).status === 400, '端末名は1〜30文字');
  const code = (await (await ana('POST', 'device-code', key, { label: '自宅のPC' })).json()).code;
  ok(/^[A-HJ-NP-Z2-9]{8}$/.test(code), '管理ツールで登録用のコード（8文字・30分）を出せる');
  r = await (await optout({ deviceId: dev1, code: code.toLowerCase() })).json();
  ok(r.registered === true && r.label === '自宅のPC' && !r.badCode, 'コード付きで開くと、その端末が一覧に登録される');
  ok((await (await optout({ deviceId: crypto.randomUUID(), code })).json()).badCode === true, '同じコードは2回使えない');
  let devices = (await (await ana('GET', 'devices')).json()).devices;
  ok(devices.length === 1 && devices[0].label === '自宅のPC' && devices[0].confirmedAt, '管理ツールで登録名と最終確認日を読める');
  const before = devices[0].confirmedAt; await new Promise(res => setTimeout(res, 5));
  await optout({ deviceId: dev1 });
  ok((await (await ana('GET', 'devices')).json()).devices[0].confirmedAt > before, '登録済みの端末で開き直すと最終確認日が更新される');
  for (let i = 0; i < 5; i++) await optout({ deviceId: dev1, code: 'ABCDEFGH' }, '198.51.100.90');
  ok((await optout({ deviceId: dev1, code: 'ABCDEFGH' }, '198.51.100.90')).status === 429, '違うコードを5回でその接続を一時ロック');
  ok((await optout({ deviceId: 'not-an-id' })).status === 400, '端末IDの形式違いは拒否');
  r = await (await optout({ deviceId: dev1, off: false })).json();
  ok(r.removed === true && (await (await ana('GET', 'devices')).json()).devices.length === 0, '「元に戻す」で一覧からも消える');
  const code2 = (await (await ana('POST', 'device-code', key, { label: 'iPhone' })).json()).code, dev2 = crypto.randomUUID();
  await optout({ deviceId: dev2, code: code2 });
  devices = (await (await ana('GET', 'devices')).json()).devices;
  ok((await (await ana('POST', 'devices/delete', key, { id: devices[0].id })).json()).ok === true && (await (await ana('GET', 'devices')).json()).devices.length === 0, '管理ツールから端末を一覧から削除できる');

  console.log('6. 無料枠を守る上限・記録の停止中も再生できる');
  const st = env.ANALYTICS_STORAGE.data.get(`d:${jstDay()}`); st.total = PLAY_DAILY_CAP; env.ANALYTICS_STORAGE.data.set(`d:${jstDay()}`, st);
  await play('/listen/api/play', 'manner');
  ok(day().total === PLAY_DAILY_CAP && day().capped === true, `1日の上限（${PLAY_DAILY_CAP}回）を超えた分は数えず、上限に達したことだけ記録`);
  env = mk({ analytics: false });
  ok((await play('/listen/api/play', 'manner')).status === 204, '記録の仕組みがない（Worker更新前・障害）ときも204');
  ok((await call('GET', '/listen/audio/manner.mp3', { origin: null, headers: { Range: 'bytes=0-9' } })).status === 206, 'そのときも一般視聴の音源は再生できる');
  env = mk(); env.ANALYTICS = { idFromName: n => n, get: () => ({ fetch: async () => { throw new Error('DO down'); } }) };
  ok((await play('/listen/api/play', 'manner')).status === 204, '記録先が壊れていても204（再生に影響しない）');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(fail ? `\n不合格 ${fail} 件` : '\nすべて合格');
process.exit(fail ? 1 : 0);
