import assert from "node:assert/strict";
import { readRevision } from "./operation-journal.ts";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { createAuthsuFixture } from "../scripts/fixtures/local-authsu.mjs";
import { MEMBER_FORMATS } from "../model/document-types.ts";
import { createPageData, initializePage } from "../model/page.ts";
import worker, { Page } from "./index.ts";
import { authenticate } from "./auth.ts";
import { DocumentPolicy } from "./policy.ts";
import { plainStub } from "./plain-stub.mjs";
import { createProfilesFixture, seedUserProfile } from "./profiles-fixture.mjs";
import { browserSession, SESSION_SECRET } from "./browser-session-fixture.mjs";

const pageId = "33333333-3333-4333-8333-333333333333";
function request(token, path, body) {
  return new Request(`https://pages.invalid${path}`, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, "x-pages-driver": "ChatGPT" },
    ...(body && { body: JSON.stringify(body) }),
  });
}
async function fixture(t, role = "owner") {
  const auth = createAuthsuFixture();
  auth.env.NOTEBOOK_CLOUD_APP_SESSION_SECRET = SESSION_SECRET;
  t.mock.method(globalThis, "fetch", auth.fetch);
  const token = auth.token();
  const identity = await authenticate(request(token, "/api/tools", {}), auth.env);
  const doc = A.change(A.from(createPageData({ pageId })), (draft) =>
    initializePage(draft, "A selected passage."),
  );
  const writes = [],
    broadcasts = [];
  const storage = {
    async put(key, value) {
      if (typeof key === "object") {
        for (const [name, entry] of Object.entries(key)) await this.put(name, entry);
        return;
      }
      writes.push([key, value]);
    },
    async sync() {
      writes.push(["sync"]);
    },
    async delete(key) {
      writes.push(["delete", key]);
    },
  };
  const handle = Object.assign(new EventEmitter(), {
    doc: () => doc,
    broadcast: (value) => broadcasts.push(value),
  });
  const page = Object.assign(Object.create(Page.prototype), {
    plain: plainStub(),
    env: auth.env,
    ready: Promise.resolve(),
    tail: Promise.resolve(),
    ctx: { storage },
    metadata: {
      pageId,
      documentFormats: MEMBER_FORMATS,
      owner: role === "owner" ? identity.principal : "user:other",
      deleted: false,
      acl: {
        revision: 0,
        members: role === "owner" ? {} : { [identity.principal]: { role, generation: 1 } },
        invites: {},
      },
    },
    handle,
    cacheTitle: () => assert.fail("ephemeral tools must not update the catalog"),
  });
  page.policy = new DocumentPolicy({
    metadata: () => page.policyMetadata ?? page.metadata,
  });
  page.observeActivity();
  t.after(() => {
    page.activity.close();
    A.free(doc);
  });
  auth.env.PAGES = {
    getByName: (id) => {
      assert.equal(id, pageId);
      return page;
    },
  };
  return {
    ...auth,
    browserSession: () =>
      browserSession(auth.env, identity.principal, { origin: "https://pages.invalid" }),
    identity,
    doc,
    page,
    writes,
    broadcasts,
    call: (operation, args = {}, accessToken = token) =>
      worker.fetch(
        request(accessToken, "/api/tools", {
          operation,
          arguments: { page_id: pageId, ...args },
        }),
        auth.env,
      ),
  };
}

test("gateway progress and presence requests are authenticated, ephemeral and read-scope compatible", async (t) => {
  const f = await fixture(t),
    heads = A.getHeads(f.doc),
    saved = A.save(f.doc);
  const started = await f.call("report_page_progress", { message: "Reviewing a passage" });
  assert.equal(started.status, 200, await started.clone().text());
  const receipt = await started.json();
  assert.ok(receipt.lease_token);
  assert.equal(f.broadcasts.at(-1).kind, "page-activity");
  assert.equal(f.broadcasts.at(-1).progress[0].driver, "Agent");
  const readToken = f.token({ scopes: ["pages:read"] });
  const read = await f.call("read_page_presence", {}, readToken);
  assert.equal(read.status, 200);
  const projection = await read.json();
  assert.equal(projection.progress.length, 1);
  // Presence names no revision and writes nothing.
  assert.equal(projection.heads, undefined);
  assert.equal(projection.revision, undefined);
  assert.ok(!JSON.stringify(projection).includes(receipt.lease_token));
  assert.equal(
    (await f.call("report_page_progress", { message: "Not allowed" }, readToken)).status,
    403,
  );
  assert.equal((await f.call("read_page_presence", { arbitrary: true })).status, 400);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(A.getHeads(f.doc), heads);
  assert.deepEqual(A.save(f.doc), saved);
});

