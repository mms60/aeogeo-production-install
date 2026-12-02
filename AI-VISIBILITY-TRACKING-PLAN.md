# AI visibility tracking — implementation plan

**Status:** proposed, not built. Nothing in this document has been implemented, applied or
deployed.
**Target:** the existing Netlify + Supabase + Stripe stack in this repository, added to the
website workspace the same way monitoring and Search Console were.
**Companion documents:** `BUILD-STATUS.md` (§4 item 1 records this as the one major unbuilt
item), `TEST-DEPLOY-CHECKLIST.md`, `WORKSPACE-SMOKE-RUNBOOK.md`.

## 1. Goal and scope

Give a customer a fixed, repeatable way to see whether their brand appears in AI-generated
answers for the questions their buyers ask, and whether their website is cited.

Per the build document, each observation records:

- the customer-defined query, the platform, the model, and the date/time observed;
- whether the brand appeared in the answer;
- whether the brand's website was cited, and which URLs were cited;
- which competitors appeared or were recommended;
- how those results changed over time.

### Non-goals (deliberate)

- **No ranking claims.** A provider answer is one observation at one time. The UI and monthly
  report say "mentioned" / "cited", never "#1", "ranking", "position 3", "visibility score out of
  100", or "guaranteed citation".
- **No UI scraping.** Only official provider APIs with documented web-search/grounding tools.
  Scraping ChatGPT, Perplexity or Gemini web interfaces violates their terms and breaks silently.
- **No automatic website edits.** Results inform the customer; the existing tools do the work.
- **No unlimited monitoring.** Every run is charged against a fixed monthly query allowance, and
  the allowance is enforced server-side.
- **No fabricated data.** A provider error is stored as an error observation, never as "not
  mentioned". An unavailable provider removes its column, it does not get a zero.

## 2. Decisions to confirm before coding

| Decision | Recommendation | Why |
|---|---|---|
| Providers at launch | OpenAI (Responses API, web search) and Perplexity (`sonar`); Gemini grounding in stage 5 | Two adapters prove the model; Perplexity is citation-native and cheap; OpenAI and Gemini cover the answers buyers actually see |
| Query cadence | Starter monthly, Professional weekly, Agency weekly (plus on-demand within allowance) | Matches the document's "weekly or monthly depending on subscription" and the existing monitoring cadence model |
| Allowance unit | One **query-platform observation** | A run of 10 queries on 3 platforms costs 30 observations; this is what providers bill |
| Brand match | Name + aliases + website host | Customers' brands are often written differently than the domain |
| Citation match | Exact registrable host or subdomain of the website URL | Prevents a citation of a competitor with a similar name counting as the customer |
| Competitor set | Customer-defined, max 10 (Starter 5) | Auto-detection produces noisy "competitors" from generic directories |
| Answer storage | 4,000-character excerpt + citations, not the full payload | Storage cost, and answers contain third-party text |
| Retention | 24 months on paid plans, 90 days on Starter | Consistent with the published history-retention promise |

## 3. Data model — `database/32-ai-visibility.sql`

Additive only. Next free migration number is 32 (31 is the unapplied Competitor Intelligence
migration). Run after 19 (`websites`), 16 (usage counters), 18/21 (plan catalog). It does not
require 28, 29 or 30, but a deployment should be at 28+ before this ships.

