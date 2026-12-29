import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuthsuFixture } from "../scripts/fixtures/local-authsu.mjs";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import worker, { Catalog } from "./index.ts";
import { migrateSchema } from "./d1-schema.ts";
import { createProfilesFixture, seedUserProfile } from "./profiles-fixture.mjs";
import { listAll } from "./catalog.ts";
import * as A from "@automerge/automerge";
import { generateAutomergeUrl, interpretAsDocumentId } from "../shared/automerge-url.ts";
import { createPageData, initializePage } from "../model/page.ts";
import { browserSession, SESSION_SECRET } from "./browser-session-fixture.mjs";
import { recordOrganizationMemberships } from "./organization-memberships.ts";
import {
  migrateOrgQuota,
  orgQuotaBounds,
  readOrgQuotaUsage,
  resetOrgQuotaCache,
  setOrgQuotaRule,
  upsertOrgQuotaAccount,
} from "./org-quota.ts";
import {
  QUOTA_MIGRATIONS,
  DEFAULT_PAGE_QUOTA,
  MAX_PAGE_QUOTA,
  defaultPageQuota,
  invalidatePageQuotaCache,
  migrateQuotaRules,
  normalizeRuleMatch,
  pageQuotaBounds,
  quotaRefusal,
  resetPageQuotaCache,
  resolvePageQuota,
} from "./page-quota.ts";

const now = 1_800_000_000_000;
const namespace = "user:authsu";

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
    if (Array.isArray(key))
      return key.map((name) => this.values.delete(name)).filter(Boolean).length;
    return this.values.delete(key);
  }
  async sync() {}
  async list({ prefix = "", startAfter, limit = Infinity } = {}) {
    return new Map(
      [...this.values]
        .filter(([key]) => key.startsWith(prefix) && (startAfter === undefined || key > startAfter))
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .slice(0, limit)
        .map(([key, value]) => [key, structuredClone(value)]),
    );
  }
}

