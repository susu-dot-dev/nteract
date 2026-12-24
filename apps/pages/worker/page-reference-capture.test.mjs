import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { cbor } from "../shared/cbor.ts";
import { interpretAsDocumentId } from "../shared/automerge-url.ts";
import { PlainHostStorage } from "../sync/plain-host-fixture.mjs";
import { raw, until } from "../sync/test-helpers.mjs";
import { PAGE_MODULE } from "./document-modules.ts";
import { hostWriter, recordWriter, WRITER_PREFIX } from "./host-writers.ts";
import { Page } from "./page-host.ts";
import { PageReferenceStore } from "./page-reference-store.ts";
import { PlainSync, treeOf } from "./plain-sync.ts";

const principal = "user:authsu:alice";
const agentId = "agent:authsu:agent-1";
const id = interpretAsDocumentId(new Uint8Array(16).fill(31));
const access = () => ({
  role: "editor",
  canWrite: true,
  canComment: true,
  generation: 1,
  trashed: false,
});

async function fixture(t, wrap = (refs) => refs) {
  const storage = new PlainHostStorage();
  const refs = new PageReferenceStore(storage);
  let currentAccess = access();
  const plain = new PlainSync({
    storage,
    policy: { account: () => currentAccess, leaseExpiresAt: () => Infinity },
    modules: [{ ...PAGE_MODULE, admit: (_conn, _doc, _live, _fresh, preview) => preview }],
    pageReferences: () => wrap(refs),
  });
  await plain.load([]);
  const base = A.from({ title: "Before" });
  await plain.host.seed(treeOf(id), "page", base);
  t.after(async () => {
    await plain.close();
    await refs.close();
    A.free(base);
  });
  return {
    plain,
    storage,
    refs,
    base,
    revoke: () => (currentAccess = { ...access(), generation: 2 }),
  };
}

function changes(base, actor, title, author) {
  const authored = author ? A.clone(base, { author }) : A.clone(base);
  const clone = A.clone(authored, { actor });
  A.free(authored);
  const next = A.change(clone, (doc) => {
    doc.title = title;
  });
  const result = A.getChanges(base, next);
  A.free(next);
  return result;
}

function message(changes) {
  const empty = A.init();
  const decoded = A.decodeSyncMessage(A.generateSyncMessage(empty, A.initSyncState())[1]);
  A.free(empty);
  decoded.changes = changes;
  return A.encodeSyncMessage(decoded);
}

function browser(f) {
  return raw(f.plain.host, { principal, identity: { principal }, access: access(), features: [] });
}

async function send(peer, bytes, r = 1) {
  peer.link.client.send({ t: "sync", doc: treeOf(id), m: message(bytes), r });
  await until(() => peer.frames.some((frame) => frame.r === r));
  return peer.frames.find((frame) => frame.r === r);
}

async function writer(storage, identity, labels) {
  const record = await recordWriter(storage, hostWriter(identity, labels));
  await storage.put(record.writes);
  return record.id;
}

test("Page keeps one reference store before repository initialization and after cleanup", async () => {
  const storage = new PlainHostStorage();
  const page = new Page({ storage, blockConcurrencyWhile: (fn) => fn() }, {});
  const refs = page.pageReferences();
  assert.equal(page.pageReferences(), refs);
  await page.ready;
  await refs.close();
  assert.equal(page.pageReferences(), refs);
});

test("browser captures prospective actor owner, not its change author", async (t) => {
  const f = await fixture(t);
  const peer = browser(f);
  t.after(() => peer.link.client.close());
  const forged = await writer(f.storage, {
    principal: "user:authsu:other",
    actor: { id: "agent-1" },
  });
  const bytes = changes(f.base, "ee".repeat(16), "Browser", forged);
  assert.equal((await send(peer, bytes)).t, "sync");
  assert.deepEqual(
    await f.refs.intersect({
      people: [principal, "user:authsu:other"],
      agents: [{ principal, agentId }],
    }),
    {
      people: [principal],
      agents: [],
    },
  );
  assert.equal((await send(peer, bytes, 2)).t, "sync");
});

test("presence and no-op sync do not touch references", async (t) => {
  let ensures = 0;
  const f = await fixture(t, (refs) => ({
    ensure: (input) => {
      ensures++;
      return refs.ensure(input);
    },
  }));
  const peer = browser(f);
  t.after(() => peer.link.client.close());
  assert.equal((await send(peer, [])).t, "sync");
  peer.link.client.send({
    t: "eph",
    doc: treeOf(id),
    e: { messageId: "presence", origin: { kind: "repo", id: "peer" }, payload: new Uint8Array() },
  });
  await f.plain.host.settled(treeOf(id));
  assert.equal(ensures, 0);
});

