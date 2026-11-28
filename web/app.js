// Shop Worker frontend — shared helpers (no framework, plain JS).
(function () {
  const API = window.SHOP_WORKER_API_BASE;

  async function api(path, options = {}) {
    const res = await fetch(API + path, {
      ...options,
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    if (res.status === 401) throw Object.assign(new Error('sign in first'), { code: 401 });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'server error');
    return data;
  }

  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function money(amount, currency) {
    const n = Number(amount) || 0;
    return `${currency || 'AED'} ${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
  }
  function showServerDown() {
    const banner = el('server-down');
    if (banner) banner.style.display = 'block';
  }

  window.sw = { API, api, el, esc, money, showServerDown };
})();
