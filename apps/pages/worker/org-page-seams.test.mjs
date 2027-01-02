import assert from "node:assert/strict";
import { test } from "node:test";
import { IDENTITY_PROVIDER } from "../identity-provider-id.ts";
import { formatAgentId } from "../model/agent-id.ts";
import { SqliteObjectStorage } from "../test/sqlite-object.mjs";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import {
  agentAllowsLifecycle,
  isUnconditionalPageOwner,
  pageAccess,
  pageGrant,
  pageState,
} from "./access.ts";
import { decide, pageObject, principalOf, projectObject } from "./authz.ts";
import {
  CATALOG_MIGRATIONS,
  migrateCatalogIndex,
  reportPageIndex,
  restrictPageIndex,
  retirePageIndex,
} from "./catalog-index.ts";
import { inboxPush, inboxRecipients } from "./comment-inbox-push.ts";
import { Page } from "./index.ts";
import { OrgCatalog } from "./org-catalog-host.ts";
import { resolveInheritedAccess } from "./project-access.ts";
import { searchRecipients } from "./search-push.ts";
import { Storage } from "./trash-fixture.mjs";
import { createAuthsuFixture } from "../scripts/fixtures/local-authsu.mjs";

const ORG_ID = "019c0000-0000-7000-8000-00000000f001";
const PROJECT_1 = "prj_00000000-0000-4000-8000-000000000001";
const DOC_1 = "00000000-0000-4000-8000-00000000d001";
const PAGE_1 = "00000000-0000-4000-8000-00000000a001";
const PAGE_2 = "00000000-0000-4000-8000-00000000b002";
const ALICE = "user:authsu:019c0000-0000-7000-8000-000000000001";
const BOB = "user:authsu:019c0000-0000-7000-8000-000000000002";
const CAROL_ADMIN = "user:authsu:019c0000-0000-7000-8000-000000000003";
const EVE_EXTERNAL = "user:authsu:019c0000-0000-7000-8000-000000000004";
const AGENT_ID = "authsu:019c0000-0000-7000-8000-00000000e001";
const NOW = Date.now();
const LEASE_EXP = NOW + 600_000;
const T0 = new Date(NOW - 3_600_000).toISOString();

function makeIdentity(
  principal,
  { orgRole = "member", inOrg = true, agentId = null, canWrite = true } = {},
) {
  return {
    principal,
    namespace: "user:authsu",
    canWrite,
    expiresAt: LEASE_EXP,
    ...(agentId ? { actor: { id: agentId } } : {}),
    organizations: inOrg
      ? [
          {
            id: ORG_ID,
            name: "Acme",
            namespace: "user:authsu",
            role: orgRole,
            expiresAt: LEASE_EXP,
          },
        ]
      : [],
  };
}

function makeOrgProjectSnapshot({
  role = "editor",
  peopleDefaultRole = role,
  agentPolicy = null,
  visibility = "organization",
  members = {},
  owner = ALICE,
  orgId = ORG_ID,
} = {}) {
  const acl = {
    revision: 1,
    members,
    invites: {},
    ...(visibility === "organization"
      ? {
          organizationAccess: { namespace: "user:authsu", id: orgId, role },
          peopleDefaultRole,
        }
      : { organizationAccess: null }),
    ...(agentPolicy ? { agentPolicy } : {}),
  };
  const record = {
    space_id: PROJECT_1,
    ...(orgId ? { org_id: orgId, org_namespace: "user:authsu" } : {}),
    owner,
    acl,
  };
  return {
    ...projectObject(record),
    organizationAccess: acl.organizationAccess,
    members: acl.members,
    valid_until: LEASE_EXP,
  };
}

test("isUnconditionalPageOwner is disabled for org-hosted Pages and missing projectAccess fails closed", () => {
  const legacy = { pageId: PAGE_1, owner: ALICE, acl: { revision: 0, members: {} } };
  const orgHosted = { ...legacy, orgId: ORG_ID };
  assert.equal(isUnconditionalPageOwner(legacy, ALICE, false), true);
  assert.equal(isUnconditionalPageOwner(orgHosted, ALICE, false), false);
  assert.equal(isUnconditionalPageOwner(orgHosted, ALICE, true), false);

  // Even the owner gets ZERO access if projectAccess is absent (fail closed)
  const denied = pageAccess(orgHosted, makeIdentity(ALICE), { now: NOW });
  assert.equal(denied.canRead, false);
  assert.equal(denied.canWrite, false);
  assert.equal(pageGrant(orgHosted, ALICE, NOW).role, "none");
});

