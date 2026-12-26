import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { formatAgentId } from "../model/agent-id.ts";
import { setSources, sourcesGenesis } from "../model/sources-doc.ts";
import { ATTRIBUTION_MAX_CHANGES } from "../model/read-changes.ts";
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
const emptyPage = A.from({ blocks: {}, title: "empty" });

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
    ctx: { storage: { get: async () => undefined } },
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
    storedViewIds: async () => [],
    handle: { doc: () => emptyPage },
    plain: { hostActorPrefix: "ab".repeat(8), claim: () => null },
    profiles: () => ({ live: { principal: "live" } }),
    pageReferences: () => ({ intersect: async () => ({ people: [], agents: [] }) }),
    activityState: () => ({ snapshot: () => ({ agents: [], progress: [], thread_activity: [] }) }),
    agentRefusal: async (error) => error,
    armCardDue: async () => {},
  };
}

async function unavailable(response) {
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: "Page profile evidence is temporarily unavailable",
    code: "profile_unavailable",
    retryable: true,
  });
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

test("unavailable evidence does not turn unresolved subjects into missing results", async () => {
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
  await unavailable(response);
});

test("empty requests and readable empty evidence succeed without inventing admission", async () => {
  const page = host();
  page.pageReferences = () => {
    throw new Error("empty request must not scan");
  };
  assert.deepEqual(await (await ask(page, { principals: [], actors: [] })).json(), {
    principals: [],
    actors: [],
  });
  page.pageReferences = () => ({ intersect: async () => ({ people: [], agents: [] }) });
  page.storedViewIds = async () => {
    throw Error("unserved views must not be listed");
  };
  const response = await ask(page, { principals: ["unknown"], actors: [] });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { principals: [], actors: [] });
});

test("unavailable reference and comments evidence can be resolved by a later source", async () => {
  const page = host();
  page.pageReferences = () => ({
    intersect: async () => {
      throw Error("references unavailable");
    },
  });
  page.loadComments = async () => {
    throw Error("comments unavailable");
  };
  const asset = "a".repeat(64);
  const sources = A.change(sourcesGenesis("5e0c1a4e-7d2b-4c1e-9f3a-0b1c2d3e4f50"), (draft) => {
    draft.sources.bad = {};
    setSources(
      draft,
      [
        {
          op: "set_source",
          source_id: "good",
          name: "Good",
          asset_id: asset,
          source_revision: null,
        },
      ],
      {
        mediaTypes: new Map([[asset, "application/vnd.apache.parquet"]]),
        by: author("source-author", rawId),
        at: "2026-11-12T10:00:00.000Z",
      },
    );
  });
  page.sourcesView = () => sources;
  const response = await ask(page, {
    principals: ["source-author"],
    actors: [{ principal: "source-author", actorId: agentId }],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    principals: ["source-author"],
    actors: [{ principal: "source-author", actorId: agentId }],
  });
  await unavailable(await ask(page, { principals: ["unknown"], actors: [] }));
  A.free(sources);
});

test("recorded but unavailable sources, comments and views are not empty evidence", async () => {
  for (const setup of [
    (page) => {
      page.metadata.documentFormats = { "pages.sources": 1 };
    },
    (page) => {
      page.commentsUuid = "recorded";
      page.commentsView = () => undefined;
    },
    (page) => {
      page.sourcesView = () => {
        throw Error("source read");
      };
    },
    (page) => {
      page.viewDocumentIds = () => ({ unreadable: "id" });
      page.viewDoc = () => undefined;
    },
    (page) => {
      page.viewDocumentIds = () => ({ unreadable: "id" });
      page.viewDoc = () => ({});
    },
    (page) => {
      page.viewDocumentIds = () => {
        throw Error("view list");
      };
    },
    (page) => {
      page.viewDocumentIds = () => ({ bad: "id" });
      page.viewDoc = () => {
        throw Error("view read");
      };
    },
  ]) {
    const page = host();
    setup(page);
    await unavailable(await ask(page, { principals: ["unknown"], actors: [] }));
    page.policy.account = () => ({ canRead: false });
    assert.equal((await ask(page, { principals: ["unknown"], actors: [] })).status, 403);
  }
});

