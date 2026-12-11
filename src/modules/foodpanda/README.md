# Foodpanda (Delivery Hero POS integration, Direct flow)

Foodpanda orders come straight into the POS. Each one waits at the top of every till screen, ringing,
until the counter accepts it (with a ready time) or rejects it (with a reason). An accepted order goes
to the kitchen like any other order. When the kitchen taps "Ready for rider" / "Handed over", Foodpanda
is told. If Foodpanda cancels an order, it is voided on the tills.

Built against Delivery Hero's Plugin API (what Foodpanda calls on us) and Middleware API (what we call
on Foodpanda). Spec copies: <https://developer.deliveryhero.com/>, "POS Middleware".

## How an order moves

```
Foodpanda ──POST /order/fatman──▶ server: FoodpandaOrder saved, POS order written (fp.st = new)
                                   └─ answers 200 { remoteResponse: { remoteOrderId } } at once
tills (8 s sync) ◀─ order ─ bar at the top rings: Accept / Reject (time left = Foodpanda's expiry)
Accept  ─ pos_fp ─▶ server ─▶ Foodpanda order_accepted + acceptanceTime  (fp.st accepted, kitchen gets it)
Reject  ─ pos_fp ─▶ server ─▶ Foodpanda order_rejected + reason           (order voided on the tills)
Kitchen "Ready for rider" (Foodpanda rider) ─▶ POST /v2/orders/{token}/preparation-completed
Kitchen "Handed over" (pickup / our rider)   ─▶ order_picked_up
Foodpanda ──PUT posOrderStatus──▶ ORDER_CANCELLED: voided · COURIER_ARRIVED_AT_VENDOR: "RIDER HERE" on the kitchen card
```

Calls to Foodpanda go through an outbox on the `FoodpandaOrder` record (`pending`). A 409 while
Foodpanda is still settling, a 429, a 5xx or a network failure is retried by the worker (every 5 s)
until the order's expiry. A final refusal shows in red on the till's bar, and the order can be tried again.

## Endpoints Foodpanda calls

Base URL to give Foodpanda: `https://fatman-pos.greenwich.edu.pk/api/v1/foodpanda/`.
Remote ID (vendor id on our side): `fatman`.

| Method | Path | What |
|---|---|---|
| POST | `/order/{remoteId}` | new order |
| PUT | `/remoteId/{remoteId}/remoteOrder/{remoteOrderId}/posOrderStatus` | cancel, rider arrived, picked up, … |
| PUT | `/remoteId/{remoteId}/availability` | vendor open/closed notice (stored only) |

Every request must carry a JWT signed (HS256/384/512) with our plugin secret and the claim
`service: middleware`, or it gets 401. Not built: menu import (`GET /menuimport`) and catalog callbacks.
The menu is mapped by `remoteCode` instead (below).

## Settings (`.env` on the server, never committed)

| Name | Staging | Production |
|---|---|---|
| `FOODPANDA_ENABLED` | `true` | `true` (`false` = kill switch: Foodpanda gets 500 and retries) |
| `FOODPANDA_API_BASE` | `https://integration-middleware.stg.restaurant-partners.com` | `https://integration-middleware.as.restaurant-partners.com` |
| `FOODPANDA_USERNAME` / `FOODPANDA_PASSWORD` | staging login | production login |
| `FOODPANDA_PLUGIN_SECRET` | staging `pluginSecret` | production `secret` |
| `FOODPANDA_ALLOWED_IPS` | `34.246.34.27,18.202.142.208,54.72.10.41` | `3.0.217.166,3.1.134.42,3.1.56.76` |
| `FOODPANDA_OUTLETS` | `fatman` | `fatman` |

The rest have working defaults: `FOODPANDA_AUTO_ACCEPT=false`, `FOODPANDA_PREP_MINUTES=20`,
`FOODPANDA_PRICE_SOURCE=pos`, `FOODPANDA_TAX_RATE=15`, `FOODPANDA_PACKAGING_COST=15`,
`FOODPANDA_ACCOUNT_NAME=Foodpanda`, `FOODPANDA_TIME_ZONE=Asia/Karachi`, `FOODPANDA_DAY_CUTOFF_HOUR=4`.
See `.env.example`.

The IP allow-list trusts `X-Forwarded-For` only from a connection on the same machine (nginx). It
counts only the rightmost entry, the one nginx adds (`$proxy_add_x_forwarded_for`, already in
`scripts/vps-deploy.sh`). If a CDN such as Cloudflare ever sits in front of nginx, leave the list empty.
The JWT still guards every request.

## Before going live

1. **HTTPS** on `fatman-pos.greenwich.edu.pk`: Foodpanda calls only https.
2. **Staging first**: use a separate database for it, never the live one. Set the staging values above,
   send Foodpanda the base URL, then run their test cases: accept, reject, cancel, pickup, own
   delivery and vendor delivery.
3. **Menu mapping**: `npm run foodpanda:menu-codes > foodpanda-menu.csv` lists every POS item with its
   `remoteCode` (the POS menu id). Foodpanda's menu must carry these codes. An item without a known
   code still comes in, at Foodpanda's price, and the till warns "N items not on our menu".
   Without a code, an item still matches by category and name, or by a name used only once on the POS menu.
4. **Decide and confirm**:
   - Prices: POS menu prices (`pos`) or Foodpanda's own (`foodpanda`).
   - Tax: 15% added like the till's Cash rate, or `FOODPANDA_TAX_RATE=0`.
   - Auto-accept: on or off.
5. **Production**: the production values above, then `pm2 restart fatman-api`.
6. **Direct flow rule**: tell `log_vendor_pos_integrations@deliveryhero.com` 24 h before any maintenance
   or deploy that stops the server.

## Running it

- **One process only.** Order writes are serialized by an in-memory per-outlet lock, so keep pm2 at
  one instance (the default `pm2 start`; never `-i`).
- **Logs**: lines start `[foodpanda]` / `[foodpanda-worker]` (`pm2 logs fatman-api`).
- **Records**: `foodpandaorders` keeps each order's payload, status, events and the outbox. The till
  order sits in `posrecords` with `data.fp`, which only the server may change. A till's write keeps the
  server's `fp`.
- **Voiding** an accepted Foodpanda order on the till does **not** cancel it on Foodpanda. The void
  dialog says so; call Foodpanda for that.

## Tests

```
npm run test:foodpanda:lib    # pure checks, no database
npm run test:foodpanda:flow   # needs mongod on 127.0.0.1:27017; uses and drops fatman_fp_itest
npm run test:foodpanda        # both
```

The flow test runs the real app against a fake Foodpanda on 127.0.0.1. It refuses to run against any
database other than its own local throwaway.
