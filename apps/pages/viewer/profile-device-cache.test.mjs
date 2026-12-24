import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import { LocalStore } from "./local-store.ts";
import {
  PROFILE_DEVICE_CLOCK_SKEW_MS,
  PROFILE_DEVICE_MAX_AGE_MS,
  PROFILE_DEVICE_MAX_BYTES,
  ProfileDeviceCache,
  profilePageKey,
} from "./profile-device-cache.ts";

let databases = 0;
const create = (now = () => Date.now(), clearDeadlineMs) => {
  const database = `profile-device-test-${++databases}`;
  const store = new LocalStore({ database });
  return { store, cache: new ProfileDeviceCache({ store, now, clearDeadlineMs }), database };
};
const profile = (displayName, revision = 1, extra = {}) => ({
  displayName,
  pictureUrl: null,
  removed: false,
  revision,
  ...extra,
});
const users = (...items) => ({
  users: items.map(([principal, name, revision]) => ({
    principal,
    profile: profile(name, revision),
  })),
  agents: [],
});
const bytes = (value) => new TextEncoder().encode(JSON.stringify(value));
const stored = async (store, reader, pageId) => {
  const raw = await store.load(profilePageKey(reader, pageId));
  return raw ? JSON.parse(new TextDecoder().decode(raw)) : null;
};

test("account and Page scopes are isolated and agent pairs remain exact", async () => {
  const { cache } = create();
  const pair = {
    users: [{ principal: "p", profile: profile("Person") }],
    agents: [
      { principal: "p", actorId: "agent:authsu:same", profile: profile("One") },
      { principal: "q", actorId: "agent:authsu:same", profile: profile("Two") },
      { principal: "p", actorId: "agent:kilo:same", profile: profile("Three") },
      { principal: "p", actorId: "same", profile: profile("Unverified") },
    ],
  };
  assert.equal(await cache.write("alice", "page/1", pair), true);
  assert.equal(await cache.write("alice", "page/2", users(["x", "Second"])), true);
  assert.equal(await cache.write("bob", "page/1", users(["x", "Bob"])), true);
  assert.deepEqual(await cache.read("alice", "page/1"), {
    users: pair.users,
    agents: pair.agents.slice(0, 3),
  });
  assert.deepEqual(await cache.read("alice", "page/2"), users(["x", "Second"]));
  assert.deepEqual(await cache.read("bob", "page/1"), users(["x", "Bob"]));
  assert.equal(await cache.read("bob", "page/2"), null);
});

test("revisions prevent stale regressions and skip unrevisioned entries", async () => {
  let now = 1_800_000_000_000;
  const { cache, store } = create(() => now);
  const agent = (name, revision) => ({
    users: [],
    agents: [{ principal: "one", actorId: "agent:authsu:bot", profile: profile(name, revision) }],
  });
  await cache.write("reader", "page", users(["person", "Latest", 8]));
  await cache.write("reader", "page", agent("Latest agent", 8));
  now += 10;
  await cache.write("reader", "page", users(["person", "Old", 7]));
  await cache.write("reader", "page", agent("Old agent", 7));
  const after = await cache.read("reader", "page");
  assert.equal(after.users[0].profile.displayName, "Latest");
  assert.equal(after.agents[0].profile.displayName, "Latest agent");

  now += 10;
  await cache.write("reader", "page", users(["person", "Newer", 9]));
  assert.equal((await cache.read("reader", "page")).users[0].profile.displayName, "Newer");

  assert.equal(
    await cache.write("reader", "page", {
      users: [
        { principal: "bad", profile: { displayName: "Bad", pictureUrl: null, removed: false } },
      ],
      agents: [],
    }),
    false,
  );
  assert.equal((await stored(store, "reader", "page")).entries.length, 2);

  // Expiry releases the revision fence (e.g. after a D1 restore).
  now += PROFILE_DEVICE_MAX_AGE_MS + 1;
  await cache.write("reader", "page", users(["person", "After restore", 2]));
  assert.deepEqual(await cache.read("reader", "page"), users(["person", "After restore", 2]));
});

test("entries expire independently and reads never renew age or write", async () => {
  let now = 1_800_000_000_000;
  const { store } = create(() => now);
  let writes = 0;
  const counting = {
    load: (key) => store.load(key),
    remove: (key) => store.remove(key),
    run: (mode, op) => {
      if (mode === "readwrite") writes++;
      return store.run(mode, op);
    },
  };
  const cache = new ProfileDeviceCache({ store: counting, now: () => now });
  await cache.write("alice", "p", users(["first", "First"], ["second", "Second"]));
  assert.equal(writes, 1);
  const firstSavedAt = (await stored(store, "alice", "p")).entries[0].savedAt;
  now += PROFILE_DEVICE_MAX_AGE_MS - 1;
  assert.deepEqual(await cache.read("alice", "p"), users(["first", "First"], ["second", "Second"]));
  assert.equal(writes, 1, "read is read-only");
  assert.equal((await stored(store, "alice", "p")).entries[0].savedAt, firstSavedAt);

  await cache.write("alice", "p", users(["second", "Renewed", 2]));
  now += 2;
  assert.deepEqual(await cache.read("alice", "p"), users(["second", "Renewed", 2]));
  now += PROFILE_DEVICE_MAX_AGE_MS - 2;
  assert.deepEqual(await cache.read("alice", "p"), users(["second", "Renewed", 2]));
  now++;
  assert.equal(await cache.read("alice", "p"), null);
});

