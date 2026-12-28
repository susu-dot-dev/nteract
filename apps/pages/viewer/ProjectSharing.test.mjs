import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

// Bundle so the shared panel under src/ resolves React from this workspace,
// as the Pages build does.
const require = createRequire(import.meta.url);
const bundle = await build({
  entryPoints: [fileURLToPath(new URL("./ProjectSharing.tsx", import.meta.url))],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  jsx: "automatic",
  tsconfig: fileURLToPath(new URL("../tsconfig.json", import.meta.url)),
  plugins: [
    {
      name: "test-component",
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, ({ path }) => {
          if (
            path === "@nteract/sharing-panel" ||
            path.startsWith("@/") ||
            path.startsWith("@radix-ui/") ||
            path === "class-variance-authority" ||
            path === "clsx" ||
            path === "tailwind-merge"
          )
            return;
          return { path: pathToFileURL(require.resolve(path)).href, external: true };
        });
        build.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "empty" }));
      },
    },
  ],
});
const {
  ProjectSharing,
  projectAccessRows,
  projectSharingTransition: step,
} = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`
);

test("Project sharing transitions reject out-of-order completions and duplicate saves", () => {
  const states = ["idle", "loading", "ready", "saving", "refreshing", "failed"];
  const events = ["load", "save", "saved", "loaded", "failed"];
  for (const name of states)
    for (const type of events) {
      const state = { name, value: { revision: 1 } };
      const next = step(state, { type, value: { revision: 2 }, request: {}, error: "Denied" });
      const allowed =
        type === "load"
          ? !["loading", "saving", "refreshing"].includes(name)
          : type === "save"
            ? name === "ready"
            : type === "saved"
              ? name === "saving"
              : type === "loaded"
                ? ["loading", "refreshing"].includes(name)
                : ["loading", "saving", "refreshing"].includes(name);
      assert.equal(next === state, !allowed, `${name}/${type}`);
    }
});

test("owner shares Project by email with revision fencing; members never fetch the ACL", async () => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const saved = new Map();
  const copied = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    navigator: { clipboard: { writeText: async (value) => copied.push(value) } },
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const root = createRoot(document.getElementById("root"));
  const calls = [];
  const lastChange = () => calls.findLast(([name]) => name === "manage_project_access");
  const project = { project_id: "prj_3b160b47-6df1-4983-81eb-489ca5a26812", role: "owner" };
  const tool = async (name, args) => {
    calls.push([name, args]);
    return {
      revision: 4,
      members: { "account:member": { role: "viewer" }, removed: { role: "none" } },
      invites: [
        {
          id: "pending",
          email: "pending@example.com",
          role: "editor",
          expiresAt: Date.now() + 10000,
        },
        { id: "expired", email: "expired@example.com", role: "viewer", expiresAt: 1 },
      ],
    };
  };
  try {
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          project,
          tool,
          session: { identity: { principal: "owner", displayName: "Kyle Kelley" } },
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    assert.match(document.body.textContent, /No email is sent/);
    assert.ok(
      document.querySelector(".page-sharing-popover.project-sharing-panel"),
      "Project sharing uses the shell's viewport-constrained popover",
    );
    assert.equal(document.querySelector("input").type, "email");
    assert.equal(
      document.querySelector(".page-sharing > button").getAttribute("aria-haspopup"),
      "dialog",
    );
    await act(async () => document.querySelector('button[aria-label="Copy Project link"]').click());
    assert.equal(copied[0], `http://localhost/project/${project.project_id}`);
    assert.equal(
      document.querySelector('button[aria-label="Copy Project link"]')?.textContent,
      "Copied",
    );
    const rows = [...document.querySelectorAll("[data-sharing-row]")];
    assert.deepEqual(
      rows.map((row) => row.querySelector("strong").textContent),
      ["Kyle Kelley", "Account 79b9bdec", "p•••@example.com", "e•••@example.com"],
      "owner first, then members, then invites; emails masked until hover",
    );
    assert.doesNotMatch(document.body.textContent, /pending@example\.com/);
    assert.equal(rows[2].getAttribute("title"), null, "a masked row has no tooltip to leak it");
    assert.match(rows[2].textContent, /Can edit\s*Pending/);
    assert.match(rows[3].textContent, /Can view\s*Expired/);
    const rowProps = (node) =>
      node[Object.keys(node).find((key) => key.startsWith("__reactProps"))];
    await act(async () => rowProps(rows[2]).onPointerEnter());
    assert.equal(rows[2].querySelector("strong").textContent, "pending@example.com");
    await act(async () => rowProps(rows[2]).onPointerLeave());
    assert.equal(rows[2].querySelector("strong").textContent, "p•••@example.com");
    assert.equal(document.querySelector('select[aria-label="Role for removed"]'), null);
    assert.doesNotMatch(document.body.textContent, /removed:/);
    await act(async () =>
      document.querySelector('button[aria-label="Remove Account 79b9bdec"]').click(),
    );
    assert.equal(calls[1][0], "manage_project_access");
    assert.deepEqual(
      { ...calls[1][1], nonce: undefined },
      {
        project_id: project.project_id,
        action: "set_role",
        principal: "account:member",
        role: null,
        expected_revision: 4,
        nonce: undefined,
      },
    );
    assert.ok(calls[1][1].nonce);
    await act(async () =>
      document.querySelector('button[aria-label="Remove pending@example.com"]').click(),
    );
    assert.equal(lastChange()[1].action, "revoke_invite");
    assert.equal(lastChange()[1].invite_id, "pending");
    const input = document.querySelector("input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set.call(
        input,
        "person@example.com",
      );
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    // React's event delegation was loaded before jsdom; change through its
    // controlled handler as the other shell fixtures do.
    const props = input[Object.keys(input).find((key) => key.startsWith("__reactProps"))];
    await act(async () => props.onChange({ target: { value: "person@example.com" } }));
    await act(async () =>
      document
        .querySelector("form")
        .dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })),
    );
    assert.equal(lastChange()[1].action, "invite");
    assert.equal(lastChange()[1].email, "person@example.com");
    assert.equal(lastChange()[1].principal, undefined);
    const beforeInvalid = calls.length;
    await act(async () => props.onChange({ target: { value: "not-an-email" } }));
    await act(async () =>
      document
        .querySelector("form")
        .dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })),
    );
    assert.equal(calls.length, beforeInvalid, "invalid email never reaches sharing API");
    const memberRole = document.querySelector('select[aria-label="Role for Account 79b9bdec"]');
    await act(async () => {
      memberRole.value = "commenter";
      memberRole.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    assert.equal(lastChange()[1].action, "set_role");
    assert.equal(lastChange()[1].principal, "account:member");
    assert.equal(lastChange()[1].role, "commenter");
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          key: "claimed",
          project,
          tool: async () => ({
            revision: 5,
            invites: [],
            members: {
              "account:claimed": { email: "person@example.com", role: "editor" },
            },
          }),
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    assert.equal(document.querySelector('[aria-label="Pending access"]'), null);
    assert.ok(document.querySelector('select[aria-label^="Role for Account "]'));
    assert.equal(document.querySelector('select[aria-label="Role for person@example.com"]'), null);
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          key: "failure",
          project,
          tool: async () => {
            throw new Error("Revision conflict: reload members");
          },
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    assert.match(document.querySelector('[role="alert"]').textContent, /Revision conflict/);
    assert.equal(document.querySelector("input"), null, "failed authority cannot be reused");
    let resolve;
    const pending = new Promise((done) => {
      resolve = done;
    });
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          key: "pending",
          project,
          tool: () => pending,
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    const count = calls.length;
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          key: "member",
          project: { ...project, role: "editor" },
          tool,
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    assert.equal(calls.length, count);
    assert.equal(document.querySelector("input"), null);
    assert.doesNotMatch(document.body.textContent, /account:member/);
    assert.match(document.body.textContent, /Only the Project owner/);
    await act(async () => resolve({ revision: 9, members: { secret: { role: "editor" } } }));
    assert.doesNotMatch(document.body.textContent, /secret/);
    let dismissed = false;
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          key: "outside",
          project: { ...project, role: "viewer" },
          tool,
          open: true,
          onOpenChange: (value) => {
            dismissed = !value;
          },
        }),
      ),
    );
    await act(async () =>
      document.body.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true })),
    );
    assert.equal(dismissed, true);
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          key: "authority",
          project: { ...project, role: "unknown" },
          tool,
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    assert.match(document.body.textContent, /Loading Project access/);
    assert.doesNotMatch(document.body.textContent, /Only the Project owner/);
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          key: "authority",
          project,
          tool,
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    const draftInput = document.querySelector("input");
    const draftProps =
      draftInput[Object.keys(draftInput).find((key) => key.startsWith("__reactProps"))];
    await act(async () => draftProps.onChange({ target: { value: "draft@example.com" } }));
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          key: "authority",
          project: { ...project, title: "Fresh title" },
          tool,
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    assert.equal(document.querySelector("input"), draftInput);
    assert.equal(draftInput.value, "draft@example.com");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

