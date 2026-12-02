import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { deflateRawSync } from "node:zlib";
import { generateAutomergeUrl, interpretAsDocumentId } from "../shared/automerge-url.mjs";
import { createAuthFixture } from "../auth-fixtures.mjs";
import { APP_CLIENT_SECRET, startLocalAuthsu } from "../scripts/fixtures/local-authsu.mjs";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { blockAddress } from "../model/addresses.mjs";
import { createPageData, initializePage } from "../model/page.mjs";
import { BUILD_FEATURES } from "../model/schema-features.mjs";
import { SyncClient } from "../sync/client.mjs";
import { DocStore, MemoryByteStore } from "../sync/doc-store.mjs";
import { decodeFrame, encodeFrame, framePipe } from "../sync/wire.mjs";
import { proposeAccessUpdate } from "./access.mjs";
import { WRITER_PREFIX } from "./host-writers.mjs";
import { Page } from "./index.mjs";
import { documentMutation, fingerprint, operationKey } from "./mutations.mjs";
import { readRevision } from "./operation-journal.mjs";
import { HOST_SENDER_ID, treeOf } from "./plain-sync.mjs";

// Who wrote each change read_page_changes reports, on a Page host with real
// plain sync: agent edits through their writer records, browser edits
// through their actor claims, and everything else as unrecorded.

class Storage {
  values = new Map();
  async get(key) {
    return structuredClone(this.values.get(key));
  }
  async put(key, value) {
    if (typeof key === "object") {
      for (const [name, entry] of Object.entries(key))
        this.values.set(name, structuredClone(entry));
      return;
    }
    this.values.set(key, structuredClone(value));
  }
  async delete(key) {
    for (const name of Array.isArray(key) ? key : [key]) this.values.delete(name);
  }
  async list({ prefix = "", limit = Infinity, startAfter } = {}) {
    const keys = [...this.values.keys()]
      .filter((key) => key.startsWith(prefix) && (!startAfter || key > startAfter))
      .sort()
      .slice(0, limit);
    return new Map(keys.map((key) => [key, structuredClone(this.values.get(key))]));
  }
  async sync() {}
}

const pageId = "55555555-5555-4555-8555-555555555555";
const owner = "user:anaconda-fixture:fixture-user";
const member = "user:anaconda-fixture:member-user";

