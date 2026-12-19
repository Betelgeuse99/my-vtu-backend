// Shared business helpers â€” faithful ports of the pure/DB helpers from the
// Node Express server (server.js), so edge functions behave identically.

import { getSupabase } from "./supabase.ts";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Bigisub network id from an app slug/id (1=MTN, 2=AIRTEL, 3=GLO, 4=9MOBILE app registry). */
export function getNetworkId(net: string | number | undefined | null): number {
  const map: Record<string, number> = {
    "1": 1, "mtn": 1,
    "2": 3, "glo": 2,
    "3": 2, "airtel": 3,
    "4": 4, "9mobile": 4, "eti": 4,
  };
  return map[String(net || "").toLowerCase().trim()] || 1;
}

/** Canonical carrier ("MTN"/"GLO"/"AIRTEL"/"9MOBILE") for transactions.provider. */
export function canonicalNetworkName(net: string | number | undefined | null): string | null {
  const map: Record<string, string> = {
    "1": "MTN", "mtn": "MTN",
    "2": "AIRTEL", "airtel": "AIRTEL",
    "3": "GLO", "glo": "GLO",
    "4": "9MOBILE", "9mobile": "9MOBILE", "eti": "9MOBILE",
  };
  return map[String(net || "").toLowerCase().trim()] || null;
}

export function getCableCode(provider: string | undefined | null): string {
  const clean = String(provider || "").toLowerCase().trim();
  if (clean.includes("gotv")) return "gotv";
  if (clean.includes("dstv")) return "dstv";
  if (clean.includes("star")) return "startimes";
  if (clean.includes("show")) return "showmax";
  return clean;
}

export function cableDisplayName(provider: string | undefined | null): string {
  const clean = String(provider || "").toLowerCase().trim();
  if (clean.includes("gotv")) return "GOTV";
  if (clean.includes("dstv")) return "DSTV";
  if (clean.includes("star")) return "STARTIMES";
  if (clean.includes("show")) return "SHOWMAX";
  return String(provider || "").trim().toUpperCase();
}

export function formatLocalPhone(phone: string | number | undefined | null): string {
  let clean = String(phone || "").replace(/[^0-9]/g, "");
  if (clean.startsWith("234") && clean.length > 10) clean = "0" + clean.slice(3);
  else if (clean.length === 10 && !clean.startsWith("0")) clean = "0" + clean;
  return clean;
}

export function formatSquadGender(g: string | undefined | null): string {
  const clean = String(g || "").toLowerCase().trim();
  if (clean === "female" || clean === "f" || clean === "2") return "2";
  return "1";
}

export function newTxRef(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(3));
  const hex = Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return `${prefix}-${Date.now()}-${hex}`;
}

/**
 * Active provider for [service] from provider_routing (default bigisub when
 * no routing row exists). A database/network error THROWS instead of silently
 * falling back to bigisub — a transient failure must never route a purchase
 * (and its plan ID / price) to the wrong provider.
 */
export async function getActiveProvider(service: string): Promise<"bigisub" | "alrahuz"> {
  const { data, error } = await getSupabase()
    .from("provider_routing")
    .select("provider")
    .eq("service", service)
    .maybeSingle();
  if (error) {
    console.error("❌ provider_routing lookup failed for " + service + ":", error.message);
    throw new Error("Provider routing is temporarily unavailable. Please try again.");
  }
  return data?.provider === "alrahuz" ? "alrahuz" : "bigisub";
}

/**
 * Minimum airtime amounts (NGN) by active provider and network slug.
 * Alrahuz enforces ₦100 on every network. Bigisub accepts ₦25 on MTN, while
 * Airtel/Glo/9mobile have a ₦50 minimum (sub-₦50 orders get refunded).
 */
export const AIRTIME_MINIMUMS: Record<string, Record<string, number>> = {
  alrahuz: { mtn: 100, airtel: 100, glo: 100, "9mobile": 100 },
  bigisub: { mtn: 25, airtel: 50, glo: 50, "9mobile": 50 },
};

export function airtimeMinimumsForProvider(provider: string): Record<string, number> {
  return { ...(AIRTIME_MINIMUMS[provider] || AIRTIME_MINIMUMS.bigisub) };
}