test("viewers can read presence but cannot report progress; removed readers see no roster", async (t) => {
  const f = await fixture(t, "viewer");
  assert.equal((await f.call("read_page_presence")).status, 200);
  assert.equal((await f.call("report_page_progress", { message: "Not allowed" })).status, 403);
  f.page.metadata.acl.members[f.identity.principal] = { role: "none", generation: 2 };
  const denied = await f.call("read_page_presence");
  assert.equal(denied.status, 403);
  // No roster, heads or authority: only the refusal and its status code.
  const refusal = await denied.json();
  assert.deepEqual(Object.keys(refusal), ["error", "code"]);
  assert.equal(refusal.code, "access_denied");
  assert.deepEqual(f.writes, []);
});

test("change-feed gateway permits read scope and viewers but rechecks revoked Page access", async (t) => {
  const f = await fixture(t, "viewer"),
    heads = A.getHeads(f.doc);
  const values = new Map();
  f.page.ctx.storage = {
    get: async (key) => values.get(key),
    put: async (key, value) =>
      typeof key === "object"
        ? Object.entries(key).forEach(([name, entry]) => values.set(name, entry))
        : values.set(key, value),
    sync: async () => {},
  };
  f.page.cacheTitle = () => {};
  const since = await readRevision(f.page.ctx.storage, "page", heads);
  const read = await f.call(
    "read_page_changes",
    { since_revision: since },
    f.token({ scopes: ["pages:read"] }),
  );
  assert.equal(read.status, 200, await read.clone().text());
  const body = await read.json();
  assert.equal(body.revision, since);
  assert.deepEqual(body.changes, []);
  assert.equal(body.retry_token, undefined);
  f.page.metadata.acl.members[f.identity.principal] = { role: "none", generation: 2 };
  const denied = await f.call("read_page_changes", { since_revision: since });
  assert.equal(denied.status, 403);
  const refusal = await denied.json();
  assert.deepEqual(Object.keys(refusal), ["error", "code"]);
  assert.equal(refusal.code, "access_denied");
});

test("selection listener uses authenticated profile identity and session handshake includes a fresh snapshot", async (t) => {
  const f = await fixture(t);
  const senderId = "browser-peer";
  // The sender's open plain-sync connection names its principal.
  let connected = true;
  f.page.plain = plainStub(undefined, {
    profiles: () =>
      connected
        ? {
            [senderId]: {
              principal: f.identity.principal,
              displayName: f.identity.displayName,
              driver: "Browser",
            },
          }
        : {},
  });
  const blockId = Object.keys(f.doc.blocks)[0],
    path = ["blocks", blockId, "richText"];
  const message = {
    kind: "selection",
    value: {
      block_id: blockId,
      start: A.getCursor(f.doc, path, 2),
      end: A.getCursor(f.doc, path, 10),
      heads: A.getHeads(f.doc),
    },
    identity: { principal: "forged" },
  };
  f.page.handle.emit("ephemeral-message", { senderId, message });
  const projection = await (await f.call("read_page_presence")).json();
  assert.equal(projection.participants[0].principal, f.identity.principal);
  assert.equal(projection.participants[0].driver, "Browser");
  assert.equal(projection.participants[0].selection.kind, "selection");
  const count = f.page.handle.listenerCount("ephemeral-message");
  f.page.observeActivity();
  assert.equal(f.page.handle.listenerCount("ephemeral-message"), count);
  f.page.cacheTitle = () => {};
  const discovered = await f.page.run(
    new Request("https://pages.invalid/api/connect", { headers: await f.browserSession() }),
  );
  assert.equal(discovered.status, 200);
  assert.equal((await discovered.json()).activity.epoch, f.page.activity.epoch);
  connected = false;
  f.page.activity.prune();
  assert.equal(f.page.activity.selections.size, 0);
  assert.deepEqual((await (await f.call("read_page_presence")).json()).participants, []);
});

