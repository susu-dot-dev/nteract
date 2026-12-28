import assert from "node:assert/strict";
import { test } from "node:test";
import { browserSession, SESSION_SECRET } from "./browser-session-fixture.mjs";
import worker from "./index.ts";
import { fixture, pageId, trashArgs } from "./trash-fixture.mjs";
import { world } from "./projects-fixture.mjs";
import { proposeAccessUpdate } from "./access.ts";

const discover = async (f, who, query = "&preview=1") => {
  const path = `/api/connect?page=${pageId}${query}`;
  const response = await f.page.fetch(await f.asPerson(who, f.request(f.tokens[who], path)));
  return { status: response.status, body: await response.json() };
};
const expected = (f) => ({
  title: "Launch plan",
  blocks: [{ id: f.blockId, content: [["p", {}, "We ship on Friday."]] }],
  truncated: false,
});

test("discovery carries the Page's read-only preview only when asked", async (t) => {
  const f = await fixture(t);
  const plain = await discover(f, "owner", "");
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.equal("preview" in plain.body, false);
  assert.equal("previewHeads" in plain.body, false);

  const asked = await discover(f, "owner");
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  assert.deepEqual(asked.body.preview, expected(f));
  // The viewer keys the preview by the principal the host authenticated.
  assert.equal(asked.body.identity.principal, f.owner);
  // The preview adds to discovery; the rest of the answer is unchanged.
  const { preview: _preview, previewHeads, activity: _a, ...rest } = asked.body;
  assert.deepEqual(previewHeads, f.heads());
  const { activity: _b, ...before } = plain.body;
  assert.deepEqual(rest, before);
});

test("the preview follows the reader's access: granted, revoked, never granted", async (t) => {
  const f = await fixture(t);
  // The member's grant shows the same preview, under the member's principal.
  const granted = await discover(f, "member");
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
  assert.equal(granted.body.identity.principal, f.member);
  assert.deepEqual(granted.body.preview, expected(f));

  const { acl } = proposeAccessUpdate(
    f.page.metadata,
    { principal: f.owner, canWrite: true, expiresAt: Date.now() + 60_000 },
    { principal: f.member, role: null, expected_revision: 1 },
  );
  await f.page.installAccess({ ...f.page.metadata, acl });
  const revoked = await discover(f, "member");
  assert.equal(revoked.status, 403);
  assert.equal(revoked.body.code, "page_access_denied");
  assert.equal("preview" in revoked.body, false);
  assert.equal(JSON.stringify(revoked.body).includes("We ship on Friday."), false);

  const stranger = await discover(f, "stranger");
  assert.equal(stranger.status, 403);
  assert.equal(stranger.body.code, "page_access_denied");
  assert.equal(JSON.stringify(stranger.body).includes("We ship on Friday."), false);

  // The owner still reads it, so the refusals above are about access.
  assert.deepEqual((await discover(f, "owner")).body.preview, expected(f));
});

test("retired individual access actions are rejected for Pages and Projects", async (t) => {
  const w = await world(t);
  const page = await w.createPage({ title: "Legacy access" });
  const project = await w.createProject("Legacy access");
  for (const [resource, id] of [
    ["page", page.body.page_id],
    ["project", project.project_id],
  ]) {
    for (const action of [
      { action: "invite", email: "person@example.test", role: "viewer" },
      { action: "set_role", principal: w.member, role: "viewer" },
      { action: "set_role", principal: w.member, role: null },
      { action: "revoke_invite", invite_id: "old" },
    ]) {
      const result = await w.call("owner", `manage_${resource}_access`, {
        [`${resource}_id`]: id,
        ...action,
        expected_revision: 0,
        nonce: w.key(),
      });
      assert.equal(result.status, 400, JSON.stringify(result.body));
      assert.equal(result.body.code, "invalid_arguments");
    }
  }
});

test("a Page in Trash gets no preview, even for the owner who can read it", async (t) => {
  const f = await fixture(t);
  assert.deepEqual((await discover(f, "owner")).body.preview, expected(f));
  assert.equal((await f.catalogCall("owner", "delete_page", trashArgs(f))).status, 200);
  const owner = await discover(f, "owner");
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
  assert.ok(owner.body.trash, "the owner's discovery says the Page is in Trash");
  assert.equal("preview" in owner.body, false);
  assert.equal("previewHeads" in owner.body, false);
  const member = await discover(f, "member");
  assert.equal(member.status, 403);
  assert.equal(member.body.code, "page_trashed");
  assert.equal("preview" in member.body, false);
});

