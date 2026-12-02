// Shop Worker — Sheets order book tests (mocked Google API, no network).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const sheets = require('../src/sheets');

const CUSTOMER = { id: 'c1', sheets_spreadsheet_id: null };
const DEPS = { token: 'test-token' };

// Mock fetch: routes by URL, records every call.
function mockFetch(routes) {
  const calls = [];
  const fn = async (url, options = {}) => {
    calls.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : undefined });
    for (const [match, reply] of routes) {
      if (url.includes(match)) {
        return { ok: reply.status < 400, status: reply.status, json: async () => reply.body };
      }
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  fn.calls = calls;
  return fn;
}

describe('rowFor', () => {
  it('maps an order to a sheet row', () => {
    const row = sheets.rowFor({
      received_at: '2026-11-30T08:40:00.000Z',
      customer_name: 'Fatima Noor', order_text: '2 x Cotton T-Shirt',
      amount: 120, currency: 'AED', source: 'Gmail', status: 'New',
    });
    assert.deepEqual(row, ['2026-11-30', 'Fatima Noor', '2 x Cotton T-Shirt', 120, 'AED', 'Gmail', 'New']);
  });
});

describe('appendOrderRows', () => {
  it('posts rows to the append endpoint and skips empty lists', async () => {
    const fetchImpl = mockFetch([[':append', { status: 200, body: {} }]]);
    const n = await sheets.appendOrderRows(CUSTOMER, 'sheet1', [
      { received_at: '2026-11-30T08:40:00.000Z', customer_name: 'A', order_text: '1 x Mug', amount: 90, currency: 'AED', source: 'Gmail', status: 'New' },
    ], { ...DEPS, fetchImpl });
    assert.equal(n, 1);
    assert.equal(fetchImpl.calls.length, 1);
    assert.ok(fetchImpl.calls[0].url.includes('/v4/spreadsheets/sheet1/values/Orders!A1:append'));
    assert.deepEqual(fetchImpl.calls[0].body.values, [['2026-11-30', 'A', '1 x Mug', 90, 'AED', 'Gmail', 'New']]);
    assert.equal(await sheets.appendOrderRows(CUSTOMER, 'sheet1', [], { ...DEPS, fetchImpl }), 0);
    assert.equal(fetchImpl.calls.length, 1); // no extra call for empty
  });
});

describe('ensureSheet', () => {
  it('uses the Drive-found sheet and skips the header when present', async () => {
    const fetchImpl = mockFetch([
      ['drive/v3/files', { status: 200, body: { files: [{ id: 'found1', name: 'Shop Worker — Order Book' }] } }],
      ['/values/Orders!A1', { status: 200, body: { values: [['Date', 'Customer', 'Order', 'Amount', 'Currency', 'Source', 'Status']] } }],
    ]);
    const r = await sheets.ensureSheet(CUSTOMER, { ...DEPS, fetchImpl });
    assert.deepEqual(r, { sheetId: 'found1', isNew: false });
    assert.equal(fetchImpl.calls.filter((c) => c.method === 'POST').length, 0);
    assert.equal(fetchImpl.calls.filter((c) => c.method === 'PUT').length, 0);
  });

  it('creates a sheet and writes the header when Drive finds nothing', async () => {
    const fetchImpl = mockFetch([
      ['drive/v3/files', { status: 200, body: { files: [] } }],
      ['/v4/spreadsheets', { status: 200, body: { spreadsheetId: 'new1' } }],
      ['/values/Orders!A1', { status: 200, body: {} }],
    ]);
    const r = await sheets.ensureSheet(CUSTOMER, { ...DEPS, fetchImpl });
    assert.deepEqual(r, { sheetId: 'new1', isNew: true });
    const create = fetchImpl.calls.find((c) => c.method === 'POST' && c.url.endsWith('/v4/spreadsheets'));
    assert.equal(create.body.properties.title, 'Shop Worker — Order Book');
    const header = fetchImpl.calls.find((c) => c.method === 'PUT');
    assert.deepEqual(header.body.values, [['Date', 'Customer', 'Order', 'Amount', 'Currency', 'Source', 'Status']]);
  });

  it('recreates the sheet when the stored id is gone (404)', async () => {
    const fetchImpl = mockFetch([
      ['?fields=spreadsheetId', { status: 404, body: { error: { message: 'not found' } } }],
      ['drive/v3/files', { status: 200, body: { files: [] } }],
      ['/v4/spreadsheets', { status: 200, body: { spreadsheetId: 'new2' } }],
      ['/values/Orders!A1', { status: 200, body: {} }],
    ]);
    const r = await sheets.ensureSheet({ ...CUSTOMER, sheets_spreadsheet_id: 'gone1' }, { ...DEPS, fetchImpl });
    assert.deepEqual(r, { sheetId: 'new2', isNew: true });
  });
});

describe('syncOrders', () => {
  it('returns a plain note on 403 instead of throwing (Sheets is off — the app order book + Excel is the way)', async () => {
    const fetchImpl = mockFetch([
      ['drive/v3/files', { status: 403, body: { error: { message: 'insufficient permissions' } } }],
    ]);
    const r = await sheets.syncOrders(CUSTOMER, [{ customer_name: 'A' }], { ...DEPS, fetchImpl });
    assert.equal(r.error, 'Google Sheets is not connected — your orders are in the app order book, and you can download them as Excel.');
    assert.equal(r.sheetId, null);
  });

  it('returns the error instead of throwing on a server failure', async () => {
    const fetchImpl = mockFetch([
      ['drive/v3/files', { status: 500, body: { error: { message: 'backend error' } } }],
    ]);
    const r = await sheets.syncOrders(CUSTOMER, [{ customer_name: 'A' }], { ...DEPS, fetchImpl });
    assert.ok(r.error.includes('500'));
  });
});
