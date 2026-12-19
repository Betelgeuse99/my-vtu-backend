// vtu edge function — port of every Express /api/v2/vtu/* and /api/v2/bills/*
// route. Deployed with verify_jwt = false (mirrors the Express server, which
// had no gateway auth): catalog GETs need no token, purchases authenticate
// per-route via the app's Supabase access token (requestUserId -> 401).
//
// Paths (after /functions/v1/vtu):
//   GET  /data/plans                    GET  /cable/plans
//   POST /data/purchase                 POST /cable/verify
//   POST /airtime/purchase              POST /cable/purchase
//   GET  /recharge-pin/plans            POST /recharge-pin/purchase
//   GET  /bills/electricity/providers   POST /bills/electricity/verify
//   POST /bills/electricity/pay         GET  /bills/result-checker/prices
//   POST /bills/result-checker/purchase GET  /order-status
//
// ORDER LIFECYCLE (money safety):
//   1. resolve provider + plan + price
//   2. optional idempotency pre-check by (user, reference)
//   3. debit the wallet
//   4. IMMEDIATELY insert a "Processing" ledger row (claim) with the SAME
//      reference that is returned to the client. If this insert fails, the
//      debit is reversed before returning an error.
//   5. call the provider
//   6. finalize the claim row: successful / pending / failed (+ refund)
// A crash after step 3 can no longer lose the order: the claim row exists and
// reconciliation can see it. Uncertain outcomes are returned as
// `{ success:true, status:"pending", reference }` — never as a silent success.
//
// IDEMPOTENCY: clients may send `client_request_id` (UUID). The order
// reference becomes `<PREFIX>-<client_request_id>`, so a retry after a client
// timeout resolves to the same order instead of charging twice. The optional
// unique index in migrations/20261218_purchase_safety.sql makes the claim
// insert race-proof.

import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { handleCors, json, routePath, queryParams } from "../_shared/cors.ts";
import { getSupabase } from "../_shared/supabase.ts";
import {
  requestUserId,
  getNetworkId,
  canonicalNetworkName,
  getCableCode,
  cableDisplayName,
  formatLocalPhone,
  getActiveProvider,
  effectiveRetailPrice,
  findPlanRow,
  planProviderId,
  logTx,
  newTxRef,
  walletShortfallMessage,
  ensureWallet,
  debitWallet,
  creditWallet,
  classifyProviderResponse,
  bigiErrorMessage,
  minAirtimeForProvider,
  airtimeMinimumsForProvider,
} from "../_shared/helpers.ts";
import { bigiClient, DEFAULT_PIN } from "../_shared/providers/bigisub.ts";
import * as alrahuz from "../_shared/providers/alrahuz.ts";

type ProviderName = "bigisub" | "alrahuz";

interface PurchaseContext {
  userId: string;
  price: number;
  txRef: string;
  serviceType: string;
  /** Human title used on the ledger row for a successful order. */
  title: string;
  recipient: string;
  providerLabel: string | null;
  /** Provider that actually fulfils this order (data can fall back). */
  providerName: ProviderName;
  planId?: string | number | null;
  /** Provider's numeric plan id, stored in api_response.meta for reconcile. */
  providerPlanId?: string | number | null;
  clientRequestId?: string | null;
  /** Balance returned by debit_wallet (before any refund). */
  newBalance: number;
  /** transactions.id of the pending claim row created by startOrder(). */
  claimId?: string;
}

serve(async (req: Request) => {
  const cors = handleCors(req);
  if (cors) return cors;

  try {
    const path = routePath(req);
    const method = req.method;
    const body = ["POST", "PUT", "PATCH"].includes(method)
      ? await req.json().catch(() => ({}))
      : {};

    // ---- CATALOG (no auth needed for reads) ----
    if (method === "GET" && path === "/airtime/config") return await airtimeConfig();
    if (method === "GET" && path === "/data/plans") return await dataPlans(req);
    if (method === "GET" && path === "/cable/plans") return await cablePlans(req);
    if (method === "GET" && path === "/recharge-pin/plans") return await rechargePinPlans(req);
    if (method === "GET" && path === "/bills/electricity/providers") return await electricityProviders();
    if (method === "GET" && path === "/bills/result-checker/prices") return await resultCheckerPrices();

    // ---- ORDER STATUS (auth required; used to recover from client timeouts) ----
    if (method === "GET" && path === "/order-status") return await orderStatus(req);

    // ---- PURCHASES / VERIFIES (auth required) ----
    if (method === "POST" && path === "/airtime/purchase") return await purchaseAirtime(req, body);
    if (method === "POST" && path === "/data/purchase") return await purchaseData(req, body);
    if (method === "POST" && path === "/cable/verify") return await verifyCable(req, body);
    if (method === "POST" && path === "/cable/purchase") return await purchaseCable(req, body);
    if (method === "POST" && path === "/recharge-pin/purchase") return await purchaseRechargePin(req, body);
    if (method === "POST" && path === "/bills/electricity/verify") return await verifyElectricity(req, body);
    if (method === "POST" && path === "/bills/electricity/pay") return await payElectricity(req, body);
    if (method === "POST" && path === "/bills/result-checker/purchase") return await purchaseResultChecker(req, body);

    return json({ success: false, message: "Not found" }, 404);
  } catch (err: any) {
    console.error("❌ vtu error:", err?.message || err);
    return json({ success: false, message: err?.message || "Unexpected error" }, 500);
  }
});

// ---------------------------------------------------------------------------
// SMALL SHARED HELPERS
// ---------------------------------------------------------------------------

/** App-registry network id (1=MTN, 2=AIRTEL, 3=GLO, 4=9MOBILE) from a slug/id. */
function appNetworkId(net: string | number | undefined | null): number | null {
  const map: Record<string, number> = {
    "1": 1, "mtn": 1,
    "2": 2, "airtel": 2,
    "3": 3, "glo": 3,
    "4": 4, "9mobile": 4, "eti": 4,
  };
  return map[String(net || "").toLowerCase().trim()] ?? null;
}

/** Normalizes a Nigerian mobile number to local 11-digit form, or null. */
function normalizePhone(value: unknown): string | null {
  const phone = formatLocalPhone(value as string);
  return /^0\d{10}$/.test(phone) ? phone : null;
}

/** Client-supplied idempotency key (UUID or safe token), or null. */
function clientRequestIdFrom(body: any): string | null {
  const raw = String(
    body?.client_request_id || body?.clientRequestId || body?.idempotency_key || "",
  ).trim();
  return /^[A-Za-z0-9-]{8,64}$/.test(raw) ? raw : null;
}

function orderRefFor(prefix: string, clientRequestId: string | null): string {
  return clientRequestId ? `${prefix}-${clientRequestId}` : newTxRef(prefix);
}

