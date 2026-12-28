import assert from "node:assert/strict";
import { test } from "node:test";
import { BUILD_FORMATS } from "../model/document-types.ts";
import { BUILD_FEATURES } from "../model/schema-features.ts";
import { APP_CLIENT_SECRET, startLocalAuthsu } from "../scripts/fixtures/local-authsu.mjs";
import worker, { Page } from "./index.ts";
import { world } from "./projects-fixture.mjs";

class Socket extends EventTarget {
  readyState = 1;
  closed = null;
  accept() {}
  send(data) {
    this.other.dispatchEvent(new MessageEvent("message", { data }));
  }
  close(code = 1000, reason = "") {
    if (this.closed) return;
    this.closed = { code, reason };
    this.other.closed = { code, reason };
    this.readyState = 3;
    this.other.readyState = 3;
    for (const socket of [this, this.other])
      socket.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
  }
}

function installWebSocketPair(t) {
  const PreviousPair = globalThis.WebSocketPair;
  const PreviousResponse = globalThis.Response;
  globalThis.WebSocketPair = class WebSocketPair {
    constructor() {
      const a = new Socket();
      const b = new Socket();
      a.other = b;
      b.other = a;
      return { 0: a, 1: b };
    }
  };
  globalThis.Response = class extends PreviousResponse {
    constructor(body, init) {
      if (init?.status === 101) {
        super(null, { status: 200 });
        Object.defineProperty(this, "status", { value: 101 });
        this.webSocket = init.webSocket;
        return;
      }
      super(body, init);
    }
  };
  t.after(() => {
    globalThis.WebSocketPair = PreviousPair;
    globalThis.Response = PreviousResponse;
  });
}

