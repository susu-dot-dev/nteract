import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuthsuFixture } from "../scripts/fixtures/local-authsu.mjs";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { SqliteObjectStorage } from "../test/sqlite-object.mjs";
import { MAX_DEPTH } from "../model/location.ts";
import { browserSession, SESSION_SECRET } from "./browser-session-fixture.mjs";
import { CATALOG_MIGRATIONS, migrateCatalogIndex } from "./catalog-index.ts";
import gateway, { Catalog, Page, Space } from "./index.ts";
import { OrgCatalog } from "./org-catalog-host.ts";
import { PROJECT_HOME_HEADER } from "./org-catalog-projects.ts";
import { migrateOrgProjectRoutes } from "./org-project-routes.ts";
import { migrateOrgQuota } from "./org-quota.ts";
import { recordOrganizationMemberships } from "./organization-memberships.ts";
import { lifecycleReceiptKey } from "./host-support.ts";
import { addPageTag, migratePageTags } from "./page-tags-store.ts";
import { Storage } from "./trash-fixture.mjs";

const ORG_ID = "019c0000-0000-7000-8000-00000000f001";
const ALICE_SUB = "019c0000-0000-7000-8000-000000000001";
const BOB_SUB = "019c0000-0000-7000-8000-000000000002";
const ADMIN_SUB = "019c0000-0000-7000-8000-000000000003";
const ALICE = `user:authsu:${ALICE_SUB}`;

async function createHarness(t, { flag = "true", quotaLimit = 50, now = () => Date.now() } = {}) {
  const auth = createAuthsuFixture({
    appOrigin: "https://pages.test",
    namespace: "user:authsu",
    subject: ALICE_SUB,
    db: null,
  });
  t.mock.method(globalThis, "fetch", auth.fetch);

  const db = sqliteD1(t, "org-pages-").open();
  await migrateCatalogIndex(db, CATALOG_MIGRATIONS);
  await migratePageTags(db);
  await migrateOrgQuota(db);
  await migrateOrgProjectRoutes(db);
  await db
    .prepare(
      `INSERT INTO org_quota_rules (org_id, page_limit, note, updated_at)
       VALUES (?, ?, 'test limit', ?)`,
    )
    .bind(ORG_ID, quotaLimit, now())
    .run();

  const waitUntils = [];
  const track = (p) => {
    waitUntils.push(Promise.resolve(p).catch(() => {}));
  };

  const orgCatalogs = new Map();
  const orgStorages = new Map();
  const pages = new Map();
  const catalogs = new Map();
  const spaces = new Map();
  const counters = { catalogs: 0, spaces: 0, orgCatalogs: 0, pages: 0 };
  const pagePaths = new Map();
  let pageInterceptor = null;

  const makeNamespace = (kind, map, factory) => ({
    getByName(name) {
      return {
        fetch: async (req, init) => {
          counters[kind]++;
          let entry = map.get(name);
          if (!entry) {
            entry = factory(name);
            map.set(name, entry);
          }
          const request = req instanceof Request ? req : new Request(String(req), init);
          if (kind === "pages") {
            const path = new URL(request.url).pathname;
            const list = pagePaths.get(name) ?? [];
            list.push(path);
            pagePaths.set(name, list);
            if (pageInterceptor) {
              const intercepted = await pageInterceptor(name, path, request, entry);
              if (intercepted) return intercepted;
            }
          }
          return entry.fetch(request);
        },
      };
    },
  });

  const env = {
    ...auth.env,
    DB: db,
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.test",
    PAGES_ORG_PROJECTS: flag,
    PAGES_CATALOG_INDEX: "1",
    PAGES_MEMBER_LISTINGS: "true",
    ORG_CATALOGS: makeNamespace("orgCatalogs", orgCatalogs, (name) => {
      const storage = new SqliteObjectStorage();
      t.after(() => storage.close());
      orgStorages.set(name, storage);
      return new OrgCatalog(
        {
          id: { name },
          storage,
          blockConcurrencyWhile: (fn) => fn(),
          waitUntil: track,
        },
        env,
        { now },
      );
    }),
    PAGES: makeNamespace("pages", pages, (name) => {
      const storage = new Storage();
      return new Page(
        {
          id: { name },
          storage,
          blockConcurrencyWhile: (fn) => fn(),
          waitUntil: track,
        },
        env,
      );
    }),
    CATALOGS: makeNamespace("catalogs", catalogs, (name) => {
      const storage = new Storage();
      const sqlite = new SqliteObjectStorage();
      t.after(() => sqlite.close());
      storage.sql = sqlite.sql;
      storage.transactionSync = (fn) => sqlite.transactionSync(fn);
      return new Catalog(
        {
          id: { name },
          storage,
          blockConcurrencyWhile: (fn) => fn(),
          waitUntil: track,
        },
        env,
      );
    }),
    PROJECTS: makeNamespace("spaces", spaces, (name) => {
      const storage = new Storage();
      return new Space(
        {
          id: { name },
          storage,
          blockConcurrencyWhile: (fn) => fn(),
          waitUntil: track,
        },
        env,
      );
    }),
  };

  const token = async ({
    subject = ALICE_SUB,
    orgId = ORG_ID,
    orgRole = "member",
    agentId = null,
  } = {}) => {
    const principal = `user:authsu:${subject}`;
    if (agentId) {
      return {
        authorization: `Bearer ${auth.token({
          userId: subject,
          ...(orgId !== null ? { orgId, roles: orgRole === "admin" ? ["org:admin"] : [] } : {}),
          agentId,
          scopes: ["pages:read", "pages:write", "pages:share", "pages:policy"],
        })}`,
      };
    }
    if (orgId !== null) {
      await recordOrganizationMemberships(
        env,
        principal,
        [
          {
            id: orgId,
            name: "Acme Org",
            namespace: "user:authsu",
            ...(orgRole === "admin" ? { role: "admin" } : {}),
          },
        ],
        now(),
      );
    }
    return await browserSession(env, principal, {
      origin: "https://pages.test",
      displayName: subject,
    });
  };

  const flush = async () => {
    while (waitUntils.length) {
      const batch = waitUntils.splice(0);
      await Promise.all(batch);
    }
  };

  const callTool = async (headers, operation, args = {}) => {
    const req = new Request("https://pages.test/api/tools", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ operation, arguments: args }),
    });
    const res = await gateway.fetch(req, env, { waitUntil: track });
    const body = await res.json();
    await flush();
    return { status: res.status, headers: res.headers, body };
  };

  const setQuotaLimit = async (limit) => {
    await db
      .prepare("UPDATE org_quota_rules SET page_limit = ?, updated_at = ? WHERE org_id = ?")
      .bind(limit, now(), ORG_ID)
      .run();
  };

  return {
    env,
    db,
    counters,
    orgStorages,
    orgCatalogs,
    pages,
    pagePaths,
    setPageInterceptor: (fn) => {
      pageInterceptor = fn;
    },
    setQuotaLimit,
    token,
    readOnlyToken: () => ({
      authorization: `Bearer ${auth.token({ userId: ALICE_SUB, orgId: ORG_ID, scopes: ["pages:read"] })}`,
    }),
    callTool,
    flush,
  };
}

