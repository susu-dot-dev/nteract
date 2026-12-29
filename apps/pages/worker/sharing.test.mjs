import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { pageAccess, restrictAccessDuringCommit } from "./access.ts";
import { proposeSharingMutation, sharingProjection } from "./sharing.ts";
import { recordOrganizationMemberships, resetMembershipCache } from "./organization-memberships.ts";

const now = Date.now();
const namespace = "user:authsu";
const org = { id: "org-acme", name: "Acme", namespace, expiresAt: now + 60_000 };
const owner = {
  principal: `${namespace}:owner`,
  namespace,
  displayName: "Owner",
  canWrite: true,
  expiresAt: now + 60_000,
  organizations: [org],
};
const editor = {
  ...owner,
  principal: `${namespace}:editor`,
  displayName: "Editor",
};
const base = { owner: owner.principal, ownerName: "Owner", deleted: false };
const orgShareArgs = {
  action: "set_organization_access",
  organization_id: org.id,
  role: "editor",
  expected_revision: 0,
  nonce: "org-share-1",
};

async function orgEnv(t) {
  resetMembershipCache();
  const env = { DB: sqliteD1(t).open(), PAGES_AUTHSU_URL: "https://auth.example.org" };
  await recordOrganizationMemberships(env, owner.principal, [{ id: org.id, name: org.name }], now);
  return env;
}

test("retired individual actions are unknown; Project org sharing enforces owner, revision, replay and conflict", async (t) => {
  const env = await orgEnv(t);
  for (const args of [
    {
      action: "invite",
      email: "editor@example.com",
      role: "editor",
      expected_revision: 0,
      nonce: "inv-1",
    },
    {
      action: "set_role",
      principal: editor.principal,
      role: "editor",
      expected_revision: 0,
      nonce: "role-1",
    },
    {
      action: "set_role",
      principal: editor.principal,
      role: null,
      expected_revision: 0,
      nonce: "role-remove-1",
    },
    { action: "revoke_invite", invite_id: "inv-1", expected_revision: 0, nonce: "revoke-1" },
  ]) {
    await assert.rejects(
      proposeSharingMutation(base, owner, args, now, env, { isProject: true }),
      (error) => error.status === 400 && error.message === "Unknown sharing action",
    );
  }
  await assert.rejects(
    proposeSharingMutation(base, owner, orgShareArgs, now, env, { isProject: false }),
    (error) => error.status === 403 && error.code === "standalone_sharing_disabled",
  );
  await assert.rejects(
    proposeSharingMutation(base, editor, orgShareArgs, now, env, { isProject: true }),
    /Only the owner/,
  );
  await assert.rejects(
    proposeSharingMutation(base, { ...owner, canWrite: false }, orgShareArgs, now, env, {
      isProject: true,
    }),
    /Only the owner/,
  );

  const result = await proposeSharingMutation(base, owner, orgShareArgs, now, env, {
    isProject: true,
  });
  assert.equal(result.metadata.acl.revision, 1);
  assert.equal(result.metadata.acl.organizationAccess.id, org.id);
  assert.equal(result.metadata.acl.organizationAccess.role, "editor");
  await assert.rejects(
    proposeSharingMutation(
      result.metadata,
      owner,
      { ...orgShareArgs, nonce: "org-share-2" },
      now,
      env,
      { isProject: true },
    ),
    /Sharing changed/,
  );
  assert.equal(
    (
      await proposeSharingMutation(result.metadata, owner, orgShareArgs, now, env, {
        isProject: true,
      })
    ).replay,
    true,
  );
  await assert.rejects(
    proposeSharingMutation(result.metadata, owner, { ...orgShareArgs, role: "viewer" }, now, env, {
      isProject: true,
    }),
    /different request/,
  );
});

test("stored direct members retain access and are visible only to the owner", async (t) => {
  const env = await orgEnv(t);
  const withLegacy = {
    ...base,
    acl: {
      revision: 1,
      members: {
        [editor.principal]: { role: "editor", generation: 1, changedAtRevision: 1 },
      },
      invites: {
        "inv-1": {
          id: "inv-1",
          email: "editor@example.com",
          namespace,
          role: "viewer",
          expiresAt: now + 60_000,
        },
      },
    },
  };
  assert.equal((await sharingProjection(withLegacy, editor)).access.canWrite, true);
  assert.equal(
    (await sharingProjection(withLegacy, { ...editor, canWrite: false })).access.canWrite,
    false,
  );
  assert.equal((await sharingProjection(withLegacy, editor)).members, undefined);
  const projection = await sharingProjection(withLegacy, owner, env, now);
  assert.equal(projection.members[0].principal, editor.principal);
  assert.equal(projection.invites[0].id, "inv-1");
});

test("a pending host commit exposes only the intersection of old and new grants", async () => {
  const granted = {
    ...base,
    acl: {
      revision: 1,
      members: {
        [editor.principal]: { role: "editor", generation: 1, changedAtRevision: 1 },
      },
      invites: {},
    },
  };
  assert.equal(pageAccess(restrictAccessDuringCommit(base, granted), editor).canRead, false);
  const removed = {
    ...granted,
    acl: {
      ...granted.acl,
      revision: 2,
      members: {
        [editor.principal]: { role: "none", generation: 2, changedAtRevision: 2 },
      },
    },
  };
  assert.equal(pageAccess(restrictAccessDuringCommit(granted, removed), editor).canRead, false);
  assert.equal(
    pageAccess(restrictAccessDuringCommit(granted, removed), owner).canManageAccess,
    true,
  );
});

