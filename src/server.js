import express from 'express';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import bcrypt from 'bcryptjs';
import swagger from 'swagger-ui-express';
import { z } from 'zod';
import { db, redis, newRedis, tx, fail, sign, auth, km, publish } from './core.js';
import { enqueue, startWorker, accept, offersFor } from './dispatch.js';
import { answer, classify } from './support.js';

const app = express();
const env = process.env;
const uuid = z.string().uuid();
const geo = z.object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) });
const one = async (sql, args) => (await db.query(sql, args)).rows[0];

// Payment webhook: needs the raw bytes, so it is registered before express.json().
app.post('/api/payments/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  const sig = Object.fromEntries((req.get('x-signature') || '').split(',').map((p) => p.split('=')));
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const good = crypto.createHmac('sha256', env.WEBHOOK_SECRET).update(`${sig.t}.`).update(raw).digest('hex');
  const given = Buffer.from(sig.v1 || '');
  if (given.length !== good.length || !crypto.timingSafeEqual(given, Buffer.from(good)) ||
      !(Math.abs(Date.now() / 1000 - Number(sig.t)) <= 300)) fail(401, 'BAD_SIGNATURE', 'Invalid signature');
  let json;
  try { json = JSON.parse(raw); } catch { fail(400, 'VALIDATION', 'Invalid JSON'); }
  const e = z.object({ id: z.string(), type: z.literal('payment.succeeded'),
    data: z.object({ order_id: uuid, amount: z.number() }) }).parse(json);
  const duplicate = await tx(async (c) => {
    const ins = await c.query('INSERT INTO payment_events VALUES($1) ON CONFLICT DO NOTHING', [e.id]);
    if (!ins.rowCount) return true;
    const o = (await c.query('SELECT total FROM orders WHERE id=$1 FOR UPDATE', [e.data.order_id])).rows[0];
    if (!o) fail(404, 'NOT_FOUND', 'Order not found');
    if (o.total !== e.data.amount) fail(400, 'AMOUNT_MISMATCH', 'Amount does not match total');
    await c.query('UPDATE orders SET paid=true WHERE id=$1', [e.data.order_id]);
    return false;
  });
  res.json({ ok: true, duplicate });
});

app.use(express.json());

app.get('/', (req, res) => res.json({ name: 'Tomato Live', docs: '/docs' }));
app.get('/health', (req, res) => res.json({ ok: true }));

app.post('/api/auth/register', async (req, res) => {
  const b = z.object({ email: z.string().email(), password: z.string().min(8),
    role: z.enum(['customer', 'restaurant', 'rider']) }).merge(geo).parse(req.body);
  const u = await one('INSERT INTO users(role,email,password_hash,lat,lng) VALUES($1,$2,$3,$4,$5) RETURNING id,role',
    [b.role, b.email, await bcrypt.hash(b.password, 10), b.lat, b.lng]);
  res.status(201).json({ id: u.id, token: sign(u) });
});
app.post('/api/auth/login', async (req, res) => {
  const b = z.object({ email: z.string(), password: z.string() }).parse(req.body);
  const u = await one('SELECT * FROM users WHERE email=$1', [b.email]);
  if (!u || !(await bcrypt.compare(b.password, u.password_hash))) fail(401, 'UNAUTHORIZED', 'Wrong email or password');
  res.json({ id: u.id, token: sign(u) });
});

app.post('/api/eval/actors', async (req, res) => {
  if (env.ENABLE_EVAL !== 'true') fail(404, 'NOT_FOUND', 'Not found');
  const n = z.number().int().min(0).max(500);
  const b = z.object({ riders: n, restaurants: n, customers: n, near: geo,
    rider_capacity: z.number().int().min(1).default(2) }).parse(req.body);
  const make = (role, count) => Promise.all(Array.from({ length: count }, async () => {
    const u = await one('INSERT INTO users(role,capacity,lat,lng) VALUES($1,$2,$3,$4) RETURNING id,role,capacity',
      [role, b.rider_capacity, b.near.lat, b.near.lng]);
    return { id: u.id, token: sign(u), ...(role === 'rider' && { capacity: u.capacity }) };
  }));
  res.json({ riders: await make('rider', b.riders), restaurants: await make('restaurant', b.restaurants),
    customers: await make('customer', b.customers) });
});

