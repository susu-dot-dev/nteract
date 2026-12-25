/**
 * Reusable in-memory `Profiles` Durable Object test fixture backed by real
 * `node:sqlite` (`SqliteObjectStorage`) + Map KV storage, alarm tracking, and
 * hibernatable WebSocket pairs.
 */
import { SqliteObjectStorage } from "../test/sqlite-object.mjs";
import { DEFAULT_PROFILE_SHARD } from "./profile-grants.ts";
import { Profiles } from "./profiles-host.ts";

/** Internal map from a fixture object or its `PROFILES` namespace to its test-only write handle. */
const fixtureHandles = new WeakMap();

function resolveFixtureHandle(target) {
  const handle =
    (target && fixtureHandles.get(target)) ??
    (target?.PROFILES && fixtureHandles.get(target.PROFILES));
  if (!handle) {
    throw new Error("Expected a Profiles test fixture, namespace, or env with a PROFILES fixture");
  }
  return handle;
}

/**
 * In-memory Durable Object storage combining Map KV, alarms, and real SQLite
 * (`storage.sql` + `transactionSync`).
 */
export class ProfilesObjectStorage {
  values = new Map();
  alarmAt = null;
  alarmSets = 0;
  alarmDeletes = 0;

  constructor(path = ":memory:") {
    this.sqliteStorage = new SqliteObjectStorage(path);
    this.sql = this.sqliteStorage.sql;
  }

  transactionSync(fn) {
    return this.sqliteStorage.transactionSync(fn);
  }

  rows(query, ...values) {
    return this.sqliteStorage.rows(query, ...values);
  }

  async get(key) {
    if (Array.isArray(key)) {
      const out = new Map();
      for (const name of key) {
        if (this.values.has(name)) out.set(name, structuredClone(this.values.get(name)));
      }
      return out;
    }
    return structuredClone(this.values.get(key));
  }

  async put(key, value) {
    if (typeof key === "object" && key !== null) {
      for (const [name, entry] of Object.entries(key)) {
        this.values.set(name, structuredClone(entry));
      }
      return;
    }
    this.values.set(key, structuredClone(value));
  }

  async delete(key) {
    const names = Array.isArray(key) ? key : [key];
    let deleted = 0;
    for (const name of names) {
      if (this.values.delete(name)) deleted++;
    }
    return Array.isArray(key) ? deleted : deleted > 0;
  }

  async list({ prefix = "", limit = Infinity, startAfter } = {}) {
    const keys = [...this.values.keys()]
      .filter((key) => key.startsWith(prefix) && (!startAfter || key > startAfter))
      .sort()
      .slice(0, limit);
    return new Map(keys.map((key) => [key, structuredClone(this.values.get(key))]));
  }

  async sync() {}

  async setAlarm(at) {
    this.alarmAt = at instanceof Date ? at.getTime() : at;
    this.alarmSets++;
  }

  async deleteAlarm() {
    this.alarmAt = null;
    this.alarmDeletes++;
  }

  async getAlarm() {
    return this.alarmAt;
  }

  async transaction(work) {
    const snapshot = new Map(this.values);
    const alarmAt = this.alarmAt;
    try {
      return await work(this);
    } catch (error) {
      this.values = snapshot;
      this.alarmAt = alarmAt;
      throw error;
    }
  }

  close() {
    this.sqliteStorage.close();
  }
}

/**
 * Connected in-memory WebSocket pair supporting both Cloudflare hibernation
 * (`acceptWebSocket` + `serializeAttachment`/`deserializeAttachment`) and
 * resident `socket.accept()` event delivery.
 */
export class FixtureWebSocket extends EventTarget {
  binaryType = "arraybuffer";
  readyState = 1;
  closed = null;
  attachment = null;
  sent = [];
  other = null;
  hibernationHost = null;
  enforceBrowserCloseCodes = false;

  constructor({ enforceBrowserCloseCodes = false } = {}) {
    super();
    this.enforceBrowserCloseCodes = enforceBrowserCloseCodes;
  }

