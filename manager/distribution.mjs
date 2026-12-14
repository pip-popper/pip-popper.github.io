// 2026-12-09 配信管理・アルバム管理（Producer専用）
//
// 非公開の管理記録：.manager/distribution.json（Git対象外。この PC の管理ツール一式だけ）
//   申請・審査結果・不通過理由・再申請履歴・ISRC/UPC・配信候補・アルバム候補・契約・支払い・メモ。
//   保存のたびに前の版を .manager/distribution-backups/ に控え、「控えから戻す」で復元できる。
//   アルバムのジャケットは .manager/distribution-assets/<アルバムID>/ に置く。
// 公開用：content/releases.json（＋配信アルバムのジャケット releases/<ID>/cover-web.jpg・cover-640.jpg）
//   「公式サイトに載せる」を承認し、Producer が「配信中」にした作品の、許可した項目だけをここから書き出す。
//   書き出しは「公開していない変更」になるだけで、公開は既存の「プレビュー」→「公開する」でだけ行う。
//
// 既存の曲データ（tracks/<ID>/track.json）・アルバム（albums/albums.json）・公開状況記録は読むだけで、書き換えない。
// 秘密情報（パスワード・カード番号・口座番号・ログイン情報）を入れる欄は作らない。
import { readFile, writeFile, readdir, mkdir, rename, copyFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { RELEASE_SERVICES, checkReleaseLink, statusOf, isDate, todayJst, STATUS, STATUS_ORDER } from '../src/release-services.mjs';
import { readCategory } from '../src/track-category.mjs';
import { images as checkImages } from './song-registration.mjs';

const SONG_ID = /^[a-z0-9-]{1,128}$/;
const ALBUM_ID = /^album-[0-9a-f]{6,12}$/;
const BACKUP_NAME = /^[0-9TZ-]+-[0-9a-f]{6}\.json$/;
const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 24);
const storeFile = root => path.join(root, '.manager', 'distribution.json');
const backupDir = root => path.join(root, '.manager', 'distribution-backups');
const assetDir = (root, id) => path.join(root, '.manager', 'distribution-assets', id);
export const PUBLIC_FILE = 'content/releases.json';
const err = (status, error) => ({ status, body: { error } });

// ── 入力の検査（保存できる形だけを作る。知らない項目は保存しない） ──
const text = (v, max, label) => {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new Error(`${label}の形式が正しくありません。`);
  const t = v.replace(/\r\n?/g, '\n').trim();
  if (t.length > max) throw new Error(`${label}は${max}文字までにしてください。`);
  return t;
};
const date = (v, label, required = false) => {
  const t = text(v, 10, label);
  if (!t) { if (required) throw new Error(`${label}を入力してください。`); return ''; }
  if (!isDate(t)) throw new Error(`${label}は 2026-12-09 の形で入力してください。`);
  return t;
};
const bool = v => v === true;
export const NEWS_STATES = {
  submitted: '配信申請中', reviewing: '審査中', passed: '審査通過', preparing: '配信準備中',
  scheduled: '配信予定日確定', live: '配信中', rejected: '審査不通過',
  excluded: '配信対象外', resubmitted: '再申請中', ended: '配信停止・終了'
};
function publicUrl(value, label) {
  const valueText = text(value, 2000, label);
  if (!valueText) return '';
  const url = new URL(valueText);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error(`${label}は認証情報を含まないHTTPS URLを入力してください。`);
  return url.href;
}
function liveActivityLink(entry) {
  const definition = RELEASE_SERVICES.find(d => d.value !== 'other' &&
    d.name.toLowerCase() === entry.service.toLowerCase());
  return checkReleaseLink({
    service: definition?.value ?? 'other', label: entry.service, url: entry.url,
  });
}
function activity(list = []) {
  if (!Array.isArray(list) || list.length > 100) throw new Error('配信活動記録は100件までです。');
  const records = list.map(entry => {
    if (!entry || !Object.hasOwn(NEWS_STATES, entry.status)) throw new Error('配信状況を選んでください。');
    const scheduledDate = date(entry.scheduledDate, '配信予定日', entry.status === 'scheduled');
    const startDate = date(entry.startDate, '配信開始日', entry.status === 'live');
    const eventDate = date(entry.eventDate, '記録日');
    const appliedAt = date(entry.appliedAt, '申請日'), decidedAt = date(entry.decidedAt, '審査結果日');
    const endedAt = date(entry.endedAt, '配信停止日');
    if ((appliedAt && decidedAt && decidedAt < appliedAt) || (startDate && endedAt && endedAt < startDate))
      throw new Error('日付の前後関係を確認してください。');
    const record = { id: /^[0-9a-f]{8}$/.test(entry.id ?? '') ? entry.id : randomBytes(4).toString('hex'),
      status: entry.status, eventDate, appliedAt, decidedAt, scheduledDate, startDate, endedAt,
      distributor: text(entry.distributor, 100, '配信事業者'), service: text(entry.service, 100, '配信先'),
      url: publicUrl(entry.url, '配信URL'), preorder: publicUrl(entry.preorder, '事前登録URL'),
      publicNote: text(entry.publicNote, 3000, '公開用説明'),
      privateNote: text(entry.privateNote, 5000, '内部理由・メモ'),
      noReason: bool(entry.noReason), publish: bool(entry.publish), top: bool(entry.top), current: bool(entry.current) };
    if (record.status === 'live' && record.current && record.publish) liveActivityLink(record);
    return record;
  });
  if (new Set(records.map(entry => entry.id)).size !== records.length) throw new Error('同じ記録が重複しています。');
  if (records.some(entry => entry.current && records.some(other => other !== entry && other.current &&
      other.distributor === entry.distributor && other.service === entry.service))) throw new Error('同じ配信事業者・配信先の現況は1件にしてください。');
  return records;
}
const SERVICE_STATES = ['pending', 'live', 'ended'];
const RESULTS = ['pending', 'passed', 'rejected', 'withdrawn'];
const PLAN_TYPES = ['undecided', 'buyout', 'subscription', 'other'];
const PLAN_STATUS = ['none', 'considering', 'contracted', 'paid', 'renewal-due', 'ended'];

