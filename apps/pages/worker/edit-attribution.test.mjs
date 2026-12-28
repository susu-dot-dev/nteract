import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { deflateRawSync } from "node:zlib";
import { generateAutomergeUrl, interpretAsDocumentId } from "../shared/automerge-url.ts";
import { createAuthsuFixture } from "../scripts/fixtures/local-authsu.mjs";
import { startLocalAuthsu, APP_CLIENT_SECRET } from "../scripts/fixtures/local-authsu.mjs";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { withoutClientLabels } from "./authsu-config.ts";
import { nodeAddresses } from "../model/addresses.ts";
import { createPageData, initializePage } from "../model/page.ts";
import { BUILD_FEATURES } from "../model/schema-features.ts";
import { SyncClient } from "../sync/client.ts";
import { DocStore, MemoryByteStore } from "../sync/doc-store.ts";
import { decodeFrame, encodeFrame, framePipe } from "../sync/wire.ts";
import { proposeAccessUpdate } from "./access.ts";
import { WRITER_PREFIX } from "./host-writers.ts";
import { Page } from "./index.ts";
import { ActiveNodes } from "./active-nodes.ts";
import { documentMutation, fingerprint, operationKey } from "./mutations.ts";
import { readRevision } from "./operation-journal.ts";
import { HOST_SENDER_ID, treeOf } from "./plain-sync.ts";
import { browserSession, SESSION_SECRET } from "./browser-session-fixture.mjs";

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