test("a later view match survives another view failing", async () => {
  const page = host();
  page.viewDocumentIds = () => ({ bad: "id1", good: "id2" });
  page.viewDoc = (id) => {
    if (id === "bad") throw Error("unavailable");
    return {
      revision: "1",
      title: "Good",
      media_type: "application/vnd.vegalite.v6+json",
      data: {},
      spec: "{}",
      producer: {
        kind: "tool",
        at: "2026-11-12T10:00:00.000Z",
        by: author("view-author", rawId),
      },
    };
  };
  const response = await ask(page, {
    principals: ["view-author"],
    actors: [{ principal: "view-author", actorId: agentId }],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    principals: ["view-author"],
    actors: [{ principal: "view-author", actorId: agentId }],
  });
});

test("missing handle or sync host and oversized history are unavailable for unresolved subjects", async () => {
  for (const field of ["handle", "plain"]) {
    const page = host();
    page[field] = undefined;
    await unavailable(await ask(page, { principals: ["unknown"], actors: [] }));
  }
  const page = host();
  let doc = A.from({ blocks: {}, title: "start" });
  for (let i = 0; i < ATTRIBUTION_MAX_CHANGES; i++) {
    doc = A.change(doc, (draft) => {
      draft.title = String(i);
    });
  }
  page.handle = { doc: () => doc };
  await unavailable(await ask(page, { principals: ["unknown"], actors: [] }));
  A.free(doc);
});

test("a failed writer record does not prevent a later history match", async () => {
  const page = host();
  const stored = new Map();
  page.ctx.storage = { get: async (key) => stored.get(key) };
  const good = await recordWriter(page.ctx.storage, author("history-author", rawId));
  const bad = await recordWriter(page.ctx.storage, author("unreadable", rawId));
  for (const [key, value] of Object.entries(good.writes)) stored.set(key, value);
  const prefix = "ab".repeat(8);
  const base = A.from({ blocks: {}, title: "start" });
  const goodAuthored = A.clone(base, { author: good.id });
  const goodActor = A.clone(goodAuthored, { actor: prefix + "01".repeat(8) });
  const first = A.change(goodActor, (draft) => {
    draft.title = "first";
  });
  const badAuthored = A.clone(first, { author: bad.id });
  const badActor = A.clone(badAuthored, { actor: prefix + "02".repeat(8) });
  const doc = A.change(badActor, (draft) => {
    draft.title = "second";
  });
  A.free(goodAuthored);
  A.free(badAuthored);
  page.handle = { doc: () => doc };
  const reads = [];
  page.ctx.storage.get = async (key) => {
    reads.push(key);
    if (key === `plain/writer/${bad.id}`) throw Error("writer unavailable");
    return stored.get(key);
  };
  const response = await ask(page, {
    principals: ["history-author"],
    actors: [{ principal: "history-author", actorId: agentId }],
  });
  assert.equal(reads.filter((key) => key === `plain/writer/${bad.id}`).length, 2);
  assert.equal(reads.filter((key) => key === `plain/writer/${good.id}`).length, 1);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    principals: ["history-author"],
    actors: [{ principal: "history-author", actorId: agentId }],
  });
  await unavailable(await ask(page, { principals: ["unknown"], actors: [] }));
  A.free(doc);
  A.free(first);
  A.free(base);
});

test("a transient writer batch failure does not turn a complete scan into unavailability", async () => {
  const page = host();
  const stored = new Map();
  page.ctx.storage = { get: async (key) => stored.get(key) };
  const firstWriter = await recordWriter(page.ctx.storage, author("first", rawId));
  const secondWriter = await recordWriter(page.ctx.storage, author("second", rawId));
  for (const [key, value] of Object.entries({ ...firstWriter.writes, ...secondWriter.writes }))
    stored.set(key, value);
  const prefix = "ab".repeat(8);
  const base = A.from({ blocks: {}, title: "start" });
  const firstAuthored = A.clone(base, { author: firstWriter.id });
  const firstActor = A.clone(firstAuthored, { actor: prefix + "01".repeat(8) });
  const first = A.change(firstActor, (draft) => {
    draft.title = "first";
  });
  const secondAuthored = A.clone(first, { author: secondWriter.id });
  const secondActor = A.clone(secondAuthored, { actor: prefix + "02".repeat(8) });
  const doc = A.change(secondActor, (draft) => {
    draft.title = "second";
  });
  A.free(firstAuthored);
  A.free(secondAuthored);
  page.handle = { doc: () => doc };
  let failOnce = true;
  const reads = [];
  page.ctx.storage.get = async (key) => {
    reads.push(key);
    if (failOnce) {
      failOnce = false;
      throw Error("temporary writer failure");
    }
    return stored.get(key);
  };
  const response = await ask(page, { principals: ["unknown"], actors: [] });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { principals: [], actors: [] });
  assert.equal(reads.filter((key) => key === `plain/writer/${secondWriter.id}`).length, 2);
  assert.equal(reads.filter((key) => key === `plain/writer/${firstWriter.id}`).length, 1);

  page.sourcesView = () => {
    throw Error("source unavailable");
  };
  failOnce = true;
  await unavailable(await ask(page, { principals: ["unknown"], actors: [] }));
  A.free(doc);
  A.free(first);
  A.free(base);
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
  assert.equal(reads.length, 16);
  A.free(doc);
});

