// Rebuildable, last-known server profiles on this device, never authorization.
// One IndexedDB record per (reader, pageId) under `profiles/v1/<reader>/<pageId>`,
// capped per record and expired 14 days after each entry's server write.
// A positive integer revision keeps older responses from overwriting newer ones;
// every operation resolves safely even when storage is unavailable.
import { isAgentId } from "../model/agent-id.ts";
import { LocalStore, clearStorePrefix } from "./local-store.ts";
import {
  PROFILE_DEVICE_CLEAR_DEADLINE_MS,
  PROFILE_DEVICE_DATABASE,
  PROFILE_DEVICE_PREFIX,
  clearProfileDeviceCache,
} from "./profile-device-clear.ts";
import type { SubjectProfile } from "./response-values.ts";

export {
  PROFILE_DEVICE_CLEAR_DEADLINE_MS,
  PROFILE_DEVICE_DATABASE,
  PROFILE_DEVICE_PREFIX,
  clearProfileDeviceCache,
};
export const PROFILE_DEVICE_VERSION = 1;
export const PROFILE_DEVICE_MAX_BYTES = 128 * 1024;
export const PROFILE_DEVICE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const PROFILE_DEVICE_CLOCK_SKEW_MS = 5 * 60 * 1000;

export type ProfileDeviceProfile = SubjectProfile & { revision: number };
export type ProfileDeviceUser = { principal: string; profile: ProfileDeviceProfile };
export type ProfileDeviceAgent = {
  principal: string;
  actorId: string;
  profile: ProfileDeviceProfile;
};
export type ProfileDeviceProfiles = { users: ProfileDeviceUser[]; agents: ProfileDeviceAgent[] };
export type ProfileDeviceCacheLike = Pick<
  ProfileDeviceCache,
  "read" | "write" | "clearPage" | "clearReader" | "clear"
>;

type StoredEntry = {
  principal: string;
  actorId: string | null;
  profile: ProfileDeviceProfile;
  savedAt: number;
};

type StoredRecord = {
  v: typeof PROFILE_DEVICE_VERSION;
  reader: string;
  pageId: string;
  entries: StoredEntry[];
};

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export const profileReaderPrefix = (reader: string): string =>
  `${PROFILE_DEVICE_PREFIX}v${PROFILE_DEVICE_VERSION}/${encodeURIComponent(reader)}/`;

export const profilePageKey = (reader: string, pageId: string): string =>
  `${profileReaderPrefix(reader)}${encodeURIComponent(pageId)}`;

const entryKey = (entry: Pick<StoredEntry, "principal" | "actorId">): string =>
  JSON.stringify([entry.principal, entry.actorId]);

const profileValid = (value: unknown): value is ProfileDeviceProfile => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  return (
    (p.displayName === null || typeof p.displayName === "string") &&
    (p.pictureUrl === null || typeof p.pictureUrl === "string") &&
    typeof p.removed === "boolean" &&
    Number.isSafeInteger(p.revision) &&
    (p.revision as number) > 0
  );
};

const cleanProfile = (profile: ProfileDeviceProfile): ProfileDeviceProfile => ({
  displayName: profile.displayName,
  pictureUrl: profile.pictureUrl,
  removed: profile.removed,
  revision: profile.revision,
});

const fresh = (savedAt: unknown, now: number): savedAt is number =>
  typeof savedAt === "number" &&
  Number.isFinite(savedAt) &&
  Number.isFinite(now) &&
  savedAt <= now + PROFILE_DEVICE_CLOCK_SKEW_MS &&
  now - savedAt <= PROFILE_DEVICE_MAX_AGE_MS;

const validEntry = (value: unknown, now: number): value is StoredEntry => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const e = value as StoredEntry;
  return (
    nonempty(e.principal) &&
    (e.actorId === null || isAgentId(e.actorId)) &&
    profileValid(e.profile) &&
    fresh(e.savedAt, now)
  );
};

const encode = (record: StoredRecord): Uint8Array => encoder.encode(JSON.stringify(record));

