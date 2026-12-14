// 配信管理・アルバム管理の自動テスト（2026-12-09）。本物のGitHub・本物の作業フォルダー・本物の配信記録には触れない。
// 使い方：node manager/test-distribution.mjs
// 一時フォルダーに検証用の送信先（bare リポジトリ）と作業コピーを作り、架空の配信記録だけをそこで作って確かめる。
// 「今日の日付」は PP_MANAGER_TEST_TODAY でサーバーに渡し、再起動で日付が進んだ状態も確かめる。
// 各確認は「期待／結果／判定」を表示する（記録用）。
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, cpSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const TMP = mkdtempSync(path.join(os.tmpdir(), 'ppm-dist-test-'));
const BARE = path.join(TMP, 'remote.git'), WORK = path.join(TMP, 'work');
const PORT = 18981;
let pass = 0, fail = 0;
const ok = (cond, name, expected = '', actual = '') => {
  if (cond) pass++; else fail++;
  console.log(`  ${cond ? 'ok' : 'NG'}  ${name}${expected || actual ? `\n        期待：${expected}\n        結果：${actual}` : ''}`);
};
const g = (cwd, ...a) => spawnSync('git', ['-c', 'core.quotepath=false', ...a], { cwd, encoding: 'utf8' });
const SECRETS = ['SECRET-REASON-不通過の理由', 'SECRET-MEMO-メモ', 'SECRET-DIST-代行', 'SECRET-PLAN-契約', 'SECRET-SUBMEMO', 'SECRETISRC01', 'SECRETUPC01', 'SECRET-PROVIDER'];

console.log('準備：検証用の送信先と作業コピーを作成（架空の配信記録はこの一時フォルダーの中だけ）');
const candidateBranch = g(REPO, 'branch', '--show-current').stdout.trim();
const cloned = g(TMP, 'clone', '-q', '--bare', '--single-branch', '--branch', candidateBranch, REPO, BARE);
if (cloned.status !== 0) throw new Error(cloned.stderr);
if (candidateBranch !== 'main') {
  const renamed = g(BARE, 'branch', '-m', candidateBranch, 'main');
  if (renamed.status !== 0) throw new Error(renamed.stderr);
}
g(TMP, 'clone', '-q', BARE, WORK);
for (const p of ['build.mjs', 'content', 'manager', 'src', '.gitignore', 'private/worker/src/song-order.js', 'public-listening/approval.mjs']) cpSync(path.join(REPO, p), path.join(WORK, p), {
  recursive: true, filter: source => !/[\\/]manager[\\/]runtime/.test(source) && !source.endsWith(`content${path.sep}releases.json`)
});
g(WORK, 'branch', '-M', 'main'); g(WORK, 'config', 'user.name', 'Producer'); g(WORK, 'config', 'user.email', 'test@example.invalid');
g(WORK, 'add', '-A'); g(WORK, 'commit', '-q', '--allow-empty', '-m', 'test base'); g(WORK, 'push', '-q', 'origin', 'main'); g(WORK, 'branch', '-q', '-u', 'origin/main');
const tracksHash = () => { const h = createHash('sha256'); for (const d of readdirSync(path.join(WORK, 'tracks')).sort()) for (const f of ['track.json', 'cover-web.jpg', 'cover-640.jpg']) { const p = path.join(WORK, 'tracks', d, f); if (existsSync(p)) h.update(d + f).update(readFileSync(p)); } return h.digest('hex'); };
const TRACKS_BEFORE = tracksHash();

