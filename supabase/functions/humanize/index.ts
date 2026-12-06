// AEOGEO AI Content Humanizer — server-side rewrite endpoint (Supabase Edge Function).
// The Groq key lives in Supabase secrets (GROQ_API_KEY). The browser only ever receives { text }.
// Public endpoint (verify_jwt = false): this is a free public tool, no login required.

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions'
const MAX_CHARS = 1500
const RATE_LIMIT = 20
const RATE_WINDOW_MS = 60_000
const UPSTREAM_TIMEOUT_MS = 24_000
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

function rateLimited(ip: string): boolean {
  const now = Date.now()
  if (hits.size > 4096) for (const [k, v] of hits) if (v.reset < now) hits.delete(k)
  const rec = hits.get(ip)
  if (!rec || rec.reset < now) { hits.set(ip, { count: 1, reset: now + RATE_WINDOW_MS }); return false }
  rec.count += 1
  return rec.count > RATE_LIMIT
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get('origin')

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: headersFor(origin) })
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' }, origin)
  if (origin && !isAllowedOrigin(origin)) return json(403, { error: 'Forbidden.' }, origin)

  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
  if (rateLimited(ip)) return json(429, { error: 'Too many rewrites from your connection. Please wait a minute and try again.' }, origin)

  let payload: { text?: unknown }
  try { payload = await req.json() } catch { return json(400, { error: 'Expected a JSON body like { "text": "…" }.' }, origin) }

  const inputText = String(payload?.text ?? '').trim()
  if (inputText.length < 1) return json(400, { error: 'Text must contain at least 1 character.' }, origin)
  if (inputText.length > MAX_CHARS) return json(400, { error: `Text must be ${MAX_CHARS.toLocaleString('en-US')} characters or fewer.` }, origin)

  const apiKey = Deno.env.get('GROQ_API_KEY')
  if (!apiKey) return json(503, { error: 'The rewrite service is not configured yet. Please try again later.' }, origin)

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
    if (!clean) return json(502, { error: 'The AI service returned an empty response. Please try again.' }, origin)
    return json(200, { text: clean, model }, origin)
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') return json(504, { error: 'The AI service took too long to respond. Please try again.' }, origin)
    return json(502, { error: 'AI generation service temporarily unavailable.' }, origin)
  } finally {
    clearTimeout(timeout)
  }
})
