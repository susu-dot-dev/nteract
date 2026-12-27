import assert from "node:assert/strict";
import { test } from "node:test";
import { identityProvider } from "../identity-provider.ts";
import {
  AGENT_POLICY_PRESETS,
  agentPolicyToPreset,
  classifyPageAuthor,
  presetToAgentPolicy,
} from "../shared/agent-policy.ts";
import { SqliteD1 } from "../test/sqlite-d1.mjs";
import { APP_CLIENT_SECRET, startLocalAuthsu } from "../scripts/fixtures/local-authsu.mjs";
import { pageAccess, restrictAccessDuringCommit } from "./access.ts";
import {
  NO_ACTOR_CHAIN,
  decide,
  effectiveAgentCap,
  pageObject,
  principalOf,
  projectObject,
} from "./authz.ts";
import { CATALOG_MIGRATIONS, migrateCatalogIndex } from "./catalog-index.ts";
import worker from "./index.ts";
import {
  ORG_SPACES_MIGRATIONS,
  backfillOrgSpaces,
  migrateOrgSpacesIndex,
  orgSpaceCandidates,
  syncOrgSpaceIndex,
} from "./org-space-index.ts";
import { recordOrganizationMemberships } from "./organization-memberships.ts";
import { listingProject } from "./project-access.ts";
import { createItemsDecision, requireCreateItems } from "./project-create.ts";
import { organizationSharing, proposeSharingMutation } from "./sharing.ts";
import { world } from "./projects-fixture.mjs";

const now = 1_700_000_000_000;
const ns = "user:authsu";
const org = { id: "org-1", name: "Acme", namespace: ns };
const authsuEnv = {
  PAGES_AUTHSU_URL: "https://auth.example",
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.example",
  NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE: ns,
};
const kiloEnv = {
  PAGES_KILO_APP_URL: "https://kilo.example",
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.example",
};

const makeIdentity = (principal, extra = {}) => ({
  principal,
  namespace: ns,
  canWrite: true,
  canShare: true,
  expiresAt: now + 60_000,
  organizations: [{ ...org, expiresAt: now + 60_000 }],
  ...extra,
});

const makeProject = (acl = {}) => ({
  space_id: "prj_00000000-0000-4000-8000-000000000001",
  owner: "user:authsu:owner",
  acl: {
    revision: 1,
    members: {},
    organizationAccess: { id: org.id, name: org.name, namespace: ns, role: "editor" },
    agentPolicy: presetToAgentPolicy("own_pages"),
    ...acl,
  },
});

const makeProjectPage = (project, pageExtra = {}) => ({
  pageId: "11111111-1111-4111-8111-111111111111",
  owner: project.owner,
  deleted: false,
  acl: { revision: 1, members: {} },
  projectAccess: {
    ...projectObject(project),
    members: project.acl.members,
    valid_until: now + 60_000,
  },
  ...pageExtra,
});

test("agent policy presets expose copy-edited labels and round-trip cleanly", () => {
  assert.deepEqual(
    AGENT_POLICY_PRESETS.map((p) => [p.id, p.label]),
    [
      ["read", "Read"],
      ["comment", "Read + Comment"],
      ["own_pages", "Create + Edit own"],
      ["user_pages", "Edit user's pages"],
      ["edit", "Edit"],
    ],
  );
  for (const preset of AGENT_POLICY_PRESETS) {
    assert.equal(agentPolicyToPreset(presetToAgentPolicy(preset.id)), preset.id);
    assert.ok(preset.description.length > 0);
  }
});

test("classifyPageAuthor separates self, own_user, other_agent, and other_user", () => {
  assert.equal(
    classifyPageAuthor("user:authsu:alice", "agent:a1", {
      creator_principal: "user:authsu:alice",
      creator_agent_id: "agent:a1",
    }),
    "self",
  );
  assert.equal(
    classifyPageAuthor("user:authsu:alice", "agent:a1", {
      creator_principal: "user:authsu:alice",
      creator_agent_id: "agent:a2",
    }),
    "other_agent",
  );
  assert.equal(
    classifyPageAuthor("user:authsu:alice", "agent:a1", {
      creator_principal: "user:authsu:alice",
    }),
    "own_user",
  );
  assert.equal(
    classifyPageAuthor("user:authsu:alice", "agent:a1", {
      creator_principal: "user:authsu:bob",
    }),
    "other_user",
  );
  assert.equal(
    classifyPageAuthor("user:authsu:owner", "agent:o1", { owner: "user:authsu:owner" }),
    "own_user",
  );
});