async function getExistingOrder(userId: string, reference: string) {
  const { data, error } = await getSupabase()
    .from("transactions")
    .select("id,reference,status,title,amount,service_type,provider,created_at")
    .eq("user_id", userId)
    .eq("reference", reference)
    .maybeSingle();
  if (error) {
    console.error("❌ existing-order lookup failed:", error.message);
    return null;
  }
  return data;
}

async function walletBalance(userId: string): Promise<number | null> {
  try {
    const wallet = await ensureWallet(userId);
    return Number(wallet?.balance || 0);
  } catch {
    return null;
  }
}

async function duplicateOrderResponse(existing: any, userId: string) {
  const status = String(existing?.status || "").toLowerCase();
  const balance = await walletBalance(userId);
  const base = {
    duplicate: true,
    reference: existing?.reference || null,
    ...(balance === null ? {} : { balance }),
  };
  if (status === "successful" || status === "success") {
    return json({
      success: true,
      status: "successful",
      message: "This purchase was already completed.",
      ...base,
    });
  }
  if (status === "pending") {
    return json({
      success: true,
      status: "pending",
      message: "This order is still being processed. Please check your transaction history shortly.",
      ...base,
    });
  }
  if (status === "refunded") {
    return json({
      success: false,
      status: "refunded",
      message: "This order was refunded. Please start a new purchase if you still need it.",
      ...base,
    }, 400);
  }
  return json({
    success: false,
    status: status || "failed",
    message: "This purchase attempt did not go through. Please try again.",
    ...base,
  }, 400);
}

/**
 * Inserts the "Processing" ledger row for a debited order.
 * `duplicate` means a concurrent request with the same reference already
 * claimed the order (unique index) — the caller must refund its own debit.
 */
async function claimOrder(ctx: PurchaseContext): Promise<{ ok: boolean; id?: string; duplicate?: boolean; error?: string }> {
  const meta = {
    phase: "debited",
    provider: ctx.providerName,
    provider_plan_id: ctx.providerPlanId === undefined || ctx.providerPlanId === null ? null : String(ctx.providerPlanId),
    client_request_id: ctx.clientRequestId || null,
    claimed_at: new Date().toISOString(),
  };
  const { data: inserted, error } = await getSupabase()
    .from("transactions")
    .insert({
      user_id: ctx.userId,
      title: `${ctx.title} — Processing`,
      service_type: ctx.serviceType,
      amount: ctx.price,
      recipient: ctx.recipient,
      status: "pending",
      reference: ctx.txRef,
      provider: ctx.providerLabel || null,
      plan_id: ctx.planId === undefined || ctx.planId === null ? null : String(ctx.planId),
      api_response: { meta },
    })
    .select("id")
    .maybeSingle();
  if (!error) return { ok: true, id: inserted?.id };
  if (error.code === "23505") return { ok: false, duplicate: true, error: error.message };
  return { ok: false, error: error.message };
}

/** Records the claim; on failure reverses the debit and returns an error response. */
async function startOrder(ctx: PurchaseContext): Promise<{ ok: true } | { ok: false; response: Response }> {
  const claim = await claimOrder(ctx);
  if (claim.ok) {
    if (claim.id) ctx.claimId = claim.id;
    return { ok: true };
  }

  const refunded = await creditWallet(ctx.userId, ctx.price);
  if (claim.duplicate) {
    const existing = await getExistingOrder(ctx.userId, ctx.txRef);
    if (existing && refunded !== null) {
      return { ok: false, response: await duplicateOrderResponse(existing, ctx.userId) };
    }
    if (existing && refunded === null) {
      // A concurrent request won the order claim and this request's duplicate
      // debit could NOT be reversed. Never hide that behind a plain
      // "already being processed" answer — the user is owed this money.
      console.error("❌ Duplicate claim: reversal of duplicate debit FAILED", {
        user: ctx.userId,
        reference: ctx.txRef,
        amount: ctx.price,
      });
      return {
        ok: false,
        response: json({
          success: false,
          status: "pending",
          reference: ctx.txRef,
          message: `This order is already being processed by another request, but a duplicate wallet debit could not be reversed automatically. Please contact support with reference ${ctx.txRef}.`,
        }, 503),
      };
    }
  }
  console.error("❌ Could not record order claim:", claim.error, {
    user: ctx.userId,
    reference: ctx.txRef,
    amount: ctx.price,
  });
  return {
    ok: false,
    response: json({
      success: false,
      reference: ctx.txRef,
      message: refunded === null
        ? `We could not start this order and could not reverse the debit. Please contact support immediately with reference ${ctx.txRef}.`
        : "We could not start this order. Your wallet has been refunded. Please try again.",
    }, 503),
  };
}

async function successOrder(ctx: PurchaseContext, response: unknown, message: string, extra: Record<string, unknown> = {}) {
  const logged = await logTx({
    user_id: ctx.userId,
    title: ctx.title,
    service_type: ctx.serviceType,
    amount: ctx.price,
    recipient: ctx.recipient,
    status: "successful",
    reference: ctx.txRef,
    provider: ctx.providerLabel,
    plan_id: ctx.planId,
    api_response: response,
  });
  if (!logged.ok) {
    // Provider WAS paid and the user's debit is kept; the claim row stays
    // pending so reconciliation/admin can confirm delivery from provider data.
    console.error("⚠️ Delivered order but final ledger status write failed:", logged.error, {
      user: ctx.userId,
      reference: ctx.txRef,
    });
  }
  return json({
    success: true,
    status: "successful",
    message,
    provider: ctx.providerName,
    reference: ctx.txRef,
    balance: ctx.newBalance,
    data: response,
    ...extra,
  });
}

async function pendingOrder(
  ctx: PurchaseContext,
  providerData: unknown,
  message: string,
  metaExtra: Record<string, unknown> = {},
) {
  const meta = {
    phase: "pending",
    provider: ctx.providerName,
    provider_plan_id: ctx.providerPlanId === undefined || ctx.providerPlanId === null ? null : String(ctx.providerPlanId),
    client_request_id: ctx.clientRequestId || null,
    ...metaExtra,
  };
  const logged = await logTx({
    user_id: ctx.userId,
    title: `${ctx.title} — Pending`,
    service_type: ctx.serviceType,
    amount: ctx.price,
    recipient: ctx.recipient,
    status: "pending",
    reference: ctx.txRef,
    provider: ctx.providerLabel,
    plan_id: ctx.planId,
    api_response: { meta, provider_response: providerData ?? null },
  });
  if (!logged.ok) {
    // The claim row was already inserted as pending before the provider call,
    // so the order is still tracked; only extra metadata may be missing.
    console.error("⚠️ Pending order metadata update failed:", logged.error, {
      user: ctx.userId,
      reference: ctx.txRef,
    });
  }
  return json({
    success: true,
    status: "pending",
    message,
    provider: ctx.providerName,
    reference: ctx.txRef,
    balance: ctx.newBalance,
  });
}