test("Page host admits unverified registered agents from visible comments and live activity only", async () => {
  const page = host();
  const baseComments = page.commentsView();
  page.commentsView = () => ({
    threads: {
      ...baseComments.threads,
      unverified: {
        messages: {
          live: {
            author: {
              principal: "alice",
              displayName: "",
              driver: "Kilo",
              agent: { name: "Voice Scribe" },
            },
            deletedAt: null,
          },
          deleted: {
            author: {
              principal: "alice",
              displayName: "",
              driver: "Kilo",
              agent: { name: "Deleted Bot" },
            },
            deletedAt: "2026-01-01",
          },
        },
      },
    },
  });
  page.activityState = () => ({
    snapshot: () => ({
      agents: [{ principal: "bob", driver: "Codex", agent: "Live Helper" }],
      progress: [],
      thread_activity: [],
    }),
  });
  const response = await ask(page, {
    principals: ["alice"],
    actors: [],
    agents: [
      { principal: "alice", agent: "Voice Scribe" },
      { principal: "alice", agent: "Deleted Bot" },
      { principal: "bob", agent: "live-helper" },
      { principal: "mallory", agent: "Voice Scribe" },
    ],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    principals: ["alice"],
    actors: [],
    agents: [
      { principal: "alice", agent: "voice-scribe" },
      { principal: "bob", agent: "live-helper" },
    ],
  });
});

test("a manager is admitted disclosed Page and Project members without loading comments", async () => {
  const page = host();
  page.policy = { account: () => ({ canRead: true, canManageAccess: true }) };
  page.metadata = {
    pageId: "page",
    owner: "owner",
    deleted: false,
    acl: {
      revision: 1,
      members: {
        "direct-viewer": { role: "viewer", generation: 1, displayName: "Vi" },
        "direct-editor": { role: "editor", generation: 1, email: "ed@example.com" },
        "direct-bare": { role: "viewer", generation: 1 },
        "direct-revoked": { role: "none", generation: 2, displayName: "Rae" },
      },
    },
  };
  let projectSnapshot = {
    type: "project",
    id: "prj_1",
    revision: 1,
    lifecycle: "active",
    location: "owner",
    valid_until: Date.now() + 60_000,
    members: {
      "project-commenter": { role: "commenter", generation: 1, displayName: "Co" },
      "project-editor": { role: "editor", generation: 1, displayName: "Ed" },
      "project-bare": { role: "viewer", generation: 1 },
      "project-revoked": { role: "none", generation: 2, displayName: "Rae" },
    },
    relations: {
      owner: [{ type: "user", id: "project-owner" }],
      editor: [{ type: "user", id: "project-editor" }],
      commenter: [{ type: "user", id: "project-commenter" }],
      viewer: [
        { type: "user", id: "project-bare" },
        { type: "organization", id: "org-1" },
      ],
    },
    container: null,
  };
  page.projectAccessForCaller = () => projectSnapshot;
  page.loadComments = async () => {
    throw new Error("comments should not be loaded when ACL admits every requested principal");
  };

  const admitted = await ask(page, {
    principals: [
      "owner",
      "direct-viewer",
      "direct-editor",
      "project-owner",
      "project-commenter",
      "project-editor",
    ],
    actors: [],
  });
  assert.equal(admitted.status, 200);
  assert.deepEqual(await admitted.json(), {
    principals: [
      "direct-editor",
      "direct-viewer",
      "owner",
      "project-commenter",
      "project-editor",
      "project-owner",
    ],
    actors: [],
  });

  // Bare grants, revoked rows, organization IDs, strangers, and expired Project snapshots are not admitted.
  page.loadComments = async () => {};
  const rejected = await ask(page, {
    principals: [
      "direct-bare",
      "project-bare",
      "direct-revoked",
      "project-revoked",
      "org-1",
      "stranger",
    ],
    actors: [],
  });
  assert.equal(rejected.status, 200);
  assert.deepEqual(await rejected.json(), { principals: [], actors: [] });

  projectSnapshot = { ...projectSnapshot, lifecycle: "missing" };
  const inactive = await ask(page, {
    principals: ["project-commenter", "project-editor"],
    actors: [],
  });
  assert.equal(inactive.status, 200);
  assert.deepEqual(await inactive.json(), { principals: [], actors: [] });

  projectSnapshot = { ...projectSnapshot, lifecycle: "active", valid_until: Date.now() - 1 };
  const expired = await ask(page, {
    principals: ["project-commenter", "project-editor"],
    actors: [],
  });
  assert.equal(expired.status, 200);
  assert.deepEqual(await expired.json(), { principals: [], actors: [] });
});

