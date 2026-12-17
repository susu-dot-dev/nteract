/** Live display profiles (names and pictures) behind a provider-neutral port.
 *
 * The identity provider owns a person's, an agent's and an organization's name
 * and picture. A directory adapter (organization-directory.ts) may offer a
 * `ProfileSource`; `resolveProfiles` reads through it with a short-lived,
 * per-isolate cache. Core code never names a provider here: with no source,
 * the answer is an empty map and callers show their stored snapshot.
 *
 * The cache is for latency only, and losing it is harmless. Each subject's
 * entry is a small state machine, `profileCacheStep` below, which is pure:
 * the driver (`resolveProfiles`) feeds it events and runs the effect it
 * names (start a fetch, or nothing) after the transition.
 *
 *   missing --need--> loading --fetched--> fresh --need (age >= ttl)--> stale
 *   stale   --need--> loading (serves the old value meanwhile)
 *   loading --failed--> back to what it was (missing, or stale with its value)
 *
 * A subject the provider says is gone is cached as `absent` for the ttl, so
 * its stored snapshot shows without asking again. A failure is never cached.
 *
 * Concurrent callers share one in-flight fetch per subject (singleflight).
 * A call waits at most `budgetMs` for fetches it needs; whatever is slower is
 * left out of this answer and fills the cache for the next one.
 *
 * A call says which of its subjects it could not answer and why
 * (`resolveProfilesDetailed`): `pending` (still being fetched, so asking
 * again soon will likely answer), `failed` (the provider threw or did not say;
 * a retry may help), `omitted` (past the per-call cap), `absent` (the provider
 * said the subject is gone), and `unavailable` (no usable profile now without
 * asserting deletion). A caller that shows a snapshot
 * for the rest may use `complete` and `retryAfterMs` to ask again. */
import { organizationDirectory } from "./organization-memberships.ts";
import { holdUntilSettled, type WaitUntilContext } from "./request-hold.ts";
import { subjectKey } from "../shared/profile-subject.ts";
import type { Profile, ProfileSubject } from "../shared/profile-subject.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;

// Re-exported so existing imports of ProfileSubject, Profile and subjectKey
// from this module keep working. The canonical definitions live in
// ../shared/profile-subject.ts, which the viewer imports directly.
export type { Profile, ProfileSubject };
export { subjectKey };

export type ProfileSource = {
  /** How long an answer is fresh, in milliseconds. */
  ttlMs: number;
  /**
   * Resolves what it can, keyed by `subjectKey`, and omits what it can't. A
   * subject the provider knows to be gone is answered `null`, which the cache
   * remembers as absent. `PROFILE_UNAVAILABLE` means there is no usable
   * profile now, without asserting deletion or caching the answer. Never
   * throws for one subject; a throw is treated as every requested subject
   * failing, and is not cached.
   */
  fetch(
    subjects: ProfileSubject[],
  ): Promise<Map<string, Profile | null | typeof PROFILE_UNAVAILABLE>>;
};

export const PROFILE_UNAVAILABLE = "unavailable" as const;

/** How many distinct subjects one `resolveProfiles` call takes: the gateway's
 * 50 admitted people and 50 admitted agents together. Subjects past it are
 * reported `omitted`, never silently dropped. */
export const MAX_SUBJECTS_PER_CALL = 100;
/** How many subjects go to the source in one `fetch`. Each batch settles on
 * its own, so a slow one does not hold back the others' answers. */
export const PROFILE_FETCH_BATCH = 3;
/** How many source fetches one call runs at once. A source reads each batch
 * with its own bound (authsu: 6), so the batch size times this is what it can
 * have in flight for one call: 3 x 2 = 6, the bound before batching. A batch
 * that ends starts the next at once, so a fast batch is delivered without
 * waiting for a slow one. */
export const MAX_CONCURRENT_FETCHES = 2;
/** What a caller that got a partial answer is told to wait before asking
 * again: long enough for the late fetches this call left running to land. */
export const PROFILE_RETRY_AFTER_MS = 1500;
/** How many subjects one isolate remembers. */
export const MAX_CACHED_PROFILES = 2000;
/** How long a call waits for fetches before answering from what it has. */
export const PROFILE_BUDGET_MS = 1500;
/** A stale value is served, and refreshed in the background, until it is this
 * many times older than the ttl. Past that it is as good as missing. */
