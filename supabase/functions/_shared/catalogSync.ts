// Shared data-catalog sync for Edge Functions.
// Deno port of services/data_plan_sync.js — keeps the exact same invariants:
//   - every live Alrahuz plan owns a dedicated row (alrahuz_plan_id)
//   - every live Bigisub plan owns a dedicated row (numeric bigi_plan_id)
//   - rows are never shared across providers
//   - cost + metadata are refreshed from the live provider catalogs
//   - selling price = live cost + markup (default 15%), rounded UP to ₦5
//   - removed provider plans are cleared + deactivated, and revived if restored
//   - both providers are fetched & validated BEFORE any DB write

import { getSupabase } from "./supabase.ts";
import { bigiClient } from "./providers/bigisub.ts";
import * as alrahuz from "./providers/alrahuz.ts";

const APP_NETWORK_NAMES: Record<number, string> = { 1: "MTN", 2: "AIRTEL", 3: "GLO", 4: "9MOBILE" };

// Alrahuz network ids (1=MTN, 2=GLO, 3=9MOBILE, 4=AIRTEL) -> app/DB ids.
const ALRAHUZ_NET_TO_APP: Record<number, number> = { 1: 1, 2: 3, 3: 4, 4: 2 };

// App/DB ids -> Bigisub API network ids (1=MTN, 2=Airtel, 3=Glo, 4=9mobile).
const BIGISUB_APP_TO_NET: Record<number, number> = { 1: 1, 2: 3, 3: 2, 4: 4 };

const ALR_PREFIX = "ALR-";
const BIGI_RETIRED_PREFIX = "BIGI-RETIRED-";
const NUMERIC_RE = /^\d+$/;

export interface CatalogPlan {
  provider: "alrahuz" | "bigisub";
  appNet: number;
  id: string;
  plantype: string;
  volume: string;
  mb: number;
  validity: string;
  cost: number;
  isActive: boolean;
}

export interface CatalogSyncSummary {
  existingRows: number;
  alrLive: number;
  bigiLive: number;
  activeFinal: number;
  activeAlr: number;
  activeBigi: number;
  sharedFinal: number;
  updates: number;
  inserts: number;
  retirements: number;
  priceChanges: number;
  costChanges: number;
  metaFixes: number;
  markupPct: number;
  roundTo: number;
}

function pricingConfig() {
  const markupRaw = Deno.env.get("DATA_MARKUP_PCT");
  const roundRaw = Deno.env.get("DATA_PRICE_ROUND_TO");
  const markupPct = markupRaw === undefined || markupRaw === "" ? 15 : Number(markupRaw);
  const roundTo = roundRaw === undefined || roundRaw === "" ? 5 : Number(roundRaw);
  if (!Number.isFinite(markupPct) || markupPct <= 0) throw new Error(`Invalid DATA_MARKUP_PCT: ${markupRaw}`);
  if (!Number.isFinite(roundTo) || roundTo <= 0) throw new Error(`Invalid DATA_PRICE_ROUND_TO: ${roundRaw}`);
  return { markupPct, roundTo };
}

export function calcRetail(cost: number, { markupPct = 15, roundTo = 5 } = {}): number {
  const c = Number(cost);
  if (!(c > 0)) throw new Error(`Invalid cost: ${cost}`);
  const raw = c * (1 + markupPct / 100);
  const rounded = Math.ceil((raw - 1e-9) / roundTo) * roundTo;
  return Math.max(rounded, Math.ceil(c) + roundTo);
}

export function volumeToMb(size: unknown): number | null {
  const m = String(size || "").trim().match(/^([\d.]+)\s*(GB|MB|KB)$/i);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = m[2].toUpperCase();
  if (unit === "GB") return Math.round(n * 1000);
  if (unit === "MB") return Math.round(n);
  return Math.max(1, Math.round(n / 1000));
}

export function formatVolume(mb: number): string {
  if (!(mb > 0)) throw new Error(`Invalid volume: ${mb}`);
  if (mb >= 1000) {
    const gb = Math.round((mb / 1000) * 1000) / 1000;
    return `${gb}GB`;
  }
  return `${Math.round(mb)}MB`;
}

function bigisubVolumeToMb(p: any): number | null {
  const rawSize = String(p?.size ?? "").trim();
  const unit = String(p?.plan_volume || "").trim().toUpperCase();
  if (/^[\d.]+\s*(GB|MB|KB)$/i.test(rawSize)) return volumeToMb(rawSize);
  if (/^[\d.]+$/.test(rawSize) && /^(GB|MB|KB)$/.test(unit)) return volumeToMb(rawSize + unit);
  return volumeToMb(String(p?.plan_volume || "").trim());
}