export function minAirtimeForProvider(provider: string, network?: string | null): number {
  const table = AIRTIME_MINIMUMS[provider] || AIRTIME_MINIMUMS.bigisub;
  const key = String(network || "").trim().toLowerCase();
  if (key && table[key]) return table[key];
  // Provider floor (lowest network minimum) when no network was supplied.
  return Math.min(...Object.values(table));
}

export function effectiveRetailPrice(planRow: any, provider: string): number {
  if (provider === "alrahuz") {
    const override = Number(planRow.alrahuz_retail_price);
    if (override > 0) return override;
  }
  return Number(planRow.retail_price || 0);
}

/**
 * Resolves a plan ref (data_plans UUID | active-provider numeric id | legacy
 * other-provider id) to the data_plans row.
 *
 * IMPORTANT: provider numeric IDs collide across providers (Alrahuz plan 219
 * and Bigisub plan 219 are different bundles, sometimes on the same network).
 * So when [provider] is known we ALWAYS resolve the active provider's own
 * column first and only then try the other column. Prefer passing the
 * `row_id` UUID from /vtu/data/plans — that is unambiguous.
 */
export async function findPlanRow(
  planRef: string | number,
  opts: { provider?: "bigisub" | "alrahuz"; network?: string | number | null } = {},
): Promise<any | null> {
  const ref = String(planRef).trim();
  if (!ref) return null;
  const supabase = getSupabase();
  if (UUID_RE.test(ref)) {
    const { data, error } = await supabase.from("data_plans").select("*").eq("id", ref).maybeSingle();
    if (error) console.error("findPlanRow(uuid) error:", error.message);
    if (data) return data;
  }

  const netRaw = opts.network === undefined || opts.network === null ? "" : String(opts.network).trim();
  if (!/^\d+$/.test(ref)) return null;

  const columns: Array<"alrahuz_plan_id" | "bigi_plan_id"> = opts.provider === "alrahuz"
    ? ["alrahuz_plan_id", "bigi_plan_id"]
    : opts.provider === "bigisub"
    ? ["bigi_plan_id", "alrahuz_plan_id"]
    : ["alrahuz_plan_id", "bigi_plan_id"];

  // App-registry network id for the DB row (1=MTN, 2=AIRTEL, 3=GLO, 4=9MOBILE).
  // getNetworkId maps into Bigisub's registry, so decode the app id directly.
  const appNet = netRaw
    ? ({ "1": 1, "2": 2, "3": 3, "4": 4, "mtn": 1, "airtel": 2, "glo": 3, "9mobile": 4, "eti": 4 } as Record<string, number>)[netRaw.toLowerCase()] ?? null
    : null;

  for (const col of columns) {
    let q = supabase.from("data_plans").select("*").eq(col, ref);
    if (appNet) q = q.eq("network_id", appNet);
    const { data, error } = await q.maybeSingle();
    if (error) {
      console.error(`findPlanRow(${col}=${ref}) error:`, error.message);
      continue;
    }
    if (data) return data;
  }
  return null;
}

export function planProviderId(planRow: any, provider: string): string | null {
  if (!planRow) return null;
  if (provider === "alrahuz") {
    return planRow.alrahuz_plan_id ? String(planRow.alrahuz_plan_id) : null;
  }
  const id = String(planRow.bigi_plan_id || "");
  return /^\d+$/.test(id) ? id : null;
}

export interface LogTxResult {
  ok: boolean;
  /** True when a row with the same (user_id, reference) already existed / raced in. */
  duplicate?: boolean;
  id?: string;
  error?: string;
}

