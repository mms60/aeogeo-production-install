-- Checkout mode-change reconciliation. Requires migration 05 (billing holds).
--
-- An expired Stripe Checkout Session is no longer payable, but the local row can
-- remain state='open' because checkout.session.expired is ignored by billing
-- sync. Previously, a later checkout in the other billing mode returned
-- mode_changed before the expired row could be recovered.
--
-- Reconcile that row before the mode check only when there is no subscription
-- record at all and no active billing hold. The stale customer is cleared only
-- when the requested mode differs from the row's mode; same-mode recovery keeps
-- the customer so a retry can reuse it. Additive function replacement only.
begin;

create or replace function public.geo_checkout_claim(p_user uuid,p_lock uuid,p_plan text,p_interval text,p_live boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare c public.geo_checkout_sessions%rowtype;
begin
 perform 1 from public.aeogeo_audit_accounts where user_id=p_user for update;
 if not found then raise exception 'Unknown account';end if;
 if p_plan not in ('starter','professional','agency') or p_interval not in ('month','year') then raise exception 'Invalid checkout selection';end if;
 insert into public.geo_checkout_sessions(user_id,customer_id,livemode)
 select p_user,(select customer_id from public.geo_subscriptions where user_id=p_user),p_live
 on conflict(user_id) do nothing;
 select * into c from public.geo_checkout_sessions where user_id=p_user for update;

 -- A live lock is owned by another checkout request. Do not reconcile a row
 -- while that request may still be using it.
 if c.lock_until>now() then return jsonb_build_object('allowed',false,'reason','busy');end if;

 -- Only an expired open session can be reconciled. Any subscription row is
 -- deliberately treated as a subscription (including a historical/canceled
 -- row), and a hold is active when it is marked active and has not expired.
 if c.state='open'
    and c.expires_at is not null
    and c.expires_at<=now()
    and not exists (
      select 1 from public.geo_subscriptions s where s.user_id=p_user
    )
    and not exists (
      select 1 from public.geo_billing_holds h
      where h.user_id=p_user
        and h.active
        and (h.expires_at is null or h.expires_at>now())
    ) then
  update public.geo_checkout_sessions set
    state='idle',
    attempt_id=null,
    plan=null,
    interval=null,
    stripe_id=null,
    checkout_url=null,
    expires_at=null,
    lock_id=null,
    lock_until=null,
    customer_id=case when c.livemode is distinct from p_live then null else c.customer_id end,
    livemode=p_live,
    updated_at=now()
  where user_id=p_user
    and state='open'
    and expires_at is not null
    and expires_at<=now()
  returning * into c;
  if not found then raise exception 'Checkout row changed during reconciliation';end if;
 end if;

 if c.livemode is distinct from p_live then return jsonb_build_object('allowed',false,'reason','mode_changed');end if;
 update public.geo_checkout_sessions set
  lock_id=p_lock,lock_until=now()+interval '3 minutes',updated_at=now(),
  attempt_id=case when state='idle' then gen_random_uuid() else attempt_id end,
  plan=case when state='idle' then p_plan else plan end,
  interval=case when state='idle' then p_interval else interval end,
  state=case when state='idle' then 'creating' else state end
 where user_id=p_user returning * into c;
 return to_jsonb(c)||jsonb_build_object('allowed',true);
end; $$;

revoke all on function public.geo_checkout_claim(uuid,uuid,text,text,boolean) from public,anon,authenticated;
grant execute on function public.geo_checkout_claim(uuid,uuid,text,text,boolean) to service_role;
commit;