function normalizeType(t: unknown): string {
  return String(t || "SME").trim().toUpperCase() || "SME";
}

function normalizeValidity(v: unknown): string {
  const s = String(v || "").trim().replace(/\s+/g, " ");
  return (s || "30 DAYS").slice(0, 50);
}

function bigisubCost(p: any): number {
  return Number(p?.corporate_amount ?? p?.amount ?? 0);
}

function ensureUniqueProviderIds(plans: CatalogPlan[], label: string): void {
  const seen = new Set<string>();
  for (const p of plans) {
    const key = `${p.appNet}:${p.id}`;
    if (seen.has(key)) throw new Error(`${label} returned duplicate plan #${p.id}`);
    seen.add(key);
  }
}

async function fetchAlrahuzPlans(): Promise<CatalogPlan[]> {
  const plans: CatalogPlan[] = [];
  // Sequential: reuses the website session cache from the first network.
  for (const [alraNetStr, appNet] of Object.entries(ALRAHUZ_NET_TO_APP)) {
    const alraNet = Number(alraNetStr);
    const raw = await alrahuz.getDataPlans(alraNet);
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new Error(`Alrahuz returned no data plans for network ${alraNet}; aborting.`);
    }
    for (const r of raw as any[]) {
      const id = String(r?.id || "").trim();
      const cost = Number(r?.amount);
      const mb = volumeToMb(r?.size);
      if (!NUMERIC_RE.test(id)) throw new Error(`Alrahuz returned an invalid plan id: ${id}`);
      if (!(cost > 0)) throw new Error(`Alrahuz plan #${id} has invalid cost: ${r?.amount}`);
      if (!(mb && mb > 0)) throw new Error(`Alrahuz plan #${id} has invalid volume: ${r?.size}`);
      plans.push({
        provider: "alrahuz",
        appNet,
        id,
        plantype: normalizeType(r.plantype),
        volume: formatVolume(mb),
        mb,
        validity: normalizeValidity(r.validity),
        cost,
        isActive: true,
      });
    }
  }
  ensureUniqueProviderIds(plans, "Alrahuz");
  return plans;
}

async function fetchBigisubPlans(): Promise<CatalogPlan[]> {
  const results = await Promise.all([1, 2, 3, 4].map(async (appNet) => {
    const res = await bigiClient.get(
      `/api/v2/vtu/data/plans/?network=${BIGISUB_APP_TO_NET[appNet]}`,
      { timeoutMs: 30000 },
    );
    const body: any = res.data;
    const raw = body?.data || (Array.isArray(body) ? body : []);
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new Error(`Bigisub returned no data plans for ${APP_NETWORK_NAMES[appNet]}; aborting.`);
    }
    return { appNet, raw };
  }));

  const plans: CatalogPlan[] = [];
  for (const { appNet, raw } of results) {
    for (const p of raw as any[]) {
      const id = String(p?.id || "").trim();
      const cost = bigisubCost(p);
      const mb = bigisubVolumeToMb(p);
      if (!NUMERIC_RE.test(id)) throw new Error(`Bigisub returned an invalid plan id: ${id}`);
      if (!(cost > 0)) throw new Error(`Bigisub plan #${id} has invalid cost: ${cost}`);
      if (!(mb && mb > 0)) throw new Error(`Bigisub plan #${id} has invalid volume: ${p?.size} ${p?.plan_volume || ""}`);
      plans.push({
        provider: "bigisub",
        appNet,
        id,
        plantype: normalizeType(p.plantype),
        volume: formatVolume(mb),
        mb,
        validity: normalizeValidity(p.validity),
        cost,
        isActive: p.plan_disabled !== true,
      });
    }
  }
  ensureUniqueProviderIds(plans, "Bigisub");
  return plans;
}

function desiredFields(plan: CatalogPlan, pricing: { markupPct: number; roundTo: number }): Record<string, unknown> {
  const retail = calcRetail(plan.cost, pricing);
  if (plan.provider === "alrahuz") {
    return {
      network_id: plan.appNet,
      plan_type: plan.plantype,
      volume: plan.volume,
      validity: plan.validity,
      buy_price: plan.cost,
      retail_price: retail,
      is_active: true,
      alrahuz_plan_id: plan.id,
      alrahuz_buy_price: plan.cost,
      alrahuz_retail_price: retail,
    };
  }
  return {
    network_id: plan.appNet,
    plan_type: plan.plantype,
    volume: plan.volume,
    validity: plan.validity,
    buy_price: plan.cost,
    retail_price: retail,
    is_active: plan.isActive,
    alrahuz_plan_id: null,
    alrahuz_buy_price: null,
    alrahuz_retail_price: null,
  };
}

