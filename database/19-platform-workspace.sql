-- Phase 1/2 platform workspace, additive only.
-- Run after 18-approved-plan-allowances.sql.
--
-- The browser never reads these tables directly. workspace-api authenticates the
-- user and scopes every request by owner_id through the service role, matching the
-- existing product-api pattern. Browser roles receive no table privileges.
begin;

do $$
begin
  if to_regtype('public.issue_status') is null then
    execute $sql$create type public.issue_status as enum ('new','in_progress','completed','needs_rechecking','resolved','reopened')$sql$;
  end if;
  if to_regtype('public.verification_status') is null then
    execute $sql$create type public.verification_status as enum ('unverified','pending','verified','failed')$sql$;
  end if;
end $$;

create table if not exists public.websites (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  url text not null,
  url_host text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(owner_id,url_host)
);

create table if not exists public.audit_runs (
  id uuid primary key default gen_random_uuid(),
  website_id uuid not null references public.websites(id) on delete cascade,
  source text not null check(source in ('geo_audit_free','geo_audit_paid','manual')),
  source_job_id uuid unique references public.geo_jobs(id) on delete set null,
  overall_score numeric,
  pages_scanned integer not null default 0 check(pages_scanned>=0),
  pillar_scores jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.findings (
  id uuid primary key default gen_random_uuid(),
  audit_run_id uuid not null references public.audit_runs(id) on delete cascade,
  website_id uuid not null references public.websites(id) on delete cascade,
  title text not null,
  page_url text,
  affected_pages jsonb not null default '[]'::jsonb,
  severity text not null check(severity in ('critical','high','medium','low')),
  pillar text,
  evidence jsonb not null default '{}'::jsonb,
  explanation text not null default '',
  recommendation text not null default '',
  recommended_tool text,
  fingerprint text not null,
  created_at timestamptz not null default now(),
  unique(audit_run_id,fingerprint)
);

create table if not exists public.issues (
  id uuid primary key default gen_random_uuid(),
  website_id uuid not null references public.websites(id) on delete cascade,
  finding_id uuid unique references public.findings(id) on delete set null,
  title text not null,
  page_url text,
  evidence jsonb not null default '{}'::jsonb,
  severity text not null check(severity in ('critical','high','medium','low')),
  explanation text not null default '',
  recommended_correction text not null default '',
  recommended_tool text,
  status public.issue_status not null default 'new',
  verification public.verification_status not null default 'unverified',
  date_discovered timestamptz not null default now(),
  date_completed timestamptz,
  last_verification_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.activity (
  id uuid primary key default gen_random_uuid(),
  website_id uuid not null references public.websites(id) on delete cascade,
  actor text not null default 'system',
  event_type text not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists websites_owner_created on public.websites(owner_id,created_at desc);
create index if not exists audit_runs_website_created on public.audit_runs(website_id,created_at desc);
create index if not exists findings_website_severity on public.findings(website_id,severity,created_at desc);
create index if not exists issues_website_status on public.issues(website_id,status,updated_at desc);
create index if not exists issues_website_severity on public.issues(website_id,severity,updated_at desc);
create index if not exists activity_website_created on public.activity(website_id,created_at desc);

create or replace function public.workspace_touch_updated_at()
returns trigger language plpgsql set search_path='' as $$
begin
  new.updated_at=now();
  return new;
end; $$;
revoke all on function public.workspace_touch_updated_at() from public,anon,authenticated;
grant execute on function public.workspace_touch_updated_at() to service_role;

drop trigger if exists workspace_issues_updated_at on public.issues;
create trigger workspace_issues_updated_at before update on public.issues
for each row execute function public.workspace_touch_updated_at();

drop trigger if exists workspace_websites_updated_at on public.websites;
create trigger workspace_websites_updated_at before update on public.websites
for each row execute function public.workspace_touch_updated_at();

do $$ declare t text; begin
  foreach t in array array['websites','audit_runs','findings','issues','activity'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on public.%I from anon,authenticated',t);
    execute format('grant all on public.%I to service_role',t);
  end loop;
end $$;

-- Bring saved GEO audits into the workspace without touching the source rows.
-- The function is idempotent: audit_runs are keyed by source_job_id, and each
-- imported finding becomes one Action Center item. Existing issue status is kept
-- when the import is run again.
create or replace function public.workspace_import_completed_jobs(p_user uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  j record;
  fix jsonb;
  wid uuid;
  rid uuid;
  fid uuid;
  affected jsonb;
  v_title text;
  v_page text;
  v_severity text;
  v_tool text;
  v_fingerprint text;
  v_score numeric;
  v_pages integer;
  n_audits integer:=0;
  n_issues integer:=0;
begin
  if p_user is null then raise exception 'User is required'; end if;
  perform 1 from public.aeogeo_audit_accounts where user_id=p_user;
  if not found then raise exception 'Unknown account'; end if;

  insert into public.websites(owner_id,name,url,url_host)
  select p_user,d.hostname,'https://'||d.hostname,d.hostname
  from public.geo_domains d
  where d.user_id=p_user
  on conflict(owner_id,url_host) do nothing;

  for j in
    select id,target_url,hostname,credit_source,created_at,finished_at,page_count,report
    from public.geo_jobs
    where user_id=p_user and status='completed' and report is not null
    order by coalesce(finished_at,created_at)
  loop
    insert into public.websites(owner_id,name,url,url_host)
    values(p_user,j.hostname,coalesce(nullif(j.report->>'target',''),j.target_url),j.hostname)
    on conflict(owner_id,url_host) do update set url=excluded.url
    returning id into wid;

    v_score:=case when j.report->>'score' ~ '^[0-9]+(\.[0-9]+)?$' then (j.report->>'score')::numeric else null end;
    v_pages:=case when j.report->>'pageCount' ~ '^[0-9]+$' then (j.report->>'pageCount')::integer else coalesce(j.page_count,0) end;

    insert into public.audit_runs(website_id,source,source_job_id,overall_score,pages_scanned,pillar_scores,created_at)
    values(
      wid,
      case when j.credit_source='free' then 'geo_audit_free' else 'geo_audit_paid' end,
      j.id,
      v_score,
      greatest(0,v_pages),
      coalesce(j.report->'pillars','[]'::jsonb),
      coalesce(j.finished_at,j.created_at)
    )
    on conflict(source_job_id) do nothing
    returning id into rid;

    if rid is null then continue; end if;
    n_audits:=n_audits+1;

    if jsonb_typeof(j.report->'fixes')='array' then
      for fix in select value from jsonb_array_elements(j.report->'fixes')
      loop
        affected:=case when jsonb_typeof(fix->'affected')='array' then fix->'affected' else '[]'::jsonb end;
        v_title:=coalesce(nullif(fix->>'title',''),'GEO audit recommendation');
        v_page:=nullif(affected->>0,'');
        v_severity:=case lower(coalesce(fix->>'priority',''))
          when 'critical' then 'critical'
          when 'high' then 'high'
          when 'low' then 'low'
          else 'medium'
        end;
        v_tool:=case fix->>'id'
          when 'schema_validator' then 'schema_studio'
          when 'knowledge_graph' then 'schema_studio'
          when 'eeat_signals' then 'schema_studio'
          when 'ai_bot_access' then 'robots_generator'
          when 'freshness' then 'content_decay'
          when 'sitemap_depth' then 'geo_audit'
          when 'lsi_keywords' then 'geo_audit'
          when 'platform_specificity' then 'geo_audit'
          else 'content_checker'
        end;
        v_fingerprint:=md5(coalesce(fix->>'id',fix->>'title','recommendation')||'|'||coalesce(v_page,'')||'|'||coalesce(fix->>'pillar',''));

        insert into public.findings(audit_run_id,website_id,title,page_url,affected_pages,severity,pillar,evidence,explanation,recommendation,recommended_tool,fingerprint)
        values(
          rid,wid,v_title,v_page,affected,v_severity,fix->>'pillar',
          jsonb_build_object('affectedPages',affected,'priority',fix->>'priority','weight',fix->>'weight'),
          'Imported from the saved GEO audit for '||j.hostname||'. Review the evidence and confirm the recommendation before changing the page.',
          coalesce(fix->>'fix',''),v_tool,v_fingerprint
        )
        on conflict(audit_run_id,fingerprint) do update set
          title=excluded.title,page_url=excluded.page_url,affected_pages=excluded.affected_pages,
          severity=excluded.severity,pillar=excluded.pillar,evidence=excluded.evidence,
          explanation=excluded.explanation,recommendation=excluded.recommendation,
          recommended_tool=excluded.recommended_tool
        returning id into fid;

        insert into public.issues(website_id,finding_id,title,page_url,evidence,severity,explanation,recommended_correction,recommended_tool,status,verification,date_discovered)
        values(
          wid,fid,v_title,v_page,
          jsonb_build_object('affectedPages',affected,'priority',fix->>'priority','weight',fix->>'weight'),
          v_severity,
          'Imported from the saved GEO audit for '||j.hostname||'. Review the evidence and confirm the recommendation before changing the page.',
          coalesce(fix->>'fix',''),v_tool,'new','unverified',coalesce(j.finished_at,j.created_at)
        )
        on conflict(finding_id) do nothing;
        if found then n_issues:=n_issues+1; end if;
      end loop;
    end if;

    insert into public.activity(website_id,actor,event_type,payload)
    values(wid,'scan','audit.imported',jsonb_build_object(
      'auditRunId',rid,'sourceJobId',j.id,'score',v_score,'pages',v_pages
    ));
  end loop;

  return jsonb_build_object('auditsImported',n_audits,'issuesCreated',n_issues);
end; $$;

revoke all on function public.workspace_import_completed_jobs(uuid) from public,anon,authenticated;
grant execute on function public.workspace_import_completed_jobs(uuid) to service_role;

commit;
