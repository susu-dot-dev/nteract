// Automerge-backed per-Page profile sync engine.
//
// Lazy-loaded on Page routes only (via comment-author-pictures.ts -> page-editor.ts);
// never imported statically by main.tsx so the Home route stays free of Automerge WASM.
//
// Architecture:
// - Per-shard WebSocket connection pool (`ShardConnection`, default shard `"default"`),
//   driven by `profileShardStep` over `SyncClient` + `socketTransport` using an
//   in-memory `DocStore(new MemoryByteStore())` to avoid cross-tab manifest races.
// - Per-Page target, hydration, capability-grant, and renewal lifecycle
//   (`ProfileSyncClient`), driven by `profileGrantStep`, persisting merged CRDT
//   bytes into device-local `LocalStore` via `profile-local-cache.ts`.
import * as A from "@automerge/automerge";
import { BehaviorSubject, Subject, Subscription, fromEvent, timer } from "rxjs";
import { isIdentityProviderId } from "../identity-provider-id.ts";
import { normalizeReadAgentId, type AgentId } from "../model/agent-id.ts";
import {
  agentProfileTreeId,
  orgProfileTreeId,
  readProfileDoc,
  userProfileTreeId,
  type ProfileDoc,
  type ProfileSnapshot,
} from "../model/profile-doc.ts";
import {
  agentPictureKey,
  agentProfileSlug,
  normalizeAgentAvatarPath,
} from "../shared/agent-avatars.ts";
import { SyncClient, type ClientDoc, type ClientHandle } from "../sync/client.ts";
import { DocStore, MemoryByteStore } from "../sync/doc-store.ts";
import {
  socketTransport,
  type CloseDetail,
  type WireSocket,
  type WireTransport,
} from "../sync/wire.ts";
import { LocalStore } from "./local-store.ts";
import {
  PROFILE_LOCAL_CACHE_DATABASE,
  mergeCachedProfileDoc,
  readCachedProfileDocBytes,
  readCachedProfileSnapshots,
} from "./profile-local-cache.ts";
import {
  PROFILE_GRANT_IDLE,
  PROFILE_SHARD_STOPPED,
  profileGrantRenewDelayMs,
  profileGrantStep,
  profileShardBackoffMs,
  profileShardStep,
  type ProfileGrantState,
  type ProfileShardState,
} from "./profile-sync-machines.ts";
import { isUnansweredFailure, request, type RequestError } from "./request.ts";
import {
  isResponseObject,
  type OrganizationProfileRef,
  type SubjectProfile,
  type SubjectProfiles,
} from "./response-values.ts";

export const DEFAULT_PROFILE_SHARD = "default";
export const PROFILE_GRANT_BATCH = 50;
export const PROFILE_NOT_ADMITTED_RETRY_MS: readonly number[] = Object.freeze([
  5_000, 15_000, 30_000,
]);
const PROFILE_GRANTS_MAX_TOKENS = 32;
const FATAL_CLOSE_CODES = new Set([4400, 4401, 4403]);
const REVOKING_HTTP_STATUSES = new Set([401, 403, 404, 409]);
const SOCKET_NOT_FOUND_CLOSE_CODE = 4000;

export type ProfileSyncSocket = WireSocket & {
  addEventListener(type: "open", listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: never) => void): void;
};

export type ProfileSocketFactory = (url: string) => ProfileSyncSocket | Promise<ProfileSyncSocket>;

export type ProfileTargetActor = {
  principal: string;
  actorId: string;
};

export type ProfileTargetRegisteredAgent = {
  principal: string;
  agent: string;
};

export type ProfileTargets = {
  principals: readonly string[];
  actors: readonly ProfileTargetActor[];
  agents?: readonly ProfileTargetRegisteredAgent[];
};

export type ProfileSyncClientOptions = {
  pageId: string;
  readerPrincipal: string;
  includeSelf?: boolean;
  organizations?: readonly OrganizationProfileRef[];
  fetch?: typeof globalThis.fetch;
  createSocket?: ProfileSocketFactory;
  store?: Pick<LocalStore, "run"> | null;
  now?: () => number;
  retryBackoffMs?: (attempt: number) => number;
  notAdmittedRetryDelaysMs?: readonly number[];
};

export const EMPTY_SUBJECT_PROFILES: SubjectProfiles = Object.freeze({
  users: Object.freeze(Object.create(null) as Record<string, SubjectProfile>),
  agents: Object.freeze(Object.create(null) as Record<string, SubjectProfile>),
  agentPairs: Object.freeze(Object.create(null) as Record<string, SubjectProfile>),
});

export function actorPairKey(principal: string, actorId: string): string {
  return JSON.stringify([principal, actorId]);
}

export function compareActorRefs(
  a: { principal: string; actorId: string },
  b: { principal: string; actorId: string },
): number {
  return (
    (a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0) ||
    (a.actorId < b.actorId ? -1 : a.actorId > b.actorId ? 1 : 0)
  );
}

export function profileSyncUrl(
  senderId: string,
  shard: string = DEFAULT_PROFILE_SHARD,
  href?: string,
): string {
  const base =
    href ??
    (typeof location !== "undefined" && typeof location.href === "string" && location.href
      ? location.href
      : "http://localhost/");
  const url = new URL("/api/profiles/sync", base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("sender", senderId);
  url.searchParams.set("shard", shard);
  return url.toString();
}

let sharedLocalStore: LocalStore | null = null;
function defaultProfileLocalStore(): Pick<LocalStore, "run"> | null {
  if (typeof indexedDB === "undefined") return null;
  if (!sharedLocalStore) {
    sharedLocalStore = new LocalStore({ database: PROFILE_LOCAL_CACHE_DATABASE });
  }
  return sharedLocalStore;
}

function defaultCreateSocket(url: string): ProfileSyncSocket {
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  return socket as unknown as ProfileSyncSocket;
}

function waitSocketOpen(socket: ProfileSyncSocket): Promise<void> {
  if (socket.readyState === 1) return Promise.resolve();
  if (socket.readyState === 2 || socket.readyState === 3) {
    return Promise.reject(
      Object.assign(new Error("Profile sync socket closed"), { code: "NETWORK_ERROR" }),
    );
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      socket.removeEventListener?.("open", onOpen);
      socket.removeEventListener?.("close", onClose);
      socket.removeEventListener?.("error", onError);
      cb();
    };
    const onOpen = () => finish(resolve);
    const onClose = (event: { code?: number; reason?: string }) =>
      finish(() =>
        reject(
          Object.assign(new Error("Profile sync socket closed before open"), {
            code: "NETWORK_ERROR",
            closeCode: event?.code,
          }),
        ),
      );
    const onError = () =>
      finish(() =>
        reject(Object.assign(new Error("Profile sync socket error"), { code: "NETWORK_ERROR" })),
      );
    socket.addEventListener("open", onOpen);
    socket.addEventListener("close", onClose);
    socket.addEventListener("error", onError);
  });
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function validatedProfileHeads(bytes: Uint8Array): string[] | null {
  let doc: A.Doc<ProfileDoc> | undefined;
  try {
    doc = A.load<ProfileDoc>(bytes);
    return readProfileDoc(doc) ? A.getHeads(doc) : null;
  } catch {
    return null;
  } finally {
    if (doc) A.free(doc);
  }
}

function sameHeads(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((head, i) => head === b[i]);
}

function errorHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const err = error as RequestError;
  if (typeof err.status === "number") return err.status;
  if (typeof err.httpStatus === "number") return err.httpStatus;
  return undefined;
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as RequestError).code;
  return typeof code === "string" ? code : undefined;
}

function toSubjectProfile(snapshot: ProfileSnapshot): SubjectProfile {
  return {
    displayName: snapshot.displayName,
    pictureUrl: snapshot.pictureUrl,
    removed: snapshot.removed,
  };
}

function sameProfile(a: SubjectProfile | undefined, b: SubjectProfile | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.displayName === b.displayName && a.pictureUrl === b.pictureUrl && a.removed === b.removed
  );
}

function sameProfileRecord(
  a: Record<string, SubjectProfile> | undefined,
  b: Record<string, SubjectProfile> | undefined,
): boolean {
  const keysA = a ? Object.keys(a) : [];
  const keysB = b ? Object.keys(b) : [];
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!sameProfile(a?.[key], b?.[key])) return false;
  }
  return true;
}

function sameStringRecord(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean {
  const keysA = a ? Object.keys(a) : [];
  const keysB = b ? Object.keys(b) : [];
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a?.[key] !== b?.[key]) return false;
  }
  return true;
}

function sameSubjectProfiles(a: SubjectProfiles, b: SubjectProfiles): boolean {
  return (
    sameProfileRecord(a.users, b.users) &&
    sameProfileRecord(a.agentPairs, b.agentPairs) &&
    sameProfileRecord(a.agents, b.agents) &&
    sameStringRecord(a.agentAvatars, b.agentAvatars) &&
    sameProfileRecord(a.organizations, b.organizations)
  );
}

type ActiveGrant = {
  key: string;
  token: string;
  exp: number;
  docs: string[];
};

type HandleEntry = {
  handle: ClientHandle;
  onChange: (payload: { doc: ClientDoc }) => void;
};

type ShardConnectionOptions = {
  shard: string;
  readerPrincipal: string;
  fetch: typeof globalThis.fetch;
  createSocket: ProfileSocketFactory;
  store: Pick<LocalStore, "run"> | null;
  now: () => number;
  retryBackoffMs: (attempt: number) => number;
  onFatalAuth: () => void;
};