function isRetiredBigiKeyFor(key: unknown, bigiId: string): boolean {
  const s = String(key || "");
  return s === BIGI_RETIRED_PREFIX + bigiId || s.startsWith(BIGI_RETIRED_PREFIX + bigiId + "-");
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  if (typeof a === "number" || typeof b === "number") return Number(a) === Number(b);
  return String(a) === String(b);
}

function diffPatch(current: any, desired: Record<string, unknown>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(desired)) {
    if (!sameValue(current[key], value)) patch[key] = value;
  }
  return patch;
}

interface SyncOp {
  type: "update" | "insert";
  row?: any;
  tempId?: string;
  plan: CatalogPlan | null;
  provider: "alrahuz" | "bigisub" | null;
  desired: Record<string, unknown>;
  patch?: Record<string, unknown>;
  retirement?: boolean;
}

function buildOps(
  existingRows: any[],
  alrPlans: CatalogPlan[],
  bigiPlans: CatalogPlan[],
  pricing: { markupPct: number; roundTo: number },
): { ops: SyncOp[]; summary: CatalogSyncSummary } {
  const rows = existingRows.map((r) => ({ ...r }));
  const finalKeyByRowId = new Map<string, string>(rows.map((r) => [r.id, String(r.bigi_plan_id)]));
  const claimed = new Set<string>();
  const ops: SyncOp[] = [];

  const bigiPlanIds = new Set(bigiPlans.map((p) => p.id));
  const alrPlanIds = new Set(alrPlans.map((p) => p.id));

  function uniqueKey(preferred: string, tempId: string, freeKeys: string[] = []): string {
    const used = new Set(finalKeyByRowId.values());
    for (const k of freeKeys) used.delete(k);
    if (!used.has(preferred)) return preferred;
    const suffixBase = `${preferred}-${String(tempId).slice(0, 8)}`;
    if (!used.has(suffixBase)) return suffixBase;
    let i = 2;
    while (used.has(`${suffixBase}-${i}`)) i++;
    return `${suffixBase}-${i}`;
  }

  function planUpdate(row: any, plan: CatalogPlan, desired: Record<string, unknown>): void {
    const patch = diffPatch(row, desired);
    ops.push({ type: "update", row, plan, provider: plan.provider, desired, patch });
    claimed.add(row.id);
    finalKeyByRowId.set(row.id, String(desired.bigi_plan_id ?? row.bigi_plan_id));
  }

  function planInsert(plan: CatalogPlan, desired: Record<string, unknown>, tempId: string): void {
    ops.push({ type: "insert", tempId, plan, provider: plan.provider, desired });
    claimed.add(tempId);
    finalKeyByRowId.set(tempId, String(desired.bigi_plan_id));
  }

  // Phase 1: Alrahuz plans claim / create their dedicated rows.
  for (const plan of alrPlans) {
    const desired = desiredFields(plan, pricing);
    let row = rows.find((r) => r.alrahuz_plan_id && String(r.alrahuz_plan_id) === plan.id);
    if (!row) {
      row = rows.find((r) =>
        !claimed.has(r.id) &&
        !r.alrahuz_plan_id &&
        r.bigi_plan_id === ALR_PREFIX + plan.id
      );
    }
    if (row && !claimed.has(row.id)) {
      const placeholder = uniqueKey(ALR_PREFIX + plan.id, row.id, [String(row.bigi_plan_id || "")]);
      planUpdate(row, plan, { ...desired, bigi_plan_id: placeholder });
    } else {
      const tempId = `new-alr-${plan.id}`;
      const placeholder = uniqueKey(ALR_PREFIX + plan.id, tempId);
      planInsert(plan, { ...desired, bigi_plan_id: placeholder }, tempId);
    }
  }

  // Phase 2: Bigisub plans claim / create their dedicated rows.
  for (const plan of bigiPlans) {
    const desired = desiredFields(plan, pricing);
    let row = rows.find((r) => !claimed.has(r.id) && String(r.bigi_plan_id || "") === plan.id);
    if (!row) {
      row = rows.find((r) => !claimed.has(r.id) && isRetiredBigiKeyFor(r.bigi_plan_id, plan.id));
    }
    if (row) {
      planUpdate(row, plan, { ...desired, bigi_plan_id: plan.id });
    } else {
      const tempId = `new-bigi-${plan.id}`;
      planInsert(plan, { ...desired, bigi_plan_id: plan.id }, tempId);
    }
  }

  // Phase 3: retire rows no live plan claimed.
  for (const row of rows) {
    if (claimed.has(row.id)) continue;
    const origBigiKey = String(row.bigi_plan_id || "");
    const isLiveBigiId = NUMERIC_RE.test(origBigiKey) && bigiPlanIds.has(origBigiKey);
    const isLiveAlrId = row.alrahuz_plan_id && alrPlanIds.has(String(row.alrahuz_plan_id));
    if (isLiveBigiId || isLiveAlrId) {
      throw new Error(`Internal sync error: live plan on unclaimed row ${row.id}`);
    }
    const patch: Record<string, unknown> = {};
    if (NUMERIC_RE.test(origBigiKey)) {
      patch.bigi_plan_id = uniqueKey(BIGI_RETIRED_PREFIX + origBigiKey, row.id, [origBigiKey]);
    }
    if (row.alrahuz_plan_id !== null || row.alrahuz_buy_price !== null || row.alrahuz_retail_price !== null) {
      patch.alrahuz_plan_id = null;
      patch.alrahuz_buy_price = null;
      patch.alrahuz_retail_price = null;
    }
    if (row.is_active !== false) patch.is_active = false;
    if (Object.keys(patch).length > 0) {
      ops.push({ type: "update", row, plan: null, provider: null, desired: patch, patch, retirement: true });
      claimed.add(row.id);
      if (patch.bigi_plan_id !== undefined) finalKeyByRowId.set(row.id, String(patch.bigi_plan_id));
    }
  }

  const order = { alrahuz: 1, bigisub: 2 } as Record<string, number>;
  const opsOrdered = ops
    .map((op, idx) => ({ op, idx }))
    .sort((a, b) => {
      const ao = a.op.retirement ? 3 : order[a.op.provider || ""] || 4;
      const bo = b.op.retirement ? 3 : order[b.op.provider || ""] || 4;
      return ao - bo || a.idx - b.idx;
    })
    .map((x) => x.op);

  // Simulate final state and validate all invariants before writing.
  const finalRows = rows.map((r) => {
    let merged: any = { ...r };
    for (const op of opsOrdered) {
      if (op.type === "update" && op.row?.id === r.id) merged = { ...merged, ...(op.patch || {}) };
    }
    return merged;
  });
  for (const op of opsOrdered) {
    if (op.type === "insert") finalRows.push({ id: op.tempId, ...op.desired });
  }

  const keySeen = new Set<string>();
  const alrSeen = new Set<string>();
  for (const r of finalRows) {
    const key = String(r.bigi_plan_id || "");
    if (!key) throw new Error(`Catalog sync simulation: row ${r.id} has empty bigi_plan_id`);
    if (keySeen.has(key)) throw new Error(`Catalog sync simulation: duplicate bigi_plan_id ${key}`);
    keySeen.add(key);
    if (r.alrahuz_plan_id) {
      const aid = String(r.alrahuz_plan_id);
      if (alrSeen.has(aid)) throw new Error(`Catalog sync simulation: duplicate alrahuz_plan_id ${aid}`);
      alrSeen.add(aid);
    }
    if (r.alrahuz_plan_id && NUMERIC_RE.test(key)) {
      throw new Error(`Catalog sync simulation: row ${r.id} is still shared across providers`);
    }
    if (r.is_active && !r.alrahuz_plan_id && !NUMERIC_RE.test(key)) {
      throw new Error(`Catalog sync simulation: active row ${r.id} has no provider mapping`);
    }
  }
  for (const plan of alrPlans) {
    const r = finalRows.find((x) => x.alrahuz_plan_id && String(x.alrahuz_plan_id) === plan.id);
    if (!r) throw new Error(`Catalog sync simulation: missing Alrahuz plan ${plan.id}`);
    const retail = Number(r.alrahuz_retail_price);
    if (!(retail > Number(r.alrahuz_buy_price))) throw new Error(`Catalog sync simulation: Alrahuz plan ${plan.id} not profitable`);
    if (retail < calcRetail(plan.cost, pricing)) throw new Error(`Catalog sync simulation: Alrahuz plan ${plan.id} below target markup`);
  }
  for (const plan of bigiPlans) {
    const r = finalRows.find((x) => String(x.bigi_plan_id || "") === plan.id);
    if (!r) throw new Error(`Catalog sync simulation: missing Bigisub plan ${plan.id}`);
    const retail = Number(r.retail_price);
    if (!(retail > Number(r.buy_price))) throw new Error(`Catalog sync simulation: Bigisub plan ${plan.id} not profitable`);
    if (retail < calcRetail(plan.cost, pricing)) throw new Error(`Catalog sync simulation: Bigisub plan ${plan.id} below target markup`);
  }

  const activeFinal = finalRows.filter((r) => r.is_active !== false);
  const updates = opsOrdered.filter((op) => op.type === "update");
  const inserts = opsOrdered.filter((op) => op.type === "insert");
  const retirements = opsOrdered.filter((op) => op.retirement);

  let priceChanges = 0;
  let costChanges = 0;
  let metaFixes = 0;
  for (const op of updates) {
    if (op.retirement || !op.plan) continue;
    const p = op.patch || {};
    const oldRetail = op.provider === "alrahuz"
      ? Number(op.row.alrahuz_retail_price || op.row.retail_price || 0)
      : Number(op.row.retail_price || 0);
    const newRetail = op.provider === "alrahuz" ? Number(op.desired.alrahuz_retail_price) : Number(op.desired.retail_price);
    const oldCost = op.provider === "alrahuz" ? Number(op.row.alrahuz_buy_price || 0) : Number(op.row.buy_price || 0);
    if (oldRetail !== newRetail) priceChanges++;
    if (oldCost !== Number(op.plan.cost)) costChanges++;
    if (p.network_id !== undefined || p.plan_type !== undefined || p.volume !== undefined || p.validity !== undefined) metaFixes++;
  }

  return {
    ops: opsOrdered,
    summary: {
      existingRows: rows.length,
      alrLive: alrPlans.length,
      bigiLive: bigiPlans.length,
      activeFinal: activeFinal.length,
      activeAlr: activeFinal.filter((r) => r.alrahuz_plan_id).length,
      activeBigi: activeFinal.filter((r) => NUMERIC_RE.test(String(r.bigi_plan_id || ""))).length,
      sharedFinal: finalRows.filter((r) => r.alrahuz_plan_id && NUMERIC_RE.test(String(r.bigi_plan_id || ""))).length,
      updates: updates.length,
      inserts: inserts.length,
      retirements: retirements.length,
      priceChanges,
      costChanges,
      metaFixes,
      markupPct: pricing.markupPct,
      roundTo: pricing.roundTo,
    },
  };
}

