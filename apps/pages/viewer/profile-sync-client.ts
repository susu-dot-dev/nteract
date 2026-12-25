// Browser profile sync client (zero Automerge WASM):
// - Manages one Hibernatable WebSocket per profile shard (`GET /api/profiles/sync`)
//   driven by `profileShardStep` with valid browser close codes (`1000` / `4000-4999`).
// - Sends in-band JSON `subscribe` frames carrying `{ auto, grants, known }` and
//   receives incremental `snapshot` (only `version > known`) and live `update` pushes.
// - Works identically on Home / Inbox / Sharing / Projects (self + org `auto` mode)
//   and on open Pages (Page-scoped capability grants via `POST /api/pages/:id/profile-grants`).
// - Persists versioned JSON records into `LocalStore` (`profile-local-cache.ts`) with
//   atomic `incoming.version > existing.version` convergence across tabs and offline boots.
import { BehaviorSubject, Subscription, fromEvent, timer } from "rxjs";
import { normalizeReadAgentId, type AgentId } from "../model/agent-id.ts";
import {
  MAX_GRANTS_PER_SUBSCRIBE,
  MAX_KEYS_PER_UNSUBSCRIBE,
  MAX_KNOWN_PER_SUBSCRIBE,
  agentProfileKey,
  orgProfileKey,
  parseProfileServerMessage,
  userProfileKey,
  type ProfileClientMessage,
  type ProfileRecord,
  type ProfileSnapshotMessage,
} from "../model/profile-subject.ts";
import {
  agentPictureKey,
  agentProfileSlug,
  normalizeAgentAvatarPath,
} from "../shared/agent-avatars.ts";
import { LocalStore } from "./local-store.ts";
import {
  PROFILE_LOCAL_CACHE_DATABASE,
  deleteCachedProfileRecords,
  mergeCachedProfileRecords,
  readCachedProfileRecords,
} from "./profile-local-cache.ts";
import {
  PROFILE_GRANT_IDLE,
  PROFILE_SHARD_STOPPED,
  profileGrantRenewDelayMs,
  profileGrantStep,
  profileShardStep,
  type ProfileGrantEvent,
  type ProfileGrantState,
  type ProfileShardEvent,
  type ProfileShardState,
} from "./profile-sync-machines.ts";
import type { OrganizationProfileRef, SubjectProfile, SubjectProfiles } from "./response-values.ts";

export const DEFAULT_PROFILE_SHARD = "default";
export const PROFILE_GRANT_BATCH = 50;
export const PROFILE_ADMISSION_TIMEOUT_MS = 10_000;
export const PROFILE_NEGATIVE_ADMISSION_TTL_MS = 30_000;

export const EMPTY_SUBJECT_PROFILES: SubjectProfiles = Object.freeze({
  users: Object.freeze(Object.create(null) as Record<string, SubjectProfile>),
  agents: Object.freeze(Object.create(null) as Record<string, SubjectProfile>),
  agentPairs: Object.freeze(Object.create(null) as Record<string, SubjectProfile>),
});

export type ProfileActorTarget = { principal: string; actorId: string };
export type ProfileAgentTarget = { principal: string; agent: string };
export type ProfileTargets = {
  principals: readonly string[];
  actors: readonly ProfileActorTarget[];
  agents?: readonly ProfileAgentTarget[];
};

export type ProfileSocketLike = {
  readyState: number;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
};

export type ProfileSyncClientOptions = {
  /** Optional open Page ID. Omit on Home/Inbox/Shell routes for self + org live push only. */
  pageId?: string;
  readerPrincipal: string;
  /** Subscribe to the signed-in reader's own user profile via `auto: true`. */
  includeSelf?: boolean;
  /** Subscribe to the signed-in reader's organizations via `auto: true`. */
  organizations?: readonly OrganizationProfileRef[];
  fetch?: typeof fetch;
  createSocket?: (url: string) => ProfileSocketLike;
  store?: Pick<LocalStore, "run"> | null;
  now?: () => number;
  origin?: string;
  negativeAdmissionTtlMs?: number;
};

type PageGrantResponse = {
  shard: string;
  grant: string | null;
  exp: number | null;
  keys: {
    users: Record<string, string>;
    agentPairs: Record<string, string>;
  };
  readerPrincipal: string;
  admittedActors: Array<{ principal: string; actorId: string }>;
  admittedAgents?: Array<{ principal: string; agent: string }>;
  agentAvatars?: Record<string, string>;
  notAdmitted?: {
    principals?: string[];
    actors?: Array<{ principal: string; actorId: string }>;
    agents?: Array<{ principal: string; agent: string }>;
  };
};

type ShardGrantEntry = {
  token: string;
  exp: number;
  keys: string[];
};

export const actorPairKey = (principal: string, actorId: string): string =>
  JSON.stringify([principal, actorId]);
export const compareActorRefs = (a: ProfileActorTarget, b: ProfileActorTarget): number =>
  (a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0) ||
  (a.actorId < b.actorId ? -1 : a.actorId > b.actorId ? 1 : 0);
const FATAL_CLOSE_CODES = new Set([4401, 4403]);
const WS_OPEN = 1;