test("a reader who can't manage access can't probe membership, but activity still admits a member", async () => {
  const page = host();
  page.metadata = {
    pageId: "page",
    owner: "owner",
    deleted: false,
    acl: {
      revision: 1,
      members: {
        reader: { role: "viewer", generation: 1 },
        quiet: { role: "viewer", generation: 1, displayName: "Quiet" },
        alice: { role: "editor", generation: 1 },
      },
    },
  };
  page.projectAccessForCaller = () => ({
    type: "project",
    id: "prj_1",
    revision: 1,
    lifecycle: "active",
    location: "owner",
    valid_until: Date.now() + 60_000,
    members: { "project-quiet": { role: "editor", generation: 1, displayName: "Quiet" } },
    relations: {
      owner: [{ type: "user", id: "project-owner" }],
      editor: [{ type: "user", id: "project-quiet" }],
      commenter: [],
      viewer: [],
    },
    container: null,
  });
  // alice wrote a comment in host()'s fixture.
  const response = await ask(page, {
    principals: ["reader", "owner", "project-owner", "alice", "quiet", "project-quiet", "stranger"],
    actors: [],
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    principals: ["alice", "owner", "project-owner", "reader"],
    actors: [],
  });
});

test("Page owner triggers lazy Project access refresh only when needed and surfaces Project unavailability", async () => {
  const page = host();
  page.identify = async () => ({ principal: "owner", credentialKind: "oidc" });
  page.policy = { account: () => ({ canRead: true, canManageAccess: true }) };
  let refreshed = 0;
  let snapshot = null;
  let projectFailed = false;
  page.projectAccessForCaller = () => snapshot;
  page.projectAccessResolutionUnavailable = () => projectFailed;
  page.refreshProjectAccessFor = async () => {
    refreshed++;
    if (projectFailed) return;
    snapshot = {
      type: "project",
      id: "prj_owner",
      revision: 2,
      lifecycle: "active",
      location: "owner",
      valid_until: Date.now() + 60_000,
      members: { "project-member": { role: "viewer", generation: 1, displayName: "Pat" } },
      relations: {
        owner: [{ type: "user", id: "owner" }],
        editor: [],
        commenter: [],
        viewer: [{ type: "user", id: "project-member" }],
      },
      container: null,
    };
  };
  page.loadComments = async () => {
    throw new Error("comments should not be loaded after Project ACL admits the principal");
  };

  // Requesting only the owner completes from metadata without refreshing Project access.
  const ownerOnly = await ask(page, { principals: ["owner"], actors: [] });
  assert.equal(ownerOnly.status, 200);
  assert.deepEqual(await ownerOnly.json(), { principals: ["owner"], actors: [] });
  assert.equal(refreshed, 0);

  // Requesting a Project member refreshes Project access for the owner and admits them.
  const withProjectMember = await ask(page, { principals: ["project-member"], actors: [] });
  assert.equal(withProjectMember.status, 200);
  assert.deepEqual(await withProjectMember.json(), {
    principals: ["project-member"],
    actors: [],
  });
  assert.equal(refreshed, 1);

  // Once a fresh active Project snapshot is held, an unresolved principal does not trigger another refresh.
  page.loadComments = async () => {};
  const unresolvedWithFreshSnapshot = await ask(page, { principals: ["stranger"], actors: [] });
  assert.equal(unresolvedWithFreshSnapshot.status, 200);
  assert.deepEqual(await unresolvedWithFreshSnapshot.json(), { principals: [], actors: [] });
  assert.equal(refreshed, 1);

  // When Project access resolution fails without throwing, unresolved principals return 503.
  snapshot = null;
  projectFailed = true;
  await unavailable(await ask(page, { principals: ["project-member"], actors: [] }));
  assert.equal(refreshed, 2);
});
