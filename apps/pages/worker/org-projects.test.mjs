import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuthsuFixture } from "../scripts/fixtures/local-authsu.mjs";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { SqliteObjectStorage } from "../test/sqlite-object.mjs";
import { browserSession, SESSION_SECRET } from "./browser-session-fixture.mjs";
import { CATALOG_MIGRATIONS, migrateCatalogIndex } from "./catalog-index.ts";
import { requireProjectReader } from "./gateway-forward.ts";
import gateway, { Catalog, Page, Space } from "./index.ts";
import { checkProjectPreview } from "./link-previews.ts";
import { OrgCatalog, orgQuotaAccountKey } from "./org-catalog-host.ts";
import { PROJECT_HOME_HEADER, recoverOrgProjectDeletion } from "./org-catalog-projects.ts";
import {
  lookupOrgProjectRoute,
  migrateOrgProjectRoutes,
  tombstoneOrgProjectRoute,
} from "./org-project-routes.ts";
import { migrateOrgQuota, readOrgQuotaUsage, upsertOrgQuotaAccount } from "./org-quota.ts";
import { recordOrganizationMemberships } from "./organization-memberships.ts";
import { resolveProjectContent } from "./project-content.ts";
import { Storage } from "./trash-fixture.mjs";

const ORG_ID = "019c0000-0000-7000-8000-00000000f001";
const OTHER_ORG_ID = "019c0000-0000-7000-8000-00000000f002";
const ALICE_SUB = "019c0000-0000-7000-8000-000000000001";
const BOB_SUB = "019c0000-0000-7000-8000-000000000002";
const ADMIN_SUB = "019c0000-0000-7000-8000-000000000003";
const ALICE = `user:authsu:${ALICE_SUB}`;

/** In-memory DO harness wiring gateway + OrgCatalog (SQLite) + legacy Catalog/Space/Page (KV). */
async function createHarness(t, { flag = "true", quotaLimit = 50, now = () => Date.now() } = {}) {
  const auth = createAuthsuFixture({
    appOrigin: "https://pages.test",
    namespace: "user:authsu",
    subject: ALICE_SUB,
    db: null,
  });
  t.mock.method(globalThis, "fetch", auth.fetch);

  const db = sqliteD1(t, "org-projects-").open();
  await migrateCatalogIndex(db, CATALOG_MIGRATIONS);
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
  const orgCatalogPaths = [];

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
          if (kind === "orgCatalogs") orgCatalogPaths.push(new URL(request.url).pathname);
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

  const callTool = async (headers, operation, args = {}) => {
    const req = new Request("https://pages.test/api/tools", {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
      },
      body: JSON.stringify({ operation, arguments: args }),
    });
    const res = await gateway.fetch(req, env, { waitUntil: track });
    const body = await res.json();
    await flush();
    return { status: res.status, headers: res.headers, body };
  };

  const flush = async () => {
    while (waitUntils.length) {
      const batch = waitUntils.splice(0);
      await Promise.all(batch);
    }
  };

  return {
    env,
    db,
    counters,
    orgStorages,
    orgCatalogs,
    orgCatalogPaths,
    pages,
    token,
    callTool,
    flush,
  };
}

