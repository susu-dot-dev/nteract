import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge/slim";
import { authorOf, actorOf, requireActor, ACTOR_ID_LIMIT } from "../model/author.ts";
import { actorKey, isAgentAuthor } from "../model/comment-actor.ts";
import { applyComment } from "../model/comments.ts";
import { commentsGenesis, COMMENT_AGENT_FEATURE } from "../model/comments-doc.ts";
import { admitCommentChanges } from "../model/comment-authority.ts";
import { projectReadComments } from "../model/read-comments.ts";
import { documentFeatures } from "../model/schema-features.ts";
import { readSource, setSources, sourcesGenesis } from "../model/sources-doc.ts";
import { withDomainAccess } from "./auth.ts";
import { fingerprint } from "./mutations.ts";
import { PageActivity } from "./page-activity.ts";
import { activityIdentity, activitySnapshot, agentKey, presenceLabel } from "../viewer/activity.ts";
import { attribution, bylineText } from "../viewer/comment-thread-display.ts";

const UUID = "11111111-1111-4111-8111-111111111111";

test("authorOf stores canonical verified actor and omits unverified client agent labels", () => {
  const verified = authorOf({
    principal: "user:authsu:ada",
    displayName: "Ada",
    driver: "Agent",
    actor: { id: "agent:authsu:agent-019e2a99" },
  });
  assert.deepEqual(verified, {
    principal: "user:authsu:ada",
    displayName: "",
    driver: "Agent",
    actor: { id: "agent:authsu:agent-019e2a99" },
  });
  assert.equal("agent" in verified, false);

  const withoutActor = authorOf({
    principal: "user:authsu:ada",
    displayName: "Ada",
    driver: "API",
  });
  assert.deepEqual(withoutActor, {
    principal: "user:authsu:ada",
    displayName: "",
    driver: "API",
  });
  assert.equal("actor" in withoutActor, false);
  assert.equal("agent" in withoutActor, false);
});

test("actorOf and requireActor reject malformed actor values with 401 actor_invalid", () => {
  assert.equal(actorOf(null), undefined);
  assert.equal(actorOf({}), undefined);
  assert.equal(actorOf({ id: "" }), undefined);
  assert.equal(actorOf({ id: "x".repeat(ACTOR_ID_LIMIT + 1) }), undefined);
  assert.equal(actorOf({ id: "ok", extra: true }), undefined);
  assert.deepEqual(actorOf({ id: "agent-1" }), { id: "agent-1" });

  assert.equal(requireActor({ principal: "u" }), undefined);
  assert.deepEqual(requireActor({ principal: "u", actor: { id: "agent:authsu:agent-1" } }), {
    id: "agent:authsu:agent-1",
  });
  for (const bad of [
    null,
    "",
    {},
    { id: "" },
    { id: "agent-1" },
    { id: "a", extra: 1 },
    ["a"],
    { id: "agent:unknown:x" },
    { id: "agent:chalkie" },
    { id: "agent:authsu:a:b" },
    { id: "agent:authsu:%ZZ" },
  ]) {
    assert.throws(() => requireActor({ principal: "u", actor: bad }), {
      status: 401,
      code: "actor_invalid",
    });
  }
});

