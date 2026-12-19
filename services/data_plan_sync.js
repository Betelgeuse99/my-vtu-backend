/**
 * Unified, provider-exclusive data plan catalog sync.
 *
 * Goals:
 *   1. Every live Alrahuz plan owns one data_plans row (alrahuz_plan_id set).
 *      Every live Bigisub plan owns its own row (numeric bigi_plan_id set).
 *      Rows are NEVER shared between providers because the two catalogs use
 *      different plan types/validities/costs that drift independently.
 *   2. Cost and metadata are refreshed from the live provider catalog.
 *   3. Selling price for each row is derived from its OWN provider cost with a
 *      consistent target markup (default 15% on cost, rounded UP to the next
 *      ₦5), so no active plan can sell below cost or at a thin stale margin.
 *   4. Live plans removed by a provider are cleared + deactivated (never
 *      deleted, so historical transactions keep their plan reference). Their
 *      row is revived automatically if the provider restores the plan.
 *
 * Both providers are fetched BEFORE any database mutation. If either fetch
 * fails or returns malformed data, the sync aborts without touching the DB.
 *
 * Usage:
 *   node sync_data_plans.js                 # apply
 *   node sync_data_plans.js --dry-run       # preview only
 *   DATA_MARKUP_PCT=20 node sync_data_plans.js
 *   DATA_PRICE_ROUND_TO=10 node sync_data_plans.js
 */

const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const { createClient } = require("@supabase/supabase-js");
const axios = require("axios");
const alrahuz = require("./alrahuz");

const APP_NETWORK_NAMES = { 1: "MTN", 2: "AIRTEL", 3: "GLO", 4: "9MOBILE" };

// Alrahuz network ids (1=MTN, 2=GLO, 3=9MOBILE, 4=AIRTEL) -> app/DB ids.
const ALRAHUZ_NET_TO_APP = { 1: 1, 2: 3, 3: 4, 4: 2 };

// App/DB ids -> Bigisub API network ids (1=MTN, 2=Airtel, 3=Glo, 4=9mobile).
const BIGISUB_APP_TO_NET = { 1: 1, 2: 3, 3: 2, 4: 4 };

const ALR_PREFIX = "ALR-";
const BIGI_RETIRED_PREFIX = "BIGI-RETIRED-";

const NUMERIC_RE = /^\d+$/;

