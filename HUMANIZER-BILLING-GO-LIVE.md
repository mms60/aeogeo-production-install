# Humanizer billing: go-live steps

Live checkout for `/ai-content-humanizer` is paused on purpose. A buyer must not
pay for a plan that nobody can grant.

The site uses one Stripe endpoint and one signing secret for every product:

- Endpoint: `https://aeogeosearch.com/.netlify/functions/stripe-webhook`
- Secret: `STRIPE_WEBHOOK_SECRET`

The humanizer needs no endpoint and no secret of its own. The shared endpoint
hands each verified event to `netlify/functions/lib/humanizer-webhook.js`, which
grants or revokes the plan in `humanizer_subscriptions`.

The shared secret is already set on the site for the other products, so its
presence cannot prove that the humanizer events arrive. The checkout therefore
stays paused until the three events are on the live endpoint and the operator
sets `HUMANIZER_CHECKOUT_LIVE=1`. Do the steps in the order below.

## State on 10 December 2026

| Check | Result |
|---|---|
| Humanizer events on the live endpoint | **done** on 10 December 2026 |
| `HUMANIZER_CHECKOUT_LIVE` | **set to `1`** on 10 December 2026, production only, functions scope |
| `POST /humanizer-checkout` | `200` with a `checkout.stripe.com` URL |

The live endpoint `we_1UVwibBIJX5f6WmhDcFQseNs` (named "netify") already
carries `checkout.session.completed`, `customer.subscription.updated` and
`customer.subscription.deleted`, beside the events that the other products use.
The grant and revoke code is in the repository too.

The switch is on, and the live checkout opens. A test on 10 December 2026
opened a live Stripe session from the humanizer page, and the page showed no
paused message. No payment was made.

Steps 1 and 2 below are kept so the order stays on the page, and they need no
work now. Step 3 records what was done. The first real payment is still the
open check: after it, look for the receipt email and the plan on the account.

## Buyer emails

A buyer gets two emails, both in the plan page's words:

- A receipt when the plan starts: the plan name, what it includes (1,000 or
  1,500 words per rewrite, 20,000 or 60,000 words a month), the amount paid and
  the billing interval.
- A notice when they cancel: the plan name and the date access ends.

The copy lives in `supabase/functions/send-email/core.js`. The deployable copy is
`supabase/functions/send-email/bundle.ts`, built with `node
scripts/build-email-function.mjs`.

The email endpoint refuses a kind it has no copy for. Until the send-email
function carries `humanizer_receipt` and `humanizer_canceled`, the bridge keeps
its skip and the buyer gets nothing: the log shows `Customer email skipped ...
email_http_400`. Deploy the function before you expect the receipt.

A cancel is a subscription event. It names the Stripe customer, not the address,
so `stripe-webhook.js` asks Stripe for the address before it sends. If that
lookup fails, the notice is skipped, not sent to the wrong person.

## Step 1. Deploy the code first

The new code stays paused while `HUMANIZER_CHECKOUT_LIVE` is not set, so this
deploy cannot open a payment.

1. Merge to `main`, and wait for Netlify to reach **Published**.
2. Check that the checkout is still paused:

   ```
   curl -s -o - -w "\n%{http_code}\n" -X POST \
     -H "content-type: application/json" \
     -d '{"email":"you@your-domain.com","plan":"beginner","interval":"month"}' \
     https://aeogeosearch.com/.netlify/functions/humanizer-checkout
   ```

   PowerShell on Windows: write the command on one line, and write `curl.exe`,
   not `curl`. In PowerShell, `curl` means `Invoke-WebRequest`, and a backslash
   does not join lines.

   ```
   curl.exe -s -o - -w "%{http_code}" -X POST -H "content-type: application/json" -d '{"email":"you@your-domain.com","plan":"beginner","interval":"month"}' https://aeogeosearch.com/.netlify/functions/humanizer-checkout
   ```

   Or use pure PowerShell:

   ```powershell
   $body = '{"email":"you@your-domain.com","plan":"beginner","interval":"month"}'
   try { Invoke-RestMethod -Method Post -ContentType 'application/json' -Body $body -Uri 'https://aeogeosearch.com/.netlify/functions/humanizer-checkout' | ConvertTo-Json }
   catch { $_.Exception.Response.StatusCode.value__; $_.ErrorDetails.Message }
   ```

   Expected: `503 {"code":"webhook_not_configured"}`. A `200` here is a fault:
   stop, and check that `HUMANIZER_CHECKOUT_LIVE` is unset.

