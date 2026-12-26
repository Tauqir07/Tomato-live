# Tomato Live

Order dispatch and live tracking backend. Node.js, Express, PostgreSQL, Redis, BullMQ.
The API and the dispatch worker run in one process, as one deployable.

- Live: https://tomato-live-tw1o.onrender.com (OpenAPI docs at `/docs`, health at `/health`)
- Repo: https://github.com/Tauqir07/Tomato-live

## How it works

1. A customer creates an order (`Idempotency-Key` header makes retries safe).
2. A signed payment webhook marks it paid. Only paid orders can be accepted by the restaurant.
3. Restaurant moves it PLACED -> ACCEPTED -> READY.
4. READY puts a job on a BullMQ queue. The worker (never the HTTP request) offers the order to the nearest free, online rider within 5 km. The offer lasts 30 seconds; a delayed job then tries the next rider.
5. The rider accepts, picks up and delivers. The customer follows rider position and ETA over SSE.

## Modules (`src/`)

| File | Job |
|---|---|
| `server.js` | Routes, auth, state machine, webhook, SSE, OpenAPI docs, error format |
| `dispatch.js` | Queue, worker, offer creation, accept with locking |
| `support.js` | AI support (tool calls) and delay-reason classification |
| `core.js` | Database and Redis clients, transactions, JWT, errors |
| `schema.sql` | Tables, created automatically on start |

## Concurrency design

- **Dispatch:** the worker locks the order row, then the candidate riders' rows (sorted by id, so jobs cannot deadlock), then counts each rider's active orders plus pending offers. Parallel jobs therefore cannot offer a rider more than their capacity.
- **One live offer per order:** a unique partial index (`offers`, `status = 'PENDING'`) lets the database refuse a second pending offer.
- **Accept:** one transaction locks the order, then the rider, and checks the offer is pending and unexpired, the order is READY and unassigned, and the rider is under capacity. Only one of many simultaneous accepts can win.
- **Timeouts:** a delayed BullMQ job at 30.2 seconds expires the offer and moves on. Nothing sleeps in a worker.
- **Offline riders:** locations live in Redis GEO; a Redis sorted set holds `last_seen`. Riders silent for 60 seconds are skipped.
- **Idempotent orders:** unique `(customer_id, idempotency key)`. Same key and same order returns the original; same key with a different order returns 409.
- **Webhook:** HMAC-SHA256 over `"<t>.<raw body>"` using the raw bytes, 5-minute timestamp tolerance, constant-time compare, event ids deduplicated in the database, amount must equal the order total.

## API

All errors look like `{"error": {"code": "...", "message": "..."}}`. Auth is `Authorization: Bearer <jwt>` with roles customer, restaurant, rider, admin.

| Method and path | Who | Body |
|---|---|---|
| `POST /api/auth/register` | anyone | `{email, password, role, lat, lng}` |
| `POST /api/auth/login` | anyone | `{email, password}` |
| `POST /api/orders` | customer | header `Idempotency-Key`; `{restaurant_id, items:[{name, qty, price}]}` (integer prices) |
| `GET /api/orders/:id` | owner, rider, admin | |
| `POST /api/orders/:id/status` | by transition | `{status}` |
| `POST /api/riders/:id/location` | rider | `{lat, lng}` (send every 5 seconds) |
| `GET /api/riders/:id/offers` | rider | |
| `POST /api/riders/:id/offers/:offerId/accept` | rider | |
| `GET /api/orders/:id/track` | owner, rider, admin | SSE stream |
| `POST /api/payments/webhook` | provider | signed, see below |
| `POST /api/support/ask` | customer, admin | `{order_id, question}` |
| `GET /api/admin/delayed-orders` | admin | |
| `POST /api/eval/actors` | test hook | enabled with `ENABLE_EVAL=true` |

State machine: PLACED -> ACCEPTED (restaurant, paid only) -> READY (restaurant) -> PICKED_UP (assigned rider) -> DELIVERED (rider). Cancel: customer or restaurant from PLACED, restaurant from ACCEPTED, admin before pickup.

### Live tracking (SSE)

`GET /api/orders/:id/track` with the bearer header, or `?token=<jwt>` for browsers' `EventSource`. Each message is `data: <json>`:

- `{"type":"snapshot","status":"...","rider_id":"..."}` first, on connect
- `{"type":"status","status":"READY"}`
- `{"type":"assigned","rider_id":"..."}`
- `{"type":"location","lat":..,"lng":..,"eta_seconds":..}` on every rider ping while the rider carries the order

Events travel through Redis pub/sub, so any app instance can serve any viewer. ETA is straight-line distance at 20 km/h (to the restaurant, then to the customer, before pickup).

### Payment webhook

Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`, body `{"id","type":"payment.succeeded","data":{"order_id","amount"}}`. Secret is the `WEBHOOK_SECRET` environment variable.

### AI support

`POST /api/support/ask` gives the model one tool, `get_order_status`, that returns real data from the database (status, paid, rider assigned, minutes in status, delay reason). The model must call it before answering, so it cannot invent a status. The response includes `source: "tool_call"`, or `"template"` if the model is unavailable. Delay reasons come from rules: `AWAITING_PAYMENT`, `RESTAURANT_NOT_ACCEPTING`, `SLOW_PREPARATION`, `NO_RIDER_AVAILABLE`, `SLOW_DELIVERY`, `ON_TIME`. Admins see all late orders and counts at `GET /api/admin/delayed-orders`.

## Run locally

    docker compose up -d
    cp .env.example .env
    npm install
    node --env-file=.env src/server.js

Environment variables: `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `WEBHOOK_SECRET`, `ENABLE_EVAL`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `GROQ_API_KEY`, `GROQ_MODEL` (for example `openai/gpt-oss-20b`). Redis should use the `noeviction` policy so queued jobs are never dropped.

## Tests and simulator

Run against a local or deployed server (`BASE_URL`, default `http://localhost:3000`):

    node test.mjs          # contract and failure cases, about 40 seconds
    node race.test.mjs     # dispatch races, capacity, offline riders, about 70 seconds
    node simulate.mjs      # RIDERS=100 ORDERS=200 by default

`race.test.mjs` checks that no order is offered to two riders, no rider is offered or holds more than their capacity, only one of many parallel accepts wins, and silent riders are skipped.

## Not built

Batching two orders on one route, surge-aware assignment and rate limiting. ETA ignores roads and traffic. The OpenAPI page lists routes but not request bodies; they are above.
