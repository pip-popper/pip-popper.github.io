// PIP POPPER アクセス解析 (2026-12-03): optout/ — mark this browser "not counted" on the official site.
//   ?c=<code>  (address shown by the manager tool): mark, then continue to the listening pages' setting with the code
//   ?undo=1    (back from the listening pages' "元に戻す"): remove the mark
//   no query   : show the state; the button marks and continues
// The mark is kept only in this browser (localStorage). Nothing is sent from this page.
(() => {
  const KEY = 'pp-analytics-off';
  const main = document.querySelector('.optout-page'), state = document.querySelector('.optout-state'), go = document.querySelector('.optout-go');
  if (!main || !state || !go) return;
  const listen = main.dataset.listenOptout;
  let store = null;
  try { store = window.localStorage; store.setItem('pp-test', '1'); store.removeItem('pp-test'); } catch { store = null; }
  if (!store) { state.textContent = 'このブラウザは設定を保存できません（プライベートブラウズなど）。通常のウィンドウで開き直してください。'; return; }
  const q = new URLSearchParams(location.search), code = q.get('c');
  const next = c => { const u = new URL(listen); if (c) u.searchParams.set('c', c); return u.href; };
  if (q.get('undo') === '1') {
    store.removeItem(KEY);
    history.replaceState(null, '', location.pathname);
    state.textContent = 'この端末も、ほかの閲覧者と同じように数える設定に戻しました（公式サイト・視聴ページとも）。';
    return;
  }
  if (code && /^[A-Za-z0-9]{8}$/.test(code)) {
    store.setItem(KEY, new Date().toISOString());
    state.textContent = '公式サイトでは数えない設定にしました。視聴ページの設定へ進みます…';
    location.replace(next(code.toUpperCase()));
    return;
  }
  const off = !!store.getItem(KEY);
  state.textContent = off ? 'この端末は、公式サイトのアクセス解析に数えません（計測の対象外）。視聴ページの設定の確認・元に戻す操作は、下のボタンから行えます。'
    : 'この端末は、ほかの閲覧者と同じように数えます。';
  go.firstChild.textContent = off ? '視聴ページの設定を確認する ' : 'この端末を数えない（設定へ進む） ';
  go.hidden = false;
  go.addEventListener('click', () => { store.setItem(KEY, store.getItem(KEY) || new Date().toISOString()); });
})();