async function fixture(t) {
  const auth = createAuthsuFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  const storage = new Storage();
  const env = {
    ...auth.env,
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET,
    // The storage snapshots hold the edit path's own writes, without search.
    PAGES_SEARCH_INDEX: "false",
    CATALOGS: { getByName: () => ({ fetch: async () => Response.json({ ok: true }) }) },
  };
  const tokens = { owner: auth.token(), member: auth.token({ userId: "member-user" }) };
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
  const session = await browserSession(env, owner, { origin: "https://pages.invalid" });
  const registered = await host.fetch(
    new Request("https://pages.invalid/internal/register", {
      method: "POST",
      headers: session,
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
  return { auth, storage, env, tokens, page, host, documentId };
}

/** One /internal/tool call. `agentId` mints a verified authsu agent token;
 * `headers` can carry extra client claims to verify they are ignored. */
async function tool(
  f,
  operation,
  args,
  { who = "owner", agentId, token, headers = {}, host = f.host } = {},
) {
  const bearer =
    token ??
    (agentId
      ? f.auth.token({
          ...(who === "member" && { userId: "member-user" }),
          agentId,
        })
      : f.tokens[who]);
  const response = await host.fetch(
    new Request("https://pages.invalid/internal/tool", {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        ...headers,
      },
      body: JSON.stringify({ operation, arguments: { page_id: pageId, ...args } }),
    }),
  );
  return { status: response.status, body: await response.json() };
}

const revision = (f, host = f.host) =>
  readRevision(f.storage, "page", A.getHeads(host.handle.doc()));
const block = (host) =>
  nodeAddresses(host.handle.doc(), Object.keys(host.handle.doc().blocks)[0])[0];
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

test("recent node edits reach both reads through real sync and tools, then expire without disconnecting", async (t) => {
  const f = await fixture(t);
  let now = 100_000;
  f.host.activeNodes = new ActiveNodes(() => now);
  const baseline = await tool(f, "read_page", { comments: "none" });
  assert.equal(baseline.body.active_nodes, undefined);
  const id = baseline.body.outline.entries[0].node_id;
  const replica = await browser(t, f, browserIdentity(owner, "Writer"), "b-active");
  const blockId = Object.keys(replica.handle.doc().blocks)[0];
  replica.handle.change((d) => A.splice(d, ["blocks", blockId, "richText"], 1, 0, "Human "));
  await until(() => f.host.handle.doc().blocks[blockId].richText.includes("Human"));
  now += 4000;
  const read = await tool(f, "read_page", { include_content: false });
  assert.deepEqual(read.body.active_nodes, [
    { node_id: id, seconds_since_edit: 4, author_kind: "human" },
  ]);
  const delta = await changesSince(f, baseline.body.revision);
  assert.deepEqual(delta.active_nodes, read.body.active_nodes);
  const caughtUp = await changesSince(f, read.body.revision);
  assert.deepEqual(caughtUp.changes, []);
  assert.deepEqual(caughtUp.active_nodes, read.body.active_nodes);
  const editArgs = {
    revision: read.body.revision,
    nonce: "active-agent",
    operations: [replace(f.host, "Original", "Revised")],
  };
  assert.equal((await tool(f, "edit_page", editArgs)).status, 200);
  const both = (await tool(f, "read_page", { comments: "none" })).body;
  assert.deepEqual(
    both.active_nodes.map((n) => n.author_kind),
    ["agent", "human"],
  );
  now += 30_000;
  // Exact retries, unchanged reads and an open sync connection are not edits.
  assert.equal((await tool(f, "edit_page", editArgs)).status, 200);
  assert.equal((await tool(f, "read_page", { comments: "none" })).body.active_nodes, undefined);
  assert.equal((await changesSince(f, baseline.body.revision)).active_nodes, undefined);
  const restarted = f.page();
  assert.equal(
    (await tool(f, "read_page", { comments: "none" }, { host: restarted })).body.active_nodes,
    undefined,
  );
});

test("a Page host records recent node edits unless PAGES_ACTIVE_NODES turns them off", async (t) => {
  const f = await fixture(t);
  await tool(f, "read_page", { comments: "none" });
  assert.equal(f.host.activeNodes instanceof ActiveNodes, true, "on by default");
  for (const [value, on] of [
    ["true", true],
    [" True ", true],
    ["1", true],
    [1, true],
    [true, true],
    ["", true],
    [null, true],
    ["false", false],
    [" False ", false],
    [false, false],
    ["0", false],
    [0, false],
    ["off", false],
    ["flase", false],
  ]) {
    f.env.PAGES_ACTIVE_NODES = value;
    const host = f.page();
    await tool(f, "read_page", { comments: "none" }, { host });
    assert.equal(host.activeNodes instanceof ActiveNodes, on, JSON.stringify(value));
  }
});

test("agent edits read back with their verified actors", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  const edit = async (agentId, operations, nonce) => {
    const response = await tool(
      f,
      "edit_page",
      { revision: await revision(f), nonce, operations },
      { agentId },
    );
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body.revision;
  };
  const r1 = await edit("agent-1", [replace(f.host, "Original", "First")], "edit-1");
  let read = await changesSince(f, r0);
  assert.equal(read.attribution, "block");
  const writer = (agentId) => ({
    principal: owner,
    displayName: read.writers[0].displayName,
    driver: "Agent",
    actor: { id: `agent:authsu:${agentId}` },
    via: "tool",
  });
  assert.equal(typeof read.writers[0].displayName, "string");
  // The stored change has main's actor shape and the writer id as its author.
  const stored = A.getChangesSince(
    f.host.handle.doc(),
    await f.host.revisionTable().heads("page", r0, "r0"),
  ).map(A.decodeChange);
  assert.equal(stored.length, 1);
  assert.ok(stored[0].actor.startsWith(f.host.plain.hostActorPrefix));
  assert.equal(stored[0].actor.length, 32);
  assert.ok(await f.storage.get(WRITER_PREFIX + stored[0].author));
  assert.deepEqual(read.writers, [writer("agent-1")]);
  assert.ok(read.changes.length > 0);
  for (const change of read.changes) assert.deepEqual(change.written_by, [0]);

  const r2 = await edit("agent-2", [{ op: "set_title", title: "Renamed" }], "edit-2");
  read = await changesSince(f, r1);
  assert.equal(read.title_changed, true);
  assert.deepEqual(writersOf(read, read.title_written_by), [writer("agent-2")]);
  assert.deepEqual(read.changes, []);

  await edit(undefined, [replace(f.host, "First", "Third")], "edit-3");
  read = await changesSince(f, r2);
  assert.deepEqual(read.writers, [writer(f.auth.agentId)]);
  for (const change of read.changes) assert.deepEqual(change.written_by, [0]);

  // Over the three edits a block names both of its writers, the title its own.
  read = await changesSince(f, r0);
  t.diagnostic(JSON.stringify(read));
  assert.equal(read.writers.length, 3);
  for (const change of read.changes)
    assert.deepEqual(writersOf(read, change.written_by), [
      writer("agent-1"),
      writer(f.auth.agentId),
    ]);
  assert.deepEqual(writersOf(read, read.title_written_by), [writer("agent-2")]);
  // One record per distinct writer, under plain/ so a purge removes them.
  assert.equal((await f.storage.list({ prefix: WRITER_PREFIX })).size, 3);
});

// authsu deployments attribute an agent only by the actor authsu verified.
// The person is the one the API-key fixture names, under its principal
// namespace, so this Page's owner is reached by an authsu agent token.
async function authsuHost(t, f) {
  const origin = "https://pages.invalid";
  const authsu = await startLocalAuthsu({ appOrigin: origin, appClientSecret: APP_CLIENT_SECRET });
  t.after(() => authsu.close());
  Object.assign(f.env, {
    DB: sqliteD1(t).open(),
    PAGES_AUTHSU_URL: authsu.origin,
    PAGES_AUTHSU_CLIENT_SECRET: APP_CLIENT_SECRET,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    PAGES_AUTHSU_PRINCIPAL_NAMESPACE: "user:anaconda-fixture",
  });
  const token = (agentId) =>
    authsu.appToken(
      { id: "fixture-user", name: "Fixture Person" },
      { resource: origin, scope: "pages:read pages:write", ...(agentId && { agentId }) },
    ).token;
  return { authsu, token };
}

// The runtime's own fetch, before any test replaces it.
const realFetch = globalThis.fetch;

const CLAIMS = {
  "x-pages-driver": "Kilo",
  "x-pages-agent": "release agent",
  "x-pages-agent-icon": "mic",
  "x-pages-client": "kilo-cli/1.4.2",
  "x-pages-model": "m-1",
  "x-pages-internal-request-agent": encodeURIComponent(
    JSON.stringify({ name: "Rel", model: "m-1", id: "agent-99" }),
  ),
};

test("on authsu an edit is attributed to the verified actor only, whatever the client claims", async (t) => {
  const f = await fixture(t);
  const a = await authsuHost(t, f);
  // The fixture's fetch answers only its API-key lookup; authsu is a loopback
  // server, so its calls go to the real network stack.
  const loopback = a.authsu.origin;
  t.mock.method(globalThis, "fetch", (url, init) =>
    String(url?.url ?? url).startsWith(loopback) ? realFetch(url, init) : f.auth.fetch(url, init),
  );
  const r0 = await revision(f);
  // What the gateway sends a host: the claims removed on authsu, so a host
  // never sees them. Sent straight to the host here, they must still not
  // attribute (the host re-authenticates and ignores them too).
  const send = async (token, nonce, operations, request = {}) => {
    const incoming = new Request(`https://pages.invalid/internal/tool${request.query ?? ""}`, {
      method: "POST",
      headers: { ...(request.headers ?? { authorization: `Bearer ${token}` }), ...CLAIMS },
      body: JSON.stringify({
        operation: "edit_page",
        arguments: { page_id: pageId, revision: request.revision, nonce, operations },
      }),
    });
    const response = await f.host.fetch(withoutClientLabels(incoming, f.env));
    return { status: response.status, body: await response.json() };
  };
  const agentEdit = await send(
    a.token("agent-7"),
    "authsu-agent",
    [replace(f.host, "Original", "By an agent")],
    { revision: r0, query: "?agent=release&driver=Kilo" },
  );
  assert.equal(agentEdit.status, 200, JSON.stringify(agentEdit.body));
  const r1 = agentEdit.body.revision;
  const actorless = await send(a.token(), "authsu-actorless", [], { revision: r1 });
  assert.equal(actorless.status, 401);
  assert.equal(actorless.body.code, "oauth_invalid_token");
  const personSession = await browserSession(f.env, owner, { origin: "https://pages.invalid" });
  const personEdit = await send(
    null,
    "authsu-person",
    [replace(f.host, "By an agent", "By the person")],
    { revision: r1, query: "?agent=release&driver=Kilo", headers: personSession },
  );
  assert.equal(personEdit.status, 200, JSON.stringify(personEdit.body));
  // Read back through the agent token. The Page names each writer once.
  const read = await changesSince(f, r0, { token: a.token("agent-7") });
  assert.equal(read.writers.length, 2);
  const [byAgent, byPerson] = read.writers;
  assert.equal(byAgent.principal, owner);
  assert.deepEqual(byAgent.actor, { id: "agent:authsu:agent-7" });
  assert.equal(byAgent.driver, "Agent");
  assert.equal(byPerson.principal, owner);
  assert.equal(byPerson.driver, "Browser");
  assert.equal("actor" in byPerson, false, "the browser session names the person alone");
  for (const writer of read.writers) {
    // The writer record holds the person, the host's label and the verified
    // actor, and none of what the client claimed.
    assert.equal("agent" in writer, false, JSON.stringify(writer));
    assert.ok(!JSON.stringify(writer).match(/release agent|Rel|kilo-cli|agent-99|m-1|mic|Kilo/));
  }
});

test("a browser edit reads back with the principal its actor claim names", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  const replica = await browser(t, f, browserIdentity(owner, "Fixture Person"), "b-attributed");
  replica.handle.change((d) => A.updateText(d, ["title"], "From the browser"));
  await until(() => f.host.handle.doc().title === "From the browser");
  const read = await changesSince(f, r0);
  assert.deepEqual(writersOf(read, read.title_written_by), [
    { principal: owner, displayName: "", driver: "Browser", via: "sync" },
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
    { agentId: "agent-1" },
  );
  const read = await changesSince(f, r0);
  assert.deepEqual(read.writers[0], { recorded: false });
  assert.equal(read.writers[1].actor.id, "agent:authsu:agent-1");
  assert.deepEqual(read.title_written_by, [0, 1]);
});

test("nothing a browser sends sets or overrides a host edit's writer", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  const agentEdit = await tool(
    f,
    "edit_page",
    { revision: r0, nonce: "victim", operations: [{ op: "set_title", title: "By the agent" }] },
    { agentId: "agent-1" },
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
    { message: JSON.stringify({ principal: owner, agent: { name: "Rel" } }) },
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
    { message: JSON.stringify({ principal: owner, agent: { name: "Rel" } }) },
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
    { principal: member, displayName: "", driver: "Browser", via: "sync" },
  ]);
  // And the agent's edit keeps its writer.
  const all = await changesSince(f, r0);
  assert.deepEqual(
    writersOf(all, all.title_written_by).map((w) => w.actor?.id ?? w.principal),
    ["agent:authsu:agent-1", member],
  );
});