test("provider policy flags enable simplified sharing only on authsu", () => {
  const authsu = identityProvider(authsuEnv);
  assert.equal(authsu.individualSharing, false);
  assert.equal(authsu.standaloneSharing, false);
  assert.equal(authsu.defaultOrganizationShare, "editor");
  assert.equal(authsu.defaultAgentPolicyPreset, "own_pages");
  assert.equal(authsu.orgProjectDiscovery, true);

  for (const env of [
    kiloEnv,
    { PAGES_TAILSCALE_LOGINS: "a@example.com" },
    { NOTEBOOK_CLOUD_OIDC_ISSUER: "https://oidc.example" },
    {},
  ]) {
    const provider = identityProvider(env);
    assert.equal(provider.individualSharing, true);
    assert.equal(provider.standaloneSharing, true);
    assert.equal(provider.defaultOrganizationShare, null);
    assert.equal(provider.defaultAgentPolicyPreset, null);
    assert.equal(provider.orgProjectDiscovery, false);
  }
});

test("4-bucket AgentPolicy enforces create, self, own_user, other_agent, other_user while keeping people uncapped", () => {
  const alicePerson = principalOf(makeIdentity("user:authsu:alice"));
  const aliceAgent = principalOf(
    makeIdentity("user:authsu:alice", { actor: { id: "agent:authsu:a1" } }),
  );
  const selfPage = { creator: { principal: "user:authsu:alice", agentId: "agent:authsu:a1" } };
  const siblingAgentPage = {
    creator: { principal: "user:authsu:alice", agentId: "agent:authsu:a2" },
  };
  const ownUserPage = { creator: { principal: "user:authsu:alice" } };
  const otherUserPage = { creator: { principal: "user:authsu:bob" } };

  // own_pages (default): create yes, edit self only, comment on everything else.
  const ownPagesProject = makeProject({ agentPolicy: presetToAgentPolicy("own_pages") });
  assert.equal(
    effectiveAgentCap(
      alicePerson,
      pageObject(makeProjectPage(ownPagesProject, ownUserPage), alicePerson.id),
    ),
    null,
  );
  assert.ok(
    decide(aliceAgent, NO_ACTOR_CHAIN, projectObject(ownPagesProject), now).capabilities.includes(
      "create_items",
    ),
  );
  assert.ok(
    decide(
      aliceAgent,
      NO_ACTOR_CHAIN,
      pageObject(makeProjectPage(ownPagesProject, selfPage), aliceAgent.id),
      now,
    ).capabilities.includes("edit"),
  );
  assert.deepEqual(
    decide(
      aliceAgent,
      NO_ACTOR_CHAIN,
      pageObject(makeProjectPage(ownPagesProject, siblingAgentPage), aliceAgent.id),
      now,
    ).capabilities,
    ["read", "comment"],
  );
  assert.deepEqual(
    decide(
      aliceAgent,
      NO_ACTOR_CHAIN,
      pageObject(makeProjectPage(ownPagesProject, ownUserPage), aliceAgent.id),
      now,
    ).capabilities,
    ["read", "comment"],
  );
  assert.deepEqual(
    decide(
      aliceAgent,
      NO_ACTOR_CHAIN,
      pageObject(makeProjectPage(ownPagesProject, otherUserPage), aliceAgent.id),
      now,
    ).capabilities,
    ["read", "comment"],
  );

  // user_pages: edit self and own_user, comment on other_agent and other_user.
  const userPagesProject = makeProject({ agentPolicy: presetToAgentPolicy("user_pages") });
  assert.ok(
    decide(
      aliceAgent,
      NO_ACTOR_CHAIN,
      pageObject(makeProjectPage(userPagesProject, ownUserPage), aliceAgent.id),
      now,
    ).capabilities.includes("edit"),
  );
  assert.deepEqual(
    decide(
      aliceAgent,
      NO_ACTOR_CHAIN,
      pageObject(makeProjectPage(userPagesProject, siblingAgentPage), aliceAgent.id),
      now,
    ).capabilities,
    ["read", "comment"],
  );
  assert.deepEqual(
    decide(
      aliceAgent,
      NO_ACTOR_CHAIN,
      pageObject(makeProjectPage(userPagesProject, otherUserPage), aliceAgent.id),
      now,
    ).capabilities,
    ["read", "comment"],
  );

  // comment preset: create disabled, comment on every Page.
  const commentProject = makeProject({ agentPolicy: presetToAgentPolicy("comment") });
  assert.ok(
    !decide(aliceAgent, NO_ACTOR_CHAIN, projectObject(commentProject), now).capabilities.includes(
      "create_items",
    ),
  );
  assert.deepEqual(
    decide(
      aliceAgent,
      NO_ACTOR_CHAIN,
      pageObject(makeProjectPage(commentProject, selfPage), aliceAgent.id),
      now,
    ).capabilities,
    ["read", "comment"],
  );

  // read preset: create disabled, read-only on every Page.
  const readProject = makeProject({ agentPolicy: presetToAgentPolicy("read") });
  assert.ok(
    !decide(aliceAgent, NO_ACTOR_CHAIN, projectObject(readProject), now).capabilities.includes(
      "create_items",
    ),
  );
  assert.deepEqual(
    decide(
      aliceAgent,
      NO_ACTOR_CHAIN,
      pageObject(makeProjectPage(readProject, selfPage), aliceAgent.id),
      now,
    ).capabilities,
    ["read"],
  );

  // edit preset: create enabled, edit every Page.
  const editProject = makeProject({ agentPolicy: presetToAgentPolicy("edit") });
  assert.ok(
    decide(aliceAgent, NO_ACTOR_CHAIN, projectObject(editProject), now).capabilities.includes(
      "create_items",
    ),
  );
  assert.ok(
    decide(
      aliceAgent,
      NO_ACTOR_CHAIN,
      pageObject(makeProjectPage(editProject, otherUserPage), aliceAgent.id),
      now,
    ).capabilities.includes("edit"),
  );

  // Explicit Page override "viewer" tightens even under edit preset and even for creating agent.
  const overridden = makeProjectPage(editProject, {
    ...selfPage,
    acl: { revision: 2, members: {}, agentRoleOverride: "viewer" },
  });
  assert.deepEqual(
    decide(aliceAgent, NO_ACTOR_CHAIN, pageObject(overridden, aliceAgent.id), now).capabilities,
    ["read"],
  );
  // Read-only credential ceiling still strips writes.
  const readOnlyAgent = principalOf(
    makeIdentity("user:authsu:alice", { canWrite: false, actor: { id: "agent:authsu:a1" } }),
  );
  assert.deepEqual(
    decide(
      readOnlyAgent,
      NO_ACTOR_CHAIN,
      pageObject(makeProjectPage(editProject, selfPage), readOnlyAgent.id),
      now,
    ).capabilities,
    ["read"],
  );
});

