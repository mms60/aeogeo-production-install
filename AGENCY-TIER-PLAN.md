# Agency tier — delivery plan and copy correction

**Status:** proposed, not built. Nothing here has been implemented, migrated or deployed.
**Question answered:** what it takes to deliver client workspaces, white-label reporting, a
portfolio overview and client task assignment on the existing workspace — and what the $499 tier
should say if those stay unbuilt.
**Companion documents:** `BUILD-STATUS.md` (§4 item 2), `AI-VISIBILITY-TRACKING-PLAN.md`,
`TEST-DEPLOY-CHECKLIST.md`.

## 1. Summary

The four features are a genuine multi-tenant layer, not four screens. The workspace today is
single-user by construction: `websites.owner_id` is the only access key, and every endpoint
(`workspace-api`, `search-performance`, monitoring, verification, exports) filters on it.
Delivering the Agency features means introducing workspaces, clients and membership, then
re-pointing every one of those reads at a shared authorization helper.

- **Full delivery:** 31–40 working days (6–8 weeks) across six stages.
- **Useful MVP** (workspaces + clients + portfolio + internal task assignment, no client portal
  and no white-label): 17–22 working days (3.5–4.5 weeks).
- **If they stay unbuilt:** the public copy does not actually promise them today — the
  overpromise is in the build document's tier table and in the `$499` price itself. The concrete
  changes are to correct that table, add one inclusion line, and either justify or re-price the
  tier (§10). Agency checkout is **open in production** (all billing gates true, live price IDs
  configured), so the tier is being sold today without the four features.

## 2. What is sold today

The live Agency card (`site/geo-audit/index.html`, `site/pricing.html`) sells:

- up to 10 active websites under one subscription;
- 5,000 included page-analyses per month, 20 audit scans per month, 25 pages per audit;
- per-website findings and prioritized recommendations;
- saved reports across managed websites;
- PDF, CSV and Markdown report downloads;
- "Best for: agencies, consultants and organizations managing multiple business or client
  websites".

It does **not** mention client portal logins, white-label branding, client task assignment or a
combined portfolio dashboard. The build document's proposed Agency tier did list "client-specific
dashboards, white-label report exports, client task management, agency-level reporting, client
portfolio overview" — that table is the source of the mismatch, not the live page.

Two further facts matter for pricing:

1. **The tiers are priced almost linearly per website.** Starter $49/1 = $49.00, Professional
   $149/3 = $49.67, Agency $499/10 = $49.90. Agency is the *most expensive per site*; volume is
   its only differentiator.
2. **Agency is on sale in production today.** Read live on 2 December 2026: the production site
   has `BILLING_ENABLED`, `BILLING_REVIEW_COMPLETE`, `PLAN_LIMITS_APPROVED`,
   `ADVANCED_PLANS_READY` and `LIVE_PAYMENTS_ENABLED` all `true`, with live price IDs configured.
   The repository's `billingReady()` gate is therefore satisfied in production (the test site
   keeps those gates closed and allows Starter sandbox only). The plan-catalog approval rows are
   service-role only and were not readable with the public key, so a completed Agency purchase
   was not exercised. The problem is not a blocked checkout; it is that the $499 tier is on sale
   with volume as its only differentiator.

## 3. What each feature has to mean

### 3.1 Client workspaces

An agency account contains clients. Each client groups one or more websites. Agency staff see all
clients; a client contact can optionally sign in and see only their own websites and items.

Acceptance:

- create/edit/archive a client; assign existing websites to it (a website belongs to exactly one
  client or is internal);
- client list shows website count, latest score, open/high items and last scan;
- agency staff can switch between clients without signing out;
- a client-role user sees only their client's websites and issues, cannot see another client,
  cannot see billing, and cannot invite anyone;
- removing a member or client revokes access on the next request, not at next sign-in.

### 3.2 Portfolio overview

One page across every client and website: health score, open and high-priority issues, completed
improvements, last audit/scan date, monitoring state, and a cross-site priority queue.

Acceptance: filter by client and severity; sort by risk; export the current view (CSV); a row
opens the website workspace; counts match the per-website pages for the same data (one aggregate
query, not a client-side sum of partial pages).

### 3.3 Client task assignment

Issues gain an assignee, a due date and a comment thread, so an agency can say who is fixing what
and a client can see progress.

Acceptance:

- assign an issue to an agency member or to a named client contact (email only, no account
  needed for v1);
- "Assigned to me" view and an overdue filter;
- internal comments invisible to clients; client-visible comments on the same item;
- assignment changes are logged in `activity` and shown on the issue;
- client-role users can comment but cannot change status or assignment (decision, §11).

