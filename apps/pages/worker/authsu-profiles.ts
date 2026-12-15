/** One read path for what authsu knows about a person, an agent or an
 * organization: its name and picture. Pages stores none of it. Each answer is
 * kept in this isolate for `FRESH_MS`, and a write to authsu
 * (authsu-writes.ts) drops the entry it changed.
 *
 * Every entry, keyed by `(issuer, kind, id)` (or `(issuer, owner, id)` for an
 * agent, which authsu shows only to its owner), has one lifecycle:
 *
 * - `absent`: nothing is known. A read starts a fetch.
 * - `fetching`: attempt `generation` is asking authsu. It holds the key until
 *   its fetch settles, or at most until `deadline`. `stale` is the last value
 *   known, if any, which a failed fetch falls back to.
 * - `fresh`: authsu answered. Reads use `value` until `until`.
 * - `known-absent`: authsu said the id does not exist, until `until`. Callers
 *   show their fallback, never an error.
 * - `failed`: the last fetch failed in a way that says nothing about the id.
 *   `stale` is the last value known, if any. Reads serve it until `until`
 *   (`FAILURE_MS`), then try again.
 * - `expired`: a fresh answer, an absence, a failure or an attempt is over.
 *   The entry leaves the table.
 *
 * A transient failure (network, 429, 5xx) is retried once. If the retry also
 * fails, the read serves the last known value, or `null` when there is none,
 * and the failure is kept for `FAILURE_MS` only, so authsu is not hammered and
 * a recovered authsu is noticed within seconds. A 401 or 403 means the token
 * is dead or lacks the scope: the read returns `null` and does not retry.
 *
 * Gateway requests never await a promise another request started
 * (isolate-setup.ts says why): the request that starts a fetch awaits it, and
 * the others poll the state on their own timers, as kilo-token-lease.ts does.
 *
 * The table holds names and picture URLs, never a token. */
import { issuerProfilePicture } from "@nteract/session";
import { authsuIssuer } from "./authsu-config.ts";
import { authsuFetch, discardBody, readLimited } from "./authsu-http.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type ProfileKind = "user" | "agent" | "org";
export type Profile = Readonly<{ name: string; picture: string | null }>;
export type ProfileEntryState =
  | { name: "absent" }
  | { name: "fetching"; generation: number; deadline: number; stale: Profile | null }
  | { name: "fresh"; value: Profile; until: number }
  | { name: "known-absent"; until: number }
  | { name: "failed"; stale: Profile | null; until: number }
  | { name: "expired" };
export type ProfileEvent =
  | { type: "start"; generation: number; now: number; deadline: number }
  | { type: "settle"; generation: number; now: number; value: Profile; until: number }
  | { type: "absent"; generation: number; until: number }
  | { type: "fail"; generation: number; now: number; until: number }
  | { type: "expire"; now: number }
  | { type: "drop" };
export type ProfileTransitionResult = { state: ProfileEntryState; rejected?: string };

/** How long an answer is used before authsu is asked again. */
export const FRESH_MS = 5 * 60 * 1000;
/** How long a failed fetch is remembered, so a dead authsu is not asked once
 * per read. */
export const FAILURE_MS = 5_000;
/** The longest one fetch (both tries) holds its key. */
export const HOLD_MS = 25_000;
/** The pause before the one retry. */
export const RETRY_MS = 250;
/** How many entries one isolate remembers. */
export const MAX_ENTRIES = 1000;
/** How many fetches one isolate runs at once, matching the six outbound
 * requests a Worker may wait on. */
export const MAX_IN_FLIGHT = 6;
const POLL_MS = 5;
const MAX_NAME_LENGTH = 128;
const ID = /^[A-Za-z0-9._:-]{1,128}$/u;

/** When an entry's time is over, or undefined for one with no end. */
function endOf(state: ProfileEntryState): number | undefined {
  if (state.name === "fetching") return state.deadline;
  if (state.name === "fresh" || state.name === "known-absent" || state.name === "failed")
    return state.until;
  return undefined;
}

/** The value a failed fetch falls back to: the last one this entry knew. */
function lastKnown(state: ProfileEntryState): Profile | null {
  if (state.name === "fresh") return state.value;
  if (state.name === "fetching" || state.name === "failed") return state.stale;
  return null;
}

