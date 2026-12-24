import assert from "node:assert/strict";
import { test } from "node:test";
import { PageReferenceStore } from "./page-reference-store.ts";
import { guardStorage } from "./storage-guard.ts";

class Storage {
  values = new Map();
  puts = 0;
  barriers = 0;
  async get(key) {
    return this.values.get(key);
  }
  async put(entries) {
    this.puts++;
    for (const [key, value] of Object.entries(entries)) this.values.set(key, value);
  }
  async delete(key) {
    if (Array.isArray(key)) {
      let removed = 0;
      for (const k of key) if (this.values.delete(k)) removed++;
      return removed;
    }
    return this.values.delete(key);
  }
  async list({ prefix = "", startAfter, limit = 256 } = {}) {
    return new Map(
      [...this.values]
        .filter(([key]) => key.startsWith(prefix) && (!startAfter || key > startAfter))
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, limit),
    );
  }
  async sync() {
    this.barriers++;
  }
}

const pair = (principal, agentId) => ({ principal, agentId });
const canonical = "agent:authsu:agent%2F1";
const request = {
  people: ["alice", "bob"],
  agents: [pair("alice", "agent/1"), pair("bob", "agent/1")],
};

test("exact pairs and people survive restart; cached known references need no storage writes or barrier", async () => {
  const storage = new Storage();
  const store = new PageReferenceStore(storage);
  await store.ensure({ agents: [pair("alice", "agent/1")] });
  const puts = storage.puts;
  const barriers = storage.barriers;
  await store.ensure({ people: ["alice"], agents: [pair("alice", canonical)] });
  assert.equal(storage.puts, puts);
  assert.equal(storage.barriers, barriers);
  const result = await new PageReferenceStore(storage).intersect(request);
  assert.equal(storage.barriers, barriers + 1, "a cold load still crosses a barrier");
  assert.deepEqual(result, { people: ["alice"], agents: [pair("alice", canonical)] });
  assert.throws(() => store.ensure({ agents: [pair("alice", "agent:bad:x")] }), /Invalid agent/);
  assert.ok([...storage.values.keys()].every((key) => key.startsWith("plain/page-references/")));
});

test("concurrent ensures serialize and drain before close", async () => {
  const storage = new Storage();
  const put = storage.put.bind(storage);
  let release, started;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  const entered = new Promise((resolve) => {
    started = resolve;
  });
  storage.put = async (entries) => {
    started();
    await blocked;
    await put(entries);
  };
  const store = new PageReferenceStore(storage);
  const first = store.ensure({ people: ["alice"] });
  await entered;
  const second = store.ensure({ agents: [pair("bob", "agent/1")] });
  const closing = store.close();
  assert.throws(() => store.ensure({ people: ["late"] }), /not open/);
  release();
  await Promise.all([first, second, closing, store.drain()]);
  assert.deepEqual(await new PageReferenceStore(storage).intersect(request), {
    people: ["alice", "bob"],
    agents: [pair("bob", canonical)],
  });
});

test("failed or ambiguous puts reload durable state before another ensure", async () => {
  for (const committed of [false, true]) {
    const storage = new Storage();
    const store = new PageReferenceStore(storage);
    await store.ensure({ people: ["first"] });
    const put = storage.put.bind(storage);
    storage.put = async (entries) => {
      storage.put = put;
      if (committed) await put(entries);
      throw Error("ambiguous put");
    };
    await assert.rejects(store.ensure({ people: ["uncertain"] }), /ambiguous put/);
    await store.ensure({ people: ["last"] });
    const found = await new PageReferenceStore(storage).intersect({
      people: ["first", "uncertain", "last"],
    });
    assert.deepEqual(found.people, committed ? ["first", "uncertain", "last"] : ["first", "last"]);
  }
});

test("a cold no-op cannot succeed until its load barrier succeeds", async () => {
  const storage = new Storage();
  await new PageReferenceStore(storage).ensure({ people: ["alice"] });
  const store = new PageReferenceStore(storage);
  const sync = storage.sync.bind(storage);
  storage.sync = async () => {
    storage.sync = sync;
    throw Error("cold barrier failed");
  };
  await assert.rejects(store.ensure({ people: ["alice"] }), /cold barrier failed/);
  const barriers = storage.barriers;
  const puts = storage.puts;
  await store.ensure({ people: ["alice"] });
  assert.equal(storage.barriers, barriers + 1);
  assert.equal(storage.puts, puts);
  await store.ensure({ people: ["alice"] });
  assert.equal(storage.barriers, barriers + 1);
});

