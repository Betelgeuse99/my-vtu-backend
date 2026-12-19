// PENDING-ORDER RECONCILIATION (safe auto-refund) — shared by the `admin`
// function (manual reconcile/refund) and the `reconcile` cron function.
//
// A pending transaction means the wallet was debited but the provider's
// outcome was unknown (timeout/5xx). We NEVER refund without proof it was
// not delivered — that would hand out free service. We reconcile against the
// provider's own order history:
//   delivered  -> mark successful (keep the charge)
//   failed     -> auto-refund (credit wallet + log refund audit row)
//   absent     -> provider history was read successfully and has no order
//                 (only auto-refunded by the cron after a grace period)
//   unknown    -> leave pending for the admin to decide
//
// MATCHING SAFETY:
//   - Data orders are matched by the provider's NUMERIC plan id (stored in
//     transactions.api_response.meta.provider_plan_id by the purchase flow).
//     If that id is unavailable we return `unknown` instead of guessing from
//     the phone number alone — otherwise a second bundle bought on the same
//     number within the window could be mistaken for this order.
//   - Legacy rows that stored the data_plans UUID in plan_id are resolved to
//     the active provider's numeric id before matching.
//
// REFUND ATOMICITY: refundTransaction() first claims the row with a
// conditional UPDATE (status guard) and only the caller that won the claim
// credits the wallet. A concurrent cron/admin refund therefore can never
// double-credit. If the credit fails the claim is rolled back to pending.

import { getSupabase } from "./supabase.ts";
import { getActiveProvider, creditWallet, logTx, classifyProviderResponse } from "./helpers.ts";
import * as alrahuz from "./providers/alrahuz.ts";

/** Numeric plan id the fulfilling provider used, from the pending claim meta. */
function providerPlanIdFromMeta(tx: any): string | null {
  const meta = tx?.api_response?.meta;
  const id = meta?.provider_plan_id;
  return id === undefined || id === null || String(id).trim() === "" ? null : String(id).trim();
}

/**
 * Resolves the provider's numeric plan id for a pending data order.
 * Legacy rows stored the data_plans UUID in plan_id, so translate it.
 */
async function resolveProviderPlanId(tx: any): Promise<string | null> {
  const direct = providerPlanIdFromMeta(tx);
  if (direct) return direct;

  const planId = tx?.plan_id ? String(tx.plan_id) : "";
  if (!planId) return null;

  const { data, error } = await getSupabase()
    .from("data_plans")
    .select("alrahuz_plan_id,bigi_plan_id")
    .eq("id", planId)
    .maybeSingle();
  if (error) {
    console.warn("⚠️ reconcile: could not resolve plan row", planId, error.message);
    return null;
  }
  const numeric = data?.alrahuz_plan_id;
  return numeric === undefined || numeric === null || String(numeric).trim() === "" ? null : String(numeric).trim();
}

export async function reconcilePending(tx: any): Promise<any> {
  const svc = String(tx.service_type || "").toLowerCase();
  if (svc !== "data" && svc !== "airtime") return { verdict: "unsupported" };

  // Trust the provider that ACTUALLY fulfilled the order (stored on the claim
  // meta). Data can fall back to Bigisub for a legacy plan while routing says
  // Alrahuz; reconciling that row against Alrahuz history would see "absent"
  // and wrongly refund a delivered order. Legacy rows without meta fall back
  // to the current routing.
  const metaProvider = String(tx?.api_response?.meta?.provider || "").toLowerCase();
  const provider = metaProvider === "alrahuz" || metaProvider === "bigisub"
    ? (metaProvider as "alrahuz" | "bigisub")
    : await getActiveProvider(svc === "data" ? "data" : "airtime");
  if (provider !== "alrahuz") {
    return { verdict: "unsupported", reason: `reconciliation only wired for Alrahuz (order placed via ${provider})` };
  }

  const recipient = String(tx.recipient || "").trim();
  if (!recipient) return { verdict: "unknown", reason: "no recipient on the transaction" };

  // Data can only be matched safely by the provider's own plan id.
  let plan: string | null = null;
  if (svc === "data") {
    plan = await resolveProviderPlanId(tx);
    if (!plan) {
      return {
        verdict: "unknown",
        reason: "provider plan id unavailable — refusing to guess from phone number alone",
      };
    }
  }

  // An order can only have been created at/after the wallet debit. Allow two
  // minutes of clock skew, and never look further back than the claim.
  const claimedAt = Date.parse(String(tx.created_at || ""));
  const sinceMs = Number.isFinite(claimedAt) ? claimedAt - 2 * 60 * 1000 : undefined;

  try {
    const { matches, order } = await alrahuz.queryRecentOrder({
      service: svc,
      mobile_number: recipient,
      amount: Number(tx.amount || 0),
      carrier: tx.provider,
      plan,
      sinceMs,
    });
    if (!order) return { verdict: "absent", matches: matches.length };

    const outcome = classifyProviderResponse(order);
    if (outcome === "success") return { verdict: "delivered", orderId: order.id };
    if (outcome === "failed") return { verdict: "failed", orderId: order.id };
    return { verdict: "unknown", orderId: order.id };
  } catch (e: any) {
    return { verdict: "error", error: e.message };
  }
}

