// Rebuildable, device-local Automerge profile document cache, never authorization.
// One IndexedDB byte record per (readerHash, docId) under
// `profiles-am/v1/<readerHash>/<docId>`, where `<readerHash>` is the lowercase
// SHA-256 hex digest of `readerPrincipal`. Writes merge conflict-free inside one
// readwrite LocalStore transaction (multi-tab safe without revision numbers or
// Web Locks); every operation degrades cleanly when storage is unavailable.
import * as A from "@automerge/automerge";
import { clearStorePrefix, type LocalStore } from "./local-store.ts";
import {
  PROFILE_LOCAL_CACHE_DATABASE,
  PROFILE_LOCAL_CACHE_PREFIX,
  PROFILE_LOCAL_CLEAR_DEADLINE_MS,
  clearProfileLocalCache,
} from "./profile-local-clear.ts";
import { readProfileDoc, type ProfileDoc, type ProfileSnapshot } from "../model/profile-doc.ts";

export {
  PROFILE_LOCAL_CACHE_DATABASE,
  PROFILE_LOCAL_CACHE_PREFIX,
  PROFILE_LOCAL_CLEAR_DEADLINE_MS,
  clearProfileLocalCache,
};

const READER_HASH_CACHE_MAX = 64;
const readerHashCache = new Map<string, string>();
const encoder = new TextEncoder();

const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readerPrincipalHash(readerPrincipal: string): Promise<string> {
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

async function profileReaderPrefix(readerPrincipal: string): Promise<string> {
  return `${PROFILE_LOCAL_CACHE_PREFIX}${await readerPrincipalHash(readerPrincipal)}/`;
}

async function profileDocKey(readerPrincipal: string, docId: string): Promise<string> {
  return `${await profileReaderPrefix(readerPrincipal)}${docId}`;
}

/** Load raw Automerge bytes for one cached profile doc, or null if missing/unavailable. */
export async function readCachedProfileDocBytes(
  store: Pick<LocalStore, "run">,
  readerPrincipal: string,
  docId: string,
): Promise<Uint8Array | null> {
  if (!nonempty(readerPrincipal) || !nonempty(docId)) return null;
  try {
    const key = await profileDocKey(readerPrincipal, docId);
    const value = await store.run<Uint8Array | null>("readonly", (records, done) => {
      const request = records.get(key);
      request.onsuccess = () => {
        done(request.result instanceof Uint8Array ? request.result : null);
      };
      return request;
    });
    return value instanceof Uint8Array ? value : null;
  } catch {
    return null;
  }
}

/**
 * Batch-read cached profile snapshots in one readonly IndexedDB transaction.
 * Corrupt or malformed entries are silently skipped and every WASM doc handle
 * is freed before returning.
 */
export async function readCachedProfileSnapshots(
  store: Pick<LocalStore, "run">,
  readerPrincipal: string,
  docIds: readonly string[],
): Promise<Map<string, ProfileSnapshot>> {
  const snapshots = new Map<string, ProfileSnapshot>();
  if (!nonempty(readerPrincipal)) return snapshots;

  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const docId of docIds) {
    if (!nonempty(docId) || seen.has(docId)) continue;
    seen.add(docId);
    uniqueIds.push(docId);
  }
  if (uniqueIds.length === 0) return snapshots;

  try {
    const prefix = await profileReaderPrefix(readerPrincipal);
    const rawById = await store.run<Map<string, Uint8Array>>("readonly", (records, done) => {
      const entries = new Map<string, Uint8Array>();
      let lastRequest: IDBRequest | undefined;
      done(entries);
      for (const docId of uniqueIds) {
        const request = records.get(`${prefix}${docId}`);
        request.onsuccess = () => {
          if (request.result instanceof Uint8Array) {
            entries.set(docId, request.result);
          }
        };
        lastRequest = request;
      }
      return lastRequest;
    });

    for (const [docId, bytes] of rawById) {
      let doc: A.Doc<ProfileDoc> | undefined;
      try {
        doc = A.load<ProfileDoc>(bytes);
        const snapshot = readProfileDoc(doc);
        if (snapshot) snapshots.set(docId, snapshot);
      } catch {
        // Corrupt bytes are silently skipped.
      } finally {
        if (doc) A.free(doc);
      }
    }
  } catch {
    return new Map();
  }

  return snapshots;
}