/** Runs the full sync against the live providers and remote DB. */
export async function runCatalogSync(): Promise<CatalogSyncSummary> {
  const pricing = pricingConfig();
  const supabase = getSupabase();

  const [alrPlans, bigiPlans] = await Promise.all([fetchAlrahuzPlans(), fetchBigisubPlans()]);

  const { data: existingRows, error } = await supabase.from("data_plans").select("*");
  if (error) throw error;

  const { ops, summary } = buildOps(existingRows || [], alrPlans, bigiPlans, pricing);

  const now = new Date().toISOString();
  let updated = 0;
  let inserted = 0;
  for (const op of ops) {
    if (op.type === "update") {
      if (!op.patch || Object.keys(op.patch).length === 0) continue;
      const { error: upErr } = await supabase
        .from("data_plans")
        .update({ ...op.patch, updated_at: now })
        .eq("id", op.row.id);
      if (upErr) throw new Error(`Update failed for row ${op.row.id} (${op.provider || "retire"}): ${upErr.message}`);
      updated++;
    } else if (op.type === "insert") {
      const { error: insErr } = await supabase
        .from("data_plans")
        .insert({ ...op.desired, updated_at: now });
      if (insErr) throw new Error(`Insert failed for ${op.provider} plan #${op.plan?.id}: ${insErr.message}`);
      inserted++;
    }
  }

  // Independent post-write verification.
  const { data: rowsAfter, error: afterErr } = await supabase.from("data_plans").select("*");
  if (afterErr) throw afterErr;
  const active = (rowsAfter || []).filter((r: any) => r.is_active !== false);
  const problems: string[] = [];
  for (const plan of alrPlans) {
    const matches = active.filter((r: any) => r.alrahuz_plan_id && String(r.alrahuz_plan_id) === plan.id);
    if (matches.length !== 1) {
      problems.push(`Alrahuz #${plan.id}: expected 1 active row, found ${matches.length}`);
      continue;
    }
    const r = matches[0];
    const expected = calcRetail(plan.cost, pricing);
    if (Math.abs(Number(r.alrahuz_buy_price) - plan.cost) > 0.001) problems.push(`Alrahuz #${plan.id}: cost mismatch`);
    if (Number(r.alrahuz_retail_price) !== expected) problems.push(`Alrahuz #${plan.id}: retail mismatch`);
    if (r.network_id !== plan.appNet) problems.push(`Alrahuz #${plan.id}: network mismatch`);
    if (r.volume !== plan.volume) problems.push(`Alrahuz #${plan.id}: volume mismatch`);
  }
  for (const plan of bigiPlans) {
    const matches = active.filter((r: any) => String(r.bigi_plan_id || "") === plan.id);
    if (matches.length !== 1) {
      problems.push(`Bigisub #${plan.id}: expected 1 active row, found ${matches.length}`);
      continue;
    }
    const r = matches[0];
    const expected = calcRetail(plan.cost, pricing);
    if (Math.abs(Number(r.buy_price) - plan.cost) > 0.001) problems.push(`Bigisub #${plan.id}: cost mismatch`);
    if (Number(r.retail_price) !== expected) problems.push(`Bigisub #${plan.id}: retail mismatch`);
    if (r.network_id !== plan.appNet) problems.push(`Bigisub #${plan.id}: network mismatch`);
    if (r.volume !== plan.volume) problems.push(`Bigisub #${plan.id}: volume mismatch`);
  }
  for (const r of active) {
    const hasAlr = Boolean(r.alrahuz_plan_id);
    const hasBigi = NUMERIC_RE.test(String(r.bigi_plan_id || ""));
    if (!hasAlr && !hasBigi) problems.push(`Active row ${r.id} has no provider mapping`);
    if (hasAlr && hasBigi) problems.push(`Active row ${r.id} is shared across providers`);
  }
  if (problems.length) {
    throw new Error(`Post-sync verification failed (${problems.length}): ${problems.slice(0, 5).join("; ")}`);
  }

  return {
    ...summary,
    updates: updated,
    inserts: inserted,
  };
}

