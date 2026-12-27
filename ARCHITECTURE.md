# Architecture

Tomato Live is one Node.js deployable with clear modules. The HTTP API and the dispatch worker run in the same process, but they only talk to each other through PostgreSQL, Redis and a queue, so the worker can later be split into its own service without code changes.

## Components

```mermaid
flowchart LR
  C[Customer / Restaurant / Rider apps] -->|REST| API[Express API]
  P[Payment provider] -->|signed webhook| API
  API -->|orders, offers, users| PG[(PostgreSQL)]
  API -->|rider GEO + last seen| R[(Redis)]
  API -->|READY: add job| Q[BullMQ queue on Redis]
  Q --> W[Dispatch worker]
  W -->|locks + offers| PG
  W -->|nearby riders| R
  W -->|retry / 30s timeout jobs| Q
  API -->|publish events| PS[Redis pub/sub]
  PS --> SSE[SSE gateway in the API]
  SSE --> C
  API -->|tool call| LLM[Groq model]
```

| Part | Where | Responsibility |
|---|---|---|
| Order API | `src/server.js` | Auth, validation, state machine, idempotency, webhook |
| Dispatch worker | `src/dispatch.js` | Offer READY orders to riders, handle timeouts, accept |
| Location ingestion | `src/server.js` | Store pings in Redis GEO, publish tracking events |
| Realtime gateway | `src/server.js` | SSE stream per order, fed by Redis pub/sub |
| AI support | `src/support.js` | Tool-call answers, delay classification |
| Shared | `src/core.js` | Database and Redis clients, transactions, JWT, errors |

## Data model (`src/schema.sql`)

- `users`: id, role (customer, restaurant, rider, admin), email and password hash, rider `capacity`, `lat` and `lng` (restaurant and customer positions).
- `orders`: customer, restaurant, optional rider, status, integer total, items, `paid`, `idem_key`, timestamps. Unique on `(customer_id, idem_key)`.
- `offers`: order, rider, status (PENDING, ACCEPTED, EXPIRED), `expires_at`. A unique partial index allows only one PENDING offer per order.
- `payment_events`: processed webhook event ids, for deduplication.

Redis holds rider positions (`riders` GEO set) and `last_seen` times (`seen` sorted set). Both are rebuilt by the next ping, so losing them is harmless.

## Order flow

1. `POST /api/orders` inserts the order with `ON CONFLICT DO NOTHING` on the idempotency key. A repeat returns the original; a different order under the same key returns 409.
2. The payment webhook verifies the signature over the raw body, inserts the event id (a repeat stops here), checks the amount, and sets `paid`.
3. The restaurant moves the order to ACCEPTED, allowed only when paid, and then READY.
4. READY adds a BullMQ job. The HTTP request returns without waiting for dispatch.
5. The worker offers the order to the nearest eligible rider, and queues a job for 30.2 seconds later.
6. The rider accepts. The order gets its `rider_id`, and tracking subscribers hear about it.
7. Rider pings during READY and PICKED_UP publish location and ETA to the order's channel.

## Dispatch in detail

One job (`dispatch(orderId)`) runs in a single transaction:

1. Lock the order row. Stop if it is not READY, or already has a rider.
2. Mark expired offers EXPIRED. Stop if a live offer exists, because its own timeout job is already queued.
3. Ask Redis for riders within 5 km of the restaurant, nearest first (top 20).
4. Lock those riders' rows, sorted by id. A fixed lock order means two jobs cannot deadlock.
5. For each rider in distance order, skip them if they are silent for over 60 seconds, were offered this order in the last 5 minutes, or have `active orders + pending offers >= capacity`.
6. Insert an offer that expires in 30 seconds, and schedule the next attempt for 30.2 seconds later.
7. If no rider qualifies, schedule another attempt in 3 seconds.

Accepting (`accept()`) locks the order, then the rider, using the same order of locks as dispatch. It then checks that the offer is pending and unexpired, the order is still READY and unassigned, and the rider is under capacity. Only then does it assign the rider.

## Why these choices hold up

| Risk | Defence |
|---|---|
| Two riders for one order | Order row lock plus unique pending-offer index; accept re-checks that the order is unassigned |
| Rider over capacity | Rider row lock when counting for offers and when accepting |
| Dispatch inside an HTTP request | Never; a queue job does it |
| Worker sleeping for 30 seconds | Delayed jobs instead of `sleep` |
| Silent riders | `last_seen` filter at dispatch time (Redis GEO members never expire on their own) |
| Duplicate or forged payment events | HMAC check, timestamp window, event-id table, amount check |
| Failed dispatch job | BullMQ retries it (5 attempts, 1 second apart) |
| Tracking across several app instances | Events go through Redis pub/sub, not memory |

`race.test.mjs` exercises these: parallel accepts, ten orders against three riders, capacity under load, and offline riders.

## Scaling (estimates, not measurements)

50,000 orders a day is about 0.6 orders a second on average, and perhaps 10 times that at the lunch peak. That load is small for this design. The heavier path is rider pings: 2,000 online riders pinging every 5 seconds is about 400 requests a second. To go further:

- Run the worker as separate processes. BullMQ spreads jobs across them, and the row locks keep them safe.
- Keep pings off Postgres (already true) and put several API instances behind a load balancer.
- Shard the queue and rider index by city or zone.

## Known limits

- ETA is straight-line distance at 20 km/h, with no roads or traffic.
- Offers go to one rider at a time, nearest first, with no scoring by rider rating or load balance.
- If the process dies after an offer is saved but before its 30-second timeout job is queued, that order could wait until something else touches it. A periodic sweeper that re-queues READY orders without a rider would close this gap; it is not built.
- Not built: batching two orders on one route, surge-aware assignment, rate limiting.
- On Render's free tier the simulator measured a median of 13 seconds from READY to accepted at 100 riders and 200 orders, against about 2 seconds on a normal machine. The free instance is the bottleneck.
