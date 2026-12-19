/**
 * Legacy entrypoint kept for compatibility.
 *
 * The catalog must be synced for BOTH providers together now: every live
 * Alrahuz or Bigisub plan gets its own dedicated row with pricing derived from
 * its own live cost, and previously shared rows are split safely once.
 * Running only one provider would leave the other provider's rows/prices stale.
 *
 * Use: node sync_alrahuz_plans.js [--dry-run]
 * (Equivalent to: node sync_data_plans.js [--dry-run])
 */

require("./sync_data_plans");
