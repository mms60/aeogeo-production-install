-- One row per paid checkout that asked for a guest set-password email.
--
-- The paid Stripe webhook and the return page both call sendPaidLink(). The
-- primary key decides which caller sends: the insert that wins sends the
-- email, and every later caller gets a duplicate and sends nothing. That is
-- what keeps a buyer to one email per payment even when Stripe delivers the
-- event twice or the buyer returns while the webhook is still running.
--
-- Run this in the Supabase SQL editor for each environment. Until it exists,
-- guest-account.js still sends the email, but without the one-per-payment
-- guard.

create table if not exists public.guest_signin_links (
  session_id text primary key,
  email text,
  source text not null default 'return_page',
  created_at timestamptz not null default now()
);

alter table public.guest_signin_links enable row level security;
revoke all on public.guest_signin_links from anon, authenticated;
grant all on public.guest_signin_links to service_role;

comment on table public.guest_signin_links is
  'One set-password email per paid checkout session. The primary key is the dedupe claim.';
