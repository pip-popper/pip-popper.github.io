import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cp, mkdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const [root, fixture] = process.argv.slice(2);
const { listDistribution, saveSong, saveIntro } = await import(pathToFileURL(path.join(root, 'manager/distribution.mjs')));
const opts = { today: '2026-12-15' };
const song = 'job-hunting';
const other = 'alive';
const latest = 'appeal-of-the-memory';
const output = path.join(fixture, 'docs');
const read = filename => readFile(path.join(fixture, filename), 'utf8');
const build = () => execFileSync(process.execPath, [path.join(fixture, 'build.mjs')], { cwd: fixture });
const save = async (id, record) => saveSong(fixture, { id, record, rev: (await listDistribution(fixture, opts)).rev }, opts);
const event = (status, fields = {}) => ({ status, publish: true, ...fields });

await mkdir(fixture, { recursive: true });
await mkdir(path.join(fixture, 'private/worker'), { recursive: true });
await mkdir(output, { recursive: true });
await cp(path.join(root, 'docs/works.json'), path.join(output, 'works.json'));
for (const name of ['src', 'tracks', 'content', 'albums', 'build.mjs', 'private/worker/src', 'public-listening']) {
  await cp(path.join(root, name), path.join(fixture, name), { recursive: true });
}
await test('empty: menu and page remain available; no homepage sections', async () => {
  build();
  const home = await read('docs/index.html');
  const page = await read('docs/releases/index.html');
  assert.match(home, /nav-distribution/);
  assert.doesNotMatch(home, /id="(?:latest|coming-soon|distribution-news)"/);
  assert.match(page, /現在掲載中の配信情報はありません/);
});
await test('stale revision and invalid input preserve private record', async () => {
  const initial = await listDistribution(fixture, opts);
  assert.equal((await saveSong(fixture, {id: song, rev: 'stale', record: {}}, opts)).status, 409);
  assert.equal((await save(song, { activity: [event('scheduled')] })).status, 400);
  assert.equal((await save(song, { activity: [event('reviewing', { url: 'javascript:alert(1)' })] })).status, 400);
  assert.equal((await listDistribution(fixture, opts)).rev, initial.rev);
});
await test('one pending application; date and services remain unconfirmed', async () => {
  const response = await save(song, { activity: [event('submitted', { distributor: '試験配信事業者', top: true, current: true })] });
  assert.equal(response.status, 200, response.body.error);
  build();
  const home = await read('docs/index.html');
  assert.match(home, /id="distribution-challenges"/);
  assert.match(home, /配信チャレンジ中/);
  assert.doesNotMatch(home, /id="coming-soon"|配信申請中|審査中/);
  assert.match(home, /就職活動/);
  assert.doesNotMatch(home, /id="latest"|配信予定日 <time/);
});
await test('history, distinct destinations, published choices and private reasons', async () => {
  const state = await listDistribution(fixture, opts);
  const pending = state.songs.find(x => x.id === song).record.activity[0];
  pending.current = false;
  const records = [pending,
    event('rejected', { service: '試験 A', top: true, noReason: true, privateNote: 'INTERNAL-TOKEN-SECRET', publicNote: '公開の審査結果 <確認済み>' }),
    event('resubmitted', { service: '試験 A', current: true, top: true }),
    event('reviewing', { service: '試験 B', current: true, top: true }),
    event('excluded', { service: '試験 C', current: true, publicNote: '規約により対象外' }),
    event('ended', { service: '試験 D', endedAt: '2026-12-14', top: true }),
    event('rejected', { service: '試験 E', current: true }),
    event('reviewing', { publish: false, privateNote: 'UNAPPROVED-SECRET', publicNote: 'UNAPPROVED-PUBLIC' }),
  ];
  assert.equal((await save(song, { activity: records })).status, 200);
  assert.equal((await save(other, { activity: [
    event('passed', { service: '試験 F' }),
    event('scheduled', { service: '試験 F', current: true, top: true, scheduledDate: '2026-12-31', preorder: 'https://example.org/preview' }),
    event('preparing', { service: '試験 G', current: true }),
  ] })).status, 200);
  const intro = '検証用の公開説明';
  assert.equal((await saveIntro(fixture, { intro, rev: (await listDistribution(fixture, opts)).rev }, opts)).status, 200);
  assert.equal((await save(latest, { publish: true, startDate: '2026-12-15', services: [
    { service: 'spotify', state: 'live', url: 'https://open.spotify.com/track/FICTIONAL-NEWS' },
  ] })).status, 200);
  const publicData = await read('content/releases.json');
  assert.doesNotMatch(publicData, /INTERNAL-TOKEN|UNAPPROVED|"privateNote"|"memo"/);
  assert.match(publicData, /2026-12-31/);
  build();
  const home = await read('docs/index.html');
  const page = await read('docs/releases/index.html');
  assert.match(home, /id="latest"/);
  assert.match(home, /id="coming-soon"/);
  assert.match(home, /id="distribution-news"/);
  assert.match(home, /id="distribution-challenges"/);
  assert.doesNotMatch(page, /配信予定・申請中|配信申請中|審査中|再申請中/);
  const menu = home.match(/<header class="topbar[\s\S]*?<\/header>/)?.[0];
  assert.ok(menu);
  assert.equal([...menu.matchAll(/class="nav-distribution"/g)].length, 1);
  assert.doesNotMatch(menu, /mobile-latest|nav-latest|nav-releases/);
  const challenge = page.match(/id="distribution-challenges"[\s\S]*?<\/section>/)?.[0];
  const scheduled = page.match(/id="coming-soon"[\s\S]*?<\/section>/)?.[0];
  assert.match(challenge, /配信チャレンジ中/);
  assert.match(challenge, /再チャレンジ中/);
  assert.doesNotMatch(challenge, /配信予定日/);
  assert.match(scheduled, /2026-12-31/);
  assert.doesNotMatch(scheduled, /チャレンジ中/);
  for (const needle of ['審査不通過', '詳細理由の通知なし', '配信対象外', '再チャレンジ中', '配信停止・終了', '審査通過',
    '配信準備中', '配信予定日確定', '試験 A', '試験 B', intro, '&lt;確認済み&gt;']) assert.ok(page.includes(needle), needle);
  assert.doesNotMatch(page, /INTERNAL-TOKEN|UNAPPROVED|<確認済み>/);
  assert.ok(existsSync(path.join(output, 'tracks', song, 'index.html')));
  const current = (await listDistribution(fixture, opts)).songs.find(x => x.id === song).record;
  assert.equal(current.activity.length, 8);
  assert.equal(current.activity[0].id, pending.id);
});
await test('confirmed active service appears in latest and an ended entry remains in history', async () => {
  const current = (await listDistribution(fixture, opts)).songs.find(x => x.id === song).record;
  const url = 'https://open.spotify.com/track/FICTIONAL-ACTIVITY';
  const started = event('live', { current: true, top: true, startDate: '2026-12-15', url, service: 'Spotify' });
  assert.equal((await save(song, { ...current, activity: [...current.activity, started] })).status, 200);
  const released = JSON.parse(await read('content/releases.json')).releases.find(x => x.song === song);
  assert.equal(released.date,'2026-12-15');
  assert.deepEqual(released.links,[{service:'spotify',url}]);
  const saved = (await listDistribution(fixture, opts)).songs.find(x => x.id === song).record;
  saved.activity.at(-1).current = false;
  const ended = event('ended', { current: true, top: true, endedAt: '2026-12-15', url, service: 'Spotify' });
  assert.equal((await save(song, { ...saved, activity: [...saved.activity, ended] })).status, 200);
  const pub = JSON.parse(await read('content/releases.json'));
  assert.ok(!pub.releases.some(x => x.song === song));
  assert.ok(pub.news.some(x => x.id === song && x.status === 'ended'));
  assert.ok(pub.news.some(x => x.id === song && x.status === 'live' && !x.current));
});