/** Renders the owner's Project panel against `tool` in a fresh document. */
async function ownerPanel(t, tool) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const saved = new Map();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    navigator: { clipboard: { writeText: async () => {} } },
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  await act(async () =>
    root.render(
      createElement(ProjectSharing, {
        project: { project_id: "prj_3b160b47-6df1-4983-81eb-489ca5a26812", role: "owner" },
        tool,
        session: { identity: { principal: "owner", displayName: "Owner" } },
        open: true,
        onOpenChange() {},
      }),
    ),
  );
  const choose = async (select, value) =>
    act(async () => {
      select.value = value;
      select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
  return { choose };
}

const acme = { id: "org-acme", name: "Acme Research" };
const projectLedger = (stored, { revision = 1, proof = "verified" } = {}) => ({
  revision,
  members: {},
  invites: [],
  organizationOptions: proof === "verified" ? [acme] : [],
  organizationProof: { [acme.id]: proof },
  organizationAccess: stored ? { ...acme, ...stored } : null,
  ...(stored && { organizationAccessOwnerVerified: proof === "verified" }),
});
const visibilityEditor = () => document.querySelector(".project-visibility-editor");
const visibilityRadio = (value) =>
  document.querySelector(`.project-visibility-option input[type="radio"][value="${value}"]`);
const roleSelect = () => document.querySelector(".page-organization-role");
const openVisibilityEditor = async () => {
  const change = document.querySelector(".project-visibility-change");
  if (change && change.getAttribute("aria-expanded") !== "true") {
    await act(async () => change.click());
  }
};
const pickVisibility = async (value) => {
  await act(async () => {
    visibilityRadio(value).click();
  });
};

test("a Project's owner switches visibility between Private and an organization, sets the role, and switches back", async (t) => {
  const calls = [];
  const lastChange = () => calls.findLast(([name]) => name === "manage_project_access");
  let current = projectLedger(null);
  const { choose } = await ownerPanel(t, async (name, args) => {
    calls.push([name, args]);
    if (name === "manage_project_access")
      current = projectLedger(args.organization_id ? { role: args.role } : null, {
        revision: current.revision + 1,
      });
    return current;
  });
  assert.match(
    document.querySelector(".project-visibility").textContent,
    /This project is private\./,
  );
  assert.equal(visibilityEditor(), null);
  await openVisibilityEditor();
  assert.deepEqual(
    [...document.querySelectorAll(".project-visibility-option strong")].map((el) => el.textContent),
    ["Private", "Shared with Acme Research"],
  );
  assert.doesNotMatch(visibilityEditor().textContent, /Link access|Restricted/);
  assert.equal(roleSelect(), null);
  await pickVisibility("org:org-acme");
  const [name, args] = lastChange();
  assert.equal(name, "manage_project_access");
  assert.deepEqual(
    { ...args, nonce: undefined },
    {
      project_id: "prj_3b160b47-6df1-4983-81eb-489ca5a26812",
      action: "set_organization_access",
      organization_id: acme.id,
      role: "viewer",
      expected_revision: 1,
      nonce: undefined,
    },
  );
  assert.match(
    document.querySelector(".project-visibility").textContent,
    /This project is shared with Acme Research\./,
  );
  assert.equal(visibilityRadio("org:org-acme").checked, true);
  assert.match(document.querySelector(".project-defaults").textContent, /People/);
  await choose(roleSelect(), "editor");
  assert.deepEqual(
    { action: lastChange()[1].action, role: lastChange()[1].role },
    { action: "set_organization_access", role: "editor" },
  );
  await pickVisibility("");
  assert.deepEqual(
    {
      action: lastChange()[1].action,
      organization_id: lastChange()[1].organization_id,
      expected_revision: lastChange()[1].expected_revision,
    },
    { action: "set_organization_access", organization_id: null, expected_revision: 3 },
  );
  assert.equal(visibilityRadio("").checked, true);
  assert.equal(roleSelect(), null);
});

test("a Project organization the owner can no longer prove stays shared, with sign-in and Private", async (t) => {
  const calls = [];
  const lastChange = () => calls.findLast(([name]) => name === "manage_project_access");
  let current = projectLedger({ role: "commenter" }, { proof: "expired" });
  await ownerPanel(t, async (name, args) => {
    calls.push([name, args]);
    if (name === "manage_project_access")
      current = projectLedger(null, { revision: current.revision + 1, proof: "expired" });
    return current;
  });
  assert.equal(visibilityRadio("org:org-acme").checked, true);
  assert.equal(visibilityRadio("org:org-acme").disabled, true);
  assert.equal(roleSelect().disabled, true);
  const note = document.querySelector(".page-domain-sharing-note");
  assert.match(note.textContent, /membership in Acme Research needs confirming/);
  assert.match(note.textContent, /Members of Acme Research can still open this Project/);
  const signIn = [...note.querySelectorAll("a")].find((a) => a.textContent === "Sign in again");
  assert.equal(signIn?.getAttribute("href"), "/api/auth/login");
  assert.equal(visibilityRadio("").disabled, false);
  await pickVisibility("");
  const [name, args] = lastChange();
  assert.equal(name, "manage_project_access");
  assert.deepEqual(
    { action: args.action, organization_id: args.organization_id, role: args.role },
    { action: "set_organization_access", organization_id: null, role: undefined },
  );
  assert.equal(args.expected_revision, 1);
});

test("an applied Project change says so when the members can't be read again", async (t) => {
  let applied = false;
  await ownerPanel(t, async (name) => {
    if (name === "manage_project_access") {
      applied = true;
      return { revision: 2 };
    }
    if (applied) throw new Error("Unavailable");
    return projectLedger(null);
  });
  await openVisibilityEditor();
  await pickVisibility("org:org-acme");
  assert.match(
    document.querySelector('[role="alert"]').textContent,
    /Project access updated, but the members could not be reloaded/,
  );
  assert.match(document.body.textContent, /Reload members/);
});

test("a Project owner in no organization sees no link access row", async (t) => {
  await ownerPanel(t, async () => projectLedger(null, { proof: "missing" }));
  assert.equal(document.querySelector(".page-domain-sharing"), null);
});

test("a Project's owner adds a colleague found by name; the grant names only the picked id", async (t) => {
  const searches = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    searches.push([String(url), JSON.parse(options.body)]);
    return Response.json({
      members: [{ id: "jesse-person", name: "Jesse Doe", image_url: null }],
    });
  });
  const calls = [];
  const lastChange = () => calls.findLast(([name]) => name === "manage_project_access");
  let current = { ...projectLedger(null), memberSearch: true };
  await ownerPanel(t, async (name, args) => {
    calls.push([name, args]);
    if (name === "manage_project_access")
      current = {
        ...current,
        revision: current.revision + 1,
        members: { "user:kilo:jesse-person": { role: args.role, displayName: "Jesse Doe" } },
      };
    return current;
  });
  const input = document.querySelector(".member-picker input");
  assert.ok(input, "the picker shows");
  // React DOM loaded before this test's DOM existed and doesn't see input
  // events here, so the change goes to the field's handler directly.
  const props = Object.entries(input).find(([key]) => key.startsWith("__reactProps$"))[1];
  await act(async () => props.onChange({ target: { value: "jes" } }));
  await act(() => new Promise((resolve) => setTimeout(resolve, 320)));
  assert.deepEqual(searches, [
    ["/api/organization-members", { organization_id: acme.id, query: "jes" }],
  ]);
  await act(async () => document.querySelector(".member-picker-results button").click());
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  const [name, args] = lastChange();
  assert.equal(name, "manage_project_access");
  assert.deepEqual(
    { ...args, nonce: undefined },
    {
      project_id: "prj_3b160b47-6df1-4983-81eb-489ca5a26812",
      action: "grant_organization_member",
      organization_id: acme.id,
      member_id: "jesse-person",
      role: "viewer",
      expected_revision: 1,
      nonce: undefined,
    },
  );
  assert.match(document.body.textContent, /Jesse Doe/);
  assert.equal(document.querySelector(".member-picker input").value, "");
});

