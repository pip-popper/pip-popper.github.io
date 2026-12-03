// PIP POPPER アクセス解析 (2026-12-03): /listen/optout — mark this browser "not counted" (or undo it).
// Kept only in this browser (localStorage). With ?c=<code> from the manager tool, the browser is also listed in the
// manager (its label and the last date this page was opened). Without a code nothing is added to that list.
(() => {
  const KEY = 'pp-analytics-off', ID_KEY = 'pp-analytics-device';
  const $ = s => document.querySelector(s);
  const state = $('.pv-optout-state'), dev = $('.pv-optout-device'), on = $('.pv-optout-on'), off = $('.pv-optout-off');
  const site = $('.pv-optout .back')?.getAttribute('href') || 'https://pip-popper.github.io/';
  let store = null;
  try { store = window.localStorage; store.setItem('pp-test', '1'); store.removeItem('pp-test'); } catch { store = null; }
  if (!store) { state.textContent = 'このブラウザは設定を保存できません（プライベートブラウズなど）。通常のウィンドウで開き直してください。'; return; }
  const params = new URLSearchParams(location.search), code = params.get('c');
  if (code) history.replaceState(null, '', location.pathname);           // the code is not kept in the history
  let id = store.getItem(ID_KEY);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id || '')) { id = crypto.randomUUID(); store.setItem(ID_KEY, id); }
  const post = body => fetch('api/optout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId: id, ...body }) })
    .then(r => r.json()).catch(() => null);
  const day = t => t ? new Date(t).toLocaleDateString('ja-JP') : '';
  function paint(isOff, info) {
    state.textContent = isOff ? 'この端末は、アクセス解析に数えません（計測の対象外）。' : 'この端末は、ほかの閲覧者と同じように数えます。';
    dev.textContent = info?.registered ? `管理ツールでの登録名：${info.label}（最終確認：${day(info.confirmedAt)}）`
      : isOff ? '管理ツールの一覧には登録されていません（数えない設定は有効です）。' : '';
    on.hidden = isOff; off.hidden = !isOff;
  }
  async function setOff(withCode) {
    store.setItem(KEY, new Date().toISOString());
    const info = await post(withCode ? { code: withCode } : {});
    paint(true, info);
    if (info?.badCode) dev.textContent += ' ※登録用のコードが無効か期限切れのため、管理ツールの一覧には登録できませんでした。管理ツールで新しいコードを出してください。';
    else if (!info) dev.textContent = '（管理ツールの一覧への登録状況は確認できませんでした。数えない設定は有効です）';
  }
  on.addEventListener('click', () => setOff(null));
  off.addEventListener('click', async () => {
    store.removeItem(KEY);
    await post({ off: false });
    paint(false, null);
    // the official site keeps its own setting: undo it there too
    location.href = new URL('optout/?undo=1', site).href;
  });
  if (code || store.getItem(KEY)) setOff(code); else paint(false, null);
})();
