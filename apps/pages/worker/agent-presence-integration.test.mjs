import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { createAuthFixture } from "../auth-fixtures.mjs";
import { APP_CLIENT_SECRET, startLocalAuthsu } from "../scripts/fixtures/local-authsu.mjs";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { createPageData, initializePage, orderedBlockIds } from "../model/page.mjs";
import { resolvePeerSelection } from "../model/presence.mjs";
import { blockAddress } from "../model/addresses.mjs";
import worker, { Page } from "./index.mjs";
import { DocumentPolicy } from "./policy.mjs";
import { authenticate } from "./auth.mjs";
import { plainStub } from "./plain-stub.mjs";
import { headsFor } from "./revisions.mjs";
import { MEMBER_FORMATS } from "../model/document-types.mjs";

const pageId = "33333333-3333-4333-8333-333333333333";
class Storage {
  values = new Map();
  // Tests can hold a read here to let native edits land mid-call.
  gate = null;
  async get(key) {
    if (this.gate) await this.gate(key);
    return structuredClone(this.values.get(key));
  }
  async put(key, value) {
    if (typeof key === "object") {
      for (const [name, entry] of Object.entries(key)) await this.put(name, entry);
      return;
    }
    this.values.set(key, structuredClone(value));
  }
  async delete(key) {
    this.values.delete(key);
  }
  async list({ prefix = "", limit = Infinity, startAfter } = {}) {
    return new Map(
      [...this.values]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .filter(([key]) => key.startsWith(prefix) && (!startAfter || key > startAfter))
        .slice(0, limit),
    );
  }
  async sync() {}
}

/** A Page host reached through the real gateway. `agent` is the authsu agent
 * the caller is: an authsu token for the Page's owner and that agent, the only
 * credential that names one. With `agent: null` the owner uses their API key
 * and acts alone, which publishes no agent caret. */
async function fixture(t, { agent = "agent-1" } = {}) {
  const auth = await createAuthFixture();
  // The fixture's fetch answers only its API-key lookup; authsu is a loopback
  // server, so its calls pass through.
  const realFetch = globalThis.fetch;
  const loopback = new Set();
  t.mock.method(globalThis, "fetch", (url, options) =>
    loopback.has(new URL(String(url)).origin) ? realFetch(url, options) : auth.fetch(url, options),
  );
  const authsu = await startLocalAuthsu({
    appOrigin: "https://pages.invalid",
    appClientSecret: APP_CLIENT_SECRET,
  });
  t.after(() => authsu.close());
  loopback.add(authsu.origin);
  // authsu's people are the fixture's people, under the same namespace.
  auth.env.DB = sqliteD1(t).open();
  auth.env.NOTEBOOK_CLOUD_LOCAL_OIDC = "true";
  auth.env.PAGES_AUTHSU_PRINCIPAL_NAMESPACE = "user:anaconda-fixture";
  const apiKey = auth.apiKey();
  const token = agent
    ? (() => {
        auth.env.PAGES_AUTHSU_URL = authsu.origin;
        auth.env.PAGES_AUTHSU_CLIENT_SECRET = APP_CLIENT_SECRET;
        return authsu.appToken(
          { id: auth.subject, name: "Fixture Person" },
          { resource: "https://pages.invalid", scope: "pages:read pages:write", agentId: agent },
        ).token;
      })()
    : apiKey;
  let doc = A.change(A.from(createPageData({ pageId })), (draft) =>
    initializePage(draft, "## Rollout\n\nShip on Monday to five users.\n\nAnother fade here."),
  );
  const broadcasts = [];
  const storage = new Storage();
  const handle = Object.assign(new EventEmitter(), {
    doc: () => doc,
    async update(fn) {
      doc = fn(doc);
    },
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
      owner: null,
      deleted: false,
      acl: { revision: 0, members: {}, invites: {} },
    },
    handle,
    cacheTitle() {},
    flush: async () => {},
  });
  page.policy = new DocumentPolicy({ metadata: () => page.metadata });
  // The MCP endpoint builds absolute URLs from the configured public origin.
  auth.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN ??= "https://pages.invalid";
  // An authsu agent token is limited to /mcp, so an agent calls the tools
  // there. A person's API key calls /api/tools.
  const call = async (operation, args = {}, session) => {
    if (agent) return mcp(operation, args, session);
    return plain(operation, args, session);
  };
  const plain = async (operation, args = {}, session) => {
    const response = await worker.fetch(
      new Request("https://pages.invalid/api/tools", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          ...(session && { "mcp-session-id": session }),
        },
        body: JSON.stringify({ operation, arguments: { page_id: pageId, ...args } }),
      }),
      auth.env,
    );
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
  };
  // The same tool through the MCP endpoint, as an MCP client sends it.
  const mcp = async (operation, args = {}, session) => {
    const response = await worker.fetch(
      new Request("https://pages.invalid/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          ...(session && { "mcp-session-id": session }),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: operation, arguments: { page_id: pageId, ...args } },
        }),
      }),
      auth.env,
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.ok(!body.result?.isError, JSON.stringify(body));
    return body.result.structuredContent;
  };
  // The fixture's caller owns the Page.
  const identity = await authenticate(
    new Request(agent ? "https://pages.invalid/mcp" : "https://pages.invalid/api/tools", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    auth.env,
  );
  page.metadata.owner = identity.principal;
  page.observeActivity();
  t.after(() => {
    page.activity?.close();
  });
  auth.env.PAGES = { getByName: () => page };
  const patch = async (operations, key = crypto.randomUUID()) => {
    const auth = await call("read_page", { include_content: false });
    return call("edit_page", {
      operations,
      revision: auth.revision,
      nonce: key,
    });
  };
  return {
    mcp,
    // The full roster read_page_presence serves at the host. The caller's own
    // entry stays in it; read_page drops that entry from what it returns.
    roster: () => page.activityState().read(doc),
    page,
    handle,
    storage,
    call,
    patch,
    broadcasts,
    doc: () => doc,
    blockId: () => orderedBlockIds(doc)[0],
    block: () => blockAddress(doc, orderedBlockIds(doc)[0]),
    agents: () => broadcasts.filter((b) => b.kind === "page-activity").at(-1)?.agents ?? [],
  };
}

