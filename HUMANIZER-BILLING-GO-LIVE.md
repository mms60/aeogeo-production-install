# Humanizer billing: go-live steps

Live checkout for `/ai-content-humanizer` is paused on purpose. A buyer must not
pay for a plan that nobody can grant.

The site uses one Stripe endpoint and one signing secret for every product:

- Endpoint: `https://aeogeosearch.com/.netlify/functions/stripe-webhook`
- Secret: `STRIPE_WEBHOOK_SECRET`

The humanizer needs no endpoint and no secret of its own. The shared endpoint
hands each verified event to `netlify/functions/lib/humanizer-webhook.js`, which
grants or revokes the plan in `humanizer_subscriptions`.

## State on 10 December 2026

| Check | Result |
|---|---|
| Humanizer events on the live endpoint | not added yet |
| `POST /humanizer-checkout` | `503 {"code":"webhook_not_configured"}` - checkout is paused |

The grant and revoke code is in the repository. Only the events are missing.

## Step 1. Add the humanizer events to the live endpoint

1. Open Stripe, and switch to **Live mode**.
2. Go to **Developers -> Webhooks**, and open the endpoint that ends with
   `/.netlify/functions/stripe-webhook`.
3. Add these three events. Keep the events that are already on the endpoint.
   - `checkout.session.completed`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
4. Save the endpoint.

The signing secret does not change when you add events, so nothing else to do in
Stripe.

## Step 2. Confirm the site holds the signing secret

1. Open Netlify, site `aeogeosearch-site`, **Site configuration -> Environment
   variables**.
2. Check that `STRIPE_WEBHOOK_SECRET` is set in every context (production, deploy
   previews, branch deploys). The other products already use it.

Do not add a second secret for the humanizer.

## Step 3. Confirm the live prices exist

The checkout and the grant code read four price IDs:

| Plan | Interval | Price ID |
|---|---|---|
| beginner | month | `price_1UjU6WBIJX5f6Wmhvx4gAoLv` |
| beginner | year | `price_1UjU7FBIJX5f6WmhdFBk7B8C` |
| professional | month | `price_1UjU8DBIJX5f6WmhJ3YLGgDy` |
| professional | year | `price_1UjU8fBIJX5f6Wmh6JB1Eu1G` |

1. In Stripe live mode, open **Products -> Prices**, and check that all four IDs
   exist. Test-mode IDs do not work in live mode.
2. A price that is missing from that list grants nothing: the grant logs
   `unknown_price`, and the event answers `200 {"received":true,"humanizer":true}`
   with no plan written. The code reads the price ID first, then falls back to the
   plan and interval that the checkout writes into the subscription metadata.

## Step 4. Apply the new setting

An environment variable reaches running functions only after a new deploy.

1. In Netlify, open **Deploys**, and choose **Trigger deploy -> Deploy site**.
2. Wait for the deploy to reach **Published**.

## Step 5. Confirm checkout is open

Run these after step 4. Use any address you own; no payment is taken.

1. The endpoint rejects an unsigned POST:

   ```
   curl -s -o - -w "\n%{http_code}\n" -X POST \
     -H "content-type: application/json" -d '{}' \
     https://aeogeosearch.com/.netlify/functions/stripe-webhook
   ```

   Expected: `400 {"error":"Invalid webhook signature"}`. A `503` here means the
   secret is missing.

2. Checkout opens a session:

   ```
   curl -s -o - -w "\n%{http_code}\n" -X POST \
     -H "content-type: application/json" \
     -d '{"email":"you@your-domain.com","plan":"beginner","interval":"month"}' \
     https://aeogeosearch.com/.netlify/functions/humanizer-checkout
   ```

   Expected: `200` with a `url` that starts with `https://checkout.stripe.com/`.
   Do not pay it. Close the tab.

3. Stripe can reach the endpoint. In Stripe, open the endpoint, choose **Send test
   event**, and send `checkout.session.completed`.
   Expected: `200 {"received":true}`. A test event carries no humanizer metadata,
   so it grants nothing.

4. The page itself. Open `https://aeogeosearch.com/ai-content-humanizer`, fill in
   your email, and click a paid plan. The Stripe payment page should open in place
   of the red "Checkout is paused" message.

## Step 6. First real purchase

After the first live sale:

1. In Stripe, open the endpoint's event log, and check that
   `checkout.session.completed` answered `200 {"received":true,"humanizer":true}`.
2. In Supabase, check the `humanizer_subscriptions` row for that email hash:
   status `active` and a `period_end` in the future.
3. Run one rewrite as that account, and check that the paid limit applies.
4. Cancel the subscription in Stripe, and check that the row changes to
   `canceled` when `customer.subscription.deleted` arrives.

## If checkout still returns 503

- `code: "webhook_not_configured"` means `STRIPE_WEBHOOK_SECRET` is missing, or
  `HUMANIZER_CHECKOUT_PAUSED` is `1`. Check the spelling, the context, and that a
  new deploy ran after you saved the value.
- `"Invalid webhook signature"` on a real event means the secret in Netlify does
  not match the live endpoint.
- `"Checkout is not available right now."` means `STRIPE_SECRET_KEY` is missing.

## Rollback

To stop humanizer payments, set `HUMANIZER_CHECKOUT_PAUSED` to `1` and deploy. The
checkout answers the paused 503 again, and buyers see why. The other products keep
taking payments. Existing paid rows keep their access until they expire.

Do not remove `STRIPE_WEBHOOK_SECRET` to pause the humanizer: every product on the
site uses it.