test("a Project owner without member search sees no picker", async (t) => {
  await ownerPanel(t, async () => ({ ...projectLedger(null), memberSearch: false }));
  assert.equal(document.querySelector(".member-picker"), null);
});

test("a Project owner sees the sign-in service's email invitation limitation", async (t) => {
  await ownerPanel(t, async () => ({
    ...projectLedger(null, { proof: "missing" }),
    emailInvitationsClaimable: false,
  }));
  assert.match(document.body.textContent, /Email invitations cannot be claimed here/);
  assert.doesNotMatch(document.body.textContent, /choose a role under Link access/);
  assert.ok(document.querySelector('input[type="email"]'));
});

test("Project sharing hides account IDs for unique named members and keeps them for duplicates and bare grants", async (t) => {
  const jeanId = "06006509-12e6-4071-8387-e5721df0beaa";
  const alexOne = "0a500000-0000-4000-8000-000000000001";
  const alexTwo = "0a500000-0000-4000-8000-000000000002";
  const bareId = "4dfe774d-a9a5-4bb0-a280-f2a64964f6c5";
  const ownerCollisionId = "0b500000-0000-4000-8000-000000000003";
  await ownerPanel(t, async () => ({
    ...projectLedger(null, { proof: "missing" }),
    members: {
      [`user:authsu:${jeanId}`]: { role: "editor", displayName: "Jean Du Plessis" },
      // Invalid/removed role must not trigger duplicate-name disambiguation.
      "user:authsu:removed": { role: "none", displayName: "Jean Du Plessis" },
      [`user:authsu:${alexOne}`]: { role: "viewer", displayName: "Alex" },
      [`user:authsu:${alexTwo}`]: { role: "commenter", displayName: "alex" },
      [`user:authsu:${ownerCollisionId}`]: { role: "viewer", displayName: "owner" },
      [`user:authsu:${bareId}`]: { role: "viewer" },
    },
  }));
  const rows = [...document.querySelectorAll("[data-sharing-row]")].slice(1);
  assert.deepEqual(
    rows.map((row) => [
      row.querySelector("[data-sharing-person] strong").textContent,
      row.querySelector("[data-sharing-person] span").textContent,
    ]),
    [
      ["Jean Du Plessis", ""],
      ["Alex", `Account ${alexOne}`],
      ["alex", `Account ${alexTwo}`],
      ["owner", `Account ${ownerCollisionId}`],
      [`Account ${bareId}`, ""],
    ],
  );
  const rowProps = (node) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))];
  await act(async () => rowProps(rows[0]).onPointerEnter());
  assert.equal(rows[0].getAttribute("title"), "Jean Du Plessis");
  assert.equal(
    rows[0].querySelector("select").getAttribute("aria-label"),
    "Role for Jean Du Plessis",
  );
  assert.equal(
    rows[0].querySelector("button").getAttribute("aria-label"),
    "Remove Jean Du Plessis",
  );
  assert.doesNotMatch(rows[0].innerHTML, /Account /);

  assert.equal(
    rows[1].querySelector("select").getAttribute("aria-label"),
    `Role for Alex, Account ${alexOne}`,
  );
  assert.equal(
    rows[1].querySelector("button").getAttribute("aria-label"),
    `Remove Alex, Account ${alexOne}`,
  );
  assert.equal(
    rows[2].querySelector("button").getAttribute("aria-label"),
    `Remove alex, Account ${alexTwo}`,
  );
  assert.equal(
    rows[3].querySelector("button").getAttribute("aria-label"),
    `Remove owner, Account ${ownerCollisionId}`,
  );
  assert.equal(
    rows[4].querySelector("button").getAttribute("aria-label"),
    `Remove Account ${bareId}`,
  );
});