test("a committed edit_page publishes the agent's caret over its new text", async (t) => {
  const f = await fixture(t);
  const receipt = await f.patch([
    { op: "replace_match", node_id: f.block(), match_text: "Monday", replacement: "Tuesday" },
  ]);
  assert.equal(receipt.result.edits[0].matched, 1);
  assert.deepEqual(Object.keys(receipt.result.edits[0]).sort(), ["matched", "node_id", "op"]);
  const [agent] = f.agents();
  assert.equal(agent.driver, "Agent");
  assert.deepEqual(agent.actor, { id: "agent-1" });
  assert.equal(agent.state, "active");
  const [target] = agent.targets;
  assert.equal(target.kind, "text");
  assert.deepEqual(target.heads, await headsFor(f.storage, "page", receipt.revision));
  assert.equal(resolvePeerSelection(f.doc(), target).quote, "Tuesday");
  // Cursors live only in the broadcast, never in a stored journal entry.
  const stored = JSON.stringify([...f.storage.values.values()]);
  assert.ok(!stored.includes(target.start));
  assert.ok(!stored.includes(target.end));
});

test("a retried patch replays its receipt without publishing a new caret", async (t) => {
  const f = await fixture(t);
  const auth = await f.call("read_page", { include_content: false });
  const args = {
    operations: [
      { op: "format_match", node_id: f.block(), match_text: "five", add: { strong: true } },
    ],
    revision: auth.revision,
    nonce: "retry-once",
  };
  const first = await f.call("edit_page", args);
  const seq = f.agents()[0].seq;
  const revision = f.broadcasts.filter((b) => b.kind === "page-activity").at(-1).revision;
  const again = await f.call("edit_page", args);
  assert.deepEqual(again, first);
  assert.equal(f.agents()[0].seq, seq);
  assert.equal(f.broadcasts.filter((b) => b.kind === "page-activity").at(-1).revision, revision);
});

test("block operations target the block; targeted reads show reading markers", async (t) => {
  const f = await fixture(t);
  // An insert with no anchor writes into the last block: a text range there.
  await f.patch([{ op: "insert_markdown", markdown: "More words." }]);
  let [agent] = f.agents();
  assert.equal(agent.targets[0].kind, "text");
  assert.equal(agent.targets[0].block_id, f.blockId());
  assert.equal(resolvePeerSelection(f.doc(), agent.targets[0]).quote, "\nMore words.");
  // A block's id makes a new block, and the target is that block.
  await f.patch([
    {
      op: "insert_markdown",
      markdown: "A new block.",
      after_node_id: blockAddress(f.doc(), f.blockId()),
    },
  ]);
  [agent] = f.agents();
  assert.deepEqual(Object.keys(agent.targets[0]).sort(), ["block_id", "kind"]);
  assert.equal(agent.targets[0].kind, "block");
  assert.equal(agent.targets[0].block_id, orderedBlockIds(f.doc())[1]);

  await f.call("read_page", { search: ["fade"] });
  [agent] = f.agents();
  assert.equal(agent.state, "reading");
  assert.equal(agent.targets[0].kind, "hit");
  assert.equal(resolvePeerSelection(f.doc(), agent.targets[0]).quote, "fade");

  // A whole-page read says nothing about intent and changes nothing.
  const revision = f.broadcasts.filter((b) => b.kind === "page-activity").at(-1).revision;
  await f.call("read_page", {});
  assert.equal(f.broadcasts.filter((b) => b.kind === "page-activity").at(-1).revision, revision);

  const presence = await f.roster();
  assert.equal(presence.agents[0].targets[0].quote, "fade");
});