test("a retry under the same nonce replays its first attempt and writer, whatever client labels it carries", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  const args = { revision: r0, nonce: "retry-1", operations: [{ op: "set_title", title: "Once" }] };
  const first = await tool(f, "edit_page", args, {
    agentId: "agent-1",
    headers: { "x-pages-driver": "Kilo", "x-pages-agent": "Rel" },
  });
  assert.equal(first.status, 200);
  const heads = A.getHeads(f.host.handle.doc());
  // Client labels are ignored, so every retry by the same verified actor replays
  // the first receipt and writes nothing.
  for (const headers of [
    { "x-pages-driver": "Kilo", "x-pages-agent": "Rel" },
    { "x-pages-driver": "Codex", "x-pages-agent": "Other" },
    {},
  ]) {
    const replay = await tool(f, "edit_page", args, { agentId: "agent-1", headers });
    assert.equal(replay.status, 200, JSON.stringify(headers));
    assert.deepEqual(replay.body, first.body);
  }
  assert.deepEqual(A.getHeads(f.host.handle.doc()), heads, "nothing new was written");
  const read = await changesSince(f, r0);
  assert.deepEqual(
    read.writers.map((w) => w.actor),
    [{ id: "agent:authsu:agent-1" }],
  );
  assert.equal((await f.storage.list({ prefix: WRITER_PREFIX })).size, 1);
  // Another request under the nonce still conflicts.
  const changed = await tool(
    f,
    "edit_page",
    {
      ...args,
      operations: [{ op: "set_title", title: "Twice" }],
    },
    { agentId: "agent-1" },
  );
  assert.equal(changed.status, 409);
  assert.equal(changed.body.code, "nonce_conflict");
});

