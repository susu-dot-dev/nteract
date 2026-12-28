import assert from "node:assert/strict";
import { test } from "node:test";
import { deliverProjectHint } from "./catalog-recipients.ts";
import { world } from "./projects-fixture.mjs";
import { publicProjectAccess, projectContentMarkdown } from "./spaces.ts";

const org = Object.freeze({ id: "org-shared", name: "Shared Org" });

test("retired individual access mutations are rejected at the tool and Project host boundaries", async (t) => {
  const w = await world(t);
  const project = await w.createProject("Private", { visibility: "private" });
  const page = (await w.createPage({ project_id: project.project_id })).body;
  for (const [action, fields] of [
    ["invite", { email: "member@example.invalid", role: "viewer" }],
    ["set_role", { principal: w.member, role: "viewer" }],
    ["revoke_invite", { invite_id: "old-invite" }],
  ]) {
    for (const [operation, selector] of [
      ["manage_project_access", { project_id: project.project_id }],
      ["manage_page_access", { page_id: page.page_id }],
    ]) {
      const result = await w.call("owner", operation, {
        ...selector,
        action,
        ...fields,
        expected_revision: 0,
        nonce: w.key(),
      });
      assert.equal(result.status, 400, `${operation} ${action}`);
      assert.equal(result.body.code, "invalid_arguments", `${operation} ${action}`);
    }
    const response = await w.projects.get(project.project_id).fetch(
      new Request("https://pages.invalid/internal/space/access", {
        method: "POST",
        headers: {
          authorization: `Bearer ${w.auth.token({ scopes: ["pages:read", "pages:write", "pages:share"] })}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          space_id: project.project_id,
          action,
          expected_revision: 0,
          nonce: w.key(),
        }),
      }),
    );
    assert.equal(response.status, 400, `Project host ${action}`);
  }
  assert.equal(
    (await w.call("member", "get_project", { project_id: project.project_id })).status,
    404,
  );
  assert.equal((await w.call("member", "read_page", { page_id: page.page_id })).status, 403);
  assert.equal(
    (await w.call("owner", "get_project_access", { project_id: project.project_id })).body.revision,
    0,
  );
});

for (const cleared of [false, true]) {
  test(`an older Project resolution cannot undo a real owner revocation${cleared ? " after access clears" : ""}`, async (t) => {
    const w = await world(t, { organizations: { owner: [org], member: [org] } });
    const project = await w.createProject("Fenced", { visibility: "private" });
    const child = (await w.createPage({ title: "Child", project_id: project.project_id })).body;
    const change = (organization_id, role, expected_revision) =>
      w.call("owner", "manage_project_access", {
        project_id: project.project_id,
        action: "set_organization_access",
        organization_id,
        ...(role !== undefined && { role }),
        expected_revision,
        nonce: w.key(),
      });
    assert.equal((await change(org.id, "editor", 0)).status, 200);
    assert.equal((await w.call("member", "read_page", { page_id: child.page_id })).status, 200);
    const page = w.page(child.page_id);
    let release, reached;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const entered = new Promise((resolve) => {
      reached = resolve;
    });
    const get = w.env.PROJECTS.getByName.bind(w.env.PROJECTS);
    let delay = true;
    t.mock.method(w.env.PROJECTS, "getByName", (id) => ({
      fetch: async (request) => {
        const response = await get(id).fetch(request);
        if (delay && new URL(request.url).pathname === "/internal/space/policy") {
          delay = false;
          reached();
          await gate;
        }
        return response;
      },
    }));
    const request = new Request("https://pages.invalid/api/sync", {
      headers: { authorization: `Bearer ${w.auth.token({ userId: "member-user" })}` },
    });
    const old = page.identify(request);
    await entered;
    assert.equal((await change(null, undefined, 1)).status, 200);
    const identity = await page.identify(request);
    assert.equal(page.projectAccess.revision, 2, "actual Project owner ACL revision");
    assert.throws(() => page.policy.account(identity));
    if (cleared) {
      // The Project answers that it is gone: a settled answer, so access
      // clears for every caller. A failed read would leave it as it was.
      t.mock.method(w.env.PROJECTS, "getByName", () => ({
        fetch: async () => Response.json({ error: "Project not found" }, { status: 404 }),
      }));
      await page.identify(request);
      assert.equal(page.projectAccess, null);
    }
    release();
    await old;
    assert.throws(() => page.policy.account(identity), "stale editor must not revive");
    if (!cleared) assert.equal(page.projectAccess.revision, 2);
  });
}

test("a lower revision in a newly resolved Project replaces the old placement", async (t) => {
  const w = await world(t);
  const older = await w.createProject("Old placement");
  const newer = await w.createProject("New placement");
  const child = (await w.createPage({ title: "Moving", project_id: older.project_id })).body;
  const page = w.page(child.page_id);
  const request = new Request("https://pages.invalid/api/sync", {
    headers: { authorization: `Bearer ${w.auth.token({ userId: "member-user" })}` },
  });
  // These revisions are emitted by real Project owners, not Page ACL counters.
  const oldStorage = w.projects.get(older.project_id).ctx.storage;
  const old = await oldStorage.get("space/record");
  await oldStorage.put("space/record", { ...old, acl: { ...old.acl, revision: 20 } });
  await page.identify(request);
  assert.equal(page.projectAccess.revision, 20);
  const moved = await w.call("owner", "move_page", {
    page_id: child.page_id,
    project_id: newer.project_id,
    nonce: crypto.randomUUID(),
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  await page.identify(request);
  assert.equal(page.projectAccess.id, newer.project_id);
  assert.equal(page.projectAccess.revision, 0);
});

test("beside a shared Project, one of the caller's own still carries its count", async (t) => {
  const w = await world(t, { organizations: { owner: [org], member: [org] } });
  const project = await w.createProject("Shared", { visibility: "private" });
  const granted = await w.call("owner", "manage_project_access", {
    project_id: project.project_id,
    action: "set_organization_access",
    organization_id: org.id,
    role: "editor",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
  const own = (
    await w.call("member", "create_project", {
      title: "Mine",
      visibility: "private",
      nonce: w.key(),
    })
  ).body;
  const both = (await w.call("member", "list_projects")).body.projects;
  assert.deepEqual(Object.fromEntries(both.map((entry) => [entry.project_id, entry.page_count])), {
    [project.project_id]: undefined,
    [own.project_id]: 0,
  });
});

test("membership discovery, inherited Pages, revocation, and owner-only sharing and moves", async (t) => {
  const w = await world(t, { organizations: { owner: [org], member: [org] } });
  const project = await w.createProject("Shared", { visibility: "private" });
  const child = (await w.createPage({ title: "Child", project_id: project.project_id })).body;
  const args = {
    project_id: project.project_id,
    action: "set_organization_access",
    organization_id: org.id,
    role: "editor",
    expected_revision: 0,
    nonce: w.key(),
  };
  const granted = await w.call("owner", "manage_project_access", args);
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
  assert.deepEqual((await w.call("owner", "manage_project_access", args)).body, granted.body);
  assert.equal(
    (await w.call("member", "get_project", { project_id: project.project_id })).body.role,
    "editor",
  );
  const [shared] = (await w.call("member", "list_projects")).body.projects;
  assert.equal(shared.project_id, project.project_id);
  assert.equal("page_count" in shared, false, "only the owner's listing counts its Pages");
  const pages = await w.call("member", "list_pages", { project_id: project.project_id });
  assert.equal(pages.status, 200, JSON.stringify(pages.body));
  assert.ok(pages.body.pages.some((page) => page.page_id === child.page_id));
  assert.equal((await w.call("member", "read_page", { page_id: child.page_id })).status, 200);
  const nested = (await w.createPage({ title: "Nested", parent_id: child.page_id })).body;
  assert.equal((await w.call("member", "read_page", { page_id: nested.page_id })).status, 200);
  // An editor adds Pages (project-editor-create.test.mjs); the owner owns them.
  const added = await w.createPage({ title: "Added", project_id: project.project_id }, "member");
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(w.page(added.body.page_id).metadata.owner, w.owner);
  assert.equal(
    (
      await w.call("member", "manage_project_access", {
        ...args,
        nonce: w.key(),
        expected_revision: 1,
      })
    ).status,
    403,
  );
  const within = await w.call("owner", "move_page", {
    page_id: nested.page_id,
    project_id: project.project_id,
    nonce: crypto.randomUUID(),
  });
  assert.equal(within.status, 200, JSON.stringify(within.body));
  // Owner can move a Page out of a shared Project to another owned Project or Your items.
  const privateProject = await w.createProject("Private", { visibility: "private" });
  const movedAcross = await w.asPerson("owner", "move_page", {
    page_id: nested.page_id,
    project_id: privateProject.project_id,
    nonce: crypto.randomUUID(),
  });
  assert.equal(movedAcross.status, 200, JSON.stringify(movedAcross.body));
  assert.equal((await w.call("member", "read_page", { page_id: nested.page_id })).status, 403);
  const movedOut = await w.asPerson("owner", "move_page", {
    page_id: added.body.page_id,
    project_id: null,
    nonce: crypto.randomUUID(),
  });
  assert.equal(movedOut.status, 200, JSON.stringify(movedOut.body));
  assert.equal((await w.call("member", "read_page", { page_id: added.body.page_id })).status, 403);
  assert.equal((await w.call("member", "read_page", { page_id: child.page_id })).status, 200);
  // Moving back into the shared Project restores inherited access.
  const movedIn = await w.asPerson("owner", "move_page", {
    page_id: nested.page_id,
    project_id: project.project_id,
    nonce: crypto.randomUUID(),
  });
  assert.equal(movedIn.status, 200, JSON.stringify(movedIn.body));
  assert.equal((await w.call("member", "read_page", { page_id: nested.page_id })).status, 200);
  const revoked = await w.call("owner", "manage_project_access", {
    project_id: project.project_id,
    action: "set_organization_access",
    organization_id: null,
    expected_revision: 1,
    nonce: w.key(),
  });
  assert.equal(revoked.status, 200);
  assert.equal((await w.call("member", "read_page", { page_id: child.page_id })).status, 403);
  assert.equal(
    (await w.call("member", "get_project", { project_id: project.project_id })).status,
    404,
  );
});

test("failed membership durability is rechecked before policy reads and exact replay", async (t) => {
  const w = await world(t, { organizations: { owner: [org], member: [org] } });
  const project = await w.createProject("Durability", { visibility: "private" });
  const host = w.projects.get(project.project_id);
  const storage = host.ctx.storage;
  let writes = false;
  const put = storage.put.bind(storage);
  storage.put = async (...args) => {
    await put(...args);
    writes = true;
  };
  storage.sync = async () => {
    if (writes) throw new Error("barrier unavailable");
  };
  const args = {
    project_id: project.project_id,
    action: "set_organization_access",
    organization_id: org.id,
    role: "editor",
    expected_revision: 0,
    nonce: w.key(),
  };
  assert.equal((await w.call("owner", "manage_project_access", args)).status, 500);
  assert.equal((await w.call("owner", "manage_project_access", args)).status, 500);
  assert.equal(
    (await w.call("member", "get_project", { project_id: project.project_id })).status,
    500,
  );
  storage.sync = async () => {};
  assert.equal((await w.call("owner", "manage_project_access", args)).status, 200);
});

test("stale discovery capacity is reclaimed before a new legitimate hint", async (t) => {
  const w = await world(t);
  await w.arrive("member");
  const project = await w.createProject("Discoverable");
  const storage = w.catalogStorage(w.member);
  for (let i = 0; i < 500; i++) {
    const id = `prj_${crypto.randomUUID()}`;
    await storage.put(`project-discovery/${id}`, { space_id: id, owner: w.owner });
  }
  await w.seedProjectMember(project.project_id, w.member, "viewer");
  assert.equal(
    await deliverProjectHint(w.env, w.member, { space_id: project.project_id, owner: w.owner }),
    true,
  );
  assert.equal((await storage.list({ prefix: "project-discovery/" })).size, 1);
});

test("cross-Project move between two shared Projects owned by the same principal updates inherited roles for the whole subtree", async (t) => {
  const w = await world(t, { organizations: { owner: [org], member: [org] } });
  const editorProject = await w.createProject("Editor Project", { visibility: "private" });
  const viewerProject = await w.createProject("Viewer Project", { visibility: "private" });
  const parent = (await w.createPage({ title: "Parent", project_id: editorProject.project_id }))
    .body;
  const child = (await w.createPage({ title: "Child", parent_id: parent.page_id })).body;
  assert.equal(
    (
      await w.call("owner", "manage_project_access", {
        project_id: editorProject.project_id,
        action: "set_organization_access",
        organization_id: org.id,
        role: "editor",
        expected_revision: 0,
        nonce: w.key(),
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await w.call("owner", "manage_project_access", {
        project_id: viewerProject.project_id,
        action: "set_organization_access",
        organization_id: org.id,
        role: "viewer",
        expected_revision: 0,
        nonce: w.key(),
      })
    ).status,
    200,
  );
  const readBefore = await w.call("member", "read_page", { page_id: child.page_id });
  assert.equal(readBefore.status, 200);
  const editBefore = await w.asPerson("member", "edit_page", {
    page_id: child.page_id,
    revision: readBefore.body.revision,
    nonce: w.key(),
    operations: [{ op: "insert_markdown", markdown: "Edited in source Project" }],
  });
  assert.equal(editBefore.status, 200, JSON.stringify(editBefore.body));
  const moved = await w.asPerson("owner", "move_page", {
    page_id: parent.page_id,
    project_id: viewerProject.project_id,
    nonce: crypto.randomUUID(),
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const readParentAfter = await w.call("member", "read_page", { page_id: parent.page_id });
  const readChildAfter = await w.call("member", "read_page", { page_id: child.page_id });
  assert.equal(readParentAfter.status, 200);
  assert.equal(readChildAfter.status, 200);
  assert.equal(
    (
      await w.asPerson("member", "edit_page", {
        page_id: child.page_id,
        revision: readChildAfter.body.revision,
        nonce: w.key(),
        operations: [{ op: "insert_markdown", markdown: "Should be viewer-only" }],
      })
    ).status,
    403,
  );
  const editorPages = (
    await w.call("member", "list_pages", { project_id: editorProject.project_id })
  ).body.pages.map((p) => p.page_id);
  const viewerPages = (
    await w.call("member", "list_pages", { project_id: viewerProject.project_id })
  ).body.pages.map((p) => p.page_id);
  assert.equal(editorPages.includes(parent.page_id), false);
  assert.equal(editorPages.includes(child.page_id), false);
  assert.equal(viewerPages.includes(parent.page_id), true);
  assert.equal(viewerPages.includes(child.page_id), true);
});

test("Project sharing output hides tombstones and internal ACL fields including old receipts", async (t) => {
  const w = await world(t);
  const project = await w.createProject("Roster");
  await w.seedProjectMember(project.project_id, w.member, "viewer");
  assert.deepEqual(
    (await w.call("owner", "get_project_access", { project_id: project.project_id })).body.members[
      w.member
    ],
    { role: "viewer", displayName: null },
  );
  assert.equal(await w.seedProjectMember(project.project_id, w.member, "none"), 2);
  const policy = {
    project_id: project.project_id,
    action: "set_agent_policy",
    preset: "edit",
    expected_revision: 2,
    nonce: w.key(),
  };
  const changed = await w.call("owner", "manage_project_access", policy);
  assert.deepEqual(changed.body, { revision: 3 });
  // A receipt an earlier build stored held the roster; its replay doesn't.
  const { storage } = w.projects.get(project.project_id).ctx;
  for (const [key, entry] of await storage.list({ prefix: "host/receipt/" }))
    if (entry.receipt.revision === 3)
      await storage.put(key, { ...entry, receipt: { ...entry.receipt, members: {}, invites: [] } });
  assert.deepEqual((await w.call("owner", "manage_project_access", policy)).body, {
    revision: 3,
  });
  assert.deepEqual(
    (await w.call("owner", "get_project_access", { project_id: project.project_id })).body.members,
    {},
  );
  const stored = await w.projects.get(project.project_id).ctx.storage.get("space/record");
  assert.equal(stored.acl.members[w.member].role, "none");
  assert.ok(stored.acl.members[w.member].generation > 0);
  const projected = publicProjectAccess({
    space_id: project.project_id,
    revision: 1,
    members: { removed: { role: "none", generation: 2 } },
    invites: [
      {
        id: "invite",
        email: "known@example.invalid",
        role: "editor",
        expiresAt: 123,
        namespace: "private",
        issuedRevision: 7,
      },
    ],
  });
  assert.deepEqual(projected.members, {});
  assert.deepEqual(Object.keys(projected.invites[0]).sort(), ["email", "expiresAt", "id", "role"]);
  assert.doesNotMatch(projectContentMarkdown(), /home Page/);
});

test("Space sharing mutations keep host/receipt/ keys bounded to 64 entries in batches without blocking side effects", async (t) => {
  const w = await world(t, { organizations: { owner: [org], member: [org] } });
  const project = await w.createProject("Bounded receipts", { visibility: "private" });
  const storage = w.projects.get(project.project_id).ctx.storage;
  // Seed > 128 excess receipts to exercise batched deletes (<= 128 keys per batch).
  for (let i = 0; i < 200; i++)
    await storage.put(`host/receipt/seed-${String(i).padStart(3, "0")}`, {
      fingerprint: "f",
      receipt: {},
      at: i,
    });
  const deleteBatches = [];
  const origDelete = storage.delete.bind(storage);
  storage.delete = async (key) => {
    deleteBatches.push(key);
    return origDelete(key);
  };
  const granted = await w.call("owner", "manage_project_access", {
    project_id: project.project_id,
    action: "set_organization_access",
    organization_id: org.id,
    role: "viewer",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
  const receipts = await storage.list({ prefix: "host/receipt/" });
  assert.equal(receipts.size, 64);
  assert.ok(deleteBatches.every((batch) => Array.isArray(batch) && batch.length <= 128));
  assert.equal(
    deleteBatches.reduce((sum, batch) => sum + batch.length, 0),
    201 - 64,
  );

  // A failure in receipt pruning must not fail a committed mutation or skip side effects.
  await storage.put("host/receipt/extra-to-prune", { fingerprint: "f", receipt: {}, at: 0 });
  storage.delete = async () => {
    throw new Error("prune delete failed");
  };
  const revoked = await w.call("owner", "manage_project_access", {
    project_id: project.project_id,
    action: "set_organization_access",
    organization_id: null,
    expected_revision: granted.body.revision,
    nonce: w.key(),
  });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.equal(
    (await w.call("owner", "get_project_access", { project_id: project.project_id })).body
      .organizationAccess,
    null,
  );
});