function randomConnectionId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `p_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function defaultOrigin(): string {
  if (typeof location !== "undefined" && location.origin && location.origin !== "null") {
    return location.origin;
  }
  return "http://localhost";
}

function profileSyncSocketUrl(origin: string, shard: string): string {
  const url = new URL("/api/profiles/sync", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (shard !== DEFAULT_PROFILE_SHARD) url.searchParams.set("shard", shard);
  return url.toString();
}

function defaultCreateSocket(url: string): ProfileSocketLike {
  const Socket = typeof window !== "undefined" ? window.WebSocket : globalThis.WebSocket;
  if (typeof Socket !== "function") {
    throw new Error("WebSocket is not available");
  }
  return new Socket(url) as unknown as ProfileSocketLike;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseGrantResponse(value: unknown): PageGrantResponse | null {
  if (!isObject(value)) return null;
  if (typeof value.shard !== "string" || value.shard.length === 0) return null;
  if (!(value.grant === null || typeof value.grant === "string")) return null;
  if (!(value.exp === null || (typeof value.exp === "number" && Number.isFinite(value.exp)))) {
    return null;
  }
  if (typeof value.readerPrincipal !== "string" || value.readerPrincipal.length === 0) return null;
  if (!isObject(value.keys) || !isObject(value.keys.users) || !isObject(value.keys.agentPairs)) {
    return null;
  }
  if (!Array.isArray(value.admittedActors)) return null;
  return value as unknown as PageGrantResponse;
}

function sameSubjectProfile(a: SubjectProfile | undefined, b: SubjectProfile): boolean {
  if (!a) return false;
  return (
    a.displayName === b.displayName && a.pictureUrl === b.pictureUrl && a.removed === b.removed
  );
}

/**
 * Manages one shard's WebSocket connection, in-band `subscribe` / `unsubscribe`
 * messages, automatic reconnect with exponential backoff, and live `snapshot` /
 * `update` dispatch.
 */
class ShardConnection {
  readonly shard: string;
  #origin: string;
  #createSocket: (url: string) => ProfileSocketLike;
  #now: () => number;
  #onSnapshot: (msg: ProfileSnapshotMessage) => void;
  #onUpdate: (records: readonly ProfileRecord[]) => void;
  #onRejectedGrants: (tokens: readonly string[]) => void;
  #onAuthFailed: () => void;
  #getKnownVersion: (key: string) => number;

  #state: ProfileShardState = PROFILE_SHARD_STOPPED;
  #socket: ProfileSocketLike | null = null;
  #retrySub: Subscription | null = null;
  #onlineSub: Subscription | null = null;
  #generation = 0;

  #wantAuto = false;
  #autoKeys: Set<string> = new Set();
  #grants: Map<string, ShardGrantEntry> = new Map();
  #pendingTokens: Set<string> = new Set();
  #pendingAuto = false;
  #serverEpoch: string | undefined;

  constructor(options: {
    shard: string;
    origin: string;
    createSocket: (url: string) => ProfileSocketLike;
    now: () => number;
    onSnapshot: (msg: ProfileSnapshotMessage) => void;
    onUpdate: (records: readonly ProfileRecord[]) => void;
    onRejectedGrants: (tokens: readonly string[]) => void;
    onAuthFailed: () => void;
    getKnownVersion: (key: string) => number;
  }) {
    this.shard = options.shard;
    this.#origin = options.origin;
    this.#createSocket = options.createSocket;
    this.#now = options.now;
    this.#onSnapshot = options.onSnapshot;
    this.#onUpdate = options.onUpdate;
    this.#onRejectedGrants = options.onRejectedGrants;
    this.#onAuthFailed = options.onAuthFailed;
    this.#getKnownVersion = options.getKnownVersion;
  }

  get state(): ProfileShardState {
    return this.#state;
  }

  #transition(event: ProfileShardEvent): ProfileShardState {
    this.#state = profileShardStep(this.#state, event);
    return this.#state;
  }

  #ensureOnlineListener(): void {
    if (this.#onlineSub) return;
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    this.#onlineSub = fromEvent(window, "online").subscribe(() => {
      if (this.#state.status !== "reconnecting") return;
      this.#cancelRetry();
      const next = this.#transition({ type: "online", senderId: randomConnectionId() });
      if (next.status === "connecting") this.#openSocket();
    });
  }

  #cancelRetry(): void {
    this.#retrySub?.unsubscribe();
    this.#retrySub = null;
  }

  #closeSocket(code = 1000, reason = "client_close"): void {
    const ws = this.#socket;
    this.#socket = null;
    if (!ws) return;
    try {
      ws.close(code, reason);
    } catch {
      /* ignore close errors */
    }
  }

  #send(message: ProfileClientMessage): boolean {
    const ws = this.#socket;
    if (!ws || ws.readyState !== WS_OPEN) return false;
    try {
      ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  #pruneExpiredGrants(): void {
    const now = this.#now();
    for (const [token, entry] of this.#grants) {
      if (entry.exp <= now) {
        this.#grants.delete(token);
        this.#pendingTokens.delete(token);
      }
    }
  }

  #buildKnownMap(keys: Iterable<string>): Record<string, number> {
    const known: Record<string, number> = {};
    for (const key of keys) {
      const version = this.#getKnownVersion(key);
      if (version > 0) known[key] = version;
    }
    return known;
  }

  #sendUnsubscribe(keys: readonly string[]): void {
    if (this.#state.status !== "connected" || keys.length === 0) return;
    for (let i = 0; i < keys.length; i += MAX_KEYS_PER_UNSUBSCRIBE) {
      this.#send({ type: "unsubscribe", keys: keys.slice(i, i + MAX_KEYS_PER_UNSUBSCRIBE) });
    }
  }

  #flushSubscriptions(fullResync: boolean): void {
    if (this.#state.status !== "connected") return;
    this.#pruneExpiredGrants();

    let includeAuto = fullResync ? this.#wantAuto : this.#pendingAuto;
    const tokens = fullResync ? [...this.#grants.keys()] : [...this.#pendingTokens];
    if (!includeAuto && tokens.length === 0) return;

    const sendChunk = (chunkAuto: boolean, chunkTokens: string[], chunkKeys: Set<string>) => {
      const known = this.#buildKnownMap(chunkKeys);
      const sent = this.#send({
        type: "subscribe",
        ...(chunkAuto && { auto: true }),
        ...(chunkTokens.length > 0 && { grants: chunkTokens }),
        ...(this.#serverEpoch && { epoch: this.#serverEpoch }),
        ...(Object.keys(known).length > 0 && { known }),
      });
      if (sent) {
        if (chunkAuto) this.#pendingAuto = false;
        for (const token of chunkTokens) this.#pendingTokens.delete(token);
      }
      return sent;
    };

    if (tokens.length === 0) {
      sendChunk(true, [], new Set(this.#autoKeys));
      return;
    }

    let chunkAuto = includeAuto;
    let chunkTokens: string[] = [];
    let chunkKeys = new Set<string>(chunkAuto ? this.#autoKeys : []);

    for (const token of tokens) {
      const entry = this.#grants.get(token);
      if (!entry) {
        this.#pendingTokens.delete(token);
        continue;
      }
      const wouldExceedGrants = chunkTokens.length >= MAX_GRANTS_PER_SUBSCRIBE;
      const wouldExceedKnown =
        chunkTokens.length > 0 && chunkKeys.size + entry.keys.length > MAX_KNOWN_PER_SUBSCRIBE;
      if (wouldExceedGrants || wouldExceedKnown) {
        if (!sendChunk(chunkAuto, chunkTokens, chunkKeys)) return;
        chunkAuto = false;
        chunkTokens = [];
        chunkKeys = new Set();
      }
      chunkTokens.push(token);
      for (const key of entry.keys) {
        if (chunkKeys.size < MAX_KNOWN_PER_SUBSCRIBE) chunkKeys.add(key);
      }
    }

    if (chunkAuto || chunkTokens.length > 0) {
      sendChunk(chunkAuto, chunkTokens, chunkKeys);
    }
  }

  #ensureStarted(): void {
    if (this.#state.status === "fatal") return;
    this.#ensureOnlineListener();
    if (this.#state.status === "stopped") {
      const next = this.#transition({ type: "start", senderId: randomConnectionId() });
      if (next.status === "connecting") this.#openSocket();
    }
  }

  #openSocket(): void {
    this.#closeSocket(1000, "reconnect");
    const generation = ++this.#generation;
    const url = profileSyncSocketUrl(this.#origin, this.shard);
    let ws: ProfileSocketLike;
    try {
      ws = this.#createSocket(url);
    } catch {
      this.#handleClose(generation, 1006);
      return;
    }
    this.#socket = ws;

    const onOpen = () => {
      if (generation !== this.#generation || this.#socket !== ws) return;
      this.#transition({ type: "open" });
      this.#flushSubscriptions(true);
    };

    const onMessage = (event: Event) => {
      if (generation !== this.#generation || this.#socket !== ws) return;
      const data = (event as MessageEvent).data;
      const text =
        typeof data === "string"
          ? data
          : data instanceof ArrayBuffer
            ? new TextDecoder().decode(new Uint8Array(data))
            : ArrayBuffer.isView(data)
              ? new TextDecoder().decode(data)
              : null;
      if (text === null) return;
      const msg = parseProfileServerMessage(text);
      if (!msg) return;
      if (msg.type === "snapshot") {
        if (msg.epoch) this.#serverEpoch = msg.epoch;
        this.#onSnapshot(msg);
        if (msg.rejectedGrants && msg.rejectedGrants.length > 0) {
          for (const token of msg.rejectedGrants) {
            this.#grants.delete(token);
            this.#pendingTokens.delete(token);
          }
          this.#onRejectedGrants(msg.rejectedGrants);
        }
      } else if (msg.type === "update") {
        if (msg.profiles.length > 0) this.#onUpdate(msg.profiles);
      } else if (msg.type === "error" && msg.code === "grant_limit_exceeded") {
        // Force a clean reconnect so stale server-side subscription rows are
        // discarded and only active deduplicated grants are re-subscribed.
        this.#closeSocket(4000, "resync_grants");
        this.#handleClose(generation, 4000);
      }
    };

    const onClose = (event: Event) => {
      const code =
        typeof (event as CloseEvent).code === "number" ? (event as CloseEvent).code : 1006;
      this.#handleClose(generation, code);
    };

    const onError = () => {
      if (generation !== this.#generation || this.#socket !== ws) return;
      // Wait for the matching close event; if the fixture didn't fire close, force a clean close.
      if (ws.readyState === WS_OPEN) {
        try {
          ws.close(4000, "transport_error");
        } catch {
          /* ignore */
        }
      }
    };

    ws.addEventListener("open", onOpen);
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
    ws.addEventListener("error", onError);

    // Handle pre-opened mock sockets (e.g. Cloudflare `FixtureWebSocket` readyState === 1).
    if (ws.readyState === WS_OPEN) {
      queueMicrotask(() => {
        if (generation !== this.#generation || this.#socket !== ws) return;
        if (this.#state.status === "connecting") onOpen();
      });
    }
  }

  #handleClose(generation: number, code: number): void {
    if (generation !== this.#generation) return;
    this.#socket = null;
    const fatal = FATAL_CLOSE_CODES.has(code);
    const next = this.#transition({ type: "close", fatal });
    if (next.status === "fatal") {
      this.#cancelRetry();
      this.#onAuthFailed();
      return;
    }
    if (next.status === "reconnecting") {
      this.#cancelRetry();
      this.#retrySub = timer(next.delayMs).subscribe(() => {
        this.#retrySub = null;
        if (this.#state.status !== "reconnecting") return;
        const connecting = this.#transition({ type: "retry", senderId: randomConnectionId() });
        if (connecting.status === "connecting") this.#openSocket();
      });
    }
  }

  setAutoKeys(keys: readonly string[]): void {
    const nextKeys = new Set(keys);
    const dropped: string[] = [];
    for (const key of this.#autoKeys) {
      if (nextKeys.has(key)) continue;
      let coveredByGrant = false;
      for (const entry of this.#grants.values()) {
        if (entry.keys.includes(key)) {
          coveredByGrant = true;
          break;
        }
      }
      if (!coveredByGrant) dropped.push(key);
    }

    let added = !this.#wantAuto && nextKeys.size > 0;
    for (const key of nextKeys) {
      if (!this.#autoKeys.has(key)) {
        added = true;
        break;
      }
    }

    this.#autoKeys = nextKeys;
    if (dropped.length > 0) this.#sendUnsubscribe(dropped);

    if (nextKeys.size === 0) {
      this.#wantAuto = false;
      this.#pendingAuto = false;
      return;
    }

    this.#wantAuto = true;
    if (added) this.#pendingAuto = true;
    this.#ensureStarted();
    if (this.#state.status === "connected") this.#flushSubscriptions(false);
  }

  attachGrant(token: string, exp: number, keys: readonly string[]): void {
    if (this.#state.status === "fatal") return;
    this.#pruneExpiredGrants();
    const newKeySet = new Set(keys);
    // Drop superseded keys from older grants with <= expiry so reconnects never accumulate redundant tokens.
    for (const [oldToken, oldEntry] of this.#grants) {
      if (oldToken === token || oldEntry.exp > exp) continue;
      const remaining = oldEntry.keys.filter((k) => !newKeySet.has(k));
      if (remaining.length === 0) {
        this.#grants.delete(oldToken);
        this.#pendingTokens.delete(oldToken);
      } else if (remaining.length !== oldEntry.keys.length) {
        oldEntry.keys = remaining;
      }
    }
    this.#grants.set(token, { token, exp, keys: [...newKeySet] });
    this.#pendingTokens.add(token);
    this.#ensureStarted();
    if (this.#state.status === "connected") this.#flushSubscriptions(false);
  }

  unsubscribeKeys(keys: readonly string[]): void {
    if (keys.length === 0) return;
    const dropSet = new Set(keys);
    for (const [token, entry] of this.#grants) {
      const remaining = entry.keys.filter((k) => !dropSet.has(k));
      if (remaining.length === 0) {
        this.#grants.delete(token);
        this.#pendingTokens.delete(token);
      } else if (remaining.length !== entry.keys.length) {
        entry.keys = remaining;
      }
    }
    const toUnsubscribe = [...dropSet].filter((k) => !this.#autoKeys.has(k));
    this.#sendUnsubscribe(toUnsubscribe);
  }

  stop(): void {
    this.#generation++;
    this.#cancelRetry();
    this.#onlineSub?.unsubscribe();
    this.#onlineSub = null;
    this.#closeSocket(1000, "client_stop");
    this.#grants.clear();
    this.#pendingTokens.clear();
    this.#autoKeys.clear();
    this.#wantAuto = false;
    this.#pendingAuto = false;
    this.#transition({ type: "stop" });
  }
}

export class ProfileSyncClient {
  readonly readerPrincipal: string;

  #pageId: string | undefined;
  #includeSelf: boolean;
  #organizations: OrganizationProfileRef[];
  #fetch: typeof fetch;
  #createSocket: (url: string) => ProfileSocketLike;
  #store: Pick<LocalStore, "run"> | null;
  #ownedStore: LocalStore | null = null;
  #now: () => number;
  #origin: string;
  #negativeAdmissionTtlMs: number;

  #started = false;
  #stopped = false;
  #grantState: ProfileGrantState = PROFILE_GRANT_IDLE;
  #shards: Map<string, ShardConnection> = new Map();
  #renewSub: Subscription | null = null;
  #retrySub: Subscription | null = null;
  #negativeRetrySub: Subscription | null = null;
  #onlineSub: Subscription | null = null;
  #admitGeneration = 0;
  #autoSyncGeneration = 0;
  #serverEpoch: string | null = null;

  // Target sets & forward indices from subjects to opaque 32-hex subject keys.
  #wantedPrincipals: Set<string> = new Set();
  #wantedActors: Map<string, { principal: string; actorId: AgentId }> = new Map();
  #wantedAgents: Map<string, { principal: string; agent: string }> = new Map();

  #principalToKey: Map<string, string> = new Map();
  #actorPairToKey: Map<string, string> = new Map();
  #orgIdToKey: Map<string, string> = new Map();

  // Admission state.
  #admittedPrincipals: Set<string> = new Set();
  #admittedActorPairs: Set<string> = new Set();
  #admittedAgentKeys: Set<string> = new Set();
  #agentAvatars: Map<string, string> = new Map();
  #notAdmittedPrincipals: Map<string, number> = new Map();
  #notAdmittedActors: Map<string, number> = new Map();
  #notAdmittedAgents: Map<string, number> = new Map();

  // Live & cached records keyed by opaque subjectKey.
  #records: Map<string, ProfileRecord> = new Map();
  #hydratedKeys: Set<string> = new Set();

  #profiles$ = new BehaviorSubject<SubjectProfiles>(EMPTY_SUBJECT_PROFILES);

  constructor(options: ProfileSyncClientOptions) {
    this.#pageId = options.pageId;
    this.readerPrincipal = options.readerPrincipal;
    this.#includeSelf = options.includeSelf === true;
    this.#organizations = options.organizations ? [...options.organizations] : [];
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#createSocket = options.createSocket ?? defaultCreateSocket;
    this.#now = options.now ?? (() => Date.now());
    this.#origin = options.origin ?? defaultOrigin();
    this.#negativeAdmissionTtlMs =
      options.negativeAdmissionTtlMs ?? PROFILE_NEGATIVE_ADMISSION_TTL_MS;

    if (options.store === null) {
      this.#store = null;
    } else if (options.store) {
      this.#store = options.store;
    } else if (typeof indexedDB !== "undefined") {
      this.#ownedStore = new LocalStore({ database: PROFILE_LOCAL_CACHE_DATABASE });
      this.#store = this.#ownedStore;
    } else {
      this.#store = null;
    }
  }

  get pageId(): string | undefined {
    return this.#pageId;
  }

  get profiles$() {
    return this.#profiles$.asObservable();
  }

  get snapshot(): SubjectProfiles {
    return this.#profiles$.value;
  }

  get grantState(): ProfileGrantState {
    return this.#grantState;
  }

  get notAdmitted(): {
    principals: string[];
    actors: Array<{ principal: string; actorId: string }>;
    agents: Array<{ principal: string; agent: string }>;
  } {
    const now = this.#now();
    const principals = [...this.#notAdmittedPrincipals.entries()]
      .filter(([, exp]) => exp > now)
      .map(([p]) => p)
      .sort();
    const actors = [...this.#notAdmittedActors.entries()]
      .filter(([, exp]) => exp > now)
      .map(([pair]) => {
        const [principal, actorId] = JSON.parse(pair) as [string, string];
        return { principal, actorId };
      });
    const agents = [...this.#notAdmittedAgents.entries()]
      .filter(([, exp]) => exp > now)
      .map(([key]) => {
        const target = this.#wantedAgents.get(key);
        return target ?? { principal: "", agent: key };
      })
      .filter((a) => a.principal.length > 0);
    return { principals, actors, agents };
  }

  shardState(shard: string = DEFAULT_PROFILE_SHARD): ProfileShardState {
    return this.#shards.get(shard)?.state ?? PROFILE_SHARD_STOPPED;
  }

  subscribe(listener: (profiles: SubjectProfiles) => void): () => void {
    const sub = this.#profiles$.subscribe(listener);
    return () => sub.unsubscribe();
  }

  #getOrCreateShard(shard: string): ShardConnection {
    let conn = this.#shards.get(shard);
    if (!conn) {
      conn = new ShardConnection({
        shard,
        origin: this.#origin,
        createSocket: this.#createSocket,
        now: this.#now,
        onSnapshot: (msg) => this.#applySnapshotMessage(msg),
        onUpdate: (records) => this.#applyIncomingRecords(records),
        onRejectedGrants: () => {
          if (this.pageId && !this.#stopped && this.#grantState.status !== "revoked") {
            this.#scheduleRenewNow();
          }
        },
        onAuthFailed: () => this.#handleAuthFailed(),
        getKnownVersion: (key) => this.#records.get(key)?.version ?? 0,
      });
      this.#shards.set(shard, conn);
    }
    return conn;
  }

  #handleAuthFailed(): void {
    this.#cancelGrantTimers();
    this.#cancelNegativeRetry();
    this.#admitGeneration++;
    const next = profileGrantStep(this.#grantState, { type: "revoked" });
    if (next !== this.#grantState) {
      this.#grantState = next;
      this.#clearPageAdmissions(false);
      this.#emitSnapshot();
    }
  }

  #clearPageAdmissions(unsubscribeOnShards: boolean): void {
    const pageKeys: string[] = [];
    for (const principal of this.#admittedPrincipals) {
      if (this.#includeSelf && principal === this.readerPrincipal) continue;
      const key = this.#principalToKey.get(principal);
      if (key) pageKeys.push(key);
    }
    for (const pair of this.#admittedActorPairs) {
      const key = this.#actorPairToKey.get(pair);
      if (key) pageKeys.push(key);
    }
    this.#admittedPrincipals.clear();
    if (this.#includeSelf) this.#admittedPrincipals.add(this.readerPrincipal);
    this.#admittedActorPairs.clear();
    this.#admittedAgentKeys.clear();
    this.#agentAvatars.clear();
    if (unsubscribeOnShards && pageKeys.length > 0) {
      for (const shard of this.#shards.values()) shard.unsubscribeKeys(pageKeys);
    }
  }

  /**
   * Switch the active Page scope without tearing down the reader's shard
   * WebSocket or IndexedDB store, preserving live self + organization profiles
   * across Home ↔ Page ↔ Page navigation.
   */
  setPage(nextPageId: string | undefined): void {
    if (this.#stopped || nextPageId === this.#pageId) return;
    this.#admitGeneration++;
    this.#cancelGrantTimers();
    this.#cancelNegativeRetry();
    this.#clearPageAdmissions(true);
    this.#wantedPrincipals.clear();
    this.#wantedActors.clear();
    this.#wantedAgents.clear();
    this.#notAdmittedPrincipals.clear();
    this.#notAdmittedActors.clear();
    this.#notAdmittedAgents.clear();
    this.#pageId = nextPageId;

    const anyFatal = [...this.#shards.values()].some((s) => s.state.status === "fatal");
    this.#grantState = anyFatal
      ? profileGrantStep(this.#grantState, { type: "revoked" })
      : profileGrantStep(this.#grantState, { type: "reset" });
    this.#emitSnapshot();
  }

  #cancelGrantTimers(): void {
    this.#renewSub?.unsubscribe();
    this.#renewSub = null;
    this.#retrySub?.unsubscribe();
    this.#retrySub = null;
  }

  #cancelNegativeRetry(): void {
    this.#negativeRetrySub?.unsubscribe();
    this.#negativeRetrySub = null;
  }

  #scheduleNegativeRetry(): void {
    this.#cancelNegativeRetry();
    if (this.#stopped || !this.pageId || this.#grantState.status === "revoked") return;
    const now = this.#now();
    let earliest = Infinity;
    for (const p of this.#wantedPrincipals) {
      const exp = this.#notAdmittedPrincipals.get(p);
      if (exp !== undefined && exp > now && exp < earliest) earliest = exp;
    }
    for (const pair of this.#wantedActors.keys()) {
      const exp = this.#notAdmittedActors.get(pair);
      if (exp !== undefined && exp > now && exp < earliest) earliest = exp;
    }
    for (const key of this.#wantedAgents.keys()) {
      const exp = this.#notAdmittedAgents.get(key);
      if (exp !== undefined && exp > now && exp < earliest) earliest = exp;
    }
    if (!Number.isFinite(earliest)) return;
    const delay = Math.max(50, earliest - now + 1);
    this.#negativeRetrySub = timer(delay).subscribe(() => {
      this.#negativeRetrySub = null;
      if (this.#stopped || !this.pageId) return;
      if (
        (this.#grantState.status === "idle" || this.#grantState.status === "granted") &&
        this.#hasUnadmittedTargets()
      ) {
        this.#dispatchGrant({ type: "targets_changed" });
      }
      this.#scheduleNegativeRetry();
    });
  }

  #activeReferencedKeys(): Set<string> {
    const active = new Set<string>();
    if (this.#includeSelf) {
      const selfKey = this.#principalToKey.get(this.readerPrincipal);
      if (selfKey) active.add(selfKey);
    }
    for (const org of this.#organizations) {
      const key = this.#orgIdToKey.get(org.id);
      if (key) active.add(key);
    }
    for (const p of this.#admittedPrincipals) {
      const key = this.#principalToKey.get(p);
      if (key) active.add(key);
    }
    for (const pair of this.#admittedActorPairs) {
      const key = this.#actorPairToKey.get(pair);
      if (key) active.add(key);
    }
    return active;
  }

  #scheduleRenewNow(): void {
    if (!this.pageId || this.#stopped) return;
    if (this.#grantState.status === "granted") {
      this.#dispatchGrant({ type: "renew_due" });
    } else if (this.#grantState.status === "idle") {
      this.#dispatchGrant({ type: "targets_changed" });
    }
  }

  #ensureOnlineListener(): void {
    if (this.#onlineSub) return;
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    this.#onlineSub = fromEvent(window, "online").subscribe(() => {
      if (this.#stopped || !this.pageId) return;
      // Coming online clears negative admission cache so offline-authored comments can resolve.
      this.#notAdmittedPrincipals.clear();
      this.#notAdmittedActors.clear();
      this.#notAdmittedAgents.clear();
      if (this.#grantState.status === "retrying") {
        this.#dispatchGrant({ type: "online" });
      } else if (this.#hasUnadmittedTargets()) {
        this.#dispatchGrant({ type: "targets_changed" });
      }
    });
  }

  start(): void {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    this.#ensureOnlineListener();
    void this.#syncAutoSubjects();
    if (this.pageId && this.#hasAnyTargets()) {
      void this.#hydrateWantedFromCache();
      this.#dispatchGrant({ type: "targets_changed" });
    }
  }

  close(): void {
    this.stop();
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#admitGeneration++;
    this.#cancelGrantTimers();
    this.#cancelNegativeRetry();
    this.#onlineSub?.unsubscribe();
    this.#onlineSub = null;
    for (const shard of this.#shards.values()) shard.stop();
    this.#shards.clear();
    if (this.#ownedStore) {
      void this.#ownedStore.close().catch(() => {});
      this.#ownedStore = null;
    }
    this.#profiles$.complete();
  }

  setOrganizations(organizations: readonly OrganizationProfileRef[] | undefined): void {
    if (this.#stopped) return;
    const next = organizations ? [...organizations] : [];
    const same =
      next.length === this.#organizations.length &&
      next.every(
        (org, i) =>
          org.provider === this.#organizations[i]?.provider &&
          org.id === this.#organizations[i]?.id,
      );
    if (same) return;
    this.#organizations = next;
    if (this.#started) void this.#syncAutoSubjects();
  }

  setTargets(targets: ProfileTargets): void {
    if (this.#stopped) return;

    const nextPrincipals = new Set<string>();
    for (const p of targets.principals) {
      if (typeof p === "string" && p.length > 0) nextPrincipals.add(p);
    }

    const nextActors = new Map<string, { principal: string; actorId: AgentId }>();
    for (const a of targets.actors) {
      if (typeof a?.principal !== "string" || !a.principal) continue;
      const actorId = normalizeReadAgentId(a.actorId);
      if (!actorId) continue;
      nextActors.set(actorPairKey(a.principal, actorId), { principal: a.principal, actorId });
    }

    const nextAgents = new Map<string, { principal: string; agent: string }>();
    for (const a of targets.agents ?? []) {
      if (typeof a?.principal !== "string" || !a.principal) continue;
      const slug = agentProfileSlug(a.agent);
      const key = slug ? agentPictureKey(a.principal, slug) : null;
      if (slug && key) nextAgents.set(key, { principal: a.principal, agent: slug });
    }

    const changed =
      nextPrincipals.size !== this.#wantedPrincipals.size ||
      nextActors.size !== this.#wantedActors.size ||
      nextAgents.size !== this.#wantedAgents.size ||
      [...nextPrincipals].some((p) => !this.#wantedPrincipals.has(p)) ||
      [...nextActors.keys()].some((k) => !this.#wantedActors.has(k)) ||
      [...nextAgents.keys()].some((k) => !this.#wantedAgents.has(k));

    if (!changed) return;

    const candidateDroppedKeys = new Set<string>();
    for (const p of this.#wantedPrincipals) {
      if (nextPrincipals.has(p)) continue;
      if (!(this.#includeSelf && p === this.readerPrincipal)) {
        this.#admittedPrincipals.delete(p);
        const key = this.#principalToKey.get(p);
        if (key) candidateDroppedKeys.add(key);
      }
      this.#notAdmittedPrincipals.delete(p);
    }
    for (const pair of this.#wantedActors.keys()) {
      if (nextActors.has(pair)) continue;
      this.#admittedActorPairs.delete(pair);
      this.#notAdmittedActors.delete(pair);
      const key = this.#actorPairToKey.get(pair);
      if (key) candidateDroppedKeys.add(key);
    }
    for (const key of this.#wantedAgents.keys()) {
      if (nextAgents.has(key)) continue;
      this.#admittedAgentKeys.delete(key);
      this.#agentAvatars.delete(key);
      this.#notAdmittedAgents.delete(key);
    }

    this.#wantedPrincipals = nextPrincipals;
    this.#wantedActors = nextActors;
    this.#wantedAgents = nextAgents;

    if (candidateDroppedKeys.size > 0) {
      const stillReferenced = this.#activeReferencedKeys();
      const unsubKeys = [...candidateDroppedKeys].filter((k) => !stillReferenced.has(k));
      if (unsubKeys.length > 0) {
        for (const shard of this.#shards.values()) shard.unsubscribeKeys(unsubKeys);
      }
    }

    // Clear negative admission entries when targets evolve so new evidence is re-checked.
    this.#notAdmittedPrincipals.clear();
    this.#notAdmittedActors.clear();
    this.#notAdmittedAgents.clear();
    this.#cancelNegativeRetry();

    if (!this.#started) return;
    void this.#hydrateWantedFromCache();
    this.#emitSnapshot();
    if (this.pageId && this.#hasUnadmittedTargets()) {
      this.#dispatchGrant({ type: "targets_changed" });
    }
  }

  #hasAnyTargets(): boolean {
    return (
      this.#wantedPrincipals.size > 0 || this.#wantedActors.size > 0 || this.#wantedAgents.size > 0
    );
  }

  #hasUnadmittedTargets(): boolean {
    const now = this.#now();
    for (const p of this.#wantedPrincipals) {
      if (!this.#admittedPrincipals.has(p) && (this.#notAdmittedPrincipals.get(p) ?? 0) <= now) {
        return true;
      }
    }
    for (const pair of this.#wantedActors.keys()) {
      if (!this.#admittedActorPairs.has(pair) && (this.#notAdmittedActors.get(pair) ?? 0) <= now) {
        return true;
      }
    }
    for (const key of this.#wantedAgents.keys()) {
      if (!this.#admittedAgentKeys.has(key) && (this.#notAdmittedAgents.get(key) ?? 0) <= now) {
        return true;
      }
    }
    return false;
  }

  async #syncAutoSubjects(): Promise<void> {
    const generation = ++this.#autoSyncGeneration;
    if (!this.#includeSelf && this.#organizations.length === 0) {
      this.#shards.get(DEFAULT_PROFILE_SHARD)?.setAutoKeys([]);
      this.#emitSnapshot();
      return;
    }
    const keys: string[] = [];
    if (this.#includeSelf) {
      const selfKey = await userProfileKey(this.readerPrincipal);
      if (this.#stopped || generation !== this.#autoSyncGeneration) return;
      this.#principalToKey.set(this.readerPrincipal, selfKey);
      this.#admittedPrincipals.add(this.readerPrincipal);
      keys.push(selfKey);
    }
    for (const org of this.#organizations) {
      const key = await orgProfileKey(org.provider, org.id);
      if (this.#stopped || generation !== this.#autoSyncGeneration) return;
      this.#orgIdToKey.set(org.id, key);
      keys.push(key);
    }
    await this.#hydrateKeysFromCache(keys);
    if (this.#stopped || generation !== this.#autoSyncGeneration) return;
    this.#getOrCreateShard(DEFAULT_PROFILE_SHARD).setAutoKeys(keys);
    this.#emitSnapshot();
  }

  async #hydrateWantedFromCache(): Promise<void> {
    const keys: string[] = [];
    for (const principal of this.#wantedPrincipals) {
      let key = this.#principalToKey.get(principal);
      if (!key) {
        key = await userProfileKey(principal);
        if (this.#stopped) return;
        this.#principalToKey.set(principal, key);
      }
      keys.push(key);
    }
    for (const [pairKey, { actorId }] of this.#wantedActors) {
      let key = this.#actorPairToKey.get(pairKey);
      if (!key) {
        key = await agentProfileKey(actorId);
        if (this.#stopped) return;
        this.#actorPairToKey.set(pairKey, key);
      }
      keys.push(key);
    }
    await this.#hydrateKeysFromCache(keys);
  }

  async #hydrateKeysFromCache(keys: readonly string[]): Promise<void> {
    if (!this.#store || keys.length === 0) return;
    const unhydrated = keys.filter((k) => !this.#hydratedKeys.has(k));
    if (unhydrated.length === 0) return;
    for (const k of unhydrated) this.#hydratedKeys.add(k);
    const cached = await readCachedProfileRecords(this.#store, this.readerPrincipal, unhydrated);
    if (this.#stopped || cached.size === 0) return;

    let changed = false;
    for (const record of cached.values()) {
      const prev = this.#records.get(record.key);
      if (!prev || record.version > prev.version) {
        this.#records.set(record.key, record);
        changed = true;
      }
    }
    if (changed) this.#emitSnapshot();
  }

  #applySnapshotMessage(msg: ProfileSnapshotMessage): void {
    if (this.#stopped) return;
    const epochChanged = Boolean(msg.epoch && this.#serverEpoch && msg.epoch !== this.#serverEpoch);
    if (msg.epoch) this.#serverEpoch = msg.epoch;

    const forwardRecords: ProfileRecord[] = [];
    const rollbackRecords: ProfileRecord[] = [];
    let changed = false;

    for (const record of msg.profiles) {
      const prev = this.#records.get(record.key);
      if (epochChanged || (prev && record.version < prev.version)) {
        this.#records.set(record.key, record);
        rollbackRecords.push(record);
        changed = true;
      } else if (!prev || record.version > prev.version) {
        this.#records.set(record.key, record);
        forwardRecords.push(record);
        changed = true;
      }
    }

    const missingKeys = msg.missing ?? [];
    const evictedKeys: string[] = [];
    for (const key of missingKeys) {
      if (this.#records.delete(key)) {
        evictedKeys.push(key);
        changed = true;
      }
    }

    if (changed) this.#emitSnapshot();

    if (this.#store) {
      if (forwardRecords.length > 0) {
        void mergeCachedProfileRecords(this.#store, this.readerPrincipal, forwardRecords).then(
          (winners) => this.#adoptTabWinners(winners),
        );
      }
      if (rollbackRecords.length > 0) {
        void mergeCachedProfileRecords(this.#store, this.readerPrincipal, rollbackRecords, {
          forceReplace: true,
        });
      }
      if (evictedKeys.length > 0) {
        void deleteCachedProfileRecords(this.#store, this.readerPrincipal, evictedKeys);
      }
    }
  }

  #adoptTabWinners(winners: Map<string, ProfileRecord>): void {
    if (this.#stopped) return;
    let updatedFromOtherTab = false;
    for (const winner of winners.values()) {
      const cur = this.#records.get(winner.key);
      if (!cur || winner.version > cur.version) {
        this.#records.set(winner.key, winner);
        updatedFromOtherTab = true;
      }
    }
    if (updatedFromOtherTab) this.#emitSnapshot();
  }

  #applyIncomingRecords(records: readonly ProfileRecord[]): void {
    if (this.#stopped || records.length === 0) return;
    const changedRecords: ProfileRecord[] = [];
    for (const record of records) {
      const prev = this.#records.get(record.key);
      if (!prev || record.version > prev.version) {
        this.#records.set(record.key, record);
        changedRecords.push(record);
      }
    }
    if (changedRecords.length > 0) {
      this.#emitSnapshot();
      if (this.#store) {
        void mergeCachedProfileRecords(this.#store, this.readerPrincipal, changedRecords).then(
          (winners) => this.#adoptTabWinners(winners),
        );
      }
    }
  }

  #dispatchGrant(event: ProfileGrantEvent): void {
    if (this.#stopped || !this.pageId) return;
    const prev = this.#grantState;
    const next = profileGrantStep(prev, event);
    this.#grantState = next;
    if (next === prev) return;

    if (next.status === "admitting") {
      // Only start an admission pass when entering `admitting` from another
      // state or settling a dirty cycle; `targets_changed` while already
      // admitting only sets `dirty: true` so the in-flight batch completes first.
      if (prev.status !== "admitting" || event.type === "admitted") {
        this.#cancelGrantTimers();
        void this.#runAdmission(false);
      }
      return;
    }
    if (next.status === "renewing") {
      if (prev.status !== "renewing") {
        this.#cancelGrantTimers();
        void this.#runAdmission(true);
      }
      return;
    }

    this.#cancelGrantTimers();

    if (next.status === "granted") {
      const delay = profileGrantRenewDelayMs(next.exp, this.#now());
      this.#renewSub = timer(delay).subscribe(() => {
        this.#renewSub = null;
        this.#dispatchGrant({ type: "renew_due" });
      });
    } else if (next.status === "retrying") {
      this.#retrySub = timer(next.delayMs).subscribe(() => {
        this.#retrySub = null;
        this.#dispatchGrant({ type: "retry" });
      });
    } else if (next.status === "revoked") {
      this.#admitGeneration++;
      this.#cancelNegativeRetry();
      this.#clearPageAdmissions(true);
      this.#emitSnapshot();
    }
  }

  async #runAdmission(renewAll: boolean): Promise<void> {
    if (!this.pageId || this.#stopped) return;
    const generation = ++this.#admitGeneration;
    const now = this.#now();

    const principals = [...this.#wantedPrincipals]
      .filter(
        (p) =>
          renewAll ||
          (!this.#admittedPrincipals.has(p) && (this.#notAdmittedPrincipals.get(p) ?? 0) <= now),
      )
      .sort();
    const actors = [...this.#wantedActors.entries()]
      .filter(
        ([pair]) =>
          renewAll ||
          (!this.#admittedActorPairs.has(pair) && (this.#notAdmittedActors.get(pair) ?? 0) <= now),
      )
      .map(([, ref]) => ref);
    const agents = [...this.#wantedAgents.entries()]
      .filter(
        ([key]) =>
          renewAll ||
          (!this.#admittedAgentKeys.has(key) && (this.#notAdmittedAgents.get(key) ?? 0) <= now),
      )
      .map(([, ref]) => ref);

    if (principals.length === 0 && actors.length === 0 && agents.length === 0) {
      const existingExp =
        this.#grantState.status === "admitting" || this.#grantState.status === "renewing"
          ? this.#grantState.exp
          : null;
      this.#dispatchGrant({ type: "admitted", exp: existingExp });
      return;
    }

    const totalBatches = Math.max(
      Math.ceil(principals.length / PROFILE_GRANT_BATCH),
      Math.ceil(actors.length / PROFILE_GRANT_BATCH),
      Math.ceil(agents.length / PROFILE_GRANT_BATCH),
    );

    let earliestExp: number | null =
      this.#grantState.status === "admitting" ? this.#grantState.exp : null;

    for (let i = 0; i < totalBatches; i++) {
      if (this.#stopped || generation !== this.#admitGeneration) return;
      const batchPrincipals = principals.slice(
        i * PROFILE_GRANT_BATCH,
        (i + 1) * PROFILE_GRANT_BATCH,
      );
      const batchActors = actors.slice(i * PROFILE_GRANT_BATCH, (i + 1) * PROFILE_GRANT_BATCH);
      const batchAgents = agents.slice(i * PROFILE_GRANT_BATCH, (i + 1) * PROFILE_GRANT_BATCH);

      const url = new URL(
        `/api/pages/${encodeURIComponent(this.pageId)}/profile-grants`,
        this.#origin,
      ).toString();
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), PROFILE_ADMISSION_TIMEOUT_MS);

      let response: Response;
      try {
        response = await this.#fetch(url, {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            expectedPrincipal: this.readerPrincipal,
            principals: batchPrincipals,
            actors: batchActors,
            ...(batchAgents.length > 0 && { agents: batchAgents }),
          }),
          signal: controller.signal,
        });
      } catch {
        clearTimeout(timeout);
        if (this.#stopped || generation !== this.#admitGeneration) return;
        this.#dispatchGrant({ type: "failed" });
        return;
      } finally {
        clearTimeout(timeout);
      }

      if (this.#stopped || generation !== this.#admitGeneration) return;

      if (
        response.status === 401 ||
        response.status === 403 ||
        response.status === 404 ||
        response.status === 409
      ) {
        this.#dispatchGrant({ type: "revoked" });
        return;
      }
      if (!response.ok) {
        this.#dispatchGrant({ type: "failed" });
        return;
      }

      let rawBody: unknown;
      try {
        rawBody = await response.json();
      } catch {
        this.#dispatchGrant({ type: "failed" });
        return;
      }
      const parsed = parseGrantResponse(rawBody);
      if (!parsed) {
        this.#dispatchGrant({ type: "failed" });
        return;
      }
      if (parsed.readerPrincipal !== this.readerPrincipal) {
        this.#dispatchGrant({ type: "revoked" });
        return;
      }

      const grantedKeys: string[] = [];
      for (const [principal, key] of Object.entries(parsed.keys.users)) {
        this.#principalToKey.set(principal, key);
        this.#admittedPrincipals.add(principal);
        this.#notAdmittedPrincipals.delete(principal);
        grantedKeys.push(key);
      }
      for (const [pairKey, key] of Object.entries(parsed.keys.agentPairs)) {
        this.#actorPairToKey.set(pairKey, key);
        this.#admittedActorPairs.add(pairKey);
        this.#notAdmittedActors.delete(pairKey);
        grantedKeys.push(key);
      }
      for (const agent of parsed.admittedAgents ?? []) {
        const key = agentPictureKey(agent.principal, agent.agent);
        if (key) {
          this.#admittedAgentKeys.add(key);
          this.#notAdmittedAgents.delete(key);
        }
      }
      if (parsed.agentAvatars) {
        for (const [key, avatarPath] of Object.entries(parsed.agentAvatars)) {
          const safe = normalizeAgentAvatarPath(avatarPath);
          if (safe) this.#agentAvatars.set(key, safe);
        }
      }

      const negativeUntil = this.#now() + this.#negativeAdmissionTtlMs;
      const revokedKeys = new Set<string>();
      for (const p of parsed.notAdmitted?.principals ?? []) {
        if (!(this.#includeSelf && p === this.readerPrincipal)) {
          if (this.#admittedPrincipals.delete(p)) {
            const key = this.#principalToKey.get(p);
            if (key) revokedKeys.add(key);
          }
        }
        this.#notAdmittedPrincipals.set(p, negativeUntil);
      }
      for (const a of parsed.notAdmitted?.actors ?? []) {
        const normalized = normalizeReadAgentId(a.actorId);
        if (normalized) {
          const pair = actorPairKey(a.principal, normalized);
          if (this.#admittedActorPairs.delete(pair)) {
            const key = this.#actorPairToKey.get(pair);
            if (key) revokedKeys.add(key);
          }
          this.#notAdmittedActors.set(pair, negativeUntil);
        }
      }
      for (const a of parsed.notAdmitted?.agents ?? []) {
        const key = agentPictureKey(a.principal, a.agent);
        if (key) {
          this.#admittedAgentKeys.delete(key);
          this.#agentAvatars.delete(key);
          this.#notAdmittedAgents.set(key, negativeUntil);
        }
      }
      if (revokedKeys.size > 0) {
        const stillReferenced = this.#activeReferencedKeys();
        const unsubKeys = [...revokedKeys].filter((k) => !stillReferenced.has(k));
        if (unsubKeys.length > 0) {
          for (const shard of this.#shards.values()) shard.unsubscribeKeys(unsubKeys);
        }
      }

      if (parsed.grant && parsed.exp !== null && grantedKeys.length > 0) {
        if (earliestExp === null || parsed.exp < earliestExp) earliestExp = parsed.exp;
        this.#getOrCreateShard(parsed.shard).attachGrant(parsed.grant, parsed.exp, grantedKeys);
      }
      this.#scheduleNegativeRetry();
      this.#emitSnapshot();
    }

    if (this.#stopped || generation !== this.#admitGeneration) return;
    this.#dispatchGrant({ type: "admitted", exp: earliestExp });
  }

  #emitSnapshot(): void {
    const users: Record<string, SubjectProfile> = Object.create(null);
    const agents: Record<string, SubjectProfile> = Object.create(null);
    const agentPairs: Record<string, SubjectProfile> = Object.create(null);
    const organizations: Record<string, SubjectProfile> = Object.create(null);

    const now = this.#now();
    const pageRevoked = this.#grantState.status === "revoked";

    const visiblePrincipals = new Set<string>();
    if (!pageRevoked) {
      for (const principal of this.#wantedPrincipals) {
        if ((this.#notAdmittedPrincipals.get(principal) ?? 0) > now) continue;
        visiblePrincipals.add(principal);
      }
    }
    if (this.#includeSelf) visiblePrincipals.add(this.readerPrincipal);

    for (const principal of visiblePrincipals) {
      const key = this.#principalToKey.get(principal);
      if (!key) continue;
      const record = this.#records.get(key);
      if (!record || record.kind !== "user") continue;
      users[principal] = {
        displayName: record.displayName,
        pictureUrl: record.pictureUrl,
        removed: record.removed,
      };
    }

    if (!pageRevoked) {
      for (const [pairKey, { principal, actorId }] of this.#wantedActors) {
        if ((this.#notAdmittedActors.get(pairKey) ?? 0) > now) continue;
        const key = this.#actorPairToKey.get(pairKey);
        if (!key) continue;
        const record = this.#records.get(key);
        if (!record || record.kind !== "agent") continue;
        // Enforce exact ownerPrincipal matching both offline (cached) and online.
        if (record.ownerPrincipal !== principal) continue;
        const profile: SubjectProfile = {
          displayName: record.displayName,
          pictureUrl: record.pictureUrl,
          removed: record.removed,
        };
        agentPairs[pairKey] = profile;
        agents[actorId] = profile;
      }
    }

    for (const org of this.#organizations) {
      const key = this.#orgIdToKey.get(org.id);
      if (!key) continue;
      const record = this.#records.get(key);
      if (!record || record.kind !== "org") continue;
      organizations[org.id] = {
        displayName: record.displayName,
        pictureUrl: record.pictureUrl,
        removed: record.removed,
      };
    }

    const agentAvatars: Record<string, string> = Object.create(null);
    let hasAgentAvatars = false;
    if (!pageRevoked) {
      for (const key of this.#wantedAgents.keys()) {
        if ((this.#notAdmittedAgents.get(key) ?? 0) > now) continue;
        const avatar = this.#agentAvatars.get(key);
        if (avatar) {
          agentAvatars[key] = avatar;
          hasAgentAvatars = true;
        }
      }
    }

    const hasOrgs = Object.keys(organizations).length > 0;
    const prev = this.#profiles$.value;
    if (
      this.#snapshotsEqual(
        prev,
        users,
        agents,
        agentPairs,
        hasAgentAvatars ? agentAvatars : undefined,
        hasOrgs ? organizations : undefined,
      )
    ) {
      return;
    }

    const next: SubjectProfiles = {
      users,
      agents,
      agentPairs,
      ...(hasAgentAvatars && { agentAvatars }),
      ...(hasOrgs && { organizations }),
    };
    this.#profiles$.next(next);
  }

  #snapshotsEqual(
    prev: SubjectProfiles,
    users: Record<string, SubjectProfile>,
    agents: Record<string, SubjectProfile>,
    agentPairs: Record<string, SubjectProfile>,
    agentAvatars: Record<string, string> | undefined,
    organizations: Record<string, SubjectProfile> | undefined,
  ): boolean {
    const compareMaps = (
      a: Record<string, SubjectProfile> | undefined,
      b: Record<string, SubjectProfile> | undefined,
    ): boolean => {
      if (!a && !b) return true;
      if (!a || !b) return false;
      const aKeys = Object.keys(a);
      const bKeys = Object.keys(b);
      if (aKeys.length !== bKeys.length) return false;
      for (const k of bKeys) {
        if (!sameSubjectProfile(a[k], b[k]!)) return false;
      }
      return true;
    };
    if (!compareMaps(prev.users, users)) return false;
    if (!compareMaps(prev.agents, agents)) return false;
    if (!compareMaps(prev.agentPairs, agentPairs)) return false;
    if (!compareMaps(prev.organizations, organizations)) return false;
    const prevAvatars = prev.agentAvatars;
    if (!prevAvatars && !agentAvatars) return true;
    if (!prevAvatars || !agentAvatars) return false;
    const prevKeys = Object.keys(prevAvatars);
    const nextKeys = Object.keys(agentAvatars);
    if (prevKeys.length !== nextKeys.length) return false;
    for (const k of nextKeys) {
      if (prevAvatars[k] !== agentAvatars[k]) return false;
    }
    return true;
  }
}