  accept() {}

  serializeAttachment(value) {
    this.attachment = structuredClone(value);
  }

  deserializeAttachment() {
    return structuredClone(this.attachment);
  }

  send(data) {
    if (this.readyState !== 1) return;
    const payload =
      data instanceof Uint8Array
        ? data.slice()
        : data instanceof ArrayBuffer
          ? new Uint8Array(data.slice(0))
          : data;
    this.other.sent.push(payload);
    if (this.other.hibernationHost) {
      const host = this.other.hibernationHost();
      const buffer =
        payload instanceof Uint8Array
          ? payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength)
          : payload;
      this.other.onHibernatedWork?.(host.webSocketMessage(this.other, buffer));
    } else {
      const event = new Event("message");
      event.data =
        payload instanceof Uint8Array
          ? payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength)
          : payload;
      this.other.dispatchEvent(event);
    }
  }

  close(code = 1000, reason = "") {
    if (
      this.enforceBrowserCloseCodes &&
      code !== 1000 &&
      !(typeof code === "number" && code >= 3000 && code <= 4999)
    ) {
      throw new DOMException(
        `Invalid WebSocket close code ${code}: browser sockets only accept 1000 or 3000-4999`,
        "InvalidAccessError",
      );
    }
    if (this.closed) return;
    this.closed = { code, reason };
    this.readyState = 3;
    this.onClosed?.(this);

    const peer = this.other;
    if (peer && !peer.closed) {
      peer.closed = { code, reason };
      peer.readyState = 3;
      peer.onClosed?.(peer);
      if (peer.hibernationHost) {
        const host = peer.hibernationHost();
        peer.onHibernatedWork?.(host.webSocketClose(peer, code, reason));
      } else {
        const event = new Event("close");
        event.code = code;
        event.reason = reason;
        peer.dispatchEvent(event);
      }
    }
  }
}

/**
 * Install Cloudflare-compatible `WebSocketPair` and 101 `Response` shims for
 * the duration of test `t` (or until the returned cleanup function runs).
 */
export function installProfilesWebSocketPair(t) {
  const PreviousPair = globalThis.WebSocketPair;
  const PreviousResponse = globalThis.Response;
  globalThis.WebSocketPair = class WebSocketPair {
    constructor() {
      const client = new FixtureWebSocket({ enforceBrowserCloseCodes: true });
      const server = new FixtureWebSocket();
      client.other = server;
      server.other = client;
      return { 0: client, 1: server };
    }
  };
  globalThis.Response = class extends PreviousResponse {
    constructor(body, init) {
      if (init?.status === 101) {
        super(null, { status: 200, headers: init.headers });
        Object.defineProperty(this, "status", { value: 101 });
        this.webSocket = init.webSocket;
        return;
      }
      super(body, init);
    }
  };
  const restore = () => {
    globalThis.WebSocketPair = PreviousPair;
    globalThis.Response = PreviousResponse;
  };
  if (t?.after) t.after(restore);
  return restore;
}

/**
 * Create a self-contained in-memory `Profiles` Durable Object fixture.
 *
 * Exposes `{ profiles, namespace, env, storage, acceptedSockets, restart, flush, close }`.
 * Calling `restart()` simulates Durable Object hibernation + cold wake: it
 * constructs a fresh `Profiles` instance over the same persisted SQLite + KV
 * storage and surviving `acceptedSockets`.
 */
