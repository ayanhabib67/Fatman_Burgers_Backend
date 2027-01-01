# Website orders and delivery

One order, four screens: the website, the till (`/till/`), POS Admin and the rider's app (`/rider/`).

| Step | Who | What is saved |
|---|---|---|
| Order placed | Customer, `POST /api/v1/web/orders` | `weborders` record, "Awaiting restaurant confirmation". No sale yet |
| Accepted | Till or POS Admin, Delivery | One ordinary POS order (channel Website), its number linked to the website reference |
| Preparing, ready | Till | Kitchen state only. Never a second slip, sale or stock movement |
| Assigned, picked up, started, arrived, delivered | Dispatcher and rider, `/api/v1/rider/*` | Delivery state, kept apart from the kitchen and the payment |
| Cash received | Till, Delivery > Cash | The POS order goes from Unpaid to paid, once |

Prices, tax and whether an item is sold come from the POS menu. A website item sells only after it is linked under
Delivery > Website menu. Orders nobody accepts in time expire and the customer is told.
The rider's position is kept only while a trip is running, and is erased when it ends.

## Run it on a computer

    # backend, .env with a LOCAL MongoDB
    WEB_ORDERS_ENABLED=true  CORS_ORIGIN=http://localhost:5173,http://localhost:3100
    npm run seed-delivery-dev    # made-up branch, area, fees and two test riders
    npm run dev                  # :5000
    npm run test:delivery        # its own test database

    # frontend
    npm run dev                  # :5173/till/ and :5173/rider/

    # website, .env.local with NEXT_PUBLIC_API_URL=http://localhost:5000/api/v1
    npm run dev                  # :3100

## Switching it on

1. Deploy with `WEB_ORDERS_ENABLED=false`. The till and the API behave as before.
2. Serve the website, the till and `/rider/` over HTTPS: phones refuse GPS otherwise.
3. Google Cloud: enable Maps JavaScript API and make browser keys restricted by HTTP referrer, one for the POS address
   (`GOOGLE_MAPS_BROWSER_KEY`) and one for the website (`NEXT_PUBLIC_GOOGLE_MAPS_KEY`). With no key the map has no streets.
4. Add the website's address to `CORS_ORIGIN`, set `WEB_ORDERS_ENABLED=true`, restart.
5. POS Admin > Delivery: enter the real branch point, area, phases, fees, hours and phone; link the menu; add riders.
   Tick "Take orders from the website" last.

## Rolling back

- Stop new orders: untick "Take orders from the website".
- Switch everything off: `WEB_ORDERS_ENABLED=false` and restart. Finish the deliveries under way first.
- Remove the code: revert the merge. No existing record is rewritten by a migration; only new collections and settings are
  added, and website sales stay in the books as ordinary orders.