test("authsu gates individual sharing and standalone Page sharing while allowing legacy cleanup", async () => {
  const owner = makeIdentity("user:authsu:owner");
  const standalonePage = {
    pageId: "22222222-2222-4222-8222-222222222222",
    owner: owner.principal,
    deleted: false,
    acl: {
      revision: 1,
      members: {
        "user:authsu:legacy": { role: "editor", generation: 1 },
      },
      invites: {
        "inv-1": {
          id: "inv-1",
          email: "old@example.com",
          role: "viewer",
          namespace: ns,
          expiresAt: now + 60_000,
        },
      },
    },
  };

  for (const args of [
    { action: "invite", email: "new@example.com", role: "viewer" },
    {
      action: "grant_organization_member",
      organization_id: org.id,
      member_id: "m1",
      role: "viewer",
    },
    { action: "set_role", principal: "user:authsu:other", role: "editor" },
    { action: "set_domain_view", domain: "example.com", role: "viewer" },
  ]) {
    await assert.rejects(
      proposeSharingMutation(
        standalonePage,
        owner,
        { ...args, expected_revision: 1, nonce: `block-${args.action}` },
        now,
        authsuEnv,
        { isProject: true },
      ),
      (err) => err.status === 403 && err.code === "individual_sharing_disabled",
    );
  }

  await assert.rejects(
    proposeSharingMutation(
      standalonePage,
      owner,
      {
        action: "set_organization_access",
        organization_id: org.id,
        role: "editor",
        expected_revision: 1,
        nonce: "standalone-org",
      },
      now,
      authsuEnv,
      { isProject: false },
    ),
    (err) => err.status === 403 && err.code === "standalone_sharing_disabled",
  );

  const removedMember = await proposeSharingMutation(
    standalonePage,
    owner,
    {
      action: "set_role",
      principal: "user:authsu:legacy",
      role: null,
      expected_revision: 1,
      nonce: "cleanup-member",
    },
    now,
    authsuEnv,
    { isProject: true },
  );
  assert.equal(removedMember.metadata.acl.members["user:authsu:legacy"].role, "none");

  const revokedInvite = await proposeSharingMutation(
    removedMember.metadata,
    owner,
    {
      action: "revoke_invite",
      invite_id: "inv-1",
      expected_revision: 2,
      nonce: "cleanup-invite",
    },
    now,
    authsuEnv,
    { isProject: true },
  );
  assert.equal(revokedInvite.metadata.acl.invites["inv-1"], undefined);
});