/**
 * CRDT-merge an incoming profile document into the reader's cached entry inside
 * a single readwrite IndexedDB transaction. Skips writing when all incoming
 * heads are already present in the stored document.
 */
export async function mergeCachedProfileDoc(
  store: Pick<LocalStore, "run">,
  readerPrincipal: string,
  docId: string,
  incoming: A.Doc<ProfileDoc> | Uint8Array,
): Promise<{ bytes: Uint8Array; changed: boolean }> {
  let incomingBytes: Uint8Array;
  try {
    // Snapshot synchronously before any await so caller edits or frees cannot race.
    incomingBytes = incoming instanceof Uint8Array ? new Uint8Array(incoming) : A.save(incoming);
  } catch {
    return { bytes: new Uint8Array(0), changed: false };
  }
  if (!nonempty(readerPrincipal) || !nonempty(docId)) {
    return { bytes: incomingBytes, changed: false };
  }

  try {
    const key = await profileDocKey(readerPrincipal, docId);
    return await store.run<{ bytes: Uint8Array; changed: boolean }>(
      "readwrite",
      (records, done, fail) => {
        const request = records.get(key);
        request.onsuccess = () => {
          let incomingDoc: A.Doc<ProfileDoc> | undefined;
          let existingDoc: A.Doc<ProfileDoc> | undefined;
          try {
            try {
              incomingDoc = A.load<ProfileDoc>(incomingBytes);
              if (readProfileDoc(incomingDoc) === null) {
                const raw = request.result;
                done({
                  bytes: raw instanceof Uint8Array ? raw : new Uint8Array(0),
                  changed: false,
                });
                return;
              }
            } catch {
              const raw = request.result;
              done({
                bytes: raw instanceof Uint8Array ? raw : new Uint8Array(0),
                changed: false,
              });
              return;
            }

            const existingBytes = request.result instanceof Uint8Array ? request.result : null;
            if (existingBytes) {
              try {
                const candidate = A.load<ProfileDoc>(existingBytes);
                if (readProfileDoc(candidate) !== null) {
                  existingDoc = candidate;
                } else {
                  A.free(candidate);
                }
              } catch {
                // Corrupt stored bytes self-heal on write below.
              }
            }

            if (existingDoc) {
              if (A.hasHeads(existingDoc, A.getHeads(incomingDoc))) {
                done({ bytes: existingBytes!, changed: false });
                return;
              }
              existingDoc = A.merge(existingDoc, incomingDoc);
              const saved = A.save(existingDoc);
              records.put(saved, key);
              done({ bytes: saved, changed: true });
              return;
            }

            const saved = A.save(incomingDoc);
            records.put(saved, key);
            done({ bytes: saved, changed: true });
          } catch (error) {
            fail(error);
          } finally {
            if (existingDoc) A.free(existingDoc);
            if (incomingDoc) A.free(incomingDoc);
          }
        };
        return request;
      },
    );
  } catch {
    return { bytes: incomingBytes, changed: false };
  }
}

/** Remove all cached profile documents for one reader, bounded by `deadlineMs`. */
export async function clearReaderProfileCache(
  store: Pick<LocalStore, "run">,
  readerPrincipal: string,
  deadlineMs: number = PROFILE_LOCAL_CLEAR_DEADLINE_MS,
): Promise<boolean> {
  if (!nonempty(readerPrincipal)) return false;
  try {
    const prefix = await profileReaderPrefix(readerPrincipal);
    return await clearStorePrefix(store, prefix, deadlineMs);
  } catch {
    return false;
  }
}
