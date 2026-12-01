// Terminal 2: calls FreshMart's merged fixes against the mock server.
//   node verify/call-fixes.js
// Start verify/mock-server.js in another terminal first.
//
// No app code is edited: outgoing calls to the real vendor hosts are
// redirected to the mock server here, at run time only.
'use strict';
const fs = require('node:fs');
const MOCK = `http://localhost:${Number(process.env.MOCK_PORT) || 4010}`;
const HOSTS = [[/^apis\.usps\.com$/, '/usps'], [/\.myshopify\.com$/, '/shopify'], [/^routes\.googleapis\.com$/, '/routes']];

function redirect(href) {
  const u = new URL(href);
  if (u.origin === MOCK) return href;
  const hit = HOSTS.find(([re]) => re.test(u.hostname));
  if (!hit) throw new Error(`Blocked call to a real host: ${u.hostname}`);
  return `${MOCK}${hit[1]}${u.pathname}${u.search}`;
}

// Point every outgoing call at the mock, before the app modules load.
Object.assign(process.env, {
  USPS_CLIENT_ID: 'mock-client', USPS_CLIENT_SECRET: 'mock-secret',
  SHOPIFY_SHOP: 'freshmart-test', SHOPIFY_TOKEN: 'shpat_mock', GOOGLE_MAPS_KEY: 'mock-maps-key',
  TEAMS_WORKFLOW_WEBHOOK_URL: `${MOCK}/teams/workflows/mock/triggers/manual/paths/invoke`,
  AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test',
  AWS_ENDPOINT_URL_SQS: MOCK, QUEUE_URL: `${MOCK}/000000000000/store-inventory`,
});

const axios = require('axios');
const viaMock = (config) => {
  const full = /^https?:/.test(config.url || '') ? config.url : `${(config.baseURL || '').replace(/\/$/, '')}${config.url || ''}`;
  config.url = redirect(full); config.baseURL = undefined; return config;
};
axios.interceptors.request.use(viaMock);
const create = axios.create.bind(axios);
axios.create = (cfg) => { const i = create(cfg); i.interceptors.request.use(viaMock); return i; };
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => realFetch(redirect(typeof input === 'string' ? input : input.url), init);

const { trackParcel } = require('../src/shipping/trackParcel');
const { queueInventoryCount } = require('../src/stores/inventorySync');
const { syncInventoryToShopify } = require('../src/online-store/syncInventoryToShopify');
const { deliveryFee } = require('../src/delivery/deliveryFee');
const { storeAlert } = require('../src/stores/storeAlert');

const results = [];
async function check(api, name, fn) {
  try { const [status, detail] = await fn(); results.push({ api, name, status, detail }); }
  catch (e) { results.push({ api, name, status: 'FAIL', detail: `${e.message}${e.response ? ` (HTTP ${e.response.status})` : ''}`.slice(0, 160) }); }
}
const scenario = (s) => realFetch(`${MOCK}/__scenario`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(s) });

(async () => {
  try { await realFetch(`${MOCK}/__scenario`, { method: 'POST', body: '{}' }); }
  catch { console.error(`Mock server not reachable at ${MOCK}. Start it first: node verify/mock-server.js`); process.exit(2); }

  await check('USPS (PR #6)', 'Token + Tracking 3.0 returns a status summary', async () => {
    const s = await trackParcel('9400111899223197428490');
    return /delivered/i.test(s || '') ? ['PASS', s.slice(0, 60)] : ['FAIL', `got ${JSON.stringify(s)}`];
  });
  await check('USPS (PR #6)', 'Second call reuses the token', async () => {
    const s = await trackParcel('9400111899223197428491');
    return s ? ['PASS', 'see Terminal 1: only one token request'] : ['FAIL', 'no status'];
  });
  await check('AWS SQS (PR #8)', 'SendMessage accepted (SDK checks the MD5)', async () => {
    const r = await queueInventoryCount({ store: 1042, sku: 'MILK-1G', count: 37 });
    return r && r.MessageId ? ['PASS', `MessageId ${r.MessageId.slice(0, 8)}...`] : ['FAIL', 'no MessageId'];
  });
  await check('Shopify (PR #7)', 'GraphQL inventorySetQuantities accepted', async () => {
    const ok = await syncInventoryToShopify({ inventoryItemId: 808950810, locationId: 655441491, quantity: 12 });
    return ok === true ? ['PASS', 'see Terminal 1: "inventory set"'] : ['FAIL', `returned ${ok}`];
  });
  await check('Shopify (PR #7)', 'Reports failure when Shopify returns userErrors', async () => {
    await scenario({ shopifyUserErrors: true });
    const r = await syncInventoryToShopify({ inventoryItemId: 808950810, locationId: 999, quantity: 12 });
    await scenario({ shopifyUserErrors: false });
    return r === true ? ['FAIL', 'returned true although Shopify rejected the update'] : ['PASS', 'failure surfaced'];
  });
  await check('Google Routes (PR #9)', 'Results land on the right destinations', async () => {
    const r = await deliveryFee('FreshMart #1042, Chicago IL', ['A', 'B', 'C']);
    const ok = r[0] && r[0].meters === 4100 && r[0].seconds === 540 && r[1] && r[1].meters === 8200;
    return ok ? ['PASS', 'matched by destinationIndex'] : ['FAIL', JSON.stringify(r)];
  });
  await check('Google Routes (PR #9)', 'No-route destination comes back empty', async () => {
    const r = await deliveryFee('FreshMart #1042, Chicago IL', ['A', 'B', 'C']);
    return r[2] && r[2].meters === null ? ['PASS', 'ROUTE_NOT_FOUND gives nulls'] : ['FAIL', JSON.stringify(r[2])];
  });
  await check('Google Routes (PR #9)', "Field mask includes 'status'", async () => {
    const src = fs.readFileSync(require.resolve('../src/delivery/deliveryFee'), 'utf8');
    const mask = (src.match(/X-Goog-FieldMask'\s*:\s*'([^']+)'/) || [])[1] || '';
    return mask.split(',').includes('status') ? ['PASS', mask] : ['WARN', 'missing: per-element errors would look OK'];
  });
  await check('Teams (Issue #10)', 'Adaptive Card accepted by Workflows webhook', async () => {
    return (await storeAlert('Store 1042: freezer alarm', 'Freezer 3 above -10C for 15 minutes.')) === true ? ['PASS', '202 Accepted'] : ['FAIL', ''];
  });
  await check('axios (PR #5)', 'Installed version >= 1.20.0', async () => {
    const v = require('axios/package.json').version; const [a, b] = v.split('.').map(Number);
    return a > 1 || (a === 1 && b >= 20) ? ['PASS', `axios ${v}`] : ['FAIL', `axios ${v}`];
  });

  const w = (s, n) => String(s).padEnd(n).slice(0, n);
  console.log(`\n${w('API', 22)} ${w('Result', 6)} ${w('Check', 48)} Detail`);
  console.log('-'.repeat(120));
  for (const r of results) console.log(`${w(r.api, 22)} ${w(r.status, 6)} ${w(r.name, 48)} ${r.detail}`);
  const fails = results.filter((r) => r.status === 'FAIL').length; const warns = results.filter((r) => r.status === 'WARN').length;
  console.log(`\n${results.length - fails - warns} passed, ${fails} failed, ${warns} warnings. Mocks follow public docs; a pass isn't proof the live service accepts the call.`);
})();