/**
 * One entry's transition. Events:
 *
 * - `start` (`generation`, `now`, `deadline`): a read begins a fetch, which
 *   holds the key until `deadline`. Refused while a fresh value or an absence
 *   is live or a fetch holds the key. It keeps a value that went stale as the
 *   fallback.
 * - `settle` (`generation`, `now`, `value`, `until`): the fetch succeeded,
 *   even after the read that started it gave up.
 * - `absent` (`generation`, `until`): authsu said the id does not exist.
 * - `fail` (`generation`, `now`, `until`): the fetch failed. The entry keeps
 *   its last value as `stale` until `until`, then leaves. An `until` that is
 *   not after `now` leaves at once.
 * - `expire` (`now`): a value, an absence or a fetch is over.
 * - `drop`: a write changed the entry, so it leaves at once. A fetch in
 *   flight is left running; its answer changes nothing (stale generation).
 *
 * `settle`, `absent` and `fail` change only the fetch they name, so a late
 * answer from an abandoned or dropped fetch changes nothing. Returns
 * `{ state }`, or `{ state, rejected }` with the state unchanged.
 */
export function profileTransition(
  state: ProfileEntryState,
  event: ProfileEvent,
): ProfileTransitionResult {
  const reject = (rejected: string): ProfileTransitionResult => ({ state, rejected });
  const current =
    state.name === "fetching" && "generation" in event && state.generation === event.generation;
  switch (event.type) {
    case "start":
      if (state.name === "fresh" && event.now < state.until) return reject("the value is fresh");
      if (state.name === "known-absent" && event.now < state.until)
        return reject("the absence is live");
      if (state.name === "failed" && event.now < state.until) return reject("the failure is live");
      if (state.name === "fetching" && event.now < state.deadline)
        return reject("a fetch holds the key");
      return {
        state: {
          name: "fetching",
          generation: event.generation,
          deadline: event.deadline,
          stale: lastKnown(state),
        },
      };
    case "settle":
      if (!current) return reject("not the running fetch");
      return {
        state:
          event.until > event.now
            ? { name: "fresh", value: event.value, until: event.until }
            : { name: "expired" },
      };
    case "absent":
      if (!current) return reject("not the running fetch");
      return { state: { name: "known-absent", until: event.until } };
    case "fail":
      if (!current) return reject("not the running fetch");
      // A failure that is already over leaves nothing, as a settled value does.
      return {
        state:
          event.until > event.now
            ? { name: "failed", stale: state.stale, until: event.until }
            : { name: "expired" },
      };
    case "expire": {
      const end = endOf(state);
      if (end === undefined) return reject("nothing to expire");
      if (event.now < end) return reject("not yet over");
      return { state: { name: "expired" } };
    }
    case "drop":
      return { state: { name: "expired" } };
    default:
      return reject("unknown event");
  }
}

/**
 * What a read does in `state` at `now`: `use` the fresh value, `absent` for a
 * known absence, `wait` for the running fetch, or `start` a fetch.
 */
export function profileAction(
  state: ProfileEntryState,
  now: number,
): "use" | "absent" | "failed" | "wait" | "start" {
  if (state.name === "fresh" && now < state.until) return "use";
  if (state.name === "failed" && now < state.until) return "failed";
  if (state.name === "known-absent" && now < state.until) return "absent";
  if (state.name === "fetching" && now < state.deadline) return "wait";
  return "start";
}

/** What one fetch of authsu came to. `unauthorized` is a dead token or a
 * missing scope; `unavailable` is a failure a retry may clear. */
export type FetchOutcome =
  | { type: "found"; value: Profile }
  | { type: "not-found" }
  | { type: "unauthorized" }
  | { type: "unavailable" };

/**
 * `name` and `picture` from an authsu body for `kind`, or null for a body
 * that is not one. The picture is kept only in its URL form on the issuer's
 * origin (`issuerProfilePicture`); `sprite:` and `monogram:` forms, and any
 * other origin, are no picture, and the viewer shows initials.
 */
export function parseProfile(issuer: string, value: unknown): Profile | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { name, picture } = value as { name?: unknown; picture?: unknown };
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > MAX_NAME_LENGTH) return null;
  return Object.freeze({ name: trimmed, picture: issuerProfilePicture(issuer, picture) ?? null });
}

/** authsu's route for one id. */
export function profilePath(kind: ProfileKind, id: string): string | null {
  if (!ID.test(id)) return null;
  const encoded = encodeURIComponent(id);
  if (kind === "agent") return `/api/agent/${encoded}`;
  if (kind === "org") return `/api/org/${encoded}`;
  return null;
}

