// Shop Worker frontend — config.
// API_BASE is the Shop Worker API on our Oracle server.
// It is set at install time (DNS + NPM proxy host). Until then the
// dashboard shows "server not connected yet" instead of fake data.
window.SHOP_WORKER_API_BASE = window.SHOP_WORKER_API_BASE || 'https://shopworker-api.agktech.online';