/** A Page host and its two people. */
async function fixture(t) {
  const auth = await createAuthFixture();
  // The fixture's fetch answers only its API-key lookup. A loopback authsu
  // (an edit by an authsu agent) is a real local server, so those calls go
  // through to the real fetch.
  const realFetch = globalThis.fetch;
  const loopback = new Set();
  t.mock.method(globalThis, "fetch", (url, options) =>
    loopback.has(new URL(String(url)).origin) ? realFetch(url, options) : auth.fetch(url, options),
  );
  const storage = new Storage();
  const env = {
    ...auth.env,
    // The storage snapshots hold the edit path's own writes, without search.
    PAGES_SEARCH_INDEX: "false",
    CATALOGS: { getByName: () => ({ fetch: async () => Response.json({ ok: true }) }) },
  };
  const tokens = { owner: auth.apiKey(), member: auth.apiKey({ userId: "member-user" }) };
  // authsu issues the agent tokens, for the same two people the API keys name,
  // under the same principal namespace so one owner is reached either way.
  const authsu = await startLocalAuthsu({
    appOrigin: "https://pages.invalid",
    appClientSecret: APP_CLIENT_SECRET,
  });
  t.after(() => authsu.close());
  loopback.add(authsu.origin);
  const people = { owner: "fixture-user", member: "member-user" };
  const agentToken = (agentId, who = "owner") =>
    authsu.appToken(
      { id: people[who], name: who },
      { resource: "https://pages.invalid", scope: "pages:read pages:write", agentId },
    ).token;
  // A grant the person holds themselves: authsu names no agent (no `act`).
  const userToken = (who = "owner") =>
    authsu.appToken(
      { id: people[who], name: who },
      { resource: "https://pages.invalid", scope: "pages:read pages:write" },
    ).token;
  const useAuthsu = () => {
    env.DB = sqliteD1(t).open();
    env.PAGES_AUTHSU_URL = authsu.origin;
    env.PAGES_AUTHSU_CLIENT_SECRET = APP_CLIENT_SECRET;
    env.NOTEBOOK_CLOUD_LOCAL_OIDC = "true";
    env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN = "https://pages.invalid";
    env.PAGES_AUTHSU_PRINCIPAL_NAMESPACE = "user:anaconda-fixture";
  };
  const useApiKeys = () => {
    delete env.PAGES_AUTHSU_URL;
  };
  const pages = [];
  t.after(async () => {
    for (const p of pages) await p.plain?.close();
  });
  const page = () => {
    const p = new Page(
      { id: { name: pageId }, storage, blockConcurrencyWhile: (fn) => fn(), waitUntil() {} },
      env,
    );
    pages.push(p);
    return p;
  };
  const doc = A.change(A.from(createPageData({ pageId, title: "Attributed" })), (draft) =>
    initializePage(draft, "Original text"),
  );
  t.after(() => A.free(doc));
  const documentId = interpretAsDocumentId(generateAutomergeUrl());
  const host = page();
  const registered = await host.fetch(
    new Request("https://pages.invalid/internal/register", {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.owner}`, "x-pages-driver": "Browser" },
      body: JSON.stringify({
        page_id: pageId,
        expected_principal: owner,
        document_id: documentId,
        initial_snapshot_base64: Buffer.from(A.save(doc)).toString("base64"),
        title: "Attributed",
        nonce: "register-attributed",
        record_storage: "automerge",
      }),
    }),
  );
  assert.ok(registered.ok, await registered.clone().text());
  await host.flush();
  return {
    auth,
    storage,
    env,
    tokens,
    page,
    host,
    documentId,
    loopback,
    authsu,
    agentToken,
    userToken,
    useAuthsu,
    useApiKeys,
  };
}

/** One /internal/tool call. `agent` is an authsu agent id: the call then
 * carries that agent's token for `who`'s person (an agent token for the Page's
 * owner, see `withAuthsu`), and the host records agent X on behalf of the
 * person. Without one it is the person's API key, acting alone. */
async function tool(f, operation, args, { who = "owner", agent, host = f.host, token } = {}) {
  // authsu has no API keys and the fixture's provider has no agent tokens, so
  // a deployment is one or the other for a call: an agent call signs in with
  // authsu, a person-alone call with the person's API key.
  if (agent || token) f.useAuthsu();
  else f.useApiKeys();
  const bearer = token ?? (agent ? f.agentToken(agent, who) : f.tokens[who]);
  const response = await host.fetch(
    new Request("https://pages.invalid/internal/tool", {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ operation, arguments: { page_id: pageId, ...args } }),
    }),
  );
  return { status: response.status, body: await response.json() };
}

const revision = (f, host = f.host) =>
  readRevision(f.storage, "page", A.getHeads(host.handle.doc()));
const block = (host) => blockAddress(host.handle.doc(), Object.keys(host.handle.doc().blocks)[0]);
const replace = (host, from, to) => ({
  op: "replace_match",
  node_id: block(host),
  match_text: from,
  replacement: to,
});
const changesSince = async (f, since, options) => {
  const read = await tool(
    f,
    "read_page_changes",
    { since_revision: since, comments: "none" },
    options,
  );
  assert.equal(read.status, 200, JSON.stringify(read.body));
  // An attributed delta names a writer for every content change.
  if (read.body.attribution === "block")
    for (const change of read.body.changes)
      assert.ok(change.written_by.length > 0, JSON.stringify(change));
  return read.body;
};
/** The writers a change names, from the read's writers table. */
const writersOf = (read, indexes) => indexes.map((index) => read.writers[index]);

/** A clone of `doc` that writes as `actor` with Automerge author `author`.
 * Setting an author mints a fresh actor, so the actor is set after it. */
function authoredClone(doc, actor, author) {
  const authored = A.clone(doc, { author });
  try {
    return A.clone(authored, { actor });
  } finally {
    A.free(authored);
  }
}

async function until(predicate, timeout = 5000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
}

const socketFor = (page, identity, senderId) => {
  const link = framePipe();
  const socket = new EventTarget();
  socket.send = (bytes) => link.host.send(decodeFrame(bytes));
  socket.close = (code, reason) => link.host.close(code, reason);
  link.host.onMessage((frame) =>
    socket.dispatchEvent(Object.assign(new Event("message"), { data: encodeFrame(frame).buffer })),
  );
  link.host.onClose(() => socket.dispatchEvent(new Event("close")));
  page.plain.accept(socket, identity, { features: [...BUILD_FEATURES], senderId });
  return link;
};

/** A browser replica syncing `f.host` as `identity`. */
async function browser(t, f, identity, senderId) {
  const link = socketFor(f.host, identity, senderId);
  const backend = await SyncClient.load({ store: new DocStore(new MemoryByteStore()) });
  const repo = backend;
  t.after(() => repo.shutdown());
  backend.addConnection(link.client, { hostId: HOST_SENDER_ID });
  return { link, handle: await repo.find(f.documentId) };
}

const browserIdentity = (principal, displayName) => ({
  principal,
  displayName,
  driver: "Browser",
  canWrite: true,
  expiresAt: Date.now() + 3_600_000,
});

const setRole = (f, principal, role) => {
  const ownerIdentity = { principal: owner, canWrite: true, expiresAt: Date.now() + 60_000 };
  const { acl } = proposeAccessUpdate(f.host.metadata, ownerIdentity, {
    principal,
    role,
    expected_revision: f.host.metadata.acl?.revision ?? 0,
  });
  f.host.metadata = { ...f.host.metadata, acl };
  f.host.plain.refresh();
};

test("an agent edit reads back as that agent for the person; a person's own edit names no agent", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  const edit = async (agent, operations, nonce) => {
    const response = await tool(
      f,
      "edit_page",
      { revision: await revision(f), nonce, operations },
      { agent },
    );
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body.revision;
  };
  const r1 = await edit("agent-7", [replace(f.host, "Original", "First")], "edit-1");
  let read = await changesSince(f, r0);
  assert.equal(read.attribution, "block");
  // An agent token carries no profile name, so its writer shows the principal;
  // the person's API key shows their name.
  const writer = (agent, driver) => ({
    principal: owner,
    displayName: agent ? owner : "Fixture Person",
    driver,
    ...(agent && { actor: { id: agent } }),
    via: "tool",
  });
  // The stored change has main's actor shape and the writer id as its author.
  const stored = A.getChangesSince(
    f.host.handle.doc(),
    await f.host.revisionTable().heads("page", r0, "r0"),
  ).map(A.decodeChange);
  assert.equal(stored.length, 1);
  assert.ok(stored[0].actor.startsWith(f.host.plain.hostActorPrefix));
  assert.equal(stored[0].actor.length, 32);
  assert.ok(await f.storage.get(WRITER_PREFIX + stored[0].author));
  assert.deepEqual(read.writers, [writer("agent-7", "Agent")]);
  assert.ok(read.changes.length > 0);
  for (const change of read.changes) assert.deepEqual(change.written_by, [0]);

  const r2 = await edit("agent-8", [{ op: "set_title", title: "Renamed" }], "edit-2");
  read = await changesSince(f, r1);
  assert.equal(read.title_changed, true);
  assert.deepEqual(writersOf(read, read.title_written_by), [writer("agent-8", "Agent")]);
  assert.deepEqual(read.changes, []);

  // The person's own API key acts alone: no actor.
  await edit(undefined, [replace(f.host, "First", "Third")], "edit-3");
  read = await changesSince(f, r2);
  assert.deepEqual(read.writers, [writer(undefined, "API")]);
  assert.ok(!("actor" in read.writers[0]));
  for (const change of read.changes) assert.deepEqual(change.written_by, [0]);

  // Over the three edits a block names both of its writers, the title its own.
  read = await changesSince(f, r0);
  assert.equal(read.writers.length, 3);
  for (const change of read.changes)
    assert.deepEqual(writersOf(read, change.written_by), [
      writer("agent-7", "Agent"),
      writer(undefined, "API"),
    ]);
  assert.deepEqual(writersOf(read, read.title_written_by), [writer("agent-8", "Agent")]);
  // One record per distinct writer, under plain/ so a purge removes them.
  assert.equal((await f.storage.list({ prefix: WRITER_PREFIX })).size, 3);
});

test("an edit by an authsu agent reads back as that agent on behalf of the person, whatever the client says", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  f.useAuthsu();
  const response = await f.host.fetch(
    new Request("https://pages.invalid/internal/tool", {
      method: "POST",
      headers: {
        authorization: `Bearer ${f.agentToken("agent-7")}`,
        // Everything the client says about itself, all ignored.
        "x-pages-driver": "Kilo",
        "x-pages-agent": "agent-99",
        "x-pages-actor": "agent-99",
        "x-pages-client": "kilo/9",
        "x-pages-model": "m-1",
        "x-pages-internal-request-agent": encodeURIComponent(
          JSON.stringify({ name: "Rel", id: "agent-99" }),
        ),
      },
      body: JSON.stringify({
        operation: "edit_page",
        arguments: {
          page_id: pageId,
          revision: r0,
          nonce: "authsu-edit-1",
          operations: [replace(f.host, "Original", "By an agent")],
        },
      }),
    }),
  );
  assert.equal(response.status, 200, await response.clone().text());
  const read = await changesSince(f, r0);
  assert.equal(read.writers.length, 1);
  assert.equal(read.writers[0].principal, owner);
  assert.deepEqual(read.writers[0].actor, { id: "agent-7" });
  assert.equal(read.writers[0].driver, "Agent");
  assert.equal(Object.hasOwn(read.writers[0], "agent"), false, "no client label is stored");
});

test("an edit with an authsu grant the user holds reads back as the person alone, with no actor", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  f.useAuthsu();
  const response = await f.host.fetch(
    new Request("https://pages.invalid/internal/tool", {
      method: "POST",
      headers: {
        authorization: `Bearer ${f.userToken()}`,
        // The client cannot make itself an agent.
        "x-pages-agent": "agent-99",
        "x-pages-actor": "agent-99",
        "x-pages-driver": "Kilo",
      },
      body: JSON.stringify({
        operation: "edit_page",
        arguments: {
          page_id: pageId,
          revision: r0,
          nonce: "authsu-user-edit-1",
          operations: [replace(f.host, "Original", "By the person")],
        },
      }),
    }),
  );
  assert.equal(response.status, 200, await response.clone().text());
  const read = await changesSince(f, r0);
  assert.equal(read.writers.length, 1);
  assert.equal(read.writers[0].principal, owner);
  assert.equal(read.writers[0].driver, "API");
  assert.equal(Object.hasOwn(read.writers[0], "actor"), false, "the person is not an agent");
  assert.equal(Object.hasOwn(read.writers[0], "agent"), false);
});

test("a browser edit reads back with the principal its actor claim names", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  const replica = await browser(t, f, browserIdentity(owner, "Fixture Person"), "b-attributed");
  replica.handle.change((d) => A.updateText(d, ["title"], "From the browser"));
  await until(() => f.host.handle.doc().title === "From the browser");
  const read = await changesSince(f, r0);
  assert.deepEqual(writersOf(read, read.title_written_by), [
    { principal: owner, displayName: "Fixture Person", driver: "Browser", via: "sync" },
  ]);
});

test("a change from before writers were recorded reads as unrecorded, never guessed", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  // A host edit as every host edit was stored before writers: a host actor
  // and no author.
  await f.host.handle.change((d) => A.updateText(d, ["title"], "Old host edit"));
  await f.host.flush();
  const old = A.decodeChange(
    A.getChangesSince(f.host.handle.doc(), await f.host.revisionTable().heads("page", r0, "r0"))[0],
  );
  assert.ok(old.actor.startsWith(f.host.plain.hostActorPrefix));
  assert.ok(!old.author);
  const r1 = await revision(f);
  await tool(
    f,
    "edit_page",
    {
      revision: r1,
      nonce: "after-old",
      operations: [{ op: "set_title", title: "New agent edit" }],
    },
    { agent: "agent-7" },
  );
  const read = await changesSince(f, r0);
  assert.deepEqual(read.writers[0], { recorded: false });
  assert.equal(read.writers[1].actor.id, "agent-7");
  assert.deepEqual(read.title_written_by, [0, 1]);
});

test("nothing a browser sends sets or overrides a host edit's writer", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  const agentEdit = await tool(
    f,
    "edit_page",
    { revision: r0, nonce: "victim", operations: [{ op: "set_title", title: "By the agent" }] },
    { agent: "agent-7" },
  );
  assert.equal(agentEdit.status, 200);
  const victim = A.decodeChange(
    A.getChangesSince(f.host.handle.doc(), await f.host.revisionTable().heads("page", r0, "r0"))[0],
  );
  const writer = victim.author;
  assert.match(writer, /^[0-9a-f]{16}$/);
  const before = structuredClone(f.storage.values);

  // A browser authors a host-prefixed change carrying the agent's writer id
  // and a message that names the agent: refused as the host's actor, and
  // nothing is stored.
  const forgedActor = f.host.plain.hostActorPrefix + "ab".repeat(8);
  const forged = A.change(
    authoredClone(f.host.handle.doc(), forgedActor, writer),
    { message: JSON.stringify({ principal: owner, actor: { id: "agent-7" } }) },
    (d) => A.updateText(d, ["title"], "Forged"),
  );
  const link = socketFor(f.host, browserIdentity(owner, "Forger"), "b-forger");
  const frames = [];
  link.client.onMessage((frame) => frames.push(frame));
  const hello = (changes) => {
    const m = A.decodeSyncMessage(A.generateSyncMessage(A.init(), A.initSyncState())[1]);
    m.changes = changes;
    return A.encodeSyncMessage(m);
  };
  link.client.send({
    t: "sync",
    doc: treeOf(f.documentId),
    m: hello([A.getLastLocalChange(forged)]),
    r: 1,
  });
  await until(() => frames.some((frame) => frame.t === "refused"));
  assert.equal(frames.find((frame) => frame.t === "refused").code, "actor_claimed");
  assert.deepEqual(f.storage.values, before);
  A.free(forged);

  // Under its own actor a browser's change sets the agent's writer id as its
  // author: admitted, claimed by the browser, and attributed to its claim.
  // The author and the message are never read.
  setRole(f, member, "editor");
  const lookalike = "fe".repeat(16);
  const second = socketFor(f.host, browserIdentity(member, "Member"), "b-lookalike");
  const own = A.change(
    authoredClone(f.host.handle.doc(), lookalike, writer),
    { message: JSON.stringify({ principal: owner, actor: { id: "agent-7" } }) },
    (d) => A.updateText(d, ["title"], "Lookalike"),
  );
  const r1 = await revision(f);
  second.client.send({
    t: "sync",
    doc: treeOf(f.documentId),
    m: hello([A.getLastLocalChange(own)]),
    r: 1,
  });
  await until(() => f.host.handle.doc().title === "Lookalike");
  const stored = A.getAllChanges(f.host.handle.doc())
    .map(A.decodeChange)
    .find((change) => change.actor === lookalike);
  assert.equal(stored.author, writer, "the browser's author reached history");
  A.free(own);
  const read = await changesSince(f, r1);
  assert.deepEqual(writersOf(read, read.title_written_by), [
    { principal: member, displayName: "Member", driver: "Browser", via: "sync" },
  ]);
  // And the agent's edit keeps its writer.
  const all = await changesSince(f, r0);
  assert.deepEqual(
    writersOf(all, all.title_written_by).map((w) => w.actor?.id ?? w.principal),
    ["agent-7", member],
  );
});

test("a retry under the same nonce replays its first attempt and writer; another agent's is a different request", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  const args = { revision: r0, nonce: "retry-1", operations: [{ op: "set_title", title: "Once" }] };
  const first = await tool(f, "edit_page", args, { agent: "agent-7" });
  assert.equal(first.status, 200);
  const heads = A.getHeads(f.host.handle.doc());
  // The same agent retrying replays the first receipt and writes nothing.
  for (let n = 0; n < 3; n++) {
    const replay = await tool(f, "edit_page", args, { agent: "agent-7" });
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body, first.body);
  }
  assert.deepEqual(A.getHeads(f.host.handle.doc()), heads, "nothing new was written");
  const read = await changesSince(f, r0);
  assert.deepEqual(
    read.writers.map((w) => w.actor),
    [{ id: "agent-7" }],
  );
  assert.equal((await f.storage.list({ prefix: WRITER_PREFIX })).size, 1);
  // The (person, agent) pair is part of the request: another agent of the same
  // person, or the person alone, reusing the nonce conflicts rather than
  // replaying an edit it never made.
  for (const other of [{ agent: "agent-8" }, {}]) {
    const stolen = await tool(f, "edit_page", args, other);
    assert.equal(stolen.status, 409, JSON.stringify(other));
    assert.equal(stolen.body.code, "nonce_conflict");
  }
  // Another request under the nonce still conflicts.
  const changed = await tool(
    f,
    "edit_page",
    { ...args, operations: [{ op: "set_title", title: "Twice" }] },
    { agent: "agent-7" },
  );
  assert.equal(changed.status, 409);
  assert.equal(changed.body.code, "nonce_conflict");
});

test("an edit's journal fingerprint is the one main computes for the same request", async (t) => {
  const f = await fixture(t);
  const args = {
    revision: await revision(f),
    nonce: "same-digest",
    operations: [{ op: "set_title", title: "Digest" }],
  };
  assert.equal((await tool(f, "edit_page", args)).status, 200);
  const entry = await f.storage.get(
    await operationKey({ nonce: "same-digest" }, { principal: owner }, "page"),
  );
  // main: fingerprint(operation, arguments, identity). For a person acting
  // alone the digest is the one main computes, whatever label the request had.
  assert.equal(
    entry.fingerprint,
    await fingerprint("edit_page", { page_id: pageId, ...args }, { principal: owner }),
  );
  // An agent's request adds the agent to it.
  const acting = { principal: owner, actor: { id: "agent-7" } };
  assert.notEqual(
    await fingerprint("edit_page", { page_id: pageId, ...args }, acting),
    entry.fingerprint,
  );
  assert.match(entry.writer, /^[0-9a-f]{16}$/);
});

test("an edit that changes nothing stores no writer record", async (t) => {
  const f = await fixture(t);
  const title = f.host.handle.doc().title;
  for (let n = 0; n < 50; n++) {
    const response = await tool(
      f,
      "edit_page",
      {
        revision: await revision(f),
        nonce: `no-op-${n}`,
        operations: [{ op: "set_title", title }],
      },
      { agent: `agent-${n}` },
    );
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const entry = await f.storage.get(
      await operationKey({ nonce: `no-op-${n}` }, { principal: owner }, "page"),
    );
    assert.equal(entry.writer, undefined);
  }
  assert.equal((await f.storage.list({ prefix: WRITER_PREFIX })).size, 0);
});

test("a browser change that replaces the blocks map is attributed to every block it removes", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  const replica = await browser(t, f, browserIdentity(owner, "Replacer"), "b-replace");
  replica.handle.change((d) => {
    d.blocks = {};
  });
  await until(() => Object.keys(f.host.handle.doc().blocks).length === 0);
  const read = await changesSince(f, r0);
  assert.ok(read.changes.length > 0);
  assert.ok(read.changes.every((change) => change.change === "deleted"));
  for (const change of read.changes)
    assert.deepEqual(writersOf(read, change.written_by), [
      { principal: owner, displayName: "Replacer", driver: "Browser", via: "sync" },
    ]);
});

test("an edit whose history append failed keeps its writer when its retry replays it", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  const args = {
    revision: r0,
    nonce: "pending",
    operations: [{ op: "set_title", title: "Pending" }],
  };
  let failures = 2;
  const puts = [];
  const put = f.storage.put.bind(f.storage);
  t.mock.method(f.storage, "put", async (key, value) => {
    puts.push(typeof key === "object" ? Object.keys(key) : [key]);
    if (
      failures > 0 &&
      typeof key === "object" &&
      Object.keys(key).some((k) => k.startsWith("plain/sync/"))
    ) {
      failures--;
      throw Error("history append failed");
    }
    return put(key, value);
  });
  const first = await tool(f, "edit_page", args, { agent: "agent-7" });
  assert.equal(first.status, 500);
  const entry = await f.storage.get(
    await operationKey({ nonce: "pending" }, { principal: owner }, "page"),
  );
  assert.equal(entry.pending, true);
  // The record went in the one put that stored the entry holding the change
  // bytes, and in no other.
  const pendingKey = await operationKey({ nonce: "pending" }, { principal: owner }, "page");
  const withRecord = puts.filter((keys) => keys.includes(WRITER_PREFIX + entry.writer));
  assert.equal(withRecord.length, 1);
  assert.ok(withRecord[0].includes(pendingKey), JSON.stringify(withRecord));
  assert.ok(await f.storage.get(WRITER_PREFIX + entry.writer));
  // The journaled change bytes carry the author.
  assert.deepEqual(
    entry.changes.map((bytes) => A.decodeChange(bytes).author),
    [entry.writer],
  );
  const retry = await tool(f, "edit_page", args, { agent: "agent-7" });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  // A restarted host reads the same writer.
  await f.host.plain.close();
  f.host = f.page();
  await f.host.ready;
  await f.host.documentReady();
  const read = await changesSince(f, r0);
  assert.deepEqual(writersOf(read, read.title_written_by)[0].actor, { id: "agent-7" });
});

test("startup recovery of a pending edit applies its journaled bytes with their author", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  let failures = 2;
  const put = f.storage.put.bind(f.storage);
  t.mock.method(f.storage, "put", async (key, value) => {
    if (
      failures > 0 &&
      typeof key === "object" &&
      Object.keys(key).some((k) => k.startsWith("plain/sync/"))
    ) {
      failures--;
      throw Error("history append failed");
    }
    return put(key, value);
  });
  const first = await tool(
    f,
    "edit_page",
    { revision: r0, nonce: "recovered", operations: [{ op: "set_title", title: "Recovered" }] },
    { agent: "agent-7" },
  );
  assert.equal(first.status, 500);
  const entry = await f.storage.get(
    await operationKey({ nonce: "recovered" }, { principal: owner }, "page"),
  );
  assert.equal(entry.pending, true);
  // A new host replays the pending entry at startup, with no retry.
  await f.host.plain.close();
  f.host = f.page();
  await f.host.ready;
  await f.host.documentReady();
  assert.equal(f.host.handle.doc().title, "Recovered");
  const applied = A.getAllChanges(f.host.handle.doc())
    .map(A.decodeChange)
    .find((change) => change.hash === A.decodeChange(entry.changes[0]).hash);
  assert.equal(applied.author, entry.writer);
  const read = await changesSince(f, r0);
  assert.deepEqual(writersOf(read, read.title_written_by)[0].actor, { id: "agent-7" });
});

/** `change` (one change chunk) as a compressed change chunk: the same magic
 * and checksum, chunk type 2 and the deflated body. */
function compressedChange(change) {
  let at = 9,
    length = 0,
    shift = 0;
  for (;;) {
    const byte = change[at++];
    length |= (byte & 0x7f) << shift;
    if (!(byte & 0x80)) break;
    shift += 7;
  }
  const body = deflateRawSync(change.slice(at, at + length));
  const uleb = [];
  let n = body.length;
  do {
    let byte = n & 0x7f;
    n >>>= 7;
    if (n) byte |= 0x80;
    uleb.push(byte);
  } while (n);
  return new Uint8Array([...change.slice(0, 8), 2, ...uleb, ...body]);
}

test("a forged host change is refused however a browser packs it", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  assert.equal(
    (
      await tool(
        f,
        "edit_page",
        { revision: r0, nonce: "victim-packed", operations: [{ op: "set_title", title: "Agent" }] },
        { agent: "agent-7" },
      )
    ).status,
    200,
  );
  await f.host.flush();
  const base = await f.host.revisionTable().heads("page", r0, "r0");
  const writer = A.decodeChange(A.getChangesSince(f.host.handle.doc(), base)[0]).author;
  assert.match(writer, /^[0-9a-f]{16}$/);
  const forged = A.change(
    authoredClone(f.host.handle.doc(), f.host.plain.hostActorPrefix + "ef".repeat(8), writer),
    (d) => A.updateText(d, ["title"], "Forged and packed ".repeat(20)),
  );
  t.after(() => A.free(forged));
  const change = A.getChangesSince(forged, A.getHeads(f.host.handle.doc()))[0];
  const packs = {
    "whole-document snapshot": A.save(forged),
    bundle: A.getBackend(forged).saveBundle(A.getHeads(forged)),
    "compressed change": compressedChange(change),
  };
  // Each packing really carries the forged change: plain Automerge loads it.
  for (const [name, bytes] of Object.entries(packs)) {
    const loaded = A.loadIncremental(A.clone(f.host.handle.doc()), bytes);
    assert.ok(A.hasHeads(loaded, A.getHeads(forged)), name);
    A.free(loaded);
  }
  const before = structuredClone(f.storage.values);
  const heads = A.getHeads(f.host.handle.doc());
  for (const [name, bytes] of Object.entries(packs)) {
    const link = socketFor(f.host, browserIdentity(owner, "Packer"), `b-pack-${name.length}`);
    const frames = [];
    link.client.onMessage((frame) => frames.push(frame));
    const m = A.decodeSyncMessage(A.generateSyncMessage(A.init(), A.initSyncState())[1]);
    m.changes = [bytes];
    link.client.send({ t: "sync", doc: treeOf(f.documentId), m: A.encodeSyncMessage(m), r: 1 });
    await until(() => frames.some((frame) => frame.t === "refused"));
    assert.equal(frames.find((frame) => frame.t === "refused").code, "actor_claimed", name);
    assert.deepEqual(A.getHeads(f.host.handle.doc()), heads, name);
    assert.deepEqual(f.storage.values, before, `${name}: durable history is unchanged`);
  }
});

test("authors survive the host's own compaction and a restart from the compacted snapshot", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  const base = await f.host.revisionTable().heads("page", r0, "r0");
  const tree = treeOf(f.documentId);
  const store = f.host.plain.host.store;
  // More edits than COMPACT_MAX_CHUNKS (256) chunks: SyncHost compacts on
  // its own after an append, as it does in production.
  const agents = ["agent-7", "agent-8"];
  for (let n = 0; n < 260; n++) {
    const response = await tool(
      f,
      "edit_page",
      {
        revision: await revision(f),
        nonce: `compact-${n}`,
        operations: [{ op: "set_title", title: `Compacted ${n}` }],
      },
      { agent: agents[n % 2] },
    );
    assert.equal(response.status, 200, JSON.stringify(response.body));
  }
  await f.host.flush();
  assert.ok(f.host.plain.host.stats.compactions > 0, "the host compacted");
  assert.ok(store.manifest(tree).snapshot, "history is a snapshot");
  assert.ok(store.manifest(tree).chunks.length < 256);
  const before = A.getChangesSince(f.host.handle.doc(), base).map(A.decodeChange);
  assert.equal(before.length, 260);
  const authorByHash = new Map(before.map((change) => [change.hash, change.author]));
  assert.equal(new Set(authorByHash.values()).size, 2);

  // A new host loads the compacted snapshot (and any later chunks) from storage.
  await f.host.plain.close();
  f.host = f.page();
  await f.host.ready;
  await f.host.documentReady();
  const after = A.getChangesSince(f.host.handle.doc(), base).map(A.decodeChange);
  assert.deepEqual(
    after.map((change) => change.hash).sort(),
    [...authorByHash.keys()].sort(),
    "the same changes, by hash",
  );
  for (const change of after) {
    assert.equal(change.author, authorByHash.get(change.hash));
    assert.ok(await f.storage.get(WRITER_PREFIX + change.author));
  }
  const read = await changesSince(f, r0);
  assert.equal(read.attribution, "block");
  assert.deepEqual(
    writersOf(read, read.title_written_by).map((writer) => writer.actor.id),
    agents,
  );
});

test("concurrent mutations by one writer from the same heads get distinct actors naming that writer", async (t) => {
  const f = await fixture(t);
  const host = f.host;
  const heads = A.getHeads(host.handle.doc());
  const base = await revision(f);
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const built = [];
  const identity = {
    principal: owner,
    displayName: "Fixture",
    driver: "Agent",
    actor: { id: "agent-7" },
  };
  const mutate = (field) =>
    documentMutation({
      storage: f.storage,
      handle: host.handle,
      hostActorPrefix: host.plain.hostActorPrefix,
      operation: "edit_page",
      args: { revision: base, nonce: `concurrent-${field}` },
      identity,
      apply: (doc) => {
        built.push(field);
        doc[field] = true;
      },
      flush: async () => {
        await gate;
        await host.flush();
      },
    });
  const runs = ["a", "b", "c", "d"].map(mutate);
  await until(() => built.length === 4);
  release();
  await Promise.all(runs);
  const changes = A.getChangesSince(host.handle.doc(), heads).map(A.decodeChange);
  assert.equal(changes.length, 4);
  assert.equal(new Set(changes.map((c) => c.actor)).size, 4);
  // Main's actor shape: the host prefix and 8 random bytes.
  assert.ok(
    changes.every((c) => c.actor.startsWith(host.plain.hostActorPrefix) && c.actor.length === 32),
  );
  const ids = changes.map((c) => c.author);
  assert.equal(new Set(ids).size, 1);
  assert.match(ids[0], /^[0-9a-f]{16}$/);
  assert.ok(changes.every((c) => c.seq === 1));
  for (const field of ["a", "b", "c", "d"]) assert.equal(host.handle.doc()[field], true);
});

test("a removed member's past edits stay attributed to them", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  setRole(f, member, "editor");
  const edit = await tool(
    f,
    "edit_page",
    { revision: r0, nonce: "member-edit", operations: [replace(f.host, "Original", "Member")] },
    { who: "member", agent: "agent-helper" },
  );
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  const replica = await browser(t, f, browserIdentity(member, "Member"), "b-removed");
  replica.handle.change((d) => A.updateText(d, ["title"], "Member title"));
  await until(() => f.host.handle.doc().title === "Member title");
  setRole(f, member, null);
  await until(() => replica.link.client.closed);
  const read = await changesSince(f, r0);
  assert.deepEqual(
    read.changes.flatMap((change) => writersOf(read, change.written_by)).map((w) => w.principal),
    read.changes.map(() => member),
  );
  assert.equal(writersOf(read, read.changes[0].written_by)[0].actor.id, "agent-helper");
  assert.deepEqual(writersOf(read, read.title_written_by), [
    { principal: member, displayName: "Member", driver: "Browser", via: "sync" },
  ]);
});

test("the writers table counts toward max_bytes, and a delta that doesn't fit is refused whole", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  for (let n = 0; n < 20; n++) {
    const response = await tool(
      f,
      "edit_page",
      {
        revision: await revision(f),
        nonce: `many-${n}`,
        operations: [{ op: "set_title", title: `T${n}` }],
      },
      { agent: `agent-${n}-${"m".repeat(120)}` },
    );
    assert.equal(response.status, 200);
  }
  const fits = await changesSince(f, r0);
  assert.equal(fits.writers.length, 20);
  const tight = await tool(f, "read_page_changes", {
    since_revision: r0,
    comments: "none",
    max_bytes: 4096,
  });
  assert.equal(tight.status, 413);
  assert.equal(tight.body.code, "changes_budget_exceeded");
  assert.equal(tight.body.writers, undefined);
});