/**
 * Reverses the debit and marks the order failed. If the refund itself fails
 * the order stays pending (charge kept) so it can never be refunded twice by
 * support — the user is told support will review it.
 */
async function failOrder(
  ctx: PurchaseContext,
  providerData: unknown,
  message: string,
  metaExtra: Record<string, unknown> = {},
) {
  const supabase = getSupabase();
  const apiResponse = {
    meta: {
      phase: "failed",
      provider: ctx.providerName,
      provider_plan_id: ctx.providerPlanId === undefined || ctx.providerPlanId === null ? null : String(ctx.providerPlanId),
      client_request_id: ctx.clientRequestId || null,
      ...metaExtra,
    },
    provider_response: providerData ?? null,
  };

  // ATOMIC REFUND CLAIM (same protocol as refundTransaction()): the pending
  // claim row is flipped to `refunded` first, and ONLY the caller that won
  // this conditional update may credit the wallet. This prevents a concurrent
  // auto-reconciler / retry from refunding the same order twice.
  let claimQuery = supabase
    .from("transactions")
    .update({ status: "refunded" })
    .eq("status", "pending");
  claimQuery = ctx.claimId
    ? claimQuery.eq("id", ctx.claimId)
    : claimQuery.eq("user_id", ctx.userId).eq("reference", ctx.txRef);
  const { data: claimed, error: claimErr } = await claimQuery.select("id").maybeSingle();

  if (claimErr || !claimed) {
    // Either the DB refused the claim (do NOT move money blindly) or another
    // process already settled this row.
    const existing = await getExistingOrder(ctx.userId, ctx.txRef);
    const state = String(existing?.status || "").toLowerCase();
    if (state === "successful") {
      const balance = await walletBalance(ctx.userId);
      return json({
        success: true,
        status: "successful",
        message: "This order was already completed.",
        reference: ctx.txRef,
        ...(balance === null ? {} : { balance }),
      });
    }
    if (state === "refunded" || state === "failed") {
      const balance = await walletBalance(ctx.userId);
      return json({
        success: false,
        status: "failed",
        message,
        reference: ctx.txRef,
        refunded: true,
        ...(balance === null ? {} : { balance }),
      }, 400);
    }
    console.error("❌ Could not claim failed order for refund:", claimErr?.message || "no claimable row", {
      user: ctx.userId,
      reference: ctx.txRef,
    });
    return json({
      success: false,
      status: "pending",
      message: "We could not finalize this order yet. It will be reviewed with your reference — you will not be charged if it was not delivered.",
      reference: ctx.txRef,
      refunded: false,
    }, 503);
  }

  const refunded = await creditWallet(ctx.userId, ctx.price);
  if (refunded === null) {
    console.error("❌ Refund credit failed after claim:", {
      user: ctx.userId,
      reference: ctx.txRef,
      amount: ctx.price,
      message,
    });
    // No money moved — put the row back to pending so it can be retried or
    // reviewed. If this rollback fails the row stays `refunded`; log loudly.
    const { error: revertErr } = await supabase
      .from("transactions")
      .update({ status: "pending" })
      .eq("id", claimed.id)
      .eq("status", "refunded");
    if (revertErr) {
      console.error("❌ Refund claim rollback failed:", revertErr.message, { tx: claimed.id, reference: ctx.txRef });
    }
    return pendingOrder(
      ctx,
      providerData,
      "We could not confirm this order and the automatic refund did not complete. Support will review it using your reference.",
      { ...metaExtra, phase: "refund_failed", error: message },
    );
  }

  // Money is back with the user. Finalize the row as failed; if this write
  // fails the row stays `refunded` — accurate, and never re-refunded because
  // the reconciler only scans `pending` rows.
  const logged = await logTx({
    user_id: ctx.userId,
    title: `${ctx.title} — Failed`,
    service_type: ctx.serviceType,
    amount: ctx.price,
    recipient: ctx.recipient,
    status: "failed",
    reference: ctx.txRef,
    provider: ctx.providerLabel,
    plan_id: ctx.planId,
    api_response: apiResponse,
  });
  if (!logged.ok) {
    console.error("⚠️ Failed-order finalize write failed (row stays refunded):", logged.error, {
      reference: ctx.txRef,
    });
  }
  return json({
    success: false,
    status: "failed",
    message,
    reference: ctx.txRef,
    refunded: true,
    balance: refunded,
  }, 400);
}

async function handlePurchaseException(ctx: PurchaseContext | null, err: any, label: string) {
  const provStatus = Number(err?.response?.status || 0);
  const provData = err?.response?.data;

  if (!ctx) {
    console.error(`❌ ${label} failed before debit:`, provData || err?.message || err);
    return json({
      success: false,
      message: err?.message || "Could not start this purchase. Please try again.",
    }, 500);
  }

  if (provStatus === 401 || provStatus === 403) {
    console.error(`❌ ${label}: provider credentials rejected`, provStatus, provData);
    return failOrder(
      ctx,
      provData,
      "This service is temporarily unavailable. You have not been charged.",
      { phase: "provider_auth_error" },
    );
  }

  if (provStatus >= 400 && provStatus < 500) {
    console.error(`❌ ${label} rejected by provider:`, provData || err?.message);
    return failOrder(ctx, provData, bigiErrorMessage(provData, err?.message || "The provider rejected this purchase."));
  }

  console.error(`⚠️ ${label} outcome uncertain:`, provData || err?.message || err);
  return pendingOrder(
    ctx,
    { error: err?.message || String(err), provider_status: provStatus || null },
    "Request submitted — delivery may take a few minutes. If it does not arrive, contact support with your reference.",
  );
}

// ---------------------------------------------------------------------------
// ORDER STATUS (client timeout recovery)
// ---------------------------------------------------------------------------

async function orderStatus(req: Request) {
  const userId = await requestUserId(req);
  if (!userId) return json({ success: false, message: "Authentication required" }, 401);

  const clientRequestId = clientRequestIdFrom({
    client_request_id: queryParams(req).get("client_request_id"),
  });
  if (!clientRequestId) {
    return json({ success: false, message: "client_request_id is required" }, 400);
  }

  const { data, error } = await getSupabase()
    .from("transactions")
    .select("reference,status,title,amount,service_type,provider,created_at")
    .eq("user_id", userId)
    .like("reference", `%-${clientRequestId}`)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    console.error("❌ order-status lookup failed:", error.message);
    return json({ success: false, message: "Could not check this order. Please try again." }, 500);
  }
  if (!data) return json({ success: true, found: false, status: "not_found" });

  const status = String(data.status || "").toLowerCase();
  const message =
    status === "successful" ? "Purchase completed"
    : status === "pending" ? "This order is still being processed"
    : status === "refunded" ? "This order was refunded"
    : "This attempt did not go through";

  return json({
    success: true,
    found: true,
    status,
    reference: data.reference,
    title: data.title,
    amount: Number(data.amount) || 0,
    service_type: data.service_type,
    provider: data.provider,
    created_at: data.created_at,
    message,
  });
}