test("Project sharing rows render profile pictures and fall back to the person icon on error or when absent", async (t) => {
  const ownerUrl = "https://avatars.example/owner.png";
  const memberUrl = "https://avatars.example/jesse.png";
  await ownerPanel(t, async () => ({
    revision: 2,
    owner: { principal: "user:kilo:owner", imageUrl: ownerUrl },
    members: {
      "user:kilo:jesse": { role: "editor", displayName: "Jesse Doe", imageUrl: memberUrl },
      "user:kilo:nophoto": { role: "viewer", displayName: "No Photo" },
    },
    invites: [],
  }));
  const rows = [...document.querySelectorAll("[data-sharing-row]")];
  assert.equal(rows.length, 3);
  const ownerImg = rows[0].querySelector("img[data-sharing-avatar]");
  const memberImg = rows[1].querySelector("img[data-sharing-avatar]");
  assert.equal(ownerImg?.getAttribute("src"), ownerUrl);
  assert.equal(ownerImg?.getAttribute("referrerpolicy"), "no-referrer");
  assert.equal(memberImg?.getAttribute("src"), memberUrl);
  assert.equal(rows[2].querySelector("img[data-sharing-avatar]"), null);
  assert.ok(rows[2].querySelector("svg"), "absent imageUrl renders the fallback icon");

  const reactProps = Object.entries(memberImg).find(([key]) => key.startsWith("__reactProps$"))[1];
  await act(async () => reactProps.onError());
  assert.equal(rows[1].querySelector("img[data-sharing-avatar]"), null);
  assert.ok(rows[1].querySelector("svg"), "errored avatar falls back to the person icon");
});