/** Idempotent write to the transactions ledger (mirrors server.js logTx). */
export async function logTx(args: {
  user_id: string;
  title?: string;
  service_type?: string;
  amount?: number;
  recipient?: string;
  status?: string;
  reference?: string | null;
  provider?: string | null;
  /** Data plan identifier (data_plans row) so admin/app can show which plan. */
  plan_id?: string | number | null;
  /** Full provider response, persisted in the transactions.api_response JSONB column so the
   * app/web can re-render a detailed receipt (electricity token, cable plan,
   * units, raw response, etc.) from transaction history. */
  api_response?: unknown;
}): Promise<LogTxResult> {
  const { user_id, title, service_type, amount, recipient, status, reference, provider, plan_id, api_response } = args;
  const supabase = getSupabase();
  const ref = reference || null;

  // The base row must NEVER reference columns that may not exist yet on the
  // live database (e.g. transactions.api_response / plan_id). If the insert
  // listed them, the whole row would be rejected and the purchase would
  // silently never appear in the ledger. Optional fields are attached in
  // SEPARATE best-effort updates.
  const baseRow: Record<string, unknown> = {
    user_id,
    title: String(title || service_type || "Transaction"),
    service_type,
    amount: Number(amount) || 0,
    recipient: String(recipient || "").trim(),
    status: status || "successful",
    reference: ref,
    provider: provider || null,
  };

  /** Best-effort update of optional columns (ignores missing columns). */
  async function tryAttach(id: string | undefined, patch: Record<string, unknown>): Promise<void> {
    if (!id || Object.keys(patch).length === 0) return;
    try {
      const { error } = await supabase.from("transactions").update(patch).eq("id", id);
      if (error) console.warn("⚠️ transactions optional field not persisted:", error.message);
    } catch (e: any) {
      console.warn("⚠️ transactions optional field update failed:", e?.message || e);
    }
  }

  async function attachOptional(id: string | undefined): Promise<void> {
    if (!id) return;
    if (api_response !== undefined) await tryAttach(id, { api_response });
    if (plan_id !== undefined && plan_id !== null && String(plan_id).trim() !== "") {
      await tryAttach(id, { plan_id: String(plan_id).trim() });
    }
  }

  async function patchStatus(id: string): Promise<{ ok: boolean; error?: string }> {
    const patch: Record<string, unknown> = { status: status || "successful" };
    if (provider) patch.provider = provider;
    if (title) patch.title = String(title);
    if (recipient && String(recipient).trim()) patch.recipient = String(recipient).trim();
    const { error } = await supabase.from("transactions").update(patch).eq("id", id);
    if (error) {
      console.error("❌ transactions status patch failed:", error.message, { id, status: patch.status });
      return { ok: false, error: error.message };
    }
    return { ok: true };
  }

  async function findExisting(): Promise<{ id: string } | null> {
    if (!ref) return null;
    const { data, error } = await supabase
      .from("transactions")
      .select("id")
      .eq("user_id", user_id)
      .eq("reference", ref)
      .maybeSingle();
    if (error) throw error;
    return data || null;
  }

  try {
    const existing = await findExisting();
    if (existing) {
      const patched = await patchStatus(existing.id);
      await attachOptional(existing.id);
      return patched.ok
        ? { ok: true, duplicate: true, id: existing.id }
        : { ok: false, duplicate: true, id: existing.id, error: patched.error };
    }
    const { data: inserted, error } = await supabase
      .from("transactions")
      .insert(baseRow)
      .select("id")
      .maybeSingle();
    if (error) throw error;
    await attachOptional(inserted?.id);
    return { ok: true, id: inserted?.id };
  } catch (err: any) {
    // Unique index on (user_id, reference) means a concurrent request for the
    // SAME order won the race — patch that row instead of failing/duplicating.
    if (ref && err?.code === "23505") {
      try {
        const existing = await findExisting();
        if (existing) {
          const patched = await patchStatus(existing.id);
          await attachOptional(existing.id);
          return patched.ok
            ? { ok: true, duplicate: true, id: existing.id }
            : { ok: false, duplicate: true, id: existing.id, error: patched.error };
        }
      } catch (e2: any) {
        console.error("❌ transactions idempotent-repatch failed:", e2?.message || e2);
        return { ok: false, duplicate: true, error: e2?.message || String(e2) };
      }
    }
    console.error("❌ transactions log failed:", err?.message || err, { ref, service_type, status });
    return { ok: false, error: err?.message || String(err) };
  }
}