// ---------------------------------------------------------------------------
// CATALOG
// ---------------------------------------------------------------------------

async function airtimeConfig() {
  try {
    const provider = await getActiveProvider("airtime");
    const minByNetwork = airtimeMinimumsForProvider(provider);
    return json({
      success: true,
      provider,
      provider_label: provider === "alrahuz" ? "Alrahuzdata" : "Bigisub",
      min_amount: minAirtimeForProvider(provider),
      min_by_network: minByNetwork,
      currency: "NGN",
    });
  } catch (err: any) {
    console.error("❌ Airtime config fetch error:", err?.message || err);
    return json({ success: false, message: err?.message || "Could not load airtime limits" }, 500);
  }
}

async function dataPlans(req: Request) {
  try {
    const appNetId = Number(queryParams(req).get("network")) || 1;
    const provider = await getActiveProvider("data");

    const { data: plans, error } = await getSupabase()
      .from("data_plans")
      .select("*")
      .eq("network_id", appNetId)
      .eq("is_active", true)
      .order("retail_price", { ascending: true });

    if (error) throw error;

    const formattedPlans = (plans || [])
      .map((p: any) => {
        const activeId = planProviderId(p, provider);
        if (!activeId) return null;
        const effPrice = effectiveRetailPrice(p, provider);
        return {
          row_id: p.id,
          id: Number(activeId),
          plan_id: Number(activeId),
          bigi_plan_id: /^\d+$/.test(String(p.bigi_plan_id || "")) ? p.bigi_plan_id : null,
          alrahuz_plan_id: p.alrahuz_plan_id ? Number(p.alrahuz_plan_id) : null,
          network: p.network_id,
          plantype: p.plan_type,
          size: p.volume,
          validity: p.validity,
          amount: effPrice,
          plan_amount: effPrice,
          retail_price: effPrice,
          buy_price: provider === "alrahuz"
            ? (Number(p.alrahuz_buy_price) || p.buy_price)
            : p.buy_price,
          bigi_buy_price: p.buy_price,
          alrahuz_buy_price: p.alrahuz_buy_price,
          alrahuz_retail_price: p.alrahuz_retail_price,
          provider,
        };
      })
      .filter(Boolean);

    return json({ success: true, provider, data: formattedPlans });
  } catch (err: any) {
    console.error("❌ Data plans fetch error:", err?.message || err);
    return json({ success: false, message: err?.message || "Could not load data plans", data: [] }, 500);
  }
}

async function cablePlans(req: Request) {
  try {
    const cableName = getCableCode(queryParams(req).get("cable_name") || queryParams(req).get("provider") || "gotv");
    const provider = await getActiveProvider("cable");
    let plans: unknown;
    if (provider === "alrahuz") {
      const code = alrahuz.cableCode(cableName);
      plans = code == null || code === 4 ? [] : await alrahuz.getCablePlans(cableName);
    } else {
      const response = await bigiClient.get("/api/v2/vtu/cable/plans/?cable_name=" + cableName);
      const data = response.data as any;
      plans = data?.data || (Array.isArray(data) ? data : []);
    }
    return json({ success: true, provider, data: plans });
  } catch (err: any) {
    console.error("❌ Cable plans fetch error:", err?.message || err);
    return json({ success: false, message: err?.message || "Could not load cable plans", data: [] }, 500);
  }
}

async function rechargePinPlans(req: Request) {
  try {
    const provider = await getActiveProvider("recharge_pin");
    let plans: unknown;
    if (provider === "alrahuz") {
      plans = alrahuz.getRechargePinPlans(queryParams(req).get("network") || undefined);
    } else {
      const netId = getNetworkId(queryParams(req).get("network"));
      const response = await bigiClient.get("/api/v2/vtu/recharge-pin/plans/?network=" + netId);
      const data = response.data as any;
      plans = data?.data || (Array.isArray(data) ? data : []);
    }
    return json({ success: true, provider, data: plans });
  } catch (err: any) {
    console.error("❌ Recharge PIN plans error:", err?.message || err);
    return json({ success: false, message: err?.message || "Could not load recharge PIN plans", data: [] }, 500);
  }
}

async function electricityProviders() {
  try {
    const provider = await getActiveProvider("electricity");
    let data: unknown;
    if (provider === "alrahuz") {
      data = alrahuz.getDiscoList();
    } else {
      const response = await bigiClient.get("/api/v2/bills/electricity/providers/");
      const body = response.data as any;
      data = body?.data?.providers || body?.data || [];
    }
    return json({ success: true, provider, data });
  } catch (err: any) {
    console.error("❌ Electricity providers error:", err?.message || err);
    return json({ success: false, message: err?.message || "Could not load electricity providers", data: [] }, 500);
  }
}

async function resultCheckerPrices() {
  try {
    // NOTE: Alrahuz has no result-checker price endpoint, so prices always come
    // from Bigisub (mirrors the original server).
    const response = await bigiClient.get("/api/v2/bills/result-checker/prices/");
    const body = response.data as any;
    const prices = body?.data?.prices || body?.data || [];
    return json({ success: true, data: prices });
  } catch (err: any) {
    console.error("❌ Result checker prices error:", err?.message || err);
    return json({ success: false, message: err?.message || "Could not load result checker prices", data: [] }, 500);
  }
}

// ---------------------------------------------------------------------------
// PURCHASES
// ---------------------------------------------------------------------------

