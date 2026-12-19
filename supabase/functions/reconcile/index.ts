// reconcile edge function — the every-2-minutes auto-reconcile job that the
// Node server ran with node-cron. Triggered by pg_cron → pg_net (see
// supabase/migrations/*_schedule_reconcile.sql), NOT by a timer here.
//
// Security: deployed with verify_jwt = false, so it is protected by the
// `x-reconcile-key` header, which the pg_cron job sends. Anyone who hits the
// public URL without that header gets 401 — they cannot trigger refunds.
//
// Behavior: scan PENDING transactions from the last 24h (oldest first, max 25
// per run) and reconcile them against the fulfilling provider's order history.
//   delivered -> mark successful (keep the charge)
//   failed    -> auto-refund
//   absent    -> auto-refund only once the order is >= 1h old (history lag is
//                never allowed to refund a delivered order); before that keep
//                pending
//   unknown   -> keep pending for the admin to decide
// Only Alrahuz has a queryable order history; other providers/services stay
// pending for manual review (manualReview counter).

import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { handleCors, json } from "../_shared/cors.ts";
import { getSupabase } from "../_shared/supabase.ts";
import { reconcilePending, refundPendingTx } from "../_shared/reconcile.ts";

serve(async (req: Request) => {
  const cors = handleCors(req);
  if (cors) return cors;

  if (req.method !== "POST") return json({ success: false, message: "Method not allowed" }, 405);

  const expected = Deno.env.get("RECONCILE_KEY") || "";
  const supplied = req.headers.get("x-reconcile-key") || "";
  if (!expected || supplied !== expected) {
    return json({ success: false, message: "Unauthorized" }, 401);
  }

  const started = Date.now();
  // Supabase kills an edge function after 150s. Each provider lookup can take
  // up to its request timeout, so a large pending batch would blow past the
  // cap. We cap the batch AND stop processing once a hard time budget is used,
  // leaving the rest for the next 2-min run.
  const BATCH_LIMIT = 25;
  const BUDGET_MS = 90_000;
  // "absent" is only refunded automatically once the order is old enough that
  // the provider's history must show it if it was ever created. Before that we
  // leave it pending — history/API lag must never cause a refund for a
  // delivered order.
  const ABSENT_REFUND_AFTER_MS = 60 * 60 * 1000;
  // Look back far enough to catch claims that a previous run could not finish.
  const LOOKBACK_MS = 24 * 60 * 60 * 1000;
  const results = {
    scanned: 0,
    refunded: 0,
    markedSuccessful: 0,
    skipped: 0,
    manualReview: 0,
    errors: [] as string[],
  };

  try {
    const since = new Date(Date.now() - LOOKBACK_MS).toISOString();
    const { data: pending, error } = await getSupabase()
      .from("transactions")
      .select("*")
      .eq("status", "pending")
      .gte("created_at", since)
      .order("created_at", { ascending: true })
      .limit(BATCH_LIMIT);

    if (error) throw error;
    if (!pending || pending.length === 0) {
      return json({ ok: true, results, ms: Date.now() - started });
    }
    results.scanned = pending.length;

    for (const tx of pending) {
      if (Date.now() - started > BUDGET_MS) {
        console.warn("⏱️ Reconcile hit time budget — deferring remaining pending transactions");
        results.skipped++;
        continue;
      }
      try {
        const r = await reconcilePending(tx);
        const ageMs = Date.now() - Date.parse(String(tx.created_at || ""));
        if (r.verdict === "failed" || (r.verdict === "absent" && ageMs >= ABSENT_REFUND_AFTER_MS)) {
          const refund = await refundPendingTx(tx);
          if (refund.refunded) {
            results.refunded++;
            console.log(`✅ Auto-reconcile refund (${r.verdict}): ${tx.reference} -> refunded ₦${tx.amount}`);
          } else if (refund.alreadyClaimed) {
            results.skipped++;
            console.log(`ℹ️ Auto-reconcile: ${tx.reference} already reconciled by another process`);
          } else {
            results.errors.push(`${tx.reference}: refund failed ${refund.error || ""}`);
          }
        } else if (r.verdict === "delivered") {
          // Conditional update: never overwrite a row another process already
          // moved (e.g. refunded) between our read and this write.
          const { data: updated } = await getSupabase()
            .from("transactions")
            .update({ status: "successful" })
            .eq("id", tx.id)
            .eq("status", "pending")
            .select("id")
            .maybeSingle();
          if (updated) {
            results.markedSuccessful++;
            console.log(`ℹ️ Auto-reconcile delivered (charge kept): ${tx.reference}`);
          } else {
            results.skipped++;
          }
        } else if (r.verdict === "unsupported") {
          // Cable/electricity/PIN/exam have no provider history endpoint —
          // they stay pending for a human to review, never auto-refunded.
          results.manualReview++;
        } else {
          results.skipped++;
        }
      } catch (e: any) {
        results.errors.push(`${tx.reference}: ${e.message}`);
      }
    }

    return json({ ok: true, results, ms: Date.now() - started });
  } catch (e: any) {
    console.error("❌ Auto-reconcile job error:", e.message);
    return json({ ok: false, error: e.message, results, ms: Date.now() - started }, 500);
  }
});