/**
 * One GET of authsu for `id`, as a `FetchOutcome`. People are read through
 * the organization directory (a colleague by `memberId`), so `user` takes
 * `organizationId`; agents and organizations are plain GETs.
 */
export async function fetchProfile(
  fetcher: typeof fetch,
  issuer: string,
  kind: ProfileKind,
  id: string,
  token: string,
  organizationId?: string,
): Promise<FetchOutcome> {
  let response: Response;
  try {
    if (kind === "user") {
      if (!organizationId || !ID.test(organizationId) || !ID.test(id))
        return { type: "unauthorized" };
      response = await authsuFetch(
        fetcher,
        `${issuer}/api/org/${encodeURIComponent(organizationId)}/directory`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ memberId: id }),
        },
      );
    } else {
      const path = profilePath(kind, id);
      if (!path) return { type: "not-found" };
      response = await authsuFetch(fetcher, `${issuer}${path}`, {
        headers: { authorization: `Bearer ${token}` },
      });
    }
  } catch {
    return { type: "unavailable" };
  }
  if (response.status === 401 || response.status === 403) {
    await discardBody(response);
    return { type: "unauthorized" };
  }
  if (response.status === 404) {
    await discardBody(response);
    return { type: "not-found" };
  }
  if (response.status === 429 || response.status >= 500) {
    await discardBody(response);
    return { type: "unavailable" };
  }
  if (!response.ok) {
    await discardBody(response);
    return { type: "not-found" };
  }
  let body: unknown;
  try {
    body = JSON.parse(await readLimited(response));
  } catch {
    return { type: "unavailable" };
  }
  if (kind === "user") {
    const members = (body as { members?: unknown })?.members;
    if (!Array.isArray(members)) return { type: "unavailable" };
    const member = members.find((m) => m && typeof m === "object" && m.id === id);
    if (!member) return { type: "not-found" };
    const value = parseProfile(issuer, member);
    return value ? { type: "found", value } : { type: "not-found" };
  }
  const value = parseProfile(issuer, body);
  return value ? { type: "found", value } : { type: "not-found" };
}

export type AuthsuProfilesOptions = {
  fetcher?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  freshMs?: number;
  holdMs?: number;
  retryMs?: number;
  pollMs?: number;
  maxEntries?: number;
  maxInFlight?: number;
};

export type ProfileRequest = {
  kind: ProfileKind;
  id: string;
  /** Whose view this is. Agents are visible only to their owner, so it is
   * part of an agent's key. For people and organizations it is ignored. */
  owner?: string;
  /** For a person, the organization to look them up in. */
  organizationId?: string;
  /** An unexpired token for authsu's API, or null when there is none. Used
   * only when there is no fresh entry; never stored. */
  token: string | null;
};

export type AuthsuProfiles = {
  read: (issuer: string, request: ProfileRequest) => Promise<Profile | null>;
  drop: (issuer: string, kind: ProfileKind, id: string, owner?: string) => void;
  size: () => number;
  state: (issuer: string, kind: ProfileKind, id: string, owner?: string) => ProfileEntryState;
  inFlight: () => number;
  clear: () => void;
};

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The cache key. An agent is visible only to its owner at authsu, so its key
 * names the owner and one person's hit never answers another's. */
export function profileKey(issuer: string, kind: ProfileKind, id: string, owner?: string): string {
  return JSON.stringify([issuer, kind, kind === "agent" ? (owner ?? "") : "", id]);
}

/**
 * A profile table for one isolate. `read` returns the fresh value for a
 * `(kind, id)`, or fetches it. It resolves to `null` for an id authsu does not
 * know, for a dead token, and for a failed fetch with no earlier value, so the
 * caller always has a fallback to show. It never throws for what authsu does.
 */