test("synced comment changes cannot carry author.actor, while host comments store and read it", () => {
  const base = commentsGenesis(UUID);
  const page = A.change(A.init(), (doc) => {
    doc.blocks = { b1: { kind: "paragraph", richText: "Hello" } };
  });

  // Host-written comment with verified actor stamps COMMENT_AGENT_FEATURE and reads back.
  let afterHost = A.change(base, (doc) => {
    applyComment(
      doc,
      { action: "add", block_id: "b1", body: "Verified note" },
      {
        principal: "user:authsu:ada",
        displayName: "Ada",
        driver: "Agent",
        actor: { id: "agent:authsu:019e2a999999" },
      },
      null,
      { page, role: "editor", agent: { name: "ignored" } },
    );
  });
  assert.ok(documentFeatures(afterHost).includes(COMMENT_AGENT_FEATURE));
  const threads = projectReadComments(page, {}, afterHost);
  assert.equal(threads.length, 1);
  assert.deepEqual(threads[0].messages[0].author, {
    principal: "user:authsu:ada",
    displayName: "",
    driver: "Agent",
    actor: { id: "agent:authsu:019e2a999999" },
  });

  // A peer attempting to sync a comment carrying author.actor is refused.
  const peer = A.clone(base);
  const forged = A.change(peer, (doc) => {
    doc.threads.t1 = {
      target: { kind: "block", blockId: "b1" },
      author: {
        principal: "user:authsu:ada",
        displayName: "Ada",
        driver: "Browser",
        actor: { id: "forged-agent" },
      },
      createdAt: "2026-12-08T00:00:00.000Z",
      status: { value: "open", at: "2026-12-08T00:00:00.000Z" },
      messages: {
        m1: {
          richText: "Forged",
          author: {
            principal: "user:authsu:ada",
            displayName: "Ada",
            driver: "Browser",
            actor: { id: "forged-agent" },
          },
          createdAt: "2026-12-08T00:00:00.000Z",
          deletedAt: null,
        },
      },
    };
  });
  const changes = A.getChanges(base, forged);
  const decision = admitCommentChanges(base, changes, "user:authsu:ada", {
    role: "editor",
  });
  assert.equal(decision.ok, false);
  assert.match(decision.reason.message, /actor/i);
});

test("sources-doc preserves historical authsu actors and rejects asserted agent labels", () => {
  let doc = sourcesGenesis(UUID);
  const byActor = {
    principal: "user:authsu:ada",
    displayName: "Ada",
    driver: "Agent",
    actor: { id: "019e2a999999" },
  };
  const mediaTypes = new Map([
    ["a".repeat(64), "text/csv"],
    ["b".repeat(64), "text/csv"],
  ]);
  doc = A.change(doc, (draft) => {
    setSources(
      draft,
      [{ op: "set_source", source_id: "s1", name: "Data", asset_id: "a".repeat(64) }],
      { mediaTypes, by: byActor, at: "2026-12-08T00:00:00.000Z" },
    );
  });
  assert.deepEqual(readSource(doc, "s1")?.producer.by, {
    ...byActor,
    actor: { id: "agent:authsu:019e2a999999" },
  });

  const byAgent = {
    principal: "user:kilo:ada",
    displayName: "Ada",
    driver: "Kilo",
    agent: { name: "release agent", model: "gpt-5" },
  };
  assert.throws(
    () =>
      A.change(doc, (draft) => {
        setSources(
          draft,
          [{ op: "set_source", source_id: "s2", name: "Data 2", asset_id: "b".repeat(64) }],
          { mediaTypes, by: byAgent, at: "2026-12-08T00:01:00.000Z" },
        );
      }),
    /writer and time/,
  );
});