export async function ensureWallet(userId: string) {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("wallets")
    .select("balance")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  if (data) return data;
  // Self-heal a missing wallet without a select-then-insert race: concurrent
  // first purchases from the same new user must not fail on a duplicate insert.
  const { error: upsertError } = await supabase
    .from("wallets")
    .upsert({ user_id: userId, balance: 0 }, { onConflict: "user_id", ignoreDuplicates: true });
  if (upsertError) throw upsertError;
  const { data: created, error: readError } = await supabase
    .from("wallets")
    .select("balance")
    .eq("user_id", userId)
    .maybeSingle();
  if (readError) throw readError;
  if (!created) throw new Error("Could not create wallet");
  return created;
}

export async function walletShortfallMessage(userId: string, amount: number): Promise<string | null> {
  const wallet = await ensureWallet(userId);
  const balance = Number(wallet.balance || 0);
  if (balance < amount) {
    return (
      "Insufficient wallet balance â€” you need â‚¦" + amount.toLocaleString() +
      " but your balance is â‚¦" + balance.toLocaleString() +
      ". Please fund your wallet first."
    );
  }
  return null;
}

/** Atomic debit via the debit_wallet RPC. Returns new balance or null. */
export async function debitWallet(userId: string, amount: number): Promise<number | null> {
  const { data, error } = await getSupabase().rpc("debit_wallet", {
    p_user_id: userId,
    p_amount: amount,
  });
  if (error || data === null || data === undefined) {
    console.error("âŒ Wallet debit error:", error?.message || "0 rows updated");
    return null;
  }
  return Number(data);
}

/** Atomic credit via the credit_wallet RPC. Returns new balance or null. */
export async function creditWallet(userId: string, amount: number): Promise<number | null> {
  const { data, error } = await getSupabase().rpc("credit_wallet", {
    p_user_id: userId,
    p_amount: amount,
  });
  if (error || data === null || data === undefined) {
    console.error("âŒ Wallet credit error:", error?.message || "0 rows updated");
    return null;
  }
  return Number(data);
}

/** Resolves the signed-in user from the Authorization bearer token (Supabase JWT). */
export async function getUserFromReq(req: Request): Promise<any | null> {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  const { data, error } = await getSupabase().auth.getUser(token);
  if (error || !data?.user) return null;
  return data.user;
}

export async function requestUserId(req: Request): Promise<string | null> {
  const user = await getUserFromReq(req);
  return user ? user.id : null;
}

export class AdminError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Admin gate â€” returns the admin user or throws AdminError (mirrors requireAdmin). */
export async function requireAdmin(req: Request): Promise<any> {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) throw new AdminError(401, "No token provided");

  const { data, error } = await getSupabase().auth.getUser(token);
  if (error || !data?.user) throw new AdminError(401, "Invalid or expired token");

  const { data: profile } = await getSupabase()
    .from("profiles")
    .select("is_admin, role")
    .eq("id", data.user.id)
    .maybeSingle();

  if (!profile || (profile.is_admin !== true && profile.role !== "admin")) {
    throw new AdminError(403, "Admin access required");
  }
  return data.user;
}

// ---------------------------------------------------------------------------
// Provider response inspection
//
// Only EXPLICIT status signals are trusted: `success` (bool/string), `status`
// (string/number), `status_code`, and a non-empty `error`/`errors` field.
// Free-text fields (`message`, `api_response`, `detail`, `code`) are NEVER
// treated as failure indicators — they only supply the human-readable error
// message via bigiErrorMessage(). If a 2xx provider response carries no
// explicit status signal at all the outcome is "unknown" (kept pending and
// reconciled), never silently assumed successful.
// ---------------------------------------------------------------------------
const SUCCESS_STATUSES = new Set(["success", "successful", "delivered", "completed", "complete", "done", "ok", "1", "true"]);
const FAILURE_STATUSES = new Set(["failed", "fail", "error", "declined", "cancelled", "canceled", "reversed", "refunded", "rejected", "invalid", "0", "false"]);
const PENDING_STATUSES = new Set(["pending", "processing", "queued", "waiting", "in_progress", "in progress", "submitted", "running", "initiated"]);

export type ProviderOutcome = "success" | "failed" | "pending" | "unknown";