test("Project sharing prefers live owner.displayName over stale session identity and handles cleared owner names", async () => {
  const renamedRows = projectAccessRows(
    {
      revision: 3,
      owner: { principal: "user:kilo:owner", displayName: "Ada Live" },
      members: {
        "user:kilo:other": { role: "editor", displayName: "ada live" },
      },
      invites: [],
    },
    { principal: "user:kilo:owner", displayName: "Stale Owner" },
  );
  assert.equal(renamedRows[0].label, "Ada Live");
  assert.match(renamedRows[1].detail, /Account/, "duplicate check uses live owner displayName");

  const clearedRows = projectAccessRows(
    {
      revision: 4,
      owner: { principal: "user:kilo:owner", displayName: null },
      members: {},
      invites: [],
    },
    { principal: "user:kilo:owner", displayName: "Stale Owner" },
  );
  assert.equal(clearedRows[0].label, "You");
});

test("Project sharing copies the link with the session title's slug, falling back to project title and address slug", async (t) => {
  const projectId = "prj_3b160b47-6df1-4983-81eb-489ca5a26812";
  const dom = new JSDOM("<div id='root'></div>", {
    url: `http://localhost/project/${projectId}/From-address?thread=t1#goals`,
  });
  const saved = new Map();
  const copied = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    navigator: { clipboard: { writeText: async (value) => copied.push(value) } },
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const tool = async () => ({ revision: 1, members: {}, invites: [] });
  const renderAndCopy = async (project, session) => {
    await act(async () =>
      root.render(
        createElement(ProjectSharing, {
          project: { project_id: projectId, role: "owner", ...project },
          tool,
          session,
          open: true,
          onOpenChange() {},
        }),
      ),
    );
    await act(async () => document.querySelector('button[aria-label="Copy Project link"]').click());
  };
  await renderAndCopy(
    { title: "Catalog title" },
    { identity: { principal: "owner" }, doc: { title: "Live doc title" }, hidden: false },
  );
  await renderAndCopy(
    { title: "Catalog title" },
    { identity: { principal: "owner" }, doc: { title: "Hidden title" }, hidden: true },
  );
  await renderAndCopy({ title: "日本語" }, { identity: { principal: "owner" } });
  assert.deepEqual(copied, [
    `http://localhost/project/${projectId}/Live-doc-title`,
    `http://localhost/project/${projectId}/Catalog-title`,
    `http://localhost/project/${projectId}/From-address`,
  ]);
});

