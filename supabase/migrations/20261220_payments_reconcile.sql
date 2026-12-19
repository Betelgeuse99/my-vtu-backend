-- ============================================================
-- Pending Squad funding reconciliation + scale indexes (2026-12-20)
--
-- Adds verification-audit columns on payments so the reconcile job can check
-- each pending checkout against Squad without re-checking the same row every
-- 2 minutes. The job credits the wallet ONLY when Squad confirms success and
-- only auto-closes when Squad returns a definitive failed status.
-- ============================================================

alter table public.payments
  add column if not exists last_checked_at timestamptz;

alter table public.payments
  add column if not exists last_check_status text;

alter table public.payments
  add column if not exists last_check_message text;

create index if not exists idx_payments_status_created
  on public.payments (status, created_at desc);

create index if not exists idx_payments_pending_created
  on public.payments (created_at)
  where status = 'pending';

-- Faster wallet/history and admin transaction queries under concurrent load.
create index if not exists idx_transactions_user_created
  on public.transactions (user_id, created_at desc);