/** A D1 with the quota schema and `rules` as [kind, value, limit] rows. */
async function rulesDb(t, rules = []) {
  const db = sqliteD1(t, "pages-quota-").open();
  await migrateQuotaRules(db);
  for (const [kind, value, limit, updatedAt = 1] of rules)
    db.sqlite
      .prepare(
        "INSERT INTO pages_quota_rules (match_kind, match_value, page_limit, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run(kind, value, limit, updatedAt);
  return db;
}

const oauthIdentity = (principal = `${namespace}:user`) => ({
  principal,
  credentialKind: "oauth",
  canWrite: true,
  expiresAt: now + 60_000,
});

test("the target default is 250 unless PAGES_DEFAULT_PAGE_QUOTA sets another", () => {
  assert.equal(DEFAULT_PAGE_QUOTA, 250);
  assert.equal(defaultPageQuota({}), 250);
  assert.equal(defaultPageQuota({ PAGES_DEFAULT_PAGE_QUOTA: "1000" }), 1000);
  assert.equal(defaultPageQuota({ PAGES_DEFAULT_PAGE_QUOTA: " 0 " }), 0);
  for (const malformed of ["-1", "1e3", "ten", "12.5", String(MAX_PAGE_QUOTA + 1)])
    assert.equal(defaultPageQuota({ PAGES_DEFAULT_PAGE_QUOTA: malformed }), 250, malformed);
});

test("rule values accept only exact principals", () => {
  assert.equal(normalizeRuleMatch("principal", "user:authsu:alice"), "user:authsu:alice");
  for (const [kind, value] of [
    ["principal", ""],
    ["principal", " user:authsu:alice "],
    ["principal", "no-colon"],
    ["principal", "user:has space"],
    ["email", "rgbkrk@gmail.com"],
    ["domain", "anaconda.com"],
    ["phone", "anaconda.com"],
  ])
    assert.equal(normalizeRuleMatch(kind, value), null, `${kind} ${value}`);
});

test("the table refuses unknown kinds and negative limits", async (t) => {
  const db = await rulesDb(t);
  const insert = (kind, limit) =>
    db.sqlite
      .prepare(
        "INSERT INTO pages_quota_rules (match_kind, match_value, page_limit, updated_at) VALUES (?, 'user:authsu:x', ?, 1)",
      )
      .run(kind, limit);
  assert.throws(() => insert("phone", 10), /CHECK/);
  assert.throws(() => insert("principal", -1), /CHECK/);
  insert("principal", 0);
  // Migrating again changes nothing.
  await migrateQuotaRules(db);
  assert.deepEqual(db.rows("SELECT version, name FROM pages_quota_schema"), [
    { version: 1, name: "quota_rules" },
    { version: 2, name: "principal_quota_rules" },
  ]);
});

test("upgrading an existing quota table preserves its limits and operator notes", async (t) => {
  const db = sqliteD1(t, "pages-quota-").open();
  await migrateSchema(db, {
    table: "pages_quota_schema",
    migrations: QUOTA_MIGRATIONS.slice(0, 1),
  });
  db.sqlite.exec(`INSERT INTO pages_quota_rules VALUES
    ('email', 'a@example.com', 0, 'paused', 123), ('domain', 'example.com', 750, NULL, 99)`);
  const rows = () => db.rows("SELECT * FROM pages_quota_rules ORDER BY match_kind");
  const before = rows();
  await migrateQuotaRules(db);
  assert.deepEqual(rows(), before);
});

test("one principal rule covers every credential and ignores legacy email/domain rules", async (t) => {
  const principal = "user:authsu:SameUser";
  const db = await rulesDb(t, [
    ["principal", principal, 0],
    ["email", "member@example.com", 1000],
    ["domain", "example.com", 800],
  ]);
  for (const identity of ["oidc", "oauth"].map((credentialKind) => ({
    credentialKind,
    principal,
  }))) {
    assert.deepEqual(await resolvePageQuota({ DB: db }, identity, now), {
      limit: 0,
      source: "principal",
    });
  }
  for (const other of ["user:authsu:sameuser", "user:other:SameUser"])
    assert.equal((await resolvePageQuota({ DB: db }, { principal: other }, now)).limit, 250);
  assert.deepEqual(await resolvePageQuota({ DB: db }, undefined, now), {
    limit: 250,
    source: "default",
  });
});

test("a rule replaces the default, so 0 turns creation off and a lower rule lowers it", async (t) => {
  const db = await rulesDb(t, [
    ["principal", `${namespace}:paused`, 0],
    ["principal", `${namespace}:small`, 5],
  ]);
  const env = { DB: db, PAGES_DEFAULT_PAGE_QUOTA: "1000" };
  assert.deepEqual(await resolvePageQuota(env, oauthIdentity(`${namespace}:paused`), now), {
    limit: 0,
    source: "principal",
  });
  assert.deepEqual(await resolvePageQuota(env, oauthIdentity(`${namespace}:small`), now), {
    limit: 5,
    source: "principal",
  });
  assert.deepEqual(await resolvePageQuota(env, oauthIdentity(`${namespace}:other`), now), {
    limit: 1000,
    source: "default",
  });
});

test("rules are read once per snapshot, and a change shows after it expires", async (t) => {
  const principal = `${namespace}:cached`;
  const db = await rulesDb(t, [["principal", principal, 500]]);
  const env = { DB: db };
  const identity = oauthIdentity(principal);
  assert.equal((await resolvePageQuota(env, identity, now)).limit, 500);
  const reads = db.calls;
  db.sqlite.prepare("UPDATE pages_quota_rules SET page_limit = 600").run();
  for (let index = 0; index < 5; index++)
    assert.equal((await resolvePageQuota(env, identity, now + index)).limit, 500);
  assert.equal(db.calls, reads, "a cached snapshot reads nothing");
  assert.equal((await resolvePageQuota(env, identity, now + pageQuotaBounds.rulesMs)).limit, 600);
});

/** Await `promise` while advancing mocked time `step` ms at a time, at most
 * `limit` ms. Real I/O turns run between steps, so D1 calls still settle. */
async function advance(t, promise, { step = 100, limit = 60_000 } = {}) {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let elapsed = 0; !settled && elapsed <= limit; elapsed += step) {
    for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
    if (!settled) t.mock.timers.tick(step);
  }
  return promise;
}