async function grantPageRole(w, pageId, principal, role, expectedRevision = 0) {
  const result = await w.call("owner", "manage_page_access", {
    page_id: pageId,
    action: "set_role",
    principal,
    role,
    expected_revision: expectedRevision,
    nonce: w.key(),
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

/** A real Page host over `pageId`'s storage that accepts hibernating sockets.
 * `accepted` holds the sockets that survived an eviction. */
async function realHost(w, pageId, accepted = []) {
  const host = new Page(
    {
      id: { name: pageId },
      storage: w.page(pageId).ctx.storage,
      blockConcurrencyWhile: (fn) => fn(),
      waitUntil: () => {},
      getWebSockets: () => accepted.filter((s) => s.readyState === 1),
      acceptWebSocket: (ws) => {
        ws.serializeAttachment = (a) => {
          ws._attachment = a;
        };
        ws.deserializeAttachment = () => ws._attachment;
        accepted.push(ws);
      },
    },
    w.env,
  );
  await host.ready;
  w.pages.set(pageId, host);
  return host;
}

async function connect(w, host, pageId, presenceId, who = "member") {
  const res = await host.fetch(
    new Request(
      `https://pages.invalid/api/sync?sync=automerge&formats=${BUILD_FORMATS}&schema_features=${BUILD_FEATURES.join(",")}&presence_id=${presenceId}&page_id=${pageId}`,
      {
        headers: {
          upgrade: "websocket",
          authorization: `Bearer ${w.token(who)}`,
          "x-pages-driver": "Browser",
        },
      },
    ),
  );
  assert.equal(res.status, 101);
  return res.webSocket;
}

async function openSocket(w, pageId, presenceId) {
  const host = await realHost(w, pageId);
  return connect(w, host, pageId, presenceId);
}

/** Answer ancestor policy reads of `pageId` with `status()`, or normally while
 * it returns undefined. */
function failPolicy(w, pageId, status) {
  const getByName = w.env.PAGES.getByName;
  w.env.PAGES.getByName = (name) => {
    const stub = getByName(name);
    return {
      fetch: async (request, init) => {
        const failed =
          name === pageId && new URL(request.url).pathname === "/internal/page/policy" && status();
        return failed
          ? Response.json({ error: "Injected outage" }, { status: failed })
          : stub.fetch(request, init);
      },
    };
  };
}

const stranger = "user:anaconda-fixture:stranger-user";

/** A sub-page in a Project. `member` edits it through the Project, and
 * `stranger` only through its parent Page. */
async function projectTree(w) {
  const { project_id } = await w.createProject();
  const parent = (await w.createPage({ project_id })).body.page_id;
  const child = (await w.createPage({ parent_id: parent })).body.page_id;
  const shared = await w.call("owner", "manage_project_access", {
    project_id,
    action: "set_role",
    principal: w.member,
    role: "editor",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  await grantPageRole(w, parent, stranger, "editor", 0);
  await w.settle();
  return { parent, child };
}

test("sub-pages do not inherit direct grants across levels and omit inheritedFrom", async (t) => {
  const w = await world(t);
  const root = (await w.createPage({ title: "Guide" })).body;
  const child = (await w.createPage({ title: "Chapter 1", parent_id: root.page_id })).body;
  const grandchild = (await w.createPage({ title: "Appendix", parent_id: child.page_id })).body;

  // Sharing root gives member access only to root, never to child or grandchild.
  await grantPageRole(w, root.page_id, w.member, "editor", 0);
  assert.equal((await w.call("member", "read_page", { page_id: root.page_id })).status, 200);
  assert.equal((await w.call("member", "read_page", { page_id: child.page_id })).status, 403);
  assert.equal((await w.call("member", "read_page", { page_id: grandchild.page_id })).status, 403);

  const rootChildren = await w.call("member", "list_pages", { parent_id: root.page_id });
  assert.equal(rootChildren.status, 200);
  assert.deepEqual(rootChildren.body.pages, []);

  // Granting grandchild directly works independently of root and omits inheritedFrom.
  await grantPageRole(w, grandchild.page_id, w.member, "viewer", 0);
  assert.equal((await w.call("member", "read_page", { page_id: grandchild.page_id })).status, 200);

  const ownerAccess = await w.call("owner", "get_page_access", { page_id: grandchild.page_id });
  assert.equal(ownerAccess.status, 200);
  assert.equal(ownerAccess.body.inheritedFrom, undefined);
  assert.equal(ownerAccess.body.inheritedFromUnavailable, undefined);
});

test("pending email invitation on a parent Page is not claimed by opening a sub-page directly", async (t) => {
  const w = await world(t);
  const parent = (await w.createPage({ title: "Shared Parent" })).body;
  const child = (await w.createPage({ title: "Sub-page", parent_id: parent.page_id })).body;

  const invited = await w.call("owner", "manage_page_access", {
    page_id: parent.page_id,
    action: "invite",
    email: "fixture@example.invalid",
    role: "commenter",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(invited.status, 200, JSON.stringify(invited.body));

  // Member opening child directly is denied and the parent invitation remains unclaimed.
  assert.equal((await w.call("member", "read_page", { page_id: child.page_id })).status, 403);
  const parentAccess = await w.call("owner", "get_page_access", { page_id: parent.page_id });
  assert.equal(parentAccess.body.invites.length, 1);
  assert.equal(parentAccess.body.members.length, 0);
});

test("moving a Page under a shared parent does not grant access and leaves direct child grants intact", async (t) => {
  const w = await world(t);
  const sharedParent = (await w.createPage({ title: "Shared Hub" })).body;
  const draft = (await w.createPage({ title: "Draft" })).body;
  const draftChild = (await w.createPage({ title: "Draft Detail", parent_id: draft.page_id })).body;

  await grantPageRole(w, sharedParent.page_id, w.member, "viewer", 0);
  await grantPageRole(w, draftChild.page_id, w.member, "commenter", 0);

  const moveIn = await w.asPerson("owner", "move_page", {
    page_id: draft.page_id,
    parent_id: sharedParent.page_id,
    nonce: w.key(),
  });
  assert.equal(moveIn.status, 200, JSON.stringify(moveIn.body));
  assert.equal((await w.call("member", "read_page", { page_id: draft.page_id })).status, 403);
  assert.equal((await w.call("member", "read_page", { page_id: draftChild.page_id })).status, 200);
});

test("revoking on a parent does not close a child's direct sync socket", async (t) => {
  installWebSocketPair(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = await world(t);
  const parentA = (await w.createPage({ title: "Parent A" })).body;
  const child = (await w.createPage({ title: "Child", parent_id: parentA.page_id })).body;

  await grantPageRole(w, parentA.page_id, w.member, "editor", 0);
  await grantPageRole(w, child.page_id, w.member, "editor", 0);

  const sock = await openSocket(w, child.page_id, "p1");
  t.after(() => sock.close());

  await grantPageRole(w, parentA.page_id, w.member, "none", 1);
  await w.settle();
  assert.equal(sock.closed, null);
});

/** A world whose owner has one OAuth token that may share and one that may not. */
async function oauthWorld(t) {
  const origin = "https://pages.invalid";
  const orgId = "org-1";
  const authsu = await startLocalAuthsu({ appOrigin: origin, appClientSecret: APP_CLIENT_SECRET });
  t.after(() => authsu.close());
  const ownerPerson = { id: "owner-1", name: "Owner", email: "owner@example.invalid", orgId };
  const memberPerson = { id: "member-1", name: "Member", email: "member@example.invalid", orgId };
  const ownerFull = authsu.appToken(ownerPerson, {
    agentId: "agent-owner",
    scope: "pages:read pages:write pages:share",
  }).token;
  const ownerWriteOnly = authsu.appToken(ownerPerson, {
    agentId: "agent-owner",
    scope: "pages:read pages:write",
  }).token;
  const memberPrincipal = `user:authsu:${memberPerson.id}`;
  const w = await world(t, {
    authsu: {
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
      NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
      PAGES_AUTHSU_URL: authsu.origin,
      PAGES_AUTHSU_CLIENT_SECRET: APP_CLIENT_SECRET,
      NOTEBOOK_CLOUD_APP_SESSION_SECRET: "authsu-subpage-test-secret-".repeat(3),
    },
  });
  const callAs = async (token, operation, args = {}) => {
    const response = await worker.fetch(
      new Request(`${origin}/api/tools`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-pages-driver": "OAuth test",
        },
        body: JSON.stringify({ operation, arguments: args }),
      }),
      w.env,
    );
    return { status: response.status, body: await response.json() };
  };
  return { w, callAs, ownerFull, ownerWriteOnly, memberPerson, memberPrincipal, orgId, authsu };
}

test("OAuth token without pages:share is blocked from moving a Page into an org-shared Project on authsu", async (t) => {
  const { w, callAs, ownerFull, ownerWriteOnly, memberPrincipal, orgId } = await oauthWorld(t);

  const privateParent = (
    await callAs(ownerFull, "create_page", { title: "Private Parent", nonce: w.key() })
  ).body;
  const standalonePage = (
    await callAs(ownerFull, "create_page", { title: "Standalone Page", nonce: w.key() })
  ).body;
  const privateProject = (
    await callAs(ownerFull, "create_project", {
      title: "Private Project",
      visibility: "private",
      nonce: w.key(),
    })
  ).body;
  const sharedProject = (
    await callAs(ownerFull, "create_project", {
      title: "Shared Project",
      visibility: "organization",
      nonce: w.key(),
    })
  ).body;
  const target = (await callAs(ownerFull, "create_page", { title: "Secret Notes", nonce: w.key() }))
    .body;

  // authsu refuses per-user set_role and standalone Page org sharing.
  const blockedUserGrant = await callAs(ownerFull, "manage_page_access", {
    page_id: standalonePage.page_id,
    action: "set_role",
    principal: memberPrincipal,
    role: "viewer",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(blockedUserGrant.status, 403);
  assert.equal(blockedUserGrant.body.code, "individual_sharing_disabled");

  const blockedStandaloneOrg = await callAs(ownerFull, "manage_page_access", {
    page_id: standalonePage.page_id,
    action: "set_organization_access",
    organization_id: orgId,
    role: "viewer",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(blockedStandaloneOrg.status, 403);
  assert.equal(blockedStandaloneOrg.body.code, "standalone_sharing_disabled");

  const blockedProjectUserGrant = await callAs(ownerFull, "manage_project_access", {
    project_id: sharedProject.project_id,
    action: "set_role",
    principal: memberPrincipal,
    role: "viewer",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(blockedProjectUserGrant.status, 403);
  assert.equal(blockedProjectUserGrant.body.code, "individual_sharing_disabled");

  // Write-only OAuth token CAN move under a private parent and into a private Project.
  assert.equal(
    (
      await callAs(ownerWriteOnly, "move_page", {
        page_id: target.page_id,
        parent_id: privateParent.page_id,
        nonce: w.key(),
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await callAs(ownerWriteOnly, "move_page", {
        page_id: target.page_id,
        project_id: privateProject.project_id,
        nonce: w.key(),
      })
    ).status,
    200,
  );

  // Write-only OAuth token CANNOT move into an org-shared Project.
  const blockedProject = await callAs(ownerWriteOnly, "move_page", {
    page_id: target.page_id,
    project_id: sharedProject.project_id,
    nonce: w.key(),
  });
  assert.equal(blockedProject.status, 403);
  assert.equal(blockedProject.body.code, "oauth_insufficient_scope");

  // Sub-pages do not inherit parent sharing, so a parent policy outage no longer blocks moving under it.
  let outage;
  failPolicy(w, privateParent.page_id, () => outage);
  for (outage of [503, 404]) {
    const moved = await callAs(ownerWriteOnly, "move_page", {
      page_id: target.page_id,
      parent_id: privateParent.page_id,
      nonce: w.key(),
    });
    assert.equal(moved.status, 200, `policy answered ${outage}`);
  }
  outage = undefined;

  // Token WITH pages:share CAN move into the org-shared Project, and write-only CAN move it back out.
  assert.equal(
    (
      await callAs(ownerFull, "move_page", {
        page_id: target.page_id,
        project_id: sharedProject.project_id,
        nonce: w.key(),
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await callAs(ownerWriteOnly, "move_page", {
        page_id: target.page_id,
        project_id: null,
        nonce: w.key(),
      })
    ).status,
    200,
  );
});

test("zero-boot /internal/page/policy reads parent ACL without booting Automerge and refuses external callers", async (t) => {
  const w = await world(t);
  const parent = (await w.createPage({ title: "Cold Parent" })).body;
  const child = (await w.createPage({ title: "Child", parent_id: parent.page_id })).body;
  await grantPageRole(w, parent.page_id, w.member, "viewer", 0);

  // Replace parent DO instance with a fresh cold Page DO over the same storage.
  const previous = w.pages.get(parent.page_id);
  const cold = new Page(
    {
      id: { name: parent.page_id },
      storage: previous.ctx.storage,
      blockConcurrencyWhile: (fn) => fn(),
      waitUntil: (p) => w.jobs.push(p),
      getWebSockets: () => [],
    },
    w.env,
  );
  await cold.ready;
  w.pages.set(parent.page_id, cold);
  assert.equal(cold.handle, undefined, "parent starts cold");

  // External caller with Authorization header is rejected on /internal/page/policy.
  const external = await cold.fetch(
    new Request("https://pages.invalid/internal/page/policy", {
      method: "POST",
      headers: { authorization: `Bearer ${w.token("owner")}` },
      body: JSON.stringify({ owner: w.owner, page_id: parent.page_id }),
    }),
  );
  assert.equal(external.status, 403);

  // Reading child does NOT inherit parent's grant, and parent's Automerge handle stays cold.
  assert.equal((await w.call("member", "read_page", { page_id: child.page_id })).status, 403);
  assert.equal(cold.handle, undefined, "parent stayed cold");
});

test("an unreadable ancestor does not affect Project members or owner get_page_access", async (t) => {
  const w = await world(t);
  const { parent, child } = await projectTree(w);
  const read = (who) => w.call(who, "read_page", { page_id: child });
  assert.equal((await read("member")).status, 200);
  assert.equal((await read("stranger")).status, 403);

  let outage;
  failPolicy(w, parent, () => outage);
  for (outage of [503, 404]) {
    assert.equal((await read("member")).status, 200, `ancestor answered ${outage}`);
    assert.equal((await read("stranger")).status, 403, `ancestor answered ${outage}`);
    const access = await w.call("owner", "get_page_access", { page_id: child });
    assert.equal(access.status, 200);
    assert.equal(access.body.inheritedFrom, undefined);
    assert.equal(access.body.inheritedFromUnavailable, undefined);
  }
});

test("a parent's access change reaches sub-pages while the owner's Catalog queue is busy", async (t) => {
  const w = await world(t);
  const parent = (await w.createPage({})).body.page_id;
  const child = (await w.createPage({ parent_id: parent })).body.page_id;
  await w.settle();
  let pushed;
  const notified = new Promise((resolve) => (pushed = resolve));
  const getByName = w.env.PAGES.getByName;
  w.env.PAGES.getByName = (name) => {
    const stub = getByName(name);
    return {
      fetch: (request, init) => {
        if (new URL(request.url).pathname === "/internal/project-access-changed") pushed(name);
        return stub.fetch(request, init);
      },
    };
  };
  let release;
  const held = w.catalog().queue(() => new Promise((resolve) => (release = resolve)));
  t.after(() => release());
  const answer = await w.catalog().fetch(
    new Request("https://pages.internal/internal/page/access-changed", {
      method: "POST",
      body: JSON.stringify({ page_id: parent }),
    }),
  );
  assert.deepEqual(await answer.json(), { ok: true, notified: 1 });
  assert.equal(await notified, child);
  release();
  await held;
});

test("OAuth token without pages:share can't restore a Page into an org-shared Project on authsu", async (t) => {
  const { w, callAs, ownerFull, ownerWriteOnly, memberPerson, orgId, authsu } = await oauthWorld(t);
  const member = authsu.appToken(memberPerson, {
    agentId: "agent-member",
    scope: "pages:read pages:write",
  }).token;
  const create = async (args) =>
    (await callAs(ownerFull, "create_page", { title: "Page", nonce: w.key(), ...args })).body
      .page_id;
  const trash = async (page_id) => {
    const result = await callAs(ownerWriteOnly, "delete_page", { page_id, nonce: w.key() });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  };
  const restore = (page_id, token = ownerWriteOnly, nonce = w.key()) =>
    callAs(token, "restore_page", { page_id, nonce });
  const read = async (page_id) => (await callAs(member, "read_page", { page_id })).status;

  const root = await create();
  const parent = await create({ parent_id: root });
  const child = await create({ parent_id: parent });
  const { project_id } = (
    await callAs(ownerFull, "create_project", {
      title: "Project",
      visibility: "private",
      nonce: w.key(),
    })
  ).body;
  const inProject = await create({ project_id });

  // Private destinations restore, and the same request replays.
  for (const page of [child, inProject]) {
    await trash(page);
    const nonce = w.key();
    assert.equal((await restore(page, ownerWriteOnly, nonce)).status, 200);
    assert.equal((await restore(page, ownerWriteOnly, nonce)).status, 200);
  }

  // Project gains org access while the Page is in Trash.
  await trash(inProject);
  const shared = await callAs(ownerFull, "manage_project_access", {
    project_id,
    action: "set_organization_access",
    organization_id: orgId,
    role: "viewer",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(shared.status, 200, JSON.stringify(shared.body));

  const nonce = w.key();
  for (let attempt = 0; attempt < 2; attempt++) {
    const refused = await restore(inProject, ownerWriteOnly, nonce);
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "oauth_insufficient_scope");
  }
  await w.settle();
  assert.notEqual(await read(inProject), 200);
  const inTrash = await callAs(ownerFull, "list_pages", { in_trash: true });
  assert.ok(inTrash.body.pages.some((entry) => entry.page_id === inProject));

  // Parent sharing no longer grants child access, so restoring under a parent
  // succeeds even if the parent's policy is unreadable.
  await trash(child);
  let outage = 503;
  failPolicy(w, root, () => outage);
  for (outage of [503, 404]) {
    const restored = await restore(child);
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    await trash(child);
  }
  outage = undefined;

  // A credential that may share restores into the org-shared Project, and the org member sees it.
  assert.equal((await restore(inProject, ownerFull)).status, 200);
  await w.settle();
  assert.equal(await read(inProject), 200);
});

test("an API key can't share a Page by moving or restoring it into a shared place", async (t) => {
  const w = await world(t);
  const create = async (args) =>
    (await w.call("owner", "create_page", { title: "Page", nonce: w.key(), ...args })).body.page_id;
  const move = (page_id, destination, send = w.call) =>
    send("owner", "move_page", { page_id, nonce: w.key(), ...destination });
  const restore = (page_id, send = w.call) =>
    send("owner", "restore_page", { page_id, nonce: w.key() });
  const ok = async (result) => {
    const { status, body } = await result;
    assert.equal(status, 200, JSON.stringify(body));
  };
  const refused = async (result) => {
    const { status, body } = await result;
    assert.equal(status, 403, JSON.stringify(body));
    assert.equal(body.code, "sharing_not_allowed");
  };
  const memberReads = async (page_id) =>
    (await w.call("member", "read_page", { page_id })).status === 200;

  const parent = await create();
  const { project_id } = (
    await w.call("owner", "create_project", { title: "Project", nonce: w.key() })
  ).body;
  const child = await create({ parent_id: parent });
  const loose = await create();

  // Private places stay open to a key.
  for (const destination of [{ parent_id: parent }, { project_id }, { project_id: null }])
    await ok(move(loose, destination));
  await ok(w.call("owner", "delete_page", { page_id: child, nonce: w.key() }));
  await ok(restore(child));

  const inProject = await create({ project_id });
  for (const page_id of [child, inProject])
    await ok(w.call("owner", "delete_page", { page_id, nonce: w.key() }));
  const grant = {
    action: "set_role",
    principal: w.member,
    role: "viewer",
    expected_revision: 0,
  };
  await ok(w.call("owner", "manage_page_access", { page_id: parent, ...grant, nonce: w.key() }));
  await ok(w.call("owner", "manage_project_access", { project_id, ...grant, nonce: w.key() }));

  // Moving or restoring into a shared Project is blocked for an API key; moving
  // under a shared parent Page no longer shares the child so it is allowed.
  await ok(move(loose, { parent_id: parent }));
  await refused(move(loose, { project_id }));
  await ok(restore(child));
  await refused(restore(inProject));
  assert.equal(await memberReads(loose), false);
  assert.equal(await memberReads(child), false);

  // The person can restore into the shared Project, and a key can move it back out.
  await ok(restore(inProject, w.asPerson));
  assert.equal(await memberReads(inProject), true);
  await ok(move(loose, { parent_id: parent }, w.asPerson));
  await ok(move(loose, { parent_id: parent, position: "first" }));
  await ok(move(loose, { project_id: null }));
  assert.equal(await memberReads(loose), false);
});