```sql
-- Customer-defined questions, per website.
create table if not exists public.ai_queries (
  id uuid primary key default gen_random_uuid(),
  website_id uuid not null references public.websites(id) on delete cascade,
  query_text text not null check (char_length(query_text) between 5 and 300),
  market text,                                  -- 'Dallas, TX' / null = national
  intent text check (intent in ('commercial','comparison','local','informational')),
  active boolean not null default true,
  query_hash text not null,                     -- sha256(lower(trim(query_text)) || market)
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (website_id, query_hash)
);

-- Customer-defined competitors, matched against answer text and citations.
create table if not exists public.ai_competitors (
  id uuid primary key default gen_random_uuid(),
  website_id uuid not null references public.websites(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 120),
  domain text,                                  -- optional, registrable host
  aliases text[] not null default '{}',
  created_at timestamptz not null default now()
);

-- One scheduled or on-demand pass over a website's active queries.
create table if not exists public.ai_runs (
  id uuid primary key default gen_random_uuid(),
  website_id uuid not null references public.websites(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'queued'
    check (status in ('queued','running','done','partial','failed')),
  trigger text not null default 'schedule' check (trigger in ('schedule','customer')),
  providers text[] not null,
  queries_planned int not null,
  observations_planned int not null,             -- queries_planned * providers
  observations_used int not null default 0,
  job_lock_key text unique,                      -- website:period, prevents duplicate runs
  error_message text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.ai_observations (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.ai_runs(id) on delete cascade,
  website_id uuid not null references public.websites(id) on delete cascade,
  query_id uuid references public.ai_queries(id) on delete set null,
  query_text text not null,                      -- snapshot, survives query edits
  market text,
  prompt_sent text not null,                     -- exactly what the provider received
  provider text not null check (provider in ('openai','perplexity','gemini','anthropic')),
  model text not null,
  observed_at timestamptz not null,
  status text not null default 'ok' check (status in ('ok','error')),
  brand_mentioned boolean not null default false,
  brand_cited boolean not null default false,
  brand_ordinal int,                             -- first mention index in the answer
  competitor_mentions text[] not null default '{}',
  citations jsonb not null default '[]'::jsonb,  -- [{url, host, title, brand, competitor}]
  answer_excerpt text,
  provider_request_id text,
  latency_ms int,
  error_code text,
  cost_estimate numeric(8,5),                    -- recorded, not billed
  created_at timestamptz not null default now(),
  unique (run_id, query_id, provider, model)
);

-- Monthly rollup so history survives observation retention.
create table if not exists public.ai_visibility_monthly (
  id uuid primary key default gen_random_uuid(),
  website_id uuid not null references public.websites(id) on delete cascade,
  period date not null,                          -- first day of month
  providers jsonb not null default '{}'::jsonb,  -- per provider: runs, observations, mentions, citations
  competitors jsonb not null default '{}'::jsonb,
  movement jsonb not null default '{}'::jsonb,   -- vs previous month
  generated_at timestamptz not null default now(),
  unique (website_id, period)
);

create index if not exists ai_queries_website on public.ai_queries(website_id, active);
create index if not exists ai_competitors_website on public.ai_competitors(website_id);
create index if not exists ai_runs_website_created on public.ai_runs(website_id, created_at desc);
create index if not exists ai_observations_website_date on public.ai_observations(website_id, provider, observed_at desc);
create index if not exists ai_observations_run on public.ai_observations(run_id);

-- Usage: extend the existing counter row rather than create a parallel quota system.
alter table public.geo_usage_periods
  add column if not exists ai_observations_used int not null default 0,
  add column if not exists ai_observations_reserved int not null default 0;

-- Entitlement source of truth.
alter table public.geo_plan_catalog
  add column if not exists ai_observations_month int not null default 0,
  add column if not exists ai_query_defs int not null default 0,
  add column if not exists ai_platforms int not null default 0,
  add column if not exists ai_runs_month int not null default 0;
```

RLS and grants: every new table gets `enable row level security`, `revoke all from public, anon,
authenticated` and `grant all to service_role` — the same shape as migrations 19, 22, 28 and 30.
The browser never reads these tables; `ai-visibility` authenticates and scopes by owner.

## 4. Allowances and enforcement

### 4.1 Plan matrix (proposed)

| Plan | Defined queries | Platforms | Runs/month | Observations/month | Approx. provider cost at $0.02–0.08/observation |
|---|---:|---:|---:|---:|---:|
| Free | 0 | 0 | 0 | 0 | — |
| Starter | 5 | 2 | 1 (monthly) | 10 used, 12 allowed (headroom for one re-run) | $0.20–0.96 |
| Professional | 15 | 3 | 4 (weekly) | 180 used, 200 allowed | $3.60–16.00 |
| Agency | 35 | 3 | 8 | 840 used, 900 allowed | $17–72 |

The observation allowance, not the number of queries, is the hard limit: a run plans
`min(active queries, query_defs) × platforms`, refuses if that exceeds the remaining allowance,
and the scheduler also caps runs by `runs_month`. The used figures are the normal monthly
consumption; the allowed column is the hard cap. **The cost range must be replaced with measured
numbers from the stage 0 spike before these allowances are published**; the margin on Starter is
thin if OpenAI's search tool is billed per call.

### 4.2 Reservation and refund (atomic, server-side)

Mirror the audit/scan counter design in migrations 16 and 28 rather than adding a second quota
mechanism:

```sql
-- Draft signature; the body reuses the same period computation as geo_reserve_job.
create or replace function public.ai_reserve_run(
  p_user uuid, p_website uuid, p_run uuid, p_observations int
) returns jsonb ...
-- 1. resolve the paid period and plan (reuse the subscription/paid_through logic)
-- 2. refuse when the subscription is not active for this billing mode
-- 3. atomically claim:
update public.geo_usage_periods
   set ai_observations_reserved = ai_observations_reserved + p_observations
 where user_id = p_user and period_start = ps
   and ai_observations_used + ai_observations_reserved + p_observations
       <= (select ai_observations_month from public.geo_plan_catalog where id = plan)
returning 1;
-- no row => {"allowed":false,"reason":"ai_allowance_reached"}
-- 4. insert the ai_runs row with job_lock_key = website:period
create or replace function public.ai_finish_run(p_run uuid, p_error text default null) ...
-- reserved -> used for successful observations; the remainder is released.
-- provider errors and timeouts are refunded, so an outage never eats a customer's allowance.
```

Rules:

- `used` counts a provider response that returned HTTP 200, including an answer with no brand
  mention. Nothing else counts.
- A run that fails to dispatch marks `failed` and releases the full reservation.
- A partial run writes the successful observations, releases the failed slots, and reports
  "2 of 3 platforms responded".
- `job_lock_key` is `website_id:YYYY-MM` for monthly cadence and `website_id:YYYY-Www` for
  weekly, so a duplicate scheduler invocation is a no-op — the same mechanism as
  `scans.job_lock_key`. A customer-triggered run uses `website_id:period:c<request-id>`, and the
  API refuses a second run while one is `queued` or `running` for that website.
- On-demand "Run now" reserves only the remaining allowance and is refused with a clear message
  when the period is exhausted; it never borrows from the next month.

## 5. Provider adapters — `netlify/functions/lib/ai-providers.js`

One interface, one module per provider, all server-side. The model is chosen by the server from
an allowlist, never by the browser.

```js
// query({prompt, market, model, signal}) -> {
//   answer, citations: [{url, title}], requestId, usage, model
// }
```

| Provider | API | Web search / grounding | Citations come from | Env |
|---|---|---|---|---|
| OpenAI | Responses API | `tools:[{type:'web_search'}]` | `output[].content[].annotations[]` where `type='url_citation'` | `OPENAI_API_KEY`, `AI_OPENAI_MODELS` |
| Perplexity | Chat Completions | `sonar` models search by default | `citations` (URLs) + optional `search_results` titles | `PERPLEXITY_API_KEY`, `AI_PERPLEXITY_MODELS` |
| Gemini (stage 5) | `generateContent` | `tools:[{google_search:{}}]` | `groundingMetadata.groundingChunks[].web.uri` | `GEMINI_API_KEY`, `AI_GEMINI_MODELS` |

Adapter requirements:

- 45 s timeout per call, `max_output_tokens` 800, no retries on 4xx, at most 2 retries with
  backoff on 429/5xx.
- Normalize every citation URL with `new URL().hostname.toLowerCase()`; drop non-http(s).
- Store the provider request id and an estimated cost from a table in the module; update the
  table when a provider changes pricing.
- `prompt_sent` is the customer's query plus a fixed neutrality suffix:
  `"Answer as you would for a customer. Recommend businesses only if the evidence supports it."`
  plus `market` when set. The customer never controls the system prompt or the model.
- Missing key or empty model allowlist ⇒ provider `unavailable`; the run plans only configured
  providers and never substitutes a fake result.

## 6. Detection — `netlify/functions/lib/ai-visibility.js`

Pure functions, unit-testable without network:

- `normalizeHost(url)` — registrable host, lower-case, strips `www.`.
- `brandPatterns(website, aliases)` — escaped name and aliases, word boundaries, case- and
  diacritic-insensitive.
- `detectBrand({answer, citations, website})` → `{mentioned, cited, ordinal}`. Mention is a text
  match; cited is a citation whose host equals the website host or ends with `.` + host.
  `ordinal` is the character index of the first mention, displayed only as context.
- `detectCompetitors({answer, citations, competitors})` → matched names/domains.
- `excerpt(answer, 4000)` — trim at a sentence boundary.
- `planRun({queries, platforms, remaining, queryDefs})` → what will actually be observed, or a
  refusal reason.

Known limits to encode in tests and copy: an answer may mention a brand without linking it, may
cite the site without naming the brand, or may name a competitor while citing a directory. All
four combinations are legitimate and must render distinctly.

## 7. Execution flow

1. `schedule-ai-visibility` (hourly cron) lists websites whose plan has
   `ai_observations_month > 0` and whose last run is older than the cadence interval. It creates
   at most `MAX_RUNS_PER_RUN` queued rows with `job_lock_key`, reserving observations through
   `ai_reserve_run`, then dispatches `run-ai-visibility-background` with the same signed-dispatch
   pattern as verification runs.
2. `run-ai-visibility-background` (900 s) claims one run (`queued → running`), loads active
   queries and competitors, then for each query × provider (concurrency 2) calls the adapter,
   detects, and inserts one observation. It marks `done`/`partial`/`failed` and calls
   `ai_finish_run`.