test("trusted writes use only verified stored writer actors and ignore asserted agent labels", async (t) => {
  const f = await fixture(t);
  const verified = await writer(
    f.storage,
    { principal, actor: { id: "agent-1" } },
    { name: "spoof" },
  );
  const actor = f.plain.hostActorPrefix + "11".repeat(8);
  await f.plain.host.applyChanges(treeOf(id), changes(f.base, actor, "Verified", verified));
  const nextBase = f.plain.host.doc(treeOf(id));
  const asserted = await writer(f.storage, { principal: "user:authsu:bob" }, { name: "agent-1" });
  await f.plain.host.applyChanges(
    treeOf(id),
    changes(nextBase, f.plain.hostActorPrefix + "22".repeat(8), "Asserted", asserted),
  );
  assert.deepEqual(
    await f.refs.intersect({
      people: [principal, "user:authsu:bob"],
      agents: [
        { principal, agentId },
        { principal: "user:authsu:bob", agentId },
      ],
    }),
    { people: [principal, "user:authsu:bob"], agents: [{ principal, agentId }] },
  );
});

test("a missing named host writer prevents source append until the record is restored", async (t) => {
  const f = await fixture(t);
  const record = await recordWriter(f.storage, hostWriter({ principal, actor: { id: "agent-1" } }));
  const bytes = changes(f.base, f.plain.hostActorPrefix + "88".repeat(8), "Named", record.id);
  const heads = await f.plain.host.durableHeads(treeOf(id));
  await assert.rejects(f.plain.host.applyChanges(treeOf(id), bytes), (error) => {
    assert.equal(error.message, "Pre-persistence hook failed");
    assert.equal(error.cause.message, "A named host writer could not be resolved");
    return true;
  });
  assert.equal(f.plain.host.doc(treeOf(id)).title, "Before");
  assert.deepEqual(await f.plain.host.durableHeads(treeOf(id)), heads);
  assert.deepEqual((await f.refs.intersect({ people: [principal] })).people, []);
  await f.storage.put(record.writes);
  await f.plain.host.applyChanges(treeOf(id), bytes);
  assert.equal(f.plain.host.doc(treeOf(id)).title, "Named");
  assert.deepEqual((await f.refs.intersect({ agents: [{ principal, agentId }] })).agents, [
    { principal, agentId },
  ]);
});

for (const problem of [
  "malformed record",
  "invalid principal",
  "storage failure",
  "invalid writer id",
])
  test(`a ${problem} prevents a named host writer from persisting`, async (t) => {
    const f = await fixture(t);
    // Valid Automerge hex actor ID, but invalid 16-hex host writer ID.
    const author = problem === "invalid writer id" ? "aa" : "aa".repeat(8);
    const key = WRITER_PREFIX + author;
    if (problem === "malformed record") await f.storage.put(key, new Uint8Array([0xff]));
    if (problem === "invalid principal") await f.storage.put(key, cbor.encode({ principal: "" }));
    if (problem === "storage failure") {
      const get = f.storage.get.bind(f.storage);
      f.storage.get = async (name) => {
        if (name === key) throw Error("writer read failed");
        return get(name);
      };
    }
    const bytes = changes(
      f.base,
      f.plain.hostActorPrefix + "99".repeat(8),
      "Not persisted",
      author,
    );
    const heads = await f.plain.host.durableHeads(treeOf(id));
    await assert.rejects(
      f.plain.host.applyChanges(treeOf(id), bytes),
      /Pre-persistence hook failed/,
    );
    assert.deepEqual(await f.plain.host.durableHeads(treeOf(id)), heads);
    assert.equal(f.plain.host.doc(treeOf(id)).title, "Before");
  });

test("an internal host change without an author remains unattributed", async (t) => {
  const f = await fixture(t);
  const bytes = changes(f.base, f.plain.hostActorPrefix + "aa".repeat(8), "Internal");
  assert.ok(!A.decodeChange(bytes[0]).author);
  await f.plain.host.applyChanges(treeOf(id), bytes);
  assert.equal(f.plain.host.doc(treeOf(id)).title, "Internal");
  assert.deepEqual((await f.refs.intersect({ people: [principal] })).people, []);
});

test("explicit unattributed imports skip an unknown named host writer", async (t) => {
  const f = await fixture(t);
  const bytes = changes(
    f.base,
    f.plain.hostActorPrefix + "bb".repeat(8),
    "Imported",
    "ab".repeat(8),
  );
  const imported = A.applyChanges(A.clone(f.base), bytes)[0];
  try {
    await f.plain.repo.import(A.save(imported), { docId: id, unattributedImport: true });
  } finally {
    A.free(imported);
  }
  assert.equal(f.plain.host.doc(treeOf(id)).title, "Imported");
  assert.deepEqual(
    await f.refs.intersect({ people: [principal], agents: [{ principal, agentId }] }),
    {
      people: [],
      agents: [],
    },
  );
});

