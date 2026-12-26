import { LocalStore, clearStorePrefix } from "./local-store.ts";

export const PROFILE_LOCAL_CACHE_DATABASE = "pages-profile-cache";
export const PROFILE_LOCAL_CACHE_PREFIX = "profiles-v1/";
export const PROFILE_LOCAL_CLEAR_DEADLINE_MS = 1_000;

const READER_HASH_CACHE_MAX = 64;
const readerHashCache = new Map<string, string>();
const encoder = new TextEncoder();

const CLEAR_BROADCAST_CHANNEL = "pages-profile-cache-clear";
// Epoch fence so an in-flight IndexedDB cache merge started before sign-out or
// account switch cannot resurrect deleted bytes after `clearProfileLocalCache`,
// including across same-origin browser tabs via BroadcastChannel.
let clearEpoch = 0;
let globalClearedEpoch = 0;
const readerClearedEpoch = new Map<string, number>();
let globalClearInFlight: Promise<boolean> | null = null;
const readerClearInFlight = new Map<string, Promise<boolean>>();
let clearChannel: BroadcastChannel | null = null;

function markCleared(readerPrincipal: string | null): void {
  const nextEpoch = ++clearEpoch;
  if (readerPrincipal) {
    readerClearedEpoch.set(readerPrincipal, nextEpoch);
  } else {
    globalClearedEpoch = nextEpoch;
    readerClearedEpoch.clear();
  }
}

function getClearChannel(): BroadcastChannel | null {
  if (clearChannel) return clearChannel;
  const Channel = typeof window !== "undefined" ? window.BroadcastChannel : undefined;
  if (typeof Channel !== "function") return null;
  try {
    clearChannel = new Channel(CLEAR_BROADCAST_CHANNEL);
    // In Node/JSDOM test realms, BroadcastChannel keeps the event loop ref'd unless unref'd.
    (clearChannel as unknown as { unref?: () => void }).unref?.();
    clearChannel.onmessage = (event: MessageEvent) => {
      const data = event.data as { readerPrincipal?: unknown } | null | undefined;
      const reader =
        typeof data?.readerPrincipal === "string" && data.readerPrincipal.length > 0
          ? data.readerPrincipal
          : null;
      markCleared(reader);
    };
  } catch {
    clearChannel = null;
  }
  return clearChannel;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function profileReaderPrincipalHash(readerPrincipal: string): Promise<string> {
  const cached = readerHashCache.get(readerPrincipal);
  if (cached !== undefined) {
    readerHashCache.delete(readerPrincipal);
    readerHashCache.set(readerPrincipal, cached);
    return cached;
  }
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(readerPrincipal)),
  );
  const hash = toHex(digest);
  if (readerHashCache.size >= READER_HASH_CACHE_MAX) {
    const oldest = readerHashCache.keys().next().value;
    if (oldest !== undefined) readerHashCache.delete(oldest);
  }
  readerHashCache.set(readerPrincipal, hash);
  return hash;
}

export async function profileReaderCachePrefix(readerPrincipal: string): Promise<string> {
  return `${PROFILE_LOCAL_CACHE_PREFIX}${await profileReaderPrincipalHash(readerPrincipal)}/`;
}

export function captureProfileCacheWriteEpoch(): number {
  getClearChannel();
  return clearEpoch;
}

export function isProfileCacheWriteCurrent(
  readerPrincipal: string,
  capturedEpoch: number,
): boolean {
  if (capturedEpoch < globalClearedEpoch) return false;
  const readerEpoch = readerClearedEpoch.get(readerPrincipal) ?? 0;
  return capturedEpoch >= readerEpoch;
}

export async function awaitPendingProfileCacheClear(readerPrincipal: string): Promise<void> {
  const globalWait = globalClearInFlight;
  const readerWait = readerClearInFlight.get(readerPrincipal);
  if (globalWait) await globalWait.catch(() => {});
  if (readerWait) await readerWait.catch(() => {});
}

/**
 * Clear cached versioned JSON profile records on sign-out or account switch
 * without bundling WASM on the home route. Pass `readerPrincipal` to wipe only
 * one account's namespace during an account switch without affecting the
 * incoming account.
 */
export function clearProfileLocalCache(
  options: {
    store?: Pick<LocalStore, "run">;
    deadlineMs?: number;
    readerPrincipal?: string | null;
  } = {},
): Promise<boolean> {
  const readerPrincipal =
    typeof options.readerPrincipal === "string" && options.readerPrincipal.length > 0
      ? options.readerPrincipal
      : null;
  markCleared(readerPrincipal);
  try {
    getClearChannel()?.postMessage({ readerPrincipal });
  } catch {
    /* ignore */
  }

  const owned = options.store
    ? undefined
    : new LocalStore({ database: PROFILE_LOCAL_CACHE_DATABASE });
  const store = options.store ?? owned!;
  const deadlineMs = options.deadlineMs ?? PROFILE_LOCAL_CLEAR_DEADLINE_MS;

  const task = (async () => {
    const prefix = readerPrincipal
      ? await profileReaderCachePrefix(readerPrincipal)
      : PROFILE_LOCAL_CACHE_PREFIX;
    return await clearStorePrefix(store, prefix, deadlineMs);
  })().finally(() => {
    if (owned) void owned.close().catch(() => {});
    if (readerPrincipal) {
      if (readerClearInFlight.get(readerPrincipal) === task) {
        readerClearInFlight.delete(readerPrincipal);
      }
    } else if (globalClearInFlight === task) {
      globalClearInFlight = null;
    }
  });

  if (readerPrincipal) {
    readerClearInFlight.set(readerPrincipal, task);
  } else {
    globalClearInFlight = task;
  }
  return task;
}
