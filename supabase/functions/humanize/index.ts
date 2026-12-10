// AEOGEO AI Content Humanizer — server-side rewrite endpoint (Supabase Edge Function).
// The Groq key lives in Supabase secrets (GROQ_API_KEY). The browser only ever receives { text }.
// Public endpoint (verify_jwt = false): no account is needed, but ONE free rewrite is allowed
// per week for each email address and each IP address. After that the reader must buy a plan.
// The weekly gate lives in the database (database/35-humanizer-weekly-free-gate.sql);
// this function only hashes the email and the IP and asks it. It fails closed.

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions'
const MAX_CHARS = 1500
const RATE_LIMIT = 20
const PAID_BURST_LIMIT = 120
const RATE_WINDOW_MS = 60_000
const UPSTREAM_TIMEOUT_MS = 24_000
const GATE_TIMEOUT_MS = 8_000
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@.]+(\.[^\s@.]+)+$/
const hits = new Map<string, { count: number; reset: number }>()

const SYSTEM_PROMPT = [
  'You are the AEOGEO Search Content Humanizer.',
  'Rewrite the submitted content to sound natural, clear, professional, and genuinely useful to human readers.',
  '',
  'Requirements:',
  '- Preserve the original meaning and factual accuracy.',
  '- Preserve important names, dates, statistics and claims.',
  '- Improve sentence flow and readability.',
  '- Remove repetitive or awkward wording.',
  '- Vary sentence structure naturally.',
  '- Avoid unnecessary filler and generic AI language.',
  '- Do not invent facts, statistics or sources.',
  '- Maintain the original language and intended audience.',
  '- Return only the rewritten content, with no preamble, labels or notes.'
].join('\n')

type GateResult = {
  allowed?: boolean
  reason?: string
  plan?: string
  billing_interval?: string
  week_start?: string
  resets_at?: string
  current_period_end?: string
}

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return false
  if (/^https:\/\/(www\.)?aeogeosearch\.com$/.test(origin)) return true
  // Netlify deploy previews / branch deploys
  if (/^https:\/\/[a-z0-9-]+(--[a-z0-9-]+)?\.netlify\.app$/.test(origin)) return true
  return false
}

function headersFor(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  }
  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin
    headers['Vary'] = 'Origin'
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS'
    headers['Access-Control-Allow-Headers'] = 'Content-Type'
  }
  return headers
}

const json = (status: number, body: unknown, origin: string | null) =>
  new Response(JSON.stringify(body), { status, headers: headersFor(origin) })

function rateLimited(key: string, limit = RATE_LIMIT): boolean {
  const now = Date.now()
  if (hits.size > 4096) for (const [k, v] of hits) if (v.reset < now) hits.delete(k)
  const rec = hits.get(key)
  if (!rec || rec.reset < now) { hits.set(key, { count: 1, reset: now + RATE_WINDOW_MS }); return false }
  rec.count += 1
  return rec.count > limit
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('')
}

function gateConfig(): { url: string; key: string } | null {
  const url = Deno.env.get('SUPABASE_URL') || ''
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''
  if (!url || !key) return null
  return { url: url.replace(/\/$/, ''), key }
}

// Ask the database for this week's free rewrite. Returns null when the check
// cannot run, and the caller then refuses the request.
async function claimFreeWeek(emailHash: string, ipHash: string): Promise<GateResult | null> {
  const cfg = gateConfig()
  if (!cfg) {
    console.error('Humanizer gate is not configured: missing Supabase server env')
    return null
  }
  try {
    const res = await fetch(cfg.url + '/rest/v1/rpc/humanizer_claim_free_week', {
      method: 'POST',
      headers: {
        'apikey': cfg.key,
        'Authorization': 'Bearer ' + cfg.key,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ p_email_hash: emailHash, p_ip_hash: ipHash }),
      signal: AbortSignal.timeout(GATE_TIMEOUT_MS)
    })
    if (!res.ok) {
      console.error('Humanizer gate RPC failed', res.status)
      return null
    }
    return await res.json() as GateResult
  } catch (error) {
    console.error('Humanizer gate RPC error', (error as Error)?.name || 'unknown')
    return null
  }
}