## Step 2. Add the humanizer events to the live endpoint (done)

1. Open Stripe, and switch to **Live mode**.
2. Go to **Developers -> Webhooks**, and open the endpoint that ends with
   `/.netlify/functions/stripe-webhook`.
3. Add these three events. Keep the events that are already on the endpoint.
   - `checkout.session.completed`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
4. Save the endpoint.

The signing secret does not change when you add events.

## Step 3. Confirm the events are on the endpoint

Do not skip this step. The switch in step 4 opens the checkout for real money.

1. In Stripe, open the endpoint again, and check that all three events above are
   listed under **Events**.
2. Choose **Send test event**, and send `checkout.session.completed`.
   Expected: `200 {"received":true}`. A test event carries no humanizer metadata,
   so it grants nothing. A `400` means the secret in Netlify does not match this
   endpoint.

## Step 4. Set the switch and deploy again

1. Open Netlify, site `aeogeosearch-site`, **Site configuration -> Environment
   variables**.
2. Check that `STRIPE_WEBHOOK_SECRET` is set in every context (production, deploy
   previews, branch deploys). The other products already use it. Do not add a
   second secret.
3. Add `HUMANIZER_CHECKOUT_LIVE` with the value `1`, in production. Leave it unset
   in deploy previews.
4. Open **Deploys**, choose **Trigger deploy -> Deploy site**, and wait for
   **Published**.

## Step 5. Confirm checkout is open

1. Checkout opens a session:

   ```
   curl -s -o - -w "\n%{http_code}\n" -X POST \
     -H "content-type: application/json" \
     -d '{"email":"you@your-domain.com","plan":"beginner","interval":"month"}' \
     https://aeogeosearch.com/.netlify/functions/humanizer-checkout
   ```

   PowerShell on Windows: write the command on one line, and write `curl.exe`,
   not `curl`. In PowerShell, `curl` means `Invoke-WebRequest`, and a backslash
   does not join lines.

   ```
   curl.exe -s -o - -w "%{http_code}" -X POST -H "content-type: application/json" -d '{"email":"you@your-domain.com","plan":"beginner","interval":"month"}' https://aeogeosearch.com/.netlify/functions/humanizer-checkout
   ```

   Or use pure PowerShell:

   ```powershell
   $body = '{"email":"you@your-domain.com","plan":"beginner","interval":"month"}'
   try { Invoke-RestMethod -Method Post -ContentType 'application/json' -Body $body -Uri 'https://aeogeosearch.com/.netlify/functions/humanizer-checkout' | ConvertTo-Json }
   catch { $_.Exception.Response.StatusCode.value__; $_.ErrorDetails.Message }
   ```

   Expected: `200` with a `url` that starts with `https://checkout.stripe.com/`.
   Do not pay it. Close the tab.

2. The page itself. Open `https://aeogeosearch.com/ai-content-humanizer`, fill in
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

The live prices are in `netlify/functions/humanizer-checkout.js` and
`netlify/functions/lib/humanizer-webhook.js`:

| Plan | Interval | Price ID |
|---|---|---|
| beginner | month | `price_1UjU6WBIJX5f6Wmhvx4gAoLv` |
| beginner | year | `price_1UjU7FBIJX5f6WmhdFBk7B8C` |
| professional | month | `price_1UjU8DBIJX5f6WmhJ3YLGgDy` |
| professional | year | `price_1UjU8fBIJX5f6Wmh6JB1Eu1G` |

A price that is missing grants nothing: the grant logs `unknown_price`, and the
event answers `200 {"received":true,"humanizer":true}` with no plan written. The
code reads the price ID first, then falls back to the plan and interval that the
checkout writes into the subscription metadata.

## If checkout still returns 503

- `code: "webhook_not_configured"` means `STRIPE_WEBHOOK_SECRET` is missing, or
  `HUMANIZER_CHECKOUT_LIVE` is not `1`. Check the spelling, the context, and that
  a new deploy ran after you saved the value.
- `"Invalid webhook signature"` on a real event means the secret in Netlify does
  not match the live endpoint.
- `"Checkout is not available right now."` means `STRIPE_SECRET_KEY` is missing.

## Rollback

To stop humanizer payments, remove `HUMANIZER_CHECKOUT_LIVE` (or set it to `0`)
and deploy. The checkout answers the paused 503 again, and buyers see why. The
other products keep taking payments. Existing paid rows keep their access until
they expire.

Do not remove `STRIPE_WEBHOOK_SECRET` to pause the humanizer: every product on the
site uses it.
