import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { formatAgentId } from "../model/agent-id.ts";
import { IDENTITY_PROVIDER } from "../identity-provider.ts";
import { run } from "./page-router.ts";
import { recordWriter } from "./host-writers.ts";

const rawId = "12345678-1234-4234-8234-123456789abc";
const agentId = formatAgentId(IDENTITY_PROVIDER.AUTHSU, rawId);
const author = (principal, actor) => ({
  principal,
  displayName: "snapshot",
  driver: "Agent",
  ...(actor && { actor: { id: actor } }),
});

function host() {
  const comments = {
    threads: {
      thread: {
        messages: {
          visible: { author: author("alice", rawId), deletedAt: null },
          deleted: { author: author("deleted", agentId), deletedAt: "2026-01-01" },
        },
      },
    },
  };
  return {
    ctx: {},
    env: {},
    ready: Promise.resolve(),
    metadata: { pageId: "page", owner: "owner", deleted: false },
    policy: { account: () => ({ canRead: true }) },
    documentReady: async () => {},
    ensureRehydrated: async () => {},
    identify: async () => ({ principal: "reader", credentialKind: "oidc" }),
    hiddenRefusal: () => null,
    deletedRefusal: () => null,
    formatRefusal: () => null,
    loadComments: async () => {},
    commentsView: () => comments,
    sourcesView: () => undefined,
    viewDocumentIds: () => ({}),
    profiles: () => ({ live: { principal: "live" } }),
    pageReferences: () => ({ intersect: async () => ({ people: [], agents: [] }) }),
    activityState: () => ({ snapshot: () => ({ agents: [], progress: [], thread_activity: [] }) }),
    agentRefusal: async (error) => error,
    armCardDue: async () => {},
  };
}

async function ask(page, body) {
  return run(
    page,
    new Request("https://pages.example/internal/subject-profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    undefined,
    async () => ({}),
  );
}

test("Page host admits visible authors and exact actor pairs, not arbitrary or deleted authors", async () => {
  const response = await ask(host(), {
    principals: ["alice", "deleted", "other", "live"],
    actors: [
      { principal: "alice", actorId: agentId },
      { principal: "other", actorId: agentId },
      { principal: "deleted", actorId: agentId },
    ],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    principals: ["alice", "live"],
    actors: [{ principal: "alice", actorId: agentId }],
  });
});

test("historical references admit only requested people and exact qualified actor pairs", async () => {
  const page = host();
  let candidates;
  page.pageReferences = () => ({
    intersect: async (request) => {
      candidates = request;
      return {
        people: request.people.filter((principal) => principal === "past"),
        agents: request.agents.filter(
          (pair) => pair.principal === "past" && pair.agentId === agentId,
        ),
      };
    },
  });
  const response = await ask(page, {
    principals: ["past", "unknown", "live"],
    actors: [
      { principal: "past", actorId: rawId },
      { principal: "unknown", actorId: agentId },
    ],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    principals: ["live", "past"],
    actors: [{ principal: "past", actorId: agentId }],
  });
  assert.deepEqual(candidates, {
    people: ["past", "unknown"],
    agents: [
      { principal: "past", agentId },
      { principal: "unknown", agentId },
    ],
  });
});

test("a historical match needs Page access and can avoid legacy scans", async () => {
  const page = host();
  let lookups = 0;
  page.pageReferences = () => ({
    intersect: async () => {
      lookups++;
      return { people: ["past"], agents: [] };
    },
  });
  page.loadComments = async () => {
    throw new Error("comments should not be loaded");
  };
  page.policy.account = () => ({ canRead: false });
  assert.equal((await ask(page, { principals: ["past"], actors: [] })).status, 403);
  assert.equal(lookups, 0);
  page.policy.account = () => ({ canRead: true });
  assert.deepEqual(await (await ask(page, { principals: ["past"], actors: [] })).json(), {
    principals: ["past"],
    actors: [],
  });
  assert.equal(lookups, 1);
});

test("a live participant profile does not open comments or scan history", async () => {
  const page = host();
  page.profiles = () => ({
    peer: { principal: "live", displayName: "Snapshot", driver: "Browser" },
  });
  page.loadComments = async () => {
    throw new Error("comments should not be loaded");
  };
  const response = await ask(page, { principals: ["live"], actors: [] });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { principals: ["live"], actors: [] });
});