test("set_agent_policy and set_agent_role_override enforce scope and support Reset", async () => {
  const owner = makeIdentity("user:authsu:owner");
  const projectRecord = { ...makeProject(), pageId: "prj_00000000-0000-4000-8000-000000000001" };

  const updatedProject = await proposeSharingMutation(
    projectRecord,
    owner,
    {
      action: "set_agent_policy",
      preset: "user_pages",
      expected_revision: 1,
      nonce: "proj-agent-user-pages",
    },
    now,
    authsuEnv,
    { isProject: true },
  );
  assert.deepEqual(updatedProject.metadata.acl.agentPolicy, presetToAgentPolicy("user_pages"));

  await assert.rejects(
    proposeSharingMutation(
      updatedProject.metadata,
      owner,
      {
        action: "set_agent_role_override",
        role: "viewer",
        expected_revision: 2,
        nonce: "proj-override-bad",
      },
      now,
      authsuEnv,
      { isProject: true },
    ),
    (err) => err.status === 400,
  );

  const page = makeProjectPage(updatedProject.metadata);
  const overridden = await proposeSharingMutation(
    page,
    owner,
    {
      action: "set_agent_role_override",
      role: "viewer",
      expected_revision: 1,
      nonce: "page-override-viewer",
    },
    now,
    authsuEnv,
    { isProject: false },
  );
  assert.equal(overridden.metadata.acl.agentRoleOverride, "viewer");

  const projection = await organizationSharing(overridden.metadata, owner, kiloEnv, now);
  assert.deepEqual(projection.agentPolicy, presetToAgentPolicy("user_pages"));
  assert.equal(projection.agentPolicyPreset, "user_pages");
  assert.equal(projection.agentRoleOverride, "viewer");

  const reset = await proposeSharingMutation(
    overridden.metadata,
    owner,
    {
      action: "set_agent_role_override",
      role: null,
      expected_revision: 2,
      nonce: "page-override-reset",
    },
    now,
    authsuEnv,
    { isProject: false },
  );
  assert.equal(reset.metadata.acl.agentRoleOverride, undefined);
});

