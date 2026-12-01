// Terminal 1: mock vendor server for FreshMart's merged fixes. Keep it running.
//   node verify/mock-server.js
//
// One local server on http://localhost:4010 answers for every vendor:
//   /usps/...    USPS APIs (OAuth token, Tracking 3.0)
//   /shopify/... Shopify Admin GraphQL
//   /routes/...  Google Routes API (computeRouteMatrix)
//   /teams/...   Teams Workflows webhook
//   SQS          any POST carrying an AmazonSQS.* target (AWS SDK v3)
// Responses follow each vendor's public docs. Every request is logged with
// whether it matched the documented contract.
'use strict';
const http = require('node:http');
const crypto = require('node:crypto');

const PORT = Number(process.env.MOCK_PORT) || 4010;
const scenario = { shopifyUserErrors: false };

function usps(method, path, h, body) {
  if (method === 'POST' && path === '/oauth2/v3/token') {
    const ok = body && body.grant_type === 'client_credentials' && body.client_id && body.client_secret;
    return ok ? [200, { access_token: 'mock-usps-token', token_type: 'Bearer', expires_in: 28799 }, 'token issued']
      : [400, { error: 'invalid_request' }, 'token request missing grant_type/client_id/client_secret'];
  }
  const m = path.match(/^\/tracking\/v3\/tracking\/([A-Za-z0-9]+)/);
  if (method === 'GET' && m) {
    if (h.authorization !== 'Bearer mock-usps-token') return [401, { error: 'unauthorized' }, 'missing or wrong Bearer token'];
    return [200, { trackingNumber: m[1], statusCategory: 'Delivered', status: 'Delivered, In/At Mailbox',
      statusSummary: 'Your item was delivered in or at the mailbox at 10:15 am on November 20, 2026 in CHICAGO, IL 60601.',
      trackingEvents: [] }, 'tracking returned'];
  }
  return [404, { error: 'not mocked' }, `no USPS mock for ${method} ${path}`];
}

function shopify(method, path, h, body) {
  if (method !== 'POST' || !/^\/admin\/api\/\d{4}-\d{2}\/graphql\.json/.test(path)) return [404, { errors: 'not mocked' }, `no Shopify mock for ${method} ${path}`];
  if (!h['x-shopify-access-token']) return [401, { errors: '[API] Invalid API key or access token' }, 'missing access token'];
  const input = body && body.variables && body.variables.input;
  const row = input && input.quantities && input.quantities[0];
  const ok = /inventorySetQuantities/.test((body && body.query) || '') && input && input.name === 'available' && row
    && /^gid:\/\/shopify\/InventoryItem\/\d+$/.test(row.inventoryItemId) && /^gid:\/\/shopify\/Location\/\d+$/.test(row.locationId)
    && Number.isInteger(row.quantity);
  if (!ok) return [200, { errors: [{ message: 'request did not match inventorySetQuantities input' }] }, 'request shape rejected'];
  if (scenario.shopifyUserErrors) return [200, { data: { inventorySetQuantities: { inventoryAdjustmentGroup: null,
    userErrors: [{ field: ['input', 'quantities', '0', 'locationId'], message: 'The specified location could not be found.' }] } } }, 'answered with userErrors (scenario)'];
  return [200, { data: { inventorySetQuantities: { inventoryAdjustmentGroup: { createdAt: '2026-11-22T10:00:00Z' }, userErrors: [] } } }, 'inventory set'];
}

function routes(method, path, h, body) {
  if (method !== 'POST' || path !== '/distanceMatrix/v2:computeRouteMatrix') return [404, { error: 'not mocked' }, `no Routes mock for ${method} ${path}`];
  if (!h['x-goog-api-key']) return [403, { error: { message: 'API key missing' } }, 'missing X-Goog-Api-Key'];
  if (!h['x-goog-fieldmask']) return [400, { error: { message: 'FieldMask is a required parameter' } }, 'missing X-Goog-FieldMask'];
  if (!body || !Array.isArray(body.origins) || !body.origins[0] || !body.origins[0].waypoint) return [400, { error: { message: 'origins[].waypoint required' } }, 'bad origins'];
  const dests = body.destinations || [];
  const els = dests.map((_, i) => (i === dests.length - 1 && dests.length > 1
    ? { originIndex: 0, destinationIndex: i, condition: 'ROUTE_NOT_FOUND' }
    : { originIndex: 0, destinationIndex: i, condition: 'ROUTE_EXISTS', distanceMeters: 4100 * (i + 1), duration: `${540 * (i + 1)}s` }));
  const note = h['x-goog-fieldmask'].split(',').map((s) => s.trim()).includes('status') ? '' : " (field mask has no 'status')";
  return [200, els.reverse(), `matrix returned, out of order${note}`];
}

function teams(method, path, h, body) {
  const a = body && body.attachments && body.attachments[0];
  const ok = method === 'POST' && body && body.type === 'message' && a && a.contentType === 'application/vnd.microsoft.card.adaptive' && a.content && a.content.type === 'AdaptiveCard';
  return ok ? [202, {}, 'Adaptive Card accepted'] : [400, { error: 'Workflows expects an Adaptive Card message' }, 'not an Adaptive Card message'];
}

const md5 = (s) => crypto.createHash('md5').update(s || '', 'utf8').digest('hex');

http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const h = req.headers;
    const url = new URL(req.url, `http://localhost:${PORT}`);
    const send = (vendor, status, body, note, type = 'application/json') => {
      console.log(`${new Date().toISOString().slice(11, 19)}  ${vendor.padEnd(8)} ${req.method.padEnd(4)} ${url.pathname.padEnd(48)} -> ${status}  ${note}`);
      res.writeHead(status, { 'content-type': type });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    let body = null; try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }

    if (url.pathname === '/__scenario') { Object.assign(scenario, body || {}); return send('control', 200, scenario, JSON.stringify(scenario)); }

    // AWS SQS (JSON protocol), or the older query protocol
    if (String(h['x-amz-target'] || '').startsWith('AmazonSQS.')) {
      if (h['x-amz-target'] !== 'AmazonSQS.SendMessage') return send('sqs', 400, { __type: 'InvalidAction' }, `unexpected ${h['x-amz-target']}`, 'application/x-amz-json-1.0');
      const id = crypto.randomUUID();
      return send('sqs', 200, { MessageId: id, MD5OfMessageBody: md5(body && body.MessageBody) }, `message queued to ${body && body.QueueUrl}`, 'application/x-amz-json-1.0');
    }
    if (/Action=SendMessage/.test(raw)) {
      const f = new URLSearchParams(raw); const id = crypto.randomUUID();
      return send('sqs', 200, `<SendMessageResponse><SendMessageResult><MD5OfMessageBody>${md5(f.get('MessageBody'))}</MD5OfMessageBody><MessageId>${id}</MessageId></SendMessageResult><ResponseMetadata><RequestId>${id}</RequestId></ResponseMetadata></SendMessageResponse>`, 'message queued (query protocol)', 'text/xml');
    }

    const [, vendor, ...rest] = url.pathname.split('/');
    const path = `/${rest.join('/')}`;
    const handler = { usps, shopify, routes, teams }[vendor];
    if (!handler) return send('unknown', 404, { error: 'unknown vendor prefix' }, 'no such mock');
    const [status, out, note] = handler(req.method, path, h, body);
    send(vendor, status, out, note);
  });
}).listen(PORT, () => {
  console.log(`Mock vendor server on http://localhost:${PORT}  (USPS, Shopify, Google Routes, Teams, SQS)`);
  console.log('Leave this running. In a second terminal: node verify/call-fixes.js\n');
});
