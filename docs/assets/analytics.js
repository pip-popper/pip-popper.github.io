// PIP POPPER アクセス解析 (2026-12-03): loads Cloudflare Web Analytics (no cookies, no personal data), unless the
// Producer marked this browser "not counted" on the /optout/ page. Loaded after the page; a failure changes nothing.
// The same file is served by the official site (src/analytics.js) and the listening page (private/worker/public/assets).
(() => {
  const me = document.currentScript, token = me && me.dataset.token;
  if (!token || !/^[A-Za-z0-9]{16,64}$/.test(token)) return;
  try { if (localStorage.getItem('pp-analytics-off')) return; } catch {}
  const s = document.createElement('script');
  s.defer = true;
  s.src = 'https://static.cloudflareinsights.com/beacon.min.js';
  s.setAttribute('data-cf-beacon', JSON.stringify({ token }));
  document.head.append(s);
})();
