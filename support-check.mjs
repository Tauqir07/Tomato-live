const B = process.env.BASE_URL || 'http://localhost:3000';
const post = async (path, token, body, headers = {}) => (await fetch(B + path, { method: 'POST', body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers } })).json();
const a = await post('/api/eval/actors', null, { riders: 0, restaurants: 1, customers: 1, near: { lat: 22.8, lng: 86.2 } });
const [shop] = a.restaurants, [cust] = a.customers;
const o = await post('/api/orders', cust.token, { restaurant_id: shop.id, items: [{ name: 'a', qty: 1, price: 100 }] },
  { 'idempotency-key': crypto.randomUUID() });
for (const q of ['Where is my order?', 'Why is it late?']) {
  const r = await post('/api/support/ask', cust.token, { order_id: o.id, question: q });
  console.log(`\nQ: ${q}\nA: ${r.answer}\nsource: ${r.source}  status: ${r.status}  delay_reason: ${r.delay_reason}`);
}
