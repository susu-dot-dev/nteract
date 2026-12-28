import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { createAuthsuFixture } from "../scripts/fixtures/local-authsu.mjs";
import { initializePage } from "../model/page.ts";
import { nodeAddresses } from "../model/addresses.ts";
import { Page } from "./index.ts";
import { plainStub } from "./plain-stub.mjs";
import { headsFor } from "./revisions.ts";
import { applyLifecycle } from "./page-lifecycle-host.ts";
import { MEMBER_FORMATS } from "../model/document-types.ts";
import { PageReferenceStore } from "./page-reference-store.ts";
import { formatAgentId } from "../model/agent-id.ts";
import { IDENTITY_PROVIDER } from "../identity-provider.ts";
import { run } from "./page-router.ts";

class Storage {
  values = new Map();
  syncs = 0;
  fault;
  async get(key) {
    return structuredClone(this.values.get(key));
  }
  async put(key, value) {
    if (typeof key === "object") {
      for (const [name, entry] of Object.entries(key)) await this.put(name, entry);
      return;
    }
    if (this.fault === "metadata" && key === "host/document") throw Error("metadata failed");
    this.values.set(key, structuredClone(value));
  }
  async delete(key) {
    if (Array.isArray(key)) {
      for (const name of key) this.values.delete(name);
      return;
    }
    this.values.delete(key);
  }
  async list({ prefix = "" } = {}) {
    return new Map([...this.values].filter(([key]) => key.startsWith(prefix)));
  }
  async sync() {
    this.syncs++;
    if (this.fault === "final-sync" && this.syncs >= 2) throw Error("sync failed");
  }
}
const pageId = "33333333-3333-4333-8333-333333333333";

// Longer than the suggested title, with a part that can stand alone.
const title = "Launch plan for Pages: scope, owners, and the open decisions we have";

for (const fault of ["metadata", "flush", "final-sync"]) {
  test(`create retries ${fault} failure before returning its original receipt`, async (t) => {
    const auth = createAuthsuFixture();
    t.mock.method(globalThis, "fetch", auth.fetch);
    const storage = new Storage();
    storage.fault = fault;
    let doc;
    let flushes = 0;
    const handle = { doc: () => doc, on() {}, off() {} };
    const page = Object.assign(Object.create(Page.prototype), {
      ready: Promise.resolve(),
      env: auth.env,
      ctx: { id: { name: pageId }, storage },
      policy: { account() {} },
      pageReferences: () => ({ ensure: async () => {} }),
      repo: {
        async import(bytes) {
          const imported = A.load(bytes);
          doc = doc ? A.merge(doc, imported) : imported;
          return handle;
        },
        async flush() {
          flushes++;
          if (storage.fault === "flush") throw Error("flush failed");
        },
      },
      get plain() {
        return plainStub(this.repo);
      },
    });
    const token = auth.token();
    const request = () =>
      new Request("https://pages.invalid/internal/create", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "x-pages-driver": "ChatGPT" },
        body: JSON.stringify({
          page_id: pageId,
          title,
          markdown: `# ${title}\n\nOriginal content\n\n4. Fourth step`,
        }),
      });
    assert.equal((await page.run(request())).status, 500);
    const receipt = structuredClone(page.metadata.createdReceipt);
    assert.deepEqual(
      receipt.warnings.map(({ code }) => code),
      ["title_too_long", "opening_heading_repeats_title", "list_numbers_reset"],
    );
    assert.equal(receipt.title, title);
    const [tooLong, opening, lists] = receipt.warnings;
    assert.equal(tooLong.suggested_title, "Launch plan for Pages");
    assert.deepEqual(lists.lists, [{ start: 4, first_item: "Fourth step" }]);
    assert.equal(opening.heading, title);
    // Its nodes' ids, so the first edit needs no read; the warning names the
    // heading by its id.
    const key = Object.keys(doc.blocks)[0];
    assert.deepEqual(receipt.nodes, nodeAddresses(doc, key));
    assert.equal(receipt.node_id, undefined);
    assert.equal(receipt.nodes.length, 3);
    assert.equal(opening.node_id, receipt.nodes[0]);
    const recordedCreation = await storage.get("host/creation");
    if (recordedCreation)
      assert.deepEqual(recordedCreation.creatorReference, {
        principal: `user:anaconda-fixture:${auth.subject}`,
        agentId: `agent:authsu:${auth.agentId}`,
      });
    assert.deepEqual(
      recordedCreation?.metadata.createdReceipt ??
        (await storage.get("host/document")).createdReceipt,
      receipt,
    );
    assert.equal((await page.run(request())).status, 500);
    doc = A.change(doc, (draft) => {
      draft.concurrentNote = "Keep this edit";
      A.updateText(draft, ["title"], "Changed title");
      initializePage(draft, "## Changed section\n\nKeep this later body edit.");
    });
    storage.fault = undefined;
    const retry = await page.run(request());
    assert.equal(retry.status, 200);
    // The reply is the recorded receipt, its heads named by the revision
    // minted with the creation intent.
    const { heads: _heads, ...expected } = receipt;
    assert.deepEqual(await retry.json(), expected);
    assert.deepEqual(await headsFor(storage, "page", receipt.revision), receipt.heads);
    assert.ok(A.hasHeads(doc, receipt.heads));
    assert.equal(doc.concurrentNote, "Keep this edit");
    assert.equal(doc.title, "Changed title");
    assert.match(doc.blocks[Object.keys(doc.blocks)[0]].richText, /Keep this later body edit/);
    assert.equal(A.view(doc, receipt.heads).title, title);
    assert.deepEqual(await storage.get("host/document"), page.metadata);
    assert.equal(await storage.get("host/creation"), undefined);
    assert.ok(flushes >= 1);
    assert.ok(storage.syncs >= 2);
  });
}