test("restrictive ACL barrier removes progress before storage awaits and failed persistence cannot restore it", async (t) => {
  const f = await fixture(t, "editor");
  const started = await f.call("report_page_progress", { message: "Before access changes" });
  assert.equal(started.status, 200);
  let sawRestriction = false;
  f.page.ctx.storage.put = async () => {
    sawRestriction = true;
    assert.equal(f.page.activity.snapshot().progress.length, 0);
    throw Error("simulated interrupted ACL persistence");
  };
  await assert.rejects(
    f.page.installAccess({
      ...f.page.metadata,
      acl: {
        revision: 1,
        invites: {},
        members: { [f.identity.principal]: { role: "viewer", generation: 2 } },
      },
    }),
    /interrupted ACL/,
  );
  assert.equal(sawRestriction, true);
  assert.equal(f.page.activity.snapshot().progress.length, 0);
  assert.equal(f.broadcasts.at(-1).progress.length, 0);
});

test("report_comment_activity works over /api/tools for commenters, broadcasts, and refuses viewers", async (t) => {
  const f = await fixture(t, "commenter");
  const threadId = "thread-1";
  f.page.commentsHandle = {
    doc: () => ({ threads: { [threadId]: { messages: {} } } }),
    broadcast: () => {},
  };

  const reported = await f.call("report_comment_activity", {
    thread_id: threadId,
    state: "computing",
    message: "querying scc-rpttf-panel",
  });
  assert.equal(reported.status, 200);
  const body = await reported.json();
  assert.equal(body.thread_id, threadId);
  assert.equal(body.state, "computing");
  assert.equal(body.message, "querying scc-rpttf-panel");
  assert.equal(f.broadcasts.at(-1).kind, "page-activity");
  assert.equal(f.broadcasts.at(-1).thread_activity.length, 1);

  // Sending state: "idle" clears immediately.
  const cleared = await f.call("report_comment_activity", {
    thread_id: threadId,
    state: "idle",
  });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).cleared, true);
  assert.equal(f.page.activity.snapshot().thread_activity.length, 0);
  assert.equal(f.broadcasts.at(-1).thread_activity.length, 0);

  // Viewers are refused with 403.
  const v = await fixture(t, "viewer");
  v.page.commentsHandle = f.page.commentsHandle;
  const denied = await v.call("report_comment_activity", {
    thread_id: threadId,
    state: "thinking",
  });
  assert.equal(denied.status, 403);
});

test("/api/connect resolves live displayName from Profiles DO with graceful fallback", async (t) => {
  const f = await fixture(t);
  f.page.cacheTitle = () => {};
  const profiles = createProfilesFixture(t, { installWebSocket: false });
  f.page.env.PROFILES = profiles.namespace;
  const connect = async () =>
    f.page.run(
      new Request("https://pages.invalid/api/connect", { headers: await f.browserSession() }),
    );

  // No row in Profiles DO yet: falls back gracefully to the credential's displayName.
  const noRow = await connect();
  assert.equal(noRow.status, 200);
  assert.equal((await noRow.json()).identity.displayName, f.identity.displayName);

  // Seeded live profile overrides stale cookie/session snapshot.
  await seedUserProfile(profiles, {
    principal: f.identity.principal,
    displayName: "Renamed Ada",
  });
  const live = await connect();
  assert.equal(live.status, 200);
  assert.equal((await live.json()).identity.displayName, "Renamed Ada");

  // Explicitly cleared profile in Profiles DO does not echo stale snapshot.
  await seedUserProfile(profiles, {
    principal: f.identity.principal,
    displayName: null,
  });
  const cleared = await connect();
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).identity.displayName, "Collaborator");

  // Transient Profiles DO outage degrades gracefully instead of blocking Page opens.
  f.page.env.PROFILES = {
    getByName: () => ({
      fetch: async () => new Response(JSON.stringify({ error: "outage" }), { status: 500 }),
    }),
  };
  const degraded = await connect();
  assert.equal(degraded.status, 200);
  assert.equal((await degraded.json()).identity.displayName, f.identity.displayName);
});