async function purchaseAirtime(req: Request, body: any) {
  let ctx: PurchaseContext | null = null;
  try {
    const userId = await requestUserId(req);
    if (!userId) return json({ success: false, message: "Authentication required" }, 401);

    const price = Number(body.amount) || 0;
    if (price <= 0) return json({ success: false, message: "Invalid amount" }, 400);

    const phone = normalizePhone(body.phone_number);
    if (!phone) return json({ success: false, message: "Enter a valid 11-digit Nigerian phone number" }, 400);

    const provider = await getActiveProvider("airtime");
    const networkKey = canonicalNetworkName(body.network)?.toLowerCase() || "";
    const minAirtime = minAirtimeForProvider(provider, networkKey);
    if (price < minAirtime) {
      return json({
        success: false,
        message: `Minimum airtime for ${canonicalNetworkName(body.network) || "this network"} on ${provider === "alrahuz" ? "Alrahuzdata" : "Bigisub"} is ₦${minAirtime}.`,
      }, 400);
    }
    const clientRequestId = clientRequestIdFrom(body);
    const txRef = orderRefFor("AIR", clientRequestId);

    const existing = await getExistingOrder(userId, txRef);
    if (existing) return await duplicateOrderResponse(existing, userId);

    const shortfall = await walletShortfallMessage(userId, price);
    if (shortfall) return json({ success: false, message: shortfall }, 400);

    const newBalance = await debitWallet(userId, price);
    if (newBalance === null) {
      return json({ success: false, message: "Could not debit your wallet. Please try again." }, 400);
    }
    ctx = {
      userId,
      price,
      txRef,
      serviceType: "airtime",
      title: `Airtime ₦${price} — ${phone}`,
      recipient: phone,
      providerLabel: canonicalNetworkName(body.network),
      providerName: provider,
      clientRequestId,
      newBalance,
    };

    const started = await startOrder(ctx);
    if (!started.ok) return started.response;

    let response: any;
    if (provider === "alrahuz") {
      response = await alrahuz.buyAirtime({
        network: body.network,
        mobile_number: phone,
        amount: price,
      });
    } else {
      response = (await bigiClient.post("/api/v2/vtu/airtime/purchase/", {
        network: getNetworkId(body.network),
        phone_number: phone,
        amount: String(price),
        airtime_type: "vtu",
        pin: DEFAULT_PIN,
      })).data;
    }
    console.log("📦 AIRTIME raw response (" + provider + "):", JSON.stringify(response));

    const outcome = classifyProviderResponse(response);
    if (outcome === "failed") {
      return await failOrder(
        ctx,
        response,
        bigiErrorMessage(response, provider === "alrahuz"
          ? "Alrahuzdata rejected this purchase"
          : "Bigisub rejected this purchase"),
      );
    }
    if (outcome === "pending" || outcome === "unknown") {
      console.log("⏳ Airtime (" + provider + ") outcome " + outcome + " for user " + userId + " —₦" + price);
      return await pendingOrder(
        ctx,
        response,
        outcome === "pending"
          ? "Your airtime request is being processed. It will deliver shortly."
          : "We could not confirm the delivery yet. It will be verified automatically — contact support with your reference if it does not arrive.",
      );
    }

    console.log("✅ Airtime (" + provider + "): user " + userId + " -₦" + price + " (balance ₦" + newBalance + ")");
    return await successOrder(ctx, response, "Airtime top-up successful");
  } catch (err: any) {
    return await handlePurchaseException(ctx, err, "Airtime");
  }
}

async function purchaseData(req: Request, body: any) {
  let ctx: PurchaseContext | null = null;
  try {
    const userId = await requestUserId(req);
    if (!userId) return json({ success: false, message: "Authentication required" }, 401);

    const targetPlan = body.row_id || body.rowId || body.plan || body.plan_id;
    if (!targetPlan) return json({ success: false, message: "Invalid or missing plan ID" }, 400);

    const phone = normalizePhone(body.phone_number);
    if (!phone) return json({ success: false, message: "Enter a valid 11-digit Nigerian phone number" }, 400);

    const appNet = appNetworkId(body.network);
    if (!appNet) return json({ success: false, message: "Invalid network" }, 400);

    const provider = await getActiveProvider("data");

    // A client that loaded its plan list under a different routing must
    // refresh instead of buying a different bundle under the same number.
    const requestedProvider = body.provider === "alrahuz" || body.provider === "bigisub"
      ? body.provider as ProviderName
      : null;
    if (requestedProvider && requestedProvider !== provider) {
      return json({
        success: false,
        code: "PLAN_REFRESH_REQUIRED",
        message: "Data plans have been updated. Please refresh the list and select the plan again.",
      }, 409);
    }

    const planRow = await findPlanRow(targetPlan, { provider, network: appNet });
    if (!planRow || planRow.is_active === false) {
      return json({ success: false, message: "Data plan not found or unavailable. Please refresh the plan list." }, 400);
    }

    let fulfillProvider: ProviderName = provider;
    let providerPlanId = planProviderId(planRow, provider);
    if (!providerPlanId) {
      const other: ProviderName = provider === "alrahuz" ? "bigisub" : "alrahuz";
      const otherId = planProviderId(planRow, other);
      if (otherId) {
        fulfillProvider = other;
        providerPlanId = otherId;
        console.log(`ℹ️ Plan ${targetPlan} not on ${provider} — falling back to ${other}`);
      }
    }
    if (!providerPlanId) {
      return json({ success: false, message: "Data plan not found or unavailable. Please refresh the plan list." }, 400);
    }

    // Price always comes from the plan row, NEVER from the client body: a
    // client-supplied amount could underpay for a plan whose price is missing.
    const price = effectiveRetailPrice(planRow, fulfillProvider);
    if (!(price > 0)) return json({ success: false, message: "Could not determine plan price. Please refresh the plan list." }, 400);

    const clientRequestId = clientRequestIdFrom(body);
    const txRef = orderRefFor(fulfillProvider === "alrahuz" ? "ALR" : "BIGI", clientRequestId);

    const existing = await getExistingOrder(userId, txRef);
    if (existing) return await duplicateOrderResponse(existing, userId);

    const shortfall = await walletShortfallMessage(userId, price);
    if (shortfall) return json({ success: false, message: shortfall }, 400);

    const newBalance = await debitWallet(userId, price);
    if (newBalance === null) {
      return json({ success: false, message: "Could not debit your wallet. Please try again." }, 400);
    }
    ctx = {
      userId,
      price,
      txRef,
      serviceType: "data",
      title: `${planRow.volume || "Data"} Data — ${phone}`,
      recipient: phone,
      providerLabel: canonicalNetworkName(body.network),
      providerName: fulfillProvider,
      planId: planRow.id,
      providerPlanId,
      clientRequestId,
      newBalance,
    };

    const started = await startOrder(ctx);
    if (!started.ok) return started.response;

    let response: any;
    if (fulfillProvider === "alrahuz") {
      response = await alrahuz.buyData({
        network: body.network,
        mobile_number: phone,
        plan: Number(providerPlanId),
      });
    } else {
      response = (await bigiClient.post("/api/v2/vtu/data/purchase/", {
        network: getNetworkId(body.network),
        plan: Number(providerPlanId),
        phone_number: phone,
        pin: DEFAULT_PIN,
      })).data;
    }
    console.log(`📦 DATA raw response (${fulfillProvider}):`, JSON.stringify(response));

    const outcome = classifyProviderResponse(response);
    if (outcome === "failed") {
      return await failOrder(
        ctx,
        response,
        bigiErrorMessage(response, fulfillProvider === "alrahuz"
          ? "Alrahuzdata rejected this purchase"
          : "Bigisub rejected this purchase"),
      );
    }
    if (outcome === "pending" || outcome === "unknown") {
      console.log("⏳ Data (" + fulfillProvider + ") outcome " + outcome + " for user " + userId + " —₦" + price);
      return await pendingOrder(
        ctx,
        response,
        outcome === "pending"
          ? "Your data request is being processed. It will deliver shortly."
          : "We could not confirm the delivery yet. It will be verified automatically — contact support with your reference if it does not arrive.",
      );
    }

    console.log("✅ Data purchase (" + fulfillProvider + "): user " + userId + " plan " + providerPlanId + " -₦" + price + " (balance ₦" + newBalance + ")");
    return await successOrder(ctx, response, "Data purchase successful");
  } catch (err: any) {
    return await handlePurchaseException(ctx, err, "Data");
  }
}