/**
 * One WebSocket + in-memory `SyncClient` per profile shard.
 * Manages reconnect backoff (`profileShardStep`), grant re-attachment on
 * connect/reconnect (`POST /api/profiles/grants`), cached-head seeding, and
 * background `LocalStore` CRDT persistence.
 */
class ShardConnection {
  readonly shard: string;
  readonly docUpdates$ = new Subject<{ docId: string; snapshot: ProfileSnapshot }>();

  #readerPrincipal: string;
  #fetch: typeof globalThis.fetch;
  #createSocket: ProfileSocketFactory;
  #store: Pick<LocalStore, "run"> | null;
  #now: () => number;
  #retryBackoffMs: (attempt: number) => number;
  #onFatalAuth: () => void;

  #syncClient: SyncClient;
  #state: ProfileShardState = PROFILE_SHARD_STOPPED;
  #connectGeneration = 0;
  #socket: ProfileSyncSocket | null = null;
  #transport: WireTransport | null = null;
  #transportAttached = false;
  #closed = false;

  #grants = new Map<string, ActiveGrant>();
  #autoDocs = new Set<string>();
  #postedTokens = new Set<string>();
  #authorizedDocsInGeneration = new Set<string>();
  #grantFlushInFlight = false;
  #grantFlushAgain = false;
  #grantFlushRetryAttempt = 0;
  #grantFlushRetrySub: Subscription | null = null;

  #docRefCounts = new Map<string, number>();
  #docSnapshots = new Map<string, ProfileSnapshot>();
  #handles = new Map<string, HandleEntry>();
  #seededDocs = new Set<string>();
  #openInFlight = new Set<string>();
  #syncedInGeneration = new Set<string>();
  #pendingDeletes = new Map<string, Promise<void>>();

  #reconnectSub: Subscription | null = null;

