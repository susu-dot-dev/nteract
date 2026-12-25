import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as A from "@automerge/automerge";
import { IDENTITY_PROVIDER } from "../identity-provider-id.ts";
import { formatAgentId } from "../model/agent-id.ts";
import {
  agentProfileDocUuid,
  applyProfileValues,
  profileGenesis,
  readProfileDoc,
  userProfileDocUuid,
} from "../model/profile-doc.ts";
import { LocalStore } from "./local-store.ts";
import {
  PROFILE_LOCAL_CACHE_PREFIX,
  clearProfileLocalCache,
  clearReaderProfileCache,
  mergeCachedProfileDoc,
  readCachedProfileDocBytes,
  readCachedProfileSnapshots,
} from "./profile-local-cache.ts";

let databases = 0;
const createStore = () => new LocalStore({ database: `profile-local-cache-test-${++databases}` });

const ACTOR_A = "aa".repeat(16);
const ACTOR_B = "bb".repeat(16);

function makeUserDoc(uuid, values, actor = ACTOR_A) {
  const base = profileGenesis("user", uuid);
  const clone = A.clone(base, { actor });
  A.free(base);
  return A.change(clone, (doc) => {
    applyProfileValues(doc, values);
  });
}

function makeAgentDoc(uuid, values, actor = ACTOR_A) {
  const base = profileGenesis("agent", uuid);
  const clone = A.clone(base, { actor });
  A.free(base);
  return A.change(clone, (doc) => {
    applyProfileValues(doc, values);
  });
}

test("round-trips user and verified-agent profile docs via merge, byte read, and batched snapshot read", async (t) => {
  const store = createStore();
  t.after(() => store.close());

  const reader = "tailscale:reader@example.ts.net";
  const userUuid = await userProfileDocUuid("tailscale:alice@example.ts.net");
  const agentId = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "bot-42");
  const agentUuid = await agentProfileDocUuid(agentId);

  const userDoc = makeUserDoc(userUuid, {
    displayName: "Alice",
    pictureUrl: "https://cdn.example/alice.png",
    removed: false,
  });
  const agentDoc = makeAgentDoc(agentUuid, {
    displayName: "Helper Bot",
    pictureUrl: "sprite:robot",
    removed: false,
    ownerPrincipal: "authsu:owner-1",
  });
  t.after(() => {
    A.free(userDoc);
    A.free(agentDoc);
  });

  // Merge one as A.Doc and one as Uint8Array.
  const first = await mergeCachedProfileDoc(store, reader, userUuid, userDoc);
  assert.equal(first.changed, true);
  assert.ok(first.bytes instanceof Uint8Array && first.bytes.byteLength > 0);

  const second = await mergeCachedProfileDoc(store, reader, agentUuid, A.save(agentDoc));
  assert.equal(second.changed, true);

  // Single byte read round-trips cleanly.
  const storedUserBytes = await readCachedProfileDocBytes(store, reader, userUuid);
  assert.ok(storedUserBytes instanceof Uint8Array);
  const reloaded = A.load(storedUserBytes);
  t.after(() => A.free(reloaded));
  assert.deepEqual(readProfileDoc(reloaded), {
    displayName: "Alice",
    pictureUrl: "https://cdn.example/alice.png",
    removed: false,
  });
  assert.equal(await readCachedProfileDocBytes(store, reader, "missing-doc"), null);

  // Batch snapshot read deduplicates docIds and runs in ONE readonly transaction.
  let readonlyTransactions = 0;
  const countingStore = {
    run(mode, op) {
      if (mode === "readonly") readonlyTransactions++;
      return store.run(mode, op);
    },
  };

  assert.equal((await readCachedProfileSnapshots(countingStore, reader, [])).size, 0);
  assert.equal(readonlyTransactions, 0, "empty docIds does not touch IndexedDB");

  const snapshots = await readCachedProfileSnapshots(countingStore, reader, [
    userUuid,
    agentUuid,
    userUuid,
    "missing-doc",
    "",
  ]);
  assert.equal(readonlyTransactions, 1, "batch read executes in one readonly transaction");
  assert.equal(snapshots.size, 2);
  assert.deepEqual(snapshots.get(userUuid), {
    displayName: "Alice",
    pictureUrl: "https://cdn.example/alice.png",
    removed: false,
  });
  assert.deepEqual(snapshots.get(agentUuid), {
    displayName: "Helper Bot",
    pictureUrl: "sprite:robot",
    removed: false,
    ownerPrincipal: "authsu:owner-1",
  });
});