// ---------------------------------------------------------------------------
// Sync state / lock helpers (catalog_sync_state table + claim_catalog_sync RPC)
// ---------------------------------------------------------------------------

export async function claimCatalogSync(lockSeconds = 120): Promise<boolean> {
  const { data, error } = await getSupabase().rpc("claim_catalog_sync", { p_lock_seconds: lockSeconds });
  if (error) throw new Error(`Could not acquire catalog sync lock: ${error.message}`);
  return data === true;
}

export async function finishCatalogSyncSuccess(summary: CatalogSyncSummary, startedAt: number): Promise<void> {
  const now = new Date().toISOString();
  const { error } = await getSupabase()
    .from("catalog_sync_state")
    .update({
      last_status: "success",
      last_finished_at: now,
      last_success_at: now,
      last_error: null,
      last_duration_ms: Date.now() - startedAt,
      last_summary: summary,
      running_until: null,
      updated_at: now,
    })
    .eq("id", 1);
  if (error) console.error("⚠️ Could not record catalog sync success:", error.message);
}

export async function finishCatalogSyncError(message: string, startedAt: number): Promise<void> {
  const now = new Date().toISOString();
  const { error } = await getSupabase()
    .from("catalog_sync_state")
    .update({
      last_status: "error",
      last_finished_at: now,
      last_error: String(message || "Unknown error").slice(0, 1000),
      last_duration_ms: Date.now() - startedAt,
      running_until: null,
      updated_at: now,
    })
    .eq("id", 1);
  if (error) console.error("⚠️ Could not record catalog sync error:", error.message);
}

export async function getCatalogSyncState(): Promise<Record<string, unknown>> {
  const { data, error } = await getSupabase()
    .from("catalog_sync_state")
    .select("*")
    .eq("id", 1)
    .maybeSingle();
  if (error) throw new Error(`Could not read catalog sync state: ${error.message}`);
  if (!data) return { id: 1, last_status: "never" };
  const lastSuccess = data.last_success_at ? Date.parse(String(data.last_success_at)) : 0;
  const staleAfterMs = 90 * 60 * 1000; // 3 missed 30-minute runs
  return {
    ...data,
    stale: !lastSuccess || Date.now() - lastSuccess > staleAfterMs,
    stale_after_minutes: 90,
  };
}