### 3.4 White-label reporting

Branded output: agency name and logo, optional accent colour, "Prepared for {client}", and an
option to hide AEOGEO branding on the report itself.

Acceptance:

- brand profile per workspace (one default, optional per-client override);
- branded monthly report as HTML and PDF; branded portfolio summary; existing CSV/Markdown keep
  working;
- logo upload is private, size/type-validated, and served through a short-lived signed URL only;
- generated reports contain no AEOGEO logo or name when the toggle is on, except where the
  terms require attribution (decision, §11);
- no custom sending domain, no custom login domain in v1. White-label means the report
  artifact, not a white-labelled SaaS.

## 4. Target data model — `database/33-agency-workspaces.sql`

Additive; migration 32 is reserved by the AI visibility plan. Requires 19 (`websites`, issues,
activity), 16 (usage) and, ideally, 28 (workspace completion).

```sql
create table if not exists public.workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  owner_id uuid not null references auth.users(id) on delete cascade,
  plan text not null default 'starter' check (plan in ('starter','professional','agency')),
  created_at timestamptz not null default now()
);

create table if not exists public.clients (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  name text not null,
  contact_name text,
  contact_email text,
  archived_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.workspace_members (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('owner','admin','staff','client')),
  client_id uuid references public.clients(id) on delete cascade,  -- required for role='client'
  status text not null default 'active' check (status in ('invited','active','revoked')),
  invited_by uuid references auth.users(id) on delete set null,
  invited_at timestamptz,
  accepted_at timestamptz,
  unique (workspace_id, user_id),
  check ((role = 'client') = (client_id is not null))
);

alter table public.websites
  add column if not exists workspace_id uuid references public.workspaces(id) on delete cascade,
  add column if not exists client_id uuid references public.clients(id) on delete set null;

-- Assignment and collaboration on the existing issue records.
alter table public.issues
  add column if not exists assignee_member_id uuid references public.workspace_members(id) on delete set null,
  add column if not exists assignee_email text,
  add column if not exists due_date date,
  add column if not exists assigned_at timestamptz,
  add column if not exists assigned_by uuid references auth.users(id) on delete set null;

create table if not exists public.issue_comments (
  id uuid primary key default gen_random_uuid(),
  issue_id uuid not null references public.issues(id) on delete cascade,
  author_id uuid references auth.users(id) on delete set null,
  author_role text not null,
  visibility text not null default 'agency' check (visibility in ('agency','client')),
  body text not null check (char_length(body) between 1 and 4000),
  created_at timestamptz not null default now()
);

create table if not exists public.brand_profiles (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  client_id uuid references public.clients(id) on delete cascade,  -- null = workspace default
  display_name text not null,
  logo_path text,                    -- private Netlify Blobs key, not a public URL
  accent_hex text check (accent_hex ~ '^#[0-9a-fA-F]{6}$'),
  footer_text text,
  hide_platform_branding boolean not null default false,
  created_at timestamptz not null default now(),
  unique (workspace_id, client_id)
);

create table if not exists public.agency_invites (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  email text not null,
  role text not null check (role in ('admin','staff','client')),
  client_id uuid references public.clients(id) on delete cascade,
  token_hash text not null unique,   -- sha256 of a 32-byte random token
  expires_at timestamptz not null,
  accepted_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
```

Migration/backfill:

1. one workspace per distinct `websites.owner_id`, named `"{email}'s workspace"` or
   `"My workspace"`, plan inferred from `geo_subscriptions`;
2. one `workspace_members` row per owner (`owner`), active;
3. `websites.workspace_id` set from the owner's workspace; keep `owner_id` as immutable history,
   stop authorizing on it;
4. make `workspace_id` not null only after backfill verification; keep a rollback that drops the
   new columns and tables (no data loss for existing reports).

Plan catalog additions:

```sql
alter table public.geo_plan_catalog
  add column if not exists clients_max int not null default 0,
  add column if not exists team_seats int not null default 1,
  add column if not exists client_seats int not null default 0,
  add column if not exists white_label boolean not null default false;
-- proposed: agency 25 clients / 5 team seats / 10 client seats / true
--            professional 0 / 1 / 0 / false; starter 0 / 1 / 0 / false
```

## 5. Access control refactor (the largest risk)

Today: `workspace-api.js` builds `websites?owner_id=eq.{user}`, `ownedIssue()` resolves through
those websites, `search-performance.js` checks `owner_id` inline, and monitoring/verification
dispatch trusts the website id after an owner lookup. There is no membership concept anywhere.