test("shared OrgCatalog Projects keep creator Project-level rights while staying neutral on Pages, and private OrgCatalog Projects keep owner + human org_admin", () => {
  const sharedRecord = {
    space_id: PROJECT_1,
    org_id: ORG_ID,
    org_namespace: "user:authsu",
    owner: ALICE,
    acl: {
      revision: 1,
      members: {},
      invites: {},
      organizationAccess: { namespace: "user:authsu", id: ORG_ID, role: "commenter" },
      peopleDefaultRole: "commenter",
    },
  };
  const sharedObj = projectObject(sharedRecord);
  assert.deepEqual(
    sharedObj.relations.owner,
    [{ type: "user", id: ALICE }],
    "shared OrgCatalog Project creator keeps Project-level owner relation",
  );

  const creatorDecision = decide(principalOf(makeIdentity(ALICE)), [], sharedObj, NOW);
  assert.equal(creatorDecision.capabilities.includes("administer"), true);
  assert.equal(creatorDecision.capabilities.includes("edit"), true);
  assert.equal(creatorDecision.capabilities.includes("share"), true);
  assert.equal(creatorDecision.capabilities.includes("trash"), true);
  assert.equal(creatorDecision.capabilities.includes("read"), true);
  assert.equal(creatorDecision.basis.relation, "owner");

  // On regular Pages in that shared Reader/Reviewer OrgCatalog Project,
  // the Project creator stays neutral (both on own Page and teammate's Page).
  const sharedSnapshot = makeOrgProjectSnapshot({
    role: "commenter",
    peopleDefaultRole: "commenter",
  });
  const creatorOwnPage = pageAccess(
    {
      pageId: PAGE_1,
      owner: ALICE,
      orgId: ORG_ID,
      acl: { revision: 0, members: {} },
      projectAccess: sharedSnapshot,
    },
    makeIdentity(ALICE),
    { now: NOW },
  );
  assert.equal(creatorOwnPage.canRead, true);
  assert.equal(creatorOwnPage.canComment, true);
  assert.equal(creatorOwnPage.canWrite, false);
  assert.equal(creatorOwnPage.canManageAccess, false);
  assert.equal(creatorOwnPage.canDelete, false);

  const teammatePage = pageAccess(
    {
      pageId: PAGE_2,
      owner: BOB,
      orgId: ORG_ID,
      acl: { revision: 0, members: {} },
      projectAccess: sharedSnapshot,
    },
    makeIdentity(ALICE),
    { now: NOW },
  );
  assert.equal(teammatePage.canRead, true);
  assert.equal(teammatePage.canComment, true);
  assert.equal(teammatePage.canWrite, false);
  assert.equal(teammatePage.canManageAccess, false);
  assert.equal(teammatePage.canDelete, false);

  // On the Project's own content document (`content: true`), the creator keeps
  // edit/trash/purge while still in the org; ex-org creator gets nothing.
  const sharedContentSnapshot = { ...sharedSnapshot, content: true };
  const creatorContent = pageAccess(
    {
      pageId: DOC_1,
      owner: ALICE,
      orgId: ORG_ID,
      acl: { revision: 0, members: {} },
      projectAccess: sharedContentSnapshot,
    },
    makeIdentity(ALICE),
    { now: NOW },
  );
  assert.equal(creatorContent.canWrite, true);
  assert.equal(creatorContent.canDelete, true);
  const bobContent = pageAccess(
    {
      pageId: DOC_1,
      owner: ALICE,
      orgId: ORG_ID,
      acl: { revision: 0, members: {} },
      projectAccess: sharedContentSnapshot,
    },
    makeIdentity(BOB),
    { now: NOW },
  );
  assert.equal(bobContent.canRead, true);
  assert.equal(bobContent.canComment, true);
  assert.equal(bobContent.canWrite, false);
  const exCreatorContent = pageAccess(
    {
      pageId: DOC_1,
      owner: ALICE,
      orgId: ORG_ID,
      acl: { revision: 0, members: {} },
      projectAccess: sharedContentSnapshot,
    },
    makeIdentity(ALICE, { inOrg: false }),
    { now: NOW },
  );
  assert.equal(exCreatorContent.canRead, false);
  assert.equal(exCreatorContent.canWrite, false);
  assert.equal(exCreatorContent.canDelete, false);

  const adminDecision = decide(
    principalOf(makeIdentity(CAROL_ADMIN, { orgRole: "admin" }), NOW),
    [],
    sharedObj,
    NOW,
  );
  assert.equal(adminDecision.capabilities.includes("administer"), true);
  assert.equal(adminDecision.capabilities.includes("share"), true);

  // Private OrgCatalog Project keeps owner AND grants org_admin to human org_admin
  // while both are live members of the org.
  const privateRecord = {
    space_id: PROJECT_1,
    org_id: ORG_ID,
    org_namespace: "user:authsu",
    owner: ALICE,
    acl: { revision: 0, members: {}, invites: {}, organizationAccess: null },
  };
  const privateObj = projectObject(privateRecord);
  const alicePrivDecision = decide(principalOf(makeIdentity(ALICE), NOW), [], privateObj, NOW);
  assert.equal(alicePrivDecision.capabilities.includes("administer"), true);
  assert.equal(alicePrivDecision.valid_until, LEASE_EXP);
  assert.equal(
    decide(
      principalOf(makeIdentity(CAROL_ADMIN, { orgRole: "admin" }), NOW),
      [],
      privateObj,
      NOW,
    ).capabilities.includes("administer"),
    true,
  );
  assert.deepEqual(
    decide(principalOf(makeIdentity(BOB), NOW), [], privateObj, NOW).capabilities,
    [],
  );

  // Former org member (no org lease, expired lease, or different org) loses ALL access
  // to their private OrgCatalog Project AND its Pages (including content document_id).
  const exAliceId = makeIdentity(ALICE, { inOrg: false });
  assert.deepEqual(decide(principalOf(exAliceId, NOW), [], privateObj, NOW).capabilities, []);
  const expiredAliceId = {
    ...exAliceId,
    organizations: [
      { id: ORG_ID, name: "Acme", namespace: "user:authsu", role: "member", expiresAt: NOW - 1 },
    ],
  };
  assert.deepEqual(decide(principalOf(expiredAliceId, NOW), [], privateObj, NOW).capabilities, []);
  const otherOrgAliceId = {
    ...exAliceId,
    organizations: [
      {
        id: "019c0000-0000-7000-8000-00000000f999",
        name: "Other",
        namespace: "user:authsu",
        role: "member",
        expiresAt: LEASE_EXP,
      },
    ],
  };
  assert.deepEqual(decide(principalOf(otherOrgAliceId, NOW), [], privateObj, NOW).capabilities, []);

  const privatePageSnapshot = makeOrgProjectSnapshot({
    visibility: "private",
    role: null,
    peopleDefaultRole: null,
    owner: ALICE,
  });
  const privPageMeta = {
    pageId: DOC_1,
    owner: ALICE,
    orgId: ORG_ID,
    acl: { revision: 0, members: {} },
    projectAccess: { ...privatePageSnapshot, content: true },
  };
  const livePrivPage = pageAccess(privPageMeta, makeIdentity(ALICE), { now: NOW });
  assert.equal(livePrivPage.canRead, true);
  assert.equal(livePrivPage.canWrite, true);
  assert.equal(livePrivPage.canManageAccess, true);
  assert.equal(livePrivPage.canDelete, true);
  assert.equal(
    decide(principalOf(makeIdentity(ALICE), NOW), [], pageObject(privPageMeta, ALICE), NOW)
      .valid_until,
    LEASE_EXP,
  );
  for (const droppedId of [exAliceId, expiredAliceId, otherOrgAliceId]) {
    const denied = pageAccess(privPageMeta, droppedId, { now: NOW });
    assert.equal(denied.canRead, false);
    assert.equal(denied.canWrite, false);
    assert.equal(denied.canManageAccess, false);
    assert.equal(denied.canDelete, false);
  }

  // Shared OrgCatalog Project claiming visibility: "organization" with missing/corrupt
  // organizationAccess MUST fail closed (never fall back to relations.owner).
  const corruptShared = projectObject({
    space_id: PROJECT_1,
    org_id: ORG_ID,
    org_namespace: "user:authsu",
    visibility: "organization",
    owner: ALICE,
    acl: { revision: 1, members: {}, invites: {}, organizationAccess: null },
  });
  assert.deepEqual(corruptShared.relations.owner, []);
  assert.deepEqual(
    decide(principalOf(makeIdentity(ALICE)), [], corruptShared, NOW).capabilities,
    [],
  );

  // Namespace mismatch in organizationAccess grants neither organization nor org_admin
  const wrongNsProject = projectObject({
    space_id: PROJECT_1,
    org_id: ORG_ID,
    org_namespace: "user:authsu",
    owner: ALICE,
    acl: {
      revision: 1,
      members: {},
      invites: {},
      organizationAccess: { namespace: "user:other", id: ORG_ID, role: "editor" },
    },
  });
  assert.deepEqual(wrongNsProject.relations.owner, []);
  assert.deepEqual(wrongNsProject.relations.editor, []);
  assert.deepEqual(wrongNsProject.relations.org_admin, []);

  // Missing org_namespace on a private org Project drops org_admin instead of guessing
  const missingNsPrivate = projectObject({
    space_id: PROJECT_1,
    org_id: ORG_ID,
    owner: ALICE,
    acl: { revision: 0, members: {}, invites: {}, organizationAccess: null },
  });
  assert.deepEqual(missingNsPrivate.relations.org_admin, []);

  // pageGrant derives creatorPrincipal from metadata.owner when orgId is set
  // (matching pageObject) when the caller has a direct Project editor path,
  // and fails closed ("none") without a live org lease when only org-granted.
  const directEditorOrgProject = makeOrgProjectSnapshot({
    role: "editor",
    peopleDefaultRole: "editor",
    members: { [ALICE]: { role: "editor", generation: 1 } },
  });
  assert.equal(
    pageGrant(
      {
        pageId: PAGE_1,
        owner: ALICE,
        orgId: ORG_ID,
        acl: { revision: 0, members: {} },
        projectAccess: directEditorOrgProject,
      },
      ALICE,
      NOW,
    ).role,
    "owner",
  );
  assert.equal(
    pageGrant(
      {
        pageId: PAGE_1,
        owner: ALICE,
        orgId: ORG_ID,
        acl: { revision: 0, members: {} },
        projectAccess: makeOrgProjectSnapshot({ role: "editor", peopleDefaultRole: "editor" }),
      },
      ALICE,
      NOW,
    ).role,
    "none",
  );

  // Org-hosted Page owners in editable org-shared Projects get move_within (not move_out)
  // and orgHosted: true; legacy Pages omit orgHosted; non-owner teammates do NOT get move_within.
  const editorSnapshot = makeOrgProjectSnapshot({ role: "editor", peopleDefaultRole: "editor" });
  const legacyActive = pageAccess(
    { pageId: PAGE_1, owner: ALICE, acl: { revision: 0, members: {} } },
    makeIdentity(ALICE),
    { now: NOW },
  );
  assert.equal("orgHosted" in legacyActive, false);
  const ownerEditable = pageAccess(
    {
      pageId: PAGE_1,
      owner: ALICE,
      orgId: ORG_ID,
      acl: { revision: 0, members: {} },
      projectAccess: editorSnapshot,
    },
    makeIdentity(ALICE),
    { now: NOW },
  );
  assert.equal(ownerEditable.orgHosted, true);
  assert.equal(ownerEditable.canMove, undefined, "org-hosted Page owner can move within org");
  const ownerCaps = decide(
    principalOf(makeIdentity(ALICE)),
    [],
    pageObject(
      {
        pageId: PAGE_1,
        owner: ALICE,
        orgId: ORG_ID,
        acl: { revision: 0, members: {} },
        projectAccess: editorSnapshot,
      },
      ALICE,
    ),
    NOW,
  ).capabilities;
  assert.equal(ownerCaps.includes("move_within"), true);
  assert.equal(ownerCaps.includes("move_out"), false);

  const teammateCaps = decide(
    principalOf(makeIdentity(BOB)),
    [],
    pageObject(
      {
        pageId: PAGE_1,
        owner: ALICE,
        orgId: ORG_ID,
        acl: { revision: 0, members: {} },
        projectAccess: editorSnapshot,
      },
      BOB,
    ),
    NOW,
  ).capabilities;
  assert.equal(teammateCaps.includes("move_within"), false);
  assert.equal(teammateCaps.includes("move_out"), false);

  // Top-level agentId flows through pageObject into creator_agent_id (legacy creator fallback still works)
  assert.equal(
    pageObject({ pageId: PAGE_1, owner: ALICE, orgId: ORG_ID, agentId: AGENT_ID }, ALICE)
      .creator_agent_id,
    AGENT_ID,
  );
  assert.equal(
    pageObject({ pageId: PAGE_1, owner: ALICE, creator: { agentId: AGENT_ID } }, ALICE)
      .creator_agent_id,
    AGENT_ID,
  );
});