test("restart does not replay an old creation over a persisted deletion", async (t) => {
  const storage = new Storage();
  // A deleted Page's record from an earlier build has no comments_doc; it
  // still boots and answers as deleted.
  const metadata = { pageId, documentId: "unused", deleted: true };
  await storage.put("host/document", metadata);
  await storage.put("host/creation", {
    metadata: { ...metadata, deleted: false },
    bytes: new Uint8Array(),
  });
  let replays = 0;
  t.mock.method(Page.prototype, "finishCreation", async function (intent) {
    replays++;
    this.metadata = intent.metadata;
    this.handle = {};
  });
  const page = new Page({ storage, blockConcurrencyWhile: (fn) => fn() }, {});
  t.after(() => page.plain?.close());
  await page.ready;
  assert.equal(replays, 0);
  assert.equal(page.metadata.deleted, true);
});

test("creation replay fences import behind the original verified creator reference", async () => {
  const storage = new Storage();
  const references = new PageReferenceStore(storage);
  const agentId = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "creator-agent");
  const intent = {
    metadata: { pageId, documentId: "initial-doc", documentFormats: { ...MEMBER_FORMATS } },
    bytes: new Uint8Array([1, 2, 3]),
    creatorReference: { principal: "creator", agentId },
  };
  const calls = [];
  let failure = true;
  const host = {
    pageReferences: () => ({
      ensure: async (input) => {
        calls.push(["ensure", input]);
        if (failure) throw Error("reference failed");
        await references.ensure(input);
      },
    }),
    plain: { serve: (...args) => calls.push(["serve", ...args]) },
    repo: {
      import: async (bytes, options) => {
        calls.push(["import", bytes, options]);
        return {};
      },
    },
    loadComments: async () => {},
    watchContent: async () => {},
  };
  await assert.rejects(
    applyLifecycle(host, [{ type: "importDocument" }], { intent }),
    /reference failed/,
  );
  assert.equal(
    calls.some(([kind]) => kind === "import" || kind === "serve"),
    false,
  );
  failure = false;
  await applyLifecycle(host, [{ type: "importDocument" }], { intent });
  assert.deepEqual(calls[1], [
    "ensure",
    { people: ["creator"], agents: [{ principal: "creator", agentId }] },
  ]);
  assert.deepEqual(
    calls.find(([kind]) => kind === "import"),
    ["import", intent.bytes, { docId: "initial-doc", unattributedImport: true }],
  );
  assert.deepEqual(
    await new PageReferenceStore(storage).intersect({
      people: ["creator", "retry-caller"],
      agents: [
        { principal: "creator", agentId },
        { principal: "retry-caller", agentId },
      ],
    }),
    { people: ["creator"], agents: [{ principal: "creator", agentId }] },
  );
});

