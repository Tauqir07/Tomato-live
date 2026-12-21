# Tomato Live
Node, Express, PostgreSQL, Redis, BullMQ. API and dispatch worker run in one process.

## Run
    docker compose up -d
    cp .env.example .env
    npm install
    node --env-file=.env src/server.js
API docs: /docs. Tracking: SSE at GET /api/orders/:id/track (Bearer header or ?token=).

## Requests
- Register: {email, password, role, lat, lng}
- Create order: header Idempotency-Key, body {restaurant_id, items:[{name, qty, price}]} (integer prices)
- Status: {status}. Location: {lat, lng}. Support: {order_id, question}
