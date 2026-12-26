// Simulator: many orders and moving riders. RIDERS and ORDERS can be lowered, e.g. $env:RIDERS=30
import crypto from 'node:crypto';
const B = process.env.BASE_URL || 'http://localhost:3000';
const RIDERS = Number(process.env.RIDERS || 100), ORDERS = Number(process.env.ORDERS || 200);
const near = { lat: 22.8, lng: 86.2 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = { errors: 0, delivered: 0, accepts: 0, rejected: 0 };
async function api(method, path, token, body, headers = {}) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(B + path, { method, body: body && JSON.stringify(body),
        headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers } });
      return { status: res.status, body: await res.json() };
    } catch (e) { if (i >= 3) { stats.errors++; return { status: 0, body: {} }; } await sleep(500); }
  }
}
const a = (await api('POST', '/api/eval/actors', null, { riders: RIDERS, restaurants: 5, customers: 20, near, rider_capacity: 2 })).body;
const readyAt = new Map(), waits = [];
let delivered = 0, stop = false;

async function rider(r) {
  let pos = { lat: near.lat + (Math.random() - 0.5) * 0.04, lng: near.lng + (Math.random() - 0.5) * 0.04 };
  let lastPing = 0;
  while (!stop) {
    if (Date.now() - lastPing >= 5000) {
      pos = { lat: pos.lat + (Math.random() - 0.5) * 0.002, lng: pos.lng + (Math.random() - 0.5) * 0.002 };
      await api('POST', `/api/riders/${r.id}/location`, r.token, pos); lastPing = Date.now();
    }
    const { body } = await api('GET', `/api/riders/${r.id}/offers`, r.token);
    for (const f of body.offers || []) {
      const res = await api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, r.token);
      if (res.status !== 200) { stats.rejected++; continue; }
      stats.accepts++; waits.push(Date.now() - readyAt.get(f.order_id));
      (async () => {
        await sleep(1000); await api('POST', `/api/orders/${f.order_id}/status`, r.token, { status: 'PICKED_UP' });
        await sleep(2000); await api('POST', `/api/orders/${f.order_id}/status`, r.token, { status: 'DELIVERED' });
        delivered++;
      })();
    }
    await sleep(3000);
  }
}

async function order(i) {
  const shop = a.restaurants[i % 5], cust = a.customers[i % 20];
  const o = (await api('POST', '/api/orders', cust.token,
    { restaurant_id: shop.id, items: [{ name: 'meal', qty: 1, price: 100 + i }] }, { 'idempotency-key': crypto.randomUUID() })).body;
  if (!o.id) return;
  const ev = { id: crypto.randomUUID(), type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } };
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test').update(`${t}.${JSON.stringify(ev)}`).digest('hex');
  await api('POST', '/api/payments/webhook', null, ev, { 'x-signature': `t=${t},v1=${v1}` });
  await api('POST', `/api/orders/${o.id}/status`, shop.token, { status: 'ACCEPTED' });
  readyAt.set(o.id, Date.now());
  await api('POST', `/api/orders/${o.id}/status`, shop.token, { status: 'READY' });
}

console.log(`${RIDERS} riders, ${ORDERS} orders against ${B}`);
const riders = a.riders.map(rider);
await sleep(2000);
const t0 = Date.now();
await Promise.all(Array.from({ length: ORDERS }, (_, i) => sleep(i * 150).then(() => order(i))));
console.log(`all ${ORDERS} orders placed in ${Math.round((Date.now() - t0) / 1000)}s, waiting for deliveries...`);
while (delivered < ORDERS && Date.now() - t0 < 240000) await sleep(2000);
stop = true; await Promise.all(riders);
waits.sort((x, y) => x - y);
const pct = (p) => (waits[Math.floor(waits.length * p)] / 1000 || 0).toFixed(1);
console.log(`delivered ${delivered}/${ORDERS}, accepts ${stats.accepts}, rejected accepts ${stats.rejected}, network errors ${stats.errors}`);
console.log(`READY -> accepted by a rider: median ${pct(0.5)}s, p95 ${pct(0.95)}s`);
process.exit(delivered === ORDERS ? 0 : 1);
