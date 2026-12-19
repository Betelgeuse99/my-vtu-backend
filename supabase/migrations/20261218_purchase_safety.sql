-- ============================================================
-- Purchase-flow safety (2026-12-18)
--
-- 1. One transaction per (user_id, reference): the purchase flow claims an
--    order by inserting a "pending" row with reference = <PREFIX>-<client_
--    request_id> BEFORE calling the provider. The unique index makes that
--    claim race-proof: a concurrent retry/double-tap hits 23505 and is
--    answered with the existing order instead of debiting twice.
-- 2. Fast pending lookup for the auto-reconciler.
--
-- Idempotent — safe to re-run. Check for pre-existing duplicates first:
--   select user_id, reference, count(*) from public.transactions
--   where reference is not null group by 1,2 having count(*) > 1;
-- (none were present in the live DB at time of writing).
-- ============================================================

create unique index if not exists uniq_transactions_user_reference
  on public.transactions (user_id, reference)
  where reference is not null;

create index if not exists idx_transactions_pending_created
  on public.transactions (status, created_at)
  where status = 'pending';
