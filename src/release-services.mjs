// 2026-12-09 外部配信管理: shared by build.mjs (公式サイト) and the manager (配信管理).
// The distribution services a Producer can register, how their URLs are checked, and what the official site may show.
// Nothing here talks to a service: every value is typed in by hand (no API, no cost).
export const RELEASE_SERVICES = [
  { value: 'spotify', name: 'Spotify', hosts: ['open.spotify.com', 'spotify.link'] },
  { value: 'apple-music', name: 'Apple Music', hosts: ['music.apple.com'] },
  { value: 'youtube-music', name: 'YouTube Music', hosts: ['music.youtube.com'] },
  { value: 'amazon-music', name: 'Amazon Music', hosts: ['music.amazon.co.jp', 'music.amazon.com', 'www.amazon.co.jp', 'amazon.co.jp'] },
  { value: 'line-music', name: 'LINE MUSIC', hosts: ['music.line.me'] },
  { value: 'other', name: 'その他', hosts: null },
];
export const serviceName = (value, label) => value === 'other' ? String(label ?? '').trim() : RELEASE_SERVICES.find(s => s.value === value)?.name ?? null;

// one public link: { service, url, label? } → checked copy, or an Error with a message for the Producer
export function checkReleaseLink(item) {
  if (!item || typeof item !== 'object') throw new Error('配信先の形式が正しくありません。');
  const def = RELEASE_SERVICES.find(s => s.value === item.service);
  if (!def) throw new Error('配信先の種類を選んでください。');
  let url;
  try { url = new URL(String(item.url ?? '').trim()); } catch { throw new Error(`${def.name}のURLは https:// から入力してください。`); }
  if (url.protocol !== 'https:' || url.username || url.password || url.href.length > 2000) throw new Error(`${def.name}のURLは https:// で始まる、ログイン情報を含まないものだけ登録できます。`);
  if (def.hosts && !def.hosts.includes(url.hostname)) throw new Error(`${def.name}のURLではありません（${url.hostname}）。種類を確認してください。`);
  const label = def.value === 'other' ? String(item.label ?? '').trim() : '';
  if (def.value === 'other' && (!label || label.length > 40)) throw new Error('「その他」の配信先は、サービス名（40文字まで）を入力してください。');
  return { service: def.value, url: url.href, ...(label ? { label } : {}) };
}

// ── 配信の状態（記録から毎回求める。保存はしない） ──
// The official start date alone never makes a work "配信中": the Producer marks a service as 配信中 after checking it.
export const STATUS = {
  none: '未申請', candidate: '配信候補', review: '申請中・審査中', passed: '審査通過', scheduled: '配信予定',
  live: '配信中', rejected: '審査不通過', ended: '配信停止・終了', excluded: '配信候補から除外',
};
// Display labels for approved activity records on the official site and its publication review.
export const PUBLIC_ACTIVITY_LABELS = {
  submitted: '配信チャレンジ中', reviewing: '配信チャレンジ中', resubmitted: '再チャレンジ中',
  passed: '審査通過', preparing: '配信準備中', scheduled: '配信予定日確定',
  live: '配信中', rejected: '審査不通過', excluded: '配信対象外', ended: '配信停止・終了',
};
export const STATUS_ORDER = ['live', 'scheduled', 'passed', 'review', 'rejected', 'candidate', 'none', 'ended', 'excluded'];
export const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const isDate = v => DATE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
export const todayJst = (now = Date.now()) => new Date(now + 9 * 3600e3).toISOString().slice(0, 10);

// rec: { services:[{state}], submissions:[{result}], startDate, candidate, excluded } (song or album)
export function statusOf(rec, today = todayJst()) {
  const services = rec.services ?? [];
  const subs = (rec.submissions ?? []).filter(s => s.result !== 'withdrawn');
  const last = subs.at(-1);
  let key;
  if (services.some(s => s.state === 'live')) key = 'live';
  else if (services.length && services.every(s => s.state === 'ended')) key = 'ended';
  else if (last?.result === 'pending') key = 'review';
  else if (last?.result === 'rejected') key = 'rejected';
  else if (last?.result === 'passed') key = rec.startDate ? 'scheduled' : 'passed';
  else if (rec.excluded) key = 'excluded';
  else if (rec.candidate) key = 'candidate';
  else key = 'none';
  // 配信予定日を過ぎた（日付だけでは配信中にしない：Producer に確認を促す）
  const overdue = key === 'scheduled' && isDate(rec.startDate ?? '') && rec.startDate <= today;
  return { key, label: STATUS[key], overdue };
}