export const STALE_FACTOR = 10;

// ---------------------------------------------------------------- the machine

/** What the cache knows: a profile, or that the provider said it is gone. */
export type ProfileValue = { profile: Profile } | { absent: true };
/** An unavailable result answers this call but is never stored in the cache. */
type ProfileAnswer = ProfileValue | { unavailable: true };

export type ProfileEntry =
  | { state: "missing" }
  /** `prior` is what was known when the fetch began, if anything. */
  | { state: "loading"; prior?: { value: ProfileValue; fetchedAt: number } }
  | { state: "fresh"; value: ProfileValue; fetchedAt: number }
  | { state: "stale"; value: ProfileValue; fetchedAt: number };

export type ProfileEvent =
  /** A caller wants this subject. */
  | { type: "need"; now: number; ttlMs: number }
  /** The fetch answered; `value` is undefined when the provider omitted it. */
  | { type: "fetched"; now: number; value: ProfileAnswer | undefined }
  /** The fetch threw. */
  | { type: "failed" };

/** What the driver does after the transition. */
export type ProfileEffect =
  | "none"
  /** Start a fetch and wait for it within the budget. */
  | "fetch"
  /** Start a fetch, and answer from the stale value now. */
  | "refresh";

export type ProfileStepResult = {
  entry: ProfileEntry;
  effect: ProfileEffect;
  /** What this event lets the caller serve right now, if anything. */
  serve?: ProfileValue;
};

const entryValue = (entry: ProfileEntry) =>
  entry.state === "fresh" || entry.state === "stale"
    ? { value: entry.value, fetchedAt: entry.fetchedAt }
    : entry.state === "loading"
      ? entry.prior
      : undefined;

/**
 * One transition of one subject's entry. Pure: no clock, no I/O.
 *
 * - `need` on `missing`: start loading, effect `fetch`.
 * - `need` on `fresh`: serve it (age under the ttl); an entry at or past the
 *   ttl becomes `stale` first, and one at or past `STALE_FACTOR` ttls is
 *   `missing` (nothing served).
 * - `need` on `stale`: serve it and start `loading` with it as `prior`,
 *   effect `refresh`.
 * - `need` on `loading`: no new fetch (singleflight). The prior value is
 *   served while it is still within the stale window.
 * - `fetched`: `fresh` with the answer; an omitted subject keeps no value,
 *   unless a prior value is still servable, which stays as `stale` (the
 *   provider failed to say, which is not the same as "gone").
 * - `failed`: back to the prior value as `stale`, or `missing`.
 */
export function profileCacheStep(entry: ProfileEntry, event: ProfileEvent): ProfileStepResult {
  if (event.type === "need") {
    const { now, ttlMs } = event;
    const known = entryValue(entry);
    const age = known ? now - known.fetchedAt : Number.POSITIVE_INFINITY;
    // A clock that went backwards reads as brand new, not as ancient.
    const state = !known
      ? "missing"
      : age < ttlMs
        ? "fresh"
        : age < ttlMs * STALE_FACTOR
          ? "stale"
          : "missing";
    if (entry.state === "loading") {
      // Someone is already fetching. Serve what was known if it is usable.
      return {
        entry,
        effect: "none",
        serve: known && state !== "missing" ? known.value : undefined,
      };
    }
    if (state === "fresh" && known) {
      return {
        entry: {
          state: "fresh",
          value: known.value,
          fetchedAt: known.fetchedAt,
        },
        effect: "none",
        serve: known.value,
      };
    }
    if (state === "stale" && known) {
      return {
        entry: { state: "loading", prior: known },
        effect: "refresh",
        serve: known.value,
      };
    }
    return { entry: { state: "loading" }, effect: "fetch" };
  }
  if (event.type === "fetched") {
    if (event.value && !("unavailable" in event.value)) {
      return {
        entry: { state: "fresh", value: event.value, fetchedAt: event.now },
        effect: "none",
        serve: event.value,
      };
    }
    return profileCacheStep(entry, { type: "failed" });
  }
  // failed
  const prior = entry.state === "loading" ? entry.prior : undefined;
  return prior
    ? {
        entry: {
          state: "stale",
          value: prior.value,
          fetchedAt: prior.fetchedAt,
        },
        effect: "none",
      }
    : { entry: { state: "missing" }, effect: "none" };
}