3. A protected "Run now" action in `ai-visibility` performs steps 1–2 for one website if the
   remaining allowance covers a full run.
4. `ai-visibility-monthly` (or the existing `monthly-summaries` job) rolls the previous month
   into `ai_visibility_monthly` and adds an "AI visibility" section to the monthly summary.

Provider cost guard, independent of the customer allowance:

- `AI_VISIBILITY_DAILY_OBSERVATIONS` global ceiling; the scheduler stops and posts an owner
  notice through `lib/owner-notice.js` when it is reached.
- Per-run hard cap `queries × platforms ≤ 40`; per-account ceiling from the plan.
- All calls are serialized per run with concurrency 2, so one run cannot exhaust the function.

## 8. Functions, routes and files

| File | Purpose |
|---|---|
| `database/32-ai-visibility.sql` | Tables, counters, RLS, `ai_reserve_run` / `ai_finish_run` |
| `netlify/functions/lib/ai-providers.js` | Adapters, model allowlists, citation normalization, cost table |
| `netlify/functions/lib/ai-visibility.js` | Detection, run planning, excerpting, cadence and lock keys |
| `netlify/functions/ai-visibility.js` | Customer API: `queries` (GET/POST/PATCH archive), `competitors`, `status`, `usage`, `observations`, `run-now` |
| `netlify/functions/run-ai-visibility-background.js` | Claimed run execution and observation writes |
| `netlify/functions/schedule-ai-visibility.js` | Hourly scheduler, gated by flags and allowance |
| `netlify/functions/lib/plans.js` | Add `aiObservationsMonth`, `aiQueryDefs`, `aiPlatforms`, `aiRunsMonth` to the mirrored matrix |
| `netlify/functions/monthly-summaries.js`, `lib/monthly-summary.js` | Include the AI section and rollup |
| `netlify.toml` | Schedules and timeouts for the two new functions |
| `site/assets/workspace.js`, `workspace.css` | `/app/websites/:id/visibility` route and UI |
| `site/_redirects` | No change: `/app/websites/*` already serves the workspace shell |
| `tests/ai-visibility-*.test.cjs`, `tests/fixtures/ai-visibility/*` | Database, detection, API, scheduler, runner tests with recorded fixtures |

`ai-visibility` follows the `search-performance.js` shape: `createVisibilityHandler({db, user,
env, fetchImpl, now})` for testability, actions dispatched by `?action=`, owner scoping through
`websites.owner_id`, 404 for another account's website, 401 signed out, 503 with
`ai_visibility_disabled` when the flag is off.

Environment variables:

| Variable | Meaning |
|---|---|
| `AI_VISIBILITY_ENABLED` | Master flag; false ⇒ endpoints return 503, scheduler no-ops |
| `AI_VISIBILITY_PROVIDERS` | Server allowlist, e.g. `openai,perplexity` |
| `OPENAI_API_KEY`, `AI_OPENAI_MODELS` | Provider key and allowed model ids |
| `PERPLEXITY_API_KEY`, `AI_PERPLEXITY_MODELS` | Provider key and allowed model ids |
| `AI_VISIBILITY_DAILY_OBSERVATIONS` | Global cost ceiling |
| `AI_VISIBILITY_MAX_ANSWER_CHARS` | Excerpt cap (default 4000) |

Keys live in Netlify site environment variables as secrets. They never enter `site/`, a client
bundle, logs or this repository.

## 9. Frontend

New route `/app/websites/:id/visibility` in the existing client router (`site/assets/workspace.js`),
styled with existing workspace tokens and states.

- **Usage header:** "12 of 15 observations used this month · next run 8 Dec" with a progress bar;
  exhausted state explains the reset date and offers the plan upgrade, not a dead button.
- **Queries:** list with add/edit/pause/delete, market field, char cap 300, duplicate detection,
  and a plain-language warning that questions should be what a buyer would ask, not "is my brand
  best?".
- **Competitors:** name, domain, aliases, cap by plan.
- **Results:** a query × platform grid for the latest run. Each cell is one of
  `Mentioned + cited`, `Mentioned, not cited`, `Not mentioned`, `Provider error`, each with the
  observation date and a link to the citations. Selecting a cell opens the answer excerpt with
  cited URLs, labelled with platform and model.
- **History:** one row per month, per-platform mention rate and citation count, plus a
  "what changed since last month" line.
- **Copy:** "Observed {date} via {platform} ({model}). AI answers vary by location, time and
  account; a single observation is not a ranking, and we do not control what these platforms
  say." Shown in the section, in the monthly email and in exports.