app.post('/api/orders', auth('customer'), async (req, res) => {
  const key = req.get('idempotency-key');
  if (!key) fail(400, 'VALIDATION', 'Idempotency-Key header is required');
  const b = z.object({ restaurant_id: uuid, items: z.array(z.object({ name: z.string(),
    qty: z.number().int().positive(), price: z.number().int().positive() })).min(1) }).parse(req.body);
  if (!(await one("SELECT 1 FROM users WHERE id=$1 AND role='restaurant'", [b.restaurant_id])))
    fail(404, 'NOT_FOUND', 'Restaurant not found');
  const total = b.items.reduce((s, i) => s + i.qty * i.price, 0);
  const created = await one(`INSERT INTO orders(customer_id,restaurant_id,items,total,idem_key)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT (customer_id,idem_key) DO NOTHING RETURNING *`,
    [req.user.id, b.restaurant_id, JSON.stringify(b.items), total, key]);
  if (created) return res.status(201).json(created);
  const old = await one('SELECT * FROM orders WHERE customer_id=$1 AND idem_key=$2', [req.user.id, key]);
  if (old.restaurant_id !== b.restaurant_id || old.total !== total)
    fail(409, 'IDEMPOTENCY_CONFLICT', 'Key already used for a different order');
  res.json(old);
});

async function visibleOrder(id, user) {
  const o = await one('SELECT * FROM orders WHERE id=$1', [uuid.parse(id)]);
  if (!o) fail(404, 'NOT_FOUND', 'Order not found');
  if (user.role !== 'admin' && ![o.customer_id, o.restaurant_id, o.rider_id].includes(user.id))
    fail(403, 'FORBIDDEN', 'Not your order');
  return o;
}
app.get('/api/orders/:id', auth(), async (req, res) => res.json(await visibleOrder(req.params.id, req.user)));

// from -> to -> roles allowed to make the move
const moves = {
  PLACED: { ACCEPTED: ['restaurant'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant'], CANCELLED: ['restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider'], CANCELLED: ['admin'] },
  PICKED_UP: { DELIVERED: ['rider'] },
};
app.post('/api/orders/:id/status', auth(), async (req, res) => {
  const { status } = z.object({ status: z.string() }).parse(req.body);
  await visibleOrder(req.params.id, req.user);
  const o = await tx(async (c) => {
    const cur = (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.id])).rows[0];
    const roles = moves[cur.status]?.[status];
    if (!roles) fail(409, 'ILLEGAL_TRANSITION', `Cannot go from ${cur.status} to ${status}`);
    if (!roles.includes(req.user.role)) fail(403, 'FORBIDDEN', 'Role cannot make this change');
    if (status === 'ACCEPTED' && !cur.paid) fail(409, 'PAYMENT_REQUIRED', 'Order is not paid');
    return (await c.query('UPDATE orders SET status=$1, updated_at=now() WHERE id=$2 RETURNING *', [status, cur.id])).rows[0];
  });
  if (status === 'READY') await enqueue(o.id);
  await publish(o.id, { type: 'status', status });
  res.json(o);
});

const ownRider = (req) => req.params.id === req.user.id || fail(403, 'FORBIDDEN', 'Not your rider account');
const eta = async (o, pos) => {
  const at = (id) => one('SELECT lat,lng FROM users WHERE id=$1', [id]);
  const [shop, home] = await Promise.all([at(o.restaurant_id), at(o.customer_id)]);
  const dist = o.status === 'PICKED_UP' ? km(pos, home) : km(pos, shop) + km(shop, home);
  return Math.round((dist / 20) * 3600); // assumes 20 km/h
};