Target: one shared helper, `lib/access.js`:

```js
// authorize(userId, websiteId) -> {website, workspace, role, clientId} | null
// - member of website.workspace_id with status='active'
// - role 'client' may only reach websites whose client_id matches their membership
// - role 'staff'/'admin'/'owner' may reach every website in the workspace
```

Every endpoint switches to it. Inventory to change:

| File | Current check |
|---|---|
| `netlify/functions/workspace-api.js` | `ownerPath()` / `ownedWebsites()` / `ownedIssue()` / `createWebsite` domain count |
| `netlify/functions/search-performance.js` | inline `owner_id=eq` in `ownedWebsite()` |
| `netlify/functions/verify-issue-background.js`, `workspace-api` dispatch | website ownership before queueing |
| `netlify/functions/schedule-monitor.js`, `run-scan-background.js` | `websites.owner_id` used to find the account for notices and limits |
| `netlify/functions/monthly-summaries.js` | per-website owner lookup |
| `netlify/functions/product-api.js`, `create-checkout.js`, `stripe-webhook.js` | entitlement keyed by `user_id`; must become workspace-keyed, or billing stays owner-keyed and the workspace inherits it |
| future `ai-visibility.js` | must be written against `lib/access.js` from day one |

Role matrix to encode and test:

| Action | owner/admin | staff | client |
|---|---|---|---|
| See all clients and websites | yes | yes | own client only |
| Create/edit websites and clients | yes | yes | no |
| Change issue status | yes | yes | no (proposal) |
| Assign issues / set due dates | yes | yes | no |
| Internal comments | yes | yes | no |
| Client-visible comments | yes | yes | yes |
| Verification / run scan / run audit | yes | yes | no |
| Exports and branded reports | yes | yes | own client's reports, view only |
| Billing, seats, invites | yes | no | no |

Notes:

- Browser roles still have **no table grants**, so RLS is not the enforcement point; the service
  role plus `lib/access.js` is. This matches today's documented model and must be stated in the
  migration header so nobody assumes RLS policies exist.
- Billing stays keyed to the purchasing user (`geo_subscriptions.user_id`). A workspace is
  attached to that user's subscription; entitlements (10 websites) are enforced against the
  workspace, not the individual. This avoids rewriting Stripe plumbing.
- Invitations: use Supabase Auth's admin invite (`auth/v1/admin/users` invite), then validate
  `agency_invites.token_hash` on accept. No new email provider; Supabase Auth already sends
  account email. Assignment notifications are in-app badges and the activity feed in v1; per-email
  alerts would require a transactional provider and are out of scope.

## 6. White-label reporting design

- **Brand assets:** Netlify Blobs, already a dependency (`indexnow-submit.mjs`), store key
  `brand/{workspace_id}/{profile_id}.{jpg|png}`. Validate magic bytes, max 1 MB, image only.
  Private by default; downloads go through a function that authorizes and streams the bytes.
  No Supabase Storage bucket and no new dependency.
- **Report rendering:** reuse the hand-written PDF writer (`lib/competitor-pdf.js`, used by the
  Content Decay report). It has **no image support today**, so JPEG embedding (a `DCTDecode`
  XObject) is part of this work; PNG logos fall back to the agency name as a wordmark until a
  converter is added. Keep the existing 10-page cap and on-demand generation (no stored public
  PDFs).
- **Content:** cover with client name, agency logo/name, period, "Prepared for {client}" and
  "Prepared by {agency}"; portfolio summary table; per-website health and issues; monitoring
  changes; optional AI visibility section when that module ships. Every page carries the
  "observations are not rankings" disclaimer where relevant.
- **HTML report:** the same data through a print stylesheet for agencies that want to send a
  link; access-checked, `no-store`, `noindex`.
- **Exports:** CSV/Markdown generated server-side from the same query as the on-screen view so
  numbers match; ZIP of per-client reports is a later addition, not v1.
- **Attribution:** default is a small "Powered by AEOGEO Search" footer; the toggle removes it.
  Legal review decides whether any attribution must remain (see §11).

## 7. Portfolio overview design

- One SQL view or RPC, `agency_portfolio(p_workspace uuid)`, returning per website: latest score,
  open/high counts, completed count, last audit, last scan, scan status, client name. Aggregate in
  SQL to avoid N+1 requests from the browser.
- `GET /api?action=portfolio&workspace=…` through `lib/access.js`; client-role callers get the same
  shape filtered to their client, so one UI serves both.