test("withDomainAccess rejects a malformed actor, and fingerprint distinguishes verified actors", async () => {
  await assert.rejects(
    withDomainAccess(
      { principal: "user:authsu:ada", actor: { id: "" } },
      { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.example" },
    ),
    { status: 401, code: "oauth_invalid_token" },
  );

  const f1 = await fingerprint(
    "edit_page",
    { nonce: "n1" },
    { principal: "user:authsu:ada", driver: "Agent", actor: { id: "agent-1" } },
  );
  const f2 = await fingerprint(
    "edit_page",
    { nonce: "n1" },
    { principal: "user:authsu:ada", driver: "Agent", actor: { id: "agent-2" } },
  );
  assert.notEqual(f1, f2);
});

test("PageActivity separates verified actors by actor.id and rejects malformed actors", () => {
  const activity = new PageActivity({
    pageId: "p1",
    access: () => ({ canWrite: true, generation: 1 }),
    readAccess: () => ({ canRead: true, generation: 1 }),
    profiles: () => new Map(),
    onChange: () => {},
    now: () => 1_000,
  });
  const base = {
    principal: "user:authsu:ada",
    displayName: "Ada",
    driver: "Agent",
    credentialKind: "oauth",
    expiresAt: 60_000,
  };
  assert.throws(
    () =>
      activity.agentEvent({ ...base, actor: { id: "" } }, "read", [
        { kind: "block", block_id: "b1" },
      ]),
    { status: 401, code: "actor_invalid" },
  );
  assert.equal(
    activity.agentEvent({ ...base, actor: { id: "agent:authsu:019e2a111" } }, "read", [
      { kind: "block", block_id: "b1" },
    ]),
    true,
  );
  assert.equal(
    activity.agentEvent({ ...base, actor: { id: "agent:authsu:019e2a222" } }, "read", [
      { kind: "block", block_id: "b1" },
    ]),
    true,
  );
  assert.equal(
    activity.agentEvent({ ...base, actor: { id: "agent:authsu:019e2a111" } }, "write", [
      { kind: "block", block_id: "b1" },
    ]),
    true,
  );
  const snapshot = activity.snapshotOf();
  assert.equal(snapshot.agents.length, 2, "same canonical agent ID shares one activity entry");
  assert.deepEqual(snapshot.agents.map((a) => a.actor?.id).sort(), [
    "agent:authsu:019e2a111",
    "agent:authsu:019e2a222",
  ]);
  const parsed = activitySnapshot(snapshot, 1_000);
  assert.equal(parsed.agents.size, 2);
  const keys = [...parsed.agents.values()].map(agentKey);
  assert.notEqual(keys[0], keys[1]);

  // Progress reports require canonical actor IDs and reject bare or malformed ones.
  const doc = A.change(A.init(), (draft) => {
    draft.blocks = { b1: { kind: "paragraph", richText: "Hello" } };
  });
  const reported = activity.report(
    doc,
    { ...base, actor: { id: "agent:authsu:019e2a111" } },
    {
      page_id: "p1",
      message: "Working",
    },
  );
  assert.deepEqual(reported.actor, { id: "agent:authsu:019e2a111" });
  assert.deepEqual(activity.snapshotOf().progress[0].actor, { id: "agent:authsu:019e2a111" });
  for (const bad of ["019e2a111", "agent:unknown:x"])
    assert.throws(
      () =>
        activity.report(
          doc,
          { ...base, actor: { id: bad } },
          {
            page_id: "p1",
            message: "Bad",
          },
        ),
      { status: 401, code: "actor_invalid" },
    );
});

test("viewer attribution uses profile names and never promotes client agent labels", () => {
  const verifiedAuthor = {
    principal: "user:authsu:ada",
    displayName: "Ada Lovelace",
    driver: "Agent",
    actor: { id: "019e2a999999" },
  };
  assert.equal(isAgentAuthor(verifiedAuthor), true);
  assert.notEqual(
    actorKey(verifiedAuthor),
    actorKey({ ...verifiedAuthor, actor: { id: "019e2b000000" } }),
  );
  const profiles = {
    users: {
      "user:authsu:ada": { displayName: "Ada Lovelace", pictureUrl: null, removed: false },
      "user:kilo:ada": { displayName: "Ada Lovelace", pictureUrl: null, removed: false },
    },
    agents: {
      "agent:authsu:019e2a999999": { displayName: "Reviewer", pictureUrl: null, removed: false },
    },
  };
  const attr = attribution(verifiedAuthor, profiles);
  assert.equal(attr.agent, true);
  assert.equal(attr.name, "Reviewer");
  assert.equal(attr.label, "Reviewer on behalf of Ada Lovelace");
  assert.equal(bylineText(verifiedAuthor), "Agent for Collaborator");

  assert.equal(
    presenceLabel({ displayName: "Ada Lovelace", driver: "Agent", actor: { id: "019e2a999999" } }),
    "Agent · Collaborator",
  );
  assert.equal(
    activityIdentity({
      displayName: "Ada Lovelace",
      driver: "Agent",
      actor: { id: "019e2a999999" },
    }).label,
    "Agent on behalf of Collaborator",
  );

  // A client label is metadata, not a verified profile identifier.
  const kiloAuthor = {
    principal: "user:kilo:ada",
    displayName: "Ada Lovelace",
    driver: "Kilo",
    agent: { name: "Reviewer", model: "claude-opus" },
  };
  const kiloAttr = attribution(kiloAuthor, profiles);
  assert.equal(kiloAttr.agent, false);
  assert.equal(kiloAttr.name, "Ada Lovelace");
  assert.equal(kiloAttr.via, null);
  assert.equal(kiloAttr.model, null);
  assert.equal(bylineText(kiloAuthor), "Collaborator");
});