export function authsuProfiles({
  fetcher = fetch,
  now = Date.now,
  sleep = realSleep,
  freshMs = FRESH_MS,
  holdMs = HOLD_MS,
  retryMs = RETRY_MS,
  pollMs = POLL_MS,
  maxEntries = MAX_ENTRIES,
  maxInFlight = MAX_IN_FLIGHT,
}: AuthsuProfilesOptions = {}): AuthsuProfiles {
  const entries: Map<string, ProfileEntryState> = new Map();
  let generations = 0;

  const stateOf = (key: string): ProfileEntryState => entries.get(key) ?? { name: "absent" };

  const step = (key: string, event: ProfileEvent) => {
    const result = profileTransition(stateOf(key), event);
    if (result.rejected) return result;
    entries.delete(key);
    if (result.state.name !== "expired") entries.set(key, result.state);
    return result;
  };

  const inFlight = (at: number) => {
    let count = 0;
    for (const state of entries.values())
      if (state.name === "fetching" && at < state.deadline) count++;
    return count;
  };

  const admit = (at: number) => {
    if (entries.size < maxEntries) return true;
    for (const [key, state] of entries) {
      const end = endOf(state);
      if (state.name !== "fetching" && (end === undefined || at >= end)) {
        entries.delete(key);
        return true;
      }
    }
    // Only fresh values and running fetches remain: the oldest fresh one goes.
    for (const [key, state] of entries)
      if (state.name !== "fetching") {
        entries.delete(key);
        return true;
      }
    return false;
  };

  async function fetchTwice(request: ProfileRequest, issuer: string): Promise<FetchOutcome> {
    const attempt = () =>
      fetchProfile(
        fetcher,
        issuer,
        request.kind,
        request.id,
        request.token as string,
        request.organizationId,
      );
    const first = await attempt();
    if (first.type !== "unavailable") return first;
    await sleep(retryMs);
    return attempt();
  }

  const read: AuthsuProfiles["read"] = async (issuer, request) => {
    const key = profileKey(issuer, request.kind, request.id, request.owner);
    const deadline = now() + holdMs;
    for (;;) {
      if (now() >= deadline) return null;
      const state = stateOf(key);
      const action = profileAction(state, now());
      if (action === "use" && state.name === "fresh") return state.value;
      if (action === "absent") return null;
      if (action === "failed" && state.name === "failed") return state.stale;
      if (action === "start") break;
      await sleep(Math.min(pollMs, Math.max(1, deadline - now())));
    }
    const at = now();
    // The elapsed value stays in the table until a fetch replaces it, so a
    // failed fetch can still serve it: `start` carries it forward as `stale`.
    const before = stateOf(key);
    const stale = lastKnown(before);
    if (!request.token) return stale;
    if (inFlight(at) >= maxInFlight) return stale;
    if (!entries.has(key) && !admit(at)) return null;
    const generation = ++generations;
    const started = step(key, { type: "start", generation, now: at, deadline: at + holdMs });
    if (started.rejected) return null;
    const outcome = await fetchTwice(request, issuer);
    const settledAt = now();
    if (outcome.type === "found") {
      step(key, {
        type: "settle",
        generation,
        now: settledAt,
        value: outcome.value,
        until: settledAt + freshMs,
      });
      return outcome.value;
    }
    if (outcome.type === "not-found") {
      step(key, { type: "absent", generation, until: settledAt + freshMs });
      return null;
    }
    if (outcome.type === "unauthorized") {
      // A dead token or a missing scope says this reader may not see the
      // value: nothing is served from before, and nothing is kept.
      step(key, { type: "fail", generation, now: settledAt, until: settledAt });
      console.warn(JSON.stringify({ event: "pages.authsu.profile", state: "unauthorized" }));
      return null;
    }
    step(key, { type: "fail", generation, now: settledAt, until: settledAt + FAILURE_MS });
    // A transient failure twice over: the last known value, if there is one.
    return stale;
  };

  return {
    read,
    drop(issuer, kind, id, owner) {
      step(profileKey(issuer, kind, id, owner), { type: "drop" });
    },
    size: () => entries.size,
    state: (issuer, kind, id, owner) => stateOf(profileKey(issuer, kind, id, owner)),
    inFlight: () => inFlight(now()),
    clear: () => entries.clear(),
  };
}

/** The table every request in this isolate reads through. */
export const profiles = authsuProfiles();

/**
 * The issuer to read through for `env`, or null when this deployment does
 * not use authsu.
 */
export function profileIssuer(env: PagesEnv | null | undefined): string | null {
  try {
    return authsuIssuer(env);
  } catch {
    return null;
  }
}

/**
 * Whether authsu owns agent names and pictures on this deployment. Where it
 * does, Pages' own agent profile system (agent-profiles.ts) is off: a label
 * kept in Pages would contradict the owner's name at authsu. Kilo and local
 * deployments keep it.
 */
export const authsuOwnsAgentProfiles = (env: PagesEnv | null | undefined): boolean =>
  profileIssuer(env) !== null;