function clean(str) {
  return String(str || "").trim().replace(/^["']+|["']+$/g, "");
}

function positiveNumber(value, fallback, name) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${name} must be a positive number (got "${value}")`);
  }
  return n;
}

function getPricingConfig(overrides = {}) {
  const markupPct = positiveNumber(
    overrides.markupPct ?? process.env.DATA_MARKUP_PCT,
    15,
    "DATA_MARKUP_PCT"
  );
  const roundTo = positiveNumber(
    overrides.roundTo ?? process.env.DATA_PRICE_ROUND_TO,
    5,
    "DATA_PRICE_ROUND_TO"
  );
  return { markupPct, roundTo };
}

/** Selling price = cost + target markup, rounded UP to a clean naira step. */
function calcRetail(cost, { markupPct = 15, roundTo = 5 } = {}) {
  const c = Number(cost);
  if (!(c > 0)) throw new Error(`Invalid cost: ${cost}`);
  const raw = c * (1 + markupPct / 100);
  // round UP so the realised markup is never below the target
  const rounded = Math.ceil((raw - 1e-9) / roundTo) * roundTo;
  return Math.max(rounded, Math.ceil(c) + roundTo);
}

/** Parse a provider volume like "500MB", "1.5GB", "1000MB" to MB. */
function volumeToMb(size) {
  const m = String(size || "").trim().match(/^([\d.]+)\s*(GB|MB|KB)$/i);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = m[2].toUpperCase();
  if (unit === "GB") return Math.round(n * 1000);
  if (unit === "MB") return Math.round(n);
  return Math.max(1, Math.round(n / 1000));
}

/** Canonical display volume from MB, e.g. 1500 -> "1.5GB", 750 -> "750MB". */
function formatVolume(mb) {
  if (!(mb > 0)) throw new Error(`Invalid volume: ${mb}`);
  if (mb >= 1000) {
    const gb = Math.round((mb / 1000) * 1000) / 1000;
    return `${gb}GB`;
  }
  return `${Math.round(mb)}MB`;
}

/**
 * Bigisub returns e.g. { size: 20, plan_volume: "MB" } or sometimes
 * { size: "1GB" }. Normalise both shapes to MB.
 */
function bigisubVolumeToMb(p) {
  const rawSize = String(p?.size ?? "").trim();
  const unit = String(p?.plan_volume || "").trim().toUpperCase();
  if (/^[\d.]+\s*(GB|MB|KB)$/i.test(rawSize)) return volumeToMb(rawSize);
  if (/^[\d.]+$/.test(rawSize) && /^(GB|MB|KB)$/.test(unit)) {
    return volumeToMb(rawSize + unit);
  }
  return volumeToMb(String(p?.plan_volume || "").trim());
}

function normalizeType(t) {
  return String(t || "SME").trim().toUpperCase() || "SME";
}

function normalizeValidity(v) {
  const s = String(v || "").trim().replace(/\s+/g, " ");
  return (s || "30 DAYS").slice(0, 50);
}

function bigisubCost(p) {
  return Number(p?.corporate_amount ?? p?.amount ?? 0);
}

function createClients() {
  const supabaseUrl = clean(process.env.SUPABASE_URL);
  const supabaseKey = clean(process.env.SUPABASE_SERVICE_ROLE_KEY);
  const bigisubToken = clean(process.env.BIGISUB_TOKEN || process.env.BIGISUB_API_KEY);

  if (!supabaseUrl || !supabaseKey) {
    throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing in .env");
  }
  if (!bigisubToken) {
    throw new Error("BIGISUB_TOKEN / BIGISUB_API_KEY missing in .env");
  }

  return {
    supabase: createClient(supabaseUrl, supabaseKey),
    bigisub: axios.create({
      baseURL: "https://api.bigisub.ng",
      headers: {
        Authorization: "Token " + bigisubToken,
        "Content-Type": "application/json",
      },
      timeout: 30000,
    }),
  };
}

/** Fetch and validate the entire live Alrahuz data catalog (read-only). */
async function fetchAlrahuzPlans() {
  const plans = [];
  for (const [alraNetStr, appNet] of Object.entries(ALRAHUZ_NET_TO_APP)) {
    const alraNet = Number(alraNetStr);
    const raw = await alrahuz.getDataPlans(alraNet);
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new Error(`Alrahuz returned no data plans for network ${alraNet}; aborting.`);
    }
    for (const p of raw) {
      const id = String(p?.id || "").trim();
      const cost = Number(p?.amount);
      const mb = volumeToMb(p?.size);
      if (!NUMERIC_RE.test(id)) throw new Error(`Alrahuz returned an invalid plan id: ${id}`);
      if (!(cost > 0)) throw new Error(`Alrahuz plan #${id} has invalid cost: ${p?.amount}`);
      if (!(mb > 0)) throw new Error(`Alrahuz plan #${id} has invalid volume: ${p?.size}`);
      plans.push({
        provider: "alrahuz",
        appNet,
        id,
        plantype: normalizeType(p.plantype),
        volume: formatVolume(mb),
        mb,
        validity: normalizeValidity(p.validity),
        cost,
        isActive: true,
      });
    }
  }
  ensureUniqueProviderIds(plans, "Alrahuz");
  return plans;
}