test("old creation intents do not invent a creator or actor on replay", async () => {
  let imported = false;
  const host = {
    pageReferences: () => {
      throw Error("old intent has no verified reference");
    },
    plain: { serve: () => {} },
    repo: {
      import: async (_bytes, options) => {
        assert.deepEqual(options, { docId: "old-doc", unattributedImport: true });
        imported = true;
        return {};
      },
    },
    loadComments: async () => {},
    watchContent: async () => {},
  };
  await applyLifecycle(host, [{ type: "importDocument" }], {
    intent: {
      metadata: {
        pageId,
        documentId: "old-doc",
        owner: "owner",
        documentFormats: { ...MEMBER_FORMATS },
      },
      bytes: new Uint8Array([1]),
    },
  });
  assert.equal(imported, true);
});

test("delegated creation pins the actual verified creator rather than the owner", async () => {
  const storage = new Storage();
  const agentId = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "creator-agent");
  const identity = { principal: "creator", canWrite: true, actor: { id: agentId } };
  let intent;
  const host = {
    env: {},
    ready: Promise.resolve(),
    ctx: { id: { name: pageId }, storage },
    documentReady: async () => {},
    ensureRehydrated: async () => {},
    requireDelegatedCreation: async () => ({}),
    initializeRepo: async () => {},
    finishCreation: async (value) => {
      intent = value;
    },
    createdReply: async (receipt) => receipt,
    armCardDue: async () => {},
    agentRefusal: async (error) => error,
  };
  const response = await run(
    host,
    new Request("https://pages.invalid/internal/create", {
      method: "POST",
      body: JSON.stringify({ page_id: pageId, owner: "owner", title: "Test" }),
    }),
    { identity },
    async () => ({}),
  );
  assert.equal(response.status, 201);
  assert.equal(intent.metadata.owner, "owner");
  assert.deepEqual(intent.creatorReference, { principal: "creator", agentId });
  assert.deepEqual((await storage.get("host/creation")).creatorReference, intent.creatorReference);
});

test("creationReference keeps canonical actor ids and rejects legacy bare or unknown ones", async () => {
  const { creationReference } = await import("./page-host-types.ts");
  const agentId = formatAgentId(IDENTITY_PROVIDER.AUTHSU, "agent/1");
  assert.deepEqual(creationReference({ principal: "creator", actor: { id: agentId } }), {
    principal: "creator",
    agentId,
  });
  for (const id of ["agent/1", "agent:unknown:1"])
    assert.throws(
      () => creationReference({ principal: "creator", actor: { id } }),
      (error) => error?.status === 401 && error?.code === "actor_invalid",
      id,
    );
});

test("Page deletion retries private reference purge after a restart", async () => {
  const storage = new Storage();
  let references = new PageReferenceStore(storage);
  await references.ensure({ people: ["alice"] });
  const calls = [];
  const host = {
    ctx: { storage },
    metadata: { pageId, documentId: "page-doc" },
    pageReferences: () => references,
    forgetContent: async () => {},
    storedViewIds: async () => [],
    servedViews: () => [],
    repo: { delete: async (id) => calls.push(id) },
    dropSources: () => {},
    dropState: () => {},
    dropViews: () => {},
    deleteAssets: async () => {},
    plain: { forget: async () => {} },
  };
  const sync = storage.sync.bind(storage);
  storage.sync = async () => {
    storage.sync = sync;
    throw Error("purge barrier failed");
  };
  await assert.rejects(applyLifecycle(host, [{ type: "deleteDocument" }]), /purge barrier failed/);
  assert.deepEqual(calls, []);
  references = new PageReferenceStore(storage);
  await applyLifecycle(host, [{ type: "deleteDocument" }]);
  assert.deepEqual(calls, ["page-doc"]);
  assert.equal(
    [...storage.values.keys()].some((key) => key.startsWith("plain/page-references/")),
    false,
  );
  assert.throws(() => references.ensure({ people: ["late"] }), /not open/);
  references = new PageReferenceStore(storage);
  await applyLifecycle(host, [{ type: "deleteDocument" }]);
  assert.equal(
    [...storage.values.keys()].some((key) => key.startsWith("plain/page-references/")),
    false,
  );
});