let srv = null, token = '', today = '2027-03-01';
async function start(day) {
  today = day;
  const env = { ...process.env, PP_MANAGER_EXPECTED_REMOTE: BARE, PP_MANAGER_PRINT_TOKEN: '1', PP_MANAGER_PRIVATE_URL: 'http://localhost:18985/', PP_MANAGER_PAGES_API: 'http://127.0.0.1:18986/runs',
    PP_MANAGER_TEST_TODAY: day, PP_MANAGER_NO_ANALYTICS_SYNC: '1', PP_MANAGER_NO_SYNC: '1' };
  srv = spawn(process.execPath, [path.join(WORK, 'manager', 'server.mjs'), '--root', WORK, '--no-open', '--port', String(PORT)], { env });
  token = await new Promise((res, rej) => { let out = ''; srv.stdout.on('data', d => { out += d; const m = out.match(/TOKEN=([0-9a-f]+)/); if (m) res(m[1]); }); setTimeout(() => rej(new Error('server did not start')), 15000); });
}
async function stop() { if (!srv) return; const s = srv; srv = null; await new Promise(r => { s.once('exit', r); s.kill(); setTimeout(r, 3000); }); }
const call = async (p, body = {}) => {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method: 'POST', headers: { 'X-PP-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let data = null; try { data = await r.json(); } catch {}
  return { status: r.status, data };
};
const state = async () => (await fetch(`http://127.0.0.1:${PORT}/api/state`, { headers: { 'X-PP-Token': token } })).json();
const list = async () => (await call('/api/distribution/list')).data;
const read = rel => readFileSync(path.join(WORK, rel), 'utf8');
const has = rel => existsSync(path.join(WORK, rel));
const releases = () => has('content/releases.json') ? JSON.parse(read('content/releases.json')) : null;
const song = (d, id) => d.songs.find(s => s.id === id);
const empty = { candidate: false, excluded: false, albumCandidate: false, submissions: [], startDate: '', endDate: '', services: [], memo: '', publish: false, pinLatest: false, isrc: '' };
async function saveSong(id, patch, expectStatus = 200) {
  const d = await list(); const rec = { ...structuredClone(song(d, id).record), ...patch };
  const r = await call('/api/distribution/save-song', { id, rev: d.rev, record: rec });
  if (r.status !== expectStatus) console.log(`        （save-song ${id} → ${r.status} ${r.data?.error ?? ''}）`);
  return r;
}
async function preview() { const r = await call('/api/preview', { type: 'releases', id: 'home' }); return r; }
const pv = rel => { const p = path.join(WORK, '.manager', 'preview', rel); return existsSync(p) ? readFileSync(p, 'utf8') : null; };
const bareHas = rel => g(BARE, 'cat-file', '-e', `main:${rel}`).status === 0;
const img = rel => readFileSync(path.join(REPO, rel)).toString('base64');
const JACKET = { original: { mime: 'image/png', data: img('tracks/anniversary/cover.png') }, web: { mime: 'image/jpeg', data: img('tracks/anniversary/cover-web.jpg') }, thumb: { mime: 'image/jpeg', data: img('tracks/anniversary/cover-640.jpg') } };

// 架空の配信記録に使う曲（曲データそのものは変えない）
const A = 'alive', B = 'job-hunting', C = 'killer', D = 'manner', E = 'anniversary';

try {
  await start('2027-03-01');
  console.log('1. 配信中の作品が0件');
  let d = await list();
  ok(d && d.publicCount === 0 && d.songs.length > 40 && d.songs.every(s => s.status === 'none'), '記録なし：全曲が「未申請」、公式サイト用は0件', '公開0件・全曲未申請', `公開${d?.publicCount}件・曲${d?.songs.length}・状態${[...new Set(d?.songs.map(s => s.status))].join(',')}`);
  ok(!has('content/releases.json') && !has('.manager/distribution.json'), '一覧を開くだけでは何も書き込まない', 'releases.json・distribution.json なし', `${has('content/releases.json')}/${has('.manager/distribution.json')}`);
  let r = await preview();
  const home0 = pv('index.html');
  ok(r.status === 200 && r.data.url === '/preview/releases/index.html' && !home0.includes('id="latest"') && !home0.includes('nav-releases') && !home0.includes('最新楽曲') && !home0.includes('LATEST') && !home0.includes('work-live') && pv('releases/index.html').includes('現在掲載中の配信情報はありません。') && home0.includes('nav-distribution'),
    '0件：最新配信・配信中の作品への導線・LATEST印・代替表示・告知文を出さない', '最新配信の欄なし／配信情報ページあり', `latest欄:${home0.includes('id="latest"')} nav:${home0.includes('nav-releases')} LATEST:${home0.includes('LATEST')} page:${!!pv('releases/index.html')}`);

  console.log('2. 配信候補・除外（完成曲の扱い）');
  r = await saveSong(D, { candidate: true });
  ok(r.status === 200 && song(r.data, D).status === 'candidate', '配信候補にする', 'candidate', song(r.data, D)?.status);
  r = await saveSong(D, { excluded: true, candidate: false });
  ok(r.status === 200 && song(r.data, D).status === 'excluded', '配信候補から除外（リメイク中など）', 'excluded', song(r.data, D)?.status);
  r = await saveSong(D, { excluded: false });
  ok(r.status === 200 && song(r.data, D).status === 'none' && tracksHash() === TRACKS_BEFORE, '除外を戻す：既存の曲データは変わらない', 'none・曲データ不変', `${song(r.data, D)?.status}・${tracksHash() === TRACKS_BEFORE ? '不変' : '変化'}`);
  ok(!has('content/releases.json'), '未配信の記録では公式サイト用の情報を作らない', 'なし', String(has('content/releases.json')));

  console.log('3. 申請中 → 審査通過 → 未来の配信開始日');
  r = await saveSong(A, { candidate: true, submissions: [{ appliedAt: '2027-02-01', distributor: SECRETS[2], result: 'pending', memo: SECRETS[4] }] });
  ok(song(r.data, A).status === 'review', '申請を記録：申請中・審査中', 'review', song(r.data, A).status);
  const subId = song(r.data, A).record.submissions[0].id;
  r = await saveSong(A, { submissions: [{ id: subId, appliedAt: '2027-02-01', distributor: SECRETS[2], result: 'passed', decidedAt: '2027-02-10', memo: SECRETS[4] }] });
  ok(song(r.data, A).status === 'passed', '審査通過', 'passed', song(r.data, A).status);
  r = await saveSong(A, { startDate: '2027-03-10', services: [{ service: 'spotify', url: 'https://open.spotify.com/track/FICTIONAL-A', state: 'pending' }] });
  ok(song(r.data, A).status === 'scheduled' && !song(r.data, A).overdue, '未来の配信開始日：配信予定（予定日前）', 'scheduled・期限超過なし', `${song(r.data, A).status}・overdue=${song(r.data, A).overdue}`);
  r = await saveSong(A, { publish: true, services: [{ service: 'spotify', url: 'https://open.spotify.com/track/FICTIONAL-A', state: 'live' }] }, 400);
  ok(r.status === 400 && /未来/.test(r.data.error), '配信開始日が未来なら「公式サイトに載せる」は保存できない', '400・未来の日付', `${r.status}・${r.data?.error}`);
  ok(!has('content/releases.json'), '未来の配信は公式サイトに出ない', 'なし', String(has('content/releases.json')));

  console.log('4. 予定日を過ぎても配信が始まっていない（日付を進めて再起動）');
  await stop(); await start('2027-03-12');
  d = await list();
  ok(song(d, A).status === 'scheduled' && song(d, A).overdue && d.overdue.some(o => o.id === A) && d.counts.overdue === 1, '予定日を過ぎた：配信中にはせず「予定日を過ぎた」として知らせる', 'scheduled・overdue・起動時の通知対象', `${song(d, A).status}・overdue=${song(d, A).overdue}・通知${d.overdue.map(o => o.id).join(',')}`);
  ok(!has('content/releases.json') && d.publicCount === 0, '日付の到来だけでは公式サイトに載せない（自動公開しない）', '公開0件', `公開${d.publicCount}件`);

  console.log('5. 配信開始の確認（複数サービス・状態が異なる）');
  r = await saveSong(A, { services: [{ service: 'spotify', url: 'https://open.spotify.com/track/FICTIONAL-A', state: 'live' }, { service: 'apple-music', url: '', state: 'pending' }, { service: 'youtube-music', url: 'https://music.youtube.com/watch?v=FICTIONAL', state: 'ended' }], isrc: SECRETS[5], memo: SECRETS[1] });
  ok(song(r.data, A).status === 'live' && song(r.data, A).site === 'ready' && !has('content/releases.json'), '1つでも「配信中」なら配信中。ただし掲載の承認前は公式サイトに出ない', 'live・未承認・公開なし', `${song(r.data, A).status}・${song(r.data, A).site}・${has('content/releases.json')}`);
  r = await saveSong(A, { publish: true });
  let rel = releases();
  ok(r.status === 200 && rel?.releases.length === 1 && rel.releases[0].song === A && rel.releases[0].date === '2027-03-10' && rel.releases[0].links.length === 1 && rel.releases[0].links[0].service === 'spotify',
    '承認すると公式サイト用に出るのは配信中のサービスだけ（準備中・停止は出ない）', 'Spotifyのみ1件', JSON.stringify(rel?.releases?.[0]?.links));
  ok(JSON.stringify(Object.keys(rel)) === '["pinned","releases"]' && JSON.stringify(Object.keys(rel.releases[0]).sort()) === '["date","kind","links","song"]', '公開用データは許可した項目だけ', 'pinned/releases・kind/song/date/links', `${Object.keys(rel)}・${Object.keys(rel.releases[0])}`);
  let st = await state();
  ok(st.changes.items.some(c => c.label === '公式サイトの配信情報' && /掲載する/.test(c.after)) && st.changes.other.length === 0, '「公開していない変更」に「掲載する」として出る（管理ツールの変更として扱う）', '変更一覧に掲載する', st.changes.items.map(c => `${c.item}:${c.label}`).join(' / '));
  ok(!bareHas('content/releases.json'), '公開の承認（「公開する」）前は送信先（GitHub相当）に何も送らない', '送信先になし', String(bareHas('content/releases.json')));

  console.log('6. 不通過と再申請');
  r = await saveSong(B, { candidate: true, submissions: [{ appliedAt: '2027-01-05', distributor: 'X', result: 'rejected', decidedAt: '2027-01-20', reason: SECRETS[0], memo: '' }] });
  ok(song(r.data, B).status === 'rejected', '不通過', 'rejected', song(r.data, B).status);
  const first = song(r.data, B).record.submissions[0];
  r = await saveSong(B, { submissions: [first, { appliedAt: '2027-02-15', distributor: 'X', result: 'pending', memo: '' }] });
  ok(song(r.data, B).status === 'review' && song(r.data, B).record.submissions.length === 2 && song(r.data, B).record.submissions[0].reason === SECRETS[0], '再申請：不通過の記録を残したまま申請中になる', 'review・履歴2件・理由保持', `${song(r.data, B).status}・${song(r.data, B).record.submissions.length}件`);
  r = await saveSong(B, { submissions: [first, { ...song(r.data, B).record.submissions[1], result: 'passed', decidedAt: '2027-03-01' }], startDate: '2027-03-11', services: [{ service: 'apple-music', url: 'https://music.apple.com/jp/album/fictional-b/1', state: 'live' }], publish: true });
  rel = releases();
  ok(r.status === 200 && rel.releases.map(x => x.song).join() === `${B},${A}`, '最新配信の自動選択：配信開始日が新しい作品が先頭', `${B},${A}`, rel.releases.map(x => `${x.song}(${x.date})`).join());

  console.log('7. 古い曲を後から登録しても最新は変わらない');
  r = await saveSong(C, { submissions: [{ appliedAt: '2025-01-01', distributor: 'X', result: 'passed', decidedAt: '2025-01-10', memo: '' }], startDate: '2025-02-01', services: [{ service: 'line-music', url: 'https://music.line.me/webapp/track/FICTIONAL', state: 'live' }], publish: true });
  rel = releases();
  ok(r.status === 200 && rel.releases[0].song === B && rel.releases.length === 3 && !rel.pinned, '登録した順ではなく配信開始日で決まる', `先頭${B}・3件`, `先頭${rel.releases[0].song}・${rel.releases.length}件`);
  r = await saveSong(C, { pinLatest: true });
  rel = releases();
  ok(r.status === 200 && rel.pinned?.kind === 'single' && rel.pinned.id === C, '「最新配信に固定」は1作品だけ', `pinned=${C}`, JSON.stringify(rel.pinned));
  r = await saveSong(C, { pinLatest: false }); rel = releases();
  ok(rel.pinned === null, '固定を外すと自動に戻る', 'null', JSON.stringify(rel.pinned));

  console.log('8. 配信停止・終了');
  r = await saveSong(C, { services: [{ service: 'line-music', url: 'https://music.line.me/webapp/track/FICTIONAL', state: 'ended' }] }, 400);
  ok(r.status === 400, '停止にしたまま掲載の承認は残せない（掲載を外すよう求める）', '400', String(r.status));
  r = await saveSong(C, { services: [{ service: 'line-music', url: 'https://music.line.me/webapp/track/FICTIONAL', state: 'ended' }], endDate: '2027-03-05', publish: false });
  rel = releases();
  ok(r.status === 200 && song(r.data, C).status === 'ended' && !rel.releases.some(x => x.song === C), '配信停止・終了：記録は残り、公式サイト用からは外れる', 'ended・掲載なし', `${song(r.data, C).status}・${rel.releases.map(x => x.song)}`);

  console.log('9. アルバム管理（候補の選択・追加・削除・並べ替え、シングルとは独立）');
  for (const id of [A, D, E]) await saveSong(id, { albumCandidate: true });
  d = await list();
  ok(d.counts.albumCandidate === 3, '★アルバム候補', '3', String(d.counts.albumCandidate));
  r = await call('/api/distribution/save-album', { rev: d.rev, record: { title: '架空アルバム', artist: 'PIP POPPER', tracks: [A, D, E], submissions: [], services: [], plan: { type: 'subscription', provider: SECRETS[7], status: 'contracted', paidOn: '2027-01-01', renewOn: '2028-01-01', note: SECRETS[3] }, upc: SECRETS[6] } });
  const albumId = r.data?.savedId;
  ok(r.status === 200 && /^album-[0-9a-f]{8}$/.test(albumId) && r.data.albums[0].record.tracks.join() === `${A},${D},${E}`, 'アルバムを作成（候補3曲）', `album-xxxxxxxx・${A},${D},${E}`, `${albumId}・${r.data?.albums?.[0]?.record.tracks}`);
  let alb = r.data.albums.find(a => a.id === albumId).record;
  r = await call('/api/distribution/save-album', { id: albumId, rev: r.data.rev, record: { ...alb, tracks: [E, A, B] } });
  ok(r.status === 200 && r.data.albums.find(a => a.id === albumId).record.tracks.join() === `${E},${A},${B}`, '曲順の入れ替え・削除・追加', `${E},${A},${B}`, r.data.albums.find(a => a.id === albumId)?.record.tracks.join());
  ok(song(r.data, A).status === 'live' && r.data.albums.find(a => a.id === albumId).status === 'none', 'シングルとアルバムの審査結果は独立', 'シングルlive・アルバム未申請', `${song(r.data, A).status}・${r.data.albums.find(a => a.id === albumId).status}`);
  alb = r.data.albums.find(a => a.id === albumId).record;
  r = await call('/api/distribution/save-album', { id: albumId, rev: r.data.rev, record: { ...alb, submissions: [{ appliedAt: '2027-02-20', distributor: SECRETS[2], result: 'passed', decidedAt: '2027-03-01', memo: '' }], startDate: '2027-03-12', services: [{ service: 'spotify', url: 'https://open.spotify.com/album/FICTIONAL-ALBUM', state: 'live' }], publish: true } });
  ok(r.status === 400 && /ジャケット/.test(r.data.error), 'ジャケットなしのアルバムは公式サイトに載せられない', '400・ジャケット', `${r.status}・${r.data?.error}`);
  d = await list();
  r = await call('/api/distribution/save-album', { id: albumId, rev: d.rev, jacket: JACKET, record: { ...alb, submissions: [{ appliedAt: '2027-02-20', distributor: SECRETS[2], result: 'passed', decidedAt: '2027-03-01', memo: '' }], startDate: '2027-03-12', services: [{ service: 'spotify', url: 'https://open.spotify.com/album/FICTIONAL-ALBUM', state: 'live' }], publish: true } });
  rel = releases();
  const ar = rel?.releases.find(x => x.kind === 'album');
  ok(r.status === 200 && ar && ar.id === albumId && ar.tracks.join() === `${E},${A},${B}` && rel.releases[0].kind === 'album' && has(`releases/${albumId}/cover-web.jpg`) && has(`releases/${albumId}/cover-640.jpg`) && !has(`releases/${albumId}/original.png`),
    'アルバムを掲載：曲順どおり・最新配信の先頭・表示用ジャケット2枚だけを出す', `先頭album・${E},${A},${B}・画像2枚`, `${rel?.releases[0]?.kind}・${ar?.tracks}・${has(`releases/${albumId}/cover-web.jpg`)}`);
  ok(JSON.stringify(Object.keys(ar).sort()) === '["artist","date","id","kind","links","title","tracks"]', 'アルバムの公開用データも許可した項目だけ（UPC・契約は出ない）', 'artist,date,id,kind,links,title,tracks', Object.keys(ar).sort().join());

  console.log('10. プレビュー（PC・スマホ共通のHTML）');
  r = await preview();
  const home = pv('index.html'), page = pv('releases/index.html'), trackA = pv(`tracks/${A}/index.html`), trackD = pv(`tracks/${D}/index.html`);
  ok(r.status === 200 && r.data.url === '/preview/releases/index.html' && page && page.includes('架空アルバム') && page.includes(`../tracks/${A}/index.html`), '配信中の作品ページができる', 'releases/index.html・アルバムと曲へのリンク', `${r.data?.url}`);
  ok(home.includes('id="latest"') && home.includes('最新配信') && home.includes('配信中の作品') && home.includes('2027.03.12') && /class="latest[^"]*"[^>]*>[\s\S]*架空アルバム/.test(home), 'トップの「最新配信」にアルバム（配信開始日2027.03.12）', '最新配信・架空アルバム・2027.03.12', `${home.includes('最新配信')}・${home.includes('2027.03.12')}`);
  ok(trackA.includes('track-live') && trackA.includes('https://open.spotify.com/track/FICTIONAL-A') && !trackD.includes('track-live') && !home.includes('LATEST'), '「配信中」印は承認済みの配信中の曲だけ・LATEST印は廃止', `${A}に印・${D}に印なし`, `${trackA.includes('track-live')}/${trackD.includes('track-live')}`);
  const liveMarks = (home.match(/work-live/g) ?? []).length;
  ok(liveMarks === 3 && home.includes(`tracks/${E}/index.html`), 'トップの曲一覧の「配信中」印＝掲載中のシングル2曲＋掲載中アルバムの収録曲（重複なし）で3曲', '3', String(liveMarks));

  console.log('11. 公開していない情報が公式サイト・GitHubに出ない');
  const outText = [read('content/releases.json'), ...readdirSync(path.join(WORK, '.manager', 'preview'), { recursive: true }).filter(f => /\.(html|json|xml|js|css)$/.test(f)).map(f => readFileSync(path.join(WORK, '.manager', 'preview', f), 'utf8'))].join('\n');
  const leaked = SECRETS.filter(s => outText.includes(s));
  ok(leaked.length === 0, '理由・メモ・代行サービス名・契約・ISRC・UPC は公開用データと生成サイトに出ない', 'なし', leaked.join(',') || 'なし');
  st = await state();
  ok(!st.changes.files.some(f => f.startsWith('.manager')) && st.changes.files.includes('content/releases.json'), '公開の対象は公式サイト用ファイルだけ（.manager は対象外）', 'releases.json を含み .manager なし', st.changes.files.join(','));

  console.log('12. 保存・再起動・復元後のデータ整合性');
  const beforeRestart = read('.manager/distribution.json');
  await stop(); await start('2027-03-12');
  d = await list();
  ok(read('.manager/distribution.json') === beforeRestart && song(d, B).record.submissions.length === 2 && d.albums.length === 1 && d.publicCount === 3 && d.sync === 'same', '再起動後も記録・公開用データが一致', '同一・3件・same', `${read('.manager/distribution.json') === beforeRestart}・${d.publicCount}件・${d.sync}`);
  const backups = (await call('/api/distribution/backups')).data.backups;
  ok(backups.length >= 15 && backups.every(b => !b.broken), '保存のたびに控えが残る', '15件以上', String(backups.length));
  const target = backups.find(b => b.albums === 0 && b.songs >= 3);
  r = await call('/api/distribution/restore', { name: target.name, rev: d.rev, confirm: true });
  ok(r.status === 200 && r.data.albums.length === 0 && !releases().releases.some(x => x.kind === 'album') && !has(`releases/${albumId}/cover-web.jpg`), '控えに戻す：アルバム作成前の状態に戻り、公式サイト用からも外れる', 'アルバム0・公開用からも削除', `${r.data?.albums?.length}・${has(`releases/${albumId}/cover-web.jpg`)}`);
  const restoredBackups = (await call('/api/distribution/backups')).data.backups;
  r = await call('/api/distribution/restore', { name: restoredBackups[0].name, rev: r.data.rev, confirm: true });
  ok(r.status === 200 && r.data.albums.length === 1 && releases().releases[0].kind === 'album', '戻す前の記録も控えに残り、元に戻せる', 'アルバム1・先頭album', `${r.data?.albums?.length}`);
  writeFileSync(path.join(WORK, '.manager', 'distribution.json'), '{ broken');
  r = await call('/api/distribution/list');
  ok(r.status === 409 && r.data.broken, '記録が壊れたとき：読み込みを止めて保護する', '409 broken', `${r.status}`);
  r = await call('/api/distribution/save-song', { id: A, rev: 'x', record: empty });
  ok(r.status === 409 && read('.manager/distribution.json') === '{ broken', '壊れた記録には上書き保存しない', '409・内容そのまま', `${r.status}`);
  r = await call('/api/distribution/restore', { name: restoredBackups[0].name, confirm: true });
  ok(r.status === 200 && r.data.albums.length === 1 && (await call('/api/distribution/backups')).data.backups.some(b => b.broken), '壊れた記録からも控えで復元でき、壊れた記録も控えに残る', '200・壊れた控えあり', `${r.status}`);

  console.log('13. 公開（承認後だけ送信先へ）・取り消し');
  st = await state();
  r = await call('/api/publish', { summary: 't' });
  ok(r.status === 400 && !bareHas('content/releases.json'), '確認なしの公開は拒否', '400・送信なし', `${r.status}`);
  r = await call('/api/publish', { confirm: true, summary: '外部配信の掲載（架空データの検証）' });
  ok(r.status === 200 && bareHas('content/releases.json') && bareHas(`releases/${albumId}/cover-web.jpg`) && bareHas('docs/releases/index.html'), '承認すると公式サイト用ファイルだけを送る', 'releases.json・ジャケット・releasesページ', `${r.status} ${r.data?.error ?? ''}`);
  const pushed = g(BARE, 'show', '--name-only', '--format=', 'main').stdout.split('\n').filter(Boolean);
  ok(pushed.length && pushed.every(f => /^(content\/releases\.json|releases\/album-[0-9a-f]+\/cover-(web|640)\.jpg|docs\/.+)$/.test(f)), '送ったファイルは許可した種類だけ（.manager・記録は送らない）', 'releases.json・ジャケット・docs のみ', pushed.filter(f => !f.startsWith('docs/')).join(','));
  // (the test script itself holds the strings to look for, so it is left out of the search)
  const grep = SECRETS.filter(s => g(BARE, 'grep', '-q', '-F', s, 'main', '--', '.', ':(exclude)manager/test-distribution.mjs').status === 0);
  ok(grep.length === 0, '送信先（GitHub相当）の全ファイルに非公開情報が含まれない', 'なし', grep.join(',') || 'なし');
  d = await list();
  ok(song(d, A).site === 'on-site' && d.albums[0].site === 'on-site', '公開後は「公式サイトに掲載中」と表示', 'on-site', `${song(d, A).site}/${d.albums[0].site}`);
  r = await saveSong(B, { publish: false });
  st = await state();
  ok(st.changes.items.some(c => c.label === '公式サイトの配信情報' && /外す/.test(c.after)) && song(r.data, B).site === 'leaving', '掲載をやめると「公式サイトから外す」変更になる（公開するまで公式サイトは変わらない）', '外す・leaving', `${song(r.data, B).site}`);
  r = await call('/api/discard', { confirm: true });
  d = await list();
  ok(r.status === 200 && d.sync === 'differs', '「変更を破棄」後は記録と公式サイト用が食い違うことを知らせる', 'differs', d.sync);
  r = await call('/api/distribution/resync', { rev: d.rev });
  ok(r.status === 200 && r.data.sync === 'same' && !releases().releases.some(x => x.song === B), '「作り直す」で記録どおりに戻る', 'same', r.data?.sync);

  console.log('14. 既存データの保護・入力の拒否');
  ok(tracksHash() === TRACKS_BEFORE, '曲データ（track.json・画像）は一切変わらない（ID・URL・掲載順を含む）', '不変', tracksHash() === TRACKS_BEFORE ? '不変' : '変化');
  ok(!readFileSync(path.join(WORK, 'content', 'releases.json'), 'utf8').includes('releaseDate'), '既存の releaseDate は流用しない', 'なし', 'なし');
  d = await list();
  const bad = [
    [{ services: [{ service: 'spotify', url: 'http://open.spotify.com/x', state: 'live' }] }, 'http'],
    [{ services: [{ service: 'spotify', url: 'https://music.apple.com/x', state: 'live' }] }, '別サービスのURL'],
    [{ services: [{ service: 'spotify', url: 'https://user:pw@open.spotify.com/x', state: 'live' }] }, '認証情報入りURL'],
    [{ services: [{ service: 'spotify', url: '', state: 'live' }] }, '配信中なのにURLなし'],
    [{ submissions: [{ appliedAt: '2027-02-01', result: 'passed', memo: '' }] }, '結果の日付なし'],
    [{ startDate: '2027-13-40' }, 'ありえない日付'],
    [{ pinLatest: true, publish: false }, '承認なしの固定'],
  ];
  for (const [patch, why] of bad) { const x = await saveSong(D, patch, 400); ok(x.status === 400, `拒否：${why}`, '400', String(x.status)); }
  r = await call('/api/distribution/save-song', { id: 'no-such-song', rev: d.rev, record: empty });
  ok(r.status === 404, '存在しない曲は拒否', '404', String(r.status));
  r = await call('/api/distribution/save-song', { id: D, rev: 'old', record: empty });
  ok(r.status === 409, '古い画面からの保存は拒否（同時編集の保護）', '409', String(r.status));
  const tokenless = await fetch(`http://127.0.0.1:${PORT}/api/distribution/list`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  ok(tokenless.status === 403, '合言葉なしの要求は拒否', '403', String(tokenless.status));
  const log = existsSync(path.join(WORK, '.manager', 'manager.log')) ? read('.manager/manager.log') : '';
  ok(!SECRETS.some(s => log.includes(s)) && !log.includes('FICTIONAL-A'), 'ログに入力内容（理由・メモ・URL）を残さない', 'なし', SECRETS.filter(s => log.includes(s)).join(',') || 'なし');

  console.log('15. 配信活動記録の公開とプレビュー失敗');
  const publishedBeforeNews = g(BARE, 'rev-parse', 'main').stdout;
  const localBeforeNews = tracksHash();
  r = await saveSong(D, { activity: [{ status: 'submitted', distributor: '試験配信事業者',
    publish: true, top: true, current: true, privateNote: 'PRIVATE-NEWS-ONLY' }] });
  ok(r.status === 200 && g(BARE, 'rev-parse', 'main').stdout === publishedBeforeNews,
    '配信申請記録の保存のみでは公開しない');
  st = await state();
  ok(st.changes.items.some(c => c.label === '配信活動記録' && c.after.includes('配信チャレンジ中') && !c.after.includes('PRIVATE-NEWS-ONLY')),
    '公開確認に配信申請と事業者が表示され、内部メモを含まない');
  const goodJson = read('content/releases.json');
  const privateJson = read('.manager/distribution.json');
  const invalidNews = JSON.parse(goodJson);
  invalidNews.news[0].privateNote = 'must be rejected by builder';
  writeFileSync(path.join(WORK,'content/releases.json'), JSON.stringify(invalidNews));
  try {
    r = await preview();
    ok(r.status === 400 && tracksHash() === localBeforeNews && read('.manager/distribution.json') === privateJson &&
      g(BARE, 'rev-parse', 'main').stdout === publishedBeforeNews,
      'プレビュー失敗時に曲・非公開データと送信先が変わらない');
  } finally {
    writeFileSync(path.join(WORK,'content/releases.json'), goodJson);
  }
  r = await preview();
  ok(r.status === 200 && pv('releases/index.html').includes('試験配信事業者'), '修正後に公開プレビューを再生成できる');
  r = await call('/api/publish', { confirm: true, summary: '検証用の活動記録' });
  const remoteNews = g(BARE, 'show', 'main:content/releases.json').stdout;
  const remotePage = g(BARE, 'show', 'main:docs/releases/index.html').stdout;
  ok(r.status === 200 && remoteNews.includes('試験配信事業者') && remotePage.includes('試験配信事業者') &&
    !remoteNews.includes('PRIVATE-NEWS-ONLY') && !remotePage.includes('PRIVATE-NEWS-ONLY'),
    '承認した配信申請のみ模擬GitHubへ公開し、内部メモは送信しない');

  console.log('16. 生成プログラムの検査（公開用データに知らない項目があれば止まる）');
  const rel2 = releases(); rel2.releases[0].memo = 'x';
  writeFileSync(path.join(WORK, 'content', 'releases.json'), JSON.stringify(rel2));
  const b = spawnSync(process.execPath, [path.join(WORK, 'build.mjs'), '--out', path.join(TMP, 'out-bad')], { cwd: WORK, encoding: 'utf8' });
  ok(b.status !== 0 && /memo|知らない|unknown|項目/i.test(b.stderr + b.stdout), '知らない項目（例：memo）があると生成を止める', '停止', `exit ${b.status}`);
} catch (e) {
  fail++; console.log('  NG  例外：', e);
} finally {
  await stop();
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
}
console.log(`\n結果：${pass} 件成功／${fail} 件失敗`);
process.exit(fail ? 1 : 0);