async function verifyCable(req: Request, body: any) {
  try {
    const userId = await requestUserId(req);
    if (!userId) return json({ success: false, message: "Authentication required" }, 401);

    const provider = getCableCode(body.cable_name || body.provider || "gotv");
    const cardNo = String(body.card_no || body.smartCardNo || "").trim().replace(/\s+/g, "");

    if (!cardNo || cardNo.length < 8) {
      return json({ success: false, message: "Smartcard / IUC number must be at least 8 characters" }, 400);
    }

    const activeProvider = await getActiveProvider("cable");
    let verifyData: any = {};
    if (activeProvider === "alrahuz") {
      const code = alrahuz.cableCode(provider);
      if (code == null || code === 4) {
        return json({ success: false, message: "Cable provider not supported on Alrahuzdata" }, 400);
      }
      const r: any = await alrahuz.validateIUC({ smart_card_number: cardNo, cablename: code });
      verifyData = r?.data || r || {};
    } else {
      const response = await bigiClient.post("/api/v2/vtu/cable/verify/", {
        cable_name: provider,
        card_no: cardNo,
      });
      verifyData = (response.data as any)?.data || {};
    }

    return json({
      success: true,
      message: "Verification successful",
      data: {
        customerName: verifyData.customer_name || verifyData.name || "VERIFIED CUSTOMER",
        currentBouquet: verifyData.current_bouquet || verifyData.bouquet || "",
        cardNumber: verifyData.card_number || cardNo,
        cableProvider: verifyData.cable_provider || provider,
      },
    });
  } catch (err: any) {
    return json({
      success: false,
      message: err?.response?.data?.message || err?.response?.data?.detail || "Customer account not found",
    }, 400);
  }
}

async function purchaseCable(req: Request, body: any) {
  let ctx: PurchaseContext | null = null;
  try {
    const userId = await requestUserId(req);
    if (!userId) return json({ success: false, message: "Authentication required" }, 401);

    const cableType = body.cable_type || body.provider;
    const cardNo = String(body.card_no || body.smartCardNo || "").trim().replace(/\s+/g, "");
    if (!cardNo || cardNo.length < 8) {
      return json({ success: false, message: "Smartcard / IUC number must be at least 8 characters" }, 400);
    }

    const price = Number(body.amount) || 0;
    if (price <= 0) return json({ success: false, message: "Invalid amount" }, 400);

    const activeProvider = await getActiveProvider("cable");

    // Validate provider/plan support BEFORE debiting the wallet.
    let cablenameCode: number | null = null;
    let resolvedPlanId: number | null = null;
    if (activeProvider === "alrahuz") {
      cablenameCode = alrahuz.cableCode(cableType);
      if (cablenameCode == null || cablenameCode === 4) {
        return json({ success: false, message: "Cable provider not supported on Alrahuzdata" }, 400);
      }
      const plan = await alrahuz.resolveCablePlan(cableType, price);
      if (!plan) {
        return json({
          success: false,
          message: "Cable plan not found on Alrahuzdata — please refresh the plan list or contact support.",
        }, 400);
      }
      resolvedPlanId = Number((plan as any).id);
    }

    const clientRequestId = clientRequestIdFrom(body);
    const txRef = orderRefFor("CBL", clientRequestId);

    const existing = await getExistingOrder(userId, txRef);
    if (existing) return await duplicateOrderResponse(existing, userId);

    const shortfall = await walletShortfallMessage(userId, price);
    if (shortfall) return json({ success: false, message: shortfall }, 400);

    const newBalance = await debitWallet(userId, price);
    if (newBalance === null) {
      return json({ success: false, message: "Could not debit your wallet. Please try again." }, 400);
    }
    ctx = {
      userId,
      price,
      txRef,
      serviceType: "cable",
      title: `Cable TV — ${cableDisplayName(cableType)} — ${cardNo}`,
      recipient: cardNo,
      providerLabel: cableDisplayName(cableType),
      providerName: activeProvider,
      providerPlanId: resolvedPlanId,
      clientRequestId,
      newBalance,
    };

    const started = await startOrder(ctx);
    if (!started.ok) return started.response;

    let response: any;
    if (activeProvider === "alrahuz") {
      response = await alrahuz.buyCable({
        cablename: cablenameCode as number,
        cableplan: resolvedPlanId as number,
        smart_card_number: cardNo,
      });
    } else {
      response = (await bigiClient.post("/api/v2/vtu/cable/purchase/", {
        cable_type: getCableCode(cableType),
        card_no: cardNo,
        phone_number: String(body.phone_number || "").trim(),
        amount: price,
        Customer: String(body.Customer || body.customerName || "").trim(),
        pin: DEFAULT_PIN,
      })).data;
    }
    console.log("📦 CABLE raw response (" + activeProvider + "):", JSON.stringify(response));

    const outcome = classifyProviderResponse(response);
    if (outcome === "failed") {
      return await failOrder(
        ctx,
        response,
        bigiErrorMessage(response, activeProvider === "alrahuz"
          ? "Alrahuzdata rejected this purchase"
          : "Bigisub rejected this purchase"),
      );
    }
    if (outcome === "pending" || outcome === "unknown") {
      console.log("⏳ Cable (" + activeProvider + ") outcome " + outcome + " for user " + userId + " —₦" + price);
      return await pendingOrder(
        ctx,
        response,
        outcome === "pending"
          ? "Your cable subscription is being processed. It will deliver shortly."
          : "We could not confirm the delivery yet. It will be verified automatically — contact support with your reference if it does not arrive.",
      );
    }

    console.log("✅ Cable (" + activeProvider + "): user " + userId + " -₦" + price + " (balance ₦" + newBalance + ")");
    return await successOrder(ctx, response, "Cable subscription successful");
  } catch (err: any) {
    return await handlePurchaseException(ctx, err, "Cable");
  }
}

