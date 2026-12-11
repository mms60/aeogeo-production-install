// AEO GEO Search email endpoint (Supabase Edge Function).
//
// One function, several kinds of message:
//   contact               public contact form  -> EMAIL_TO, reply-to the visitor
//   welcome               signed-in customer   -> the customer
//   payment_succeeded     server only          -> the customer
//   payment_failed        server only          -> the customer
//   subscription_started  server only          -> the customer
//   subscription_canceled server only          -> the customer
//   notification          server only          -> the customer
//   humanizer_receipt     server only          -> the customer
//   humanizer_canceled    server only          -> the customer
//
// Secrets live in Supabase secrets and never reach the browser:
//   RESEND_API_KEY, EMAIL_FROM, EMAIL_TO, EMAIL_IP_SALT (optional)
// SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided by
// the platform. All of the behaviour lives in core.js, which also runs under
// Node in tests/email-system.test.cjs.

import { createHandler } from './core.js'

const handler = createHandler({
  env: {
    SUPABASE_URL: Deno.env.get('SUPABASE_URL') ?? '',
    SUPABASE_ANON_KEY: Deno.env.get('SUPABASE_ANON_KEY') ?? '',
    SUPABASE_SERVICE_ROLE_KEY: Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    RESEND_API_KEY: Deno.env.get('RESEND_API_KEY') ?? '',
    EMAIL_FROM: Deno.env.get('EMAIL_FROM') ?? '',
    EMAIL_TO: Deno.env.get('EMAIL_TO') ?? '',
    EMAIL_IP_SALT: Deno.env.get('EMAIL_IP_SALT') ?? ''
  }
})

Deno.serve(handler)