test("org-space-index stays isolated from upstream CATALOG_MIGRATIONS and supports immediate sync + paginated backfill", async () => {
  // Upstream CATALOG_MIGRATIONS must stay clean of fork-only v11 columns.
  assert.equal(
    CATALOG_MIGRATIONS.find((entry) => entry.name === "spaces_org_audience"),
    undefined,
  );
  assert.equal(ORG_SPACES_MIGRATIONS.length, 1);
  assert.equal(ORG_SPACES_MIGRATIONS[0].name, "pages_org_spaces");

  const db = new SqliteD1(":memory:");
  await migrateCatalogIndex(db);
  await migrateOrgSpacesIndex(db);

  // Immediate upsert when shared, immediate removal when restricted/deleted.
  assert.equal(
    await syncOrgSpaceIndex(
      { DB: db },
      {
        space_id: "prj_1",
        owner: "user:authsu:alice",
        updated_at: "2026-12-27T01:00:00.000Z",
        acl: { organizationAccess: { ...org, role: "editor" } },
      },
    ),
    "indexed",
  );
  const bobCandidates = await orgSpaceCandidates(
    { DB: db },
    [{ namespace: org.namespace, key: org.id }],
    "user:authsu:bob",
  );
  assert.deepEqual(
    bobCandidates.map((r) => r.space_id),
    ["prj_1"],
  );
  // Owner's own Project is excluded from org candidates.
  const aliceCandidates = await orgSpaceCandidates(
    { DB: db },
    [{ namespace: org.namespace, key: org.id }],
    "user:authsu:alice",
  );
  assert.deepEqual(aliceCandidates, []);

  // Restricting removes it immediately.
  assert.equal(
    await syncOrgSpaceIndex(
      { DB: db },
      {
        space_id: "prj_1",
        owner: "user:authsu:alice",
        updated_at: "2026-12-27T02:00:00.000Z",
        acl: {},
      },
    ),
    "removed",
  );
  assert.deepEqual(
    await orgSpaceCandidates(
      { DB: db },
      [{ namespace: org.namespace, key: org.id }],
      "user:authsu:bob",
    ),
    [],
  );

  // Paginated backfill scans pre-existing Projects in pages_catalog_spaces.
  await db
    .prepare(
      `INSERT INTO pages_catalog_spaces (space_id, owner, title, title_search, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      "prj_a",
      "user:authsu:alice",
      "A",
      "a",
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
      "prj_b",
      "user:authsu:alice",
      "B",
      "b",
      "2026-01-02T00:00:00.000Z",
      "2026-01-02T00:00:00.000Z",
      "prj_c",
      "user:authsu:carol",
      "C",
      "c",
      "2026-01-03T00:00:00.000Z",
      "2026-01-03T00:00:00.000Z",
    )
    .run();

  const records = new Map([
    [
      "prj_a",
      {
        space_id: "prj_a",
        owner: "user:authsu:alice",
        updated_at: "2026-01-01T00:00:00.000Z",
        acl: { organizationAccess: { ...org, role: "editor" } },
      },
    ],
    [
      "prj_b",
      {
        space_id: "prj_b",
        owner: "user:authsu:alice",
        updated_at: "2026-01-02T00:00:00.000Z",
        acl: {},
      },
    ],
    [
      "prj_c",
      {
        space_id: "prj_c",
        owner: "user:authsu:carol",
        updated_at: "2026-01-03T00:00:00.000Z",
        acl: { organizationAccess: { ...org, role: "viewer" } },
      },
    ],
  ]);
  const backfillEnv = {
    DB: db,
    PROJECTS: {
      getByName(id) {
        return {
          async fetch(req) {
            assert.equal(new URL(req.url).pathname, "/internal/space/sync-org-index");
            const status = await syncOrgSpaceIndex({ DB: db }, records.get(id), id);
            return Response.json({ ok: true, space_id: id, status });
          },
        };
      },
    },
  };

  const page1 = await backfillOrgSpaces(backfillEnv, { limit: 2 });
  assert.equal(page1.scanned, 2);
  assert.equal(page1.indexed, 1);
  assert.equal(page1.removed, 1);
  assert.equal(page1.next_cursor, "prj_b");

  const page2 = await backfillOrgSpaces(backfillEnv, { cursor: page1.next_cursor, limit: 2 });
  assert.equal(page2.scanned, 1);
  assert.equal(page2.indexed, 1);
  assert.equal(page2.next_cursor, null);

  const afterBackfill = await orgSpaceCandidates(
    { DB: db },
    [{ namespace: org.namespace, key: org.id }],
    "user:authsu:bob",
  );
  assert.deepEqual(
    afterBackfill.map((r) => r.space_id),
    ["prj_c", "prj_a"],
  );
});

test("standalone Pages stay uncapped and hide Project default in organizationSharing", async () => {
  const db = new SqliteD1(":memory:");
  const envWithDb = { ...authsuEnv, DB: db };
  const standalone = {
    pageId: "page-standalone",
    owner: "user:authsu:alice",
    acl: { revision: 0, members: {}, invites: {} },
  };
  const ownerIdentity = makeIdentity("user:authsu:alice", {
    organizations: [{ ...org, expiresAt: now + 60_000 }],
  });
  await recordOrganizationMemberships(envWithDb, ownerIdentity.principal, [org], now);
  const sharing = await organizationSharing(standalone, ownerIdentity, envWithDb, now);
  assert.equal(sharing.agentPolicy, undefined);
  assert.equal(sharing.agentPolicyPreset, undefined);
  assert.deepEqual(sharing.organizationOptions, []);

  // Project sharing DOES expose agentPolicy and organizationOptions.
  const projectSharing = await organizationSharing(
    { owner: "user:authsu:alice", acl: { revision: 0, members: {} } },
    ownerIdentity,
    envWithDb,
    now,
    { isProject: true },
  );
  assert.equal(projectSharing.agentPolicyPreset, "own_pages");
  assert.deepEqual(projectSharing.organizationOptions, [{ id: org.id, name: org.name }]);
});

test("pageAccess clamps agent role to effective cap, restrictAccessDuringCommit intersects agentRoleOverride, listingProject carries agentPolicy, and requireCreateItems returns 403 for org members/agents", () => {
  const ownPages = presetToAgentPolicy("own_pages");
  const readOnly = presetToAgentPolicy("read");
  const metadata = {
    pageId: "page-1",
    owner: "user:authsu:alice",
    creator: { principal: "user:authsu:alice" },
    acl: { revision: 1, members: {}, invites: {} },
    projectAccess: {
      ...projectObject({
        space_id: "prj_1",
        owner: "user:authsu:alice",
        acl: {
          revision: 1,
          members: {},
          organizationAccess: { ...org, role: "editor" },
          agentPolicy: ownPages,
        },
      }),
      valid_until: now + 60_000,
    },
  };
  const ownerAgent = makeIdentity("user:authsu:alice", {
    actor: { id: "agent:authsu:a1" },
    organizations: [{ ...org, expiresAt: now + 60_000 }],
  });
  const access = pageAccess(metadata, ownerAgent, { now });
  // Owner's agent on human-authored Page under own_pages is capped to commenter,
  // NOT owner (prevents resolving others' threads or deleting the Page).
  assert.equal(access.role, "commenter");
  assert.equal(access.canRead, true);
  assert.equal(access.canComment, true);
  assert.equal(access.canWrite, false);
  assert.equal(access.canDelete, false);

  // restrictAccessDuringCommit keeps the stricter agentRoleOverride during commit.
  const restricted = restrictAccessDuringCommit(
    { ...metadata, acl: { revision: 1, members: {}, invites: {}, agentRoleOverride: "editor" } },
    { ...metadata, acl: { revision: 2, members: {}, invites: {}, agentRoleOverride: "viewer" } },
  );
  assert.equal(restricted.acl.agentRoleOverride, "viewer");

  // listingProject propagates agent_policy to batched Page listings.
  const listed = listingProject(
    {
      ...metadata.projectAccess,
      valid_until: Date.now() + 60_000,
      scan: "scan-1",
    },
    "user:authsu:bob",
  );
  assert.deepEqual(listed?.agentPolicy, ownPages);

  // Org member agent blocked by agentPolicy.create === false gets 403 (not 404).
  const readOnlyProject = {
    space_id: "prj_read",
    owner: "user:authsu:alice",
    acl: {
      revision: 1,
      members: {},
      organizationAccess: { ...org, role: "editor" },
      agentPolicy: readOnly,
    },
  };
  const bobAgent = makeIdentity("user:authsu:bob", {
    actor: { id: "agent:authsu:b1" },
    organizations: [{ ...org, expiresAt: now + 60_000 }],
  });
  const createDec = createItemsDecision(readOnlyProject, bobAgent, now);
  assert.equal(createDec.allowed, false);
  assert.equal(createDec.readable, true);
  assert.throws(
    () => requireCreateItems(readOnlyProject, bobAgent, () => new Error("should_not_be_404"), now),
    (err) => err?.status === 403 && err?.code === "project_create_forbidden",
  );
});

test("end-to-end authsu: pages:policy scope separation, uniform agent ACL enforcement (no owner-agent bypass), and instant org discovery", async (t) => {
  const origin = "https://pages.example.invalid";
  const authsu = await startLocalAuthsu({ appOrigin: origin, appClientSecret: APP_CLIENT_SECRET });
  t.after(() => authsu.close());

  const orgId = "org-e2e";
  const alice = { id: "alice", name: "Alice", email: "alice@example.invalid", orgId };
  const bob = { id: "bob", name: "Bob", email: "bob@example.invalid", orgId };

  const aliceStandardAgent = authsu.appToken(alice, {
    agentId: "agent-alice-1",
    scope: "pages:read pages:write",
  }).token;
  const aliceSiblingAgent = authsu.appToken(alice, {
    agentId: "agent-alice-2",
    scope: "pages:read pages:write",
  }).token;
  const aliceShareOnlyAgent = authsu.appToken(alice, {
    agentId: "agent-alice-1",
    scope: "pages:read pages:write pages:share",
  }).token;
  const alicePolicyAgent = authsu.appToken(alice, {
    agentId: "agent-alice-1",
    scope: "pages:read pages:write pages:policy",
  }).token;
  const bobAgent = authsu.appToken(bob, {
    agentId: "agent-bob-1",
    scope: "pages:read pages:write",
  }).token;

  const w = await world(t, {
    authsu: {
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
      NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
      PAGES_AUTHSU_URL: authsu.origin,
      PAGES_AUTHSU_CLIENT_SECRET: APP_CLIENT_SECRET,
      NOTEBOOK_CLOUD_APP_SESSION_SECRET: "authsu-e2e-session-secret-".repeat(3),
    },
  });

  const callAs = async (token, operation, args = {}) => {
    const response = await worker.fetch(
      new Request(`${origin}/api/tools`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-pages-driver": "Simplified Sharing E2E",
        },
        body: JSON.stringify({ operation, arguments: args }),
      }),
      w.env,
    );
    return { status: response.status, body: await response.json() };
  };

  // 1. Alice's agent creates a Project (defaults to org-shared + own_pages policy).
  const createdProject = await callAs(aliceStandardAgent, "create_project", {
    title: "Team Roadmap",
    nonce: w.key(),
  });
  assert.equal(createdProject.status, 200, JSON.stringify(createdProject.body));
  const projectId = createdProject.body.project_id;

  // 2. Bob's agent sees Alice's org-shared Project IMMEDIATELY without Alice calling list_projects!
  const bobProjects = await callAs(bobAgent, "list_projects", {});
  assert.equal(bobProjects.status, 200, JSON.stringify(bobProjects.body));
  assert.ok(
    bobProjects.body.projects.some((p) => p.project_id === projectId),
    `expected Bob to discover ${projectId} immediately, got ${JSON.stringify(bobProjects.body.projects)}`,
  );

  // 3. Alice's agent-1 creates a Page inside the Project.
  const pageInProject = await callAs(aliceStandardAgent, "create_page", {
    title: "Agent 1 Draft",
    project_id: projectId,
    markdown: "Initial draft text.",
    nonce: w.key(),
  });
  assert.equal(pageInProject.status, 200, JSON.stringify(pageInProject.body));
  const pageId = pageInProject.body.page_id;
  const pageRevision = pageInProject.body.revision;

  // 4. Owner's OTHER agent (agent-alice-2) does NOT bypass own_pages on agent-alice-1's Page:
  //    - cannot edit_page (403)
  //    - cannot delete_page (403)
  //    - cannot move_page out of Project (403)
  //    - CAN read_page and comment!
  const siblingEdit = await callAs(aliceSiblingAgent, "edit_page", {
    page_id: pageId,
    revision: pageRevision,
    nonce: w.key(),
    operations: [{ op: "insert_markdown", markdown: "Unauthorized sibling edit" }],
  });
  assert.equal(siblingEdit.status, 403, JSON.stringify(siblingEdit.body));

  const siblingDelete = await callAs(aliceSiblingAgent, "delete_page", {
    page_id: pageId,
    nonce: w.key(),
  });
  assert.equal(siblingDelete.status, 403, JSON.stringify(siblingDelete.body));

  const siblingMove = await callAs(aliceSiblingAgent, "move_page", {
    page_id: pageId,
    project_id: null,
    nonce: w.key(),
  });
  assert.equal(siblingMove.status, 403, JSON.stringify(siblingMove.body));

  // 5. Scope separation:
  //    - pages:share-only agent CANNOT call set_agent_policy or set_agent_role_override (403 oauth_insufficient_scope)
  const shareTriedPolicy = await callAs(aliceShareOnlyAgent, "manage_project_access", {
    project_id: projectId,
    action: "set_agent_policy",
    preset: "read",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(shareTriedPolicy.status, 403, JSON.stringify(shareTriedPolicy.body));
  assert.equal(shareTriedPolicy.body.code, "oauth_insufficient_scope");

  const shareTriedOverride = await callAs(aliceShareOnlyAgent, "manage_page_access", {
    page_id: pageId,
    action: "set_agent_role_override",
    role: "editor",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(shareTriedOverride.status, 403, JSON.stringify(shareTriedOverride.body));
  assert.equal(shareTriedOverride.body.code, "oauth_insufficient_scope");

  //    - pages:policy agent CAN inspect get_project_access and set_agent_policy,
  //      and CANNOT call set_organization_access (403 oauth_insufficient_scope)
  const policyRead = await callAs(alicePolicyAgent, "get_project_access", {
    project_id: projectId,
  });
  assert.equal(policyRead.status, 200, JSON.stringify(policyRead.body));
  assert.equal(policyRead.body.agentPolicyPreset, "own_pages");

  const policyTriedShare = await callAs(alicePolicyAgent, "manage_project_access", {
    project_id: projectId,
    action: "set_organization_access",
    organization_id: null,
    expected_revision: policyRead.body.revision,
    nonce: w.key(),
  });
  assert.equal(policyTriedShare.status, 403, JSON.stringify(policyTriedShare.body));
  assert.equal(policyTriedShare.body.code, "oauth_insufficient_scope");

  //    - pages:policy agent sets Project policy to `read` (create: false, all buckets viewer)
  const setReadPolicy = await callAs(alicePolicyAgent, "manage_project_access", {
    project_id: projectId,
    action: "set_agent_policy",
    preset: "read",
    expected_revision: policyRead.body.revision,
    nonce: w.key(),
  });
  assert.equal(setReadPolicy.status, 200, JSON.stringify(setReadPolicy.body));

  // 6. Under `read` policy, EVEN the owner's own agent cannot create_page in the Project
  //    (neither directly via project_id nor nested via parent_id), nor edit its own Page!
  const blockedCreateByProject = await callAs(aliceStandardAgent, "create_page", {
    title: "Blocked Direct Child",
    project_id: projectId,
    nonce: w.key(),
  });
  assert.equal(blockedCreateByProject.status, 403, JSON.stringify(blockedCreateByProject.body));
  assert.equal(blockedCreateByProject.body.code, "project_create_forbidden");

  const blockedCreateByParent = await callAs(aliceStandardAgent, "create_page", {
    title: "Blocked Nested Child",
    parent_id: pageId,
    nonce: w.key(),
  });
  assert.equal(blockedCreateByParent.status, 403, JSON.stringify(blockedCreateByParent.body));
  assert.equal(blockedCreateByParent.body.code, "project_create_forbidden");

  // 7. Page access read by owner reports the Project's actual `read` policy (not stale default!).
  const pageAccessRead = await callAs(alicePolicyAgent, "get_page_access", {
    page_id: pageId,
  });
  assert.equal(pageAccessRead.status, 200, JSON.stringify(pageAccessRead.body));
  assert.equal(pageAccessRead.body.agentPolicyPreset, "read");

  // 8. Standalone Page access read hides Project default.
  const standalone = await callAs(aliceStandardAgent, "create_page", {
    title: "Private Note",
    nonce: w.key(),
  });
  assert.equal(standalone.status, 200, JSON.stringify(standalone.body));
  const standaloneAccess = await callAs(alicePolicyAgent, "get_page_access", {
    page_id: standalone.body.page_id,
  });
  assert.equal(standaloneAccess.status, 200, JSON.stringify(standaloneAccess.body));
  assert.equal(standaloneAccess.body.agentPolicy, undefined);
  assert.equal(standaloneAccess.body.agentPolicyPreset, undefined);
  assert.deepEqual(standaloneAccess.body.organizationOptions, []);

  // 9. Explicit visibility:"organization" without an org lease fails with 403 organization_proof_required.
  const noOrgPerson = { id: "solo", name: "Solo", email: "solo@example.invalid" };
  const soloToken = authsu.appToken(noOrgPerson, {
    agentId: "agent-solo",
    scope: "pages:read pages:write",
  }).token;
  const blockedOrgCreate = await callAs(soloToken, "create_project", {
    title: "Impossible Org Project",
    visibility: "organization",
    nonce: w.key(),
  });
  assert.equal(blockedOrgCreate.status, 403, JSON.stringify(blockedOrgCreate.body));
  assert.equal(blockedOrgCreate.body.code, "organization_proof_required");
});