test("report_page_progress and report_comment_activity resolve live displayName from Profiles DO", async (t) => {
  const f = await fixture(t);
  const threadId = "thread-live-name";
  f.page.commentsHandle = {
    doc: () => ({ threads: { [threadId]: { messages: {} } } }),
    broadcast: () => {},
  };
  const profiles = createProfilesFixture(t, { installWebSocket: false });
  f.page.env.PROFILES = profiles.namespace;

  // Simulate an authsu access-token caller whose authenticated identity carries
  // raw principal as displayName rather than a human-readable name.
  const rawPrincipalIdentity = { ...f.identity, displayName: f.identity.principal };
  f.page.identify = async () => rawPrincipalIdentity;

  await seedUserProfile(profiles, {
    principal: f.identity.principal,
    displayName: "Ada Lovelace",
  });

  const progress = await f.call("report_page_progress", { message: "Drafting section 2" });
  assert.equal(progress.status, 200, await progress.clone().text());
  const progressBody = await progress.json();
  assert.equal(progressBody.displayName, "Ada Lovelace");
  assert.equal(f.broadcasts.at(-1).progress[0].displayName, "Ada Lovelace");

  const commentActivity = await f.call("report_comment_activity", {
    thread_id: threadId,
    state: "thinking",
    message: "Checking citations",
  });
  assert.equal(commentActivity.status, 200, await commentActivity.clone().text());
  const commentBody = await commentActivity.json();
  assert.equal(commentBody.displayName, "Ada Lovelace");
  assert.equal(f.broadcasts.at(-1).thread_activity[0].displayName, "Ada Lovelace");

  // Rename in Profiles DO updates subsequent progress renewals and comment activity.
  await seedUserProfile(profiles, {
    principal: f.identity.principal,
    displayName: "Augusta Ada",
  });
  const renewed = await f.call("report_page_progress", {
    progress_id: progressBody.progress_id,
    lease_token: progressBody.lease_token,
    message: "Polishing section 2",
  });
  assert.equal(renewed.status, 200);
  assert.equal((await renewed.json()).displayName, "Augusta Ada");
  assert.equal(f.broadcasts.at(-1).progress[0].displayName, "Augusta Ada");

  const updatedComment = await f.call("report_comment_activity", {
    thread_id: threadId,
    state: "typing",
  });
  assert.equal(updatedComment.status, 200);
  assert.equal((await updatedComment.json()).displayName, "Augusta Ada");
  assert.equal(f.broadcasts.at(-1).thread_activity[0].displayName, "Augusta Ada");

  // Cleared displayName in Profiles DO falls back to "Collaborator" (non-empty and not stale).
  await seedUserProfile(profiles, {
    principal: f.identity.principal,
    displayName: null,
  });
  const clearedComment = await f.call("report_comment_activity", {
    thread_id: threadId,
    state: "searching",
  });
  assert.equal(clearedComment.status, 200);
  assert.equal((await clearedComment.json()).displayName, "Collaborator");

  // Transient Profiles DO outage does not block reporting progress or comment activity.
  f.page.env.PROFILES = {
    getByName: () => ({
      fetch: async () => new Response(JSON.stringify({ error: "outage" }), { status: 500 }),
    }),
  };
  const degradedProgress = await f.call("report_page_progress", {
    progress_id: progressBody.progress_id,
    lease_token: progressBody.lease_token,
    message: "Still working",
  });
  assert.equal(degradedProgress.status, 200);
  assert.equal((await degradedProgress.json()).displayName, rawPrincipalIdentity.displayName);

  const degradedComment = await f.call("report_comment_activity", {
    thread_id: threadId,
    state: "computing",
  });
  assert.equal(degradedComment.status, 200);
  assert.equal((await degradedComment.json()).displayName, rawPrincipalIdentity.displayName);
});