test("reference failure prevents source append and retry keeps original writer", async (t) => {
  let failing = true;
  const f = await fixture(t, (refs) => ({
    ensure: (input) => {
      if (failing) throw Error("reference unavailable");
      return refs.ensure(input);
    },
  }));
  const author = await writer(f.storage, { principal, actor: { id: "agent-1" } });
  const bytes = changes(f.base, f.plain.hostActorPrefix + "33".repeat(8), "Retry", author);
  await assert.rejects(f.plain.host.applyChanges(treeOf(id), bytes), /Pre-persistence hook failed/);
  assert.equal(f.plain.host.doc(treeOf(id)).title, "Before");
  failing = false;
  await f.plain.host.applyChanges(treeOf(id), bytes);
  assert.deepEqual(await f.refs.intersect({ agents: [{ principal, agentId }] }), {
    people: [],
    agents: [{ principal, agentId }],
  });
});

test("ambiguous reference completion is confirmed before retrying the source", async (t) => {
  let loseResponse = true;
  const f = await fixture(t, (refs) => ({
    ensure: async (input) => {
      await refs.ensure(input);
      if (loseResponse) throw Error("lost reference response");
    },
  }));
  const author = await writer(f.storage, { principal, actor: { id: "agent-1" } });
  const bytes = changes(f.base, f.plain.hostActorPrefix + "77".repeat(8), "Confirmed", author);
  await assert.rejects(f.plain.host.applyChanges(treeOf(id), bytes), /Pre-persistence hook failed/);
  assert.equal(f.plain.host.doc(treeOf(id)).title, "Before");
  loseResponse = false;
  await f.plain.host.applyChanges(treeOf(id), bytes);
  assert.equal(f.plain.host.doc(treeOf(id)).title, "Confirmed");
  assert.deepEqual((await f.refs.intersect({ agents: [{ principal, agentId }] })).agents, [
    { principal, agentId },
  ]);
});

test("already-admitted trusted retry recaptures the same writer before source append", async (t) => {
  const seen = [];
  const f = await fixture(t, (refs) => ({
    ensure: (input) => {
      seen.push(input);
      return refs.ensure(input);
    },
  }));
  const author = await writer(f.storage, { principal, actor: { id: "agent-1" } });
  const bytes = changes(f.base, f.plain.hostActorPrefix + "44".repeat(8), "Pending", author);
  const append = f.plain.host.store.append.bind(f.plain.host.store);
  f.plain.host.store.append = async () => {
    f.plain.host.store.append = append;
    throw Error("append failed");
  };
  await assert.rejects(f.plain.host.applyChanges(treeOf(id), bytes), { queued: true });
  await f.plain.host.durable(treeOf(id));
  assert.equal(f.plain.host.doc(treeOf(id)).title, "Pending");
  assert.deepEqual(seen, [seen[0], seen[0]]);
  assert.deepEqual(seen[0].agents, [{ principal, agentId }]);
});

test("revocation while references persist prevents the browser source write", async (t) => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const f = await fixture(t, (refs) => ({
    ensure: async (input) => {
      await refs.ensure(input);
      entered.resolve();
      await gate.promise;
    },
  }));
  const peer = browser(f);
  t.after(() => peer.link.client.close());
  const pending = send(peer, changes(f.base, "dd".repeat(16), "Revoked"));
  await entered.promise;
  f.revoke();
  gate.resolve();
  assert.equal((await pending).t, "refused");
  assert.equal(f.plain.host.doc(treeOf(id)).title, "Before");
  assert.deepEqual((await f.refs.intersect({ people: [principal] })).people, [principal]);
});

test("unattributed import and unproved host changes do not invent references", async (t) => {
  const f = await fixture(t);
  const author = await writer(f.storage, { principal, actor: { id: "agent-1" } });
  const actor = f.plain.hostActorPrefix + "55".repeat(8);
  const imported = A.applyChanges(A.clone(f.base), changes(f.base, actor, "Imported", author))[0];
  const append = f.plain.host.store.append.bind(f.plain.host.store);
  f.plain.host.store.append = async () => {
    f.plain.host.store.append = append;
    throw Error("append failed");
  };
  await assert.rejects(
    f.plain.repo.import(A.save(imported), { docId: id, unattributedImport: true }),
    { queued: true },
  );
  await f.plain.host.durable(treeOf(id));
  A.free(imported);
  assert.deepEqual(
    await f.refs.intersect({ people: [principal], agents: [{ principal, agentId }] }),
    { people: [], agents: [] },
  );
  const current = f.plain.host.doc(treeOf(id));
  await f.plain.host.applyChanges(
    treeOf(id),
    changes(current, f.plain.hostActorPrefix + "66".repeat(8), "Internal"),
  );
  assert.deepEqual((await f.refs.intersect({ people: [principal] })).people, []);
});
