# Humanizer billing: go-live steps

Live checkout for `/ai-content-humanizer` is paused on purpose. A buyer must not
pay for a plan that nobody can grant. Checkout opens only after Stripe can reach
the live webhook and the site holds that webhook's signing secret.

## State on 10 December 2026

| Check | Result |
|---|---|
| `GET /.netlify/functions/humanizer-webhook` | `405 {"error":"POST required"}` - the function is deployed |
| `POST` with no signature | `503 {"error":"Webhook is not configured."}` - no secret is set |
| `POST /humanizer-checkout` | `503 {"code":"webhook_not_configured"}` - checkout is paused |

The grant and revoke code is already in production and was proven on the
test-mode path. Only the live endpoint and its secret are missing.

## Who does what

Steps 1 to 3 need the Stripe live account and the Netlify settings. I do not have
either. Steps 4 and 5 are checks that I can run once you finish steps 1 to 3.

## Step 1. Create the live webhook in Stripe

1. Open Stripe, and switch to **Live mode**.
2. Go to **Developers -> Webhooks -> Add endpoint**.
3. Endpoint URL:
   `https://aeogeosearch.com/.netlify/functions/humanizer-webhook`
4. Select exactly these three events:
   - `checkout.session.completed`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
5. Save the endpoint.

Do not add the other products' events to this endpoint. This endpoint has its own
secret, and it must not share the secret of the endpoint that serves the other
products.

## Step 2. Save the signing secret in Netlify

1. In the new endpoint, open **Signing secret** and reveal it. It starts with
   `whsec_`.
2. Open Netlify, site `aeogeosearch-site`, **Site configuration -> Environment
   variables**.
3. Add this variable, in every context (production, deploy previews, branch
   deploys):
   - Key: `STRIPE_HUMANIZER_WEBHOOK_SECRET`
   - Value: the `whsec_...` value from step 1
4. Save it.

Keep the value out of the repository, out of chat and out of any file. Netlify is
the only place it belongs.

## Step 3. Confirm the live prices exist

The webhook and the checkout read four price IDs from
`netlify/functions/humanizer-webhook.js`:

| Plan | Interval | Price ID |
|---|---|---|
| beginner | month | `price_1UjU6WBIJX5f6Wmhvx4gAoLv` |
| beginner | year | `price_1UjU7FBIJX5f6WmhdFBk7B8C` |
| professional | month | `price_1UjU8DBIJX5f6WmhJ3YLGgDy` |
| professional | year | `price_1UjU8fBIJX5f6Wmh6JB1Eu1G` |

1. In Stripe live mode, open **Products -> Prices** and check that all four IDs
   exist. Test-mode IDs do not work in live mode.
2. A price that is missing from that list grants nothing: the webhook would log
   `unknown_price` and return `200 {"received":true,"ignored":"unknown_price"}`.
   The webhook reads the price ID first, then falls back to the plan and interval
   that the checkout writes into the subscription metadata.

## Step 4. Apply the new setting

An environment variable reaches running functions only after a new deploy.

1. In Netlify, open **Deploys**, and choose **Trigger deploy -> Deploy site**.
2. Wait for the deploy to reach **Published**.

## Step 5. Confirm checkout is open

Run these after step 4. Use any address you own; no payment is taken.

1. The secret is present. An unsigned POST must now fail on the signature, not on
   the missing secret:

   ```
   curl -s -o - -w "\n%{http_code}\n" -X POST \
     -H "content-type: application/json" -d '{}' \
     https://aeogeosearch.com/.netlify/functions/humanizer-webhook
   ```

   Expected: `400 {"error":"Invalid webhook signature"}`.

2. Checkout opens a session:

   ```
   curl -s -o - -w "\n%{http_code}\n" -X POST \
     -H "content-type: application/json" \
     -d '{"email":"you@your-domain.com","plan":"beginner","interval":"month"}' \
     https://aeogeosearch.com/.netlify/functions/humanizer-checkout
   ```

   Expected: `200` with a `url` that starts with `https://checkout.stripe.com/`.
   Do not pay it. Close the tab.

3. Stripe can reach the endpoint. In Stripe, open the endpoint, choose **Send
   test event**, and send `checkout.session.completed`.
   Expected: a `200` response in the endpoint's event log.

4. The page itself. Open `https://aeogeosearch.com/ai-content-humanizer`, click
   the paid plan button, and check that the Stripe payment page opens in place of
   the "Checkout is paused" message.

## Step 6. First real purchase

After the first live sale:

1. In Stripe, open the endpoint's event log, and check that
   `checkout.session.completed` returned `200 {"received":true,"granted":...,"interval":...}`.
2. In Supabase, check the `humanizer_subscriptions` row for that email hash:
   status `active` and a `period_end` in the future.
3. Run one rewrite as that account, and check that the paid limit applies.
4. Cancel the subscription in Stripe, and check the row changes to `canceled`
   when `customer.subscription.deleted` arrives.

## If checkout still returns 503

- `code: "webhook_not_configured"` means the function cannot read
  `STRIPE_HUMANIZER_WEBHOOK_SECRET`. Check the spelling, the context, and that a
  new deploy ran after you saved it.
- `"Webhook is not configured."` from the webhook means the same variable is
  missing; it can also fall back to `STRIPE_WEBHOOK_SECRET_TEST`, which is a test
  secret and must not be used in live mode.
- `"Checkout is not available right now."` means `STRIPE_SECRET_KEY` is missing.

## Rollback

Remove `STRIPE_HUMANIZER_WEBHOOK_SECRET` from Netlify and deploy again. Checkout
returns to the paused 503 within one deploy. Existing paid rows keep their access
until they expire; cancel and grant events stop arriving while the secret is off.
