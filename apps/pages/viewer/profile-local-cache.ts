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
  captureProfileCacheWriteEpoch,
  PROFILE_LOCAL_CACHE_DATABASE,
  PROFILE_LOCAL_CACHE_PREFIX,
  PROFILE_LOCAL_CLEAR_DEADLINE_MS,
  clearProfileLocalCache,
};

export type CachedProfileRecord = ProfileRecord & {
  /** Store epoch from the `Profiles` DO that produced `version`, if known. */
  epoch?: string;
};

const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isValidEpoch = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 64;

function parseCachedProfileRecord(
  value: unknown,
  expectedKey?: string,
): CachedProfileRecord | null {
  if (!isProfileRecord(value)) return null;
  if (expectedKey !== undefined && value.key !== expectedKey) return null;
  const rawEpoch = (value as { epoch?: unknown }).epoch;
  return {
    key: value.key,
    kind: value.kind,
    version: value.version,
    displayName: value.displayName,
    pictureUrl: value.pictureUrl,
    removed: value.removed,
    ...(value.kind === "agent" &&
      value.ownerPrincipal !== undefined && { ownerPrincipal: value.ownerPrincipal }),
    ...(isValidEpoch(rawEpoch) && { epoch: rawEpoch }),
  };
}

function shouldKeepExisting(
  existing: CachedProfileRecord,
  candidate: CachedProfileRecord,
): boolean {
  if (existing.epoch === candidate.epoch) return existing.version >= candidate.version;
  if (existing.epoch && !candidate.epoch) return true;
  if (!existing.epoch && candidate.epoch) return false;
  // Different non-empty epochs: only an authoritative snapshot (`forceReplace: true`)
  // replaces a cached record across a store epoch transition.
  return true;
}

async function profileRecordKey(readerPrincipal: string, key: string): Promise<string> {
  return `${await profileReaderCachePrefix(readerPrincipal)}${key}`;
}

/** Load one cached `CachedProfileRecord`, or `null` if missing/corrupt/unavailable. */
export async function readCachedProfileRecord(
  store: Pick<LocalStore, "run">,
  readerPrincipal: string,
  subjectKey: string,
): Promise<CachedProfileRecord | null> {
  if (!nonempty(readerPrincipal) || !nonempty(subjectKey)) return null;
  try {
    const key = await profileRecordKey(readerPrincipal, subjectKey);
    const raw = await store.run<unknown>("readonly", (records, done) => {
      const request = records.get(key);
      request.onsuccess = () => done(request.result);
      request.onerror = () => done(undefined);
    });
    return parseCachedProfileRecord(raw, subjectKey);
  } catch {
    return null;
  }
}

/**
 * Batch-load cached `CachedProfileRecord`s for `subjectKeys` inside one `readonly`
 * `LocalStore` transaction. Corrupt or unrecognized entries are skipped.
 */
export async function readCachedProfileRecords(
  store: Pick<LocalStore, "run">,
  readerPrincipal: string,
  subjectKeys: readonly string[],
): Promise<Map<string, CachedProfileRecord>> {
  const result = new Map<string, CachedProfileRecord>();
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
      const parsed = parseCachedProfileRecord(raw, subjectKey);
      if (parsed) result.set(subjectKey, parsed);
    }
  } catch {
    /* Degrade cleanly when IndexedDB is unavailable. */
  }
  return result;
}

/**
 * Atomically merge `incoming` records into `LocalStore` inside one `readwrite`
 * transaction, keeping whichever record has the higher monotonic `version`
 * within the same store `epoch` (or replacing unconditionally when
 * `forceReplace: true`).
 *
 * Returns a Map of the winning `CachedProfileRecord` per incoming key (even if a
 * newer version was already persisted by another tab). Respects the sign-out /
 * account-switch write-epoch fence so cleared profiles are never resurrected.
 * `writeEpoch` is when the writer started; without it only a clear that lands
 * during this call is fenced.
 */
export async function mergeCachedProfileRecords(
  store: Pick<LocalStore, "run">,
  readerPrincipal: string,
  incoming: readonly CachedProfileRecord[],
  options: { forceReplace?: boolean; epoch?: string; writeEpoch?: number } = {},
): Promise<Map<string, CachedProfileRecord>> {
  const merged = new Map<string, CachedProfileRecord>();
  if (!nonempty(readerPrincipal) || incoming.length === 0) return merged;

  const explicitEpoch = isValidEpoch(options.epoch) ? options.epoch : undefined;
  const forceReplace = options.forceReplace === true;

  // Deduplicate incoming batch by highest version per key (within epoch).
  const latestIncoming = new Map<string, CachedProfileRecord>();
  for (const record of incoming) {
    const parsed = parseCachedProfileRecord(record);
    if (!parsed) continue;
    const candidate: CachedProfileRecord = explicitEpoch
      ? { ...parsed, epoch: explicitEpoch }
      : parsed;
    const prev = latestIncoming.get(candidate.key);
    if (!prev || forceReplace || !shouldKeepExisting(prev, candidate)) {
      latestIncoming.set(candidate.key, candidate);
    }
  }
  if (latestIncoming.size === 0) return merged;

  const writeEpoch = options.writeEpoch ?? captureProfileCacheWriteEpoch();
  try {
    await awaitPendingProfileCacheClear(readerPrincipal);
    if (!isProfileCacheWriteCurrent(readerPrincipal, writeEpoch)) return merged;
    const prefix = await profileReaderCachePrefix(readerPrincipal);
    if (!isProfileCacheWriteCurrent(readerPrincipal, writeEpoch)) return merged;

    const batch = [...latestIncoming.values()];
    const winners = await store.run<Map<string, CachedProfileRecord>>(
      "readwrite",
      (records, done) => {
        const out = new Map<string, CachedProfileRecord>();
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
            const existing = parseCachedProfileRecord(getReq.result, candidate.key);
            if (!forceReplace && existing && shouldKeepExisting(existing, candidate)) {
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
      },
    );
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