test("when D1 fails or hangs every account gets the default, and the failure is logged", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  const principal = `${namespace}:outage`;
  for (const mode of ["fail", "hang"]) {
    const db = await rulesDb(t, [["principal", principal, 1000]]);
    const env = { DB: db, PAGES_DEFAULT_PAGE_QUOTA: "300" };
    const identity = oauthIdentity(principal);
    // The schema is ready before the outage starts.
    assert.equal((await resolvePageQuota(env, identity, Date.now())).limit, 1000);
    resetPageQuotaCache(db);
    db.mode = mode;
    const started = Date.now();
    assert.deepEqual(await advance(t, resolvePageQuota(env, identity, Date.now())), {
      limit: 300,
      source: "default",
    });
    // A hung read gives up at its own deadline.
    assert.ok(Date.now() - started <= pageQuotaBounds.readMs, mode);
    // The failure is cached briefly, so an outage costs one read per window.
    const calls = db.calls;
    assert.equal((await resolvePageQuota(env, identity, Date.now())).limit, 300);
    assert.equal(db.calls, calls);
    // Once D1 answers again, the next window reads the rules.
    db.mode = "ok";
    t.mock.timers.tick(pageQuotaBounds.failureMs);
    assert.equal((await resolvePageQuota(env, identity, Date.now())).limit, 1000, mode);
  }
  assert.ok(errors.mock.callCount() >= 2, "each outage is logged");
  // A missing binding is the default too, never unlimited.
  assert.deepEqual(await resolvePageQuota({}, oauthIdentity(principal), now), {
    limit: 250,
    source: "default",
  });
});

test("a schema setup that hangs is abandoned, and a 0 rule applies once D1 recovers", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  // A fresh D1: the first read must create the schema, and it hangs.
  const db = sqliteD1(t, "pages-quota-").open();
  db.mode = "hang";
  const env = { DB: db };
  const principal = `${namespace}:paused`;
  const identity = oauthIdentity(principal);
  assert.deepEqual(await advance(t, resolvePageQuota(env, identity, Date.now())), {
    limit: 250,
    source: "default",
  });
  // D1 recovers and an operator pauses the account.
  db.mode = "ok";
  await migrateQuotaRules(db);
  db.sqlite
    .prepare(
      "INSERT INTO pages_quota_rules (match_kind, match_value, page_limit, updated_at) VALUES ('principal', ?, 0, 1)",
    )
    .run(principal);
  // The failed read is cached for its window, then the next refresh starts a
  // new setup attempt instead of waiting behind the hung one.
  t.mock.timers.tick(pageQuotaBounds.failureMs);
  assert.deepEqual(await advance(t, resolvePageQuota(env, identity, Date.now())), {
    limit: 0,
    source: "principal",
  });
});

test("refusals carry their code, limit and count, and the alpha wording", () => {
  assert.deepEqual(quotaRefusal("page/", { limit: 1000, count: 1000 }), {
    status: 409,
    body: {
      error: "This alpha release allows 1,000 Pages per organization.",
      code: "page_quota_exceeded",
      limit: 1000,
      count: 1000,
    },
  });
  assert.deepEqual(quotaRefusal("trash/", { limit: 250, count: 250 }).body, {
    error:
      "This alpha release allows 250 Pages in Trash per organization. Permanently delete Pages from Trash before moving more Pages there.",
    code: "trash_capacity",
    limit: 250,
    count: 250,
  });
  assert.equal(
    quotaRefusal("page/", { limit: 0, count: 3 }).body.error,
    "Creating Pages is turned off for this organization.",
  );
  assert.equal(
    quotaRefusal("page/", { limit: 1, count: 1 }).body.error,
    "This alpha release allows 1 Page per organization.",
  );
});