test("an edit's journal fingerprint covers the request and verified actor", async (t) => {
  const f = await fixture(t);
  const args = {
    revision: await revision(f),
    nonce: "same-digest",
    operations: [{ op: "set_title", title: "Digest" }],
  };
  assert.equal((await tool(f, "edit_page", args, { agentId: "agent-1" })).status, 200);
  const entry = await f.storage.get(
    await operationKey({ nonce: "same-digest" }, { principal: owner }, "page"),
  );
  assert.equal(
    entry.fingerprint,
    await fingerprint(
      "edit_page",
      { page_id: pageId, ...args },
      { principal: owner, driver: "Agent", actor: { id: "agent:authsu:agent-1" } },
    ),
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
      { agentId: `agent-${n}` },
    );
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const entry = await f.storage.get(
      await operationKey({ nonce: `no-op-${n}` }, { principal: owner }, "page"),
    );
    assert.equal(entry.writer, undefined);
  }
  assert.equal((await f.storage.list({ prefix: WRITER_PREFIX })).size, 0);
});

test("tool edit broadcasts only new hashes, never a no-op or a replayed frontier", async (t) => {
  const f = await fixture(t);
  const events = [];
  t.mock.method(f.host.handle, "broadcast", (event) => {
    if (event.kind === "tool-edit") events.push(event);
  });
  const before = A.clone(f.host.handle.doc());
  const concurrent = A.change(A.clone(before), (draft) => {
    draft.concurrent = true;
  });
  const base = await revision(f);
  const args = {
    revision: base,
    nonce: "broadcast-once",
    operations: [{ op: "set_title", title: "Written" }],
  };
  assert.equal((await tool(f, "edit_page", args)).status, 200);
  const hashes = A.getChangesSince(f.host.handle.doc(), A.getHeads(before)).map(
    (bytes) => A.decodeChange(bytes).hash,
  );
  assert.equal(hashes.length, 1);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].heads, hashes);
  assert.equal(events[0].change_hashes, true);
  await f.host.handle.update((doc) => A.applyChanges(doc, A.getChanges(before, concurrent))[0]);
  assert.equal(A.getHeads(f.host.handle.doc()).length, 2);
  assert.equal((await tool(f, "edit_page", args)).status, 200);
  const noop = {
    revision: await revision(f),
    nonce: "broadcast-noop",
    operations: [{ op: "set_title", title: "Written" }],
  };
  assert.equal((await tool(f, "edit_page", noop)).status, 200);
  assert.equal(events.length, 1);
  A.free(before);
  A.free(concurrent);
});