app.post('/api/riders/:id/location', auth('rider'), async (req, res) => {
  ownRider(req);
  const pos = geo.parse(req.body);
  await redis.multi().geoadd('riders', pos.lng, pos.lat, req.user.id).zadd('seen', Date.now(), req.user.id).exec();
  const active = await db.query("SELECT * FROM orders WHERE rider_id=$1 AND status IN ('READY','PICKED_UP')", [req.user.id]);
  for (const o of active.rows)
    await publish(o.id, { type: 'location', ...pos, eta_seconds: await eta(o, pos) });
  res.json({ ok: true });
});
app.get('/api/riders/:id/offers', auth('rider'), async (req, res) => {
  ownRider(req);
  res.json({ offers: await offersFor(req.user.id) });
});
app.post('/api/riders/:id/offers/:offerId/accept', auth('rider'), async (req, res) => {
  ownRider(req);
  res.json(await accept(req.user.id, uuid.parse(req.params.offerId)));
});

// One Redis subscriber shared by every SSE client.
const bus = new EventEmitter().setMaxListeners(0);
const sub = newRedis();
sub.psubscribe('order:*');
sub.on('pmessage', (_, channel, msg) => bus.emit(channel, msg));

app.get('/api/orders/:id/track', auth(), async (req, res) => {
  const o = await visibleOrder(req.params.id, req.user);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const send = (msg) => res.write(`data: ${msg}\n\n`);
  const channel = `order:${o.id}`;
  bus.on(channel, send);
  const beat = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => { clearInterval(beat); bus.off(channel, send); });
  const now = await one('SELECT status, rider_id FROM orders WHERE id=$1', [o.id]);
  send(JSON.stringify({ type: 'snapshot', ...now }));
});

app.post('/api/support/ask', auth('customer', 'admin'), async (req, res) => {
  const b = z.object({ order_id: uuid, question: z.string().min(1).max(500) }).parse(req.body);
  res.json(await answer(b.question, await visibleOrder(b.order_id, req.user)));
});

// Ops view: every unfinished order with its delay reason.
app.get('/api/admin/delayed-orders', auth('admin'), async (req, res) => {
  const rows = (await db.query("SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')")).rows;
  const orders = rows.map((o) => ({ id: o.id, status: o.status, delay_reason: classify(o), updated_at: o.updated_at }))
    .filter((o) => o.delay_reason !== 'ON_TIME');
  const counts = {};
  for (const o of orders) counts[o.delay_reason] = (counts[o.delay_reason] || 0) + 1;
  res.json({ counts, orders });
});

const paths = {};
app.router.stack.filter((l) => l.route).forEach(({ route }) => {
  const p = route.path.replace(/:(\w+)/g, '{$1}');
  for (const m of Object.keys(route.methods)) (paths[p] ??= {})[m] = {
    parameters: [...p.matchAll(/{(\w+)}/g)].map((x) => ({ name: x[1], in: 'path', required: true, schema: { type: 'string' } })),
    responses: { 200: { description: 'OK' } } };
});
app.use('/docs', swagger.serve, swagger.setup({ openapi: '3.0.0', info: { title: 'Tomato Live', version: '1' }, paths,
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } }, security: [{ bearer: [] }] }));

app.use((req, res) => fail(404, 'NOT_FOUND', 'Not found'));
app.use((err, req, res, next) => {
  let { status = 500, code = 'INTERNAL', message } = err;
  if (err instanceof z.ZodError) [status, code, message] = [400, 'VALIDATION', err.issues.map((i) => `${i.path}: ${i.message}`).join('; ')];
  else if (err.code === '23505') [status, code, message] = [409, 'CONFLICT', 'Already exists'];
  else if (err.type === 'entity.parse.failed') [code, message] = ['VALIDATION', 'Invalid JSON'];
  if (status >= 500) { console.error(err); message = 'Something went wrong'; }
  res.status(status).json({ error: { code, message } });
});

await db.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD)
  await db.query("INSERT INTO users(role,email,password_hash) VALUES('admin',$1,$2) ON CONFLICT DO NOTHING",
    [env.ADMIN_EMAIL, await bcrypt.hash(env.ADMIN_PASSWORD, 10)]);
startWorker();
app.listen(env.PORT || 3000, () => console.log('listening'));