/** The gateway in front of one Catalog whose Pages accept every creation. */
async function gateway(
  t,
  { rules = [], orgRules = [], orgId = "org-quota-fixture", env: extra = {} } = {},
) {
  const auth = createAuthsuFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  const db = await rulesDb(t, rules);
  await migrateOrgQuota(db);
  for (const [id, limit] of orgRules)
    await setOrgQuotaRule(db, { orgId: id, pageLimit: limit, updatedAt: 1 });
  const profiles = createProfilesFixture(t, { installWebSocket: false });
  const storage = new Storage();
  const forwarded = [];
  const jobs = [];
  const env = {
    ...auth.env,
    DB: db,
    PROFILES: profiles.namespace,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.invalid",
    ...extra,
    PAGES: {
      getByName: (id) => ({
        fetch: async (request) => {
          const path = new URL(request.url).pathname;
          if (path === "/internal/lifecycle-state")
            return Response.json({ state: "active", revision: 1 });
          if (path === "/internal/lifecycle")
            return Response.json({ state: "trashed", revision: 2 });
          const body = await request.json().catch(() => ({}));
          return Response.json({ page_id: id, title: body.title, heads: ["a".repeat(64)] });
        },
      }),
    },
  };
  const catalog = new Catalog(
    {
      id: { name: `user:anaconda-fixture:${auth.subject}` },
      storage,
      waitUntil: (promise) => jobs.push(promise),
    },
    env,
  );
  env.CATALOGS = {
    getByName: () => ({
      fetch: async (request, init) => {
        forwarded.push(await request.clone().json());
        return catalog.fetch(request, init);
      },
    }),
  };
  const settle = async () => {
    while (jobs.length) await Promise.allSettled(jobs.splice(0));
  };
  const token = auth.token({ ...(orgId !== null && { orgId }) });
  const call = async (operation, args = {}, { autoSettle = true } = {}) => {
    const response = await worker.fetch(
      new Request("https://pages.invalid/api/tools", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "x-pages-driver": "Quota test" },
        body: JSON.stringify({ operation, arguments: args }),
      }),
      env,
    );
    const body = await response.json();
    if (autoSettle) await settle();
    return { status: response.status, body };
  };
  const mcp = async (name, args = {}) => {
    const response = await worker.fetch(
      new Request("https://pages.invalid/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      env,
    );
    const { result } = await response.json();
    await settle();
    return result;
  };
  let keys = 0;
  const create = (args = {}, opts) =>
    call("create_page", { title: "Quota", nonce: `quota-key-${++keys}`, ...args }, opts);
  return {
    auth,
    db,
    profiles,
    env,
    storage,
    catalog,
    forwarded,
    call,
    mcp,
    create,
    settle,
    orgId,
    token,
  };
}

test("the gateway forwards org_id and org_quota beside the caller's arguments", async (t) => {
  const g = await gateway(t, {
    orgRules: [["org-quota-fixture", 2]],
  });
  // A caller-supplied limit or email is an unknown argument, refused before
  // anything is forwarded.
  for (const args of [{ page_limit: 100_000 }, { email: "rgbkrk@gmail.com" }]) {
    const forged = await g.create(args);
    assert.equal(forged.status, 400, JSON.stringify(forged.body));
    assert.equal(forged.body.code, "invalid_arguments");
  }
  assert.equal(g.forwarded.length, 0);
  const first = await g.create();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(g.forwarded.at(-1).org_id, "org-quota-fixture");
  assert.deepEqual(g.forwarded.at(-1).org_quota, { limit: 2, active_count: 0, trash_count: 0 });
  assert.equal(g.forwarded.at(-1).arguments.org_quota, undefined);
  assert.equal((await g.create()).status, 200);
  const refused = await g.create();
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, {
    error: "This alpha release allows 2 Pages per organization.",
    code: "page_quota_exceeded",
    limit: 2,
    count: 2,
  });
  assert.equal((await listAll(g.storage, "page/")).size, 2);
});

test("list_pages reports org quota with personal trash_count", async (t) => {
  const g = await gateway(t, { env: { PAGES_DEFAULT_PAGE_QUOTA: "10" } });
  const initial = (await g.call("list_pages")).body;
  assert.equal(initial.account.display_name, null);
  await seedUserProfile(g.profiles, {
    principal: initial.principal,
    displayName: "Directory Name",
  });
  assert.deepEqual(initial.quota, {
    limit: 10,
    count: 0,
    trash_count: 0,
  });
  await g.create();
  await g.create();
  const listed = await g.call("list_pages");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.account, {
    principal: listed.body.principal,
    display_name: "Directory Name",
  });
  assert.deepEqual(
    (await g.call("list_pages", { kind: "notebook" })).body.account,
    listed.body.account,
  );
  assert.deepEqual(listed.body.quota, { limit: 10, count: 2, trash_count: 0 });
  // A filtered listing reports the same quota numbers.
  assert.deepEqual(
    (await g.call("list_pages", { query: "nothing" })).body.quota,
    listed.body.quota,
  );
  // Another member's trashed Pages count in the org pool, not in caller's personal trash_count.
  await upsertOrgQuotaAccount(g.db, {
    orgId: g.orgId,
    principal: "user:anaconda-fixture:other-member",
    activeCount: 3,
    trashCount: 4,
    countSeq: 1,
  });
  const withOther = (await g.call("list_pages")).body;
  assert.deepEqual(withOther.quota, { limit: 10, count: 5, trash_count: 0 });
});