// ------------------------------------------------------------------ the driver

type Cache = {
  /** Insertion order is recency: a read or write moves the key last. */
  entries: Map<string, ProfileEntry>;
  /** The one in-flight settle per subject: resolves with what it learned. */
  inflight: Map<string, Promise<ProfileAnswer | undefined>>;
};

const cache: Cache = { entries: new Map(), inflight: new Map() };

/** Forgets every cached profile and in-flight fetch. For tests. */
export function resetProfileCache(): void {
  cache.entries.clear();
  cache.inflight.clear();
}

/** Seams for `resolveProfiles`; production passes none. */
export type ResolveProfilesOptions = {
  /** Keeps background refreshes alive after the response (`holdUntilSettled`). */
  ctx?: WaitUntilContext | null;
  now?: () => number;
  budgetMs?: number;
  /** Replaces the deployment's source. */
  source?: ProfileSource | null;
};

function sourceOf(env: PagesEnv, opts: ResolveProfilesOptions): ProfileSource | null {
  if (opts.source !== undefined) return opts.source;
  return organizationDirectory(env)?.profiles ?? null;
}

function touch(key: string, entry: ProfileEntry): void {
  cache.entries.delete(key);
  cache.entries.set(key, entry);
  while (cache.entries.size > MAX_CACHED_PROFILES) {
    // Evict the least recently used entry that nobody is waiting on.
    let evicted = false;
    for (const candidate of cache.entries.keys()) {
      if (cache.inflight.has(candidate)) continue;
      cache.entries.delete(candidate);
      evicted = true;
      break;
    }
    if (!evicted) break;
  }
}

/** Records the outcome of a batch fetch for `subjects` through the machine. */
function settle(
  subjects: ProfileSubject[],
  answer: Map<string, Profile | null | typeof PROFILE_UNAVAILABLE> | Error,
  now: number,
): Map<string, ProfileAnswer | undefined> {
  const learned = new Map<string, ProfileAnswer | undefined>();
  for (const subject of subjects) {
    const key = subjectKey(subject);
    const current = cache.entries.get(key) ?? { state: "missing" as const };
    let value: ProfileAnswer | undefined;
    if (!(answer instanceof Error) && answer.has(key)) {
      const got = answer.get(key);
      value =
        got === PROFILE_UNAVAILABLE
          ? { unavailable: true }
          : got
            ? { profile: got }
            : { absent: true };
    }
    const step = profileCacheStep(
      current,
      answer instanceof Error ? { type: "failed" } : { type: "fetched", now, value },
    );
    touch(key, step.entry);
    cache.inflight.delete(key);
    learned.set(key, value);
  }
  return learned;
}

/** What one call learned, and what it could not. Subjects are keyed by
 * `subjectKey`; the lists hold the subjects themselves. */
export type ResolveProfilesResult = {
  /** The profiles served now. */
  profiles: Map<string, Profile>;
  /** Subjects the provider says are gone: a final answer. */
  absent: ProfileSubject[];
  /** Subjects with no usable profile now, without asserting deletion. */
  unavailable: ProfileSubject[];
  /** Subjects whose fetch is still running; the cache fills when it lands. */
  pending: ProfileSubject[];
  /** Subjects whose fetch ended without an answer (a throw, or omitted). */
  failed: ProfileSubject[];
  /** Subjects past `MAX_SUBJECTS_PER_CALL`, never asked about. */
  omitted: ProfileSubject[];
  /** Whether every requested subject has a final answer (a profile or absent). */
  complete: boolean;
  /** When incomplete and a retry could help, how long to wait before it. */
  retryAfterMs?: number;
};

/** A Map that refuses writes: the answer a call returns is a snapshot. */
class ReadOnlyMap<K, V> extends Map<K, V> {
  constructor(entries: Iterable<readonly [K, V]>) {
    super();
    // `super(entries)` would call the overridden `set`.
    for (const [key, value] of entries) Map.prototype.set.call(this, key, value);
  }
  override set(): this {
    throw new TypeError("a resolved profile answer is read-only");
  }
  override delete(): boolean {
    throw new TypeError("a resolved profile answer is read-only");
  }
  override clear(): void {
    throw new TypeError("a resolved profile answer is read-only");
  }
}

