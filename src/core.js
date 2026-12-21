import pg from 'pg';
import Redis from 'ioredis';
import jwt from 'jsonwebtoken';

const env = process.env;
if (!env.JWT_SECRET) throw new Error('JWT_SECRET is required');
export const db = new pg.Pool({ connectionString: env.DATABASE_URL });
export const newRedis = () => new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
export const redis = newRedis();

// All queries inside fn commit together or not at all.
export async function tx(fn) {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const result = await fn(c);
    await c.query('COMMIT');
    return result;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally { c.release(); }
}

export class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
export const fail = (status, code, message) => { throw new ApiError(status, code, message); };

export const sign = (u) => jwt.sign({ id: u.id, role: u.role }, env.JWT_SECRET, { expiresIn: '1d' });
export const auth = (...roles) => (req, res, next) => {
  const token = req.get('authorization')?.replace('Bearer ', '') || req.query.token;
  try { req.user = jwt.verify(token, env.JWT_SECRET); }
  catch { fail(401, 'UNAUTHORIZED', 'Missing or invalid token'); }
  if (roles.length && !roles.includes(req.user.role)) fail(403, 'FORBIDDEN', 'Role not allowed');
  next();
};

export function km(a, b) {
  const r = (d) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 +
    Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
export const publish = (orderId, data) => redis.publish(`order:${orderId}`, JSON.stringify(data));
