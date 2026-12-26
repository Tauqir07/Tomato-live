import { Queue, Worker } from 'bullmq';
import { db, redis, newRedis, tx, fail, publish } from './core.js';

const queue = new Queue('dispatch', { connection: newRedis() });
export const enqueue = (orderId, delay = 0) =>
  queue.add('dispatch', { orderId }, { delay, removeOnComplete: true, removeOnFail: 100,
    attempts: 5, backoff: { type: 'fixed', delay: 1000 } });

const load = async (c, riderId) => (await c.query(
  "SELECT count(*)::int n FROM orders WHERE rider_id=$1 AND status IN ('READY','PICKED_UP')",
  [riderId])).rows[0].n;

async function dispatch(orderId) {
  const retryIn = await tx(async (c) => {
    const o = (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId])).rows[0];
    if (!o || o.status !== 'READY' || o.rider_id) return null;
    await c.query("UPDATE offers SET status='EXPIRED' WHERE order_id=$1 AND status='PENDING' AND expires_at<=now()", [orderId]);
    const live = await c.query("SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'", [orderId]);
    if (live.rowCount) return null; // its own timeout job is already queued

    const r = (await c.query('SELECT lat,lng FROM users WHERE id=$1', [o.restaurant_id])).rows[0];
    const nearby = await redis.geosearch('riders', 'FROMLONLAT', r.lng, r.lat, 'BYRADIUS', 5, 'km', 'ASC');
    // Lock the candidate riders (in id order, so jobs can't deadlock) before counting their load.
    const cands = nearby.slice(0, 20);
    const locked = new Map((await c.query(
      "SELECT id, capacity FROM users WHERE id = ANY($1) AND role='rider' ORDER BY id FOR UPDATE", [cands]))
      .rows.map((x) => [x.id, x.capacity]));
    for (const riderId of cands) {
      const seen = Number(await redis.zscore('seen', riderId));
      if (Date.now() - seen > 60_000) continue;
      const capacity = locked.get(riderId);
      if (capacity === undefined) continue;
      const offered = await c.query(
        "SELECT 1 FROM offers WHERE order_id=$1 AND rider_id=$2 AND expires_at > now() - interval '5 minutes'",
        [orderId, riderId]);
      if (offered.rowCount) continue;
      const pending = (await c.query(
        "SELECT count(*)::int n FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires_at>now()",
        [riderId])).rows[0].n;
      if (await load(c, riderId) + pending >= capacity) continue;
      await c.query("INSERT INTO offers(order_id,rider_id,expires_at) VALUES($1,$2,now()+interval '30 seconds')",
        [orderId, riderId]);
      return 30_200;
    }
    return 3000; // nobody free: look again shortly
  });
  if (retryIn) await enqueue(orderId, retryIn);
}

export const startWorker = () =>
  new Worker('dispatch', (job) => dispatch(job.data.orderId), { connection: newRedis(), concurrency: 10 })
    .on('failed', (job, e) => console.error('dispatch failed', job?.data, e.message));

export async function accept(riderId, offerId) {
  const order = await tx(async (c) => {
    const found = (await c.query('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId, riderId])).rows[0];
    if (!found) fail(404, 'NOT_FOUND', 'Offer not found');
    // Always lock order first, then rider, so two requests cannot deadlock.
    const o = (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [found.order_id])).rows[0];
    const u = (await c.query('SELECT capacity FROM users WHERE id=$1 FOR UPDATE', [riderId])).rows[0];
    const ok = await c.query("SELECT 1 FROM offers WHERE id=$1 AND status='PENDING' AND expires_at>clock_timestamp()", [offerId]);
    if (!ok.rowCount || o.status !== 'READY' || o.rider_id) fail(409, 'OFFER_UNAVAILABLE', 'Offer is no longer available');
    if (await load(c, riderId) >= u.capacity) fail(409, 'AT_CAPACITY', 'Rider is at capacity');
    await c.query("UPDATE offers SET status='ACCEPTED' WHERE id=$1", [offerId]);
    return (await c.query('UPDATE orders SET rider_id=$1, updated_at=now() WHERE id=$2 RETURNING *', [riderId, o.id])).rows[0];
  });
  await publish(order.id, { type: 'assigned', rider_id: riderId });
  return order;
}
export const offersFor = async (riderId) => (await db.query(
  `SELECT f.id offer_id, f.order_id FROM offers f JOIN orders o ON o.id=f.order_id
   WHERE f.rider_id=$1 AND f.status='PENDING' AND f.expires_at>now() AND o.status='READY'`, [riderId])).rows;