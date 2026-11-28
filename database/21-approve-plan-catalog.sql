-- Approve the plan catalog rows for the entitlement matrix approved on 28 November 2026.
-- Migration 18 set the approved allowances (25 pages per audit, 300 / 1,500 / 5,000
-- monthly pages, 1 / 3 / 10 domains) but deliberately left approval separate, because
-- geo_reserve_job returns plan_not_ready for any unapproved plan and the checkout
-- readiness check reports AUDIT_CATALOG_REVIEW with an APPROVAL issue until this runs.
-- Approval does not open checkout: billingReady() still requires BILLING_ENABLED,
-- BILLING_REVIEW_COMPLETE, PLAN_LIMITS_APPROVED and, for Professional/Agency,
-- ADVANCED_PLANS_READY.
-- Rollback: update public.geo_plan_catalog set approved = false
--           where id in ('starter','professional','agency');
begin;

-- Preflight: refuse to approve rows that do not exist rather than silently doing nothing.
do $$ begin
 if (select count(*) from public.geo_plan_catalog
     where id in ('starter','professional','agency')) <> 3 then
  raise exception 'geo_plan_catalog is missing a paid plan row; run migrations 03, 16 and 18 first';
 end if;
end $$;

update public.geo_plan_catalog
 set approved = true
 where id in ('starter','professional','agency');

commit;
