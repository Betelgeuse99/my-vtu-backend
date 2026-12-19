/**
 * Sync BOTH data providers into dedicated, correctly priced data_plans rows.
 *
 *   node sync_data_plans.js                 # apply changes
 *   node sync_data_plans.js --dry-run       # preview only, no DB writes
 *
 * Optional env:
 *   DATA_MARKUP_PCT=15       target markup on provider cost (default 15)
 *   DATA_PRICE_ROUND_TO=5    round selling price UP to this naira step (default 5)
 */

const { runSync } = require("./services/data_plan_sync");

const dryRun = process.argv.includes("--dry-run");

runSync({ dryRun })
  .then(() => {
    console.log("Sync completed.");
    process.exitCode = 0;
  })
  .catch((err) => {
    console.error("Sync failed:", err.message);
    if (err.response?.data) {
      console.error("Provider response:", JSON.stringify(err.response.data).slice(0, 500));
    }
    process.exitCode = 1;
  });
