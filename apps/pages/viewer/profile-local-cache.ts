// Multi-tab-safe device-local cache for versioned subject profiles.
//
// Each subject profile is persisted under
// `profiles-v1/<readerHash>/<subjectKey>` as a plain JSON `ProfileRecord`
// (zero Automerge WASM). Writes merge inside one `LocalStore` `readwrite`
// transaction using monotonic version comparison (`incoming.version > existing.version`),
// which is associative, commutative, and idempotent across tabs without Web Locks.
import { isProfileRecord, type ProfileRecord } from "../model/profile-subject.ts";
import type { LocalStore } from "./local-store.ts";
import {
  PROFILE_LOCAL_CACHE_DATABASE,
  PROFILE_LOCAL_CACHE_PREFIX,
  PROFILE_LOCAL_CLEAR_DEADLINE_MS,
  awaitPendingProfileCacheClear,
  captureProfileCacheWriteEpoch,
  clearProfileLocalCache,
  isProfileCacheWriteCurrent,
  profileReaderCachePrefix,
} from "./profile-local-clear.ts";

export {
  PROFILE_LOCAL_CACHE_DATABASE,
  PROFILE_LOCAL_CACHE_PREFIX,
  PROFILE_LOCAL_CLEAR_DEADLINE_MS,
  clearProfileLocalCache,
};

const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;

async function profileRecordKey(readerPrincipal: string, key: string): Promise<string> {
  return `${await profileReaderCachePrefix(readerPrincipal)}${key}`;
}