test("the caret names the verified agent, whatever the client sends", async (t) => {
  const f = await fixture(t, { agent: "agent-7" });
  await f.call("read_page", { search: ["fade"] });
  const [agent] = f.agents();
  assert.equal(agent.driver, "Agent");
  assert.deepEqual(agent.actor, { id: "agent-7" });
  assert.equal(Object.hasOwn(agent, "agent"), false, "no client label is published");
});

test("a person's own API key acts alone and publishes no agent caret", async (t) => {
  const f = await fixture(t, { agent: null });
  await f.call("read_page", { search: ["fade"] });
  assert.deepEqual(f.agents(), []);
  const receipt = await f.patch([
    { op: "replace_match", node_id: f.block(), match_text: "Monday", replacement: "Tuesday" },
  ]);
  assert.equal(receipt.result.edits[0].matched, 1);
  assert.deepEqual(f.agents(), []);
});

test("reading markers name what the agent read, even if text lands during the read", async (t) => {
  const f = await fixture(t);
  const id = f.blockId();
  // Suspend the read at its first storage access, after its snapshot.
  let release, arrived;
  const held = new Promise((resolve) => (release = resolve));
  const reached = new Promise((resolve) => (arrived = resolve));
  f.storage.gate = async () => {
    f.storage.gate = null;
    arrived();
    await held;
  };
  const reading = f.call("read_page", { search: ["fade"] });
  await reached;
  // Someone types a new paragraph with another match before the one read.
  await f.handle.update((doc) =>
    A.change(doc, (d) => A.splice(d, ["blocks", id, "richText"], 0, 0, "A fade first. ")),
  );
  release();
  const body = await reading;
  const [agent] = f.agents();
  assert.equal(agent.targets.length, 1, "only the hit the agent read");
  assert.deepEqual(agent.targets[0].heads, await headsFor(f.storage, "page", body.revision));
  const range = resolvePeerSelection(f.doc(), agent.targets[0]);
  assert.equal(range.quote, "fade");
  assert.ok(range.start_utf16 > "A fade first. ".length, "the original hit, carried forward");
});

test("an agent's caret carries an MCP session only on /mcp", async (t) => {
  const f = await fixture(t);
  await f.mcp("read_page", { search: ["fade"] }, "11111111-2222-4333-8444-555555555555");
  await f.mcp("read_page", { search: ["fade"] }, "not a valid id!").catch(() => {});
  const agents = f.agents();
  assert.equal(agents.length, 1, "one agent, one session");
  assert.match(agents[0].session, /^[0-9a-f]{16}$/);
});

test("/api/tools ignores an MCP session header, even a malformed one", async (t) => {
  const f = await fixture(t, { agent: null });
  await f.call("read_page", { search: ["fade"] }, "11111111-2222-4333-8444-555555555555");
  await f.call("read_page", { search: ["fade"] }, "not a valid id!");
  // A person alone publishes no caret, and no session is minted for one.
  assert.deepEqual(f.agents(), []);
});

test("two MCP sessions of one agent show as two carets through /mcp", async (t) => {
  const f = await fixture(t);
  await f.mcp("read_page", { search: ["fade"] }, "11111111-2222-4333-8444-555555555555");
  await f.mcp("read_page", { search: ["fade"] }, "66666666-7777-4888-9999-000000000000");
  const agents = f.agents();
  assert.equal(agents.length, 2);
  assert.notEqual(agents[0].session, agents[1].session);
  for (const agent of agents) assert.match(agent.session, /^[0-9a-f]{16}$/);
  await f.mcp("read_page", { search: ["Monday"] }, "11111111-2222-4333-8444-555555555555");
  assert.equal(f.agents().length, 2);
});

test("read_page omits the caller's own inferred presence and includes another active session's", async (t) => {
  const f = await fixture(t);
  const firstSession = "11111111-2222-4333-8444-555555555555";
  const secondSession = "66666666-7777-4888-9999-000000000000";
  await f.mcp("read_page", { search: ["fade"] }, firstSession);
  const soloRead = await f.mcp("read_page", {}, firstSession);
  assert.equal(soloRead.presence, undefined);
  const otherRead = await f.mcp("read_page", {}, secondSession);
  assert.equal(otherRead.presence?.agents.length, 1);
  assert.equal(otherRead.presence.agents[0].state, "reading");
  assert.equal(otherRead.presence.agents[0].targets[0].quote, "fade");
  // /api/tools read_page also omits its own entry, while read_page_presence keeps the full roster.
  await f.call("read_page", { search: ["Monday"] });
  const apiRead = await f.call("read_page", {});
  assert.deepEqual(
    apiRead.presence?.agents.map((a) => a.targets[0].quote),
    ["fade"],
  );
  const full = await f.roster();
  assert.deepEqual(
    full.agents.map((a) => a.targets[0].quote),
    ["fade", "Monday"],
  );
});
