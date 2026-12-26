import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import "fake-indexeddb/auto";
import { agentProfileKey, userProfileKey } from "../model/profile-subject.ts";
import { LocalStore } from "./local-store.ts";
import {
  PROFILE_LOCAL_CACHE_PREFIX,
  clearProfileLocalCache,
  clearReaderProfileCache,
  mergeCachedProfileRecords,
  readCachedProfileRecord,
  readCachedProfileRecords,
} from "./profile-local-cache.ts";

let databases = 0;
const createStore = () => new LocalStore({ database: `profile-local-cache-test-${++databases}` });

test("version-based merge keeps higher versions across concurrent/out-of-order writes and tabs", async (t) => {
  const store = createStore();
  t.after(() => store.close());

  const alice = "user:authsu:alice";
  const key = await userProfileKey("user:authsu:bob");

  const v1 = {
    key,
    kind: "user",
    version: 1,
    displayName: "Bob v1",
    pictureUrl: null,
    removed: false,
  };
  const v3 = {
    key,
    kind: "user",
    version: 3,
    displayName: "Bob v3",
    pictureUrl: "https://cdn.example/b3.png",
    removed: false,
  };
  const staleV2 = {
    key,
    kind: "user",
    version: 2,
    displayName: "Bob v2 stale",
    pictureUrl: null,
    removed: false,
  };

  await mergeCachedProfileRecords(store, alice, [v1]);
  assert.deepEqual(await readCachedProfileRecord(store, alice, key), v1);

  // Concurrent writes from two tabs converge to v3 regardless of completion order.
  const [r1, r2] = await Promise.all([
    mergeCachedProfileRecords(store, alice, [v3]),
    mergeCachedProfileRecords(store, alice, [staleV2]),
  ]);
  assert.equal(r1.get(key)?.version, 3);
  assert.equal(r2.get(key)?.version, 3);
  assert.deepEqual(await readCachedProfileRecord(store, alice, key), v3);

  // A subsequent older write never clobbers v3.
  const afterStale = await mergeCachedProfileRecords(store, alice, [staleV2]);
  assert.deepEqual(afterStale.get(key), v3);
  assert.deepEqual(await readCachedProfileRecord(store, alice, key), v3);
});

test("epoch-tagged cache records upgrade un-epoched entries and replace across epochs only on forceReplace", async (t) => {
  const store = createStore();
  t.after(() => store.close());

  const reader = "user:authsu:reader";
  const key = await userProfileKey("user:authsu:alice");

  const legacyV1 = {
    key,
    kind: "user",
    version: 1,
    displayName: "Legacy Alice",
    pictureUrl: null,
    removed: false,
  };
  await mergeCachedProfileRecords(store, reader, [legacyV1]);
  assert.equal((await readCachedProfileRecord(store, reader, key))?.epoch, undefined);

  // Epoched write upgrades un-epoched entry even at the same version.
  const epoch1V1 = { ...legacyV1, displayName: "Epoch 1 Alice" };
  await mergeCachedProfileRecords(store, reader, [epoch1V1], { epoch: "epoch-1" });
  assert.deepEqual(await readCachedProfileRecord(store, reader, key), {
    ...epoch1V1,
    epoch: "epoch-1",
  });

  // Un-epoched write cannot downgrade an epoched entry.
  await mergeCachedProfileRecords(store, reader, [
    { ...legacyV1, version: 5, displayName: "No Epoch v5" },
  ]);
  assert.equal((await readCachedProfileRecord(store, reader, key))?.epoch, "epoch-1");
  assert.equal((await readCachedProfileRecord(store, reader, key))?.version, 1);

  // Unforced write from a different epoch does not clobber; forceReplace replaces same-version record.
  const epoch2V1 = { ...legacyV1, version: 1, displayName: "Epoch 2 Alice" };
  await mergeCachedProfileRecords(store, reader, [epoch2V1], { epoch: "epoch-2" });
  assert.equal((await readCachedProfileRecord(store, reader, key))?.displayName, "Epoch 1 Alice");

  await mergeCachedProfileRecords(store, reader, [epoch2V1], {
    epoch: "epoch-2",
    forceReplace: true,
  });
  assert.deepEqual(await readCachedProfileRecord(store, reader, key), {
    ...epoch2V1,
    epoch: "epoch-2",
  });
});

test("reader isolation and reader-scoped clearing protect incoming accounts on account switch", async (t) => {
  const store = createStore();
  t.after(() => store.close());

  const alice = "user:authsu:alice";
  const bob = "user:authsu:bob";
  const key = await agentProfileKey("agent:authsu:019c0000-0000-7000-8000-00000000a001");

  await mergeCachedProfileRecords(store, alice, [
    {
      key,
      kind: "agent",
      version: 2,
      ownerPrincipal: alice,
      displayName: "Alice Agent",
      pictureUrl: null,
      removed: false,
    },
  ]);
  await mergeCachedProfileRecords(store, bob, [
    {
      key,
      kind: "agent",
      version: 1,
      ownerPrincipal: alice,
      displayName: "Bob Saw Agent",
      pictureUrl: null,
      removed: false,
    },
  ]);

  // Reader-scoped clear wipes Alice's namespace without touching Bob's.
  assert.equal(await clearReaderProfileCache(store, alice), true);
  assert.equal(await readCachedProfileRecord(store, alice, key), null);
  assert.equal((await readCachedProfileRecord(store, bob, key))?.displayName, "Bob Saw Agent");

  // Full sign-out clear wipes all readers under profiles-v1/.
  assert.equal(await clearProfileLocalCache({ store }), true);
  assert.equal(await readCachedProfileRecord(store, bob, key), null);
});

test("batch reads skip corrupt entries cleanly and degrade when store fails", async (t) => {
  const store = createStore();
  t.after(() => store.close());

  const alice = "user:authsu:alice";
  const goodKey = await userProfileKey("user:authsu:good");
  const badKey = await userProfileKey("user:authsu:bad");

  await mergeCachedProfileRecords(store, alice, [
    {
      key: goodKey,
      kind: "user",
      version: 1,
      displayName: "Good",
      pictureUrl: null,
      removed: false,
    },
  ]);

  // Write a corrupt payload directly into the store.
  const keys = await store.run("readonly", (records, done) => {
    const req = records.getAllKeys();
    req.onsuccess = () => done(req.result);
  });
  const prefix = keys[0].slice(0, keys[0].lastIndexOf("/") + 1);
  assert.ok(prefix.startsWith(PROFILE_LOCAL_CACHE_PREFIX));
  await store.run("readwrite", (records, done) => {
    const req = records.put({ corrupt: true }, `${prefix}${badKey}`);
    req.onsuccess = () => done(true);
  });

  const batch = await readCachedProfileRecords(store, alice, [goodKey, badKey]);
  assert.equal(batch.size, 1);
  assert.equal(batch.get(goodKey)?.displayName, "Good");

  const brokenStore = {
    run: () => Promise.reject(new Error("idb unavailable")),
  };
  assert.equal((await readCachedProfileRecords(brokenStore, alice, [goodKey])).size, 0);
});

test("profile-local-cache and profile-sync-client contain zero Automerge imports", async () => {
  const cacheSrc = await readFile(new URL("./profile-local-cache.ts", import.meta.url), "utf8");
  const clientSrc = await readFile(new URL("./profile-sync-client.ts", import.meta.url), "utf8");
  assert.equal(/@automerge\/automerge/.test(cacheSrc), false);
  assert.equal(/@automerge\/automerge/.test(clientSrc), false);
});