function collectProviderSignals(
  node: any,
  depth: number,
  out: { success: boolean; failed: boolean; pending: boolean },
): void {
  if (node === null || node === undefined || depth > 4) return;
  if (Array.isArray(node)) {
    for (const item of node) collectProviderSignals(item, depth + 1, out);
    return;
  }
  if (typeof node !== "object") return;

  for (const key of Object.keys(node)) {
    const lk = key.toLowerCase();
    const v = (node as any)[key];
    if (lk === "success") {
      if (v === false) out.failed = true;
      else if (v === true) out.success = true;
      else if (typeof v === "string") {
        const s = v.trim().toLowerCase();
        if (FAILURE_STATUSES.has(s)) out.failed = true;
        else if (SUCCESS_STATUSES.has(s)) out.success = true;
      }
      continue;
    }
    if (lk === "status" || lk === "order_status" || lk === "orderstatus") {
      if (typeof v === "string") {
        const s = v.trim().toLowerCase();
        if (FAILURE_STATUSES.has(s)) out.failed = true;
        else if (PENDING_STATUSES.has(s)) out.pending = true;
        else if (SUCCESS_STATUSES.has(s)) out.success = true;
      } else if (typeof v === "number") {
        if (v >= 400) out.failed = true;
        else if (v >= 200 && v < 300) out.success = true;
      }
      continue;
    }
    if (lk === "status_code" || lk === "statuscode") {
      const n = Number(v);
      if (Number.isFinite(n)) {
        if (n >= 400) out.failed = true;
        else if (n >= 200 && n < 300) out.success = true;
      }
      continue;
    }
    if (lk === "error") {
      if (typeof v === "string") {
        const s = v.trim().toLowerCase();
        if (s && !["none", "null", "nil", "false", "ok", "success"].includes(s)) out.failed = true;
      } else if (v === true) {
        out.failed = true;
      } else if (v && typeof v === "object") {
        if (Array.isArray(v) ? v.length > 0 : Object.keys(v).length > 0) out.failed = true;
      }
      continue;
    }
    if (lk === "errors" && Array.isArray(v) && v.length > 0) out.failed = true;
  }

  for (const k of ["data", "result"]) {
    const nested = (node as any)[k];
    if (nested && typeof nested === "object") collectProviderSignals(nested, depth + 1, out);
  }
}

/** Classifies a provider purchase response as success / failed / pending / unknown. */
export function classifyProviderResponse(response: any): ProviderOutcome {
  if (response === null || response === undefined) return "unknown";
  if (typeof response === "string") {
    const s = response.trim().toLowerCase();
    if (FAILURE_STATUSES.has(s)) return "failed";
    if (PENDING_STATUSES.has(s)) return "pending";
    if (SUCCESS_STATUSES.has(s)) return "success";
    return "unknown";
  }
  if (typeof response !== "object") return "unknown";
  const out = { success: false, failed: false, pending: false };
  collectProviderSignals(response, 0, out);
  if (out.failed) return "failed";
  if (out.pending) return "pending";
  if (out.success) return "success";
  return "unknown";
}

/** @deprecated use classifyProviderResponse(response) === "failed" */
export function bigiFailed(node: any): boolean {
  return classifyProviderResponse(node) === "failed";
}

/** @deprecated use classifyProviderResponse(response) === "pending" */
export function bigiPending(node: any): boolean {
  return classifyProviderResponse(node) === "pending";
}

export function bigiErrorMessage(data: any, fallback: string): string {
  const pick = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const pickError = (e: unknown): string | null => {
    if (typeof e === "string") return pick(e);
    if (Array.isArray(e)) {
      for (const item of e) {
        const m = pick(item) || pick((item as any)?.message);
        if (m) return m;
      }
      return null;
    }
    return pick((e as any)?.message);
  };
  const from = (node: any): string | null => {
    if (!node || typeof node !== "object") return null;
    return (
      pick(node.message) ||
      pick(node.detail) ||
      pick(node.api_response) ||
      pickError(node.error) ||
      pick(node.data?.message) ||
      pick(node.data?.detail) ||
      pick(node.data?.api_response) ||
      pickError(node.data?.error)
    );
  };
  if (Array.isArray(data)) {
    for (const item of data) {
      const m = from(item);
      if (m) return m;
    }
  }
  return from(data) || fallback;
}