/** Fetch and validate the entire live Bigisub data catalog (read-only). */
async function fetchBigisubPlans(bigisub) {
  const plans = [];
  for (const appNet of [1, 2, 3, 4]) {
    const res = await bigisub.get(`/api/v2/vtu/data/plans/?network=${BIGISUB_APP_TO_NET[appNet]}`);
    const raw = res.data?.data || (Array.isArray(res.data) ? res.data : []);
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new Error(
        `Bigisub returned no data plans for ${APP_NETWORK_NAMES[appNet]}; aborting.`
      );
    }
    for (const p of raw) {
      const id = String(p?.id || "").trim();
      const cost = bigisubCost(p);
      const mb = bigisubVolumeToMb(p);
      if (!NUMERIC_RE.test(id)) throw new Error(`Bigisub returned an invalid plan id: ${id}`);
      if (!(cost > 0)) throw new Error(`Bigisub plan #${id} has invalid cost: ${cost}`);
      if (!(mb > 0)) throw new Error(`Bigisub plan #${id} has invalid volume: ${p?.size} ${p?.plan_volume || ""}`);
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

function ensureUniqueProviderIds(plans, label) {
  const seen = new Set();
  for (const p of plans) {
    const key = `${p.appNet}:${p.id}`;
    if (seen.has(key)) throw new Error(`${label} returned duplicate plan #${p.id}`);
    seen.add(key);
  }
}

function desiredFields(plan, pricing) {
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

function isRetiredBigiKeyFor(key, bigiId) {
  const s = String(key || "");
  return s === BIGI_RETIRED_PREFIX + bigiId || s.startsWith(BIGI_RETIRED_PREFIX + bigiId + "-");
}

function sameValue(a, b) {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  if (typeof a === "number" || typeof b === "number") {
    return Number(a) === Number(b);
  }
  return String(a) === String(b);
}

function diffPatch(current, desired) {
  const patch = {};
  for (const [key, value] of Object.entries(desired)) {
    if (!sameValue(current[key], value)) patch[key] = value;
  }
  return patch;
}

/**
 * Builds the complete in-memory migration plan. Pure — no DB writes.
 * Returns { updates, inserts, expectedFinalRows, summary }.
 */
function buildPlan({ existingRows, alrPlans, bigiPlans, pricing }) {
  const rows = existingRows.map((r) => ({ ...r, _existing: true }));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const claimed = new Set();
  const ops = []; // { type: 'update'|'insert', row?, plan, provider, desired, patch?, tempKey }
  const finalKeyByRowId = new Map(rows.map((r) => [r.id, r.bigi_plan_id]));

  const bigiPlanIds = new Set(bigiPlans.map((p) => p.id));
  const alrPlanIds = new Set(alrPlans.map((p) => p.id));

  /**
   * Picks a `bigi_plan_id` value that is free among the planned final keys.
   * `freeKeys` lists keys of the current row that are being replaced/freed by
   * this operation (e.g. a shared row's numeric Bigi ID, or its own old key).
   */
  function uniqueKey(preferred, tempId, freeKeys = []) {
    const used = new Set(finalKeyByRowId.values());
    for (const k of freeKeys) used.delete(k);
    if (!used.has(preferred)) return preferred;
    const suffixBase = `${preferred}-${String(tempId).slice(0, 8)}`;
    if (!used.has(suffixBase)) return suffixBase;
    let i = 2;
    while (used.has(`${suffixBase}-${i}`)) i++;
    return `${suffixBase}-${i}`;
  }

  function planUpdate(row, plan, desired, extra = {}) {
    const merged = { ...desired, ...extra };
    const patch = diffPatch(row, merged);
    ops.push({ type: "update", row, plan, provider: plan.provider, desired: merged, patch });
    claimed.add(row.id);
    finalKeyByRowId.set(row.id, merged.bigi_plan_id);
  }

  function planInsert(plan, desired, tempId) {
    ops.push({ type: "insert", tempId, plan, provider: plan.provider, desired });
    claimed.add(tempId);
    finalKeyByRowId.set(tempId, desired.bigi_plan_id);
  }

  // ---- Phase 1: Alrahuz live plans claim / create their own dedicated rows.
  // Existing Alrahuz IDs are claimed first (keeping their UUIDs); shared rows
  // are split here: the numeric Bigisub mapping is removed so Phase 2 creates
  // a dedicated Bigisub row for it.
  for (const plan of alrPlans) {
    const desired = desiredFields(plan, pricing);
    let row = rows.find((r) => r.alrahuz_plan_id && String(r.alrahuz_plan_id) === plan.id);

    if (!row) {
      // Revive an unclaimed tombstone row left by a previous retirement.
      row = rows.find(
        (r) =>
          !claimed.has(r.id) &&
          !r.alrahuz_plan_id &&
          r.bigi_plan_id === ALR_PREFIX + plan.id
      );
    }

    if (row && !claimed.has(row.id)) {
      // Dedicated key: never leave a numeric Bigi ID on an Alrahuz-owned row.
      // The row's old key is freed (a numeric Bigi ID is picked up by Phase 2).
      const placeholder = uniqueKey(ALR_PREFIX + plan.id, row.id, [row.bigi_plan_id]);
      planUpdate(row, plan, desired, { bigi_plan_id: placeholder });
    } else {
      const tempId = `new-alr-${plan.id}`;
      const placeholder = uniqueKey(ALR_PREFIX + plan.id, tempId);
      planInsert(plan, { ...desired, bigi_plan_id: placeholder }, tempId);
    }
  }

  // ---- Phase 2: Bigisub live plans claim / create their own dedicated rows.
  for (const plan of bigiPlans) {
    const desired = desiredFields(plan, pricing);
    // Prefer an unclaimed row that already carries this numeric ID (Bigisub-only row).
    let row = rows.find(
      (r) => !claimed.has(r.id) && String(r.bigi_plan_id || "") === plan.id
    );
    // Otherwise revive a retired tombstone row for this ID.
    if (!row) {
      row = rows.find(
        (r) =>
          !claimed.has(r.id) &&
          isRetiredBigiKeyFor(r.bigi_plan_id, plan.id)
      );
    }

    if (row) {
      planUpdate(row, plan, desired, { bigi_plan_id: plan.id });
    } else {
      const tempId = `new-bigi-${plan.id}`;
      planInsert(plan, { ...desired, bigi_plan_id: plan.id }, tempId);
    }
  }

  // ---- Phase 3: retire rows that no live provider plan claimed.
  for (const row of rows) {
    if (claimed.has(row.id)) continue;

    const origBigiKey = String(row.bigi_plan_id || "");
    const isLiveBigiId = NUMERIC_RE.test(origBigiKey) && bigiPlanIds.has(origBigiKey);
    const isLiveAlrId = row.alrahuz_plan_id && alrPlanIds.has(String(row.alrahuz_plan_id));
    if (isLiveBigiId || isLiveAlrId) {
      // Should be impossible: every live mapped ID was claimed above.
      throw new Error(`Internal sync error: live plan on unclaimed row ${row.id}`);
    }

    const patch = {};
    if (NUMERIC_RE.test(origBigiKey)) {
      const retiredKey = uniqueKey(BIGI_RETIRED_PREFIX + origBigiKey, row.id, [origBigiKey]);
      patch.bigi_plan_id = retiredKey;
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
      finalKeyByRowId.set(row.id, patch.bigi_plan_id ?? origBigiKey);
    }
  }

  // Keep operations ordered: Alrahuz updates/inserts, then Bigisub updates/inserts,
  // then retirements. This frees numeric Bigi IDs from split shared rows before
  // Phase 2 reuses them.
  const order = { alrahuz: 1, bigisub: 2 };
  const opsOrdered = ops
    .map((op, idx) => ({ op, idx }))
    .sort((a, b) => {
      const ao = a.op.retirement ? 3 : order[a.op.provider] || 4;
      const bo = b.op.retirement ? 3 : order[b.op.provider] || 4;
      return ao - bo || a.idx - b.idx;
    })
    .map((x) => x.op);

  // ---- Simulate final state and validate invariants before any write.
  const finalRows = rows.map((r) => {
    const patch = opsOrdered
      .filter((op) => op.type === "update" && op.row.id === r.id)
      .reduce((acc, op) => ({ ...acc, ...op.patch }), { ...r });
    return patch;
  });
  for (const op of opsOrdered) {
    if (op.type === "insert") {
      finalRows.push({
        id: op.tempId,
        ...op.desired,
        _insert: true,
      });
    }
  }

  // Unique keys
  const keySeen = new Set();
  const alrSeen = new Set();
  for (const r of finalRows) {
    const key = String(r.bigi_plan_id || "");
    if (!key) throw new Error(`Simulation: row ${r.id} has an empty bigi_plan_id`);
    if (keySeen.has(key)) throw new Error(`Simulation: duplicate bigi_plan_id ${key}`);
    keySeen.add(key);
    if (r.alrahuz_plan_id) {
      const aid = String(r.alrahuz_plan_id);
      if (alrSeen.has(aid)) throw new Error(`Simulation: duplicate alrahuz_plan_id ${aid}`);
      alrSeen.add(aid);
    }
    if (r.alrahuz_plan_id && NUMERIC_RE.test(key)) {
      throw new Error(`Simulation: row ${r.id} is still shared across providers`);
    }
    if (r.is_active && !r.alrahuz_plan_id && !NUMERIC_RE.test(key)) {
      throw new Error(`Simulation: active row ${r.id} has no provider mapping`);
    }
  }
  for (const plan of alrPlans) {
    const r = finalRows.find((x) => x.alrahuz_plan_id && String(x.alrahuz_plan_id) === plan.id);
    if (!r) throw new Error(`Simulation: missing Alrahuz plan ${plan.id}`);
    if (!(Number(r.alrahuz_retail_price) > Number(r.alrahuz_buy_price))) {
      throw new Error(`Simulation: Alrahuz plan ${plan.id} is not profitable`);
    }
    const expectedMin = calcRetail(plan.cost, pricing);
    if (Number(r.alrahuz_retail_price) < expectedMin) {
      throw new Error(`Simulation: Alrahuz plan ${plan.id} below target markup`);
    }
  }
  for (const plan of bigiPlans) {
    const r = finalRows.find((x) => String(x.bigi_plan_id || "") === plan.id);
    if (!r) throw new Error(`Simulation: missing Bigisub plan ${plan.id}`);
    if (!(Number(r.retail_price) > Number(r.buy_price))) {
      throw new Error(`Simulation: Bigisub plan ${plan.id} is not profitable`);
    }
    const expectedMin = calcRetail(plan.cost, pricing);
    if (Number(r.retail_price) < expectedMin) {
      throw new Error(`Simulation: Bigisub plan ${plan.id} below target markup`);
    }
  }

  // ---- Summary/report
  const activeFinal = finalRows.filter((r) => r.is_active !== false);
  const updates = opsOrdered.filter((op) => op.type === "update");
  const inserts = opsOrdered.filter((op) => op.type === "insert");
  const retirements = opsOrdered.filter((op) => op.retirement);
  const priceChanges = [];
  const costChanges = [];
  const metaFixes = [];
  for (const op of updates) {
    if (op.retirement) continue;
    const p = op.patch;
    const oldRetail = op.provider === "alrahuz"
      ? Number(op.row.alrahuz_retail_price || op.row.retail_price || 0)
      : Number(op.row.retail_price || 0);
    const newRetail = op.provider === "alrahuz" ? Number(op.desired.alrahuz_retail_price) : Number(op.desired.retail_price);
    const oldCost = op.provider === "alrahuz" ? Number(op.row.alrahuz_buy_price || 0) : Number(op.row.buy_price || 0);
    if (oldRetail !== newRetail) {
      priceChanges.push({ op, oldRetail, newRetail });
    }
    if (oldCost !== Number(op.plan.cost)) costChanges.push({ op, oldCost, newCost: Number(op.plan.cost) });
    if (
      p.network_id !== undefined || p.plan_type !== undefined ||
      p.volume !== undefined || p.validity !== undefined
    ) {
      metaFixes.push({ op });
    }
  }

  return {
    ops: opsOrdered,
    updates,
    inserts,
    retirements,
    finalRows,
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
      priceChanges: priceChanges.length,
      costChanges: costChanges.length,
      metaFixes: metaFixes.length,
      priceChangesList: priceChanges,
      costChangesList: costChanges,
      metaFixesList: metaFixes,
    },
  };
}

function printReport(plan, pricing, { dryRun }) {
  const s = plan.summary;
  console.log("\n================ PLAN SYNC REPORT ================");
  console.log(`Mode: ${dryRun ? "DRY RUN (no changes written)" : "APPLY"}`);
  console.log(`Pricing: ${pricing.markupPct}% markup on cost, rounded up to ₦${pricing.roundTo}`);
  console.log(`Existing data_plans rows: ${s.existingRows}`);
  console.log(`Live catalog: Alrahuz ${s.alrLive}, Bigisub ${s.bigiLive}`);
  console.log(`Final active rows: ${s.activeFinal} (Alrahuz ${s.activeAlr}, Bigisub ${s.activeBigi})`);
  console.log(`Operations: ${s.updates} updates (${s.retirements} retirements), ${s.inserts} inserts`);
  console.log(`Fixes: ${s.costChanges} cost changes, ${s.priceChanges} retail price changes, ${s.metaFixes} metadata fixes`);
  console.log(`Shared rows after sync: ${s.sharedFinal}`);

  const fmtOp = (op) => {
    const label = op.provider === "alrahuz" ? "ALR" : "BIGI";
    return `${label} ${APP_NETWORK_NAMES[op.plan.appNet]} #${op.plan.id} ${op.plan.plantype} ${op.plan.volume}/${op.plan.validity}`;
  };
  const show = (title, items, mapper, limit = 15) => {
    if (!items.length) return;
    console.log(`\n-- ${title} (${items.length}${items.length > limit ? `, first ${limit}` : ""}) --`);
    items.slice(0, limit).forEach((item) => console.log("  " + mapper(item)));
    if (items.length > limit) console.log(`  ... and ${items.length - limit} more`);
  };
  show("Retail price changes (sample)", s.priceChangesList, ({ op, oldRetail, newRetail }) =>
    `${fmtOp(op)}: ₦${oldRetail} -> ₦${newRetail} (cost ₦${op.plan.cost}, profit ₦${newRetail - op.plan.cost})`
  );
  show("Cost changes (sample)", s.costChangesList, ({ op, oldCost, newCost }) =>
    `${fmtOp(op)}: cost ₦${oldCost} -> ₦${newCost}`
  );
  show("Metadata fixes (sample)", s.metaFixesList, ({ op }) => {
    const r = op.row;
    return `${op.provider === "alrahuz" ? "ALR" : "BIGI"} row ${r.id.slice(0, 8)}: [${r.plan_type} ${r.volume} ${r.validity}] -> [${op.desired.plan_type} ${op.desired.volume} ${op.desired.validity}]`;
  });
  const ret = plan.retirements;
  if (ret.length) {
    console.log(`\n-- Retired/unmapped rows: ${ret.length} (first ${Math.min(ret.length, 10)}) --`);
    ret.slice(0, 10).forEach((op) =>
      console.log(`  row ${op.row.id.slice(0, 8)} ${op.row.plan_type} ${op.row.volume} (${op.row.bigi_plan_id})`)
    );
  }
  const ins = plan.inserts;
  if (ins.length) {
    console.log(`\n-- New rows: ${ins.length} (first ${Math.min(ins.length, 10)}) --`);
    ins.slice(0, 10).forEach((op) =>
      console.log(`  ${fmtOp(op)} cost ₦${op.plan.cost} retail ₦${op.provider === "alrahuz" ? op.desired.alrahuz_retail_price : op.desired.retail_price}`)
    );
  }
  console.log("==================================================\n");
}

async function applyPlan(supabase, plan) {
  const now = () => new Date().toISOString();
  let updated = 0;
  let inserted = 0;

  for (const op of plan.ops) {
    if (op.type === "update") {
      if (Object.keys(op.patch).length === 0) continue;
      const patch = { ...op.patch, updated_at: now() };
      const { error } = await supabase.from("data_plans").update(patch).eq("id", op.row.id);
      if (error) {
        throw new Error(
          `Update failed for row ${op.row.id} (${op.provider || "retire"}): ${error.message}`
        );
      }
      updated++;
    } else if (op.type === "insert") {
      const row = { ...op.desired, updated_at: now() };
      const { error } = await supabase.from("data_plans").insert(row);
      if (error) {
        throw new Error(
          `Insert failed for ${op.provider} plan #${op.plan.id}: ${error.message}`
        );
      }
      inserted++;
    }
  }
  return { updated, inserted };
}

/**
 * Re-reads data_plans and verifies the live invariants independently of the
 * in-memory simulation. Throws on any violation.
 */
async function verifyApplied(supabase, { alrPlans, bigiPlans, pricing }) {
  const { data: rows, error } = await supabase.from("data_plans").select("*");
  if (error) throw error;

  const problems = [];
  const active = (rows || []).filter((r) => r.is_active !== false);

  for (const plan of alrPlans) {
    const matches = active.filter((r) => r.alrahuz_plan_id && String(r.alrahuz_plan_id) === plan.id);
    if (matches.length !== 1) {
      problems.push(`Alrahuz #${plan.id}: expected 1 active row, found ${matches.length}`);
      continue;
    }
    const r = matches[0];
    const cost = Number(r.alrahuz_buy_price);
    const retail = Number(r.alrahuz_retail_price);
    if (Math.abs(cost - plan.cost) > 0.001) problems.push(`Alrahuz #${plan.id}: cost ${cost} != live ${plan.cost}`);
    if (r.network_id !== plan.appNet) problems.push(`Alrahuz #${plan.id}: wrong network ${r.network_id} != ${plan.appNet}`);
    if (r.volume !== plan.volume) problems.push(`Alrahuz #${plan.id}: volume ${r.volume} != live ${plan.volume}`);
    if (retail !== calcRetail(plan.cost, pricing)) problems.push(`Alrahuz #${plan.id}: retail ${retail} != expected ${calcRetail(plan.cost, pricing)}`);
    if (retail <= cost) problems.push(`Alrahuz #${plan.id}: retail ${retail} <= cost ${cost}`);
    if (NUMERIC_RE.test(String(r.bigi_plan_id || ""))) problems.push(`Alrahuz #${plan.id}: still shared with Bigisub #${r.bigi_plan_id}`);
  }

  for (const plan of bigiPlans) {
    const matches = rows.filter((r) => String(r.bigi_plan_id || "") === plan.id);
    if (matches.length !== 1) {
      problems.push(`Bigisub #${plan.id}: expected 1 row, found ${matches.length}`);
      continue;
    }
    const r = matches[0];
    const cost = Number(r.buy_price);
    const retail = Number(r.retail_price);
    if (Math.abs(cost - plan.cost) > 0.001) problems.push(`Bigisub #${plan.id}: cost ${cost} != live ${plan.cost}`);
    if (r.network_id !== plan.appNet) problems.push(`Bigisub #${plan.id}: wrong network ${r.network_id} != ${plan.appNet}`);
    if (r.volume !== plan.volume) problems.push(`Bigisub #${plan.id}: volume ${r.volume} != live ${plan.volume}`);
    if (retail !== calcRetail(plan.cost, pricing)) problems.push(`Bigisub #${plan.id}: retail ${retail} != expected ${calcRetail(plan.cost, pricing)}`);
    if (retail <= cost) problems.push(`Bigisub #${plan.id}: retail ${retail} <= cost ${cost}`);
    if (r.alrahuz_plan_id) problems.push(`Bigisub #${plan.id}: still shared with Alrahuz #${r.alrahuz_plan_id}`);
    if (Boolean(r.is_active) !== Boolean(plan.isActive)) problems.push(`Bigisub #${plan.id}: active ${r.is_active} != ${plan.isActive}`);
  }

  for (const r of active) {
    const hasAlr = Boolean(r.alrahuz_plan_id);
    const hasBigi = NUMERIC_RE.test(String(r.bigi_plan_id || ""));
    if (!hasAlr && !hasBigi) problems.push(`Active row ${r.id} has no provider mapping`);
    if (hasAlr && hasBigi) problems.push(`Active row ${r.id} is shared across providers`);
  }

  if (problems.length) {
    const preview = problems.slice(0, 20).join("\n  - ");
    throw new Error(`Post-sync verification FAILED (${problems.length} problems):\n  - ${preview}`);
  }

  const alrActive = active.filter((r) => r.alrahuz_plan_id);
  const bigiActive = active.filter((r) => NUMERIC_RE.test(String(r.bigi_plan_id || "")));
  const margins = (list, costKey, retailKey) =>
    list.map((r) => ((Number(r[retailKey]) - Number(r[costKey])) / Number(r[costKey])) * 100);
  const alrMargins = margins(alrActive, "alrahuz_buy_price", "alrahuz_retail_price").sort((a, b) => a - b);
  const bigiMargins = margins(bigiActive, "buy_price", "retail_price").sort((a, b) => a - b);
  return {
    totalRows: rows.length,
    activeRows: active.length,
    alrActive: alrActive.length,
    bigiActive: bigiActive.length,
    alrMinMarginPct: alrMargins[0],
    alrMaxMarginPct: alrMargins[alrMargins.length - 1],
    bigiMinMarginPct: bigiMargins[0],
    bigiMaxMarginPct: bigiMargins[bigiMargins.length - 1],
  };
}

async function runSync({ dryRun = false, pricing: pricingOverrides = {} } = {}) {
  const pricing = getPricingConfig(pricingOverrides);
  const { supabase, bigisub } = createClients();

  console.log("Fetching live catalogs (read-only)...");
  const [alrPlans, bigiPlans] = await Promise.all([
    fetchAlrahuzPlans(),
    fetchBigisubPlans(bigisub),
  ]);
  console.log(`Fetched: Alrahuz ${alrPlans.length}, Bigisub ${bigiPlans.length}`);

  const { data: existingRows, error } = await supabase.from("data_plans").select("*");
  if (error) throw error;

  const plan = buildPlan({ existingRows: existingRows || [], alrPlans, bigiPlans, pricing });
  printReport(plan, pricing, { dryRun });

  if (dryRun) {
    return { dryRun: true, plan: plan.summary };
  }

  console.log("Applying catalog changes...");
  const applied = await applyPlan(supabase, plan);
  console.log(`Applied: ${applied.updated} updates, ${applied.inserted} inserts.`);

  console.log("Verifying applied catalog...");
  const verification = await verifyApplied(supabase, { alrPlans, bigiPlans, pricing });
  console.log("✅ Verification passed:");
  console.log(`   Active rows: ${verification.activeRows} (Alrahuz ${verification.alrActive}, Bigisub ${verification.bigiActive})`);
  console.log(`   Total rows incl. retired history: ${verification.totalRows}`);
  console.log(`   Alrahuz realised markup: ${verification.alrMinMarginPct.toFixed(2)}% .. ${verification.alrMaxMarginPct.toFixed(2)}%`);
  console.log(`   Bigisub realised markup: ${verification.bigiMinMarginPct.toFixed(2)}% .. ${verification.bigiMaxMarginPct.toFixed(2)}%`);
  return { dryRun: false, plan: plan.summary, applied, verification };
}

module.exports = {
  calcRetail,
  volumeToMb,
  bigisubVolumeToMb,
  formatVolume,
  fetchAlrahuzPlans,
  fetchBigisubPlans,
  buildPlan,
  applyPlan,
  verifyApplied,
  runSync,
  getPricingConfig,
};