export function createProfilesFixture(
  t,
  {
    shard = DEFAULT_PROFILE_SHARD,
    env: baseEnv = {},
    fetcher,
    now,
    hibernation = true,
    installWebSocket = true,
  } = {},
) {
  const restoreWs = installWebSocket ? installProfilesWebSocketPair(t) : null;
  const storage = new ProfilesObjectStorage();
  const acceptedSockets = new Set();
  const pendingWork = new Set();

  const track = (promise) => {
    if (!promise || typeof promise.then !== "function") return;
    pendingWork.add(promise);
    const done = () => pendingWork.delete(promise);
    promise.then(done, done);
  };

  let currentProfiles = null;

  const makeCtx = () => {
    const ctx = {
      id: { name: shard },
      storage,
      blockConcurrencyWhile: (fn) => fn(),
      waitUntil: (promise) => track(promise),
    };
    if (hibernation) {
      ctx.acceptWebSocket = (ws) => {
        acceptedSockets.add(ws);
        ws.hibernationHost = () => currentProfiles;
        ws.onHibernatedWork = (promise) => track(promise);
        ws.onClosed = (closedWs) => {
          acceptedSockets.delete(closedWs);
        };
      };
      ctx.getWebSockets = () => [...acceptedSockets];
    }
    return ctx;
  };

  const stub = {
    fetch: (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      return currentProfiles.fetch(request);
    },
  };

  const namespace = {
    idFromName: (name) => ({ name }),
    get: () => stub,
    getByName: () => stub,
  };

  const env = {
    ...baseEnv,
    PROFILES: namespace,
  };

  const makeInstance = () =>
    new Profiles(makeCtx(), env, {
      ...(fetcher ? { fetcher } : {}),
      ...(now ? { now } : {}),
    });

  currentProfiles = makeInstance();

  const flush = async () => {
    while (pendingWork.size > 0) {
      await Promise.allSettled(pendingWork);
    }
  };

  const restart = async () => {
    await flush();
    currentProfiles = makeInstance();
    await currentProfiles.ready;
    return currentProfiles;
  };

  /**
   * Test-only insert/update helper: delegates to `Profiles.upsertProfile` so
   * test seeding exercises the exact same Automerge + SQLite commit path and
   * per-subject serialization as production writes without exposing an HTTP route.
   */
  const upsert = (key, patch = {}) => currentProfiles.upsertProfile(key, patch);

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await flush();
    try {
      await currentProfiles?.close();
    } catch {
      /* Ignore close errors during teardown. */
    }
    await flush();
    storage.close();
    if (restoreWs && !t?.after) restoreWs();
  };

  if (t?.after) {
    t.after(async () => {
      await close();
    });
  }

  const fixture = {
    get profiles() {
      return currentProfiles;
    },
    namespace,
    env,
    storage,
    acceptedSockets,
    upsert,
    restart,
    flush,
    close,
  };

  const handle = { upsert };
  fixtureHandles.set(namespace, handle);
  fixtureHandles.set(fixture, handle);

  return fixture;
}

/**
 * Test-only upsert helper for inserting or updating any profile subject in a
 * `createProfilesFixture()` instance (accepts the fixture, `env`, or `env.PROFILES`).
 */
export async function upsertTestProfile(target, entry) {
  const handle = resolveFixtureHandle(target);
  if (entry.kind === "user") {
    const { kind, principal, ...patch } = entry;
    return handle.upsert({ kind, principal }, patch);
  }
  if (entry.kind === "agent") {
    const { kind, agentId, ...patch } = entry;
    return handle.upsert({ kind, agentId }, patch);
  }
  if (entry.kind === "org") {
    const { kind, provider, organizationId, ...patch } = entry;
    return handle.upsert({ kind, provider, organizationId }, patch);
  }
  throw new TypeError(`Unknown profile kind: ${String(entry?.kind)}`);
}

/** Test-only helper: insert or update a user profile in a `Profiles` fixture. */
export async function seedUserProfile(target, { principal, ...patch }) {
  return upsertTestProfile(target, { kind: "user", principal, ...patch });
}

/** Test-only helper: insert or update a verified agent profile in a `Profiles` fixture. */
export async function seedVerifiedAgentProfile(target, { agentId, ...patch }) {
  return upsertTestProfile(target, { kind: "agent", agentId, ...patch });
}

/** Test-only helper: insert or update an organization profile in a `Profiles` fixture. */
export async function seedOrganizationProfile(target, { provider, organizationId, ...patch }) {
  return upsertTestProfile(target, { kind: "org", provider, organizationId, ...patch });
}
