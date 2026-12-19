// sync-catalog edge function — refreshes data_plans from the live Alrahuz and
// Bigisub catalogs (pricing, metadata, availability) and records sync health.
//
// Triggered by pg_cron -> pg_net every 30 minutes (see
// supabase/migrations/*_schedule_catalog_sync.sql). Deployed with
// verify_jwt = false and protected by the same `x-reconcile-key` header as
// the reconcile job. The admin dashboard's "Sync now" button calls the
// admin-gated POST /admin/plans/sync route instead, which runs the same
// shared sync code.

import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { handleCors, json } from "../_shared/cors.ts";
import {
  runCatalogSync,
  claimCatalogSync,
  finishCatalogSyncSuccess,
  finishCatalogSyncError,
} from "../_shared/catalogSync.ts";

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
  let claimed = false;
  try {
    claimed = await claimCatalogSync(120);
    if (!claimed) {
      return json({ ok: true, skipped: true, message: "A catalog sync is already running" });
    }
    const summary = await runCatalogSync();
    await finishCatalogSyncSuccess(summary, started);
    console.log(
      `✅ Catalog sync complete: ${summary.activeFinal} active plans ` +
      `(Alrahuz ${summary.activeAlr}, Bigisub ${summary.activeBigi}); ` +
      `${summary.updates} updates, ${summary.inserts} inserts, ${summary.retirements} retirements`,
    );
    return json({ ok: true, summary, ms: Date.now() - started });
  } catch (e: any) {
    const message = String(e?.message || e);
    console.error("❌ Catalog sync failed:", message);
    if (claimed) await finishCatalogSyncError(message, started);
    return json({ ok: false, error: message, ms: Date.now() - started }, 500);
  }
});