/** Load one cached `ProfileRecord`, or `null` if missing/corrupt/unavailable. */
export async function readCachedProfileRecord(
  store: Pick<LocalStore, "run">,
  readerPrincipal: string,
  subjectKey: string,
): Promise<ProfileRecord | null> {
  if (!nonempty(readerPrincipal) || !nonempty(subjectKey)) return null;
  try {
    const key = await profileRecordKey(readerPrincipal, subjectKey);
    const raw = await store.run<unknown>("readonly", (records, done) => {
      const request = records.get(key);
      request.onsuccess = () => done(request.result);
      request.onerror = () => done(undefined);
    });
    return isProfileRecord(raw) && raw.key === subjectKey ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Batch-load cached `ProfileRecord`s for `subjectKeys` inside one `readonly`
 * `LocalStore` transaction. Corrupt or unrecognized entries are skipped.
 */
export async function readCachedProfileRecords(
  store: Pick<LocalStore, "run">,
  readerPrincipal: string,
  subjectKeys: readonly string[],
): Promise<Map<string, ProfileRecord>> {
  const result = new Map<string, ProfileRecord>();
  if (!nonempty(readerPrincipal) || subjectKeys.length === 0) return result;
  const uniqueKeys = [...new Set(subjectKeys.filter(nonempty))];
  if (uniqueKeys.length === 0) return result;

  try {
    const prefix = await profileReaderCachePrefix(readerPrincipal);
    const rawByKey = await store.run<Map<string, unknown>>("readonly", (records, done) => {
      const entries = new Map<string, unknown>();
      let remaining = uniqueKeys.length;
      for (const subjectKey of uniqueKeys) {
        const request = records.get(`${prefix}${subjectKey}`);
        request.onsuccess = () => {
          entries.set(subjectKey, request.result);
          if (--remaining === 0) done(entries);
        };
        request.onerror = () => {
          if (--remaining === 0) done(entries);
        };
      }
    });
    if (!rawByKey) return result;
    for (const [subjectKey, raw] of rawByKey) {
      if (isProfileRecord(raw) && raw.key === subjectKey) {
        result.set(subjectKey, raw);
      }
    }
  } catch {
    /* Degrade cleanly when IndexedDB is unavailable. */
  }
  return result;
}

/**
 * Atomically merge `incoming` records into `LocalStore` inside one `readwrite`
 * transaction, keeping whichever record has the higher monotonic `version`.
 *
 * Returns a Map of the winning `ProfileRecord` per incoming key (even if a
 * newer version was already persisted by another tab). Respects the sign-out /
 * account-switch write-epoch fence so cleared profiles are never resurrected.
 */
export async function mergeCachedProfileRecords(
  store: Pick<LocalStore, "run">,
  readerPrincipal: string,
  incoming: readonly ProfileRecord[],
  options: { forceReplace?: boolean } = {},
): Promise<Map<string, ProfileRecord>> {
  const merged = new Map<string, ProfileRecord>();
  if (!nonempty(readerPrincipal) || incoming.length === 0) return merged;

  // Deduplicate incoming batch by highest version per key.
  const latestIncoming = new Map<string, ProfileRecord>();
  for (const record of incoming) {
    if (!isProfileRecord(record)) continue;
    const prev = latestIncoming.get(record.key);
    if (!prev || record.version > prev.version) {
      latestIncoming.set(record.key, record);
    }
  }
  if (latestIncoming.size === 0) return merged;

  const forceReplace = options.forceReplace === true;
  const writeEpoch = captureProfileCacheWriteEpoch();
  try {
    await awaitPendingProfileCacheClear(readerPrincipal);
    if (!isProfileCacheWriteCurrent(readerPrincipal, writeEpoch)) return merged;
    const prefix = await profileReaderCachePrefix(readerPrincipal);
    if (!isProfileCacheWriteCurrent(readerPrincipal, writeEpoch)) return merged;

    const batch = [...latestIncoming.values()];
    const winners = await store.run<Map<string, ProfileRecord>>("readwrite", (records, done) => {
      const out = new Map<string, ProfileRecord>();
      if (!isProfileCacheWriteCurrent(readerPrincipal, writeEpoch)) {
        done(out);
        return;
      }
      let remaining = batch.length;
      const finishOne = () => {
        if (--remaining === 0) done(out);
      };
      for (const candidate of batch) {
        const storageKey = `${prefix}${candidate.key}`;
        const getReq = records.get(storageKey);
        getReq.onsuccess = () => {
          if (!isProfileCacheWriteCurrent(readerPrincipal, writeEpoch)) {
            finishOne();
            return;
          }
          const existing =
            isProfileRecord(getReq.result) && getReq.result.key === candidate.key
              ? getReq.result
              : null;
          if (!forceReplace && existing && existing.version >= candidate.version) {
            out.set(candidate.key, existing);
            finishOne();
            return;
          }
          const putReq = records.put(candidate, storageKey);
          putReq.onsuccess = () => {
            out.set(candidate.key, candidate);
            finishOne();
          };
          putReq.onerror = () => {
            out.set(candidate.key, candidate);
            finishOne();
          };
        };
        getReq.onerror = () => {
          out.set(candidate.key, candidate);
          finishOne();
        };
      }
    });
    if (winners) return winners;
  } catch {
    /* Degrade cleanly when IndexedDB is unavailable. */
  }
  return latestIncoming;
}

/** Delete specific cached keys (e.g., keys reported in `snapshot.missing`). */
export async function deleteCachedProfileRecords(
  store: Pick<LocalStore, "run">,
  readerPrincipal: string,
  subjectKeys: readonly string[],
): Promise<void> {
  if (!nonempty(readerPrincipal) || subjectKeys.length === 0) return;
  const uniqueKeys = [...new Set(subjectKeys.filter(nonempty))];
  if (uniqueKeys.length === 0) return;
  try {
    await awaitPendingProfileCacheClear(readerPrincipal);
    const prefix = await profileReaderCachePrefix(readerPrincipal);
    await store.run<boolean>("readwrite", (records, done) => {
      let remaining = uniqueKeys.length;
      const finishOne = () => {
        if (--remaining === 0) done(true);
      };
      for (const subjectKey of uniqueKeys) {
        const req = records.delete(`${prefix}${subjectKey}`);
        req.onsuccess = finishOne;
        req.onerror = finishOne;
      }
    });
  } catch {
    /* Degrade cleanly when IndexedDB is unavailable. */
  }
}

/** Clear only `readerPrincipal`'s cached profiles without touching other accounts. */
export async function clearReaderProfileCache(
  store: Pick<LocalStore, "run">,
  readerPrincipal: string,
  deadlineMs = PROFILE_LOCAL_CLEAR_DEADLINE_MS,
): Promise<boolean> {
  if (!nonempty(readerPrincipal)) return false;
  try {
    return await clearProfileLocalCache({ store, deadlineMs, readerPrincipal });
  } catch {
    return false;
  }
}