/** The result of one call, frozen with its lists and a read-only profile map. */
function closed(result: ResolveProfilesResult): ResolveProfilesResult {
  return Object.freeze({
    ...result,
    profiles: new ReadOnlyMap(result.profiles),
    absent: Object.freeze(result.absent) as ProfileSubject[],
    unavailable: Object.freeze(result.unavailable) as ProfileSubject[],
    pending: Object.freeze(result.pending) as ProfileSubject[],
    failed: Object.freeze(result.failed) as ProfileSubject[],
    omitted: Object.freeze(result.omitted) as ProfileSubject[],
  });
}

/**
 * Like `resolveProfiles`, saying also which subjects it could not answer.
 * Never throws.
 */
export async function resolveProfilesDetailed(
  env: PagesEnv,
  subjects: readonly ProfileSubject[],
  opts: ResolveProfilesOptions = {},
): Promise<ResolveProfilesResult> {
  /** Written while the call waits; the answer returned is a copy of it. */
  const profiles = new Map<string, Profile>();
  const result: ResolveProfilesResult = {
    profiles: new Map(),
    absent: [],
    unavailable: [],
    pending: [],
    failed: [],
    omitted: [],
    complete: true,
  };
  let source: ProfileSource | null;
  try {
    source = sourceOf(env, opts);
  } catch {
    // Choosing the provider threw (a configuration or construction failure).
    // That is not "this deployment has no profiles": it may pass, so every
    // distinct subject is reported failed and the caller may ask again.
    const seen = new Set<string>();
    for (const subject of subjects) {
      const key = subjectKey(subject);
      if (seen.has(key)) continue;
      seen.add(key);
      if (seen.size > MAX_SUBJECTS_PER_CALL) result.omitted.push(subject);
      else result.failed.push(subject);
    }
    result.complete = result.failed.length + result.omitted.length === 0;
    if (result.failed.length) result.retryAfterMs = PROFILE_RETRY_AFTER_MS;
    return closed(result);
  }
  // No provider: nothing can ever answer, so there is nothing to wait for.
  if (!source || !subjects.length) return closed(result);
  const live = source;
  const clock = opts.now ?? Date.now;
  const budgetMs = opts.budgetMs ?? PROFILE_BUDGET_MS;
  const ttlMs = live.ttlMs;

  const distinct = new Map<string, ProfileSubject>();
  const seenOmitted = new Set<string>();
  for (const subject of subjects) {
    const key = subjectKey(subject);
    if (distinct.has(key) || seenOmitted.has(key)) continue;
    if (distinct.size < MAX_SUBJECTS_PER_CALL) distinct.set(key, subject);
    else {
      seenOmitted.add(key);
      result.omitted.push(subject);
    }
  }

  /** Where each subject stands in this answer. */
  const outcome = new Map<string, "served" | "absent" | "unavailable" | "failed" | "pending">();
  const record = (key: string, value: ProfileAnswer | undefined, ended: boolean) => {
    if (value && "profile" in value) {
      profiles.set(key, value.profile);
      outcome.set(key, "served");
    } else if (value && "unavailable" in value) outcome.set(key, "unavailable");
    else if (value) outcome.set(key, "absent");
    else if (ended) outcome.set(key, "failed");
  };

  const toFetch: ProfileSubject[] = [];
  const toRefresh: ProfileSubject[] = [];
  const waiting: Array<{
    key: string;
    promise: Promise<ProfileAnswer | undefined>;
  }> = [];
  for (const [key, subject] of distinct) {
    const current = cache.entries.get(key) ?? { state: "missing" as const };
    const step = profileCacheStep(current, {
      type: "need",
      now: clock(),
      ttlMs,
    });
    touch(key, step.entry);
    outcome.set(key, "pending");
    if (step.serve) record(key, step.serve, false);
    if (step.effect === "fetch") toFetch.push(subject);
    else if (step.effect === "refresh") toRefresh.push(subject);
    else if (!step.serve) {
      // Loading elsewhere with nothing to show: wait on that fetch.
      const promise = cache.inflight.get(key);
      if (promise) waiting.push({ key, promise });
    }
  }

  // One slot per concurrent source fetch, shared by every batch of this call.
  // A batch waits for a slot, so a subject queued behind a slow one is still
  // registered in flight (a concurrent caller waits on it instead of fetching
  // it again) and a fast batch is delivered the moment it settles.
  let slots = MAX_CONCURRENT_FETCHES;
  const waitingForSlot: Array<() => void> = [];
  const acquire = () =>
    slots > 0
      ? (slots--, Promise.resolve())
      : new Promise<void>((resolve) => waitingForSlot.push(resolve));
  const release = () => {
    const next = waitingForSlot.shift();
    if (next) next();
    else slots++;
  };
  const start = (batch: ProfileSubject[]) => {
    const work = (async () => {
      await acquire();
      let answer: Map<string, Profile | null | typeof PROFILE_UNAVAILABLE> | Error;
      try {
        answer = await live.fetch(batch);
      } catch (error) {
        answer = error instanceof Error ? error : new Error("profile source failed");
      } finally {
        release();
      }
      return settle(batch, answer, clock());
    })();
    for (const subject of batch) {
      const key = subjectKey(subject);
      cache.inflight.set(
        key,
        work.then((learned) => learned.get(key)),
      );
    }
    return work;
  };
  const batches = (list: ProfileSubject[]) => {
    const out: ProfileSubject[][] = [];
    for (let i = 0; i < list.length; i += PROFILE_FETCH_BATCH)
      out.push(list.slice(i, i + PROFILE_FETCH_BATCH));
    return out;
  };

  const pending: Array<Promise<void>> = [];
  // Foreground batches start first, so a stale value's background refresh
  // never takes a slot ahead of a subject nobody can show yet.
  for (const batch of batches(toFetch)) {
    const work = start(batch);
    // Fetches that outlive this call's budget finish for the next one.
    holdUntilSettled(opts.ctx, work);
    pending.push(
      work.then((learned) => {
        for (const [key, value] of learned) record(key, value, true);
      }),
    );
  }
  // A refresh answers from the stale value now; it must still finish when the
  // response is already on its way.
  for (const batch of batches(toRefresh)) holdUntilSettled(opts.ctx, start(batch));
  for (const { key, promise } of waiting)
    pending.push(promise.then((value) => record(key, value, true)));

  if (pending.length) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), budgetMs);
    });
    await Promise.race([Promise.all(pending).then(() => "done" as const), late]);
    clearTimeout(timer);
  }

  // Close the answer. A batch that lands after the budget still settles the
  // cache, but `record` writes only the working copies above: what is returned
  // is a read-only snapshot taken now.
  for (const [key, subject] of distinct) {
    const state = outcome.get(key);
    if (state === "absent") result.absent.push(subject);
    else if (state === "unavailable") result.unavailable.push(subject);
    else if (state === "pending" && !profiles.has(key)) result.pending.push(subject);
    else if (state === "failed" && !profiles.has(key)) result.failed.push(subject);
  }
  const unanswered = result.pending.length + result.failed.length + result.omitted.length;
  result.complete = unanswered === 0;
  // Pending and failed subjects may answer on a retry. Omitted ones never
  // will: the caller must ask for them in another call.
  if (result.pending.length + result.failed.length > 0)
    result.retryAfterMs = PROFILE_RETRY_AFTER_MS;
  return closed({ ...result, profiles: new Map(profiles) });
}

/**
 * The profiles for `subjects` that this deployment's provider can name, keyed
 * by `subjectKey`. Subjects it can't resolve, knows to be gone, or answers too
 * slowly for this call's budget are left out: the caller shows its snapshot.
 * Never throws. Use `resolveProfilesDetailed` to learn which were left out.
 *
 * Duplicates collapse and at most `MAX_SUBJECTS_PER_CALL` distinct subjects
 * are read; the rest are left out.
 */
export async function resolveProfiles(
  env: PagesEnv,
  subjects: readonly ProfileSubject[],
  opts: ResolveProfilesOptions = {},
): Promise<Map<string, Profile>> {
  return (await resolveProfilesDetailed(env, subjects, opts)).profiles;
}
