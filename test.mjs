import crypto from 'node:crypto';
const B = process.env.BASE_URL || 'http://localhost:3000';
let failed = 0;
const check = (name, ok) => { if (!ok) failed++; console.log(ok ? 'PASS' : 'FAIL', name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, path, token, body, headers = {}) {
  const res = await fetch(B + path, { method, body: body && JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers } });
  return { status: res.status, body: await res.json() };
}
// Each run uses a new random spot so riders from earlier runs are far away.
const near = { lat: Math.random() * 100 - 50, lng: Math.random() * 300 - 150 };
const a = (await api('POST', '/api/eval/actors', null, { riders: 2, restaurants: 1, customers: 1, near })).body;
const [r1, r2] = a.riders, [shop] = a.restaurants, [cust] = a.customers;

const create = (key, price = 100) => api('POST', '/api/orders', cust.token,
  { restaurant_id: shop.id, items: [{ name: 'a', qty: 1, price }] }, { 'idempotency-key': key });
function pay(order, id, secret = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test') {
  const body = { id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } };
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${JSON.stringify(body)}`).digest('hex');
  return api('POST', '/api/payments/webhook', null, body, { 'x-signature': `t=${t},v1=${v1}` });
}
const move = (o, who, status) => api('POST', `/api/orders/${o.id}/status`, who.token, { status });
const ping = (r, lat = near.lat) => api('POST', `/api/riders/${r.id}/location`, r.token, { lat, lng: near.lng });
const offers = async (r) => (await api('GET', `/api/riders/${r.id}/offers`, r.token)).body.offers;
const accept = (r, f) => api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, r.token);

const key = crypto.randomUUID();
const o = (await create(key)).body;
check('same key returns same order', (await create(key)).body.id === o.id);
check('same key, different order is 409', (await create(key, 200)).status === 409);
check('unpaid order cannot be accepted', (await move(o, shop, 'ACCEPTED')).status === 409);
check('bad signature is 401', (await pay(o, 'bad' + o.id, 'wrong')).status === 401);
check('valid payment', (await pay(o, o.id)).body.duplicate === false);
check('repeat payment is a duplicate', (await pay(o, o.id)).body.duplicate === true);
check('customer cannot accept order', (await move(o, cust, 'ACCEPTED')).status === 403);
check('cannot skip to DELIVERED', (await move(o, shop, 'DELIVERED')).status === 409);

// r1 is closest and ignores the offer
await ping(r1); await ping(r2, near.lat + 0.01);
await move(o, shop, 'ACCEPTED'); await move(o, shop, 'READY');
await sleep(2000);
const [first] = await offers(r1);
check('nearest rider gets the offer', !!first);
console.log('waiting 33s for the offer to expire...');
await sleep(33000);
const [second] = await offers(r2);
check('offer moves to next rider', !!second);
check('expired offer is rejected', !!first && (await accept(r1, first)).status === 409);

const ctl = new AbortController();
const stream = await fetch(`${B}/api/orders/${o.id}/track?token=${cust.token}`, { signal: ctl.signal });
let seen = '';
(async () => { for await (const chunk of stream.body) seen += Buffer.from(chunk); })().catch(() => {});
const both = second ? await Promise.all([accept(r2, second), accept(r2, second)]) : [];
check('double accept: only one wins', both.map((x) => x.status).sort().join() === '200,409');
await ping(r2);
await sleep(500);
check('tracking sends location and ETA', seen.includes('"location"') && seen.includes('eta_seconds'));
ctl.abort();

// capacity 2: three more ready orders, only r2 online nearby
await ping(r2);
for (let i = 0; i < 3; i++) {
  const x = (await create(crypto.randomUUID())).body;
  await pay(x, x.id); await move(x, shop, 'ACCEPTED'); await move(x, shop, 'READY');
}
await sleep(2000);
await ping(r2);
const open = await offers(r2);
const results = await Promise.all(open.map((f) => accept(r2, f)));
check('rider never exceeds capacity', results.filter((x) => x.status === 200).length <= 1);

console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exit(failed ? 1 : 0);