test("org-wide Trash ACL grants read+restore strictly to org-grant callers on org-shared OrgCatalog Projects, keeps purge to owner+org_admin, and denies externals/ex-members/legacy Space", () => {
  const trashedOrgPage = (projectAccess, extraAcl = {}) => ({
    pageId: PAGE_1,
    owner: ALICE,
    orgId: ORG_ID,
    deleted: true,
    trash: { trashed_at: T0 },
    acl: { revision: 1, members: {}, ...extraAcl },
    projectAccess,
  });

  // 1. Org-shared OrgCatalog Project (even under Reader role!)
  const readerProject = makeOrgProjectSnapshot({
    role: "viewer",
    peopleDefaultRole: "viewer",
    members: { [EVE_EXTERNAL]: { role: "editor", generation: 1 } },
  });
  const page = trashedOrgPage(readerProject, {
    members: { [EVE_EXTERNAL]: { role: "viewer", generation: 1 } },
  });

  // Page owner still in org -> read + restore + purge
  const aliceTrash = pageAccess(page, makeIdentity(ALICE), { now: NOW });
  assert.equal(aliceTrash.orgHosted, true);
  assert.equal(aliceTrash.canRead, true);
  assert.equal(aliceTrash.canRestore, true);
  assert.equal(aliceTrash.canPurge, true);
  assert.equal(agentAllowsLifecycle(page, makeIdentity(ALICE), "restore"), true);
  assert.equal(agentAllowsLifecycle(page, makeIdentity(ALICE), "purge"), true);

  // Page owner who LEFT the org -> ZERO Trash access
  const exAlice = makeIdentity(ALICE, { inOrg: false });
  const exAliceTrash = pageAccess(page, exAlice, { now: NOW });
  assert.equal(exAliceTrash.canRead, false);
  assert.equal(exAliceTrash.canRestore, false);
  assert.equal(exAliceTrash.canPurge, false);
  assert.equal(agentAllowsLifecycle(page, exAlice, "restore"), false);

  // Human org_admin -> read + restore + purge
  const adminTrash = pageAccess(page, makeIdentity(CAROL_ADMIN, { orgRole: "admin" }), {
    now: NOW,
  });
  assert.equal(adminTrash.canRead, true);
  assert.equal(adminTrash.canRestore, true);
  assert.equal(adminTrash.canPurge, true);
  assert.equal(
    agentAllowsLifecycle(page, makeIdentity(CAROL_ADMIN, { orgRole: "admin" }), "purge"),
    true,
  );

  // Regular org member (Bob) reaching via organization grant -> read + restore, NO purge
  const bobTrash = pageAccess(page, makeIdentity(BOB), { now: NOW });
  assert.equal(bobTrash.canRead, true);
  assert.equal(bobTrash.canRestore, true);
  assert.equal(bobTrash.canPurge, false);
  assert.equal(agentAllowsLifecycle(page, makeIdentity(BOB), "restore"), true);
  assert.equal(agentAllowsLifecycle(page, makeIdentity(BOB), "purge"), false);

  // External direct viewer/editor (Eve, not in org) -> ZERO Trash access
  const eveIdentity = makeIdentity(EVE_EXTERNAL, { inOrg: false });
  const eveTrash = pageAccess(page, eveIdentity, { now: NOW });
  assert.equal(eveTrash.canRead, false);
  assert.equal(eveTrash.canRestore, false);
  assert.equal(eveTrash.canPurge, false);
  assert.equal(agentAllowsLifecycle(page, eveIdentity, "restore"), false);

  // 2. Agent policy caps on org-wide Trash restore: read/comment agent cannot restore, edit agent can
  const readAgentProject = makeOrgProjectSnapshot({
    role: "editor",
    agentPolicy: {
      create: false,
      self: "viewer",
      own_user: "viewer",
      other_agent: "viewer",
      other_user: "viewer",
    },
  });
  const editAgentProject = makeOrgProjectSnapshot({
    role: "editor",
    agentPolicy: {
      create: true,
      self: "editor",
      own_user: "editor",
      other_agent: "editor",
      other_user: "editor",
    },
  });
  const bobAgent = makeIdentity(BOB, { agentId: AGENT_ID });
  assert.equal(agentAllowsLifecycle(trashedOrgPage(readAgentProject), bobAgent, "restore"), false);
  assert.equal(agentAllowsLifecycle(trashedOrgPage(editAgentProject), bobAgent, "restore"), true);
  assert.equal(agentAllowsLifecycle(trashedOrgPage(editAgentProject), bobAgent, "purge"), false);

  // 3. Private OrgCatalog Project -> Bob has NO Trash access; owner & human org_admin keep it
  const privProject = makeOrgProjectSnapshot({ visibility: "private", owner: ALICE });
  const privPage = trashedOrgPage(privProject);
  assert.equal(pageAccess(privPage, makeIdentity(BOB), { now: NOW }).canRestore, false);
  assert.equal(pageAccess(privPage, makeIdentity(ALICE), { now: NOW }).canPurge, true);
  assert.equal(
    pageAccess(privPage, makeIdentity(CAROL_ADMIN, { orgRole: "admin" }), { now: NOW }).canPurge,
    true,
  );

  // 4. Legacy org-shared Space Project (no org_id!) -> unchanged: Bob has NO Trash access
  const legacySpaceProject = makeOrgProjectSnapshot({ role: "editor", orgId: null });
  const legacyTrashedPage = {
    pageId: PAGE_1,
    owner: ALICE,
    deleted: true,
    trash: { trashed_at: T0 },
    acl: { revision: 1, members: {} },
    projectAccess: legacySpaceProject,
  };
  assert.equal(pageAccess(legacyTrashedPage, makeIdentity(BOB), { now: NOW }).canRead, false);
  assert.equal(pageAccess(legacyTrashedPage, makeIdentity(BOB), { now: NOW }).canRestore, false);

  // 5. Namespace mismatch on org-shared Trash check denies org-wide restore
  const mismatchedNsSnapshot = {
    ...makeOrgProjectSnapshot({ role: "editor" }),
    org_namespace: "user:other",
  };
  assert.equal(
    pageAccess(trashedOrgPage(mismatchedNsSnapshot), makeIdentity(BOB), { now: NOW }).canRestore,
    false,
  );
});