async function purchaseRechargePin(req: Request, body: any) {
  let ctx: PurchaseContext | null = null;
  try {
    const userId = await requestUserId(req);
    if (!userId) return json({ success: false, message: "Authentication required" }, 401);

    const numericPlanId = Number(body.plan);
    const qty = Number(body.quantity) || 1;
    if (!body.plan || isNaN(numericPlanId)) {
      return json({ success: false, message: "Invalid or missing plan ID" }, 400);
    }
    if (qty < 1 || qty > 5) {
      return json({ success: false, message: "Quantity must be between 1 and 5" }, 400);
    }

    const activeProvider = await getActiveProvider("recharge_pin");

    let unitPrice: number | null = null;
    if (activeProvider === "alrahuz") {
      unitPrice = alrahuz.resolveRechargePinAmount(body.network, numericPlanId);
    } else {
      const netId = getNetworkId(body.network);
      const plansRes = await bigiClient.get("/api/v2/vtu/recharge-pin/plans/?network=" + netId);
      const data = plansRes.data as any;
      const plans = data?.data || (Array.isArray(data) ? data : []);
      const planInfo = plans.find((p: any) => Number(p.id) === numericPlanId);
      unitPrice = Number(planInfo?.regular_price || planInfo?.corporate_price || 0);
    }
    const price = (unitPrice || 0) * qty;
    if (price <= 0) return json({ success: false, message: "Could not determine plan price" }, 400);

    const clientRequestId = clientRequestIdFrom(body);
    const txRef = orderRefFor("PIN", clientRequestId);

    const existing = await getExistingOrder(userId, txRef);
    if (existing) return await duplicateOrderResponse(existing, userId);

    const shortfall = await walletShortfallMessage(userId, price);
    if (shortfall) return json({ success: false, message: shortfall }, 400);

    const newBalance = await debitWallet(userId, price);
    if (newBalance === null) {
      return json({ success: false, message: "Could not debit your wallet. Please try again." }, 400);
    }
    ctx = {
      userId,
      price,
      txRef,
      serviceType: "recharge_pin",
      title: `Recharge PINs x${qty} — ${String(body.network || "").toUpperCase()}`,
      recipient: String(body.network || "").trim(),
      providerLabel: canonicalNetworkName(body.network),
      providerName: activeProvider,
      providerPlanId: numericPlanId,
      clientRequestId,
      newBalance,
    };

    const started = await startOrder(ctx);
    if (!started.ok) return started.response;

    let response: any;
    if (activeProvider === "alrahuz") {
      response = await alrahuz.buyRechargePin({
        network: body.network,
        network_amount: numericPlanId,
        quantity: qty,
        name_on_card: String(body.name_on_card || body.card_name || "").trim(),
      });
    } else {
      response = (await bigiClient.post("/api/v2/vtu/recharge-pin/purchase/", {
        network: getNetworkId(body.network),
        plan: numericPlanId,
        quantity: qty,
        card_name: String(body.card_name || "").trim(),
        name_on_card: String(body.name_on_card || "").trim(),
        pin: DEFAULT_PIN,
      })).data;
    }
    console.log("📦 RECHARGE PIN raw response (" + activeProvider + "):", JSON.stringify(response));

    const outcome = classifyProviderResponse(response);
    if (outcome === "failed") {
      return await failOrder(
        ctx,
        response,
        bigiErrorMessage(response, activeProvider === "alrahuz"
          ? "Alrahuzdata rejected this purchase"
          : "Bigisub rejected this purchase"),
      );
    }
    if (outcome === "pending" || outcome === "unknown") {
      console.log("⏳ Recharge PIN (" + activeProvider + ") outcome " + outcome + " for user " + userId + " —₦" + price);
      return await pendingOrder(
        ctx,
        response,
        outcome === "pending"
          ? "Your recharge PINs are being processed. They will deliver shortly."
          : "We could not confirm the delivery yet. It will be verified automatically — contact support with your reference if it does not arrive.",
      );
    }

    console.log("✅ Recharge PIN (" + activeProvider + "): user " + userId + " -₦" + price + " (balance ₦" + newBalance + ")");
    return await successOrder(ctx, response, "Recharge PINs generated");
  } catch (err: any) {
    return await handlePurchaseException(ctx, err, "Recharge PIN");
  }
}

async function verifyElectricity(req: Request, body: any) {
  try {
    const userId = await requestUserId(req);
    if (!userId) return json({ success: false, message: "Authentication required" }, 401);

    const { company, meter_no, meter_type } = body;
    const activeProvider = await getActiveProvider("electricity");
    let verifyData: any = {};
    if (activeProvider === "alrahuz") {
      const discoId = alrahuz.discoIdForCode(company);
      if (discoId == null) {
        return json({ success: false, message: "Electricity provider not supported on Alrahuzdata" }, 400);
      }
      const r: any = await alrahuz.validateMeter({
        meternumber: String(meter_no).trim(),
        disconame: discoId,
        mtype: alrahuz.meterTypeCode(meter_type),
      });
      verifyData = r?.data || r || {};
    } else {
      const response = await bigiClient.post("/api/v2/bills/electricity/verify/", {
        company: String(company).trim(),
        meter_no: String(meter_no).trim(),
        meter_type: String(meter_type || "prepaid").trim(),
      });
      verifyData = (response.data as any)?.data || {};
    }
    return json({
      success: true,
      message: "Meter verified",
      data: {
        customerName: verifyData.customer_name || verifyData.name || "VERIFIED CUSTOMER",
        customerAddress: verifyData.customer_address || verifyData.address || "",
        meterNumber: verifyData.meter_number || meter_no,
      },
    });
  } catch (err: any) {
    return json({
      success: false,
      message: err?.response?.data?.message || err?.response?.data?.detail || "Electricity meter verification failed",
    }, 400);
  }
}