test("ProjectSharing private view puts visibility statement at top, Default Permissions with Agents below, and secondary Copy/Connect actions at bottom", async (t) => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const saved = new Map();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    navigator: { clipboard: { writeText: async () => {} } },
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const projectA = { project_id: "prj_3b160b47-6df1-4983-81eb-489ca5a26812", role: "owner" };
  let shared = false;
  const tool = async () => ({
    revision: 1,
    individualSharing: false,
    organizationOptions: [{ id: "org-acme", name: "Acme" }],
    organizationProof: { "org-acme": "verified" },
    organizationAccess: shared ? { id: "org-acme", name: "Acme", role: "editor" } : null,
    agentPolicyPreset: "own_pages",
    members: {},
    invites: [],
  });
  const renderPanel = () =>
    act(async () => {
      root.render(
        createElement(ProjectSharing, {
          key: shared ? "shared" : "private",
          project: projectA,
          tool,
          session: {
            pageId: "12345678-1234-4123-8123-123456789abc",
            identity: { principal: "owner", displayName: "Owner" },
          },
          open: true,
          onOpenChange() {},
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

  await renderPanel();

  // Link preview and empty Current access table are omitted.
  assert.equal(document.querySelector(".page-preview-entry"), null);
  assert.equal(document.querySelector(".published-preview"), null);
  assert.equal(document.querySelector("[data-sharing-row]"), null);

  // Top plain-English visibility status with bold private and underlined Change?.
  const visibility = document.querySelector(".project-visibility");
  assert.ok(visibility);
  assert.equal(visibility.querySelector("strong")?.textContent, "private");
  assert.equal(visibility.querySelector(".project-visibility-change")?.textContent, "Change?");
  assert.equal(document.querySelector(".page-domain-sharing"), null);

  // Default Permissions block sits below visibility and holds Agents preset selector.
  const defaults = document.querySelector(".project-defaults");
  assert.ok(defaults);
  assert.equal(defaults.querySelector("h3")?.textContent, "Default Permissions");
  assert.match(
    defaults.textContent,
    /Control the default permissions for your agents in this project\. Individual pages can override this setting as appropriate\./,
  );
  const agentSelect = defaults.querySelector("#project-agent-policy");
  assert.ok(agentSelect);
  assert.deepEqual(
    [...agentSelect.options].map((option) => option.textContent),
    ["Reader", "Reviewer", "Contractor", "Co-author", "Editor"],
  );
  assert.equal(agentSelect.value, "own_pages");

  // Compare levels stays collapsed initially and expands to show every preset with the active row highlighted.
  assert.equal(defaults.querySelector(".project-levels-table"), null);
  const compareToggle = defaults.querySelector(".project-levels-toggle");
  assert.equal(compareToggle?.textContent, "Compare levels");
  await act(async () => compareToggle.click());
  const table = defaults.querySelector(".project-levels-table");
  assert.ok(table);
  assert.equal(compareToggle.textContent, "Hide levels");
  assert.equal(
    table.querySelector('tr[data-agents-selected="true"] th')?.textContent,
    "Contractor",
  );
  assert.equal(table.querySelector('th[colspan="3"]')?.textContent, "Can edit");
  assert.deepEqual(
    [...table.querySelectorAll("thead tr:last-child th")].map((th) => th.textContent),
    ["Theirs", "Yours", "Anyone’s"],
  );
  assert.deepEqual(
    [...table.querySelectorAll("tbody th")].map((th) => th.textContent),
    ["Reader", "Reviewer", "Contractor", "Co-author", "Editor"],
  );
  assert.match(defaults.textContent, /All levels can read Pages\./);
  await act(async () => compareToggle.click());
  assert.equal(defaults.querySelector(".project-levels-table"), null);

  // Bottom action row right-aligns Connect Agent and primary Copy Project link CTA.
  const actions = document.querySelector(".project-actions");
  assert.ok(actions);
  const actionItems = [...actions.children];
  assert.equal(actionItems.length, 2);
  assert.equal(actionItems[0].getAttribute("href"), "/connect");
  assert.equal(actionItems[0].textContent, "Connect Agent");
  assert.equal(actionItems[1].getAttribute("aria-label"), "Copy Project link");
  assert.equal(actionItems[1].textContent, "Copy Project link");
  assert.equal(document.querySelector(".share-primary"), null);

  // Changing Agents shows inline saved check next to Agents with no bottom status banner.
  await act(async () => {
    agentSelect.value = "edit";
    agentSelect.dispatchEvent(new window.Event("change", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.ok(defaults.querySelector('.project-save-indicator[data-save-state="saved"]'));
  assert.doesNotMatch(document.body.textContent, /Project access updated\./);

  // Exact DOM order: visibility -> Default Permissions -> actions.
  assert.equal(Boolean(visibility.compareDocumentPosition(defaults) & 4), true);
  assert.equal(Boolean(defaults.compareDocumentPosition(actions) & 4), true);

  // Clicking Change? reveals inline visibility radio options and hides the toggle.
  await openVisibilityEditor();
  assert.ok(document.querySelector(".project-visibility-editor"));
  assert.equal(visibility.querySelector(".project-visibility-change"), null);

  // When org-shared, top line reports the organization name and Default Permissions holds both People and Agents.
  shared = true;
  await renderPanel();
  const sharedVisibility = document.querySelector(".project-visibility");
  assert.match(sharedVisibility.textContent, /This project is shared with Acme\./);
  assert.equal(sharedVisibility.querySelector("strong")?.textContent, "Acme");
  const sharedDefaults = document.querySelector(".project-defaults");
  const peopleField = sharedDefaults.querySelector(".page-organization-role");
  const agentField = sharedDefaults.querySelector("#project-agent-policy");
  assert.ok(peopleField);
  assert.ok(agentField);
  assert.equal(
    sharedDefaults.querySelector(`label[for="${peopleField.id}"]`)?.textContent,
    "People",
  );
  assert.equal(
    sharedDefaults.querySelector(`label[for="${agentField.id}"]`)?.textContent,
    "Agents",
  );
  assert.equal(Boolean(peopleField.compareDocumentPosition(agentField) & 4), true);
  assert.equal(document.querySelector(".project-visibility-editor"), null);

  // People dropdown shares the same role hierarchy without Co-author.
  assert.deepEqual(
    [...peopleField.options].map((option) => option.textContent),
    ["Reader", "Reviewer", "Contractor", "Editor"],
  );
  // Color swatches tie People and Agents labels to their highlighted rows.
  assert.ok(
    sharedDefaults.querySelector(`label[for="${peopleField.id}"] .project-role-swatch.is-people`),
  );
  assert.ok(
    sharedDefaults.querySelector(`label[for="${agentField.id}"] .project-role-swatch.is-agents`),
  );
  const sharedCompare = sharedDefaults.querySelector(
    ".project-defaults-head .project-levels-toggle",
  );
  assert.ok(sharedCompare);
  await act(async () => sharedCompare.click());
  const sharedTable = sharedDefaults.querySelector(".project-levels-table");
  assert.ok(sharedTable);
  assert.equal(
    sharedTable.querySelector('tr[data-people-selected="true"] th')?.textContent,
    "Editor",
  );
  assert.equal(
    sharedTable.querySelector('tr[data-agents-selected="true"] th')?.textContent,
    "Contractor",
  );
  assert.match(sharedDefaults.textContent, /\*Co-author applies to agents only\./);
  assert.ok(
    sharedTable.querySelector('tr[data-people-selected="true"] .project-role-swatch.is-people'),
  );
  assert.ok(
    sharedTable.querySelector('tr[data-agents-selected="true"] .project-role-swatch.is-agents'),
  );
});

test("a rejected save keeps the Project sharing UI visible with an alert instead of resetting to Reload members", async (t) => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const saved = new Map();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    navigator: { clipboard: { writeText: async () => {} } },
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const tool = async (name) => {
    if (name === "manage_project_access") {
      throw new Error("Choose Can view, Can comment or Can edit");
    }
    return {
      revision: 1,
      individualSharing: false,
      organizationOptions: [{ id: "org-acme", name: "Acme" }],
      organizationProof: { "org-acme": "verified" },
      organizationAccess: { id: "org-acme", name: "Acme", role: "editor" },
      agentPolicyPreset: "own_pages",
      members: {},
      invites: [],
    };
  };
  await act(async () => {
    root.render(
      createElement(ProjectSharing, {
        project: { project_id: "prj_3b160b47-6df1-4983-81eb-489ca5a26812", role: "owner" },
        tool,
        session: { identity: { principal: "owner", displayName: "Owner" } },
        open: true,
        onOpenChange() {},
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  const peopleSelect = document.querySelector(".page-organization-role");
  assert.ok(peopleSelect);
  await act(async () => {
    peopleSelect.value = "contractor";
    peopleSelect.dispatchEvent(new window.Event("change", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.ok(document.querySelector(".project-defaults"));
  assert.equal(document.querySelector(".page-organization-role")?.value, "editor");
  assert.match(
    document.querySelector('[role="alert"]')?.textContent ?? "",
    /Choose Can view, Can comment or Can edit/,
  );
  assert.doesNotMatch(document.body.textContent, /Reload members/);
});
