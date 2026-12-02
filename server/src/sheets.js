// Shop Worker server — Google Sheets order book.
// The worker keeps a "Shop Worker — Order Book" spreadsheet in the
// customer's own Google Drive and adds each new order as a row.
// Raw REST calls (same style as gmail.js), no new npm dependency.
// Scopes (config.js): spreadsheets + drive.file. drive.file only sees
// files this app created, which is exactly what find-or-create needs.
// Sheets sync never fails a summary: every error is returned, the
// worker records it, and the dashboard shows it.
const gmail = require('./gmail');

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const SHEET_TITLE = 'Shop Worker — Order Book';
const TAB = 'Orders';
const HEADERS = ['Date', 'Customer', 'Order', 'Amount', 'Currency', 'Source', 'Status'];

function sheetUrl(spreadsheetId) {
  return `https://docs.google.com/spreadsheets/d/${spreadsheetId}`;
}

function rowFor(order) {
  const d = order.received_at ? new Date(order.received_at) : new Date();
  return [
    d.toISOString().slice(0, 10),
    order.customer_name || order.customer || '',
    order.order_text || order.item || '',
    Number(order.amount) || 0,
    order.currency || 'AED',
    order.source || 'Gmail',
    order.status || 'New',
  ];
}

// deps (tests only): { fetchImpl, token }. In production both are omitted:
// the token comes from the customer's own Gmail grant (all scopes ride
// on the one refresh token) and fetch is global.
async function apiCall(customer, url, options = {}, deps = {}) {
  const token = deps.token || (await gmail.accessTokenFor(customer));
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const res = await fetchImpl(url, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`sheets api failed: ${res.status} ${data.error?.message || ''}`.trim());
    err.status = res.status;
    err.body = data;
    throw err;
  }
  return data;
}

function needsReallow(err) {
  if (err.status === 403) return true;
  const msg = String(err.body?.error?.message || err.message || '').toLowerCase();
  return msg.includes('insufficient') || msg.includes('permission') || msg.includes('not have permission');
}

async function findSpreadsheet(customer, deps = {}) {
  const q = `name='${SHEET_TITLE}' and mimeType='application/vnd.google-apps.spreadsheet' and trashed=false`;
  const data = await apiCall(customer, `${DRIVE}?${new URLSearchParams({ q, spaces: 'drive', fields: 'files(id,name)' })}`, {}, deps);
  return data.files?.[0]?.id || null;
}

async function createSpreadsheet(customer, deps = {}) {
  const data = await apiCall(customer, SHEETS, {
    method: 'POST',
    body: JSON.stringify({ properties: { title: SHEET_TITLE }, sheets: [{ properties: { title: TAB } }] }),
  }, deps);
  return data.spreadsheetId;
}

async function readHeader(customer, spreadsheetId, deps = {}) {
  const data = await apiCall(
    customer,
    `${SHEETS}/${spreadsheetId}/values/${encodeURIComponent(TAB)}!A1:G1`,
    {},
    deps,
  );
  return data.values?.[0] || null;
}

async function writeHeader(customer, spreadsheetId, deps = {}) {
  await apiCall(customer, `${SHEETS}/${spreadsheetId}/values/${encodeURIComponent(TAB)}!A1:G1?valueInputOption=USER_ENTERED`, {
    method: 'PUT',
    body: JSON.stringify({ range: `${TAB}!A1:G1`, majorDimension: 'ROWS', values: [HEADERS] }),
  }, deps);
}

// Find the customer's sheet, or make it. Returns { sheetId, isNew }.
// isNew means the sheet was just created (or just found with no header),
// so the caller should fill it with the existing orders, not just the new ones.
async function ensureSheet(customer, deps = {}) {
  let sheetId = customer.sheets_spreadsheet_id || null;
  let isNew = false;
  if (sheetId) {
    try {
      await apiCall(customer, `${SHEETS}/${sheetId}?fields=spreadsheetId`, {}, deps);
    } catch (e) {
      if (e.status === 404) sheetId = null; // sheet was deleted — make a fresh one
      else throw e;
    }
  }
  if (!sheetId) {
    sheetId = await findSpreadsheet(customer, deps);
    if (!sheetId) {
      sheetId = await createSpreadsheet(customer, deps);
      isNew = true;
    }
  }
  const header = await readHeader(customer, sheetId, deps);
  if (!header || header.join('') === '') {
    await writeHeader(customer, sheetId, deps);
    isNew = true;
  }
  return { sheetId, isNew };
}

// Append order rows to the sheet. No-op on an empty list.
async function appendOrderRows(customer, spreadsheetId, orders, deps = {}) {
  if (!orders || !orders.length) return 0;
  const values = orders.map(rowFor);
  await apiCall(customer, `${SHEETS}/${spreadsheetId}/values/${encodeURIComponent(TAB)}!A1:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, {
    method: 'POST',
    body: JSON.stringify({ range: `${TAB}!A1`, majorDimension: 'ROWS', values }),
  }, deps);
  return values.length;
}

// One call for the worker: make sure the sheet exists, then add rows.
// Returns { sheetId, isNew, error } — never throws for a sync failure,
// so the caller can record the error and carry on with the summary.
async function syncOrders(customer, orders, deps = {}) {
  try {
    const { sheetId, isNew } = await ensureSheet(customer, deps);
    if (!isNew) await appendOrderRows(customer, sheetId, orders, deps);
    return { sheetId, isNew, error: null };
  } catch (e) {
    const error = needsReallow(e)
      ? 'Google Sheets is not connected — your orders are in the app order book, and you can download them as Excel.'
      : e.message;
    return { sheetId: customer.sheets_spreadsheet_id || null, isNew: false, error };
  }
}

module.exports = { SHEET_TITLE, TAB, HEADERS, sheetUrl, rowFor, ensureSheet, appendOrderRows, syncOrders, needsReallow };