- UI: `/app/portfolio` in the existing workspace router, table with client/severity filters,
  sortable risk column, CSV export, and a "clients" strip showing per-client rollups. Row click
  goes to the existing website page.
- Reuses the existing workspace styles and empty/error/disabled states; no new design system.

## 8. Entitlements, seats and billing

- Add the four catalog columns above and enforce in `createWebsite` (website count per
  workspace), invite endpoints (team/client seats), client creation (`clients_max`) and report
  generation (`white_label`).
- Keep `geo_reserve_job` page/scan accounting unchanged; workspace does not change usage limits.
- `publicPlans()` gains feature flags for the UI so the tier card and account page can state
  what is included without hardcoded copy drifting from enforcement.
- Agency checkout stays behind `ADVANCED_PLANS_READY` until either these features ship or the
  product decision in §10 opens it on delivered value.

## 9. Delivery stages and estimates

| Stage | Work | Days |
|---|---|---|
| 1 | Migration 33, backfill, plan-catalog columns, `lib/access.js`, role matrix unit tests | 7–9 |
| 2 | Client CRUD, website assignment, client switcher, invite/accept flow, seat enforcement | 4–5 |
| 3 | Portfolio RPC, API action, `/app/portfolio` UI, CSV export | 4–5 |
| 4 | Assignment fields, "assigned to me", due/overdue, internal vs client comments, activity | 6–8 |
| 5 | Brand profile, Blobs upload/serve, JPEG PDF embedding, branded monthly + portfolio reports, HTML report | 8–10 |
| 6 | Client portal routes and read-only scoping, cross-tenant tests, test-site evidence, docs | 4–5 |

Full: **31–40 days**. MVP for stages 1–4 (no white-label, no client portal): **17–22 days**.
The build document's 2–3 week estimate did not account for re-pointing every existing endpoint
away from `owner_id`, which is the bulk of stage 1.

Ordering:

- **Do this before AI visibility** if `$499` must be defensible: new endpoints (AI visibility)
  should be written against `lib/access.js` rather than refactored twice.
- If AI visibility ships first, it must still be written against the owner check and then
  migrated; budget an extra 2 days in stage 1 for that endpoint.
- Migrations: 32 (AI visibility, if approved first) then 33; apply 28 and 29 on the test project
  first, since the workspace reads them.

Rollout: `AGENCY_WORKSPACES_ENABLED=false` everywhere → test project migration 33 + backfill dry
run → enable on `aeogeosearch-test` with two agency accounts and two client accounts → isolation
and export checks → record evidence in `artifacts/` → production only after the existing rollout
blockers clear.

## 10. If the features stay unbuilt: what changes in the tier copy

### 10.1 Audit of current promises

| Claim | Where | Status |
|---|---|---|
| 10 websites, 5,000 pages/month, 20 scans/month, 25 pages/audit | `site/geo-audit/index.html`, `site/pricing.html` | Delivered |
| Per-website findings, saved reports, PDF/CSV/Markdown | same | Delivered (single-report exports) |
| "Capacity for a larger website portfolio" | same | True (10 websites) |
| "Best for agencies, consultants and organizations managing multiple client websites" | same | True, but implies client separation that does not exist |
| Client-specific dashboards, white-label exports, client task management, agency-level reporting, client portfolio overview | **build document's tier table only** | Not built, not on the site |

So the correction is smaller than it looks: make the tier table honest, and remove the one
implication on the site.

### 10.2 Minimum copy changes (no feature work)

1. **Correct the build document's Agency bullets.** Replace "client-specific dashboards,
   white-label report exports, client task management, agency-level reporting, client portfolio
   overview" with the delivered set, and add: *"Client portals, white-label reports and delegated
   task assignment are not included in any plan today."* This is the document customers and staff
   plan against; leaving it is the actual overpromise.
2. **`site/geo-audit/index.html` Agency card** — add one line under the feature list:
   > One shared workspace for up to 10 websites. Separate client logins, white-label branding and
   > delegated task assignment are not included.
3. **`site/pricing.html` DIY subscription card** — add to the existing sentence:
   > …within fixed page, scan and website allowances. Agency adds volume (10 websites), not
   > separate client accounts or branded reports.
4. **`site/assets/app.js` plan metadata** (if it carries plan feature text) and the account plan
   panel — same wording, one source. Confirm `publicPlans()` stays numeric-only so no UI invents
   features.

### 10.3 Price decision (the harder one)

Without the four features, Agency sells 10 websites — $49.90 per site, slightly worse than
Professional's $49.67. Three honest options:

| Option | Change | Per-site price | Effect |
|---|---|---|---|
| A. Build the features | Keep $499 | $49.90 | Justifies the tier; 31–40 days |
| B. Reprice for volume | $399/month, $3,830.40/year | $39.90 | Clear volume discount; needs Stripe price + copy + catalog update and a grandfathering decision for existing subscribers |
| C. Enlarge the tier | $499 for 15 websites, 8,000 pages, 30 scans | $33.27 | Keeps the headline price; more crawl cost per customer |

Recommendation if the features stay unbuilt: **C then B**, not A as a rushed project — increase
the website allowance first (no schema work, only catalog and copy), and only reprice once
crawl cost at 15 sites is measured. Do not leave a linear-priced tier labelled as the agency plan
while the agency capabilities are absent.

Also correct the annual figures with whichever option is chosen: today annual is
$4,790.40 (20% off $499); a $399 monthly would be $3,830.40 annually.

### 10.4 Checkout and wording

- **Agency is already open in production**, so this is now a decision to keep selling or to pause.
  If the copy correction in §10.2 ships and the allowance increase in §10.3 option C is measured,
  keep it open on the volume value. If neither ships, pausing new Agency sales (set
  `ADVANCED_PLANS_READY=false` or gate Agency in `billingReady()` without affecting Starter and
  Professional) is the honest option while the build document still promises unbuilt features.
  Either way, the decision is a checkout change, not a copy change.
- Avoid "coming soon". Use factual present-tense inclusion lines, and keep roadmap statements
  out of paid-tier copy until there is a dated, approved plan.

## 11. Decisions to make before stage 1

1. Can a client-role user change issue status, or only comment? (proposal: comment only)
2. Does a client portal user count against the 10 website allowance or a separate client-seat
   allowance? (proposal: separate client seats, websites stay capped)
3. Is the white-label toggle allowed to remove all AEOGEO attribution, or is a "Powered by" line
   required by the terms? (needs legal/terms review before the toggle ships)
4. Are agency staff seats 5, or unlimited? (the build document mentioned unlimited seats; cost is
   low but support is not — proposal: 5 included, extra seats not sold yet)
5. Do client contacts need accounts, or is email-only assignment enough for v1? (proposal:
   email-only assignment, accounts optional)
6. Does the portfolio export include client names when generated by a client user? (proposal: only
   their own client)

## 12. Test plan

| Layer | Test | Acceptance |
|---|---|---|
| Migration | PGlite apply 33 twice; backfill one workspace per owner; rollback drops cleanly | No duplicate workspace, every website mapped, `workspace_id` not null |
| Access | Two workspaces, two clients, four users (owner, staff, client A, client B) | Client A cannot read B's website, issue, scan, report or export; staff sees both; signed out 401 |
| Seats | Invite beyond team/client seats; duplicate invite; expired token | Refused with a clear code; expired token rejected |
| Assignment | Assign to member and to email; due dates; "assigned to me"; comments | Correct filtering; internal comments absent from client API responses |
| Reports | Branded PDF with JPEG logo, HTML report, CSV | Logo renders; no AEOGEO mark when toggled; numbers match the screen; 10-page cap respected |
| Storage | Oversized, non-image and spoofed uploads | Rejected; served only through authorized, expiring route |
| Workspace isolation | Website, issue, verification dispatch, monitoring scheduler, monthly summary | All resolve through the workspace, none through `owner_id` |
| Regression | Existing single-user workspace flows | Unchanged behavior for accounts with no clients |

Browser checks are manual on the test site; screenshots and request ids go under `artifacts/`.

## 13. Risks

- **Ownership refactor is the dominant risk.** A missed `owner_id` filter is a cross-client data
  leak. The access helper must be the only path to a website, and a grep gate in `npm run ci:site`
  should fail on any new `owner_id=eq` read in `netlify/functions` outside the migration/backfill
  code.
- **Client trust.** Logo uploads, exports and portal links are the surfaces clients judge; broken
  signed URLs and leaking another client's name are worse than missing features.
- **PDF engine.** The hand-written writer has no images; adding JPEG embedding is real work, and a
  PNG-only logo will not render until a converter exists.
- **Cost.** 15-site Agency plus monitoring grows crawl cost; measure before enlarging allowances.
- **Scope creep.** Client portals, custom domains, custom email sending and per-seat billing are
  separate products; keep v1 to a read-only portal and branded artifacts.
- **Dependency on unapplied migrations.** 28/29 are still absent on the test project; ship 33
  after them, and re-run the rehearsal before production.