test("an MCP refusal at the limit carries the code in structuredContent", async (t) => {
  const g = await gateway(t, { orgRules: [["org-quota-fixture", 1]] });
  assert.deepEqual((await g.call("list_pages")).body.quota, { count: 0, trash_count: 0, limit: 1 });
  assert.equal((await g.create()).status, 200);
  const result = await g.mcp("create_page", { title: "Over", nonce: "mcp-over-limit" });
  assert.equal(result.isError, true);
  const expected = {
    error: "This alpha release allows 1 Page per organization.",
    code: "page_quota_exceeded",
    limit: 1,
    count: 1,
  };
  assert.deepEqual(JSON.parse(result.content[0].text), expected);
  assert.deepEqual(result.structuredContent, expected);
});

test("a 0 rule refuses creates and restores but keeps existing Pages", async (t) => {
  const g = await gateway(t);
  const kept = (await g.create()).body.page_id;
  g.db.sqlite
    .prepare(
      "INSERT INTO org_quota_rules (org_id, page_limit, updated_at) VALUES ('org-quota-fixture', 0, 2)",
    )
    .run();
  const t0 = Date.now();
  t.mock.method(Date, "now", () => t0 + orgQuotaBounds.rulesMs);
  const refused = await g.create();
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, {
    error: "Creating Pages is turned off for this organization.",
    code: "page_quota_exceeded",
    limit: 0,
    count: 1,
  });
  const listed = await g.call("list_pages");
  assert.deepEqual(
    listed.body.pages.map((page) => page.page_id),
    [kept],
  );
  assert.deepEqual(listed.body.quota, { limit: 0, count: 1, trash_count: 0 });
});

test("sequential creates stop exactly at the org limit and sync count_seq >= 1 to D1", async (t) => {
  const g = await gateway(t, { env: { PAGES_DEFAULT_PAGE_QUOTA: "3" } });
  for (let i = 0; i < 3; i++) assert.equal((await g.create()).status, 200);
  const refused = await g.create();
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "page_quota_exceeded");
  assert.equal((await listAll(g.storage, "page/")).size, 3);
  assert.equal(await g.storage.get("host/count/active"), 3);
  assert.equal(await g.storage.get("host/count/seq"), 3);
  assert.deepEqual(await readOrgQuotaUsage(g.env, g.orgId), {
    ok: true,
    activeCount: 3,
    trashCount: 0,
  });
});

test("a Catalog with more than 100 uncounted entries initializes countsWithSeq on first write", async (t) => {
  const g = await gateway(t, { env: { PAGES_DEFAULT_PAGE_QUOTA: "150" } });
  // Entries a build without stored counts wrote.
  for (let index = 0; index < 149; index++)
    g.storage.values.set(`page/fill-${String(index).padStart(3, "0")}`, {
      page_id: `fill-${index}`,
    });
  for (let index = 0; index < 120; index++)
    g.storage.values.set(`trash/fill-${String(index).padStart(3, "0")}`, {
      page_id: `trash-${index}`,
      state: "trashed",
    });
  assert.equal(await g.storage.get("host/count/active"), undefined);
  assert.equal((await g.create()).status, 200);
  assert.equal(await g.storage.get("host/count/active"), 150);
  assert.equal(await g.storage.get("host/count/trash"), 120);
  assert.equal(await g.storage.get("host/count/seq"), 1);
  const refused = await g.create();
  assert.equal(refused.status, 409);
  assert.equal(refused.body.count, 150);
});