test("failed barrier never reports success and retry confirms reloaded refs", async () => {
  const storage = new Storage();
  const store = new PageReferenceStore(storage);
  await store.ensure({ people: ["first"] });
  const sync = storage.sync.bind(storage);
  storage.sync = async () => {
    storage.sync = sync;
    throw Error("barrier failed");
  };
  await assert.rejects(store.ensure({ people: ["second"] }), /barrier failed/);
  const puts = storage.puts;
  storage.sync = async () => {
    storage.sync = sync;
    throw Error("reload barrier failed");
  };
  await assert.rejects(store.ensure({ people: ["second"] }), /reload barrier failed/);
  assert.equal(storage.puts, puts, "a published ambiguous reference needs no second put");
  const after = storage.barriers;
  await store.ensure({ people: ["second"] });
  assert.equal(
    storage.barriers,
    after + 1,
    "retry must barrier before adopting the reloaded reference",
  );
  await store.ensure({ people: ["second"] });
  assert.equal(storage.barriers, after + 1, "the now-confirmed no-op does not barrier");
  assert.deepEqual(
    (await new PageReferenceStore(storage).intersect({ people: ["first", "second"] })).people,
    ["first", "second"],
  );
});

test("partial object writes and an ambiguous compaction cannot lose references", async () => {
  const storage = new Storage();
  const store = new PageReferenceStore(storage, { compactMaxChunks: 1 });
  await store.ensure({ people: ["a"] });
  const put = storage.put.bind(storage);
  storage.put = async (entries) => {
    storage.put = put;
    await put(Object.fromEntries(Object.entries(entries).slice(0, 1)));
    throw Error("partial write");
  };
  await assert.rejects(store.ensure({ people: ["b"] }), /partial write/);
  storage.put = async (entries) => {
    await put(entries);
    if (Object.keys(entries).some((key) => key.endsWith("/o/3/0"))) {
      storage.put = put;
      throw Error("ambiguous compaction");
    }
  };
  await assert.rejects(store.ensure({ people: ["b"] }), /ambiguous compaction/);
  await store.ensure({ people: ["c"] });
  assert.deepEqual(
    (await new PageReferenceStore(storage).intersect({ people: ["a", "b", "c"] })).people,
    ["a", "b", "c"],
  );
});

test("compaction retains references and source writes remain guarded after retirement", async () => {
  const raw = new Storage();
  let retired = false;
  const guarded = guardStorage(raw, () => retired && Error("retired"));
  const store = new PageReferenceStore(guarded, { compactMaxChunks: 1 });
  await store.ensure({ people: ["a"] });
  await store.ensure({ people: ["b"] });
  await store.ensure({ agents: [pair("c", "x")] });
  assert.deepEqual(
    (await new PageReferenceStore(raw).intersect({ people: ["a", "b", "c"] })).people,
    ["a", "b", "c"],
  );
  retired = true;
  const barriers = raw.barriers;
  await store.ensure({ people: ["a"] });
  assert.equal(raw.barriers, barriers, "a cached no-op does not test the guard");
  await assert.rejects(guarded.put({ "source/write": Uint8Array.of(1) }), /retired/);
  assert.equal(raw.values.has("source/write"), false);
  await assert.rejects(store.ensure({ people: ["new"] }), /retired/);
});

test("purge fences the manifest before objects, deletes orphans, and retries", async () => {
  const storage = new Storage();
  const store = new PageReferenceStore(storage);
  await store.ensure({ people: ["alice"] });
  storage.values.set("plain/page-references/sync/references/o/99/0", Uint8Array.of(1));
  storage.values.set("plain/sync/other/m2", Uint8Array.of(2));
  const sync = storage.sync.bind(storage);
  storage.sync = async () => {
    storage.sync = sync;
    throw Error("purge barrier");
  };
  await assert.rejects(store.purge(), /purge barrier/);
  assert.ok(
    [...storage.values.keys()].some((key) => key.includes("/o/")),
    "objects remain until manifest barrier",
  );
  assert.throws(() => store.intersect(request), /not open/);
  await store.purge();
  assert.deepEqual([...storage.values.keys()], ["plain/sync/other/m2"]);
  assert.deepEqual(await new PageReferenceStore(storage).intersect(request), {
    people: [],
    agents: [],
  });
});
