-- Email system: one row per outbound message attempt, plus the contact-form
-- submissions beside the row that carried them.
-- Numbered 34 because database/33-business-listing-orders.sql is the latest.
--
-- Both tables are private. Row Level Security is ON with no policy, and the
-- browser roles hold no privilege, so only the service role (the edge function
-- and the Netlify functions) can read or write them. The browser never talks to
-- these tables directly.

create table if not exists public.email_log (
  id uuid primary key default gen_random_uuid(),
  -- The dedupe key. A Stripe retry, a double click or a repeated welcome call
  -- can only ever produce one row, and therefore one email.
  idempotency_key text not null unique,
  kind text not null,
  to_email text not null,
  reply_to text,
  subject text not null,
  status text not null default 'sending' check (status in ('sending', 'sent', 'failed', 'skipped')),
  provider_message_id text,
  error text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists email_log_created_at_idx on public.email_log (created_at desc);
create index if not exists email_log_kind_created_idx on public.email_log (kind, created_at desc);
create index if not exists email_log_status_created_idx on public.email_log (status, created_at desc);

create table if not exists public.contact_submissions (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null,
  subject text,
  phone text,
  message text not null,
  -- sha256 of the trimmed message, used to reject an identical resend.
  message_hash text not null,
  -- sha256 of the caller address plus a server salt. The address itself is never stored.
  ip_hash text,
  user_agent text,
  email_log_id uuid references public.email_log (id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists contact_submissions_rate_idx on public.contact_submissions (ip_hash, created_at desc);
create index if not exists contact_submissions_dedupe_idx on public.contact_submissions (email, message_hash, created_at desc);

create or replace function public.email_log_touch()
returns trigger
language plpgsql
as $function$
begin
  new.updated_at = now();
  return new;
end;
$function$;

drop trigger if exists email_log_touch on public.email_log;
create trigger email_log_touch
  before update on public.email_log
  for each row execute function public.email_log_touch();

alter table public.email_log enable row level security;
alter table public.contact_submissions enable row level security;

revoke all on public.email_log from anon, authenticated;
revoke all on public.contact_submissions from anon, authenticated;

grant all on public.email_log to service_role;
grant all on public.contact_submissions to service_role;