test("per-Page byte cap evicts oldest saved entries and omits oversized profiles", async () => {
  let now = 1_800_000_000_000;
  const { cache, store } = create(() => now);
  const large = "\u00e9".repeat(40_000);
  await cache.write("a", "p", users(["first", large]));
  now++;
  await cache.write("a", "p", users(["second", large]));
  assert.deepEqual(await cache.read("a", "p"), users(["second", large]));
  const raw = await store.load(profilePageKey("a", "p"));
  assert.ok(raw.byteLength <= PROFILE_DEVICE_MAX_BYTES);

  now++;
  await cache.write("a", "p", users(["second", "x".repeat(PROFILE_DEVICE_MAX_BYTES), 2]));
  assert.equal(
    await cache.read("a", "p"),
    null,
    "oversized newer profile is omitted, not retained",
  );
});

test("corrupt, wrong-scope, expired and far-future records are discarded on read", async () => {
  let now = 1_800_000_000_000;
  const { cache, store } = create(() => now);
  const key = profilePageKey("a", "p");
  const baseEntry = { principal: "good", actorId: null, profile: profile("Name"), savedAt: now };
  await store.save(
    key,
    bytes({
      v: 1,
      reader: "a",
      pageId: "p",
      entries: [
        { ...baseEntry, principal: "good", savedAt: now + PROFILE_DEVICE_CLOCK_SKEW_MS },
        { ...baseEntry, principal: "future", savedAt: now + PROFILE_DEVICE_CLOCK_SKEW_MS + 1 },
        { ...baseEntry, principal: "expired", savedAt: now - PROFILE_DEVICE_MAX_AGE_MS - 1 },
        {
          ...baseEntry,
          principal: "bad",
          profile: { displayName: 123, pictureUrl: null, removed: false, revision: 1 },
        },
        { ...baseEntry, principal: "legacy", actorId: "raw-id" },
      ],
    }),
  );
  assert.deepEqual(await cache.read("a", "p"), users(["good", "Name"]));

  await store.save(key, bytes({ v: 1, reader: "other", pageId: "p", entries: [baseEntry] }));
  assert.equal(await cache.read("a", "p"), null);

  await store.save(key, new Uint8Array([255]));
  assert.equal(await cache.read("a", "p"), null);
});

test("clearPage, clearReader and clear isolate scopes and bound sign-out waits", async () => {
  const { cache } = create();
  await cache.write("alice", "page-a", users(["p", "A"]));
  await cache.write("alice", "page-b", users(["p", "B"]));
  await cache.write("bob", "page-a", users(["p", "Bob"]));

  assert.equal(await cache.clearPage("alice", "page-a"), true);
  assert.equal(await cache.read("alice", "page-a"), null);
  assert.deepEqual(await cache.read("alice", "page-b"), users(["p", "B"]));
  assert.deepEqual(await cache.read("bob", "page-a"), users(["p", "Bob"]));

  assert.equal(await cache.clearReader("alice"), true);
  assert.equal(await cache.read("alice", "page-b"), null);
  assert.deepEqual(await cache.read("bob", "page-a"), users(["p", "Bob"]));

  assert.equal(await cache.clear(), true);
  assert.equal(await cache.read("bob", "page-a"), null);

  const stalled = { run: () => new Promise(() => {}) };
  const slow = new ProfileDeviceCache({ store: stalled, clearDeadlineMs: 5 });
  assert.equal(await slow.clear(), false, "sign-out does not hang on a stalled database");
  assert.equal(await slow.clearReader("alice"), false);
});

test("quota and storage failures resolve safely without throwing", async () => {
  const broken = {
    load: async () => {
      throw new DOMException("Full", "QuotaExceededError");
    },
    remove: async () => {
      throw new DOMException("Full", "QuotaExceededError");
    },
    run: async () => {
      throw new DOMException("Full", "QuotaExceededError");
    },
  };
  const cache = new ProfileDeviceCache({ store: broken });
  assert.equal(await cache.read("a", "p"), null);
  assert.equal(await cache.write("a", "p", users(["p", "Name"])), false);
  assert.equal(await cache.clearPage("a", "p"), false);
  assert.equal(await cache.clearReader("a"), false);
  assert.equal(await cache.clear(), false);
});
