import { LocalStore, clearStorePrefix } from "./local-store.ts";

export const PROFILE_DEVICE_DATABASE = "pages-profile-cache";
export const PROFILE_DEVICE_PREFIX = "profiles/";
export const PROFILE_DEVICE_CLEAR_DEADLINE_MS = 1_000;

/** Clear cached profiles on sign-out without bundling the cache reader/writer on the home route. */
export function clearProfileDeviceCache(): Promise<boolean> {
  return clearStorePrefix(
    new LocalStore({ database: PROFILE_DEVICE_DATABASE }),
    PROFILE_DEVICE_PREFIX,
    PROFILE_DEVICE_CLEAR_DEADLINE_MS,
  );
}
