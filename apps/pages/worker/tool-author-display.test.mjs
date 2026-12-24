import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { upsertUserProfile, upsertVerifiedAgentProfile } from "./principal-profiles-store.ts";
import { formatAgentId } from "../model/agent-id.ts";
import { IDENTITY_PROVIDER } from "../identity-provider.ts";
import { attachToolAuthorProfiles } from "./tool-author-display.ts";
import worker from "./index.ts";
import { fixture, pageId } from "./trash-fixture.mjs";

test("tool author profiles are limited to explicit output fields and leave the input untouched", async (t) => {
  const db = sqliteD1(t).open();
  await upsertUserProfile(db, { principal: "person", displayName: "Current" });
  await upsertUserProfile(db, { principal: "secret", displayName: "Private" });
  const agentId = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "legacy");
  await upsertVerifiedAgentProfile(db, {
    agentId,
    ownerPrincipal: "person",
    displayName: "Current agent",
  });
  const original = {
    source: {
      producer: { by: { principal: "person", displayName: "Old", actor: { id: "legacy" } } },
      history: [{ by: { principal: "missing", displayName: "Old history" } }],
      text: { by: { principal: "secret", displayName: "Content" } },
    },
    view: {
      producer: { by: { principal: "person", displayName: "Old view" } },
      spec: { author: { principal: "secret", displayName: "Spec" } },
    },
    comments: [{ messages: [{ author: { principal: "person", displayName: "Old comment" } }] }],
    presence: {
      participants: [{ principal: "person", displayName: "Old presence" }],
      agents: [{ principal: "person", displayName: "Old activity", actor: { id: "legacy" } }],
    },
    blocks: [{ author: { principal: "secret", displayName: "Block" } }],
  };
  const before = structuredClone(original);
  const queries = [];
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const statement = prepare(sql);
    if (!sql.includes("FROM pages_users") || !sql.includes(" IN ")) return statement;
    return {
      ...statement,
      bind(...values) {
        queries.push(values);
        return statement.bind(...values);
      },
    };
  };
  const result = await attachToolAuthorProfiles(original, "read_page", db);
  assert.deepEqual(original, before);
  assert.deepEqual(result.source.producer.by, {
    principal: "person",
    displayName: "Old",
    actor: { id: "agent:authsu:legacy" },
  });
  assert.equal(result.source.history[0].by.displayName, "Old history");
  assert.equal(result.view.producer.by.displayName, "Old view");
  assert.equal(result.comments[0].messages[0].author.displayName, "Old comment");
  assert.equal(result.presence.participants[0].displayName, "Old presence");
  assert.equal(result.presence.agents[0].actor.id, agentId);
  assert.equal(result.profiles.users.person.displayName, "Current");
  assert.equal(result.profiles.agents[agentId].displayName, "Current agent");
  assert.equal(result.profiles.users.secret, undefined);
  assert.deepEqual(result.blocks, original.blocks);
  assert.deepEqual(result.view.spec, original.view.spec);
  assert.deepEqual(result.source.text, original.source.text);
  assert.deepEqual(new Set(queries.flat()), new Set(["person", "missing"]));
});

test("profile failure leaves compatibility authors unchanged and returns no profiles", async (t) => {
  const db = sqliteD1(t).open();
  await upsertUserProfile(db, { principal: "person", displayName: "Current" });
  db.mode = "fail";
  const original = {
    writers: [{ principal: "person", displayName: "Snapshot" }, { recorded: false }],
    comments: [{ messages: [{ author: { principal: "person", displayName: "Snapshot" } }] }],
  };
  const projected = await attachToolAuthorProfiles(original, "read_page_changes", db);
  assert.equal(projected.writers[0].displayName, "Snapshot");
  assert.deepEqual(projected.writers[1], { recorded: false });
  assert.equal(projected.comments[0].messages[0].author.displayName, "Snapshot");
  assert.deepEqual(projected.profiles, { users: {}, agents: {} });
  assert.equal(original.writers[0].displayName, "Snapshot");
});

test("presence returns person and agent profiles separately from identity fields", async (t) => {
  const db = sqliteD1(t).open();
  const agentId = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "worker");
  await upsertUserProfile(db, { principal: "person", displayName: "Current person" });
  await upsertVerifiedAgentProfile(db, {
    agentId,
    ownerPrincipal: "person",
    displayName: "Current agent",
  });
  const presence = {
    participants: [{ principal: "person", displayName: "Old person" }],
    agents: [{ principal: "person", displayName: "Old agent owner", actor: { id: "worker" } }],
    progress: [],
  };
  const projected = await attachToolAuthorProfiles(presence, "read_page_presence", db);
  assert.equal(projected.participants[0].displayName, "Old person");
  assert.equal(projected.agents[0].displayName, "Old agent owner");
  assert.equal(projected.agents[0].actor.id, agentId);
  assert.equal(projected.profiles.users.person.displayName, "Current person");
  assert.equal(projected.profiles.agents[agentId].displayName, "Current agent");
  assert.equal(presence.agents[0].actor.id, "worker");
});

test("the Page host enforces access before projecting HTTP and MCP read authors", async (t) => {
  const db = sqliteD1(t).open();
  const f = await fixture(t, {
    env: { DB: db, NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid" },
  });
  await upsertUserProfile(db, { principal: f.member, displayName: "Current member" });
  const baseline = await f.tool("owner", "read_page", { comments: "all" });
  assert.equal(baseline.status, 200);
  assert.equal(baseline.body.comments[0].messages[0].author.displayName, "");
  assert.equal(baseline.body.profiles.users[f.member].displayName, "Current member");
  const denied = await f.tool("stranger", "list_page_comments");
  assert.equal(denied.status, 403);
  assert.equal(denied.body.comments, undefined);
  const args = { page_id: pageId, since_revision: baseline.body.revision, comments: "all" };
  const http = await worker.fetch(
    new Request("https://pages.invalid/api/tools", {
      method: "POST",
      headers: { authorization: `Bearer ${f.tokens.owner}`, "content-type": "application/json" },
      body: JSON.stringify({ operation: "read_page_changes", arguments: args }),
    }),
    f.env,
  );
  assert.equal(http.status, 200);
  const changed = await http.json();
  assert.equal(changed.comments[0].messages[0].author.displayName, "");
  assert.equal(changed.profiles.users[f.member].displayName, "Current member");
  const mcp = await worker.fetch(
    new Request("https://pages.invalid/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${f.tokens.owner}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_page_comments", arguments: { page_id: pageId } },
      }),
    }),
    f.env,
  );
  assert.equal(mcp.status, 200);
  const result = (await mcp.json()).result;
  assert.notEqual(result.isError, true);
  assert.equal(result.structuredContent.comments[0].messages[0].author.displayName, "");
  assert.equal(result.structuredContent.profiles.users[f.member].displayName, "Current member");
});