// A failed rewrite must not spend the reader's free week.
async function releaseFreeWeek(emailHash: string, weekStart: string) {
  const cfg = gateConfig()
  if (!cfg || !weekStart) return
  try {
    await fetch(
      cfg.url + '/rest/v1/humanizer_free_week_claims?email_hash=eq.' + encodeURIComponent(emailHash) +
        '&week_start=eq.' + encodeURIComponent(weekStart),
      {
        method: 'DELETE',
        headers: { apikey: cfg.key, 'Authorization': 'Bearer ' + cfg.key, 'Prefer': 'return=minimal' },
        signal: AbortSignal.timeout(GATE_TIMEOUT_MS)
      }
    )
  } catch {
    console.error('Humanizer gate release failed')
  }
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get('origin')

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: headersFor(origin) })
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' }, origin)
  if (origin && !isAllowedOrigin(origin)) return json(403, { error: 'Forbidden.' }, origin)

  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
  if (rateLimited(ip)) return json(429, { error: 'Too many rewrites from your connection. Please wait a minute and try again.' }, origin)

  let payload: { text?: unknown; email?: unknown }
  try { payload = await req.json() } catch { return json(400, { error: 'Expected a JSON body like { "text": "…", "email": "you@example.com" }.' }, origin) }

  const email = String(payload?.email ?? '').trim().toLowerCase()
  if (email.length > 254 || !EMAIL_RE.test(email)) {
    return json(400, { error: 'Enter your email address to use the free rewrite.' }, origin)
  }

  const inputText = String(payload?.text ?? '').trim()
  if (inputText.length < 1) return json(400, { error: 'Text must contain at least 1 character.' }, origin)
  if (inputText.length > MAX_CHARS) return json(400, { error: `Text must be ${MAX_CHARS.toLocaleString('en-US')} characters or fewer.` }, origin)

  const emailHash = await sha256Hex(email)
  const ipHash = await sha256Hex('humanizer-ip:' + ip)

  const claim = await claimFreeWeek(emailHash, ipHash)
  if (!claim) {
    return json(503, { error: 'The free session check is unavailable right now. Please try again shortly.' }, origin)
  }
  if (claim.reason === 'invalid_subject') {
    console.error('Humanizer gate rejected the subject hashes')
    return json(503, { error: 'The free session check is unavailable right now. Please try again shortly.' }, origin)
  }
  if (claim.reason === 'free_used') {
    return json(402, {
      error: 'You have used your free rewrite this week. Choose a plan to continue.',
      code: 'free_used',
      resets_at: claim.resets_at || null
    }, origin)
  }
  const paid = claim.reason === 'paid_plan'
  if (paid && rateLimited('paid:' + ip, PAID_BURST_LIMIT)) {
    return json(429, { error: 'Too many rewrites from your connection. Please wait a minute and try again.' }, origin)
  }

  const apiKey = Deno.env.get('GROQ_API_KEY')
  if (!apiKey) {
    if (claim.reason === 'free' && claim.week_start) await releaseFreeWeek(emailHash, claim.week_start)
    return json(503, { error: 'The rewrite service is not configured yet. Please try again later.' }, origin)
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS)
  try {
    const model = Deno.env.get('GROQ_MODEL') || 'qwen/qwen3.8-27b'
    const upstream = await fetch(GROQ_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: 'Rewrite the following text. Return only the rewritten text, with no preamble or commentary.\n\n"""\n' + inputText + '\n"""' }
        ],
        temperature: 0.55,
        max_tokens: 1200,
        top_p: 0.9,
        stream: false
      }),
      signal: controller.signal
    })
    if (!upstream.ok) {
      if (claim.reason === 'free' && claim.week_start) await releaseFreeWeek(emailHash, claim.week_start)
      let detail = 'The AI service returned an unexpected status.'
      try {
        const errBody = await upstream.json()
        if (errBody?.error?.message) detail = String(errBody.error.message).slice(0, 200)
      } catch { /* keep generic detail */ }
      return json(502, { error: `AI generation service temporarily unavailable. ${detail}` }, origin)
    }
    const data = await upstream.json()
    const text = data?.choices?.[0]?.message?.content
    const clean = String(text ?? '').trim()
    if (!clean) {
      if (claim.reason === 'free' && claim.week_start) await releaseFreeWeek(emailHash, claim.week_start)
      return json(502, { error: 'The AI service returned an empty response. Please try again.' }, origin)
    }
    // No email, no text and no IP in this line: only the outcome.
    console.log('humanizer rewrite ok', paid ? 'paid' : 'free', clean.length)
    return json(200, { text: clean, model }, origin)
  } catch (error) {
    if (claim.reason === 'free' && claim.week_start) await releaseFreeWeek(emailHash, claim.week_start)
    if ((error as Error)?.name === 'AbortError') return json(504, { error: 'The AI service took too long to respond. Please try again.' }, origin)
    return json(502, { error: 'AI generation service temporarily unavailable.' }, origin)
  } finally {
    clearTimeout(timeout)
  }
})