test("gateway /api/connect?project=<prj_id> returns preview for authorized readers and enforces admission rules", async (t) => {
  const w = await world(t);
  const project = await w.createProject("Project Alpha");
  const read = await w.call("owner", "read_page", { project_id: project.project_id });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  const edited = await w.call("owner", "edit_page", {
    project_id: project.project_id,
    revision: read.body.revision,
    nonce: w.key(),
    operations: [{ op: "insert_markdown", markdown: "Project overview text." }],
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));

  const browserRest = async (who, method, path) => {
    const response = await worker.fetch(
      new Request(`https://pages.invalid${path}`, {
        method,
        headers: await w.credential(who, path, undefined, true),
      }),
      w.env,
    );
    return { status: response.status, body: await response.json() };
  };

  // Authorized owner gets discovery with preview for the Project's content document.
  const ownerConnect = await browserRest(
    "owner",
    "GET",
    `/api/connect?project=${project.project_id}&sync=automerge&preview=1`,
  );
  assert.equal(ownerConnect.status, 200, JSON.stringify(ownerConnect.body));
  assert.equal(ownerConnect.body.page_id, project.document_id);
  assert.equal(ownerConnect.body.identity.principal, w.owner);
  assert.equal(ownerConnect.body.preview.title, "Project Alpha");
  assert.ok(
    JSON.stringify(ownerConnect.body.preview.blocks).includes("Project overview text."),
    JSON.stringify(ownerConnect.body.preview),
  );

  // Unauthorized reader is refused with 404 and sees no preview.
  const strangerConnect = await browserRest(
    "stranger",
    "GET",
    `/api/connect?project=${project.project_id}&sync=automerge&preview=1`,
  );
  assert.equal(strangerConnect.status, 404, JSON.stringify(strangerConnect.body));
  assert.equal("preview" in strangerConnect.body, false);
  assert.equal(JSON.stringify(strangerConnect.body).includes("Project overview text."), false);

  // Missing project returns 404.
  const missingConnect = await browserRest(
    "owner",
    "GET",
    "/api/connect?project=prj_00000000-0000-4000-8000-000000000099&sync=automerge&preview=1",
  );
  assert.equal(missingConnect.status, 404, JSON.stringify(missingConnect.body));

  // Invalid project ID returns 400.
  const invalidConnect = await browserRest(
    "owner",
    "GET",
    "/api/connect?project=not-a-project&sync=automerge&preview=1",
  );
  assert.equal(invalidConnect.status, 400, JSON.stringify(invalidConnect.body));

  // Both page and project present returns 400.
  const bothConnect = await browserRest(
    "owner",
    "GET",
    `/api/connect?page=${project.document_id}&project=${project.project_id}&sync=automerge&preview=1`,
  );
  assert.equal(bothConnect.status, 400, JSON.stringify(bothConnect.body));

  // /api/sync and /api/saved still strictly require page=<uuid>.
  const syncProject = await browserRest("owner", "GET", `/api/sync?project=${project.project_id}`);
  assert.equal(syncProject.status, 400, JSON.stringify(syncProject.body));
  const savedProject = await browserRest(
    "owner",
    "POST",
    `/api/saved?project=${project.project_id}`,
  );
  assert.equal(savedProject.status, 400, JSON.stringify(savedProject.body));

  // Browser cookie path: same-origin GET with no Origin header succeeds via withOwnOrigin;
  // cross-site / same-site fetch metadata is refused with 404.
  const origin = "https://pages.invalid";
  const browserEnv = {
    ...w.env,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    NOTEBOOK_CLOUD_OIDC_FLOW: "server",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET,
  };
  const { cookie } = await browserSession(browserEnv, w.owner, { origin, displayName: "Owner" });
  const browserSameOrigin = await worker.fetch(
    new Request(`${origin}/api/connect?project=${project.project_id}&sync=automerge&preview=1`, {
      method: "GET",
      headers: { cookie, "sec-fetch-site": "same-origin" },
    }),
    browserEnv,
  );
  assert.equal(browserSameOrigin.status, 200);
  const browserBody = await browserSameOrigin.json();
  assert.equal(browserBody.page_id, project.document_id);
  assert.equal(browserBody.preview.title, "Project Alpha");

  const browserSameSite = await worker.fetch(
    new Request(`${origin}/api/connect?project=${project.project_id}&sync=automerge&preview=1`, {
      method: "GET",
      headers: { cookie, "sec-fetch-site": "same-site" },
    }),
    browserEnv,
  );
  assert.equal(browserSameSite.status, 404);

  // A non-member is refused with 404; once granted Project membership, they receive 200 + preview.
  const beforeMember = await browserRest(
    "member",
    "GET",
    `/api/connect?project=${project.project_id}&sync=automerge&preview=1`,
  );
  assert.equal(beforeMember.status, 404, JSON.stringify(beforeMember.body));
  await w.seedProjectMember(project.project_id, w.member, "viewer");
  const memberConnect = await browserRest(
    "member",
    "GET",
    `/api/connect?project=${project.project_id}&sync=automerge&preview=1`,
  );
  assert.equal(memberConnect.status, 200, JSON.stringify(memberConnect.body));
  assert.equal(memberConnect.body.page_id, project.document_id);
  assert.equal(memberConnect.body.identity.principal, w.member);
  assert.equal(memberConnect.body.preview.title, "Project Alpha");
});