function services(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || list.length > 12) throw new Error('配信先は12件までにしてください。');
  const out = list.map(s => {
    if (!s || typeof s !== 'object') throw new Error('配信先の形式が正しくありません。');
    const state = SERVICE_STATES.includes(s.state) ? s.state : null;
    if (!state) throw new Error('配信先の状態（準備中・配信中・停止）を選んでください。');
    const url = text(s.url, 2000, '配信URL');
    if (!url) {
      if (state === 'live') throw new Error('「配信中」の配信先はURLを入力してください。');
      if (!RELEASE_SERVICES.some(d => d.value === s.service)) throw new Error('配信先の種類を選んでください。');
      const label = s.service === 'other' ? text(s.label, 40, 'その他の配信先名') : '';
      if (s.service === 'other' && !label) throw new Error('「その他」の配信先は、サービス名を入力してください。');
      return { service: s.service, url: '', ...(label ? { label } : {}), state };
    }
    return { ...checkReleaseLink({ service: s.service, url, label: s.label }), state };
  });
  const urls = out.map(s => s.url).filter(Boolean);
  if (new Set(urls).size !== urls.length) throw new Error('同じURLが2回登録されています。');
  return out;
}
function submissions(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || list.length > 50) throw new Error('申請の記録は50件までです。');
  return list.map(s => {
    if (!s || typeof s !== 'object') throw new Error('申請の記録の形式が正しくありません。');
    const result = RESULTS.includes(s.result) ? s.result : null;
    if (!result) throw new Error('審査結果を選んでください。');
    const appliedAt = date(s.appliedAt, '申請日', true);
    const decidedAt = date(s.decidedAt, result === 'pending' ? '結果の日付' : '結果の日付（通過・不通過・取り下げの日）', result !== 'pending');
    if (decidedAt && decidedAt < appliedAt) throw new Error('結果の日付が申請日より前になっています。');
    return { id: /^[0-9a-f]{8}$/.test(s.id ?? '') ? s.id : randomBytes(4).toString('hex'), appliedAt, distributor: text(s.distributor, 100, '配信代行サービス'), result,
      ...(decidedAt ? { decidedAt } : {}), ...(result === 'rejected' ? { reason: text(s.reason, 2000, '不通過の理由') } : {}), memo: text(s.memo, 2000, '申請のメモ') };
  });
}
function common(rec) {
  const startDate = date(rec.startDate, '正式配信開始日'), endDate = date(rec.endDate, '配信停止・終了日');
  if (startDate && endDate && endDate < startDate) throw new Error('配信停止・終了日が配信開始日より前になっています。');
  return { submissions: submissions(rec.submissions), startDate, endDate, services: services(rec.services), memo: text(rec.memo, 5000, 'メモ'),
    publish: bool(rec.publish), pinLatest: bool(rec.pinLatest), activity: activity(rec.activity) };
}
export function cleanSong(rec) {
  if (!rec || typeof rec !== 'object') throw new Error('入力の形式が正しくありません。');
  const isrc = text(rec.isrc, 30, 'ISRC');
  if (isrc && !/^[A-Za-z0-9-]+$/.test(isrc)) throw new Error('ISRCは英数字とハイフンで入力してください。');
  return { candidate: bool(rec.candidate), excluded: bool(rec.excluded), albumCandidate: bool(rec.albumCandidate), ...common(rec), isrc: isrc.toUpperCase() };
}
export function cleanAlbum(rec, knownSongs) {
  if (!rec || typeof rec !== 'object') throw new Error('入力の形式が正しくありません。');
  const title = text(rec.title, 200, 'アルバム名');
  if (!title) throw new Error('アルバム名を入力してください（仮の名前でもかまいません）。');
  if (!Array.isArray(rec.tracks ?? []) || (rec.tracks ?? []).length > 40) throw new Error('収録曲は40曲までにしてください。');
  const tracks = (rec.tracks ?? []).map(String);
  if (tracks.some(id => !SONG_ID.test(id) || !knownSongs.has(id))) throw new Error('収録曲に、見つからない曲が含まれています。一覧を読み込み直してください。');
  if (new Set(tracks).size !== tracks.length) throw new Error('同じ曲が2回収録されています。');
  const upc = text(rec.upc, 30, 'UPC／JAN');
  if (upc && !/^[A-Za-z0-9-]+$/.test(upc)) throw new Error('UPC／JANは英数字とハイフンで入力してください。');
  const p = rec.plan ?? {};
  const plan = { type: PLAN_TYPES.includes(p.type) ? p.type : 'undecided', provider: text(p.provider, 100, '配信維持のサービス名'), status: PLAN_STATUS.includes(p.status) ? p.status : 'none',
    paidOn: date(p.paidOn, '支払い日'), renewOn: date(p.renewOn, '更新・次の支払い日'), note: text(p.note, 2000, '契約のメモ') };
  return { title, artist: text(rec.artist, 100, 'アーティスト名') || 'PIP POPPER', tracks, ...common(rec), upc, plan };
}

