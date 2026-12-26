import crypto from 'node:crypto';
const B = process.env.BASE_URL || 'http://localhost:3000';
let failed = 0;
const check = (name, ok, extra = '') => { if (!ok) failed++; console.log(ok ? 'PASS' : 'FAIL', name, ok ? '' : extra); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, path, token, body, headers = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(B + path, { method, body: body && JSON.stringify(body),
        headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers } });
      return { status: res.status, body: await res.json() };
    } catch (e) {
      // A connect timeout means the request never reached the server, so resending is safe.
      if (e.cause?.code !== 'UND_ERR_CONNECT_TIMEOUT' || attempt >= 4) throw e;
      await sleep(1000);
    }
  }
}
const spot = () => ({ lat: Math.random() * 100 - 50, lng: Math.random() * 300 - 150 });
const actors = async (riders, near, capacity = 2) =>
  (await api('POST', '/api/eval/actors', null, { riders, restaurants: 1, customers: 1, near, rider_capacity: capacity })).body;
const ping = (r, near) => api('POST', `/api/riders/${r.id}/location`, r.token, near);
const offers = async (r) => (await api('GET', `/api/riders/${r.id}/offers`, r.token)).body.offers;
async function readyOrder(a) {
  const body = { restaurant_id: a.restaurants[0].id, items: [{ name: 'a', qty: 1, price: 100 }] };
  const o = (await api('POST', '/api/orders', a.customers[0].token, body, { 'idempotency-key': crypto.randomUUID() })).body;
  const ev = { id: crypto.randomUUID(), type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } };
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test').update(`${t}.${JSON.stringify(ev)}`).digest('hex');
  await api('POST', '/api/payments/webhook', null, ev, { 'x-signature': `t=${t},v1=${v1}` });
  for (const status of ['ACCEPTED', 'READY']) await api('POST', `/api/orders/${o.id}/status`, a.restaurants[0].token, { status });
  return o;
}

// 1. A rider silent for 60s is skipped, and is used again after a new ping.
async function offline() {
  const near = spot(), a = await actors(1, near), [r] = a.riders;
  await ping(r, near);
  await sleep(62000);
  await readyOrder(a);
  await sleep(5000);
  check('rider silent for 60s gets no offer', (await offers(r)).length === 0);
  await ping(r, near);
  await sleep(5000);
  check('rider gets an offer after pinging again', (await offers(r)).length === 1);
}

// 2. Ten orders, three riders of capacity 2: nobody is over capacity, no order is shared.
async function contention() {
  const near = spot(), a = await actors(3, near);
  await Promise.all(a.riders.map((r) => ping(r, near)));
  const orders = await Promise.all(Array.from({ length: 10 }, () => readyOrder(a)));
  await sleep(4000);
  const mine = await Promise.all(a.riders.map(offers));
  const all = mine.flat();
  check('no order offered to two riders at once', new Set(all.map((f) => f.order_id)).size === all.length);
  check('no rider offered more than capacity', mine.every((m) => m.length <= 2));
  // every rider tries to accept every offer in the system, all at once
  const tries = [];
  a.riders.forEach((r) => all.forEach((f) => tries.push(api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, r.token))));
  const results = await Promise.all(tries);
  check('exactly one accept wins per offer', results.filter((x) => x.status === 200).length === all.length,
    `${results.filter((x) => x.status === 200).length} wins for ${all.length} offers`);
  const fresh = await Promise.all(orders.map(async (o) => (await api('GET', `/api/orders/${o.id}`, a.customers[0].token)).body));
  const perRider = {};
  fresh.filter((o) => o.rider_id).forEach((o) => { perRider[o.rider_id] = (perRider[o.rider_id] || 0) + 1; });
  check('no rider holds more than 2 orders', Object.values(perRider).every((n) => n <= 2), JSON.stringify(perRider));
  await sleep(4000);
  const later = await Promise.all(a.riders.map(offers));
  check('riders at capacity get no more offers', later.every((m) => m.length === 0));
}

// 3. One rider fires 10 accepts of the same offer at once.
async function sameOffer() {
  const near = spot(), a = await actors(1, near), [r] = a.riders;
  await ping(r, near);
  await readyOrder(a);
  await sleep(3000);
  const [f] = await offers(r);
  const results = f ? await Promise.all(Array.from({ length: 10 }, () =>
    api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, r.token))) : [];
  const codes = results.map((x) => x.status);
  check('10 parallel accepts: one 200, nine 409', codes.filter((c) => c === 200).length === 1 && codes.filter((c) => c === 409).length === 9, codes.join());
}

console.log('running (about 70 seconds)...');
await Promise.all([offline(), contention(), sameOffer()]);
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exit(failed ? 1 : 0);