test("Org-hosted Project full lifecycle: create, authorization, update fences, fanout, and delete with a tombstoned route", async (t) => {
  let clock = Date.now();
  const h = await createHarness(t, { flag: "v1", quotaLimit: 5, now: () => clock });
  const alice = await h.token({ subject: ALICE_SUB, orgId: ORG_ID, orgRole: "member" });
  const bob = await h.token({ subject: BOB_SUB, orgId: ORG_ID, orgRole: "member" });
  const admin = await h.token({ subject: ADMIN_SUB, orgId: ORG_ID, orgRole: "admin" });

  // 1. Create org-shared Project -> ZERO calls to legacy CATALOGS or PROJECTS (Space)
  const created = await h.callTool(alice, "create_project", {
    title: "Org Roadmap",
    description: "Q1 planning",
    visibility: "organization",
    nonce: "c-shared-1",
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.legacy, false);
  assert.equal(created.body.visibility, "organization");
  assert.equal(created.body.page_count, 0);
  assert.equal(created.body.role, "owner");
  assert.equal(created.body.revision, 0);
  assert.equal(h.counters.catalogs, 0, "create_project must not touch legacy CATALOGS");
  assert.equal(h.counters.spaces, 0, "create_project must not touch legacy PROJECTS");

  const projectId = created.body.project_id;
  const documentId = created.body.document_id;
  const route = await lookupOrgProjectRoute(h.db, projectId);
  assert.ok(route);
  assert.equal(route.org_id, ORG_ID);
  assert.equal(route.deleted_at, null);

  // D1 org quota synced under org:<orgId>
  const usage1 = await readOrgQuotaUsage(h.env, ORG_ID);
  assert.deepEqual(usage1, { ok: true, activeCount: 1, trashCount: 0 });
  assert.equal(
    h.db.rows("SELECT principal FROM org_quota_accounts")[0].principal,
    orgQuotaAccountKey(ORG_ID),
  );

  // Exact nonce replay returns the same receipt without creating a duplicate or double-counting quota
  const replay = await h.callTool(alice, "create_project", {
    title: "Org Roadmap",
    description: "Q1 planning",
    visibility: "organization",
    nonce: "c-shared-1",
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.project_id, projectId);
  assert.deepEqual(await readOrgQuotaUsage(h.env, ORG_ID), {
    ok: true,
    activeCount: 1,
    trashCount: 0,
  });

  // Same nonce with different payload fails with 409 nonce_conflict
  const conflict = await h.callTool(alice, "create_project", {
    title: "Different Title",
    visibility: "organization",
    nonce: "c-shared-1",
  });
  assert.equal(conflict.status, 409);

  // 2. Non-admin member Bob can read the shared Project and its content, NOT update/manage/delete
  const bobGet = await h.callTool(bob, "get_project", { project_id: projectId });
  assert.equal(bobGet.status, 200);
  assert.equal(bobGet.body.legacy, false);
  assert.equal(bobGet.body.page_count, 0);
  assert.equal(bobGet.body.can_manage_access, false);
  assert.equal(bobGet.body.can_delete, false);

  const bobUpdate = await h.callTool(bob, "update_project", {
    project_id: projectId,
    title: "Hijack",
    expected_revision: 0,
    nonce: "bob-upd-1",
  });
  assert.equal(bobUpdate.status, 403);

  // 3. Creator Alice keeps Project-level edit/share/trash on shared org Project (Q2 Option B)
  //    AND metadata revision is independent from ACL revision!
  const access0 = await h.callTool(alice, "get_project_access", { project_id: projectId });
  assert.equal(access0.status, 200);
  assert.equal(access0.body.revision, 0);
  assert.equal(access0.body.organizationAccess.id, ORG_ID);

  // Lower org share to commenter (bumping acl_json.revision -> 1, NOT projects.revision)
  const shareRes = await h.callTool(alice, "manage_project_access", {
    project_id: projectId,
    action: "set_organization_access",
    organization_id: ORG_ID,
    role: "commenter",
    expected_revision: 0,
    nonce: "acl-commenter-1",
  });
  assert.equal(shareRes.status, 200, JSON.stringify(shareRes.body));
  assert.equal(shareRes.body.revision, 1);

  // Sharing with a different org is refused
  const wrongOrg = await h.callTool(alice, "manage_project_access", {
    project_id: projectId,
    action: "set_organization_access",
    organization_id: OTHER_ORG_ID,
    role: "editor",
    expected_revision: 1,
    nonce: "acl-wrong-org",
  });
  assert.equal(wrongOrg.status, 403);

  // Metadata revision is STILL 0 after ACL update!
  const updRes = await h.callTool(alice, "update_project", {
    project_id: projectId,
    title: "Org Roadmap v2",
    expected_revision: 0,
    nonce: "upd-1",
  });
  assert.equal(updRes.status, 200, JSON.stringify(updRes.body));
  assert.equal(updRes.body.revision, 1);
  assert.equal(updRes.body.title, "Org Roadmap v2");

  // Content doc was retitled too (even though org role is commenter, creator owns project_content)
  assert.equal(
    h.counters.catalogs,
    0,
    "Project ops before read_page must never touch legacy Catalog",
  );
  const orgPathsBeforeRead = h.orgCatalogPaths.length;
  const readContent = await h.callTool(alice, "read_page", { project_id: projectId });
  assert.equal(readContent.status, 200, JSON.stringify(readContent.body));
  assert.equal(readContent.body.title, "Org Roadmap v2");
  // Fix #9: requireProjectReader resolves `{ orgId, documentId, owner }`, so
  // resolveProjectContent skips `/internal/project-content` completely.
  const readOrgPaths = h.orgCatalogPaths.slice(orgPathsBeforeRead);
  assert.equal(
    readOrgPaths.includes("/internal/project-content"),
    false,
    `read_page(project_id) must skip redundant /internal/project-content (saw ${readOrgPaths.join(", ")})`,
  );
  // `decorateRead` breadcrumb lookup on `read_page` is PR 3 scope; track baseline so
  // all remaining PR 2 Project lifecycle ops below are verified to make zero legacy calls.
  const catalogsAfterRead = h.counters.catalogs;

  // ACL revision is STILL 1 after metadata update!
  const access1 = await h.callTool(alice, "get_project_access", { project_id: projectId });
  assert.equal(access1.status, 200);
  assert.equal(access1.body.revision, 1);
  assert.equal(access1.body.can_make_private, false);

  // 4. One-way visibility: once org-shared, cannot be made private.
  const toPrivate = await h.callTool(alice, "manage_project_access", {
    project_id: projectId,
    action: "set_organization_access",
    organization_id: null,
    expected_revision: 1,
    nonce: "toggle-private-1",
  });
  assert.equal(toPrivate.status, 409, JSON.stringify(toPrivate.body));
  assert.equal(toPrivate.body.code, "project_visibility_irreversible");

  // Private OrgProject starts private (Bob gets 404, org_admin sees it, admin agent gets 404),
  // can promote private -> org-shared, and cannot be made private again.
  const privCreated = await h.callTool(alice, "create_project", {
    title: "Private Scratch",
    visibility: "private",
    nonce: "create-priv-org-1",
  });
  assert.equal(privCreated.status, 200, JSON.stringify(privCreated.body));
  const privProjectId = privCreated.body.project_id;
  assert.equal(privCreated.body.visibility, "private");
  const privAccess0 = await h.callTool(alice, "get_project_access", { project_id: privProjectId });
  assert.equal(privAccess0.status, 200);
  assert.equal(privAccess0.body.can_make_private, true);

  // Regular member Bob gets 404 (and x-pages-project-home: hit prevents legacy fallback)
  const bobDenied = await h.callTool(bob, "get_project", { project_id: privProjectId });
  assert.equal(bobDenied.status, 404);
  const directCheck = await h.env.ORG_CATALOGS.getByName(ORG_ID).fetch(
    new Request("https://pages.test/internal/catalog", {
      method: "POST",
      headers: { ...bob, "content-type": "application/json" },
      body: JSON.stringify({
        org_id: ORG_ID,
        operation: "get_space",
        arguments: { space_id: privProjectId },
      }),
    }),
  );
  assert.equal(directCheck.status, 404);
  assert.equal(directCheck.headers.get(PROJECT_HOME_HEADER), "hit");

  // Human org_admin STILL sees & manages private org Project (Q1 Option A)
  const adminPriv = await h.callTool(admin, "get_project", { project_id: privProjectId });
  assert.equal(adminPriv.status, 200);
  assert.equal(adminPriv.body.visibility, "private");
  assert.equal(adminPriv.body.role, "org_admin");
  assert.equal(adminPriv.body.can_delete, true);

  // Agent acting for org_admin does NOT receive org_admin override on private org Project
  const adminAgent = await h.token({
    subject: ADMIN_SUB,
    orgId: ORG_ID,
    orgRole: "admin",
    agentId: "019c0000-0000-7000-8000-00000000e099",
  });
  const adminAgentPriv = await h.callTool(adminAgent, "get_project", { project_id: privProjectId });
  assert.equal(adminAgentPriv.status, 404);

  // Promote private -> org-shared succeeds, then reverting to private is refused.
  const promoteShared = await h.callTool(alice, "manage_project_access", {
    project_id: privProjectId,
    action: "set_organization_access",
    organization_id: ORG_ID,
    role: "editor",
    expected_revision: 0,
    nonce: "promote-shared-1",
  });
  assert.equal(promoteShared.status, 200, JSON.stringify(promoteShared.body));
  assert.equal(promoteShared.body.revision, 1);
  const bobNowSees = await h.callTool(bob, "get_project", { project_id: privProjectId });
  assert.equal(bobNowSees.status, 200);
  assert.equal(bobNowSees.body.visibility, "organization");
  const privAccess1 = await h.callTool(alice, "get_project_access", { project_id: privProjectId });
  assert.equal(privAccess1.status, 200);
  assert.equal(privAccess1.body.can_make_private, false);
  const revertDenied = await h.callTool(alice, "manage_project_access", {
    project_id: privProjectId,
    action: "set_organization_access",
    organization_id: null,
    expected_revision: 1,
    nonce: "revert-private-denied-1",
  });
  assert.equal(revertDenied.status, 409, JSON.stringify(revertDenied.body));
  assert.equal(revertDenied.body.code, "project_visibility_irreversible");

  // Clean up extra Project so downstream quota count assertions remain at 1 active Project
  const privDelPreview = await h.callTool(alice, "delete_project", {
    project_id: privProjectId,
    action: "preview",
  });
  assert.equal(privDelPreview.status, 200);
  const privDelConfirm = await h.callTool(alice, "delete_project", {
    project_id: privProjectId,
    action: "confirm",
    preview_token: privDelPreview.body.preview_token,
    nonce: "del-priv-cleanup-1",
  });
  assert.equal(privDelConfirm.status, 200);

  // 5. Empty-first delete refusal when any row exists in `pages` (active, trashed, or pending)
  const orgSql = h.orgStorages.get(ORG_ID);
  const childPageId = crypto.randomUUID();
  const nowIso = new Date(clock).toISOString();
  orgSql.sql.exec(
    `INSERT INTO pages
       (page_id, project_id, parent_id, position, title, owner, agent_id, state, created_at, updated_at)
     VALUES (?, ?, NULL, 'a0', 'Child', ?, NULL, 'active', ?, ?)`,
    childPageId,
    projectId,
    ALICE,
    nowIso,
    nowIso,
  );
  // Exact page_count shows 1 for BOTH owner and org_admin
  const adminCounted = await h.callTool(admin, "get_project", { project_id: projectId });
  assert.equal(adminCounted.body.page_count, 1);

  const refusedDelete = await h.callTool(alice, "delete_project", {
    project_id: projectId,
    action: "preview",
  });
  assert.equal(refusedDelete.status, 409);
  assert.equal(refusedDelete.body.code, "project_not_empty");

  // Remove child row so Project is empty again
  orgSql.sql.exec("DELETE FROM pages WHERE page_id = ?", childPageId);

  // 6. Preview (secret stored in SQLite org_catalog_secrets, zero KV) & Confirm 2-DO delete by human org_admin (revoked creator resilience)
  const preview = await h.callTool(admin, "delete_project", {
    project_id: projectId,
    action: "preview",
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.document_id, documentId);
  assert.ok(typeof preview.body.preview_token === "string");
  assert.equal(
    orgSql.rows("SELECT name FROM org_catalog_secrets").length,
    1,
    "preview HMAC secret must live in SQLite",
  );

  // Crash recovery: fail the first /internal/trash call once, then retry with the same nonce
  const realPage = h.pages.get(documentId);
  let failTrashOnce = true;
  const origFetch = realPage.fetch.bind(realPage);
  realPage.fetch = async (req) => {
    if (failTrashOnce && new URL(req.url).pathname === "/internal/trash") {
      failTrashOnce = false;
      return new Response(JSON.stringify({ error: "injected outage" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }
    return origFetch(req);
  };

  const firstAttempt = await h.callTool(admin, "delete_project", {
    project_id: projectId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "del-confirm-1",
  });
  assert.equal(firstAttempt.status, 503);
  const midRow = orgSql.rows(
    "SELECT state, deletion_id FROM projects WHERE project_id = ?",
    projectId,
  )[0];
  assert.equal(midRow.state, "deleting");
  assert.ok(midRow.deletion_id);

  // The Project remains recoverable if tombstoning the route fails.
  const originalPrepare = h.db.prepare.bind(h.db);
  h.db.prepare = (sql) => {
    if (sql.includes("org_project_routes")) throw new Error("routing database unavailable");
    return originalPrepare(sql);
  };
  const routeUnavailable = await h.callTool(admin, "delete_project", {
    project_id: projectId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "del-confirm-1",
  });
  h.db.prepare = originalPrepare;
  assert.ok(routeUnavailable.status >= 500, JSON.stringify(routeUnavailable.body));
  assert.equal(
    orgSql.rows("SELECT state FROM projects WHERE project_id = ?", projectId)[0].state,
    "deleting",
  );

  const retried = await h.callTool(admin, "delete_project", {
    project_id: projectId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "del-confirm-1",
  });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.deleted, true);

  // Exact replay after deletion returns completed receipt
  const postReplay = await h.callTool(admin, "delete_project", {
    project_id: projectId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "del-confirm-1",
  });
  assert.equal(postReplay.status, 200);
  assert.equal(postReplay.body.deleted, true);

  // D1 records a tombstone; OrgCatalog owns deletion state.
  assert.ok((await lookupOrgProjectRoute(h.db, projectId))?.deleted_at);
  assert.deepEqual(await readOrgQuotaUsage(h.env, ORG_ID), {
    ok: true,
    activeCount: 0,
    trashCount: 0,
  });
  assert.equal(h.counters.spaces, 0, "org-hosted Project lifecycle must never touch legacy Space");
  assert.equal(
    h.counters.catalogs,
    catalogsAfterRead,
    "org-hosted Project lifecycle ops must never touch legacy Catalog",
  );

  // OrgCatalog refuses the deleted Project despite its retained route.
  await assert.rejects(
    () =>
      resolveProjectContent(h.env, { project_id: projectId }, AbortSignal.timeout(5_000), {
        orgId: ORG_ID,
      }),
    (err) => err?.status === 404,
  );
  assert.equal(
    await checkProjectPreview(
      new Request(`https://pages.test/project/${projectId}/meta.json`, {
        headers: { ...admin },
      }),
      h.env,
      projectId,
      { orgId: ORG_ID },
    ),
    null,
  );
});

test("Coexistence: flag off creates legacy Projects and skips OrgCatalog, flag on routes list_projects cleanly by legacy flag with native cursors, routing/previews work for both, and quota sums coexist", async (t) => {
  const h = await createHarness(t, { flag: "false", quotaLimit: 10 });
  const alice = await h.token({ subject: ALICE_SUB, orgId: ORG_ID, orgRole: "member" });
  const bob = await h.token({ subject: BOB_SUB, orgId: ORG_ID, orgRole: "member" });
  const admin = await h.token({ subject: ADMIN_SUB, orgId: ORG_ID, orgRole: "admin" });

  // 1. Flag OFF -> creates legacy Project in CATALOGS + PROJECTS (zero org routes, zero OrgCatalog calls)
  const legacyCreated = await h.callTool(alice, "create_project", {
    title: "Legacy Space Project",
    visibility: "organization",
    nonce: "legacy-1",
  });
  assert.equal(legacyCreated.status, 200, JSON.stringify(legacyCreated.body));
  const legacyId = legacyCreated.body.project_id;
  assert.equal(await lookupOrgProjectRoute(h.db, legacyId), null);
  assert.ok(h.counters.catalogs > 0);
  assert.ok(h.counters.spaces > 0);
  assert.equal(h.counters.orgCatalogs, 0);

  // Flag OFF: default list_projects({}) and legacy: false NEVER call ORG_CATALOGS (even if it throws 500).
  const realOrgCatalogs = h.env.ORG_CATALOGS;
  h.env.ORG_CATALOGS = {
    getByName() {
      return {
        fetch: async () => new Response("boom", { status: 500 }),
      };
    },
  };
  const flagOffList = await h.callTool(alice, "list_projects", {});
  assert.equal(flagOffList.status, 200);
  assert.equal(
    flagOffList.body.projects.some((p) => p.project_id === legacyId),
    true,
  );
  const flagOffOrgEmpty = await h.callTool(alice, "list_projects", { legacy: false, limit: 10 });
  assert.equal(flagOffOrgEmpty.status, 200);
  assert.deepEqual(flagOffOrgEmpty.body.projects, []);
  assert.equal(flagOffOrgEmpty.body.limit, 10);
  assert.equal(flagOffOrgEmpty.body.next_cursor, null);
  assert.equal(
    (await h.callTool(alice, "list_projects", { legacy: false, cursor: "bad" })).status,
    400,
  );
  assert.equal((await h.callTool(alice, "list_projects", { legacy: "nope" })).status, 400);
  h.env.ORG_CATALOGS = realOrgCatalogs;

  // Add a second legacy Project to verify legacy: true cursor pagination
  const legacyCreated2 = await h.callTool(alice, "create_project", {
    title: "Legacy Space Project 2",
    visibility: "organization",
    nonce: "legacy-2",
  });
  assert.equal(legacyCreated2.status, 200);
  const legacyId2 = legacyCreated2.body.project_id;

  // 2. Flip flag ON via allowlist targeting ORG_ID only
  h.env.PAGES_ORG_PROJECTS = ORG_ID;
  const orgCreated = await h.callTool(alice, "create_project", {
    title: "OrgCatalog Shared Project",
    visibility: "organization",
    nonce: "org-1",
  });
  assert.equal(orgCreated.status, 200, JSON.stringify(orgCreated.body));
  const orgId = orgCreated.body.project_id;
  assert.equal(orgCreated.body.legacy, false);

  const privCreated = await h.callTool(alice, "create_project", {
    title: "Alice Private Org Project",
    visibility: "private",
    nonce: "org-priv-1",
  });
  assert.equal(privCreated.status, 200);
  const privId = privCreated.body.project_id;

  // 3. list_projects single-source routing (NO merge!)
  // Default (flag ON) -> OrgCatalog only
  const catalogsBeforeDefault = h.counters.catalogs;
  const aliceOrgDefault = await h.callTool(alice, "list_projects", {});
  assert.equal(aliceOrgDefault.status, 200);
  assert.equal(
    h.counters.catalogs,
    catalogsBeforeDefault,
    "default list_projects with flag ON skips legacy Catalog",
  );
  const orgIds = new Set(aliceOrgDefault.body.projects.map((p) => p.project_id));
  assert.equal(orgIds.has(orgId), true);
  assert.equal(orgIds.has(privId), true);
  assert.equal(orgIds.has(legacyId), false);
  for (const p of aliceOrgDefault.body.projects) assert.equal(p.legacy, false);

  // Explicit legacy: true -> legacy Catalog only, tagged legacy: true
  const orgBeforeLegacy = h.counters.orgCatalogs;
  const legacyPage1 = await h.callTool(alice, "list_projects", { legacy: true, limit: 1 });
  assert.equal(legacyPage1.status, 200);
  assert.equal(h.counters.orgCatalogs, orgBeforeLegacy, "legacy: true skips OrgCatalog");
  assert.equal(legacyPage1.body.projects.length, 1);
  assert.equal(legacyPage1.body.projects[0].legacy, true);
  assert.ok(legacyPage1.body.next_cursor);
  const legacyPage2 = await h.callTool(alice, "list_projects", {
    legacy: true,
    limit: 1,
    cursor: legacyPage1.body.next_cursor,
  });
  assert.equal(legacyPage2.status, 200);
  assert.equal(legacyPage2.body.projects.length, 1);
  assert.deepEqual(
    new Set([legacyPage1.body.projects[0].project_id, legacyPage2.body.projects[0].project_id]),
    new Set([legacyId, legacyId2]),
  );

  // Explicit legacy: false -> OrgCatalog only with native org-spaces cursor pagination
  const orgPage1 = await h.callTool(alice, "list_projects", { legacy: false, limit: 1 });
  assert.equal(orgPage1.status, 200);
  assert.equal(orgPage1.body.projects.length, 1);
  assert.equal(orgPage1.body.projects[0].legacy, false);
  assert.ok(orgPage1.body.next_cursor);
  const orgPage2 = await h.callTool(alice, "list_projects", {
    legacy: false,
    limit: 1,
    cursor: orgPage1.body.next_cursor,
  });
  assert.equal(orgPage2.status, 200);
  assert.equal(orgPage2.body.projects.length, 1);
  assert.deepEqual(
    new Set([orgPage1.body.projects[0].project_id, orgPage2.body.projects[0].project_id]),
    new Set([orgId, privId]),
  );

  // Cross-source cursors are rejected with 400 invalid_cursor
  assert.equal(
    (
      await h.callTool(alice, "list_projects", {
        legacy: false,
        cursor: legacyPage1.body.next_cursor,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await h.callTool(alice, "list_projects", {
        legacy: true,
        cursor: orgPage1.body.next_cursor,
      })
    ).status,
    400,
  );

  // Bob sees org shared (never Alice's private org Project) on default/legacy:false and legacy shared on legacy:true
  const bobList = await h.callTool(bob, "list_projects", {});
  assert.equal(bobList.status, 200);
  const bobIds = new Set(bobList.body.projects.map((p) => p.project_id));
  assert.equal(bobIds.has(orgId), true);
  assert.equal(bobIds.has(privId), false);
  assert.equal(bobIds.has(legacyId), false);

  const bobLegacy = await h.callTool(bob, "list_projects", { legacy: true });
  assert.equal(bobLegacy.status, 200);
  assert.equal(
    bobLegacy.body.projects.some((p) => p.project_id === legacyId),
    true,
  );

  // Human org_admin sees Alice's private org Project (Q1 Option A)
  const adminList = await h.callTool(admin, "list_projects", {});
  const adminIds = new Set(adminList.body.projects.map((p) => p.project_id));
  assert.equal(adminIds.has(orgId), true);
  assert.equal(adminIds.has(privId), true);

  // 4. Direct routing helpers work for both OrgCatalog and legacy Projects
  const authReq = (headers, path = "/api/tools") =>
    new Request(`https://pages.test${path}`, { headers });
  await requireProjectReader(authReq(bob), h.env, orgId, { orgId: ORG_ID });
  await requireProjectReader(authReq(bob), h.env, legacyId, { orgId: ORG_ID });
  await assert.rejects(
    () => requireProjectReader(authReq(bob), h.env, privId, { orgId: ORG_ID }),
    (err) => err?.status === 404,
  );

  // checkProjectPreview works for org-hosted and legacy, denies private to Bob
  const orgPreview = await checkProjectPreview(
    authReq(bob, `/project/${orgId}/meta.json`),
    h.env,
    orgId,
    { orgId: ORG_ID },
  );
  assert.equal(orgPreview?.space_id, orgId);
  assert.equal(orgPreview?.title, "OrgCatalog Shared Project");
  assert.equal(
    await checkProjectPreview(authReq(bob, `/project/${privId}/meta.json`), h.env, privId, {
      orgId: ORG_ID,
    }),
    null,
  );
  const legacyPreview = await checkProjectPreview(
    authReq(bob, `/project/${legacyId}/meta.json`),
    h.env,
    legacyId,
    { orgId: ORG_ID },
  );
  assert.equal(legacyPreview?.space_id, legacyId);

  // resolveProjectContent resolves org-hosted project_id using the authenticated org.
  const spacesBefore = h.counters.spaces;
  const catalogsBefore = h.counters.catalogs;
  const resolved = await resolveProjectContent(
    h.env,
    { project_id: orgId },
    AbortSignal.timeout(5_000),
    { orgId: ORG_ID },
  );
  assert.equal(resolved.page_id, orgCreated.body.document_id);
  assert.equal(h.counters.spaces, spacesBefore, "resolveProjectContent must skip legacy Space");
  assert.equal(
    h.counters.catalogs,
    catalogsBefore,
    "resolveProjectContent must skip legacy Catalog",
  );

  // Authenticated Project content operations use the verified organization.
  const bobRead = await h.callTool(bob, "read_page", { project_id: orgId });
  assert.equal(bobRead.status, 200);
  const bobEdit = await h.callTool(bob, "edit_page", {
    project_id: orgId,
    revision: bobRead.body.revision,
    nonce: "bob-edit-content-1",
    operations: [{ op: "insert_markdown", markdown: "Team note" }],
  });
  assert.equal(bobEdit.status, 200, JSON.stringify(bobEdit.body));

  // D1 org quota sums personal legacy count + OrgCatalog count together
  await upsertOrgQuotaAccount(h.db, {
    orgId: ORG_ID,
    principal: ALICE,
    activeCount: 4,
    trashCount: 1,
    countSeq: 100,
    updatedAt: Date.now(),
  });
  const combined = await readOrgQuotaUsage(h.env, ORG_ID);
  assert.deepEqual(combined, { ok: true, activeCount: 6, trashCount: 1 });
});

test("Fix #1, #3, #4, #6, #10 regressions: create_project crash recovery & post-activation revocation, before-intent leaves zero D1 routes, missing DB fails closed, update_space resume re-checks authz, normalized organization_id, and ACL SQL fence", async (t) => {
  const h = await createHarness(t, { flag: "v1", quotaLimit: 10 });
  const alice = await h.token({ subject: ALICE_SUB, orgId: ORG_ID, orgRole: "member" });
  const bob = await h.token({ subject: BOB_SUB, orgId: ORG_ID, orgRole: "member" });

  // Fix #3a: before-intent rejection from Page /internal/create leaves zero D1 route rows and cleans up OrgCatalog.
  const realPages = h.env.PAGES;
  let rejectBeforeIntent = true;
  h.env.PAGES = {
    getByName(name) {
      const stub = realPages.getByName(name);
      return {
        fetch: async (req, init) => {
          const request = req instanceof Request ? req : new Request(String(req), init);
          if (rejectBeforeIntent && new URL(request.url).pathname === "/internal/create") {
            rejectBeforeIntent = false;
            return new Response(JSON.stringify({ error: "bad input" }), {
              status: 400,
              headers: {
                "content-type": "application/json",
                "x-pages-create-rejected": "before-intent",
              },
            });
          }
          return stub.fetch(request);
        },
      };
    },
  };
  const rejected = await h.callTool(alice, "create_project", {
    title: "Rejected Project",
    visibility: "organization",
    nonce: "before-intent-1",
  });
  assert.equal(rejected.status, 400);
  const orgSql = h.orgStorages.get(ORG_ID);
  assert.equal(orgSql.rows("SELECT project_id FROM projects").length, 0);
  assert.equal(orgSql.rows("SELECT op_key FROM operations").length, 0);
  assert.equal(h.db.rows("SELECT project_id FROM pages_catalog_org_project_routes").length, 0);

  // Fix #3b: missing DB fails closed (503) without inserting a pending project row.
  // Use a stateless OAuth bearer token so authenticate() succeeds without D1 sessions.
  const aliceBearer = await h.token({
    subject: ALICE_SUB,
    orgId: ORG_ID,
    orgRole: "member",
    agentId: "019c0000-0000-7000-8000-00000000e011",
  });
  const realDb = h.env.DB;
  h.env.DB = undefined;
  const noDbRes = await h.env.ORG_CATALOGS.getByName(ORG_ID).fetch(
    new Request("https://pages.test/internal/catalog", {
      method: "POST",
      headers: { ...aliceBearer, "content-type": "application/json" },
      body: JSON.stringify({
        org_id: ORG_ID,
        operation: "create_space",
        arguments: { title: "No DB", visibility: "organization", nonce: "no-db-1" },
        org_quota: { limit: 10, active_count: 0, trash_count: 0 },
      }),
    }),
  );
  assert.equal(noDbRes.status, 503);
  assert.equal(orgSql.rows("SELECT project_id FROM projects").length, 0);
  h.env.DB = realDb;

  // Fix #1: simulate crash right after Page /internal/create commits (so host/creation is cleared
  // on the Page DO while OrgCatalog's projects row is still 'pending'). Retrying create_project
  // with the same nonce must recover cleanly via pending creation-check without duplicating quota.
  let dropCreateReplyOnce = true;
  h.env.PAGES = {
    getByName(name) {
      const stub = realPages.getByName(name);
      return {
        fetch: async (req, init) => {
          const request = req instanceof Request ? req : new Request(String(req), init);
          if (dropCreateReplyOnce && new URL(request.url).pathname === "/internal/create") {
            dropCreateReplyOnce = false;
            const res = await stub.fetch(request);
            if (!res.ok) {
              throw new Error(`inner /internal/create failed: ${res.status} ${await res.text()}`);
            }
            return new Response(JSON.stringify({ error: "lost reply" }), {
              status: 503,
              headers: { "content-type": "application/json" },
            });
          }
          return stub.fetch(request);
        },
      };
    },
  };
  const firstTry = await h.callTool(alice, "create_project", {
    title: "Crash Recovery Project",
    visibility: "organization",
    nonce: "crash-create-1",
  });
  assert.equal(firstTry.status, 503);
  const pendingProj = orgSql.rows("SELECT project_id, document_id, state FROM projects")[0];
  assert.equal(pendingProj.state, "pending");
  // Verify Page DO finished creation (host/creation cleared)
  const docStorage = h.pages.get(pendingProj.document_id).ctx.storage;
  assert.equal(await docStorage.get("host/creation"), undefined);

  // Retry succeeds and activates cleanly (Fix #1!).
  const recovered = await h.callTool(alice, "create_project", {
    title: "Crash Recovery Project",
    visibility: "organization",
    nonce: "crash-create-1",
  });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  assert.equal(recovered.body.project_id, pendingProj.project_id);
  assert.deepEqual(await readOrgQuotaUsage(h.env, ORG_ID), {
    ok: true,
    activeCount: 1,
    trashCount: 0,
  });

  // After activation, a removed org member replaying /internal/create on the Page DO still gets 403.
  await recordOrganizationMemberships(h.env, `user:authsu:${ALICE_SUB}`, [], Date.now());
  const exAlice = await h.token({ subject: ALICE_SUB, orgId: null });
  const exReplay = await realPages.getByName(pendingProj.document_id).fetch(
    new Request("https://pages.test/internal/create", {
      method: "POST",
      headers: { ...exAlice, "content-type": "application/json" },
      body: JSON.stringify({
        page_id: pendingProj.document_id,
        org_id: ORG_ID,
        title: "Crash Recovery Project",
        markdown: "",
      }),
    }),
  );
  assert.equal(exReplay.status, 403);
  // Restore Alice's org membership for remaining assertions.
  const aliceBack = await h.token({ subject: ALICE_SUB, orgId: ORG_ID, orgRole: "member" });

  // Fix #6: manage_project_access normalizes organization_id (e.g. trims? verifies exact match)
  // and enforces SQL ACL revision fence.
  const aclOk = await h.callTool(aliceBack, "manage_project_access", {
    project_id: recovered.body.project_id,
    action: "set_organization_access",
    organization_id: ORG_ID,
    role: "commenter",
    expected_revision: 0,
    nonce: "acl-norm-1",
  });
  assert.equal(aclOk.status, 200, JSON.stringify(aclOk.body));
  assert.equal(aclOk.body.revision, 1);

  const staleAcl = await h.callTool(aliceBack, "manage_project_access", {
    project_id: recovered.body.project_id,
    action: "set_organization_access",
    organization_id: ORG_ID,
    role: "viewer",
    expected_revision: 0,
    nonce: "acl-stale-1",
  });
  assert.equal(staleAcl.status, 409);

  // Fix #4 & #10: update_space leaves operation in `forwarded` on 503 retitle failure,
  // preserves original `created_at` on completion, and re-checks authz on resume.
  let failRetitleOnce = true;
  h.env.PAGES = {
    getByName(name) {
      const stub = realPages.getByName(name);
      return {
        fetch: async (req, init) => {
          const request = req instanceof Request ? req : new Request(String(req), init);
          if (failRetitleOnce && new URL(request.url).pathname === "/internal/tool") {
            const parsed = await request.clone().json();
            if (parsed.operation === "read_page") {
              failRetitleOnce = false;
              return new Response(JSON.stringify({ error: "retitle outage" }), {
                status: 503,
                headers: { "content-type": "application/json" },
              });
            }
          }
          return stub.fetch(request);
        },
      };
    },
  };
  const updFail = await h.callTool(aliceBack, "update_project", {
    project_id: recovered.body.project_id,
    title: "Renamed During Outage",
    expected_revision: 0,
    nonce: "upd-resume-1",
  });
  assert.equal(updFail.status, 503);
  const fwdOp = orgSql.rows(
    "SELECT op_key, state, created_at FROM operations WHERE op_type = 'update_space'",
  )[0];
  assert.equal(fwdOp.state, "forwarded");

  // Bob (not editor/owner) cannot resume Alice's forwarded op; Alice leaves org and gets 404.
  const bobResume = await h.callTool(bob, "update_project", {
    project_id: recovered.body.project_id,
    title: "Renamed During Outage",
    expected_revision: 0,
    nonce: "upd-resume-1",
  });
  assert.equal(bobResume.status, 403);
  await recordOrganizationMemberships(h.env, `user:authsu:${ALICE_SUB}`, [], Date.now());
  const aliceNoOrg = await h.token({ subject: ALICE_SUB, orgId: null });
  const exResume = await h.callTool(aliceNoOrg, "update_project", {
    project_id: recovered.body.project_id,
    title: "Renamed During Outage",
    expected_revision: 0,
    nonce: "upd-resume-1",
  });
  assert.equal(exResume.status, 404);
  assert.equal(
    orgSql.rows("SELECT state FROM operations WHERE op_key = ?", fwdOp.op_key)[0].state,
    "forwarded",
  );

  // Restoring Alice's membership lets her resume and complete, preserving original created_at.
  const aliceRestored = await h.token({ subject: ALICE_SUB, orgId: ORG_ID, orgRole: "member" });
  const updDone = await h.callTool(aliceRestored, "update_project", {
    project_id: recovered.body.project_id,
    title: "Renamed During Outage",
    expected_revision: 0,
    nonce: "upd-resume-1",
  });
  assert.equal(updDone.status, 200, JSON.stringify(updDone.body));
  const doneOp = orgSql.rows(
    "SELECT state, created_at FROM operations WHERE op_key = ?",
    fwdOp.op_key,
  )[0];
  assert.equal(doneOp.state, "completed");
  assert.equal(doneOp.created_at, fwdOp.created_at);
});

test("OrgCatalog create_project enforces D1 quota admission fail-closed (503 unavailable, 409 at limit)", async (t) => {
  const h = await createHarness(t, { flag: "true", quotaLimit: 1 });
  const alice = await h.token({ subject: ALICE_SUB, orgId: ORG_ID, orgRole: "member" });

  // Fill limit (1)
  const first = await h.callTool(alice, "create_project", {
    title: "First",
    visibility: "organization",
    nonce: "q-1",
  });
  assert.equal(first.status, 200);

  // Second rejected at limit (409)
  const second = await h.callTool(alice, "create_project", {
    title: "Second",
    visibility: "organization",
    nonce: "q-2",
  });
  assert.equal(second.status, 409);

  // Direct OrgCatalog call without quota snapshot fails closed (503 quota_unavailable)
  const missingQuota = await h.env.ORG_CATALOGS.getByName(ORG_ID).fetch(
    new Request("https://pages.test/internal/catalog", {
      method: "POST",
      headers: { ...alice, "content-type": "application/json" },
      body: JSON.stringify({
        org_id: ORG_ID,
        operation: "create_space",
        arguments: { title: "No Quota", visibility: "organization", nonce: "q-3" },
      }),
    }),
  );
  assert.equal(missingQuota.status, 503);
  const missingBody = await missingQuota.json();
  assert.equal(missingBody.code, "quota_unavailable");
});

test("Fix #1 end-to-end: former org member loses direct Page DO access on private OrgCatalog Project", async (t) => {
  const h = await createHarness(t, { flag: "v1", quotaLimit: 5 });
  const alice = await h.token({ subject: ALICE_SUB, orgId: ORG_ID, orgRole: "member" });

  const created = await h.callTool(alice, "create_project", {
    title: "Alice Private Doc",
    visibility: "private",
    nonce: "priv-ex-org-1",
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const documentId = created.body.document_id;

  // Live org member keeps full access to content document_id directly.
  const liveRead = await h.callTool(alice, "read_page", { page_id: documentId });
  assert.equal(liveRead.status, 200, JSON.stringify(liveRead.body));
  const liveEdit = await h.callTool(alice, "edit_page", {
    page_id: documentId,
    revision: liveRead.body.revision,
    nonce: "priv-live-edit-1",
    operations: [{ op: "insert_markdown", markdown: "Private note" }],
  });
  assert.equal(liveEdit.status, 200, JSON.stringify(liveEdit.body));

  // Alice leaves the organization -> direct Page DO read/edit MUST be denied!
  await recordOrganizationMemberships(h.env, `user:authsu:${ALICE_SUB}`, [], Date.now());
  const exAlice = await h.token({ subject: ALICE_SUB, orgId: null });
  const exRead = await h.callTool(exAlice, "read_page", { page_id: documentId });
  assert.equal(exRead.status === 403 || exRead.status === 404, true, JSON.stringify(exRead.body));
  const exEdit = await h.callTool(exAlice, "edit_page", {
    page_id: documentId,
    revision: liveRead.body.revision,
    nonce: "priv-ex-edit-1",
    operations: [{ op: "insert_markdown", markdown: "Should fail" }],
  });
  assert.equal(exEdit.status === 403 || exEdit.status === 404, true, JSON.stringify(exEdit.body));
});

test("Project deletion sweep waits for and tombstones the route", async (t) => {
  let clock = Date.now();
  const h = await createHarness(t, { now: () => clock });
  const alice = await h.token();
  const created = await h.callTool(alice, "create_project", {
    title: "Deletion sweep",
    nonce: "create-sweep",
  });
  assert.equal(created.status, 200);
  const projectId = created.body.project_id;
  const preview = await h.callTool(alice, "delete_project", {
    project_id: projectId,
    action: "preview",
  });
  assert.equal(preview.status, 200);
  const originalPrepare = h.db.prepare.bind(h.db);
  h.db.prepare = (sql) => {
    if (sql.includes("org_project_routes")) throw new Error("routing database unavailable");
    return originalPrepare(sql);
  };
  try {
    const result = await h.callTool(alice, "delete_project", {
      project_id: projectId,
      action: "confirm",
      preview_token: preview.body.preview_token,
      nonce: "delete-sweep",
    });
    assert.ok(result.status >= 500);
    clock += 10 * 60_000;
    await h.orgCatalogs.get(ORG_ID).alarm();
    assert.equal(
      h.orgStorages
        .get(ORG_ID)
        .rows("SELECT state FROM projects WHERE project_id = ?", projectId)[0].state,
      "deleting",
    );
  } finally {
    h.db.prepare = originalPrepare;
  }
  await h.orgCatalogs.get(ORG_ID).alarm();
  assert.equal(
    h.orgStorages.get(ORG_ID).rows("SELECT state FROM projects WHERE project_id = ?", projectId)[0]
      .state,
    "deleted",
  );
  assert.ok((await lookupOrgProjectRoute(h.db, projectId))?.deleted_at);
  const replay = await h.callTool(alice, "delete_project", {
    project_id: projectId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "delete-sweep",
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.deleted, true);
});

test("Project deletion sweep recovers the original receipt after Page purge commits", async (t) => {
  let clock = Date.now();
  const h = await createHarness(t, { now: () => clock });
  const alice = await h.token();
  const created = await h.callTool(alice, "create_project", {
    title: "Interrupted purge",
    nonce: "create-interrupted-purge",
  });
  assert.equal(created.status, 200);
  const projectId = created.body.project_id;
  const documentId = created.body.document_id;
  const preview = await h.callTool(alice, "delete_project", {
    project_id: projectId,
    action: "preview",
  });
  assert.equal(preview.status, 200);
  const args = {
    project_id: projectId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "delete-interrupted-purge",
  };
  const page = h.pages.get(documentId);
  const originalFetch = page.fetch.bind(page);
  let interrupted = false;
  page.fetch = async (request) => {
    const response = await originalFetch(request);
    if (
      new URL(request.url).pathname === "/internal/purge" &&
      response.ok &&
      (await response.clone().json()).current?.state === "deleted"
    ) {
      interrupted = true;
      throw new Error("interrupted after content purge committed");
    }
    return response;
  };
  try {
    const failed = await h.callTool(alice, "delete_project", args);
    assert.ok(failed.status >= 500);
  } finally {
    page.fetch = originalFetch;
  }
  assert.equal(interrupted, true);
  const storage = h.orgStorages.get(ORG_ID);
  const project = storage.rows("SELECT * FROM projects WHERE project_id = ?", projectId)[0];
  assert.equal(project.state, "deleting");
  const operation = storage.rows(
    "SELECT * FROM operations WHERE op_type = 'delete_project' AND state = 'forwarded'",
  )[0];
  assert.equal(JSON.parse(operation.result_json).phase, "content_trashed");
  const recordedTime = new Date(clock - 1_000).toISOString();
  const route = await tombstoneOrgProjectRoute(h.db, {
    projectId,
    orgId: ORG_ID,
    deletedAt: recordedTime,
  });
  assert.equal(route.row.deleted_at, recordedTime);
  const host = {
    storage,
    env: h.env,
    orgId: ORG_ID,
    now: () => clock,
    waitUntil() {},
    async scheduleSweep() {},
    scheduleQuotaSync() {},
  };
  const recovery = {
    projectId,
    documentId,
    deletionId: project.deletion_id,
    contentState: "deleted",
    deletedAt: recordedTime,
  };
  const state = () => ({
    project: storage.rows("SELECT * FROM projects WHERE project_id = ?", projectId)[0],
    operation: storage.rows("SELECT * FROM operations WHERE op_key = ?", operation.op_key)[0],
  });
  const initial = state();
  assert.equal(recoverOrgProjectDeletion(host, { ...recovery, contentState: "missing" }), "stale");
  assert.equal(recoverOrgProjectDeletion(host, { ...recovery, deletionId: "wrong" }), "stale");
  assert.equal(recoverOrgProjectDeletion(host, { ...recovery, documentId: "wrong" }), "stale");
  assert.deepEqual(state(), initial);

  const intent = JSON.parse(operation.result_json);
  for (const incomplete of [
    { ...intent, phase: "deleting" },
    { ...intent, phase: "content_trashed", purge: undefined },
  ]) {
    storage.sql.exec(
      "UPDATE operations SET result_json = ? WHERE op_key = ?",
      JSON.stringify(incomplete),
      operation.op_key,
    );
    assert.equal(recoverOrgProjectDeletion(host, recovery), "stale");
  }
  storage.sql.exec(
    "UPDATE operations SET result_json = ? WHERE op_key = ?",
    JSON.stringify({ ...intent, documentId: "wrong" }),
    operation.op_key,
  );
  assert.equal(recoverOrgProjectDeletion(host, recovery), "absent");
  storage.sql.exec(
    "UPDATE operations SET result_json = ? WHERE op_key = ?",
    operation.result_json,
    operation.op_key,
  );
  storage.sql.exec(
    `INSERT INTO operations (op_key, op_type, fingerprint, state, result_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    `${operation.op_key}-duplicate`,
    operation.op_type,
    operation.fingerprint,
    operation.state,
    operation.result_json,
    operation.created_at,
    operation.updated_at,
  );
  assert.equal(recoverOrgProjectDeletion(host, recovery), "ambiguous");
  assert.deepEqual(state(), initial);
  storage.sql.exec("DELETE FROM operations WHERE op_key = ?", `${operation.op_key}-duplicate`);

  const originalExec = storage.sql.exec;
  storage.sql.exec = (sql, ...bindings) => {
    if (sql.startsWith("UPDATE operations SET state = 'completed'")) {
      throw new Error("injected receipt write failure");
    }
    return originalExec(sql, ...bindings);
  };
  try {
    assert.throws(() => recoverOrgProjectDeletion(host, recovery), /receipt write failure/);
  } finally {
    storage.sql.exec = originalExec;
  }
  assert.deepEqual(state(), initial);

  clock += 10 * 60_000;
  await h.orgCatalogs.get(ORG_ID).alarm();
  const recovered = state();
  assert.equal(recovered.project.state, "deleted");
  assert.equal(recovered.project.deleted_at, recordedTime);
  assert.equal(recovered.operation.state, "completed");
  assert.equal(recovered.operation.fingerprint, operation.fingerprint);
  assert.equal(recovered.operation.created_at, operation.created_at);
  assert.deepEqual(JSON.parse(recovered.operation.result_json), {
    space_id: projectId,
    deleted: true,
  });
  const replay = await h.callTool(alice, "delete_project", args);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.project_id, projectId);
  assert.equal(replay.body.deleted, true);
});

test("Project deletion arms recovery before mutating the content Page", async (t) => {
  const h = await createHarness(t);
  const alice = await h.token();
  const created = await h.callTool(alice, "create_project", {
    title: "Alarm before purge",
    nonce: "create-alarm-before-purge",
  });
  const projectId = created.body.project_id;
  const preview = await h.callTool(alice, "delete_project", {
    project_id: projectId,
    action: "preview",
  });
  const args = {
    project_id: projectId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "delete-alarm-before-purge",
  };
  const page = h.pages.get(created.body.document_id);
  const originalFetch = page.fetch.bind(page);
  let mutations = 0;
  page.fetch = (request) => {
    if (["/internal/trash", "/internal/purge"].includes(new URL(request.url).pathname)) mutations++;
    return originalFetch(request);
  };
  const storage = h.orgStorages.get(ORG_ID);
  storage.getAlarm = async () => null;
  storage.setAlarm = async () => {
    throw new Error("injected alarm failure");
  };
  try {
    const failed = await h.callTool(alice, "delete_project", args).catch(() => null);
    assert.ok(failed === null || failed.status >= 500);
    assert.equal(mutations, 0);
    assert.equal(
      storage.rows("SELECT state FROM projects WHERE project_id = ?", projectId)[0].state,
      "active",
    );
  } finally {
    delete storage.getAlarm;
    delete storage.setAlarm;
    page.fetch = originalFetch;
  }
  const retried = await h.callTool(alice, "delete_project", args);
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal(retried.body.deleted, true);
});

test("Fix #2 end-to-end: delete_project resume re-checks authz and verifies 404 via /internal/lifecycle-state", async (t) => {
  const h = await createHarness(t, { flag: "v1", quotaLimit: 5 });
  const alice = await h.token({ subject: ALICE_SUB, orgId: ORG_ID, orgRole: "member" });
  const admin = await h.token({ subject: ADMIN_SUB, orgId: ORG_ID, orgRole: "admin" });

  const created = await h.callTool(alice, "create_project", {
    title: "Shared To Delete",
    visibility: "organization",
    nonce: "del-authz-1",
  });
  assert.equal(created.status, 200);
  const projectId = created.body.project_id;
  const documentId = created.body.document_id;
  const orgSql = h.orgStorages.get(ORG_ID);

  const preview = await h.callTool(admin, "delete_project", {
    project_id: projectId,
    action: "preview",
  });
  assert.equal(preview.status, 200);

  // Inject failure on first /internal/purge call so /internal/trash succeeds and leaves
  // Project `deleting` + content Page `trashed`.
  const realPage = h.pages.get(documentId);
  const origFetch = realPage.fetch.bind(realPage);
  let purgeMode = "fail503";
  realPage.fetch = async (req) => {
    const path = new URL(req.url).pathname;
    if (path === "/internal/purge") {
      if (purgeMode === "fail503") {
        purgeMode = "normal";
        return new Response(JSON.stringify({ error: "purge outage" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      if (purgeMode === "fake404") {
        return new Response(JSON.stringify({ error: "hidden" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
    }
    return origFetch(req);
  };

  const firstConfirm = await h.callTool(admin, "delete_project", {
    project_id: projectId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "del-authz-confirm-1",
  });
  assert.equal(firstConfirm.status, 503);
  assert.equal(
    orgSql.rows("SELECT state FROM projects WHERE project_id = ?", projectId)[0].state,
    "deleting",
  );
  assert.equal((await lookupOrgProjectRoute(h.db, projectId))?.deleted_at, null);

  // Demote admin to regular member -> retry MUST fail with 403 and not delete the Project.
  const demoted = await h.token({ subject: ADMIN_SUB, orgId: ORG_ID, orgRole: "member" });
  const demotedRetry = await h.callTool(demoted, "delete_project", {
    project_id: projectId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "del-authz-confirm-1",
  });
  assert.equal(demotedRetry.status, 403, JSON.stringify(demotedRetry.body));
  assert.equal(
    orgSql.rows("SELECT state FROM projects WHERE project_id = ?", projectId)[0].state,
    "deleting",
  );
  assert.equal((await lookupOrgProjectRoute(h.db, projectId))?.deleted_at, null);

  // Remove admin from org -> retry MUST fail with 404 and not delete the Project.
  await recordOrganizationMemberships(h.env, `user:authsu:${ADMIN_SUB}`, [], Date.now());
  const exAdmin = await h.token({ subject: ADMIN_SUB, orgId: null });
  const exRetry = await h.callTool(exAdmin, "delete_project", {
    project_id: projectId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "del-authz-confirm-1",
  });
  assert.equal(exRetry.status, 404, JSON.stringify(exRetry.body));
  assert.equal(
    orgSql.rows("SELECT state FROM projects WHERE project_id = ?", projectId)[0].state,
    "deleting",
  );
  assert.equal((await lookupOrgProjectRoute(h.db, projectId))?.deleted_at, null);

  // Restore admin, but inject an authorization-hidden 404 from /internal/purge while
  // /internal/lifecycle-state truthfully reports "trashed" -> MUST refuse without tombstoning!
  const restoredAdmin = await h.token({ subject: ADMIN_SUB, orgId: ORG_ID, orgRole: "admin" });
  purgeMode = "fake404";
  const hidden404Retry = await h.callTool(restoredAdmin, "delete_project", {
    project_id: projectId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "del-authz-confirm-1",
  });
  assert.equal(hidden404Retry.status, 404, JSON.stringify(hidden404Retry.body));
  assert.equal(
    orgSql.rows("SELECT state FROM projects WHERE project_id = ?", projectId)[0].state,
    "deleting",
  );
  assert.equal((await lookupOrgProjectRoute(h.db, projectId))?.deleted_at, null);

  // Verify content Page really is still "trashed".
  const stateRes = await origFetch(
    new Request("https://pages.internal/internal/lifecycle-state", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
  assert.equal((await stateRes.json()).state, "trashed");

  // Once real /internal/purge runs (or lifecycle-state reports "deleted"), retry completes cleanly.
  purgeMode = "normal";
  const done = await h.callTool(restoredAdmin, "delete_project", {
    project_id: projectId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "del-authz-confirm-1",
  });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.deleted, true);
  assert.ok((await lookupOrgProjectRoute(h.db, projectId))?.deleted_at);
  assert.equal(
    orgSql.rows("SELECT state FROM projects WHERE project_id = ?", projectId)[0].state,
    "deleted",
  );
});
