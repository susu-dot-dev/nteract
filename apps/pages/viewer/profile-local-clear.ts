import { LocalStore, clearStorePrefix } from "./local-store.ts";

export const PROFILE_LOCAL_CACHE_DATABASE = "pages-profile-cache";
export const PROFILE_LOCAL_CACHE_PREFIX = "profiles-am/v1/";
export const PROFILE_LOCAL_CLEAR_DEADLINE_MS = 1_000;

/** Clear cached Automerge profile docs on sign-out without bundling WASM on the home route. */
export function clearProfileLocalCache(
  options: { store?: Pick<LocalStore, "run">; deadlineMs?: number } = {},
): Promise<boolean> {
  const owned = options.store
    ? undefined
    : new LocalStore({ database: PROFILE_LOCAL_CACHE_DATABASE });
  const store = options.store ?? owned!;
  const deadlineMs = options.deadlineMs ?? PROFILE_LOCAL_CLEAR_DEADLINE_MS;
  return clearStorePrefix(store, PROFILE_LOCAL_CACHE_PREFIX, deadlineMs).finally(() => {
    if (owned) void owned.close().catch(() => {});
  });
}