- **Feature gate:** when `AI_VISIBILITY_ENABLED` is off or the plan allowance is 0, show a
  clearly labelled "not included in this plan / not enabled yet" card; no sample data presented
  as real.

## 10. Monthly report integration

Extend the stored monthly summary (not a second email) with:

1. observed questions and platforms this month, and how many observations completed;
2. brand mention rate and citation count per platform, with counts, not a score;
3. competitors observed, ordered by frequency;
4. movement against the previous month, described as "observed more/less often", never "improved
   ranking";
5. the same variability disclaimer, and the exact dates observed.

`ai_visibility_monthly` stores the rollup so the report stays reproducible after observations age
out.

## 11. Rollout order and flags

1. Migration 32 on the test project only (28, 29, 31 are still unapplied there; apply 28–29 first).
2. `AI_VISIBILITY_ENABLED=false` everywhere; schema present, endpoints return the disabled state.
3. Enable on `aeogeosearch-test` with test accounts and two provider keys in test-mode budgets.
4. Run the acceptance checks in §12, record evidence under `artifacts/`.
5. Production stays off until the production blockers in `BUILD-STATUS.md` §4 are resolved.
   Pricing copy is not changed until allowances are measured and approved.

## 12. Test plan

| Layer | Test | Acceptance |
|---|---|---|
| Migration | PGlite apply 32 twice; inventory, RLS grants, browser roles denied | `tests/ai-visibility-database.test.cjs` |
| Allowance | reserve/finish/refund, month rollover, concurrent claim (single-row update) | Refuse at limit; failed observations refund; no double spend |
| Detection | Recorded fixtures per provider: mentioned+cited, mentioned only, cited only, absent, competitor only, error | Exact booleans, no network |
| API | Owner vs second account; signed out; disabled flag; invalid query length; competitor cap | 200/401/403-equivalent 404/503, no cross-account row |
| Runner | Duplicate lock, partial provider outage, timeout, retry | One run per lock; partial status; reservation released |
| Scheduler | Cadence by plan, `runs_month`, global daily ceiling | No run beyond allowance; owner notice at ceiling |
| Monthly | Rollup + email content | One summary, section present, no ranking language |
| UI (manual, test site) | Add query, run now, results grid, empty/error/disabled states, 390 px | Screenshots in `artifacts/`; copy review |

CI never calls a provider. A separate `npm run smoke:ai-visibility` reads keys from
`.env.test.local`, is never part of `npm test`, and is rate-limited to one query per provider.

## 13. Work breakdown

| Stage | Work | Estimate |
|---|---|---|
| 0 | Provider spike: one live query per provider with a real key, record citation shapes and cost per observation | 2 days |
| 1 | Migration 32, plan-catalog columns, reserve/finish RPCs, DB tests | 3–4 days |
| 2 | Adapters + detection + recorded fixtures, unit tests | 4–5 days |
| 3 | Customer API, background runner, scheduler, dispatch signing, tests | 4–5 days |
| 4 | Workspace UI, usage meter, results and history, monthly report section | 4–5 days |
| 5 | Gemini adapter, hardening, cost guard, test-site verification, docs (`BUILD-STATUS.md` update) | 3 days |

Total 20–24 working days, consistent with the build document's 3–5 week estimate for this phase.
Stages 1–3 can run in parallel with stage 4 once the API shape is fixed.

## 14. Risks and open questions

- **Cost volatility.** Search-grounded calls are priced per call plus tokens and change without
  notice. Allowances must come from measured cost, and the per-observation cost must be recorded
  on every row so margin is visible.
- **Answer variability.** The same query can produce different answers minutes apart. This is why
  the module reports frequency over time, not a verdict, and why every card carries the
  observation date.
- **Provider terms.** Only documented APIs with search/grounding are used; no headless browser
  against consumer chat UIs. A provider that forbids automated querying is dropped, not worked
  around.
- **Competitor false positives.** A generic directory or an unrelated company with the same name
  can match; customer-defined names/domains plus a visible citation list keep it auditable.
- **Attribution.** Answers quote third-party content; only short excerpts with source links are
  stored and shown.
- **Open product decisions:** whether Starter includes visibility at all (allowance 0 vs a small
  trial), the exact allowance numbers, competitor cap, retention on Starter, whether the answer
  excerpt is shown to customers or only cited URLs, and the upgrade copy for exhausted
  allowances.
- **Dependency on unapplied migrations.** The test project does not yet have 28/29; this module
  reads `websites` (19) and the usage counters (16), so it can be applied independently, but the
  workspace page it lives on reads the 28-era fields and should ship after they are applied.