export interface RefundResult {
  refunded: boolean;
  newBalance?: number;
  error?: string;
  /** Another process already moved this row out of a refundable status. */
  alreadyClaimed?: boolean;
}

/**
 * Atomically claims a transaction for refund, credits the wallet and writes
 * the audit row. `allowStatuses` limits which statuses may be refunded
 * (default: any status except `refunded`). Pass `["pending"]` for the
 * auto-reconciler.
 */
export async function refundTransaction(
  tx: any,
  opts: {
    allowStatuses?: string[] | null;
    title?: string;
    reference?: string;
    recipient?: string;
  } = {},
): Promise<RefundResult> {
  const supabase = getSupabase();
  const amount = Number(tx.amount);
  if (!Number.isFinite(amount) || amount <= 0) return { refunded: false, error: "Invalid transaction amount" };

  const allow = opts.allowStatuses === undefined ? null : opts.allowStatuses;

  // Claim first: exactly one caller can flip a row out of its refundable
  // status, so only that caller is allowed to move money.
  let claimQuery = supabase
    .from("transactions")
    .update({ status: "refunded" })
    .eq("id", tx.id);
  claimQuery = allow ? claimQuery.in("status", allow) : claimQuery.neq("status", "refunded");

  const { data: claimed, error: claimErr } = await claimQuery.select("id").maybeSingle();
  if (claimErr) return { refunded: false, error: claimErr.message };
  if (!claimed) return { refunded: false, alreadyClaimed: true, error: "Already reconciled by another process" };

  const newBalance = await creditWallet(tx.user_id, amount);
  if (newBalance === null) {
    // No money moved — put the row back so a later run can retry.
    const { error: revertErr } = await supabase
      .from("transactions")
      .update({ status: tx.status || "pending" })
      .eq("id", tx.id)
      .eq("status", "refunded");
    if (revertErr) {
      console.error("❌ refund claim rollback failed:", revertErr.message, { tx: tx.id });
    }
    return { refunded: false, error: "Wallet credit failed" };
  }

  const audit = await logTx({
    user_id: tx.user_id,
    title: opts.title || "Auto-refund: " + (tx.title || "Transaction"),
    service_type: "refund",
    amount,
    recipient: opts.recipient || tx.recipient || "system",
    status: "successful",
    // Deterministic reference: logTx patches the existing row on retry, so a
    // repeated refund attempt can never create a second audit row.
    reference: opts.reference || `REFUND-${tx.id}`,
    provider: tx.provider,
  });
  if (!audit.ok) {
    // Money already moved and the tx row is marked refunded; only the audit
    // entry is missing. Loud log so support can trace it.
    console.error("⚠️ Refund audit row write failed (refund itself succeeded):", audit.error, {
      tx: tx.id,
      reference: opts.reference || `REFUND-${tx.id}`,
    });
  }

  return { refunded: true, newBalance };
}

/** Auto-reconciler refund: only rows that are still pending may be refunded. */
export async function refundPendingTx(tx: any): Promise<RefundResult> {
  return await refundTransaction(tx, { allowStatuses: ["pending"] });
}
