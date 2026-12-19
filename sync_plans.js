/**
 * Legacy entrypoint kept for compatibility.
 *
 * Bigisub and Alrahuz prices/costs are now kept aligned by the unified
 * provider-exclusive sync — see sync_data_plans.js.
 *
 * Use: node sync_plans.js [--dry-run]
 * (Equivalent to: node sync_data_plans.js [--dry-run])
 */

require("./sync_data_plans");