test("a full sharing receipt window cannot block revocation or replay an evicted request", async (t) => {
  const env = await orgEnv(t);
  let metadata = base;
  const first = {
    action: "set_organization_access",
    organization_id: org.id,
    role: "viewer",
    expected_revision: 0,
    nonce: "window-first",
  };
  metadata = (await proposeSharingMutation(metadata, owner, first, now, env, { isProject: true }))
    .metadata;
  for (let i = 0; i < 256; i++)
    metadata = (
      await proposeSharingMutation(
        metadata,
        owner,
        {
          action: "set_organization_access",
          organization_id: org.id,
          role: i % 2 ? "viewer" : "editor",
          expected_revision: metadata.acl.revision,
          nonce: `window-change-${i}`,
        },
        now,
        env,
        { isProject: true },
      )
    ).metadata;
  const removal = {
    action: "set_organization_access",
    organization_id: null,
    expected_revision: metadata.acl.revision,
    nonce: "window-remove",
  };
  const removed = await proposeSharingMutation(metadata, owner, removal, now, env, {
    isProject: true,
  });
  assert.equal(removed.metadata.acl.organizationAccess, null);
  assert.equal(Object.keys(removed.metadata.acl.receipts).length, 256);
  assert.equal(
    (await proposeSharingMutation(removed.metadata, owner, removal, now, env, { isProject: true }))
      .replay,
    true,
  );
  await assert.rejects(
    proposeSharingMutation(removed.metadata, owner, first, now, env, { isProject: true }),
    /Sharing changed/,
  );
});

test("receipt retention follows revisions even with numeric idempotency keys", async (t) => {
  const env = await orgEnv(t);
  let metadata = {
    ...base,
    acl: {
      revision: 300,
      members: {},
      invites: {
        expired: {
          id: "expired",
          email: "stale@example.com",
          role: "viewer",
          namespace,
          expiresAt: now - 1,
        },
      },
      receipts: Object.fromEntries(
        Array.from({ length: 256 }, (_, i) => [
          `old-receipt-${i}`,
          { fingerprint: "old", receipt: { revision: i } },
        ]),
      ),
    },
  };
  const action = {
    action: "set_organization_access",
    organization_id: org.id,
    role: "editor",
    expected_revision: 300,
    nonce: "12345678",
  };
  const result = await proposeSharingMutation(metadata, owner, action, now, env, {
    isProject: true,
  });
  assert.equal(result.receipt.revision, 301);
  assert.equal(result.metadata.acl.receipts["old-receipt-0"], undefined);
  assert.equal(result.metadata.acl.invites.expired, undefined);
  assert.equal(
    (await proposeSharingMutation(result.metadata, owner, action, now, env, { isProject: true }))
      .replay,
    true,
  );
});

test("authsu owners see that email invitations cannot be claimed", async (t) => {
  const env = { DB: sqliteD1(t).open(), PAGES_AUTHSU_URL: "https://auth.example.org" };
  const projection = await sharingProjection(base, owner, env);
  assert.equal(projection.emailInvitationsClaimable, false);
});

test("non-owner org_admin cannot switch a Project's organization_id to another org", async (t) => {
  resetMembershipCache();
  const env = { DB: sqliteD1(t).open(), PAGES_AUTHSU_URL: "https://auth.example.org" };
  const otherOrg = { id: "org-other", name: "Other", namespace };
  const orgAdmin = {
    principal: `${namespace}:admin`,
    namespace,
    expiresAt: now + 60_000,
    canWrite: true,
    organizations: [
      { ...org, role: "admin", expiresAt: now + 60_000 },
      { ...otherOrg, role: "admin", expiresAt: now + 60_000 },
    ],
  };
  await recordOrganizationMemberships(
    env,
    orgAdmin.principal,
    [
      { id: org.id, name: org.name },
      { id: otherOrg.id, name: otherOrg.name },
    ],
    now,
  );
  const shared = {
    ...base,
    acl: {
      revision: 1,
      members: {},
      organizationAccess: { ...org, role: "editor" },
    },
  };
  await assert.rejects(
    proposeSharingMutation(
      shared,
      orgAdmin,
      {
        action: "set_organization_access",
        organization_id: otherOrg.id,
        role: "viewer",
        expected_revision: 1,
        nonce: "switch-org-denied",
      },
      now,
      env,
      { isProject: true },
    ),
    { status: 403, message: "Only the Project owner can change the shared organization" },
  );
  const updated = await proposeSharingMutation(
    shared,
    orgAdmin,
    {
      action: "set_organization_access",
      organization_id: org.id,
      role: "viewer",
      expected_revision: 1,
      nonce: "same-org-allowed",
    },
    now,
    env,
    { isProject: true },
  );
  assert.equal(updated.metadata.acl.organizationAccess.role, "viewer");
  const unshared = await proposeSharingMutation(
    updated.metadata,
    orgAdmin,
    {
      action: "set_organization_access",
      organization_id: null,
      expected_revision: 2,
      nonce: "unshare-allowed",
    },
    now,
    env,
    { isProject: true },
  );
  assert.equal(unshared.metadata.acl.organizationAccess, null);
});