test("a failed completion barrier emits no hint, and a completed retry emits none", async (t) => {
  const f = await fixture(t);
  const events = [];
  t.mock.method(f.host.handle, "broadcast", (event) => {
    if (event.kind === "tool-edit") events.push(event);
  });
  const put = f.storage.put.bind(f.storage);
  const sync = f.storage.sync.bind(f.storage);
  let failBarrier = false;
  t.mock.method(f.storage, "put", async (key, value) => {
    await put(key, value);
    if (typeof key === "string" && value?.pending === false) failBarrier = true;
  });
  t.mock.method(f.storage, "sync", async () => {
    if (failBarrier) {
      failBarrier = false;
      throw new Error("completion barrier failed");
    }
    await sync();
  });
  const args = {
    revision: await revision(f),
    nonce: "barrier",
    operations: [{ op: "set_title", title: "Durable" }],
  };
  assert.equal((await tool(f, "edit_page", args)).status, 500);
  assert.equal(events.length, 0);
  assert.equal((await tool(f, "edit_page", args)).status, 200);
  assert.equal(events.length, 0);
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
      { principal: owner, displayName: "", driver: "Browser", via: "sync" },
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
  const events = [];
  t.mock.method(f.host.handle, "broadcast", (event) => {
    if (event.kind === "tool-edit") events.push(event);
  });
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
  const first = await tool(f, "edit_page", args, { agentId: "agent-1" });
  assert.equal(first.status, 500);
  assert.equal(events.length, 0);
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
  const retry = await tool(f, "edit_page", args, { agentId: "agent-1" });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.deepEqual(
    events.map((event) => event.heads),
    [entry.changes.map((bytes) => A.decodeChange(bytes).hash)],
  );
  assert.equal(events[0].change_hashes, true);
  // A restarted host reads the same writer.
  await f.host.plain.close();
  f.host = f.page();
  await f.host.ready;
  await f.host.documentReady();
  const read = await changesSince(f, r0);
  assert.deepEqual(writersOf(read, read.title_written_by)[0].actor, {
    id: "agent:authsu:agent-1",
  });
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
    { agentId: "agent-1" },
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
  assert.deepEqual(writersOf(read, read.title_written_by)[0].actor, {
    id: "agent:authsu:agent-1",
  });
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
        { agentId: "agent-1" },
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
  const agents = ["agent-1", "agent-2"];
  for (let n = 0; n < 260; n++) {
    const response = await tool(
      f,
      "edit_page",
      {
        revision: await revision(f),
        nonce: `compact-${n}`,
        operations: [{ op: "set_title", title: `Compacted ${n}` }],
      },
      { agentId: agents[n % 2] },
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
    writersOf(read, read.title_written_by).map((writer) => writer.actor),
    agents.map((id) => ({ id: `agent:authsu:${id}` })),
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
  const notified = new Map();
  const identity = {
    principal: owner,
    displayName: "Fixture",
    driver: "Agent",
    actor: { id: "agent:authsu:agent-1" },
  };
  const mutate = (field) =>
    documentMutation({
      storage: f.storage,
      handle: host.handle,
      hostActorPrefix: host.plain.hostActorPrefix,
      operation: "edit_page",
      args: { revision: base, nonce: `concurrent-${field}` },
      identity,
      onChangeHashes: (hashes) => notified.set(field, hashes),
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
  assert.equal(notified.size, 4);
  assert.deepEqual(
    [...notified.values()].flat().sort(),
    changes.map((change) => change.hash).sort(),
  );
  assert.ok(
    [...notified.values()].every((hashes) => hashes.length === 1 && !heads.includes(hashes[0])),
  );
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
    { who: "member", agentId: "agent-helper" },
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
  assert.equal(
    writersOf(read, read.changes[0].written_by)[0].actor.id,
    "agent:authsu:agent-helper",
  );
  assert.deepEqual(writersOf(read, read.title_written_by), [
    { principal: member, displayName: "", driver: "Browser", via: "sync" },
  ]);
});

test("the writers table counts toward max_bytes, and a delta that doesn't fit is refused whole", async (t) => {
  const f = await fixture(t);
  const r0 = await revision(f);
  for (let n = 0; n < 40; n++) {
    const response = await tool(
      f,
      "edit_page",
      {
        revision: await revision(f),
        nonce: `many-${n}`,
        operations: [{ op: "set_title", title: `T${n}` }],
      },
      { agentId: `agent-${String(n).padStart(40, "0")}` },
    );
    assert.equal(response.status, 200);
  }
  const fits = await changesSince(f, r0);
  assert.equal(fits.writers.length, 40);
  const tight = await tool(f, "read_page_changes", {
    since_revision: r0,
    comments: "none",
    max_bytes: 4096,
  });
  assert.equal(tight.status, 413);
  assert.equal(tight.body.code, "changes_budget_exceeded");
  assert.equal(tight.body.writers, undefined);
});
