-- ============================================================
-- Schedule the data-catalog auto-sync edge function via pg_cron + pg_net.
-- Keeps the app/web/admin plan lists, costs and prices aligned with the
-- live Alrahuz + Bigisub catalogs every 30 minutes.
--
-- SECURITY: this repo is PUBLIC, so the real RECONCILE_KEY is NOT stored
-- here. The live job was applied to the DB with the real key. If you
-- re-apply this file, replace the placeholder with RECONCILE_KEY from
-- your .env / Supabase secrets.
--
-- Verify: select jobid, jobname, schedule, active from cron.job;
-- ============================================================

create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('sync-data-catalog') where exists (
  select 1 from cron.job where jobname = 'sync-data-catalog'
);

select cron.schedule(
  'sync-data-catalog',
  '*/30 * * * *',
  $$
  select net.http_post(
    url := 'https://lraryzkamshicildghdv.supabase.co/functions/v1/sync-catalog',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-reconcile-key', '<REPLACE_WITH_YOUR_RECONCILE_KEY>'
    ),
    body := '{}'
  )
  $$
);
