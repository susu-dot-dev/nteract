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
import { actorPairKey, normalizeReadAgentId, type AgentId } from "../model/agent-id.ts";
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
import { admissionCloseOutcome } from "../shared/admission.ts";
import { LocalStore } from "./local-store.ts";
import {
  PROFILE_LOCAL_CACHE_DATABASE,
  captureProfileCacheWriteEpoch,
  deleteCachedProfileRecords,
  mergeCachedProfileRecords,
  readCachedProfileRecords,
  type CachedProfileRecord,
} from "./profile-local-cache.ts";
import {
  PROFILE_GRANT_IDLE,
  PROFILE_GRANT_RENEW_LEAD_MS,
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
export const PROFILE_CONNECT_TIMEOUT_MS = 15_000;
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

export type ProfileSyncError = {
  shard: string;
  code: string;
  message: string;
  recoverable: boolean;
};

export type ProfileGrantScope = { kind: "page"; pageId: string } | { kind: "inbox" };

function sameGrantScope(a: ProfileGrantScope | null, b: ProfileGrantScope | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  return a.kind === "inbox" || (b.kind === "page" && a.pageId === b.pageId);
}

export type ProfileSyncClientOptions = {
  /** Optional open Page ID. Omit on Home/Projects/Shell routes for self + org live push only. */
  pageId?: string;
  /** Optional explicit grant scope (`page` or `inbox`). Takes precedence over `pageId` when given. */
  grantScope?: ProfileGrantScope | null;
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
  connectTimeoutMs?: number;
  negativeAdmissionTtlMs?: number;
  /**
   * Refreshes the browser session after the host asks for sign-in, and resolves
   * with who is signed in. Without it the client reconnects with backoff alone.
   */
  refreshSession?: () => Promise<{ identity?: { principal?: string } | null } | null | undefined>;
  onError?: (error: ProfileSyncError) => void;
};

type PageGrantResponse = {
  shard: string;
  grant: string | null;
  /** Expiry on the server's clock. */
  exp: number | null;
  /** Remaining lifetime when signed; absent from a host that predates it. */
  expiresInMs?: number | null;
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

export { actorPairKey };
export const compareActorRefs = (a: ProfileActorTarget, b: ProfileActorTarget): number =>
  (a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0) ||
  (a.actorId < b.actorId ? -1 : a.actorId > b.actorId ? 1 : 0);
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
  if (
    value.expiresInMs !== undefined &&
    value.expiresInMs !== null &&
    !(typeof value.expiresInMs === "number" && Number.isFinite(value.expiresInMs))
  ) {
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
  #connectTimeoutMs: number;
  #onSnapshot: (msg: ProfileSnapshotMessage) => void;
  #onUpdate: (records: readonly ProfileRecord[], epoch: string | undefined) => void;
  #onRejectedGrants: (keys: readonly string[]) => void;
  #onExpiredGrants: (keys: readonly string[]) => void;
  #onAuthFailed: () => void;
  #checkSignedOut: () => Promise<boolean>;
  #onError: (error: ProfileSyncError) => void;
  #getKnownState: (key: string) => { version: number; epoch?: string } | null;

  #state: ProfileShardState = PROFILE_SHARD_STOPPED;
  #socket: ProfileSocketLike | null = null;
  #retrySub: Subscription | null = null;
  #connectTimeoutSub: Subscription | null = null;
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
    connectTimeoutMs: number;
    onSnapshot: (msg: ProfileSnapshotMessage) => void;
    onUpdate: (records: readonly ProfileRecord[], epoch: string | undefined) => void;
    /** Subject keys the refused grants alone covered. */
    onRejectedGrants: (keys: readonly string[]) => void;
    /** Subject keys whose retained grants expired and are no longer covered. */
    onExpiredGrants: (keys: readonly string[]) => void;
    onAuthFailed: () => void;
    checkSignedOut: () => Promise<boolean>;
    onError: (error: ProfileSyncError) => void;
    getKnownState: (key: string) => { version: number; epoch?: string } | null;
  }) {
    this.shard = options.shard;
    this.#origin = options.origin;
    this.#createSocket = options.createSocket;
    this.#now = options.now;
    this.#connectTimeoutMs = options.connectTimeoutMs;
    this.#onSnapshot = options.onSnapshot;
    this.#onUpdate = options.onUpdate;
    this.#onRejectedGrants = options.onRejectedGrants;
    this.#onExpiredGrants = options.onExpiredGrants;
    this.#onAuthFailed = options.onAuthFailed;
    this.#checkSignedOut = options.checkSignedOut;
    this.#onError = options.onError;
    this.#getKnownState = options.getKnownState;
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

  #cancelConnectTimeout(): void {
    this.#connectTimeoutSub?.unsubscribe();
    this.#connectTimeoutSub = null;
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

  earliestGrantExp(): number | null {
    const now = this.#now();
    let earliest: number | null = null;
    for (const entry of this.#grants.values()) {
      if (entry.exp <= now) continue;
      if (earliest === null || entry.exp < earliest) earliest = entry.exp;
    }
    return earliest;
  }

  #pruneExpiredGrants(excludeKeys?: ReadonlySet<string>): void {
    const now = this.#now();
    const expiredKeys = new Set<string>();
    for (const [token, entry] of this.#grants) {
      if (entry.exp <= now) {
        this.#grants.delete(token);
        this.#pendingTokens.delete(token);
        for (const key of entry.keys) expiredKeys.add(key);
      }
    }
    if (expiredKeys.size === 0) return;
    for (const key of this.#autoKeys) expiredKeys.delete(key);
    if (excludeKeys) {
      for (const key of excludeKeys) expiredKeys.delete(key);
    }
    for (const entry of this.#grants.values()) {
      for (const key of entry.keys) expiredKeys.delete(key);
    }
    if (expiredKeys.size > 0) {
      this.#onExpiredGrants([...expiredKeys]);
    }
  }

  #buildKnownPayload(keys: Iterable<string>): {
    epoch: string | undefined;
    known: Record<string, number>;
  } {
    let epoch = this.#serverEpoch;
    if (!epoch) {
      for (const key of keys) {
        const candidate = this.#getKnownState(key)?.epoch;
        if (candidate) {
          epoch = candidate;
          break;
        }
      }
    }
    const known: Record<string, number> = {};
    if (epoch) {
      for (const key of keys) {
        const state = this.#getKnownState(key);
        if (state && state.version > 0 && state.epoch === epoch) {
          known[key] = state.version;
        }
      }
    }
    return { epoch, known };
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
      const { epoch, known } = this.#buildKnownPayload(chunkKeys);
      const sent = this.#send({
        type: "subscribe",
        ...(chunkAuto && { auto: true }),
        ...(chunkTokens.length > 0 && { grants: chunkTokens }),
        ...(epoch && { epoch }),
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
    this.#cancelConnectTimeout();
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
      this.#cancelConnectTimeout();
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
        this.#transition({ type: "synced" });
        if (msg.epoch) this.#serverEpoch = msg.epoch;
        this.#onSnapshot(msg);
        if (msg.rejectedGrants && msg.rejectedGrants.length > 0) {
          const uncovered = this.#dropRejectedGrants(msg.rejectedGrants);
          if (uncovered.length > 0) this.#onRejectedGrants(uncovered);
        }
      } else if (msg.type === "update") {
        if (msg.profiles.length > 0) this.#onUpdate(msg.profiles, this.#serverEpoch);
      } else if (msg.type === "error") {
        if (msg.code === "invalid_message") {
          // Permanent protocol mismatch: stop reconnecting and surface the failure.
          this.#closeSocket(4400, "invalid_message");
          this.#handleProtocolError(generation, msg.code, msg.message);
        } else {
          // Recoverable server error (`subscribe_failed`, `grant_limit_exceeded`, etc.):
          // reconnect with backoff so active subscriptions are cleanly re-established.
          this.#onError({
            shard: this.shard,
            code: msg.code,
            message: msg.message,
            recoverable: true,
          });
          const reason = msg.code === "grant_limit_exceeded" ? "resync_grants" : "resync_subscribe";
          this.#closeSocket(4000, reason);
          this.#handleClose(generation, 4000);
        }
      }
    };

    const onClose = (event: Event) => {
      const { code, reason } = event as CloseEvent;
      this.#handleClose(generation, typeof code === "number" ? code : 1006, reason);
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
    } else if (this.#connectTimeoutMs > 0) {
      this.#connectTimeoutSub = timer(this.#connectTimeoutMs).subscribe(() => {
        this.#connectTimeoutSub = null;
        if (generation !== this.#generation || this.#socket !== ws) return;
        if (this.#state.status !== "connecting") return;
        this.#closeSocket(4000, "connect_timeout");
        this.#handleClose(generation, 4000, "connect_timeout");
      });
    }
  }

  #handleProtocolError(generation: number, code: string, message: string): void {
    if (generation !== this.#generation) return;
    this.#cancelConnectTimeout();
    this.#socket = null;
    this.#cancelRetry();
    this.#transition({ type: "close", fatal: true, fatalReason: "protocol" });
    this.#onError({ shard: this.shard, code, message, recoverable: false });
  }

  #handleClose(generation: number, code: number, reason?: string): void {
    if (generation !== this.#generation) return;
    this.#cancelConnectTimeout();
    this.#socket = null;
    const retry = admissionCloseOutcome({ code, reason })?.retry;
    const next = this.#transition({
      type: "close",
      fatal: retry === "stop",
      fatalReason: "auth",
      signInRequired: retry === "refresh",
    });
    if (next.status !== "authenticating") {
      this.#settleClose(next);
      return;
    }
    void this.#checkSignedOut().then((signedOut) => {
      if (generation !== this.#generation || this.#state.status !== "authenticating") return;
      this.#settleClose(this.#transition({ type: "session_checked", signedOut }));
    });
  }

  #settleClose(next: ProfileShardState): void {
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

  setAutoKeys(keys: readonly string[], forceResubscribe = false): void {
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
    if (added || forceResubscribe) this.#pendingAuto = true;
    this.#ensureStarted();
    if (this.#state.status === "connected") this.#flushSubscriptions(false);
  }

  attachGrant(token: string, exp: number, keys: readonly string[]): void {
    if (this.#state.status === "fatal") return;
    const newKeySet = new Set(keys);
    this.#pruneExpiredGrants(newKeySet);
    // Drop fully superseded older grants with <= expiry so reconnects never accumulate redundant tokens.
    for (const [oldToken, oldEntry] of this.#grants) {
      if (oldToken === token || oldEntry.exp > exp) continue;
      if (oldEntry.keys.every((k) => newKeySet.has(k))) {
        this.#grants.delete(oldToken);
        this.#pendingTokens.delete(oldToken);
      }
    }
    this.#grants.set(token, { token, exp, keys: [...newKeySet] });
    this.#pendingTokens.add(token);
    this.#ensureStarted();
    if (this.#state.status === "connected") this.#flushSubscriptions(false);
  }

  /**
   * Unsubscribe `keys` on the open socket and discard any retained grant that
   * authorized a dropped key so reconnects never replay removed subjects.
   * Returns any remaining keys from discarded grants that are no longer covered
   * by another retained grant or `#autoKeys`, so the caller can re-admit them.
   */
  unsubscribeKeys(keys: readonly string[]): string[] {
    if (keys.length === 0) return [];
    const dropSet = new Set(keys);
    const candidateOrphans = new Set<string>();
    for (const [token, entry] of this.#grants) {
      if (!entry.keys.some((k) => dropSet.has(k))) continue;
      this.#grants.delete(token);
      this.#pendingTokens.delete(token);
      for (const k of entry.keys) {
        if (!dropSet.has(k)) candidateOrphans.add(k);
      }
    }
    const toUnsubscribe = [...dropSet].filter((k) => !this.#autoKeys.has(k));
    this.#sendUnsubscribe(toUnsubscribe);

    if (candidateOrphans.size === 0) return [];
    const covered = new Set<string>(this.#autoKeys);
    for (const entry of this.#grants.values()) {
      for (const k of entry.keys) covered.add(k);
    }
    return [...candidateOrphans].filter((k) => !covered.has(k));
  }

  /** Forget refused tokens and return the keys no other grant or auto key covers. */
  #dropRejectedGrants(tokens: readonly string[]): string[] {
    const uncovered = new Set<string>();
    for (const token of tokens) {
      for (const key of this.#grants.get(token)?.keys ?? []) uncovered.add(key);
      this.#grants.delete(token);
      this.#pendingTokens.delete(token);
    }
    for (const key of this.#autoKeys) uncovered.delete(key);
    for (const entry of this.#grants.values()) {
      for (const key of entry.keys) uncovered.delete(key);
    }
    return [...uncovered];
  }

  stop(): void {
    this.#generation++;
    this.#cancelConnectTimeout();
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

  #grantScope: ProfileGrantScope | null;
  #includeSelf: boolean;
  #organizations: OrganizationProfileRef[];
  #fetch: typeof fetch;
  #createSocket: (url: string) => ProfileSocketLike;
  #store: Pick<LocalStore, "run"> | null;
  #ownedStore: LocalStore | null = null;
  // A sign-out in any tab clears the cache and ends this client's writes to it,
  // even while its socket still delivers updates.
  readonly #cacheWriteEpoch = captureProfileCacheWriteEpoch();
  #now: () => number;
  #origin: string;
  #connectTimeoutMs: number;
  #negativeAdmissionTtlMs: number;
  #onError?: (error: ProfileSyncError) => void;
  #refreshSession: ProfileSyncClientOptions["refreshSession"];
  #sessionCheck: Promise<boolean> | null = null;

  #started = false;
  #stopped = false;
  #grantState: ProfileGrantState = PROFILE_GRANT_IDLE;
  #shards: Map<string, ShardConnection> = new Map();
  #renewSub: Subscription | null = null;
  #retrySub: Subscription | null = null;
  #negativeRetrySub: Subscription | null = null;
  #onlineSub: Subscription | null = null;
  #admitGeneration = 0;
  #admitController: AbortController | null = null;
  #autoSyncGeneration = 0;
  #serverEpoch: string | null = null;
  #lastError: ProfileSyncError | null = null;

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

  // Live & cached records keyed by opaque subjectKey, with per-record store epoch.
  #records: Map<string, ProfileRecord> = new Map();
  #recordEpochs: Map<string, string> = new Map();
  #hydratedKeys: Set<string> = new Set();

  #profiles$ = new BehaviorSubject<SubjectProfiles>(EMPTY_SUBJECT_PROFILES);

  constructor(options: ProfileSyncClientOptions) {
    this.#grantScope =
      options.grantScope !== undefined
        ? options.grantScope
        : options.pageId
          ? { kind: "page", pageId: options.pageId }
          : null;
    this.readerPrincipal = options.readerPrincipal;
    this.#includeSelf = options.includeSelf === true;
    this.#organizations = options.organizations ? [...options.organizations] : [];
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#createSocket = options.createSocket ?? defaultCreateSocket;
    this.#now = options.now ?? (() => Date.now());
    this.#origin = options.origin ?? defaultOrigin();
    this.#connectTimeoutMs = options.connectTimeoutMs ?? PROFILE_CONNECT_TIMEOUT_MS;
    this.#negativeAdmissionTtlMs =
      options.negativeAdmissionTtlMs ?? PROFILE_NEGATIVE_ADMISSION_TTL_MS;
    this.#onError = options.onError;
    this.#refreshSession = options.refreshSession;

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
    return this.#grantScope?.kind === "page" ? this.#grantScope.pageId : undefined;
  }

  get grantScope(): ProfileGrantScope | null {
    return this.#grantScope;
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

  get lastError(): ProfileSyncError | null {
    return this.#lastError;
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
        connectTimeoutMs: this.#connectTimeoutMs,
        onSnapshot: (msg) => this.#applySnapshotMessage(msg),
        onUpdate: (records, epoch) => this.#applyIncomingRecords(records, epoch),
        onRejectedGrants: (keys) => {
          // Unmark the refused subjects so the retry asks for them again.
          if (this.#revokeAdmissionsForKeys(keys)) this.#dispatchGrant({ type: "rejected" });
        },
        onExpiredGrants: (keys) => {
          // Unmark subjects whose retained grants expired (e.g. after device
          // sleep or reconnect) so they are re-admitted instead of stranded.
          if (
            this.#revokeAdmissionsForKeys(keys) &&
            this.#grantScope &&
            (this.#grantState.status === "idle" ||
              this.#grantState.status === "granted" ||
              this.#grantState.status === "admitting" ||
              this.#grantState.status === "renewing")
          ) {
            this.#dispatchGrant({ type: "targets_changed" });
          }
        },
        onAuthFailed: () => this.#handleAuthFailed(),
        checkSignedOut: () => this.#checkSignedOut(),
        onError: (error) => this.#handleShardError(error),
        getKnownState: (key) => {
          const record = this.#records.get(key);
          if (!record) return null;
          const epoch = this.#recordEpochs.get(key);
          return epoch ? { version: record.version, epoch } : { version: record.version };
        },
      });
      this.#shards.set(shard, conn);
    }
    return conn;
  }

  #cancelInFlightAdmission(): void {
    this.#admitGeneration++;
    const controller = this.#admitController;
    this.#admitController = null;
    if (controller) controller.abort();
  }

  #handleShardError(error: ProfileSyncError): void {
    if (this.#stopped) return;
    this.#lastError = error;
    if (this.#onError) {
      this.#onError(error);
    } else if (!error.recoverable) {
      console.error(`Profile sync protocol error (${error.code}): ${error.message}`);
    }
  }

  /**
   * Refresh the browser session and say whether this reader is no longer the
   * one signed in. A check that gets no answer is not a sign-out. The socket
   * and an admission share one check. Never rejects.
   */
  #checkSignedOut(): Promise<boolean> {
    const refresh = this.#refreshSession;
    if (!refresh) return Promise.resolve(false);
    this.#sessionCheck ??= (async () => {
      try {
        const session = await refresh();
        return Boolean(session) && session?.identity?.principal !== this.readerPrincipal;
      } catch (error) {
        const status = isObject(error) ? error.status : undefined;
        return status === 401 || status === 403;
      }
    })().finally(() => {
      this.#sessionCheck = null;
    });
    return this.#sessionCheck;
  }

  #handleAuthFailed(): void {
    this.#cancelGrantTimers();
    this.#cancelNegativeRetry();
    this.#cancelInFlightAdmission();
    const next = profileGrantStep(this.#grantState, { type: "revoked" });
    if (next !== this.#grantState) {
      this.#grantState = next;
      this.#clearPageAdmissions(false);
      this.#emitSnapshot();
    }
  }

  #revokeAdmissionsForKeys(keys: readonly string[]): boolean {
    if (keys.length === 0) return false;
    const keySet = new Set(keys);
    let unmarkedWanted = false;
    for (const principal of this.#admittedPrincipals) {
      if (this.#includeSelf && principal === this.readerPrincipal) continue;
      const key = this.#principalToKey.get(principal);
      if (key && keySet.has(key)) {
        this.#admittedPrincipals.delete(principal);
        if (this.#wantedPrincipals.has(principal)) unmarkedWanted = true;
      }
    }
    for (const pair of this.#admittedActorPairs) {
      const key = this.#actorPairToKey.get(pair);
      if (key && keySet.has(key)) {
        this.#admittedActorPairs.delete(pair);
        if (this.#wantedActors.has(pair)) unmarkedWanted = true;
      }
    }
    return unmarkedWanted;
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
    this.setScope(nextPageId ? { kind: "page", pageId: nextPageId } : null);
  }

  /**
   * Switch the active grant scope (`page`, `inbox`, or `null` for self + org
   * only) without tearing down the reader's shard WebSocket or IndexedDB store.
   */
  setScope(nextScope: ProfileGrantScope | null): void {
    if (this.#stopped || sameGrantScope(nextScope, this.#grantScope)) return;
    this.#cancelInFlightAdmission();
    this.#cancelGrantTimers();
    this.#cancelNegativeRetry();
    this.#clearPageAdmissions(true);
    this.#wantedPrincipals.clear();
    this.#wantedActors.clear();
    this.#wantedAgents.clear();
    this.#notAdmittedPrincipals.clear();
    this.#notAdmittedActors.clear();
    this.#notAdmittedAgents.clear();
    this.#grantScope = nextScope;

    const anyAuthFatal = [...this.#shards.values()].some(
      (s) => s.state.status === "fatal" && s.state.reason === "auth",
    );
    this.#grantState = anyAuthFatal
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
    if (this.#stopped || !this.#grantScope || this.#grantState.status === "revoked") return;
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
      if (this.#stopped || !this.#grantScope) return;
      if (
        (this.#grantState.status === "idle" ||
          this.#grantState.status === "granted" ||
          this.#grantState.status === "admitting" ||
          this.#grantState.status === "renewing") &&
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

  #ensureOnlineListener(): void {
    if (this.#onlineSub) return;
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    this.#onlineSub = fromEvent(window, "online").subscribe(() => {
      if (this.#stopped || !this.#grantScope) return;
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
    if (this.#grantScope && this.#hasAnyTargets()) {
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
    this.#cancelInFlightAdmission();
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
          org.id === this.#organizations[i]?.id &&
          org.expiresAt === this.#organizations[i]?.expiresAt,
      );
    if (same) return;
    this.#organizations = next;
    if (this.#started) void this.#syncAutoSubjects(true);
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
        const orphanedKeys: string[] = [];
        for (const shard of this.#shards.values()) {
          orphanedKeys.push(...shard.unsubscribeKeys(unsubKeys));
        }
        if (orphanedKeys.length > 0) {
          this.#revokeAdmissionsForKeys(orphanedKeys);
        }
      }
    }

    // Clear negative admission entries when targets evolve so new evidence is re-checked.
    this.#notAdmittedPrincipals.clear();
    this.#notAdmittedActors.clear();
    this.#notAdmittedAgents.clear();
    this.#cancelNegativeRetry();

    if (!this.#started) return;
    if (this.#grantScope) void this.#hydrateWantedFromCache();
    this.#emitSnapshot();
    if (this.#grantScope && this.#hasUnadmittedTargets()) {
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

  async #syncAutoSubjects(forceResubscribe = false): Promise<void> {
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
    this.#getOrCreateShard(DEFAULT_PROFILE_SHARD).setAutoKeys(keys, forceResubscribe);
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
      // Never hydrate stale-epoch records after a live server epoch is known.
      if (this.#serverEpoch !== null && record.epoch !== this.#serverEpoch) continue;
      const prev = this.#records.get(record.key);
      const prevEpoch = this.#recordEpochs.get(record.key);
      const canAdopt =
        !prev ||
        (record.epoch !== undefined &&
          (prevEpoch === undefined ||
            (prevEpoch === record.epoch && record.version > prev.version))) ||
        (record.epoch === undefined && prevEpoch === undefined && record.version > prev.version);
      if (canAdopt) {
        const { epoch, ...plain } = record;
        this.#records.set(record.key, plain);
        if (epoch) this.#recordEpochs.set(record.key, epoch);
        else this.#recordEpochs.delete(record.key);
        changed = true;
      }
    }
    if (changed) this.#emitSnapshot();
  }

  #applySnapshotMessage(msg: ProfileSnapshotMessage): void {
    if (this.#stopped) return;
    const epoch = msg.epoch;
    if (epoch) this.#serverEpoch = epoch;
    if (this.#lastError?.recoverable) this.#lastError = null;

    const forwardRecords: ProfileRecord[] = [];
    const rollbackRecords: ProfileRecord[] = [];
    let changed = false;

    for (const record of msg.profiles) {
      const prev = this.#records.get(record.key);
      const prevEpoch = this.#recordEpochs.get(record.key);
      // Treat a missing or differing per-record epoch as an epoch transition so
      // cold starts with un-epoched or pre-reset cache rows accept same-version
      // server snapshots unconditionally.
      const recordEpochChanged = Boolean(epoch && prevEpoch !== epoch);
      if (recordEpochChanged || (prev && record.version < prev.version)) {
        this.#records.set(record.key, record);
        if (epoch) this.#recordEpochs.set(record.key, epoch);
        rollbackRecords.push(record);
        changed = true;
      } else if (!prev || record.version > prev.version) {
        this.#records.set(record.key, record);
        if (epoch) this.#recordEpochs.set(record.key, epoch);
        forwardRecords.push(record);
        changed = true;
      }
    }

    const missingKeys = msg.missing ?? [];
    const evictedKeys: string[] = [];
    for (const key of missingKeys) {
      this.#recordEpochs.delete(key);
      if (this.#records.delete(key)) {
        evictedKeys.push(key);
        changed = true;
      }
    }

    if (changed) this.#emitSnapshot();

    if (this.#store) {
      if (forwardRecords.length > 0) {
        void mergeCachedProfileRecords(this.#store, this.readerPrincipal, forwardRecords, {
          epoch,
          writeEpoch: this.#cacheWriteEpoch,
        }).then((winners) => this.#adoptTabWinners(winners));
      }
      if (rollbackRecords.length > 0) {
        void mergeCachedProfileRecords(this.#store, this.readerPrincipal, rollbackRecords, {
          forceReplace: true,
          epoch,
          writeEpoch: this.#cacheWriteEpoch,
        });
      }
      if (evictedKeys.length > 0) {
        void deleteCachedProfileRecords(this.#store, this.readerPrincipal, evictedKeys);
      }
    }
  }

  #adoptTabWinners(winners: Map<string, CachedProfileRecord>): void {
    if (this.#stopped) return;
    let updatedFromOtherTab = false;
    for (const winner of winners.values()) {
      if (this.#serverEpoch !== null && winner.epoch && winner.epoch !== this.#serverEpoch) {
        continue;
      }
      const cur = this.#records.get(winner.key);
      const curEpoch = this.#recordEpochs.get(winner.key);
      const shouldAdopt =
        !cur ||
        (winner.epoch !== undefined && curEpoch === undefined) ||
        (winner.epoch === curEpoch && winner.version > cur.version);
      if (shouldAdopt) {
        const { epoch, ...plain } = winner;
        this.#records.set(winner.key, plain);
        if (epoch) this.#recordEpochs.set(winner.key, epoch);
        updatedFromOtherTab = true;
      }
    }
    if (updatedFromOtherTab) this.#emitSnapshot();
  }

  #applyIncomingRecords(records: readonly ProfileRecord[], epoch: string | undefined): void {
    if (this.#stopped || records.length === 0) return;
    const effectiveEpoch = epoch ?? this.#serverEpoch ?? undefined;
    const changedRecords: ProfileRecord[] = [];
    for (const record of records) {
      const prev = this.#records.get(record.key);
      const prevEpoch = this.#recordEpochs.get(record.key);
      if (
        !prev ||
        (effectiveEpoch && prevEpoch !== effectiveEpoch) ||
        record.version > prev.version
      ) {
        this.#records.set(record.key, record);
        if (effectiveEpoch) this.#recordEpochs.set(record.key, effectiveEpoch);
        changedRecords.push(record);
      }
    }
    if (changedRecords.length > 0) {
      this.#emitSnapshot();
      if (this.#store) {
        void mergeCachedProfileRecords(this.#store, this.readerPrincipal, changedRecords, {
          epoch: effectiveEpoch,
          writeEpoch: this.#cacheWriteEpoch,
        }).then((winners) => this.#adoptTabWinners(winners));
      }
    }
  }

  #dispatchGrant(event: ProfileGrantEvent): void {
    if (this.#stopped || !this.#grantScope) return;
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
      // A refusal can arrive while a later batch is still being admitted.
      if (event.type === "rejected") this.#cancelInFlightAdmission();
      this.#retrySub = timer(next.delayMs).subscribe(() => {
        this.#retrySub = null;
        this.#dispatchGrant({ type: "retry" });
      });
    } else if (next.status === "revoked") {
      this.#cancelInFlightAdmission();
      this.#cancelNegativeRetry();
      this.#clearPageAdmissions(true);
      this.#emitSnapshot();
    }
  }

  #earliestActiveGrantExp(): number | null {
    let earliest: number | null = null;
    for (const shard of this.#shards.values()) {
      const exp = shard.earliestGrantExp();
      if (exp !== null && (earliest === null || exp < earliest)) earliest = exp;
    }
    return earliest;
  }

  async #runAdmission(renewAll: boolean): Promise<void> {
    const scope = this.#grantScope;
    if (!scope || this.#stopped) return;
    this.#cancelInFlightAdmission();
    const generation = this.#admitGeneration;
    const startNow = this.#now();

    // If an active grant is already within its renewal lead window (e.g. after
    // a prolonged partial outage or backoff), renew all wanted subjects now so
    // surviving grants do not silently expire.
    const retainedEarliestExp = this.#earliestActiveGrantExp();
    const effectiveRenewAll =
      renewAll ||
      (retainedEarliestExp !== null &&
        retainedEarliestExp <= startNow + PROFILE_GRANT_RENEW_LEAD_MS);

    const skippedNegPrincipals: string[] = [];
    const skippedNegActors: string[] = [];
    const skippedNegAgents: string[] = [];

    const principals = [...this.#wantedPrincipals]
      .filter((p) => {
        if (effectiveRenewAll) return true;
        if (this.#admittedPrincipals.has(p)) return false;
        const negExp = this.#notAdmittedPrincipals.get(p) ?? 0;
        if (negExp > startNow) {
          skippedNegPrincipals.push(p);
          return false;
        }
        return true;
      })
      .sort();
    const actors = [...this.#wantedActors.entries()]
      .filter(([pair]) => {
        if (effectiveRenewAll) return true;
        if (this.#admittedActorPairs.has(pair)) return false;
        const negExp = this.#notAdmittedActors.get(pair) ?? 0;
        if (negExp > startNow) {
          skippedNegActors.push(pair);
          return false;
        }
        return true;
      })
      .map(([, ref]) => ref);
    const agents = [...this.#wantedAgents.entries()]
      .filter(([key]) => {
        if (effectiveRenewAll) return true;
        if (this.#admittedAgentKeys.has(key)) return false;
        const negExp = this.#notAdmittedAgents.get(key) ?? 0;
        if (negExp > startNow) {
          skippedNegAgents.push(key);
          return false;
        }
        return true;
      })
      .map(([, ref]) => ref);

    if (principals.length === 0 && actors.length === 0 && agents.length === 0) {
      this.#dispatchGrant({ type: "admitted", exp: this.#earliestActiveGrantExp() });
      this.#scheduleNegativeRetry();
      return;
    }

    const totalBatches = Math.max(
      Math.ceil(principals.length / PROFILE_GRANT_BATCH),
      Math.ceil(actors.length / PROFILE_GRANT_BATCH),
      Math.ceil(agents.length / PROFILE_GRANT_BATCH),
      1,
    );

    let earliestExp: number | null = null;
    let needsFollowUp = false;

    for (let i = 0; i < totalBatches; i++) {
      if (this.#stopped || generation !== this.#admitGeneration) return;
      const batchPrincipals = principals.slice(
        i * PROFILE_GRANT_BATCH,
        (i + 1) * PROFILE_GRANT_BATCH,
      );
      const batchActors = actors.slice(i * PROFILE_GRANT_BATCH, (i + 1) * PROFILE_GRANT_BATCH);
      const batchAgents = agents.slice(i * PROFILE_GRANT_BATCH, (i + 1) * PROFILE_GRANT_BATCH);

      const grantPath =
        scope.kind === "inbox"
          ? "/api/inbox/profile-grants"
          : `/api/pages/${encodeURIComponent(scope.pageId)}/profile-grants`;
      const url = new URL(grantPath, this.#origin).toString();
      const controller = new AbortController();
      this.#admitController = controller;
      const timeout = setTimeout(() => controller.abort(), PROFILE_ADMISSION_TIMEOUT_MS);

      const requestedAt = this.#now();
      let response: Response;
      let rawBody: unknown;
      try {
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
          if (this.#stopped || generation !== this.#admitGeneration) return;
          this.#dispatchGrant({ type: "failed" });
          return;
        }

        if (this.#stopped || generation !== this.#admitGeneration) return;

        if (response.status === 401) {
          const signedOut = await this.#checkSignedOut();
          if (this.#stopped || generation !== this.#admitGeneration) return;
          this.#dispatchGrant({ type: signedOut ? "revoked" : "failed" });
          return;
        }
        if (response.status === 403 || response.status === 404 || response.status === 409) {
          this.#dispatchGrant({ type: "revoked" });
          return;
        }
        if (!response.ok) {
          this.#dispatchGrant({ type: "failed" });
          return;
        }

        try {
          rawBody = await response.json();
        } catch {
          if (this.#stopped || generation !== this.#admitGeneration) return;
          this.#dispatchGrant({ type: "failed" });
          return;
        }
      } finally {
        clearTimeout(timeout);
        if (this.#admitController === controller) this.#admitController = null;
      }

      if (this.#stopped || generation !== this.#admitGeneration) return;

      const parsed = parseGrantResponse(rawBody);
      if (!parsed) {
        this.#dispatchGrant({ type: "failed" });
        return;
      }
      if (parsed.readerPrincipal !== this.readerPrincipal) {
        this.#dispatchGrant({ type: "revoked" });
        return;
      }

      // Check whether any subject covered by the signed grant was removed from
      // targets while this admission request was in flight. If so, avoid
      // retaining a partially stale grant token and re-admit the remaining ones.
      const userEntries = Object.entries(parsed.keys.users);
      const actorEntries = Object.entries(parsed.keys.agentPairs);
      for (const [principal, key] of userEntries) this.#principalToKey.set(principal, key);
      for (const [pairKey, key] of actorEntries) this.#actorPairToKey.set(pairKey, key);

      const hasDroppedSubject =
        userEntries.some(
          ([principal]) =>
            !this.#wantedPrincipals.has(principal) &&
            !(this.#includeSelf && principal === this.readerPrincipal),
        ) || actorEntries.some(([pairKey]) => !this.#wantedActors.has(pairKey));

      const grantedKeys: string[] = [];
      if (hasDroppedSubject) {
        const hasWantedRemaining =
          userEntries.some(([principal]) => this.#wantedPrincipals.has(principal)) ||
          actorEntries.some(([pairKey]) => this.#wantedActors.has(pairKey));
        // This grant is discarded, so a subject an older grant still covers needs
        // a new one too: the follow-up skips anyone still marked admitted.
        this.#revokeAdmissionsForKeys([...userEntries, ...actorEntries].map(([, key]) => key));
        if (hasWantedRemaining) needsFollowUp = true;
      } else {
        for (const [principal, key] of userEntries) {
          this.#admittedPrincipals.add(principal);
          this.#notAdmittedPrincipals.delete(principal);
          grantedKeys.push(key);
        }
        for (const [pairKey, key] of actorEntries) {
          this.#admittedActorPairs.add(pairKey);
          this.#notAdmittedActors.delete(pairKey);
          grantedKeys.push(key);
        }
      }
      for (const agent of parsed.admittedAgents ?? []) {
        const key = agentPictureKey(agent.principal, agent.agent);
        if (key && this.#wantedAgents.has(key)) {
          this.#admittedAgentKeys.add(key);
          this.#notAdmittedAgents.delete(key);
        }
      }
      if (parsed.agentAvatars) {
        for (const [key, avatarPath] of Object.entries(parsed.agentAvatars)) {
          if (!this.#wantedAgents.has(key)) continue;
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
        if (this.#wantedPrincipals.has(p)) this.#notAdmittedPrincipals.set(p, negativeUntil);
      }
      for (const a of parsed.notAdmitted?.actors ?? []) {
        const normalized = normalizeReadAgentId(a.actorId);
        if (normalized) {
          const pair = actorPairKey(a.principal, normalized);
          if (this.#admittedActorPairs.delete(pair)) {
            const key = this.#actorPairToKey.get(pair);
            if (key) revokedKeys.add(key);
          }
          if (this.#wantedActors.has(pair)) this.#notAdmittedActors.set(pair, negativeUntil);
        }
      }
      for (const a of parsed.notAdmitted?.agents ?? []) {
        const key = agentPictureKey(a.principal, a.agent);
        if (key) {
          this.#admittedAgentKeys.delete(key);
          this.#agentAvatars.delete(key);
          if (this.#wantedAgents.has(key)) this.#notAdmittedAgents.set(key, negativeUntil);
        }
      }
      if (revokedKeys.size > 0) {
        const stillReferenced = this.#activeReferencedKeys();
        const unsubKeys = [...revokedKeys].filter((k) => !stillReferenced.has(k));
        if (unsubKeys.length > 0) {
          const orphanedKeys: string[] = [];
          for (const shard of this.#shards.values()) {
            orphanedKeys.push(...shard.unsubscribeKeys(unsubKeys));
          }
          if (orphanedKeys.length > 0 && this.#revokeAdmissionsForKeys(orphanedKeys)) {
            needsFollowUp = true;
          }
        }
      }

      // Expiry on this browser's clock, which may disagree with the server's.
      // Counting from the request never outlasts the signed grant.
      const exp =
        typeof parsed.expiresInMs === "number" ? requestedAt + parsed.expiresInMs : parsed.exp;
      if (!hasDroppedSubject && parsed.grant && exp !== null && grantedKeys.length > 0) {
        if (earliestExp === null || exp < earliestExp) earliestExp = exp;
        this.#getOrCreateShard(parsed.shard).attachGrant(parsed.grant, exp, grantedKeys);
      }
      this.#scheduleNegativeRetry();
      this.#emitSnapshot();
    }

    if (this.#stopped || generation !== this.#admitGeneration) return;

    // Carry any negative admission that expired while this pass was in flight
    // into the follow-up admission transition so it is never dropped.
    const endNow = this.#now();
    const skippedNegativeExpired =
      skippedNegPrincipals.some(
        (p) =>
          this.#wantedPrincipals.has(p) &&
          !this.#admittedPrincipals.has(p) &&
          (this.#notAdmittedPrincipals.get(p) ?? 0) <= endNow,
      ) ||
      skippedNegActors.some(
        (pair) =>
          this.#wantedActors.has(pair) &&
          !this.#admittedActorPairs.has(pair) &&
          (this.#notAdmittedActors.get(pair) ?? 0) <= endNow,
      ) ||
      skippedNegAgents.some(
        (key) =>
          this.#wantedAgents.has(key) &&
          !this.#admittedAgentKeys.has(key) &&
          (this.#notAdmittedAgents.get(key) ?? 0) <= endNow,
      );

    const activeExp = this.#earliestActiveGrantExp();
    const settledExp =
      earliestExp !== null && activeExp !== null
        ? Math.min(earliestExp, activeExp)
        : (activeExp ?? earliestExp);

    if (needsFollowUp || skippedNegativeExpired) {
      this.#dispatchGrant({ type: "targets_changed" });
    }
    this.#dispatchGrant({ type: "admitted", exp: settledExp });
    this.#scheduleNegativeRetry();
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