// ── 曲の一覧（既存の曲データを読むだけ） ──
async function readSongs(root) {
  const songs = new Map();
  let ids = [];
  try { ids = (await readdir(path.join(root, 'tracks'), { withFileTypes: true })).filter(e => e.isDirectory() && SONG_ID.test(e.name)).map(e => e.name); } catch {}
  for (const id of ids) {
    let d; try { d = JSON.parse(await readFile(path.join(root, 'tracks', id, 'track.json'), 'utf8')); } catch { continue; }
    let category = 'pip-popper'; try { category = readCategory(d.category); } catch {}
    songs.set(id, { id, title: String(d.title ?? id), reading: d.reading ?? '', artist: d.artist ?? '', category, hidden: d.hidden === true, order: Number(d.listOrder) || 0,
      legacyLinks: [...(Array.isArray(d.links) ? d.links : []), ...(d.streamingUrl ? [{ url: d.streamingUrl }] : [])].map(l => l?.url).filter(u => typeof u === 'string' && u) });
  }
  // 以前「楽曲の公開状況」に入力した配信URL（2026-12-09 から配信管理に一本化。値は消さずに取り込み候補として見せる）
  try {
    const rs = JSON.parse(await readFile(path.join(root, '.manager', 'release-status.json'), 'utf8'));
    for (const [id, r] of Object.entries(rs.records ?? {})) for (const l of r.links ?? []) if (songs.has(id) && l?.url && !songs.get(id).legacyLinks.includes(l.url)) songs.get(id).legacyLinks.push(l.url);
  } catch {}
  return songs;
}

