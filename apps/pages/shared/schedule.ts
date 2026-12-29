// Cron triggers for the Pages Worker, in UTC and the Cloudflare cron dialect
// that celld reads. build.mjs writes CRONS into wrangler.json; the Worker's
// scheduled() handler picks its tasks with scheduledTasks().

/** Daily usage rollup and purge (worker/usage-store.ts). */
export const USAGE_CRON = "5 0 * * *";
/** Hourly auth sweep, authsu and block stats backfills, and org quota seed. */
export const AUTH_CRON = "35 * * * *";
export const CRONS = Object.freeze([USAGE_CRON, AUTH_CRON]);

/**
 * The auth sweep runs on every occurrence. Usage maintenance runs on every
 * occurrence except the hourly auth cron, so an unnamed or unknown trigger
 * still gets the daily rollup. The backfills and org quota seed run only on
 * the hourly cron.
 */
export function scheduledTasks(cron: string | undefined) {
  return {
    usage: cron !== AUTH_CRON,
    auth: true,
    authsuBackfill: cron === AUTH_CRON,
    blockStats: cron === AUTH_CRON,
    orgQuotaSeed: cron === AUTH_CRON,
  };
}