test("merging identical or already-seen ancestor heads is a no-op without writing", async (t) => {
  const store = createStore();
  t.after(() => store.close());

  const reader = "authsu:reader-1";
  const docId = await userProfileDocUuid("authsu:subject-1");

  const v1 = makeUserDoc(docId, { displayName: "V1", pictureUrl: null, removed: false });
  const v2 = A.change(A.clone(v1, { actor: ACTOR_A }), (doc) => {
    applyProfileValues(doc, {
      displayName: "V2",
      pictureUrl: "https://cdn.example/v2.png",
      removed: false,
    });
  });
  t.after(() => {
    A.free(v1);
    A.free(v2);
  });

  let puts = 0;
  const spyStore = {
    run(mode, op) {
      return store.run(mode, (records, done, fail) => {
        const wrapped = new Proxy(records, {
          get(target, prop) {
            if (prop === "put") {
              return (...args) => {
                puts++;
                return target.put(...args);
              };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        return op(wrapped, done, fail);
      });
    },
  };

  const initial = await mergeCachedProfileDoc(spyStore, reader, docId, v2);
  assert.equal(initial.changed, true);
  assert.equal(puts, 1);

  // Exact same heads: no-op, no put.
  const same = await mergeCachedProfileDoc(spyStore, reader, docId, v2);
  assert.equal(same.changed, false);
  assert.equal(puts, 1);
  assert.deepEqual(same.bytes, initial.bytes);

  // Older ancestor heads already contained in v2: no-op, no put.
  const older = await mergeCachedProfileDoc(spyStore, reader, docId, v1);
  assert.equal(older.changed, false);
  assert.equal(puts, 1);
  assert.deepEqual(older.bytes, initial.bytes);

  const snapshots = await readCachedProfileSnapshots(store, reader, [docId]);
  assert.deepEqual(snapshots.get(docId), {
    displayName: "V2",
    pictureUrl: "https://cdn.example/v2.png",
    removed: false,
  });
});

test("multi-tab concurrent merges converge without losing updates across concurrent and out-of-order writes", async (t) => {
  const store = createStore();
  t.after(() => store.close());

  const reader = "authsu:reader-multitab";
  const docId = await userProfileDocUuid("authsu:subject-multitab");

  const genesis = profileGenesis("user", docId);
  const tabA = A.change(A.clone(genesis, { actor: ACTOR_A }), (doc) => {
    doc.displayName = "Alice From Tab A";
  });
  const tabB = A.change(A.clone(genesis, { actor: ACTOR_B }), (doc) => {
    doc.pictureUrl = "https://cdn.example/tab-b.png";
  });
  const tabBNext = A.change(A.clone(tabB, { actor: ACTOR_B }), (doc) => {
    doc.removed = true;
  });
  t.after(() => {
    A.free(genesis);
    A.free(tabA);
    A.free(tabB);
    A.free(tabBNext);
  });

  // Fire concurrent merges from two simulated tabs, plus an older ancestor racing with a newer descendant.
  const results = await Promise.all([
    mergeCachedProfileDoc(store, reader, docId, tabA),
    mergeCachedProfileDoc(store, reader, docId, tabBNext),
    mergeCachedProfileDoc(store, reader, docId, tabB),
  ]);
  assert.equal(results[0].changed, true);
  assert.equal(results[1].changed, true);
  assert.equal(
    results[2].changed,
    false,
    "older ancestor racing behind newer descendant is a no-op",
  );

  const finalBytes = await readCachedProfileDocBytes(store, reader, docId);
  assert.ok(finalBytes);
  const finalDoc = A.load(finalBytes);
  t.after(() => A.free(finalDoc));

  // Both tab A's and tab B's heads are present in the converged CRDT document.
  assert.equal(A.hasHeads(finalDoc, A.getHeads(tabA)), true);
  assert.equal(A.hasHeads(finalDoc, A.getHeads(tabBNext)), true);
  assert.deepEqual(readProfileDoc(finalDoc), {
    displayName: "Alice From Tab A",
    pictureUrl: "https://cdn.example/tab-b.png",
    removed: true,
  });
});

test("readers are isolated and raw principals never appear in IndexedDB keys", async (t) => {
  const store = createStore();
  t.after(() => store.close());

  const readerA = "tailscale:alice.smith@secret-corp.ts.net";
  const readerB = "tailscale:bob.jones@other-corp.ts.net";
  const docId = await userProfileDocUuid("authsu:shared-subject");

  const docA = makeUserDoc(docId, {
    displayName: "Seen By Alice",
    pictureUrl: null,
    removed: false,
  });
  const docB = makeUserDoc(
    docId,
    { displayName: "Seen By Bob", pictureUrl: null, removed: false },
    ACTOR_B,
  );
  t.after(() => {
    A.free(docA);
    A.free(docB);
  });

  await mergeCachedProfileDoc(store, readerA, docId, docA);

  // Reader B sees nothing from Reader A.
  assert.equal(await readCachedProfileDocBytes(store, readerB, docId), null);
  assert.equal((await readCachedProfileSnapshots(store, readerB, [docId])).size, 0);

  await mergeCachedProfileDoc(store, readerB, docId, docB);
  assert.equal(
    (await readCachedProfileSnapshots(store, readerA, [docId])).get(docId)?.displayName,
    "Seen By Alice",
  );
  assert.equal(
    (await readCachedProfileSnapshots(store, readerB, [docId])).get(docId)?.displayName,
    "Seen By Bob",
  );

  // Inspect raw IndexedDB keys: must be `profiles-am/v1/<64-hex>/<docId>` with no raw principal substrings.
  const keys = await store.list(PROFILE_LOCAL_CACHE_PREFIX);
  assert.equal(keys.length, 2);
  const keyPattern = new RegExp(`^${PROFILE_LOCAL_CACHE_PREFIX}[0-9a-f]{64}/${docId}$`);
  for (const key of keys) {
    assert.match(key, keyPattern);
    for (const sensitive of [
      "alice",
      "smith",
      "secret-corp",
      "bob",
      "jones",
      "other-corp",
      "tailscale",
    ]) {
      assert.equal(
        key.toLowerCase().includes(sensitive),
        false,
        `key leaked "${sensitive}": ${key}`,
      );
    }
  }

  // clearReaderProfileCache wipes only reader A, leaving reader B intact.
  assert.equal(await clearReaderProfileCache(store, readerA), true);
  assert.equal((await readCachedProfileSnapshots(store, readerA, [docId])).size, 0);
  assert.equal(
    (await readCachedProfileSnapshots(store, readerB, [docId])).get(docId)?.displayName,
    "Seen By Bob",
  );
});

test("clearProfileLocalCache wipes all profiles-am/v1/ keys while leaving unrelated keys intact", async (t) => {
  const store = createStore();
  t.after(() => store.close());

  const readerA = "authsu:reader-a";
  const readerB = "authsu:reader-b";
  const docId = await userProfileDocUuid("authsu:subject-clear");
  const doc = makeUserDoc(docId, { displayName: "Clear Me", pictureUrl: null, removed: false });
  t.after(() => A.free(doc));

  await mergeCachedProfileDoc(store, readerA, docId, doc);
  await mergeCachedProfileDoc(store, readerB, docId, doc);
  await store.save("profiles/v1/legacy/page-1", new Uint8Array([1, 2, 3]));
  await store.save("other/keep-me", new Uint8Array([4, 5, 6]));

  assert.equal(await clearProfileLocalCache({ store }), true);
  assert.deepEqual(await store.list(PROFILE_LOCAL_CACHE_PREFIX), []);
  assert.deepEqual(await store.load("profiles/v1/legacy/page-1"), new Uint8Array([1, 2, 3]));
  assert.deepEqual(await store.load("other/keep-me"), new Uint8Array([4, 5, 6]));

  // Bounded deadline prevents sign-out from hanging on a stalled database.
  const stalled = { run: () => new Promise(() => {}) };
  assert.equal(await clearProfileLocalCache({ store: stalled, deadlineMs: 5 }), false);
  assert.equal(await clearReaderProfileCache(stalled, readerA, 5), false);
});

test("corrupt stored bytes degrade cleanly on read, self-heal on merge, and storage errors never throw", async (t) => {
  const store = createStore();
  t.after(() => store.close());

  const reader = "authsu:reader-corrupt";
  const goodId = await userProfileDocUuid("authsu:good");
  const garbageId = await userProfileDocUuid("authsu:garbage");
  const nonProfileId = await userProfileDocUuid("authsu:non-profile");

  const goodDoc = makeUserDoc(goodId, { displayName: "Good", pictureUrl: null, removed: false });
  const healedDoc = makeUserDoc(garbageId, {
    displayName: "Healed",
    pictureUrl: null,
    removed: false,
  });
  const healedNonProfile = makeUserDoc(nonProfileId, {
    displayName: "Healed Schema",
    pictureUrl: null,
    removed: false,
  });
  const bogusDoc = A.from({ unrelated: "not a profile" });
  t.after(() => {
    A.free(goodDoc);
    A.free(healedDoc);
    A.free(healedNonProfile);
    A.free(bogusDoc);
  });

  await mergeCachedProfileDoc(store, reader, goodId, goodDoc);
  const [goodKey] = await store.list(PROFILE_LOCAL_CACHE_PREFIX);
  const readerPrefix = goodKey.slice(0, goodKey.lastIndexOf("/") + 1);

  await store.save(`${readerPrefix}${garbageId}`, new Uint8Array([0xff, 0x00, 0xde, 0xad]));
  await store.save(`${readerPrefix}${nonProfileId}`, A.save(bogusDoc));

  // Batch read skips both corrupt and non-profile entries while returning the valid one.
  const before = await readCachedProfileSnapshots(store, reader, [goodId, garbageId, nonProfileId]);
  assert.equal(before.size, 1);
  assert.equal(before.get(goodId)?.displayName, "Good");

  // Corrupt or non-profile incoming bytes do not overwrite valid cached state.
  const badIncoming = await mergeCachedProfileDoc(
    store,
    reader,
    goodId,
    new Uint8Array([0xff, 0x00, 0x01]),
  );
  assert.equal(badIncoming.changed, false);
  const nonProfileIncoming = await mergeCachedProfileDoc(store, reader, goodId, bogusDoc);
  assert.equal(nonProfileIncoming.changed, false);
  assert.equal(
    (await readCachedProfileSnapshots(store, reader, [goodId])).get(goodId)?.displayName,
    "Good",
  );

  // Next valid merge self-heals both corrupt and non-profile stored entries.
  const healed1 = await mergeCachedProfileDoc(store, reader, garbageId, healedDoc);
  const healed2 = await mergeCachedProfileDoc(store, reader, nonProfileId, healedNonProfile);
  assert.equal(healed1.changed, true);
  assert.equal(healed2.changed, true);

  const after = await readCachedProfileSnapshots(store, reader, [goodId, garbageId, nonProfileId]);
  assert.equal(after.size, 3);
  assert.equal(after.get(garbageId)?.displayName, "Healed");
  assert.equal(after.get(nonProfileId)?.displayName, "Healed Schema");

  // Unavailable/quota-failing IndexedDB degrades cleanly without throwing.
  const brokenStore = {
    run: async () => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    },
  };
  assert.equal(await readCachedProfileDocBytes(brokenStore, reader, goodId), null);
  assert.equal((await readCachedProfileSnapshots(brokenStore, reader, [goodId])).size, 0);
  const failedMerge = await mergeCachedProfileDoc(brokenStore, reader, goodId, goodDoc);
  assert.equal(failedMerge.changed, false);
  assert.ok(failedMerge.bytes instanceof Uint8Array && failedMerge.bytes.byteLength > 0);
  assert.equal(await clearReaderProfileCache(brokenStore, reader), false);
  assert.equal(await clearProfileLocalCache({ store: brokenStore }), false);
});

test("profile-local-clear.ts has zero Automerge or RxJS imports for Home route bundle safety", () => {
  const source = readFileSync(new URL("./profile-local-clear.ts", import.meta.url), "utf8");
  assert.equal(/@automerge\/automerge/.test(source), false);
  assert.equal(/from\s+["']rxjs["']/.test(source), false);
  assert.equal(/profile-local-cache/.test(source), false);
});

test("clearProfileLocalCache fences concurrent in-flight writes and isolates account switch clears", async (t) => {
  const store = createStore();
  t.after(() => store.close());

  const readerA = "authsu:reader-switch-a";
  const readerB = "authsu:reader-switch-b";
  const docId = await userProfileDocUuid("authsu:subject-race");
  const docA = makeUserDoc(docId, { displayName: "Stale A", pictureUrl: null, removed: false });
  const docB = makeUserDoc(docId, { displayName: "Fresh B", pictureUrl: null, removed: false });
  t.after(() => {
    A.free(docA);
    A.free(docB);
  });

  // Pause readerA's merge before its readwrite transaction completes, then clear readerA.
  let releaseWriteA;
  const pausedStore = {
    run(mode, op) {
      if (mode === "readwrite" && !releaseWriteA) {
        return new Promise((resolve, reject) => {
          releaseWriteA = () => store.run(mode, op).then(resolve, reject);
        });
      }
      return store.run(mode, op);
    },
  };

  const inFlightA = mergeCachedProfileDoc(pausedStore, readerA, docId, docA);
  // Wait for readerA's merge to reach the paused readwrite transaction.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(typeof releaseWriteA, "function");

  // Account switch clears only readerA while readerB writes fresh data concurrently.
  await clearProfileLocalCache({ store, readerPrincipal: readerA });
  const wroteB = await mergeCachedProfileDoc(store, readerB, docId, docB);
  assert.equal(wroteB.changed, true);

  // Release readerA's stale in-flight merge: epoch fence must drop it without resurrecting data.
  releaseWriteA();
  const resultA = await inFlightA;
  assert.equal(resultA.changed, false);

  assert.equal(await readCachedProfileDocBytes(store, readerA, docId), null);
  assert.equal(
    (await readCachedProfileSnapshots(store, readerB, [docId])).get(docId)?.displayName,
    "Fresh B",
  );
});