test("Page DO + OrgCatalog integration: creation pinning, finished replay live authz, zero legacy DO calls, projections, and fail-loud ORG_CATALOGS", async (t) => {
  const auth = createAuthsuFixture({
    namespace: "user:authsu",
    subject: "019c0000-0000-7000-8000-000000000001",
    db: null,
  });
  t.mock.method(globalThis, "fetch", auth.fetch);
  const otherAgentToken = auth.token({
    orgId: ORG_ID,
    agentId: "other-agent-id",
  });
  const rawAgentSub = "019c0000-0000-7000-8000-00000000e001";
  const aliceAgentToken = auth.token({
    orgId: ORG_ID,
    agentId: rawAgentSub,
  });
  const expectedAgentId = formatAgentId(IDENTITY_PROVIDER.AUTHSU, rawAgentSub);

  // Set up real OrgCatalog DO with one active Project and one pending Page (agent-pinned)
  const orgSql = new SqliteObjectStorage();
  t.after(() => orgSql.close());
  const orgCatalog = new OrgCatalog(
    {
      id: { name: ORG_ID },
      storage: orgSql,
      blockConcurrencyWhile: (fn) => fn(),
      waitUntil: () => {},
    },
    {},
  );
  await orgCatalog.ready;
  orgSql.sql.exec(
    `INSERT INTO projects
       (project_id, document_id, title, description, owner, agent_id, org_namespace,
        acl_json, state, created_at, updated_at)
     VALUES (?, ?, 'Acme Docs', '', ?, NULL, 'user:authsu', ?, 'active', ?, ?)`,
    PROJECT_1,
    DOC_1,
    ALICE,
    JSON.stringify({
      revision: 1,
      members: {},
      invites: {},
      organizationAccess: { namespace: "user:authsu", id: ORG_ID, role: "editor" },
      peopleDefaultRole: "editor",
      agentPolicy: {
        create: true,
        self: "editor",
        own_user: "editor",
        other_agent: "viewer",
        other_user: "viewer",
      },
    }),
    T0,
    T0,
  );
  orgSql.sql.exec(
    `INSERT INTO pages
       (page_id, project_id, parent_id, position, title, owner, agent_id, state, created_at, updated_at)
     VALUES (?, ?, NULL, 'a0', 'Untitled', ?, ?, 'pending', ?, ?)`,
    PAGE_1,
    PROJECT_1,
    ALICE,
    expectedAgentId,
    T0,
    T0,
  );

  const db = sqliteD1(t, "org-page-integration-").open();
  await migrateCatalogIndex(db, CATALOG_MIGRATIONS);

  let legacyCatalogCalls = 0;
  let legacySpaceCalls = 0;
  const pageWaitUntils = [];
  const env = {
    ...auth.env,
    DB: db,
    PAGES_CATALOG_INDEX: "1",
    PAGES_MEMBER_LISTINGS: "true",
    CATALOGS: {
      getByName() {
        return {
          fetch() {
            legacyCatalogCalls++;
            throw new Error("Org-hosted Page must never call personal CATALOGS");
          },
        };
      },
    },
    PROJECTS: {
      getByName() {
        return {
          fetch() {
            legacySpaceCalls++;
            throw new Error("Org-hosted Page must never call legacy PROJECTS (Space)");
          },
        };
      },
    },
    ORG_CATALOGS: {
      getByName(name) {
        assert.equal(name, ORG_ID);
        return { fetch: (req) => orgCatalog.fetch(req) };
      },
    },
  };

  const pageStorage = new Storage();
  const page = new Page(
    {
      id: { name: PAGE_1 },
      storage: pageStorage,
      blockConcurrencyWhile: (fn) => fn(),
      waitUntil: (p) => {
        pageWaitUntils.push(p);
      },
    },
    env,
  );

  // Different agent calling /internal/create on an agent-pinned pending reservation is refused (403)
  const wrongActor = await page.fetch(
    new Request("https://pages.internal/internal/create", {
      method: "POST",
      headers: {
        authorization: `Bearer ${otherAgentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ page_id: PAGE_1, org_id: ORG_ID, title: "Org Note" }),
    }),
  );
  assert.equal(wrongActor.status, 403);

  // Matching agent caller succeeds and stores unified owner + top-level agentId + orgId (no creator, no memberListing)
  const created = await page.fetch(
    new Request("https://pages.internal/internal/create", {
      method: "POST",
      headers: {
        authorization: `Bearer ${aliceAgentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ page_id: PAGE_1, org_id: ORG_ID, title: "Org Note" }),
    }),
  );
  assert.equal(created.status, 201, JSON.stringify(await created.clone().json()));
  await Promise.all(pageWaitUntils.splice(0));
  const stored = await pageStorage.get("host/document");
  assert.equal(stored.owner, ALICE);
  assert.equal(stored.orgId, ORG_ID);
  assert.equal(stored.agentId, expectedAgentId);
  assert.equal(stored.creator, undefined);
  assert.equal(stored.memberListing, undefined);
  assert.equal(page.listingBlocked(), true);
  assert.equal(
    await page.reaches(ALICE),
    false,
    "unplaced org owner must not assume personal Catalog exists",
  );
  assert.equal(legacyCatalogCalls, 0);
  assert.equal(legacySpaceCalls, 0);
  assert.deepEqual(db.rows("SELECT * FROM pages_catalog_access"), []);

  // Activate the row in OrgCatalog and verify title projection + content activity route to OrgCatalog only
  orgSql.sql.exec("UPDATE pages SET state = 'active' WHERE page_id = ?", PAGE_1);
  await page.deliverTitleProjection();
  await Promise.all(pageWaitUntils.splice(0));
  const projected = orgSql.sql
    .exec("SELECT title, content_updated_at FROM pages WHERE page_id = ?", PAGE_1)
    .one();
  assert.equal(projected.title, "Org Note");

  const actTime = new Date(Date.now() - 1000).toISOString();
  await page.reportContent(actTime);
  assert.equal(
    orgSql.sql.exec("SELECT content_updated_at FROM pages WHERE page_id = ?", PAGE_1).one()
      .content_updated_at,
    actTime,
  );
  assert.equal(legacyCatalogCalls, 0);
  assert.equal(legacySpaceCalls, 0);

  // /internal/page/policy accepts org_id and includes orgId + agentId,
  // and refuses owner-only calls on an org-hosted Page.
  const ownerOnlyPolicy = await page.fetch(
    new Request("https://pages.internal/internal/page/policy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ owner: ALICE, page_id: PAGE_1 }),
    }),
  );
  assert.equal(ownerOnlyPolicy.status, 404, "org-hosted Page policy requires org_id");
  const policyRes = await page.fetch(
    new Request("https://pages.internal/internal/page/policy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ org_id: ORG_ID, page_id: PAGE_1 }),
    }),
  );
  assert.equal(policyRes.status, 200);
  const policyBody = await policyRes.json();
  assert.equal(policyBody.owner, ALICE);
  assert.equal(policyBody.orgId, ORG_ID);
  assert.equal(policyBody.agentId, expectedAgentId);

  // Finished /internal/create replay enforces live access policy (passes while in org, fails once removed from org!)
  const replayOk = await page.fetch(
    new Request("https://pages.internal/internal/create", {
      method: "POST",
      headers: {
        authorization: `Bearer ${aliceAgentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ page_id: PAGE_1, org_id: ORG_ID, title: "Org Note" }),
    }),
  );
  assert.equal(replayOk.status, 200);

  // Simulate Alice losing org membership (same owner & agent_id, no oid claim -> left org)
  const exOrgToken = auth.token({
    orgId: undefined,
    agentId: rawAgentSub,
  });
  const replayRevoked = await page.fetch(
    new Request("https://pages.internal/internal/create", {
      method: "POST",
      headers: {
        authorization: `Bearer ${exOrgToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ page_id: PAGE_1, org_id: ORG_ID, title: "Org Note" }),
    }),
  );
  assert.equal(replayRevoked.status, 403, "finished replay must not bypass org revocation");
  assert.equal(legacyCatalogCalls, 0);
  assert.equal(legacySpaceCalls, 0);

  // Unbound ORG_CATALOGS fails loudly on resolveInheritedAccess and reportContent
  await assert.rejects(
    () => resolveInheritedAccess({}, stored),
    (err) => err?.code === "project_policy_unavailable",
  );
  page.env = { ...env, ORG_CATALOGS: undefined };
  await assert.rejects(
    () => page.reportContent(new Date().toISOString()),
    (err) => err?.code === "org_catalog_unavailable",
  );
  page.env = env;

  // /internal/catalog opts out of legacy listing snapshot shortcuts and parentListing returns undefined
  const catalogRes = await page.fetch(
    new Request("https://pages.internal/internal/catalog", {
      method: "POST",
      headers: {
        authorization: `Bearer ${aliceAgentToken}`,
        "content-type": "application/json",
        "x-pages-listing": "parent",
      },
      body: JSON.stringify({ page_id: PAGE_1 }),
    }),
  );
  assert.equal(catalogRes.status, 200);
  const catalogBody = await catalogRes.json();
  assert.equal(
    catalogBody.listing,
    undefined,
    "org-hosted Page must not export legacy parentListing",
  );
  assert.equal(catalogBody.org_id, ORG_ID, "/internal/catalog exposes org_id for org-hosted Pages");

  // /internal/lifecycle-owner exposes org_id for org-hosted Pages
  const lifecycleOwnerRes = await page.fetch(
    new Request("https://pages.internal/internal/lifecycle-owner", {
      method: "POST",
      headers: {
        authorization: `Bearer ${aliceAgentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ page_id: PAGE_1, action: "trash" }),
    }),
  );
  assert.equal(lifecycleOwnerRes.status, 200);
  const lifecycleOwnerBody = await lifecycleOwnerRes.json();
  assert.equal(lifecycleOwnerBody.owner, ALICE);
  assert.equal(lifecycleOwnerBody.org_id, ORG_ID);

  // Org-wide Trash lifecycle through real Page DO + OrgCatalog DO:
  // Trash Alice's org-hosted Page, then verify Bob (non-owner org member with edit agent)
  // can restore it, cannot purge it, and ex-org Alice cannot restore it.
  const trashRes = await page.fetch(
    new Request("https://pages.internal/internal/trash", {
      method: "POST",
      headers: {
        authorization: `Bearer ${aliceAgentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ page_id: PAGE_1, nonce: "trash-org-1" }),
    }),
  );
  assert.equal(trashRes.status, 200, JSON.stringify(await trashRes.clone().json()));
  // Mirror trashed state in OrgCatalog so /internal/location requires include_trashed: true
  orgSql.sql.exec(
    "UPDATE pages SET state = 'trashed', trashed_at = ? WHERE page_id = ?",
    new Date().toISOString(),
    PAGE_1,
  );

  // Give Bob's agent edit rights via org Project agentPolicy so we exercise agentAllowsLifecycle on trashed state
  orgSql.sql.exec(
    "UPDATE projects SET acl_json = ? WHERE project_id = ?",
    JSON.stringify({
      revision: 2,
      members: {},
      invites: {},
      organizationAccess: { namespace: "user:authsu", id: ORG_ID, role: "editor" },
      peopleDefaultRole: "editor",
      agentPolicy: {
        create: true,
        self: "editor",
        own_user: "editor",
        other_agent: "editor",
        other_user: "editor",
      },
    }),
    PROJECT_1,
  );
  const bobAgentToken = auth.token({
    userId: "019c0000-0000-7000-8000-000000000002",
    orgId: ORG_ID,
    agentId: "bob-agent-1",
  });
  // Bob cannot purge Alice's trashed org-hosted Page
  const bobPurge = await page.fetch(
    new Request("https://pages.internal/internal/purge", {
      method: "POST",
      headers: {
        authorization: `Bearer ${bobAgentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ page_id: PAGE_1, nonce: "purge-bob-1" }),
    }),
  );
  assert.equal(bobPurge.status, 403, "non-owner org member must not purge");

  // Former org member Alice (left org) gets 404 on trashed Page restore
  const exOrgRestore = await page.fetch(
    new Request("https://pages.internal/internal/restore", {
      method: "POST",
      headers: {
        authorization: `Bearer ${exOrgToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ page_id: PAGE_1, nonce: "restore-ex-1" }),
    }),
  );
  assert.equal(exOrgRestore.status, 404, "ex-org owner must not see or restore trashed org Page");

  // Bob (current org member reaching via organization grant) CAN restore Alice's trashed Page!
  const bobRestore = await page.fetch(
    new Request("https://pages.internal/internal/restore", {
      method: "POST",
      headers: {
        authorization: `Bearer ${bobAgentToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ page_id: PAGE_1, nonce: "restore-bob-1" }),
    }),
  );
  assert.equal(bobRestore.status, 200, JSON.stringify(await bobRestore.clone().json()));
  await Promise.all(pageWaitUntils.splice(0));
  assert.equal(pageState(await pageStorage.get("host/document")), "active");
  assert.equal(legacyCatalogCalls, 0);
  assert.equal(legacySpaceCalls, 0);
});

test("search & comment inbox pushes mark org-hosted Page owners as shared, and catalog-index skips pages_catalog_access while preserving lifecycle fences", async (t) => {
  const orgMeta = {
    pageId: PAGE_2,
    owner: ALICE,
    orgId: ORG_ID,
    acl: { revision: 0, members: {} },
  };
  assert.deepEqual(searchRecipients(orgMeta), [{ principal: ALICE, source: "shared" }]);

  const threads = [
    {
      thread_id: "t1",
      status: "open",
      quote: "hello",
      opening: "hi",
      message_count: 1,
      actors: [],
      last: {
        message_id: "m1",
        created_at: T0,
        author: { principal: BOB, displayName: "Bob", driver: "human" },
        preview: "hi",
      },
      participants: [BOB],
      newest: { counter: 1, actor: BOB },
    },
  ];
  const recipients = inboxRecipients(orgMeta, threads);
  assert.equal(recipients[0].principal, ALICE);
  assert.equal(recipients[0].source, "shared");
  const ownerPush = inboxPush(
    {
      pageId: PAGE_2,
      title: "Org Doc",
      threads,
      aclRevision: 0,
      lifecycleRevision: 0,
      state: { revision: 1 },
    },
    recipients[0],
  );
  assert.equal(
    ownerPush.threads.length,
    1,
    "owner still receives non-participating threads on their org Page",
  );

  // catalog-index skips pages_catalog_access completely for org-hosted Pages
  const db = sqliteD1(t, "org-catalog-index-").open();
  await migrateCatalogIndex(db, CATALOG_MIGRATIONS);
  const indexEnv = { DB: db, PAGES_CATALOG_INDEX: "1" };
  const indexCtx = { waitUntil: () => {} };

  await reportPageIndex(indexEnv, indexCtx, {
    metadata: orgMeta,
    title: "Org Doc",
    observedAt: T0,
  });
  await restrictPageIndex(indexEnv, indexCtx, orgMeta, 0);
  assert.deepEqual(db.rows("SELECT * FROM pages_catalog_access"), []);
  assert.deepEqual(db.rows("SELECT * FROM pages_catalog_pages"), []);

  // Trash sets only pages_catalog_pages fence (for page_tags); restore clears it; purge sets deleted fence
  await retirePageIndex(
    indexEnv,
    indexCtx,
    { ...orgMeta, deleted: true, trash: { trashed_at: T0 }, lifecycleRevision: 1 },
    T0,
  );
  assert.deepEqual(db.rows("SELECT * FROM pages_catalog_access"), []);
  assert.equal(
    db.rows("SELECT state FROM pages_catalog_pages WHERE page_id = ?", PAGE_2)[0].state,
    "trashed",
  );

  await reportPageIndex(indexEnv, indexCtx, {
    metadata: { ...orgMeta, deleted: false, lifecycleRevision: 2 },
    title: "Org Doc",
    observedAt: T0,
  });
  assert.deepEqual(db.rows("SELECT * FROM pages_catalog_access"), []);
  assert.equal(
    db.rows("SELECT state FROM pages_catalog_pages WHERE page_id = ?", PAGE_2)[0].state,
    "active",
  );

  await retirePageIndex(
    indexEnv,
    indexCtx,
    { ...orgMeta, deleted: true, purged: { purged_at: T0 }, lifecycleRevision: 3 },
    T0,
  );
  assert.deepEqual(db.rows("SELECT * FROM pages_catalog_access"), []);
  assert.equal(
    db.rows("SELECT state FROM pages_catalog_pages WHERE page_id = ?", PAGE_2)[0].state,
    "deleted",
  );
  assert.equal(pageState({ ...orgMeta, deleted: true, purged: { purged_at: T0 } }), "deleted");
});