// ── 管理記録の読み書き ──
const emptyStore = () => ({ version: 1, songs: {}, albums: {} });
async function readStore(root) {
  let raw;
  try { raw = await readFile(storeFile(root), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; return { text: null, data: emptyStore(), rev: digest('missing') }; }
  let data;
  try { data = JSON.parse(raw); } catch { throw Object.assign(new Error('配信管理の記録を読み込めません。元の記録は変更せずに保護しています（「控えから戻す」で以前の版に戻せます）。'), { broken: true }); }
  if (data?.version !== 1 || !data.songs || typeof data.songs !== 'object' || Array.isArray(data.songs) || !data.albums || typeof data.albums !== 'object' || Array.isArray(data.albums))
    throw Object.assign(new Error('配信管理の記録の形式が正しくありません。元の記録は変更せずに保護しています（「控えから戻す」で以前の版に戻せます）。'), { broken: true });
  return { text: raw, data, rev: digest(raw) };
}
async function writeStore(root, store, data) {
  const dir = path.dirname(storeFile(root));
  await mkdir(dir, { recursive: true });
  const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
  if (store.text !== null) { await mkdir(backupDir(root), { recursive: true }); await writeFile(path.join(backupDir(root), `${stamp}.json`), store.text, { flag: 'wx' }); }
  const next = JSON.stringify(data, null, 2) + '\n';
  JSON.parse(next);
  const tmp = path.join(dir, `distribution-${stamp}.tmp`);
  await writeFile(tmp, next, { encoding: 'utf8', flag: 'wx' });
  // the manager handles one write at a time; an outside change since reading is still refused
  const now = await readStore(root).catch(() => null);
  if (!now || now.rev !== store.rev) { await rm(tmp, { force: true }); return null; }
  await rename(tmp, storeFile(root));
  return digest(next);
}

// ── 公開用の書き出し（許可した項目だけ） ──
const liveLinks = rec => (rec.services ?? []).filter(s => s.state === 'live' && s.url).map(({ service, url, label }) => ({ service, url, ...(label ? { label } : {}) }));
// what may be on the official site for this record, or the reason it may not
export function publicProblem(rec, today, { hidden = false, jacket = true, tracks = 1 } = {}) {
  if (hidden) return '公式サイトで掲載停止中の曲です。';
  if (statusOf(rec, today).key !== 'live') return '「配信中」の配信先がありません（配信開始を確認したら、配信先の状態を「配信中」にしてください）。';
  if (!rec.startDate) return '正式配信開始日を入力してください。';
  if (rec.startDate > today) return '正式配信開始日が未来の日付です（実際に配信が始まってから載せます）。';
  if (!liveLinks(rec).length) return '「配信中」の配信先のURLを入力してください。';
  if (!jacket) return 'アルバムのジャケット画像を登録してください。';
  if (!tracks) return '公式サイトに掲載中の収録曲がありません。';
  return null;
}
function approvedLive(record, today, details) {
  if (details.hidden || details.jacket === false || details.tracks === 0) return null;
  const legacy = record.publish && !publicProblem(record, today, details);
  const current = (record.activity ?? []).filter(entry => entry.current && entry.publish);
  const ended = new Set(current.filter(entry => entry.status === 'ended' && entry.url).map(entry => entry.url));
  const started = current.filter(entry => entry.status === 'live' && entry.startDate && entry.startDate <= today);
  const links = new Map((legacy ? liveLinks(record) : []).filter(link => !ended.has(link.url)).map(link => [link.url, link]));
  for (const entry of started) {
    const link = liveActivityLink(entry);
    links.set(link.url, link);
  }
  if (!links.size) return null;
  const dates = [...(legacy ? [record.startDate] : []), ...started.map(entry => entry.startDate)];
  return { date: dates.sort()[0], links: [...links.values()] };
}
export function exportPublic(data, songs, today = todayJst(), jacketOf = () => false) {
  const releases = [];
  let pinned = null;
  for (const [id, rec] of Object.entries(data.songs)) {
    const song = songs.get(id);
    const live = approvedLive(rec, today, { hidden: !song || song.hidden });
    if (!live) continue;
    releases.push({ kind: 'single', song: id, ...live });
    if (rec.pinLatest) pinned = { kind: 'single', id };
  }
  for (const [id, rec] of Object.entries(data.albums)) {
    const tracks = rec.tracks.filter(t => songs.has(t) && !songs.get(t).hidden);
    const live = approvedLive(rec, today, { jacket: jacketOf(id), tracks: tracks.length });
    if (!live) continue;
    releases.push({ kind: 'album', id, title: rec.title, artist: rec.artist, ...live, tracks });
    if (rec.pinLatest) pinned = { kind: 'album', id };
  }
  releases.sort((a, b) => b.date.localeCompare(a.date) || (a.kind === b.kind ? 0 : a.kind === 'album' ? -1 : 1) || (a.song ?? a.id).localeCompare(b.song ?? b.id));
  const news = [];
  function append(kind, id, record) {
    for (const entry of record.activity ?? []) {
      if (!entry.publish || entry.status === 'live' && (!entry.startDate || entry.startDate > today)) continue;
      const { status, eventDate, appliedAt, decidedAt, scheduledDate, startDate, endedAt,
        distributor, service, url, preorder, publicNote, noReason, top, current } = entry;
      news.push({ kind, id, ...(kind === 'album' ? { title: record.title, jacket: jacketOf(id) } : {}),
        status, eventDate, appliedAt, decidedAt, scheduledDate, startDate, endedAt,
        distributor, service, url, preorder, publicNote, noReason, top, current });
    }
  }
  for (const [id, record] of Object.entries(data.songs)) if (songs.has(id) && !songs.get(id).hidden) append('single', id, record);
  for (const [id, record] of Object.entries(data.albums)) append('album', id, record);
  news.sort((a, b) => (b.eventDate || b.endedAt || b.startDate || b.decidedAt || b.appliedAt)
    .localeCompare(a.eventDate || a.endedAt || a.startDate || a.decidedAt || a.appliedAt));
  return { pinned, releases, ...(news.length ? { news } : {}), ...(data.intro ? { intro: data.intro } : {}) };
}
const publicText = pub => JSON.stringify(pub, null, 2) + '\n';
async function hasJacket(root, id) { try { await stat(path.join(assetDir(root, id), 'cover-640.jpg')); await stat(path.join(assetDir(root, id), 'cover-web.jpg')); return true; } catch { return false; } }
async function jacketSet(root, data) { const s = new Set(); for (const id of Object.keys(data.albums)) if (await hasJacket(root, id)) s.add(id); return s; }
async function expected(root, data, songs, today) {
  const jackets = await jacketSet(root, data);
  return exportPublic(data, songs, today, id => jackets.has(id));
}
async function currentPublicText(root) { try { return await readFile(path.join(root, PUBLIC_FILE), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
const sameBytes = async (a, b) => { try { return (await readFile(a)).equals(await readFile(b)); } catch { return false; } };
// write content/releases.json and the album jackets when (and only when) they differ: these become 公開していない変更
async function writePublic(root, pub) {
  const want = publicText(pub), now = await currentPublicText(root);
  const changed = [];
  if (now !== want && !(now === null && !pub.releases.length && !pub.pinned && !pub.news && !pub.intro)) {
    const file = path.join(root, PUBLIC_FILE);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(`${file}.tmp`, want, 'utf8'); await rename(`${file}.tmp`, file);
    changed.push(PUBLIC_FILE);
  }
  const albums = new Set([...pub.releases, ...(pub.news ?? []).filter(r => r.jacket)].filter(r => r.kind === 'album').map(r => r.id));
  for (const id of albums) for (const name of ['cover-web.jpg', 'cover-640.jpg']) {
    const src = path.join(assetDir(root, id), name), dst = path.join(root, 'releases', id, name);
    if (await sameBytes(src, dst)) continue;
    await mkdir(path.dirname(dst), { recursive: true }); await copyFile(src, `${dst}.tmp`); await rename(`${dst}.tmp`, dst); changed.push(`releases/${id}/${name}`);
  }
  // a jacket for an album that is no longer on the site: only those two generated files are removed
  let dirs = []; try { dirs = await readdir(path.join(root, 'releases'), { withFileTypes: true }); } catch {}
  for (const d of dirs) if (d.isDirectory() && ALBUM_ID.test(d.name) && !albums.has(d.name)) {
    for (const name of ['cover-web.jpg', 'cover-640.jpg']) { try { await rm(path.join(root, 'releases', d.name, name)); changed.push(`releases/${d.name}/${name}`); } catch {} }
    try { await rm(path.join(root, 'releases', d.name), { recursive: false }); } catch {}
  }
  return changed;
}
async function syncState(root, pub) {
  const now = await currentPublicText(root);
  const textSame = now === publicText(pub) || (now === null && !pub.releases.length && !pub.pinned && !pub.news && !pub.intro);
  let jacketsSame = true;
  for (const r of [...pub.releases, ...(pub.news ?? []).filter(x => x.jacket)].filter(x => x.kind === 'album')) for (const name of ['cover-web.jpg', 'cover-640.jpg'])
    if (!await sameBytes(path.join(assetDir(root, r.id), name), path.join(root, 'releases', r.id, name))) jacketsSame = false;
  return textSame && jacketsSame ? 'same' : 'differs';
}

// ── 画面に出す一覧 ──
const emptySong = () => cleanSong({});
function lastSub(rec) { return (rec.submissions ?? []).filter(s => s.result !== 'withdrawn').at(-1) ?? null; }
function viewOf(rec, today, extra) {
  const st = statusOf(rec, today);
  const last = lastSub(rec);
  return { status: st.key, statusLabel: st.label, overdue: st.overdue, appliedAt: last?.appliedAt ?? '', decidedAt: last?.decidedAt ?? '', submitted: (rec.submissions ?? []).length, ...extra };
}
export async function listDistribution(root, { publishedText = null, today = todayJst() } = {}) {
  const store = await readStore(root);
  const songs = await readSongs(root);
  const pub = await expected(root, store.data, songs, today);
  let published = { releases: [] }; try { if (publishedText) published = JSON.parse(publishedText); } catch {}
  const key = r => `${r.kind}:${r.kind === 'single' ? r.song : r.id}`;
  const onSite = new Set((published.releases ?? []).map(key)), waiting = new Set(pub.releases.map(key));
  const siteState = (kind, id, rec, problem) => onSite.has(`${kind}:${id}`) ? (waiting.has(`${kind}:${id}`) ? 'on-site' : 'leaving')
    : waiting.has(`${kind}:${id}`) ? 'waiting' : rec.publish ? 'approved-not-ready' : problem ? 'not-ready' : 'ready';
  const jackets = await jacketSet(root, store.data);
  const songRows = [];
  for (const song of songs.values()) {
    const saved = store.data.songs[song.id];
    if (song.hidden && !saved) continue;                       // 掲載停止中の曲は、記録があるときだけ出す
    const rec = saved ? { ...emptySong(), ...saved } : emptySong();
    const problem = publicProblem(rec, today, { hidden: song.hidden });
    songRows.push({ id: song.id, title: song.title, reading: song.reading, artist: song.artist, category: song.category, hidden: song.hidden, order: song.order,
      jacket: `/jackets/${song.id}.jpg`, legacyLinks: song.legacyLinks, record: rec, saved: !!saved,
      ...viewOf(rec, today, { publicProblem: problem, site: siteState('single', song.id, rec, problem) }) });
  }
  const albumRows = Object.entries(store.data.albums).map(([id, saved]) => {
    const rec = saved;
    const visible = rec.tracks.filter(t => songs.has(t) && !songs.get(t).hidden);
    const problem = publicProblem(rec, today, { jacket: jackets.has(id), tracks: visible.length });
    return { id, title: rec.title, record: rec, hasJacket: jackets.has(id), ...viewOf(rec, today, { publicProblem: problem, site: siteState('album', id, rec, problem) }) };
  });
  const counts = Object.fromEntries(Object.keys(STATUS).map(k => [k, 0]));
  for (const r of songRows) counts[r.status]++;
  counts.albumCandidate = songRows.filter(r => r.record.albumCandidate).length;
  counts.overdue = [...songRows, ...albumRows].filter(r => r.overdue).length;
  const sync = await syncState(root, pub);
  return { rev: store.rev, today, intro: store.data.intro ?? '', newsStates: NEWS_STATES, statusLabels: STATUS, statusOrder: STATUS_ORDER, services: RELEASE_SERVICES.map(({ value, name }) => ({ value, name })),
    songs: songRows, albums: albumRows, counts, sync, publicCount: pub.releases.length,
    overdue: [...songRows, ...albumRows].filter(r => r.overdue).map(r => ({ kind: r.reading !== undefined ? 'song' : 'album', id: r.id, title: r.title, startDate: r.record.startDate })) };
}

// ── 保存 ──
async function commit(root, store, data, opts) {
  const rev = await writeStore(root, store, data);
  if (!rev) return err(409, '別の画面で配信管理の記録が変更されました。入力内容を控えてから読み込み直してください。');
  const songs = await readSongs(root);
  const changed = await writePublic(root, await expected(root, data, songs, opts.today ?? todayJst()));
  return { status: 200, body: { ...(await listDistribution(root, opts)), publicChanged: changed } };
}
export async function saveIntro(root, input, opts = {}) {
  let store;
  try { store = await readStore(root); } catch (e) { return err(409, e.message); }
  if (input?.rev !== store.rev) return err(409, '読み込み直してください。');
  let intro;
  try { intro = text(input.intro, 6000, '配信情報の説明文'); } catch (e) { return err(400, e.message); }
  return commit(root, store, { ...store.data, intro }, opts);
}
export async function saveSong(root, input, opts = {}) {
  if (!input || !SONG_ID.test(input.id ?? '')) return err(400, '対象の曲を確認してください。');
  let store; try { store = await readStore(root); } catch (e) { return err(409, e.message); }
  if (input.rev !== store.rev) return err(409, '別の画面で配信管理の記録が変更されました。入力内容を控えてから読み込み直してください。');
  const songs = await readSongs(root);
  const song = songs.get(input.id);
  if (!song) return err(404, 'この曲は見つかりません（曲データがありません）。');
  let rec; try { rec = cleanSong(input.record); } catch (e) { return err(400, e.message); }
  const today = opts.today ?? todayJst();
  if (rec.publish) { const p = publicProblem(rec, today, { hidden: song.hidden }); if (p) return err(400, `公式サイトにはまだ載せられません：${p}`); }
  if (rec.pinLatest && !rec.publish) return err(400, '「最新配信として固定」は、公式サイトに載せる作品だけに付けられます。');
  const data = structuredClone(store.data);
  if (rec.pinLatest) { for (const r of Object.values(data.songs)) r.pinLatest = false; for (const r of Object.values(data.albums)) r.pinLatest = false; }
  data.songs[input.id] = { ...rec, updatedAt: new Date().toISOString() };
  return commit(root, store, data, opts);
}
export async function saveAlbum(root, input, opts = {}) {
  if (!input || (input.id && !ALBUM_ID.test(input.id))) return err(400, '対象のアルバムを確認してください。');
  let store; try { store = await readStore(root); } catch (e) { return err(409, e.message); }
  if (input.rev !== store.rev) return err(409, '別の画面で配信管理の記録が変更されました。入力内容を控えてから読み込み直してください。');
  if (input.id && !store.data.albums[input.id]) return err(404, 'このアルバムは見つかりません。読み込み直してください。');
  const songs = await readSongs(root);
  let rec, img = null;
  try { rec = cleanAlbum(input.record, songs); if (input.jacket !== undefined && input.jacket !== null) { img = checkImages(input.jacket); if (!img) throw new Error('画像を選んでください。'); } } catch (e) { return err(400, e.message); }
  const id = input.id ?? `album-${randomBytes(4).toString('hex')}`;
  const today = opts.today ?? todayJst();
  if (rec.publish) {
    const visible = rec.tracks.filter(t => songs.has(t) && !songs.get(t).hidden).length;
    const p = publicProblem(rec, today, { jacket: !!img || await hasJacket(root, id), tracks: visible });
    if (p) return err(400, `公式サイトにはまだ載せられません：${p}`);
  }
  if (rec.pinLatest && !rec.publish) return err(400, '「最新配信として固定」は、公式サイトに載せる作品だけに付けられます。');
  if (img) {
    const dir = assetDir(root, id); await mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (const [name, bytes] of [['cover-web.jpg', img.web.bytes], ['cover-640.jpg', img.thumb.bytes], [`original${img.original.mime === 'image/png' ? '.png' : '.jpg'}`, img.original.bytes]]) {
      const target = path.join(dir, name);
      try { await stat(target); const bk = path.join(dir, 'previous', stamp); await mkdir(bk, { recursive: true }); await copyFile(target, path.join(bk, name)); } catch {}
      await writeFile(`${target}.tmp`, bytes); await rename(`${target}.tmp`, target);
    }
  }
  const data = structuredClone(store.data);
  if (rec.pinLatest) { for (const r of Object.values(data.songs)) r.pinLatest = false; for (const r of Object.values(data.albums)) r.pinLatest = false; }
  data.albums[id] = { ...rec, createdAt: store.data.albums[id]?.createdAt ?? new Date().toISOString(), updatedAt: new Date().toISOString() };
  const r = await commit(root, store, data, opts);
  if (r.status === 200) r.body.savedId = id;
  return r;
}
// a distribution album that is no longer needed: its record leaves the list (the backup and the jacket files stay on this PC)
export async function removeAlbum(root, input, opts = {}) {
  if (!input || !ALBUM_ID.test(input.id ?? '') || input.confirm !== true) return err(400, '確認が必要です。');
  let store; try { store = await readStore(root); } catch (e) { return err(409, e.message); }
  if (input.rev !== store.rev) return err(409, '別の画面で配信管理の記録が変更されました。読み込み直してください。');
  if (!store.data.albums[input.id]) return err(404, 'このアルバムは見つかりません。');
  const data = structuredClone(store.data);
  delete data.albums[input.id];
  return commit(root, store, data, opts);
}
// 公式サイト用の配信情報を作り直す（「変更を破棄」や取り消しの後に、承認済みの内容と合わなくなったとき）
export async function resyncPublic(root, input, opts = {}) {
  let store; try { store = await readStore(root); } catch (e) { return err(409, e.message); }
  if (input?.rev !== store.rev) return err(409, '読み込み直してください。');
  const changed = await writePublic(root, await expected(root, store.data, await readSongs(root), opts.today ?? todayJst()));
  return { status: 200, body: { ...(await listDistribution(root, opts)), publicChanged: changed } };
}

// ── 控え（バックアップ）と復元 ──
export async function listBackups(root) {
  let names = []; try { names = (await readdir(backupDir(root))).filter(n => BACKUP_NAME.test(n)); } catch {}
  names.sort().reverse();
  const out = [];
  for (const name of names.slice(0, 60)) {
    try { const d = JSON.parse(await readFile(path.join(backupDir(root), name), 'utf8')); out.push({ name, at: name.slice(0, 19).replace(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/, '$1 $2:$3:$4') + '（世界標準時）', songs: Object.keys(d.songs ?? {}).length, albums: Object.keys(d.albums ?? {}).length }); }
    catch { out.push({ name, at: name, broken: true }); }
  }
  return out;
}
export async function restoreBackup(root, input, opts = {}) {
  if (!input || !BACKUP_NAME.test(input.name ?? '') || input.confirm !== true) return err(400, '戻す控えを選んで確認してください。');
  let store; try { store = await readStore(root); } catch (e) { if (!e.broken) return err(409, e.message); store = { text: await readFile(storeFile(root), 'utf8'), rev: input.rev, broken: true }; }
  if (!store.broken && input.rev !== store.rev) return err(409, '別の画面で配信管理の記録が変更されました。読み込み直してください。');
  let data; try { data = JSON.parse(await readFile(path.join(backupDir(root), input.name), 'utf8')); } catch { return err(400, 'この控えは読み込めません。別の控えを選んでください。'); }
  if (data?.version !== 1 || typeof data.songs !== 'object' || typeof data.albums !== 'object') return err(400, 'この控えは形式が正しくありません。');
  // the current file (even a broken one) is kept as a backup before it is replaced
  const cur = { text: store.text, rev: store.broken ? digest(store.text) : store.rev };
  if (store.broken) {
    await mkdir(backupDir(root), { recursive: true });
    await writeFile(path.join(backupDir(root), `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}.json`), store.text, { flag: 'wx' });
    const tmp = storeFile(root) + '.restore.tmp'; await writeFile(tmp, JSON.stringify(data, null, 2) + '\n'); await rename(tmp, storeFile(root));
    const songs = await readSongs(root);
    const changed = await writePublic(root, await expected(root, data, songs, opts.today ?? todayJst()));
    return { status: 200, body: { ...(await listDistribution(root, opts)), publicChanged: changed } };
  }
  return commit(root, cur, data, opts);
}