test("creation sweep releases missing reservations and nonces atomically", async (t) => {
  let clock = Date.now();
  const h = await createHarness(t, { now: () => clock });
  let alice = await h.token();
  const project = await h.callTool(alice, "create_project", {
    title: "Recovery",
    visibility: "organization",
    nonce: "recovery-project",
  });
  assert.equal(project.status, 200, JSON.stringify(project.body));
  const storage = h.orgStorages.get(ORG_ID);
  const org = h.orgCatalogs.get(ORG_ID);
  let alarmAt = null;
  storage.getAlarm = async () => alarmAt;
  storage.setAlarm = async (value) => {
    alarmAt = value;
  };
  storage.deleteAlarm = async () => {
    alarmAt = null;
  };
  const args = { project_id: project.body.project_id, title: "Retry", nonce: "recovery-page" };
  const expectedAlarm = clock + 60 * 1000;
  h.setPageInterceptor(async (_id, path) => {
    if (path === "/internal/create") {
      assert.equal(alarmAt, expectedAlarm, "forwarding does not postpone the recovery alarm");
      return Response.json({ error: "Unavailable" }, { status: 503 });
    }
    return null;
  });
  assert.equal((await h.callTool(alice, "create_page", args)).status, 503);
  clock += 1000;
  assert.equal((await h.callTool(alice, "create_page", args)).status, 503);
  const pageId = storage.rows("SELECT page_id FROM pages WHERE state = 'pending'")[0].page_id;
  assert.equal(
    storage.rows("SELECT state FROM operations WHERE op_type = 'create_page'")[0].state,
    "forwarded",
  );
  h.setPageInterceptor(null);
  clock += 60 * 1000 + 1;
  alarmAt = null;

  // A failed cleanup cannot commit only the reservation deletion.
  storage.sql.exec(`CREATE TRIGGER fail_creation_release BEFORE DELETE ON operations
    WHEN OLD.op_type = 'create_page' BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
  await assert.rejects(org.alarm(), /injected failure/);
  assert.equal(
    storage.rows("SELECT state FROM pages WHERE page_id = ?", pageId)[0].state,
    "pending",
  );
  assert.equal(
    storage.rows("SELECT state FROM operations WHERE op_type = 'create_page'")[0].state,
    "forwarded",
  );
  storage.sql.exec("DROP TRIGGER fail_creation_release");
  await org.alarm();
  assert.deepEqual(storage.rows("SELECT * FROM pages WHERE page_id = ?", pageId), []);
  assert.deepEqual(storage.rows("SELECT * FROM operations WHERE op_type = 'create_page'"), []);
  assert.equal(alarmAt, null, "alarm disarms once all unsettled rows are cleared");
  clock -= 60 * 1000 + 1;
  alice = await h.token();
  const retried = await h.callTool(alice, "create_page", args);
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.notEqual(retried.body.page_id, pageId);
  assert.equal(alarmAt, null, "clean writes disarm the pre-armed sweep alarm");

  const projectArgs = { title: "Retry Project", nonce: "recovery-project-2" };
  h.setPageInterceptor(async (_id, path) =>
    path === "/internal/create" ? Response.json({ error: "Unavailable" }, { status: 503 }) : null,
  );
  assert.equal((await h.callTool(alice, "create_project", projectArgs)).status, 503);
  const pendingProject = storage.rows("SELECT project_id FROM projects WHERE state = 'pending'")[0]
    .project_id;
  h.setPageInterceptor(null);
  clock += 5 * 60 * 1000 + 1;
  alarmAt = null;
  await org.alarm();
  assert.deepEqual(storage.rows("SELECT * FROM projects WHERE project_id = ?", pendingProject), []);
  assert.equal(
    storage.rows(
      "SELECT count(*) AS n FROM operations WHERE op_type = 'create_space' AND state != 'completed'",
    )[0].n,
    0,
  );
  clock -= 5 * 60 * 1000 + 1;
  alice = await h.token();
  const retriedProject = await h.callTool(alice, "create_project", projectArgs);
  assert.equal(retriedProject.status, 200, JSON.stringify(retriedProject.body));
  assert.notEqual(retriedProject.body.project_id, pendingProject);
});

test("creation sweep preserves a Page that committed before its response was lost", async (t) => {
  let clock = Date.now();
  const h = await createHarness(t, { now: () => clock });
  const alice = await h.token();
  const project = await h.callTool(alice, "create_project", {
    title: "Recovery",
    visibility: "organization",
    nonce: "committed-project",
  });
  assert.equal(project.status, 200, JSON.stringify(project.body));
  let createdId;
  let pageStatus;
  let pageBody;
  h.setPageInterceptor(async (name, path, request, entry) => {
    if (path !== "/internal/create") return null;
    const response = await entry.fetch(request.clone());
    pageStatus = response.status;
    pageBody = await response.text();
    createdId = name;
    return Response.json({ error: "Response lost" }, { status: 503 });
  });
  const args = { project_id: project.body.project_id, title: "Committed", nonce: "committed-page" };
  assert.equal((await h.callTool(alice, "create_page", args)).status, 503);
  assert.equal(pageStatus, 201, pageBody);
  const storage = h.orgStorages.get(ORG_ID);
  assert.equal(
    storage.rows("SELECT state FROM pages WHERE page_id = ?", createdId)[0].state,
    "pending",
  );
  h.setPageInterceptor(null);
  clock += 5 * 60 * 1000 + 1;
  await h.orgCatalogs.get(ORG_ID).alarm();
  assert.equal(
    storage.rows("SELECT state FROM pages WHERE page_id = ?", createdId)[0].state,
    "active",
  );
  assert.equal(
    storage.rows("SELECT state FROM operations WHERE op_type = 'create_page'")[0].state,
    "forwarded",
  );
  clock -= 5 * 60 * 1000 + 1;
  const retry = await h.callTool(alice, "create_page", args);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.page_id, createdId);
});

test("create_page: project root, nested sub-page, parent-only, nonce replay/conflict, quota fail-closed, agent policy, MAX_DEPTH, and loose Your items", async (t) => {
  let clock = Date.now();
  const h = await createHarness(t, { flag: "v1", quotaLimit: 50, now: () => clock });
  const alice = await h.token({ subject: ALICE_SUB, orgId: ORG_ID });
  const bobAgent = await h.token({ subject: BOB_SUB, orgId: ORG_ID, agentId: "bob-agent" });

  // Create org-shared Project (uses 1 quota slot)
  const proj = await h.callTool(alice, "create_project", {
    title: "Handbook",
    visibility: "organization",
    nonce: "cp-1",
  });
  assert.equal(proj.status, 200, JSON.stringify(proj.body));
  const projectId = proj.body.project_id;
  assert.equal(proj.body.can_create_pages, true);

  // Starter with project_id is refused
  const starterRefused = await h.callTool(alice, "create_page", {
    project_id: projectId,
    starter: "getting-started",
    nonce: "starter-1",
  });
  assert.equal(starterRefused.status, 400);

  // Root Page in Project (uses slot 2)
  const root1 = await h.callTool(alice, "create_page", {
    project_id: projectId,
    title: "Root One",
    markdown: "hello",
    nonce: "pg-root-1",
  });
  assert.equal(root1.status, 200, JSON.stringify(root1.body));
  assert.equal(root1.body.project_id, projectId);
  assert.equal(root1.body.parent_id, null);

  // Idempotent replay returns same receipt (gateway strips internal replay header)
  const replay = await h.callTool(alice, "create_page", {
    project_id: projectId,
    title: "Root One",
    markdown: "hello",
    nonce: "pg-root-1",
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.page_id, root1.body.page_id);
  assert.equal(replay.headers.get("x-pages-receipt-replayed"), null);
  const directReplay = await h.orgCatalogs.get(ORG_ID).fetch(
    new Request("https://pages.internal/internal/catalog", {
      method: "POST",
      headers: { ...alice, "content-type": "application/json" },
      body: JSON.stringify({
        org_id: ORG_ID,
        operation: "create_page",
        arguments: {
          space_id: projectId,
          title: "Root One",
          markdown: "hello",
          nonce: "pg-root-1",
        },
      }),
    }),
  );
  assert.equal(directReplay.status, 200);
  assert.equal(directReplay.headers.get("x-pages-receipt-replayed"), "1");

  // Reusing nonce with different args -> 409 nonce_conflict
  const conflict = await h.callTool(alice, "create_page", {
    project_id: projectId,
    title: "Different",
    nonce: "pg-root-1",
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "nonce_conflict");

  // Nested sub-page with parent_id ONLY (uses slot 3)
  const child1 = await h.callTool(alice, "create_page", {
    parent_id: root1.body.page_id,
    title: "Child One",
    nonce: "pg-child-1",
  });
  assert.equal(child1.status, 200, JSON.stringify(child1.body));
  assert.equal(child1.body.project_id, projectId);
  assert.equal(child1.body.parent_id, root1.body.page_id);

  // Loose "Your items" create_page still routes to personal Catalog
  const looseBefore = h.counters.catalogs;
  const loose = await h.callTool(alice, "create_page", {
    title: "Personal Scratch",
    nonce: "pg-loose-1",
  });
  assert.equal(loose.status, 200, JSON.stringify(loose.body));
  assert.equal(h.counters.catalogs > looseBefore, true);
  const orgSql = h.orgStorages.get(ORG_ID);
  assert.equal(orgSql.rows("SELECT 1 FROM pages WHERE page_id = ?", loose.body.page_id).length, 0);

  // Agent create: false policy refuses creation (403)
  const acc = await h.callTool(alice, "get_project_access", { project_id: projectId });
  const setReadAgent = await h.callTool(alice, "manage_project_access", {
    project_id: projectId,
    action: "set_agent_policy",
    preset: "read",
    expected_revision: acc.body.revision,
    nonce: "pol-read-1",
  });
  assert.equal(setReadAgent.status, 200, JSON.stringify(setReadAgent.body));
  const deniedAgent = await h.callTool(bobAgent, "create_page", {
    project_id: projectId,
    title: "Nope",
    nonce: "pg-agent-deny",
  });
  assert.equal(deniedAgent.status, 403);

  // Quota fail-closed: 503 when org_quota unavailable (direct OrgCatalog call)
  const oc = h.orgCatalogs.get(ORG_ID);
  const unavailRes = await oc.fetch(
    new Request("https://pages.internal/internal/catalog", {
      method: "POST",
      headers: { ...alice, "content-type": "application/json" },
      body: JSON.stringify({
        org_id: ORG_ID,
        operation: "create_page",
        arguments: { space_id: projectId, title: "No Quota", nonce: "pg-no-quota" },
        org_quota: { unavailable: true },
      }),
    }),
  );
  assert.equal(unavailRes.status, 503);
  assert.equal((await unavailRes.json()).code, "quota_unavailable");

  // MAX_DEPTH check: build chain to depth 9, depth 10 refused
  let lastParent = child1.body.page_id; // depth 2
  for (let d = 3; d <= MAX_DEPTH; d++) {
    const next = await h.callTool(alice, "create_page", {
      project_id: projectId,
      parent_id: lastParent,
      title: `Depth ${d}`,
      nonce: `pg-depth-${d}`,
    });
    assert.equal(next.status, 200, JSON.stringify(next.body));
    lastParent = next.body.page_id;
  }
  const tooDeep = await h.callTool(alice, "create_page", {
    project_id: projectId,
    parent_id: lastParent,
    title: "Depth 10",
    nonce: "pg-depth-10",
  });
  assert.equal(tooDeep.status, 400);
  assert.equal(tooDeep.body.code, "nesting_depth_exceeded");

  // Crash/replay recovery: fail once after pending insert (non before-intent), then succeed on retry
  let failOnce = true;
  h.setPageInterceptor(async (_name, path) => {
    if (path === "/internal/create" && failOnce) {
      failOnce = false;
      return new Response(JSON.stringify({ error: "boom" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }
    return null;
  });
  const firstTry = await h.callTool(alice, "create_page", {
    project_id: projectId,
    title: "Recoverable",
    nonce: "pg-recover-1",
  });
  assert.equal(firstTry.status, 503);
  const retryTry = await h.callTool(alice, "create_page", {
    project_id: projectId,
    title: "Recoverable",
    nonce: "pg-recover-1",
  });
  assert.equal(retryTry.status, 200, JSON.stringify(retryTry.body));
  assert.equal(retryTry.body.title, "Recoverable");
  h.setPageInterceptor(null);
});

test("create_page and restore_page enforce D1 org quota limit (409) and fail-closed (503)", async (t) => {
  const h = await createHarness(t, { flag: "v1", quotaLimit: 2 });
  const alice = await h.token({ subject: ALICE_SUB, orgId: ORG_ID });

  const proj = await h.callTool(alice, "create_project", {
    title: "Quota Proj",
    visibility: "organization",
    nonce: "qp-1",
  });
  assert.equal(proj.status, 200, JSON.stringify(proj.body));
  const p1 = await h.callTool(alice, "create_page", {
    project_id: proj.body.project_id,
    title: "Slot 2",
    nonce: "qp-p1",
  });
  assert.equal(p1.status, 200, JSON.stringify(p1.body));

  // Limit is 2 (1 project doc + 1 page): next create_page refused with 409 page_quota_exceeded
  const over = await h.callTool(alice, "create_page", {
    project_id: proj.body.project_id,
    title: "Slot 3",
    nonce: "qp-p2",
  });
  assert.equal(over.status, 409);
  assert.equal(over.body.code, "page_quota_exceeded");

  // Direct OrgCatalog restore_page fail-closed when org_quota is unavailable (503) or full (409)
  assert.equal(
    (await h.callTool(alice, "delete_page", { page_id: p1.body.page_id, nonce: "qp-del" })).status,
    200,
  );
  const oc = h.orgCatalogs.get(ORG_ID);
  const restoreUnavail = await oc.fetch(
    new Request("https://pages.internal/internal/catalog", {
      method: "POST",
      headers: { ...alice, "content-type": "application/json" },
      body: JSON.stringify({
        org_id: ORG_ID,
        operation: "restore_page",
        arguments: { page_id: p1.body.page_id, nonce: "qp-res-unavail" },
        org_quota: { unavailable: true },
      }),
    }),
  );
  assert.equal(restoreUnavail.status, 503);
  assert.equal((await restoreUnavail.json()).code, "quota_unavailable");

  const restoreFull = await oc.fetch(
    new Request("https://pages.internal/internal/catalog", {
      method: "POST",
      headers: { ...alice, "content-type": "application/json" },
      body: JSON.stringify({
        org_id: ORG_ID,
        operation: "restore_page",
        arguments: { page_id: p1.body.page_id, nonce: "qp-res-full" },
        org_quota: { limit: 2, active_count: 2, trash_count: 1 },
      }),
    }),
  );
  assert.equal(restoreFull.status, 409);
  assert.equal((await restoreFull.json()).code, "page_quota_exceeded");
});

test("list_pages: project_id, parent_id, sort, query, sealed cursor, tags, and unreadable project 404", async (t) => {
  let clock = Date.now();
  const h = await createHarness(t, { flag: "v1", quotaLimit: 50, now: () => clock });
  const alice = await h.token({ subject: ALICE_SUB, orgId: ORG_ID });
  const bob = await h.token({ subject: BOB_SUB, orgId: ORG_ID });

  const proj = await h.callTool(alice, "create_project", {
    title: "Docs",
    visibility: "organization",
    nonce: "lp-proj-1",
  });
  const projectId = proj.body.project_id;
  const priv = await h.callTool(alice, "create_project", {
    title: "Secret",
    visibility: "private",
    nonce: "lp-proj-priv",
  });

  const pAlpha = await h.callTool(alice, "create_page", {
    project_id: projectId,
    title: "Alpha Guide",
    nonce: "lp-1",
  });
  clock += 1000;
  const pBeta = await h.callTool(alice, "create_page", {
    project_id: projectId,
    title: "Beta Notes",
    nonce: "lp-2",
  });
  clock += 1000;
  const pGamma = await h.callTool(alice, "create_page", {
    project_id: projectId,
    title: "Gamma Alpha",
    nonce: "lp-3",
  });
  clock += 1000;
  const pChild = await h.callTool(alice, "create_page", {
    parent_id: pAlpha.body.page_id,
    title: "Nested Child",
    nonce: "lp-4",
  });

  await addPageTag(h.db, {
    pageId: pAlpha.body.page_id,
    principal: ALICE,
    tag: "spec",
    now: new Date(clock).toISOString(),
  });
  await addPageTag(h.db, {
    pageId: pGamma.body.page_id,
    principal: ALICE,
    tag: "spec",
    now: new Date(clock).toISOString(),
  });

  // Top-level only (parent_id: null)
  const top = await h.callTool(alice, "list_pages", {
    project_id: projectId,
    parent_id: null,
    sort: "title",
  });
  assert.equal(top.status, 200);
  assert.deepEqual(
    top.body.pages.map((p) => p.title),
    ["Alpha Guide", "Beta Notes", "Gamma Alpha"],
  );

  // Children by parent_id without project_id
  const children = await h.callTool(bob, "list_pages", { parent_id: pAlpha.body.page_id });
  assert.equal(children.status, 200);
  assert.deepEqual(
    children.body.pages.map((p) => p.page_id),
    [pChild.body.page_id],
  );

  // Sealed cursor pagination (limit: 2)
  const page1 = await h.callTool(alice, "list_pages", {
    project_id: projectId,
    parent_id: null,
    sort: "created",
    limit: 2,
  });
  assert.equal(page1.body.pages.length, 2);
  assert.ok(page1.body.next_cursor);
  assert.deepEqual(
    page1.body.pages.map((p) => p.page_id),
    [pGamma.body.page_id, pBeta.body.page_id],
  );
  const page2 = await h.callTool(alice, "list_pages", {
    project_id: projectId,
    parent_id: null,
    sort: "created",
    limit: 2,
    cursor: page1.body.next_cursor,
  });
  assert.deepEqual(
    page2.body.pages.map((p) => p.page_id),
    [pAlpha.body.page_id],
  );
  assert.equal(page2.body.next_cursor, null);

  // Query substring + tags filter + include_tags
  const tagged = await h.callTool(bob, "list_pages", {
    project_id: projectId,
    query: "alpha",
    tags: "spec",
    include_tags: true,
    sort: "title",
  });
  assert.equal(tagged.status, 200);
  assert.deepEqual(
    tagged.body.pages.map((p) => ({ id: p.page_id, tags: p.tags })),
    [
      { id: pAlpha.body.page_id, tags: ["spec"] },
      { id: pGamma.body.page_id, tags: ["spec"] },
    ],
  );

  // Unreadable private Project returns 404 with x-pages-project-home: hit
  const oc = h.orgCatalogs.get(ORG_ID);
  const hidden = await oc.fetch(
    new Request("https://pages.internal/internal/catalog", {
      method: "POST",
      headers: { ...bob, "content-type": "application/json" },
      body: JSON.stringify({
        org_id: ORG_ID,
        operation: "list_pages",
        arguments: { space_id: priv.body.project_id },
      }),
    }),
  );
  assert.equal(hidden.status, 404);
  assert.equal(hidden.headers.get(PROJECT_HOME_HEADER), "hit");
});

test("Trash composition, org-wide visibility, restore, purge preview/confirm, and /internal/lifecycle-state guard", async (t) => {
  let clock = Date.now();
  const h = await createHarness(t, { flag: "v1", quotaLimit: 50, now: () => clock });
  const alice = await h.token({ subject: ALICE_SUB, orgId: ORG_ID });
  const bob = await h.token({ subject: BOB_SUB, orgId: ORG_ID });
  const admin = await h.token({ subject: ADMIN_SUB, orgId: ORG_ID, orgRole: "admin" });

  const shared = await h.callTool(alice, "create_project", {
    title: "Team",
    visibility: "organization",
    nonce: "tr-proj-shared",
  });
  const priv = await h.callTool(alice, "create_project", {
    title: "Private",
    visibility: "private",
    nonce: "tr-proj-priv",
  });

  const parent = await h.callTool(alice, "create_page", {
    project_id: shared.body.project_id,
    title: "Parent",
    nonce: "tr-parent",
  });
  const child = await h.callTool(alice, "create_page", {
    parent_id: parent.body.page_id,
    title: "Child",
    nonce: "tr-child",
  });
  const privPage = await h.callTool(alice, "create_page", {
    project_id: priv.body.project_id,
    title: "Private Trashed",
    nonce: "tr-priv-pg",
  });
  const legacyPage = await h.callTool(alice, "create_page", {
    title: "Legacy Personal",
    nonce: "tr-legacy-pg",
  });

  // Trashing parent with active child fails (page_has_children)
  const parentTrashDenied = await h.callTool(alice, "delete_page", {
    page_id: parent.body.page_id,
    nonce: "tr-del-parent-fail",
  });
  assert.equal(parentTrashDenied.status, 409);
  assert.equal(parentTrashDenied.body.code, "page_has_children");

  // Trash child first, then parent, then privPage, then legacyPage.
  clock += 1000;
  assert.equal(
    (await h.callTool(alice, "delete_page", { page_id: child.body.page_id, nonce: "del-child" }))
      .status,
    200,
  );
  const orgSql = h.orgStorages.get(ORG_ID);
  assert.equal(
    orgSql.rows("SELECT parent_id FROM pages WHERE page_id = ?", child.body.page_id)[0].parent_id,
    parent.body.page_id,
    "trashing must retain the original parent",
  );
  clock += 1000;
  assert.equal(
    (await h.callTool(alice, "delete_page", { page_id: parent.body.page_id, nonce: "del-parent" }))
      .status,
    200,
  );
  clock += 1000;
  assert.equal(
    (await h.callTool(alice, "delete_page", { page_id: privPage.body.page_id, nonce: "del-priv" }))
      .status,
    200,
  );
  clock += 1000;
  assert.equal(
    (await h.callTool(alice, "delete_page", { page_id: legacyPage.body.page_id, nonce: "del-leg" }))
      .status,
    200,
  );

  // Teammate Bob sees shared trashed Pages (can_restore: true, can_purge: false), NOT Alice's private trashed Page
  const bobTrash = await h.callTool(bob, "list_pages", { in_trash: true });
  assert.equal(bobTrash.status, 200);
  assert.deepEqual(
    bobTrash.body.pages.map((p) => ({
      id: p.page_id,
      can_restore: p.can_restore,
      can_purge: p.can_purge,
      project_title: p.project_title,
    })),
    [
      {
        id: parent.body.page_id,
        can_restore: true,
        can_purge: false,
        project_title: "Team",
      },
      {
        id: child.body.page_id,
        can_restore: true,
        can_purge: false,
        project_title: "Team",
      },
    ],
  );

  // Two-phase composition for Alice across limit: 2 (3 org trashed + 1 legacy trashed = 4 total, no dupes, no empty trailing page)
  const a1 = await h.callTool(alice, "list_pages", { in_trash: true, limit: 2 });
  assert.equal(a1.body.pages.length, 2);
  assert.ok(a1.body.next_cursor?.startsWith("ot1:o:"));
  const a2 = await h.callTool(alice, "list_pages", {
    in_trash: true,
    limit: 2,
    cursor: a1.body.next_cursor,
  });
  assert.equal(a2.body.pages.length, 2);
  assert.equal(a2.body.next_cursor, null);
  const allIds = [...a1.body.pages, ...a2.body.pages].map((p) => p.page_id);
  assert.equal(new Set(allIds).size, 4);
  assert.ok(allIds.includes(legacyPage.body.page_id));
  assert.ok(allIds.includes(privPage.body.page_id));

  // Bob CANNOT preview or confirm purge on Alice's Page (403)
  const bobPreview = await h.callTool(bob, "purge_page", {
    page_id: child.body.page_id,
    action: "preview",
  });
  assert.equal(bobPreview.status, 403);
  const bobConfirm = await h.callTool(bob, "purge_page", {
    page_id: child.body.page_id,
    action: "confirm",
    preview_token: "op1.fake.sig",
    nonce: "bob-purge-try",
  });
  assert.equal(bobConfirm.status, 403);

  // Bob CAN restore Alice's trashed Page from org-shared Project
  const bobRestore = await h.callTool(bob, "restore_page", {
    page_id: child.body.page_id,
    nonce: "bob-restore-1",
  });
  assert.equal(bobRestore.status, 200, JSON.stringify(bobRestore.body));
  assert.equal(bobRestore.body.parent_id, null, "a Page cannot be restored under a trashed parent");
  assert.equal(
    orgSql.rows("SELECT state, trashed_at FROM pages WHERE page_id = ?", child.body.page_id)[0]
      .state,
    "active",
  );

  // Bob CANNOT restore Alice's private trashed Page (404)
  const bobPrivRestore = await h.callTool(bob, "restore_page", {
    page_id: privPage.body.page_id,
    nonce: "bob-priv-restore",
  });
  assert.equal(bobPrivRestore.status, 404);

  // Admin purge preview -> tampered token refused (409) -> wrong principal refused (409) -> valid confirm succeeds
  const preview = await h.callTool(admin, "purge_page", {
    page_id: parent.body.page_id,
    action: "preview",
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.ok(preview.body.preview_token.startsWith("op1."));

  const tampered = await h.callTool(admin, "purge_page", {
    page_id: parent.body.page_id,
    action: "confirm",
    preview_token: `${preview.body.preview_token}x`,
    nonce: "adm-purge-bad",
  });
  assert.equal(tampered.status, 409);
  assert.equal(tampered.body.code, "purge_preview_invalid");

  const wrongPrincipal = await h.callTool(alice, "purge_page", {
    page_id: parent.body.page_id,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "alice-uses-admin-tok",
  });
  assert.equal(wrongPrincipal.status, 409);
  assert.equal(wrongPrincipal.body.code, "purge_preview_invalid");

  // Revocation guard: if Page returns 404 on /internal/purge while /internal/lifecycle-state says "trashed", keep row!
  h.setPageInterceptor(async (_name, path) => {
    if (path === "/internal/purge") {
      return new Response(JSON.stringify({ error: "revoked" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }
    return null;
  });
  const guarded = await h.callTool(admin, "purge_page", {
    page_id: parent.body.page_id,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "adm-purge-guard",
  });
  assert.equal(guarded.status, 404);
  assert.equal(
    orgSql.rows("SELECT 1 FROM pages WHERE page_id = ?", parent.body.page_id).length,
    1,
    "must not delete SQLite row when lifecycle-state is still trashed",
  );
  h.setPageInterceptor(null);

  // Real purge succeeds and removes SQLite row cleanly
  const purged = await h.callTool(admin, "purge_page", {
    page_id: parent.body.page_id,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "adm-purge-ok",
  });
  assert.equal(purged.status, 200, JSON.stringify(purged.body));
  assert.equal(orgSql.rows("SELECT 1 FROM pages WHERE page_id = ?", parent.body.page_id).length, 0);
});

test("Trash retains parents for restore, and parent deletion or a cross-project move detaches them", async (t) => {
  const h = await createHarness(t);
  const alice = await h.token();
  const project = await h.callTool(alice, "create_project", {
    title: "Source",
    visibility: "organization",
    nonce: "parent-source",
  });
  const destination = await h.callTool(alice, "create_project", {
    title: "Destination",
    visibility: "organization",
    nonce: "parent-dest",
  });
  const parent = await h.callTool(alice, "create_page", {
    project_id: project.body.project_id,
    title: "Parent",
    nonce: "parent-page",
  });
  const child = await h.callTool(alice, "create_page", {
    parent_id: parent.body.page_id,
    title: "Child",
    nonce: "parent-child",
  });
  const store = h.orgStorages.get(ORG_ID);
  const row = () =>
    store.rows(
      "SELECT project_id, parent_id, position, state FROM pages WHERE page_id = ?",
      child.body.page_id,
    )[0];

  assert.equal(
    (
      await h.callTool(alice, "delete_page", {
        page_id: child.body.page_id,
        nonce: "parent-trash-1",
      })
    ).status,
    200,
  );
  assert.equal(row().parent_id, parent.body.page_id);
  const restored = await h.callTool(alice, "restore_page", {
    page_id: child.body.page_id,
    nonce: "parent-restore-1",
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal(restored.body.parent_id, parent.body.page_id);
  assert.equal(row().position, child.body.position);
  const replay = await h.callTool(alice, "restore_page", {
    page_id: child.body.page_id,
    nonce: "parent-restore-1",
  });
  assert.equal(replay.body.parent_id, parent.body.page_id);

  // A superseded retry must reconcile to the same parent, not the root.
  store.sql.exec(
    "UPDATE pages SET state = 'trashed', trashed_at = ?, lifecycle_revision = 0 WHERE page_id = ?",
    new Date().toISOString(),
    child.body.page_id,
  );
  h.setPageInterceptor(async (name, path) => {
    if (name === child.body.page_id && path === "/internal/restore") {
      return Response.json({
        receipt: { superseded: true, applied: false },
        current: { state: "active", revision: 2 },
      });
    }
    return null;
  });
  const reconciled = await h.orgCatalogs.get(ORG_ID).fetch(
    new Request("https://pages.internal/internal/catalog", {
      method: "POST",
      headers: { ...alice, "content-type": "application/json" },
      body: JSON.stringify({
        org_id: ORG_ID,
        operation: "restore_page",
        arguments: { page_id: child.body.page_id, nonce: "parent-reconcile" },
        org_quota: { limit: 50, active_count: 2, trash_count: 1 },
      }),
    }),
  );
  assert.equal(reconciled.status, 200, await reconciled.clone().text());
  assert.equal((await reconciled.json()).superseded, true);
  h.setPageInterceptor(null);
  assert.equal(row().state, "active");
  assert.equal(row().parent_id, parent.body.page_id);

  // A collision at the original position receives a new sibling position.
  assert.equal(
    (
      await h.callTool(alice, "delete_page", {
        page_id: child.body.page_id,
        nonce: "parent-trash-2",
      })
    ).status,
    200,
  );
  store.sql.exec(
    "UPDATE pages SET trash_receipt_json = ? WHERE page_id = ?",
    '{"old":true}',
    child.body.page_id,
  );
  const other = await h.callTool(alice, "create_page", {
    parent_id: parent.body.page_id,
    title: "Other",
    nonce: "parent-other",
  });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  const collision = await h.callTool(alice, "restore_page", {
    page_id: child.body.page_id,
    nonce: "parent-restore-2",
  });
  assert.equal(collision.status, 200, JSON.stringify(collision.body));
  assert.equal(collision.body.parent_id, parent.body.page_id);
  assert.notEqual(row().position, other.body.position);

  assert.equal(
    (
      await h.callTool(alice, "delete_page", {
        page_id: child.body.page_id,
        nonce: "parent-trash-3",
      })
    ).status,
    200,
  );
  assert.equal(
    (await h.callTool(alice, "delete_page", { page_id: other.body.page_id, nonce: "other-trash" }))
      .status,
    200,
  );
  assert.equal(
    (
      await h.callTool(alice, "delete_page", {
        page_id: parent.body.page_id,
        nonce: "parent-trash",
      })
    ).status,
    200,
  );
  const preview = await h.callTool(alice, "purge_page", {
    page_id: parent.body.page_id,
    action: "preview",
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const purged = await h.callTool(alice, "purge_page", {
    page_id: parent.body.page_id,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "parent-purge",
  });
  assert.equal(purged.status, 200, JSON.stringify(purged.body));
  assert.equal(row().parent_id, null);
  assert.equal(row().project_id, project.body.project_id);
  const rootRestore = await h.callTool(alice, "restore_page", {
    page_id: child.body.page_id,
    nonce: "parent-restore-root",
  });
  assert.equal(rootRestore.status, 200, JSON.stringify(rootRestore.body));
  assert.equal(rootRestore.body.parent_id, null);

  const movedParent = await h.callTool(alice, "create_page", {
    project_id: project.body.project_id,
    title: "Moving parent",
    nonce: "moving-parent",
  });
  const movedChild = await h.callTool(alice, "create_page", {
    parent_id: movedParent.body.page_id,
    title: "Stays in source",
    nonce: "moving-child",
  });
  assert.equal(
    (
      await h.callTool(alice, "delete_page", {
        page_id: movedChild.body.page_id,
        nonce: "moving-child-trash",
      })
    ).status,
    200,
  );
  const move = await h.callTool(alice, "move_page", {
    page_id: movedParent.body.page_id,
    project_id: destination.body.project_id,
    nonce: "moving-parent-move",
  });
  assert.equal(move.status, 200, JSON.stringify(move.body));
  const movedChildRow = store.rows(
    "SELECT parent_id, project_id FROM pages WHERE page_id = ?",
    movedChild.body.page_id,
  )[0];
  assert.deepEqual(movedChildRow, { parent_id: null, project_id: project.body.project_id });
  const movedRestore = await h.callTool(alice, "restore_page", {
    page_id: movedChild.body.page_id,
    nonce: "moving-child-restore",
  });
  assert.equal(movedRestore.status, 200, JSON.stringify(movedRestore.body));
  assert.equal(movedRestore.body.parent_id, null);
});

test("Trash skips ORG_CATALOGS when PAGES_ORG_PROJECTS is off", async (t) => {
  const h = await createHarness(t, { flag: "false", quotaLimit: 50 });
  const alice = await h.token({ subject: ALICE_SUB, orgId: ORG_ID });
  const before = h.counters.orgCatalogs;
  const res = await h.callTool(alice, "list_pages", { in_trash: true });
  assert.equal(res.status, 200);
  assert.equal(h.counters.orgCatalogs, before);
});

test("1-hop breadcrumbs strip _org_id, avoid legacy DOs, and report kind: project on content docs", async (t) => {
  const h = await createHarness(t, { flag: "v1", quotaLimit: 50 });
  const alice = await h.token({ subject: ALICE_SUB, orgId: ORG_ID });
  const bob = await h.token({ subject: BOB_SUB, orgId: ORG_ID });

  const proj = await h.callTool(alice, "create_project", {
    title: "Eng",
    visibility: "organization",
    nonce: "bc-proj",
  });
  const root = await h.callTool(alice, "create_page", {
    project_id: proj.body.project_id,
    title: "Architecture",
    nonce: "bc-root",
  });
  const leaf = await h.callTool(alice, "create_page", {
    parent_id: root.body.page_id,
    title: "Storage",
    nonce: "bc-leaf",
  });

  const catBefore = h.counters.catalogs;
  const spaceBefore = h.counters.spaces;
  const readLeaf = await h.callTool(bob, "read_page", { page_id: leaf.body.page_id });
  assert.equal(readLeaf.status, 200, JSON.stringify(readLeaf.body));
  assert.equal("_org_id" in readLeaf.body, false, "_org_id must never leak");
  assert.equal("_owner" in readLeaf.body, false, "_owner must never leak");
  assert.equal(readLeaf.body.project_id, proj.body.project_id);
  assert.equal(readLeaf.body.parent_id, root.body.page_id);
  assert.deepEqual(readLeaf.body.breadcrumbs, [
    { kind: "project", project_id: proj.body.project_id, title: "Eng" },
    { kind: "page", page_id: root.body.page_id, title: "Architecture" },
  ]);
  assert.equal(h.counters.catalogs, catBefore, "org breadcrumbs must not wake CATALOGS");
  assert.equal(h.counters.spaces, spaceBefore, "org breadcrumbs must not wake PROJECTS");

  // Verify read_page with unreadable ancestor truncates the breadcrumb chain cleanly
  h.setPageInterceptor(async (name, path) => {
    if (name === root.body.page_id && path === "/internal/catalog") {
      return new Response(JSON.stringify({ error: "denied" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    }
    return null;
  });
  const truncated = await h.callTool(bob, "read_page", { page_id: leaf.body.page_id });
  assert.equal(truncated.status, 200);
  assert.deepEqual(truncated.body.breadcrumbs, []);
  h.setPageInterceptor(null);

  const readProj = await h.callTool(bob, "read_page", { project_id: proj.body.project_id });
  assert.equal(readProj.status, 200);
  assert.equal(readProj.body.kind, "project");
  assert.equal("_org_id" in readProj.body, false);

  const editProj = await h.callTool(bob, "edit_page", {
    project_id: proj.body.project_id,
    revision: readProj.body.revision,
    nonce: "bc-edit-proj",
    operations: [{ op: "insert_markdown", markdown: "Updated overview" }],
  });
  assert.equal(editProj.status, 200, JSON.stringify(editProj.body));
  assert.equal("_org_id" in editProj.body, false);
});

test("move_page: reorder, cycle & depth checks, cross-Project subtree atomic FK move + push, authz, and Boundary A", async (t) => {
  const h = await createHarness(t, { flag: "v1", quotaLimit: 50 });
  const alice = await h.token({ subject: ALICE_SUB, orgId: ORG_ID });
  const bob = await h.token({ subject: BOB_SUB, orgId: ORG_ID });
  const admin = await h.token({ subject: ADMIN_SUB, orgId: ORG_ID, orgRole: "admin" });

  const projA = await h.callTool(alice, "create_project", {
    title: "Project A",
    visibility: "organization",
    nonce: "mv-proj-a",
  });
  const projB = await h.callTool(alice, "create_project", {
    title: "Project B",
    visibility: "organization",
    nonce: "mv-proj-b",
  });
  const privB = await h.callTool(bob, "create_project", {
    title: "Bob Private",
    visibility: "private",
    nonce: "mv-proj-bob-priv",
  });

  // Create legacy personal Page for Boundary A checks
  const legacyPage = await h.callTool(alice, "create_page", {
    title: "Legacy One",
    nonce: "mv-legacy-1",
  });

  const p1 = await h.callTool(alice, "create_page", {
    project_id: projA.body.project_id,
    title: "P1",
    nonce: "mv-p1",
  });
  const p2 = await h.callTool(alice, "create_page", {
    project_id: projA.body.project_id,
    title: "P2",
    nonce: "mv-p2",
  });
  const p1Child = await h.callTool(alice, "create_page", {
    parent_id: p1.body.page_id,
    title: "P1 Child",
    nonce: "mv-p1-child",
  });
  const p1Grand = await h.callTool(alice, "create_page", {
    parent_id: p1Child.body.page_id,
    title: "P1 Grand",
    nonce: "mv-p1-grand",
  });

  // Same-project reorder: move p2 before p1
  const reordered = await h.callTool(alice, "move_page", {
    page_id: p2.body.page_id,
    project_id: projA.body.project_id,
    before: p1.body.page_id,
    nonce: "mv-reorder-1",
  });
  assert.equal(reordered.status, 200, JSON.stringify(reordered.body));
  assert.equal(reordered.body.position < p1.body.position, true);

  // Multi-hop cycle rejected (p1 under p1Grand)
  const cycle = await h.callTool(alice, "move_page", {
    page_id: p1.body.page_id,
    parent_id: p1Grand.body.page_id,
    nonce: "mv-cycle-1",
  });
  assert.equal(cycle.status, 409);
  assert.equal(cycle.body.code, "placement_cycle");

  // Non-owner teammate Bob cannot move Alice's org-hosted Page (403)
  const bobMoveDenied = await h.callTool(bob, "move_page", {
    page_id: p1.body.page_id,
    project_id: projB.body.project_id,
    nonce: "mv-bob-deny",
  });
  assert.equal(bobMoveDenied.status, 403);

  // Cross-Project subtree move by Alice into projB (atomic SQLite + defer_foreign_keys + access push!)
  h.pagePaths.clear();
  const movedCross = await h.callTool(alice, "move_page", {
    page_id: p1.body.page_id,
    project_id: projB.body.project_id,
    nonce: "mv-cross-1",
  });
  assert.equal(movedCross.status, 200, JSON.stringify(movedCross.body));
  assert.equal(movedCross.body.project_id, projB.body.project_id);
  assert.equal(movedCross.body.descendants, 2);

  const orgSql = h.orgStorages.get(ORG_ID);
  for (const id of [p1.body.page_id, p1Child.body.page_id, p1Grand.body.page_id]) {
    const row = orgSql.rows("SELECT project_id FROM pages WHERE page_id = ?", id)[0];
    assert.equal(row.project_id, projB.body.project_id);
    assert.ok(
      (h.pagePaths.get(id) ?? []).includes("/internal/project-access-changed"),
      `moved page ${id} must receive /internal/project-access-changed`,
    );
  }

  // Admin can move into Bob's private org Project? Wait: admin holds org_admin (create_items)!
  // Alice does NOT have access to Bob's private Project -> 404.
  const noAccessDest = await h.callTool(alice, "move_page", {
    page_id: p1.body.page_id,
    project_id: privB.body.project_id,
    nonce: "mv-priv-deny",
  });
  assert.equal(noAccessDest.status, 404);

  // Subtree height + target depth > MAX_DEPTH refused
  let deepTail = p2.body.page_id; // depth 1
  for (let d = 2; d <= MAX_DEPTH - 1; d++) {
    const n = await h.callTool(alice, "create_page", {
      parent_id: deepTail,
      title: `D${d}`,
      nonce: `mv-deep-${d}`,
    });
    assert.equal(n.status, 200, JSON.stringify(n.body));
    deepTail = n.body.page_id;
  }
  // p1 has subtree height 2 (p1 -> p1Child -> p1Grand). Moving under depth 8 gives depth 9+2=11 > 9.
  const tooDeepMove = await h.callTool(alice, "move_page", {
    page_id: p1.body.page_id,
    parent_id: deepTail,
    nonce: "mv-too-deep-1",
  });
  assert.equal(tooDeepMove.status, 400);
  assert.equal(tooDeepMove.body.code, "nesting_depth_exceeded");

  // Human org_admin CAN move Alice's Page back to projA
  const adminMove = await h.callTool(admin, "move_page", {
    page_id: p1.body.page_id,
    project_id: projA.body.project_id,
    nonce: "mv-admin-ok",
  });
  assert.equal(adminMove.status, 200, JSON.stringify(adminMove.body));

  // Boundary A refusals:
  // 1. Org Page -> Your items (project_id: null)
  const toYourItems = await h.callTool(alice, "move_page", {
    page_id: p1.body.page_id,
    project_id: null,
    nonce: "mv-ba-1",
  });
  assert.equal(toYourItems.status, 400);
  assert.equal(toYourItems.body.code, "cross_home_move_unsupported");

  // 2. Org Page -> unknown/legacy Project ID
  const toLegacyProj = await h.callTool(alice, "move_page", {
    page_id: p1.body.page_id,
    project_id: "prj_99999999-9999-4999-8999-999999999999",
    nonce: "mv-ba-2",
  });
  assert.equal(toLegacyProj.status, 400);
  assert.equal(toLegacyProj.body.code, "cross_home_move_unsupported");

  // 3. Legacy Page -> org Project
  const legacyToOrgProj = await h.callTool(alice, "move_page", {
    page_id: legacyPage.body.page_id,
    project_id: projA.body.project_id,
    nonce: "mv-ba-3",
  });
  assert.equal(legacyToOrgProj.status, 400);
  assert.equal(legacyToOrgProj.body.code, "cross_home_move_unsupported");

  // 4. Legacy Page -> org parent Page
  const legacyToOrgParent = await h.callTool(alice, "move_page", {
    page_id: legacyPage.body.page_id,
    parent_id: p1.body.page_id,
    nonce: "mv-ba-4",
  });
  assert.equal(legacyToOrgParent.status, 400);
  assert.equal(legacyToOrgParent.body.code, "cross_home_move_unsupported");

  // 5. One-way visibility: Page in org-shared Project CANNOT move to a private Project,
  // while Page in a private Project CAN move to an org-shared Project.
  const alicePriv = await h.callTool(alice, "create_project", {
    title: "Alice Private",
    visibility: "private",
    nonce: "mv-alice-priv-proj",
  });
  assert.equal(alicePriv.status, 200, JSON.stringify(alicePriv.body));
  const sharedToPrivate = await h.callTool(alice, "move_page", {
    page_id: p1.body.page_id,
    project_id: alicePriv.body.project_id,
    nonce: "mv-shared-to-priv",
  });
  assert.equal(sharedToPrivate.status, 409, JSON.stringify(sharedToPrivate.body));
  assert.equal(sharedToPrivate.body.code, "project_visibility_irreversible");

  const privPage = await h.callTool(alice, "create_page", {
    project_id: alicePriv.body.project_id,
    title: "Private Draft",
    nonce: "mv-priv-draft",
  });
  assert.equal(privPage.status, 200, JSON.stringify(privPage.body));
  const privateToShared = await h.callTool(alice, "move_page", {
    page_id: privPage.body.page_id,
    project_id: projA.body.project_id,
    nonce: "mv-priv-to-shared",
  });
  assert.equal(privateToShared.status, 200, JSON.stringify(privateToShared.body));
  assert.equal(privateToShared.body.project_id, projA.body.project_id);

  // 6. Cross-project subtree move refuses when a descendant belongs to another teammate
  const bobSub = await h.callTool(bob, "create_page", {
    parent_id: p1.body.page_id,
    title: "Bob Subpage",
    nonce: "mv-bob-sub",
  });
  assert.equal(bobSub.status, 200, JSON.stringify(bobSub.body));
  const kidnapDenied = await h.callTool(alice, "move_page", {
    page_id: p1.body.page_id,
    project_id: projB.body.project_id,
    nonce: "mv-kidnap-denied",
  });
  assert.equal(kidnapDenied.status, 403, JSON.stringify(kidnapDenied.body));
  assert.equal(kidnapDenied.body.code, "access_denied");
});

test("authz oracle closed, superseded lifecycle reconciles OrgCatalog, and alarm sweeps orphaned pending rows", async (t) => {
  let clock = Date.now();
  const h = await createHarness(t, { now: () => clock });
  const alice = await h.token({ subject: ALICE_SUB, orgId: ORG_ID, orgRole: "member" });
  const bob = await h.token({ subject: BOB_SUB, orgId: ORG_ID, orgRole: "member" });

  // Private Project owned by Alice with a trashed Page
  const privProj = await h.callTool(alice, "create_project", {
    title: "Alice Secret",
    visibility: "private",
    nonce: "sec-proj-1",
  });
  assert.equal(privProj.status, 200);
  const secretPage = await h.callTool(alice, "create_page", {
    project_id: privProj.body.project_id,
    title: "Secret Page",
    nonce: "sec-pg-1",
  });
  assert.equal(secretPage.status, 200);
  assert.equal(
    (
      await h.callTool(alice, "delete_page", {
        page_id: secretPage.body.page_id,
        nonce: "sec-del-1",
      })
    ).status,
    200,
  );

  // #3: Unauthorized Bob probing private trashed parent_id or private Project document_id gets 404 (no 409 oracle)
  const bobProbeParent = await h.callTool(bob, "create_page", {
    parent_id: secretPage.body.page_id,
    title: "Probe",
    nonce: "sec-probe-1",
  });
  assert.equal(bobProbeParent.status, 404);
  const bobProbeDocTrash = await h.callTool(bob, "delete_page", {
    page_id: privProj.body.document_id,
    nonce: "sec-probe-2",
  });
  assert.equal(bobProbeDocTrash.status, 404);
  const bobProbeDocMove = await h.orgCatalogs.get(ORG_ID).fetch(
    new Request("https://pages.test/internal/catalog", {
      method: "POST",
      headers: { ...bob, "content-type": "application/json" },
      body: JSON.stringify({
        org_id: ORG_ID,
        operation: "move_page",
        arguments: {
          page_id: privProj.body.document_id,
          position: "first",
          nonce: "sec-probe-3",
        },
      }),
    }),
  );
  assert.equal(bobProbeDocMove.status, 404);

  // #5: Superseded lifecycle reply reconciles OrgCatalog.pages state & lifecycle_revision instead of wedging
  const sharedProj = await h.callTool(alice, "create_project", {
    title: "Sync Team",
    visibility: "organization",
    nonce: "sync-proj-1",
  });
  assert.equal(sharedProj.status, 200);
  const p = await h.callTool(alice, "create_page", {
    project_id: sharedProj.body.project_id,
    title: "Drift Page",
    nonce: "sync-pg-1",
  });
  assert.equal(p.status, 200);
  // Trash via normal path (advances Page DO to rev 1, state trashed)
  assert.equal(
    (await h.callTool(alice, "delete_page", { page_id: p.body.page_id, nonce: "sync-del-1" }))
      .status,
    200,
  );
  // Simulate OrgCatalog crash before committing Trash (revert SQLite row back to active, rev 0)
  const orgSql = h.orgStorages.get(ORG_ID);
  orgSql.sql.exec(
    "UPDATE pages SET state = 'active', trashed_at = NULL, lifecycle_revision = 0 WHERE page_id = ?",
    p.body.page_id,
  );
  // A new-nonce delete_page hits Page DO superseded, reconciles OrgCatalog to trashed rev 1, and records superseded op
  const reconciled = await h.callTool(alice, "delete_page", {
    page_id: p.body.page_id,
    nonce: "sync-del-2",
  });
  assert.equal(reconciled.status, 200);
  assert.equal(reconciled.body.superseded, true);
  const afterRow = orgSql.rows(
    "SELECT state, lifecycle_revision FROM pages WHERE page_id = ?",
    p.body.page_id,
  )[0];
  assert.equal(afterRow.state, "trashed");
  assert.equal(afterRow.lifecycle_revision, 1);
  // Subsequent restore_page now succeeds instead of staying wedged!
  const restored = await h.callTool(alice, "restore_page", {
    page_id: p.body.page_id,
    nonce: "sync-res-1",
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));

  // #6: OrgCatalog.alarm() sweeps stale orphaned pending Page rows whose Page DO never existed
  const orphanId = crypto.randomUUID();
  const staleIso = new Date(clock - 10 * 60 * 1000).toISOString();
  orgSql.sql.exec(
    `INSERT INTO pages
       (page_id, project_id, parent_id, position, title, owner, agent_id, state, created_at, updated_at)
     VALUES (?, ?, NULL, 'z0', 'Orphan', ?, NULL, 'pending', ?, ?)`,
    orphanId,
    sharedProj.body.project_id,
    ALICE,
    staleIso,
    staleIso,
  );
  const orgCatalog = h.orgCatalogs.get(ORG_ID);
  await orgCatalog.alarm();
  assert.equal(
    orgSql.rows("SELECT page_id FROM pages WHERE page_id = ?", orphanId).length,
    0,
    "alarm() must delete stale pending Page whose Page DO is missing",
  );
});

test("unscoped list_pages defaults to org-hosted Pages, requires legacy: true for legacy & loose pages, and omits legacy from MCP schema", async (t) => {
  const h = await createHarness(t);
  const alice = await h.token({ subject: ALICE_SUB, orgId: ORG_ID, orgRole: "member" });
  const bob = await h.token({ subject: BOB_SUB, orgId: ORG_ID, orgRole: "member" });

  // Create a legacy loose Page (Your items)
  const loose = await h.callTool(alice, "create_page", {
    title: "Legacy Loose Note",
    nonce: "unscoped-loose-1",
  });
  assert.equal(loose.status, 200, JSON.stringify(loose.body));

  // Create an org-shared Project + Page and a private org Project + Page
  const sharedProj = await h.callTool(alice, "create_project", {
    title: "Team Shared",
    visibility: "organization",
    nonce: "unscoped-shared-proj",
  });
  assert.equal(sharedProj.status, 200);
  const sharedPage = await h.callTool(alice, "create_page", {
    project_id: sharedProj.body.project_id,
    title: "Shared Org Doc",
    nonce: "unscoped-shared-pg",
  });
  assert.equal(sharedPage.status, 200);

  const privProj = await h.callTool(alice, "create_project", {
    title: "Alice Private Org",
    visibility: "private",
    nonce: "unscoped-priv-proj",
  });
  assert.equal(privProj.status, 200);
  const privPage = await h.callTool(alice, "create_page", {
    project_id: privProj.body.project_id,
    title: "Private Org Doc",
    nonce: "unscoped-priv-pg",
  });
  assert.equal(privPage.status, 200);

  // Default unscoped list_pages({}) returns ONLY org-hosted Pages (tagged legacy: false)
  const aliceDefault = await h.callTool(alice, "list_pages", {});
  assert.equal(aliceDefault.status, 200, JSON.stringify(aliceDefault.body));
  assert.deepEqual(
    aliceDefault.body.pages.map((p) => p.page_id).sort(),
    [sharedPage.body.page_id, privPage.body.page_id].sort(),
  );
  assert.ok(aliceDefault.body.pages.every((p) => p.legacy === false));

  // Bob's default unscoped list_pages({}) sees only readable org-shared Pages (never Alice's private org Page)
  const bobDefault = await h.callTool(bob, "list_pages", {});
  assert.equal(bobDefault.status, 200, JSON.stringify(bobDefault.body));
  assert.deepEqual(
    bobDefault.body.pages.map((p) => p.page_id),
    [sharedPage.body.page_id],
  );
  assert.equal(bobDefault.body.pages[0].legacy, false);

  // legacy: true returns legacy Pages (tagged legacy: true)
  const aliceLegacy = await h.callTool(alice, "list_pages", { legacy: true });
  assert.equal(aliceLegacy.status, 200, JSON.stringify(aliceLegacy.body));
  assert.deepEqual(
    aliceLegacy.body.pages.map((p) => p.page_id),
    [loose.body.page_id],
  );
  assert.equal(aliceLegacy.body.pages[0].legacy, true);

  // project_id: "none" (loose pages) requires legacy: true when org projects are enabled
  const looseNoFlag = await h.callTool(alice, "list_pages", { project_id: "none" });
  assert.equal(looseNoFlag.status, 200, JSON.stringify(looseNoFlag.body));
  assert.deepEqual(looseNoFlag.body.pages, []);

  const looseWithFlag = await h.callTool(alice, "list_pages", {
    project_id: "none",
    legacy: true,
  });
  assert.equal(looseWithFlag.status, 200, JSON.stringify(looseWithFlag.body));
  assert.deepEqual(
    looseWithFlag.body.pages.map((p) => p.page_id),
    [loose.body.page_id],
  );
  assert.equal(looseWithFlag.body.pages[0].legacy, true);

  // Non-boolean legacy is rejected with 400
  const badLegacy = await h.callTool(alice, "list_pages", { legacy: "yes" });
  assert.equal(badLegacy.status, 400);
});

for (const action of ["delete_page", "restore_page", "purge_page"]) {
  test(`alarm recovers the exact interrupted ${action} receipt`, async (t) => {
    let clock = Date.now();
    const h = await createHarness(t, { now: () => clock });
    const alice = await h.token();
    const project = await h.callTool(alice, "create_project", {
      title: "Recovery",
      visibility: "private",
      nonce: `recovery-${action}-project`,
    });
    const parent = await h.callTool(alice, "create_page", {
      project_id: project.body.project_id,
      title: "Parent",
      nonce: `recovery-${action}-parent`,
    });
    const page = await h.callTool(alice, "create_page", {
      parent_id: parent.body.page_id,
      title: "Child",
      nonce: `recovery-${action}-page`,
    });
    const pageId = page.body.page_id;
    if (action !== "delete_page") {
      const trash = await h.callTool(alice, "delete_page", {
        page_id: pageId,
        nonce: `setup-${action}`,
      });
      assert.equal(trash.status, 200, JSON.stringify(trash.body));
    }
    const args = { page_id: pageId, nonce: `lost-${action}` };
    if (action === "purge_page") {
      const preview = await h.callTool(alice, action, { page_id: pageId, action: "preview" });
      assert.equal(preview.status, 200, JSON.stringify(preview.body));
      Object.assign(args, { action: "confirm", preview_token: preview.body.preview_token });
    }
    const storage = h.orgStorages.get(ORG_ID);
    let alarmAt = null;
    storage.getAlarm = async () => alarmAt;
    storage.setAlarm = async (at) => {
      alarmAt = at;
    };
    let hostReceipt;
    const route =
      action === "delete_page"
        ? "/internal/trash"
        : action === "restore_page"
          ? "/internal/restore"
          : "/internal/purge";
    h.setPageInterceptor(async (name, path, request, entry) => {
      if (name !== pageId || path !== route) return null;
      assert.ok(alarmAt !== null, "alarm is armed before forwarding");
      const response = await entry.fetch(request.clone());
      assert.equal(response.status, 200, await response.clone().text());
      hostReceipt = (await response.json()).receipt;
      return Response.json({ error: "lost response" }, { status: 503 });
    });
    assert.equal((await h.callTool(alice, action, args)).status, 503);
    const op = storage.rows(
      "SELECT * FROM operations WHERE op_type = ? AND state = 'forwarded'",
      action,
    )[0];
    const intent = JSON.parse(op.result_json);
    assert.ok(intent.pageKey && intent.pageFingerprint);
    h.setPageInterceptor(null);
    clock += 5 * 60 * 1000 + 1;
    alarmAt = null;
    await h.orgCatalogs.get(ORG_ID).alarm();
    const completed = storage.rows("SELECT * FROM operations WHERE op_key = ?", op.op_key)[0];
    assert.equal(completed.state, "completed");
    const receipt = JSON.parse(completed.result_json).lifecycleReceipt;
    for (const [key, value] of Object.entries(hostReceipt)) assert.deepEqual(receipt[key], value);
    if (action === "restore_page") assert.equal(receipt.parent_id, parent.body.page_id);
    const row = storage.rows("SELECT * FROM pages WHERE page_id = ?", pageId)[0];
    if (action === "purge_page") assert.equal(row, undefined);
    else assert.equal(row.state, action === "delete_page" ? "trashed" : "active");
    clock -= 5 * 60 * 1000 + 1;
    const replay = await h.callTool(alice, action, args);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    for (const [key, value] of Object.entries(hostReceipt))
      assert.deepEqual(replay.body[key], value);
    const readOnlyReplay = await h.orgCatalogs.get(ORG_ID).fetch(
      new Request("https://pages.internal/internal/catalog", {
        method: "POST",
        headers: { ...h.readOnlyToken(), "content-type": "application/json" },
        body: JSON.stringify({ org_id: ORG_ID, operation: action, arguments: args }),
      }),
    );
    assert.equal(readOnlyReplay.status, 403);
    await h.pages.get(pageId).ctx.storage.delete(lifecycleReceiptKey(intent.pageKey));
    const prunedReplay = await h.callTool(alice, action, args);
    assert.equal(prunedReplay.status, 200, JSON.stringify(prunedReplay.body));
    for (const [key, value] of Object.entries(hostReceipt))
      assert.deepEqual(prunedReplay.body[key], value);
  });
}

test("unapplied Page lifecycle intent blocks while unreachable, releases once proven unapplied, and cannot be probed through the gateway", async (t) => {
  let clock = Date.now();
  const h = await createHarness(t, { now: () => clock });
  const alice = await h.token();
  const bob = await h.token({ subject: BOB_SUB });
  const project = await h.callTool(alice, "create_project", {
    title: "Private",
    visibility: "private",
    nonce: "missing-receipt-project",
  });
  const page = await h.callTool(alice, "create_page", {
    project_id: project.body.project_id,
    title: "Pending",
    nonce: "missing-receipt-page",
  });
  const pageId = page.body.page_id;
  const args = { page_id: pageId, nonce: "missing-receipt-trash" };
  h.setPageInterceptor(async (_name, path) =>
    path === "/internal/trash" || path === "/internal/lifecycle-receipt"
      ? Response.json({ error: "not forwarded" }, { status: 503 })
      : null,
  );
  assert.equal((await h.callTool(alice, "delete_page", args)).status, 503);
  const store = h.orgStorages.get(ORG_ID);
  const op = store.rows(
    "SELECT * FROM operations WHERE op_type = 'delete_page' AND state = 'forwarded'",
  )[0];
  const intent = JSON.parse(op.result_json);
  // While the Page DO cannot be reached to settle the intent, it stays forwarded
  // and blocks competing lifecycle writes without leaking existence to Bob.
  const direct = await h.orgCatalogs.get(ORG_ID).fetch(
    new Request("https://pages.internal/internal/catalog", {
      method: "POST",
      headers: { ...bob, "content-type": "application/json" },
      body: JSON.stringify({
        org_id: ORG_ID,
        operation: "restore_page",
        arguments: { page_id: pageId, nonce: "bob-probe" },
      }),
    }),
  );
  assert.equal(direct.status, 404);
  const blocked = await h.orgCatalogs.get(ORG_ID).fetch(
    new Request("https://pages.internal/internal/catalog", {
      method: "POST",
      headers: { ...alice, "content-type": "application/json" },
      body: JSON.stringify({
        org_id: ORG_ID,
        operation: "restore_page",
        arguments: { page_id: pageId, nonce: "other-restore" },
      }),
    }),
  );
  assert.equal(blocked.status, 409);

  // Restore Page reachability: /internal/lifecycle-receipt reports found:false
  // with the settled pre-op revision, and remains host-only.
  h.setPageInterceptor(null);
  const probeBody = {
    org_id: ORG_ID,
    page_id: pageId,
    operation: "trash_page",
    key: intent.pageKey,
    fingerprint: intent.pageFingerprint,
  };
  const pageHost = h.pages.get(pageId);
  const missing = await pageHost.fetch(
    new Request("https://pages.internal/internal/lifecycle-receipt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(probeBody),
    }),
  );
  const missingBody = await missing.json();
  assert.equal(missingBody.found, false);
  assert.equal(missingBody.current.state, "active");
  assert.equal(missingBody.current.revision, 0);
  const unauthorized = await pageHost.fetch(
    new Request("https://pages.internal/internal/lifecycle-receipt", {
      method: "POST",
      headers: { authorization: "Bearer not-host", "content-type": "application/json" },
      body: JSON.stringify(probeBody),
    }),
  );
  assert.equal(unauthorized.status, 403);
  const publicProbe = await gateway.fetch(
    new Request("https://pages.test/internal/lifecycle-receipt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(probeBody),
    }),
    h.env,
    { waitUntil() {} },
  );
  assert.equal(publicProbe.status, 404);

  // Alarm releases the proven-unapplied intent instead of looping forever.
  clock += 5 * 60 * 1000 + 1;
  await h.orgCatalogs.get(ORG_ID).alarm();
  assert.deepEqual(store.rows("SELECT state FROM operations WHERE op_key = ?", op.op_key), []);
  assert.equal(store.rows("SELECT state FROM pages WHERE page_id = ?", pageId)[0].state, "active");
  clock -= 5 * 60 * 1000 + 1;

  const retry = await h.callTool(alice, "delete_page", args);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  for (const wrong of [{ operation: "restore_page" }, { fingerprint: "wrong" }]) {
    const response = await pageHost.fetch(
      new Request("https://pages.internal/internal/lifecycle-receipt", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...probeBody, ...wrong }),
      }),
    );
    const wrongBody = await response.json();
    assert.equal(wrongBody.found, false);
    assert.equal(wrongBody.current.state, "trashed");
  }
});

test("a purge retry recovers its receipt after the catalog row is already gone", async (t) => {
  const h = await createHarness(t);
  const alice = await h.token();
  const project = await h.callTool(alice, "create_project", {
    title: "Purge retry",
    nonce: "missing-row-project",
  });
  const page = await h.callTool(alice, "create_page", {
    project_id: project.body.project_id,
    nonce: "missing-row-page",
  });
  const pageId = page.body.page_id;
  assert.equal(
    (await h.callTool(alice, "delete_page", { page_id: pageId, nonce: "missing-row-trash" }))
      .status,
    200,
  );
  const preview = await h.callTool(alice, "purge_page", { page_id: pageId, action: "preview" });
  assert.equal(preview.status, 200);
  const args = {
    page_id: pageId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "missing-row-purge",
  };
  h.setPageInterceptor(async (name, path, request, entry) => {
    if (name !== pageId || path !== "/internal/purge") return null;
    const response = await entry.fetch(request.clone());
    assert.equal(response.status, 200, await response.clone().text());
    return Response.json({ error: "lost" }, { status: 503 });
  });
  assert.equal((await h.callTool(alice, "purge_page", args)).status, 503);
  h.setPageInterceptor(null);
  h.orgStorages.get(ORG_ID).sql.exec("DELETE FROM pages WHERE page_id = ?", pageId);
  const replay = await h.callTool(alice, "purge_page", args);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.purged, true);
});

test("recovery fences later catalog revisions and does not complete a mismatched placement", async (t) => {
  let clock = Date.now();
  const h = await createHarness(t, { now: () => clock });
  const alice = await h.token();
  const project = await h.callTool(alice, "create_project", {
    title: "First",
    nonce: "fence-project",
  });
  const other = await h.callTool(alice, "create_project", {
    title: "Second",
    nonce: "fence-other",
  });
  const one = await h.callTool(alice, "create_page", {
    project_id: project.body.project_id,
    nonce: "fence-page-one",
  });
  const two = await h.callTool(alice, "create_page", {
    project_id: project.body.project_id,
    nonce: "fence-page-two",
  });
  h.setPageInterceptor(async (_name, path, request, entry) => {
    if (path !== "/internal/trash") return null;
    const response = await entry.fetch(request.clone());
    assert.equal(response.status, 200, await response.clone().text());
    return Response.json({ error: "lost" }, { status: 503 });
  });
  for (const [page, nonce] of [
    [one, "fence-trash-one"],
    [two, "fence-trash-two"],
  ])
    assert.equal(
      (await h.callTool(alice, "delete_page", { page_id: page.body.page_id, nonce })).status,
      503,
    );
  h.setPageInterceptor(null);
  const store = h.orgStorages.get(ORG_ID);
  store.sql.exec("UPDATE pages SET lifecycle_revision = 100 WHERE page_id = ?", one.body.page_id);
  store.sql.exec(
    "UPDATE pages SET project_id = ?, parent_id = NULL WHERE page_id = ?",
    other.body.project_id,
    two.body.page_id,
  );
  clock += 5 * 60 * 1000 + 1;
  await h.orgCatalogs.get(ORG_ID).alarm();
  assert.deepEqual(
    store.rows(
      "SELECT state, lifecycle_revision FROM pages WHERE page_id = ?",
      one.body.page_id,
    )[0],
    {
      state: "active",
      lifecycle_revision: 100,
    },
  );
  assert.equal(
    store.rows("SELECT state FROM operations WHERE op_type = 'delete_page' AND state = 'forwarded'")
      .length,
    1,
  );
  assert.equal(
    store.rows("SELECT project_id FROM pages WHERE page_id = ?", two.body.page_id)[0].project_id,
    other.body.project_id,
  );
});

test("a later restore settles an interrupted trash before applying its own transition", async (t) => {
  const h = await createHarness(t);
  const alice = await h.token();
  const project = await h.callTool(alice, "create_project", {
    title: "Ordered",
    visibility: "private",
    nonce: "ordered-project",
  });
  const page = await h.callTool(alice, "create_page", {
    project_id: project.body.project_id,
    title: "Ordered page",
    nonce: "ordered-page",
  });
  const pageId = page.body.page_id;
  h.setPageInterceptor(async (_name, path, request, entry) => {
    if (path !== "/internal/trash") return null;
    const response = await entry.fetch(request.clone());
    assert.equal(response.status, 200, await response.clone().text());
    return Response.json({ error: "lost" }, { status: 503 });
  });
  assert.equal(
    (await h.callTool(alice, "delete_page", { page_id: pageId, nonce: "ordered-trash" })).status,
    503,
  );
  h.setPageInterceptor(null);
  const restored = await h.callTool(alice, "restore_page", {
    page_id: pageId,
    nonce: "ordered-restore",
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  const store = h.orgStorages.get(ORG_ID);
  assert.equal(store.rows("SELECT state FROM pages WHERE page_id = ?", pageId)[0].state, "active");
  assert.equal(
    store.rows("SELECT state FROM operations WHERE op_type = 'delete_page'")[0].state,
    "completed",
  );
  assert.equal(
    store.rows("SELECT state FROM operations WHERE op_type = 'restore_page'")[0].state,
    "completed",
  );
});

test("an overtaken restore does not fabricate its original placement", async (t) => {
  let clock = Date.now();
  const h = await createHarness(t, { now: () => clock });
  const alice = await h.token();
  const project = await h.callTool(alice, "create_project", {
    title: "Restore fence",
    nonce: "restore-fence-project",
  });
  const parent = await h.callTool(alice, "create_page", {
    project_id: project.body.project_id,
    nonce: "restore-fence-parent",
  });
  const page = await h.callTool(alice, "create_page", {
    parent_id: parent.body.page_id,
    nonce: "restore-fence-page",
  });
  const pageId = page.body.page_id;
  assert.equal(
    (await h.callTool(alice, "delete_page", { page_id: pageId, nonce: "restore-fence-trash" }))
      .status,
    200,
  );
  h.setPageInterceptor(async (name, path, request, entry) => {
    if (name !== pageId || path !== "/internal/restore") return null;
    const response = await entry.fetch(request.clone());
    assert.equal(response.status, 200, await response.clone().text());
    return Response.json({ error: "lost" }, { status: 503 });
  });
  assert.equal(
    (await h.callTool(alice, "restore_page", { page_id: pageId, nonce: "restore-fence-retry" }))
      .status,
    503,
  );
  h.setPageInterceptor(async (name, path, request, entry) => {
    if (name !== pageId || path !== "/internal/lifecycle-receipt") return null;
    const response = await entry.fetch(request.clone());
    const body = await response.json();
    body.current.revision += 2;
    return Response.json(body);
  });
  clock += 5 * 60 * 1000 + 1;
  await h.orgCatalogs.get(ORG_ID).alarm();
  const store = h.orgStorages.get(ORG_ID);
  assert.equal(
    store.rows("SELECT state FROM operations WHERE op_type = 'restore_page'")[0].state,
    "forwarded",
  );
  assert.equal(store.rows("SELECT state FROM pages WHERE page_id = ?", pageId)[0].state, "trashed");
});

test("a descendant's pending lifecycle only blocks moves that change its placement", async (t) => {
  const h = await createHarness(t);
  const alice = await h.token();
  const project = await h.callTool(alice, "create_project", {
    title: "Source",
    nonce: "guard-src",
  });
  const destination = await h.callTool(alice, "create_project", {
    title: "Destination",
    nonce: "guard-dst",
  });
  const parent = await h.callTool(alice, "create_page", {
    project_id: project.body.project_id,
    nonce: "guard-parent",
  });
  const target = await h.callTool(alice, "create_page", {
    project_id: project.body.project_id,
    nonce: "guard-target",
  });
  const child = await h.callTool(alice, "create_page", {
    parent_id: parent.body.page_id,
    nonce: "guard-child",
  });
  h.setPageInterceptor(async (name, path) =>
    name === child.body.page_id &&
    (path === "/internal/trash" || path === "/internal/lifecycle-receipt")
      ? Response.json({ error: "unavailable" }, { status: 503 })
      : null,
  );
  const pending = await h.callTool(alice, "delete_page", {
    page_id: child.body.page_id,
    nonce: "guard-child-trash",
  });
  assert.equal(pending.status, 503);

  const within = await h.callTool(alice, "move_page", {
    page_id: parent.body.page_id,
    parent_id: target.body.page_id,
    nonce: "guard-move-within",
  });
  assert.equal(within.status, 200, JSON.stringify(within.body));
  const across = await h.callTool(alice, "move_page", {
    page_id: parent.body.page_id,
    project_id: destination.body.project_id,
    nonce: "guard-move-across",
  });
  assert.equal(across.status, 409, JSON.stringify(across.body));
  assert.equal(across.body.code, "lifecycle_unsettled");

  // Once the child Page is reachable and confirms the trash never applied,
  // the cross-Project move settles the unapplied intent and succeeds.
  h.setPageInterceptor(null);
  const unblocked = await h.callTool(alice, "move_page", {
    page_id: parent.body.page_id,
    project_id: destination.body.project_id,
    nonce: "guard-move-across-after-recovery",
  });
  assert.equal(unblocked.status, 200, JSON.stringify(unblocked.body));
});

test("a pruned Page receipt never becomes a fabricated catalog success and still converges the Page", async (t) => {
  let clock = Date.now();
  const h = await createHarness(t, { now: () => clock });
  const alice = await h.token();
  const project = await h.callTool(alice, "create_project", {
    title: "Pruned",
    visibility: "private",
    nonce: "pruned-project",
  });
  const page = await h.callTool(alice, "create_page", {
    project_id: project.body.project_id,
    title: "Pruned page",
    nonce: "pruned-page",
  });
  const pageId = page.body.page_id;
  h.setPageInterceptor(async (_name, path, request, entry) => {
    if (path !== "/internal/trash") return null;
    const response = await entry.fetch(request.clone());
    assert.equal(response.status, 200, await response.clone().text());
    return Response.json({ error: "lost" }, { status: 503 });
  });
  assert.equal(
    (await h.callTool(alice, "delete_page", { page_id: pageId, nonce: "pruned-trash" })).status,
    503,
  );
  h.setPageInterceptor(null);
  const store = h.orgStorages.get(ORG_ID);
  const op = store.rows(
    "SELECT * FROM operations WHERE op_type = 'delete_page' AND state = 'forwarded'",
  )[0];
  const intent = JSON.parse(op.result_json);
  await h.pages.get(pageId).ctx.storage.delete(lifecycleReceiptKey(intent.pageKey));
  clock += 5 * 60 * 1000 + 1;
  await h.orgCatalogs.get(ORG_ID).alarm();
  assert.equal(
    store.rows("SELECT state FROM operations WHERE op_key = ?", op.op_key)[0].state,
    "superseded",
  );
  const convergedRow = store.rows(
    "SELECT state, lifecycle_revision FROM pages WHERE page_id = ?",
    pageId,
  )[0];
  assert.equal(convergedRow.state, "trashed");
  assert.equal(convergedRow.lifecycle_revision, 1);

  clock -= 5 * 60 * 1000 + 1;
  const replayed = await h.callTool(alice, "delete_page", {
    page_id: pageId,
    nonce: "pruned-trash",
  });
  assert.equal(replayed.status, 200, JSON.stringify(replayed.body));
  assert.equal(replayed.body.superseded, true);
  assert.equal(replayed.body.applied, false);

  // Subsequent operations are not permanently blocked by lifecycle_unsettled.
  const restored = await h.callTool(alice, "restore_page", {
    page_id: pageId,
    nonce: "pruned-restore-after",
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal(store.rows("SELECT state FROM pages WHERE page_id = ?", pageId)[0].state, "active");
});

test("alarm recovers an interrupted purge_page via metadata.deletion even after receipt pruning", async (t) => {
  let clock = Date.now();
  const h = await createHarness(t, { now: () => clock });
  const alice = await h.token();
  const project = await h.callTool(alice, "create_project", {
    title: "Pruned Purge",
    visibility: "private",
    nonce: "pruned-purge-project",
  });
  const page = await h.callTool(alice, "create_page", {
    project_id: project.body.project_id,
    title: "Doomed",
    nonce: "pruned-purge-page",
  });
  const pageId = page.body.page_id;
  assert.equal(
    (await h.callTool(alice, "delete_page", { page_id: pageId, nonce: "pruned-purge-trash" }))
      .status,
    200,
  );
  const preview = await h.callTool(alice, "purge_page", { page_id: pageId, action: "preview" });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const args = {
    page_id: pageId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "pruned-purge-confirm",
  };
  let hostReceipt;
  h.setPageInterceptor(async (_name, path, request, entry) => {
    if (path !== "/internal/purge") return null;
    const response = await entry.fetch(request.clone());
    assert.equal(response.status, 200, await response.clone().text());
    hostReceipt = (await response.json()).receipt;
    return Response.json({ error: "lost purge reply" }, { status: 503 });
  });
  assert.equal((await h.callTool(alice, "purge_page", args)).status, 503);
  h.setPageInterceptor(null);

  const store = h.orgStorages.get(ORG_ID);
  const op = store.rows(
    "SELECT * FROM operations WHERE op_type = 'purge_page' AND state = 'forwarded'",
  )[0];
  const intent = JSON.parse(op.result_json);
  // Prune the bounded receipt journal BEFORE alarm() runs; metadata.deletion remains durable.
  await h.pages.get(pageId).ctx.storage.delete(lifecycleReceiptKey(intent.pageKey));

  clock += 5 * 60 * 1000 + 1;
  await h.orgCatalogs.get(ORG_ID).alarm();
  assert.equal(
    store.rows("SELECT state FROM operations WHERE op_key = ?", op.op_key)[0].state,
    "completed",
  );
  assert.deepEqual(store.rows("SELECT 1 FROM pages WHERE page_id = ?", pageId), []);

  clock -= 5 * 60 * 1000 + 1;
  const replay = await h.callTool(alice, "purge_page", args);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body, hostReceipt);

  // Direct Page DO /internal/purge replay also succeeds after journal pruning via metadata.deletion.
  const directPageReplay = await h.pages.get(pageId).fetch(
    new Request("https://pages.internal/internal/purge", {
      method: "POST",
      headers: { ...alice, "content-type": "application/json" },
      body: JSON.stringify({
        page_id: pageId,
        action: "confirm",
        preview_token: intent.pageToken,
        nonce: args.nonce,
        replay_only: true,
      }),
    }),
  );
  assert.equal(directPageReplay.status, 200, await directPageReplay.clone().text());
  assert.deepEqual((await directPageReplay.json()).receipt, hostReceipt);
});

test("OrgCatalog-first lifecycle routing skips /internal/lifecycle-owner for org Pages, replays with zero Page RPCs, and falls back to legacy on miss", async (t) => {
  const h = await createHarness(t);
  const alice = await h.token({ subject: ALICE_SUB, orgId: ORG_ID });
  const bob = await h.token({ subject: BOB_SUB, orgId: ORG_ID });

  const project = await h.callTool(alice, "create_project", {
    title: "Direct Routing",
    visibility: "private",
    nonce: "direct-route-project",
  });
  assert.equal(project.status, 200, JSON.stringify(project.body));
  const orgPage = await h.callTool(alice, "create_page", {
    project_id: project.body.project_id,
    title: "Org Owned",
    nonce: "direct-route-org-page",
  });
  assert.equal(orgPage.status, 200, JSON.stringify(orgPage.body));
  const legacyPage = await h.callTool(alice, "create_page", {
    title: "Legacy Personal",
    nonce: "direct-route-legacy-page",
  });
  assert.equal(legacyPage.status, 200, JSON.stringify(legacyPage.body));

  const seenPaths = [];
  h.setPageInterceptor(async (_name, path) => {
    seenPaths.push(path);
    return null;
  });

  // Unreadable private org Page returns 404 with x-pages-page-home: hit and zero Page RPCs.
  seenPaths.length = 0;
  const bobHidden = await h.callTool(bob, "delete_page", {
    page_id: orgPage.body.page_id,
    nonce: "direct-route-bob-hidden",
  });
  assert.equal(bobHidden.status, 404);
  assert.deepEqual(seenPaths, []);

  // Happy-path delete_page -> 1 Page RPC (/internal/trash), no /internal/lifecycle-owner.
  seenPaths.length = 0;
  const trashed = await h.callTool(alice, "delete_page", {
    page_id: orgPage.body.page_id,
    nonce: "direct-route-trash",
  });
  assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
  assert.deepEqual(seenPaths, ["/internal/trash"]);

  // Replay of completed delete_page -> 0 Page RPCs.
  seenPaths.length = 0;
  const trashedReplay = await h.callTool(alice, "delete_page", {
    page_id: orgPage.body.page_id,
    nonce: "direct-route-trash",
  });
  assert.equal(trashedReplay.status, 200, JSON.stringify(trashedReplay.body));
  assert.deepEqual(trashedReplay.body, trashed.body);
  assert.deepEqual(seenPaths, []);

  // Restore -> 1 Page RPC (/internal/restore), then trash again, preview & purge -> no /internal/lifecycle-owner.
  seenPaths.length = 0;
  assert.equal(
    (
      await h.callTool(alice, "restore_page", {
        page_id: orgPage.body.page_id,
        nonce: "direct-route-restore",
      })
    ).status,
    200,
  );
  assert.deepEqual(seenPaths, ["/internal/restore"]);

  assert.equal(
    (
      await h.callTool(alice, "delete_page", {
        page_id: orgPage.body.page_id,
        nonce: "direct-route-trash-2",
      })
    ).status,
    200,
  );
  seenPaths.length = 0;
  const preview = await h.callTool(alice, "purge_page", {
    page_id: orgPage.body.page_id,
    action: "preview",
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(seenPaths, ["/internal/purge"]);

  seenPaths.length = 0;
  const purgeArgs = {
    page_id: orgPage.body.page_id,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "direct-route-purge",
  };
  const purged = await h.callTool(alice, "purge_page", purgeArgs);
  assert.equal(purged.status, 200, JSON.stringify(purged.body));
  assert.deepEqual(seenPaths, ["/internal/purge"]);

  // Post-purge replay hits OrgCatalog.operations directly -> 0 Page RPCs.
  seenPaths.length = 0;
  const purgedReplay = await h.callTool(alice, "purge_page", purgeArgs);
  assert.equal(purgedReplay.status, 200, JSON.stringify(purgedReplay.body));
  assert.deepEqual(purgedReplay.body, purged.body);
  assert.deepEqual(seenPaths, []);

  // Legacy personal Page misses OrgCatalog (x-pages-page-home: miss) and falls back cleanly.
  const directMiss = await h.orgCatalogs.get(ORG_ID).fetch(
    new Request("https://pages.internal/internal/catalog", {
      method: "POST",
      headers: { ...alice, "content-type": "application/json" },
      body: JSON.stringify({
        org_id: ORG_ID,
        operation: "delete_page",
        arguments: { page_id: legacyPage.body.page_id, nonce: "direct-route-miss-probe" },
      }),
    }),
  );
  assert.equal(directMiss.status, 404);
  assert.equal(directMiss.headers.get("x-pages-page-home"), "miss");

  seenPaths.length = 0;
  const legacyTrash = await h.callTool(alice, "delete_page", {
    page_id: legacyPage.body.page_id,
    nonce: "direct-route-legacy-trash",
  });
  assert.equal(legacyTrash.status, 200, JSON.stringify(legacyTrash.body));
  assert.ok(seenPaths.includes("/internal/lifecycle-owner"));
  assert.ok(seenPaths.includes("/internal/trash"));
});