async function payElectricity(req: Request, body: any) {
  let ctx: PurchaseContext | null = null;
  try {
    const userId = await requestUserId(req);
    if (!userId) return json({ success: false, message: "Authentication required" }, 401);

    const { company, meter_no, meter_type, phone_number, amount, Customer_name, customerName } = body;
    const price = Number(amount) || 0;
    if (price <= 0) return json({ success: false, message: "Invalid amount" }, 400);

    const meterNo = String(meter_no || "").trim();
    if (!meterNo) return json({ success: false, message: "Meter number is required" }, 400);

    const activeProvider = await getActiveProvider("electricity");
    let discoId: number | null = null;
    if (activeProvider === "alrahuz") {
      discoId = alrahuz.discoIdForCode(company);
      if (discoId == null) {
        return json({ success: false, message: "Electricity provider not supported on Alrahuzdata" }, 400);
      }
    }

    const clientRequestId = clientRequestIdFrom(body);
    const txRef = orderRefFor("ELEC", clientRequestId);

    const existing = await getExistingOrder(userId, txRef);
    if (existing) return await duplicateOrderResponse(existing, userId);

    const shortfall = await walletShortfallMessage(userId, price);
    if (shortfall) return json({ success: false, message: shortfall }, 400);

    const newBalance = await debitWallet(userId, price);
    if (newBalance === null) {
      return json({ success: false, message: "Could not debit your wallet. Please try again." }, 400);
    }
    ctx = {
      userId,
      price,
      txRef,
      serviceType: "electricity",
      title: `Electricity — ${String(company).trim().toUpperCase()} — ${meterNo}`,
      recipient: meterNo,
      providerLabel: String(company).trim().toUpperCase(),
      providerName: activeProvider,
      clientRequestId,
      newBalance,
    };

    const started = await startOrder(ctx);
    if (!started.ok) return started.response;

    let response: any;
    if (activeProvider === "alrahuz") {
      response = await alrahuz.buyElectricity({
        disco_name: discoId as number,
        amount: price,
        meter_number: meterNo,
        MeterType: alrahuz.meterTypeCode(meter_type),
      });
    } else {
      response = (await bigiClient.post("/api/v2/bills/electricity/pay/", {
        company: String(company).trim(),
        meter_no: meterNo,
        meter_type: String(meter_type || "prepaid").trim(),
        phone_number: String(phone_number || "").trim(),
        amount: price,
        Customer_name: String(Customer_name || customerName || "").trim(),
        pin: DEFAULT_PIN,
      })).data;
    }
    console.log("📦 ELECTRICITY raw response (" + activeProvider + "):", JSON.stringify(response));

    const outcome = classifyProviderResponse(response);
    if (outcome === "failed") {
      return await failOrder(
        ctx,
        response,
        bigiErrorMessage(response, activeProvider === "alrahuz"
          ? "Alrahuzdata rejected this payment"
          : "Bigisub rejected this payment"),
      );
    }
    if (outcome === "pending" || outcome === "unknown") {
      console.log("⏳ Electricity (" + activeProvider + ") outcome " + outcome + " for user " + userId + " —₦" + price);
      return await pendingOrder(
        ctx,
        response,
        outcome === "pending"
          ? "Your electricity payment is being processed. It will deliver shortly."
          : "We could not confirm the delivery yet. It will be verified automatically — contact support with your reference if it does not arrive.",
      );
    }

    console.log("✅ Electricity (" + activeProvider + "): user " + userId + " -₦" + price + " (balance ₦" + newBalance + ")");
    const token = response?.data?.token || response?.token || null;
    return await successOrder(ctx, response, "Electricity bill paid", { token });
  } catch (err: any) {
    return await handlePurchaseException(ctx, err, "Electricity");
  }
}

async function purchaseResultChecker(req: Request, body: any) {
  let ctx: PurchaseContext | null = null;
  try {
    const userId = await requestUserId(req);
    if (!userId) return json({ success: false, message: "Authentication required" }, 401);

    const { exam, quantity, pin_code } = body;
    const qty = Number(quantity) || 1;
    if (!exam) return json({ success: false, message: "Exam type is required" }, 400);
    if (qty < 1 || qty > 5) return json({ success: false, message: "Quantity must be between 1 and 5" }, 400);

    // Charging is sourced from Bigisub's price list, so we can only fulfil via
    // Bigisub. If routing is switched to Alrahuz (no price API), fail closed
    // with a clear message instead of charging a price we cannot verify.
    const activeProvider = await getActiveProvider("epin");
    if (activeProvider === "alrahuz") {
      return json(
        { success: false, message: "Result checker is temporarily unavailable. Please try again later." },
        503,
      );
    }

    // Price always from Bigisub (Alrahuz has no price endpoint) — mirrors original.
    const pricesRes = await bigiClient.get("/api/v2/bills/result-checker/prices/");
    const data = pricesRes.data as any;
    const prices = data?.data?.prices || data?.data || [];
    const examInfo = prices.find((p: any) => String(p.code || p.exam || "").toLowerCase() === String(exam).toLowerCase());
    const unitPrice = Number(examInfo?.amount || examInfo?.plan_amount || 0);
    const price = unitPrice * qty;
    if (price <= 0) return json({ success: false, message: "Could not determine exam price" }, 400);

    const clientRequestId = clientRequestIdFrom(body);
    const txRef = orderRefFor("EPIN", clientRequestId);

    const existing = await getExistingOrder(userId, txRef);
    if (existing) return await duplicateOrderResponse(existing, userId);

    const shortfall = await walletShortfallMessage(userId, price);
    if (shortfall) return json({ success: false, message: shortfall }, 400);

    const newBalance = await debitWallet(userId, price);
    if (newBalance === null) {
      return json({ success: false, message: "Could not debit your wallet. Please try again." }, 400);
    }
    ctx = {
      userId,
      price,
      txRef,
      serviceType: "exam_pin",
      title: `Exam PIN (${String(exam).trim()}) x${qty}`,
      recipient: String(exam).trim(),
      providerLabel: null,
      providerName: activeProvider,
      clientRequestId,
      newBalance,
    };

    const started = await startOrder(ctx);
    if (!started.ok) return started.response;

    // Only Bigisub can fulfil result-checker purchases (its prices are the
    // ones we charge; Alrahuz has no price API — guarded above).
    const response: any = (await bigiClient.post("/api/v2/bills/result-checker/purchase/", {
      exam: String(exam).trim(),
      quantity: qty,
      pin_code: String(pin_code || DEFAULT_PIN).trim(),
    })).data;
    console.log("📦 EXAM PIN raw response (bigisub):", JSON.stringify(response));

    const outcome = classifyProviderResponse(response);
    if (outcome === "failed") {
      return await failOrder(
        ctx,
        response,
        bigiErrorMessage(response, "Bigisub rejected this purchase"),
      );
    }
    if (outcome === "pending" || outcome === "unknown") {
      console.log("⏳ Exam PIN (bigisub) outcome " + outcome + " for user " + userId + " —₦" + price);
      return await pendingOrder(
        ctx,
        response,
        outcome === "pending"
          ? "Your exam PINs are being processed. They will deliver shortly."
          : "We could not confirm the delivery yet. It will be verified automatically — contact support with your reference if it does not arrive.",
      );
    }

    console.log("✅ Exam PIN (bigisub): user " + userId + " -₦" + price + " (balance ₦" + newBalance + ")");
    const rawData = response?.data;
    const pins = response?.pins || rawData?.pins || (Array.isArray(rawData) ? rawData : []);
    return await successOrder(ctx, response, "Exam PINs generated", { pins });
  } catch (err: any) {
    return await handlePurchaseException(ctx, err, "Exam PIN");
  }
}