test("Page host rejects non-browser and oversize lookups", async () => {
  const page = host();
  page.identify = async () => ({ principal: "reader", credentialKind: "oauth" });
  assert.equal((await ask(page, { principals: [], actors: [] })).status, 403);
  page.identify = async () => ({ principal: "reader", credentialKind: "oidc" });
  assert.equal((await ask(page, { principals: Array(51).fill("alice"), actors: [] })).status, 400);
  page.policy.account = () => ({ canRead: false });
  assert.equal((await ask(page, { principals: ["alice"], actors: [] })).status, 403);
});

test("Page history admits only requested writers of loaded changes and exact actor pairs", async () => {
  const page = host();
  const stored = new Map();
  const reads = [];
  page.ctx.storage = {
    get: async (key) => {
      reads.push(key);
      return stored.get(key);
    },
  };
  const writer = await recordWriter(page.ctx.storage, author("writer", rawId));
  const orphan = await recordWriter(page.ctx.storage, author("orphan", rawId));
  for (const [key, value] of Object.entries({ ...writer.writes, ...orphan.writes }))
    stored.set(key, value);
  reads.length = 0;
  const prefix = "ab".repeat(8);
  const base = A.from({ blocks: {}, title: "before" });
  const authored = A.clone(base, { author: writer.id });
  const clone = A.clone(authored, { actor: prefix + "cd".repeat(8) });
  const doc = A.change(clone, (draft) => {
    draft.title = "written";
  });
  page.handle = { doc: () => doc };
  page.plain = { hostActorPrefix: prefix, claim: () => null };
  const response = await ask(page, {
    principals: ["writer", "orphan"],
    actors: [
      { principal: "writer", actorId: agentId },
      { principal: "orphan", actorId: agentId },
      { principal: "writer", actorId: formatAgentId(IDENTITY_PROVIDER.AUTHSU, "other") },
    ],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    principals: ["writer"],
    actors: [{ principal: "writer", actorId: agentId }],
  });
  assert.ok(!reads.includes(`plain/writer/${orphan.id}`));
  A.free(doc);
  A.free(authored);
  A.free(base);
});

test("unavailable source and Page history preserve other profile scopes", async () => {
  const page = host();
  page.sourcesView = () => {
    throw new Error("source unavailable");
  };
  page.handle = {
    doc: () => {
      throw new Error("history unavailable");
    },
  };
  page.plain = { hostActorPrefix: "ab".repeat(8), claim: () => ({ principal: "unseen" }) };
  const response = await ask(page, {
    principals: ["alice", "unseen"],
    actors: [{ principal: "alice", actorId: agentId }],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    principals: ["alice"],
    actors: [{ principal: "alice", actorId: agentId }],
  });
});

test("history admission stops reading writers once the requested author is found", async () => {
  const page = host();
  const stored = new Map();
  const reads = [];
  page.ctx.storage = {
    get: async (key) => {
      reads.push(key);
      return stored.get(key);
    },
  };
  const prefix = "ab".repeat(8);
  let doc = A.from({ blocks: {}, title: "start" });
  for (let index = 0; index < 20; index++) {
    const writer = await recordWriter(page.ctx.storage, author(`writer-${index}`, rawId));
    for (const [key, value] of Object.entries(writer.writes)) stored.set(key, value);
    const tagged = A.clone(doc, { author: writer.id });
    const clone = A.clone(tagged, { actor: prefix + index.toString(16).padStart(16, "0") });
    const next = A.change(clone, (draft) => {
      draft.title = `change-${index}`;
    });
    A.free(tagged);
    A.free(doc);
    doc = next;
  }
  reads.length = 0;
  page.handle = { doc: () => doc };
  page.plain = { hostActorPrefix: prefix, claim: () => null };
  const response = await ask(page, { principals: ["writer-19"], actors: [] });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { principals: ["writer-19"], actors: [] });
  assert.ok(reads.length <= 16);
  A.free(doc);
});