  constructor(options: ShardConnectionOptions) {
    this.shard = options.shard;
    this.#readerPrincipal = options.readerPrincipal;
    this.#fetch = options.fetch;
    this.#createSocket = options.createSocket;
    this.#store = options.store;
    this.#now = options.now;
    this.#retryBackoffMs = options.retryBackoffMs;
    this.#onFatalAuth = options.onFatalAuth;
    this.#syncClient = new SyncClient({
      store: new DocStore(new MemoryByteStore()),
      peerId: `profile-sync-${crypto.randomUUID()}`,
    });
  }

  get state(): ProfileShardState {
    return this.#state;
  }

  snapshotOf(docId: string): ProfileSnapshot | undefined {
    return this.#docSnapshots.get(docId);
  }

  /**
   * Register a signed capability grant and its authorized doc IDs on this shard.
   * Starts the shard WebSocket lazily if stopped, or posts the grant immediately
   * if already connected.
   */
  attachGrant(grant: ActiveGrant): void {
    if (this.#closed) return;
    const prev = this.#grants.get(grant.key);
    this.#grants.set(grant.key, grant);

    // Update ref counts for docs covered by this grant key.
    if (prev) {
      const prevSet = new Set(prev.docs);
      const nextSet = new Set(grant.docs);
      for (const docId of prevSet) {
        if (!nextSet.has(docId)) this.#releaseDocRef(docId);
      }
      for (const docId of nextSet) {
        if (!prevSet.has(docId)) this.#addDocRef(docId);
      }
    } else {
      for (const docId of grant.docs) {
        this.#addDocRef(docId);
      }
    }

    if (this.#state.status === "stopped") {
      this.#startConnecting();
      return;
    }
    if (this.#state.status === "connected" && this.#transportAttached) {
      void this.#flushGrants(this.#connectGeneration, this.#state.senderId);
    }
  }

  #hasSubscriptions(): boolean {
    return this.#grants.size > 0 || this.#autoDocs.size > 0;
  }

  /**
   * Subscribe to doc IDs that `Profiles` DO auto-authorizes on WebSocket
   * connect (the signed-in reader's own profile and their organizations).
   */
  setAutoDocs(docIds: readonly string[]): void {
    if (this.#closed) return;
    const next = new Set(docIds);
    for (const docId of this.#autoDocs) {
      if (!next.has(docId)) this.#releaseDocRef(docId);
    }
    for (const docId of next) {
      if (!this.#autoDocs.has(docId)) this.#addDocRef(docId);
    }
    this.#autoDocs = next;
    if (!this.#hasSubscriptions()) {
      this.#disconnectSocket();
      return;
    }
    if (this.#state.status === "stopped") {
      this.#startConnecting();
      return;
    }
    if (this.#state.status === "connected" && this.#transportAttached) {
      for (const docId of this.#autoDocs) {
        this.#authorizedDocsInGeneration.add(docId);
        void this.#openDoc(docId, this.#connectGeneration);
      }
    }
  }

  /** Remove one exact grant key and close any doc handles whose refcount hits 0. */
  revokeGrantKey(exactKey: string): void {
    const grant = this.#grants.get(exactKey);
    if (!grant) return;
    this.#grants.delete(exactKey);
    this.#postedTokens.delete(grant.token);
    for (const docId of grant.docs) {
      this.#releaseDocRef(docId);
    }
    if (!this.#hasSubscriptions()) {
      this.#disconnectSocket();
    }
  }

  /** Remove all grants matching `keyPrefix` and close any Page-only doc handles. */
  revokeGrants(keyPrefix: string): void {
    for (const key of Array.from(this.#grants.keys())) {
      if (key.startsWith(keyPrefix)) this.revokeGrantKey(key);
    }
  }

  /** Trigger immediate reconnect or pending-grant flush when back online. */
  onOnline(): void {
    if (this.#closed || !this.#hasSubscriptions()) return;
    if (this.#state.status === "reconnecting") {
      this.#reconnectSub?.unsubscribe();
      this.#reconnectSub = null;
      const senderId = crypto.randomUUID();
      this.#state = profileShardStep(this.#state, { type: "online", senderId });
      if (this.#state.status === "connecting") {
        const generation = ++this.#connectGeneration;
        void this.#connect(generation, this.#state.senderId);
      }
      return;
    }
    if (this.#state.status === "connected" && this.#transportAttached) {
      this.#grantFlushRetrySub?.unsubscribe();
      this.#grantFlushRetrySub = null;
      this.#grantFlushRetryAttempt = 0;
      if (this.#grants.size > 0) {
        void this.#flushGrants(this.#connectGeneration, this.#state.senderId);
      }
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#disconnectSocket();

    for (const { handle, onChange } of this.#handles.values()) {
      handle.off("change", onChange);
    }
    this.#handles.clear();
    this.#docRefCounts.clear();
    this.#docSnapshots.clear();
    this.#grants.clear();
    this.#autoDocs.clear();
    this.#openInFlight.clear();
    this.#pendingDeletes.clear();

    void this.#syncClient.close().catch(() => {});
    this.docUpdates$.complete();
  }

  #disconnectSocket(): void {
    this.#connectGeneration++;
    this.#state = profileShardStep(this.#state, { type: "stop" });
    this.#reconnectSub?.unsubscribe();
    this.#reconnectSub = null;
    this.#grantFlushRetrySub?.unsubscribe();
    this.#grantFlushRetrySub = null;
    this.#grantFlushRetryAttempt = 0;
    this.#postedTokens.clear();
    this.#authorizedDocsInGeneration.clear();
    this.#syncedInGeneration.clear();
    this.#grantFlushInFlight = false;
    this.#grantFlushAgain = false;

    const transport = this.#transport;
    const socket = this.#socket;
    this.#transport = null;
    this.#socket = null;
    this.#transportAttached = false;
    try {
      transport?.close(1000, "Profile sync closed");
    } catch {
      /* Already closed. */
    }
    try {
      socket?.close(1000, "Profile sync closed");
    } catch {
      /* Already closed. */
    }
  }

  #safeDoc(docId: string): ClientDoc | null {
    if (this.#closed || this.#pendingDeletes.has(docId)) return null;
    try {
      return this.#syncClient.doc(docId);
    } catch {
      return null;
    }
  }

  #hasUnpostedGrants(): boolean {
    const now = this.#now();
    for (const grant of this.#grants.values()) {
      if (grant.exp > now && !this.#postedTokens.has(grant.token)) return true;
    }
    return false;
  }

  #addDocRef(docId: string): void {
    this.#docRefCounts.set(docId, (this.#docRefCounts.get(docId) ?? 0) + 1);
  }

  #releaseDocRef(docId: string): void {
    const next = (this.#docRefCounts.get(docId) ?? 0) - 1;
    if (next > 0) {
      this.#docRefCounts.set(docId, next);
      return;
    }
    this.#docRefCounts.delete(docId);
    this.#docSnapshots.delete(docId);
    this.#seededDocs.delete(docId);
    this.#syncedInGeneration.delete(docId);
    const entry = this.#handles.get(docId);
    if (entry) {
      entry.handle.off("change", entry.onChange);
      this.#handles.delete(docId);
    }
    if (!this.#closed) {
      const pending = this.#syncClient
        .deleteLocal(docId)
        .catch(() => {})
        .finally(() => {
          if (this.#pendingDeletes.get(docId) === pending) {
            this.#pendingDeletes.delete(docId);
          }
        });
      this.#pendingDeletes.set(docId, pending);
    }
  }

  #startConnecting(): void {
    if (this.#closed || !this.#hasSubscriptions()) return;
    const senderId = crypto.randomUUID();
    this.#state = profileShardStep(this.#state, { type: "start", senderId });
    if (this.#state.status === "connecting") {
      const generation = ++this.#connectGeneration;
      void this.#connect(generation, this.#state.senderId);
    }
  }

  async #connect(generation: number, senderId: string): Promise<void> {
    let socket: ProfileSyncSocket;
    try {
      socket = await this.#createSocket(profileSyncUrl(senderId, this.shard));
      if (this.#closed || generation !== this.#connectGeneration) {
        try {
          socket.close(1000, "Superseded");
        } catch {
          /* Ignore. */
        }
        return;
      }
      // Track before open settles so close() / #disconnectSocket() cancels immediately.
      this.#socket = socket;
      await waitSocketOpen(socket);
    } catch (error) {
      const closeCode =
        error && typeof error === "object" && "closeCode" in error
          ? (error as { closeCode?: number }).closeCode
          : undefined;
      this.#handleSocketClose(generation, { code: closeCode });
      return;
    }

    if (
      this.#closed ||
      generation !== this.#connectGeneration ||
      this.#state.status !== "connecting"
    ) {
      try {
        socket.close(1000, "Superseded");
      } catch {
        /* Ignore. */
      }
      return;
    }

    this.#state = profileShardStep(this.#state, { type: "open" });
    const transport = socketTransport(socket);
    this.#socket = socket;
    this.#transport = transport;
    this.#transportAttached = false;
    this.#postedTokens.clear();
    this.#authorizedDocsInGeneration.clear();
    this.#syncedInGeneration.clear();
    this.#grantFlushRetrySub?.unsubscribe();
    this.#grantFlushRetrySub = null;
    this.#grantFlushRetryAttempt = 0;

    transport.onClose((detail) => this.#handleSocketClose(generation, detail));

    // Auto-authorized docs (self + organizations) need no grant token.
    for (const docId of this.#autoDocs) {
      this.#authorizedDocsInGeneration.add(docId);
    }

    // Install active grants on the newly opened socket BEFORE attaching
    // SyncClient so any handles SyncClient immediately kicks are already
    // authorized on the Profiles DO.
    const flushed =
      this.#grants.size > 0
        ? await this.#flushGrants(generation, senderId, { openAfter: false })
        : true;
    if (
      this.#closed ||
      generation !== this.#connectGeneration ||
      this.#state.status !== "connected" ||
      this.#transport !== transport
    ) {
      return;
    }

    // SyncClient.addConnection immediately kicks sync for every tree with an
    // active handle. Mark only handles whose grant was actually accepted by the
    // DO in this generation so any doc whose grant failed to attach is
    // re-synchronized once the grant-attach retry succeeds.
    for (const docId of this.#handles.keys()) {
      if (this.#authorizedDocsInGeneration.has(docId)) {
        this.#syncedInGeneration.add(docId);
      }
    }
    this.#syncClient.addConnection(transport, { hostId: `profiles-${this.shard}` });
    this.#transportAttached = true;

    // Hook frames AFTER SyncClient so initially-empty profile docs (where
    // `find()` saw `has: false` and released its handle) attach and emit as
    // soon as the Profiles DO seeds and fans out their first Automerge change.
    transport.onMessage((frame) => {
      if (this.#closed || generation !== this.#connectGeneration) return;
      if (
        frame.t === "sync" &&
        frame.m &&
        this.#docRefCounts.has(frame.doc) &&
        !this.#handles.has(frame.doc)
      ) {
        const doc = this.#safeDoc(frame.doc);
        if (doc && A.getHeads(doc).length > 0) {
          void this.#openDoc(frame.doc, generation);
        }
      }
    });

    // Open auto-authorized docs and every granted doc for posted grants, and
    // flush (or schedule retry for) any grants still unposted.
    for (const docId of this.#autoDocs) {
      void this.#openDoc(docId, generation);
    }
    this.#openPostedGrantDocs(generation);
    if (this.#hasUnpostedGrants()) {
      if (flushed) {
        void this.#flushGrants(generation, senderId);
      } else {
        this.#scheduleGrantFlushRetry(generation, senderId);
      }
    }
  }

  #handleSocketClose(generation: number, detail?: CloseDetail): void {
    if (this.#closed || generation !== this.#connectGeneration) return;
    this.#socket = null;
    this.#transport = null;
    this.#transportAttached = false;
    this.#postedTokens.clear();
    this.#authorizedDocsInGeneration.clear();
    this.#syncedInGeneration.clear();
    this.#grantFlushInFlight = false;
    this.#grantFlushAgain = false;
    this.#grantFlushRetrySub?.unsubscribe();
    this.#grantFlushRetrySub = null;
    this.#grantFlushRetryAttempt = 0;

    const authFatal = detail?.code !== undefined && FATAL_CLOSE_CODES.has(detail.code);
    if (authFatal) {
      this.#state = profileShardStep(this.#state, { type: "close", fatal: true });
      this.#onFatalAuth();
      return;
    }
    if (!this.#hasSubscriptions()) {
      this.#state = profileShardStep(this.#state, { type: "stop" });
      return;
    }
    this.#state = profileShardStep(this.#state, { type: "close", fatal: false });

    if (this.#state.status === "reconnecting") {
      this.#reconnectSub?.unsubscribe();
      const delayMs = this.#retryBackoffMs(this.#state.attempt);
      this.#reconnectSub = timer(delayMs).subscribe(() => {
        this.#reconnectSub = null;
        if (this.#closed || this.#state.status !== "reconnecting") return;
        const senderId = crypto.randomUUID();
        this.#state = profileShardStep(this.#state, { type: "retry", senderId });
        if (this.#state.status === "connecting") {
          const nextGen = ++this.#connectGeneration;
          void this.#connect(nextGen, this.#state.senderId);
        }
      });
    }
  }

  #scheduleGrantFlushRetry(generation: number, senderId: string): void {
    if (
      this.#closed ||
      generation !== this.#connectGeneration ||
      this.#state.status !== "connected" ||
      !this.#transportAttached ||
      !this.#hasUnpostedGrants()
    ) {
      return;
    }
    this.#grantFlushRetrySub?.unsubscribe();
    const attempt = ++this.#grantFlushRetryAttempt;
    const delayMs = this.#retryBackoffMs(attempt);
    this.#grantFlushRetrySub = timer(delayMs).subscribe(() => {
      this.#grantFlushRetrySub = null;
      if (
        this.#closed ||
        generation !== this.#connectGeneration ||
        this.#state.status !== "connected" ||
        !this.#transportAttached ||
        !this.#hasUnpostedGrants()
      ) {
        return;
      }
      void this.#flushGrants(generation, senderId);
    });
  }

  async #flushGrants(
    generation: number,
    senderId: string,
    { openAfter = true }: { openAfter?: boolean } = {},
  ): Promise<boolean> {
    if (this.#closed || generation !== this.#connectGeneration) return false;
    if (this.#grantFlushInFlight) {
      this.#grantFlushAgain = true;
      return true;
    }
    this.#grantFlushInFlight = true;
    try {
      do {
        this.#grantFlushAgain = false;
        const now = this.#now();
        const unposted: ActiveGrant[] = [];
        for (const [key, grant] of Array.from(this.#grants.entries())) {
          if (grant.exp <= now) {
            this.revokeGrantKey(key);
            continue;
          }
          if (!this.#postedTokens.has(grant.token)) {
            unposted.push(grant);
          }
        }
        if (this.#closed || generation !== this.#connectGeneration) return false;
        if (unposted.length === 0) break;

        for (let i = 0; i < unposted.length; i += PROFILE_GRANTS_MAX_TOKENS) {
          if (this.#closed || generation !== this.#connectGeneration) return false;
          const chunk = unposted.slice(i, i + PROFILE_GRANTS_MAX_TOKENS);
          try {
            await request(
              "/api/profiles/grants",
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                credentials: "same-origin",
                body: JSON.stringify({
                  senderId,
                  shard: this.shard,
                  grants: chunk.map((g) => g.token),
                }),
              },
              { fetch: this.#fetch },
            );
          } catch (error) {
            if (this.#closed || generation !== this.#connectGeneration) return false;
            const status = errorHttpStatus(error);
            const code = errorCode(error);
            if (status === 404 || code === "socket_not_found") {
              // Server lost the socket; close with a valid custom browser code so
              // the underlying WebSocket actually closes and reconnect opens a fresh one.
              this.#transport?.close(SOCKET_NOT_FOUND_CLOSE_CODE, "socket_not_found");
              return false;
            }
            if (status === 401 || code === "credential_expired") {
              this.#transport?.close(4401, "credential_expired");
              this.#onFatalAuth();
              return false;
            }
            if (code === "invalid_profile_grant") {
              for (const g of chunk) this.revokeGrantKey(g.key);
              if (this.#closed || generation !== this.#connectGeneration) return false;
              continue;
            }
            // Transient failure (503/429/network): leave unposted and back off while online.
            if (openAfter) {
              this.#scheduleGrantFlushRetry(generation, senderId);
            }
            return false;
          }

          if (this.#closed || generation !== this.#connectGeneration) return false;
          this.#grantFlushRetryAttempt = 0;
          this.#grantFlushRetrySub?.unsubscribe();
          this.#grantFlushRetrySub = null;
          const chunkDocs = new Set<string>();
          for (const g of chunk) {
            this.#postedTokens.add(g.token);
            for (const docId of g.docs) {
              this.#authorizedDocsInGeneration.add(docId);
              chunkDocs.add(docId);
            }
          }
          if (openAfter && this.#transportAttached) {
            for (const docId of chunkDocs) {
              void this.#openDoc(docId, generation);
            }
          }
        }
      } while (this.#grantFlushAgain && !this.#closed && generation === this.#connectGeneration);
      return !this.#closed && generation === this.#connectGeneration;
    } finally {
      this.#grantFlushInFlight = false;
    }
  }

  #openPostedGrantDocs(generation: number): void {
    const seen = new Set<string>();
    for (const grant of this.#grants.values()) {
      if (!this.#postedTokens.has(grant.token)) continue;
      for (const docId of grant.docs) {
        if (seen.has(docId)) continue;
        seen.add(docId);
        void this.#openDoc(docId, generation);
      }
    }
  }

  async #openDoc(docId: string, generation: number): Promise<void> {
    if (
      this.#closed ||
      generation !== this.#connectGeneration ||
      !this.#transportAttached ||
      !this.#docRefCounts.has(docId) ||
      !this.#authorizedDocsInGeneration.has(docId)
    ) {
      return;
    }

    if (this.#handles.has(docId)) {
      if (!this.#syncedInGeneration.has(docId)) {
        this.#syncedInGeneration.add(docId);
        void this.#syncClient.synchronizeTree(docId).catch(() => {});
      }
      return;
    }

    if (this.#openInFlight.has(docId)) return;
    this.#openInFlight.add(docId);
    try {
      const pendingDelete = this.#pendingDeletes.get(docId);
      if (pendingDelete) await pendingDelete;
      if (
        this.#closed ||
        generation !== this.#connectGeneration ||
        !this.#transportAttached ||
        !this.#docRefCounts.has(docId)
      ) {
        return;
      }

      // Seed in-memory SyncClient from LocalStore before opening so the first
      // sync frame advertises cached heads and pulls only deltas.
      let seededHeads: string[] | null = null;
      if (!this.#seededDocs.has(docId) && !this.#safeDoc(docId)) {
        const cachedBytes = this.#store
          ? await readCachedProfileDocBytes(this.#store, this.#readerPrincipal, docId)
          : null;
        if (
          this.#closed ||
          generation !== this.#connectGeneration ||
          !this.#transportAttached ||
          !this.#docRefCounts.has(docId)
        ) {
          return;
        }
        this.#seededDocs.add(docId);
        if (cachedBytes && cachedBytes.byteLength > 0 && !this.#safeDoc(docId)) {
          const heads = validatedProfileHeads(cachedBytes);
          if (heads && heads.length > 0) {
            try {
              await this.#syncClient.store(docId, cachedBytes);
              seededHeads = heads;
            } catch {
              // Corrupt cached bytes are ignored; cold sync recovers cleanly.
            }
          }
        }
      }

      if (
        this.#closed ||
        generation !== this.#connectGeneration ||
        !this.#transportAttached ||
        !this.#docRefCounts.has(docId)
      ) {
        return;
      }

      this.#syncedInGeneration.add(docId);
      const handle = await this.#syncClient.find(hexToBytes(docId));
      if (this.#closed || !this.#docRefCounts.has(docId)) {
        return;
      }
      this.#attachHandle(docId, handle, seededHeads);
    } catch {
      // An uninitialized profile doc replies `has: false` (unavailable); the
      // host still recorded the subscription and will push when seeded.
    } finally {
      this.#openInFlight.delete(docId);
    }
  }

  #attachHandle(docId: string, handle: ClientHandle, seededHeads: string[] | null): void {
    if (this.#handles.has(docId)) return;
    const onChange = ({ doc }: { doc: ClientDoc }) => {
      this.#onDocChanged(docId, doc);
    };
    handle.on("change", onChange);
    this.#handles.set(docId, { handle, onChange });
    const current = handle.doc();
    if (current) {
      const unchangedFromSeed = seededHeads !== null && sameHeads(A.getHeads(current), seededHeads);
      this.#onDocChanged(docId, current, { persist: !unchangedFromSeed });
    }
  }

  #onDocChanged(
    docId: string,
    doc: ClientDoc,
    { persist = true }: { persist?: boolean } = {},
  ): void {
    if (this.#closed || !this.#docRefCounts.has(docId)) return;
    const snapshot = readProfileDoc(doc);
    if (!snapshot) return;
    this.#docSnapshots.set(docId, snapshot);
    this.docUpdates$.next({ docId, snapshot });
    if (persist && this.#store) {
      void mergeCachedProfileDoc(
        this.#store,
        this.#readerPrincipal,
        docId,
        doc as A.Doc<ProfileDoc>,
      ).catch(() => {});
    }
  }
}

type ParsedGrantResponse = {
  shard: string;
  grant: string | null;
  exp: number | null;
  docs: {
    users: Record<string, string>;
    agents: Record<string, string>;
  };
  readerPrincipal: string;
  admittedActors: Array<{ principal: string; actorId: AgentId }>;
  admittedAgents: Array<{ principal: string; agent: string }>;
  agentAvatars: Record<string, string>;
  notAdmitted: {
    principals: string[];
    actors: Array<{ principal: string; actorId: string }>;
    agents: Array<{ principal: string; agent: string }>;
  };
};

function parseGrantResponse(raw: unknown): ParsedGrantResponse | null {
  if (!isResponseObject(raw)) return null;
  if (typeof raw.readerPrincipal !== "string" || !raw.readerPrincipal) return null;
  if (!isResponseObject(raw.docs)) return null;
  const rawUsers = isResponseObject(raw.docs.users) ? raw.docs.users : {};
  const rawAgents = isResponseObject(raw.docs.agents) ? raw.docs.agents : {};
  const users: Record<string, string> = Object.create(null);
  for (const [k, v] of Object.entries(rawUsers)) {
    if (typeof v === "string" && v.length > 0) users[k] = v;
  }
  const agents: Record<string, string> = Object.create(null);
  for (const [k, v] of Object.entries(rawAgents)) {
    if (typeof v === "string" && v.length > 0) agents[k] = v;
  }
  const admittedActors: Array<{ principal: string; actorId: AgentId }> = [];
  if (Array.isArray(raw.admittedActors)) {
    for (const entry of raw.admittedActors) {
      if (!isResponseObject(entry) || typeof entry.principal !== "string") continue;
      const actorId = normalizeReadAgentId(entry.actorId);
      if (actorId) admittedActors.push({ principal: entry.principal, actorId });
    }
  }
  const admittedAgents: Array<{ principal: string; agent: string }> = [];
  if (Array.isArray(raw.admittedAgents)) {
    for (const entry of raw.admittedAgents) {
      if (!isResponseObject(entry) || typeof entry.principal !== "string") continue;
      const slug = agentProfileSlug(entry.agent);
      if (slug) admittedAgents.push({ principal: entry.principal, agent: slug });
    }
  }
  const agentAvatars: Record<string, string> = Object.create(null);
  if (isResponseObject(raw.agentAvatars)) {
    for (const [key, value] of Object.entries(raw.agentAvatars)) {
      const normalized = normalizeAgentAvatarPath(value);
      if (normalized) agentAvatars[key] = normalized;
    }
  }
  const notAdmittedPrincipals: string[] = [];
  const notAdmittedActors: Array<{ principal: string; actorId: string }> = [];
  const notAdmittedAgents: Array<{ principal: string; agent: string }> = [];
  if (isResponseObject(raw.notAdmitted)) {
    if (Array.isArray(raw.notAdmitted.principals)) {
      for (const p of raw.notAdmitted.principals) {
        if (typeof p === "string") notAdmittedPrincipals.push(p);
      }
    }
    if (Array.isArray(raw.notAdmitted.actors)) {
      for (const a of raw.notAdmitted.actors) {
        if (
          isResponseObject(a) &&
          typeof a.principal === "string" &&
          typeof a.actorId === "string"
        ) {
          notAdmittedActors.push({ principal: a.principal, actorId: a.actorId });
        }
      }
    }
    if (Array.isArray(raw.notAdmitted.agents)) {
      for (const a of raw.notAdmitted.agents) {
        if (isResponseObject(a) && typeof a.principal === "string") {
          const slug = agentProfileSlug(a.agent);
          if (slug) notAdmittedAgents.push({ principal: a.principal, agent: slug });
        }
      }
    }
  }
  return {
    shard:
      typeof raw.shard === "string" && raw.shard.length > 0 ? raw.shard : DEFAULT_PROFILE_SHARD,
    grant: typeof raw.grant === "string" && raw.grant.length > 0 ? raw.grant : null,
    exp: typeof raw.exp === "number" && Number.isFinite(raw.exp) ? raw.exp : null,
    docs: { users, agents },
    readerPrincipal: raw.readerPrincipal,
    admittedActors,
    admittedAgents,
    agentAvatars,
    notAdmitted: {
      principals: notAdmittedPrincipals,
      actors: notAdmittedActors,
      agents: notAdmittedAgents,
    },
  };
}

/**
 * Per-Page live Automerge profile sync controller.
 *
 * Hydrates immediately from `LocalStore` for offline / cold-paint rendering,
 * mints Page-scoped HMAC capability grants via `POST /api/pages/:id/profile-grants`,
 * attaches them to the per-shard `Profiles` DO WebSocket pool, and exposes
 * reactive `SubjectProfiles` via `profiles$`, `snapshot()`, and `subscribe()`.
 */
export class ProfileSyncClient {
  readonly pageId: string;
  readonly readerPrincipal: string;
  readonly profiles$ = new BehaviorSubject<SubjectProfiles>(EMPTY_SUBJECT_PROFILES);

  #fetch: typeof globalThis.fetch;
  #createSocket: ProfileSocketFactory;
  #store: Pick<LocalStore, "run"> | null;
  #now: () => number;
  #retryBackoffMs: (attempt: number) => number;
  #notAdmittedRetryDelaysMs: readonly number[];

  #shards = new Map<string, ShardConnection>();
  #subscriptions = new Subscription();
  #renewSub: Subscription | null = null;
  #retrySub: Subscription | null = null;
  #notAdmittedRetrySub: Subscription | null = null;
  #abortController = new AbortController();

  #grantState: ProfileGrantState = PROFILE_GRANT_IDLE;
  #grantSeq = 0;
  #closed = false;

  // Currently requested targets for this Page.
  #requestedPrincipals = new Set<string>();
  #requestedActors = new Map<string, { principal: string; actorId: AgentId }>();
  #requestedRegisteredAgents = new Map<string, { principal: string; agent: string }>();

  // Auto-authorized self + organization subscriptions (no Page grant required).
  #includeSelf: boolean;
  #selfDocId: string | null = null;
  #organizations: OrganizationProfileRef[] = [];
  #orgDocIds = new Map<string, string>(); // orgId -> docId
  #autoPrepGeneration = 0;

  // Deterministic docId lookup caches.
  #userDocIds = new Map<string, string>();
  #agentDocIds = new Map<AgentId, string>();

  // Admission & grant coverage tracking.
  #admittedPrincipals = new Map<string, string>(); // principal -> docId
  #admittedActors = new Map<string, { principal: string; actorId: AgentId; docId: string }>(); // pairKey -> info
  #admittedRegisteredAgentExp = new Map<string, number>(); // agentPictureKey -> exp
  #registeredAgentAvatars = new Map<string, string>(); // agentPictureKey -> /api/agent-avatars/...
  #notAdmittedPrincipals = new Map<string, { retryAt: number; attempts: number }>();
  #notAdmittedActorKeys = new Map<string, { retryAt: number; attempts: number }>();
  #notAdmittedRegisteredAgentKeys = new Map<string, { retryAt: number; attempts: number }>();
  #principalGrantExp = new Map<string, number>();
  #actorGrantExp = new Map<string, number>();
  #activeGrantExps = new Map<string, number>(); // grantKey -> exp

  // Live synced snapshots vs device-cached hydrated snapshots, keyed by docId.
  #liveDocSnapshots = new Map<string, ProfileSnapshot>();
  #hydratedSnapshots = new Map<string, ProfileSnapshot>();
  #hydratedDocIds = new Set<string>();

  #targetPrepGeneration = 0;
  #retryAfterOnline = false;

  constructor(options: ProfileSyncClientOptions) {
    this.pageId = options.pageId;
    this.readerPrincipal = options.readerPrincipal;
    this.#includeSelf = options.includeSelf === true;
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#createSocket = options.createSocket ?? defaultCreateSocket;
    this.#store = options.store === undefined ? defaultProfileLocalStore() : options.store;
    this.#now = options.now ?? (() => Date.now());
    this.#retryBackoffMs = options.retryBackoffMs ?? profileShardBackoffMs;
    this.#notAdmittedRetryDelaysMs =
      options.notAdmittedRetryDelaysMs ?? PROFILE_NOT_ADMITTED_RETRY_MS;

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      this.#subscriptions.add(fromEvent(window, "online").subscribe(() => this.#onOnline()));
    }
    if (options.organizations) {
      this.#organizations = options.organizations.filter(
        (org) =>
          isIdentityProviderId(org?.provider) && typeof org?.id === "string" && org.id.length > 0,
      );
    }
    if (this.#includeSelf || this.#organizations.length > 0) {
      void this.#syncAutoDocs(++this.#autoPrepGeneration);
    }
  }

  /** Update the signed-in reader's organization subscriptions (auto-authorized on the socket). */
  setOrganizations(organizations: readonly OrganizationProfileRef[] | undefined): void {
    if (this.#closed || this.#grantState.status === "revoked") return;
    const next = (organizations ?? []).filter(
      (org) =>
        isIdentityProviderId(org?.provider) && typeof org?.id === "string" && org.id.length > 0,
    );
    const same =
      next.length === this.#organizations.length &&
      next.every(
        (org, i) =>
          org.provider === this.#organizations[i]?.provider &&
          org.id === this.#organizations[i]?.id,
      );
    if (same) return;
    this.#organizations = next;
    void this.#syncAutoDocs(++this.#autoPrepGeneration);
  }

  async #syncAutoDocs(prepGen: number): Promise<void> {
    if (this.#closed || this.#grantState.status === "revoked") return;
    const selfDocId = this.#includeSelf
      ? (this.#selfDocId ?? (await userProfileTreeId(this.readerPrincipal)))
      : null;
    const orgPairs = await Promise.all(
      this.#organizations.map(
        async (org) => [org.id, await orgProfileTreeId(org.provider, org.id)] as const,
      ),
    );
    if (this.#closed || this.#isRevoked() || prepGen !== this.#autoPrepGeneration) {
      return;
    }
    this.#selfDocId = selfDocId;
    if (selfDocId) this.#userDocIds.set(this.readerPrincipal, selfDocId);
    this.#orgDocIds.clear();
    for (const [id, docId] of orgPairs) this.#orgDocIds.set(id, docId);

    const autoDocIds = [
      ...(selfDocId ? [selfDocId] : []),
      ...orgPairs.map(([, docId]) => docId),
    ];

    if (this.#store && autoDocIds.length > 0) {
      const toHydrate = autoDocIds.filter(
        (docId) => !this.#liveDocSnapshots.has(docId) && !this.#hydratedDocIds.has(docId),
      );
      for (const docId of toHydrate) this.#hydratedDocIds.add(docId);
      if (toHydrate.length > 0) {
        const snapshots = await readCachedProfileSnapshots(
          this.#store,
          this.readerPrincipal,
          toHydrate,
        );
        if (this.#closed || this.#isRevoked() || prepGen !== this.#autoPrepGeneration) {
          return;
        }
        for (const [docId, snap] of snapshots) {
          if (!this.#liveDocSnapshots.has(docId)) {
            this.#hydratedSnapshots.set(docId, snap);
          }
        }
      }
    }

    if (autoDocIds.length > 0) {
      const shard = this.#getOrCreateShard(DEFAULT_PROFILE_SHARD);
      shard.setAutoDocs(autoDocIds);
      for (const docId of autoDocIds) {
        const existing = shard.snapshotOf(docId);
        if (existing) this.#liveDocSnapshots.set(docId, existing);
      }
    } else {
      this.#shards.get(DEFAULT_PROFILE_SHARD)?.setAutoDocs([]);
    }
    this.#publishSnapshot();
  }

  get grantState(): ProfileGrantState {
    return this.#grantState;
  }

  snapshot(): SubjectProfiles {
    return this.profiles$.value;
  }

  subscribe(listener: (profiles: SubjectProfiles) => void): () => void {
    const sub = this.profiles$.subscribe(listener);
    return () => sub.unsubscribe();
  }

  /**
   * Declare the principals and `(principal, actorId)` pairs visible on this Page.
   * Hydrates missing targets immediately from `LocalStore` and requests Page
   * capability grants for any uncovered targets.
   */
  setTargets(targets: ProfileTargets): void {
    if (this.#closed || this.#grantState.status === "revoked") return;

    const nextPrincipals = new Set<string>();
    for (const principal of targets.principals) {
      if (typeof principal === "string" && principal.length > 0) {
        nextPrincipals.add(principal);
      }
    }

    const nextActors = new Map<string, { principal: string; actorId: AgentId }>();
    for (const actor of targets.actors) {
      if (typeof actor.principal !== "string" || actor.principal.length === 0) continue;
      const actorId = normalizeReadAgentId(actor.actorId);
      if (!actorId) continue;
      nextActors.set(actorPairKey(actor.principal, actorId), {
        principal: actor.principal,
        actorId,
      });
    }

    const nextRegisteredAgents = new Map<string, { principal: string; agent: string }>();
    for (const entry of targets.agents ?? []) {
      if (typeof entry.principal !== "string" || entry.principal.length === 0) continue;
      const slug = agentProfileSlug(entry.agent);
      const key = slug ? agentPictureKey(entry.principal, slug) : null;
      if (slug && key) nextRegisteredAgents.set(key, { principal: entry.principal, agent: slug });
    }

    const unchanged =
      nextPrincipals.size === this.#requestedPrincipals.size &&
      nextActors.size === this.#requestedActors.size &&
      nextRegisteredAgents.size === this.#requestedRegisteredAgents.size &&
      [...nextPrincipals].every((p) => this.#requestedPrincipals.has(p)) &&
      [...nextActors.keys()].every((k) => this.#requestedActors.has(k)) &&
      [...nextRegisteredAgents.keys()].every((k) => this.#requestedRegisteredAgents.has(k));
    if (unchanged) return;

    // Drop negative admissions for removed targets and allow re-added targets to
    // re-admit immediately when fresh evidence appears on the Page.
    for (const principal of Array.from(this.#notAdmittedPrincipals.keys())) {
      if (!nextPrincipals.has(principal)) this.#notAdmittedPrincipals.delete(principal);
    }
    for (const key of Array.from(this.#notAdmittedActorKeys.keys())) {
      if (!nextActors.has(key)) this.#notAdmittedActorKeys.delete(key);
    }
    for (const key of Array.from(this.#notAdmittedRegisteredAgentKeys.keys())) {
      if (!nextRegisteredAgents.has(key)) this.#notAdmittedRegisteredAgentKeys.delete(key);
    }

    this.#requestedPrincipals = nextPrincipals;
    this.#requestedActors = nextActors;
    this.#requestedRegisteredAgents = nextRegisteredAgents;
    const prepGen = ++this.#targetPrepGeneration;

    // Immediately rebuild with any already-known live or hydrated snapshots.
    this.#publishSnapshot();

    if (nextPrincipals.size === 0 && nextActors.size === 0 && nextRegisteredAgents.size === 0)
      return;

    void this.#prepareAndAdmit(prepGen);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stopResources();
    this.#publishSnapshot();
    this.profiles$.complete();
  }

  dispose(): void {
    this.close();
  }

  #stopResources(): void {
    this.#targetPrepGeneration++;
    this.#autoPrepGeneration++;
    this.#retryAfterOnline = false;
    this.#abortController.abort();
    this.#renewSub?.unsubscribe();
    this.#renewSub = null;
    this.#retrySub?.unsubscribe();
    this.#retrySub = null;
    this.#notAdmittedRetrySub?.unsubscribe();
    this.#notAdmittedRetrySub = null;
    this.#subscriptions.unsubscribe();

    for (const shard of this.#shards.values()) {
      shard.close();
    }
    this.#shards.clear();
    this.#clearPageState();
  }

  #getOrCreateShard(shardName: string): ShardConnection {
    let shard = this.#shards.get(shardName);
    if (!shard) {
      shard = new ShardConnection({
        shard: shardName,
        readerPrincipal: this.readerPrincipal,
        fetch: this.#fetch,
        createSocket: this.#createSocket,
        store: this.#store,
        now: this.#now,
        retryBackoffMs: this.#retryBackoffMs,
        onFatalAuth: () => this.#revoke(),
      });
      this.#subscriptions.add(
        shard.docUpdates$.subscribe(({ docId, snapshot }) => {
          if (this.#closed || this.#grantState.status === "revoked") return;
          this.#liveDocSnapshots.set(docId, snapshot);
          this.#publishSnapshot();
        }),
      );
      this.#shards.set(shardName, shard);
    }
    return shard;
  }

  async #prepareAndAdmit(prepGen: number): Promise<void> {
    // 1. Compute deterministic doc IDs for any new targets.
    const principalsToHash = [...this.#requestedPrincipals].filter((p) => !this.#userDocIds.has(p));
    const agentIdsToHash = [
      ...new Set([...this.#requestedActors.values()].map((a) => a.actorId)),
    ].filter((id) => !this.#agentDocIds.has(id));

    if (principalsToHash.length > 0 || agentIdsToHash.length > 0) {
      const [hashedUsers, hashedAgents] = await Promise.all([
        Promise.all(principalsToHash.map(async (p) => [p, await userProfileTreeId(p)] as const)),
        Promise.all(agentIdsToHash.map(async (id) => [id, await agentProfileTreeId(id)] as const)),
      ]);
      if (this.#closed || this.#grantState.status === "revoked") return;
      for (const [p, docId] of hashedUsers) this.#userDocIds.set(p, docId);
      for (const [id, docId] of hashedAgents) this.#agentDocIds.set(id, docId);
    }

    // 2. Hydrate missing targets from LocalStore in one readonly transaction.
    if (this.#store) {
      const docsToHydrate: string[] = [];
      for (const principal of this.#requestedPrincipals) {
        if (this.#notAdmittedPrincipals.has(principal)) continue;
        const docId = this.#userDocIds.get(principal);
        if (docId && !this.#liveDocSnapshots.has(docId) && !this.#hydratedDocIds.has(docId)) {
          this.#hydratedDocIds.add(docId);
          docsToHydrate.push(docId);
        }
      }
      for (const [key, { actorId }] of this.#requestedActors) {
        if (this.#notAdmittedActorKeys.has(key)) continue;
        const docId = this.#agentDocIds.get(actorId);
        if (docId && !this.#liveDocSnapshots.has(docId) && !this.#hydratedDocIds.has(docId)) {
          this.#hydratedDocIds.add(docId);
          docsToHydrate.push(docId);
        }
      }
      if (docsToHydrate.length > 0) {
        const snapshots = await readCachedProfileSnapshots(
          this.#store,
          this.readerPrincipal,
          docsToHydrate,
        );
        if (this.#closed || this.#grantState.status === "revoked") return;
        let changed = false;
        for (const [docId, snap] of snapshots) {
          if (!this.#liveDocSnapshots.has(docId)) {
            this.#hydratedSnapshots.set(docId, snap);
            changed = true;
          }
        }
        if (changed) this.#publishSnapshot();
      }
    }

    if (this.#closed || this.#grantState.status === "revoked") return;
    if (prepGen !== this.#targetPrepGeneration) {
      // A newer setTargets call is already driving admission.
      return;
    }

    // 3. Drive profileGrantStep if any requested targets are not yet covered by
    //    an unexpired grant (and not already rejected as notAdmitted).
    if (this.#hasUncoveredTargets()) {
      this.#requestAdmission({ renewAll: false });
    }
  }

  #isNegativeAdmissionSuppressed(
    entry: { retryAt: number; attempts: number } | undefined,
    now: number,
  ): boolean {
    if (!entry) return false;
    // Exhausted automatic retries wait for `online`, renewal, or target re-addition.
    if (entry.attempts > this.#notAdmittedRetryDelaysMs.length) return true;
    return entry.retryAt > now;
  }

  #collectTargetsToMint(renewAll: boolean): {
    principals: string[];
    actors: Array<{ principal: string; actorId: AgentId }>;
    agents: Array<{ principal: string; agent: string }>;
  } {
    const now = this.#now();
    const principals: string[] = [];
    for (const principal of this.#requestedPrincipals) {
      if (!renewAll) {
        if (this.#isNegativeAdmissionSuppressed(this.#notAdmittedPrincipals.get(principal), now)) {
          continue;
        }
        const exp = this.#principalGrantExp.get(principal);
        if (exp !== undefined && exp > now) continue;
      }
      principals.push(principal);
    }
    principals.sort();

    const actors: Array<{ principal: string; actorId: AgentId }> = [];
    for (const [key, actor] of this.#requestedActors) {
      if (!renewAll) {
        if (this.#isNegativeAdmissionSuppressed(this.#notAdmittedActorKeys.get(key), now)) {
          continue;
        }
        const exp = this.#actorGrantExp.get(key);
        if (exp !== undefined && exp > now) continue;
      }
      actors.push(actor);
    }
    actors.sort(compareActorRefs);

    const agents: Array<{ principal: string; agent: string }> = [];
    for (const [key, entry] of this.#requestedRegisteredAgents) {
      if (!renewAll) {
        if (
          this.#isNegativeAdmissionSuppressed(this.#notAdmittedRegisteredAgentKeys.get(key), now)
        ) {
          continue;
        }
        const exp = this.#admittedRegisteredAgentExp.get(key);
        if (exp !== undefined && exp > now) continue;
      }
      agents.push(entry);
    }
    agents.sort(
      (a, b) =>
        (a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0) ||
        (a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0),
    );
    return { principals, actors, agents };
  }

  #hasUncoveredTargets(): boolean {
    const { principals, actors, agents } = this.#collectTargetsToMint(false);
    return principals.length > 0 || actors.length > 0 || agents.length > 0;
  }

  #requestAdmission({ renewAll }: { renewAll: boolean }): void {
    if (this.#closed || this.#grantState.status === "revoked") return;
    const previous = this.#grantState;
    if (renewAll) {
      const event =
        previous.status === "idle"
          ? ({ type: "targets_changed" } as const)
          : ({ type: "renew_due" } as const);
      this.#grantState = profileGrantStep(previous, event);
      if (
        (this.#grantState.status !== "renewing" && this.#grantState.status !== "admitting") ||
        previous.status === "renewing" ||
        previous.status === "admitting"
      ) {
        return;
      }
    } else {
      this.#grantState = profileGrantStep(previous, { type: "targets_changed" });
      if (previous.status === "admitting" || previous.status === "renewing") {
        // Already in flight; dirty flag will re-run once current pass finishes.
        return;
      }
      if (this.#grantState.status !== "admitting") return;
    }
    this.#retrySub?.unsubscribe();
    this.#retrySub = null;
    void this.#runAdmission(renewAll);
  }

  #isRevoked(): boolean {
    return this.#grantState.status === "revoked";
  }

  async #runAdmission(renewAll: boolean): Promise<void> {
    this.#retryAfterOnline = false;
    const { principals, actors, agents } = this.#collectTargetsToMint(renewAll);
    const total = Math.max(principals.length, actors.length, agents.length);
    if (total === 0) {
      const nextExp = this.#earliestActiveGrantExp();
      this.#finishAdmission(nextExp);
      return;
    }

    const renewalPrefix = renewAll ? `${this.pageId}:renew:${++this.#grantSeq}:` : null;
    let hadTransientError = false;
    let batchIndex = 0;

    for (let offset = 0; offset < total; offset += PROFILE_GRANT_BATCH) {
      if (this.#closed || this.#isRevoked()) return;
      const batchPrincipals = principals.slice(offset, offset + PROFILE_GRANT_BATCH);
      const batchActors = actors.slice(offset, offset + PROFILE_GRANT_BATCH);
      const batchAgents = agents.slice(offset, offset + PROFILE_GRANT_BATCH);

      let rawAnswer: unknown;
      try {
        rawAnswer = await request(
          `/api/pages/${encodeURIComponent(this.pageId)}/profile-grants`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            body: JSON.stringify({
              expectedPrincipal: this.readerPrincipal,
              principals: batchPrincipals,
              actors: batchActors,
              ...(batchAgents.length > 0 && { agents: batchAgents }),
            }),
            signal: this.#abortController.signal,
          },
          { fetch: this.#fetch },
        );
      } catch (error) {
        if (this.#closed || this.#abortController.signal.aborted) return;
        const status = errorHttpStatus(error);
        const code = errorCode(error);
        if (
          (status !== undefined && REVOKING_HTTP_STATUSES.has(status)) ||
          code === "reader_changed"
        ) {
          this.#revoke();
          return;
        }
        if (isUnansweredFailure(error) || status === undefined || status >= 500) {
          hadTransientError = true;
          break;
        }
        // Any other 4xx refusal revokes this Page's grants cleanly.
        this.#revoke();
        return;
      }

      if (this.#closed || this.#isRevoked()) return;

      const parsed = parseGrantResponse(rawAnswer);
      if (!parsed || parsed.readerPrincipal !== this.readerPrincipal) {
        this.#revoke();
        return;
      }

      this.#applyGrantBatch(
        parsed,
        batchPrincipals,
        batchActors,
        batchAgents,
        renewalPrefix
          ? `${renewalPrefix}${batchIndex++}`
          : `${this.pageId}:grant:${++this.#grantSeq}`,
      );
    }

    if (this.#closed || this.#isRevoked()) return;

    if (hadTransientError) {
      const retryOnline = this.#retryAfterOnline;
      this.#retryAfterOnline = false;
      this.#grantState = profileGrantStep(this.#grantState, { type: "failed" });
      if (retryOnline && this.#grantState.status === "retrying") {
        this.#grantState = profileGrantStep(this.#grantState, { type: "online" });
        if (this.#grantState.status === "admitting" || this.#grantState.status === "renewing") {
          void this.#runAdmission(this.#grantState.status === "renewing");
          return;
        }
      }
      if (this.#grantState.status === "retrying") {
        this.#armAdmissionRetry(this.#grantState.attempt);
      }
      const activeExp = this.#earliestActiveGrantExp();
      if (activeExp !== null) {
        this.#armRenewal(activeExp);
      }
      return;
    }

    if (renewalPrefix) {
      // Prune superseded grant keys from previous generation now that renewal succeeded.
      this.#pruneSupersededGrants(renewalPrefix);
    }

    this.#finishAdmission(this.#earliestActiveGrantExp());
    this.#armNotAdmittedRetry();
  }

  #nextNegativeAdmissionEntry(
    previous: { retryAt: number; attempts: number } | undefined,
  ): { retryAt: number; attempts: number } {
    const attempts = (previous?.attempts ?? 0) + 1;
    const delayMs = this.#notAdmittedRetryDelaysMs[attempts - 1];
    return {
      attempts,
      retryAt: delayMs !== undefined ? this.#now() + delayMs : Number.POSITIVE_INFINITY,
    };
  }

  #markUserNotAdmitted(principal: string): void {
    this.#notAdmittedPrincipals.set(
      principal,
      this.#nextNegativeAdmissionEntry(this.#notAdmittedPrincipals.get(principal)),
    );
    this.#admittedPrincipals.delete(principal);
    this.#principalGrantExp.delete(principal);
  }

  #markActorNotAdmitted(key: string): void {
    this.#notAdmittedActorKeys.set(
      key,
      this.#nextNegativeAdmissionEntry(this.#notAdmittedActorKeys.get(key)),
    );
    this.#admittedActors.delete(key);
    this.#actorGrantExp.delete(key);
  }

  #markRegisteredAgentNotAdmitted(key: string): void {
    this.#notAdmittedRegisteredAgentKeys.set(
      key,
      this.#nextNegativeAdmissionEntry(this.#notAdmittedRegisteredAgentKeys.get(key)),
    );
    this.#admittedRegisteredAgentExp.delete(key);
    this.#registeredAgentAvatars.delete(key);
  }

  #applyGrantBatch(
    parsed: ParsedGrantResponse,
    batchPrincipals: readonly string[],
    batchActors: readonly { principal: string; actorId: AgentId }[],
    batchAgents: readonly { principal: string; agent: string }[],
    grantKey: string,
  ): void {
    const grantedDocs = new Set<string>();
    const exp = parsed.exp;
    const hasGrant = Boolean(parsed.grant && exp !== null);
    const markedUsers = new Set<string>();
    const markedActors = new Set<string>();
    const markedRegisteredAgents = new Set<string>();

    for (const principal of parsed.notAdmitted.principals) {
      if (markedUsers.has(principal)) continue;
      markedUsers.add(principal);
      this.#markUserNotAdmitted(principal);
    }
    for (const actor of parsed.notAdmitted.actors) {
      const normalized = normalizeReadAgentId(actor.actorId);
      if (!normalized) continue;
      const key = actorPairKey(actor.principal, normalized);
      if (markedActors.has(key)) continue;
      markedActors.add(key);
      this.#markActorNotAdmitted(key);
    }
    for (const entry of parsed.notAdmitted.agents) {
      const key = agentPictureKey(entry.principal, entry.agent);
      if (!key || markedRegisteredAgents.has(key)) continue;
      markedRegisteredAgents.add(key);
      this.#markRegisteredAgentNotAdmitted(key);
    }

    for (const principal of batchPrincipals) {
      const docId = parsed.docs.users[principal];
      if (docId) {
        this.#notAdmittedPrincipals.delete(principal);
        this.#userDocIds.set(principal, docId);
        this.#admittedPrincipals.set(principal, docId);
        if (hasGrant) this.#principalGrantExp.set(principal, exp!);
        grantedDocs.add(docId);
      } else if (!markedUsers.has(principal)) {
        markedUsers.add(principal);
        this.#markUserNotAdmitted(principal);
      }
    }

    const admittedPairSet = new Set<string>();
    for (const { principal, actorId } of parsed.admittedActors) {
      const key = actorPairKey(principal, actorId);
      const docId = parsed.docs.agents[`${principal}\0${actorId}`];
      if (docId) {
        admittedPairSet.add(key);
        this.#notAdmittedActorKeys.delete(key);
        this.#agentDocIds.set(actorId, docId);
        this.#admittedActors.set(key, { principal, actorId, docId });
        if (hasGrant) this.#actorGrantExp.set(key, exp!);
        grantedDocs.add(docId);
      }
    }

    for (const { principal, actorId } of batchActors) {
      const key = actorPairKey(principal, actorId);
      if (!admittedPairSet.has(key) && !markedActors.has(key)) {
        markedActors.add(key);
        this.#markActorNotAdmitted(key);
      }
    }

    const admittedRegisteredKeys = new Set<string>();
    const registeredExp = exp ?? this.#now() + 15 * 60_000;
    for (const { principal, agent } of parsed.admittedAgents) {
      const key = agentPictureKey(principal, agent);
      if (!key) continue;
      admittedRegisteredKeys.add(key);
      this.#notAdmittedRegisteredAgentKeys.delete(key);
      this.#admittedRegisteredAgentExp.set(key, registeredExp);
      const avatar = parsed.agentAvatars[key];
      if (avatar) this.#registeredAgentAvatars.set(key, avatar);
      else this.#registeredAgentAvatars.delete(key);
    }
    for (const { principal, agent } of batchAgents) {
      const key = agentPictureKey(principal, agent);
      if (key && !admittedRegisteredKeys.has(key) && !markedRegisteredAgents.has(key)) {
        markedRegisteredAgents.add(key);
        this.#markRegisteredAgentNotAdmitted(key);
      }
    }

    if (hasGrant && grantedDocs.size > 0) {
      this.#activeGrantExps.set(grantKey, exp!);
      const shard = this.#getOrCreateShard(parsed.shard);
      shard.attachGrant({
        key: grantKey,
        token: parsed.grant!,
        exp: exp!,
        docs: [...grantedDocs],
      });
      // Pick up any already-live snapshots from this shard immediately.
      for (const docId of grantedDocs) {
        const existing = shard.snapshotOf(docId);
        if (existing) this.#liveDocSnapshots.set(docId, existing);
      }
    }

    this.#publishSnapshot();
  }

  #armAdmissionRetry(attempt: number): void {
    this.#retrySub?.unsubscribe();
    const delayMs = this.#retryBackoffMs(attempt);
    this.#retrySub = timer(delayMs).subscribe(() => {
      this.#retrySub = null;
      if (this.#closed || this.#grantState.status !== "retrying") return;
      this.#grantState = profileGrantStep(this.#grantState, { type: "retry" });
      if (this.#grantState.status === "admitting" || this.#grantState.status === "renewing") {
        void this.#runAdmission(this.#grantState.status === "renewing");
      }
    });
  }

  #armNotAdmittedRetry(): void {
    this.#notAdmittedRetrySub?.unsubscribe();
    this.#notAdmittedRetrySub = null;
    if (this.#closed || this.#grantState.status === "revoked") return;

    const now = this.#now();
    let soonestRetryAt = Number.POSITIVE_INFINITY;
    for (const [principal, entry] of this.#notAdmittedPrincipals) {
      if (!this.#requestedPrincipals.has(principal)) continue;
      if (entry.attempts <= this.#notAdmittedRetryDelaysMs.length && entry.retryAt < soonestRetryAt) {
        soonestRetryAt = entry.retryAt;
      }
    }
    for (const [key, entry] of this.#notAdmittedActorKeys) {
      if (!this.#requestedActors.has(key)) continue;
      if (entry.attempts <= this.#notAdmittedRetryDelaysMs.length && entry.retryAt < soonestRetryAt) {
        soonestRetryAt = entry.retryAt;
      }
    }
    for (const [key, entry] of this.#notAdmittedRegisteredAgentKeys) {
      if (!this.#requestedRegisteredAgents.has(key)) continue;
      if (entry.attempts <= this.#notAdmittedRetryDelaysMs.length && entry.retryAt < soonestRetryAt) {
        soonestRetryAt = entry.retryAt;
      }
    }
    if (!Number.isFinite(soonestRetryAt)) return;

    const delayMs = Math.max(0, soonestRetryAt - now);
    this.#notAdmittedRetrySub = timer(delayMs).subscribe(() => {
      this.#notAdmittedRetrySub = null;
      if (this.#closed || this.#grantState.status === "revoked") return;
      if (this.#hasUncoveredTargets()) {
        this.#requestAdmission({ renewAll: false });
      }
    });
  }

  #pruneSupersededGrants(keepPrefix: string): void {
    const expiredOrOldKeys: string[] = [];
    for (const key of this.#activeGrantExps.keys()) {
      if (!key.startsWith(keepPrefix)) {
        expiredOrOldKeys.push(key);
      }
    }
    for (const key of expiredOrOldKeys) {
      this.#activeGrantExps.delete(key);
      for (const shard of this.#shards.values()) {
        shard.revokeGrantKey(key);
      }
    }
  }

  #earliestActiveGrantExp(): number | null {
    const now = this.#now();
    let minExp: number | null = null;
    for (const [key, exp] of Array.from(this.#activeGrantExps.entries())) {
      if (exp <= now) {
        this.#activeGrantExps.delete(key);
        continue;
      }
      if (minExp === null || exp < minExp) minExp = exp;
    }
    return minExp;
  }

  #finishAdmission(exp: number | null): void {
    this.#retrySub?.unsubscribe();
    this.#retrySub = null;
    this.#grantState = profileGrantStep(this.#grantState, { type: "admitted", exp });
    if (this.#grantState.status === "admitting") {
      // Targets changed while admitting: immediately run the follow-up pass.
      if (this.#hasUncoveredTargets()) {
        void this.#runAdmission(false);
      } else {
        this.#finishAdmission(this.#earliestActiveGrantExp());
      }
      return;
    }
    if (this.#grantState.status === "granted") {
      this.#armRenewal(this.#grantState.exp);
      return;
    }
    this.#renewSub?.unsubscribe();
    this.#renewSub = null;
  }

  #armRenewal(exp: number): void {
    this.#renewSub?.unsubscribe();
    const delayMs = profileGrantRenewDelayMs(exp, this.#now());
    this.#renewSub = timer(delayMs).subscribe(() => {
      this.#renewSub = null;
      if (this.#closed) return;
      if (this.#grantState.status === "retrying") {
        this.#grantState = profileGrantStep(this.#grantState, { type: "renew_due" });
        return;
      }
      if (
        this.#grantState.status === "granted" ||
        (this.#grantState.status === "idle" && this.#activeGrantExps.size > 0)
      ) {
        this.#requestAdmission({ renewAll: true });
      }
    });
  }

  #revoke(): void {
    if (this.#grantState.status === "revoked") return;
    this.#grantState = profileGrantStep(this.#grantState, { type: "revoked" });
    this.#stopResources();
    this.#publishSnapshot();
  }

  #clearPageState(): void {
    this.#admittedPrincipals.clear();
    this.#admittedActors.clear();
    this.#admittedRegisteredAgentExp.clear();
    this.#registeredAgentAvatars.clear();
    this.#notAdmittedPrincipals.clear();
    this.#notAdmittedActorKeys.clear();
    this.#notAdmittedRegisteredAgentKeys.clear();
    this.#principalGrantExp.clear();
    this.#actorGrantExp.clear();
    this.#activeGrantExps.clear();
    this.#liveDocSnapshots.clear();
    this.#hydratedSnapshots.clear();
    this.#hydratedDocIds.clear();
  }

  #onOnline(): void {
    if (this.#closed || this.#grantState.status === "revoked") return;
    // Clear cached negative admissions on reconnect so offline-authored
    // comments/sources can be admitted as soon as they sync to the Page host.
    this.#notAdmittedPrincipals.clear();
    this.#notAdmittedActorKeys.clear();
    this.#notAdmittedRegisteredAgentKeys.clear();
    this.#notAdmittedRetrySub?.unsubscribe();
    this.#notAdmittedRetrySub = null;

    for (const shard of this.#shards.values()) {
      shard.onOnline();
    }
    if (this.#grantState.status === "admitting" || this.#grantState.status === "renewing") {
      this.#retryAfterOnline = true;
      return;
    }
    if (this.#grantState.status === "retrying") {
      this.#retrySub?.unsubscribe();
      this.#retrySub = null;
      this.#grantState = profileGrantStep(this.#grantState, { type: "online" });
      if (this.#grantState.status === "admitting" || this.#grantState.status === "renewing") {
        void this.#runAdmission(this.#grantState.status === "renewing");
      }
      return;
    }
    if (
      (this.#grantState.status === "idle" || this.#grantState.status === "granted") &&
      this.#hasUncoveredTargets()
    ) {
      this.#requestAdmission({ renewAll: false });
    }
  }

  #publishSnapshot(): void {
    if (this.#closed || this.#grantState.status === "revoked") {
      if (!sameSubjectProfiles(this.profiles$.value, EMPTY_SUBJECT_PROFILES)) {
        this.profiles$.next(EMPTY_SUBJECT_PROFILES);
      }
      return;
    }

    const users: Record<string, SubjectProfile> = Object.create(null);
    const agentPairs: Record<string, SubjectProfile> = Object.create(null);
    const agentAvatars: Record<string, string> = Object.create(null);
    const organizations: Record<string, SubjectProfile> = Object.create(null);
    let hasAny = false;
    let hasAgentAvatars = false;
    let hasOrganizations = false;

    if (this.#includeSelf && this.#selfDocId) {
      const snap =
        this.#liveDocSnapshots.get(this.#selfDocId) ??
        this.#hydratedSnapshots.get(this.#selfDocId);
      if (snap) {
        users[this.readerPrincipal] = toSubjectProfile(snap);
        hasAny = true;
      }
    }

    for (const principal of this.#requestedPrincipals) {
      if (this.#notAdmittedPrincipals.has(principal)) continue;
      if (principal === this.readerPrincipal && users[principal]) continue;
      const docId = this.#admittedPrincipals.get(principal) ?? this.#userDocIds.get(principal);
      if (!docId) continue;
      const snap = this.#admittedPrincipals.has(principal)
        ? (this.#liveDocSnapshots.get(docId) ?? this.#hydratedSnapshots.get(docId))
        : this.#hydratedSnapshots.get(docId);
      if (snap) {
        users[principal] = toSubjectProfile(snap);
        hasAny = true;
      }
    }

    for (const [key, { principal, actorId }] of this.#requestedActors) {
      if (this.#notAdmittedActorKeys.has(key)) continue;
      const admitted = this.#admittedActors.get(key);
      const docId = admitted?.docId ?? this.#agentDocIds.get(actorId);
      if (!docId) continue;
      const snap = admitted
        ? (this.#liveDocSnapshots.get(docId) ?? this.#hydratedSnapshots.get(docId))
        : this.#hydratedSnapshots.get(docId);
      // Always verify ownerPrincipal isolation on both hydrated and live snapshots.
      if (snap && snap.ownerPrincipal === principal) {
        agentPairs[key] = toSubjectProfile(snap);
        hasAny = true;
      }
    }

    for (const key of this.#requestedRegisteredAgents.keys()) {
      if (this.#notAdmittedRegisteredAgentKeys.has(key)) continue;
      const avatar = this.#registeredAgentAvatars.get(key);
      if (avatar) {
        agentAvatars[key] = avatar;
        hasAgentAvatars = true;
        hasAny = true;
      }
    }

    for (const [orgId, docId] of this.#orgDocIds) {
      const snap = this.#liveDocSnapshots.get(docId) ?? this.#hydratedSnapshots.get(docId);
      if (snap) {
        organizations[orgId] = toSubjectProfile(snap);
        hasOrganizations = true;
        hasAny = true;
      }
    }

    const next: SubjectProfiles = hasAny
      ? {
          users,
          agents: Object.create(null) as Record<string, SubjectProfile>,
          agentPairs,
          ...(hasAgentAvatars && { agentAvatars }),
          ...(hasOrganizations && { organizations }),
        }
      : EMPTY_SUBJECT_PROFILES;

    if (!sameSubjectProfiles(this.profiles$.value, next)) {
      this.profiles$.next(next);
    }
  }
}

export { type ProfileSyncClient as PageProfileSync };
