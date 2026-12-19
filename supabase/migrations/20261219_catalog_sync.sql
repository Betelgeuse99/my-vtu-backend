-- ============================================================
-- Data catalog auto-sync state + concurrency lock (2026-12-19)
--
-- catalog_sync_state: single row (id=1) showing the last sync outcome so the
-- admin dashboard can display "last synced" and flag failures/staleness.
--
-- claim_catalog_sync(): atomic lock used by both the scheduled sync-catalog
-- function and the admin "Sync now" action, so two syncs never run at once.
-- ============================================================

create table if not exists public.catalog_sync_state (
  id int primary key default 1 check (id = 1),
  last_status text not null default 'never',
  last_started_at timestamptz,
  last_finished_at timestamptz,
  last_success_at timestamptz,
  last_error text,
  last_duration_ms int,
  last_summary jsonb,
  running_until timestamptz,
  updated_at timestamptz not null default now()
);

insert into public.catalog_sync_state (id) values (1)
on conflict (id) do nothing;

alter table public.catalog_sync_state enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public'
      and tablename = 'catalog_sync_state'
      and policyname = 'Service role manages catalog sync state'
  ) then
    create policy "Service role manages catalog sync state"
      on public.catalog_sync_state
      for all
      to service_role
      using (true)
      with check (true);
  end if;
end $$;

create or replace function public.claim_catalog_sync(p_lock_seconds int default 120)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_claimed boolean;
begin
  update public.catalog_sync_state
  set running_until = now() + (greatest(10, least(coalesce(p_lock_seconds, 120), 300)) * interval '1 second'),
      last_started_at = now(),
      updated_at = now()
  where id = 1
    and (running_until is null or running_until < now());

  v_claimed := found;
  return v_claimed;
end;
$$;

revoke all on function public.claim_catalog_sync(int) from public;
grant execute on function public.claim_catalog_sync(int) to service_role;