test("a listing repairs stored counts that disagree with storage and syncs D1", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const g = await gateway(t, { env: { PAGES_DEFAULT_PAGE_QUOTA: "5" } });
  for (let index = 0; index < 3; index++) await g.create();
  // An older build wrote two entries without touching the counts.
  g.storage.values.set("page/old-a", { page_id: "old-a" });
  g.storage.values.set("page/old-b", { page_id: "old-b" });
  assert.equal(await g.storage.get("host/count/active"), 3);
  // A fresh Catalog object reads the stored counts, as after eviction.
  g.catalog.counted = undefined;
  await g.call("list_pages");
  assert.equal(await g.storage.get("host/count/active"), 5);
  assert.equal(warnings.mock.callCount(), 1);
  assert.match(warnings.mock.calls[0].arguments[0], /catalog\.count_repaired/);
  assert.doesNotMatch(warnings.mock.calls[0].arguments[0], /fixture/);
  // D1 now reflects the repaired count, so the next listing and create see 5.
  assert.equal((await g.call("list_pages")).body.quota.count, 5);
  assert.equal((await g.create()).status, 409);
  // Agreeing counts are left alone.
  await g.call("list_pages");
  assert.equal(warnings.mock.callCount(), 1);
});

test("D1 outage fails closed with 503 quota_unavailable on all quota-checked writes, omits quota on list_pages, and still replays completed nonces", async (t) => {
  const g = await gateway(t, { env: { PAGES_DEFAULT_PAGE_QUOTA: "10" } });
  // Create one Page successfully first so we have a completed nonce replay target.
  const firstNonce = "completed-before-outage";
  const created = await g.call("create_page", { title: "Saved", nonce: firstNonce });
  assert.equal(created.status, 200);
  const pageId = created.body.page_id;

  // Simulate D1 outage on org quota reads.
  resetOrgQuotaCache(g.db);
  const originalPrepare = g.db.prepare.bind(g.db);
  g.db.prepare = (sql) => {
    if (sql.includes("org_quota_rules") || sql.includes("org_quota_accounts"))
      throw new Error("D1 outage");
    return originalPrepare(sql);
  };
  t.after(() => {
    g.db.prepare = originalPrepare;
    resetOrgQuotaCache(g.db);
  });

  // list_pages still succeeds, omitting `quota`.
  const listed = await g.call("list_pages");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.quota, undefined);

  // Completed nonce replay still returns its saved receipt even during D1 outage.
  const replay = await g.call("create_page", { title: "Saved", nonce: firstNonce });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, created.body);

  // All quota-checked writes fail closed with retryable 503 quota_unavailable.
  for (const [operation, args] of [
    ["create_page", { title: "Blocked", nonce: "outage-create" }],
    ["create_project", { title: "Blocked Project", nonce: "outage-project" }],
    ["delete_page", { page_id: pageId, nonce: "outage-trash" }],
    ["restore_page", { page_id: pageId, nonce: "outage-restore" }],
  ]) {
    const res = await g.call(operation, args);
    assert.equal(res.status, 503, `${operation}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.code, "quota_unavailable", operation);
    assert.equal(res.body.retryable, true, operation);
  }

  // register_page via /api/pages/register (browser session route) also fails closed.
  g.env.NOTEBOOK_CLOUD_APP_SESSION_SECRET = SESSION_SECRET;
  const principal = `user:anaconda-fixture:${g.auth.subject}`;
  await recordOrganizationMemberships(
    g.env,
    principal,
    [{ id: g.orgId, name: "Quota Org" }],
    Date.now(),
  );
  const sessionHeaders = await browserSession(g.env, principal, {
    origin: "https://pages.invalid",
  });
  const registerPageId = crypto.randomUUID();
  const registerDoc = A.change(
    A.from(createPageData({ pageId: registerPageId, title: "Blocked register" })),
    (draft) => initializePage(draft, "Body"),
  );
  const registerRes = await worker.fetch(
    new Request("https://pages.invalid/api/pages/register", {
      method: "POST",
      headers: {
        ...sessionHeaders,
        "content-type": "application/json",
        "x-pages-driver": "Quota test",
      },
      body: JSON.stringify({
        page_id: registerPageId,
        expected_principal: principal,
        document_id: interpretAsDocumentId(generateAutomergeUrl()),
        initial_snapshot_base64: Buffer.from(A.save(registerDoc)).toString("base64"),
        title: "Blocked register",
        nonce: "outage-register",
      }),
    }),
    g.env,
  );
  assert.equal(registerRes.status, 503);
  const registerBody = await registerRes.json();
  assert.equal(registerBody.code, "quota_unavailable");
  assert.equal(registerBody.retryable, true);
});

test("missing org_id fails closed on writes and omits quota on list_pages", async (t) => {
  const g = await gateway(t, { orgId: null });
  const listed = await g.call("list_pages");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.quota, undefined);
  const created = await g.create();
  assert.equal(created.status, 503);
  assert.equal(created.body.code, "quota_unavailable");
});

test("D1 org usage is authoritative even when local Catalog has 0 Pages", async (t) => {
  const g = await gateway(t, { orgRules: [["org-quota-fixture", 2]] });
  await upsertOrgQuotaAccount(g.db, {
    orgId: g.orgId,
    principal: "user:anaconda-fixture:revoked-member",
    activeCount: 2,
    trashCount: 0,
    countSeq: 1,
  });
  assert.equal((await listAll(g.storage, "page/")).size, 0);
  const refused = await g.create();
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "page_quota_exceeded");
  assert.equal(refused.body.limit, 2);
  assert.equal(refused.body.count, 2);
});

test("listAll reads past any page size", async () => {
  const raw = new Storage();
  for (let index = 0; index < 1234; index++)
    raw.values.set(`page/${String(index).padStart(5, "0")}`, index);
  raw.values.set("pagez", "outside");
  assert.equal((await listAll(raw, "page/")).size, 1234);
  assert.equal((await listAll(raw, "page/", 7)).size, 1234);
  assert.equal((await listAll(raw, "page/", 1234)).size, 1234);
});

test("identity entitlement sits below D1 principal rules and above the deployment default", async (t) => {
  const db = await rulesDb(t, [
    ["principal", "user:authsu:frozen", 0],
    ["email", "capped@example.com", 10],
    ["domain", "corp.example", 50],
  ]);
  const env = { DB: db, PAGES_DEFAULT_PAGE_QUOTA: "250" };

  // Principal rule (including 0 abuse freeze) overrides entitlement.
  assert.deepEqual(
    await resolvePageQuota(
      env,
      { ...oauthIdentity("user:authsu:frozen"), entitledPageLimit: 1000 },
      now,
    ),
    { limit: 0, source: "principal" },
  );
  // Entitlement applies when no principal rule matches, including 0.
  assert.deepEqual(
    await resolvePageQuota(
      env,
      { ...oauthIdentity("user:authsu:u3"), entitledPageLimit: 1000 },
      now,
    ),
    { limit: 1000, source: "entitlement" },
  );
  assert.deepEqual(
    await resolvePageQuota(env, { ...oauthIdentity("user:authsu:u4"), entitledPageLimit: 0 }, now),
    { limit: 0, source: "entitlement" },
  );
  // Invalid entitlements are ignored and fall through to default.
  for (const invalid of [-1, MAX_PAGE_QUOTA + 1, 1.5, NaN, "500"]) {
    assert.deepEqual(
      await resolvePageQuota(
        env,
        { ...oauthIdentity("user:authsu:u5"), entitledPageLimit: invalid },
        now,
      ),
      { limit: 250, source: "default" },
    );
  }
});

test("entitledPageLimit changes within the same snapshot never return a stale cached answer", async (t) => {
  const db = await rulesDb(t, [["principal", "user:authsu:other", 500]]);
  const env = { DB: db };
  const base = oauthIdentity("user:authsu:plan");

  assert.deepEqual(await resolvePageQuota(env, { ...base, entitledPageLimit: 500 }, now), {
    limit: 500,
    source: "entitlement",
  });
  assert.deepEqual(await resolvePageQuota(env, { ...base, entitledPageLimit: 2000 }, now + 1), {
    limit: 2000,
    source: "entitlement",
  });
  assert.deepEqual(await resolvePageQuota(env, base, now + 2), {
    limit: 250,
    source: "default",
  });
});

test("invalidatePageQuotaCache drops the isolate snapshot immediately", async (t) => {
  const db = await rulesDb(t, [["principal", "user:authsu:live", 100]]);
  const env = { DB: db };
  const identity = oauthIdentity("user:authsu:live");

  assert.deepEqual(await resolvePageQuota(env, identity, now), {
    limit: 100,
    source: "principal",
  });
  db.sqlite
    .prepare("UPDATE pages_quota_rules SET page_limit = 900 WHERE match_value = ?")
    .run("user:authsu:live");
  // Still cached before invalidation.
  assert.deepEqual(await resolvePageQuota(env, identity, now + 1), {
    limit: 100,
    source: "principal",
  });
  invalidatePageQuotaCache(db);
  assert.deepEqual(await resolvePageQuota(env, identity, now + 2), {
    limit: 900,
    source: "principal",
  });
});

test("when D1 is unavailable, entitlements never elevate above defaultLimit while 0 stays 0", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  const db = await rulesDb(t, [["principal", "user:authsu:frozen", 0]]);
  const env = { DB: db, PAGES_DEFAULT_PAGE_QUOTA: "300" };
  const elevated = {
    ...oauthIdentity("user:authsu:pro"),
    entitledPageLimit: 1000,
  };
  const lower = {
    ...oauthIdentity("user:authsu:starter"),
    entitledPageLimit: 50,
  };
  const frozen = {
    ...oauthIdentity("user:authsu:provider-frozen"),
    entitledPageLimit: 0,
  };

  // Sanity check while D1 is healthy.
  assert.deepEqual(await resolvePageQuota(env, elevated, Date.now()), {
    limit: 1000,
    source: "entitlement",
  });
  assert.deepEqual(await resolvePageQuota(env, frozen, Date.now()), {
    limit: 0,
    source: "entitlement",
  });

  // During a D1 failure, elevated entitlement is capped at defaultLimit; lower/0 stay intact.
  resetPageQuotaCache(db);
  db.mode = "fail";
  assert.deepEqual(await advance(t, resolvePageQuota(env, elevated, Date.now())), {
    limit: 300,
    source: "default",
  });
  assert.deepEqual(await advance(t, resolvePageQuota(env, lower, Date.now())), {
    limit: 50,
    source: "entitlement",
  });
  assert.deepEqual(await advance(t, resolvePageQuota(env, frozen, Date.now())), {
    limit: 0,
    source: "entitlement",
  });

  // Missing DB binding behaves the same way.
  assert.deepEqual(await resolvePageQuota({ PAGES_DEFAULT_PAGE_QUOTA: "300" }, elevated, now), {
    limit: 300,
    source: "default",
  });
  assert.deepEqual(await resolvePageQuota({ PAGES_DEFAULT_PAGE_QUOTA: "300" }, frozen, now), {
    limit: 0,
    source: "entitlement",
  });
});

test("in-flight D1 read started before invalidatePageQuotaCache does not cache stale rules", async (t) => {
  const db = await rulesDb(t, [["principal", "user:authsu:raced", 100]]);
  // Warm schema setup so only the rules SELECT is intercepted.
  assert.deepEqual(await resolvePageQuota({ DB: db }, oauthIdentity("user:authsu:raced"), now), {
    limit: 100,
    source: "principal",
  });
  invalidatePageQuotaCache(db);

  let releaseStaleRead;
  let staleReadStarted;
  const started = new Promise((resolve) => {
    staleReadStarted = resolve;
  });
  const gate = new Promise((resolve) => {
    releaseStaleRead = resolve;
  });

  const originalPrepare = db.prepare.bind(db);
  let intercepted = false;
  db.prepare = (sql) => {
    const stmt = originalPrepare(sql);
    if (!intercepted && sql.includes("FROM pages_quota_rules")) {
      intercepted = true;
      const originalBind = stmt.bind.bind(stmt);
      stmt.bind = (...args) => {
        const bound = originalBind(...args);
        const originalAll = bound.all.bind(bound);
        bound.all = async () => {
          const result = await originalAll();
          staleReadStarted();
          await gate;
          return result;
        };
        return bound;
      };
    }
    return stmt;
  };

  const env = { DB: db };
  const identity = oauthIdentity("user:authsu:raced");
  const inflight = resolvePageQuota(env, identity, now + 1);
  await started;

  // Admin updates the rule and invalidates the cache while the old read is still in flight.
  db.sqlite
    .prepare("UPDATE pages_quota_rules SET page_limit = 900 WHERE match_value = ?")
    .run("user:authsu:raced");
  invalidatePageQuotaCache(db);

  // Stale read settles after invalidation; its result must NOT populate the cache.
  releaseStaleRead();
  assert.deepEqual(await inflight, { limit: 100, source: "principal" });

  // Next resolution reads the fresh D1 row instead of the stale snapshot.
  assert.deepEqual(await resolvePageQuota(env, identity, now + 2), {
    limit: 900,
    source: "principal",
  });
});