function decode(bytes: unknown, reader: string, pageId: string, now: number): StoredEntry[] {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > PROFILE_DEVICE_MAX_BYTES) return [];
  try {
    const parsed: unknown = JSON.parse(decoder.decode(bytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    const record = parsed as StoredRecord;
    if (
      record.v !== PROFILE_DEVICE_VERSION ||
      record.reader !== reader ||
      record.pageId !== pageId ||
      !Array.isArray(record.entries)
    )
      return [];
    return record.entries
      .filter((entry) => validEntry(entry, now))
      .map((entry) => ({
        principal: entry.principal,
        actorId: entry.actorId,
        profile: cleanProfile(entry.profile),
        savedAt: entry.savedAt,
      }));
  } catch {
    return [];
  }
}

/** A simple device-local cache per (reader, pageId). Never throws. */
export class ProfileDeviceCache {
  #store: LocalStore;
  #clearDeadline: number;
  #now: () => number;

  constructor({
    store = new LocalStore({ database: PROFILE_DEVICE_DATABASE }),
    clearDeadlineMs = PROFILE_DEVICE_CLEAR_DEADLINE_MS,
    now = Date.now,
  }: {
    store?: LocalStore;
    clearDeadlineMs?: number;
    now?: () => number;
  } = {}) {
    this.#store = store;
    this.#clearDeadline = clearDeadlineMs;
    this.#now = now;
  }

  /** Last-known profiles for one account and Page; read-only and never renews age. */
  async read(
    reader: string | null | undefined,
    pageId: string | null | undefined,
  ): Promise<ProfileDeviceProfiles | null> {
    if (!nonempty(reader) || !nonempty(pageId)) return null;
    const key = profilePageKey(reader, pageId);
    try {
      const raw = await this.#store.load(key);
      if (raw === undefined) return null;
      const entries = decode(raw, reader, pageId, this.#now());
      if (!entries.length) {
        void this.#store.remove(key).catch(() => {});
        return null;
      }
      const users: ProfileDeviceUser[] = [];
      const agents: ProfileDeviceAgent[] = [];
      for (const entry of entries) {
        if (entry.actorId === null)
          users.push({ principal: entry.principal, profile: entry.profile });
        else
          agents.push({
            principal: entry.principal,
            actorId: entry.actorId,
            profile: entry.profile,
          });
      }
      return { users, agents };
    } catch {
      return null;
    }
  }

  /** Merge freshly fetched, revisioned profiles for one account and Page. */
  write(
    reader: string | null | undefined,
    pageId: string | null | undefined,
    profiles: ProfileDeviceProfiles,
  ): Promise<boolean> {
    const now = this.#now();
    if (
      !nonempty(reader) ||
      !nonempty(pageId) ||
      !Number.isFinite(now) ||
      !profiles ||
      !Array.isArray(profiles.users) ||
      !Array.isArray(profiles.agents)
    )
      return Promise.resolve(false);
    const incoming: StoredEntry[] = [];
    for (const user of profiles.users) {
      if (user && nonempty(user.principal) && profileValid(user.profile))
        incoming.push({
          principal: user.principal,
          actorId: null,
          profile: cleanProfile(user.profile),
          savedAt: now,
        });
    }
    for (const agent of profiles.agents) {
      if (
        agent &&
        nonempty(agent.principal) &&
        isAgentId(agent.actorId) &&
        profileValid(agent.profile)
      )
        incoming.push({
          principal: agent.principal,
          actorId: agent.actorId,
          profile: cleanProfile(agent.profile),
          savedAt: now,
        });
    }
    if (!incoming.length) return Promise.resolve(false);

    const key = profilePageKey(reader, pageId);
    return this.#store
      .run<boolean>("readwrite", (records, done, fail) => {
        const request = records.get(key);
        request.onsuccess = () => {
          try {
            const entries = new Map(
              decode(request.result, reader, pageId, now).map((entry) => [entryKey(entry), entry]),
            );
            for (const next of incoming) {
              const id = entryKey(next);
              const previous = entries.get(id);
              if (previous && next.profile.revision < previous.profile.revision) continue;
              entries.delete(id);
              const single: StoredRecord = {
                v: PROFILE_DEVICE_VERSION,
                reader,
                pageId,
                entries: [next],
              };
              if (encode(single).byteLength <= PROFILE_DEVICE_MAX_BYTES) entries.set(id, next);
            }
            const list = [...entries.values()];
            let record: StoredRecord = {
              v: PROFILE_DEVICE_VERSION,
              reader,
              pageId,
              entries: list,
            };
            let bytes = encode(record);
            if (bytes.byteLength > PROFILE_DEVICE_MAX_BYTES) {
              list.sort((a, b) => a.savedAt - b.savedAt);
              while (list.length > 0 && bytes.byteLength > PROFILE_DEVICE_MAX_BYTES) {
                list.shift();
                record = { v: PROFILE_DEVICE_VERSION, reader, pageId, entries: list };
                bytes = encode(record);
              }
            }
            if (list.length) records.put(bytes, key);
            else records.delete(key);
            done(true);
          } catch (error) {
            fail(error);
          }
        };
        return request;
      })
      .catch(() => false);
  }

  /** Remove one Page's cached profiles for this account. */
  clearPage(
    reader: string | null | undefined,
    pageId: string | null | undefined,
  ): Promise<boolean> {
    if (!nonempty(reader) || !nonempty(pageId)) return Promise.resolve(false);
    return this.#store.remove(profilePageKey(reader, pageId)).then(
      () => true,
      () => false,
    );
  }

  /** Remove every cached Page for one account (bounded by the clear deadline). */
  clearReader(reader: string | null | undefined): Promise<boolean> {
    if (!nonempty(reader)) return Promise.resolve(false);
    return clearStorePrefix(this.#store, profileReaderPrefix(reader), this.#clearDeadline);
  }

  /** Remove every cached profile record on this device (bounded by the clear deadline). */
  clear(): Promise<boolean> {
    return clearStorePrefix(this.#store, PROFILE_DEVICE_PREFIX, this.#clearDeadline);
  }
}

export const profileDevice = new ProfileDeviceCache();
